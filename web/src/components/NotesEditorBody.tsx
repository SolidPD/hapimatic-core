// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef, useCallback } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/Toast";
import { EditorToolbar } from "@/components/PopOutEditorShell";
import {
  moveLineUp,
  moveLineDown,
  isFirstLine,
  isLastLine,
} from "@/utils/moveLines";
import { handleIndentKeyDown } from "@/utils/indentLines";
import { NotesAttachmentChips } from "@/components/NotesAttachmentChips";
import { NotesKeptPanel } from "@/components/NotesKeptPanel";
import { NOTES_CHANGED, type KeptWords } from "@/hooks/notesKeeper";
import {
  useNotesCaret,
  type NotesTyping,
} from "@/hooks/useSessionNotesAutosave";
import { type Attachment } from "@/lib/attachment-store";

/** The operator's words for Clear, in every notes field (O2, #3636). */
export const CLEAR_NOTES_QUESTION =
  "This clears the notes of this session. The files stay on the server.";

/**
 * #3636: Clear, once for every notes field. It acts only on what the person saw
 * when he pressed the trash can: `shown` says what stands there, text and files.
 * When something else stands there behind the open question, or came while he
 * pressed, the question says so and its answer removes nothing. One question is
 * answered once: while it clears, the button waits.
 */
export function useClearNotes(
  shown: string,
  clear: () => void | Promise<void>
): {
  /** For the element around the trash can. */
  press: { onPointerDownCapture: () => void; onClick: () => void };
  ask: () => void;
  dialog: React.ReactNode;
} {
  const [asked, setAsked] = useState<string | null>(null);
  // His own Clear is under way: what it empties is no change from elsewhere.
  const [isClearing, setIsClearing] = useState(false);
  // The press takes the cursor out of the text, and that lets a newer text in
  // before the click arrives. So the press is what counts.
  const pressedOn = useRef<string | null>(null);
  const isChanged = asked !== null && asked !== shown && !isClearing;
  return {
    press: {
      onPointerDownCapture: () => void (pressedOn.current = shown),
      onClick: () => void (pressedOn.current = null),
    },
    ask: () => {
      setIsClearing(false);
      setAsked(pressedOn.current ?? shown);
    },
    dialog: (
      <ConfirmDialog
        isOpen={asked !== null}
        onClose={() => setAsked(null)}
        title="Clear Notes?"
        description={isChanged ? NOTES_CHANGED : CLEAR_NOTES_QUESTION}
        confirmLabel="Clear"
        confirmingLabel="Clearing..."
        onConfirm={async () => {
          if (isChanged || isClearing) return;
          setIsClearing(true);
          await clear();
        }}
        isPending={isClearing}
        destructive
      />
    ),
  };
}

/**
 * useNotesEditor — the shared notes-editor controller (#3517 Task 6).
 *
 * Mirror of usePromptEditor for session notes: one state instance feeds both the
 * header toolbar and the body across the three notes consumers (in-session notes,
 * fullscreen notes Dialog, session-list notes modal — R5 / R10 / R6).
 *
 * Notes-specific vs prompt: a `maxLength` on every write, no kiosk IME, no
 * send/ComposerButtons.
 *
 * 🔴 #3636: the editor has NO copy of the text. It shows the `notes` it is given
 * and hands every change back into the same state, the keeper's. A copy of its
 * own would write older text over a newer one with a valid version. What the
 * copy was for (#1617: a stale poll must not clobber what is being typed) is the
 * keeper's rule now.
 *
 * WORKER DECISION (directive Task 6): `textareaRef` lives HERE in the
 * controller — a single owner, never duplicated in a consumer.
 */
type UseNotesEditorParams = {
  /** Is this notes surface currently shown (dialog/modal open OR popped out)? */
  active: boolean;
  notes: string;
  onChange: (value: string) => void;
  maxLength: number;
  disabled?: boolean;
  /** Close the current surface (Escape). Dialog: onClose; pop-out: win.close(). */
  onRequestClose: () => void;
  /** #3636: tells the keeper that the person is in the editor, or composes. */
  typing?: NotesTyping;
};

