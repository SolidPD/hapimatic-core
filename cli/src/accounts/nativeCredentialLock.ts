// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Native Claude Code's credential locks, taken from Hapimatic (issue #5020).
 *
 * Every Hapimatic writer of an account's isolated `.credentials.json` must join
 * the lock protocol native Claude Code already uses on that dir, because native
 * is a writer too: it refreshes the account's token in-session and saves the
 * rotated pair back to the same file. Hapimatic's own `.rotate.lock` and
 * `.recovery.lock` (`machineRotator.ts`) are invisible to native, so before
 * #5020 a Hapimatic rotation and a native refresh could present the same refresh
 * token at the same moment, and a Hapimatic rename could be lost under native's
 * read-modify-write.
 *
 * What native does, seen from outside on Claude Code 2.1.354 (2026-12-22, #7554: a
 * closed box with a made-up login and no network; names and times of folders only;
 * `claude -p` on Linux). `scripts/claude-login-lock-check-v1.py` repeats most of it on a
 * later version (not the empty save lock, the filled second one, or a fresh filled one):
 *  - To refresh, it makes the folder `<dir>/.oauth_refresh.lock`, then
 *    `<realpath(dir)>.lock`, then the file `.oauth_refresh.lock.owner`, renews the time
 *    of both folders every 5 s, and removes them in reverse.
 *  - While another holds either folder it tries 6 times in about 8 s, sends nothing and
 *    goes on with the old access token. It clears an empty one once it is 60 s old.
 *  - To save, it holds `<dir>/.storage-write.lock` for under 0.1 s, inside the other two,
 *    and clears an empty one after about 15 s. While another holds it, native, which
 *    has sent its refresh by then, waits about 23 s and does not save. So this lock is
 *    held only around local file reads and writes, never around a network call.
 *  - It moves an old first lock that holds a file to `.set-aside-*` and leaves it there;
 *    a filled second or third one it does not clear.
 *  - Not known: whether it looks again before it clears a dead lock, whether an owner file
 *    ever lets it take a lock over sooner (not seen), an interactive session, macOS.
 *
 * What is published (https://code.claude.com/docs/en/changelog, and the error page,
 * https://code.claude.com/docs/en/errors, "Could not refresh your login"): a refresh lock
 * that another process holds gives an error to try again (2.1.248); logouts beside an
 * older build on the same machine (2.1.277); requests failing for up to a minute after
 * the other process was killed in mid-refresh (2.1.282); a rare failure when two sessions
 * recover a lock a crashed process left (2.1.285); leftover `.oauth_refresh.lock.owner.tmp.*`
 * files (2.1.325); a leftover first lock with a file in it (2.1.354).
 *
 * A lock is a FOLDER made with `mkdir`: exactly one maker wins, the rest get `EEXIST`.
 * This module makes the same folders with the same times and writes no owner file.
 *
 * Lock order (machine-global, per account; never taken in another order):
 *   `.recovery.lock` → `.rotate.lock` → `.oauth_refresh.lock` (+ legacy)
 *   → `.storage-write.lock` → the account store's own file lock.
 * Native takes `.oauth_refresh.lock` before `.storage-write.lock` too. None of
 * these locks is re-entrant: a holder must not take one it already holds.
 */

import {
  closeSync,
  constants,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type LockIdentity,
  claimPath,
  sameLock,
  underClaim,
} from "@/accounts/deadLoginLock";
import { FileLockTimeoutError } from "@/utils/fileLock";
import { logger } from "@/ui/logger";

/** Native's refresh lock, inside the account's config dir. */
export const NATIVE_REFRESH_LOCK_NAME = ".oauth_refresh.lock";
/** Native's storage-write lock, inside the account's config dir. */
export const NATIVE_STORAGE_WRITE_LOCK_NAME = ".storage-write.lock";

/** Timing budgets for one native-format lock. All values in ms. */
export interface NativeLockBudgets {
  /** A lock whose mtime is older than this is presumed abandoned and reaped. */
  staleMs: number;
  /** How often the holder refreshes the lock's mtime. */
  heartbeatMs: number;
  /** How long a waiter tries to acquire before giving up. */
  waitMs: number;
  /** Retry delay bounds (uniform jitter between them). */
  minRetryMs: number;
  maxRetryMs: number;
  /** How long a dead lock is watched before it is taken over ({@link stillMsOf}). */
  stillMs?: number;
  /** How long a lock taken over is proved before it is believed ({@link proofMsOf}). */
  proofMs?: number;
  /** A test's clock and its way in between two steps. */
  testSeam?: {
    /** A clock that does not count time asleep, where the platform has one. */
    now?: () => number;
    afterMake?: () => void;
    afterLook?: () => void;
    beforeClaim?: () => void;
    beforeTake?: () => void;
    duringProof?: () => void;
  };
}

/**
 * How long a dead lock must be seen unchanged before it is taken over: two heartbeats,
 * so a holder that woke from a sleep is seen renewing it (10 s and 7.5 s in production).
 * For exactly as long a holder is certain of its lock after a renewal ({@link certainlyOurs}).
 * So everybody who takes one lock must bring the same heartbeat and stale time for it.
 */
export function stillMsOf(b: NativeLockBudgets): number {
  return b.stillMs ?? Math.min(2 * b.heartbeatMs, b.staleMs / 2);
}

/**
 * How long a lock that was just taken over must stay ours before it is believed (2 s in
 * production): longer than another program needs from its look at the dead lock to its
 * delete, and far less than the stale time, so nobody takes our lock for dead meanwhile.
 */
export function proofMsOf(b: NativeLockBudgets): number {
  return b.proofMs ?? Math.min(2_000, b.staleMs / 3);
}

/**
 * The refresh lock: the age at which native clears a dead one and the pace at which it
 * renews its own, both as seen from outside (top of this file). The 30 s wait covers one
 * native refresh (one OAuth round trip plus its save) with room to spare.
 */
export const NATIVE_REFRESH_LOCK_BUDGETS: NativeLockBudgets = {
  staleMs: 60_000,
  heartbeatMs: 5_000,
  waitMs: 30_000,
  minRetryMs: 1_000,
  maxRetryMs: 2_000,
};

/** The storage-write lock: the age at which native clears a dead one, as seen from outside. */
export const NATIVE_STORAGE_WRITE_LOCK_BUDGETS: NativeLockBudgets = {
  staleMs: 15_000,
  heartbeatMs: 5_000,
  waitMs: 10_000,
  minRetryMs: 100,
  maxRetryMs: 1_000,
};

/** Budgets for both locks (a test seam; production uses the constants above). */
export interface NativeLockBudgetSet {
  refresh: NativeLockBudgets;
  storageWrite: NativeLockBudgets;
}

export const NATIVE_LOCK_BUDGETS: NativeLockBudgetSet = {
  refresh: NATIVE_REFRESH_LOCK_BUDGETS,
  storageWrite: NATIVE_STORAGE_WRITE_LOCK_BUDGETS,
};

/**
 * How long a rotation keeps retrying its credentials write once its OAuth
 * refresh has succeeded (#5058, ruling A2). The rotation holds `.rotate.lock`
 * and native's refresh lock throughout, so no native refresh can present the
 * consumed token meanwhile. The deadline is checked before each attempt, so
 * the bound is this value plus at most one attempt's wait.
 */
export const POST_REFRESH_WRITE_DEADLINE_MS = 60_000;

/**
 * One post-refresh storage-write attempt waits past the lock's stale time
 * (#5058). The plain wait is 10 s against a 15 s stale time, so a lock whose
 * holder died less than 5 s before the wait started cannot be reaped inside
 * one wait and the write throws `FileLockTimeoutError`. Waiting the stale time
 * plus a margin (20 s in production) reaps such a lock and lands the write.
 * Every other writer keeps {@link NATIVE_STORAGE_WRITE_LOCK_BUDGETS}.
 */
export function postRefreshStorageWriteAttempt(
  b: NativeLockBudgets
): NativeLockBudgets {
  const margin = Math.max(2 * b.maxRetryMs, Math.ceil(b.staleMs / 3));
  return { ...b, waitMs: Math.max(b.waitMs, b.staleMs + margin) };
}

/** A claim older than this belongs to a process that ended half way. */
const OLD_CLAIM_MS = 60_000;

function jitter(b: NativeLockBudgets): number {
  return b.minRetryMs + Math.random() * (b.maxRetryMs - b.minRetryMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** A held native-format lock. */
interface HeldDirLock {
  release: () => Promise<void>;
}

/** What the looks at one busy lock have seen so far. */
interface Watch extends LockIdentity {
  /** How long it was seen unchanged. */
  watchedMs: number;
  lastLookAt: number;
  /** When it was last seen dead. */
  deadAt?: number;
}

/** The folder as our last renewal left it, and the running clock right before it. */
interface Renewal extends LockIdentity {
  runningAt: number;
}

/**
 * One entry for each busy lock path. It outlives one call, because the second lock is
 * looked at once per round, and a caller may wait less than the watch takes.
 */
const watches = new Map<string, Watch>();

function runningNow(b: NativeLockBudgets): number {
  return b.testSeam?.now?.() ?? performance.now();
}

function identityOf({ dev, ino, mtimeMs }: Stats): LockIdentity {
  return { dev, ino, mtimeMs };
}

function coded(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/**
 * Note one more look at a busy lock. A gap in which the machine may have slept adds
 * nothing to the time it was watched; any change of the lock starts it again.
 */
function noteLook(
  lockPath: string,
  seen: LockIdentity,
  dead: boolean,
  budgets: NativeLockBudgets
): Watch {
  const now = runningNow(budgets);
  const known = watches.get(lockPath);
  const watch: Watch = { ...seen, watchedMs: 0, lastLookAt: now };
  watch.deadAt = dead ? now : known?.deadAt;
  if (known && sameLock(known, seen)) {
    const gap = now - known.lastLookAt;
    const counts = gap >= 0 && gap <= Math.max(250, 0.4 * stillMsOf(budgets));
    watch.watchedMs = known.watchedMs + (counts ? gap : 0);
  }
  watches.set(lockPath, watch);
  return watch;
}

/**
 * One attempt to take the lock directory `lockPath`. Returns the held lock, or `null`
 * when another process holds it, or it is not yet known to be dead. A dead lock that is
 * empty is taken over where it stands (LK21). One that is no folder or holds an entry
 * throws (`ENOTDIR`, `ENOTEMPTY`): only the leftover pass removes a filled one.
 */
async function tryAcquireDirLock(
  lockPath: string,
  budgets: NativeLockBudgets
): Promise<HeldDirLock | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 0700 like the credentials dir it guards (native's mode is umask-default).
      mkdirSync(lockPath, { mode: 0o700 });
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw err;
      const info = lstatSync(lockPath, { throwIfNoEntry: false });
      if (!info) continue; // released meanwhile
      const seen = identityOf(info);
      const dead = Date.now() - seen.mtimeMs > budgets.staleMs;
      const { watchedMs } = noteLook(lockPath, seen, dead, budgets);
      if (!dead) return null;
      budgets.testSeam?.afterLook?.();
      if (!info.isDirectory()) throw coded("ENOTDIR", `no folder: ${lockPath}`);
      if (holdsAnEntry(lockPath)) {
        throw coded("ENOTEMPTY", `a dead lock with an entry: ${lockPath}`);
      }
      return watchedMs < stillMsOf(budgets)
        ? null
        : takeOver(lockPath, seen, budgets);
    }
    return holdNew(lockPath, budgets);
  }
  return null;
}

/** Whether opening a lock folder failed because it is gone, or a link or a file by now. */
function isGone(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

/** Whether a dead lock lists an entry; one that is gone meanwhile does not. */
function holdsAnEntry(lockPath: string): boolean {
  try {
    return readdirSync(lockPath).length > 0;
  } catch (err) {
    if (errCode(err) === "ENOENT") return false;
    throw err;
  }
}

/** Open a lock folder, never through a link. */
function openLock(lockPath: string): number {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = constants;
  return openSync(lockPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
}

/** The marks below one millisecond: two microseconds apart, because Node keeps whole ones only. */
const RENEWAL_MARKS = 500;
/** Grows with each renewal of this process; its start differs between processes. */
let renewals = Math.floor(Math.random() * RENEWAL_MARKS);

/**
 * The time (in seconds) that a renewal gives a lock: the wall clock's millisecond, by which
 * everybody judges the lock's age, and below it a mark that grows with each renewal. Whoever
 * watches the lock knows a renewal by a new time alone, and a wall clock that was set back by
 * the time between two renewals shows the same millisecond twice (#7554). The mark comes
 * back after five hundred renewals, far longer than anybody watches.
 */
function renewalTime(): number {
  renewals = (renewals + 1) % RENEWAL_MARKS;
  return (Date.now() + renewals / RENEWAL_MARKS) / 1_000;
}

/** Set the lock's time through its open handle; returns the folder as it is then. */
function renew(fd: number): LockIdentity {
  const now = renewalTime();
  futimesSync(fd, now, now);
  return identityOf(fstatSync(fd));
}

/** Hold the folder we just made at `lockPath`. */
async function holdNew(
  lockPath: string,
  budgets: NativeLockBudgets
): Promise<HeldDirLock | null> {
  const deadAt = watches.get(lockPath)?.deadAt;
  watches.delete(lockPath);
  let fd: number;
  try {
    budgets.testSeam?.afterMake?.();
    fd = openLock(lockPath);
  } catch (err) {
    // A late delete took it already: busy, and the next look sees what is there.
    if (isGone(errCode(err))) return null;
    // Without a handle there is no holder, so no lock may stay behind either.
    rmdirSync(lockPath);
    throw err;
  }
  // Where a dead lock stood a moment ago, another program's late delete may still come.
  const recent =
    deadAt !== undefined &&
    runningNow(budgets) - deadAt < 2 * proofMsOf(budgets);
  return recent
    ? holdIfProved(lockPath, fd, budgets)
    : holdDirLock(lockPath, fd, budgets);
}

/**
 * Take over the dead, empty lock `seen` (LK21): under our claim, renew that same folder
 * through an open handle, then prove that it stays ours. Its place is never free, and
 * nothing is renamed, put back or deleted, so a lock another process took is not touched.
 */
async function takeOver(
  lockPath: string,
  seen: LockIdentity,
  budgets: NativeLockBudgets
): Promise<HeldDirLock | null> {
  const outcome = underClaim(
    lockPath,
    seen,
    () => {
      const fd = openLock(lockPath);
      let taken = false;
      try {
        budgets.testSeam?.beforeTake?.();
        if (
          !sameLock(identityOf(fstatSync(fd)), seen) ||
          readdirSync(lockPath).length > 0
        ) {
          return { result: "changed" } as const;
        }
        renew(fd);
        taken = true;
        return { result: "taken", fd } as const;
      } finally {
        if (!taken) closeSync(fd);
      }
    },
    budgets.testSeam?.beforeClaim
  );
  if (outcome.result === "claimed") dropOldClaim(claimPath(lockPath, seen));
  if (outcome.result === "failed") {
    // Gone, or a link or a file by now: busy, and the next look sees what it is.
    if (isGone(outcome.code)) return null;
    throw coded(outcome.code, `a dead lock could not be taken: ${lockPath}`);
  }
  if (outcome.result !== "taken") return null;
  const held = await holdIfProved(lockPath, outcome.fd, budgets);
  if (held) {
    logger.warn(
      `[NATIVE_LOCK] took over a dead lock at ${lockPath} (last renewed ${Math.round((Date.now() - seen.mtimeMs) / 1000)} s ago)`
    );
  }
  return held;
}

/**
 * Remove a claim whose process ended half way, so that a LATER look can claim. The pass
 * sweeps such claims too, but not beside the second lock, and it does not run on every
 * machine. Between the two calls here a fresh claim can take the old one's place; if it is
 * removed, the look at the dead folder and the proof still keep two holders apart.
 */
function dropOldClaim(claim: string): void {
  try {
    if (Date.now() - lstatSync(claim).mtimeMs > OLD_CLAIM_MS) rmdirSync(claim);
  } catch {
    // Gone meanwhile, or not ours to remove.
  }
}

/** Hold the lock behind `fd` if, after the proof, it still stands as we leave it here. */
async function holdIfProved(
  lockPath: string,
  fd: number,
  budgets: NativeLockBudgets
): Promise<HeldDirLock | null> {
  let proved = false;
  let ours: LockIdentity | undefined;
  try {
    ours = identityOf(fstatSync(fd));
    ours = renew(fd);
    await sleep(proofMsOf(budgets));
    budgets.testSeam?.duringProof?.();
    const now = lstatSync(lockPath, { throwIfNoEntry: false });
    proved = now !== undefined && sameLock(identityOf(now), ours);
    if (proved) watches.delete(lockPath);
  } catch (err) {
    // No lock may stay behind that nobody renews.
    try {
      if (ours) removeIf(lockPath, there => sameLock(there, ours!));
    } catch {
      // It is dead after its stale time, like any other.
    }
    throw err;
  } finally {
    if (!proved) closeSync(fd);
  }
  return proved ? holdDirLock(lockPath, fd, budgets) : null;
}

/** Remove the lock if `isOurs` says so of what stands there. False: another one stands there. */
function removeIf(
  lockPath: string,
  isOurs: (there: LockIdentity) => boolean
): boolean {
  const there = lstatSync(lockPath, { throwIfNoEntry: false });
  if (there && !isOurs(identityOf(there))) return false;
  if (there) rmdirSync(lockPath);
  return true;
}

/**
 * Whether the folder `there` is certainly still the one we last renewed as `ours`. What makes
 * it certain is the watch, not the age: none of us takes a lock over before seeing it unchanged
 * for {@link stillMsOf} on the running clock, so for that long after our renewal it is ours,
 * whatever time it shows (a file put in or taken out changes that) and however the wall clock is
 * moved. Later only our own last time proves it. Another program may not watch, but it makes a
 * new folder, and that is told apart here.
 */
function certainlyOurs(
  there: LockIdentity,
  ours: Renewal,
  budgets: NativeLockBudgets
): boolean {
  return (
    sameLock({ ...there, mtimeMs: ours.mtimeMs }, ours) &&
    (there.mtimeMs === ours.mtimeMs ||
      runningNow(budgets) - ours.runningAt < stillMsOf(budgets))
  );
}

/**
 * Hold the lock folder behind `fd`: renew it until it is released, and remove it then only
 * if it was certainly ours at every look. A process that stood still for longer than others
 * watch a dead lock may find its own taken: a new folder at the path, or the SAME folder,
 * taken over where it stands (LK21). It cannot always tell that from a file that came and
 * went, or from the clean-up pass at work. So it goes on renewing the folder it has, which
 * does the next holder no harm (that one is certain by its own renewals), and leaves the
 * removal to it.
 * A search over the orders of these steps chose this rule (#7554): giving up the renewal, or
 * taking such a change for our own, each let an awake holder lose its lock.
 */
function holdDirLock(
  lockPath: string,
  fd: number,
  budgets: NativeLockBudgets
): HeldDirLock {
  const note = (look: () => LockIdentity): Renewal => {
    const runningAt = runningNow(budgets);
    return { ...look(), runningAt };
  };
  // Until our first renewal here only the folder's own time proves it.
  let ours: Renewal = { ...identityOf(fstatSync(fd)), runningAt: -Infinity };
  /** Whether it was certainly ours at every look so far; never true again once it was not. */
  let certain = true;
  // Synchronous: a renewal still under way when the handle is closed could otherwise
  // reach another file that got the handle's number.
  const beat = (): void => {
    try {
      certain &&= certainlyOurs(identityOf(fstatSync(fd)), ours, budgets);
      ours = note(() => renew(fd));
    } catch {
      try {
        const here = lstatSync(lockPath, { throwIfNoEntry: false });
        if (!here || !certain) return;
        if (!certainlyOurs(identityOf(here), ours, budgets)) return;
        ours = note(() => {
          const now = renewalTime();
          utimesSync(lockPath, now, now);
          return identityOf(lstatSync(lockPath));
        });
      } catch {
        // The next beat tries again.
      }
    }
  };
  beat();
  const heartbeat = setInterval(beat, budgets.heartbeatMs);
  heartbeat.unref?.();
  return {
    // Never throws: a throw of the second lock's release would skip the first one's.
    release: async () => {
      clearInterval(heartbeat);
      try {
        const mine = (there: LockIdentity): boolean =>
          certain && certainlyOurs(there, ours, budgets);
        if (!removeIf(lockPath, mine)) {
          logger.warn(
            `[NATIVE_LOCK] not removing ${lockPath}: it may be another holder's (we stood still while we held it)`
          );
        }
      } catch (err) {
        if (errCode(err) !== "ENOENT") {
          logger.warn(
            `[NATIVE_LOCK] release of ${lockPath} failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      try {
        closeSync(fd);
      } catch {
        // Closed already.
      }
    },
  };
}

/**
 * Take the lock directory `lockPath`, waiting up to `budgets.waitMs`. Throws
 * {@link FileLockTimeoutError} when the wait runs out. An abandoned lock that
 * holds a file, or is none, is busy here, not an error (#7554, LK8): only the leftover pass
 * (`leftoverLoginLocks.ts`) removes one. The legacy lock is not taken through
 * this function, so there it still throws and the caller goes on without it.
 */
async function acquireDirLock(
  lockPath: string,
  budgets: NativeLockBudgets
): Promise<HeldDirLock> {
  const deadline = Date.now() + budgets.waitMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    const held = await tryAcquireDirLock(lockPath, budgets).catch(err => {
      if (["ENOTEMPTY", "ENOTDIR"].includes(errCode(err) ?? "")) return null;
      throw err;
    });
    if (held) return held;
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(lockPath, attempts, budgets.waitMs);
    }
    await sleep(Math.min(jitter(budgets), Math.max(0, deadline - Date.now())));
  }
}

/** Native's legacy refresh-lock path: `<realpath(dir)>.lock`. */
export async function legacyRefreshLockPath(dir: string): Promise<string> {
  return `${await realpath(dir).catch(() => dir)}.lock`;
}

/**
 * Run `fn` while holding native's refresh lock for the config dir `dir` (the
 * primary `<dir>/.oauth_refresh.lock` and the legacy `<realpath(dir)>.lock`),
 * so neither a native refresh nor another Hapimatic writer can present or
 * replace the account's refresh token meanwhile. Mirrors native's acquisition:
 * primary first; a busy legacy lock releases the primary and retries (never
 * hold one while waiting on the other); a legacy lock that cannot be created
 * for any other reason is skipped, as native does. Throws
 * {@link FileLockTimeoutError} when both cannot be held within the wait budget.
 */
export async function withNativeRefreshLock<T>(
  dir: string,
  fn: () => Promise<T>,
  budgets: NativeLockBudgets = NATIVE_REFRESH_LOCK_BUDGETS
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const primaryPath = join(dir, NATIVE_REFRESH_LOCK_NAME);
  const legacyPath = await legacyRefreshLockPath(dir);
  const deadline = Date.now() + budgets.waitMs;
  let attempts = 0;
  for (;;) {
    attempts++;
    const remaining = Math.max(0, deadline - Date.now());
    const primary = await acquireDirLock(primaryPath, {
      ...budgets,
      waitMs: remaining,
    });
    try {
      // What an ended program left of its own. No living one owns it while we hold the lock.
      unlinkSync(`${primaryPath}.owner`);
    } catch {
      // There is none, or it stays.
    }
    let legacy: HeldDirLock | null = null;
    let legacyBusy = false;
    try {
      legacy = await tryAcquireDirLock(legacyPath, budgets);
      legacyBusy = legacy === null;
    } catch (err) {
      logger.warn(
        `[NATIVE_LOCK] legacy refresh lock ${legacyPath} unavailable; continuing with the primary lock only: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (legacyBusy) {
      await primary.release();
      if (Date.now() >= deadline) {
        throw new FileLockTimeoutError(legacyPath, attempts, budgets.waitMs);
      }
      await sleep(
        Math.min(jitter(budgets), Math.max(0, deadline - Date.now()))
      );
      continue;
    }
    try {
      return await fn();
    } finally {
      if (legacy) await legacy.release();
      await primary.release();
    }
  }
}

/**
 * Run `fn` while holding native's storage-write lock for the config dir `dir`
 * (`<dir>/.storage-write.lock`): native's read-modify-write save and a
 * Hapimatic write of `.credentials.json` never interleave. Throws
 * {@link FileLockTimeoutError} when the lock cannot be taken in time.
 */
export async function withNativeStorageWriteLock<T>(
  dir: string,
  fn: () => Promise<T>,
  budgets: NativeLockBudgets = NATIVE_STORAGE_WRITE_LOCK_BUDGETS
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const held = await acquireDirLock(
    join(dir, NATIVE_STORAGE_WRITE_LOCK_NAME),
    budgets
  );
  try {
    return await fn();
  } finally {
    await held.release();
  }
}
