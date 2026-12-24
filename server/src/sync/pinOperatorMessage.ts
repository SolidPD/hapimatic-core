// SPDX-License-Identifier: AGPL-3.0-only
import {
  appendOperatorMessage,
  type PinSubmissionRequest,
} from "@hapi/protocol";

/**
 * #7266, #7754: the operator's words inside the answers message, after the
 * block, so the agent has them once it has taken the answers. The answers
 * message keeps `kind: "pin-answers"`, so nothing in it, his words included,
 * is read as an approval. They are recorded on no pin, go only when at least
 * one entry does, and never with a relay. Which sessions get this form is
 * decided in `pinOwnMessage.ts`; to all others his words go apart (#7440).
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
