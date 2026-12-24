// SPDX-License-Identifier: AGPL-3.0-only
import { onlineManager } from "@tanstack/react-query";
import {
  MAX_NOTES_ATTACHMENTS,
  MAX_NOTES_SEEN,
  MAX_NOTES_TEXT_LENGTH,
  notesStamp,
  parseNotes,
  serializeNotes,
  type NotesContent,
} from "@hapi/protocol";
import {
  dropKeptNotes,
  goesOnFrom,
  holds,
  isEmptyNotes,
  keepNotes,
  missingFrom,
  newKeptId,
  readKeptNotes,
  type KeptNotes,
} from "@/lib/notesKept";

/**
 * #3636: the notes of ONE session, held once for the whole page.
 *
 * The rule, in the order of the issue's Decisions:
 * 1. One keeper. Every notes field of the session shows what is here and hands
 *    its edits over; the keeper lives on while something is owed, field or not.
 * 2. Only a person makes a save: `edit`. Opening, closing, showing, hiding and
 *    taking a hub value over make nothing to send.
 * 3. One text on its way, the newest last. While a save is unanswered the next
 *    one waits. A page hide sends the newest at once beside it.
 * 4. Owed until it is certain: when the hub may hold anything else than the
 *    newest text, it goes out again (a pause, leaving the field, a page hide,
 *    the reconnect, the next opening). A save that failed, or the read before
 *    it, is tried again by itself, after pauses that grow, until the hub has
 *    the words. Nothing goes out while the hub cannot be read, except when the
 *    page is put away or its caches do not know the session.
 * 5. Text and files are one state (`NotesContent`), never compared or sent apart.
 * 6. Which text is newer is read from the HUB's own mark, the session's `seq`,
 *    never from the order in which things arrive or from a memory of texts. An
 *    owed text goes out after a read that shows nothing newer than what it was
 *    typed on top of. Is something newer there, both are kept: the hub's text in
 *    the field, the person's words below it (while the person types: in it).
 * 7. Every save names what this page has seen (`seen`): the version the words
 *    were typed on and its own saves since. The hub refuses a save that would
 *    remove anything else; a read behind the refusal settles it as in 6.
 *    What stands in the field changes only between two input compositions.
 * 8. What is owed is on the device (`notesKept.ts`) from the moment the page
 *    may lose it: held back, not saved, the field closed, the page hidden.
 * 9. Words that once met another version, a deletion or a Clear of another
 *    device never go out and never fill in by themselves: they wait, in the
 *    field while the person is in it, then in the box, until he acts. Words
 *    the other device took out on purpose are gone; they come back nowhere.
 *    That the notes read as they did does not say that nobody touched them: the
 *    hub counts their changes (`rev`), and that count never comes back (#7742).
 */

/** Autosave debounce window (ms). */
export const DEBOUNCE_MS = 500;
/**
 * The first pause after a save that failed, or the read before it. Each further
 * one is twice as long.
 */
const RETRY_MS = 3_000;
const LONGEST_PAUSE = 300_000;

/**
 * The notes as the hub had them, with the session's `seq` where it is known and
 * the stamp of the string as it is STORED: notes in the old plain form have
 * another stamp than the same words in the form the page writes.
 */
export type HubCopy = {
  content: NotesContent;
  mark?: number;
  stamp?: string;
  /** How often the hub's notes have changed; an older node does not tell. */
  rev?: number;
};

/** How the texts reach the hub, and the hub the page. From the newest field. */
export type NotesTransport = {
  /** The optimistic mutation. */
  save: (content: NotesContent, seen?: string[]) => Promise<void>;
  /** A direct call, for a page that goes away. */
  copy: (
    content: NotesContent,
    opts?: { keepalive?: true; seen?: string[] }
  ) => Promise<void>;
  /** Asks the hub now. Null: it told nothing about the notes. */
  read: () => Promise<HubCopy | null>;
  /** What stands in the page's caches, without asking. */
  copies?: () => HubCopy[];
};

export type NotesView = {
  now: NotesContent;
  /** Grows when a hub value was taken over, files included. */
  taken: number;
  isSaving: boolean;
  error: string | null;
  kept: KeptWords[];
};

type Key = string | null;
/** A text that has left the page and is not answered yet. */
type Flight = { key: Key; outlivesPage: boolean; left: number };

