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
 * Since #4161 "live" means an identity the probe verified (boot id, pid
 * namespace, start time), never a bare pid: a record the probe cannot verify is
 * `unverifiable` (no write, no shutdown) unless the lock this daemon holds is
 * provably its own (R9). Reasons never carry a token value or file content.
 *
 * What is no file at all in the record's place is nobody's record (#7627): while the lock
 * is this daemon's own, it stays the owner and goes on with its maintenance. A pipe, a
 * socket or a link that leads in a circle is replaced by its next write. A FOLDER cannot
 * be, so it writes nothing there and says so once.
 */
import { configuration } from "@/configuration";
import type {
  DaemonLocallyPersistedState,
  DaemonStateReadResult,
} from "@/persistence";
import { daemonLockIsMine } from "./daemonLock";
import {
  probeDaemonIdentity,
  type IdentityProbeResult,
  type RecordedIdentity,
} from "@/utils/processIdentity";

/** This daemon's identity, compared against the on-disk record. */
export interface DaemonSelf {
  pid: number;
  httpPort: number;
  controlToken: string;
  /** #4161 (R1): this daemon's recorded identity (all three or none). */
  bootId?: string;
  pidNs?: string;
  pidStartTime?: string;
}

/** #4161: the tri-state identity probe (`probeDaemonIdentity`), injectable. */
export type IdentityProbe = (recorded: RecordedIdentity) => IdentityProbeResult;

export type DaemonStateOwnership =
  | { kind: "own" }
  | { kind: "own-divergent"; reason: string }
  | { kind: "unowned"; reason: string }
  | { kind: "unreadable"; reason: string; errorKind: string }
  | { kind: "stale-foreign"; pid: number; reason: string }
  | { kind: "live-foreign"; pid: number }
  | { kind: "unverifiable"; pid: number; reason: string };

/**
 * Classify the on-disk record against this daemon. `record` is untrusted JSON
 * (or `null` for a missing / unparseable file).
 */
export function classifyDaemonStateOwnership(
  record: unknown,
  self: DaemonSelf,
  probe: IdentityProbe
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
    // #4161 (AC-2b): this pid NUMBER in another pid namespace is not this daemon.
    const same = probe({ ...fields, pid });
    if (same.verdict === "unknown") {
      return { kind: "unverifiable", pid, reason: same.reason };
    }
    return {
      kind: "own-divergent",
      reason: `it names this daemon's pid but a different ${differing.join(" and ")} — another writer shares this pid number`,
    };
  }
  const probed = probe({ ...fields, pid });
  if (probed.verdict === "alive") return { kind: "live-foreign", pid };
  if (probed.verdict === "unknown") {
    return { kind: "unverifiable", pid, reason: probed.reason };
  }
  return {
    kind: "stale-foreign",
    pid,
    reason: `it names pid ${pid}, which is not running (${probed.reason})`,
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
  probe: IdentityProbe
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
      return classifyDaemonStateOwnership(read.record, self, probe);
  }
}

