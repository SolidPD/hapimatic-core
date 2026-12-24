// SPDX-License-Identifier: AGPL-3.0-only
import {
  formatPinAnswersMessage,
  PIN_ANSWERS_MESSAGE_FOLLOWS_LINE,
  PIN_ANSWERS_MESSAGE_MAX_CHARS,
  type PinAnswersMessageInput,
} from "@hapi/protocol";
import { withOperatorMessage } from "./pinOperatorMessage";

export type ComposedAnswers =
  /** `submittedLocal`: the heading's time, which a shortened stored note names (#6969 E2). */
  | { ok: true; text: string; notSavedCut: boolean; submittedLocal: string }
  | { ok: false; reason: "empty" }
  | { ok: false; reason: "too_large"; length: number };

/**
 * #6540 R8: compose the message, with the relay line when relayed, in up to three
 * forms, so `notSaved` never makes a Submit refuse for size when today's code
 * would send it: as built; with every `notSaved.files` emptied, counts kept; and
 * without `notSaved`, which is exactly today's message. A refusal is form 3's, so
 * its text is today's. `notSavedCut` says form 3 was sent. #6757 may add forms.
 *
 * #7440 (R11): with `messageFollows`, the message ends with the one fixed line
 * that says the operator's own message comes next. The line never costs an
 * answer or a `notSaved` list: where it does not fit, the message goes without.
 * `operatorMessage` (#7754) is his words when they go inside this message
 * instead, after the block (`withOperatorMessage`); the two never go together.
 */
export function composeAnswers(
  input: PinAnswersMessageInput,
  relay: string | undefined,
  messageFollows = false,
  operatorMessage?: string
): ComposedAnswers {
  const forms = [input.entries];
  if (input.entries.some(entry => entry.notSaved)) {
    forms.push(
      input.entries.map(entry =>
        entry.notSaved
          ? { ...entry, notSaved: { count: entry.notSaved.count, files: [] } }
          : entry
      ),
      input.entries.map(({ notSaved: _, ...entry }) => entry)
    );
  }
  let refusal: ComposedAnswers = { ok: false, reason: "empty" };
  for (const [form, entries] of forms.entries()) {
    const message = formatPinAnswersMessage({ ...input, entries });
    if (!message.ok) {
      if (message.reason === "empty") return message;
      refusal = message;
      continue;
    }
    const answers = withOperatorMessage(
      relay === undefined ? message.text : `${relay}\n\n${message.text}`,
      operatorMessage
    );
    if (answers.length <= PIN_ANSWERS_MESSAGE_MAX_CHARS) {
      const withLine = `${answers}\n\n${PIN_ANSWERS_MESSAGE_FOLLOWS_LINE}`;
      const addLine =
        messageFollows && withLine.length <= PIN_ANSWERS_MESSAGE_MAX_CHARS;
      return {
        ok: true,
        text: addLine ? withLine : answers,
        notSavedCut: form === 2,
        submittedLocal: message.block.submittedLocal,
      };
    }
    refusal = { ok: false, reason: "too_large", length: answers.length };
  }
  return refusal;
}
