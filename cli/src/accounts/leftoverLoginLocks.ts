// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The pass that removes leftover login lock folders (issue #7554, LK1 to LK17).
 *
 * Claude Code and Hapimatic guard a login with lock folders in the account's
 * folder. A process that ends at a bad moment can leave one behind. Hapimatic
 * clears none that holds a file, and Claude Code (2.1.354) only the first of the
 * two below. So the machine's rotator daemon removes them, under these conditions:
 *
 *  - two names only, `.oauth_refresh.lock` and `.storage-write.lock`, and only
 *    when the folder holds exactly one plain file (an empty one is left to
 *    whoever wants the lock; a folder with any other content is left alone and
 *    said once; a link, a file or an unreadable folder in its place is passed over);
 *  - two readings of this pass, at least two minutes apart by the RUNNING clock,
 *    show the same folder at the same time, and that time is over ten minutes old;
 *  - right before the removal the folder is watched for ten seconds. A living
 *    holder renews its lock every five seconds, so an awake one is seen whatever
 *    the clocks did over a sleep. A gap in the watch means: not in this pass.
 *
 * The file goes first. The empty folder keeps the lock's place for two seconds more,
 * so a program that looked at the dead lock and deletes late meets nobody's lock (LK20).
 *
 * What a crash of this pass leaves carries one of two name endings of our own
 * (`deadLoginLock.ts`) and is swept by the same readings. The program's own
 * `.set-aside-*` folders are never touched. No link is followed.
 */

import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type ClearDeadLockResult,
  CLEARING_SUFFIX,
  DEAD_SUFFIX,
  type EmptiedLock,
  NO_HANDLE_PATH,
  clearDeadLock,
  giveBackLock,
  removeOwnLeftover,
  sameLock,
  type ClearDeadLockSeam,
  type LockIdentity,
} from "@/accounts/deadLoginLock";
import {
  NATIVE_REFRESH_LOCK_NAME,
  NATIVE_STORAGE_WRITE_LOCK_NAME,
} from "@/accounts/nativeCredentialLock";
import { logger } from "@/ui/logger";

/** The only two lock names this pass removes (LK1). */
const LOCK_NAMES = [
  NATIVE_REFRESH_LOCK_NAME,
  NATIVE_STORAGE_WRITE_LOCK_NAME,
] as const;
/** The least running time between the two readings (LK4). */
const READINGS_APART_MS = 2 * 60_000;
/** A lock younger than this is never removed (LK4). */
const MIN_AGE_MS = 10 * 60_000;
/** The watch right before a removal (LK17): ten looks, one second apart. */
const WATCH_LOOKS = 10;
const WATCH_STEP_MS = 1_000;
/** A longer gap between two looks may hide a sleep, so the watch proves nothing. */
const WATCH_MAX_GAP_MS = 4_000;

/**
 * How long an emptied lock folder keeps its place (LK20). The longest time from a look
 * to the delete in 13,527 tries of an ordinary program on a loaded machine was 12 ms.
 */
const HOLD_MS = 2_000;

/** One removed leftover lock. */
export interface RemovedLeftoverLock {
  accountUuid: string;
  /** The lock folder's name. */
  name: string;
  /** Its age at the removal. */
  ageMs: number;
}

/** What one pass removed, for the count on the machine's health view. */
export interface LeftoverLocksRemovedEvent {
  removed: number;
  /** Epoch ms of the pass. */
  at: number;
}

export interface LeftoverLoginLockPassDeps {
  /** A clock that does not count time asleep, where the platform has one. */
  runningClock: () => number;
  /** The time of day, epoch ms. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** A test's way into the clearing steps. */
  seam?: ClearDeadLockSeam;
}

const PRODUCTION_DEPS: LeftoverLoginLockPassDeps = {
  runningClock: () => performance.now(),
  now: () => Date.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/**
 * The switch (LK7): on unless `HAPI_LEFTOVER_LOGIN_LOCK_PASS` is `0`, `false`,
 * `no` or `off` (any case).
 */
export function leftoverLoginLockPassEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return !["0", "false", "no", "off"].includes(
    env.HAPI_LEFTOVER_LOGIN_LOCK_PASS?.toLowerCase() ?? ""
  );
}

let removalListener: ((event: LeftoverLocksRemovedEvent) => void) | undefined;

/** Hear of every pass that removed something. One listener; returns the way out. */
export function onLeftoverLockRemoved(
  listener: (event: LeftoverLocksRemovedEvent) => void
): () => void {
  removalListener = listener;
  return () => {
    if (removalListener === listener) removalListener = undefined;
  };
}

