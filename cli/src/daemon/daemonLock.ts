// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * The daemon's lock file `daemon.state.json.lock`: who may take it, who may
 * remove it, and the clean-up of the state record beside it (issues #4155,
 * #4196, #4161, #7390). `persistence.ts` holds the record's reads and writes and
 * imports nothing from here.
 */
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import {
  readFileSync,
  unlinkSync,
  renameSync,
  lstatSync,
  linkSync,
  readdirSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  fstatSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { configuration } from "@/configuration";
import {
  describeErrorKind,
  readDaemonStateResultSync,
  type DaemonStateReadResult,
} from "@/persistence";
import { isProcessAlive } from "@/utils/process";
import {
  askLockHolder,
  carriesIdentity,
  holdLockFile,
  probeDaemonIdentity,
  readSelfIdentity,
  removeFreeLockFile,
  withLockHolder,
  type RecordedIdentity,
} from "@/utils/processIdentity";

/**
 * Issue #4161 (D17 A(2), required): the lock's identity sidecar
 * `daemon.state.json.lock.id` ({pid, bootId, pidNs, pidStartTime}, the lock file
 * it was written beside (lockIno, lockMtimeMs), and lockHeld; 0600, no secret).
 * It gives a lock with no state record (every failed boot leaves one) an identity
 * and its pid namespace, and only that lock (`boundSidecar`). The lock body itself
 * stays a bare pid (E7: mixed versions).
 */
function daemonLockIdPath(): string {
  return `${configuration.daemonLockFile}.id`;
}

/** The sidecar as recorded: an identity and the lock file it was written beside. */
type DaemonLockSidecar = RecordedIdentity & {
  lockIno?: unknown;
  lockMtimeMs?: unknown;
  /** True only when its daemon took the kernel's lock on the lock file. */
  lockHeld?: unknown;
};

/** The sidecar as recorded, or null when absent or not a JSON object. */
function readDaemonLockSidecar(): DaemonLockSidecar | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(daemonLockIdPath(), "utf-8")
    );
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as DaemonLockSidecar)
      : null;
  } catch {
    return null;
  }
}

/** Sync a directory so a rename in it survives a power cut; best effort. */
function syncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems refuse a directory fsync; the rename itself stands.
  }
}

/**
 * Write the sidecar by temp file, fsync, rename and a sync of the folder (Lead
 * PM 2026-12-17: without it a power cut soon after a start can leave a lock with
 * neither sidecar nor record), bound to `lock`, the file it describes. Off Linux
 * there is no identity and nothing is written. Returns the error code of a
 * failed write, for the caller's report.
 */
function writeDaemonLockSidecar(
  lock: FileIdentity,
  lockHeld: boolean
): string | undefined {
  const identity = readSelfIdentity();
  if (identity === null) return undefined;
  const target = daemonLockIdPath();
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          ...identity,
          lockIno: lock.ino,
          lockMtimeMs: lock.mtimeMs,
          ...(lockHeld ? { lockHeld } : {}),
        })
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    syncDirectory(dirname(target));
    return undefined;
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Never created, or already renamed.
    }
    return describeErrorKind(error);
  }
}

/**
 * Remove the sidecar before its lock is removed (#4161): only one naming the
 * lock's pid, so a sidecar a successor just wrote for its own lock is kept.
 */
function removeDaemonLockSidecar(lockPid: number | undefined): void {
  const sidecar = readDaemonLockSidecar();
  if (sidecar === null) return;
  if (lockPid !== undefined && sidecar.pid !== lockPid) return;
  try {
    unlinkSync(daemonLockIdPath());
  } catch {
    // Gone already, or not removable: a later owner replaces it by rename.
  }
}

/**
 * #4161 (rule 5): the sidecar, when it was written beside this same lock file. A
 * reboot keeps a file's inode and modification time, not always its device
 * number; a new lock can get the old inode, not the old time.
 */
function sidecarBeside(lockNow: FileIdentity): DaemonLockSidecar | null {
  const sidecar = readDaemonLockSidecar();
  return sidecar !== null &&
    sidecar.lockIno === lockNow.ino &&
    sidecar.lockMtimeMs === lockNow.mtimeMs
    ? sidecar
    : null;
}

/** The same, when it also names the lock's pid: only that one lends anything. */
function boundSidecar(
  lockPid: number,
  lockNow: FileIdentity
): DaemonLockSidecar | null {
  const sidecar = sidecarBeside(lockNow);
  return sidecar?.pid === lockPid ? sidecar : null;
}

/**
 * #4161 (R7, D17 A(1)): the identity a lock body borrows. The state record lends
 * its identity when it names the lock's pid AND the lock is still the file it
 * was when the record was read; else the lock's own sidecar (`boundSidecar`);
 * else none (the legacy rule, EPERM reads unknown).
 */
