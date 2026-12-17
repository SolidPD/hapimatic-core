// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Pin answers that go out WITH the operator's next message.
 *
 * Submit used to send staged answers as a message of their own, so an operator
 * who also had something to say about them sent two messages, and the agent
 * read them in two turns. With "With prompt" on (this device's default), Submit
 * instead ATTACHES the staged answers to the session's prompt field: the
 * operator types what they have to say and presses Send once, and the server
 * delivers the answers and the words as one message (`message` on the Submit
 * request; `appendOperatorMessage` in `@hapi/protocol` says how they are laid
 * out and why). Nothing is sent before that Send, and staging by itself
 * attaches nothing: Submit stays the one step that commits the answers.
 *
 * Three things live here, all free of Zod so the main bundle can hold them:
 *  - this device's "With prompt" preference;
 *  - which sessions have their staged answers attached to the prompt field;
 *  - the hand-off between the prompt field, which knows only its text, and
 *    the chat's Pins line, which owns the Submit dialog and sends through it.
 */
import { useSyncExternalStore } from "react";

/** Stored only when off: the default is on. */
export const SUBMIT_WITH_PROMPT_KEY = "hapi:pinsSubmitWithPrompt:v1";
/** `1` while a session's staged answers are attached to its prompt field. */
export const ATTACHED_KEY_PREFIX = "hapi:pinsWithPrompt:v1:";

type Listener = () => void;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // Storage disabled: everything below lives in memory for this page.
    return null;
  }
}

// ── The preference ──────────────────────────────────────────────────────────

let withPrompt: boolean | null = null;

/** Whether Submit attaches the answers to the prompt field. On unless turned off. */
export function readSubmitWithPrompt(): boolean {
  if (withPrompt === null) {
    try {
      withPrompt = storage()?.getItem(SUBMIT_WITH_PROMPT_KEY) !== "0";
    } catch {
      withPrompt = true;
    }
  }
  return withPrompt;
}

export function setSubmitWithPrompt(on: boolean): void {
  withPrompt = on;
  try {
    if (on) storage()?.removeItem(SUBMIT_WITH_PROMPT_KEY);
    else storage()?.setItem(SUBMIT_WITH_PROMPT_KEY, "0");
  } catch {
    // Full or disabled storage: the choice holds for this page.
  }
  emit();
}

export function useSubmitWithPrompt(): boolean {
  return useSyncExternalStore(subscribe, readSubmitWithPrompt, () => true);
}

// ── Attached sessions ───────────────────────────────────────────────────────

const attached = new Map<string, boolean>();

/** Whether Submit attached this session's staged answers to its prompt field. */
export function isAttachedToPrompt(sessionId: string): boolean {
  let value = attached.get(sessionId);
  if (value === undefined) {
    try {
      value = storage()?.getItem(ATTACHED_KEY_PREFIX + sessionId) === "1";
    } catch {
      value = false;
    }
    attached.set(sessionId, value);
  }
  return value;
}

function setAttached(sessionId: string, on: boolean): void {
  if (sessionId === "" || isAttachedToPrompt(sessionId) === on) return;
  attached.set(sessionId, on);
  try {
    if (on) storage()?.setItem(ATTACHED_KEY_PREFIX + sessionId, "1");
    else storage()?.removeItem(ATTACHED_KEY_PREFIX + sessionId);
  } catch {
    // Full or disabled storage: attached for this page only.
  }
  emit();
}

/** Submit, with "With prompt" on: the answers go with the next message. */
export function attachToPrompt(sessionId: string): void {
  setAttached(sessionId, true);
}

/** The answers stay staged; they no longer go with the next message. */
export function detachFromPrompt(sessionId: string): void {
  setAttached(sessionId, false);
}

export function useAttachedToPrompt(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isAttachedToPrompt(sessionId),
    () => false
  );
}

/** Forget every session not in `validIds` (wired into `pruneOrphanedSessions`). */
export function pruneAttachedToPrompt(validIds: ReadonlySet<string>): void {
  try {
    const store = storage();
    for (const key of Object.keys(store ?? {})) {
      if (!key.startsWith(ATTACHED_KEY_PREFIX)) continue;
      if (!validIds.has(key.slice(ATTACHED_KEY_PREFIX.length))) {
        store?.removeItem(key);
      }
    }
  } catch {
    // Storage disabled: nothing stored.
  }
  let changed = false;
  for (const sessionId of [...attached.keys()]) {
    if (validIds.has(sessionId)) continue;
    attached.delete(sessionId);
    changed = true;
  }
  if (changed) emit();
}

