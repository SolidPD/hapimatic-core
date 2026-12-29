// SPDX-License-Identifier: AGPL-3.0-only
import { __resetOldWords, oldWordsLine, typedHere } from "@/lib/pins/oldWords";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { Pin, PinSubmissionRequest } from "@hapi/protocol";
import {
  isStagedPin,
  liveRemovals,
  mergeEdits,
  newVersionId,
  parseStoredRecord,
  provenBase,
  removedVersion,
  sameVersion,
  stillSent,
  versionHash,
  type Removal,
  type StoredRecord,
  type Sync,
} from "./stagingMerge";
// The operator's-words tests, moved unchanged to stay under #2077's line cap.
import {
  hasChosenWriteIn,
  hasOwnWords,
  unsentWords,
  type UnsentSource,
} from "./stagingWords";
export { hasChosenWriteIn, hasOwnWords, unsentWords } from "./stagingWords";
export type { UnsentSource, UnsentWords } from "./stagingWords";

/**
 * The operator's staged pin answers (#6450), per session, on this device.
 *
 * Choices, notes, questions and step ticks wait here until Submit, survive a
 * reload, and never cross sessions. The in-memory map is the truth and notifies
 * at once, so a pin answered in the chat shows answered on the Pins tab in the
 * same frame; storage is written behind it with one trailing debounce, flushed
 * when the page is hidden, because iOS kills a backgrounded PWA without unmounting.
 *
 * Zod-free and React-light on purpose: the chat's Submit strip imports it into
 * the main bundle, which sits close to the PWA precache limit (vite.config.ts).
 * Type imports are erased, so `Pin` costs nothing.
 */

export type StagedVia = "pins" | "chat";

export type StagedPin = {
  /**
   * The pin's revision at the last choice, tick or dismissal; a note or question
   * keeps it.
   */
  rev: number;
  kind: string;
  choice?: string;
  /** The option's label when chosen, for a later revision that dropped it. */
  label?: string;
  /** Where the choice was made, so Completed says "in the chat" truthfully. */
  via: StagedVia;
  note?: string;
  questions?: string[];
  /** Ticked step ids. Kept after a partial Submit, so the list still shows them. */
  ticks?: string[];
  /** How many ticks the last Submit sent; ticks equal to it have nothing new. */
  ticksSent?: number;
  /**
   * #6453: this device saved the pin's files, so its Submit is enabled. A hint
   * only: the server's own record of the unreported save decides what is sent.
   */
  saved?: true;
  /**
   * #6539: the operator chose to dismiss this pin. It stays open, marked Will
   * dismiss, until Submit closes it and tells the agent. A dismissal carries a
   * note and `saved` and nothing else: staging it drops a choice, questions and
   * ticks.
   */
  dismiss?: true;
  /**
   * #6539 (ruling Q4): the automatic pick's time (epoch ms) that staging the
   * dismissal turned off, so Undo can turn it back on. Only beside `dismiss`.
   */
  pickAt?: number;
  /**
   * #6803: the operator's own answer, in their own words, typed into the
   * decision's "Something else" row. Kept as a draft when not chosen, because
   * typed words are never lost: choosing an option, Clear, a dismissal, or a
   * Submit of anything else leaves them here.
   */
  writeIn?: string;
  /**
   * #6803: the write-in is the pin's answer. Never beside `choice`. Only a
   * chosen write-in with words is sent (as `writeIn`); with no words it sends
   * nothing and its row says so.
   */
  writeInChosen?: true;
  /**
   * #6969 (D7): a question typed but not added. Kept like a write-in draft,
   * because typed words are never lost: it survives the pin collapsing, the
   * panel closing, the page hiding, a dismissal and a Submit, and it is never
   * sent until Add stages it as a question.
   */
  questionDraft?: string;
  updatedAt: number;
  /** Round 18 (RULE K): this version's random id (`newVersionId`); identity, never an order. */
  vid?: string;
  /** Round 18 (RULE K): on a pending Submit's stamp-only record, the hash sent. */
  sentHash?: string;
};

export type StagedPins = Readonly<Record<string, Readonly<StagedPin>>>;

/** What staging needs of a pin; a cached `Pin` satisfies it. */
export type StagingPin = Pick<Pin, "key" | "revision" | "kind">;
/** What Use all recommendations needs of a pin. */
export type RecommendablePin = StagingPin &
  Pick<Pin, "status" | "recommended" | "options">;

export const STAGING_KEY_PREFIX = "hapi:pinsStaged:v1:";
export const PENDING_KEY_PREFIX = "hapi:pinsPending:v1:";
/**
 * #6994 (RM1, SR16): the words guard's per-session map of automatic-pick times
 * it turned off (`wordsGuard.ts`). Named here, beside staging's own keys, so the
 * three prunes below forget it with the session's staging.
 */
export const PICK_HELD_KEY_PREFIX = "hapi:pinsPickHeld:v1:";
export const STAGED_QUESTIONS_MAX = 5;
/** `PIN_SUBMISSION_QUESTION_MAX_CHARS`, copied (Zod-free); staging.test.ts keeps them equal. */
export const STAGED_QUESTION_MAX_CHARS = 1000;
/**
 * #6969 (D2, D4): `PIN_LEGACY_NOTE_MAX_CHARS`, copied (Zod-free); staging.test.ts
 * keeps them equal. The note limit of a session whose node states none (a node
 * before #6969), or whose list could not be read. Every other session's limit
 * is the one its node states (`noteMaxChars`), never a copy here. A limit Submit
 * holds a longer note at, never a cut: staging keeps every word it is given.
 */
export const STAGED_LEGACY_NOTE_MAX_CHARS = 2048;
/** #6969: the write-in's request cap, copied (Zod-free); staging.test.ts keeps them equal. */
export const STAGED_WRITE_IN_MAX_CHARS = 2048;

/** #6969 (D2): a node's stated note limit: a positive whole number, else 2,048. */
export function resolveNoteMax(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : STAGED_LEGACY_NOTE_MAX_CHARS;
}
/**
 * #6969 (E1): `PIN_ANSWERS_MESSAGE_MAX_CHARS`, the agent's message cap, copied
 * (Zod-free); staging.test.ts keeps them equal. Submit holds a pin whose
 * answer would pass it, so the rest still send.
 */
