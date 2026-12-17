// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 (PR-C, R6b, R19): how the cross-tab merge in `staging.ts` keeps both
 * edits when one pin is edited in two tabs and neither saw the other's edit.
 *
 * Round 18, RULE K (the Lead PM, 2026-12-11, widened at 01:51Z): wherever
 * staging must choose between words someone typed and a state that holds no
 * words (a removal, a clear, a dismissal, an emptied field), the words are
 * kept unless the wordless state is proven later by an order no clock step can
 * change. A dismissal or a removal that comes back undone is the accepted cost.
 * The lineage rule (RULE K applied to the store, 2026-12-12): a store that is
 * absent, or of another lineage than a tab's sync, proves nothing to that tab,
 * so the tab merges with no base. RULE W (2026-12-12): of two texts with no
 * proven order, one that holds every word of the other is kept whole; POINT 2
 * (after 03:42Z) refines the one exact shape where one text only deleted words
 * of the proven base and the other only added to it. The named limit, as the
 * code makes it true: When two tabs of one browser each change one field of
 * one pin before either tab has taken in the other's save, and each text holds
 * words the other lacks, or the two set different answers, one is kept and the
 * other is lost; which one is kept can follow the device's clock. An answer
 * chosen again equal to what both tabs last saw counts as unchanged, so the
 * other tab's change of it is kept (POINT 1: the named pick, by value).
 *
 * Every branch in `staging.ts` and here where one side's typed words (a note,
 * a question, a question draft, a write-in) or answer can be discarded, and
 * every reader of the sync. Kinds: (i) words or an answer against a wordless
 * state, under RULE K; (ii) words against words, or an answer against an
 * answer, under the named limit; (iii) an order proven without the wall clock.
 * "Is the version" means the same version id (`vid`, random per version, round
 * 18), so no clock step can make a new copy match an old one. "Proven" means
 * the store holds the lineage of this tab's sync (`provenBase`); a lineage
 * stamped from a text with no lineage field proves only to a sync stamped
 * alike, because a clock step can make an older bundle write that text again.
 * | Branch | Kept | Discarded, and by which order | Kind |
 * | sync reader: mergeStored's base (`provenBase`) | (decides the rows below) | proof only while the store holds the sync's lineage: a store removed by a failed write (#6521 S4), emptied, or written over an absent store (a new lineage), proves nothing, and the tab merges with no base; a record an older bundle wrote (today's version included) holds no lineage, so every tab that loads its text stamps it with the same one, taken from that text (round 23, H1), and the first write over it keeps that id in its lineage field; a stamped lineage proves only to a sync that was stamped too, never to one from a written lineage, because an older bundle can write the same text again once a clock is set back onto its stamps (the Lead PM's option 1, round 23) | (iii) where proven, else RULE K |
 * | sync reader: mutate's stamp floor | (a new version's stamp only) | nothing: the stamp orders this tab's own versions; identity is the `vid` | not a discard |
 * | sync writers: the first read, a write (its lineage kept, or begun anew over an absent store; none when the record is removed for holding nothing), a reload (the record read), a failed write (the record read before it, whose lineage the removed store no longer holds; none if nothing was read), prune and remove (forgotten) | (the sync) | nothing | not a discard |
 * | mergeStored: both copies, this tab's unchanged since its proven sync | the stored copy | this tab's copy, which the stored one was written over (storage order within one lineage; every write merges first) | (iii) |
 * | mergeStored: both copies, the stored one unchanged since this tab's proven sync | this tab's copy | the stored copy, which this tab's edit was made over | (iii) |
 * | mergeEdits: a word field emptied on one side, words on the other | the words | nothing (no order is read) | (i) |
 * | mergeEdits: a word field one side left as its proven sync | the other side's change | the synced text, which that side saw | (iii) |
 * | mergeEdits: two texts with no proven order, one only deleted whole words of the proven base and the other only added words to it (POINT 2, the exact shape; the alignment with the base tells each deleted occurrence) | the adding text without the deleted words, each taken out with one separator; every other character of the adding text as it is (`deleteFromAdding`) | the deleted words, which their side's operator removed over the proven base | (iii) |
 * | mergeEdits: two texts with no proven order, one holding every word of the other (RULE W's floor, every other shape) | that text, whole | nothing; a deletion may come back (the accepted cost) | no discard |
 * | mergeEdits: two texts with no proven order, each holding words the other lacks (a write-in, a note, a question draft) | the newer stamp's text | the other text, by the wall clock | (ii) |
 * | mergeEdits: the questions, both changed since the sync (round 18, D1) | a base question unless a side removed it, and every question either side added, counted: a text stands as often as the side holding the most of it has it, after each side's own removals against the proven base (a question asked again stays twice); five at most, the rest in the question draft, one per line (the words_unsent hold keeps that pin out of a Submit until the operator acts) | a base question a side removed (that side saw it); the same text added in both tabs before they synced counts once (class C1's ground, as M1 is) | (iii); no typed question is discarded but by C1 |
 * | mergeEdits: a dismissal beside questions (round 18) | the questions, every word, and the answer of the side that did not dismiss (its choice, mark, ticks and save, as synced or changed) | the dismissal (it comes back undone) | (i) |
 * | mergeEdits: the answer one side left as its proven sync, by value | the other side's change of it | the synced answer, which that side saw (a dismissal replacing a choice included, when no questions stand beside it); an answer chosen again equal to the sync is the named pick (POINT 1) | (iii); POINT 1's case (ii) |
 * | mergeEdits: answers with no proven order (no base, or both changed), one side holding no answer (a choice, a mark, ticks, a save, a dismissal against none) | the answer | the "no answer", which is not proven later (ORACLE RULE 3) | (i) |
 * | mergeEdits: two different answers with no proven order | the newer stamp's answer | the other answer, by the wall clock, as production's last writer; a write-in's words stay in their field (rows above) | (ii) |
 * | mergeStored: this tab's copy only, the stored record removed it | the copy | only when the copy IS a removed version and unchanged since the sync (its answer with it) | (i) |
 * | mergeStored: the stored copy only, this tab removed the pin | the copy | only when the copy IS a version this tab removed, or the one it synced and then removed (its answer with it) | (i) |
 * | clearSubmitted (a Submit's clear) | words never sent, and any newer version | only an entry that IS the version sent: `sameVersion`; for a pending Submit's record, its stamp and the hash of the entry the request was built from (`sentVersions` of `built.submitted`, never of the map staged at Send); a Retry of a frozen request after a reopen clears only the entries still the version sent (`subsetOf`, round 18), so an entry edited since stays | (i) |
 * | pendingStillStaged | (decides a replay, whose clear is the row above) | a replay goes only while each entry IS the version the request was built from (its stamp and that hash); a record an older bundle saved holds no hash, proves nothing and never matches (round 18, RULE K): its reopen asks the hub about the original id and its clear keeps the entries; the accepted cost is that their words come back as a draft and the new Submit may carry an already delivered choice again, which the hub drops as already answered (`pin_closed`, server/src/sync/pinSubmission.ts, rows at pinSubmission.test.ts "drops a dismissal on a closed pin" and "keeps the pin_closed drop"), so the session gets no second answer | (iii) |
 * | the Submit's dropPins of dropped pins | any pin that holds words (#6768 R5) | a dropped pin with no words | (iii) |
 * | the operator's own act in this tab (Clear, Remove, Add as note, a dismissal's questions, a field emptied) | what the act keeps | what the operator saw and removed, a dismissal's choice, ticks and questions included (local order) | (iii) |
 * | reload in a tab with no unsaved edits | the stored map | this tab's copy, already in storage (a tab whose write threw is never here: its session stays unsaved, round 18) | (iii) |
 * | flushStaging: a storage write that throws | the failing tab's words in memory, with the bar; its session stays unsaved, so its words are written at the next success; the store is removed (#6521 S4), so no tab's sync is proven by it any more, and the next write over it begins a new lineage | the stored record (#6521 S4), so tabs with no unsaved edits take it empty | (iii), as production |
 * | readStoredRecord: an entry that is not a StagedPin | the readable entries | the unreadable one | not an order, as production |
 * | pruneStaging, removeSessionStaging: the session is gone | nothing | the session's staging | (iii), as production |
 * | liveRemovals: a removal lives a minute of wall time | (a removal drops only its own version) | nothing: a step only ends a removal early or keeps it longer | not a discard |
 * | pruneStale: a session untouched 30 days by the wall clock, once per load | nothing | the session's staging | out of round: words against age, on origin/main today (the Pins PM, 2026-12-11T02:00Z) |
 * | a tab of an older bundle (production, PR-B) writing its whole map | that tab's map | what it never merged | outside this module, as production |
 */
import type { StagedPin, StagedPins } from "./staging";

/**
 * Round 18 (D1): the most questions one entry holds: the request's limit
 * (`PIN_SUBMISSION_MAX_QUESTIONS`) and staging's (`STAGED_QUESTIONS_MAX`), kept
 * equal by a test. A constant here, because this module is loaded again for
 * every tab a test makes and the protocol's schemas are not light.
 */
export const MERGED_QUESTIONS_MAX = 5;

/** #6994 (R6b): the operator's own words in an entry; the rest is its answer. */
const WORD_FIELDS = ["writeIn", "note", "questions", "questionDraft"] as const;
const isWordField = (key: string): boolean =>
  (WORD_FIELDS as readonly string[]).includes(key);

/** A value as text with its object keys sorted, so key order never differs. */
function canon(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : 1
          )
        )
      : v
  );
}