/** A folder this pass has seen, from its first reading on. */
interface Reading extends LockIdentity {
  path: string;
  accountUuid: string;
  /** A folder of our own (a claim, or a lock moved aside), not a login lock. */
  own: boolean;
  firstRunningMs: number;
  /** It was already said that this folder stays. */
  said: boolean;
}

/** A real folder's identity and entries; undefined when it is anything else or unreadable. */
async function look(
  path: string
): Promise<{ identity: LockIdentity; entries: Dirent[] } | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return undefined;
    const { dev, ino, mtimeMs } = info;
    const entries = await readdir(path, { withFileTypes: true });
    return { identity: { dev, ino, mtimeMs }, entries };
  } catch {
    return undefined;
  }
}

function isOwnName(name: string): boolean {
  return LOCK_NAMES.some(
    lock =>
      name.startsWith(lock + CLEARING_SUFFIX) ||
      name.startsWith(lock + DEAD_SUFFIX)
  );
}

/** The pass. One instance lives as long as its daemon: it keeps the readings. */
export class LeftoverLoginLockPass {
  private readonly deps: LeftoverLoginLockPassDeps;
  /** The switch, read once: a change takes a daemon restart. */
  private readonly enabled = leftoverLoginLockPassEnabled();
  private readings = new Map<string, Reading>();
  private saidNoHandlePath = false;

  constructor(deps: LeftoverLoginLockPassDeps = PRODUCTION_DEPS) {
    this.deps = deps;
    if (!this.enabled) {
      logger.info("[LEFTOVER_LOCK] off (HAPI_LEFTOVER_LOGIN_LOCK_PASS)");
    }
  }

  /** One pass over the account folders `dirs`; returns the login locks it removed. */
  async run(dirs: Iterable<string>): Promise<RemovedLeftoverLock[]> {
    if (!this.enabled) return [];
    const due = await this.watch(await this.read(dirs));
    const removed: RemovedLeftoverLock[] = [];
    const emptied: { reading: Reading; left: EmptiedLock }[] = [];
    // Locks first, then our own leftovers: a claim that stands is swept after its
    // lock was left, so only a LATER pass can claim that lock again.
    for (const reading of due.filter(r => !r.own)) {
      const outcome = clearDeadLock(reading.path, reading, this.deps.seam);
      if (outcome.result === "emptied") {
        emptied.push({ reading, left: outcome.left });
      } else if (this.settle(reading, outcome)) {
        removed.push(this.removedLock(reading));
      }
    }
    if (emptied.length > 0) {
      // One wait for all of them: each empty folder keeps its lock's place (LK20).
      await this.deps.sleep(HOLD_MS);
      for (const { reading, left } of emptied) {
        if (this.settle(reading, giveBackLock(reading.path, left))) {
          removed.push(this.removedLock(reading));
        }
      }
    }
    for (const reading of due.filter(r => r.own)) {
      const outcome = removeOwnLeftover(reading.path, reading);
      if (outcome.result === "failed") {
        this.sayFailed(reading, outcome.code);
      } else {
        this.readings.delete(reading.path);
        logger.debug(
          `[LEFTOVER_LOCK] sweep of ${this.describe(reading)}: ${outcome.result}`
        );
      }
    }
    if (removed.length > 0) {
      try {
        removalListener?.({ removed: removed.length, at: this.deps.now() });
      } catch (err) {
        logger.debug(`[LEFTOVER_LOCK] the count's listener failed: ${err}`);
      }
    }
    return removed;
  }

  /** Read every candidate once; returns those that are due for the watch. */
  private async read(dirs: Iterable<string>): Promise<Reading[]> {
    const next = new Map<string, Reading>();
    const due: Reading[] = [];
    for (const dir of dirs) {
      // A linked account folder is somebody else's folder: left alone.
      const names = (await look(dir))?.entries.map(e => e.name) ?? [];
      for (const name of names) {
        const own = isOwnName(name);
        if (!own && !LOCK_NAMES.some(lock => lock === name)) continue;
        const path = join(dir, name);
        const seen = await look(path);
        // An empty lock is not this pass's business; an empty folder of ours is.
        if (!seen || (!own && seen.entries.length === 0)) continue;
        const known = this.readings.get(path);
        const reading: Reading =
          known && sameLock(seen.identity, known)
            ? known
            : {
                ...seen.identity,
                path,
                accountUuid: basename(dir),
                own,
                firstRunningMs: this.deps.runningClock(),
                said: false,
              };
        next.set(path, reading);
        // A moved folder that could not be swept is not watched again each tick:
        // only a change of it, or a new daemon, tries once more. A claim is swept
        // on every pass, because its lock stays for as long as the claim stands.
        const moved = LOCK_NAMES.some(l => name.startsWith(l + DEAD_SUFFIX));
        if (moved && reading.said) continue;
        if (
          this.deps.runningClock() - reading.firstRunningMs <
            READINGS_APART_MS ||
          this.deps.now() - reading.mtimeMs <= MIN_AGE_MS
        ) {
          continue;
        }
        const onePlainFile =
          seen.entries.length === 1 && seen.entries[0].isFile();
        if (onePlainFile || (own && seen.entries.length === 0)) {
          due.push(reading);
        } else if (!reading.said) {
          reading.said = true;
          this.report(
            reading,
            "left",
            " in place",
            ": it does not hold exactly one plain file"
          );
        }
      }
    }
    this.readings = next;
    return due;
  }

