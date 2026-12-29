// SPDX-License-Identifier: AGPL-3.0-only
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Check,
  MessageCircleQuestion,
  RotateCw,
  StickyNote,
  X,
} from "lucide-react";
import type { Pin } from "@hapi/protocol";
import { Textarea } from "@/components/ui/Textarea";
import {
  HoverTooltipButton,
  type HoverTooltipButtonProps,
} from "@/components/ui/tooltip";
import { usePinsContext } from "@/components/pins/pinsShared";
import { OptionIdText } from "@/components/pins/optionId";
import { TextLimitCounter } from "@/components/pins/TextLimitCounter";
import { pinDeadlineErrorMessage } from "@/hooks/queries/usePins";
import { NetworkError } from "@/lib/nodeAvailability";
import {
  ACTION_COLLAPSE_RANK,
  ACTION_ICON_ONLY_PADDING_PX,
  ACTION_LABEL_ATTR,
  ACTION_RANK_ATTR,
  ActionRowFitContext,
  useActionLabelHidden,
  useActionRowFit,
  type ActionCollapseRank,
} from "@/lib/pins/actionRowFit";
import { closedLine, useTypingOn } from "@/lib/pins/keptOpen";
import {
  COMPLETED_STATUSES,
  recommendedOption,
  type PinViewModel,
} from "@/lib/pins/ledger";
import { registerNoteDraft } from "@/lib/pins/noteDrafts";
import { textLimitState, type TextLimitWhat } from "@/lib/pins/textLimit";
import { cn } from "@/lib/utils";
import {
  addQuestion,
  ANSWERABLE_KINDS,
  clearChoice,
  clearUnsent,
  isReservedKey,
  removeQuestion,
  setNote,
  setQuestionDraft,
  setWriteIn,
  stageChoice,
  STAGED_LEGACY_NOTE_MAX_CHARS,
  STAGED_QUESTION_MAX_CHARS,
  STAGED_QUESTIONS_MAX,
  STAGED_WRITE_IN_MAX_CHARS,
  useStagedPin,
  type StagedVia,
} from "@/lib/pins/staging";
import {
  retryPickOff,
  useFieldWords,
  usePickOffFailure,
  type PickOffFailure,
  type PickOffWords,
} from "@/lib/pins/wordsGuard";
import { ApiError } from "@/api/client";
import { useUnsentMarkLag } from "@/components/pins/usePinsWordsGuard";

const ICON: CSSProperties = { width: "12px", height: "12px" };
export const PIN_ACTION_CLASS =
  "inline-flex items-center gap-1 rounded-md border border-[var(--app-border)] px-2 font-semibold text-[var(--app-fg)] hover:bg-[var(--app-hover)]";
/**
 * The one size every pins action button shares (#6539, ruling D4): the answer
 * buttons here, Save and In chat, Text, the Detected pin's buttons, and Dismiss.
 */
export const PIN_ACTION_STYLE: CSSProperties = {
  height: "26px",
  fontSize: "11.5px",
};
const GO_CLASS =
  "inline-flex items-center gap-1 rounded-md border border-transparent bg-[var(--app-accent)] px-2 font-semibold text-[var(--palette-accent-fg)] hover:opacity-90";
const NOTE_COMMIT_MS = 300;
/** #6969 (R2): a box past its limit takes the warn border. */
const OVER_LIMIT_CLASS = "border-[var(--status-warn)]";
const ICON_ONLY_STYLE: CSSProperties = {
  ...PIN_ACTION_STYLE,
  paddingLeft: `${ACTION_ICON_ONLY_PADDING_PX}px`,
  paddingRight: `${ACTION_ICON_ONLY_PADDING_PX}px`,
};

/**
 * #6539 (R13, the one-line rule): a row of action buttons that never wraps.
 * When it runs out of room its buttons' labels give way to their icons, lowest
 * rank first (`ACTION_COLLAPSE_RANK`). It measures the row it is given, so the
 * Pins tab, a chat card and a Project Manager's lane box need no code of their
 * own.
 */
