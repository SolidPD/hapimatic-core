// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4161: the daemon's identity, and the ONE rule for "is that daemon alive".
 *
 * A bare pid is not an identity: a pid is reused after a reboot (or a wrap), and
 * inside the OmniBox jail (`bwrap --unshare-pid`) the host daemon's pid is not
 * visible at all. A daemon therefore records `{ pid, bootId, pidNs, pidStartTime }`
 * and every daemon-identity check asks `probeDaemonIdentity`, which answers
 * `alive`, `dead` or `unknown`. `unknown` is never acted on: no delete, no
 * shutdown, no reap, no signal (each caller maps it to its own safe side).
 *
 * EPERM never decides alone (R10): with a recorded identity the process start
 * time decides; without one, EPERM is `unknown`, and for a lock file its owner is
 * asked as well (rule 7). `isProcessAlive` (`utils/process.ts`) stays boolean for
 * its non-daemon callers.
 *
 * A `reason` names a path, a pid, a field or an error code only, never file
 * content (#4155 R10).
 *
 * THE RULE (fix round 2, 2026-12-21): what identifies "this boot of this
 * process-id namespace". A number the system hands out while it runs means
 * something only where it was handed out, so it is compared only there.
 *   1. The boot id is compared first. Nothing of another boot still runs: dead,
 *      and none of its pids, start times or namespace numbers is compared.
 *   2. In the same boot and the same pid namespace the start time decides. A
 *      namespace number can be handed out again once its namespace has ended;
 *      the start time still tells the two apart (it only grows within a boot).
 *   3. In the same boot and another pid namespace nothing under /proc decides:
 *      a namespace that lives and one that has ended look the same from outside.
 *      The record reads `unknown` and is kept, and the LOCK FILE decides the
 *      start: a daemon holds the kernel's lock on it (`holdLockFile`) as long as
 *      it lives, the kernel drops it when the daemon ends in any way, and any
 *      namespace can ask (`askLockHolder`). Held is alive. Free, when the lock's
 *      sidecar says its daemon held it, is dead. Not answered stays `unknown`.
 *   4. A held lock file overrules every other answer about that lock, so a
 *      living daemon is never judged dead by a file that is stale or not yet
 *      written.
 *   5. A sidecar belongs to its lock file by inode, modification time and pid,
 *      never by device number: a disk gets that number when it is attached or
 *      mounted (`boundSidecar`, daemon/daemonLock.ts).
 *   6. A lock judged dead is removed only under the kernel's lock on that very
 *      file (`removeFreeLockFile`), so of several starters one removes it, and
 *      none ever takes a new daemon's lock file off its path. A lock that names
 *      no process and is 10 s old goes the same way (#7390), so a starter that
 *      stalled looks once more before it counts itself the owner: the path names
 *      its file, and it holds the kernel's lock or the file is still young.
 *   7. A process makes a file as its own user (#7390). When a lock with no
 *      identity is this user's file and its number is another user's process,
 *      that process did not write it: its daemon has ended (`probeDaemonLock`).
 * Every cell of the rule is a case in `daemon/daemonIdentityCells.test.ts`.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
} from "node:fs";
import { parseProcStat } from "@/daemon/orphanMcpReaper";

export type IdentityVerdict = "alive" | "dead" | "unknown";

export type IdentityProbeResult = {
  verdict: IdentityVerdict;
  reason: string;
  /** With `unknown`, and only for a record with no identity: `kill`'s error. */
  errorKind?: string;
};

/** One field read from /proc: its value, or the error code that stopped it. */
export type FieldRead =
  | { ok: true; value: string }
  | { ok: false; errorKind: string };

/** The identity a daemon records about itself (all three fields, or none). */
export type DaemonIdentityFields = {
  bootId: string;
  pidNs: string;
  pidStartTime: string;
};

/**
 * A recorded identity as read from disk: the pid plus whatever identity fields
 * the record carries. Fields are `unknown` because a record is parsed JSON.
 */
export type RecordedIdentity = {
  pid: unknown;
  bootId?: unknown;
  pidNs?: unknown;
  pidStartTime?: unknown;
};

/** Who is asking: its own pid, boot id and pid namespace. */
export type ReaderIdentity = {
  pid: number;
  bootId: FieldRead;
  pidNs: FieldRead;
};

/** Injected I/O, so the probe matrix runs without a real /proc. */
export type ProcessIdentityIo = {
  readFile: (path: string) => string;
  readlink: (path: string) => string;
  kill: (pid: number, signal: 0) => void;
};

export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";
export const SELF_PID_NS_PATH = "/proc/self/ns/pid";

export const realProcessIdentityIo: ProcessIdentityIo = {
  readFile: (path: string): string => readFileSync(path, "utf-8"),
  readlink: (path: string): string => readlinkSync(path),
  kill: (pid: number, signal: 0): void => {
    process.kill(pid, signal);
  },
};

function errorKindOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  return error instanceof Error ? error.name : typeof error;
}

function readField(read: () => string): FieldRead {
  try {
    const value = read().trim();
    return value.length > 0
      ? { ok: true, value }
      : { ok: false, errorKind: "empty" };
  } catch (error) {
    return { ok: false, errorKind: errorKindOf(error) };
  }
}

export function readBootId(
  io: ProcessIdentityIo = realProcessIdentityIo
): FieldRead {
  return readField(() => io.readFile(BOOT_ID_PATH));
}

/** The `pid:[<inode>]` text of `readlink /proc/self/ns/pid`. */
export function readPidNamespace(
  io: ProcessIdentityIo = realProcessIdentityIo
): FieldRead {
  return readField(() => io.readlink(SELF_PID_NS_PATH));
}

/** Field 22 of `/proc/<pid>/stat` (clock ticks since boot), via `parseProcStat`. */
export function readStartTime(
  pid: number,
  io: ProcessIdentityIo = realProcessIdentityIo
): FieldRead {
  let stat: string;
  try {
    stat = io.readFile(`/proc/${pid}/stat`);
  } catch (error) {
    return { ok: false, errorKind: errorKindOf(error) };
  }
  let parsed: ReturnType<typeof parseProcStat>;
  try {
    parsed = parseProcStat(stat);
  } catch (error) {
    // A reader never throws: the caller gets a field error instead.
    return { ok: false, errorKind: errorKindOf(error) };
  }
  return parsed
    ? { ok: true, value: parsed.startTime }
    : { ok: false, errorKind: "unparseable" };
}

/** The reader's own identity, read once per check. */
export function readReaderIdentity(
  io: ProcessIdentityIo = realProcessIdentityIo,
  pid: number = process.pid
): ReaderIdentity {
  return { pid, bootId: readBootId(io), pidNs: readPidNamespace(io) };
}

/**
 * This process's identity for its record: all three fields, or `null` when any
 * one cannot be read (off Linux, or a restricted /proc). The daemon writes all
 * three or none, so a record never carries a partial identity.
 */
export function readSelfIdentity(
  io: ProcessIdentityIo = realProcessIdentityIo,
  pid: number = process.pid
): DaemonIdentityFields | null {
  const bootId = readBootId(io);
  const pidNs = readPidNamespace(io);
  const start = readStartTime(pid, io);
  if (!bootId.ok || !pidNs.ok || !start.ok) return null;
  return {
    bootId: bootId.value,
    pidNs: pidNs.value,
    pidStartTime: start.value,
  };
}

/** True when the record carries any identity field (a non-legacy record). */
export function carriesIdentity(recorded: RecordedIdentity): boolean {
  return (
    recorded.bootId !== undefined ||
    recorded.pidNs !== undefined ||
    recorded.pidStartTime !== undefined
  );
}

function isRecordedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Can a process have this pid at all? A record that fails this is damaged, which
 * proves nothing about its daemon: a reader that reaps keeps its hands off (F-01).
 */
export function isPossiblePid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/**
 * A record with no identity (written before #4161, or off Linux): today's
 * `kill(pid, 0)` verdict, except that EPERM reads `unknown` (R10), after the
 * R8 self-pid rule.
 */
function probeLegacy(
  pid: number,
  reader: ReaderIdentity,
  io: ProcessIdentityIo
): IdentityProbeResult {
  if (pid === reader.pid) {
    return { verdict: "dead", reason: `pid ${pid} is this process's own pid` };
  }
  try {
    io.kill(pid, 0);
    return {
      verdict: "alive",
      reason: `pid ${pid} answers kill(0), no recorded identity`,
    };
  } catch (error) {
    const kind = errorKindOf(error);
    if (kind === "ESRCH") {
      return { verdict: "dead", reason: `pid ${pid}: kill(0) ESRCH` };
    }
    return {
      verdict: "unknown",
      reason: `pid ${pid}: kill(0) ${kind}, no recorded identity`,
      errorKind: kind,
    };
  }
}

/**
 * Is the daemon named by `recorded` alive, dead or unknown to this reader?
 *
 * The order is the contract (R2), and the pid-namespace test runs BEFORE any
 * `/proc/<pid>` read: inside the jail `/proc/<hostpid>` is missing, and a
 * jailed reader's own pid number can equal the host daemon's; both must read
 * `unknown`, never `dead`.
 *   1. a different `bootId` -> dead;
 *   2. a different reader `pidNs` -> unknown;
 *   3. the reader's own pid -> dead (R8);
 *   4. `/proc/<pid>/stat` ENOENT -> dead; unreadable otherwise -> unknown;
 *   5. a different start time -> dead; the same -> alive.
 * A field the record carries but the reader cannot read or compare reads
 * `unknown` at the first comparison it cannot make. kill(pid, 0) is never
 * consulted for a record that carries an identity (R10).
 */
export function probeDaemonIdentity(
  recorded: RecordedIdentity,
  reader: ReaderIdentity = readReaderIdentity(),
  io: ProcessIdentityIo = realProcessIdentityIo
): IdentityProbeResult {
  const pid = recorded.pid;
  if (!isPossiblePid(pid)) {
    return { verdict: "dead", reason: "the record names no valid pid" };
  }
  if (!carriesIdentity(recorded)) return probeLegacy(pid, reader, io);

  // 1. Boot.
  if (!isRecordedString(recorded.bootId)) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: recorded bootId missing or malformed`,
    };
  }
  if (!reader.bootId.ok) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: ${BOOT_ID_PATH} ${reader.bootId.errorKind}`,
    };
  }
  if (recorded.bootId !== reader.bootId.value) {
    return {
      verdict: "dead",
      reason: `pid ${pid}: bootId differs from this boot`,
    };
  }

  // 2. Pid namespace, before any /proc/<pid> read.
  if (!isRecordedString(recorded.pidNs)) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: recorded pidNs missing or malformed`,
    };
  }
  if (!reader.pidNs.ok) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: ${SELF_PID_NS_PATH} ${reader.pidNs.errorKind}`,
    };
  }
  if (recorded.pidNs !== reader.pidNs.value) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: recorded in another pid namespace`,
    };
  }

  // 3. The reader's own pid (R8): never another running daemon.
  if (pid === reader.pid) {
    return { verdict: "dead", reason: `pid ${pid} is this process's own pid` };
  }

  // 4. The process.
  if (!isRecordedString(recorded.pidStartTime)) {
    return {
      verdict: "unknown",
      reason: `pid ${pid}: recorded pidStartTime missing or malformed`,
    };
  }
  const start = readStartTime(pid, io);
  if (!start.ok) {
    return start.errorKind === "ENOENT"
      ? { verdict: "dead", reason: `pid ${pid}: /proc/${pid}/stat ENOENT` }
      : {
          verdict: "unknown",
          reason: `pid ${pid}: /proc/${pid}/stat ${start.errorKind}`,
        };
  }

  // 5. The start time decides.
  if (start.value !== recorded.pidStartTime) {
    return {
      verdict: "dead",
      reason: `pid ${pid}: start time differs (pid reused)`,
    };
  }
  return { verdict: "alive", reason: `pid ${pid}: identity verified` };
}