// Another tab changed the preference or attached answers: read them again here,
// as the staging store does for the answers themselves.
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    const key = event.key;
    if (key === null) {
      withPrompt = null;
      attached.clear();
    } else if (key === SUBMIT_WITH_PROMPT_KEY) {
      withPrompt = null;
    } else if (key.startsWith(ATTACHED_KEY_PREFIX)) {
      attached.delete(key.slice(ATTACHED_KEY_PREFIX.length));
    } else {
      return;
    }
    emit();
  });
}

// ── Prompt field → Pins line: "send these words with the answers" ───────────

/**
 * The longest message that can ride a Submit (`PIN_SUBMISSION_MESSAGE_MAX_CHARS`
 * in `@hapi/protocol`). A literal, so the main bundle does not load the Submit
 * schemas for it; `promptAttach.test.ts` holds the two equal.
 */
export const PROMPT_WORDS_MAX_CHARS = 20_000;

/**
 * A USER-APPROVAL token (`APPROVAL_TOKEN_PATTERN` in `@hapi/protocol`). A
 * literal copy, so the main bundle does not load the protocol's schemas for
 * it; `promptAttach.test.ts` holds the two equal. It has no flags: with `g`,
 * `test()` would keep its place between calls and miss every second token.
 */
export const PROMPT_APPROVAL_TOKEN_PATTERN =
  /USER-APPROVAL-[A-Z2-9]{4}-[A-Z2-9]{4}/;

/** Why a Send cannot carry the attached answers. */
export type PromptWaitReason =
  | "not-ready"
  | "approval-token"
  | "files"
  | "command"
  | "too-long";

export type PromptSendRoute =
  | { route: "none" | "ride" }
  | { route: "wait"; reason: PromptWaitReason };

/**
 * What the prompt field's Send does with attached answers:
 *  - `none`: nothing is attached, so it sends as usual;
 *  - `ride`: the words go out with the answers, through the Pins line;
 *  - `wait`: this message cannot carry them, so it sends as usual and the
 *    answers stay attached for the next one. `reason` says why, so each case
 *    gets its own notice: no Pins line is on screen to take it, the words
 *    hold an approval token, it has files, it is a slash command, or it is
 *    over the Submit's limit.
 *
 * An approval token goes by itself because words sent with answers are
 * machine text to the session's hooks: they approve nothing, and the server
 * takes a token out of them. Sent as an ordinary message it works as it does
 * with no answers attached.
 */
export function promptSendRoute(input: {
  attached: boolean;
  words: string;
  hasFiles: boolean;
  /** A Pins line is on screen and can take the Send (`usePromptSendReady`). */
  ready: boolean;
}): PromptSendRoute {
  if (!input.attached) return { route: "none" };
  const words = input.words.trim();
  const reason: PromptWaitReason | null = !input.ready
    ? "not-ready"
    : PROMPT_APPROVAL_TOKEN_PATTERN.test(words)
      ? "approval-token"
      : input.hasFiles
        ? "files"
        : words.startsWith("/")
          ? "command"
          : words.length > PROMPT_WORDS_MAX_CHARS
            ? "too-long"
            : null;
  return reason ? { route: "wait", reason } : { route: "ride" };
}

// A Pins line able to take a session's Send: mounted, for this session, with
// Pins on. Without one a Send handed over would sit unseen, the prompt field
// would swallow every later press, and the words would go out by themselves
// when a line appeared (the version answer arriving late, #7266 review). So
// the prompt field hands a Send over only while a line is ready.
const lines = new Map<string, number>();

/**
 * A Pins line for the session is ready (or, with `on` false, no longer is).
 * When the session's last line leaves, its Send in hand goes with it, taken
 * or not: no line is left to show or send it, and a taken Send never lapses,
 * so one left behind would refuse every later Send until a reload.
 */
export function setPromptSendReady(sessionId: string, on: boolean): void {
  if (sessionId === "") return;
  const next = (lines.get(sessionId) ?? 0) + (on ? 1 : -1);
  if (next > 0) {
    lines.set(sessionId, next);
  } else {
    lines.delete(sessionId);
    stopLapse(sessionId);
    sends.delete(sessionId);
  }
  emit();
}

export function isPromptSendReady(sessionId: string): boolean {
  return (lines.get(sessionId) ?? 0) > 0;
}