function answerPart(entry: StagedPin | undefined): string {
  if (!entry) return "";
  const rest: Record<string, unknown> = { ...entry };
  delete rest.updatedAt;
  delete rest.vid;
  for (const field of WORD_FIELDS) delete rest[field];
  return canon(rest);
}

/** An answer: a choice, a chosen write-in's mark, ticks, a save, a dismissal. */
function hasAnswer(entry: StagedPin): boolean {
  return (
    entry.choice !== undefined ||
    entry.writeInChosen === true ||
    (entry.ticks?.length ?? 0) > 0 ||
    entry.saved === true ||
    entry.dismiss === true
  );
}

/**
 * Round 18 (RULE K, the version identity): a random id for one version of an
 * entry. No clock step can make a new version match a removed or a sent one,
 * as a stamp and a hash of the same words could (a clock stepped back onto that
 * millisecond).
 */
export function newVersionId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

/** #6994 (Task 16; round 18, the lineage rule): a session's stored record. */
export type StoredRecord = {
  pins: StagedPins;
  removed: Record<string, Removal[]>;
  lineage?: string;
  /** Round 23: the lineage was stamped from a text with no lineage field. */
  stamped?: boolean;
};

/**
 * Round 23 (H1, the Lead PM's method): the lineage of a record that holds
 * none, which an older bundle (today's version included) wrote. Every tab
 * that loads that text stamps it with the same id, taken from the text alone,
 * so the first write over it keeps a lineage each of those tabs holds, and a
 * tab's first merge after the update has its proven base. A record an older
 * bundle writes again is another text, unless a clock set back onto its stamps
 * repeats the text byte for byte; so a stamped lineage proves only to a sync
 * stamped alike (`provenBase`), never to one from a written lineage.
 */
