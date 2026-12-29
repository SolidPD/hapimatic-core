// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { scrubSecretTokens } from "@hapi/protocol";

import type { StoredMessage } from "./types";
import { safeJsonParse } from "./json";
import { isOperatorUserMessage } from "../sync/sentFrom";

type DbMessageRow = {
  id: string;
  session_id: string;
  content: string;
  created_at: number;
  seq: number;
  local_id: string | null;
};

function toStoredMessage(row: DbMessageRow): StoredMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    content: safeJsonParse(row.content),
    createdAt: row.created_at,
    seq: row.seq,
    localId: row.local_id,
  };
}

/**
 * Extract the top-level `role` string from a message's content, if any.
 * Used to detect user-role messages for the sessions.user_message_count counter (#1032).
 */
function extractRole(content: unknown): string | null {
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const role = (content as { role?: unknown }).role;
    return typeof role === "string" ? role : null;
  }
  return null;
}

/** #6453: whether the session already stores a message with this `localId`. */
export function hasMessageWithLocalId(
  db: Database,
  sessionId: string,
  localId: string
): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1"
      )
      .get(sessionId, localId)
  );
}

/**
 * The text of the user message with this `localId`, or undefined when the
 * session holds none (#7440: what an earlier attempt of a pin Submit stored).
 */
export function getMessageTextByLocalId(
  db: Database,
  sessionId: string,
  localId: string
): string | undefined {
  const row = db
    .prepare(
      "SELECT content FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1"
    )
    .get(sessionId, localId) as { content: string } | null;
  if (!row) return undefined;
  const content = safeJsonParse(row.content) as {
    content?: { text?: unknown };
  } | null;
  const text = content?.content?.text;
  return typeof text === "string" ? text : "";
}

export function addMessage(
  db: Database,
  sessionId: string,
  content: unknown,
  localId?: string,
  generatedAt?: number
): StoredMessage {
  const now = Date.now();
  // Use generatedAt as created_at if valid (not in the future, positive)
  const createdAt =
    generatedAt && generatedAt > 0 && generatedAt <= now ? generatedAt : now;

  const id = randomUUID();
  // #1587 + B4 #1957: mask secret tokens before persisting transcript content
  // to hapi.db. scrubSecretTokens covers Anthropic tokens (sk-ant-oat01-… OAuth
  // tokens, API keys, refresh tokens — #1587) AND non-Anthropic provider keys
  // (OpenAI/OpenRouter sk-…, Gemini AIza… — B4 defense-in-depth for an
  // accidental key paste; the conversational flow's primary control is never
  // putting the secret in the conversation). Scrubbing the serialized JSON
  // (vs. a recursive object walk) has no nesting depth limit and is a single
  // pass; the [REDACTED] marker is JSON-safe, so the row re-read below
  // (toStoredMessage → safeJsonParse) returns the masked content, propagating
  // redaction to the SSE broadcast and CLI-peer relay.
  // #3631: computed BEFORE the transaction — under BEGIN IMMEDIATE the write
  // lock is held from the first statement, so this pure (and for a large
  // payload, non-trivial) serialize + regex pass must not run inside the lock.
  const json = scrubSecretTokens(JSON.stringify(content));

  // Wrap the insert + counter bump in a single synchronous transaction so
  // the sessions.user_message_count stays in lockstep with the messages
  // table even if any sub-statement fails (#1032).
  const txn = db.transaction((): StoredMessage => {
    if (localId) {
      const existing = db
        .prepare(
          "SELECT * FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1"
        )
        .get(sessionId, localId) as DbMessageRow | undefined;
      if (existing) {
        return toStoredMessage(existing);
      }
    }

    // Determine seq based on whether this is a late-arriving message (Issue #952)
    // If generatedAt is provided and older than the latest message, insert in
    // chronological order by bumping later seq values.
    let msgSeq: number;
    const isLateArrival = generatedAt && generatedAt > 0 && generatedAt < now;

    if (isLateArrival) {
      const insertionPoint = db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS insertAfterSeq FROM messages WHERE session_id = ? AND created_at <= ?"
        )
        .get(sessionId, createdAt) as { insertAfterSeq: number };

      const laterCount = db
        .prepare(
          "SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND seq > ?"
        )
        .get(sessionId, insertionPoint.insertAfterSeq) as { count: number };

      if (laterCount.count > 0) {
        // Bump later seq values to make room for chronological insertion
        db.prepare(
          "UPDATE messages SET seq = seq + 1 WHERE session_id = ? AND seq > ?"
        ).run(sessionId, insertionPoint.insertAfterSeq);
        msgSeq = insertionPoint.insertAfterSeq + 1;
      } else {
        // No later messages — append normally
        const row = db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE session_id = ?"
          )
          .get(sessionId) as { nextSeq: number };
        msgSeq = row.nextSeq;
      }
    } else {
      // Normal path: append at end
      const row = db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM messages WHERE session_id = ?"
        )
        .get(sessionId) as { nextSeq: number };
      msgSeq = row.nextSeq;
    }

    db.prepare(
      `
          INSERT INTO messages (
              id, session_id, content, created_at, seq, local_id
          ) VALUES (
              @id, @session_id, @content, @created_at, @seq, @local_id
          )
      `
    ).run({
      id,
      session_id: sessionId,
      content: json,
      created_at: createdAt,
      seq: msgSeq,
      local_id: localId ?? null,
    });

    // Denormalized user-message counter (#1032). Only bump for role='user'
    // messages so the column matches what /api/sessions wants to report.
    if (extractRole(content) === "user") {
      db.prepare(
        "UPDATE sessions SET user_message_count = user_message_count + 1 WHERE id = ?"
      ).run(sessionId);
    }

    // Denormalized last-operator-message timestamp (#5254 R2): the ceiling
    // guard's inactivity gate. MAX keeps a late arrival (an older createdAt,
    // #952) from moving it backwards.
    // Fail-open: if the column migration ever failed, a missing column throws
    // at prepare (before any write) and must not stop the message itself from
    // being saved. (The guard's own read of the column then throws too and the
    // guard degrades through its fail-open catch, so nothing is stopped.)
    if (isOperatorUserMessage(content)) {
      try {
        db.prepare(
          "UPDATE sessions SET last_operator_message_at = MAX(IFNULL(last_operator_message_at, 0), ?) WHERE id = ?"
        ).run(createdAt, sessionId);
      } catch (error) {
        console.error(
          "[Store] could not update sessions.last_operator_message_at (#5254):",
          error
        );
      }
    }

    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as
      | DbMessageRow
      | undefined;
    if (!row) {
      throw new Error("Failed to create message");
    }
    return toStoredMessage(row);
  });

  // #3631: BEGIN IMMEDIATE. The body above is a read-then-write transaction
  // (the local_id dedup read and the MAX(seq) read, then the INSERT). Under the
  // default deferred BEGIN it opens a READ transaction first, and once a read
  // transaction is open SQLite no longer consults the busy handler when the
  // upgrade to writer finds another connection holding (or having committed) a
  // write: it returns SQLITE_BUSY immediately, so the connection-wide
  // busy_timeout (store/index.ts) never applied on this path. Taking the write
  // lock up front makes contention WAIT (up to busy_timeout, 5 s) and then read
  // the committed state, so seq is allocated after the other writer's commit.
  // First .immediate() use in the repo. Measured 2026-09-13 (RP1, 9 writer
  // processes x 200 back-to-back writes): deferred threw SQLITE_BUSY on
  // 1181/1800 writes; immediate persisted 1800/1800 with 0 throws, successful-
  // write p99 34 ms, worst single blocking hold 738 ms (ceiling: busy_timeout).
  return txn.immediate();
}

