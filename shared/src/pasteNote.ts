// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The paste note (#7908): which parts of a message were pasted into the message
 * box. It lies beside the text, never in it, and it only tells. In what the
 * hub's message reads give, the note is `messages[].content.meta.pasteNote` and
 * its text `messages[].content.content.text`.
 *
 * There are three answers, never two: "pasted, these ranges", "nothing was
 * pasted", and "not known". "Not known" is the ABSENT note, because an older hub
 * can only leave a field out: a reader takes a missing note, and every note that
 * does not fit its text, as "not known" and never as "nothing was pasted".
 *
 * "Nothing was pasted" says exactly that and never "a person typed it".
 *
 * An answer is about the text that was sent and not about its history: what was
 * pasted and then deleted, or was white space at the ends that the send took
 * off, is not in it.
 *
 * The note speaks of pasted text; a pasted file or picture leaves no mark. Read
 * a stored message with {@link readPasteNote}, the one place that turns it into
 * an answer. The hashing is handed in, so this file needs neither node nor a
 * browser. Full description: `docs/internal/architecture/sync.md`.
 */

/** The key of the note in a stored message's `meta`. */
export const PASTE_NOTE_META_KEY = "pasteNote";

/** More ranges than this and the note is dropped: the answer is "not known". */
export const PASTE_NOTE_MAX_RANGES = 64;

/** One paste, or a piece that is left of it: a paste that was cut in two gives
 *  two ranges, and two pastes side by side stay two that touch. */
export type PasteRange = {
  /** The first UTF-16 code unit of the range. */
  start: number;
  /** The code unit behind the last one of the range. */
  end: number;
  /** The range holds its paste from the first to the last character that is no
   *  white space, which is what JavaScript's `trim()` takes off. */
  whole: boolean;
};

type PasteAnswer = {
  answer: "pasted" | "none";
  /** In the order of the text and never overlapping (two may touch), with no
   *  edge inside a surrogate pair; empty for "none". */
  ranges: PasteRange[];
};

/** What a page sends beside `text`. `answer` is said and never worked out from
 *  an empty list, so that a page which lost its ranges says nothing. A claim has
 *  no hash, and a stored note is none: it speaks of its own words alone. */
export type PasteNoteClaim = PasteAnswer & {
  v: 1;
  len: number;
  sha256?: never;
};

/** What the hub stores: the claim, bound to its exact text. */
export type PasteNote = PasteAnswer & {
  /** A reader passes over fields it does not know; a change that would make an
   *  older reader wrong needs another number here. */
  v: 1;
  /** `start`, `end` and `len` count UTF-16 code units, as a browser does. */
  unit: "utf16";
  len: number;
  /** Of the UTF-8 bytes of `content.text`, in lower-case hex. */
  sha256: string;
};

/**
 * - `whole`: the whole text is one pasted range, all of its paste;
 * - `part`: something in the text was pasted (other text beside it, a second
 *   paste, or a part of the paste is gone);
 * - `none`: nothing was pasted;
 * - `unknown`: everything else.
 */
export type PasteReading = "whole" | "part" | "none" | "unknown";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Half a surrogate pair: its UTF-8 bytes differ between languages, so no hash
 *  of such a text can be checked elsewhere. */
const LONE_SURROGATE = /\p{Surrogate}/u;

function cutsSurrogatePair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const behind = text.charCodeAt(at);
  return (
    before >= 0xd800 && before <= 0xdbff && behind >= 0xdc00 && behind <= 0xdfff
  );
}

/** The answer and its ranges, rebuilt field by field, or null when anything in
 *  them does not hold for `text`. */
function checkedAnswer(
  value: Record<string, unknown>,
  text: string
): PasteAnswer | null {
  const { answer, ranges } = value;
  if (value.len !== text.length) return null;
  if (answer !== "pasted" && answer !== "none") return null;
  if (!Array.isArray(ranges) || ranges.length > PASTE_NOTE_MAX_RANGES) {
    return null;
  }
  if ((answer === "none") !== (ranges.length === 0)) return null;
  if (LONE_SURROGATE.test(text)) return null;
  const checked: PasteRange[] = [];
  let free = 0;
  for (const range of ranges as unknown[]) {
    if (!isRecord(range)) return null;
    const { start, end, whole } = range;
    if (typeof start !== "number" || !Number.isInteger(start)) return null;
    if (typeof end !== "number" || !Number.isInteger(end)) return null;
    if (typeof whole !== "boolean") return null;
    if (start < free || end <= start || end > text.length) return null;
    if (cutsSurrogatePair(text, start) || cutsSurrogatePair(text, end)) {
      return null;
    }
    checked.push({ start, end, whole });
    free = end;
  }
  return { answer, ranges: checked };
}

