// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";

/**
 * `workflow_label_events` (issue #7485): a small copy of the label events only,
 * stored in the order (session, ticket), so that a session's workflow badge
 * costs a few pages whatever the length of its history. Before, the badge
 * walked every event of every turn of the session on the hub's one thread
 * (11 to 18 s for 11,502 events that were not in memory).
 *
 * - {@link applyWorkflowLabelEvents} makes the table and its two triggers.
 * - {@link WorkflowLabelFill} copies the label events that are older than the
 *   table, once in the life of a database, in short slices.
 * - `TurnStore` reads the table when the copy is complete, answers "no badge"
 *   while it runs, and uses the old query when the table cannot be used.
 *
 * WHY A TRIGGER and not a line in the writer: it lives in the database, so it
 * covers every writer (the repair script `backfill-turns` runs in a process of
 * its own), and it also keeps the table right while an OLDER version of the hub
 * runs after a roll-back. A line in the code would miss those events, and the
 * badge would be wrong for good after the next update.
 */

/**
 * The badge query without the small table (#7485): it walks every event of every
 * turn of the session, so its cost follows the length of the session. It answers
 * only when `workflow_label_events` cannot be used, and it is the second opinion
 * of the tests.
 *
 * The exact SQL `TurnStore.getWorkflowBadge` prepares then, hoisted to a
 * module-level constant so the perf-regression plan-shape guard
 * (`turnStore.readers.test.ts`, #2448) can `EXPLAIN QUERY PLAN` the REAL
 * query rather than a re-declared copy that could silently drift.
 * Byte-identical to the former inline literal — see `getWorkflowBadge` for the
 * semantics and the load-bearing join-order pin (which forces the
 * `turns(hapi_session_id)` -> `idx_turn_events_turn` nesting the guard asserts).
 */
export const WORKFLOW_BADGE_SCAN_SQL = `SELECT
           ?2                      AS issue_number,
           json_group_array(label) AS active_labels_json,
           MAX(ts_ms)              AS last_event_ts_ms
         FROM (
           SELECT label, ts_ms, kind,
                  ROW_NUMBER() OVER (
                    PARTITION BY label
                    ORDER BY ts_ms DESC, id DESC
                  ) AS rn
           FROM (
             SELECT
               json_extract(te.payload, '$.label') AS label,
               te.ts_ms AS ts_ms,
               te.kind  AS kind,
               te.id    AS id
             -- CROSS JOIN = SQLite's documented join-order directive: force
             -- turns(hapi_session_id) -> turn_events(turn_id) index nesting.
             -- Without it the planner (no ANALYZE stats) drives from
             -- idx_turn_events_kind and re-scans every label event per call
             -- (~50ms at prod scale vs ~0.6ms with the forced order).
             FROM turns t
             CROSS JOIN turn_events te ON te.turn_id = t.id
             WHERE t.hapi_session_id = ?1
               AND te.kind IN ('label_added', 'label_removed')
               AND json_extract(te.payload, '$.issue_number') = ?2
             UNION ALL
             SELECT wr.label, wr.ts_ms, wr.kind, wr.id
             FROM workflow_reconcile wr
             WHERE wr.hapi_session_id = ?1 AND wr.issue_number = ?2
           )
         )
         WHERE rn = 1 AND kind = 'label_added'
         GROUP BY 1`;

/**
 * The shipping badge query: {@link WORKFLOW_BADGE_SCAN_SQL} word for
 * word, except that the label events come from `workflow_label_events`, one seek
 * into the primary key (session, ticket). The ticket is compared as the raw JSON
 * value there too, so both queries give the same row.
 */
export const WORKFLOW_BADGE_SQL = `SELECT
           ?2                      AS issue_number,
           json_group_array(label) AS active_labels_json,
           MAX(ts_ms)              AS last_event_ts_ms
         FROM (
           SELECT label, ts_ms, kind,
                  ROW_NUMBER() OVER (
                    PARTITION BY label
                    ORDER BY ts_ms DESC, id DESC
                  ) AS rn
           FROM (
             SELECT le.label AS label, le.ts_ms AS ts_ms, le.kind AS kind,
                    le.event_id AS id
             FROM workflow_label_events le
             WHERE le.hapi_session_id = ?1 AND le.issue_number = ?2
             UNION ALL
             SELECT wr.label, wr.ts_ms, wr.kind, wr.id
             FROM workflow_reconcile wr
             WHERE wr.hapi_session_id = ?1 AND wr.issue_number = ?2
           )
         )
         WHERE rn = 1 AND kind = 'label_added'
         GROUP BY 1`;

