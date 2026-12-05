// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import type { HarnessDetectionState } from "@hapi/protocol";

/**
 * Detection-state sub-store (issue #1770). Persists one row per
 * `(node_id, harness_id)` in the `harness_detection_state` table (created in
 * `store/index.ts` `runMigrations()`). A thin `Database` wrapper mirroring
 * `recentPathStore.ts`. The table's DDL is `HARNESS_DETECTION_STATE_DDL` below.
 *
 * Two invariants the poll depends on:
 *   - `prior_version` (the rollback slot) is NEVER written by the poll upsert —
 *     only the update/rollback flow (#1774) writes it via `setPriorVersion`.
 *     The upsert omits it from both the INSERT columns and the DO UPDATE SET, so
 *     a re-poll preserves whatever the update flow last stored.
 *   - `changelog_text` (~126 KB) is read back ONLY via `getChangelogText`
 *     (KD-7, for #1771). The state getters SELECT columns explicitly and never
 *     carry it, so it cannot leak into a serialized status payload.
 */

/**
 * The `harness_detection_state` table (issue #1770; two reading timestamps
 * added by #6549). `store/index.ts` `runMigrations()` executes it, and every
 * test that builds this table builds it from this string, so a hand-written
 * test DDL cannot drift from the real one again. An existing database gains
 * `installed_checked_at` / `latest_checked_at` through `migrateAddColumn`
 * right after this CREATE runs.
 */
export const HARNESS_DETECTION_STATE_DDL = `
  CREATE TABLE IF NOT EXISTS harness_detection_state (
    node_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    installed_version TEXT,
    latest_version TEXT,
    prior_version TEXT,
    update_available INTEGER NOT NULL DEFAULT 0,
    changelog_text TEXT,
    last_checked_at INTEGER,
    last_error TEXT,
    last_error_at INTEGER,
    installed_checked_at INTEGER,
    latest_checked_at INTEGER,
    PRIMARY KEY (node_id, harness_id)
  );
`;

/** The fields the daily poll / manual check / status read writes. Excludes
 *  `prior_version` (rollback slot, owned by #1774) — it is preserved across
 *  upserts. */
export interface HarnessDetectionUpsert {
  node_id: string;
  harness_id: string;
  installed_version: string | null;
  latest_version: string | null;
  update_available: boolean;
  /**
   * The fetched changelog text, or null/omitted to KEEP the stored text
   * (#6549: the SET is `COALESCE(excluded, stored)`, so no writer has to copy
   * the stored ~126 KB back, and a failed fetch never erases a good text).
   * Use `setChangelogText` to write the text alone.
   */
  changelog_text?: string | null;
  last_checked_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  /**
   * #6549: epoch ms of the last SUCCESSFUL installed / latest reading.
   * `undefined` leaves the stored column unchanged; an explicit `null` clears
   * it.
   */
  installed_checked_at?: number | null;
  latest_checked_at?: number | null;
}

/** The raw DB row shape for a state SELECT (update_available is an INTEGER). */
interface DetectionStateRow {
  node_id: string;
  harness_id: string;
  installed_version: string | null;
  latest_version: string | null;
  prior_version: string | null;
  update_available: number;
  last_checked_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  installed_checked_at: number | null;
  latest_checked_at: number | null;
}

const STATE_COLUMNS =
  "node_id, harness_id, installed_version, latest_version, prior_version, " +
  "update_available, last_checked_at, last_error, last_error_at, " +
  "installed_checked_at, latest_checked_at";

function rowToState(row: DetectionStateRow): HarnessDetectionState {
  return {
    node_id: row.node_id,
    harness_id: row.harness_id,
    installed_version: row.installed_version,
    latest_version: row.latest_version,
    prior_version: row.prior_version,
    update_available: row.update_available !== 0,
    last_checked_at: row.last_checked_at,
    last_error: row.last_error,
    last_error_at: row.last_error_at,
    installed_checked_at: row.installed_checked_at,
    latest_checked_at: row.latest_checked_at,
  };
}

