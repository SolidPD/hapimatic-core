// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Clearing one dead login lock folder (issue #7554).
 *
 * A login lock is a FOLDER: whoever makes it holds it, and renews its time every
 * few seconds. A caller here has judged one folder dead by its identity (`dev`,
 * `ino`, `mtimeMs`). Between that look and the removal another process may have
 * taken the lock, so the path can hold a LIVE lock by then. And another program may
 * have looked at the dead lock too, and delete a moment later what stands there. So
 * the dead folder itself keeps the lock's place until nobody acts on an old look (LK20):
 *
 *  1. claim: a folder of our own, named after the dead lock's inode and time, so
 *     one Hapimatic process at a time acts on one dead lock;
 *  2. take the one plain file out where the folder stands, through the opened folder
 *     and never by the path alone. The folder then reads as empty and just renewed;
 *  3. the caller waits, and gives the place back (`giveBackLock`): only the same
 *     folder at the time step 2 left it is removed.
 *
 * Where the file cannot be taken out, the lock is renamed aside instead, looked at,
 * and put back if it is not the folder that was judged. That frees the place at once.
 *
 * Measured with processes racing over dead locks: look-then-delete had two holders
 * at once 161 times in 3,699 acquisitions, the rename 0 in 3,257. Beside a simulated
 * program that deletes late, the rename had 13 in 833 and 22 in 735, these steps 0 in
 * 1,975.
 *
 * Only synchronous `node:fs` calls, so nothing of this process runs between two
 * steps. No link is ever followed. This module imports neither
 * `nativeCredentialLock.ts` nor `leftoverLoginLocks.ts`, which both may use it.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  NotOwnPlaceError,
  openFolder,
  type OwnFolder,
} from "@hapi/protocol/ownFolder";

/** Our claim on a dead lock: `<lock><suffix><ino>-<ms>`. Always empty. */
export const CLEARING_SUFFIX = ".hapimatic-clearing-";
/** A dead lock we moved aside: `<lock><suffix><ino>-<ms>`. */
export const DEAD_SUFFIX = ".hapimatic-dead-";

/** Which folder was judged, and at which renewal. */
export interface LockIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
}

/** A dead lock whose file was taken out, as we left it. */
export interface EmptiedLock extends LockIdentity {
  birthtimeMs: number;
}

/** A test's way in between two steps; a throw counts as that step failing. */
export interface ClearDeadLockSeam {
  beforeClaim?: () => void;
  beforeOpen?: () => void;
  beforeTake?: () => void;
  afterTake?: () => void;
  /** The path that leads to an opened folder, whatever stands at its old path. */
  handlePath?: (fd: number) => string;
  beforeRename?: () => void;
  afterRename?: () => void;
  /** After the look at a folder of ours, before it is opened to be removed. */
  beforeSweep?: () => void;
  /** Once it is opened, before its file is looked for and deleted. */
  duringSweep?: () => void;
}

/** Why a lock was moved aside: this platform gives no path to an opened folder. */
export const NO_HANDLE_PATH = "no path to an opened folder";

export type ClearDeadLockResult =
  /** Its file is gone, the folder keeps the place: wait, then `giveBackLock`. */
  | { result: "emptied"; left: EmptiedLock }
  /** The judged folder is gone. `aside` says why it was moved aside first. */
  | { result: "cleared"; aside?: string }
  /** A claim on it stands: another process is at it, or one ended half way. */
  | { result: "claimed" }
  /** Not the folder that was judged, or not what it may hold: what is there stays. */
  | { result: "changed" }
  /** The judged folder is out of the lock's place, at `path`, but could not be emptied. */
  | { result: "moved"; code: string; path: string; aside?: string }
  /** A step failed (a full disk, no permission) with the lock where it was. */
  | { result: "failed"; code: string };

function codeOf(err: unknown): string {
  return (err as NodeJS.ErrnoException | undefined)?.code ?? String(err);
}

function identityOf(info: Stats): EmptiedLock {
  const { dev, ino, mtimeMs, birthtimeMs } = info;
  return { dev, ino, mtimeMs, birthtimeMs };
}

/** The identity of a real folder at `path`; undefined for anything else. */
function folderAt(path: string): EmptiedLock | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isDirectory() ? identityOf(info) : undefined;
}