export const STAGED_MESSAGE_MAX_CHARS = 48_000;
/** Kinds answered by a choice (KD12). */
export const ANSWERABLE_KINDS: ReadonlySet<string> = new Set([
  "decision",
  "variants",
]);
/**
 * `PIN_RESERVED_KEY_PREFIXES`, copied because shared/src/pins.ts loads Zod;
 * staging.test.ts keeps the two equal.
 */
export const RESERVED_KEY_PREFIXES = ["prompt:", "detected:"] as const;

const PERSIST_DELAY_MS = 300;
const STALE_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY: StagedPins = Object.freeze({});

export function isReservedKey(key: string): boolean {
  return RESERVED_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
}

/** True when a staged pin has something a Submit would send. */
export function hasUpdates(entry: StagedPin | undefined): boolean {
  if (!entry) return false;
  const ticks = entry.ticks?.length ?? 0;
  return (
    entry.choice !== undefined ||
    hasChosenWriteIn(entry) ||
    Boolean(entry.note?.trim()) ||
    (entry.questions?.length ?? 0) > 0 ||
    (ticks > 0 && ticks !== (entry.ticksSent ?? 0)) ||
    entry.saved === true ||
    entry.dismiss === true
  );
}

// ── State ────────────────────────────────────────────────────────────────────

const sessions = new Map<string, StagedPins>();
const sessionListeners = new Map<string, Set<() => void>>();
const keyListeners = new Map<string, Set<() => void>>();
const dirty = new Set<string>();
/**
 * #7310 (F1): sessions whose last write the store refused, until a later flush
 * saves them. Read only by {@link stagingOnlyInMemory}.
 */
const refused = new Set<string>();
/** #6994 (Task 16, RM2; round 18, RULE K): this tab's removals, by session and pin ({@link Removal}). */
const removedAt = new Map<string, Map<string, Removal[]>>();
/**
 * #6994 (PR-C, R6b, R19; round 18, the lineage rule): per session, what this tab last
 * read from storage or wrote there, with its lineage: the merge base, and
 * proof only while the store holds that lineage (`provenBase`).
 */
const synced = new Map<string, Sync>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let lifecycleInstalled = false;
let pruned = false;
let failure: { failed: boolean; reported: boolean } = {
  failed: false,
  reported: false,
};
const failureListeners = new Set<() => void>();

const keyId = (sessionId: string, key: string) => `${sessionId}\u0000${key}`;

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** #6994 (R13): this origin's Pins client id; see {@link pinsClientId}. */
export const PINS_CLIENT_KEY = "hapi:pinsClient:v1";
const PINS_CLIENT_ID = /^[A-Za-z0-9_-]{8,80}$/;
let pinsClient: string | null = null;

/**
 * #6994 (R13, ER1): one random id per origin store, which every Submit this
 * copy of the app builds carries (`pinsClient`), so the hub can tell a Submit
 * from a copy that predates the unsent-words hold and refuse it. Made with
 * `getRandomValues`, which works on a plain-HTTP tailnet address
 * (`makeSubmissionId`), and kept in memory when storage refuses it.
 */