  /**
   * Watch the due folders together (LK17). A folder that changes loses its
   * readings. A gap or a clock that goes back ends the watch for this pass and
   * keeps the readings, so the next pass watches again.
   */
  private async watch(due: Reading[]): Promise<Reading[]> {
    let still = due;
    let running = this.deps.runningClock();
    let wall = this.deps.now();
    for (let i = 0; i < WATCH_LOOKS && still.length > 0; i++) {
      await this.deps.sleep(WATCH_STEP_MS);
      const gaps = [this.deps.runningClock() - running, this.deps.now() - wall];
      running += gaps[0];
      wall += gaps[1];
      if (gaps.some(gap => gap < 0 || gap > WATCH_MAX_GAP_MS)) {
        logger.info(
          `[LEFTOVER_LOCK] the watch over ${still.length} folder(s) had a gap; the next pass watches again`
        );
        return [];
      }
      const unchanged: Reading[] = [];
      for (const reading of still) {
        if (sameLock((await look(reading.path))?.identity, reading)) {
          unchanged.push(reading);
        } else {
          this.readings.delete(reading.path);
        }
      }
      still = unchanged;
    }
    return still;
  }

  /** Say and note how one clearing ended; true when the lock no longer stands there. */
  private settle(
    reading: Reading,
    outcome: Exclude<ClearDeadLockResult, { result: "emptied" }>
  ): boolean {
    if (outcome.result === "claimed") return false;
    if (outcome.result === "failed") {
      this.sayFailed(reading, outcome.code);
      return false;
    }
    this.readings.delete(reading.path);
    if (outcome.result === "changed") return false;
    // A lock moved aside is gone from its place too, so it counts (LK18).
    if (outcome.result === "moved") this.keepMoved(reading, outcome);
    else this.report(reading, "removed", "");
    if (outcome.aside === NO_HANDLE_PATH && !this.saidNoHandlePath) {
      this.saidNoHandlePath = true;
      logger.info(
        `[LEFTOVER_LOCK] ${NO_HANDLE_PATH} on this platform: a lock is moved aside instead, which frees its place at once`
      );
    }
    return true;
  }

  private removedLock(reading: Reading): RemovedLeftoverLock {
    const { path, accountUuid, mtimeMs } = reading;
    return {
      accountUuid,
      name: basename(path),
      ageMs: this.deps.now() - mtimeMs,
    };
  }

  /** The folder's name and its account's short id; never a content. */
  private describe(reading: Reading): string {
    return `${basename(reading.path)} of ${reading.accountUuid.slice(0, 8)}`;
  }

  /**
   * A lock that was moved aside but could not be emptied: said here, once. Its
   * reading is kept as said, so the sweep leaves it until it changes.
   */
  private keepMoved(
    reading: Reading,
    outcome: Extract<ClearDeadLockResult, { result: "moved" }>
  ): void {
    this.report(
      reading,
      "moved",
      " out of the way",
      `: it could not be emptied (${outcome.code})`
    );
    const { path } = outcome;
    this.readings.set(path, { ...reading, path, own: true, said: true });
  }

  /** Say once for that folder that a step of its removal failed. */
  private sayFailed(reading: Reading, code: string): void {
    if (reading.said) return;
    reading.said = true;
    logger.warn(
      `[LEFTOVER_LOCK] the removal of ${this.describe(reading)} failed: ${code}`
    );
  }

  /** One log line and one error-log row for a folder removed, moved or left (LK5, LK6, LK18). */
  private report(
    reading: Reading,
    what: "removed" | "moved" | "left",
    where: string,
    why = ""
  ): void {
    const minutes = Math.round((this.deps.now() - reading.mtimeMs) / 60_000);
    const message = `[LEFTOVER_LOCK] ${what} ${this.describe(reading)}${where}, ${minutes} min old${why}`;
    logger.warn(message);
    logger.reportError({
      message,
      category: "accounts",
      severity: "warn",
      context: JSON.stringify({
        account: reading.accountUuid.slice(0, 8),
        name: basename(reading.path),
        ageMinutes: minutes,
        what,
      }),
    });
  }
}