export function useNotesEditor(params: UseNotesEditorParams) {
  const {
    active,
    notes,
    onChange,
    maxLength,
    disabled = false,
    onRequestClose,
    typing,
  } = params;

  const [copyFeedback, setCopyFeedback] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { showToast } = useToast();
  // The text alone: this Clear leaves the files where they are.
  const clearing = useClearNotes(notes, () => onChange(""));

  useNotesCaret(textareaRef, notes);

  // Focus the textarea when the surface becomes active.
  useEffect(() => {
    if (active && textareaRef.current) {
      const timer = setTimeout(() => {
        textareaRef.current?.focus();
      }, 100);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [active]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      // The browser stops new words at the limit; `onChange` never cuts.
      onChange(e.target.value);
    },
    [onChange]
  );

  const copyToClipboard = useCallback(async () => {
    if (!notes) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(notes);
      } else {
        const textArea = document.createElement("textarea");
        textArea.value = notes;
        textArea.style.position = "fixed";
        textArea.style.left = "-9999px";
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand("copy");
        document.body.removeChild(textArea);
      }
      setCopyFeedback(true);
      setTimeout(() => setCopyFeedback(false), 1500);
    } catch (err) {
      console.error("Copy failed:", err);
      showToast("Failed to copy notes", { type: "error" });
    }
  }, [notes, showToast]);

  const applyMove = useCallback(
    (moveFn: typeof moveLineUp) => {
      const ta = textareaRef.current;
      if (!ta) return;
      const pos = ta.selectionStart;
      const result = moveFn(notes, pos);
      if (!result) return;
      onChange(result.text);
      setCursorPos(result.cursorPos);
      requestAnimationFrame(() => {
        ta.setSelectionRange(result.cursorPos, result.cursorPos);
        ta.focus();
      });
    },
    [notes, onChange]
  );

  const cursorDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );
  const handleCursorChange = useCallback(
    (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const pos = (e.target as HTMLTextAreaElement).selectionStart;
      if (cursorDebounceRef.current) clearTimeout(cursorDebounceRef.current);
      cursorDebounceRef.current = setTimeout(() => setCursorPos(pos), 150);
    },
    []
  );

  const hasContent = notes.length > 0;

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Avoid intercepting IME composition keystrokes (mirror HappyComposer).
      if (e.nativeEvent.isComposing) return;

      if (e.key === "Escape") {
        e.preventDefault();
        onRequestClose();
        return;
      }

      // Tab / Shift+Tab indent + outdent. Without room for it nothing happens:
      // the end of the notes would go missing (#3636).
      const indent = handleIndentKeyDown(e, e.currentTarget);
      if (indent && indent.text.length <= Math.max(maxLength, notes.length)) {
        const ta = e.currentTarget;
        const { text, selectionStart, selectionEnd } = indent;
        onChange(text);
        setCursorPos(selectionStart);
        requestAnimationFrame(() => {
          ta.setSelectionRange(selectionStart, selectionEnd);
        });
      }
    },
    [maxLength, notes, onChange, onRequestClose]
  );

  return {
    notes,
    typing,
    cursorPos,
    copyFeedback,
    hasContent,
    clearing,
    textareaRef,
    handleChange,
    handleCursorChange,
    handleKeyDown,
    copyToClipboard,
    applyMove,
    canMoveUp: hasContent && !disabled && !isFirstLine(notes, cursorPos),
    canMoveDown: hasContent && !disabled && !isLastLine(notes, cursorPos),
    disabled,
    maxLength,
  };
}

export type NotesEditorController = ReturnType<typeof useNotesEditor>;

type NotesEditorToolbarProps = {
  controller: NotesEditorController;
  attachmentCount?: number;
  hasInvalidFiles?: boolean;
  onAttachmentClick?: () => void;
};

/**
 * The notes editor's header toolbar. Wraps the shared EditorToolbar with the
 * notes-specific Clear title ("Clear notes") and a paperclip that carries
 * `disabled` (Task 6 difference #1 vs the prompt paperclip).
 */