export function pinsClientId(): string {
  if (pinsClient) return pinsClient;
  const store = storage();
  try {
    const stored = store?.getItem(PINS_CLIENT_KEY);
    if (stored && PINS_CLIENT_ID.test(stored)) return (pinsClient = stored);
  } catch {
    // Storage disabled: an id for this page only.
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  try {
    store?.setItem(PINS_CLIENT_KEY, id);
  } catch {
    // Full or disabled storage: the id lives for this page.
  }
  return (pinsClient = id);
}

/** A session's stored record (`parseStoredRecord`). */
function readStoredRecord(sessionId: string): StoredRecord {
  const raw = storage()?.getItem(STAGING_KEY_PREFIX + sessionId);
  return parseStoredRecord(raw, isStagedPin, EMPTY);
}

/**
 * #6994 (Task 16, RM2): this tab's map merged per pin with another tab's stored
 * one, by the order known without stamps (round 18, RULE K): a copy this tab
 * has not changed since it last synced (`base`) yields to the stored one, a
 * stored copy unchanged since then yields to this tab's, and both changed is
 * R6b's merge. A removal drops a copy only when it IS the removed version: this
 * tab's when the other tab removed it and this tab has not changed it since,
 * the stored one when this tab removed it, or saw it and then removed the pin.
 * Any other copy is kept. Returns `mine` itself when nothing changes, so
 * nothing re-renders.
 */
function mergeStored(
  sessionId: string,
  mine: StagedPins,
  stored: StoredRecord
): StagedPins {
  const removedHere = removedAt.get(sessionId);
  const seen =
    provenBase(synced.get(sessionId), stored.lineage, stored.stamped) ?? EMPTY;
  const out: Record<string, Readonly<StagedPin>> = {};
  let same = true;
  for (const key of new Set([
    ...Object.keys(mine),
    ...Object.keys(stored.pins),
  ])) {
    const here = mine[key];
    const there = stored.pins[key];
    const base = seen[key];
    const hereSynced = sameVersion(here, base);
    let kept: Readonly<StagedPin> | undefined;
    if (here && there && !sameVersion(here, there)) {
      // #6994 (R6b): both changed since this tab last synced, so neither saw
      // the other's edit; the newer stamp alone would drop this tab's words.
      kept = hereSynced
        ? there
        : sameVersion(there, base)
          ? here
          : mergeEdits(here, there, base);
    } else if (here) {
      kept =
        hereSynced && removedVersion(stored.removed[key], here)
          ? undefined
          : here;
    } else {
      const removedHereNow = removedHere?.get(key);
      kept =
        there &&
        !(
          removedHereNow?.length &&
          (removedVersion(removedHereNow, there) || sameVersion(there, base))
        )
          ? there
          : undefined;
    }
    if (kept !== here) same = false;
    if (kept) out[key] = kept;
  }
  if (same) return mine;
  return Object.keys(out).length > 0 ? Object.freeze(out) : EMPTY;
}

/** Put a merged map in place, telling the keys whose entry changed. */
function adopt(sessionId: string, before: StagedPins, after: StagedPins): void {
  if (after === before) return;
  sessions.set(sessionId, after);
  const changed = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter(key => before[key] !== after[key]);
  notify(sessionId, changed);
}

/**
 * Drop sessions untouched for 30 days, once per page load. #6994 (SR16): a
 * held-pick map goes by its own `updatedAt` the same way.
 */
function pruneStale(): void {
  if (pruned) return;
  pruned = true;
  const store = storage();
  if (!store) return;
  const cutoff = Date.now() - STALE_MS;
  try {
    for (const key of Object.keys(store)) {
      if (
        !key.startsWith(STAGING_KEY_PREFIX) &&
        !key.startsWith(PICK_HELD_KEY_PREFIX)
      ) {
        continue;
      }
      try {
        const parsed = JSON.parse(store.getItem(key) ?? "") as {
          updatedAt?: unknown;
        };
        if (typeof parsed.updatedAt !== "number" || parsed.updatedAt < cutoff) {
          store.removeItem(key);
        }
      } catch {
        store.removeItem(key);
      }
    }
  } catch {
    // Storage disabled: nothing to prune.
  }
  oldWordsLine(wordedSessions); // #8155
}

/**
 * The 30-day prune lists every localStorage key, so it runs once the page is
 * idle, never inside the render that first reads staging.
 */
function schedulePrune(): void {
  if (pruned) return;
  const idle = (
    globalThis as {
      requestIdleCallback?: (cb: () => void) => unknown;
    }
  ).requestIdleCallback;
  if (idle) idle(pruneStale);
  else setTimeout(pruneStale, 0);
}

function load(sessionId: string): StagedPins {
  let loaded = sessions.get(sessionId);
  if (loaded === undefined) {
    schedulePrune();
    installLifecycle();
    const record = readStoredRecord(sessionId);
    loaded = record.pins;
    sessions.set(sessionId, loaded);
    synced.set(sessionId, {
      pins: loaded,
      lineage: record.lineage,
      stamped: record.stamped,
    });
  }
  return loaded;
}

/** #6994 (SR1): told of every change to any session's staging. */
export type StagingChangeListener = (
  sessionId: string,
  keys: readonly string[]
) => void;
const allListeners = new Set<StagingChangeListener>();

/**
 * #6994 (SR1): follow every session's staging, whether or not a Pins surface of
 * that session is mounted: the app-level words guard re-checks each changed pin.
 */
export function subscribeAllStaging(
  listener: StagingChangeListener
): () => void {
  allListeners.add(listener);
  return () => {
    allListeners.delete(listener);
  };
}

function notify(sessionId: string, keys: Iterable<string>): void {
  const changed = [...keys];
  for (const key of changed) {
    for (const listener of keyListeners.get(keyId(sessionId, key)) ?? []) {
      listener();
    }
  }
  for (const listener of sessionListeners.get(sessionId) ?? []) listener();
  for (const listener of [...allListeners]) listener(sessionId, changed);
}

function setFailed(): void {
  if (failure.failed) return;
  failure = { failed: true, reported: false };
  for (const listener of failureListeners) listener();
}

/**
 * #7310 (F1): some session's staged answers or typed words exist only in this
 * page's memory: the store refused its last write, it is still unsaved, and an
 * entry holds something a Submit sends or the operator's own words. A reload
 * now would drop them, so the update's reload waits (sw-update.ts). Read only.
 */
export function stagingOnlyInMemory(): boolean {
  for (const sessionId of refused) {
    if (!dirty.has(sessionId)) continue;
    const pins = sessions.get(sessionId) ?? EMPTY;
    for (const entry of Object.values(pins)) {
      if (hasUpdates(entry) || hasOwnWords(entry)) return true;
    }
  }
  return false;
}

/**
 * #6994 (PR-C, round 23, B): this pin's entry in this tab is not yet the one
 * this address's storage holds (its session is unsaved, and the pin changed
 * since this tab last read or wrote it), so another tab of this browser
 * cannot have taken it in.
 */
export function stagingUnsaved(sessionId: string, key: string): boolean {
  if (!dirty.has(sessionId)) return false;
  return !sameVersion(
    sessions.get(sessionId)?.[key],
    synced.get(sessionId)?.pins[key]
  );
}

const savedListeners = new Set<(sessionId: string) => void>();

/**
 * #6994 (PR-C, round 23, B): told of each session a flush wrote, after the
 * write, so the words guard sends its marks again once the words reached
 * storage.
 */
export function subscribeStagingSaved(
  listener: (sessionId: string) => void
): () => void {
  savedListeners.add(listener);
  return () => {
    savedListeners.delete(listener);
  };
}

/** Write every changed session now; called by the debounce and on page hide. */
export function flushStaging(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const store = storage();
  // A copy: a merge below can notify a listener that stages again, which marks
  // its session for the next flush rather than this one.
  const ids = [...dirty];
  dirty.clear();
  const saved: string[] = [];
  for (const sessionId of ids) {
    let pins = sessions.get(sessionId) ?? EMPTY;
    let read: StoredRecord | undefined;
    try {
      if (!store) throw new Error("no storage");
      // #6994 (Task 16, RM2): another tab may have written this session since
      // this tab read it, so merge per pin rather than overwrite its words.
      const stored = (read = readStoredRecord(sessionId));
      const merged = mergeStored(sessionId, pins, stored);
      adopt(sessionId, pins, merged);
      pins = merged;
      const now = Date.now();
      const removed = liveRemovals(
        removedAt.get(sessionId),
        stored.removed,
        pins,
        now
      );
      const hasRemoved = Object.keys(removed).length > 0;
      // The lineage rule: a write keeps the lineage it merged; over an absent store, anew.
      const lineage = stored.lineage ?? newVersionId();
      const hasEntries = Object.keys(pins).length > 0 || hasRemoved;
      if (!hasEntries) {
        store.removeItem(STAGING_KEY_PREFIX + sessionId);
      } else {
        store.setItem(
          STAGING_KEY_PREFIX + sessionId,
          JSON.stringify({
            updatedAt: now,
            pins,
            ...(hasRemoved ? { removed } : {}),
            lineage,
          })
        );
      }
      synced.set(sessionId, {
        pins,
        lineage: hasEntries ? lineage : undefined,
      });
      saved.push(sessionId);
      refused.delete(sessionId);
    } catch {
      // Full or disabled storage: staging keeps working in memory for this
      // page, and the bars say so once. #6521 S4: remove the session's older
      // snapshot too (best effort), so a reload never brings back answers the
      // operator has since changed or sent.
      try {
        store?.removeItem(STAGING_KEY_PREFIX + sessionId);
      } catch {
        // Disabled storage: nothing stored to remove.
      }
      // Round 18 (RULE K, the lineage rule): the words stay unsaved; the record read is
      // the base, proof only while the store keeps its lineage (none if gone).
      dirty.add(sessionId);
      refused.add(sessionId);
      if (read)
        synced.set(sessionId, {
          pins: read.pins,
          lineage: read.lineage,
          stamped: read.stamped,
        });
      else synced.delete(sessionId);
      setFailed();
    }
  }
  for (const sessionId of saved) {
    for (const listener of [...savedListeners]) listener(sessionId);
  }
}

function schedulePersist(sessionId: string): void {
  dirty.add(sessionId);
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(flushStaging, PERSIST_DELAY_MS);
}

function installLifecycle(): void {
  if (lifecycleInstalled || typeof window === "undefined") return;
  lifecycleInstalled = true;
  window.addEventListener("pagehide", flushStaging);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushStaging();
  });
  // Another tab staged or submitted: reload what it changed.
  window.addEventListener("storage", event => {
    if (event.key === null) {
      for (const sessionId of [...sessions.keys()]) reload(sessionId);
    } else if (event.key.startsWith(STAGING_KEY_PREFIX)) {
      const sessionId = event.key.slice(STAGING_KEY_PREFIX.length);
      if (sessions.has(sessionId)) reload(sessionId);
    }
  });
}