export function usePromptSendReady(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isPromptSendReady(sessionId),
    () => false
  );
}

/**
 * One press of Send in the prompt field while answers are attached. `queued`
 * is how many messages were queued in the field then: a message with answers
 * goes ahead of them, so the dialog says the count and waits for a press.
 */
export type PromptSend = { id: number; text: string; queued: number };

/** How long a Send waits for a Pins line to take it before it lapses. */
export const PROMPT_SEND_TAKE_MS = 10_000;

type Handoff = { send: PromptSend; at: number; taken: boolean };
const sends = new Map<string, Handoff>();
/** Per session, the timer that ends a Send no Pins line took. */
const lapses = new Map<string, ReturnType<typeof setTimeout>>();
let nextSendId = 1;

function stopLapse(sessionId: string): void {
  const timer = lapses.get(sessionId);
  if (timer === undefined) return;
  clearTimeout(timer);
  lapses.delete(sessionId);
}

/**
 * The session's Send in hand, or null. One nobody took in time reads as
 * absent. Nothing is deleted or announced here: `usePromptSend` reads this
 * during render, where a change to the store would update other components
 * in the middle of a render. The timer `requestPromptSend` starts deletes it.
 */
function inHand(sessionId: string, now: number): Handoff | null {
  const entry = sends.get(sessionId);
  if (!entry) return null;
  return !entry.taken && now - entry.at > PROMPT_SEND_TAKE_MS ? null : entry;
}

/**
 * The prompt field's Send: hand `text` to the Pins line to send with the
 * answers. One at a time: while a Send is in hand, another press changes
 * nothing and answers false, because the first is still being checked, shown
 * or sent, and a second request left behind it would open the dialog again
 * after the first closed, and send with no press (#7266 review).
 */
export function requestPromptSend(
  sessionId: string,
  text: string,
  opts: { queued?: number; now?: number } = {}
): boolean {
  const now = opts.now ?? Date.now();
  if (inHand(sessionId, now)) return false;
  const id = nextSendId++;
  sends.set(sessionId, {
    send: { id, text, queued: opts.queued ?? 0 },
    at: now,
    taken: false,
  });
  // A Send no Pins line takes ends by itself and its readers are told, so it
  // does not wait for something else to render. One millisecond past the
  // window: at exactly its end the Send is still in hand.
  stopLapse(sessionId);
  const lapse = setTimeout(() => {
    lapses.delete(sessionId);
    const entry = sends.get(sessionId);
    if (!entry || entry.send.id !== id || entry.taken) return;
    sends.delete(sessionId);
    emit();
  }, PROMPT_SEND_TAKE_MS + 1);
  lapses.set(sessionId, lapse);
  emit();
  return true;
}

/**
 * A Pins line takes the Send it was shown. True for the first taker only, so
 * two lines of one session never both send it. Taken, it no longer lapses: it
 * lasts until `endPromptSend`.
 */
export function takePromptSend(sessionId: string, id: number): boolean {
  const entry = sends.get(sessionId);
  if (!entry || entry.send.id !== id || entry.taken) return false;
  entry.taken = true;
  stopLapse(sessionId);
  return true;
}

/**
 * A Send is over, so nothing waits to fire, with old words, when the chat is
 * opened again. With `id`, only that Send: the line that took it closed its
 * dialog or left, and a Send another line of the session holds is not this
 * one's to end. Without `id`, whatever the session has in hand.
 */
export function endPromptSend(sessionId: string, id?: number): void {
  if (id !== undefined && sends.get(sessionId)?.send.id !== id) return;
  stopLapse(sessionId);
  if (sends.delete(sessionId)) emit();
}

export function usePromptSend(sessionId: string): PromptSend | null {
  return useSyncExternalStore(
    subscribe,
    () => inHand(sessionId, Date.now())?.send ?? null,
    () => null
  );
}

// ── Pins line → prompt field: "your words were delivered" ───────────────────

/** How long a delivered message waits for a prompt field to clear. */
export const DELIVERED_WORDS_TTL_MS = 5 * 60_000;

type Delivered = { text: string; at: number };
const delivered = new Map<string, Delivered>();

/**
 * The server delivered `text` with the answers, so the prompt field may drop
 * it. Kept until a prompt field for the session reads it, because the field
 * can be unmounted when the answer arrives (the operator moved to another tab
 * while it was out), and would otherwise show the sent words again as a draft.
 */