export function getMessages(
  db: Database,
  sessionId: string,
  limit: number = 200,
  beforeSeq?: number
): StoredMessage[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(200, limit))
    : 200;

  const rows =
    beforeSeq !== undefined && beforeSeq !== null && Number.isFinite(beforeSeq)
      ? (db
          .prepare(
            "SELECT * FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?"
          )
          .all(sessionId, beforeSeq, safeLimit) as DbMessageRow[])
      : (db
          .prepare(
            "SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?"
          )
          .all(sessionId, safeLimit) as DbMessageRow[]);

  return rows.reverse().map(toStoredMessage);
}

export function getMessagesAfter(
  db: Database,
  sessionId: string,
  afterSeq: number,
  limit: number = 200
): StoredMessage[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(200, limit))
    : 200;
  const safeAfterSeq = Number.isFinite(afterSeq) ? afterSeq : 0;

  const rows = db
    .prepare(
      "SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
    )
    .all(sessionId, safeAfterSeq, safeLimit) as DbMessageRow[];

  return rows.map(toStoredMessage);
}

/**
 * #4194 (Task 4): the CURRENT seq of message `id` in the session, or null when
 * the session has no such message. The #952 late-arrival insert moves seqs,
 * never ids, so a consumed cursor is kept as an id and read here.
 */
export function seqOfMessage(
  db: Database,
  sessionId: string,
  id: string
): number | null {
  const row = db
    .prepare("SELECT seq FROM messages WHERE id = ? AND session_id = ? LIMIT 1")
    .get(id, sessionId) as { seq: number } | undefined;
  return row ? row.seq : null;
}

/**
 * #4194 (Task 4): the backlog count's query. It reads through the role
 * expression index (`idx_messages_session_role`, store/index.ts), so it never
 * parses the agent rows of a busy turn, which can be large tool output; the
 * same index refuses a row that is not JSON on insert, so no row here needs a
 * json_valid guard.
 *
 * #7448: that index holds no seq, so on its own it hands over every user row
 * the session ever had. The rowid bound makes it start at the lowest rowid
 * stored above `seq`, which the (session_id, seq) index gives without reading a
 * message. So the count visits only the user rows stored since then: its cost
 * follows the backlog (plus one index entry per row above `seq`), not the
 * session's age. The number is the same for every `seq`: a row that counts is
 * itself above `seq`, so its rowid is at or above that minimum, whatever order
 * the rows were stored in (#952); with no row above `seq` the minimum is NULL
 * and the count is 0. The inner hint keeps the minimum on that index whatever
 * the planner's statistics say.
 */