function stampOf(raw: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a =
    Math.imul(a ^ (a >>> 16), 2246822507) ^
    Math.imul(b ^ (b >>> 13), 3266489909);
  b =
    Math.imul(b ^ (b >>> 16), 2246822507) ^
    Math.imul(a ^ (a >>> 13), 3266489909);
  const hex = (x: number) => (x >>> 0).toString(16).padStart(8, "0");
  return `u${hex(b)}${hex(a)}`;
}

/**
 * Whether a stored value has a staged entry's shape (the check
 * `parseStoredRecord` takes; moved unchanged from staging.ts, round 23).
 */
export function isStagedPin(value: unknown): value is StagedPin {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const strings = (x: unknown) =>
    x === undefined ||
    (Array.isArray(x) && x.every(s => typeof s === "string"));
  return (
    typeof v.rev === "number" &&
    typeof v.kind === "string" &&
    (v.via === "pins" || v.via === "chat") &&
    typeof v.updatedAt === "number" &&
    (v.choice === undefined || typeof v.choice === "string") &&
    (v.label === undefined || typeof v.label === "string") &&
    (v.note === undefined || typeof v.note === "string") &&
    (v.ticksSent === undefined || typeof v.ticksSent === "number") &&
    (v.saved === undefined || v.saved === true) &&
    (v.dismiss === undefined || v.dismiss === true) &&
    (v.pickAt === undefined || typeof v.pickAt === "number") &&
    (v.writeIn === undefined || typeof v.writeIn === "string") &&
    (v.writeInChosen === undefined || v.writeInChosen === true) &&
    (v.questionDraft === undefined || typeof v.questionDraft === "string") &&
    (v.vid === undefined || typeof v.vid === "string") &&
    strings(v.questions) &&
    strings(v.ticks)
  );
}

