// SPDX-License-Identifier: AGPL-3.0-only
import type { StagedPin, StagedPins } from "@/lib/pins/staging";

/*
 * #8155 (the Lead PM, 2026-12-27): old words stay where they are. A closed pin
 * keeps his words in sight (`keptOpen.ts`) only when they are not from before
 * the version that brought this.
 */

/** Written once, by the first page load of that version, and never again. */
export const OLD_WORDS_KEY = "hapi:pinsOldWords:v1";

/** When that load was, and how many letters each pin held then. */
type Line = { at: number; letters: Record<string, number> };
/** With the pins this page load has shown open. */
export type OldWordsLine = Line & { seenOpen: Set<string> };
let line: OldWordsLine | null = null;

/**
 * The pins he typed on since this page was loaded and sent nothing from since,
 * by session and pin. They keep their row whatever another device's answer
 * counts as left behind, because that count names no device.
 */
export const typedHere = new Set<string>();

/** His letters on a pin, no blanks: a draft moved into the note adds none. */
const letterCount = (entry: StagedPin | undefined): number =>
  [entry?.note, entry?.writeIn, entry?.questions, entry?.questionDraft]
    .flat()
    .join("")
    .replace(/\s/g, "").length;

/** Read once a page load, before he can type; `sessions` with their words. */
export function oldWordsLine(
  sessions: () => ReadonlyArray<readonly [string, StagedPins]>
): OldWordsLine {
  if (line) return line;
  let drawn: Line | null = null;
  try {
    drawn = JSON.parse(localStorage.getItem(OLD_WORDS_KEY) ?? "null");
  } catch {
    // One that cannot be read is drawn anew.
  }
  if (!drawn?.letters) {
    drawn = { at: Date.now(), letters: {} };
    for (const [sessionId, pins] of sessions()) {
      for (const [key, entry] of Object.entries(pins)) {
        drawn.letters[`${sessionId}\u0000${key}`] = letterCount(entry);
      }
    }
    try {
      localStorage.setItem(OLD_WORDS_KEY, JSON.stringify(drawn));
    } catch {
      // Full or disabled: this page has its line, the next load draws anew.
    }
  }
  return (line = { ...drawn, seenOpen: new Set() });
}

/** A hub's clock this far ahead of the device's brings no old words back. */
const HUB_CLOCK_SLACK_MS = 10 * 60_000;

/**
 * Whether a closed pin's words are from before the line: no letter added since,
 * never shown open by this page, and closed (`closedAt`, the hub's clock) no
 * later than it. Letters and not the entry's `updatedAt`, because saving a
 * pin's files, settling a Submit and Add as note move that time too.
 */
export function hasOldWords(
  { at, letters, seenOpen }: OldWordsLine,
  id: string,
  entry: StagedPin | undefined,
  closedAt: string
): boolean {
  if (seenOpen.has(id)) return false;
  if (Date.parse(closedAt) > at + HUB_CLOCK_SLACK_MS) return false;
  return letterCount(entry) <= (letters[id] ?? 0);
}

/** Test-only: a new page load. */
export function __resetOldWords(): void {
  line = null;
  typedHere.clear();
}