export function PinActionRow(props: {
  className?: string;
  children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const collapsed = useActionRowFit(row);
  return (
    <ActionRowFitContext.Provider value={collapsed}>
      <div
        ref={row}
        data-collapsed={collapsed}
        className={cn(
          "flex min-w-0 flex-nowrap items-center gap-1",
          props.className
        )}
      >
        {props.children}
      </div>
    </ActionRowFitContext.Provider>
  );
}

/**
 * One action button of a {@link PinActionRow}. Its label gives way to its icon
 * once the row has collapsed its rank; `keep` (Use's option letter, Note's
 * staged dot) stays. The tooltip and the `aria-label` always carry the full
 * name. Outside a row it always shows its label.
 */
export function PinActionButton({
  rank,
  icon,
  label,
  keep,
  iconAfter = false,
  className = PIN_ACTION_CLASS,
  ...button
}: Omit<HoverTooltipButtonProps, "children" | "style"> & {
  rank: ActionCollapseRank;
  icon: ReactNode;
  label: string;
  keep?: ReactNode;
  /** The icon follows the label ("Go to chat →"). */
  iconAfter?: boolean;
}) {
  const iconOnly = useActionLabelHidden(rank);
  return (
    <HoverTooltipButton
      type="button"
      aria-label={label}
      {...button}
      {...{ [ACTION_RANK_ATTR]: rank }}
      className={cn("shrink-0 whitespace-nowrap", className)}
      style={iconOnly ? ICON_ONLY_STYLE : PIN_ACTION_STYLE}
    >
      {iconAfter ? null : icon}
      <span
        {...{ [ACTION_LABEL_ATTR]: "" }}
        className={iconOnly ? "hidden" : undefined}
      >
        {label}
      </span>
      {keep}
      {iconAfter ? icon : null}
    </HoverTooltipButton>
  );
}

/** An open pin the operator can answer here: not a dashboard, not server-owned. */
export function isAnswerablePin(pin: Pin): boolean {
  return (
    pin.status === "open" && pin.kind !== "dashboard" && !isReservedKey(pin.key)
  );
}

/** An answerable pin answered by choosing one of its options (KD12). */
export function isChoosablePin(model: PinViewModel): boolean {
  return (
    isAnswerablePin(model.pin) &&
    ANSWERABLE_KINDS.has(model.pin.kind) &&
    model.options.length > 0
  );
}

export type AnswerPanels = {
  asking: boolean;
  noting: boolean;
  toggleAsk: () => void;
  toggleNote: () => void;
  /** #8155: open a field one way, for the words of a pin that has closed. */
  openAsk: () => void;
  openNote: () => void;
};

/** Which answer fields are open under a pin's action row. */
export function useAnswerPanels(): AnswerPanels {
  const [asking, setAsking] = useState(false);
  const [noting, setNoting] = useState(false);
  return {
    asking,
    noting,
    toggleAsk: useCallback(() => setAsking(on => !on), []),
    toggleNote: useCallback(() => setNoting(on => !on), []),
    openAsk: useCallback(() => setAsking(true), []),
    openNote: useCallback(() => setNoting(true), []),
  };
}

/**
 * #6450: the answer actions in an open pin's action row (mockup v6 `detail()`
 * :720-728): **Use {rec}** or **Clear**, **Ask**, and **Note** (" •" once a note
 * is staged). #6539: while a dismissal is staged, Use, Clear and Ask are hidden
 * (an answer or a question would contradict it) and Note stays, because a note
 * goes to the agent with the dismissal.
 */
export function PinAnswerButtons(props: {
  model: PinViewModel;
  panels: AnswerPanels;
}) {
  const { model, panels } = props;
  const { pin } = model;
  const { sessionId, via } = usePinsContext();
  const staged = useStagedPin(sessionId, pin.key);
  const recommended = recommendedOption(model);
  const dismissed = staged?.dismiss === true;
  const drafted = Boolean(staged?.questionDraft?.trim());
  const choosable = isChoosablePin(model) && !dismissed;
  return (
    <>
      {choosable &&
      (staged?.choice !== undefined || staged?.writeInChosen === true) ? (
        <PinActionButton
          rank={ACTION_COLLAPSE_RANK.clear}
          content="Clear your answer"
          onClick={() => clearChoice(sessionId, pin.key)}
          icon={<X style={ICON} aria-hidden />}
          label="Clear"
        />
      ) : choosable && recommended ? (
        <PinActionButton
          rank={ACTION_COLLAPSE_RANK.use}
          content={`Choose the recommendation: ${recommended.id}. ${recommended.label}`}
          aria-label={`Use ${recommended.id}`}
          onClick={() => stageChoice(sessionId, pin, recommended, via)}
          className={GO_CLASS}
          icon={<Check style={ICON} aria-hidden />}
          label="Use"
          keep={
            <span>
              <OptionIdText id={recommended.id} />
            </span>
          }
        />
      ) : null}
      {dismissed ? null : (
        <PinActionButton
          rank={ACTION_COLLAPSE_RANK.ask}
          content={
            drafted
              ? "Finish your question; it is kept here until you add it"
              : "Ask the agent a question about this pin"
          }
          // #6969 (ruling C1): a question typed but not added is marked like a
          // staged note, so it is never kept out of sight.
          aria-label={drafted ? "Ask •" : "Ask"}
          aria-expanded={panels.asking}
          onClick={panels.toggleAsk}
          icon={<MessageCircleQuestion style={ICON} aria-hidden />}
          label="Ask"
          keep={drafted ? <span aria-hidden>•</span> : null}
        />
      )}
      <PinActionButton
        rank={ACTION_COLLAPSE_RANK.note}
        content={
          dismissed
            ? "Attach a note: it goes to the agent with the dismissal"
            : staged?.note
              ? "Edit the note on your answer"
              : "Attach a note to your answer"
        }
        // The staged-note dot is part of the name, as it was before #6539.
        aria-label={staged?.note ? "Note •" : "Note"}
        aria-expanded={panels.noting}
        onClick={panels.toggleNote}
        icon={<StickyNote style={ICON} aria-hidden />}
        label="Note"
        keep={staged?.note ? <span aria-hidden>•</span> : null}
      />
    </>
  );
}

/** #8155: closes the line above the words of a pin that has closed. */
export const WORDS_STILL_HERE = "Your words are still here.";

/**
 * #8155: the line directly above a field, in a slot that is always there, so
 * the field under it is never drawn anew: what closed the pin, from its own
 * record; or that the pin changed since `typed`, the revision of the last
 * letter in this field; or, where the field does not know (a reload, another
 * copy), since the revision staging keeps the words with and Submit sends.
 */
function FieldLine(props: { pin: Pin; hasWords: boolean; typed?: number }) {
  const { pin, hasWords, typed } = props;
  const { sessionId, timeZone } = usePinsContext();
  const kept = useStagedPin(sessionId, pin.key)?.rev;
  const older = (rev: number | undefined) =>
    hasWords && rev !== undefined && rev < pin.revision;
  const now = `this pin is now revision ${pin.revision}.`;
  const line = COMPLETED_STATUSES.has(pin.status)
    ? `${closedLine(pin, timeZone)}${hasWords ? ` ${WORDS_STILL_HERE}` : ""}`
    : older(typed)
      ? `Typed on revision ${typed}; ${now}`
      : older(kept)
        ? `Kept with revision ${kept}; ${now}`
        : null;
  return (
    <div role="status" data-pin-field-line="">
      {line ? (
        <span className="mb-1 block text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
          {line}
        </span>
      ) : null}
    </div>
  );
}

/**
 * A staged text field: the note (#6450) and the write-in (#6803) share it, so
 * both keep every #6768 rule. Its text lives in local state and is staged about
 * 300 ms after typing stops, on blur, and when an iOS input method finishes
 * composing, so a keystroke never re-renders every copy of the pin. #6768: it
 * also stages what it holds when it closes, when a Submit opens, and when the
 * page is hidden, because words typed inside a composition that has not ended
 * are staged by none of the three, and React runs no blur for a field it
 * removes. #6803 (R4): it commits with the pin that was on screen at the last
 * keystroke, so a flush after a revision with no further typing keeps the
 * revision the words answered. #6969 (R1, R2): it never cuts the text: the
 * box sets no maxlength, so dictation and paste keep every character, and the counter
 * under it says how much room is left; past the limit the box is marked
 * invalid and Submit holds the pin until the text fits.
 */
export function StagedTextField(props: {
  /** #6994 (R14): the session, so the words guard hears of text not yet staged. */
  sessionId: string;
  pin: Pin;
  /** The staged text now; it changes when a Submit clears it, or another copy edits it. */
  staged: string;
  /** Stage `text` against `pin`, the pin at the last keystroke. */
  save: (pin: Pin, text: string) => void;
  label: string;
  placeholder: string;
  /** The length Submit takes; past it the counter warns and Submit holds the pin. */
  limit: number;
  what: TextLimitWhat;
  className?: string;
  /** An element that describes the field, such as a hint under it. */
  describedBy?: string;
  /**
   * #6994 (RM4): filled with a function that forgets the field's own text,
   * staged or not, so a Clear that empties staging is not undone by the
   * field's timer or its flush when it closes.
   */
  discardRef?: RefObject<(() => void) | null>;
}) {
  const { staged, discardRef } = props;
  const [text, setText] = useState(staged);
  const counterId = useId();
  const limit = textLimitState(text.length, props.limit);
  const latest = useRef(text);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composing = useRef(false);
  // #6768: typed here since this field last staged or adopted staging. Only such
  // a field stages on close, so an idle second copy, or a field a Submit just
  // emptied, never stages an old text again.
  const dirty = useRef(false);
  // The latest props, so `commit` stays stable however often the pin renders.
  const target = useRef({ pin: props.pin, save: props.save });
  target.current = { pin: props.pin, save: props.save };
  /** #6803 (R4): the pin on screen at the last keystroke. */
  const typedPin = useRef<Pin | null>(null);
  const typing = useTypingOn(props.sessionId, props.pin.key);
  // #6994 (R14, RM1): text here not yet staged turns a running automatic pick
  // off at once, through the words guard; dictation engages it on its start.
  const holdWords = useFieldWords(props.sessionId, props.pin.key);

  const commit = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    dirty.current = false;
    const t = target.current;
    t.save(typedPin.current ?? t.pin, latest.current);
    holdWords(false);
  }, [holdWords]);

  // Follow staging while the operator is not typing: a Submit that sent the text
  // clears it, and a stale field would stage the old text again on its next blur.
  useEffect(() => {
    if (pending.current || composing.current) return;
    if (latest.current.trim() === staged.trim()) return;
    latest.current = staged;
    dirty.current = false;
    typedPin.current = null;
    setText(staged);
    holdWords(false);
  }, [staged, holdWords]);

  // Closing the field, collapsing the pin, opening Submit or hiding the page
  // must not lose the last words, a composition's included (#6768).
  useEffect(() => {
    const flush = () => {
      if (dirty.current) commit();
    };
    const unregister = registerNoteDraft(flush);
    return () => {
      unregister();
      flush();
    };
  }, [commit]);

  useEffect(() => {
    if (!discardRef) return;
    discardRef.current = () => {
      if (pending.current) clearTimeout(pending.current);
      pending.current = null;
      dirty.current = false;
      latest.current = "";
      setText("");
      holdWords(false);
    };
    return () => {
      discardRef.current = null;
    };
  }, [discardRef, holdWords]);

  const describedBy =
    [props.describedBy, limit.show ? counterId : undefined]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <div className={props.className}>
      <FieldLine
        pin={props.pin}
        hasWords={text.trim() !== ""}
        typed={typedPin.current?.revision}
      />
      <Textarea
        rows={3}
        value={text}
        aria-label={props.label}
        aria-describedby={describedBy}
        aria-invalid={limit.over > 0 ? true : undefined}
        placeholder={props.placeholder}
        className={limit.over > 0 ? OVER_LIMIT_CLASS : undefined}
        onChange={event => {
          setText(event.target.value);
          latest.current = event.target.value;
          typedPin.current = target.current.pin;
          dirty.current = true;
          holdWords(composing.current || event.target.value.trim() !== "");
          if (composing.current) return;
          if (pending.current) clearTimeout(pending.current);
          pending.current = setTimeout(commit, NOTE_COMMIT_MS);
        }}
        onCompositionStart={() => {
          composing.current = true;
          holdWords(true);
        }}
        onCompositionEnd={event => {
          composing.current = false;
          latest.current = event.currentTarget.value;
          commit();
        }}
        onFocus={typing.on}
        onBlur={event => {
          commit();
          typing.off(event);
        }}
      />
      <TextLimitCounter
        length={text.length}
        limit={props.limit}
        what={props.what}
        id={counterId}
      />
    </div>
  );
}

