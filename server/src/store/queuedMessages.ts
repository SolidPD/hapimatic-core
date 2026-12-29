// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageOrigin } from "../sync/sentFrom";
import { ORIGIN_CLASSES } from "../sync/callerOrigin";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { hasMessageWithLocalId } from "./messages";

/**
 * Issue #1325: server-backed message queue.
 *
 * Functional-style query layer for the queued_messages table. Wrapped by
 * QueuedMessageStore (matches the SessionStore/ErrorLogStore pattern).
 *
 * Idempotency: when clientGeneratedId is supplied, the partial unique index
 * idx_queued_msgs_session_client guarantees ON CONFLICT semantics. Callers
 * receive {result: "deduplicated", row} instead of a duplicate insert — this
 * is how the legacy sessionStorage migration path stays safe across retries.
 *
 * Ordering: position is a per-session monotonic integer assigned at enqueue,
 * from the hub's clock (#8229); it has gaps, and no message's place moves.
 * popHeadQueuedMessage performs a transactional SELECT min(position) + DELETE
 * for atomicity against concurrent removeQueuedMessageAt calls.
 */

export interface StoredQueuedMessage {
  id: string;
  sessionId: string;
  namespace: string;
  body: string;
  position: number;
  createdAt: number;
  updatedAt: number;
  clientGeneratedId: string | null;
  /** #6715 (R11): who queued (or last edited) the message. A record only. */
  origin?: MessageOrigin;
}

interface QueuedMessageRow {
  id: string;
  session_id: string;
  namespace: string;
  body: string;
  position: number;
  created_at: number;
  updated_at: number;
  client_generated_id: string | null;
  origin_json?: string | null;
}

function rowToStored(row: QueuedMessageRow): StoredQueuedMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    namespace: row.namespace,
    body: row.body,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    clientGeneratedId: row.client_generated_id,
    ...readStoredOrigin(row.origin_json),
  };
}

/** #6715: a stored origin, or nothing when absent or unreadable (never a throw). */
function readStoredOrigin(json: string | null | undefined): {
  origin?: MessageOrigin;
} {
  if (!json) return {};
  try {
    const value = JSON.parse(json) as unknown;
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (ORIGIN_CLASSES as readonly unknown[]).includes(
        (value as { class?: unknown }).class
      )
    ) {
      return { origin: value as MessageOrigin };
    }
  } catch {
    // unreadable: no origin
  }
  return {};
}

export type EnqueueResult =
  | { result: "inserted"; row: StoredQueuedMessage }
  | { result: "deduplicated"; row: StoredQueuedMessage };

/** #8229: see the places in {@link enqueueQueuedMessage}. */
const FIRST_PLACE_JUMP = 1_000;

