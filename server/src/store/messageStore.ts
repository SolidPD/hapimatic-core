// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";

import type { StoredMessage } from "./types";
import {
  addMessage,
  getMessages,
  getMessagesAfter,
  countPendingUserMessages,
  seqOfMessage,
  getMessageTextByLocalId,
  hasMessageWithLocalId,
} from "./messages";

/** Issue #7225 (XD1): the opener walk's bound (L2: a longer turn finds none). */
export const TURN_OPENER_MAX_ROWS = 200;
/** Issue #7225: the opener row is read in full only under this size. */
export const TURN_OPENER_MAX_CHARS = 64 * 1024;
/**
 * Issue #7225 (the code review's cost point): a row in the walk is parsed for
 * its fields only under this size. A larger row reads with an unknown role,
 * which the boundary rule counts as an agent row (today's answer), so one huge
 * tool output cannot make every Stop check parse tens of megabytes.
 */
export const TURN_OPENER_SCAN_MAX_CHARS = 1024 * 1024;

/** Issue #7225 (R3): what {@link MessageStore.getTurnOpener} read. */
export type TurnOpenerRead = {
  seq: number;
  createdAt: number;
  /** The opener's parsed content; null when over the size cap or unparsable. */
  content: unknown;
  /** An agent row (or one whose role could not be read) lies between the opener and the turn start. */
  agentRowBeforeTurn: boolean;
  /** A Claude-side turn-opening record was stored after the opener. */
  claudeOpenerAfter: boolean;
};

