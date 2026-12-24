// SPDX-License-Identifier: AGPL-3.0-only
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  parseNotes,
  serializeNotes,
  notesStamp,
  MAX_NOTES_TEXT_LENGTH,
  type NotesContent,
  type NotesAttachment,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { NotesKeeper, type HubCopy, type KeptWords } from "@/hooks/notesKeeper";
import { useUpdateSessionNotes } from "@/hooks/mutations/useUpdateSessionNotes";
import { dropKeptNotes, keepNotes, newKeptId } from "@/lib/notesKept";

/**
 * Notes text cap. Re-exported from the #1075 content model so there is a SINGLE
 * definition (it was previously re-declared as a literal in SessionNotes.tsx and
 * imported from there by SessionChat).
 */
export const MAX_NOTES_LENGTH = MAX_NOTES_TEXT_LENGTH;

/** #3636: the limit stops new words; it never cuts notes that are longer. */
export const notesLimit = (notes: string): number =>
  Math.max(MAX_NOTES_LENGTH, notes.length);

export { DEBOUNCE_MS } from "@/hooks/notesKeeper";

/** What a textarea of the notes tells: the person is in it, or composes. */
export type NotesTyping = {
  onFocus: () => void;
  /** Saves, and ends the stay unless he has come back meanwhile. */
  onBlur: () => Promise<void>;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
};

export interface UseSessionNotesAutosave {
  /** Current notes text (the hook owns this state). */
  notes: string;
  /** Set the text (+ notify parent). Takes no more than `notesLimit`. */
  handleChange: (value: string) => void;
  /**
   * Persist a SPECIFIC envelope immediately (cancels any pending debounce).
   * Used by clear / move-to-composer, which save an explicit envelope rather
   * than the current state. An envelope the server already holds sends nothing.
   */
  saveEnvelope: (content: NotesContent) => Promise<void>;
  /** Cancel the debounce and immediately save the CURRENT envelope (blur/close). */
  flush: () => Promise<void>;
  isSaving: boolean;
  error: string | null;
  /** #3636: unsaved words a newer text has held back; one box each. */
  kept: KeptWords[];
  /** #3636: words for which the notes have no room; the rest goes in the box. */
  addWords: (text: string) => void;
  /**
   * #3636: for every textarea in which these notes are written. While the person
   * is in it, his words stay under his hands and a newer text waits.
   */
  typing: NotesTyping;
  /** As `typing.onFocus`, and as leaving without a save. */
  markEditing: () => void;
  endEditing: () => void;
}

/**
 * #3636: a text that is taken over under the cursor leaves the caret at the end.
 * This puts it back where it stood in the words around it.
 */