export function markPromptWordsDelivered(
  sessionId: string,
  text: string,
  now: number = Date.now()
): void {
  // Words no prompt field read in time are dropped here, never in the read.
  for (const [key, entry] of delivered) {
    if (now - entry.at > DELIVERED_WORDS_TTL_MS) delivered.delete(key);
  }
  delivered.set(sessionId, { text: text.trim(), at: now });
  emit();
}

/**
 * The delivered words a prompt field has not acted on yet, or null. Read
 * during render (`useDeliveredWords`), so it deletes nothing.
 */
export function pendingDeliveredWords(
  sessionId: string,
  now: number = Date.now()
): string | null {
  const entry = delivered.get(sessionId);
  return entry && now - entry.at <= DELIVERED_WORDS_TTL_MS ? entry.text : null;
}

/** A prompt field acted on them. Called from an effect, so it may announce. */
export function forgetDeliveredWords(sessionId: string): void {
  if (delivered.delete(sessionId)) emit();
}

/**
 * What a prompt field does about words the server delivered with the answers:
 *  - `clear`: it still holds exactly them, so they go;
 *  - `forget`: the operator has typed something else since, which stays;
 *  - `wait`: it is empty, as a field that has just mounted is until its saved
 *    draft fills it a moment later (the draft is then the delivered words).
 */
export function deliveredWordsAction(
  current: string,
  deliveredWords: string
): "clear" | "forget" | "wait" {
  const text = current.trim();
  if (text === deliveredWords) return "clear";
  return text === "" ? "wait" : "forget";
}

export function useDeliveredWords(sessionId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => pendingDeliveredWords(sessionId),
    () => null
  );
}

// ── Pins line → prompt field: "the Send you handed over was delivered" ──────

/**
 * A delivered Send: which one, when its answer arrived, and whether the
 * session's turn starts now. It does not for a retry the server answered by
 * replay: that message has been in the chat since the attempt whose answer
 * was lost.
 */
export type PromptSendDelivered = {
  id: number;
  at: number;
  turnStarts: boolean;
};
const sendsDelivered = new Map<string, PromptSendDelivered>();

/**
 * How long after delivery a prompt field still opens the Stop window an
 * ordinary send opens. A field that reads the delivery later than this was
 * away when the answer arrived, and the session's turn is well under way.
 */
export const PROMPT_SEND_FRESH_MS = 5_000;

/**
 * The session took the Send's message: the answers, and the words if any. The
 * prompt field then does what it does after an ordinary send. Apart from the
 * delivered words above, because a Send from an empty field delivers none.
 */
export function markPromptSendDelivered(
  sessionId: string,
  id: number,
  opts: { turnStarts?: boolean; now?: number } = {}
): void {
  const now = opts.now ?? Date.now();
  // A record no prompt field read in time is dropped here, never in the read.
  for (const [key, entry] of sendsDelivered) {
    if (now - entry.at > DELIVERED_WORDS_TTL_MS) sendsDelivered.delete(key);
  }
  const turnStarts = opts.turnStarts ?? true;
  sendsDelivered.set(sessionId, { id, at: now, turnStarts });
  emit();
}

/**
 * The delivered Send no prompt field has acted on yet, or null. The same
 * object on every read until it changes, and nothing is deleted here: this is
 * read during render.
 */
export function pendingPromptSendDelivered(
  sessionId: string,
  now: number = Date.now()
): PromptSendDelivered | null {
  const entry = sendsDelivered.get(sessionId);
  return entry && now - entry.at <= DELIVERED_WORDS_TTL_MS ? entry : null;
}

/** A prompt field acted on the delivery; by id, so a newer one is kept. */
export function forgetPromptSendDelivered(sessionId: string, id: number): void {
  if (sendsDelivered.get(sessionId)?.id !== id) return;
  sendsDelivered.delete(sessionId);
  emit();
}

export function usePromptSendDelivered(
  sessionId: string
): PromptSendDelivered | null {
  return useSyncExternalStore(
    subscribe,
    () => pendingPromptSendDelivered(sessionId),
    () => null
  );
}

/** Tests only. */
export function __resetPromptAttach(): void {
  withPrompt = null;
  attached.clear();
  for (const timer of lapses.values()) clearTimeout(timer);
  lapses.clear();
  sends.clear();
  lines.clear();
  delivered.clear();
  sendsDelivered.clear();
  nextSendId = 1;
  emit();
}
