// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useAssistantState } from "@assistant-ui/react";
import { useToast } from "@/components/Toast";
import {
  detachFromPrompt,
  deliveredWordsAction,
  forgetDeliveredWords,
  forgetPromptSendDelivered,
  promptSendRoute,
  PROMPT_SEND_FRESH_MS,
  requestPromptSend,
  useAttachedToPrompt,
  useDeliveredWords,
  usePromptSendDelivered,
  usePromptSendReady,
  type PromptWaitReason,
} from "@/lib/pins/promptAttach";
import { useStagedCount } from "@/lib/pins/staging";

/**
 * Said when a Send cannot carry the attached answers, so they wait for the
 * next one. One text per reason, so the operator reads why this message went
 * alone (#7266 R17).
 */
export const PINS_WAIT_TEXT: Record<PromptWaitReason, string> = {
  "not-ready":
    "Your pin answers stay attached. Pins is not ready on this page yet, so they go with your next message",
  "approval-token":
    "An approval goes by itself. Your pins wait for your next message.",
  files:
    "Your pin answers stay attached. They cannot go with files, so they go with your next message",
  command:
    "Your pin answers stay attached. They cannot go with a command, so they go with your next message",
  "too-long":
    "Your pin answers stay attached. They cannot go with a message over 20,000 characters, so they go with your next message",
};

/**
 * Whether this session's staged answers go with its next message: Submit
 * attached them, and something is still staged. Once attached, everything
 * staged when Send is pressed goes, and the Pins line shows that count. It
 * detaches when nothing is left (sent, or cleared on the Pins tab), so answers
 * staged after that need their own Submit.
 */
export function usePinsAttached(sessionId: string | undefined): boolean {
  const id = sessionId ?? "";
  const flagged = useAttachedToPrompt(id);
  const count = useStagedCount(id);
  useEffect(() => {
    if (flagged && count === 0) detachFromPrompt(id);
  }, [flagged, count, id]);
  return flagged && count > 0;
}

/** What the prompt field needs of its composer. */
type ComposerApi = { composer(): { setText(text: string): void } };

/**
 * What the prompt field does after an ordinary send (`handleSubmit` in
 * `HappyComposer.tsx`): return the chat to its newest message, re-arm the
 * kiosk keyboard, and open the window in which Stop is live.
 */
export type PromptSendEffects = {
  onUserSend?: () => void;
  rearmSuppression: () => void;
  markSendDispatched: () => void;
};

/**
 * The prompt field's side of "answers with my message" (`@/lib/pins/promptAttach`).
 *
 * `attached` enables Send on an empty field, because the answers alone are
 * something to send. `send(text, hasFiles, queued)` is asked first by the
 * field's Send: true means the Pins line took the words and sends them with
 * the answers, so the field sends nothing itself and keeps its text until the
 * server says it was delivered. Files, a slash command, a message over the
 * Submit's limit and an approval token cannot ride a pins Submit, so those go
 * out as usual, the answers wait for the next message, and a notice says why.
 *
 * `queued` is the number of messages queued in the field. It does not change
 * the route: it travels with the Send, and the dialog says it and waits for a
 * press, because a message with answers goes ahead of the queue.
 *
 * When the session takes a Send that rode, `effects` run once, as after an
 * ordinary send. They run on the delivery, not on the delivered words, which
 * a Send from an empty field does not have. The Stop window covers the gap
 * between a send and its turn, so it is opened only while that gap is open:
 * not when the turn already runs, not for a retry the server answered by
 * replay, and not when this field reads the delivery late.
 */
export function usePinsPromptSend(
  sessionId: string | undefined,
  api: ComposerApi,
  clearDraft: () => void,
  effects: PromptSendEffects
): {
  attached: boolean;
  send: (text: string, hasFiles: boolean, queued: number) => boolean;
} {
  const id = sessionId ?? "";
  const flagged = usePinsAttached(sessionId);
  // Only while a Pins line can take the Send: with none, an empty field has
  // nothing to send, and a message goes out as usual.
  const ready = usePromptSendReady(id);
  const attached = flagged && ready;
  const text = useAssistantState(({ composer }) => composer.text);
  const deliveredWords = useDeliveredWords(id);
  const { showToast } = useToast();

  // The words were delivered with the answers: drop them from the field. Only
  // while the field still holds exactly them, because the answer can arrive
  // after the operator typed something new. An empty field waits, since a
  // field that has just mounted fills from its saved draft a moment later.
  useEffect(() => {
    if (deliveredWords === null) return;
    const action = deliveredWordsAction(text, deliveredWords);
    if (action === "wait") return;
    forgetDeliveredWords(id);
    if (action === "forget") return;
    if (text !== "") api.composer().setText("");
    clearDraft();
  }, [deliveredWords, text, id, api, clearDraft]);

  // The session took the Send handed over. The effects and the thread's
  // state are read when this runs, so the prompt field need not keep the
  // effects stable between renders, and a turn that starts later does not
  // run them again.
  const sendDelivered = usePromptSendDelivered(id);
  const afterSend = useRef(effects);
  afterSend.current = effects;
  const running = useRef(false);
  running.current = useAssistantState(({ thread }) => thread.isRunning);
  useEffect(() => {
    if (sendDelivered === null) return;
    forgetPromptSendDelivered(id, sendDelivered.id);
    afterSend.current.onUserSend?.();
    afterSend.current.rearmSuppression();
    // The Stop window is for the gap before the turn starts. Opened once the
    // turn runs, nothing would close it but its 30-second limit, and Stop
    // would look live after a short turn had ended. Read late (this field was
    // away when the answer arrived), the turn is under way or over.
    const fresh = Date.now() - sendDelivered.at <= PROMPT_SEND_FRESH_MS;
    if (sendDelivered.turnStarts && fresh && !running.current) {
      afterSend.current.markSendDispatched();
    }
  }, [sendDelivered, id]);

  const send = useCallback(
    (words: string, hasFiles: boolean, queued: number): boolean => {
      const next = promptSendRoute({
        attached: flagged && id !== "",
        words,
        hasFiles,
        ready,
      });
      if (next.route === "wait") {
        showToast(PINS_WAIT_TEXT[next.reason], { type: "info" });
      }
      if (next.route !== "ride") return false;
      // False when a Send is already in hand: this press changes nothing, and
      // the field still sends nothing itself.
      requestPromptSend(id, words.trim(), { queued });
      return true;
    },
    [flagged, ready, id, showToast]
  );

  return useMemo(() => ({ attached, send }), [attached, send]);
}