/** Injected collaborators for {@link createOwnStateWriter}. */
export interface OwnStateWriterDeps {
  self: DaemonSelf;
  /** #4161: the identity probe; defaults to `probeDaemonIdentity`. */
  probe?: IdentityProbe;
  /**
   * #4161 (R9, D18): true only when the lock file is provably the one this
   * daemon holds (its dev/ino equal the held handle's; never a bare pid).
   * Defaults to `daemonLockIsMine`. Only ever consulted after acquisition.
   */
  lockIsMine?: () => boolean;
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
   * record; `"unknown"` when the record cannot be read (#4196) or its daemon
   * cannot be verified (#4161): no shutdown, and the caller skips its
   * ownership-gated work; `"owner"` otherwise, or when the lock this daemon
   * holds is provably its own (#4161 R9). Never writes; warns on replacement
   * and once per unknown streak.
   */
  stillOwner(): "owner" | "replaced" | "unknown";
  /**
   * Compare-and-write within this process: re-reads and re-classifies
   * SYNCHRONOUSLY right before writing, so no `await` separates the check from
   * the write. Across processes it is check-then-write with a sub-ms window:
   * ownership is re-checked every tick, and the structural close is #4161.
   * Writes nothing on an unreadable record. Returns true when the caller may go
   * on: the record was written, or a folder stands in its place (#7627), where
   * nothing is written and the daemon stays the owner.
   */
  persist(state: DaemonLocallyPersistedState): boolean;
  /**
   * The cause of the current unknown streak: the read's error code (#4196), or
   * `unverifiable: <the probe's reason>` (#4161); `undefined` when the last
   * record was readable and verifiable. For the caller's escalation (path,
   * pid, field and code only).
   */
  unreadableErrorKind(): string | undefined;
}

/** The pre-#4155 shutdown message, kept verbatim for journal continuity. */
export const REPLACED_DAEMON_MESSAGE =
  "A different daemon was started without killing us. We should kill ourselves.";

/**
 * The one write of the record at a daemon's start. A folder in the record's place does not
 * end the start (#7627): it is left alone and named. Any other failure does, as ever.
 */
export function writeBootState(
  state: DaemonLocallyPersistedState,
  writeState: (state: DaemonLocallyPersistedState) => void,
  warn: (message: string) => void
): void {
  try {
    writeState(state);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error;
    warn(
      `${configuration.daemonStateFile} is a folder, so this daemon's record is not written; left alone. Sessions and logins go on, but no command can reach this daemon until the folder is moved away (#7627)`
    );
  }
}

/** What a read of the record answers when no file is there, but something else. */
const NO_FILE: ReadonlySet<string> = new Set([
  "EISDIR", // a folder
  "not-a-file", // a pipe or a device (`readDaemonStateText`)
  "ENXIO", // a socket
  "ELOOP", // a link that leads in a circle
]);

export function createOwnStateWriter(deps: OwnStateWriterDeps): OwnStateWriter {
  const probe: IdentityProbe = deps.probe ?? (r => probeDaemonIdentity(r));
  const lockIsMine = deps.lockIsMine ?? daemonLockIsMine;
  const yieldTo = (pid: number): false => {
    deps.warn(
      `daemon.state.json names another live daemon (pid ${pid}) — this daemon was replaced; shutting down without writing the state file (#4155)`
    );
    deps.requestShutdown("exception", REPLACED_DAEMON_MESSAGE);
    return false;
  };
  // #4196/#4161: the cause while the record stays unreadable or unverifiable;
  // one warning per streak, reset by the first readable, verifiable record.
  let unreadable: string | undefined;
  // #7627: whether the folder in the record's place was told; again after a change.
  let toldFolder = false;
  type Classified =
    | DaemonStateOwnership
    | { kind: "lock-proven"; pid: number }
    | { kind: "folder" };
  const classify = (): Classified => {
    const ownership = classifyDaemonStateRead(
      deps.readState(),
      deps.self,
      probe
    );
    if (
      ownership.kind === "unreadable" &&
      NO_FILE.has(ownership.errorKind) &&
      lockIsMine()
    ) {
      unreadable = undefined;
      if (ownership.errorKind !== "EISDIR") {
        return {
          kind: "unowned",
          reason: `it is no file (${ownership.errorKind})`,
        };
      }
      if (!toldFolder) {
        deps.warn(
          "A folder stands in the place of daemon.state.json: this daemon writes no record there and goes on (#7627)"
        );
      }
      toldFolder = true;
      return { kind: "folder" };
    }
    toldFolder = false;
    // #4161 (R9): a lock proven to be this daemon's own outranks a record that
    // names another (unverifiable or live) pid: reclaim, never yield or stall.
    if (
      (ownership.kind === "unverifiable" ||
        ownership.kind === "live-foreign") &&
      lockIsMine()
    ) {
      unreadable = undefined;
      return { kind: "lock-proven", pid: ownership.pid };
    }
    if (ownership.kind !== "unreadable" && ownership.kind !== "unverifiable") {
      unreadable = undefined;
      return ownership;
    }
    if (unreadable === undefined) {
      deps.warn(
        ownership.kind === "unreadable"
          ? `Leaving daemon.state.json untouched: ${ownership.reason}; this daemon neither writes it nor shuts down until it can read it again (#4196)`
          : `Leaving daemon.state.json untouched: it names pid ${ownership.pid}, which cannot be verified (${ownership.reason}); this daemon neither writes it nor shuts down until it can (#4161)`
      );
    }
    unreadable =
      ownership.kind === "unreadable"
        ? ownership.errorKind
        : `unverifiable: ${ownership.reason}`;
    return ownership;
  };

  return {
    stillOwner(): "owner" | "replaced" | "unknown" {
      const ownership = classify();
      if (ownership.kind === "live-foreign") {
        yieldTo(ownership.pid);
        return "replaced";
      }
      return ownership.kind === "unreadable" ||
        ownership.kind === "unverifiable"
        ? "unknown"
        : "owner";
    },
    persist(state: DaemonLocallyPersistedState): boolean {
      if (deps.isShutdownRequested()) return false;
      const ownership = classify();
      if (ownership.kind === "live-foreign") return yieldTo(ownership.pid);
      if (ownership.kind === "unreadable" || ownership.kind === "unverifiable")
        return false;
      if (ownership.kind === "folder") return true;
      if (ownership.kind === "lock-proven") {
        deps.warn(
          `Reclaiming daemon.state.json: it names pid ${ownership.pid}, but the lock this daemon holds is provably its own (#4161 R9)`
        );
      } else if (ownership.kind !== "own") {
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