/** The note field: a {@link StagedTextField} that stages the note. */
function NoteField(props: {
  sessionId: string;
  pin: Pin;
  via: StagedVia;
  /** The staged note now; it changes when a Submit clears it, or another copy edits it. */
  staged: string;
  /** #6969 (D2): the session's note limit, as its node states it. */
  limit: number;
}) {
  const { sessionId, pin, via, staged } = props;
  return (
    <StagedTextField
      sessionId={sessionId}
      pin={pin}
      staged={staged}
      save={(typed, text) => setNote(sessionId, typed, text, via)}
      label="Note with your answer"
      placeholder="Note with your answer (paragraphs and lists are kept as you write them)"
      limit={props.limit}
      what="note"
      className="mt-1.5"
    />
  );
}

/**
 * #6803: the write-in field under a decision's "Something else" row: a
 * {@link StagedTextField} that stages the operator's own answer.
 */
export function WriteInField(props: {
  sessionId: string;
  pin: Pin;
  via: StagedVia;
  /** The staged write-in now. */
  staged: string;
  describedBy?: string;
  discardRef?: RefObject<(() => void) | null>;
}) {
  const { sessionId, pin, via, staged } = props;
  return (
    <StagedTextField
      sessionId={sessionId}
      pin={pin}
      staged={staged}
      save={(typed, text) => setWriteIn(sessionId, typed, text, via)}
      label="Your own answer"
      placeholder="Your own answer, sent as your answer to this pin"
      limit={STAGED_WRITE_IN_MAX_CHARS}
      what="answer"
      describedBy={props.describedBy}
      discardRef={props.discardRef}
    />
  );
}