export const PENDING_USER_COUNT_SQL = `SELECT COUNT(*) AS n FROM messages INDEXED BY idx_messages_session_role
  WHERE session_id = ?1 AND json_extract(content, '$.role') = 'user' AND seq > ?2
    AND rowid >= (SELECT MIN(rowid) FROM messages INDEXED BY idx_messages_session
                   WHERE session_id = ?1 AND seq > ?2)
    AND COALESCE(json_extract(content, '$.meta.sentFrom'), '') != 'cli'`;

/**
 * #4194 (fix round 2, F-A): the same count for a database created before the
 * role index existed (#826, 2026-04-03). Only `createSchema` makes that index
 * and an existing database runs migrations only, so on such a hub the hinted
 * form above fails to prepare ("no such index"). This form names no index; the
 * planner reads `idx_messages_session (session_id, seq)`, which every database
 * has had since the first schema, so it visits only the session's rows above
 * `seq` (the backlog and the current turn's agent rows) and never the whole
 * table. Such a table can hold a row that is not JSON, so each `json_extract`
 * reads the content only when `json_valid` passes (CASE evaluates only the
 * branch it takes; `json_extract(NULL, …)` is NULL).
 */
export const PENDING_USER_COUNT_SQL_NO_ROLE_INDEX = `SELECT COUNT(*) AS n FROM messages
  WHERE session_id = ? AND seq > ?
    AND json_extract(CASE WHEN json_valid(content) THEN content END, '$.role') = 'user'
    AND COALESCE(json_extract(CASE WHEN json_valid(content) THEN content END, '$.meta.sentFrom'), '') != 'cli'`;

/** One `sqlite_master` read per database (each `Store` opens its own). */
const roleIndexPresent = new WeakMap<Database, boolean>();

/**
 * #4194 (fix round 2, F-A): the count query this database can run: the role
 * index form where `idx_messages_session_role` exists, else the form that names
 * no index. Read once per database and cached; no migration builds the index.
 */
export function pendingUserCountSql(db: Database): string {
  let present = roleIndexPresent.get(db);
  if (present === undefined) {
    const row = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_role' LIMIT 1"
      )
      .get();
    present = row !== null && row !== undefined;
    roleIndexPresent.set(db, present);
  }
  return present
    ? PENDING_USER_COUNT_SQL
    : PENDING_USER_COUNT_SQL_NO_ROLE_INDEX;
}

/**
 * #4194 (Task 4): user messages stored after `afterSeq` that a session wrapper
 * takes as input: role `user` and not written by the wrapper's own side
 * (`sentFrom: "cli"`, the test #4682 uses to skip them), so terminal prompts
 * and agent rows never count.
 */
export function countPendingUserMessages(
  db: Database,
  sessionId: string,
  afterSeq: number
): number {
  const row = db
    .prepare(pendingUserCountSql(db))
    .get(sessionId, Number.isFinite(afterSeq) ? afterSeq : 0) as { n: number };
  return row.n;
}

/**
 * #7735: the time of the newest message that `countPendingUserMessages` would
 * count, 0 without one. By the role index it reads that row alone; a hub from
 * before the index walks back from the end of the chat to it.
 */
export function lastPendingUserMessageAt(
  db: Database,
  sessionId: string
): number {
  const byRole = pendingUserCountSql(db) === PENDING_USER_COUNT_SQL;
  const role = byRole
    ? "json_extract(content, '$.role') = 'user'"
    : "CASE WHEN json_valid(content) THEN json_extract(content, '$.role') END = 'user'";
  const row = db
    .prepare(
      `SELECT created_at AS at FROM messages
         INDEXED BY ${byRole ? "idx_messages_session_role" : "idx_messages_session"}
        WHERE session_id = ? AND ${role}
          AND COALESCE(json_extract(content, '$.meta.sentFrom'), '') != 'cli'
        ORDER BY ${byRole ? "rowid" : "seq"} DESC LIMIT 1`
    )
    .get(sessionId) as { at: number } | null;
  return row?.at ?? 0;
}

/**
 * #7735: the time of the newest row that is not a user's (the agent's words, the
 * program's own events), 0 without one. It walks back from the end of the chat
 * and passes the user's rows that stand there, so it needs no index of its own.
 */
export function lastAgentRowAt(db: Database, sessionId: string): number {
  const row = db
    .prepare(
      `SELECT created_at AS at FROM messages INDEXED BY idx_messages_session
        WHERE session_id = ?
          AND CASE WHEN json_valid(content) THEN json_extract(content, '$.role') END IS NOT 'user'
        ORDER BY seq DESC LIMIT 1`
    )
    .get(sessionId) as { at: number } | null;
  return row?.at ?? 0;
}