const FAILED = "Failed to save notes";
/** S1: a newer text stands in the field, the person's words in the box. */
export const NOTES_CHANGED_KEPT =
  "These notes were changed somewhere else. The newer text is shown above, and the words you had not saved are kept here.";
/** S2: a refused removal; there are no words to keep. */
export const NOTES_CHANGED =
  "These notes were changed somewhere else, so nothing was removed. The newer text is shown above.";
/**
 * S3: the hub refuses although nobody else wrote, the words never left, or it
 * cannot be told whether the notes have moved.
 */
export const NOTES_NOT_SAVED = "Not saved. Your words are kept on this device.";
/** After "Add them to the notes", for what the notes had no room for. */
export const NOTES_FULL = "The notes are full. These words are kept here.";

/** Words of a person that are not in the notes: one box below the field. */
export type KeptWords = {
  id: string;
  sentence: string;
  /** Only the lines and files that the notes lack. */
  content: NotesContent;
  add: () => void;
  discard: () => void;
};
/** A save the page has given up can still be stored for this long (ms). */
const MAY_STILL_LAND = 60_000;
/** The hub said that it stored the text; no read has shown it yet. */
const ANSWERED = -1;
/**
 * A read that misses a stored text this soon after its save has left (ms) may
 * mean two saves in one moment, on a hub that does not refuse the second one.
 */
const SAME_MOMENT = 10_000;

/** `whole` has every letter of `part` in one piece: `part` may have grown to it. */
function mayHaveGrown(part: NotesContent, whole: NotesContent): boolean {
  return (
    whole.text.includes(part.text.trim()) &&
    part.attachments.every(a => whole.attachments.some(b => b.id === a.id))
  );
}

export class NotesKeeper {
  private now: NotesContent = { text: "", attachments: [] };
  private nowKey: Key = null;
  /** The hub's text that `now` was typed on top of, and its stamp there. */
  private base: Key = null;
  private baseStamp: string | undefined;
  private baseRev: number | undefined;
  /** The count in the newest read, its text, and those that have left since. */
  private readRev: number | undefined;
  private trail: Key[] = [null];
  /** How many changes of ours since then the hub has answered as stored. */
  private heard = 0;
  /** The hub's mark of the newest copy that was read. */
  private mark: number | undefined;
  /** A text of ours left since that read, so its mark is not known. */
  private blind = false;
  /** A person changed the notes, and the hub does not certainly hold them. */
  private owed = false;
  /** The hub may hold another text than `base`: a save of ours was not answered. */
  private unsure = false;
  /** Our words met a change of another device: they go nowhere by themselves. */
  private isGone = false;
  /** When the save left whose text the hub has stored last. */
  private storedLeft = 0;
  /** How many texts have left the page. */
  private sent = 0;
  /** Two texts were under way at once: their answers do not tell which is last. */
  private crossed = false;
  /**
   * Texts of ours the hub may still store (until when), or has stored and no
   * read has shown yet (`ANSWERED`). After that a text is anybody's: another
   * device may well go back to words that stood here before.
   */
  private readonly limbo = new Map<Key, number>();
  private readonly flights = new Set<Flight>();
  private landings: Promise<unknown> = Promise.resolve();
  /** The newer text that waits until the person stops typing. */
  private rival: Key | undefined;
  /** Words of a person that are not in the notes; all are on the device. */
  private kept: KeptNotes[] = [];
  /** Which sentence stands above them; decided once, by the version they met. */
  private readonly sentences = new Map<string, string>();
  /** What is owed, on the device: under this id. */
  private draftId: string | null = null;
  /** What the save named that the hub has refused; the next read settles it. */
  private refused: string[] | null = null;
  private going: Promise<void> | null = null;
  private again = false;
  /** What is owed is to go out now. */
  private asked = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The pause before what is owed is tried again; 0: nothing has failed. */
  private pause = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private transport: NotesTransport | null = null;
  private readonly fields = new Set<object>();
  private readonly editing = new Set<object>();
  /** An input composition runs: another text in the field would break it. */
  private readonly composing = new Set<object>();
  /** A newer text came during a composition; its end asks the hub again. */
  private waits = false;
  private readonly listeners = new Set<() => void>();
  private taken = 0;
  private error: string | null = null;
  private view: NotesView = this.look();

  constructor(private readonly sessionId: string | null = null) {}

  // ── What a field sees ─────────────────────────────────────────────

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getView = (): NotesView => this.view;