/** #6994 (R7): under "Something else" while another option, or none, is chosen. */
export const WRITE_IN_KEPT_TEXT =
  "Not part of your answer: choose Something else to send these words, or add them as a note at Submit";
export const WRITE_IN_KEPT_CLEAR_TOOLTIP =
  "Forget the words typed under Something else";

/**
 * #6994 (R7): the caption under "Something else" words that are not the answer,
 * beside a "Clear words" that forgets only them (#6994 Task 12, F1: named apart
 * from the action row's Clear, which clears the whole pin).
 */
export function WriteInKeptCaption(props: { onClear: () => void }) {
  return (
    <div className="mt-1 flex items-start gap-1.5">
      <span className="min-w-0 flex-1 pt-1 text-[length:var(--text-caption)] text-[var(--app-hint)]">
        {WRITE_IN_KEPT_TEXT}
      </span>
      <PinActionButton
        rank={ACTION_COLLAPSE_RANK.clear}
        content={WRITE_IN_KEPT_CLEAR_TOOLTIP}
        aria-label={WRITE_IN_KEPT_CLEAR_TOOLTIP}
        onClick={props.onClear}
        icon={<X style={ICON} aria-hidden />}
        label="Clear words"
      />
    </div>
  );
}

/** #6994 (RM3): a question typed but not added, while the Ask box is closed. */
export const QUESTION_KEPT_TEXT =
  "Question not added, so not sent: open Ask to add it";