/** Hashes the UTF-8 bytes of a text, to lower-case hex. It is handed in as a
 *  function and never as a ready hash, so that it is always the text at hand
 *  that is hashed. */
export type Sha256Hex = (text: string) => string;

/**
 * The claim in `value` when it is well formed and holds for a text of this length
 * and these letters' edges, else null (which is "not known"). A claim has no hash,
 * so its words are not compared: it has to come with its text. It never throws on
 * a value from JSON, and what it returns shares nothing with `value` and carries
 * no field this version does not know.
 */
export function parsePasteNoteClaim(
  value: unknown,
  text: string
): PasteNoteClaim | null {
  if (!isRecord(value) || value.v !== 1 || "sha256" in value) return null;
  const checked = checkedAnswer(value, text);
  return checked && { v: 1, len: text.length, ...checked };
}

/**
 * The claim over `rawText` as a claim over `rawText.trim()`, which is what a
 * send carries: the ranges move by what goes in front, are cut at the ends, and
 * one that held white space alone is gone, so the answer is said again. `whole`
 * stays, because it speaks of no white space. Null when the claim did not hold
 * for `rawText`, so that a lost range never turns into "nothing was pasted".
 */
export function trimPasteNoteClaim(
  claim: PasteNoteClaim,
  rawText: string
): PasteNoteClaim | null {
  const held = parsePasteNoteClaim(claim, rawText);
  if (!held) return null;
  const len = rawText.trim().length;
  const front = rawText.length - rawText.trimStart().length;
  const ranges = held.ranges
    .map(range => ({
      start: Math.max(range.start - front, 0),
      end: Math.min(range.end - front, len),
      whole: range.whole,
    }))
    .filter(range => range.end > range.start);
  return { v: 1, len, answer: ranges.length > 0 ? "pasted" : "none", ranges };
}

/** The note to store for what a sender claims about `text`, or null when the
 *  claim does not hold for it ({@link parsePasteNoteClaim}). */
export function storedPasteNote(
  claim: unknown,
  text: string,
  sha256Hex: Sha256Hex
): PasteNote | null {
  const held = parsePasteNoteClaim(claim, text);
  if (!held) return null;
  const { answer, ranges } = held;
  const sha256 = sha256Hex(text);
  return { v: 1, unit: "utf16", len: text.length, sha256, answer, ranges };
}

/** Whether the note was made for exactly this text. */
export function pasteNoteFits(
  note: Pick<PasteNote, "len" | "sha256">,
  text: string,
  sha256Hex: Sha256Hex
): boolean {
  return note.len === text.length && note.sha256 === sha256Hex(text);
}

/**
 * What a stored message says about its pasted parts. `content` is the message's
 * whole content as the hub's reads give it. Nothing in it makes this throw, and
 * everything it does not know is "unknown".
 *
 * Text and note have to come from the SAME message, by its `id`: the same words
 * can arrive a second time on another way.
 */
export function readPasteNote(
  content: unknown,
  sha256Hex: Sha256Hex
): PasteReading {
  if (!isRecord(content) || content.role !== "user") return "unknown";
  const { content: body, meta } = content;
  if (!isRecord(body) || body.type !== "text") return "unknown";
  const { text } = body;
  if (typeof text !== "string" || !isRecord(meta)) return "unknown";
  const note = meta[PASTE_NOTE_META_KEY];
  if (!isRecord(note) || note.v !== 1 || note.unit !== "utf16") {
    return "unknown";
  }
  const { len, sha256 } = note;
  if (typeof len !== "number" || typeof sha256 !== "string") return "unknown";
  if (!/^[0-9a-f]{64}$/.test(sha256)) return "unknown";
  const checked = checkedAnswer(note, text);
  if (!checked) return "unknown";
  if (!pasteNoteFits({ len, sha256 }, text, sha256Hex)) return "unknown";
  if (checked.answer === "none") return "none";
  // Ranges never overlap, so one that covers the text is the only one.
  const [first] = checked.ranges;
  return first?.start === 0 && first.end === text.length && first.whole
    ? "whole"
    : "part";
}
