// SPDX-License-Identifier: AGPL-3.0-only
import type { StagedPin } from "./staging";

/*
 * The tests of the operator's own words on a staged pin, moved unchanged from
 * staging.ts (#7310 F1) so that file stays under the 1,500-line cap (#2077);
 * staging.ts re-exports them, so every importer is unchanged.
 */

/**
 * #6803: a chosen write-in with words, the only write-in a Submit sends. The
 * one test for it, so the pin's row, its moot notice and the Submit agree.
 */
export function hasChosenWriteIn(
  entry: Pick<StagedPin, "writeIn" | "writeInChosen"> | undefined
): boolean {
  return entry?.writeInChosen === true && Boolean(entry.writeIn?.trim());
}

/**
 * #6969 (R-2): the operator's own words on a staged pin: a note, write-in words
 * (chosen or a draft), a question, or a question draft. The one test every path
 * that keeps, shows, or forgets a pin's words uses, so none of them loses a
 * draft the others keep.
 */
export function hasOwnWords(
  entry:
    | Pick<StagedPin, "note" | "writeIn" | "questions" | "questionDraft">
    | undefined
): boolean {
  return (
    Boolean(entry?.note?.trim()) ||
    Boolean(entry?.writeIn?.trim()) ||
    (entry?.questions?.length ?? 0) > 0 ||
    Boolean(entry?.questionDraft?.trim())
  );
}

/** #6994: where unsent words were typed: the "Something else" row, or the Ask box. */
export type UnsentSource = "own-answer" | "question";

/** #6994: a pin's unsent words, each draft whole. */
export type UnsentWords = {
  /** The drafts joined by a blank line, the write-in first: what Copy copies. */
  text: string;
  /** Their length, the separator left out. */
  chars: number;
  from: UnsentSource[];
  writeIn?: string;
  questionDraft?: string;
};

/**
 * #6994 (R1, R7, R8): the words typed on a pin that no Submit sends: write-in
 * words not chosen as the answer, and a question typed but not added. Null when
 * there are none. The one test the Submit hold, the card, the completed pin and
 * Clear use, beside {@link hasOwnWords}, so they agree on what is unsent.
 */
export function unsentWords(
  entry:
    | Pick<StagedPin, "writeIn" | "writeInChosen" | "questionDraft">
    | undefined
): UnsentWords | null {
  const writeIn =
    entry?.writeInChosen !== true && entry?.writeIn?.trim()
      ? entry.writeIn
      : undefined;
  const questionDraft = entry?.questionDraft?.trim()
    ? entry.questionDraft
    : undefined;
  if (writeIn === undefined && questionDraft === undefined) return null;
  const parts = [writeIn, questionDraft].filter(
    (text): text is string => text !== undefined
  );
  return {
    text: parts.join("\n\n"),
    chars: parts.reduce((n, text) => n + text.length, 0),
    from: [
      ...(writeIn !== undefined ? (["own-answer"] as const) : []),
      ...(questionDraft !== undefined ? (["question"] as const) : []),
    ],
    ...(writeIn !== undefined ? { writeIn } : {}),
    ...(questionDraft !== undefined ? { questionDraft } : {}),
  };
}
