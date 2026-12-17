// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6768: the Submit dialog's Not sent rows, and the words they keep. Out of
 * `PinsSubmitDialog.tsx` so it stays under the `max-lines` guard (#2077).
 */
import type { CSSProperties, ReactNode } from "react";
import { MessageCircleQuestion, Send, StickyNote, X } from "lucide-react";
import {
  PIN_WORDS_ELSEWHERE_CODE,
  type PinSubmissionResult,
} from "@hapi/protocol";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import {
  PIN_ACTION_CLASS,
  PIN_ACTION_STYLE,
  PinActionButton,
  PinActionRow,
} from "@/components/pins/PinAnswerControls";
import { ACTION_COLLAPSE_RANK } from "@/lib/pins/actionRowFit";
import type { HeldStaged } from "@/lib/pins/submission";
import { unsentWords, useStagedPin } from "@/lib/pins/staging";
import { overLimitReason } from "@/lib/pins/textLimit";
import {
  AFTER_PICK_CODE,
  draftFitsQuestion,
  keepsStaged,
  type HeldAct,
} from "./pinsSubmitRecovery";
import { CopyWords } from "./PinSentAnswers";

const ICON: CSSProperties = { width: "12px", height: "12px" };
/** #6768 R7: why a held choice was left out of the Submit. */
export const HELD_TEXT = "your note is empty";
/** #6969 (E1): why a pin was left for the next Submit. */
export const MESSAGE_FULL_TEXT =
  "too long to go with the others; it goes in your next Submit";
/** #6994 (R2): why Submit held a pin whose answer would settle it. */
export const WORDS_UNSENT_TEXT =
  "you typed words on this pin that are not part of your answer";

/**
 * #6969 (R-4): why a long note waits when the session's list could not be read,
 * so its note limit is not known; never a number the counter did not show.
 */
export function noteLimitUnreadText(limit: number): string {
  return `this session's note limit could not be read, so a note over ${limit.toLocaleString("en-US")} waits`;
}

/** Why Submit held a pin back (#6768 R7, #6969 R3 and E1). */
export function heldReasonText(row: HeldStaged): string {
  switch (row.reason) {
    case "note_empty":
      return HELD_TEXT;
    case "note_too_long":
      return row.unread
        ? noteLimitUnreadText(row.limit)
        : overLimitReason(row.over, row.limit, "note");
    case "write_in_too_long":
      return overLimitReason(row.over, row.limit, "answer");
    case "message_full":
      return MESSAGE_FULL_TEXT;
    case "words_unsent":
      return WORDS_UNSENT_TEXT;
  }
}

/**
 * The pins a Submit will not send: each dropped row with the server's reason,
 * then each held pin (#6768 R7, #6969). A dropped pin whose staged entry carries a
 * note or questions shows them under its row (R6), except an entry the Submit
 * keeps staged (`keepsStaged`), which goes again with its note. In the empty
 * phase Clear these forgets every row, so a kept row shows its words there,
 * with Copy and no Clear of its own. #6969: a pin held for a text over its
 * limit, or for a full message, shows its whole words the same way, with Copy
 * and Clear, because the operator shortens them or forgets them here. The pin
 * is still open, so its Clear forgets only the words it names and keeps the
 * choice staged (ruling B2), and the dialog checks again at once.
 */
export function DroppedRows(props: {
  sessionId: string;
  rows: readonly PinSubmissionResult[];
  held?: readonly HeldStaged[];
  titleOf: (key: string) => string;
  /** Forget one pin's staged entry, releasing any pick it held. */
  onClear: (key: string) => void;
  /**
   * Act on a held pin's words, then check again (#6969 review F1): forget
   * them (B2), or #6994 (R2, R3) add them as the note or a question, or forget
   * only the drafts.
   */
  onClearHeld: (key: string, act?: HeldAct) => void;
  /** The empty phase: Clear these forgets kept rows too (#6768 review 1e09b712). */
  forgetsKept?: boolean;
  /** #6994 (RM14): a Submit is pending or its outcome unknown, so its words stay as they are. */
  heldLocked?: boolean;
  /**
   * #6994 (round 11): false in the phase where an older node refused fields,
   * whose held pins offer no Send without them: it adds `wordsNotSent`, which
   * such a node also refuses.
   */
  releaseHeld?: boolean;
}) {
  const held = props.held ?? [];
  if (props.rows.length === 0 && held.length === 0) return null;
  return (
    <div className="mt-2">
      <div className="text-[length:var(--text-caption)] font-semibold uppercase tracking-wide text-[var(--app-hint)]">
        Not sent
      </div>
      <ul>
        {props.rows.map((row, index) => (
          <li
            key={`${row.key}:${index}`}
            className="border-b border-[var(--app-divider)]"
          >
            <div className="flex min-h-7 items-center gap-1.5">
              <FadeTruncate className="flex-1">
                {props.titleOf(row.key)}
              </FadeTruncate>
              {row.code === PIN_WORDS_ELSEWHERE_CODE ? null : (
                <span className="shrink-0 text-[var(--app-hint)]">
                  {row.reason ?? "dropped"}
                </span>
              )}
            </div>
            {/* #6994 (PR-C, D1): a held row's reason is a sentence, so it
                goes on its own line under the title, as a sent row's caption
                does; beside the title it took the row and was cut at 393. */}
            {row.code === PIN_WORDS_ELSEWHERE_CODE ? (
              <span className="block text-[length:var(--text-caption)] text-[var(--app-hint)]">
                {row.reason ?? "dropped"}
              </span>
            ) : null}
            {keepsStaged(row) && !props.forgetsKept ? null : (
              <UnsentNote
                sessionId={props.sessionId}
                pinKey={row.key}
                onClear={keepsStaged(row) ? undefined : props.onClear}
              />
            )}
            {row.code === PIN_WORDS_ELSEWHERE_CODE &&
            props.releaseHeld !== false ? (
              // #6994 (PR-C, R16): the words are on the other device, address,
              // or tab, so the one action here leaves them there and says so.
              <div className="flex justify-end pb-1">
                <PinActionButton
                  rank={ACTION_COLLAPSE_RANK.save}
                  content="Send your answer without the words typed on another device, address, or tab; send them from there, and the session is told words were not sent"
                  disabled={props.heldLocked === true}
                  onClick={() =>
                    props.onClearHeld(
                      row.key,
                      `elsewhere:${row.wordsChars ?? 1}`
                    )
                  }
                  icon={<Send style={ICON} aria-hidden />}
                  label="Send without them"
                />
              </div>
            ) : null}
          </li>
        ))}
        {held.map(row =>
          row.reason === "note_empty" ? (
            <li
              key={`held:${row.key}`}
              className="flex min-h-7 items-center gap-1.5 border-b border-[var(--app-divider)]"
            >
              <FadeTruncate className="flex-1">
                {props.titleOf(row.key)}
              </FadeTruncate>
              <span className="shrink-0 text-[var(--status-warn)]">
                {HELD_TEXT}
              </span>
            </li>
          ) : (
            <li
              key={`held:${row.key}`}
              className="border-b border-[var(--app-divider)]"
            >
              {/* The reason is a sentence; where it does not fit beside a
                  12rem title (a phone, and the long reasons at any width), it
                  goes under the title and wraps, rather than cutting the title
                  to a few letters or running past the edge (#6969). */}
              <div className="flex min-h-7 flex-wrap items-center gap-x-1.5">
                <FadeTruncate className="min-w-[min(12rem,100%)] flex-1">
                  {props.titleOf(row.key)}
                </FadeTruncate>
                <span className="min-w-0 text-[var(--status-warn)]">
                  {heldReasonText(row)}
                </span>
              </div>
              {row.reason === "words_unsent" ? (
                <HeldWords
                  sessionId={props.sessionId}
                  pinKey={row.key}
                  locked={props.heldLocked === true}
                  onAct={props.onClearHeld}
                  release={props.releaseHeld}
                />
              ) : (
                <UnsentNote
                  sessionId={props.sessionId}
                  pinKey={row.key}
                  onClear={props.onClearHeld}
                />
              )}
            </li>
          )
        )}
      </ul>
    </div>
  );
}

/**
 * #6768 R6 (ruling 1A): the note and questions staged on a pin the Submit cannot
 * send. They stay on this device, shown in full, until the operator copies
 * them somewhere or clears them; nothing forgets them for him. Reads the live
 * entry, so a Clear, or an edit made elsewhere, shows at once. #6969 (R-2): a
 * question typed but not added is shown too, put in Copy, and named in Clear,
 * so Clear never forgets words the row did not show.
 */
export function UnsentNote(props: {
  sessionId: string;
  pinKey: string;
  /** Absent: no Clear, because the entry is not this row's to forget. */
  onClear?: (key: string) => void;
  /**
   * #6994 (R2, R8): only the drafts no Submit sends (a write-in not chosen, a
   * question not added) are shown, copied and named, so Clear, which then
   * forgets only them, never names the note or a chosen answer (RM5).
   */
  drafts?: boolean;
  /** The footer's words; "Kept on this device" by default. */
  label?: string;
  /** #6994 (R2): the row's own actions, before Copy. */
  actions?: ReactNode;
  /** #6994 (RM14): Clear is shown but off, while a Submit is pending. */
  disabled?: boolean;
}) {
  const entry = useStagedPin(props.sessionId, props.pinKey);
  const unsent = props.drafts ? unsentWords(entry) : null;
  const note = !props.drafts && entry?.note?.trim() ? entry.note : undefined;
  const questions = props.drafts ? [] : (entry?.questions ?? []);
  // #6803 (R11): write-in words are kept like a note, chosen or a draft.
  const writeIn = props.drafts
    ? unsent?.writeIn
    : entry?.writeIn?.trim()
      ? entry.writeIn
      : undefined;
  const draft = props.drafts
    ? unsent?.questionDraft
    : entry?.questionDraft?.trim()
      ? entry.questionDraft
      : undefined;
  if (!writeIn && !note && questions.length === 0 && !draft) return null;
  const what = joinWords([
    writeIn
      ? entry?.writeInChosen === true
        ? "own answer"
        : "draft answer"
      : null,
    note ? "note" : null,
    questions.length > 0 ? "questions" : null,
    draft ? "draft question" : null,
  ]);
  const words = [writeIn, note, ...questions, draft]
    .filter(Boolean)
    .join("\n\n");
  return (
    <div className="mb-1.5 rounded-md bg-[var(--app-subtle-bg)] px-2 py-1 text-[length:var(--text-caption)]">
      {writeIn ? (
        <div
          data-testid="unsent-writein-text"
          className="whitespace-pre-wrap break-words text-[var(--app-fg)]"
        >
          {writeIn}
        </div>
      ) : null}
      {note ? (
        <div
          data-testid="unsent-note-text"
          className={`whitespace-pre-wrap break-words text-[var(--app-fg)]${
            writeIn ? " mt-1" : ""
          }`}
        >
          {note}
        </div>
      ) : null}
      {questions.length > 0 || draft ? (
        <ul className={note || writeIn ? "mt-1 grid gap-0.5" : "grid gap-0.5"}>
          {questions.map((question, index) => (
            <li
              key={`${index}:${question}`}
              className="flex items-start gap-1 text-[var(--app-fg)]"
            >
              <MessageCircleQuestion
                style={ICON}
                className="mt-0.5 shrink-0 text-[var(--app-hint)]"
                aria-hidden
              />
              <span className="min-w-0 whitespace-pre-wrap break-words">
                {question}
              </span>
            </li>
          ))}
          {draft ? (
            <li
              data-testid="unsent-question-draft"
              className="flex items-start gap-1 text-[var(--app-fg)]"
            >
              <MessageCircleQuestion
                style={ICON}
                className="mt-0.5 shrink-0 text-[var(--app-hint)]"
                aria-hidden
              />
              <span className="min-w-0 whitespace-pre-wrap break-words">
                <span className="text-[var(--app-hint)]">
                  Draft, not added:{" "}
                </span>
                {draft}
              </span>
            </li>
          ) : null}
        </ul>
      ) : null}
      <PinActionRow className="mt-1">
        <FadeTruncate className="flex-1 text-[var(--app-hint)]">
          {props.label ?? "Kept on this device"}
        </FadeTruncate>
        {props.actions}
        <CopyWords text={words} label={`Copy your ${what}`} />
        {props.onClear ? (
          <HoverTooltipButton
            type="button"
            content={`Forget your ${what} on this device`}
            aria-label={`Clear your ${what}`}
            disabled={props.disabled}
            onClick={() => props.onClear?.(props.pinKey)}
            className={`shrink-0 ${PIN_ACTION_CLASS}`}
            style={PIN_ACTION_STYLE}
          >
            <X style={ICON} aria-hidden />
            Clear
          </HoverTooltipButton>
        ) : null}
      </PinActionRow>
    </div>
  );
}

/** #6994 (Task 14), defined in pinsSubmitRecovery since round 12. */
export { AFTER_PICK_CODE };

/** #6969 (review F2): the words that say a sent pin's typed question stays. */
export const SENT_DRAFT_TEXT =
  "Your question was not added, so it is not sent: ";
/** #6994 (item 2a): the words that say a sent pin's unchosen own answer stays. */
export const SENT_DRAFT_ANSWER_TEXT =
  "Your own answer was not chosen, so it is not sent: ";

/**
 * #6969 (closer review F2), #6994 (item 2a): the drafts typed on a pin this
 * Submit sends that the Submit does not carry: a question not added, and an own
 * answer not chosen. Sending can close the pin, and both boxes show only on an
 * open pin, so each draft is named here, in full and with Copy, before Send.
 * Reads the live entry, so adding, choosing or clearing it shows at once. A pin
 * held for its words (#6994 R1) lists them in its held row, once (RM14).
 * #6994 (PR-B, Task 14): a pin the automatic pick already answered says so,
 * with the node's reason, because only the words go.
 */
export function SentDraftWords(props: {
  sessionId: string;
  pinKey: string;
  held?: readonly HeldStaged[];
  result?: { code?: string; reason?: string };
}) {
  const staged = unsentWords(useStagedPin(props.sessionId, props.pinKey));
  const unsent = props.held?.some(
    row => row.key === props.pinKey && row.reason === "words_unsent"
  )
    ? null
    : staged;
  const afterPick =
    props.result?.code === AFTER_PICK_CODE ? props.result.reason : undefined;
  if (!unsent && afterPick === undefined) return null;
  return (
    <>
      {afterPick !== undefined ? (
        <span
          data-testid="sent-after-pick"
          className="block text-[length:var(--text-caption)] text-[var(--status-warn)]"
        >
          {afterPick}
        </span>
      ) : null}
      {unsent?.writeIn !== undefined ? (
        <SentDraft
          testId="sent-writein-draft"
          lead={SENT_DRAFT_ANSWER_TEXT}
          text={unsent.writeIn}
          label="Copy your draft answer"
        />
      ) : null}
      {unsent?.questionDraft !== undefined ? (
        <SentDraft
          testId="sent-question-draft"
          lead={SENT_DRAFT_TEXT}
          text={unsent.questionDraft}
          label="Copy your draft question"
        />
      ) : null}
    </>
  );
}

function SentDraft(props: {
  testId: string;
  lead: string;
  text: string;
  label: string;
}) {
  return (
    <div className="mt-0.5 flex min-w-0 items-start gap-1 text-[length:var(--text-caption)]">
      <span
        data-testid={props.testId}
        className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--app-fg)]"
      >
        <span className="text-[var(--status-warn)]">{props.lead}</span>
        {props.text}
      </span>
      <CopyWords text={props.text} label={props.label} />
    </div>
  );
}