function reload(sessionId: string): void {
  const before = sessions.get(sessionId) ?? EMPTY;
  const stored = readStoredRecord(sessionId);
  // #6994 (Task 16, RM2): this tab's unsaved edits merge per pin with what
  // another tab wrote, instead of hiding it until this tab's next flush.
  if (dirty.has(sessionId)) {
    adopt(sessionId, before, mergeStored(sessionId, before, stored));
    synced.set(sessionId, {
      pins: stored.pins,
      lineage: stored.lineage,
      stamped: stored.stamped,
    });
    return;
  }
  const after = stored.pins;
  synced.set(sessionId, {
    pins: after,
    lineage: stored.lineage,
    stamped: stored.stamped,
  });
  const changed = new Set([...Object.keys(before), ...Object.keys(after)]);
  sessions.set(sessionId, after);
  notify(sessionId, changed);
}

/**
 * Apply `update` to the given keys' entries. An entry that ends up with nothing
 * staged is removed; an unchanged one keeps its identity, so nothing re-renders.
 */
function mutate(
  sessionId: string,
  keys: readonly string[],
  update: (
    entry: Readonly<StagedPin> | undefined,
    key: string
  ) => StagedPin | undefined,
  typed?: boolean
): void {
  const current = load(sessionId);
  let next: Record<string, Readonly<StagedPin>> | null = null;
  const changed: string[] = [];
  for (const key of keys) {
    const before = current[key];
    // An updater returns the entry it was given to mean "no change".
    const updated = update(before, key);
    if (updated === before) continue;
    const kept = updated && isEmptyEntry(updated) ? undefined : updated;
    if (kept === undefined && before === undefined) continue;
    next ??= { ...current };
    const now = Date.now();
    const removals = removedAt.get(sessionId);
    // #6994 (Task 16): a removal is remembered, so a merge keeps it.
    if (kept === undefined) {
      delete next[key];
      let removed = removals;
      if (!removed) removedAt.set(sessionId, (removed = new Map()));
      // `before` is defined here: an absent entry never reaches this branch.
      if (before) {
        const r = { v: before.updatedAt, at: now, h: versionHash(before) };
        removed.set(key, [r, ...(removed.get(key) ?? [])]);
      }
    } else {
      // Round 18 (RULE K): a new version's stamp is above every version this
      // tab holds, synced or removed for the pin, so its own versions keep
      // their order; its identity is its random `vid`, since another tab's
      // version may share both the stamp and the words.
      const floor = Math.max(
        before?.updatedAt ?? -Infinity,
        synced.get(sessionId)?.pins[key]?.updatedAt ?? -Infinity,
        ...(removals?.get(key) ?? []).map(r => r.v)
      );
      next[key] = Object.freeze({
        ...kept,
        updatedAt: Math.max(now, floor + 1),
        vid: newVersionId(),
      });
      removals?.delete(key);
    }
    changed.push(key);
    // #8155: his letters mark the pin; a Submit from here takes the mark off.
    if (typed) typedHere.add(keyId(sessionId, key));
    else if (typed === false) typedHere.delete(keyId(sessionId, key));
  }
  if (!next) return;
  sessions.set(
    sessionId,
    Object.keys(next).length === 0 ? EMPTY : Object.freeze(next)
  );
  schedulePersist(sessionId);
  notify(sessionId, changed);
}

/**
 * `mutate` deletes an entry this calls empty. A dismissal is content on its own
 * (#6539), or one staged with no note would be deleted as it is written;
 * `pickAt` is not, because it only says what Undo restores. A write-in draft
 * is content (#6803), or typed words would be deleted on the next change, and
 * so is a question draft (#6969, R-2), or `setQuestionDraft` would delete one
 * on a pin with nothing else staged as it writes it.
 */
function isEmptyEntry(entry: StagedPin): boolean {
  return (
    entry.choice === undefined &&
    !hasOwnWords(entry) &&
    entry.writeInChosen !== true &&
    !entry.ticks?.length &&
    entry.saved !== true &&
    entry.dismiss !== true
  );
}

function base(
  entry: StagedPin | undefined,
  pin: StagingPin,
  via: StagedVia
): StagedPin {
  return entry ?? { rev: pin.revision, kind: pin.kind, via, updatedAt: 0 };
}

// ── Writers ──────────────────────────────────────────────────────────────────

/**
 * Choose an option; the revision and the label are taken as they are now. A
 * choice replaces a staged dismissal (#6539): the last act wins. It replaces a
 * chosen write-in too (#6803), and keeps its words as a draft.
 */
export function stageChoice(
  sessionId: string,
  pin: StagingPin,
  option: { id: string; label: string },
  via: StagedVia
): void {
  mutate(sessionId, [pin.key], entry => ({
    ...withoutWriteInChoice(withoutDismiss(base(entry, pin, via))),
    rev: pin.revision,
    kind: pin.kind,
    choice: option.id,
    label: option.label,
    via,
  }));
}

function withoutDismiss(entry: StagedPin): StagedPin {
  const { dismiss: _dismiss, pickAt: _pickAt, ...rest } = entry;
  return rest;
}

