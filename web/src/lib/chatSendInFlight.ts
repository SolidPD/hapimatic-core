// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7310 Task 11 (Q6-1): a worker swap's reload waits while a chat send is in
 * flight.
 *
 * The composer is cleared at the tap and the pending bubble lives only in
 * memory, so a reload that cuts a send's request before the server has it
 * loses the message. Every reload after a worker swap goes through one helper
 * in web/src/lib/sw-update.ts, which first waits here for the keyed send
 * mutations to settle.
 *
 * Keyed with {@link CHAT_SEND_MUTATION_KEY}: the send mutation
 * (web/src/hooks/mutations/useSendMessage.ts) and the queue's enqueue mutation
 * (web/src/hooks/queries/useQueuedMessages.ts), which together carry the
 * message box's send, both queue paths, Add to queue, Retry, quick replies and
 * approval taps. Not covered (direct API calls): the bulk send to selected
 * sessions, the fan-out and experiment prompts, and the feedback draft prompt;
 * the Pins Submit keeps its own pending record.
 */
import type { QueryClient } from "@tanstack/react-query";

/** The mutation key shared by the two chat-send mutations. */
export const CHAT_SEND_MUTATION_KEY = ["chat-send"] as const;

/**
 * The longest the reload waits: the request timeout
 * (`ApiClient.DEFAULT_TIMEOUT_MS`, web/src/api/client.ts), one attempt.
 */
export const CHAT_SEND_HOLD_CAP_MS = 30_000;

/** How many keyed chat sends are pending (a paused, offline one counts). */
export function pendingChatSends(client: QueryClient): number {
  return client.isMutating({ mutationKey: CHAT_SEND_MUTATION_KEY });
}

/**
 * Resolve once no keyed chat send is pending, or after `capMs`, whichever
 * comes first. Resolves at once when nothing is pending. Always unsubscribes.
 */
export function waitForChatSendsToSettle(
  client: QueryClient,
  capMs: number = CHAT_SEND_HOLD_CAP_MS
): Promise<void> {
  if (pendingChatSends(client) === 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    let done = false;
    let unsubscribe: () => void = () => {};
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, capMs);
    unsubscribe = client.getMutationCache().subscribe(() => {
      if (pendingChatSends(client) === 0) finish();
    });
    // A send that settled between the first count and the subscription.
    if (pendingChatSends(client) === 0) finish();
  });
}