const WORKFLOW_BREAKDOWN_COLUMNS = `t.seq AS seq, t.started_at_ms AS started_at_ms,
                t.ended_at_ms AS ended_at_ms, te.kind AS kind,
                te.payload AS payload, te.ts_ms AS ts_ms`;

/** The label events per turn without the small table: walks the whole session. */
export const WORKFLOW_BREAKDOWN_SCAN_SQL = `SELECT ${WORKFLOW_BREAKDOWN_COLUMNS}
           FROM turns t
           JOIN turn_events te ON te.turn_id = t.id
          WHERE t.hapi_session_id = ?
            AND te.kind IN ('label_added', 'label_removed')
          ORDER BY t.seq ASC, te.ts_ms ASC`;

/**
 * The shipping query of `TurnStore.getTurnWorkflowBreakdown`: the session's label
 * events from the small table, then each event and its turn by key. An open chat
 * page asks for it every 15 seconds. The table holds no event without a ticket
 * number; `rowToWorkflowEvent` drops those anyway.
 */
export const WORKFLOW_BREAKDOWN_SQL = `SELECT ${WORKFLOW_BREAKDOWN_COLUMNS}
           FROM workflow_label_events le
           CROSS JOIN turn_events te ON te.id = le.event_id
           CROSS JOIN turns t ON t.id = te.turn_id
          WHERE le.hapi_session_id = ?
          ORDER BY t.seq ASC, te.ts_ms ASC, te.rowid ASC`;

const LABEL_KINDS = ["label_added", "label_removed"] as const;
const LABEL_KINDS_SQL = "('label_added', 'label_removed')";

/**
 * Present in `_migration_markers` once every older label event has its copy.
 *
 * The objects below are looked up by NAME only. A later change of the table or
 * of a trigger's body therefore needs new names AND a new marker; the same names
 * with other content would never be made on a database that has the old ones.
 */
export const WORKFLOW_LABEL_FILL_MARKER = "workflow-label-events-7485-v1";

/** How long one write of the copy waits for another process's write lock. */
const FILL_BUSY_TIMEOUT_MS = 250;
/** The most rows of one slice: bounds its write, which the clock cannot stop. */
const FILL_MAX_ROWS = 500;

/**
 * A payload that is no strict JSON reads as NULL here, so it never makes the
 * insert of an event fail (ruling Q2: such an event is passed over).
 */
const jsonField = (payload: string, field: "issue_number" | "label"): string =>
  `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.${field}') END`;

// `issue_number` and `label` have NO TYPE on purpose: the old query compares the
// raw JSON value, and a typed column would convert it (the text "42" would become
// the number 42 and show in a badge that never held it).
const TABLE_DDL = `
  CREATE TABLE workflow_label_events (
    hapi_session_id TEXT NOT NULL,
    issue_number    NOT NULL,
    event_id        TEXT NOT NULL,
    label,
    kind            TEXT NOT NULL,
    ts_ms           INTEGER NOT NULL,
    PRIMARY KEY (hapi_session_id, issue_number, event_id)
  ) WITHOUT ROWID`;

// For the delete trigger. Without it the repair script, which deletes the label
// events of every turn in one transaction, held the write lock for 65 s, not 5.
const EVENT_INDEX_DDL = `
  CREATE INDEX idx_workflow_label_events_event
    ON workflow_label_events(event_id)`;

const COPY_COLUMNS =
  "(hapi_session_id, issue_number, event_id, label, kind, ts_ms)";

const INSERT_TRIGGER_DDL = `
  CREATE TRIGGER workflow_label_events_ai AFTER INSERT ON turn_events
  WHEN NEW.kind IN ${LABEL_KINDS_SQL} BEGIN
    INSERT OR IGNORE INTO workflow_label_events ${COPY_COLUMNS}
      SELECT t.hapi_session_id, ${jsonField("NEW.payload", "issue_number")},
             NEW.id, ${jsonField("NEW.payload", "label")}, NEW.kind, NEW.ts_ms
        FROM turns t
       WHERE t.id = NEW.turn_id
         AND ${jsonField("NEW.payload", "issue_number")} IS NOT NULL;
  END`;