/** #6803: the write-in stops being the answer; its words stay as a draft. */
function withoutWriteInChoice(entry: StagedPin): StagedPin {
  const { writeInChosen: _chosen, ...rest } = entry;
  return rest;
}

/**
 * #6803: make the write-in the pin's answer. Like a choice it binds to the
 * revision on screen, replaces a staged choice and a staged dismissal (the last
 * act wins), and keeps any words already typed.
 */
export function chooseWriteIn(
  sessionId: string,
  pin: StagingPin,
  via: StagedVia
): void {
  mutate(sessionId, [pin.key], entry => {
    const {
      choice: _choice,
      label: _label,
      ...rest
    } = withoutDismiss(base(entry, pin, via));
    return {
      ...rest,
      rev: pin.revision,
      kind: pin.kind,
      writeInChosen: true,
      via,
    };
  });
}

/**
 * #6803: set the write-in's words, whole: #6969 (R1) cuts nothing, and a
 * Submit holds a chosen write-in over its cap instead. Blank words remove
 * them. While the write-in is the answer the words answer the revision on
 * screen, so `rev` follows the pin given, which is the pin at the last
 * keystroke (unlike a note, KD4). Unchanged words write nothing.
 */
export function setWriteIn(
  sessionId: string,
  pin: StagingPin,
  text: string,
  via: StagedVia
): void {
  const words = text.trim() ? text : undefined;
  mutate(
    sessionId,
    [pin.key],
    entry => {
      if (entry?.writeIn === words) return entry;
      const { writeIn: _old, ...rest } = base(entry, pin, via);
      return {
        ...rest,
        ...(words !== undefined ? { writeIn: words } : {}),
        ...(rest.writeInChosen === true ? { rev: pin.revision } : {}),
      };
    },
    true
  );
}

/**
 * #6539: stage a dismissal. The pin stays open, marked Will dismiss, until
 * Submit. It binds to the revision the operator confirmed (unlike a note, which
 * keeps an older entry's), keeps the note and a staged save, and drops what a
 * dismissal contradicts: a choice, questions and ticks. `pickAt` is the
 * automatic pick's time when confirming turned the pick off (ruling Q4).
 */
export function stageDismiss(
  sessionId: string,
  pin: StagingPin,
  via: StagedVia,
  pickAt?: number
): void {
  mutate(sessionId, [pin.key], entry => ({
    rev: pin.revision,
    kind: pin.kind,
    via,
    ...(entry?.note ? { note: entry.note } : {}),
    // #6803 (RV-2): typed words are never lost, so a dismissal keeps them as a
    // draft and drops only the mark that they are the answer; Undo brings them back.
    ...(entry?.writeIn ? { writeIn: entry.writeIn } : {}),
    // #6969 (R-2): so is a question typed but not added.
    ...(entry?.questionDraft ? { questionDraft: entry.questionDraft } : {}),
    ...(entry?.saved === true ? { saved: true as const } : {}),
    dismiss: true,
    ...(pickAt !== undefined ? { pickAt } : {}),
    updatedAt: 0,
  }));
}

/** #6539: Undo. Removes the staged dismissal and its held pick time, nothing else. */
export function unstageDismiss(sessionId: string, key: string): void {
  mutate(sessionId, [key], entry => {
    if (!entry || (entry.dismiss !== true && entry.pickAt === undefined)) {
      return entry;
    }
    return withoutDismiss(entry);
  });
}

/** Clear the answer: a choice, or a chosen write-in, whose words stay as a draft (#6803). */
export function clearChoice(sessionId: string, key: string): void {
  mutate(sessionId, [key], entry => {
    if (!entry) return undefined;
    const {
      choice: _choice,
      label: _label,
      writeInChosen: _chosen,
      ...rest
    } = entry;
    return rest;
  });
}

/**
 * Tick or untick a step. It refreshes `rev`, like a choice: a revised steps pin
 * may reuse step ids, so a tick confirms the content the operator saw.
 */
export function toggleTick(
  sessionId: string,
  pin: StagingPin,
  stepId: string,
  via: StagedVia
): void {
  mutate(sessionId, [pin.key], entry => {
    // #6539: a dismissed pin's steps are read-only; a tick beside a dismissal
    // would contradict it, like a question.
    if (entry?.dismiss === true) return entry;
    // #6803: steps never go with a chosen write-in (the schema refuses the
    // whole request), so a tick on a pin re-posted as steps keeps the words as
    // a draft.
    const current = withoutWriteInChoice(base(entry, pin, via));
    const ticks = new Set(current.ticks ?? []);
    if (ticks.has(stepId)) ticks.delete(stepId);
    else ticks.add(stepId);
    return {
      ...current,
      rev: pin.revision,
      kind: pin.kind,
      ticks: [...ticks],
      ...(entry?.choice === undefined ? { via } : {}),
    };
  });
}

/**
 * Set the note, whole: #6969 (R1) cuts nothing, and a Submit holds a note over
 * its limit instead. An existing entry keeps its revision (KD4). A blank note
 * removes it, and an unchanged one writes nothing: comparing the normalized
 * note means a whitespace-only edit no longer rewrites the entry, which bumped
 * `updatedAt` and made an open Submit check its answers again.
 */
export function setNote(
  sessionId: string,
  pin: StagingPin,
  note: string,
  via: StagedVia
): void {
  const text = note.trim() ? note : "";
  mutate(
    sessionId,
    [pin.key],
    entry => {
      const current = base(entry, pin, via);
      if ((current.note ?? "") === text) return entry;
      const { note: _old, ...rest } = current;
      return text ? { ...rest, note: text } : rest;
    },
    true
  );
}

/**
 * Add a question; false when it is empty, longer than
 * {@link STAGED_QUESTION_MAX_CHARS} (#6969: refused whole, never cut, so the
 * caller's box keeps it), the pin already has five, or a dismissal is staged
 * (#6539): a question beside a dismissal would be dropped unsent, so it is
 * refused here, where the caller can say so. An added question clears the
 * pin's question draft, because the draft is now that question.
 */
