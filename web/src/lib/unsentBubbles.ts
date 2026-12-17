// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7310 Task 12 (PP-1): keep unsent message bubbles across a worker swap's
 * reload.
 *
 * A failed send's text lives only in the client-only optimistic store
 * (`queryKeys.optimisticMessages`, #2556), and the composer and its draft were
 * cleared at the send. The swap's reload waits for a chat send to settle (Task
 * 11, web/src/lib/chatSendInFlight.ts), but a send that settled as failed, is
 * still pending at the 30 s cap, or is paused offline would lose its text at
 * the reload. So the reload saves those bubbles to sessionStorage first, and
 * the reloaded page puts them back as `failed` bubbles with Retry. A Retry
 * re-sends with the same `localId`, so the server stores the message once
 * (server/src/store/index.ts refuses a second copy of a localId); a bubble
 * whose message the server did store is dropped when that message arrives
 * (`mergeMessages`, web/src/lib/messages.ts). Nothing is sent without a tap.
 */
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import { upsertOptimisticBubble } from "@/lib/messages";
import type { DecryptedMessage } from "@/types/api";

/** sessionStorage key (per tab and per origin, so per instance). */
export const UNSENT_BUBBLES_KEY = "hapi:unsent-bubbles:v1";

/** A save older than this is dropped at restore. */
export const UNSENT_BUBBLES_MAX_AGE_MS = 10 * 60 * 1000;

type SavedBubble = {
  sessionId: string;
  id: string;
  localId: string;
  originalText: string;
  createdAt: number;
};

type SavedRecord = { v: 1; writtenAt: number; bubbles: SavedBubble[] };

/** The optimistic store's key prefix (`["optimistic-messages", id]`). */
const OPTIMISTIC_PREFIX = queryKeys.optimisticMessages("").slice(0, 1);

function isUnsent(message: DecryptedMessage): boolean {
  if (message.status === "failed") return true;
  // A successful enqueue re-keys `localId` to the server's queue row while `id`
  // keeps the client id: such a bubble is already in the server queue.
  return message.status === "sending" && message.id === message.localId;
}

/**
 * Save every unsent bubble (status `failed`, or `sending` and never accepted
 * by the server) to sessionStorage, replacing an earlier save. Best effort.
 */
export function saveUnsentBubbles(
  client: QueryClient,
  now: number = Date.now()
): void {
  try {
    const bubbles: SavedBubble[] = [];
    for (const query of client
      .getQueryCache()
      .findAll({ queryKey: OPTIMISTIC_PREFIX })) {
      const sessionId = query.queryKey[1];
      const data = query.state.data;
      if (typeof sessionId !== "string" || !Array.isArray(data)) continue;
      for (const message of data as DecryptedMessage[]) {
        if (!isUnsent(message)) continue;
        if (typeof message.localId !== "string") continue;
        if (typeof message.originalText !== "string") continue;
        if (message.originalText.length === 0) continue;
        bubbles.push({
          sessionId,
          id: message.id,
          localId: message.localId,
          originalText: message.originalText,
          createdAt: message.createdAt,
        });
      }
    }
    if (bubbles.length === 0) {
      sessionStorage.removeItem(UNSENT_BUBBLES_KEY);
      return;
    }
    const record: SavedRecord = { v: 1, writtenAt: now, bubbles };
    sessionStorage.setItem(UNSENT_BUBBLES_KEY, JSON.stringify(record));
  } catch {
    // no storage, or a full one: the reload goes on without the save
  }
}

function readRecord(raw: string | null): SavedRecord | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedRecord>;
    if (parsed?.v !== 1 || typeof parsed.writtenAt !== "number") return null;
    if (!Array.isArray(parsed.bubbles)) return null;
    return parsed as SavedRecord;
  } catch {
    return null;
  }
}

/**
 * Put saved bubbles back as `failed` (one-shot: the key is deleted at once).
 * Called once at boot, before the first render.
 */
export function restoreUnsentBubbles(
  client: QueryClient,
  now: number = Date.now()
): void {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(UNSENT_BUBBLES_KEY);
    if (raw === null) return;
    sessionStorage.removeItem(UNSENT_BUBBLES_KEY);
  } catch {
    return;
  }
  const record = readRecord(raw);
  if (!record || now - record.writtenAt > UNSENT_BUBBLES_MAX_AGE_MS) return;
  for (const saved of record.bubbles) {
    if (
      typeof saved?.sessionId !== "string" ||
      typeof saved.id !== "string" ||
      typeof saved.localId !== "string" ||
      typeof saved.originalText !== "string" ||
      typeof saved.createdAt !== "number"
    ) {
      continue;
    }
    client.setQueryData<DecryptedMessage[]>(
      queryKeys.optimisticMessages(saved.sessionId),
      current =>
        upsertOptimisticBubble(current, {
          id: saved.id,
          seq: null,
          localId: saved.localId,
          content: { role: "user", content: saved.originalText },
          createdAt: saved.createdAt,
          status: "failed",
          originalText: saved.originalText,
        })
    );
  }
}
