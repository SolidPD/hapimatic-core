// SPDX-License-Identifier: AGPL-3.0-only
import type { NotesContent } from "@hapi/protocol";
import { getStorageKey } from "@/lib/storage-keys";

/**
 * #3636: the words of a person that the hub does not hold, kept on this device
 * until he adds or discards them, or until the stored notes hold every line.
 *
 * One localStorage key per entry, so that two tabs never write over each other.
 * 🔴 An entry NEVER goes by age, and never because its session is missing from a
 * list (#6253's rule: absence is no proof that a session is gone). So this store
 * has no part in `pruneOrphanedSessions`; only the hub's `session-removed` event
 * drops a session's entries (`useSSE.ts`).
 */
export type KeptNotes = {
  id: string;
  /** All that stood in the field: text and files. */
  content: NotesContent;
  /** The version of the stored notes it was typed on (`notesStamp`). */
  stamp: string;
  /** The hub's count of their changes there (#7742); older drafts have none. */
  rev?: number;
  at: number;
  /** It once met another version, or found no room: it waits for the person. */
  isHeld?: boolean;
};

const prefixOf = (sessionId: string): string =>
  `${getStorageKey("hapi:notesKept:v1")}:${sessionId}:`;

export function newKeptId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** False when the device does not take it: then only the open page holds it. */
export function keepNotes(sessionId: string, entry: KeptNotes): boolean {
  try {
    localStorage.setItem(prefixOf(sessionId) + entry.id, JSON.stringify(entry));
    return true;
  } catch (e) {
    console.error("Failed to keep unsaved session notes:", e);
    return false;
  }
}

function isKept(value: unknown): value is KeptNotes {
  const entry = value as Partial<KeptNotes> | null;
  return (
    typeof entry?.id === "string" &&
    typeof entry.stamp === "string" &&
    typeof entry.content?.text === "string" &&
    Array.isArray(entry.content.attachments)
  );
}

/** A session's entries, the oldest first. What cannot be read stays untouched. */
export function readKeptNotes(sessionId: string): KeptNotes[] {
  const entries: KeptNotes[] = [];
  try {
    const prefix = prefixOf(sessionId);
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      try {
        const entry: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
        if (isKept(entry)) entries.push(entry);
      } catch {
        // Not ours to judge.
      }
    }
  } catch {
    // No storage in this browser.
  }
  return entries.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

/** One entry, or all of a session that the hub says is removed. */
export function dropKeptNotes(sessionId: string, id?: string): void {
  try {
    const prefix = prefixOf(sessionId);
    if (id !== undefined) return localStorage.removeItem(prefix + id);
    for (const key of Object.keys(localStorage))
      if (key.startsWith(prefix)) localStorage.removeItem(key);
  } catch {
    // No storage in this browser.
  }
}

const isWordChar = (c: string | undefined): boolean =>
  c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** The line stands in the text, not only as a part of a longer word. */
function holdsLine(text: string, line: string): boolean {
  for (let i = text.indexOf(line); i >= 0; i = text.indexOf(line, i + 1)) {
    const after = i + line.length;
    if (!(isWordChar(text[i - 1]) && isWordChar(line[0])))
      if (!(isWordChar(text[after]) && isWordChar(line.at(-1)))) return true;
  }
  return false;
}

/**
 * Nothing of `part` goes missing when `whole` stands in its place: neither a
 * file nor a line, and the lines stand in the order they have there.
 *
 * The one rule for two devices that write (#3636): whole lines are compared,
 * never parts of them, because "call Ann" is not kept by "call Anna", nor "milk"
 * by "milk for the office". What the other device has moved, indented or set
 * apart by an empty line is its text as well. Only blanks at a line's end, which
 * nobody sees, do not count.
 */
export function holds(whole: NotesContent, part: NotesContent): boolean {
  const lines = whole.text.split("\n").map(line => line.trimEnd());
  const text = part.text.replace(/^\s*\n/, "").trimEnd();
  let next = 0;
  const hasLine = (line: string): boolean => {
    next = lines.indexOf(line.trimEnd(), next) + 1;
    return next > 0;
  };
  return (
    (!text || text.split("\n").every(hasLine)) &&
    part.attachments.every(a => whole.attachments.some(b => b.id === a.id))
  );
}

/**
 * The lines and files of `words` that `notes` lack, in their order: for the box.
 * Whole lines, as in `holds`; one that stands twice counts twice. Where a line
 * stands and the blanks around it do not count, for its words are there.
 */
export function missingFrom(
  notes: NotesContent,
  words: NotesContent
): NotesContent {
  const there = new Map<string, number>();
  for (const line of notes.text.split("\n"))
    there.set(line.trim(), (there.get(line.trim()) ?? 0) + 1);
  return {
    text: words.text
      .split("\n")
      .filter(line => {
        const left = there.get(line.trim()) ?? 0;
        there.set(line.trim(), left - 1);
        return line.trim() && left <= 0;
      })
      .join("\n"),
    attachments: words.attachments.filter(
      a => !notes.attachments.some(b => b.id === a.id)
    ),
  };
}

/**
 * The words only go on from these notes: nothing was taken out, though a line may
 * have grown longer. To be asked only where the writer of `words` had the notes
 * before him; of two texts that did not know each other, ask `missingFrom`.
 */
export function goesOnFrom(notes: NotesContent, words: NotesContent): boolean {
  return (
    notes.text
      .split("\n")
      .every(line => !line.trim() || holdsLine(words.text, line.trim())) &&
    notes.attachments.every(a => words.attachments.some(b => b.id === a.id))
  );
}

export function isEmptyNotes({ text, attachments }: NotesContent): boolean {
  return !text.trim() && attachments.length === 0;
}