export function addQuestion(
  sessionId: string,
  pin: StagingPin,
  question: string,
  via: StagedVia
): boolean {
  const text = question.trim();
  const staged = load(sessionId)[pin.key];
  const existing = staged?.questions?.length ?? 0;
  if (
    !text ||
    text.length > STAGED_QUESTION_MAX_CHARS ||
    existing >= STAGED_QUESTIONS_MAX ||
    staged?.dismiss === true
  ) {
    return false;
  }
  mutate(sessionId, [pin.key], entry => {
    const { questionDraft: _draft, ...current } = base(entry, pin, via);
    return { ...current, questions: [...(current.questions ?? []), text] };
  });
  return true;
}

/**
 * #6969 (D7): keep a question typed but not added, so a collapse, a closed
 * panel, or a hidden page never loses it. A draft is never sent and does not
 * make the pin submittable (`hasUpdates` leaves it out). Blank text removes it;
 * unchanged text writes nothing. An existing entry keeps its revision, like a
 * note.
 */
export function setQuestionDraft(
  sessionId: string,
  pin: StagingPin,
  text: string,
  via: StagedVia
): void {
  const draft = text.trim() ? text : undefined;
  mutate(
    sessionId,
    [pin.key],
    entry => {
      if (entry?.questionDraft === draft) return entry;
      const { questionDraft: _old, ...rest } = base(entry, pin, via);
      return draft !== undefined ? { ...rest, questionDraft: draft } : rest;
    },
    true
  );
}

export function removeQuestion(
  sessionId: string,
  key: string,
  index: number
): void {
  mutate(sessionId, [key], entry => {
    if (!entry?.questions) return entry;
    const questions = entry.questions.filter((_, i) => i !== index);
    const { questions: _old, ...rest } = entry;
    return questions.length > 0 ? { ...rest, questions } : rest;
  });
}

/**
 * #6453: the pin's files were saved here, so Submit tells the agent. An existing
 * entry keeps its revision, like a note: a save does not answer the content.
 */
export function stageSaved(
  sessionId: string,
  pin: StagingPin,
  via: StagedVia
): void {
  mutate(sessionId, [pin.key], entry =>
    entry?.saved ? entry : { ...base(entry, pin, via), saved: true }
  );
}

/** True when Use all recommendations would stage this pin's recommendation. */
export function canStageRecommendation(
  pin: RecommendablePin,
  entry: StagedPin | undefined
): boolean {
  return (
    pin.status === "open" &&
    ANSWERABLE_KINDS.has(pin.kind) &&
    !isReservedKey(pin.key) &&
    entry?.choice === undefined &&
    // #6803: the operator answered in their own words.
    entry?.writeInChosen !== true &&
    // #6994 (R12): words typed on it are not yet sent, so a pick goes only by hand.
    unsentWords(entry) === null &&
    // #6539: a pin the operator chose to dismiss takes no recommendation.
    entry?.dismiss !== true &&
    pin.recommended !== undefined &&
    (pin.options ?? []).some(option => option.id === pin.recommended)
  );
}

/**
 * Use all recommendations (R5): stage the recommended option on every open
 * answerable pin that names a real one and has no staged choice. The count staged.
 */
export function stageRecommendations(
  sessionId: string,
  pins: readonly RecommendablePin[],
  via: StagedVia
): number {
  const current = load(sessionId);
  const eligible = pins.filter(pin =>
    canStageRecommendation(pin, current[pin.key])
  );
  const byKey = new Map(eligible.map(pin => [pin.key, pin]));
  mutate(
    sessionId,
    eligible.map(pin => pin.key),
    (entry, key) => {
      const pin = byKey.get(key) as RecommendablePin;
      const option = (pin.options ?? []).find(o => o.id === pin.recommended);
      if (!option) return entry;
      return {
        ...base(entry, pin, via),
        rev: pin.revision,
        kind: pin.kind,
        choice: option.id,
        label: option.label,
        via,
      };
    }
  );
  return eligible.length;
}

/**
 * Clear what a Submit sent. An entry changed since the dialog read it (another
 * tab, or a tick after opening) keeps its newer edit. Partial step ticks stay,
 * marked sent, so the list still shows them; all ticked resolves the pin.
 * #6803: write-in words that were never chosen were not sent, so they stay as
 * a draft; a chosen write-in that was sent lives on the pin's record instead.
 * #6969 (D7): a question draft was never sent either, so it stays too.
 * #6994 (round 10): a key in `keepQuestions` was delivered after the automatic
 * pick, which carries only its note and write-in words, so its added questions
 * stay here as words not sent; its note and option still clear.
 */
export function clearSubmitted(
  sessionId: string,
  submitted: Readonly<Record<string, Readonly<StagedPin>>>,
  keepQuestions: ReadonlySet<string> = new Set()
): void {
  mutate(
    sessionId,
    Object.keys(submitted),
    (entry, key) => {
      const sent = submitted[key];
      // Round 18 (RULE K): only the version sent is cleared, by its identity, not
      // its stamp alone (a pending Submit's record: its stamp and hash).
      const isSent =
        sent?.kind === undefined
          ? stillSent(entry, sent?.updatedAt ?? NaN, sent?.sentHash)
          : sameVersion(entry, sent);
      if (!entry || !isSent) return entry;
      // #6994: the drafts no Submit sends, by the one test the hold uses.
      const unsent = unsentWords(entry);
      const draft = {
        ...(unsent?.writeIn !== undefined ? { writeIn: unsent.writeIn } : {}),
        ...(unsent?.questionDraft !== undefined
          ? { questionDraft: unsent.questionDraft }
          : {}),
        ...(keepQuestions.has(key) && (entry.questions?.length ?? 0) > 0
          ? { questions: entry.questions }
          : {}),
      };
      const ticks = entry.ticks ?? [];
      if (ticks.length > 0) {
        return {
          rev: entry.rev,
          kind: entry.kind,
          via: entry.via,
          ticks,
          ticksSent: ticks.length,
          ...draft,
          updatedAt: entry.updatedAt,
        };
      }
      return Object.keys(draft).length > 0
        ? {
            rev: entry.rev,
            kind: entry.kind,
            via: entry.via,
            ...draft,
            updatedAt: entry.updatedAt,
          }
        : undefined;
    },
    false
  );
}

/**
 * #6969 (ruling B2): forget only the operator's words on a pin: its note,
 * write-in words, questions, and question draft. A pin Submit held is still
 * open, so its choice, a chosen write-in's mark, ticks, a save, and a
 * dismissal stay staged and go with the next Submit; a Clear that also dropped
 * the choice under a label naming only the words would lose it unannounced.
 * An entry left with nothing is removed.
 */