/** The same, beside a staged dismissal, which hides Ask. */
export const QUESTION_KEPT_DISMISSED_TEXT =
  "Question not added, so not sent: Submit asks what to do with it";
export const QUESTION_KEPT_CLEAR_TOOLTIP = "Forget this question";

/**
 * The question field. #6969 (D7): its draft is staged as the pin's
 * `questionDraft`, about 300 ms after typing stops, on blur, when a
 * composition ends, and through the same draft flush as the note (a closed
 * panel, a collapsed pin, an opening Submit, a hidden page), so a typed
 * question is never lost and never sent until Add. It never cuts the text: a
 * question over its limit keeps every word, the counter says so, and Add stays
 * off until it fits. The counter counts what Add takes, the trimmed question.
 */
function QuestionField(props: {
  sessionId: string;
  pin: Pin;
  via: StagedVia;
  count: number;
  /** The staged question draft now. */
  staged: string;
}) {
  const { sessionId, pin, via, count, staged } = props;
  const [draft, setDraft] = useState(staged);
  const latest = useRef(draft);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composing = useRef(false);
  // Typed here since the field last staged or adopted staging (#6768's rule).
  const dirty = useRef(false);
  const target = useRef({ sessionId, pin, via });
  target.current = { sessionId, pin, via };
  // #8155: as in `StagedTextField`; a closed pin takes no more questions.
  const typedOn = useRef<number | undefined>(undefined);
  const typing = useTypingOn(sessionId, pin.key);
  const closed = COMPLETED_STATUSES.has(pin.status);
  const counterId = useId();
  // #6994 (R14, SR2): a question typed here and not yet staged turns a running
  // automatic pick off at once, as the note's field does, dictation included.
  const holdWords = useFieldWords(sessionId, pin.key);

  const commit = useCallback(() => {
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    dirty.current = false;
    const t = target.current;
    setQuestionDraft(t.sessionId, t.pin, latest.current, t.via);
    holdWords(false);
  }, [holdWords]);

  // Follow staging while the operator is not typing: another copy of the pin
  // edited the draft, or added it.
  useEffect(() => {
    if (pending.current || composing.current) return;
    if (latest.current.trim() === staged.trim()) return;
    latest.current = staged;
    dirty.current = false;
    typedOn.current = undefined;
    setDraft(staged);
    holdWords(false);
  }, [staged, holdWords]);

  useEffect(() => {
    const flush = () => {
      if (dirty.current) commit();
    };
    const unregister = registerNoteDraft(flush);
    return () => {
      unregister();
      flush();
    };
  }, [commit]);

  const full = count >= STAGED_QUESTIONS_MAX;
  // A field that locks itself runs no blur.
  useEffect(() => {
    if (full) typing.drop();
  }, [full, typing]);
  const length = draft.trim().length;
  const limit = textLimitState(length, STAGED_QUESTION_MAX_CHARS);
  const over = limit.over > 0;
  const add = () => {
    if (over) return;
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    if (addQuestion(sessionId, pin, latest.current, via)) {
      latest.current = "";
      dirty.current = false;
      setDraft("");
      holdWords(false);
    } else {
      // Refused (five already, or a dismissal): the words stay, staged.
      commit();
    }
  };
  return (
    <div className="mt-1.5">
      <FieldLine
        pin={pin}
        hasWords={draft.trim() !== ""}
        typed={typedOn.current}
      />
      <Textarea
        rows={2}
        value={draft}
        disabled={full}
        aria-label="Your question about this pin"
        aria-describedby={limit.show ? counterId : undefined}
        aria-invalid={over ? true : undefined}
        className={over ? OVER_LIMIT_CLASS : undefined}
        placeholder={
          full
            ? `${STAGED_QUESTIONS_MAX} questions at most per Submit`
            : "Your question about this pin"
        }
        onChange={event => {
          typedOn.current = pin.revision;
          setDraft(event.target.value);
          latest.current = event.target.value;
          dirty.current = true;
          holdWords(composing.current || event.target.value.trim() !== "");
          if (composing.current) return;
          if (pending.current) clearTimeout(pending.current);
          pending.current = setTimeout(commit, NOTE_COMMIT_MS);
        }}
        onCompositionStart={() => {
          composing.current = true;
          holdWords(true);
        }}
        onCompositionEnd={event => {
          composing.current = false;
          latest.current = event.currentTarget.value;
          commit();
        }}
        onFocus={typing.on}
        onBlur={event => {
          if (dirty.current) commit();
          else holdWords(false);
          typing.off(event);
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            if (!closed) add();
          }
        }}
      />
      <TextLimitCounter
        length={length}
        limit={STAGED_QUESTION_MAX_CHARS}
        what="question"
        id={counterId}
      />
      {closed ? null : (
        <div className="mt-1 flex">
          <HoverTooltipButton
            type="button"
            content={
              over
                ? "Shorten the question to add it"
                : "Stage this question; it goes with your next Submit"
            }
            disabled={full || !draft.trim() || over}
            onClick={add}
            className={`${GO_CLASS} disabled:opacity-50`}
            style={PIN_ACTION_STYLE}
          >
            Add question
          </HoverTooltipButton>
        </div>
      )}
    </div>
  );
}

