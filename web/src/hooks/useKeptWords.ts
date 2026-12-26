// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext, useLayoutEffect, useState } from "react";
import type { AssistantRuntime } from "@assistant-ui/react";
import { getStoredDrafts } from "@/hooks/usePromptDraft";

type HubDraft = string | null | undefined;

/** Where a session's page stands: the route's page, or one half of a split page. */
interface PageSlot {
  /** The pages that stand here now: one, or none. */
  open: number;
  words: Map<string, string>;
  /** Sessions whose field was emptied (sent, cleared) and not typed in since. */
  emptied: Set<string>;
}
export const newPageSlot = (): PageSlot => ({
  open: 0,
  words: new Map(),
  emptied: new Set(),
});
export const PageSlotContext = createContext<PageSlot>(newPageSlot());

/**
 * #7464: the prompt field's text of each session, on the way from one session
 * straight to another. The field used to live through such a move, so its text
 * was there again on the way back; the page is now built anew, so its place
 * keeps the text instead. It is no draft and has no rule for which text is
 * newer. The order is the one the field always had: on a move straight from a
 * session the field's own text, else this device's stored copy, else nothing if
 * the field was emptied here, else the hub's draft; on every other way in (the
 * list, another page, a session that loads first) the hub's draft alone, so the
 * kept text ends with the chat page.
 *
 * @returns the hub's draft for the field, or "" where the field stays empty.
 */
export function useKeptWords(
  runtime: AssistantRuntime,
  sessionId: string,
  hubDraft: HubDraft
): HubDraft {
  const slot = useContext(PageSlotContext);
  // Before the field is built, so it holds the text when it asks for its draft.
  const [staysEmpty] = useState(() => {
    if (slot.open === 0) return false;
    const kept =
      slot.words.get(sessionId) || getStoredDrafts()[sessionId]?.text;
    if (kept) runtime.thread.composer.setText(kept);
    return !kept && slot.emptied.has(sessionId);
  });
  useLayoutEffect(() => {
    const field = runtime.thread.composer;
    let last = field.getState().text;
    slot.open += 1;
    const unsubscribe = field.subscribe(() => {
      const { text } = field.getState();
      if (text) slot.emptied.delete(sessionId);
      else if (last) slot.emptied.add(sessionId);
      last = text;
    });
    return () => {
      // A transcript that comes after this is dropped, as a recording is.
      unsubscribe();
      slot.words.set(sessionId, last);
      slot.open -= 1;
      // The next session's page is built in the same step, or there is none.
      queueMicrotask(() => {
        if (slot.open > 0) return;
        slot.words.clear();
        slot.emptied.clear();
      });
    };
  }, [runtime, sessionId, slot]);
  return staysEmpty && hubDraft !== undefined ? "" : hubDraft;
}