export function clearWords(sessionId: string, key: string): void {
  mutate(sessionId, [key], entry => {
    if (!entry || !hasOwnWords(entry)) return entry;
    const {
      note: _note,
      writeIn: _writeIn,
      questions: _questions,
      questionDraft: _draft,
      ...rest
    } = entry;
    return rest;
  });
}

/**
 * #6994 (R3): Add as note. The pin's unsent words (all of them, or the sources
 * named) move into its staged note, after any note already staged and a blank
 * line, and those drafts are removed; a chosen write-in stays the answer. The
 * entry keeps its revision, like a note (KD4). Nothing is cut: a note then over
 * the session's limit is held at Submit as `note_too_long`.
 */
export function moveUnsentToNote(
  sessionId: string,
  key: string,
  from?: readonly UnsentSource[]
): void {
  mutate(sessionId, [key], entry => {
    const unsent = unsentWords(entry);
    if (!entry || !unsent) return entry;
    const take = (source: UnsentSource) =>
      (from ?? unsent.from).includes(source);
    const writeIn = take("own-answer") ? unsent.writeIn : undefined;
    const draft = take("question") ? unsent.questionDraft : undefined;
    if (writeIn === undefined && draft === undefined) return entry;
    const { note, writeIn: _writeIn, questionDraft: _draft, ...rest } = entry;
    const kept = note?.trim() ? note.trimEnd() : undefined;
    return {
      ...rest,
      note: [kept, writeIn, draft].filter(Boolean).join("\n\n"),
      ...(writeIn === undefined && entry.writeIn !== undefined
        ? { writeIn: entry.writeIn }
        : {}),
      ...(draft === undefined && entry.questionDraft !== undefined
        ? { questionDraft: entry.questionDraft }
        : {}),
    };
  });
}

/**
 * #6994 (R7, R8): forget only a pin's unsent words: write-in words not chosen,
 * and a question draft. Its note, a chosen write-in, questions, a choice, ticks,
 * a save and a dismissal stay staged, so a Clear named for the drafts loses
 * nothing else (`clearWords` forgets the note too). `from` narrows it to one
 * draft: the card's Clear beside "Something else" forgets the write-in and
 * keeps a question typed in the Ask box, and the reverse (#6994 Task 8).
 */
export function clearUnsent(
  sessionId: string,
  key: string,
  from: readonly UnsentSource[] = ["own-answer", "question"]
): void {
  mutate(sessionId, [key], entry => {
    if (!entry || !unsentWords(entry)) return entry;
    let rest: StagedPin = entry;
    if (from.includes("question")) {
      const { questionDraft: _draft, ...withoutQuestion } = rest;
      rest = withoutQuestion;
    }
    if (from.includes("own-answer") && rest.writeInChosen !== true) {
      const { writeIn: _writeIn, ...withoutDraft } = rest;
      rest = withoutDraft;
    }
    return rest;
  });
}

/** Forget pins entirely: dropped by a Submit, or gone from the session. */
export function dropPins(sessionId: string, keys: readonly string[]): void {
  mutate(sessionId, keys, () => undefined);
}

/**
 * Forget every session not in `validIds` (wired into `pruneOrphanedSessions`):
 * its staging, its pending Submit, and #6994 (SR16) its held-pick map.
 */
export function pruneStaging(validIds: ReadonlySet<string>): void {
  const store = storage();
  try {
    for (const key of Object.keys(store ?? {})) {
      const prefix = [
        STAGING_KEY_PREFIX,
        PENDING_KEY_PREFIX,
        PICK_HELD_KEY_PREFIX,
      ].find(p => key.startsWith(p));
      if (!prefix) continue;
      const sessionId = key.slice(prefix.length);
      if (!validIds.has(sessionId)) store?.removeItem(key);
    }
  } catch {
    // Storage disabled: nothing stored.
  }
  for (const sessionId of [...sessions.keys()]) {
    if (validIds.has(sessionId)) continue;
    const keys = Object.keys(sessions.get(sessionId) ?? EMPTY);
    sessions.delete(sessionId);
    dirty.delete(sessionId);
    refused.delete(sessionId);
    removedAt.delete(sessionId);
    synced.delete(sessionId);
    notify(sessionId, keys);
  }
}

/**
 * Forget one removed session's staging, memory and storage, and #6994 (SR16)
 * its held-pick map.
 */
export function removeSessionStaging(sessionId: string): void {
  const keys = Object.keys(sessions.get(sessionId) ?? EMPTY);
  sessions.delete(sessionId);
  dirty.delete(sessionId);
  refused.delete(sessionId);
  removedAt.delete(sessionId);
  synced.delete(sessionId);
  try {
    storage()?.removeItem(STAGING_KEY_PREFIX + sessionId);
    storage()?.removeItem(PENDING_KEY_PREFIX + sessionId);
    storage()?.removeItem(PICK_HELD_KEY_PREFIX + sessionId);
  } catch {
    // Storage disabled: nothing stored.
  }
  notify(sessionId, keys);
}

// ── A Submit in flight ──────────────────────────────────────────────────────

/**
 * A Submit sent without a definitive answer yet (a lost response, a closed app).
 * Kept in storage so the next opening finishes it under its own `submissionId`:
 * the server then replays instead of delivering a second message. `stamps` is
 * each entry's `updatedAt` when sent. #6521 S2/S3 (ER-D2): one id belongs to one
 * frozen request, so `request` and `stamps` never change after the send; edits
 * made since go under a new id (`PinsSubmitDialog`). `uncertain` is set only
 * after a lost response or a 5xx, the cases where the first send may have been
 * delivered.
 */
export type PendingSubmission = {
  submissionId: string;
  request: PinSubmissionRequest;
  stamps: Record<string, number>;
  /**
   * Round 18 (RULE K): the hash of each entry the request was built from
   * (`sentVersions`, at the Submit), so a version sharing its stamp is not
   * taken for it; a record an older bundle saved has none.
   */
  versions?: Record<string, string>;
  at: number;
  uncertain?: boolean;
};

export function savePendingSubmission(
  sessionId: string,
  pending: PendingSubmission
): void {
  try {
    storage()?.setItem(PENDING_KEY_PREFIX + sessionId, JSON.stringify(pending));
  } catch {
    setFailed();
  }
}