export function enqueueQueuedMessage(
  db: Database,
  args: {
    sessionId: string;
    namespace: string;
    body: string;
    clientGeneratedId?: string | null;
    origin?: MessageOrigin;
    // #7669 (R3): the times of a message that is put back after a failed send.
    // Only the two put-backs pass them; no route does.
    createdAt?: number;
    updatedAt?: number;
    // #8229: the row that a failed send took out. Only the two put-backs pass it.
    putBack?: { id: string; position: number };
  },
  // #8229: the last place this hub gave out in the session; none since its start.
  lastPlace?: number
): EnqueueResult {
  const txn = db.transaction((): EnqueueResult => {
    if (args.clientGeneratedId) {
      const existing = db
        .prepare(
          "SELECT * FROM queued_messages WHERE session_id = ? AND client_generated_id = ? LIMIT 1"
        )
        .get(args.sessionId, args.clientGeneratedId) as
        | QueuedMessageRow
        | undefined;
      if (existing) {
        return { result: "deduplicated", row: rowToStored(existing) };
      }
    }

    const nextPosRow = db
      .prepare(
        "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM queued_messages WHERE session_id = ?"
      )
      .get(args.sessionId) as { next: number } | undefined;
    const next = nextPosRow?.next ?? 0;
    const now = Date.now();
    // #8229: a place is an order and an address, and an edit from an old list
    // goes by it, so no place is given out twice. The clock holds that over a
    // restart; `lastPlace` holds it for several messages in one millisecond.
    // The first place after a start jumps past those that ran ahead of a clock
    // that was set back. A message put back into an empty queue is found where
    // it was.
    const { putBack } = args;
    let position = Math.max(next, now);
    if (putBack && next === 0) position = putBack.position;
    else if (lastPlace === undefined) position += FIRST_PLACE_JUMP;
    else position = Math.max(position, lastPlace + 1);

    const createdAt = args.createdAt ?? now;
    // #8229: an X names the id, so a put-back keeps it, unless the chat holds a
    // message under it already: the delivery's double check would skip this one.
    const id =
      putBack && !hasMessageWithLocalId(db, args.sessionId, putBack.id)
        ? putBack.id
        : randomUUID();

    db.prepare(
      `INSERT INTO queued_messages (
        id, session_id, namespace, body, position, created_at, updated_at, client_generated_id, origin_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      args.sessionId,
      args.namespace,
      args.body,
      position,
      createdAt,
      args.updatedAt ?? createdAt,
      args.clientGeneratedId ?? null,
      args.origin ? JSON.stringify(args.origin) : null
    );

    const row = db
      .prepare("SELECT * FROM queued_messages WHERE id = ?")
      .get(id) as QueuedMessageRow;
    return { result: "inserted", row: rowToStored(row) };
  });

  // #8229: not `.immediate()`, on purpose. An enqueue that waits for a held
  // database holds the whole hub up (#7998); it fails at once instead (#7535).
  return txn();
}

export function listQueuedMessages(
  db: Database,
  sessionId: string,
  namespace: string
): StoredQueuedMessage[] {
  const rows = db
    .prepare(
      "SELECT * FROM queued_messages WHERE session_id = ? AND namespace = ? ORDER BY position ASC"
    )
    .all(sessionId, namespace) as QueuedMessageRow[];
  return rows.map(rowToStored);
}

export function popHeadQueuedMessage(
  db: Database,
  sessionId: string
): StoredQueuedMessage | null {
  const txn = db.transaction((): StoredQueuedMessage | null => {
    const row = db
      .prepare(
        "SELECT * FROM queued_messages WHERE session_id = ? ORDER BY position ASC LIMIT 1"
      )
      .get(sessionId) as QueuedMessageRow | undefined;
    if (!row) return null;
    db.prepare("DELETE FROM queued_messages WHERE id = ?").run(row.id);
    return rowToStored(row);
  });
  return txn();
}

/**
 * Issue #7405 fix round 4: take one queued message by its id and delete it,
 * with NO renumbering, as popHeadQueuedMessage does, so a position read before
 * the take still names the same row, or none. The drain takes a row this way
 * on a protected session when a held message sits ahead of it.
 */
export function takeQueuedMessageById(
  db: Database,
  sessionId: string,
  id: string
): StoredQueuedMessage | null {
  const txn = db.transaction((): StoredQueuedMessage | null => {
    const row = db
      .prepare(
        "SELECT * FROM queued_messages WHERE session_id = ? AND id = ? LIMIT 1"
      )
      .get(sessionId, id) as QueuedMessageRow | undefined;
    if (!row) return null;
    db.prepare("DELETE FROM queued_messages WHERE id = ?").run(row.id);
    return rowToStored(row);
  });
  return txn();
}

// #7669: all that JS's `trim` takes off; SQLite's own takes off the space alone.
const JS_WHITE_SPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007" +
  "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export function updateQueuedMessageAt(
  db: Database,
  sessionId: string,
  namespace: string,
  position: number,
  body: string,
  origin?: MessageOrigin
): StoredQueuedMessage | null {
  const txn = db.transaction((): StoredQueuedMessage | null => {
    const now = Date.now();
    // #6715 (R11): an edit records its caller origin; none keeps the old one.
    // #7669: an edit that changes no word keeps the time, because `updated_at`
    // is read as the age of the words. The page's editor trims what it saves, so
    // white space at the ends is no change. SQLite reads the old `body` in a SET.
    const result = db
      .prepare(
        `UPDATE queued_messages
         SET body = ?,
             updated_at = CASE WHEN trim(body, ?) = ?
                               THEN updated_at ELSE ? END,
             origin_json = COALESCE(?, origin_json)
         WHERE session_id = ? AND namespace = ? AND position = ?`
      )
      .run(
        body,
        JS_WHITE_SPACE,
        body.trim(),
        now,
        origin ? JSON.stringify(origin) : null,
        sessionId,
        namespace,
        position
      );
    if (result.changes === 0) return null;
    const row = db
      .prepare(
        "SELECT * FROM queued_messages WHERE session_id = ? AND namespace = ? AND position = ?"
      )
      .get(sessionId, namespace, position) as QueuedMessageRow | undefined;
    return row ? rowToStored(row) : null;
  });
  return txn();
}

/**
 * The X of an older page, which knows the place alone. #8229: it moves no other
 * message, so a place that a page has read never comes to mean another one.
 */
export function removeQueuedMessageAt(
  db: Database,
  sessionId: string,
  namespace: string,
  position: number
): boolean {
  return (
    db
      .prepare(
        "DELETE FROM queued_messages WHERE session_id = ? AND namespace = ? AND position = ?"
      )
      .run(sessionId, namespace, position).changes > 0
  );
}

/** #8229: the X on a waiting message: that one, wherever it stands, or none. */
export function removeQueuedMessageById(
  db: Database,
  sessionId: string,
  namespace: string,
  id: string
): boolean {
  return (
    db
      .prepare(
        "DELETE FROM queued_messages WHERE session_id = ? AND namespace = ? AND id = ?"
      )
      .run(sessionId, namespace, id).changes > 0
  );
}

export function clearQueuedMessages(
  db: Database,
  sessionId: string,
  namespace: string
): number {
  const result = db
    .prepare(
      "DELETE FROM queued_messages WHERE session_id = ? AND namespace = ?"
    )
    .run(sessionId, namespace);
  return result.changes;
}

export function deleteQueuedMessagesForSession(
  db: Database,
  sessionId: string
): number {
  const result = db
    .prepare("DELETE FROM queued_messages WHERE session_id = ?")
    .run(sessionId);
  return result.changes;
}