/** Whether two looks saw the same folder at the same renewal. */
export function sameLock(
  a: LockIdentity | undefined,
  b: LockIdentity
): boolean {
  return (
    a !== undefined &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeMs === b.mtimeMs
  );
}

/** Our claim on the dead lock `seen` at `lockPath`. */
export function claimPath(lockPath: string, seen: LockIdentity): string {
  return `${lockPath}${CLEARING_SUFFIX}${seen.ino}-${Math.floor(seen.mtimeMs)}`;
}

/**
 * Run `act` while our claim on the dead lock `seen` stands, so one Hapimatic process
 * at a time acts on it; `act` still has to look whether the lock is the one judged.
 * Never throws. A claim that stands is never removed here: a second process that saw
 * the same old claim could then remove the fresh one.
 */
export function underClaim<T>(
  lockPath: string,
  seen: LockIdentity,
  act: () => T,
  beforeClaim?: () => void
): T | { result: "claimed" } | { result: "failed"; code: string } {
  const claim = claimPath(lockPath, seen);
  try {
    beforeClaim?.();
    mkdirSync(claim, { mode: 0o700 });
  } catch (err) {
    const code = codeOf(err);
    return code === "EEXIST"
      ? { result: "claimed" }
      : { result: "failed", code };
  }
  try {
    return act();
  } catch (err) {
    return { result: "failed", code: codeOf(err) };
  } finally {
    try {
      rmdirSync(claim);
    } catch {
      // It stands until the pass, or a later look of the lock module, removes it.
    }
  }
}

/**
 * Remove a folder of ours, or a dead lock already moved aside, when it is still the one
 * the caller judged (`seen`) and is empty or holds one plain file. False when it holds
 * anything else, or when something else stands at `path` by now.
 *
 * Like the main step it is opened without following a link, and its file is deleted
 * through what was opened, so a folder that is swapped meanwhile keeps its file (#7606).
 */
function removeFolder(
  path: string,
  seen: LockIdentity,
  seam: ClearDeadLockSeam = {}
): boolean {
  seam.beforeSweep?.();
  let folder: OwnFolder;
  try {
    folder = openFolder(path);
  } catch (err) {
    if (err instanceof NotOwnPlaceError) return false;
    throw err;
  }
  try {
    if (!sameLock(identityOf(folder.info), seen)) return false;
    seam.duringSweep?.();
    const entries = readdirSync(folder.inside, { withFileTypes: true });
    if (entries.length > 1) return false;
    if (entries.length === 1) {
      if (!entries[0].isFile()) return false;
      unlinkSync(folder.at(entries[0].name));
    }
  } finally {
    folder.close();
  }
  // By its path, which follows no link and takes only an empty folder.
  rmdirSync(path);
  return true;
}

/**
 * Clear the dead lock folder at `lockPath`, provided it is still the one the
 * caller judged (`seen`) and holds one plain file. After `emptied` the caller waits
 * and calls `giveBackLock`. Never throws.
 */
export function clearDeadLock(
  lockPath: string,
  seen: LockIdentity,
  seam: ClearDeadLockSeam = {}
): ClearDeadLockResult {
  return underClaim(
    lockPath,
    seen,
    () => {
      const taken = takeOutFile(lockPath, seen, seam);
      if (taken.result !== "unable") return taken;
      const outcome = moveAside(lockPath, seen, seam);
      return outcome.result === "cleared" || outcome.result === "moved"
        ? { ...outcome, aside: taken.why }
        : outcome;
    },
    seam.beforeClaim
  );
}

/**
 * Take the one plain file out of the dead lock where it stands. The folder is opened
 * without following a link, and the file is deleted through that handle, so a path
 * that was swapped meanwhile never turns the delete against a file elsewhere.
 */
