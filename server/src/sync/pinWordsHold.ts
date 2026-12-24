// SPDX-License-Identifier: AGPL-3.0-only
import {
  PIN_WORDS_ELSEWHERE_CODE,
  PinsIdSchema,
  type PinSubmissionEntry,
} from "@hapi/protocol";

import type { UnsentMark } from "../store/pinUnsentMarks";

/**
 * #6994 (PR-C, R16, ER4): how the owning node uses each tab's unsent-words
 * marks. Kept apart from `pinSubmission.ts` and `pinRouteHelpers.ts`, which
 * are near their line cap, so the Submit, the automatic pick and a Project
 * Manager's ruling read one rule.
 */

/**
 * Who sent a Submit, from the authenticated request, never the body: R13's
 * per-origin `pinsClient` (another device or address) and the sending tab's
 * `pinsTab` (another tab on the same address). N1, SR11.
 */
export type PinsSubmitter = { pinsClient?: string; pinsTab?: string };

/** What the rules read of the pins: an open pin's live marks. */
export type PinMarkReader = {
  liveUnsentMarks(
    sessionId: string,
    key: string,
    now: number,
    options?: { exceptTab?: string }
  ): UnsentMark[];
};

/** One id header's value, kept only when it is a valid id. */
export function readPinsId(value: string | undefined): string | undefined {
  return PinsIdSchema.safeParse(value).success ? value : undefined;
}

/**
 * Only a PR-C page names both ids, and only it keeps a hub-held entry staged
 * and offers its release. Any other Submit (a `pinsClient` and no tab, N2; or
 * neither id, SR12) is refused whole while a mark stands: the Pins PM's PR-C
 * revision of N2 and SR12 (2026-12-10), because a page from before PR-C
 * forgets a per-entry dropped choice it does not keep staged.
 */
export function namesBothIds(submitter: PinsSubmitter): boolean {
  return submitter.pinsClient !== undefined && submitter.pinsTab !== undefined;
}

/** Whether any of these pins carries a live mark from any tab. */
export function anyMarked(
  pins: PinMarkReader,
  sessionId: string,
  keys: Iterable<string>,
  now: number
): boolean {
  for (const key of keys) {
    if (pins.liveUnsentMarks(sessionId, key, now).length > 0) return true;
  }
  return false;
}

/** The latest expiry of a pin's live marks, or undefined when none stands. */
export function markedUntil(
  pins: PinMarkReader,
  sessionId: string,
  key: string,
  now: number
): number | undefined {
  const marks = pins.liveUnsentMarks(sessionId, key, now);
  return marks.length > 0 ? Math.max(...marks.map(m => m.until)) : undefined;
}

export const PIN_WORDS_ELSEWHERE_REASON =
  "you typed words on this pin on another device, address, or tab that this Submit does not carry";
/** SR10: a Project Manager has no tab, so every mark counts. */
export const PIN_WORDS_MARKED_TEXT =
  "The operator is typing on this pin, so a Project Manager cannot rule on it now: try again later";

export type WordsHold = { code: string; reason: string; wordsChars: number };

/**
 * Task 19: why a settling entry from a Submit naming both ids waits, or
 * undefined when it goes. The pin stays open. The submitting tab's own mark
 * never holds. Another tab's mark holds when it names another `pinsClient`,
 * or the same one with words this address's storage does not hold yet (round
 * 23, B: text not yet staged, or staged words not yet written), because words
 * that storage holds are in the Submit or held by the submitting tab's own
 * hold (N1).
 * `from: ["elsewhere"]` is the operator's Send without them, so it goes and
 * the agent is told.
 */
export function wordsHoldOf(
  pins: PinMarkReader,
  sessionId: string,
  entry: PinSubmissionEntry,
  now: number,
  submitter: PinsSubmitter
): WordsHold | undefined {
  if (!namesBothIds(submitter)) return undefined;
  if (entry.wordsNotSent?.from.includes("elsewhere")) return undefined;
  const holding = pins
    .liveUnsentMarks(sessionId, entry.key, now, {
      exceptTab: submitter.pinsTab,
    })
    .filter(m => m.pinsClient !== submitter.pinsClient || m.unstaged);
  if (holding.length === 0) return undefined;
  return {
    code: PIN_WORDS_ELSEWHERE_CODE,
    reason: PIN_WORDS_ELSEWHERE_REASON,
    wordsChars: holding.reduce((sum, m) => sum + m.chars, 0),
  };
}

/** The Submit window: whether a mark that landed since refuses or holds it. */
export function marksHold(
  pins: PinMarkReader,
  sessionId: string,
  keys: Iterable<string>,
  settling: readonly PinSubmissionEntry[],
  { now = Date.now(), ...submitter }: PinsSubmitter & { now?: number }
): boolean {
  return (
    (!namesBothIds(submitter) && anyMarked(pins, sessionId, keys, now)) ||
    settling.some(entry => wordsHoldOf(pins, sessionId, entry, now, submitter))
  );
}