/**
 * #6994 (R2, R3, S2): a pin Submit held because its answer would settle it
 * while words typed on it stay unsent. The words show in full, with Copy, and
 * what can be done with them: Add question for a question draft that fits one,
 * else Add as note (which takes every draft), Send without them (PR-B: the pin
 * goes with `wordsNotSent`, and the words stay on this device), and Clear,
 * which forgets only the drafts. Built from the staged entry, so it works when
 * the dialog does not hold the pin, and off while a Submit is pending (RM14).
 */
function HeldWords(props: {
  sessionId: string;
  pinKey: string;
  locked: boolean;
  onAct: (key: string, act: HeldAct) => void;
  /** False where the node refuses `wordsNotSent`, so the words cannot be left. */
  release?: boolean;
}) {
  const entry = useStagedPin(props.sessionId, props.pinKey);
  const asQuestion = draftFitsQuestion(entry);
  const asNote = unsentWords(entry)?.writeIn !== undefined || !asQuestion;
  const button = (
    act: HeldAct,
    icon: ReactNode,
    label: string,
    tip: string
  ) => (
    <PinActionButton
      rank={
        ACTION_COLLAPSE_RANK[
          act === "note" ? "note" : act === "release" ? "save" : "ask"
        ]
      }
      content={tip}
      disabled={props.locked}
      onClick={() => props.onAct(props.pinKey, act)}
      icon={icon}
      label={label}
    />
  );
  return (
    <UnsentNote
      sessionId={props.sessionId}
      pinKey={props.pinKey}
      drafts
      label="Not part of your answer"
      disabled={props.locked}
      onClear={key => props.onAct(key, "drafts")}
      actions={
        <>
          {asQuestion
            ? button(
                "question",
                <MessageCircleQuestion style={ICON} aria-hidden />,
                "Add question",
                "Add your typed question to this pin, so it goes with your answer"
              )
            : null}
          {asNote
            ? button(
                "note",
                <StickyNote style={ICON} aria-hidden />,
                "Add as note",
                "Add the words to this pin's note, so they go with your answer"
              )
            : null}
          {props.release !== false
            ? button(
                "release",
                <Send style={ICON} aria-hidden />,
                "Send without them",
                "Send your answer without these words; they stay on this device, and the session is told words were not sent"
              )
            : null}
        </>
      }
    />
  );
}

/**
 * #6994 (PR-B, Task 7, SR8): the pins an older node refused only for their
 * `wordsNotSent`. Each shows its unsent words with Add as note and a Clear that
 * forgets only them (the note stays), and the dialog then checks again.
 */
export function RefusedUnsentRows(props: {
  sessionId: string;
  keys: readonly string[];
  titleOf: (key: string) => string;
  locked: boolean;
  onAct: (key: string, act: HeldAct) => void;
}) {
  return props.keys.map(key => (
    <div key={key} className="mt-2" data-testid="refused-unsent-row">
      <FadeTruncate className="block font-semibold">
        {props.titleOf(key)}
      </FadeTruncate>
      <HeldWords
        sessionId={props.sessionId}
        pinKey={key}
        locked={props.locked}
        onAct={props.onAct}
        release={false}
      />
    </div>
  ));
}

/** "own answer", "own answer and note", "draft answer, note, and questions". */
function joinWords(parts: readonly (string | null)[]): string {
  const words = parts.filter((part): part is string => part !== null);
  if (words.length <= 2) return words.join(" and ");
  return `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}