const DELETE_TRIGGER_DDL = `
  CREATE TRIGGER workflow_label_events_ad AFTER DELETE ON turn_events
  WHEN OLD.kind IN ${LABEL_KINDS_SQL} BEGIN
    DELETE FROM workflow_label_events WHERE event_id = OLD.id;
  END`;

const DROP_TRIGGERS = [
  "DROP TRIGGER IF EXISTS workflow_label_events_ai",
  "DROP TRIGGER IF EXISTS workflow_label_events_ad",
];

/**
 * SQLite compiles a trigger's body for EVERY insert into its table, whatever the
 * kind. So a missing small table would stop the storing of all events. `EXPLAIN`
 * compiles both triggers and writes nothing.
 */
const TRIGGER_CHECKS = [
  `EXPLAIN INSERT INTO turn_events (id, turn_id, node_id, ts_ms, kind, name, payload)
     VALUES ('x', 'x', 'x', 1, 'hook', NULL, NULL)`,
  "EXPLAIN DELETE FROM turn_events WHERE id = 'x'",
];

function firstRow(
  db: Database,
  sql: string,
  ...params: string[]
): Record<string, unknown> | null {
  const statement = db.prepare(sql);
  try {
    return (statement.get(...params) as Record<string, unknown>) ?? null;
  } finally {
    // An unfinished statement would block the next commit on this connection.
    statement.finalize();
  }
}

/** The table and BOTH triggers are there, as what they should be (a view of the name does not count). */
function allObjectsThere(db: Database): boolean {
  const row = firstRow(
    db,
    `SELECT COUNT(*) AS n FROM sqlite_master
      WHERE (type = 'table' AND name = 'workflow_label_events')
         OR (type = 'trigger' AND name IN ('workflow_label_events_ai', 'workflow_label_events_ad'))`
  );
  return row?.n === 3;
}

/** Changes with every change of the schema and with a VACUUM, never with rows. */
function schemaVersion(db: Database): number {
  return Number(firstRow(db, "PRAGMA schema_version")?.schema_version);
}

function hasMarkerTable(db: Database): boolean {
  return (
    firstRow(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migration_markers'"
    ) !== null
  );
}

function forgetCompleteCopy(db: Database): void {
  if (!hasMarkerTable(db)) return;
  db.prepare("DELETE FROM _migration_markers WHERE key = ?").run(
    WORKFLOW_LABEL_FILL_MARKER
  );
}

/**
 * - `usable`: the table and both triggers are there and can be compiled.
 * - `unusable`: they cannot be used; no trigger is left, so events are stored.
 * - `retry`: a busy, full or unreadable database stopped the start; what is there
 *   stays as it is, and the running hub tries again ({@link startWorkflowLabelFill}).
 */
export type WorkflowLabelStart = "usable" | "unusable" | "retry";

const isCompileError = (error: unknown): boolean =>
  (error as { code?: unknown }).code === "SQLITE_ERROR";

function compileTriggers(db: Database): void {
  // A read that runs makes this connection notice another process's schema change.
  // Compiling alone does not: the check would then judge triggers that are gone.
  allObjectsThere(db);
  for (const sql of TRIGGER_CHECKS) firstRow(db, sql);
}

/**
 * Makes the table (with its index) and the triggers when the table or a trigger is
 * missing, and checks that the triggers can be compiled. Runs at every start, and
 * also in the scripts that call `applyTurnsMigrations` beside a running hub, so:
 *
 * - when all is there it writes nothing and never waits for the write lock;
 * - ONLY a compile error drops the triggers. A busy, full or unreadable database
 *   says nothing about them, and a hub that lost good triggers would miss every
 *   label event from then on.
 */
export function applyWorkflowLabelEvents(db: Database): WorkflowLabelStart {
  try {
    if (!allObjectsThere(db)) makeObjects(db);
  } catch (error) {
    console.error("[Store] Migration failed: workflow_label_events:", error);
  }
  try {
    compileTriggers(db);
    return allObjectsThere(db) ? "usable" : "retry";
  } catch (error) {
    if (!isCompileError(error)) {
      console.error(
        "[Store] workflow_label_events: the triggers could not be checked and stay as they are:",
        error
      );
      return "retry";
    }
    return dropBrokenTriggers(db, error);
  }
}

