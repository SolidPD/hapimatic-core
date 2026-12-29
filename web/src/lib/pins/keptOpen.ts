// SPDX-License-Identifier: AGPL-3.0-only
import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type FocusEvent,
} from "react";
import type { Pin } from "@hapi/protocol";
import {
  COMPLETED_NO_ANSWER,
  COMPLETED_STATUSES,
  completedAnswerText,
  completedSummary,
  pmRuling,
  settledAt,
  settlingAnswerWordsNotSent,
  supersededView,
} from "@/lib/pins/ledger";
import {
  hasOwnWords,
  isReservedKey,
  useStagedPins,
  wordedSessions,
  type StagedPin,
} from "@/lib/pins/staging";
import { hasOldWords, oldWordsLine, typedHere } from "@/lib/pins/oldWords";
import { stagedWordChars } from "@/lib/pins/wordsGuard";

/*
 * #8155: a pin that closes while the operator types on it, or while words of
 * his stand on it, stays the same row in the same place with the same field.
 * The lists ask {@link useKeptOpen} which rows those are; a row reads "closed"
 * from its pin's status.
 */

// ── The one text field that has the focus ────────────────────────────────────

let typing: { id: string; field: object } | null = null;
let leaving: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const fieldId = (sessionId: string, key: string) => `${sessionId}\u0000${key}`;
const typingId = () => typing?.id ?? null;

function setTyping(next: typeof typing): void {
  const moved = typing?.id !== next?.id;
  typing = next;
  if (moved) for (const listener of [...listeners]) listener();
}

function subscribeTyping(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * How long after a blur he still counts as in the field: a row that moved at
 * once would take the button he is pressing from under his finger, and a move
 * to another field of the same pin is no leaving.
 */
export const LEAVE_MS = 400;

/**
 * `on` and `off` for a pin's text field. A blur that only leaves the window is
 * no leaving. It lets go at once when the field unmounts, because React runs no
 * blur for a field it removes.
 */
export function useTypingOn(sessionId: string, key: string) {
  const id = fieldId(sessionId, key);
  const field = useRef({
    on: () => {},
    off: (_event: FocusEvent<HTMLElement>) => {},
    drop: () => {
      if (typing?.field === field) setTyping(null);
    },
  }).current;
  field.on = () => {
    clearTimeout(leaving);
    setTyping({ id, field });
  };
  field.off = event => {
    if (document.activeElement === event.currentTarget) return;
    clearTimeout(leaving);
    leaving = setTimeout(field.drop, LEAVE_MS);
  };
  useEffect(() => field.drop, [field, id]);
  return field;
}

// ── Which rows stay ──────────────────────────────────────────────────────────

/**
 * Whether a closed pin keeps its field: he is in it, or words of his stand on
 * it. Not when he sent an answer without those words (`wordsNotSent` on the
 * record) and has added none since, unless he `typed` them since this page was
 * loaded and sent no answer from here. `elsewhere` in it means words another
 * device answered over, which may be the ones here, so those stay in sight.
 */
export function keepsField(
  pin: Pin,
  entry: StagedPin | undefined,
  isTyping: boolean,
  typed = false
): boolean {
  if (
    !COMPLETED_STATUSES.has(pin.status) ||
    pin.kind === "dashboard" ||
    isReservedKey(pin.key)
  ) {
    return false;
  }
  if (isTyping) return true;
  if (!hasOwnWords(entry)) return false;
  if (typed) return true;
  const left = settlingAnswerWordsNotSent(pin);
  return (
    !left ||
    left.from.every(place => place === "elsewhere") ||
    stagedWordChars(entry) > left.chars
  );
}

const NONE: ReadonlyMap<string, Pin> = new Map();

/**
 * The rows that keep their place, by key, each with the pin to place it by: a
 * pin he is typing on stays where it stood when he went into the field, open or
 * closed; a kept closed one where it last stood open, or, after a reload, where
 * it would stand open. A pin whose words are from before this version
 * (`hasOldWords`) stays in Completed. The row itself draws the real pin. The map
 * keeps its identity while nothing in it changes, so a letter does not rebuild a
 * list.
 */
export function useKeptOpen(
  sessionId: string,
  pins: readonly Pin[] | null
): ReadonlyMap<string, Pin> {
  const staged = useStagedPins(sessionId);
  const on = useSyncExternalStore(subscribeTyping, typingId, typingId);
  const seen = useRef(new Map<string, Pin>()).current;
  const kept = useRef(NONE);
  const line = oldWordsLine(wordedSessions);
  const next = new Map<string, Pin>();
  for (const pin of pins ?? []) {
    const id = fieldId(sessionId, pin.key);
    const entry = staged[pin.key];
    const isTyping = on === id;
    const typed = typedHere.has(id);
    let place = seen.get(pin.key);
    if (pin.status === "open") {
      line.seenOpen.add(id);
      if (!isTyping) place = pin;
    } else if (
      !keepsField(pin, entry, isTyping, typed) ||
      (!isTyping && !typed && hasOldWords(line, id, entry, settledAt(pin)))
    ) {
      seen.delete(pin.key);
      continue;
    }
    place ??= { ...pin, status: "open" };
    seen.set(pin.key, place);
    if (place !== pin) next.set(pin.key, place);
  }
  const same =
    next.size === kept.current.size &&
    [...next].every(([key, place]) => kept.current.get(key) === place);
  if (!same) kept.current = next.size > 0 ? next : NONE;
  return kept.current;
}

// ── What the page says above a field ─────────────────────────────────────────

const ANSWER_SHOWN_MAX = 80;

/** Who closed the pin and how it was answered, from its own record. */
export function closedLine(pin: Pin, zone: string): string {
  const said = completedSummary(pin, zone);
  const answer = completedAnswerText(pin);
  // Superseded and ruled pins name their reason themselves.
  if (answer === COMPLETED_NO_ANSWER || supersededView(pin) || pmRuling(pin)) {
    return said;
  }
  const shown =
    answer.length > ANSWER_SHOWN_MAX
      ? `${answer.slice(0, ANSWER_SHOWN_MAX - 1).trimEnd()}…`
      : answer;
  return `${said.slice(0, -1)}: ${shown}${/[.!?…]$/.test(shown) ? "" : "."}`;
}