export class MessageStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  addMessage(
    sessionId: string,
    content: unknown,
    localId?: string,
    generatedAt?: number
  ): StoredMessage {
    return addMessage(this.db, sessionId, content, localId, generatedAt);
  }

  /**
   * Whether `sessionId` holds a message with this `localId`: the de-duplication
   * key `addMessage` already reads. It is the replay guard in `persistWithRecord`
   * (#6453), and lets a Submit tell where an earlier attempt was delivered (#6454).
   */
  hasLocalId(sessionId: string, localId: string): boolean {
    return hasMessageWithLocalId(this.db, sessionId, localId);
  }

  /** The text stored under this `localId`, or undefined when there is none (#7440). */
  textByLocalId(sessionId: string, localId: string): string | undefined {
    return getMessageTextByLocalId(this.db, sessionId, localId);
  }

  getMessages(
    sessionId: string,
    limit: number = 200,
    beforeSeq?: number
  ): StoredMessage[] {
    return getMessages(this.db, sessionId, limit, beforeSeq);
  }

  getMessagesAfter(
    sessionId: string,
    afterSeq: number,
    limit: number = 200
  ): StoredMessage[] {
    return getMessagesAfter(this.db, sessionId, afterSeq, limit);
  }

  /** #4194 (Task 4): the current seq of a session's message, or null. */
  seqOfMessage(sessionId: string, id: string): number | null {
    return seqOfMessage(this.db, sessionId, id);
  }

  /** #4194 (Task 4): user rows after `afterSeq` the wrapper takes as input. */
  countPendingUserMessages(sessionId: string, afterSeq: number): number {
    return countPendingUserMessages(this.db, sessionId, afterSeq);
  }

  /**
   * The id of the newest of a session's last `window` messages whose stored JSON
   * contains `needle` (#6455: the message that holds a tool call, by its id).
   * `instr`, so no row is parsed and nothing in the needle is a wildcard.
   */
  findRecentMessageIdContaining(
    sessionId: string,
    needle: string,
    window: number = 20
  ): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM (
           SELECT id, seq, content FROM messages
           WHERE session_id = ? ORDER BY seq DESC LIMIT ?
         ) WHERE instr(content, ?) > 0 ORDER BY seq DESC LIMIT 1`
      )
      .get(sessionId, window, needle) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * A session's newest messages, newest first, created at or after `sinceMs`
   * (#6455: the turn a Detected pin is read from). A row longer than `maxChars` is
   * returned with `content: null` and never parsed, because one stored message
   * can be hundreds of kilobytes.
   *
   * #6458 Task 11b (#6527 CR-2): bounded by `seq` first, through
   * idx_messages_session(session_id, seq), then filtered by `created_at`, the
   * way `findRecentMessageIdContaining` does. Filtering by `created_at` inside
   * the ordered scan walked back through the whole session when few rows were
   * recent, on the main thread, on every nudged turn.
   */
  getRecentMessagesBounded(
    sessionId: string,
    options: { limit: number; sinceMs: number; maxChars: number }
  ): Array<{ id: string; createdAt: number; content: unknown }> {
    const rows = this.db
      .prepare(
        `SELECT id, created_at,
                CASE WHEN length(content) <= ? THEN content END AS content
         FROM (
           SELECT id, seq, created_at, content FROM messages
           WHERE session_id = ? ORDER BY seq DESC LIMIT ?
         )
         WHERE created_at >= ?
         ORDER BY seq DESC`
      )
      .all(
        options.maxChars,
        sessionId,
        options.limit,
        options.sinceMs
      ) as Array<{ id: string; created_at: number; content: string | null }>;
    return rows.map(row => {
      let content: unknown = null;
      if (row.content !== null) {
        try {
          content = JSON.parse(row.content);
        } catch {
          content = null;
        }
      }
      return { id: row.id, createdAt: row.created_at, content };
    });
  }

  /**
   * Issue #7225 (R3, expert review XD1, XF6, XF8): the opener of the turn that
   * started at `turnStartedAt`, for the Pins turn check's per-turn backstop.
   *
   * A bounded, newest-first walk over at most `maxRows` (200) of the session's
   * newest rows, through idx_messages_session(session_id, seq), reading only
   * `seq`, `created_at` and the few JSON fields the boundary rule needs, never
   * every row's content. The opener is the newest row whose role is `user` and
   * whose `created_at` is at or before `atOrBeforeMs` (the caller passes
   * `turnStartedAt + 2000`); only that row is read in full, and only under
   * `maxChars` (64 KiB; over it, `content` is null). A row over
   * `scanMaxChars` (1 MiB) is not parsed at all and reads with an unknown role. Null when no user row lies
   * within the bound (a turn longer than the walk, L2).
   *
   * The boundary facts, over the rows stored after the opener:
   * - `agentRowBeforeTurn`: an agent row (or a row whose role cannot be read)
   *   stored before `turnStartedAt`, so the opener opened an earlier turn;
   * - `claudeOpenerAfter`: a Claude-side turn-opening record, so a later turn
   *   opened without the wrapper posting a new turn start (the stale-start
   *   case). That is an agent output whose data is a `user` record that is
   *   neither a tool result, a meta (synthetic) record, nor a sidechain row; or
   *   a `user` row the wrapper stored from Claude (`meta.sentFrom` `cli`: a
   *   prompt typed in the terminal or a task notification, apiSession.ts
   *   `sendClaudeSessionMessage`). A meta record (a system reminder, a caveat, a
   *   skill body, Stop-hook feedback) lands inside a turn and opens none.
   * Either one means the opener does not count. Throws on a store error; the
   * caller's own catch keeps today's answer.
   */
  getTurnOpener(
    sessionId: string,
    options: {
      atOrBeforeMs: number;
      turnStartedAt: number;
      maxRows?: number;
      maxChars?: number;
      scanMaxChars?: number;
    }
  ): TurnOpenerRead | null {
    const rows = this.db
      .prepare(
        `WITH recent AS (
           SELECT seq, created_at,
                  CASE WHEN length(content) <= ? AND json_valid(content)
                    THEN content END AS c
           FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?
         )
         SELECT seq, created_at,
                json_extract(c, '$.role') AS role,
                json_extract(c, '$.content.type') AS ctype,
                json_extract(c, '$.content.data.type') AS dtype,
                json_extract(c, '$.content.data.isSidechain') AS sidechain,
                json_extract(c, '$.content.data.isMeta') AS is_meta,
                json_extract(c, '$.content.data.message.content[0].type') AS first_block,
                json_extract(c, '$.meta.sentFrom') AS sent_from
         FROM recent ORDER BY seq DESC`
      )
      .all(
        options.scanMaxChars ?? TURN_OPENER_SCAN_MAX_CHARS,
        sessionId,
        options.maxRows ?? TURN_OPENER_MAX_ROWS
      ) as Array<{
      seq: number;
      created_at: number;
      role: string | null;
      ctype: string | null;
      dtype: string | null;
      sidechain: number | null;
      is_meta: number | null;
      first_block: string | null;
      sent_from: string | null;
    }>;
    let agentRowBeforeTurn = false;
    let claudeOpenerAfter = false;
    for (const row of rows) {
      if (row.role === "user") {
        if (row.created_at > options.atOrBeforeMs) {
          if (row.sent_from === "cli") claudeOpenerAfter = true;
          continue;
        }
        const full = this.db
          .prepare(
            `SELECT CASE WHEN length(content) <= ? THEN content END AS content
             FROM messages WHERE session_id = ? AND seq = ?`
          )
          .get(
            options.maxChars ?? TURN_OPENER_MAX_CHARS,
            sessionId,
            row.seq
          ) as { content: string | null } | null;
        let content: unknown = null;
        if (full?.content) {
          try {
            content = JSON.parse(full.content);
          } catch {
            content = null;
          }
        }
        return {
          seq: row.seq,
          createdAt: row.created_at,
          content,
          agentRowBeforeTurn,
          claudeOpenerAfter,
        };
      }
      if (row.created_at < options.turnStartedAt) agentRowBeforeTurn = true;
      if (
        row.role === "agent" &&
        row.ctype === "output" &&
        row.dtype === "user" &&
        row.sidechain !== 1 &&
        row.first_block !== "tool_result" &&
        row.is_meta !== 1
      ) {
        claudeOpenerAfter = true;
      }
    }
    return null;
  }

  /** Get the highest message seq for a session, or 0 if no messages exist */
  getMaxSeq(sessionId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM messages WHERE session_id = ?"
      )
      .get(sessionId) as { maxSeq: number } | undefined;
    return row?.maxSeq ?? 0;
  }
}