function dropBrokenTriggers(db: Database, reason: unknown): WorkflowLabelStart {
  try {
    const dropped = db
      .transaction((): boolean => {
        // Look again under the lock: another start may have made everything anew
        // while this one waited, and its triggers are good.
        try {
          compileTriggers(db);
          return false;
        } catch (error) {
          if (!isCompileError(error)) throw error;
        }
        for (const sql of DROP_TRIGGERS) db.run(sql);
        forgetCompleteCopy(db);
        return true;
      })
      .immediate();
    if (!dropped) return allObjectsThere(db) ? "usable" : "retry";
    console.error(
      "[Store] workflow_label_events cannot be used: its triggers are dropped, so that events are stored, and badges come from the old query:",
      reason
    );
    return "unusable";
  } catch (error) {
    console.error(
      "[Store] workflow_label_events: dropping the triggers failed, no event can be stored until it succeeds:",
      error
    );
    return "retry";
  }
}

function makeObjects(db: Database): void {
  db.transaction(() => {
    // Look again under the lock: another start may have made them while this one
    // waited, and its copy may be running. Emptying the table then would leave
    // that copy complete by its marker and incomplete in fact.
    if (allObjectsThere(db)) return;
    // From an empty table: an event that was deleted while a trigger was missing
    // would keep its copy for good.
    for (const sql of DROP_TRIGGERS) db.run(sql);
    db.run("DROP TABLE IF EXISTS workflow_label_events");
    db.run(TABLE_DDL);
    db.run(EVENT_INDEX_DDL);
    db.run(INSERT_TRIGGER_DDL);
    db.run(DELETE_TRIGGER_DDL);
    forgetCompleteCopy(db);
  }).immediate();
}

const SLICE_FROM_SQL = `FROM turn_events te INDEXED BY idx_turn_events_kind
  CROSS JOIN turns t ON t.id = te.turn_id`;

const SLICE_READ_SQL = `SELECT te.rowid AS rid, te.id, te.ts_ms, te.payload, t.hapi_session_id
  ${SLICE_FROM_SQL}
  WHERE te.kind = ? AND te.rowid > ? ORDER BY te.rowid`;

const SLICE_COPY_SQL = `INSERT OR IGNORE INTO workflow_label_events ${COPY_COLUMNS}
  SELECT t.hapi_session_id, ${jsonField("te.payload", "issue_number")},
         te.id, ${jsonField("te.payload", "label")}, te.kind, te.ts_ms
  ${SLICE_FROM_SQL}
  WHERE te.kind = ? AND te.rowid > ? AND te.rowid <= ?
    AND ${jsonField("te.payload", "issue_number")} IS NOT NULL`;

/**
 * - `ready`: every label event has its copy; the badge reads the small table.
 * - `filling`: older label events are still being copied; the answer is "no
 *   badge", never a partial one.
 * - `unavailable`: the table cannot be used; the badge comes from the old query.
 */
export type WorkflowLabelState = "ready" | "filling" | "unavailable";

/**
 * The one-time copy of the label events that are older than the table. One
 * object per database, owned by `TurnStore`, so that {@link giveUp} reaches the
 * badge.
 *
 * It can be broken off at any moment: the place reached is kept in memory only,
 * the next start begins again, and a repeat does no harm (`INSERT OR IGNORE`).
 * The place is NOT stored on purpose: a database that is compacted may give its
 * rows new numbers, and a stored place could then skip some for good. Only
 * "complete" is stored, in the transaction of the last slice.
 */
export class WorkflowLabelFill {
  private kindIndex = 0;
  private lastRowid = 0;
  /** `PRAGMA schema_version` when the pass in hand began. */
  private passSchema = 0;
  private complete = false;
  private gaveUp = false;
  private saidUnreadable = false;
  private copied = 0;

  constructor(private readonly db: Database) {}

  /** Rows copied by this object so far (for the log). */
  get copiedRows(): number {
    return this.copied;
  }