function takeOutFile(
  lockPath: string,
  seen: LockIdentity,
  seam: ClearDeadLockSeam
):
  | { result: "emptied"; left: EmptiedLock }
  | { result: "changed" }
  | { result: "unable"; why: string } {
  seam.beforeOpen?.();
  let fd: number;
  try {
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = constants;
    fd = openSync(lockPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (err) {
    const why = codeOf(err);
    // Gone, or a link or a file by now.
    return ["ENOENT", "ENOTDIR", "ELOOP"].includes(why)
      ? { result: "changed" }
      : { result: "unable", why };
  }
  try {
    if (!sameLock(identityOf(fstatSync(fd)), seen)) {
      return { result: "changed" };
    }
    const inside = seam.handlePath?.(fd) ?? `/proc/self/fd/${fd}`;
    const there = statSync(inside, { throwIfNoEntry: false });
    if (there?.ino !== seen.ino || there.dev !== seen.dev) {
      return { result: "unable", why: NO_HANDLE_PATH };
    }
    seam.beforeTake?.();
    const entries = readdirSync(inside, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isFile()) {
      return { result: "changed" };
    }
    try {
      unlinkSync(join(inside, entries[0].name));
    } catch (err) {
      return { result: "unable", why: codeOf(err) };
    }
    seam.afterTake?.();
    const info = fstatSync(fd);
    const left = identityOf(info);
    // A delete gives a folder one new time in both places. When they differ, a holder
    // that only slept has renewed its lock since: it is that holder's.
    return info.mtimeMs === info.ctimeMs && sameLock(folderAt(lockPath), left)
      ? { result: "emptied", left }
      : { result: "changed" };
  } finally {
    closeSync(fd);
  }
}

/**
 * Give the place of an emptied lock back: remove the folder, if it is still the one
 * we left, at the time we left it. `cleared` when it is gone, by us or by another
 * process; `changed` when its holder woke and renewed it. Never throws.
 */
export function giveBackLock(
  lockPath: string,
  left: EmptiedLock
):
  | { result: "cleared" }
  | { result: "changed" }
  | { result: "failed"; code: string } {
  try {
    const now = folderAt(lockPath);
    if (sameLock(now, left)) rmdirSync(lockPath);
    // A file system may give a new folder the number of the one just deleted.
    else if (now?.ino === left.ino && now.birthtimeMs === left.birthtimeMs) {
      return { result: "changed" };
    }
    return { result: "cleared" };
  } catch (err) {
    const code = codeOf(err);
    if (code === "ENOENT") return { result: "cleared" };
    return code === "ENOTEMPTY"
      ? { result: "changed" }
      : { result: "failed", code };
  }
}

/** Rename the lock aside, look at what was moved, and remove it. */
function moveAside(
  lockPath: string,
  seen: LockIdentity,
  seam: ClearDeadLockSeam
): ClearDeadLockResult {
  const moved = `${lockPath}${DEAD_SUFFIX}${seen.ino}-${Math.floor(seen.mtimeMs)}`;
  if (!sameLock(folderAt(lockPath), seen)) return { result: "changed" };
  seam.beforeRename?.();
  try {
    renameSync(lockPath, moved);
  } catch (err) {
    const code = codeOf(err);
    return ["ENOENT", "EEXIST", "ENOTEMPTY"].includes(code)
      ? { result: "changed" }
      : { result: "failed", code };
  }
  seam.afterRename?.();
  if (sameLock(folderAt(moved), seen)) {
    try {
      if (removeFolder(moved, seen, seam)) return { result: "cleared" };
    } catch (err) {
      return { result: "moved", code: codeOf(err), path: moved };
    }
  }
  // Not the folder that was judged, or no longer what it held: it goes back,
  // but never over a lock another process took meanwhile.
  if (lstatSync(lockPath, { throwIfNoEntry: false }) === undefined) {
    renameSync(moved, lockPath);
  }
  return { result: "changed" };
}

/**
 * Remove a folder of our own (a claim or a moved lock) that a crash left, when it
 * is still the one the caller judged and is empty or holds one plain file. Never throws.
 */
export function removeOwnLeftover(
  path: string,
  seen: LockIdentity,
  seam: ClearDeadLockSeam = {}
): ClearDeadLockResult {
  try {
    return sameLock(folderAt(path), seen) && removeFolder(path, seen, seam)
      ? { result: "cleared" }
      : { result: "changed" };
  } catch (err) {
    return { result: "failed", code: codeOf(err) };
  }
}

/**
 * Whether the save lock at `lockPath` is blocked by a leftover: a real folder,
 * older than `staleMs`, that lists an entry (LK14). An empty one is not: whoever
 * wants the lock clears it. A folder that cannot be read is not either, so a
 * failed listing never stops a renewal.
 */
export function saveLockBlocked(lockPath: string, staleMs: number): boolean {
  try {
    const seen = folderAt(lockPath);
    return (
      seen !== undefined &&
      Date.now() - seen.mtimeMs > staleMs &&
      readdirSync(lockPath).length > 0
    );
  } catch {
    return false;
  }
}