  private look(): NotesView {
    const kept = this.kept
      .map(({ id, content }) => ({
        id,
        sentence: this.sentences.get(id) ?? NOTES_NOT_SAVED,
        content: missingFrom(this.now, content),
        add: () => this.addKept(id),
        discard: () => this.discardKept(id),
      }))
      .filter(({ content }) => !isEmptyNotes(content));
    return {
      now: this.now,
      taken: this.taken,
      isSaving: this.owed && (this.going !== null || !onlineManager.isOnline()),
      error: this.error,
      kept,
    };
  }
  private changed(): void {
    if (!this.owed) {
      this.dropDraft();
      this.endRetry();
    }
    this.view = this.look();
    for (const listener of [...this.listeners]) listener();
  }

  // ── On the device ─────────────────────────────────────────────────

  private dropDraft(): void {
    if (this.draftId && this.sessionId)
      dropKeptNotes(this.sessionId, this.draftId);
    this.draftId = null;
  }
  /** From here on the page may go away. An emptied text is not kept. */
  private keepDraft(
    content = this.now,
    isHeld = this.isGone || this.rival !== undefined
  ): KeptNotes | null {
    if (!this.sessionId || !this.owed) return null;
    if (isEmptyNotes(content)) {
      this.dropDraft();
      return null;
    }
    const entry: KeptNotes = {
      id: (this.draftId ??= newKeptId()),
      content,
      stamp: this.baseStamp ?? notesStamp(this.base),
      rev: this.baseRev,
      at: Date.now(),
      isHeld,
    };
    keepNotes(this.sessionId, entry);
    return entry;
  }

  /**
   * The hub's notes are known. Kept words that stand there are done. Words that
   * nobody contradicted go back into the field and out: the notes are still what
   * they were typed on, by their text and by the hub's count of their changes,
   * and every line of them is in the words. All others stay
   * below the field, for good: the mark is on the device, so notes that go back
   * to that version, or that somebody clears, are not filled out of the box.
   * Only a read of the hub itself fills words in: a copy may be older (#7742).
   */
  private sortKept(isRead: boolean): void {
    if (!this.sessionId || this.kept.length === 0) return;
    const stored = parseNotes(this.base);
    this.kept = this.kept.filter(({ id, content }) => {
      if (!isEmptyNotes(missingFrom(stored, content))) return true;
      dropKeptNotes(this.sessionId!, id);
      return false;
    });
    if (this.baseStamp === undefined) return; // Not known which version it is.
    this.kept = this.kept.map(entry => {
      const { stamp, rev } = entry;
      if (stamp === this.baseStamp && !this.hasMoved(rev)) return entry;
      if (!this.sentences.has(entry.id))
        this.sentences.set(entry.id, NOTES_CHANGED_KEPT);
      if (entry.isHeld) return entry;
      const held = { ...entry, isHeld: true };
      keepNotes(this.sessionId!, held);
      return held;
    });
    if (!isRead || this.owed || this.isTyping) return;
    const back = this.kept.find(
      ({ isHeld, rev, content }) =>
        !isHeld &&
        rev !== undefined &&
        this.baseRev !== undefined &&
        goesOnFrom(stored, content)
    );
    if (!back) return;
    this.kept = this.kept.filter(entry => entry !== back);
    this.draftId = back.id;
    this.now = back.content;
    this.nowKey = serializeNotes(this.now);
    this.owed = this.asked = true;
    this.taken += 1;
  }

  /** The notes have changed between these two counts, whatever they read now. */
  private hasMoved(rev: number | undefined): boolean {
    return rev !== undefined && (this.baseRev ?? rev) > rev;
  }

  /**
   * While a save of ours has no certain answer: the notes have changed more often
   * since the last read than our saves up to this text can have changed them, so
   * somebody wrote after one of those. What the notes lack of our words he may
   * have taken out on purpose (#7742). Here each
   * of our saves counts as arrived. One that never did hides a change: with an
   * answer lost behind it, a line taken out can come back (S15 of #3636).
   */
  private isUndone(key: Key, rev: number | undefined): boolean {
    if (rev === undefined || this.readRev === undefined) return false;
    const mayLand = [...this.limbo.values()].some(until => until > Date.now());
    if (key === this.nowKey || !(this.unsure || mayLand)) return false;
    const own = Math.max(0, this.trail.lastIndexOf(key));
    return rev - this.readRev > (own || (key === this.base ? 0 : 1));
  }