export class HarnessStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Insert or update the detection state for `(node_id, harness_id)`.
   * `prior_version` is deliberately absent from the INSERT columns (defaults
   * NULL on a new row) and from the DO UPDATE SET (preserved on re-poll) — the
   * poll must never clobber the rollback slot. A null `changelog_text` keeps
   * the stored text; an omitted `installed_checked_at` / `latest_checked_at`
   * keeps the stored value, and an explicit null clears it (#6549).
   */
  upsertDetectionState(row: HarnessDetectionUpsert): void {
    const installedSet = row.installed_checked_at !== undefined;
    const latestSet = row.latest_checked_at !== undefined;
    this.db
      .prepare(
        `INSERT INTO harness_detection_state
           (node_id, harness_id, installed_version, latest_version,
            update_available, changelog_text, last_checked_at, last_error,
            last_error_at, installed_checked_at, latest_checked_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(node_id, harness_id) DO UPDATE SET
           installed_version = excluded.installed_version,
           latest_version = excluded.latest_version,
           update_available = excluded.update_available,
           changelog_text = COALESCE(excluded.changelog_text,
                                     harness_detection_state.changelog_text),
           last_checked_at = excluded.last_checked_at,
           last_error = excluded.last_error,
           last_error_at = excluded.last_error_at,
           installed_checked_at = CASE WHEN ?12 THEN excluded.installed_checked_at
                                  ELSE harness_detection_state.installed_checked_at END,
           latest_checked_at = CASE WHEN ?13 THEN excluded.latest_checked_at
                               ELSE harness_detection_state.latest_checked_at END`
      )
      .run(
        row.node_id,
        row.harness_id,
        row.installed_version,
        row.latest_version,
        row.update_available ? 1 : 0,
        row.changelog_text ?? null,
        row.last_checked_at,
        row.last_error,
        row.last_error_at,
        row.installed_checked_at ?? null,
        row.latest_checked_at ?? null,
        installedSet ? 1 : 0,
        latestSet ? 1 : 0
      );
  }

  /** Detection state for one `(node_id, harness_id)`, or null. Never carries
   *  `changelog_text` (use `getChangelogText`). */
  getDetectionState(
    node_id: string,
    harness_id: string
  ): HarnessDetectionState | null {
    const row = this.db
      .prepare(
        `SELECT ${STATE_COLUMNS} FROM harness_detection_state
         WHERE node_id = ? AND harness_id = ?`
      )
      .get(node_id, harness_id) as DetectionStateRow | null;
    return row ? rowToState(row) : null;
  }

  /** All detection states for a node (v1: the local node). */
  getDetectionStates(node_id: string): HarnessDetectionState[] {
    const rows = this.db
      .prepare(
        `SELECT ${STATE_COLUMNS} FROM harness_detection_state
         WHERE node_id = ? ORDER BY harness_id ASC`
      )
      .all(node_id) as DetectionStateRow[];
    return rows.map(rowToState);
  }

  /**
   * The cached raw changelog text for `(node_id, harness_id)`, or null. The ONLY
   * read path for the changelog (KD-7) — #1771's changelog route calls it
   * server-side. The state getters never carry the text.
   */
  getChangelogText(node_id: string, harness_id: string): string | null {
    const row = this.db
      .prepare(
        `SELECT changelog_text FROM harness_detection_state
         WHERE node_id = ? AND harness_id = ?`
      )
      .get(node_id, harness_id) as { changelog_text: string | null } | null;
    return row?.changelog_text ?? null;
  }

  /**
   * Set the `prior_version` rollback slot. Provided for #1774 (rollback capture)
   * — NOT called by Sub A's poll. #1774 checks its own update-status in-flight
   * lock before writing this slot so an in-progress update is not clobbered.
   */
  setPriorVersion(
    node_id: string,
    harness_id: string,
    prior: string | null
  ): void {
    this.db
      .prepare(
        `UPDATE harness_detection_state SET prior_version = ?
         WHERE node_id = ? AND harness_id = ?`
      )
      .run(prior, node_id, harness_id);
  }

  /**
   * Write the cached changelog text alone (#6549: the status read refreshes it
   * in the background when the latest version changes). Touches no other
   * column; a no-op when the row does not exist.
   */
  setChangelogText(node_id: string, harness_id: string, text: string): void {
    this.db
      .prepare(
        `UPDATE harness_detection_state SET changelog_text = ?
         WHERE node_id = ? AND harness_id = ?`
      )
      .run(text, node_id, harness_id);
  }

  /**
   * Write `last_error` and `last_error_at` alone (#6549). The poll service's
   * catch paths use it, so recording an error never touches a version, the
   * update flag or a timestamp. A no-op when the row does not exist.
   */
  setLastError(
    node_id: string,
    harness_id: string,
    last_error: string | null,
    last_error_at: number | null
  ): void {
    this.db
      .prepare(
        `UPDATE harness_detection_state SET last_error = ?, last_error_at = ?
         WHERE node_id = ? AND harness_id = ?`
      )
      .run(last_error, last_error_at, node_id, harness_id);
  }
}
