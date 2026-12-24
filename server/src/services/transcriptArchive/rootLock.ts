// SPDX-License-Identifier: AGPL-3.0-only
import { constants as fsConstants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  errorCode,
  isGone,
  nodeArchiveFs,
  type ArchiveFs,
} from "./archiveStore";

/**
 * The one-archiver-per-root lock (#7056 R8), `<root>/hapimatic-v1/.lock`: the
 * repo's O_EXCL-lockfile pattern (`server/src/porter/fileLock.ts`: create new,
 * refresh the holder's mtime through its own descriptor, ownership-checked
 * release), held for the archiver's lifetime. A lock is reaped when its mtime
 * is older than {@link LOCK_STALE_MS} or when its holder, on this host, is no
 * longer a live process (what a kernel flock gives on death).
 *
 * The root is likely a network mount, so every call here is asynchronous and
 * goes through the {@link ArchiveFs} seam: a mount that stops answering holds
 * one worker thread, never the server's event loop.
 */

export const LOCK_FILE = ".lock";
/** A lock whose holder has not refreshed it this long is stale. */
export const LOCK_STALE_MS = 120_000;
const LOCK_HEARTBEAT_MS = 30_000;
const LOCK_MODE = 0o600;

export interface RootLock {
  readonly path: string;
  /** True while the file at the lock path is still this holder's; refreshes it. Throws when that cannot be read. */
  stillHeld(): Promise<boolean>;
  /** Ownership-checked release. Never throws. */
  release(): Promise<void>;
}

export interface RootLockOptions {
  fs?: ArchiveFs;
  isAlive?: (pid: number) => boolean;
  staleMs?: number;
  heartbeatMs?: number;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

/** The lock's live holder is on another machine, so nothing on this one is archived. */
export class LockHeldElsewhereError extends Error {}

/** Whether the lock at `path` may be reaped; `gone` when it went away meanwhile. */
async function lockState(
  fs: ArchiveFs,
  path: string,
  opts: RootLockOptions
): Promise<"held" | "elsewhere" | "stale" | "gone"> {
  let text: string;
  try {
    const st = await fs.lstat(path);
    if (Date.now() - st.mtimeMs > (opts.staleMs ?? LOCK_STALE_MS))
      return "stale";
    if (!st.isFile()) return "held";
    text = await fs.readFile(path);
  } catch (err) {
    if (isGone(err)) return "gone";
    throw err;
  }
  try {
    const holder = JSON.parse(text) as { pid?: unknown; host?: unknown };
    if (typeof holder.host === "string" && holder.host !== hostname())
      return "elsewhere";
    const dead =
      typeof holder.pid === "number" && !(opts.isAlive ?? pidAlive)(holder.pid);
    return dead ? "stale" : "held";
  } catch {
    return "held"; // its holder is still writing it
  }
}

/**
 * Takes `<layoutDir>/.lock`. Null only when another live holder on this machine
 * has it; a holder on another one throws {@link LockHeldElsewhereError}, and any
 * other failure throws too, so it is never reported as somebody else's lock.
 */
export async function acquireRootLock(
  layoutDir: string,
  opts: RootLockOptions = {}
): Promise<RootLock | null> {
  const fs = opts.fs ?? nodeArchiveFs;
  const path = join(layoutDir, LOCK_FILE);
  const create = (): Promise<FileHandle | null> =>
    fs
      .open(
        path,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          fsConstants.O_NOFOLLOW,
        LOCK_MODE
      )
      .catch(err => {
        if (errorCode(err) === "EEXIST") return null;
        throw err;
      });
  let fh = await create();
  if (!fh) {
    const state = await lockState(fs, path, opts);
    if (state === "held") return null;
    if (state === "elsewhere") throw new LockHeldElsewhereError("lock held");
    // A lock that went away is not unlinked: what is there now is another's.
    if (state === "stale") {
      await fs.unlink(path).catch(err => {
        if (!isGone(err)) throw err; // another reaper won
      });
    }
    fh = await create();
    if (!fh) return null;
  }
  const own = fh;
  let mine: Stats;
  try {
    await own.chmod(LOCK_MODE);
    await own.writeFile(
      `${JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() })}\n`
    );
    await own.sync();
    mine = await own.stat();
  } catch (err) {
    await own.close().catch(() => undefined);
    await fs.unlink(path).catch(() => undefined);
    throw err;
  }
  let released = false;
  let refreshing = false;
  const refresh = async (): Promise<void> => {
    if (released || refreshing) return; // at most one refresh waits on the root
    refreshing = true;
    try {
      const now = new Date();
      await own.utimes(now, now);
    } finally {
      refreshing = false;
    }
  };
  const isMine = async (): Promise<boolean> => {
    const cur = await fs.lstat(path);
    return cur.ino === mine.ino && cur.dev === mine.dev;
  };
  const heartbeat = setInterval(() => {
    refresh().catch(() => undefined); // the next stillHeld() reports it
  }, opts.heartbeatMs ?? LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  return {
    path,
    async stillHeld(): Promise<boolean> {
      if (released) return false;
      try {
        if (!(await isMine())) return false;
      } catch (err) {
        if (isGone(err)) return false;
        throw err;
      }
      await refresh();
      return !released;
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        if (await isMine()) await fs.unlink(path);
      } catch {
        // already gone
      }
      await own.close().catch(() => undefined);
    },
  };
}