  /** As many whole lines as the notes have room for, and the lines left over. */
  private fill(text: string): { next: string; left: string } {
    const lines = text.split("\n").filter(Boolean);
    let next = this.now.text;
    while (lines.length > 0) {
      const longer = next ? `${next}\n${lines[0]}` : lines[0];
      if (longer.length > MAX_NOTES_TEXT_LENGTH) break;
      next = longer;
      lines.shift();
    }
    return { next, left: lines.join("\n") };
  }

  /** Words for which the notes have no room: what fits goes in. */
  addWords(words: string): void {
    const { next, left } = this.fill(words);
    this.edit({ ...this.now, text: next });
    if (!left) return;
    const entry: KeptNotes = {
      id: newKeptId(),
      content: { text: left, attachments: [] },
      stamp: this.baseStamp ?? notesStamp(this.base),
      rev: this.baseRev,
      at: Date.now(),
      isHeld: true,
    };
    if (this.sessionId) keepNotes(this.sessionId, entry);
    this.kept = [...this.kept, entry];
    this.sentences.set(entry.id, NOTES_FULL);
    this.changed();
  }

  /** "Add them to the notes": what fits goes in, the rest stays in the box. */
  private addKept(id: string): void {
    const entry = this.kept.find(e => e.id === id);
    if (!entry) return;
    const { text, attachments } = missingFrom(this.now, entry.content);
    const { next, left: over } = this.fill(text);
    const room = MAX_NOTES_ATTACHMENTS - this.now.attachments.length;
    const files = attachments.slice(0, Math.max(0, room));
    const rest = {
      text: over,
      attachments: attachments.slice(files.length),
    };
    this.edit({
      text: next,
      attachments: [...this.now.attachments, ...files],
    });
    // On the device under the new text first, then no longer in the box.
    this.keepDraft();
    if (isEmptyNotes(rest)) return this.discardKept(id);
    const left = { ...entry, content: rest, isHeld: true };
    if (this.sessionId) keepNotes(this.sessionId, left);
    this.kept = this.kept.map(e => (e === entry ? left : e));
    this.sentences.set(id, NOTES_FULL);
    this.taken += 1;
    this.changed();
  }
  private discardKept(id: string): void {
    if (this.sessionId) dropKeptNotes(this.sessionId, id);
    this.kept = this.kept.filter(e => e.id !== id);
    this.taken += 1; // The field lists its files anew.
    this.changed();
  }

  // ── Fields come and go ────────────────────────────────────────────

  /** Nobody shows it and nothing is owed: the next opening starts afresh. */
  private get resting(): boolean {
    return (
      this.fields.size === 0 &&
      this.flights.size === 0 &&
      this.going === null &&
      !this.owed
    );
  }
  /** Before the first field is drawn, so that it is drawn with its text. */
  prepare(copy: HubCopy): void {
    if (!this.resting || this.blind) return;
    if (this.isOurs(serializeNotes(copy.content)) || this.isOld(copy.mark))
      return;
    this.start(copy);
  }
  /** The hub holds this version, and nothing of ours has left since. */
  private stands({ content, mark, stamp, rev }: HubCopy): void {
    this.base = serializeNotes(content);
    this.baseStamp = stamp;
    this.baseRev = this.readRev = rev;
    this.mark = mark;
    this.trail = [this.base];
    this.heard = 0;
  }
  private start(copy: HubCopy): void {
    this.stands(copy);
    this.now = copy.content;
    this.nowKey = this.base;
    this.owed = this.unsure = this.isGone = false;
    this.rival = undefined;
    this.error = null;
    this.taken += 1;
    this.stopTimer();
    this.view = this.look();
  }

  use(transport: NotesTransport): void {
    this.transport = transport;
  }

  open(field: object, copy: HubCopy): void {
    const first = this.fields.size === 0;
    this.fields.add(field);
    if (first) {
      this.listen();
      if (this.sessionId)
        this.kept = readKeptNotes(this.sessionId).filter(
          ({ id }) => id !== this.draftId
        );
      if (this.kept.length > 0) this.changed();
    }
    this.take(copy);
    if (!first || !onlineManager.isOnline()) return;
    // The read comes first; it also gives a list's text its mark.
    const isKnown = !this.owed && !this.blind && this.mark !== undefined;
    if (!isKnown || this.kept.length > 0) void this.go();
  }