export function useNotesCaret(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  notes: string
): void {
  // Read before the new text is written. The person's own keys are there by now.
  const field = textareaRef.current;
  const isTaken =
    field !== null &&
    field.value !== notes &&
    field.ownerDocument.activeElement === field;
  const before = isTaken
    ? ([field.value, field.selectionStart, field.selectionEnd] as const)
    : null;
  useLayoutEffect(() => {
    if (!before || !textareaRef.current) return;
    const [old, start, end] = before;
    let head = 0;
    while (head < old.length && old[head] === notes[head]) head++;
    let tail = 0;
    const most = Math.min(old.length, notes.length) - head;
    while (tail < most && old.at(-1 - tail) === notes.at(-1 - tail)) tail++;
    const moved = (at: number) =>
      at <= head
        ? at
        : at >= old.length - tail
          ? at + notes.length - old.length
          : notes.length - tail;
    textareaRef.current.setSelectionRange(moved(start), moved(end));
    // Only for the render that brought another text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes]);
}

/**
 * A move into the notes of a session that no notes field takes (#2766): it goes
 * to the hub at once, and stands on the device until the hub has it (#3636). The
 * next notes field of the session finds it there.
 */
export async function saveWithoutField(
  api: ApiClient,
  {
    id,
    notes,
    notesRev,
  }: { id: string; notes?: string | null; notesRev?: number },
  text: string
): Promise<void> {
  const { attachments } = parseNotes(notes);
  const content: NotesContent = { text, attachments };
  const stamp = notesStamp(notes);
  const entry = { id: newKeptId(), content, stamp, rev: notesRev };
  keepNotes(id, { ...entry, at: Date.now() });
  try {
    await api.updateSessionNotes(id, content, { seen: [entry.stamp] });
    dropKeptNotes(id, entry.id);
  } catch (e) {
    console.error("Failed to save session notes:", e);
  }
}

/**
 * #3636, the rule "one notes field per session". The chat page stays mounted
 * from one session to the next; a notes field that is not built anew takes its
 * text, its waiting save and its files along into the next session.
 *
 * Returns the notes text the page lifts, which is the new session's from its
 * first render on, and the key that builds the field anew for each session.
 */
export function useOneNotesFieldPerSession(
  sessionId: string,
  storedText: string
): {
  notesText: string;
  setNotesText: (text: string) => void;
  notesFieldKey: string;
} {
  const [notesText, setNotesText] = useState(storedText);
  const [notesFor, setNotesFor] = useState(sessionId);
  if (notesFor !== sessionId) {
    // During render, so that no child is drawn with the previous session's text.
    setNotesFor(sessionId);
    setNotesText(storedText);
  }
  return { notesText, setNotesText, notesFieldKey: `notes:${sessionId}` };
}

/**
 * Shared notes autosave machinery (issue #1617, R3): the in-session notes field
 * and the session-list notes window are both this hook over one `NotesKeeper`.
 *
 * #3636: the text, its files, the debounce, the page-hide copy (#7310) and the
 * order of the saves live in the keeper, once per session, so that two fields of
 * one session never hold two texts. This hook only binds a field to it: it shows
 * what the keeper holds, reports what a person changes, passes on what the
 * server says, and opens and closes.
 *
 * 🔴 R9 (envelope preservation): the unit is always a `NotesContent` envelope
 * (`{ text, attachments }`), never `string | null`, so no save path can drop the
 * session's attachments.
 */
export function useSessionNotesAutosave(opts: {
  api: ApiClient | null;
  sessionId: string | null;
  initialNotes?: string;
  /** Persisted attachment baseline (drives the server sync). */
  initialAttachments?: NotesAttachment[];
  /**
   * Live attachment set, read on every render: a change of it is a person's
   * change like a change of the text (#1075), unless it is `initialAttachments`
   * itself, which the list window hands through.
   */
  getAttachments: () => NotesAttachment[];
  /** Lift text changes to a parent (SessionChat's move-to-composer state). */
  onNotesChange?: (text: string) => void;
  /**
   * Fired when the keeper's files are to be shown: at mount and when a server
   * value was taken over. The consumer uses it to hydrate its own attachment
   * store and any derived UI (e.g. expand state).
   */
  onHydrate?: (attachments: NotesAttachment[]) => void;
}): UseSessionNotesAutosave {
  const {
    api,
    sessionId,
    initialNotes = "",
    initialAttachments,
    getAttachments,
    onNotesChange,
    onHydrate,
  } = opts;

  const {
    updateNotes,
    keeper: shared,
    copies,
  } = useUpdateSessionNotes(api, sessionId);
  // Without a session there is nothing to share.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const own = useMemo(() => new NotesKeeper(), [sessionId]);
  const keeper = shared ?? own;

  const stored: NotesContent = {
    text: initialNotes,
    attachments: initialAttachments ?? [],
  };
  // With the hub's mark and stamp, when this very text stands in the caches.
  const storedKey = serializeNotes(stored);
  const copyOfStored = (): HubCopy => ({
    ...copies?.().find(c => serializeNotes(c.content) === storedKey),
    content: stored,
  });
  // Before the first draw, so that a field is never drawn without its text.
  const preparedRef = useRef<NotesKeeper | null>(null);
  if (preparedRef.current !== keeper) {
    preparedRef.current = keeper;
    keeper.prepare(copyOfStored());
  }
  const view = useSyncExternalStore(keeper.subscribe, keeper.getView);
  const [field] = useState(() => ({}));

  // First of the effects, so that the others find a way to send. The last one
  // stays when the field goes: what is owed then still has to go out.
  useEffect(() => {
    if (!api || !sessionId) return;
    keeper.use({
      save: updateNotes,
      copy: (content, copyOpts) =>
        copyOpts
          ? api.updateSessionNotes(sessionId, content, copyOpts)
          : api.updateSessionNotes(sessionId, content),
      // Its own request, never one that was already on its way, nor the copy the
      // service worker keeps for a read that fails: it may be older than a Clear.
      read: async () => {
        const session = (await api.getSession(sessionId, { live: true }))
          ?.session;
        if (!session) return null;
        return {
          content: parseNotes(session.notes),
          mark: session.seq,
          stamp: notesStamp(session.notes),
          rev: session.notesRev,
        };
      },
      copies,
    });
  }, [api, sessionId, keeper, updateNotes, copies]);

  // A field opens and closes with its mount and with its session (#2766).
  useEffect(() => {
    keeper.open(field, copyOfStored());
    return () => keeper.close(field);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keeper, field]);

  // The server's value: a refetch, another device, our own save coming back.
  const storedFiles = (initialAttachments ?? []).map(a => a.id).join(",");
  useEffect(() => {
    keeper.take(copyOfStored());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keeper, initialNotes, storedFiles]);

  // The page's own copy decides how much room a pushed prompt has. It hears the
  // text at mount too: words that are not saved yet are in no cache (#3636).
  const { text: shown } = view.now;
  useEffect(() => {
    onNotesChange?.(shown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keeper, shown]);

  // The keeper's files go into the field's own list: at mount, and with every
  // server value that was taken over.
  useEffect(() => {
    onHydrate?.(keeper.getView().now.attachments);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keeper, view.taken]);

  // A change of the files is a person's change. Not at mount: the list is only
  // about to be filled from the keeper then.
  const attachments = getAttachments();
  const filesKey = serializeNotes({ text: "", attachments });
  const filesOfRef = useRef<NotesKeeper | null>(null);
  useEffect(() => {
    if (filesOfRef.current !== keeper) {
      filesOfRef.current = keeper;
      return;
    }
    const { now } = keeper.getView();
    if (attachments === initialAttachments) return;
    if (filesKey === serializeNotes({ ...now, text: "" })) return;
    keeper.edit({ text: now.text, attachments });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keeper, filesKey]);

  // The browser holds keys and pastes to the limit, but not a composition: a
  // cut would push the end of full notes out, letter by letter.
  const composes = useRef(false);
  const handleChange = useCallback(
    (value: string) => {
      const { now } = keeper.getView();
      const text = composes.current
        ? value
        : value.slice(0, notesLimit(now.text));
      keeper.edit({ text, attachments: now.attachments });
      onNotesChange?.(text);
    },
    [keeper, onNotesChange]
  );
  const saveEnvelope = useCallback(
    async (content: NotesContent) => {
      keeper.edit(content);
      await keeper.ask();
    },
    [keeper]
  );
  const flush = useCallback(() => keeper.ask(), [keeper]);
  const addWords = useCallback(
    (text: string) => {
      keeper.addWords(text);
      onNotesChange?.(keeper.getView().now.text);
    },
    [keeper, onNotesChange]
  );
  // Counted, so that a save that ends late does not end a later stay.
  const stays = useRef(0);
  const markEditing = useCallback(() => {
    stays.current += 1;
    keeper.setEditing(field, true);
  }, [keeper, field]);
  const endEditing = useCallback(
    () => keeper.setEditing(field, false),
    [keeper, field]
  );
  const typing = useMemo<NotesTyping>(
    () => ({
      onFocus: markEditing,
      onBlur: async () => {
        const stay = stays.current;
        await keeper.ask();
        if (stay !== stays.current) return;
        composes.current = false;
        endEditing();
      },
      onCompositionStart: () => {
        composes.current = true;
        keeper.setComposing(field, true);
      },
      onCompositionEnd: () => {
        composes.current = false;
        keeper.setComposing(field, false);
      },
    }),
    [keeper, field, markEditing, endEditing]
  );

  return {
    notes: view.now.text,
    handleChange,
    saveEnvelope,
    flush,
    isSaving: view.isSaving,
    error: view.error,
    kept: view.kept,
    addWords,
    markEditing,
    endEditing,
    typing,
  };
}
