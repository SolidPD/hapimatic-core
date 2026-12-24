// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Session Store
 *
 * Manages persistence of session state to a JSON file.
 * Provides atomic operations with file locking to prevent race conditions.
 */

import { constants as fsConstants, existsSync, mkdirSync } from "node:fs";
import type { Stats } from "node:fs";
import {
  access,
  copyFile,
  link,
  lstat,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { openOwnFileHandle, openOwnFolder } from "@hapi/protocol/ownFolder";
import { logger } from "@/ui/logger";
import type {
  PersistedSession,
  SessionStoreData,
  SessionStoreOptions,
  SessionStatus,
} from "./types";
import { CURRENT_SCHEMA_VERSION, DEFAULT_STORE_DATA } from "./types";

/** A side file larger than this is rotated before the next append (#4320 R2). */
export const PRUNED_SIDE_FILE_ROTATE_BYTES = 5 * 1024 * 1024;

/**
 * How long a pruned record stays restorable (#4320 R2, R5): side-file lines
 * younger than this are never rotated out, and the Codex-home GC keeps the
 * home of a session pruned within this window.
 */
export const PRUNED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A store, side-file or lock temp file older than this is a crash leftover (#4320 R2). */
export const STALE_TEMP_MS = 10 * 60 * 1000;

/**
 * The store lock's stale bound: a lock is abandoned when its content names a
 * time older than this, or, with no readable time, when its mtime is older
 * (#4320, Lead PM ruling at the test stage). The cleanup script that shares
 * the lock uses the same 30 s.
 */
export const LOCK_STALE_MS = 30_000;

/**
 * How long a writer waits for the store lock before it gives up (#7416, Lead
 * PM ruling Q-A): the stale bound plus a third, 40 s. Every honest hold is
 * shorter than {@link LOCK_STALE_MS}, because a longer one is reaped, so no
 * single honest hold outlasts the wait, and a lock whose holder died just
 * before the wait began is reaped inside one wait. The lock is not fair: a
 * run of honest holds lasting 40 s can still use up the wait. The same rule as
 * `postRefreshStorageWriteAttempt` (`accounts/nativeCredentialLock.ts`,
 * #5058). The margin also covers a wall-clock step back (about 2.7 s on WSL2)
 * while the lock's content time is judged. Known cost: behind a dead holder's
 * fresh lock, a remove may outlast the hub's 30 s cleanup RPC, and the daemon
 * finishes it after. `scripts/cleanup-stale-session-state.ts` keeps its own
 * wait.
 */
export const LOCK_WAIT_MS = LOCK_STALE_MS + Math.ceil(LOCK_STALE_MS / 3);

/**
 * The shortest and longest random pause between two looks at a held store
 * lock (#7416). A fixed pause woke the waiters of one process in lockstep: one
 * took the lock and the rest slept again, about one writer per process per
 * pause, while a hold lasts about 1 ms.
 */
export const LOCK_RETRY_MIN_MS = 5;
export const LOCK_RETRY_MAX_MS = 50;

/**
 * How many lock creates that fail with an error other than EEXIST (a missing
 * folder, a full disk) are tried before the error is thrown (#7416): such an
 * error is never waited out for {@link LOCK_WAIT_MS}.
 */
export const LOCK_ERROR_RETRIES = 50;

/**
 * A random pause before the next look at the store lock, capped at the time
 * left (#7416).
 */
function lockRetryPause(deadline: number): Promise<void> {
  const pause =
    LOCK_RETRY_MIN_MS + Math.random() * (LOCK_RETRY_MAX_MS - LOCK_RETRY_MIN_MS);
  const ms = Math.min(pause, Math.max(0, deadline - performance.now()));
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** One line of the prune side file (#4320 R2). */
export interface PrunedSideFileEntry {
  prunedAt: string;
  reason: string;
  record: PersistedSession;
}

/**
 * What the Codex-home GC may treat as recently pruned (#4320 R5): the ids
 * pruned within the retention window, or `keep-all` when the side file cannot
 * be trusted to name them (the GC then removes nothing this pass).
 */
export type RecentlyPrunedIds =
  | { kind: "ids"; ids: Set<string> }
  | { kind: "keep-all"; why: string };

/**
 * The prune side file beside a store: `sessions-state.json` →
 * `sessions-state.pruned.jsonl` (#4320 R2).
 */
export function prunedSideFilePath(storePath: string): string {
  const dir = dirname(storePath);
  const base = basename(storePath).replace(/\.json$/, "");
  return join(dir, `${base}.pruned.jsonl`);
}

/** `YYYYMMDDTHHMMSSZ` for the prune backup's name. */
function compactUtcStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

export class SessionStore {
  private readonly storePath: string;
  private readonly lockPath: string;
  private readonly createIfMissing: boolean;

  constructor(options: SessionStoreOptions) {
    this.storePath = options.storePath;
    this.lockPath = `${options.storePath}.lock`;
    this.createIfMissing = options.createIfMissing ?? true;

    // Ensure directory exists
    const dir = dirname(this.storePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  /**
   * Save a new session or update an existing one
   */
  async save(session: PersistedSession): Promise<void> {
    await this.withLock(async () => {
      const data = await this.readStore();
      const existingIndex = data.sessions.findIndex(
        s => s.hapiSessionId === session.hapiSessionId
      );

      if (existingIndex >= 0) {
        data.sessions[existingIndex] = session;
        logger.debug(
          `[SessionStore] Updated session: ${session.hapiSessionId}`
        );
      } else {
        data.sessions.push(session);
        logger.debug(
          `[SessionStore] Added new session: ${session.hapiSessionId}`
        );
      }

      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
    });
  }

  /**
   * Save multiple sessions at once (batch operation)
   */
  async saveAll(sessions: PersistedSession[]): Promise<void> {
    if (sessions.length === 0) return;

    await this.withLock(async () => {
      const data = await this.readStore();

      for (const session of sessions) {
        const existingIndex = data.sessions.findIndex(
          s => s.hapiSessionId === session.hapiSessionId
        );

        if (existingIndex >= 0) {
          data.sessions[existingIndex] = session;
        } else {
          data.sessions.push(session);
        }
      }

      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      logger.debug(`[SessionStore] Saved ${sessions.length} sessions`);
    });
  }

  /**
   * Like {@link saveAll}, but a record that is no longer in the store is
   * skipped, never re-inserted (#4320 R4). A caller that writes back a snapshot
   * taken earlier uses this, so a record another writer removed meanwhile (a
   * delete or a prune) stays removed. Returns the ids that were skipped.
   *
   * The stored `pendingKill` always wins (#4453): the snapshot was read before
   * the lock, so it can miss a mark that was set since, or still hold one that a
   * respawn has dropped.
   */
  async updateExisting(sessions: PersistedSession[]): Promise<string[]> {
    if (sessions.length === 0) return [];

    return await this.withLock(async () => {
      const data = await this.readStore();
      const skipped: string[] = [];
      let updated = 0;

      for (const session of sessions) {
        const existingIndex = data.sessions.findIndex(
          s => s.hapiSessionId === session.hapiSessionId
        );
        const stored = data.sessions[existingIndex];
        if (stored) {
          const { pendingKill: _snapshot, ...rest } = session;
          data.sessions[existingIndex] = stored.pendingKill
            ? { ...rest, pendingKill: stored.pendingKill }
            : rest;
          updated++;
        } else {
          skipped.push(session.hapiSessionId);
        }
      }

      if (updated > 0) {
        data.updatedAt = new Date().toISOString();
        await this.writeStore(data);
      }
      logger.debug(
        `[SessionStore] Updated ${updated} sessions, skipped ${skipped.length} absent`
      );
      return skipped;
    });
  }

  /**
   * Remove every record `select` names a reason for (#4320 Task 1(b)), only in
   * the prune's `apply` mode. Under the lock, in this order: a strict read (a
   * missing or unparseable store throws, so nothing is removed from a store
   * that could not be read); if nothing is selected, nothing is written; the
   * first prune beside this store copies a byte-exact
   * `<store>.bak-prune-<YYYYMMDDTHHMMSSZ>`; the removed records are appended to
   * `sideFile`; then the kept records are written. A failure at any step
   * throws before the store is rewritten, so a removed record is always in the
   * side file (or the backup) before it leaves the store.
   */
  async prune(
    select: (session: PersistedSession) => string | null,
    sideFile: string
  ): Promise<Array<{ id: string; reason: string }>> {
    return await this.withLock(async () => {
      const data = await this.readStoreStrict();
      const removed: Array<{ record: PersistedSession; reason: string }> = [];
      const kept: PersistedSession[] = [];
      for (const session of data.sessions) {
        const reason = select(session);
        if (reason) {
          removed.push({ record: session, reason });
        } else {
          kept.push(session);
        }
      }
      if (removed.length === 0) return [];

      const now = new Date();
      if (!(await this.hasPruneBackup())) {
        await this.writePruneBackup(now);
      }
      await this.appendPrunedRecords(sideFile, removed, now);

      data.sessions = kept;
      data.updatedAt = now.toISOString();
      await this.writeStore(data);
      logger.debug(`[SessionStore] Pruned ${removed.length} sessions`);
      return removed.map(r => ({
        id: r.record.hapiSessionId,
        reason: r.reason,
      }));
    });
  }

  /**
   * The ids pruned within {@link PRUNED_RETENTION_MS} of `now`, read from the
   * side file, for the Codex-home GC (#4320 R5). An absent side file names no
   * id, unless a prune backup is beside the store (then the side file was lost
   * and every dir is kept). A malformed LAST line is skipped, because a crash
   * mid-append leaves its records in the store (and the next prune removes
   * that line before it writes, so it never sits mid-file); any other
   * unparseable line keeps every dir.
   */
  async recentlyPrunedIds(now: number): Promise<RecentlyPrunedIds> {
    const sideFile = prunedSideFilePath(this.storePath);
    let content: string;
    try {
      content = await readFile(sideFile, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { kind: "keep-all", why: `side file unreadable: ${error}` };
      }
      if (await this.hasPruneBackup()) {
        return {
          kind: "keep-all",
          why: "a prune backup is beside the store but the side file is absent",
        };
      }
      return { kind: "ids", ids: new Set() };
    }

    const lines = content.split("\n").filter(l => l.trim() !== "");
    const ids = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      let entry: PrunedSideFileEntry | null = null;
      try {
        const parsed = JSON.parse(lines[i]!) as Partial<PrunedSideFileEntry>;
        if (
          typeof parsed.prunedAt === "string" &&
          typeof parsed.record?.hapiSessionId === "string"
        ) {
          entry = parsed as PrunedSideFileEntry;
        }
      } catch {
        entry = null;
      }
      if (!entry) {
        if (i === lines.length - 1) continue;
        return {
          kind: "keep-all",
          why: `side file line ${i + 1} does not parse`,
        };
      }
      const prunedAt = Date.parse(entry.prunedAt);
      if (Number.isNaN(prunedAt) || now - prunedAt < PRUNED_RETENTION_MS) {
        ids.add(entry.record.hapiSessionId);
      }
    }
    return { kind: "ids", ids };
  }

  /**
   * Remove store, side-file and lock temp files older than
   * {@link STALE_TEMP_MS} (#4320 R2): leftovers of a writer that died between
   * its temp write and its rename, or of a lock create that died before its
   * link. Under the lock, so a live writer's temp file is never removed; a lock
   * temp is never read as a lock, because only the exact lock path is.
   * Returns how many were removed.
   */
  async sweepStaleTemps(): Promise<number> {
    return await this.withLock(async () => {
      const dir = dirname(this.storePath);
      const sideBase = basename(prunedSideFilePath(this.storePath));
      const prefixes = [
        `${basename(this.storePath)}.tmp-`,
        `${sideBase}.tmp-`,
        `${sideBase}.1.tmp-`,
        `${basename(this.lockPath)}.tmp-`,
      ];
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return 0;
      }
      let removedCount = 0;
      for (const name of names) {
        if (!prefixes.some(p => name.startsWith(p))) continue;
        const path = join(dir, name);
        try {
          const info = await stat(path);
          if (Date.now() - info.mtimeMs > STALE_TEMP_MS) {
            await unlink(path);
            removedCount++;
          }
        } catch {
          // gone already, or unreadable: leave it for the next sweep
        }
      }
      if (removedCount > 0) {
        logger.info(
          `[SessionStore] Removed ${removedCount} stale temp file(s)`
        );
      }
      return removedCount;
    });
  }

  /**
   * Remove a session by its HAPI session ID
   */
  async remove(hapiSessionId: string): Promise<boolean> {
    return await this.withLock(async () => {
      const data = await this.readStore();
      const initialLength = data.sessions.length;
      data.sessions = data.sessions.filter(
        s => s.hapiSessionId !== hapiSessionId
      );

      if (data.sessions.length < initialLength) {
        data.updatedAt = new Date().toISOString();
        await this.writeStore(data);
        logger.debug(`[SessionStore] Removed session: ${hapiSessionId}`);
        return true;
      }

      logger.debug(
        `[SessionStore] Session not found for removal: ${hapiSessionId}`
      );
      return false;
    });
  }

  /**
   * Get all persisted sessions
   */
  async getAll(): Promise<PersistedSession[]> {
    const data = await this.readStore();
    return [...data.sessions];
  }

  /**
   * All persisted sessions, read strictly (#4320 Task 1(d)): a missing or
   * unparseable store THROWS instead of reading as empty, and no `.corrupted`
   * backup is written. For callers that would act destructively on an empty
   * read (the Codex-home GC, the prune).
   */
  async getAllStrict(): Promise<PersistedSession[]> {
    const data = await this.readStoreStrict();
    return [...data.sessions];
  }

  /**
   * Get a specific session by HAPI session ID
   */
  async get(hapiSessionId: string): Promise<PersistedSession | null> {
    const data = await this.readStore();
    return data.sessions.find(s => s.hapiSessionId === hapiSessionId) ?? null;
  }

  /**
   * Update the Claude session ID for a session
   * Called when Claude reports its session ID via hook
   */
  async updateClaudeSessionId(
    hapiSessionId: string,
    claudeSessionId: string
  ): Promise<boolean> {
    return await this.withLock(async () => {
      const data = await this.readStore();
      const session = data.sessions.find(
        s => s.hapiSessionId === hapiSessionId
      );

      if (!session) {
        logger.debug(
          `[SessionStore] Session not found for Claude ID update: ${hapiSessionId}`
        );
        return false;
      }

      session.claudeSessionId = claudeSessionId;
      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      logger.debug(
        `[SessionStore] Updated Claude session ID for ${hapiSessionId}: ${claudeSessionId}`
      );
      return true;
    });
  }

  /**
   * Update the Codex session ID for a session (#1082).
   * Mirror of updateClaudeSessionId — called when a daemon-started codex session
   * discovers its codex session id (via the id-delivery wire in sessionTracker),
   * so daemon-restart recovery can thread it into the respawned wrapper for
   * findCodexResumeFile-based resume.
   */
  async updateCodexSessionId(
    hapiSessionId: string,
    codexSessionId: string
  ): Promise<boolean> {
    return await this.withLock(async () => {
      const data = await this.readStore();
      const session = data.sessions.find(
        s => s.hapiSessionId === hapiSessionId
      );

      if (!session) {
        logger.debug(
          `[SessionStore] Session not found for Codex ID update: ${hapiSessionId}`
        );
        return false;
      }

      session.codexSessionId = codexSessionId;
      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      logger.debug(
        `[SessionStore] Updated Codex session ID for ${hapiSessionId}: ${codexSessionId}`
      );
      return true;
    });
  }

  /**
   * Update the status of a session
   */
  async updateStatus(
    hapiSessionId: string,
    status: SessionStatus
  ): Promise<boolean> {
    return await this.withLock(async () => {
      const data = await this.readStore();
      const session = data.sessions.find(
        s => s.hapiSessionId === hapiSessionId
      );

      if (!session) {
        logger.debug(
          `[SessionStore] Session not found for status update: ${hapiSessionId}`
        );
        return false;
      }

      session.status = status;
      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      logger.debug(
        `[SessionStore] Updated status for ${hapiSessionId}: ${status}`
      );
      return true;
    });
  }

  /**
   * Issue #4453: record that the window of this session is still to be ended. A
   * record that is marked keeps its first mark. Answers false when the record is
   * gone; it is never put back.
   */
  async markPendingKill(
    hapiSessionId: string,
    reason: string
  ): Promise<boolean> {
    return await this.changeExisting(hapiSessionId, session => {
      session.pendingKill ??= { since: new Date().toISOString(), reason };
    });
  }

  /** Issue #4453: drop the mark of {@link markPendingKill}, and nothing else. */
  async clearPendingKill(hapiSessionId: string): Promise<boolean> {
    return await this.changeExisting(hapiSessionId, session => {
      delete session.pendingKill;
    });
  }

  /** Change one record under the lock. False, and no write, when it is gone. */
  private async changeExisting(
    hapiSessionId: string,
    change: (session: PersistedSession) => void
  ): Promise<boolean> {
    return await this.withLock(async () => {
      const data = await this.readStore();
      const session = data.sessions.find(
        s => s.hapiSessionId === hapiSessionId
      );
      if (!session) return false;
      change(session);
      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      return true;
    });
  }

  /**
   * Mark all sessions as offline (called on startup before recovery)
   */
  async markAllOffline(): Promise<void> {
    await this.withLock(async () => {
      const data = await this.readStore();
      for (const session of data.sessions) {
        session.status = "offline";
      }
      data.updatedAt = new Date().toISOString();
      await this.writeStore(data);
      logger.debug(
        `[SessionStore] Marked ${data.sessions.length} sessions as offline`
      );
    });
  }

  /**
   * Clear all sessions (for testing or reset)
   */
  async clear(): Promise<void> {
    await this.withLock(async () => {
      const data = {
        ...DEFAULT_STORE_DATA,
        sessions: [], // Deep copy - don't share the array reference
        updatedAt: new Date().toISOString(),
      };
      await this.writeStore(data);
      logger.debug("[SessionStore] Cleared all sessions");
    });
  }

  /**
   * Get count of sessions
   */
  async count(): Promise<number> {
    const data = await this.readStore();
    return data.sessions.length;
  }

  /**
   * Check if store file exists
   */
  exists(): boolean {
    return existsSync(this.storePath);
  }

  // ==================== Private Methods ====================

  private async readStore(): Promise<SessionStoreData> {
    if (!existsSync(this.storePath)) {
      if (this.createIfMissing) {
        return { ...DEFAULT_STORE_DATA, sessions: [] }; // Deep copy sessions array
      }
      throw new Error(`Session store not found: ${this.storePath}`);
    }

    try {
      const content = await readFile(this.storePath, "utf-8");
      return this.parseStore(content);
    } catch (error) {
      logger.warn(`[SessionStore] Failed to read store: ${error}`);

      // If corrupted, backup and start fresh
      if (this.createIfMissing) {
        await this.backupCorruptedStore();
        return { ...DEFAULT_STORE_DATA, sessions: [] }; // Deep copy sessions array
      }
      throw error;
    }
  }

  /**
   * Read the store strictly (#4320 Task 1(d)): throws on a missing file or on
   * content {@link parseStore} rejects, and writes no `.corrupted` backup.
   */
  private async readStoreStrict(): Promise<SessionStoreData> {
    const content = await readFile(this.storePath, "utf-8");
    return this.parseStore(content);
  }

  /** Parse and validate store content; throws on anything but `{sessions: [...]}`. */
  private parseStore(content: string): SessionStoreData {
    const raw = JSON.parse(content);

    // Structural validation: must be a non-null object with a sessions array.
    // Bare arrays ([]), null, strings, numbers, or objects missing .sessions
    // all pass JSON.parse but break downstream code that expects SessionStoreData.
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !Array.isArray(raw.sessions)
    ) {
      throw new Error(
        `[SessionStore] Invalid store structure: expected {sessions: [...]}, got ${
          Array.isArray(raw) ? "array" : typeof raw
        }`
      );
    }

    // Validate and migrate if needed
    return this.migrateIfNeeded(raw as SessionStoreData);
  }

  /**
   * Write the store atomically (#4320 Task 1(a)): a same-directory temp file is
   * renamed over the store, so a reader in another process sees the old or the
   * new document, never a part of one. The temp name matches the cleanup
   * script's `writeStoreAtomic` (`scripts/cleanup-stale-session-state.ts`).
   *
   * #4320 fix round 3: a store file this process cannot read is never
   * replaced. `readStore` answers an empty store for it, and the rename would
   * drop every record the file holds; the merge base's in-place write failed
   * on such a file and left it, and so does this one.
   */
  private async writeStore(data: SessionStoreData): Promise<void> {
    const tmp = `${this.storePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await this.assertStoreReadableOrAbsent();
      const content = JSON.stringify(data, null, 2);
      await writeFile(tmp, content, "utf-8");
      await rename(tmp, this.storePath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      logger.warn(`[SessionStore] Failed to write store: ${error}`);
      throw error;
    }
  }

  /** #4320 round 3: throw unless the store file is absent or readable. */
  private async assertStoreReadableOrAbsent(): Promise<void> {
    try {
      await access(this.storePath, fsConstants.R_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(
        `[SessionStore] Not replacing ${this.storePath}: it cannot be read (${error})`
      );
    }
  }

  /** Whether a prune backup (`<store>.bak-prune-*`) is beside the store. */
  private async hasPruneBackup(): Promise<boolean> {
    const prefix = `${basename(this.storePath)}.bak-prune-`;
    const names = await readdir(dirname(this.storePath));
    return names.some(name => name.startsWith(prefix));
  }

  /**
   * Copy the store byte for byte to `<store>.bak-prune-<YYYYMMDDTHHMMSSZ>`
   * before the first prune removes anything (#4320 R8). Never overwrites.
   */
  private async writePruneBackup(now: Date): Promise<void> {
    const backupPath = `${this.storePath}.bak-prune-${compactUtcStamp(now)}`;
    await copyFile(this.storePath, backupPath, fsConstants.COPYFILE_EXCL);
    // The copy and its folder entry reach the disk before the prune goes on
    // (#4320, finding bcdd36be): a backup left empty by a power loss would
    // stand for good, because hasPruneBackup then never writes another.
    const handle = await open(backupPath, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.syncFolder(dirname(backupPath));
    logger.info(`[SessionStore] Wrote prune backup: ${backupPath}`);
  }

  /**
   * Remove a cut-short last line from the side file and return the file's
   * size after it, or `null` when the file is absent. #4320, Lead PM ruling at
   * close 1, fix round 1: a cut-short append never costs a later prune its
   * records, never costs the cut-short prune's own sessions their homes, and
   * never leaves the cleanup off for good on a node.
   *
   * Only this class writes the side file: whole lines by an append, each
   * append ending in "\n", or a whole file by temp + rename. Every such write
   * is synced to disk, with the side file's folder after a rename or a create,
   * BEFORE the prune writes the store (round 2, Lead PM ruling P1). So bytes
   * after the last "\n" can only be the head of an append that did not finish
   * (a kill, a power loss, a full disk), and that prune never wrote the store:
   * its records are still in the store, which protects their Codex homes, and
   * the prune that selects them next writes them again. Removing the fragment
   * loses no record, and a new line never lands after it, where the reader
   * would meet it mid-file and keep every dir for good. Runs under the store
   * lock.
   */
  private async dropCutShortTail(sideFile: string): Promise<number | null> {
    let handle: FileHandle;
    try {
      handle = await this.openSideFile(sideFile, fsConstants.O_RDWR);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const content = await handle.readFile();
      if (content.length === 0 || content[content.length - 1] === 0x0a) {
        return content.length;
      }
      const keep = content.lastIndexOf(0x0a) + 1;
      await handle.truncate(keep);
      logger.warn(
        `[SessionStore] Removed a cut-short last line (${content.length - keep} bytes) from ${sideFile}; its prune never wrote the store, so its records are still in the store`
      );
      return keep;
    } finally {
      await handle.close();
    }
  }

  /**
   * Open the side file for one act on it. Issue #7606: a link, a pipe or a folder in
   * its place throws, so the prune ends before it writes there or in the store.
   */
  private async openSideFile(
    sideFile: string,
    flags: number
  ): Promise<FileHandle> {
    const folder = openOwnFolder(dirname(sideFile), []);
    try {
      return await openOwnFileHandle(folder, basename(sideFile), flags, 0o666);
    } finally {
      folder.close();
    }
  }

  /**
   * Append `content` to `path` and sync it to disk before closing, so the
   * bytes are durable before the caller goes on to write the store (#4320
   * round 2).
   */
  private async appendDurably(path: string, content: string): Promise<void> {
    const { O_WRONLY, O_APPEND, O_CREAT } = fsConstants;
    const handle = await this.openSideFile(path, O_WRONLY | O_APPEND | O_CREAT);
    try {
      await handle.appendFile(content, "utf-8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Sync a folder, so a rename or a create inside it is on disk (#4320 round
   * 2): a rename that had not reached the disk would put the old side file
   * back under a store that already dropped its records.
   */
  private async syncFolder(folder: string): Promise<void> {
    const handle = await open(folder, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Append the removed records to the side file (#4320 R2), one
   * `{prunedAt, reason, record}` line each, after removing a cut-short last
   * line ({@link dropCutShortTail}). A side file past
   * {@link PRUNED_SIDE_FILE_ROTATE_BYTES} is rotated first: its lines older
   * than {@link PRUNED_RETENTION_MS} replace `<side>.1`, its younger lines
   * stay, and both files are written by temp + rename (`.1` first, so a
   * failure between the two renames duplicates old lines, never loses one).
   * Every write is durable before this returns (round 2): the append is synced
   * before its file closes, each temp file is synced before its rename, and
   * the folder is synced after the renames or after the append created the
   * file, so `prune` writes the store only over side-file bytes on disk.
   */
  private async appendPrunedRecords(
    sideFile: string,
    removed: Array<{ record: PersistedSession; reason: string }>,
    now: Date
  ): Promise<void> {
    const newLines = removed
      .map(r =>
        JSON.stringify({
          prunedAt: now.toISOString(),
          reason: r.reason,
          record: r.record,
        } satisfies PrunedSideFileEntry)
      )
      .join("\n");

    const size = await this.dropCutShortTail(sideFile);

    if (size === null || size <= PRUNED_SIDE_FILE_ROTATE_BYTES) {
      await this.appendDurably(sideFile, `${newLines}\n`);
      if (size === null) await this.syncFolder(dirname(sideFile));
      return;
    }

    const existing = (await readFile(sideFile, "utf-8"))
      .split("\n")
      .filter(l => l.trim() !== "");
    const older: string[] = [];
    const younger: string[] = [];
    for (const line of existing) {
      let prunedAt = Number.NaN;
      try {
        prunedAt = Date.parse(
          (JSON.parse(line) as Partial<PrunedSideFileEntry>).prunedAt ?? ""
        );
      } catch {
        // an unparseable line stays in the live file
      }
      if (
        !Number.isNaN(prunedAt) &&
        now.getTime() - prunedAt >= PRUNED_RETENTION_MS
      ) {
        older.push(line);
      } else {
        younger.push(line);
      }
    }
    if (older.length > 0) {
      await this.writeFileAtomic(`${sideFile}.1`, `${older.join("\n")}\n`);
    }
    await this.writeFileAtomic(
      sideFile,
      `${[...younger, newLines].join("\n")}\n`
    );
    await this.syncFolder(dirname(sideFile));
  }

  /**
   * Write `content` to a same-directory temp file, sync it, and rename it over
   * `path` (#4320 round 2: the bytes are on disk before the rename).
   */
  private async writeFileAtomic(path: string, content: string): Promise<void> {
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const handle = await open(tmp, "w");
      try {
        await handle.writeFile(content, "utf-8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  /**
   * Run `operation` under the store's lock file, a content-timestamp lock that
   * `scripts/cleanup-stale-session-state.ts` (`withStoreLock`) shares, so it
   * stays this protocol rather than `withFileLock`'s mtime one (#4320 E9).
   * Only the lock create and the stale check retry; `operation` runs ONCE and
   * its error propagates unchanged. The release removes the lock only while it
   * is still this call's file (#4502's rule, `utils/fileLock.ts`): the open
   * handle pins its inode, and the dev/ino of a fresh `stat` are compared
   * before the handle is closed. A holder whose lock was reaped as stale warns
   * and leaves the successor's lock in place.
   *
   * The invariant (#4320, Lead PM ruling at the test stage): at most one holder
   * runs the read-modify-write at any time. The lock appears with its content
   * in one step ({@link createLockFile}), and a lock is reaped only when it is
   * provably abandoned ({@link reapIfAbandoned}).
   *
   * The wait (#7416): a held lock is looked at again after a random pause of
   * {@link LOCK_RETRY_MIN_MS} to {@link LOCK_RETRY_MAX_MS}, capped at the time
   * left, until {@link LOCK_WAIT_MS} has passed on the monotonic clock (never
   * the wall clock, which steps on WSL2). A fixed pause and a count of 50 looks
   * woke one process's waiters in lockstep and made a writer throw after about
   * 2.5 s behind honest holds. A reap is followed by a look at once, but the
   * deadline bounds that path too, so a lock reaped and retaken again and again
   * cannot keep a waiter for ever. A waiter whose own reap returns at or past
   * the deadline looks once more before it gives up; that look is the last
   * (past the deadline an EEXIST ends the wait and any other error throws).
   * A create error other than EEXIST is tried {@link LOCK_ERROR_RETRIES}
   * times, then thrown with its cause. When the wait runs out with a holder
   * seen at the last look, the waiter throws `Failed to acquire lock: <path>
   * still held after <n> ms` and does not take the lock.
   */
  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const deadline = started + LOCK_WAIT_MS;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let mine: Stats | undefined;
    let errors = 0;
    let lastLook = false;

    for (;;) {
      try {
        const created = await this.createLockFile();
        handle = created.handle;
        mine = created.mine;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          // Lock exists: reap it only when it is provably abandoned, and look
          // again at once after a reap, while the wait lasts.
          if (lastLook) break; // the look after a late reap found a holder
          const reaped = await this.reapIfAbandoned();
          if (performance.now() >= deadline) {
            if (!reaped) break;
            lastLook = true; // reaped at the deadline: one more look, no more
            continue;
          }
          if (reaped) continue;
        } else {
          errors++;
          if (errors >= LOCK_ERROR_RETRIES || performance.now() >= deadline) {
            throw new Error(
              `Failed to acquire lock after ${errors} retries: ${error}`
            );
          }
        }
        await lockRetryPause(deadline);
      }
    }

    if (!handle || !mine) {
      const waited = Math.round(performance.now() - started);
      throw new Error(
        `Failed to acquire lock: ${this.lockPath} still held after ${waited} ms`
      );
    }

    try {
      return await operation();
    } finally {
      await this.releaseLock(handle, mine);
    }
  }

  /**
   * Remove the lock file only if it is still the file behind `handle`, then
   * close the handle (#4502's rule). The compare runs before the close, while
   * the open handle still pins the inode.
   */
  private async releaseLock(
    handle: Awaited<ReturnType<typeof open>>,
    mine: Stats
  ): Promise<void> {
    let current: Stats | null = null;
    let ownershipKnown = true;
    try {
      current = await stat(this.lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ownershipKnown = false;
        logger.warn(
          `[SessionStore] Could not check ${this.lockPath} before releasing it (${error}); leaving it in place`
        );
      }
    }

    if (current && current.dev === mine.dev && current.ino === mine.ino) {
      await unlink(this.lockPath).catch(() => {});
    } else if (ownershipKnown) {
      logger.warn(
        `[SessionStore] ${this.lockPath} was reaped while held; leaving ${
          current ? "the successor's lock" : "no lock"
        } in place`
      );
    }
    await handle.close().catch(() => {});
  }

  /**
   * Create the lock with its content in one step (#4320, Lead PM ruling at the
   * test stage). The timestamp goes into a uniquely named temp file in the
   * lock's folder, which is then hard-linked to the lock path: `link` fails
   * with EEXIST while another holder's lock is there, so no reader ever sees
   * the lock without its content. The temp name is removed on every path. The
   * handle stays open to pin the lock's inode for {@link releaseLock}, and the
   * lock's dev/ino are read from it after the link.
   */
  private async createLockFile(): Promise<{
    handle: Awaited<ReturnType<typeof open>>;
    mine: Stats;
  }> {
    const tmp = `${this.lockPath}.tmp-${process.pid}-${randomUUID()}`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let linked = false;
    try {
      handle = await open(tmp, "wx");
      await handle.writeFile(Date.now().toString(), "utf-8");
      await link(tmp, this.lockPath);
      linked = true;
      const mine = await handle.stat();
      return { handle, mine };
    } catch (error) {
      await handle?.close().catch(() => {});
      if (linked) await unlink(this.lockPath).catch(() => {});
      throw error;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  /**
   * Reap the lock only when it is provably abandoned (#4320, Lead PM ruling at
   * the test stage): its content names a time older than
   * {@link LOCK_STALE_MS}, or its content cannot be read as a time AND the
   * file's own mtime is older than that. A young lock with no readable time is
   * left alone, because another writer may have created it a moment ago. The
   * content and the mtime are read through one handle, so both describe the
   * same file, and the lock is unlinked only while a fresh stat still shows
   * that file's dev/ino. Returns whether it reaped.
   */
  private async reapIfAbandoned(): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.lockPath, "r");
    } catch {
      return false; // gone already, or unreadable: the caller retries
    }
    try {
      const info = await handle.stat();
      const lockTime = parseInt(await handle.readFile("utf-8"), 10);
      const age = Number.isNaN(lockTime)
        ? Date.now() - info.mtimeMs
        : Date.now() - lockTime;
      if (age <= LOCK_STALE_MS) return false;
      const current = await stat(this.lockPath).catch(() => null);
      if (!current || current.dev !== info.dev || current.ino !== info.ino) {
        return false; // replaced since it was judged: judge the new one next
      }
      logger.debug("[SessionStore] Removing stale lock file");
      await unlink(this.lockPath).catch(() => {});
      return true;
    } catch {
      return false; // a read error: the caller retries
    } finally {
      await handle.close().catch(() => {});
    }
  }

  private migrateIfNeeded(data: SessionStoreData): SessionStoreData {
    if (data.version === CURRENT_SCHEMA_VERSION) {
      return data;
    }

    logger.info(
      `[SessionStore] Migrating from version ${data.version} to ${CURRENT_SCHEMA_VERSION}`
    );

    // Add migration logic here as schema evolves
    // For now, just update the version
    data.version = CURRENT_SCHEMA_VERSION;
    return data;
  }

  private async backupCorruptedStore(): Promise<void> {
    if (!existsSync(this.storePath)) {
      return;
    }

    const backupPath = `${this.storePath}.corrupted.${Date.now()}`;
    try {
      const content = await readFile(this.storePath);
      // #4320 (finding 3c8f7166): at most one copy per broken content. Since
      // fix round 3 a store that cannot be parsed stays in place, and every
      // lax read (the heartbeat's included) lands here.
      const dir = dirname(this.storePath);
      const prefix = `${basename(this.storePath)}.corrupted.`;
      for (const name of await readdir(dir)) {
        if (!name.startsWith(prefix)) continue;
        const copy = join(dir, name);
        if ((await stat(copy)).size !== content.length) continue;
        if ((await readFile(copy)).equals(content)) return;
      }
      // #7606: exclusive, so the copy never goes through something left at its name.
      const refused = await writeFile(backupPath, content, { flag: "wx" }).then(
        () => false,
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
          // A plain file there is the copy of a read in the same millisecond.
          return !(await lstat(backupPath)).isFile();
        }
      );
      logger.warn(
        refused
          ? `[SessionStore] The corrupted store was not copied (#7606): ${backupPath} is a link, or not a plain file; left alone`
          : `[SessionStore] Backed up corrupted store to: ${backupPath}`
      );
    } catch {
      logger.warn("[SessionStore] Failed to backup corrupted store");
    }
  }
}

/**
 * Create a session store with default path
 */
export function createSessionStore(hapiHome: string): SessionStore {
  const storePath = `${hapiHome}/sessions-state.json`;
  return new SessionStore({ storePath, createIfMissing: true });
}
