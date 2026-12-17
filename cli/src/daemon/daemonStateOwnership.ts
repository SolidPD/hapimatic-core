// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Who owns `daemon.state.json`, as seen by a running daemon (issue #4155).
 *
 * Two daemons can end up live on one HAPI_HOME (a CLI stale cleanup used to
 * delete a live daemon's lock). Before #4155 the replaced daemon's heartbeat saw
 * the successor's pid, requested shutdown, and then fell through to overwrite the
 * successor's record; the successor later read a foreign pid and shut down too.
 *
 * The rule here: only a DIFFERENT, LIVE pid means "this daemon was replaced" — the
 * newest daemon (whose boot write asserted ownership) wins. A missing,
 * unparseable, pid-less or dead-pid record is stale and is reclaimed instead of
 * killing the live daemon. A record that cannot be READ (EIO, EMFILE, EACCES,
 * ...) is neither: it may be a live successor's, so it is left alone and this
 * daemon neither writes nor shuts down until it can read it again (#4196).
 * Pure: all I/O is injected. Reasons never carry a token value or file content.
 */
import type {
  DaemonLocallyPersistedState,
  DaemonStateReadResult,
} from "@/persistence";

/** This daemon's identity, compared against the on-disk record. */
export interface DaemonSelf {
  pid: number;
  httpPort: number;
  controlToken: string;
}

export type DaemonStateOwnership =
  | { kind: "own" }
  | { kind: "own-divergent"; reason: string }
  | { kind: "unowned"; reason: string }
  | { kind: "unreadable"; reason: string; errorKind: string }
  | { kind: "stale-foreign"; pid: number; reason: string }
  | { kind: "live-foreign"; pid: number };

/**
 * Classify the on-disk record against this daemon. `record` is untrusted JSON
 * (or `null` for a missing / unparseable file).
 */
export function classifyDaemonStateOwnership(
  record: unknown,
  self: DaemonSelf,
  isAlive: (pid: number) => boolean
): DaemonStateOwnership {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return {
      kind: "unowned",
      reason: "the state file is missing or unreadable",
    };
  }
  const fields = record as Record<string, unknown>;
  const pid = fields.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return { kind: "unowned", reason: "the state file has no valid pid" };
  }
  if (pid === self.pid) {
    const differing: string[] = [];
    if (fields.httpPort !== self.httpPort) differing.push("httpPort");
    // Compared in memory only — the value is never logged or returned.
    if (fields.controlToken !== self.controlToken)
      differing.push("controlToken");
    if (differing.length === 0) return { kind: "own" };
    return {
      kind: "own-divergent",
      reason: `it names this daemon's pid but a different ${differing.join(" and ")} — another writer shares this pid number`,
    };
  }
  if (isAlive(pid)) return { kind: "live-foreign", pid };
  return {
    kind: "stale-foreign",
    pid,
    reason: `it names pid ${pid}, which is not running`,
  };
}

/**
 * Issue #4196 (R1/R3): classify a READ of the state file. Only a missing or
 * unparseable file is reclaimable (`unowned`, with the error class); any other
 * read error is `unreadable` and nothing may be written or shut down on it.
 */
export function classifyDaemonStateRead(
  read: DaemonStateReadResult,
  self: DaemonSelf,
  isAlive: (pid: number) => boolean
): DaemonStateOwnership {
  switch (read.kind) {
    case "missing":
      return { kind: "unowned", reason: "the state file is missing (ENOENT)" };
    case "invalid":
      return {
        kind: "unowned",
        reason: `the state file is not valid JSON (${read.errorKind})`,
      };
    case "io-error":
      return {
        kind: "unreadable",
        reason: `the state file cannot be read (${read.errorKind})`,
        errorKind: read.errorKind,
      };
    case "ok":
      return classifyDaemonStateOwnership(read.record, self, isAlive);
  }
}

/** Injected collaborators for {@link createOwnStateWriter}. */
export interface OwnStateWriterDeps {
  self: DaemonSelf;
  isAlive: (pid: number) => boolean;
  /** Synchronous read of the record (`readDaemonStateResultSync`). */
  readState: () => DaemonStateReadResult;
  /** The raw file write (`writeDaemonState`). */
  writeState: (state: DaemonLocallyPersistedState) => void;
  isShutdownRequested: () => boolean;
  requestShutdown: (source: "exception", message: string) => void;
  warn: (message: string) => void;
}

/** The single path for every post-boot daemon write of `daemon.state.json`. */
export interface OwnStateWriter {
  /**
   * `"replaced"` (after requesting shutdown) when another LIVE daemon owns the
   * record; `"unknown"` when the record cannot be read (#4196: no shutdown, and
   * the caller skips its ownership-gated work); `"owner"` otherwise. Never
   * writes; warns on replacement and once per unreadable streak.
   */
  stillOwner(): "owner" | "replaced" | "unknown";
  /**
   * Compare-and-write within this process: re-reads and re-classifies
   * SYNCHRONOUSLY right before writing, so no `await` separates the check from
   * the write. Across processes it is check-then-write with a sub-ms window:
   * ownership is re-checked every tick, and the structural close is #4161.
   * Writes nothing on an unreadable record. Returns true iff the record was
   * written.
   */
  persist(state: DaemonLocallyPersistedState): boolean;
  /**
   * The error code of the current unreadable streak, or `undefined` when the
   * last read was readable. For the caller's escalation (path + code only).
   */
  unreadableErrorKind(): string | undefined;
}

/** The pre-#4155 shutdown message, kept verbatim for journal continuity. */
export const REPLACED_DAEMON_MESSAGE =
  "A different daemon was started without killing us. We should kill ourselves.";

export function createOwnStateWriter(deps: OwnStateWriterDeps): OwnStateWriter {
  const yieldTo = (pid: number): false => {
    deps.warn(
      `daemon.state.json names another live daemon (pid ${pid}) — this daemon was replaced; shutting down without writing the state file (#4155)`
    );
    deps.requestShutdown("exception", REPLACED_DAEMON_MESSAGE);
    return false;
  };
  // #4196: the error code while the record stays unreadable; one warning per
  // streak, reset by the first readable record.
  let unreadable: string | undefined;
  const classify = (): DaemonStateOwnership => {
    const ownership = classifyDaemonStateRead(
      deps.readState(),
      deps.self,
      deps.isAlive
    );
    if (ownership.kind !== "unreadable") {
      unreadable = undefined;
      return ownership;
    }
    if (unreadable === undefined) {
      deps.warn(
        `Leaving daemon.state.json untouched: ${ownership.reason}; this daemon neither writes it nor shuts down until it can read it again (#4196)`
      );
    }
    unreadable = ownership.errorKind;
    return ownership;
  };

  return {
    stillOwner(): "owner" | "replaced" | "unknown" {
      const ownership = classify();
      if (ownership.kind === "live-foreign") {
        yieldTo(ownership.pid);
        return "replaced";
      }
      return ownership.kind === "unreadable" ? "unknown" : "owner";
    },
    persist(state: DaemonLocallyPersistedState): boolean {
      if (deps.isShutdownRequested()) return false;
      const ownership = classify();
      if (ownership.kind === "live-foreign") return yieldTo(ownership.pid);
      if (ownership.kind === "unreadable") return false;
      if (ownership.kind !== "own") {
        deps.warn(`Reclaiming daemon.state.json: ${ownership.reason} (#4155)`);
      }
      deps.writeState(state);
      return true;
    },
    unreadableErrorKind(): string | undefined {
      return unreadable;
    },
  };
}