/**
 * The stored entries and #6994 (Task 16) the removals another tab recorded,
 * each pin's a list (round 18) or one removal (as PR-B stored it), and the
 * record's lineage (the lineage rule), stamped from its text when an older
 * bundle wrote none (round 23, `stampOf`). The entries never depend on `removed`, so an
 * older bundle reads them alike; anything unreadable reads as nothing staged.
 */
export function parseStoredRecord(
  raw: string | null | undefined,
  isEntry: (value: unknown) => value is StagedPin,
  empty: StagedPins
): StoredRecord {
  if (!raw) return { pins: empty, removed: {} };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const stamped = typeof parsed.lineage !== "string";
    const lineage = stamped ? stampOf(raw) : (parsed.lineage as string);
    const removed: Record<string, Removal[]> = {};
    if (parsed.removed && typeof parsed.removed === "object") {
      for (const [key, r] of Object.entries(parsed.removed)) {
        const list = (Array.isArray(r) ? r : [r])
          .map(readRemoval)
          .filter((x): x is Removal => x !== null);
        if (list.length > 0) removed[key] = list;
      }
    }
    if (!parsed.pins || typeof parsed.pins !== "object") {
      return { pins: empty, removed, lineage, stamped };
    }
    const out: Record<string, StagedPin> = {};
    for (const [key, entry] of Object.entries(parsed.pins)) {
      if (isEntry(entry)) out[key] = Object.freeze({ ...entry });
    }
    return {
      pins: Object.keys(out).length > 0 ? Object.freeze(out) : empty,
      removed,
      lineage,
      stamped,
    };
  } catch {
    return { pins: empty, removed: {} };
  }
}

/**
 * Round 18 (the Lead PM's lineage rule, 2026-12-12): what a tab last read from
 * storage or wrote there, and that record's lineage: a random id each write
 * keeps from the record it merged, and a write over an absent store begins
 * anew. No clock is read for it; a stamped lineage (round 23) is a hash of a
 * text that holds clock times, so `stamped` says the tab read it from a record
 * with no lineage field, and only such a sync is proven by such a store.
 */
export type Sync = {
  pins: StagedPins;
  lineage: string | undefined;
  stamped?: boolean;
};

/**
 * Round 18 (the lineage rule): a store that is absent, or of another lineage than the
 * tab's sync, proves nothing to that tab, so the tab merges with no base. The
 * store is removed when a write throws (#6521 S4) and the next write over it
 * begins a new lineage, so every tab sees that its proof ended. A record an
 * older bundle wrote carries the lineage stamped from its text (`stampOf`),
 * which proves only to a sync stamped alike (the Lead PM's option 1, round
 * 23): default-deny, since a clock step can make that text repeat.
 */
