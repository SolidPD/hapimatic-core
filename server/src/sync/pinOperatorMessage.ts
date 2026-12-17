// SPDX-License-Identifier: AGPL-3.0-only
import {
  appendOperatorMessage,
  type PinSubmissionRequest,
} from "@hapi/protocol";

/**
 * #7266: the operator's own message on a pins Submit. `message` is what the
 * operator typed in the prompt field: it is delivered in the same user message,
 * after the answers block, so the agent reads both in one turn. It is recorded
 * on no pin, goes only when at least one entry does (an all-dropped Submit
 * refuses as before and the words stay with the operator), and never with a
 * relay. The message keeps `kind: "pin-answers"`, so nothing in it, the
 * operator's words included, is read as an approval.
 *
 * Kept apart from `pinSubmission.ts`, which is at its line cap, as
 * `pinWordsHold.ts` is. `composeAnswers` (`pinAnswersCompose.ts`) calls
 * `withOperatorMessage`, which is where the words join the answers block.
 */
type WithMessage = Pick<PinSubmissionRequest, "message">;

/**
 * The text to send: the composed answers, then the operator's words when the
 * request carries any. The words go after the block (`appendOperatorMessage`
 * says why never before) and count against the same cap.
 */
export function withOperatorMessage(
  answers: string,
  operatorMessage: string | undefined
): string {
  return operatorMessage === undefined
    ? answers
    : appendOperatorMessage(answers, operatorMessage);
}

/**
 * The refusal of words sent with a relay, as the status, code and text a
 * Submit refuses with, or null. The operator's own message is for the session
 * it was typed to. A relay goes to another session's chat, so the two never go
 * together; the web sends the answers alone and keeps the words in the prompt
 * field.
 */
export function messageWithRelayRefusal(
  request: WithMessage,
  deliveredTo: string | undefined
): readonly [400, "pin_message_with_relay", string] | null {
  if (request.message === undefined || deliveredTo === undefined) return null;
  return [
    400,
    "pin_message_with_relay",
    "Your message cannot go to the Project Manager with the answers. Send the answers alone",
  ];
}

/** What a refusal for size tells the operator to do. */
export function tooLargeHint(request: WithMessage): string {
  return request.message === undefined
    ? "Send fewer answers at once."
    : "Shorten your message, or send fewer answers at once.";
}

/**
 * `messageDelivered` for a response, present only when the request carried the
 * operator's words. True when the message in the chat holds them: the one just
 * sent, or on a replay the one already there, because one id belongs to one
 * request, so that message was composed from this one. False when the Submit
 * succeeded and no message went out.
 */
export function messageDelivered(
  request: WithMessage,
  delivered: boolean
): { messageDelivered?: boolean } {
  return request.message === undefined ? {} : { messageDelivered: delivered };
}