function lockRecordedIdentity(
  lockPid: number,
  lockNow: FileIdentity,
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): RecordedIdentity {
  const fields =
    record !== null && typeof record === "object" && !Array.isArray(record)
      ? (record as RecordedIdentity)
      : undefined;
  const sameLock =
    lockAtRecordRead !== undefined &&
    lockAtRecordRead.dev === lockNow.dev &&
    lockAtRecordRead.ino === lockNow.ino &&
    lockAtRecordRead.mtimeMs === lockNow.mtimeMs;
  const lender =
    fields !== undefined &&
    sameLock &&
    fields.pid === lockPid &&
    carriesIdentity(fields)
      ? fields
      : boundSidecar(lockPid, lockNow);
  if (lender === null) return { pid: lockPid };
  return {
    pid: lockPid,
    bootId: lender.bootId,
    pidNs: lender.pidNs,
    pidStartTime: lender.pidStartTime,
  };
}

/**
 * #4161 (rules 3, 4): is the daemon behind this lock alive? The identity the lock
 * borrows answers first; anything but alive is put to the kernel.
 *
 * #7390 (rule 7): a lock with no identity and no sidecar of its own (a build
 * before #4161 wrote it) whose number now belongs to another user's process,
 * while the lock file is this user's: a process makes a file as its own user, so
 * that process did not write this lock, and the daemon that did has ended.
 */
function probeDaemonLock(
  lockPid: number,
  lockNow: FileIdentity,
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): ReturnType<typeof probeDaemonIdentity> {
  const probed = probeDaemonIdentity(
    lockRecordedIdentity(lockPid, lockNow, record, lockAtRecordRead)
  );
  // This process's own held lock is no OTHER daemon's: its shutdown removes it.
  if (probed.verdict === "alive" || daemonLockIsMine()) return probed;
  const asked = withLockHolder(
    probed,
    askLockHolder(configuration.daemonLockFile, lockNow),
    boundSidecar(lockPid, lockNow)?.lockHeld === true
  );
  return asked.errorKind === "EPERM" &&
    sidecarBeside(lockNow) === null &&
    lockNow.uid === process.geteuid?.()
    ? {
        verdict: "dead",
        reason: `pid ${lockPid} belongs to another user, the lock file to this one`,
      }
    : asked;
}

/**
 * The lock handle this process holds (#4161 R9), set by `acquireDaemonLock`. A
 * handle nobody references is closed, and the kernel's lock goes with it.
 */
let heldDaemonLock: FileHandle | null = null;

/**
 * Issue #4161 (R9, D18): is the lock file provably the one this process holds?
 * The lock path's dev/ino must equal the held handle's (never a bare pid, which
 * a reused pid can match). Only when `fstat` of the handle fails: the lock body
 * is this pid AND the sidecar names this process's boot id, pid namespace and
 * start time. No held lock, an lstat error or any mismatch reads not-mine.
 */
export function daemonLockIsMine(): boolean {
  const held = heldDaemonLock;
  if (held === null) return false;
  const lockPath = configuration.daemonLockFile;
  let onPath: { dev: number; ino: number };
  try {
    onPath = lstatSync(lockPath);
  } catch {
    return false;
  }
  try {
    const own = fstatSync(held.fd);
    return own.dev === onPath.dev && own.ino === onPath.ino;
  } catch {
    try {
      if (readFileSync(lockPath, "utf-8").trim() !== String(process.pid)) {
        return false;
      }
    } catch {
      return false;
    }
    const sidecar = readDaemonLockSidecar();
    const self = readSelfIdentity();
    return (
      sidecar !== null &&
      self !== null &&
      sidecar.pid === process.pid &&
      sidecar.bootId === self.bootId &&
      sidecar.pidNs === self.pidNs &&
      sidecar.pidStartTime === self.pidStartTime
    );
  }
}

/** Issue #4155 (R8): an empty/garbage lock is only stale after this long. */
const EMPTY_LOCK_STALE_MS = 10_000;

/**
 * #7390: is a file with this modification time past that age at `now`? Either
 * side counts: after a power cut a machine with no clock battery can start with
 * its clock behind the file's time, and the file would read as young for good.
 */
function pastEmptyLockAge(mtimeMs: number, now: number): boolean {
  return Math.abs(now - mtimeMs) >= EMPTY_LOCK_STALE_MS;
}

/** Issue #4196 (R2): why a daemon state or lock file was left in place. */
export type DaemonFileKeptReason =
  | "live-owner"
  | "unreadable"
  | "fresh-empty-lock"
  | "being-made"
  | "re-created"
  | "unverifiable";