export function provenBase(
  sync: Sync | undefined,
  lineage: string | undefined,
  stamped = false
): StagedPins | undefined {
  return sync &&
    lineage !== undefined &&
    sync.lineage === lineage &&
    (!stamped || sync.stamped === true)
    ? sync.pins
    : undefined;
}

/**
 * Round 18 (RULE K, D1): both sides changed the questions since the sync. A
 * question of the base stays unless a side removed it (that side saw it), and
 * a question either side added stays (this side's, then the other's). The
 * request takes five at most, so the rest go to the draft (`overflow`).
 * Counted, not a set (the Lead PM's ruling on halt 3, 2026-12-12): a text
 * stands as often as the side holding the most of it has it, after each
 * side's own removals against the proven base (each copy of the base stays
 * only as often as both sides kept it); with no proven base nothing is
 * removed. The same text added in both tabs before they synced counts once.
 */
function mergeQuestions(here: unknown, there: unknown, base: unknown) {
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((q): q is string => typeof q === "string") : [];
  const [h, t, b] = [list(here), list(there), list(base)];
  const count = (xs: readonly string[], q: string) =>
    xs.filter(x => x === q).length;
  const left = new Map<string, number>();
  for (const q of new Set([...b, ...h, ...t])) {
    const [inH, inT, inB] = [count(h, q), count(t, q), count(b, q)];
    left.set(q, Math.min(inB, inH, inT) + Math.max(0, inH - inB, inT - inB));
  }
  const all: string[] = [];
  for (const q of [...b, ...h, ...t]) {
    const n = left.get(q) ?? 0;
    if (n > 0) {
      all.push(q);
      left.set(q, n - 1);
    }
  }
  return {
    questions: all.slice(0, MERGED_QUESTIONS_MAX),
    overflow: all.slice(MERGED_QUESTIONS_MAX),
  };
}

/** The words of a text, split on whitespace. */
const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);

/** `a` holds every word of `b`, each as often (RULE W). */
function holdsWords(a: string, b: readonly string[]): boolean {
  const left = new Map<string, number>();
  for (const w of words(a)) left.set(w, (left.get(w) ?? 0) + 1);
  return b.every(w => {
    const n = left.get(w) ?? 0;
    left.set(w, n - 1);
    return n > 0;
  });
}

/**
 * Where each word of `sub` can sit in `seq`, in order: the leftmost and the
 * rightmost place of each, or nothing when `sub` is not in `seq` in order.
 */
function placements(
  sub: readonly string[],
  seq: readonly string[]
): { left: number[]; right: number[] } | undefined {
  const left: number[] = [];
  for (let j = 0, i = 0; i < sub.length; i++, j++) {
    while (j < seq.length && seq[j] !== sub[i]) j++;
    if (j === seq.length) return undefined;
    left.push(j);
  }
  const right: number[] = new Array<number>(sub.length);
  for (let j = seq.length - 1, i = sub.length - 1; i >= 0; i--, j--) {
    while (seq[j] !== sub[i]) j--;
    right[i] = j;
  }
  return { left, right };
}

/** The one place word `i` of `sub` can have in `seq`, or nothing when there are more. */
function onlyPlace(
  sub: readonly string[],
  seq: readonly string[],
  at: { left: number[]; right: number[] },
  i: number
): number | undefined {
  let found: number | undefined;
  for (let j = at.left[i] as number; j <= (at.right[i] as number); j++) {
    if (seq[j] !== sub[i]) continue;
    if (found !== undefined) return undefined;
    found = j;
  }
  return found;
}

/** The longest texts the per-word path aligns (words times words); longer ones take the floor. */
const ALIGN_MAX = 4_000_000;