/** #6994 (R14, RM1): the words guard's off call failed, so the pick may still fire. */
export const PICK_STILL_ON_TEXT =
  "Automatic pick still on: your words have not stopped it";
export const PICK_RETRY_TOOLTIP = "Try again to turn the automatic pick off";
/** #6994 Task 12 (F2): a failed off call that never reached the node, in plain words. */
export const PICK_OFF_NETWORK_TEXT = "Could not reach Hapimatic";
/** The Pins PM's Q2: the same, on the collapsed row, so it is seen unexpanded. */
export const PICK_STILL_ON_ROW_TOOLTIP = `${PICK_STILL_ON_TEXT}; open the pin to try again`;
/**
 * #6994 round 4 (BH1, the Pins PM's ruling): the guard sends the off to a pin
 * with no running pick too, so a pick added later stays off; when that call
 * fails and the node's own answer just showed no pick running, one could still
 * be added.
 */
export const PICK_MAY_BE_ADDED_TEXT =
  "An automatic pick could still be added: Hapimatic could not reach this pin";
export const PICK_MAY_BE_ADDED_ROW_TOOLTIP = `${PICK_MAY_BE_ADDED_TEXT}; open the pin to try again`;
/**
 * #6994 round 5 (sfh-F3, the Pins PM's words): the off failed and the node has
 * not told the guard whether a pick runs, so the line cannot say which.
 */
export const PICK_MAY_NOT_BE_OFF_TEXT =
  "Automatic pick may not be off: Hapimatic could not reach this pin";
export const PICK_MAY_NOT_BE_OFF_ROW_TOOLTIP = `${PICK_MAY_NOT_BE_OFF_TEXT}; open the pin to try again`;

/**
 * Round 5 (sfh-F3): a failed off's line and its row tooltip, chosen by what the
 * node last told the words guard about the pick, never by the page's copy.
 */
export const PICK_OFF_LINES: Record<
  PickOffWords,
  { text: string; tooltip: string }