/** Issue #4196 (R2): what `clearDaemonState` actually did. */
export interface ClearDaemonStateResult {
  stateRemoved: boolean;
  lockRemoved: boolean;
  /** The live pid that a kept file names. */
  keptForPid?: number;
  /** Why the first kept file (state, then lock) was left in place. */
  keptReason?: DaemonFileKeptReason;
  /**
   * One line per file left in place or not removable, for the caller to log:
   * the path and a pid or error code, never file content (#4196 R2/R4).
   */
  notes: string[];
  /**
   * Paths where `unlinkIfStillStale` lost a three-way race (`"left"`): two
   * daemons may now each hold a lock. The caller reports `daemon-lock-race`.
   */
  raceLeft: string[];
}

/**
 * Issue #4196 (R6, R4): who hears what `acquireDaemonLock` cannot fix: a lost
 * three-way lock race (`error`), and a lock or stranded stale file it cannot
 * read or remove (`warn`). The shape of the daemon's logger, which the daemon
 * passes in; without one the lines go to the console.
 */
export interface DaemonFileRaceReporter {
  warn(message: string): void;
  error(message: string): void;
  reportCaught(
    error: unknown,
    options: { category: string; severity: "error" }
  ): void;
}

function reportLockRace(
  reporter: DaemonFileRaceReporter | undefined,
  path: string
): void {
  const message = `Daemon lock race: a concurrent starter's lock was left under a stale name next to ${path}; two daemons may each hold a lock (#4196)`;
  if (!reporter) {
    console.error(`[persistence] ${message}`);
    return;
  }
  reporter.error(`[DAEMON RUN] ${message}`);
  reporter.reportCaught(new Error(message), {
    category: "daemon-lock-race",
    severity: "error",
  });
}

/**
 * Issue #4196 (R4): a lock or stranded stale file `acquireDaemonLock` cannot
 * read or remove. `hapi daemon start` and `hapi claude` start the daemon with
 * its output discarded, so the line goes to the reporter (the daemon's log
 * file) when one is given, as the race report does. Path and code only.
 */
function warnLockProblem(
  reporter: DaemonFileRaceReporter | undefined,
  message: string
): void {
  if (!reporter) {
    console.warn(`[persistence] ${message}`);
    return;
  }
  reporter.warn(`[DAEMON RUN] ${message}`);
}

/** Issue #4196 (R2): what `releaseDaemonLock` actually did. */
export interface ReleaseDaemonLockResult {
  lockRemoved: boolean;
  keptForPid?: number;
  notes: string[];
}

/** A file's identity, taken before its content is judged (#4196 R6). */
interface FileIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
  /** Its owner: the user whose process made it (#7390). */
  uid: number;
}

type IdentityRead =
  | { kind: "ok"; identity: FileIdentity }
  | { kind: "missing" }
  | { kind: "io-error"; errorKind: string };

function readIdentity(path: string): IdentityRead {
  try {
    const st = lstatSync(path);
    return {
      kind: "ok",
      identity: { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, uid: st.uid },
    };
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "ENOENT"
      ? { kind: "missing" }
      : { kind: "io-error", errorKind };
  }
}

/** The pid a lock body or a state record names, if any. */
function recordedPid(content: string): number | undefined {
  const text = content.trim();
  if (/^\d+$/.test(text)) return Number(text);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === "object") {
      const pid = (parsed as { pid?: unknown }).pid;
      return typeof pid === "number" ? pid : undefined;
    }
  } catch {
    // Not a record: no pid.
  }
  return undefined;
}

/**
 * Issue #4196 (R6): delete `path` only if it is still the file the caller
 * judged stale. Two starters that both read a dead pid used to race: the second
 * one's unlink removed the fresh file the first had just created. Here the file
 * is renamed aside atomically, and its inode is compared with the one the
 * caller observed before judging it:
 * - same inode (and, when `observed.pid` is given, the same recorded pid):
 *   the renamed file is unlinked, `"unlinked"`;
 * - another inode: a concurrent starter re-created the path, so the file is
 *   linked back (atomic, never replaces) and the renamed name unlinked,
 *   `"restored"`;
 * - the link back fails with EEXIST: a THIRD starter took the path, and the
 *   second starter's file is now reachable only under the renamed name; it is
 *   left there for the caller to report (`daemon-lock-race`), `"left"`;
 * - the path is already gone: `"missing"`.
 * With `observed.mtimeMs` (#7390) another modification time is another file too,
 * because a new lock can get the old one's inode, and the path is looked at once
 * more BEFORE the rename, so a lock finished in the meantime stays on its path.
 * Any other error is thrown for the caller to log as path + code. A process
 * that dies between the rename and the final unlink strands the renamed file;
 * `sweepStrandedStaleFiles` removes it once that process is gone.
 */