/**
 * POINT 2 (the Lead PM, 2026-12-12 after 03:42Z), the per-word path, on THE
 * EXACT SHAPE ONLY: `del` is its proven base with whole words removed and
 * nothing else, and `add` is that base with words added and nothing else. The
 * result is the adding text with the deleted words taken out, each with one
 * separator (the space after it, or before it when it is last); every other
 * character of the adding text stays as it is. Which occurrence of a deleted
 * word goes is the one the base alignment gives; where the alignment cannot
 * tell, nothing here (the floor applies).
 */
export function deleteFromAdding(
  del: string,
  add: string,
  base: string
): string | undefined {
  const [d, b] = [words(del), words(base)];
  const spans = [...add.matchAll(/\S+/g)];
  const a = spans.map(m => m[0]);
  if (d.length >= b.length || a.length <= b.length) return undefined;
  if (b.length * a.length > ALIGN_MAX) return undefined;
  const dInB = placements(d, b);
  const bInA = placements(b, a);
  if (!dInB || !bInA) return undefined;
  const kept = new Set<number>();
  for (let i = 0; i < d.length; i++) {
    const j = onlyPlace(d, b, dInB, i);
    if (j === undefined) return undefined;
    kept.add(j);
  }
  const cut: number[] = [];
  for (let i = 0; i < b.length; i++) {
    if (kept.has(i)) continue;
    const j = onlyPlace(b, a, bInA, i);
    if (j === undefined) return undefined;
    cut.push(j);
  }
  const gone = new Array<boolean>(add.length).fill(false);
  for (const j of cut.sort((x, y) => y - x)) {
    const at = spans[j] as RegExpMatchArray & { index: number };
    for (let c = at.index; c < at.index + at[0].length; c++) gone[c] = true;
    // One separator: the run of spaces up to the next word still there, or,
    // when none follows, the run before this word.
    const run: number[] = [];
    let c = at.index + at[0].length;
    for (; c < add.length && (gone[c] || /\s/.test(add[c] as string)); c++) {
      if (!gone[c]) run.push(c);
    }
    if (c === add.length) {
      run.length = 0;
      for (let p = at.index - 1; p >= 0; p--) {
        if (gone[p]) continue;
        if (!/\s/.test(add[p] as string)) break;
        run.push(p);
      }
    }
    for (const p of run) gone[p] = true;
  }
  let out = "";
  for (let i = 0; i < add.length; i++) if (!gone[i]) out += add[i];
  return out;
}

/**
 * Round 18, RULE W (the Lead PM), where no order is proven between two texts
 * both changed since the base. POINT 2 (2026-12-12 after 03:42Z): one text
 * deleting words of the proven base and the other adding to it give the
 * adding text without the deleted words (`deleteFromAdding`). Otherwise the
 * floor: a text that holds every word of the other is kept whole, so no word
 * is lost (a deletion may come back: the accepted cost). Two texts that each
 * hold words the other lacks: no pick here (the named limit's stamp pick).
 */
function pickByWords(h: unknown, t: unknown, b: unknown): unknown {
  if (typeof h !== "string" || typeof t !== "string") return undefined;
  if (typeof b === "string") {
    const cut = deleteFromAdding(h, t, b) ?? deleteFromAdding(t, h, b);
    if (cut !== undefined) return cut;
  }
  if (holdsWords(h, words(t))) return h;
  if (holdsWords(t, words(h))) return t;
  return undefined;
}

const hasText = (value: unknown): boolean =>
  typeof value === "string"
    ? value.trim() !== ""
    : Array.isArray(value) && value.length > 0;

/**
 * #6994 (PR-C, R6b, R19): one pin edited in two tabs, neither having seen the
 * other's edit (`base` is what this tab last synced). The answer (a choice, a
 * chosen write-in, ticks, a save, a dismissal) moves as one, from the side that
 * changed it, else the newer stamp as before. Each word field keeps words over
 * no words, so a Clear or change in one tab never takes words the other tab
 * typed since it last saw them; two different texts keep the one that changed,
 * else the newer (the named limit above). A dismissal beside questions the
 * other tab added would not send them, so round 18 keeps the questions and
 * drops the dismissal (RULE K widened). The merged entry is a new version: a
 * stamp above both and a new version id.
 */
