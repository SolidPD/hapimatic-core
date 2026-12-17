// SPDX-License-Identifier: AGPL-3.0-only
import {
  formatPinAnswersMessage,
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
 * `operatorMessage` (#7266) goes after the block (`withOperatorMessage`).
 */
export function composeAnswers(
  input: PinAnswersMessageInput,
  relay: string | undefined,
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
    const answers =
      relay === undefined ? message.text : `${relay}\n\n${message.text}`;
    const text = withOperatorMessage(answers, operatorMessage);
    if (text.length <= PIN_ANSWERS_MESSAGE_MAX_CHARS) {
      return {
        ok: true,
        text,
        notSavedCut: form === 2,
        submittedLocal: message.block.submittedLocal,
      };
    }
    refusal = { ok: false, reason: "too_large", length: text.length };
  }
  return refusal;
}