export function NotesEditorToolbar({
  controller,
  attachmentCount = 0,
  hasInvalidFiles = false,
  onAttachmentClick,
}: NotesEditorToolbarProps) {
  return (
    <div className="contents" {...controller.clearing.press}>
      <EditorToolbar
        hasContent={controller.hasContent}
        copyFeedback={controller.copyFeedback}
        onCopy={controller.copyToClipboard}
        onMoveUp={() => controller.applyMove(moveLineUp)}
        onMoveDown={() => controller.applyMove(moveLineDown)}
        canMoveUp={controller.canMoveUp}
        canMoveDown={controller.canMoveDown}
        onClear={controller.clearing.ask}
        clearTitle="Clear notes"
        attachment={
          onAttachmentClick
            ? {
                count: attachmentCount,
                hasInvalid: hasInvalidFiles,
                onClick: onAttachmentClick,
                disabled: controller.disabled,
              }
            : undefined
        }
      />
    </div>
  );
}

type NotesEditorBodyProps = {
  controller: NotesEditorController;
  /** #3636: what the notes could not take, below the text. */
  error?: string | null;
  kept?: KeptWords[];
  attachments?: Attachment[];
  onRemoveAttachment?: (id: string) => void;
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onDragOver?: (e: React.DragEvent<HTMLTextAreaElement>) => void;
  onDragEnter?: (e: React.DragEvent<HTMLTextAreaElement>) => void;
  onDragLeave?: (e: React.DragEvent<HTMLTextAreaElement>) => void;
  onDrop?: (e: React.DragEvent<HTMLTextAreaElement>) => void;
};

/**
 * The notes editor body (attachment chips + textarea + Clear confirm), driven by
 * the shared controller. Reused by the fullscreen notes Dialog and the pop-out
 * window (R5 / R6). Drop must be wired explicitly (like the prompt side) — the
 * pop-out renders this outside the notes drop-zone so bubbling no longer reaches.
 */
export function NotesEditorBody({
  controller,
  error,
  kept = [],
  attachments,
  onRemoveAttachment,
  onPaste,
  onDragOver,
  onDragEnter,
  onDragLeave,
  onDrop,
}: NotesEditorBodyProps) {
  // An editor that is closed under the cursor is left without a blur.
  const { typing } = controller;
  const leave = typing?.onBlur;
  useEffect(() => () => void leave?.(), [leave]);

  return (
    <>
      {/* overflow-auto (not hidden) so iOS selection handle hit targets aren't clipped.
          A flex column so the textarea takes the height the attachment chips
          leave, instead of 100% PLUS the chips (which overflowed the surface). */}
      <div className="flex flex-1 flex-col p-4 overflow-auto">
        {attachments && attachments.length > 0 ? (
          <div className="mb-2 shrink-0">
            <NotesAttachmentChips
              attachments={attachments}
              onRemove={onRemoveAttachment ?? (() => {})}
              disabled={controller.disabled || !onRemoveAttachment}
            />
          </div>
        ) : null}
        <textarea
          autoCapitalize="none"
          ref={controller.textareaRef}
          value={controller.notes}
          onChange={controller.handleChange}
          onSelect={controller.handleCursorChange}
          onKeyDown={controller.handleKeyDown}
          {...typing}
          onPaste={onPaste}
          onDragOver={onDragOver}
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          disabled={controller.disabled}
          placeholder="Session notes (for your reference only)"
          maxLength={controller.maxLength}
          className="w-full min-h-24 flex-1 resize-none rounded-lg bg-[var(--app-secondary-bg)] border border-[var(--app-divider)] px-4 py-3 text-sm text-[var(--app-fg)] placeholder-[var(--app-hint)] focus:outline-none focus:ring-1 focus:ring-[var(--app-link)] disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ fontSize: "16px" }}
        />
        <div className="shrink-0">
          <NotesKeptPanel error={error} kept={kept} />
        </div>
      </div>

      {controller.clearing.dialog}
    </>
  );
}