export function mergeEdits(
  here: Readonly<StagedPin>,
  there: Readonly<StagedPin>,
  base: Readonly<StagedPin> | undefined
): Readonly<StagedPin> {
  const newer = there.updatedAt > here.updatedAt ? there : here;
  // With no proven base both sides changed. ORACLE RULE 3 and RULE K: where
  // neither side's change is proven later, an answer is kept over no answer.
  const baseAnswer = base ? answerPart(base) : undefined;
  const hereChanged = answerPart(here) !== baseAnswer;
  const thereChanged = answerPart(there) !== baseAnswer;
  const answerFrom =
    hereChanged && !thereChanged
      ? here
      : thereChanged && !hereChanged
        ? there
        : hasAnswer(here) !== hasAnswer(there)
          ? hasAnswer(here)
            ? here
            : there
          : newer;
  const merged: Record<string, unknown> = { ...answerFrom };
  let overflow: string[] = [];
  for (const field of WORD_FIELDS) {
    const h: unknown = here[field];
    const t: unknown = there[field];
    const b: unknown = base?.[field];
    let value: unknown = h;
    if (canon(h) !== canon(t)) {
      if (hasText(h) !== hasText(t)) value = hasText(h) ? h : t;
      else if (canon(h) === canon(b)) value = t;
      else if (canon(t) !== canon(b) && field === "questions") {
        const m = mergeQuestions(h, t, b);
        value = m.questions.length > 0 ? m.questions : undefined;
        overflow = m.overflow;
      } else if (canon(t) !== canon(b)) {
        value = pickByWords(h, t, b) ?? newer[field];
      }
    }
    if (value === undefined) delete merged[field];
    else merged[field] = value;
  }
  // D1: questions past the request's five wait in the draft, one per line,
  // where the hold for words not sent keeps the pin out of a Submit.
  if (overflow.length > 0) {
    const draft = merged.questionDraft;
    merged.questionDraft = [hasText(draft) ? draft : "", ...overflow]
      .filter(Boolean)
      .join("\n");
  }
  // Round 18 (RULE K widened): a dismissal sends no questions, and neither
  // side saw the other's edit, so the dismissal is not proven later than the
  // questions: they are kept and the dismissal comes back undone, with the
  // answer of the side that did not dismiss (its choice, mark, ticks and
  // save), which the dismissal would have replaced (the Pins floor).
  if (merged.dismiss === true && hasText(merged.questions)) {
    const kept = here.dismiss === true ? there : here;
    for (const key of Object.keys(merged)) {
      if (!isWordField(key)) delete merged[key];
    }
    for (const [key, value] of Object.entries(kept)) {
      if (!isWordField(key)) merged[key] = value;
    }
    delete merged.dismiss;
    delete merged.pickAt;
  }
  const entry = merged as StagedPin;
  const bare = (e: StagedPin) => canon({ ...e, updatedAt: 0, vid: undefined });
  if (bare(entry) === bare(there)) return there;
  return Object.freeze({
    ...entry,
    updatedAt: Math.max(here.updatedAt, there.updatedAt) + 1,
    vid: newVersionId(),
  });
}

/**
 * #6994 (Task 16, RM2): what this tab removed, by session and pin: the removed
 * version (`v`, its `updatedAt`, and `h`, a hash of its contents) and when
 * (`at`). Round 18 (RULE K, the Lead PM): a merge drops a copy only when it IS
 * a removed version, the one order no clock step can change, since the remover
 * saw it; any other copy is kept (a draft may come back, a word is never
 * lost). "Is" means the same hash of the contents, the version id (`vid`)
 * included, so a copy typed again after a clock step never matches. Stored beside the entries as `removed`, each pin's removals a list,
 * and dropped a minute after `at` (wall time: a forward step ends one early
 * and a removed draft may come back; a backward step only keeps it longer).
 */