  close(field: object): void {
    this.fields.delete(field);
    this.setEditing(field, false);
    if (this.fields.size > 0) return;
    this.keepDraft();
    if (this.owed && this.isBare && this.flights.size === 0) {
      if (onlineManager.isOnline()) this.sendCopy();
    } else {
      void this.ask();
    }
    this.rest();
  }

  setEditing(field: object, isEditing: boolean): void {
    if (isEditing) this.editing.add(field);
    else {
      this.editing.delete(field);
      this.composing.delete(field);
    }
    this.settle();
  }
  setComposing(field: object, isComposing: boolean): void {
    if (isComposing) this.composing.add(field);
    else this.composing.delete(field);
    this.settle();
  }
  private get isTyping(): boolean {
    return this.editing.size > 0 || this.composing.size > 0;
  }
  /** What had to wait for the person is settled by a read. */
  private settle(): void {
    if (this.composing.size > 0) return;
    const hasRival = this.rival !== undefined && this.editing.size === 0;
    if (this.waits || hasRival) void this.go();
  }

  // ── A person changes something ────────────────────────────────────

  edit(content: NotesContent): void {
    this.now = content;
    this.nowKey = serializeNotes(content);
    this.owed = this.unsure || this.isGone || this.nowKey !== this.base;
    this.stopTimer();
    if (this.rival === undefined) this.error = null;
    if (this.owed) this.askIn(DEBOUNCE_MS);
    // An older draft would bring back what he takes out now.
    if (this.draftId) this.keepDraft();
    this.changed();
  }

  // ── The hub says something ────────────────────────────────────────

  /** A field whose session no cache of the page knows: nothing to ask about. */
  private get isBare(): boolean {
    return this.transport !== null && !this.transport.copies?.().length;
  }
  /**
   * One of our own that the hub has stored, or may still store; or may have
   * stored long ago, while no read has settled a save without an answer.
   */
  private isOurs(key: Key): boolean {
    const until = this.limbo.get(key);
    if (until === undefined) return false;
    return until === ANSWERED || this.unsure || until > Date.now();
  }
  private isOld(mark: number | undefined): boolean {
    return mark !== undefined && this.mark !== undefined && mark <= this.mark;
  }
  /** What the words were typed on, the words, or one the hub may still store. */
  private isKnown(key: Key): boolean {
    return key === this.base || key === this.nowKey || this.isOurs(key);
  }

  /**
   * A copy came by itself: a refetch, a live event, a list. With a newer mark it
   * is taken over; whatever is in doubt is settled by a read that begins now.
   */
  take(copy: HubCopy): void {
    // Under way or typed a moment ago: the read that follows tells.
    if (this.flights.size > 0 || this.timer) return;
    if (this.going && this.owed) return;
    const { content, mark } = copy;
    const key = serializeNotes(content);
    if (this.isOld(mark) || key === this.rival) return;
    if (key === this.nowKey) {
      if (!this.owed && !this.blind && mark !== undefined) this.stands(copy);
      return;
    }
    const hasMark = mark !== undefined || this.mark === undefined;
    if (this.owed || this.blind || !hasMark || this.isOurs(key)) {
      const mayBeOurs = this.owed && this.isKnown(key);
      if (!mayBeOurs && onlineManager.isOnline()) void this.go();
      return;
    }
    if (mark === undefined && this.editing.size > 0) return;
    if (this.composing.size > 0) {
      this.waits = true;
      return;
    }
    this.start(copy);
    this.sortKept(false);
    this.changed();
    if (this.kept.some(({ isHeld }) => !isHeld) && onlineManager.isOnline())
      void this.go();
  }

  /** Something of what the words were typed on is not there any more. */
  private takesAway(content: NotesContent): boolean {
    return isEmptyNotes(content) || !holds(content, parseNotes(this.base));
  }

  /** What stands in the caches and may be newer than what the page has read. */
  private news(): Key[] {
    const copies = this.transport?.copies?.() ?? [];
    return copies
      .filter(({ content, mark }) => {
        const key = serializeNotes(content);
        if (this.isOld(mark) || this.isKnown(key)) return false;
        if (key === null) return true;
        // A list's row has no mark: it may well be an older text of this page.
        // Should it be another device's, then the hub refuses what goes out.
        if (mark === undefined) return !mayHaveGrown(content, this.now);
        return !holds(this.now, content) || this.takesAway(content);
      })
      .map(({ content }) => serializeNotes(content));
  }