  /**
   * Never throws: when the marker or the schema cannot be read the table is "not
   * usable" and the old query answers. The start of the hub asks this, and one
   * damaged page of `_migration_markers` must not keep the hub from starting.
   */
  state(): WorkflowLabelState {
    try {
      return this.readState();
    } catch {
      return "unavailable";
    }
  }

  /** {@link state}, but MAY throw: the copy counts that as a failure and tries again. */
  readState(): WorkflowLabelState {
    if (this.complete) return "ready";
    if (this.gaveUp) return "unavailable";
    // The objects first: a marker without its triggers says nothing any more.
    if (!allObjectsThere(this.db) || !hasMarkerTable(this.db)) {
      return "unavailable";
    }
    this.complete =
      firstRow(
        this.db,
        "SELECT 1 FROM _migration_markers WHERE key = ?",
        WORKFLOW_LABEL_FILL_MARKER
      ) !== null;
    return this.complete ? "ready" : "filling";
  }

  /** The start's work once more, when a locked database stopped it. */
  startAgain(): WorkflowLabelStart {
    return withShortBusyTimeout(this.db, () =>
      applyWorkflowLabelEvents(this.db)
    );
  }

  /** False when the triggers cannot be compiled: then no event of any kind is stored. */
  eventsAreStored(): boolean {
    try {
      compileTriggers(this.db);
      return true;
    } catch (error) {
      return !isCompileError(error);
    }
  }

  /** For this run of the hub the badge comes from the old query. */
  giveUp(): void {
    this.gaveUp = true;
  }

  /**
   * The one way to read label events: `read(true)` from the small table when it is
   * complete, `whileFilling` while the copy runs, `read(false)` from the old query
   * when the table cannot be used. A read of the small table that fails is such a
   * case for THIS answer only: the damage may lie under one session, or in another
   * table that the query reads too, and the other sessions stay fast. One line in
   * a run, however many reads fail.
   */
  answer<T>(read: (fromSmallTable: boolean) => T, whileFilling: T): T {
    const state = this.state();
    if (state === "filling") return whileFilling;
    if (state === "ready") {
      try {
        return read(true);
      } catch (error) {
        if (!this.saidUnreadable) {
          this.saidUnreadable = true;
          console.error(
            "[Store] Workflow labels could not be read by way of workflow_label_events. Where that happens the old, slower query answers:",
            error
          );
        }
      }
    }
    return read(false);
  }

