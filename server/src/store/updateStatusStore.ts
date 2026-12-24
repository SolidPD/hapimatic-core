// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";

/**
 * In-flight lock for the self-update flow (issue #1774, Sub E of epic #1769,
 * Task 2/3). One row per `(node_id, harness_id)` in `harness_update_status`
 * (created in `Store.runMigrations()`), holding `idle` | `updating`.
 *
 * This is BOTH:
 *   - the 409-producer for the update/rollback route (a second concurrent
 *     apply while one is `updating` fails to acquire → `update_in_flight`), and
 *   - the interlock the #1770 poll cites: while the row reads `updating`, the
 *     daily poll must not clobber the `prior_version` rollback slot.
 *
 * Acquisition is a single atomic upsert (`ON CONFLICT DO UPDATE ... WHERE
 * status='idle'` or the lock is too old): a fresh row inserts, an `idle` row
 * flips to `updating`, an already-`updating` row is a no-op, `changes > 0` iff
 * THIS caller took the lock. The hub's synchronous SQLite driver serializes
 * racing callers, so two cannot both win. Mirrors {@link LeaseStore.tryAcquire}.
 *
 * #6553 (F3): a hub that dies during an update leaves the row on `updating`, so
 * a lock older than the caller's `maxAgeMs` is taken over, and so is one that
 * lies as far in the future (the wall clock stepped back). `started_at` names
 * the holder: only the run that wrote it frees the lock.
 *
 * Pure queries (parity with `LeaseStore`); the table lives in `store/index.ts`.
 */

export type UpdateStatus = "idle" | "updating";

export class UpdateStatusStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Atomically acquire the update lock for `(node_id, harness_id)`. Returns true
   * iff THIS call took the lock: the row was absent or `idle`, or its lock is
   * more than `maxAgeMs` old or ahead of `now`. False when it is held. `now` is
   * the acquisition timestamp (epoch ms), injected so the caller controls the
   * clock; the caller keeps it, because {@link holds} and {@link release} take it.
   */
  tryAcquire(
    node_id: string,
    harness_id: string,
    now: number,
    maxAgeMs: number
  ): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO harness_update_status (node_id, harness_id, status, started_at)
         VALUES (?, ?, 'updating', ?)
         ON CONFLICT(node_id, harness_id) DO UPDATE SET
           status = 'updating',
           started_at = excluded.started_at
         WHERE harness_update_status.status = 'idle'
            OR harness_update_status.started_at < ?
            OR harness_update_status.started_at > ?`
      )
      .run(node_id, harness_id, now, now - maxAgeMs, now + maxAgeMs);
    return res.changes > 0;
  }

  /** Whether the run that took the lock at `startedAt` still holds it. */
  holds(node_id: string, harness_id: string, startedAt: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM harness_update_status
          WHERE node_id = ? AND harness_id = ?
            AND status = 'updating' AND started_at = ?`
      )
      .get(node_id, harness_id, startedAt);
    return row !== null;
  }

  /** Release the lock the run took at `startedAt` back to `idle`. A no-op when
   *  the row is absent or another run has taken the lock over. */
  release(node_id: string, harness_id: string, startedAt: number): void {
    this.db
      .prepare(
        `UPDATE harness_update_status SET status = 'idle', started_at = NULL
          WHERE node_id = ? AND harness_id = ? AND started_at = ?`
      )
      .run(node_id, harness_id, startedAt);
  }

  /** The current status for `(node_id, harness_id)`, or null when no row exists. */
  getStatus(node_id: string, harness_id: string): UpdateStatus | null {
    const row = this.db
      .prepare(
        `SELECT status FROM harness_update_status
          WHERE node_id = ? AND harness_id = ?`
      )
      .get(node_id, harness_id) as { status: string } | null;
    return row ? (row.status as UpdateStatus) : null;
  }
}
