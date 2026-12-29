// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageOrigin } from "../sync/sentFrom";
import type { Database } from "bun:sqlite";

import {
  clearQueuedMessages,
  deleteQueuedMessagesForSession,
  enqueueQueuedMessage,
  listQueuedMessages,
  popHeadQueuedMessage,
  removeQueuedMessageAt,
  removeQueuedMessageById,
  takeQueuedMessageById,
  updateQueuedMessageAt,
  type EnqueueResult,
  type StoredQueuedMessage,
} from "./queuedMessages";

/**
 * Issue #1325: server-backed message queue store.
 *
 * Class wrapper for the queue query functions in queuedMessages.ts. Matches
 * the SessionStore / ErrorLogStore pattern so it slots cleanly into Store.
 */
export class QueuedMessageStore {
  private readonly db: Database;
  /** #8229: the last place given out in each session since the start. */
  private readonly lastPlace = new Map<string, number>();

  constructor(db: Database) {
    this.db = db;
  }

  enqueue(args: {
    sessionId: string;
    namespace: string;
    body: string;
    clientGeneratedId?: string | null;
    origin?: MessageOrigin;
    /** #7669 (R3): given by a put-back alone; see enqueueQueuedMessage. */
    createdAt?: number;
    updatedAt?: number;
    /** #8229: given by a put-back alone; see enqueueQueuedMessage. */
    putBack?: { id: string; position: number };
  }): EnqueueResult {
    const { sessionId, putBack } = args;
    const done = enqueueQueuedMessage(
      this.db,
      args,
      this.lastPlace.get(sessionId)
    );
    // A message back at its own place was given none.
    const { position } = done.row;
    if (done.result === "inserted" && position !== putBack?.position) {
      this.lastPlace.set(sessionId, position);
    }
    return done;
  }

  list(sessionId: string, namespace: string): StoredQueuedMessage[] {
    return listQueuedMessages(this.db, sessionId, namespace);
  }

  popHead(sessionId: string): StoredQueuedMessage | null {
    return popHeadQueuedMessage(this.db, sessionId);
  }

  /** #7405 fix round 4: take one row by its id, with no renumbering. */
  takeById(sessionId: string, id: string): StoredQueuedMessage | null {
    return takeQueuedMessageById(this.db, sessionId, id);
  }

  updateAt(
    sessionId: string,
    namespace: string,
    position: number,
    body: string,
    origin?: MessageOrigin
  ): StoredQueuedMessage | null {
    return updateQueuedMessageAt(
      this.db,
      sessionId,
      namespace,
      position,
      body,
      origin
    );
  }

  removeAt(sessionId: string, namespace: string, position: number): boolean {
    return removeQueuedMessageAt(this.db, sessionId, namespace, position);
  }

  /** #8229: remove one row by its id; no other row moves. */
  removeById(sessionId: string, namespace: string, id: string): boolean {
    return removeQueuedMessageById(this.db, sessionId, namespace, id);
  }

  clear(sessionId: string, namespace: string): number {
    return clearQueuedMessages(this.db, sessionId, namespace);
  }

  deleteForSession(sessionId: string): number {
    this.lastPlace.delete(sessionId);
    return deleteQueuedMessagesForSession(this.db, sessionId);
  }
}