> = {
  running: { text: PICK_STILL_ON_TEXT, tooltip: PICK_STILL_ON_ROW_TOOLTIP },
  stopped: {
    text: PICK_MAY_BE_ADDED_TEXT,
    tooltip: PICK_MAY_BE_ADDED_ROW_TOOLTIP,
  },
  unknown: {
    text: PICK_MAY_NOT_BE_OFF_TEXT,
    tooltip: PICK_MAY_NOT_BE_OFF_ROW_TOOLTIP,
  },
};

/**
 * #6994 PR-B (the Pins PM's Q2): a 429 means Hapimatic answered and refused
 * the off for its rate, so the line no longer says the pin could not be
 * reached. The running-pick line names no cause and stays as it is.
 */
const PICK_BUSY = "Hapimatic is busy and tries again shortly";
export const PICK_MAY_BE_ADDED_BUSY_TEXT = `An automatic pick could still be added: ${PICK_BUSY}`;
export const PICK_MAY_NOT_BE_OFF_BUSY_TEXT = `Automatic pick may not be off: ${PICK_BUSY}`;
const PICK_OFF_BUSY_LINES: Partial<
  Record<PickOffWords, { text: string; tooltip: string }>
> = {
  stopped: {
    text: PICK_MAY_BE_ADDED_BUSY_TEXT,
    tooltip: `${PICK_MAY_BE_ADDED_BUSY_TEXT}; open the pin to try again`,
  },
  unknown: {
    text: PICK_MAY_NOT_BE_OFF_BUSY_TEXT,
    tooltip: `${PICK_MAY_NOT_BE_OFF_BUSY_TEXT}; open the pin to try again`,
  },
};

/** A failed off's line and row tooltip, in the 429 form when its error is one. */
export function pickOffLine(failure: Pick<PickOffFailure, "pick" | "error">): {
  text: string;
  tooltip: string;
} {
  const busy =
    failure.error instanceof ApiError && failure.error.status === 429;
  return (
    (busy ? PICK_OFF_BUSY_LINES[failure.pick] : undefined) ??
    PICK_OFF_LINES[failure.pick]
  );
}

/**
 * #6994 PR-C round 14 (the Lead PM's notice): the line on an open pin while its
 * unsent-words mark has not reached the node for the bound, and the longer text
 * behind it (its title and accessible name, and the collapsed row's dot).
 */
export const UNSENT_MARK_LINE = "Other devices cannot see these words yet";
export const UNSENT_MARK_TEXT =
  "Your other devices and tabs cannot see yet that words are typed here, so an answer sent from one of them may go without these words. Hapimatic keeps trying.";

/**
 * Round 14: the collapsed row's one dot says what holds: the failed pick-off's
 * text, the unsent-words text, or both, each as its own sentence.
 */
export function pinRowMarkerLabel(
  pickFailure: Pick<PickOffFailure, "pick" | "error"> | null | undefined,
  markLag: boolean
): string | null {
  const pick = pickFailure ? pickOffLine(pickFailure).tooltip : null;
  if (pick && markLag) return `${pick}. ${UNSENT_MARK_TEXT}`;
  return pick ?? (markLag ? UNSENT_MARK_TEXT : null);
}

/**
 * Round 14: the line itself, drawn as the "Question not added" hint is, on one
 * line; nothing while the predicate does not hold, so the row keeps its height.
 */
function UnsentMarkLine(props: { sessionId: string; pinKey: string }) {
  const lagging = useUnsentMarkLag(props.sessionId, props.pinKey);
  if (!lagging) return null;
  return (
    <span
      role="note"
      data-unsent-mark-line=""
      title={UNSENT_MARK_TEXT}
      aria-label={UNSENT_MARK_TEXT}
      className="mt-1.5 block whitespace-nowrap text-[length:var(--text-caption)] text-[var(--app-hint)]"
    >
      {UNSENT_MARK_LINE}
    </span>
  );
}

/**
 * #6994 (R14, RM1): on the pin, while the words guard's call to turn its
 * automatic pick off has failed: the line for what the node last told the
 * guard about the pick (round 5, sfh-F3), the error, and Retry.
 */
function PickStillOnLine(props: { sessionId: string; pin: Pin }) {
  const { sessionId, pin } = props;
  const pinKey = pin.key;
  const failure = usePickOffFailure(sessionId, pinKey);
  if (!failure) return null;
  return (
    <div
      role="alert"
      data-pick-still-on=""
      className="mt-1.5 flex min-w-0 items-start gap-1.5"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
          {pickOffLine(failure).text}
        </span>
        <span className="block text-[length:var(--text-caption)] text-[var(--app-hint)]">
          {failure.error instanceof NetworkError
            ? PICK_OFF_NETWORK_TEXT
            : pinDeadlineErrorMessage(failure.error)}
        </span>
      </span>
      <PinActionButton
        rank={ACTION_COLLAPSE_RANK.clear}
        content={PICK_RETRY_TOOLTIP}
        aria-busy={failure.retrying}
        disabled={failure.retrying}
        onClick={() => retryPickOff(sessionId, pinKey)}
        className={`${PIN_ACTION_CLASS} disabled:opacity-50`}
        icon={<RotateCw style={ICON} aria-hidden />}
        label="Retry"
      />
    </div>
  );
}

