// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { Pin } from "@hapi/protocol";
import { pinDeadlineOf } from "@/lib/pins/deadline";
import {
  getStagedPins,
  hasChosenWriteIn,
  hasOwnWords,
  PICK_HELD_KEY_PREFIX,
  type StagedPin,
} from "@/lib/pins/staging";

/**
 * #6994 (R14; D7 widened by ER2; RM1, SR1, SR2): the words guard's state.
 *
 * Any words the operator types on an open pin turn its running automatic pick
 * off, so the pick can never answer the pin while those words stay unsent:
 * a note, write-in words (chosen or a draft), questions, a question draft
 * ({@link hasOwnWords}), and text a field holds that is not yet staged
 * ({@link noteFieldWords}). The app-level hook (`usePinsWordsGuard`) makes the
 * calls; this module holds what it decides from, and makes none, like staging.
 *
 * The pick time the guard turned off lives here, in a per-session map of its
 * own (`hapi:pinsPickHeld:v1:<session>`), never in a staged entry's `pickAt`:
 * `stageChoice` and `chooseWriteIn` strip `pickAt`, `stageDismiss` rebuilds
 * it, and `isEmptyEntry` deletes an entry holding only it. Staging's three
 * prunes forget the map with the session (SR16).
 *
 * Every restore of a pick asks {@link mayRestorePick} first: the guard's own
 * when the words go, the dismissal's Undo, the Submit dialog's
 * `releasePicks`, and the deadline dialog's turn-on. It sees words in every
 * tab of this device: each tab marks the pins it holds words on in a shared
 * entry of its own ({@link markTabWords}), so a tab with no words never
 * restores a pick another tab's words keep off (round 4, ilv-F2).
 *
 * Zod-free and React-light, like staging: the app root mounts the guard, so
 * this module is in the main bundle. Type imports are erased.
 */

/** `PIN_DEADLINE_MIN_LEAD_MS`, copied (Zod-free); wordsGuard.test.ts keeps them equal. */
export const PICK_MIN_LEAD_MS = 60_000;
/** `PIN_DEADLINE_LATE_NOTICE_MS`, copied (Zod-free); wordsGuard.test.ts keeps them equal. */
export const PICK_LATE_NOTICE_MS = 900_000;
/**
 * Headroom over the server's one-minute minimum: the server checks the lead on
 * its own clock after the request arrives, so a time that clears the minimum by
 * less than this on the client's clock would be refused.
 */
export const UNDO_RESTORE_MARGIN_MS = 10_000;

/**
 * The pick time a restore sets: the original when it is still far enough
 * ahead, else 15 minutes from now (#6539, ruling Q4). The dismissal's Undo, the
 * Submit dialog and the words guard share it.
 */
export function restoredPickAt(pickAt: number, now: number): number {
  return pickAt - now >= PICK_MIN_LEAD_MS + UNDO_RESTORE_MARGIN_MS
    ? pickAt
    : now + PICK_LATE_NOTICE_MS;
}

/**
 * An open pin whose automatic pick is armed: `deadlineAt` set and `deadlineBy`
 * not `off`. Steps pins take no pick, so a tick is never a trigger.
 */
export function hasRunningPick(pin: Pin): boolean {
  return pinDeadlineOf(pin) !== undefined && pin.deadlineBy !== "off";
}

const keyId = (sessionId: string, key: string) => `${sessionId}\u0000${key}`;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

// ── The held pick times ──────────────────────────────────────────────────────

/**
 * A held time and the hold that set it. Every hold gets a new `id`, so a
 * restore releases only the hold it acted on: another tab's newer hold of the
 * same time survives a late release (round 4, ilv-F3). `revision` is the pin's
 * revision in the off answer that set it, when the guard knows it, so a late
 * frame of an older revision never erases it (round 5, cr-F3). `words` names
 * the pin whose words keep it off when they are not on this pin: the one this
 * pin replaced (round 6, ilv-F3).
 */
export type HeldPick = {
  at: number;
  id: string;
  revision?: number;
  words?: string;
};
type HeldMap = Record<string, HeldPick>;

