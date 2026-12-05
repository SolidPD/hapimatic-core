// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";

/**
 * The login-death notification's de-dupe store (issue #6162, R7).
 *
 * ONE row per account holds the death time it was last notified for and when.
 * The `SignInDeathAlertService` reads the row before it notifies and records it
 * after a notification persisted, so a restart or a repeated tick never sends a
 * second notification for the same death, while a later death (a re-login that
 * died again, so a newer trusted `unrefreshableAt`) notifies once more. The key
 * is the trusted death time, never `capturedAt` (#6998's re-alert rule stays
 * untouched). Bounded by construction: one row per account. Created in
 * `store/index.ts` `runMigrations()`, additive and outside `REQUIRED_TABLES`,
 * like `sign_in_deadline_alerts`; an older build ignores the table.
 */
export type SignInDeathAlertRow = {
  /** The trusted death time (epoch ms) the last notification was for. */
  diedAt: number;
  /** When it was sent (epoch ms). */
  alertedAt: number;
};

interface DbRow {
  died_at: number;
  alerted_at: number;
}

export class SignInDeathAlertStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** The account's row, or null when no death of it has been notified. */
  get(accountUuid: string): SignInDeathAlertRow | null {
    const row = this.db
      .prepare(
        "SELECT died_at, alerted_at FROM sign_in_death_alerts WHERE account_uuid = ?"
      )
      .get(accountUuid) as DbRow | null | undefined;
    return row ? { diedAt: row.died_at, alertedAt: row.alerted_at } : null;
  }

  /** Record (upsert) the death the account was just notified for. */
  recordAlerted(accountUuid: string, diedAt: number, alertedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO sign_in_death_alerts (account_uuid, died_at, alerted_at)
         VALUES (@account_uuid, @died_at, @alerted_at)
         ON CONFLICT(account_uuid)
         DO UPDATE SET died_at = excluded.died_at,
                       alerted_at = excluded.alerted_at`
      )
      .run({
        account_uuid: accountUuid,
        died_at: diedAt,
        alerted_at: alertedAt,
      });
  }
}

/** The table, created by `runMigrations()` (also used by the store's test). */
export const SIGN_IN_DEATH_ALERTS_DDL =
  "CREATE TABLE IF NOT EXISTS sign_in_death_alerts (" +
  "account_uuid TEXT PRIMARY KEY, " +
  "died_at INTEGER NOT NULL, " +
  "alerted_at INTEGER NOT NULL)";