/** What the kernel says about a lock file; `unasked` when it gave no answer. */
export type LockHolder = "held" | "free" | "unasked";

/**
 * Rules 3 and 4: the answer about a lock once the kernel was asked. A held lock
 * file is a living daemon, whatever the files said. A free one ends an `unknown`
 * when `claimed`: the lock's own sidecar says its daemon held it. A lock without
 * that claim (another build's), or no answer, leaves what the files said.
 */
export function withLockHolder(
  probed: IdentityProbeResult,
  holder: LockHolder,
  claimed: boolean
): IdentityProbeResult {
  if (holder === "held") {
    return { verdict: "alive", reason: "a running daemon holds the lock file" };
  }
  if (holder === "free" && claimed && probed.verdict === "unknown") {
    return {
      verdict: "dead",
      reason: `${probed.reason}; its daemon held the lock file, and no process holds it now`,
    };
  }
  return probed;
}

/** flock(1)'s exit code for "another process holds it", unlike its own errors. */
const FLOCK_HELD = 75;

/** `flock` on an open file: its exit code, or the error that stopped it. */
function flock(fd: number, args: string[]): number | string {
  // The descriptor is the child's stdin. The kernel ties the lock to the open
  // file, not to the process that asked, so it outlives flock(1).
  const run = spawnSync("flock", [...args, "-E", String(FLOCK_HELD), "0"], {
    stdio: [fd, "ignore", "ignore"],
    timeout: 5_000,
  });
  if (run.error !== undefined) return errorKindOf(run.error);
  return run.status ?? "no exit code";
}