  /** The hub's answer to a read that began when nothing of ours was under way. */
  private judge(copy: HubCopy | null): void {
    this.blind = false;
    const { refused } = this;
    this.refused = null;
    if (!copy) {
      // Nothing says why it was refused: at once it would only be so again.
      if (refused) {
        this.asked = false;
        this.hasFailed();
      }
      return;
    }
    this.waits = false;
    const { content, stamp, rev } = copy;
    const key = serializeNotes(content);
    // The hub had stored this very text, last of all, and shows another one.
    const isUnread = this.limbo.get(this.nowKey) === ANSWERED;
    const isReplaced =
      !this.crossed &&
      key !== this.nowKey &&
      (isUnread || (!this.owed && this.nowKey === this.base));
    const mayBeLate = this.isOurs(key);
    const isOurs = !isReplaced && mayBeLate;
    const isUndone = this.owed && this.isUndone(key, rev);
    // Did the other device see it first? Words that are gone while nothing new
    // stands there were taken out on purpose: that is no loss of this page. The
    // same goes for a text rewritten later on. In the same moment, or when a
    // lost save of ours may have landed late, it is not certain: owed again.
    const isGone =
      isReplaced &&
      !isEmptyNotes(missingFrom(content, this.now)) &&
      (mayBeLate ||
        (isUnread &&
          Date.now() - this.storedLeft < SAME_MOMENT &&
          !isEmptyNotes(missingFrom(this.now, content))));
    for (const [k, until] of this.limbo)
      // `ANSWERED` too; and what a read has shown has landed, once and for all.
      if (until < Date.now() || k === key) this.limbo.delete(k);
    this.crossed = this.unsure = false;
    this.isGone ||= isGone || isUndone;
    this.owed ||= this.isGone;
    // Rule 9: from here on these words go nowhere by themselves.
    const hasMet = this.owed && (this.isGone || this.rival !== undefined);
    this.rival = undefined;
    if (key === this.nowKey || (!hasMet && (key === this.base || isOurs))) {
      this.isGone = false;
      this.stands(copy);
      // An older text of ours was stored last: the newest goes out again.
      if (isOurs) this.asked = true;
      this.owed = key !== this.nowKey && (this.owed || isOurs);
      if (!this.owed) this.error = null;
      else if (stamp !== undefined && refused?.includes(stamp)) {
        // Refused although the save named this very version. No hub of this
        // release does that; the same answer would come for ever.
        this.asked = false;
        this.endRetry();
        this.error = NOTES_NOT_SAVED;
      }
      return;
    }
    // Written elsewhere, and newer than what the words were typed on.
    if (!this.owed) {
      if (this.composing.size > 0) this.waits = true;
      else this.start(copy);
      return;
    }
    if (!hasMet && !this.takesAway(content) && holds(this.now, content)) {
      this.stands(copy);
      return;
    }
    if (this.isTyping) {
      this.rival = key;
      this.error = FAILED;
      this.keepDraft();
      return;
    }
    const { text, attachments } = this.now;
    // Files the person attached go on top of the newer notes: nothing is lost.
    // Not those that somebody may have taken out: they wait with the words.
    const before = [
      ...parseNotes(this.base).attachments,
      ...content.attachments,
    ];
    const room = MAX_NOTES_ATTACHMENTS - content.attachments.length;
    const files = attachments.filter(a => !before.some(b => b.id === a.id));
    const added = this.isGone ? [] : files.slice(0, Math.max(0, room));
    const words = { text, attachments: files.slice(added.length) };
    if (isEmptyNotes(missingFrom(content, words))) {
      this.dropDraft();
      this.start(copy);
      if (added.length === 0) this.error = NOTES_CHANGED;
    } else {
      const entry = this.keepDraft(words, true);
      this.draftId = null;
      this.start(copy);
      if (entry) {
        this.sentences.set(entry.id, NOTES_CHANGED_KEPT);
        this.kept = [...this.kept, entry];
      }
    }
    if (added.length === 0) return;
    this.now = { ...content, attachments: [...content.attachments, ...added] };
    this.nowKey = serializeNotes(this.now);
    this.owed = this.asked = true;
  }

