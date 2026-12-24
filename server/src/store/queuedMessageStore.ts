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
  }): EnqueueResult {
    return enqueueQueuedMessage(this.db, args);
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

  clear(sessionId: string, namespace: string): number {
    return clearQueuedMessages(this.db, sessionId, namespace);
  }

  deleteForSession(sessionId: string): number {
    return deleteQueuedMessagesForSession(this.db, sessionId);
  }
}