/**
 * Take the kernel's lock on the lock file this process has open, for as long as
 * the file stays open: until this process closes it or ends. The caller keeps
 * the handle referenced, because a collected handle is a closed file. Returns
 * undefined when it holds, else why not.
 */
export function holdLockFile(fd: number): string | undefined {
  try {
    // An asker's shared lock lasts milliseconds, hence the short wait.
    const code = flock(fd, ["-x", "-w", "2"]);
    if (code === 0) return undefined;
    if (code === FLOCK_HELD) return "held by another process";
    return typeof code === "string" ? code : `flock exit ${code}`;
  } catch (error) {
    return errorKindOf(error);
  }
}

/** The lock file a caller judged. A new one can get the old one's inode. */
type JudgedFile = { ino: number; mtimeMs: number };

function isJudged(now: JudgedFile, judged: JudgedFile): boolean {
  return now.ino === judged.ino && now.mtimeMs === judged.mtimeMs;
}

/**
 * Does a living process hold the kernel's lock on the file at `path`? Asked with
 * a shared lock that is dropped at once, so it changes nothing. `judged` is the
 * file the caller is judging: another file at that path is `unasked`.
 */
export function askLockHolder(path: string, judged: JudgedFile): LockHolder {
  try {
    const fd = openSync(path, "r");
    try {
      if (!isJudged(fstatSync(fd), judged)) return "unasked";
      const code = flock(fd, ["-s", "-n"]);
      if (code === FLOCK_HELD) return "held";
      return code === 0 ? "free" : "unasked";
    } finally {
      closeSync(fd);
    }
  } catch {
    return "unasked";
  }
}

/**
 * Rule 6: remove the lock file the caller judged dead, and no other. The kernel's
 * lock on it is taken first, and every starter does the same, so the file at the
 * path cannot change between the check and the removal. `beforeRemoval` runs in
 * that same moment. `restored`: another starter's file is there now, or one holds
 * this file; nothing was touched. `unasked`: the kernel gave no answer, and
 * nothing was touched. An unlink that fails throws.
 */
export function removeFreeLockFile(
  path: string,
  judged: JudgedFile,
  beforeRemoval: () => void
): "unlinked" | "restored" | "missing" | "unasked" {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    return errorKindOf(error) === "ENOENT" ? "missing" : "unasked";
  }
  try {
    if (!isJudged(fstatSync(fd), judged)) return "restored";
    // Waits out an asker, or another starter that is removing this same file.
    const code = flock(fd, ["-x", "-w", "1"]);
    if (code === FLOCK_HELD) return "restored";
    if (code !== 0) return "unasked";
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now === undefined) return "missing";
    if (!isJudged(now, judged)) return "restored";
    beforeRemoval();
    unlinkSync(path);
    return "unlinked";
  } finally {
    closeSync(fd);
  }
}