  // ── Sending ───────────────────────────────────────────────────────

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private askIn(ms: number): void {
    this.stopTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.ask();
    }, ms);
  }

  private endRetry(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.pause = 0;
  }
  private hasFailed(): void {
    this.pause = Math.min(this.pause * 2 || RETRY_MS, LONGEST_PAUSE);
  }
  /**
   * What a save that failed, or the read before it, has left owed goes out again
   * by itself, until the hub has it. Words that met another version wait instead.
   */
  private tryLater(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (!this.pause || !this.owed || this.rival !== undefined) return;
    this.retry = setTimeout(() => void this.ask(), this.pause);
  }

  /** Save the newest text now, or as soon as the one under way is answered. */
  ask(): Promise<void> {
    this.stopTimer();
    if (!this.owed) return Promise.resolve();
    if (onlineManager.isOnline()) return this.go();
    this.keepDraft(); // It waits for the network, the page may not.
    return Promise.resolve();
  }

  /** Read, and send what is owed; one at a time. */
  private go(): Promise<void> {
    if (!this.transport) return Promise.resolve();
    this.again = true;
    if (this.owed) this.asked = true;
    if (!this.going) {
      this.going = this.run().finally(() => {
        this.going = null;
        this.changed();
        this.tryLater();
        this.rest();
      });
      if (this.owed) this.changed();
    }
    return this.going;
  }

  private async run(): Promise<void> {
    while (this.again) {
      this.again = false;
      if (!(await this.readHub())) {
        // What is owed is tried again by itself, after pauses that grow, as after
        // a save that failed. With nothing owed, a read that fails stays alone.
        if (this.owed) this.hasFailed();
        return;
      }
      if (!this.owed || !this.asked) continue;
      if (this.rival !== undefined || this.timer) continue;
      // The library would keep it, and send this text over a newer one later.
      if (!onlineManager.isOnline()) return;
      const { save } = this.transport!;
      const end = await this.send((content, seen) =>
        seen ? save(content, seen) : save(content)
      );
      if (end !== "failed") {
        // Stored: for its mark, and for what was typed meanwhile. Refused: for
        // what stands there instead.
        this.again = this.asked = true;
      } else {
        // It may have been stored all the same.
        await this.readHub();
      }
    }
  }

  /** A mark that did not rise since a save was stored: the state before it. */
  private isStale(mark: number | undefined): boolean {
    return this.isOld(mark) && [...this.limbo.values()].includes(ANSWERED);
  }

  /** False when the hub cannot be read: then nothing goes out either. */
  private async readHub(): Promise<boolean> {
    for (;;) {
      while (this.flights.size > 0) await this.landings;
      const before = this.news();
      const { mark: had, sent } = this;
      let copy: HubCopy | null = null;
      let isRead = true;
      try {
        copy = await this.transport!.read();
        // A copy without its mark, where there was one: the node is away.
        isRead = !copy || copy.mark !== undefined || this.mark === undefined;
      } catch (e) {
        isRead = this.isBare;
        if (!isRead) console.error("Failed to read session notes:", e);
      }
      // A page hide sent one beside it, or a newer copy was taken meanwhile.
      if (this.sent !== sent || this.mark !== had) continue;
      if (copy && this.isStale(copy.mark)) isRead = false;
      if (isRead) {
        this.judge(copy);
        if (copy) this.sortKept(true);
      } else if (this.owed) {
        this.error = FAILED;
        this.keepDraft();
      }
      this.changed();
      // Something newer than this answer reached the page while it was coming.
      if (isRead && this.owed && this.news().some(k => !before.includes(k)))
        continue;
      return isRead;
    }
  }

  private sendCopy(opts?: { keepalive: true }): void {
    this.stopTimer();
    const { copy } = this.transport!;
    const direct = (content: NotesContent, seen?: string[]) =>
      opts || seen ? copy(content, { ...opts, seen }) : copy(content);
    void this.send(direct, Boolean(opts)).then(end => {
      // A copy that failed may have been stored all the same: look, once.
      const mayLook = onlineManager.isOnline() && !this.isBare;
      if (end !== "failed" || mayLook) void this.go();
      else this.tryLater();
    });
  }

  /** Undefined: no copy of the hub was read, so there is no version to name. */
  private get seen(): string[] | undefined {
    if (this.baseStamp === undefined) return undefined;
    const own = [...this.limbo.keys()].slice(1 - MAX_NOTES_SEEN);
    return [...new Set([this.baseStamp, ...own.map(notesStamp)])];
  }

  private async send(
    how: (content: NotesContent, seen?: string[]) => Promise<void>,
    outlivesPage = false
  ): Promise<"stored" | "refused" | "failed"> {
    // Fixed now: a save that waits must not borrow what is read later.
    const { seen } = this;
    const left = Date.now();
    const flight: Flight = { key: this.nowKey, outlivesPage, left };
    this.sent += 1;
    // The same text beside itself, as at a page hide, leaves nothing open.
    if ([...this.flights].some(({ key }) => key !== flight.key))
      this.crossed = true;
    this.flights.add(flight);
    if (this.trail.at(-1) !== flight.key) this.trail.push(flight.key);
    this.limbo.delete(flight.key); // The newest last.
    this.limbo.set(flight.key, Infinity);
    this.unsure = this.blind = true;
    this.asked = false;
    let end: "stored" | "refused" | "failed" = "stored";
    const answer = how(this.now, seen).catch((e: { status?: number }) => {
      // An older hub drops the code, so any 409 of this route is the refusal.
      end = e?.status === 409 ? "refused" : "failed";
      if (end === "failed") console.error("Failed to save session notes:", e);
    });
    this.landings = Promise.all([this.landings, answer]);
    await answer;
    this.flights.delete(flight);
    if (end !== "stored") {
      const isStored = this.limbo.get(flight.key) === ANSWERED;
      if (end === "refused") {
        if (!isStored) this.limbo.delete(flight.key);
        this.refused = seen ?? [];
      } else {
        if (!isStored) this.limbo.set(flight.key, Date.now() + MAY_STILL_LAND);
        this.error = FAILED;
        this.hasFailed();
      }
      this.keepDraft();
    } else {
      this.limbo.set(flight.key, ANSWERED);
      this.storedLeft = left;
      this.endRetry();
      if (!this.crossed) {
        // It replaced what was stored before it. Should one of those stand there
        // again, then somebody went back to it.
        for (const [k, until] of this.limbo)
          if (until === ANSWERED && k !== flight.key) this.limbo.delete(k);
        // The rule (#7742): a save that was heard is proven and counts, and all
        // that may have arrived unheard count together as one at the most. So this
        // is never two too many: a line that is stored and taken out again is two
        // changes, and they would not show above such a count.
        if (flight.key !== this.base) this.heard += 1;
        const most = Math.min(
          this.trail.lastIndexOf(flight.key),
          this.heard + 1
        );
        if (this.readRev !== undefined) this.baseRev = this.readRev + most;
        this.base = flight.key;
        this.baseStamp = notesStamp(flight.key);
        this.unsure = false;
        this.owed = this.nowKey !== this.base;
        this.error = null;
      }
    }
    this.changed();
    this.rest();
    return end;
  }

  /** The saves of the mutation run one after the other, whoever made them. */
  private tail: Promise<unknown> = Promise.resolve();
  inTurn(send: () => Promise<void>): Promise<void> {
    const sent = this.tail.then(send);
    this.tail = sent.catch(() => {});
    return sent;
  }

  // ── The page goes away, and comes back ────────────────────────────

  /**
   * There is no time to ask the hub: what the page has read decides. A cached
   * copy that is news holds the text back, and a read settles it.
   */
  private readonly onHide = (): void => {
    if (!this.owed || !this.transport) return;
    this.keepDraft();
    if (this.rival !== undefined) return;
    const last = [...this.flights].at(-1);
    if (last?.outlivesPage && last.key === this.nowKey) return;
    if (this.news().length > 0) void this.go();
    else this.sendCopy({ keepalive: true });
  };
  private readonly onVisibility = (): void => {
    if (document.visibilityState === "hidden") return this.onHide();
    // Seen again: ask now, for the next hide sends without asking (#7742).
    if (this.unsure && this.owed) void this.ask();
  };
  private stopListening: (() => void) | null = null;

  private listen(): void {
    if (this.stopListening) return;
    window.addEventListener("pagehide", this.onHide);
    document.addEventListener("visibilitychange", this.onVisibility);
    const offline = onlineManager.subscribe(isOnline => {
      if (!isOnline) return this.changed();
      this.pause = 0; // Another line than the one on which it failed.
      this.settle();
      void this.ask();
    });
    this.stopListening = () => {
      window.removeEventListener("pagehide", this.onHide);
      document.removeEventListener("visibilitychange", this.onVisibility);
      offline();
    };
  }
  private rest(): void {
    if (!this.resting) return;
    this.stopListening?.();
    this.stopListening = null;
  }
}