export async function unlinkIfStillStale(
  path: string,
  observed: { dev: number; ino: number; mtimeMs?: number; pid?: number }
): Promise<"unlinked" | "restored" | "left" | "missing"> {
  const isObserved = (st: FileIdentity): boolean =>
    st.dev === observed.dev &&
    st.ino === observed.ino &&
    (observed.mtimeMs === undefined || st.mtimeMs === observed.mtimeMs);
  if (observed.mtimeMs !== undefined) {
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now === undefined) return "missing";
    if (!isObserved(now)) return "restored";
  }
  const renamed = `${path}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(path, renamed);
  } catch (error) {
    if (describeErrorKind(error) === "ENOENT") return "missing";
    throw error;
  }
  let same = isObserved(await lstat(renamed));
  if (same && observed.pid !== undefined) {
    const content = await readFile(renamed, "utf-8").catch(() => undefined);
    if (content !== undefined) same = recordedPid(content) === observed.pid;
  }
  if (same) {
    await unlink(renamed);
    return "unlinked";
  }
  try {
    linkSync(renamed, path);
  } catch (error) {
    if (describeErrorKind(error) === "EEXIST") return "left";
    // No hard links on this filesystem: move it back by name instead
    // (Fallback Preservation: never strand the concurrent starter's file).
    renameSync(renamed, path);
    return "restored";
  }
  await unlink(renamed);
  return "restored";
}

/**
 * #4161 (rule 6): remove a lock judged dead, its sidecar first, never another
 * starter's. This daemon's own lock, or no answer: `unlinkIfStillStale`. A lock
 * that names no process has no sidecar of its own (#7390): the one there is bound
 * to another lock file, perhaps a successor's, and stays. `onlyIfAsked`: nothing
 * is removed without the kernel's answer (`unasked`).
 */
async function removeStaleLock(
  judged: FileIdentity,
  pid?: number,
  onlyIfAsked = false
): Promise<Awaited<ReturnType<typeof unlinkIfStillStale>> | "unasked"> {
  const lockPath = configuration.daemonLockFile;
  const dropSidecar = (): void => {
    if (pid !== undefined) removeDaemonLockSidecar(pid);
  };
  if (!daemonLockIsMine()) {
    const outcome = removeFreeLockFile(lockPath, judged, dropSidecar);
    if (outcome !== "unasked" || onlyIfAsked) return outcome;
  }
  dropSidecar();
  const { dev, ino, mtimeMs } = judged;
  return unlinkIfStillStale(lockPath, { dev, ino, mtimeMs, pid });
}

/**
 * Issue #4196 (R6): remove `<file>.stale-<pid>-<hex>` files that a process
 * died holding (between `unlinkIfStillStale`'s rename and unlink). A state
 * file's renamed copy holds the controlToken, so it must not stay behind. Only
 * a dead renamer's file is removed: a live one may still restore it. Returns
 * "path (CODE)" for each one that could not be removed.
 */
export function sweepStrandedStaleFiles(): string[] {
  const problems: string[] = [];
  const dir = dirname(configuration.daemonStateFile);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "ENOENT" ? [] : [`${dir} (${errorKind})`];
  }
  const prefixes = [
    `${basename(configuration.daemonStateFile)}.stale-`,
    `${basename(configuration.daemonLockFile)}.stale-`,
  ];
  for (const name of names) {
    const prefix = prefixes.find(p => name.startsWith(p));
    if (!prefix) continue;
    const match = /^(\d+)-[0-9a-f]+$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    const path = join(dir, name);
    try {
      unlinkSync(path);
    } catch (error) {
      const errorKind = describeErrorKind(error);
      if (errorKind !== "ENOENT") problems.push(`${path} (${errorKind})`);
    }
  }
  return problems;
}

type LockVerdict =
  | { kind: "absent" }
  | { kind: "delete"; identity: FileIdentity; pid?: number }
  | {
      kind: "keep";
      reason: DaemonFileKeptReason;
      pid?: number;
      errorKind?: string;
      detail?: string;
    };

/**
 * Issue #4155 (R8) / #4196 (R1): may the daemon lock file be deleted by this
 * process? A lock naming another LIVE process is never deleted (it may be a
 * successor daemon). An empty or unparseable lock is deleted only once it is
 * ≥10 s old, because `acquireDaemonLock` creates the file empty and writes the
 * pid afterwards — a fresh empty lock is a daemon mid-acquisition. A lock that
 * cannot be read or stat'ed for any reason but ENOENT is kept.
 *
 * #7390: a start and the clean-up both ask this one judge. An old empty lock that
 * a process holds is a start that has not finished, so it is kept as well. The
 * age is taken from before the read: a start that writes its pid after that read
 * knows by its own clock that its file was old then (`makeDaemonLock`).
 */
function judgeLock(
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): LockVerdict {
  const path = configuration.daemonLockFile;
  const askedAt = Date.now();
  const id = readIdentity(path);
  if (id.kind === "missing") return { kind: "absent" };
  if (id.kind === "io-error") {
    return { kind: "keep", reason: "unreadable", errorKind: id.errorKind };
  }
  let content: string;
  try {
    content = readFileSync(path, "utf-8").trim();
  } catch (error) {
    const errorKind = describeErrorKind(error);
    if (errorKind === "ENOENT") return { kind: "absent" };
    return { kind: "keep", reason: "unreadable", errorKind };
  }
  const pid = Number(content);
  if (content.length > 0 && Number.isInteger(pid) && pid > 0) {
    // #4161 (R3, R7): judged by identity; only `dead` lets it go.
    const probed = probeDaemonLock(pid, id.identity, record, lockAtRecordRead);
    if (probed.verdict === "alive") {
      return { kind: "keep", reason: "live-owner", pid };
    }
    if (probed.verdict === "unknown") {
      return {
        kind: "keep",
        reason: "unverifiable",
        pid,
        detail: probed.reason,
      };
    }
    return { kind: "delete", identity: id.identity, pid };
  }
  if (!pastEmptyLockAge(id.identity.mtimeMs, askedAt)) {
    return { kind: "keep", reason: "fresh-empty-lock" };
  }
  // This process's own held lock is no OTHER start's: its shutdown removes it.
  return !daemonLockIsMine() && askLockHolder(path, id.identity) === "held"
    ? { kind: "keep", reason: "being-made" }
    : { kind: "delete", identity: id.identity };
}

/** The "kept" line for a file left in place: path + pid or code only. */
function keptNote(
  label: string,
  path: string,
  verdict: {
    reason: DaemonFileKeptReason;
    pid?: number;
    errorKind?: string;
    detail?: string;
  }
): string {
  switch (verdict.reason) {
    case "live-owner":
      return `${label} kept (left in place): ${path} names live pid ${verdict.pid}`;
    case "unreadable":
      return `${label} kept (left in place): ${path} is unreadable (${verdict.errorKind})`;
    case "fresh-empty-lock":
      return `${label} kept (left in place): ${path} is empty and under ${EMPTY_LOCK_STALE_MS / 1000} s old (a daemon mid-acquisition)`;
    case "being-made":
      return `${label} kept (left in place): ${path} is empty, and a start that has not finished holds it`;
    case "re-created":
      return `${label} kept (left in place): ${path} was re-created by another process`;
    case "unverifiable":
      return `${label} kept (left in place): ${path} names pid ${verdict.pid}, which cannot be verified (${verdict.detail})`;
  }
}

/**
 * Clean up the daemon state file and lock file, and report what was done.
 *
 * Issue #4155 (R8): never delete a state or lock file that names another LIVE
 * process. Both callers used to delete unconditionally: a replaced daemon's
 * shutdown (run.ts cleanupAndShutdown) deleted its live successor's record and
 * lock, and the CLI stale cleanup (controlClient.ts) deleted a live daemon's
 * lock whenever the state file named a dead pid — letting a second daemon start.
 * Stale (dead / own pid) and garbage files are still cleaned.
 *
 * Issue #4196: a file that cannot be read (any error but ENOENT) is kept; every
 * stale unlink goes through `unlinkIfStillStale`; a lost race on the state
 * unlink never skips the lock; and the result says what actually happened.
 * The state record is read ONCE, up front, and stays in scope for the lock
 * branch (#4161 judges the lock with it, K2 D17 A(1)).
 */
export async function clearDaemonState(): Promise<ClearDaemonStateResult> {
  const result: ClearDaemonStateResult = {
    stateRemoved: false,
    lockRemoved: false,
    notes: [],
    raceLeft: [],
  };
  const keep = (
    verdict: { reason: DaemonFileKeptReason; pid?: number },
    note: string
  ): void => {
    result.notes.push(note);
    if (result.keptReason === undefined) {
      result.keptReason = verdict.reason;
      if (verdict.pid !== undefined) result.keptForPid = verdict.pid;
    }
  };
  const statePath = configuration.daemonStateFile;
  const lockPath = configuration.daemonLockFile;

  const removeStale = async (
    label: string,
    path: string,
    identity: FileIdentity,
    pid: number | undefined,
    setRemoved: (removed: boolean) => void
  ): Promise<void> => {
    try {
      const { dev, ino } = identity;
      const outcome = await (path === lockPath
        ? removeStaleLock(identity, pid)
        : unlinkIfStillStale(path, { dev, ino, pid }));
      if (outcome === "unlinked") setRemoved(true);
      if (outcome === "restored") {
        const verdict = { reason: "re-created" as const };
        keep(verdict, keptNote(label, path, verdict));
      }
      if (outcome === "left") result.raceLeft.push(path);
    } catch (error) {
      result.notes.push(
        `${label} could not be removed: ${path} (${describeErrorKind(error)})`
      );
    }
  };

  // The identity first, then the content: a record replaced in between is
  // judged with the old inode, so the unlink below restores it, never deletes it.
  const stateId = readIdentity(statePath);
  const stateRead: DaemonStateReadResult =
    stateId.kind === "missing"
      ? { kind: "missing" }
      : stateId.kind === "io-error"
        ? { kind: "io-error", errorKind: stateId.errorKind }
        : readDaemonStateResultSync();
  // #4161 (D17 A(1)): the lock's file identity in the same step as the record,
  // so the record lends the lock its identity only while the lock is unchanged.
  const lockAtRecordRead = readIdentity(lockPath);
  const statePid =
    stateRead.kind === "ok" &&
    stateRead.record !== null &&
    typeof stateRead.record === "object"
      ? (stateRead.record as { pid?: unknown }).pid
      : undefined;
  // #4161 (R3): a record naming a daemon that is alive OR cannot be verified
  // is kept; only `dead` is removed. Its own pid in its own namespace is dead
  // (R8), so a daemon's own shutdown still removes its record.
  const stateProbe =
    statePid !== undefined
      ? probeDaemonIdentity(
          stateRead.kind === "ok"
            ? (stateRead.record as RecordedIdentity)
            : { pid: statePid }
        )
      : undefined;

  if (stateRead.kind === "io-error") {
    const verdict = {
      reason: "unreadable" as const,
      errorKind: stateRead.errorKind,
    };
    keep(verdict, keptNote("Daemon state file", statePath, verdict));
  } else if (stateProbe !== undefined && stateProbe.verdict !== "dead") {
    const verdict =
      stateProbe.verdict === "alive"
        ? { reason: "live-owner" as const, pid: statePid as number }
        : {
            reason: "unverifiable" as const,
            pid: statePid as number,
            detail: stateProbe.reason,
          };
    keep(verdict, keptNote("Daemon state file", statePath, verdict));
  } else if (stateRead.kind !== "missing" && stateId.kind === "ok") {
    await removeStale(
      "Daemon state file",
      statePath,
      stateId.identity,
      typeof statePid === "number" ? statePid : undefined,
      removed => {
        result.stateRemoved = removed;
      }
    );
  }

  const lock = judgeLock(
    stateRead.kind === "ok" ? stateRead.record : undefined,
    lockAtRecordRead.kind === "ok" ? lockAtRecordRead.identity : undefined
  );
  if (lock.kind === "keep") {
    keep(lock, keptNote("Daemon lock file", lockPath, lock));
  } else if (lock.kind === "delete") {
    await removeStale(
      "Daemon lock file",
      lockPath,
      lock.identity,
      lock.pid,
      removed => {
        result.lockRemoved = removed;
      }
    );
  }

  for (const problem of sweepStrandedStaleFiles()) {
    result.notes.push(`Could not remove a stranded stale file: ${problem}`);
  }
  return result;
}

/** What a start got from `acquireDaemonLock` (#7390). */
export type DaemonLockOutcome =
  | { kind: "acquired"; handle: FileHandle }
  /** A living daemon was seen: this start has nothing to do. */
  | { kind: "running" }
  /** No lock, and no living daemon seen. One line has said why. */
  | { kind: "failed" };

/** What one try to make the lock file gave. */
type MadeLock =
  | { kind: "acquired"; handle: FileHandle }
  /** `gaveWay`: made too late to count on it, and left where it is. */
  | { kind: "exists"; gaveWay: boolean }
  | { kind: "fault"; gaveWay: boolean; errorKind: string };

/**
 * Make the lock file, take the kernel's lock on it, write the pid, and look once
 * more before this start counts itself the owner.
 *
 * The last look (#7390). A start can stall between any two steps, and an empty
 * lock past the age rule may be removed by another start. So this start owns the
 * lock only when (i) the path still names its file, and (ii) it holds the
 * kernel's lock on that file, or the file is still young. (i) alone does not see
 * a remover that took the kernel's lock on this file and stalled right before
 * its unlink. That remover judged the file old while it was still empty, so it
 * has no claim on one that is young after its pid is written, nor on one that
 * this start holds. Else this start gives way and removes nothing, also when
 * its write fails: the remover holds that file.
 *
 * #4161: the daemon holds the kernel's lock on this file while it lives, from
 * before the pid is written, so a lock that names one is held.
 */
async function makeDaemonLock(
  reporter: DaemonFileRaceReporter | undefined
): Promise<MadeLock> {
  const lockPath = configuration.daemonLockFile;
  let handle: FileHandle;
  try {
    // 'wx' ensures we only create if it doesn't exist (atomic lock acquisition)
    handle = await open(lockPath, "wx");
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "EEXIST"
      ? { kind: "exists", gaveWay: false }
      : { kind: "fault", gaveWay: false, errorKind };
  }
  const notHeld = holdLockFile(handle.fd);
  let madeAt = 0;
  const canCountOnIt = (): boolean =>
    notHeld === undefined || !pastEmptyLockAge(madeAt, Date.now());
  let own: FileIdentity;
  try {
    // The time of its making: nobody else writes this file before its pid.
    madeAt = (await handle.stat()).mtimeMs;
    // The pid, fsynced, then the #4161 identity sidecar (temp, fsync, rename): a
    // power cut must not leave a lock with neither (Lead PM).
    await handle.writeFile(String(process.pid));
    await handle.sync();
    own = await handle.stat();
    const onPath = isOnLockPath(own);
    const sure = canCountOnIt();
    if (!onPath || !sure) {
      await handle.close().catch(() => undefined);
      return { kind: "exists", gaveWay: !sure };
    }
  } catch (error) {
    // #4161 (E2): a disk fault, not another daemon: leave no half-made lock.
    const sure = canCountOnIt();
    if (sure) await dropHalfMadeLock(handle, notHeld === undefined);
    else await handle.close().catch(() => undefined);
    return {
      kind: "fault",
      gaveWay: !sure,
      errorKind: describeErrorKind(error),
    };
  }
  if (notHeld !== undefined && process.platform === "linux") {
    warnLockProblem(
      reporter,
      `Daemon lock not held by the kernel: ${lockPath} (${notHeld}); a start in another pid namespace cannot tell whether this daemon lives`
    );
  }
  // The sidecar is bound to this lock file (F1): its fstat, after the body.
  const sidecarError = writeDaemonLockSidecar(own, notHeld === undefined);
  if (sidecarError !== undefined) {
    warnLockProblem(
      reporter,
      `Daemon lock identity sidecar not written: ${daemonLockIdPath()} (${sidecarError})`
    );
  }
  heldDaemonLock = handle;
  for (const problem of sweepStrandedStaleFiles()) {
    warnLockProblem(
      reporter,
      `Could not remove a stranded stale daemon file: ${problem}`
    );
  }
  return { kind: "acquired", handle };
}

/** Is this file, by device and inode, the one at the lock's path now? */
function isOnLockPath(own: FileIdentity): boolean {
  const now = lstatSync(configuration.daemonLockFile, {
    throwIfNoEntry: false,
  });
  return now !== undefined && now.dev === own.dev && now.ino === own.ino;
}

/**
 * Remove the lock file this start made and could not finish; close it. Under the
 * kernel's lock no other start takes this file off its path, so a plain unlink is
 * safe there, and a full disk can refuse a rename to a longer name (#7390).
 * Without it another start may have replaced the file: `unlinkIfStillStale`.
 */
async function dropHalfMadeLock(
  handle: FileHandle,
  held: boolean
): Promise<void> {
  const path = configuration.daemonLockFile;
  try {
    const own = await handle.stat();
    const { dev, ino, mtimeMs } = own;
    if (!held) await unlinkIfStillStale(path, { dev, ino, mtimeMs });
    else if (isOnLockPath(own)) unlinkSync(path);
  } catch {
    // Best effort: the caller reports the fault that matters.
  }
  await handle.close().catch(() => undefined);
}

/** What became of a lock file that was there: gone, or still there and why. */
type SettledLock =
  | { kind: "gone" }
  | { kind: "running" }
  | { kind: "kept"; line: string };

/**
 * Judge the lock at the path as the clean-up does, and remove a dead one. After
 * this start `gaveWay`, a remover may be stalled right before it unlinks the path
 * by name, and only the kernel's lock keeps that file on the path until then. So
 * this start removes nothing without the kernel's answer: with a new lock in its
 * place, the remover would delete a living one.
 */
async function settleExistingLock(
  reporter: DaemonFileRaceReporter | undefined,
  gaveWay: boolean
): Promise<SettledLock> {
  const lockPath = configuration.daemonLockFile;
  const label = "Daemon lock file";
  // #4161 (R7, NEW-4161-1): judged by identity, the state record lending its
  // identity while the lock is unchanged, else the sidecar. The lock's file
  // identity is read before the record.
  const judge = (): LockVerdict => {
    const id = readIdentity(lockPath);
    const record = readDaemonStateResultSync();
    return judgeLock(
      record.kind === "ok" ? record.record : undefined,
      id.kind === "ok" ? id.identity : undefined
    );
  };
  let lock = judge();
  if (lock.kind === "delete") {
    try {
      const outcome = await removeStaleLock(lock.identity, lock.pid, gaveWay);
      if (outcome === "unasked") {
        return {
          kind: "kept",
          line: `${label} kept (left in place): ${lockPath} names no living daemon, but this start needed over ${EMPTY_LOCK_STALE_MS / 1000} s to make its own, and the kernel cannot be asked whether another start is removing it`,
        };
      }
      if (outcome === "left") reportLockRace(reporter, lockPath);
      if (outcome !== "restored") return { kind: "gone" };
    } catch (error) {
      return {
        kind: "kept",
        line: `${label} could not be removed: ${lockPath} (${describeErrorKind(error)})`,
      };
    }
    // Another start's file is there now, or one holds this file: judge again.
    lock = judge();
  }
  if (lock.kind === "absent") return { kind: "gone" };
  if (lock.kind === "delete") {
    return {
      kind: "kept",
      line: keptNote(label, lockPath, { reason: "re-created" }),
    };
  }
  return lock.reason === "live-owner"
    ? { kind: "running" }
    : { kind: "kept", line: keptNote(label, lockPath, lock) };
}

/** #7390: tries that a removed or vanished lock gives back, in one start. */
const MAX_FREE_TRIES = 5;

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 *
 * #7390: the outcome says which of three it was, because only a living daemon
 * that was seen makes "not acquired" a success (`run.ts`, exit 0). Removing a
 * dead lock is not a try: the start makes its own at once, on the last try too.
 * After the last try the last judgement decides, and a start that ends without
 * the lock and without a living daemon has said why in one line.
 *
 * Issue #4196 (R6): a stale lock (dead pid) is removed with `removeStaleLock`,
 * so a starter never deletes the fresh lock a concurrent starter just created.
 * `reporter` (the daemon passes its logger) hears what this function cannot fix:
 * a third starter took the path (two daemons may each hold a lock now), and a
 * lock or stranded stale file it cannot read or remove. Path and code only;
 * without a reporter these lines go to the console.
 */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200,
  reporter?: DaemonFileRaceReporter
): Promise<DaemonLockOutcome> {
  const lockPath = configuration.daemonLockFile;
  let freeTries = MAX_FREE_TRIES;
  let gaveWay = false;
  for (let attempt = 1; ; ) {
    const made = await makeDaemonLock(reporter);
    if (made.kind === "acquired") return made;
    if (made.gaveWay) gaveWay = true;
    const settled: SettledLock =
      made.kind === "fault"
        ? {
            kind: "kept",
            line: `Daemon lock not acquired: ${lockPath} (${made.errorKind})`,
          }
        : await settleExistingLock(reporter, gaveWay);
    if (settled.kind === "gone" && freeTries > 0) {
      freeTries--;
      continue;
    }
    if (attempt >= maxAttempts) {
      if (settled.kind === "running") return settled;
      warnLockProblem(
        reporter,
        settled.kind === "kept"
          ? settled.line
          : // A link to a file that is not there: it exists and it is gone.
            `Daemon lock not acquired: ${lockPath} (ENOENT)`
      );
      return { kind: "failed" };
    }
    await new Promise(resolve =>
      setTimeout(resolve, attempt * delayIncrementMs)
    );
    attempt++;
  }
}

/**
 * Release daemon lock by deleting the lock file and closing its handle, and
 * report what was done (#4196 R2). The lock it judges names this daemon, so no
 * other starter can re-create it before the unlink (the file must be gone first
 * under `O_EXCL`): a plain unlink is enough here. The handle, with the kernel's
 * lock, goes last (#4161), so no start finds this file there and free.
 */
export async function releaseDaemonLock(
  lockHandle: FileHandle
): Promise<ReleaseDaemonLockResult> {
  const result: ReleaseDaemonLockResult = { lockRemoved: false, notes: [] };

  // Issue #4155 (R8): the handle's inode may already have been unlinked and the
  // path re-created by a successor daemon — never delete a lock naming it.
  const lockPath = configuration.daemonLockFile;
  const lock = judgeLock();
  if (lock.kind === "keep") {
    if (lock.pid !== undefined) result.keptForPid = lock.pid;
    result.notes.push(keptNote("Daemon lock file", lockPath, lock));
  } else if (lock.kind === "delete") {
    removeDaemonLockSidecar(lock.pid);
    try {
      await unlink(lockPath);
      result.lockRemoved = true;
    } catch (error) {
      const errorKind = describeErrorKind(error);
      if (errorKind !== "ENOENT") {
        result.notes.push(
          `Daemon lock file could not be removed: ${lockPath} (${errorKind})`
        );
      }
    }
  }
  if (heldDaemonLock === lockHandle) heldDaemonLock = null;
  try {
    await lockHandle.close();
  } catch {
    // The handle may already be closed; the file decision above is what counts.
  }
  return result;
}
