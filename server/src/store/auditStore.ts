// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import type { InstallFlavor } from "@hapi/protocol";

/**
 * Durable, non-droppable audit log for privileged host-mutating self-update
 * actions (issue #1774, Sub E of epic #1769, Task 2 — R6).
 *
 * A privileged action (a global `claude install`) MUST leave a queryable,
 * NON-droppable record. `errorLogger.info` is deliberately NOT used: it is
 * rate-limited (10/min/category) and SILENTLY DROPS on flood
 * (`logging/errorLogger.ts`), and `error_logs` has no actor/action/version
 * columns. Writes here go SYNCHRONOUSLY through `append()` and never drop.
 *
 * Mirrors the {@link LeaseStore} / {@link HarnessStore} shape: `Database` in the
 * constructor, synchronous prepared queries. The `audit_logs` table is created
 * in `Store.runMigrations()` (`store/index.ts`), NOT here — this class is pure
 * queries (parity with the sibling stores).
 */

/** The action that produced the record. */
export type AuditAction = "update" | "rollback";

/**
 * The outcome of the action. `started` (#6553, F8) is written BEFORE the
 * command, the other two after it: a hub that dies during the command leaves
 * the `started` row, and with it what the way back needs.
 */
export type AuditOutcome = "started" | "success" | "failure";

/** What the machine last read as a program's installed version, and when. */
export interface InstalledReading {
  version: string | null;
  checkedAt: number | null;
}

/** A row to append. `id` is assigned by SQLite (AUTOINCREMENT). */
export interface AuditLogRow {
  /** When it happened. For the end of an update or a way back: when its command
   *  ended, not when the row was written, because {@link AuditStore.wayBack}
   *  compares a reading's time with it. */
  timestamp: number;
  /** The JWT namespace of the operator that triggered the action, or null when
   *  the trigger has no request context (e.g. a system-initiated path). */
  actor: string | null;
  node_id: string;
  harness_id: string;
  action: AuditAction;
  from_version: string | null;
  to_version: string | null;
  outcome: AuditOutcome;
  /** A `started` row begins with `kind=native` or `kind=npm`, which
   *  {@link AuditStore.lastInstallKind} reads. On an end row, free-form: the
   *  stderr tail, what the version read, or a throw on the way (one of
   *  `archiveSession` does not flip the outcome). Null when there is nothing. */
  detail: string | null;
}

/** A read-back record — a row plus its assigned id. */
export interface AuditLogRecord extends AuditLogRow {
  id: number;
}

/** The raw DB row shape (all columns explicit). */
interface AuditLogDbRow {
  id: number;
  timestamp: number;
  actor: string | null;
  node_id: string;
  harness_id: string;
  action: string;
  from_version: string | null;
  to_version: string | null;
  outcome: string;
  detail: string | null;
}

export class AuditStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Append one audit record. Synchronous — the row is committed before the
   * method returns, so a privileged action can never complete without its
   * record (R6 non-droppable).
   */
  append(row: AuditLogRow): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs
           (timestamp, actor, node_id, harness_id, action,
            from_version, to_version, outcome, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.timestamp,
        row.actor,
        row.node_id,
        row.harness_id,
        row.action,
        row.from_version,
        row.to_version,
        row.outcome,
        row.detail
      );
  }

  /** The most recent `limit` records, newest first. */
  list(limit = 100): AuditLogRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, timestamp, actor, node_id, harness_id, action,
                from_version, to_version, outcome, detail
           FROM audit_logs
          ORDER BY id DESC
          LIMIT ?`
      )
      .all(limit) as AuditLogDbRow[];
    return rows.map(r => ({
      id: r.id,
      timestamp: r.timestamp,
      actor: r.actor,
      node_id: r.node_id,
      harness_id: r.harness_id,
      action: r.action as AuditAction,
      from_version: r.from_version,
      to_version: r.to_version,
      outcome: r.outcome as AuditOutcome,
      detail: r.detail,
    }));
  }

  /**
   * The version "go back" leads to, or null when there is none (#6553, F1, F4,
   * F8). A pure read of the rows, so neither a failed install nor a hub that
   * dies during one can lose it:
   *   1. the newest order TO the installed version decides: an update gives the
   *      version it came from, a way back gives nothing;
   *   2. no such row, or the program does not answer: the newest update that
   *      came from another version than the installed one;
   *   3. no such row either: `slot`, the version an older Hapimatic noted.
   *
   * A reading made before the newest order's time is no reading: the row of a
   * missing program keeps its old version for a while (`harnessPollService.ts`,
   * the miss rule). Only `update` and `rollback` rows are read, because rows with
   * another action and empty versions can stand in this table. An
   * order from a version to itself (a repair) names no way back.
   */
  wayBack(
    node_id: string,
    harness_id: string,
    reading: InstalledReading,
    slot: string | null
  ): string | null {
    const newest = this.db
      .prepare(
        `SELECT timestamp FROM audit_logs
          WHERE node_id = ? AND harness_id = ?
            AND action IN ('update', 'rollback')
          ORDER BY id DESC LIMIT 1`
      )
      .get(node_id, harness_id) as { timestamp: number } | null;
    const counts =
      newest === null ||
      (reading.checkedAt !== null && reading.checkedAt >= newest.timestamp);
    const installed = counts ? reading.version : null;

    if (installed !== null) {
      const decides = this.db
        .prepare(
          `SELECT action, from_version FROM audit_logs
            WHERE node_id = ? AND harness_id = ? AND to_version = ?
              AND (action = 'rollback' OR
                   (action = 'update' AND from_version <> to_version))
            ORDER BY id DESC LIMIT 1`
        )
        .get(node_id, harness_id, installed) as {
        action: string;
        from_version: string | null;
      } | null;
      if (decides !== null) {
        return decides.action === "rollback" ? null : decides.from_version;
      }
    }

    const older = this.db
      .prepare(
        `SELECT from_version FROM audit_logs
          WHERE node_id = ?1 AND harness_id = ?2 AND action = 'update'
            AND from_version <> to_version
            AND (?3 IS NULL OR from_version <> ?3)
          ORDER BY id DESC LIMIT 1`
      )
      .get(node_id, harness_id, installed) as { from_version: string } | null;
    if (older !== null) return older.from_version;
    return slot !== installed ? slot : null;
  }

  /** The install kind the newest `started` row names (#6553): what is known of a
   *  program that is no longer there to look at. Null when no row names one. */
  lastInstallKind(node_id: string, harness_id: string): InstallFlavor | null {
    const row = this.db
      .prepare(
        `SELECT detail FROM audit_logs
          WHERE node_id = ? AND harness_id = ? AND outcome = 'started'
            AND action IN ('update', 'rollback')
          ORDER BY id DESC LIMIT 1`
      )
      .get(node_id, harness_id) as { detail: string | null } | null;
    const kind = /^kind=(native|npm)\b/.exec(row?.detail ?? "")?.[1];
    return kind === "native" || kind === "npm" ? kind : null;
  }
}