export function loadPendingSubmission(
  sessionId: string
): PendingSubmission | null {
  try {
    const raw = storage()?.getItem(PENDING_KEY_PREFIX + sessionId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingSubmission>;
    if (
      typeof parsed.submissionId !== "string" ||
      !parsed.request ||
      !Array.isArray(parsed.request.entries) ||
      !parsed.stamps ||
      typeof parsed.stamps !== "object" ||
      (parsed.uncertain !== undefined && typeof parsed.uncertain !== "boolean")
    ) {
      return null;
    }
    return parsed as PendingSubmission;
  } catch {
    return null;
  }
}

export function clearPendingSubmission(sessionId: string): void {
  try {
    storage()?.removeItem(PENDING_KEY_PREFIX + sessionId);
  } catch {
    // Storage disabled: nothing stored.
  }
}

/** True while every entry a pending Submit was built from is staged unchanged. */
export function pendingStillStaged(
  pending: PendingSubmission,
  staged: StagedPins
): boolean {
  return Object.entries(pending.stamps).every(([key, at]) =>
    stillSent(staged[key], at, pending.versions?.[key])
  );
}

// ── Readers ──────────────────────────────────────────────────────────────────

export function getStagedPins(sessionId: string): StagedPins {
  return load(sessionId);
}

/**
 * #6994 (SR1): every session whose staging holds the operator's own words on
 * a pin ({@link hasOwnWords}), read from the stored staged keys and from this
 * page's memory (edits not yet written), so the words guard's sweep reaches a
 * session no Pins surface has opened since the page loaded.
 */
export function sessionsWithOwnWords(): string[] {
  const ids = new Set(sessions.keys());
  try {
    for (const key of Object.keys(storage() ?? {})) {
      if (key.startsWith(STAGING_KEY_PREFIX)) {
        ids.add(key.slice(STAGING_KEY_PREFIX.length));
      }
    }
  } catch {
    // Storage disabled: this page's memory is all there is.
  }
  return [...ids].filter(sessionId =>
    Object.values(load(sessionId)).some(entry => hasOwnWords(entry))
  );
}

/** #8155: those sessions, each with what is staged in it. */
export const wordedSessions = (): Array<[string, StagedPins]> =>
  sessionsWithOwnWords().map(sessionId => [sessionId, load(sessionId)]);

const sessionSubscribers = new Map<string, (l: () => void) => () => void>();
const keySubscribers = new Map<string, (l: () => void) => () => void>();

function subscriber(
  registry: Map<string, Set<() => void>>,
  cache: Map<string, (l: () => void) => () => void>,
  id: string
): (listener: () => void) => () => void {
  let subscribe = cache.get(id);
  if (!subscribe) {
    subscribe = listener => {
      let set = registry.get(id);
      if (!set) registry.set(id, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          registry.delete(id);
          // A key nobody watches keeps no closure; the next reader makes one.
          cache.delete(id);
        }
      };
    };
    cache.set(id, subscribe);
  }
  return subscribe;
}

/** Every staged pin of a session; one stable object until something changes. */
export function useStagedPins(sessionId: string): StagedPins {
  const subscribe = subscriber(sessionListeners, sessionSubscribers, sessionId);
  const read = () => load(sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

/** One pin's staged entry; re-renders only when that pin changes. */
export function useStagedPin(
  sessionId: string,
  key: string
): Readonly<StagedPin> | undefined {
  const id = keyId(sessionId, key);
  const subscribe = subscriber(keyListeners, keySubscribers, id);
  const read = () => load(sessionId)[key];
  return useSyncExternalStore(subscribe, read, read);
}

/** How many pins have something a Submit would send. */
export function countUpdates(pins: StagedPins): number {
  let count = 0;
  for (const entry of Object.values(pins)) if (hasUpdates(entry)) count++;
  return count;
}

export function useStagedCount(sessionId: string): number {
  const subscribe = subscriber(sessionListeners, sessionSubscribers, sessionId);
  const read = () => countUpdates(load(sessionId));
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * A steps pin's ticks, as C's local hook gave them (#6449): ids no longer among
 * the pin's steps are dropped when read, so a revised pin never counts a removed
 * step.
 */
export function useStepTicks(
  sessionId: string,
  pin: StagingPin,
  stepIds: readonly string[],
  via: StagedVia
): { checked: ReadonlySet<string>; toggle: (stepId: string) => void } {
  const entry = useStagedPin(sessionId, pin.key);
  const stored = entry?.ticks;
  const idsKey = stepIds.join("\u0000");
  const checked = useMemo(() => {
    const present = new Set(idsKey ? idsKey.split("\u0000") : []);
    return new Set((stored ?? []).filter(stepId => present.has(stepId)));
  }, [stored, idsKey]);
  const { key, revision, kind } = pin;
  const toggle = useCallback(
    (stepId: string) =>
      toggleTick(sessionId, { key, revision, kind }, stepId, via),
    [sessionId, key, revision, kind, via]
  );
  return { checked, toggle };
}

// ── Storage failure ──────────────────────────────────────────────────────────

function subscribeFailure(listener: () => void): () => void {
  failureListeners.add(listener);
  return () => failureListeners.delete(listener);
}

/**
 * True once, after storage refused a write and before anyone said so. The
 * caller shows its toast and calls `markStagingFailureReported`.
 */
export function useStagingFailure(): boolean {
  const read = () => failure.failed && !failure.reported;
  return useSyncExternalStore(subscribeFailure, read, read);
}

/**
 * #7310 (F1): told when staging first fails to save on this page (the same
 * moment {@link useStagingFailure} turns true), so the Submit path's code can be
 * loaded before an update removes it.
 */
export function subscribeStagingFailure(listener: () => void): () => void {
  return subscribeFailure(listener);
}

export function markStagingFailureReported(): void {
  if (!failure.failed || failure.reported) return;
  failure = { failed: true, reported: true };
  for (const listener of failureListeners) listener();
}

/** Test-only: forget everything in memory, without touching storage. */
export function __resetStaging(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  dirty.clear();
  refused.clear();
  removedAt.clear();
  synced.clear();
  const loaded = [...sessions.entries()];
  sessions.clear();
  __resetOldWords();
  pruned = false;
  pinsClient = null;
  failure = { failed: false, reported: false };
  for (const [sessionId, pins] of loaded) notify(sessionId, Object.keys(pins));
}