/** The open fields and the staged questions, below the action row. */
export function PinAnswerFields(props: {
  model: PinViewModel;
  panels: AnswerPanels;
}) {
  const { model, panels } = props;
  const { pin } = model;
  const { sessionId, via, noteMaxChars } = usePinsContext();
  const staged = useStagedPin(sessionId, pin.key);
  const questions = staged?.questions ?? [];
  // #6539: no question beside a dismissal, so its field is closed while one is
  // staged (`PinDetail` also closes the panel, so Undo does not re-open it).
  const closed = COMPLETED_STATUSES.has(pin.status);
  const asking = panels.asking && (closed || staged?.dismiss !== true);
  // #6994 (RM3): a question typed but not added stays in sight with Ask closed.
  const draft = asking ? undefined : staged?.questionDraft?.trim() || undefined;
  return (
    <>
      {closed ? null : (
        <>
          <PickStillOnLine sessionId={sessionId} pin={pin} />
          <UnsentMarkLine sessionId={sessionId} pinKey={pin.key} />
        </>
      )}
      {panels.noting ? (
        <NoteField
          sessionId={sessionId}
          pin={pin}
          via={via}
          staged={staged?.note ?? ""}
          limit={noteMaxChars ?? STAGED_LEGACY_NOTE_MAX_CHARS}
        />
      ) : null}
      {asking ? (
        <QuestionField
          sessionId={sessionId}
          pin={pin}
          via={via}
          count={questions.length}
          staged={staged?.questionDraft ?? ""}
        />
      ) : null}
      {draft !== undefined ? (
        <div
          data-question-kept=""
          className="mt-1.5 grid items-start gap-x-1.5 rounded-md border border-dashed border-[var(--app-divider)] px-2 py-1"
          style={{ gridTemplateColumns: "minmax(0, 1fr) 24px" }}
        >
          <span className="min-w-0">
            <span className="block truncate text-[length:var(--text-body)] text-[var(--app-fg)]">
              {draft}
            </span>
            <span className="block text-[length:var(--text-caption)] text-[var(--app-hint)]">
              {staged?.dismiss === true
                ? QUESTION_KEPT_DISMISSED_TEXT
                : QUESTION_KEPT_TEXT}
            </span>
          </span>
          <HoverTooltipButton
            type="button"
            content={QUESTION_KEPT_CLEAR_TOOLTIP}
            aria-label={QUESTION_KEPT_CLEAR_TOOLTIP}
            onClick={() => clearUnsent(sessionId, pin.key, ["question"])}
            className="grid size-6 place-items-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-hover)] hover:text-[var(--app-fg)]"
          >
            <X style={ICON} aria-hidden />
          </HoverTooltipButton>
        </div>
      ) : null}
      {/* #8155: only added questions stand on it, so no field says it. */}
      {closed && !panels.noting && !asking && !staged?.writeIn ? (
        <FieldLine pin={pin} hasWords={questions.length > 0} />
      ) : null}
      {questions.length > 0 ? (
        <ul className="mt-1.5 grid gap-1">
          {questions.map((question, index) => (
            <li
              key={`${index}:${question}`}
              className="grid items-start gap-x-1.5 rounded-md border border-[var(--app-divider)] px-2 py-1"
              style={{ gridTemplateColumns: "minmax(0, 1fr) 24px" }}
            >
              <span className="min-w-0">
                <span className="block whitespace-pre-wrap text-[length:var(--text-body)] text-[var(--app-fg)]">
                  {question}
                </span>
                <span className="block text-[length:var(--text-caption)] text-[var(--app-hint)]">
                  {closed ? "Not sent" : "Goes with your next Submit"}
                </span>
              </span>
              <HoverTooltipButton
                type="button"
                content="Remove this question"
                aria-label="Remove this question"
                onClick={() => removeQuestion(sessionId, pin.key, index)}
                className="grid size-6 place-items-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-hover)] hover:text-[var(--app-fg)]"
              >
                <X style={ICON} aria-hidden />
              </HoverTooltipButton>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