  /**
   * One slice: at most `budgetMs` of reading plus one row, then one short write.
   * MAY throw (a busy database); the place then stays where it was.
   */
  step(budgetMs: number): void {
    if (this.kindIndex === 0 && this.lastRowid === 0) {
      this.passSchema = schemaVersion(this.db);
    }
    const kind = LABEL_KINDS[this.kindIndex];
    // This read only finds where the slice ends and brings its pages into
    // memory. Its rows are never stored: the repair script may delete one of
    // them before the write below, and that copy would then stay for good.
    const slice = this.readSlice(kind, budgetMs);
    const nextKind = slice.atEnd ? this.kindIndex + 1 : this.kindIndex;
    const last = nextKind === LABEL_KINDS.length;

    const write = this.db.transaction((): number | null => {
      // Somebody changed the schema since the pass began, or an object is gone.
      // The table may be a new, empty one now, so only a pass from the beginning
      // may be marked complete.
      if (
        schemaVersion(this.db) !== this.passSchema ||
        !allObjectsThere(this.db)
      ) {
        return null;
      }
      const rows = this.db
        .prepare(SLICE_COPY_SQL)
        .run(kind, this.lastRowid, slice.lastRowid).changes;
      if (last) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO _migration_markers
               (key, applied_at, rows_affected, strategy, metadata)
             VALUES (?, ?, ?, 'copy-in-slices', '{"issue":7485}')`
          )
          .run(WORKFLOW_LABEL_FILL_MARKER, Date.now(), this.copied + rows);
      }
      return rows;
    });
    const rows = withShortBusyTimeout(this.db, () => write.immediate());

    // Only after the commit: a write that failed is done again from here.
    if (rows === null) {
      this.kindIndex = 0;
      this.lastRowid = 0;
      return;
    }
    this.copied += rows;
    this.complete = last;
    this.kindIndex = nextKind;
    this.lastRowid = slice.atEnd ? 0 : slice.lastRowid;
  }

  /** Slices one after the other until the copy is complete or `budgetMs` is used. */
  runFor(budgetMs: number): void {
    const end = performance.now() + budgetMs;
    while (this.readState() === "filling") {
      const left = end - performance.now();
      if (left <= 0) return;
      this.step(left);
    }
  }

  private readSlice(
    kind: string,
    budgetMs: number
  ): { lastRowid: number; atEnd: boolean } {
    const end = performance.now() + budgetMs;
    const statement = this.db.prepare(SLICE_READ_SQL);
    let lastRowid = this.lastRowid;
    let rows = 0;
    try {
      for (const row of statement.iterate(kind, this.lastRowid)) {
        lastRowid = (row as { rid: number }).rid;
        rows += 1;
        // After EVERY row: one can cost four pages, and those are milliseconds
        // each on a slow disk.
        if (rows >= FILL_MAX_ROWS || performance.now() >= end) {
          return { lastRowid, atEnd: false };
        }
      }
      return { lastRowid, atEnd: true };
    } finally {
      statement.finalize();
    }
  }
}

// As in throughput/factsStore.ts: bun:sqlite is synchronous, so a wait for the
// lock stops the whole hub. The connection's own 5 s are far too long there.
function withShortBusyTimeout<T>(db: Database, fn: () => T): T {
  const row = firstRow(db, "PRAGMA busy_timeout");
  const before = Number(row ? Object.values(row)[0] : 5000);
  try {
    firstRow(db, `PRAGMA busy_timeout = ${FILL_BUSY_TIMEOUT_MS}`);
    return fn();
  } finally {
    firstRow(db, `PRAGMA busy_timeout = ${before}`);
  }
}

const STEP_MS = 25;
const PAUSE_MS = 50;
const RETRY_MS = 1_000;
const MAX_FAILURES_IN_A_ROW = 10;

/**
 * Finishes the copy beside the running hub: 25 ms of work, 50 ms of pause. When
 * the table or a trigger is missing it first does the start's work again, because
 * a start that met a locked database could neither make them nor drop triggers
 * that stop every event. It ends by itself, so it is no `SupervisedLoop` (System
 * Jobs would show a job that is gone). Its lines hold counts only, never a label or
 * a session's name.
 */
export function startWorkflowLabelFill(
  fill: WorkflowLabelFill,
  deps: {
    log: Pick<Console, "log" | "error">;
    pauseMs?: number;
    retryMs?: number;
  }
): { stop(): void } {
  const { log, pauseMs = PAUSE_MS, retryMs = RETRY_MS } = deps;
  const startedAt = performance.now();
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const next = (ms: number): void => {
    timer = setTimeout(tick, ms);
  };
  /** One failure more; the tenth in a row ends the copy for this run. */
  const failed = (reason: unknown, eventsAreStored: boolean): void => {
    failures += 1;
    if (failures === MAX_FAILURES_IN_A_ROW) {
      fill.giveUp();
      log.error(
        `[Store] The copy of older label events failed ${failures} times in a row and ends for this run. Badges come from the old, slower query until the next start:`,
        reason
      );
    }
    // Triggers that cannot be compiled stop every event, so that is never given up.
    if (failures < MAX_FAILURES_IN_A_ROW || !eventsAreStored) next(retryMs);
  };
  const tick = (): void => {
    timer = null;
    try {
      if (fill.readState() === "unavailable") {
        const start = fill.startAgain();
        if (start === "retry") {
          failed("the database was locked", fill.eventsAreStored());
          return;
        }
        if (start === "unusable" || fill.readState() === "unavailable") {
          fill.giveUp();
          return; // the start said why
        }
      }
      if (fill.readState() === "filling") fill.step(STEP_MS);
      failures = 0;
      if (fill.readState() !== "ready") {
        next(pauseMs);
        return;
      }
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      log.log(
        `[Store] Workflow badges are complete again: ${fill.copiedRows} older label events copied in ${seconds} s`
      );
    } catch (error) {
      failed(error, true);
    }
  };

  log.log(
    "[Store] Copying older label events for the workflow badges; the session list shows no badges until this is done"
  );
  next(0);
  return {
    stop(): void {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