const newHoldId = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** A session's map while storage refuses it, so the page still restores. */
const memoryHeld = new Map<string, HeldMap>();

function readHeld(sessionId: string): HeldMap {
  // Memory holds a map only while storage refused its last write, so it is
  // newer than anything stored: a full store keeps an older copy.
  const memory = memoryHeld.get(sessionId);
  if (memory) return { ...memory };
  try {
    const raw = storage()?.getItem(PICK_HELD_KEY_PREFIX + sessionId);
    if (raw === null || raw === undefined) return {};
    const parsed = JSON.parse(raw) as { picks?: unknown };
    const out: HeldMap = {};
    if (parsed.picks && typeof parsed.picks === "object") {
      for (const [key, value] of Object.entries(parsed.picks)) {
        // A bare number is a time held before round 4, with no hold id.
        const held =
          typeof value === "number"
            ? { at: value, id: "" }
            : (value as Partial<HeldPick> | null);
        if (
          typeof held?.at === "number" &&
          Number.isFinite(held.at) &&
          typeof held.id === "string"
        ) {
          const read: HeldPick = { at: held.at, id: held.id };
          if (
            typeof held.revision === "number" &&
            Number.isFinite(held.revision)
          )
            read.revision = held.revision;
          if (typeof held.words === "string") read.words = held.words;
          out[key] = read;
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeHeld(sessionId: string, map: HeldMap): void {
  const empty = Object.keys(map).length === 0;
  try {
    const store = storage();
    if (!store) throw new Error("no storage");
    if (empty) store.removeItem(PICK_HELD_KEY_PREFIX + sessionId);
    else {
      store.setItem(
        PICK_HELD_KEY_PREFIX + sessionId,
        JSON.stringify({ updatedAt: Date.now(), picks: map })
      );
    }
    memoryHeld.delete(sessionId);
  } catch {
    if (empty) memoryHeld.delete(sessionId);
    else memoryHeld.set(sessionId, map);
  }
}

/** The pick time the guard turned off on this pin and may restore. */
export function heldPickAt(sessionId: string, key: string): number | undefined {
  return readHeld(sessionId)[key]?.at;
}

/** The held time with the hold that set it, for a restore to release by. */
export function heldPick(sessionId: string, key: string): HeldPick | undefined {
  return readHeld(sessionId)[key];
}

/**
 * Keep `at` as the time to restore once the pin's words go; a new hold every
 * time. `revision` is the pin's revision in the node's answer, when known;
 * `words` the pin whose words keep it off, when it is another (ilv-F3).
 */
export function holdPick(
  sessionId: string,
  key: string,
  at: number,
  revision?: number,
  words?: string
): string {
  const id = newHoldId();
  const held: HeldPick = { at, id };
  if (revision !== undefined) held.revision = revision;
  if (words !== undefined) held.words = words;
  writeHeld(sessionId, { ...readHeld(sessionId), [key]: held });
  return id;
}

/**
 * Forget a held time: restored, settled off, or no pick to restore. Given the
 * `id` of the hold a restore acted on, only that hold is forgotten (ilv-F3).
 */
export function releaseHeldPick(
  sessionId: string,
  key: string,
  id?: string
): void {
  const map = readHeld(sessionId);
  const held = map[key];
  if (held === undefined || (id !== undefined && held.id !== id)) return;
  const { [key]: _released, ...rest } = map;
  writeHeld(sessionId, rest);
}

/**
 * A `pin-changed` frame says the pin closed at `revision`: nothing is left to
 * restore, so its held time is forgotten, unless the hold came from a newer
 * revision of the pin, which a late frame must not erase (round 5, cr-F3).
 */
export function releaseHeldPickClosedAt(
  sessionId: string,
  key: string,
  revision: number
): void {
  const held = readHeld(sessionId)[key];
  if (held === undefined) return;
  if (held.revision !== undefined && held.revision > revision) return;
  releaseHeldPick(sessionId, key, held.id);
}

export function heldPickKeys(sessionId: string): string[] {
  return Object.keys(readHeld(sessionId));
}

/** Every session with a held time, stored or kept in memory. */
export function sessionsWithHeldPicks(): string[] {
  const ids = new Set(memoryHeld.keys());
  try {
    for (const key of Object.keys(storage() ?? {})) {
      if (key.startsWith(PICK_HELD_KEY_PREFIX)) {
        ids.add(key.slice(PICK_HELD_KEY_PREFIX.length));
      }
    }
  } catch {
    // Storage disabled: memory is all there is.
  }
  return [...ids].filter(sessionId => heldPickKeys(sessionId).length > 0);
}

/**
 * #6994 (PR-A2, types-F1): a removed session's map kept in memory goes with it,
 * beside staging's prune of the stored one (SR16). Kept, it outlived the session
 * while storage refused writes, and every sweep read its pins again, each read
 * a 404 "Session not found" that keeps the time.
 */
export function forgetHeldPicksOf(sessionId: string): void {
  memoryHeld.delete(sessionId);
}

/** The same for every session not in `validIds` (`pruneOrphanedSessions`). */
export function pruneHeldPicks(validIds: ReadonlySet<string>): void {
  for (const sessionId of [...memoryHeld.keys()]) {
    if (!validIds.has(sessionId)) memoryHeld.delete(sessionId);
  }
}

/**
 * A delivered Submit carried these staged entries. One whose words went (a
 * note, questions, a chosen write-in) leaves the pick off for good, because
 * the server keeps it off once a note or a question arrives (ruling D3), and
 * one that settled its pin (a choice, a dismissal) leaves nothing to restore:
 * either way its held time is forgotten, never restored. A save or ticks alone
 * keep it, because the pin's words did not go.
 */
export function settleHeldPicks(
  sessionId: string,
  delivered: Readonly<Record<string, Readonly<StagedPin>>>
): void {
  for (const [key, entry] of Object.entries(delivered)) {
    if (
      entry.choice !== undefined ||
      entry.dismiss === true ||
      hasChosenWriteIn(entry) ||
      Boolean(entry.note?.trim()) ||
      (entry.questions?.length ?? 0) > 0
    ) {
      releaseHeldPick(sessionId, key);
    }
  }
}

// ── Events for the hook ──────────────────────────────────────────────────────

/**
 * Check this pin again. `force` (Retry) sends the off call even when the words
 * are not new; a field's change sends it only when they are.
 */
export type WordsGuardEvent = {
  sessionId: string;
  key: string;
  force: boolean;
};
const guardListeners = new Set<(event: WordsGuardEvent) => void>();

export function subscribeWordsGuard(
  listener: (event: WordsGuardEvent) => void
): () => void {
  guardListeners.add(listener);
  return () => {
    guardListeners.delete(listener);
  };
}

function emit(event: WordsGuardEvent): void {
  for (const listener of [...guardListeners]) listener(event);
}

// ── Fields holding text not yet staged ──────────────────────────────────────

const fields = new Map<string, Set<object>>();

/**
 * A field says whether it holds text it has not staged yet: true on its first
 * non-blank input and on `compositionstart` (dictation engages the guard before
 * anything is staged), false once it stages, empties or closes. Only a change
 * tells the guard.
 */
export function noteFieldWords(
  sessionId: string,
  key: string,
  field: object,
  holds: boolean
): void {
  const id = keyId(sessionId, key);
  let set = fields.get(id);
  if (holds) {
    if (set?.has(field)) return;
    if (!set) fields.set(id, (set = new Set()));
    set.add(field);
  } else {
    if (!set?.delete(field)) return;
    if (set.size === 0) fields.delete(id);
  }
  emit({ sessionId, key, force: false });
}

/** Every pin a field holds text on, for the guard's sweep. */
export function pinsWithFieldWords(): Array<{
  sessionId: string;
  key: string;
}> {
  return [...fields.keys()].map(id => {
    const at = id.indexOf("\u0000");
    return { sessionId: id.slice(0, at), key: id.slice(at + 1) };
  });
}

/**
 * The hook a staged field uses: `tell(true)` while it holds text not yet
 * staged, `tell(false)` once it stages. It lets go when the field unmounts.
 */
export function useFieldWords(
  sessionId: string,
  key: string
): (holds: boolean) => void {
  const field = useRef<object>({});
  const target = useRef({ sessionId, key });
  target.current = { sessionId, key };
  useEffect(() => {
    const token = field.current;
    return () => noteFieldWords(sessionId, key, token, false);
  }, [sessionId, key]);
  return useCallback(
    (holds: boolean) =>
      noteFieldWords(
        target.current.sessionId,
        target.current.key,
        field.current,
        holds
      ),
    []
  );
}

/** A field on this pin in this tab holds text it has not staged yet. */
export function pinFieldHoldsWords(sessionId: string, key: string): boolean {
  return (fields.get(keyId(sessionId, key))?.size ?? 0) > 0;
}

/** The operator's words on a pin in this tab: staged, or held in a field not yet staged. */
export function pinHasOwnWords(sessionId: string, key: string): boolean {
  return (
    hasOwnWords(getStagedPins(sessionId)[key]) ||
    pinFieldHoldsWords(sessionId, key)
  );
}

// ── This tab's unsent-words marks (#6994 PR-C, R16, ER4) ────────────────────

/** `PIN_UNSENT_MARK_RENEW_MS`, copied (Zod-free); wordsGuard.test.ts keeps them equal. */
export const UNSENT_MARK_RENEW_MS = 300_000;

/**
 * The length of a staged pin's own words ({@link hasOwnWords}): a note, write-in
 * words, each question and a question draft, blank ones left out. A mark sends
 * this count, never the words.
 */
export function stagedWordChars(
  entry:
    | Pick<StagedPin, "note" | "writeIn" | "questions" | "questionDraft">
    | undefined
): number {
  const nonBlank = (text: string | undefined) =>
    text?.trim() ? text.length : 0;
  return (
    nonBlank(entry?.note) +
    nonBlank(entry?.writeIn) +
    (entry?.questions ?? []).reduce((n, text) => n + nonBlank(text), 0) +
    nonBlank(entry?.questionDraft)
  );
}

/**
 * Sessions whose node answered a mark 501 `pin_words_mark_unsupported` (a node
 * before PR-C), with when the request it answered went, on the page's
 * monotonic clock (round 18, RULE T: the guard's `performance.now()`, the same
 * in every guard of the page). Round 17 (the Pins
 * PM's ruling, 2026-12-10): trusted for the bound from that request, like a
 * 409 or 404. Until then the session's marks wait and nothing shows, because
 * the device's own hold (R1) still applies there; then they go again, so a
 * node that still answers 501 gets one request per worded pin per bound.
 */
const marksUnsupported = new Map<string, number>();

export function markWordsUnsupported(sessionId: string, at: number): void {
  if ((marksUnsupported.get(sessionId) ?? -Infinity) < at) {
    marksUnsupported.set(sessionId, at);
  }
}

/** When the request the session's latest 501 answered went, if one came. */
export function wordsMarkUnsupportedAt(sessionId: string): number | undefined {
  return marksUnsupported.get(sessionId);
}

// ── Words in other tabs of this device (round 4, ilv-F2) ────────────────────

/** One entry per tab: the pins it holds words on, and when it last said so. */
export const TAB_WORDS_KEY = "hapi:pinsTabWords:v1";
/** The words guard renews its tab's entry every 30 s; one not renewed for this long is a closed tab's. */
export const TAB_WORDS_TTL_MS = 90_000;

type TabWords = Record<string, { at: number; pins: string[] }>;

const tabId = newHoldId();
const tabPins = new Set<string>();

function readTabWords(): TabWords {
  try {
    const raw = storage()?.getItem(TAB_WORDS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as TabWords) : {};
  } catch {
    return {};
  }
}

function liveTabWords(now: number): TabWords {
  const out: TabWords = {};
  for (const [tab, entry] of Object.entries(readTabWords())) {
    if (
      typeof entry?.at === "number" &&
      now - entry.at < TAB_WORDS_TTL_MS &&
      Array.isArray(entry.pins)
    ) {
      out[tab] = entry;
    }
  }
  return out;
}

/** Write this tab's entry (or remove it), dropping every expired one. */
function writeTabWords(): void {
  const now = Date.now();
  const all = liveTabWords(now);
  if (tabPins.size > 0) all[tabId] = { at: now, pins: [...tabPins] };
  else delete all[tabId];
  try {
    if (Object.keys(all).length === 0) storage()?.removeItem(TAB_WORDS_KEY);
    else storage()?.setItem(TAB_WORDS_KEY, JSON.stringify(all));
  } catch {
    // Full or disabled storage: another tab cannot see these words.
  }
}

/** The words guard says whether this tab holds words on a pin; only a change is written. */
export function markTabWords(
  sessionId: string,
  key: string,
  holds: boolean
): void {
  const id = keyId(sessionId, key);
  if (holds === tabPins.has(id)) return;
  if (holds) tabPins.add(id);
  else tabPins.delete(id);
  writeTabWords();
}

/** Renew this tab's entry (the guard's 30 s repeat), so it does not expire while words stay. */
export function renewTabWords(): void {
  if (tabPins.size > 0) writeTabWords();
}

/** This tab is going away (page hide, the guard unmounting): its words leave the shared entry. */
export function dropTabWords(): void {
  tabPins.clear();
  writeTabWords();
}

function otherTabHasWords(sessionId: string, key: string): boolean {
  const id = keyId(sessionId, key);
  return Object.entries(liveTabWords(Date.now())).some(
    ([tab, entry]) => tab !== tabId && entry.pins.includes(id)
  );
}

/** The operator's words on a pin in any tab of this device. */
export function pinHasWords(sessionId: string, key: string): boolean {
  return pinHasOwnWords(sessionId, key) || otherTabHasWords(sessionId, key);
}

// ── Pins that re-ask one holding the operator's words (round 6, ilv-F3) ────

/**
 * A pin that re-asks one holding this tab's words, to the key of the pin those
 * words are on: set by the words guard when it finds the re-ask (its read of
 * the closed pin, or the node naming it in an off answer, round 7's A1),
 * forgotten when the words go. Kept here beside the held times, not in the
 * guard alone, so the deadline dialog sees it with or without a held time
 * (round 7, W1). Memory only: a reload rebuilds it from `HeldPick.words` and
 * the next off answer.
 */
const wordsLinks = new Map<string, string>();

export function linkWords(sessionId: string, key: string, words: string): void {
  wordsLinks.set(keyId(sessionId, key), words);
}

export function unlinkWords(sessionId: string, key: string): void {
  wordsLinks.delete(keyId(sessionId, key));
}

/** The guard's link for a pin: the key of the pin whose words it waits for. */
export function linkedWords(
  sessionId: string,
  key: string
): string | undefined {
  return wordsLinks.get(keyId(sessionId, key));
}

/** Every linked pin, for the guard's repeat, sweeps and restores. */
export function linkedPins(): Array<{
  sessionId: string;
  key: string;
  words: string;
}> {
  return [...wordsLinks].map(([id, words]) => {
    const at = id.indexOf("\u0000");
    return { sessionId: id.slice(0, at), key: id.slice(at + 1), words };
  });
}

/** The pin whose words keep this one's pick off when they are not on it. */
function wordsPinOf(sessionId: string, key: string): string | undefined {
  return linkedWords(sessionId, key) ?? readHeld(sessionId)[key]?.words;
}

/**
 * Round 7 (W1): the key of the pin this one re-asks whose words, in any tab,
 * keep its pick off while this pin holds none of its own, so the deadline
 * dialog says so and its Clear forgets those words. Round 8 (W2): only this
 * tab's own words on this pin count, because a second tab marks a linked
 * re-ask as its words too, and that mark is not words on the re-ask.
 */
export function replacedPinWords(
  sessionId: string,
  key: string
): string | undefined {
  if (pinHasOwnWords(sessionId, key)) return undefined;
  const words = wordsPinOf(sessionId, key);
  return words !== undefined && pinHasWords(sessionId, words)
    ? words
    : undefined;
}

/**
 * The one gate every restore of an automatic pick passes: false while the pin
 * holds the operator's words, in this tab or another, or while the pin it
 * re-asks holds them (its link or its held time, round 6, ilv-F3). Given the
 * time a refused restore would have set, it keeps that time for the guard,
 * which restores it once the words go, with the pin's `revision` when the
 * caller knows it, so a late closed frame of an older revision leaves the hold
 * (round 6, sfh-F3).
 */
export function mayRestorePick(
  sessionId: string,
  key: string,
  pickAt?: number,
  revision?: number
): boolean {
  const words = wordsPinOf(sessionId, key);
  if (
    !pinHasWords(sessionId, key) &&
    (words === undefined || !pinHasWords(sessionId, words))
  ) {
    return true;
  }
  if (pickAt !== undefined) holdPick(sessionId, key, pickAt, revision, words);
  return false;
}

// ── A failed off call ───────────────────────────────────────────────────────

/**
 * What the node last told the words guard about a pin's pick, from the guard's
 * own calls, which chooses a failed off's words (round 5, sfh-F3): `running`
 * (its answer showed the pick on), `stopped` (it showed none running, within
 * the last 30 s and with nothing since that could add one), or `unknown`.
 * Never the page's copy of the pin, which can miss a pick the agent added.
 */
export type PickOffWords = "running" | "stopped" | "unknown";

/**
 * The guard's off call failed, so a pick may still be on beside the words, or
 * be added to a pin that has none (round 4: the off is sent whatever the pin
 * holds, and no read decides it). Retry sends the off again.
 */
export type PickOffFailure = {
  error: unknown;
  retrying: boolean;
  pick: PickOffWords;
};

const failures = new Map<string, PickOffFailure>();
const failureListeners = new Map<string, Set<() => void>>();

function notifyFailure(id: string): void {
  for (const listener of [...(failureListeners.get(id) ?? [])]) listener();
}

export function setPickOffFailure(
  sessionId: string,
  key: string,
  error: unknown,
  pick: PickOffWords = "unknown"
): void {
  const id = keyId(sessionId, key);
  failures.set(id, { error, retrying: false, pick });
  notifyFailure(id);
}

export function clearPickOffFailure(sessionId: string, key: string): void {
  const id = keyId(sessionId, key);
  if (!failures.delete(id)) return;
  notifyFailure(id);
}

export function pickOffFailure(
  sessionId: string,
  key: string
): PickOffFailure | undefined {
  return failures.get(keyId(sessionId, key));
}

/** A Retry that ended with nothing new to say frees its button. */
export function settlePickOffRetry(sessionId: string, key: string): void {
  const id = keyId(sessionId, key);
  const failure = failures.get(id);
  if (!failure?.retrying) return;
  failures.set(id, { ...failure, retrying: false });
  notifyFailure(id);
}

/** Retry: send the pin's off call again. */
export function retryPickOff(sessionId: string, key: string): void {
  const id = keyId(sessionId, key);
  const failure = failures.get(id);
  if (failure && !failure.retrying) {
    failures.set(id, { ...failure, retrying: true });
    notifyFailure(id);
  }
  emit({ sessionId, key, force: true });
}

/** The pin's failed off call, re-rendering when it changes. */
export function usePickOffFailure(
  sessionId: string,
  key: string
): PickOffFailure | undefined {
  const id = keyId(sessionId, key);
  const subscribe = useCallback(
    (listener: () => void) => {
      let set = failureListeners.get(id);
      if (!set) failureListeners.set(id, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) failureListeners.delete(id);
      };
    },
    [id]
  );
  const read = () => failures.get(id);
  return useSyncExternalStore(subscribe, read, read);
}

/** Test-only: forget the fields, failures, tab marks, links, the marks' 501s and memory map; storage is kept. */
export function __resetWordsGuard(): void {
  memoryHeld.clear();
  wordsLinks.clear();
  fields.clear();
  tabPins.clear();
  marksUnsupported.clear();
  const failed = [...failures.keys()];
  failures.clear();
  for (const id of failed) notifyFailure(id);
}
