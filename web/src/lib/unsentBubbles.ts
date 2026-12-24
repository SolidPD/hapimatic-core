// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7310 Task 12 (PP-1), #7363: keep unsent message bubbles across a reload.
 *
 * A failed send's text lives only in the client-only optimistic store
 * (`queryKeys.optimisticMessages`, #2556), and the composer and its draft were
 * cleared at the send. The swap's reload waits for a chat send to settle (Task
 * 11, web/src/lib/chatSendInFlight.ts), but a send that settled as failed, is
 * still pending at the 30 s cap, or is paused offline would lose its text at
 * the reload. So the reload saves those bubbles to sessionStorage first, and
 * the reloaded page puts them back as `failed` bubbles with Retry. A Retry
 * re-sends with the same `localId`, so the server stores a chat message once
 * (server/src/store/messages.ts keeps one row per localId; for a message to the
 * queue see `retrySafeSendingIds`); a bubble
 * whose message the server did store is dropped when that message arrives
 * (`mergeMessages`, web/src/lib/messages.ts). Nothing is sent without a tap.
 *
 * #7363: every other reload (Refresh, the PWA and chunk-load recoveries, the
 * browser's own) saves them too, at the page's end
 * (`saveUnsentBubblesAtPageHide`). The saved record lives in this tab's store
 * from a page's end to the next start, so a closed app or tab keeps none.
 */
import type { QueryClient } from "@tanstack/react-query";
import { CHAT_SEND_MUTATION_KEY } from "@/lib/chatSendInFlight";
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

// #7363: the client ids a worker swap's reload saved. The listener below keeps
// them while they are unsent, so it never narrows that fuller save; a message
// begun after it, while the old page still shows, is judged like any other.
let swapSavedIds = new Set<string>();

let stopSavingAtPageHide: () => void = () => {};

function isUnsent(message: DecryptedMessage): boolean {
  if (message.status === "failed") return true;
  // A successful enqueue re-keys `localId` to the server's queue row while `id`
  // keeps the client id: such a bubble is already in the server queue.
  return message.status === "sending" && message.id === message.localId;
}

/**
 * #7363: client ids of the `sending` messages a Retry cannot deliver twice. A
 * chat send carries its client id, and the hub stores one message per id
 * (server/src/store/messages.ts `addMessage`). An enqueue carries none, so it
 * counts only while it waits offline for its first try: it never left here.
 */
function retrySafeSendingIds(client: QueryClient): Set<unknown> {
  const pending = client
    .getMutationCache()
    .findAll({ mutationKey: CHAT_SEND_MUTATION_KEY, status: "pending" });
  return new Set(
    pending.map(({ state }) => {
      const chatSend = state.variables as { localId?: string } | undefined;
      const enqueue = state.context as { localId?: string } | undefined;
      const neverLeft = state.isPaused && state.failureCount === 0;
      return chatSend?.localId ?? (neverLeft ? enqueue?.localId : undefined);
    })
  );
}

function collectBubbles(
  client: QueryClient,
  wanted: (message: DecryptedMessage) => boolean
): SavedBubble[] {
  const bubbles: SavedBubble[] = [];
  for (const query of client
    .getQueryCache()
    .findAll({ queryKey: OPTIMISTIC_PREFIX })) {
    const sessionId = query.queryKey[1];
    const data = query.state.data;
    if (typeof sessionId !== "string" || !Array.isArray(data)) continue;
    for (const message of data as DecryptedMessage[]) {
      if (!isUnsent(message) || !wanted(message)) continue;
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
  return bubbles;
}

function writeRecord(record: SavedRecord): boolean {
  try {
    sessionStorage.setItem(UNSENT_BUBBLES_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace the saved record. When the store has no room for all of them, the
 * longest is left out until the rest fit, so one huge message does not cost the
 * others (#7363). Best effort: it never stops the reload.
 */
function saveBubbles(
  client: QueryClient,
  now: number,
  wanted: (message: DecryptedMessage) => boolean
): SavedBubble[] {
  let unsent: SavedBubble[] = [];
  try {
    unsent = collectBubbles(client, wanted);
    let left = unsent;
    if (left.length === 0) sessionStorage.removeItem(UNSENT_BUBBLES_KEY);
    while (left.length > 0) {
      if (writeRecord({ v: 1, writtenAt: now, bubbles: left })) break;
      const longest = left.reduce((a, b) =>
        b.originalText.length > a.originalText.length ? b : a
      );
      left = left.filter(bubble => bubble !== longest);
    }
  } catch {
    // no storage: the reload goes on without the save
  }
  return unsent;
}

/**
 * Save every unsent bubble (status `failed`, or `sending` and never accepted
 * by the server) to sessionStorage, replacing an earlier save. Best effort.
 * For a worker swap's reload, which first waits for sends to settle.
 */
export function saveUnsentBubbles(
  client: QueryClient,
  now: number = Date.now()
): void {
  const saved = saveBubbles(client, now, () => true);
  swapSavedIds = new Set(saved.map(bubble => bubble.localId));
}

/**
 * #7363: from now on save the unsent bubbles whenever this page ends, for the
 * reloads that are not a worker swap's: every `failed` one, and every `sending`
 * one that a Retry cannot deliver twice. Called at boot right after
 * `restoreUnsentBubbles`: before it, a page end would erase the saved record.
 * Not one-shot, because a page the browser put away can come back. It holds its
 * own messages, but another page of this tab may have saved more since: it takes
 * those over, and the record goes.
 */
export function saveUnsentBubblesAtPageHide(client: QueryClient): void {
  stopSavingAtPageHide();
  const onPageHide = () => {
    const retrySafe = retrySafeSendingIds(client);
    saveBubbles(
      client,
      Date.now(),
      ({ status, localId }) =>
        status === "failed" ||
        retrySafe.has(localId) ||
        (typeof localId === "string" && swapSavedIds.has(localId))
    );
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) restoreUnsentBubbles(client, Date.now(), true);
  };
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  stopSavingAtPageHide = () => {
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
  };
}

/** Test-only: forget the listeners and the swap's save, as a new page does. */
export function resetUnsentBubblesForTests(): void {
  stopSavingAtPageHide();
  stopSavingAtPageHide = () => {};
  swapSavedIds = new Set();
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
 * Called at boot, before the worker registration: a takeover that came during
 * the boot reloads there, and must find them in memory (#7363). A page the
 * browser shows again asks for `onlyMissing`: its own messages stay as they are.
 */
export function restoreUnsentBubbles(
  client: QueryClient,
  now: number = Date.now(),
  onlyMissing = false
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
  // #7363: an entry nobody reads is dropped after 5 minutes by default, and a
  // restored bubble's session may not be opened for longer than that.
  client.setQueryDefaults(OPTIMISTIC_PREFIX, { gcTime: Infinity });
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
        onlyMissing && current?.some(message => message.id === saved.id)
          ? current
          : upsertOptimisticBubble(current, {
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