export type Removal = { v: number; at: number; h?: string };
const TOMBSTONE_TTL_MS = 60_000;
/** Round 18 (RULE K): the most removals kept for one pin. */
const REMOVALS_PER_PIN = 8;

/** Round 18 (RULE K): one stored removal, or nothing when it is unreadable. */
export function readRemoval(value: unknown): Removal | null {
  const { v, at, h } = (value ?? {}) as Partial<Removal>;
  if (typeof v !== "number" || typeof at !== "number") return null;
  return typeof h === "string" ? { v, at, h } : { v, at };
}

/** Round 18 (RULE K): a hash of an entry's contents, its stamp included. */
export function versionHash(entry: StagedPin): string {
  const text = canon(entry);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Round 18 (RULE K): one version of a pin's entry, by its stamp and its
 * contents, its version id (`vid`) included, so two versions that share a
 * stamp and words (a clock stepped back onto it) are never taken for one.
 */
export function sameVersion(
  a: StagedPin | undefined,
  b: StagedPin | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.updatedAt !== b.updatedAt) return false;
  return canon(a) === canon(b);
}

/**
 * Round 18 (RULE K): this copy is one of these removed versions. A record with
 * no hash (PR-B wrote one) proves nothing, so it never matches: its copy is kept.
 */
export function removedVersion(
  removals: readonly Removal[] | undefined,
  entry: StagedPin
): boolean {
  return (removals ?? []).some(
    r =>
      r.v === entry.updatedAt && r.h !== undefined && r.h === versionHash(entry)
  );
}

/**
 * Round 18 (RULE K): the hash of each entry a request was built from, taken
 * from those entries themselves: the map staged at Send may already hold
 * another tab's version at the same stamp.
 */
export function sentVersions(
  submitted: Readonly<Record<string, Readonly<StagedPin>>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(submitted).map(([key, entry]) => [key, versionHash(entry)])
  );
}

/**
 * Round 18 (RULE K): this entry IS the one sent: its stamp and its hash. A
 * record with no hash (an older bundle saved it) proves nothing, so it never
 * matches: its entry is kept.
 */
export function stillSent(
  entry: StagedPin | undefined,
  at: number,
  hash: unknown
): boolean {
  if (entry?.updatedAt !== at) return false;
  return typeof hash === "string" && versionHash(entry) === hash;
}

/**
 * The removals to store: this tab's (`here`, pruned in place) and the stored ones, each under a minute
 * old, each version once, and (round 18, RULE K) none of a version kept here:
 * where a removal and a copy of it disagree, the copy is kept.
 */
export function liveRemovals(
  here: Map<string, Removal[]> | undefined,
  stored: Record<string, Removal[]>,
  pins: Readonly<Record<string, StagedPin>>,
  now: number
): Record<string, Removal[]> {
  for (const [key, list] of here ? [...here] : []) {
    const live = list.filter(r => now - r.at < TOMBSTONE_TTL_MS);
    if (live.length > 0) here?.set(key, live);
    else here?.delete(key);
  }
  const out: Record<string, Removal[]> = {};
  for (const key of new Set([
    ...Object.keys(stored),
    ...(here ? [...here.keys()] : []),
  ])) {
    const byVersion = new Map<string, Removal>();
    for (const r of [...(stored[key] ?? []), ...(here?.get(key) ?? [])]) {
      if (now - r.at >= TOMBSTONE_TTL_MS) continue;
      const kept = pins[key];
      if (kept && removedVersion([r], kept)) continue;
      const id = `${r.v}:${r.h ?? ""}`;
      const prev = byVersion.get(id);
      if (!prev || prev.at < r.at) byVersion.set(id, r);
    }
    const list = [...byVersion.values()]
      .sort((a, b) => b.at - a.at)
      .slice(0, REMOVALS_PER_PIN);
    if (list.length > 0) out[key] = list;
  }
  return out;
}
