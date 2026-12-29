// SPDX-License-Identifier: AGPL-3.0-only
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FC,
  type ReactNode,
} from "react";
import { Copy, Star, TextAlignStart, X } from "lucide-react";
import { answerOnRecord, hasPinTextOnly, pinTextOnly } from "@hapi/protocol";
import { SimpleMarkdown } from "@/components/SimpleMarkdown";
import {
  DecisionOptions,
  WriteInKeptBlock,
} from "@/components/pins/DecisionOptions";
import { PinEvidenceList } from "@/components/pins/PinEvidence";
import {
  PinChatButton,
  PinFilesLine,
  PinIssuesLine,
  PinSaveButton,
  usePinMarkdownProps,
} from "@/components/pins/PinLinks";
import { PinTextView } from "@/components/pins/PinTextView";
import { StepsList } from "@/components/pins/StepsList";
import {
  isAnswerablePin,
  isChoosablePin,
  PinActionButton,
  PinActionRow,
  PinAnswerButtons,
  PinAnswerFields,
  useAnswerPanels,
  WriteInField,
  WriteInKeptCaption,
} from "@/components/pins/PinAnswerControls";
import { PinDeadlineLine } from "@/components/pins/PinDeadlineLine";
import { PinIdControl } from "@/components/pins/PinIdControl";
import { PinSentAnswers } from "@/components/pins/PinSentAnswers";
import {
  isDismissablePin,
  PinDismissAction,
  useDismissStaging,
  WillDismissLine,
} from "@/components/pins/PinDismissAction";
import { usePinsContext } from "@/components/pins/pinsShared";
import { HoverTooltip } from "@/components/ui/tooltip";
import {
  DetectedPinBody,
  isDetectedPinKey,
  isPromptPinKey,
  PromptPinBody,
} from "@/components/pins/ReservedPinParts";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";
import {
  COMPLETED_STATUSES,
  isPinNew,
  mootNotice,
  mootSentence,
  orderedOptions,
  type PinViewModel,
} from "@/lib/pins/ledger";
import { ACTION_COLLAPSE_RANK } from "@/lib/pins/actionRowFit";
import { flushNoteDrafts } from "@/lib/pins/noteDrafts";
import {
  chooseWriteIn,
  clearUnsent,
  clearWords,
  getStagedPins,
  hasChosenWriteIn,
  stageChoice,
  unsentWords,
  useStagedPin,
  useStepTicks,
} from "@/lib/pins/staging";

/** SimpleMarkdown that skips re-parsing while its text is unchanged (#4110). */
const PinMarkdown = memo(SimpleMarkdown);

const ACTION_ICON: CSSProperties = { width: "12px", height: "12px" };

export type PinBodyProps = {
  model: PinViewModel;
  sessionId: string;
  /** Where the body renders: the Pins tab, or D's inline chat card. */
  mode: "tab" | "chat";
};

/** #6927: no ticks, for the read-only steps of a pin of another kind. */
const NO_TICKS: ReadonlySet<string> = new Set();
/** #6927 (R2): above a steps pin's options, which are answered in the chat. */
export const STEPS_CHOICES_CAPTION = "Type one of these in the chat to answer";
/** #6927 (R4): above the Text view when it opened because it holds more. */
export const TEXT_ONLY_CAPTION = "More of this pin is only in its text";

/**
 * #6927 (R3): a pin's rationale, "Why <recommended>:" or "Why:", on every kind
 * that carries one. It was the decision body's own line.
 */
function PinRationaleLine(props: { pin: PinViewModel["pin"] }) {
  const { pin } = props;
  if (!pin.rationale) return null;
  return (
    <div
      className="mt-2 grid gap-x-1.5 text-[length:var(--text-body-dense)] text-[var(--app-fg)]"
      style={{ gridTemplateColumns: "16px minmax(0, 1fr)" }}
    >
      <Star
        style={{ width: "13px", height: "13px", marginTop: "1px" }}
        className="text-[var(--app-accent)]"
        aria-hidden
      />
      <span>
        <b>{pin.recommended ? `Why ${pin.recommended}:` : "Why:"}</b>{" "}
        {pin.rationale}
      </span>
    </div>
  );
}

/**
 * Read-only options when present (`PinDetail` renders the context above every
 * body), then the rationale. Text is the full fallback.
 */
export function GenericPinBody(props: PinBodyProps) {
  const { model } = props;
  return (
    <>
      {model.options.length > 0 ? (
        <DecisionOptions
          options={orderedOptions(model)}
          recommendedId={model.pin.recommended}
        />
      ) : null}
      <PinRationaleLine pin={model.pin} />
    </>
  );
}

/**
 * Decision and variants pins (#6450 answers both by choice, KD12): an open pin
 * stages the chosen option; a closed or server-owned one is read-only, and so
 * is one with a dismissal staged (#6539). #8155: a closed pin a list kept draws
 * the same tree with its options locked, so its own-answer field stays.
 */
function DecisionBody(props: PinBodyProps) {
  const { model } = props;
  const { pin } = model;
  const { sessionId, via } = usePinsContext();
  const staged = useStagedPin(sessionId, pin.key);
  const name = useId();
  const writeInHint = useId();
  const options = orderedOptions(model);
  // #6803: no words yet on a chosen write-in, so the row says what sending needs.
  const writeInEmpty = !staged?.writeIn?.trim();
  const closed = COMPLETED_STATUSES.has(pin.status);
  const choosable = closed ? options.length > 0 : isChoosablePin(model);
  // #6994 (RM4): forgets the field's own text, so its Clear is not undone.
  const discardWriteIn = useRef<(() => void) | null>(null);
  const field = (
    <WriteInField
      sessionId={sessionId}
      pin={pin}
      via={via}
      staged={staged?.writeIn ?? ""}
      describedBy={writeInEmpty && !closed ? writeInHint : undefined}
      discardRef={discardWriteIn}
    />
  );
  // #6994 (R7): words typed under Something else and not chosen stay on screen.
  const unsent = choosable && unsentWords(staged)?.writeIn !== undefined;
  // #8155: the field stood on screen when the pin was last open, or has held
  // words since; emptying it on a closed pin must not take it away.
  const stood = useRef(false);
  if (!closed) stood.current = unsent || staged?.writeInChosen === true;
  else if (!writeInEmpty) stood.current = true;
  const kept =
    closed && stood.current ? (
      <></>
    ) : unsent ? (
      <WriteInKeptCaption
        onClear={() => {
          discardWriteIn.current?.();
          clearUnsent(sessionId, pin.key, ["own-answer"]);
        }}
      />
    ) : undefined;
  return (
    <>
      {choosable && staged?.dismiss !== true ? (
        <DecisionOptions
          options={options}
          recommendedId={pin.recommended}
          selectedId={closed ? answerOnRecord(pin)?.option : staged?.choice}
          disabled={closed}
          name={name}
          onSelect={id => {
            const option = options.find(o => o.id === id);
            if (!option) return;
            // #6994 (SR3): words still inside a composition stage first, so
            // they stay a draft on screen instead of leaving with the field.
            flushNoteDrafts();
            stageChoice(sessionId, pin, option, via);
          }}
          writeIn={{
            selected: !closed && staged?.writeInChosen === true,
            onSelect: () => chooseWriteIn(sessionId, pin, via),
            empty: writeInEmpty,
            hintId: writeInHint,
            field,
            kept,
          }}
        />
      ) : (
        <>
          <DecisionOptions options={options} recommendedId={pin.recommended} />
          {/* #6994 (RM3): a staged dismissal keeps the words, so they show. */}
          {kept ? <WriteInKeptBlock field={field} kept={kept} /> : null}
        </>
      )}
      <PinRationaleLine pin={pin} />
      {/* #6452: when the pin decides itself if left unanswered. */}
      <PinDeadlineLine model={model} />
    </>
  );
}

function StepsBody(props: PinBodyProps) {
  const { model, sessionId } = props;
  const { via } = usePinsContext();
  const { checked, toggle } = useStepTicks(
    sessionId,
    model.pin,
    model.steps.map(step => step.id),
    via
  );
  // #6539: a pin the operator chose to dismiss takes no ticks.
  const dismissed = useStagedPin(sessionId, model.pin.key)?.dismiss === true;
  return (
    <>
      <StepsList
        steps={model.steps}
        checked={checked}
        onToggle={isAnswerablePin(model.pin) && !dismissed ? toggle : undefined}
      />
      {/* #6927 (R2): a steps pin's options are its choices to type in the
          chat. They are read-only: only decision and variants pins are
          answered by a choice here (`ANSWERABLE_KINDS`), and each id is the
          words to type, tap-to-copy. */}
      {model.options.length > 0 ? (
        <>
          <div
            data-pin-chat-choices=""
            className="mt-2 text-[length:var(--text-caption)] text-[var(--app-hint)]"
          >
            {STEPS_CHOICES_CAPTION}
          </div>
          <DecisionOptions
            options={orderedOptions(model)}
            recommendedId={model.pin.recommended}
            copyIds
          />
        </>
      ) : null}
      <PinRationaleLine pin={model.pin} />
    </>
  );
}

/**
 * #6449: body renderers by kind. Bodies take no route params, so D's inline
 * chat card can mount them. Variants, review, detected, and unknown kinds use
 * `GenericPinBody` until their sub-issues add renderers.
 */
export const pinBodyRenderers: Partial<Record<string, FC<PinBodyProps>>> = {
  decision: DecisionBody,
  // Answered by choice (#6450); K (#6457) replaces it with the sandboxed body.
  variants: DecisionBody,
  steps: StepsBody,
};

/**
 * #6455: a server-owned pin's body is chosen by its key before its kind: a
 * mirrored prompt is answered where it was asked, and a Detected pin can only
 * be dismissed.
 */
function pinBodyFor(pin: { key: string; kind: string }): FC<PinBodyProps> {
  if (isPromptPinKey(pin.key)) return PromptPinBody;
  if (isDetectedPinKey(pin.key)) return DetectedPinBody;
  return pinBodyRenderers[pin.kind] ?? GenericPinBody;
}

export const KEPT_WORDS_COPY = "Copy words";
export const KEPT_WORDS_CLEAR = "Clear words";

/**
 * #8155: what a closed pin that keeps its words offers in place of its answer
 * buttons. Both stage what a field still holds first. Copy takes nothing away;
 * Clear forgets the words, and the pin goes to Completed.
 */
function KeptWordsActions(props: { pin: PinViewModel["pin"] }) {
  const { key } = props.pin;
  const { sessionId } = usePinsContext();
  const { copied, copy } = useCopyToClipboard();
  return (
    <>
      <PinActionButton
        rank={ACTION_COLLAPSE_RANK.ask}
        content="Copy the words you typed on this pin"
        aria-label={KEPT_WORDS_COPY}
        onClick={() => {
          flushNoteDrafts();
          const words = getStagedPins(sessionId)[key];
          const text = [
            words?.writeIn,
            words?.note,
            ...(words?.questions ?? []),
            words?.questionDraft,
          ]
            .filter(part => part?.trim())
            .join("\n\n");
          if (text) void copy(text);
        }}
        icon={<Copy style={ACTION_ICON} aria-hidden />}
        label={copied ? "Copied" : KEPT_WORDS_COPY}
      />
      <PinActionButton
        rank={ACTION_COLLAPSE_RANK.clear}
        content="Forget the words you typed on this pin; it goes to Completed"
        aria-label={KEPT_WORDS_CLEAR}
        onClick={() => {
          (document.activeElement as HTMLElement | null)?.blur();
          flushNoteDrafts();
          clearWords(sessionId, key);
        }}
        icon={<X style={ACTION_ICON} aria-hidden />}
        label={KEPT_WORDS_CLEAR}
      />
    </>
  );
}

/**
 * #6449: an expanded pin (mockup v6 :288-318, :704-728): its context as
 * markdown, its body, its evidence, the "cannot be shown" line when parts were
 * dropped, and the actions row. Opening a new pin marks its revision seen once.
 * #6453: issue references in the context open the issue viewer; the Files and
 * Issues lines follow the evidence; Save and In chat sit in the actions row,
 * from the pin itself rather than `actions`, so a completed pin has them too.
 * #6539: the actions row is one line at every width (`PinActionRow`), and an
 * open ordinary pin ends it with Dismiss, or Undo once a dismissal is staged.
 * #8155: a closed pin without a `summary` is one a list kept for its words: its
 * fields stay, and Copy words and Clear words take the answer buttons' place.
 */
export function PinDetail(props: {
  model: PinViewModel;
  /** Extra actions before Text (a slot for later sub-issues). */
  actions?: ReactNode;
  /** Replaces the context for a completed pin's summary line. */
  summary?: ReactNode;
  mode?: "tab" | "chat";
  /**
   * #6458 (TITLE-D): shown at the right end of the facts line; the pin row
   * moves its signals here while its title wraps. A pin with no ID then gets
   * a facts line with only these.
   */
  factsEnd?: ReactNode;
}) {
  const { model, actions, summary, factsEnd } = props;
  const { pin } = model;
  const { sessionId, markSeen } = usePinsContext();
  // #6927 (R4, Matt's Q1 ruling): Text opens by default when the pin is
  // degraded or its plainText holds a link or a line no drawn part carries. The
  // default follows the pin's revision until the operator presses Text; a press
  // is theirs, and a re-render never undoes it. A server-made prompt: or
  // detected: pin draws its own body, which the rule does not read (a prompt
  // pin's plainText repeats "waiting for your answer in the chat"), so only a
  // degraded one opens Text by default.
  const [textChoice, setTextChoice] = useState<boolean | null>(null);
  const textByDefault = useMemo(
    () =>
      summary === undefined &&
      (model.degraded ||
        (!isPromptPinKey(model.pin.key) &&
          !isDetectedPinKey(model.pin.key) &&
          hasPinTextOnly(
            pinTextOnly({
              title: model.pin.title,
              context: model.pin.context,
              rationale: model.pin.rationale,
              options: model.options,
              steps: model.steps,
              evidence: model.evidence,
              plainText: model.pin.plainText,
            })
          ))),
    [model, summary]
  );
  const showText = textChoice ?? textByDefault;
  const panels = useAnswerPanels();
  const Body = pinBodyFor(pin);
  // #6927 (R1): steps on a pin of another kind draw as a read-only list.
  const readOnlySteps =
    summary === undefined &&
    model.steps.length > 0 &&
    pin.kind !== "steps" &&
    !isPromptPinKey(pin.key) &&
    !isDetectedPinKey(pin.key);
  const answerable = summary === undefined && isAnswerablePin(pin);
  const closed = summary === undefined && COMPLETED_STATUSES.has(pin.status);
  const staged = useStagedPin(sessionId, pin.key);
  // #6803: a chosen write-in with words answers the pin again, as a choice does.
  const moot =
    staged?.choice === undefined && !hasChosenWriteIn(staged)
      ? mootNotice(pin)
      : undefined;
  const markdown = usePinMarkdownProps();
  const dismissable = summary === undefined && isDismissablePin(pin);
  const dismissal = useDismissStaging(pin);
  const { asking, toggleAsk, openAsk, openNote } = panels;

  // #6539: a question cannot go with a dismissal, so staging one closes an open
  // question field for good (Undo does not re-open it).
  useEffect(() => {
    if (!closed && dismissal.staged && asking) toggleAsk();
  }, [closed, dismissal.staged, asking, toggleAsk]);

  // #8155: a closed pin has no Ask or Note button, so its words open their
  // field themselves, and nothing shuts it again under the operator.
  const hasNote = Boolean(staged?.note);
  const hasDraft = Boolean(staged?.questionDraft);
  useEffect(() => {
    if (closed && hasNote) openNote();
    if (closed && hasDraft) openAsk();
  }, [closed, hasNote, hasDraft, openNote, openAsk]);

  useEffect(() => {
    if (isPinNew(pin)) markSeen(pin);
  }, [pin, markSeen]);

  return (
    <div
      id={`pin-detail-${pin.key}`}
      className="pins-detail bg-[var(--app-subtle-bg)]"
    >
      {/* #6574 (Matt's pick C): the facts line opens every pin that has an ID, on
          every surface that renders this detail. One line: the revision and key
          truncate, the ID chip never does. Inside the pin's own box (R18).
          #6458 (TITLE-D): `factsEnd` sits at its right end and never shrinks. */}
      {pin.pinId || factsEnd ? (
        <div className="pins-facts mb-1.5 flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[length:var(--text-caption)] text-[var(--app-hint)]">
          {pin.pinId ? (
            <>
              <PinIdControl pinId={pin.pinId} form="chip" />
              <HoverTooltip content="The pin's revision and the key its agent gave it">
                <span className="min-w-0 truncate">
                  Revision {pin.revision} · key {pin.key}
                </span>
              </HoverTooltip>
            </>
          ) : null}
          {factsEnd ? (
            <span data-pin-facts-end="" className="ml-auto flex flex-none">
              {factsEnd}
            </span>
          ) : null}
        </div>
      ) : null}
      {summary ?? null}
      {moot ? (
        <div className="mb-1.5 text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
          {mootSentence(moot)}
        </div>
      ) : null}
      {summary === undefined && pin.context ? (
        <PinMarkdown
          content={pin.context}
          className="mb-1.5 text-[length:var(--text-body)] text-[var(--app-fg)]"
          remarkPlugins={markdown.remarkPlugins}
          components={markdown.components}
        />
      ) : null}
      {summary === undefined ? (
        <Body model={model} sessionId={sessionId} mode={props.mode ?? "tab"} />
      ) : null}
      {readOnlySteps ? (
        <StepsList variant="list" steps={model.steps} checked={NO_TICKS} />
      ) : null}
      {summary === undefined ? (
        <>
          <PinEvidenceList
            sessionId={sessionId}
            evidence={model.evidence}
            revision={pin.revision}
          />
          <PinFilesLine pin={pin} />
          <PinIssuesLine pin={pin} />
        </>
      ) : null}
      {/* #6927 (R4): what the operator must read comes before the answer
          buttons, so Text sits above the action row in both states. */}
      {showText ? (
        <>
          {textChoice === null ? (
            <div
              data-pin-text-only=""
              className="mt-2 text-[length:var(--text-caption)] text-[var(--app-hint)]"
            >
              {TEXT_ONLY_CAPTION}
            </div>
          ) : null}
          <PinTextView text={pin.plainText} />
        </>
      ) : null}
      {model.degraded ? (
        <div className="mt-2 text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
          Some parts of this pin cannot be shown; see Text.
        </div>
      ) : null}
      {dismissable ? <WillDismissLine flow={dismissal} /> : null}
      <PinActionRow className="mt-2">
        {answerable ? <PinAnswerButtons model={model} panels={panels} /> : null}
        {closed ? <KeptWordsActions pin={pin} /> : null}
        <PinSaveButton pin={pin} />
        {actions}
        <PinActionButton
          rank={ACTION_COLLAPSE_RANK.text}
          content="Show the plain-text version every pin carries"
          aria-pressed={showText}
          onClick={() => setTextChoice(!showText)}
          icon={<TextAlignStart style={ACTION_ICON} aria-hidden />}
          label="Text"
        />
        <PinChatButton pin={pin} />
        {dismissable ? <PinDismissAction flow={dismissal} /> : null}
      </PinActionRow>
      {dismissable ? dismissal.dialog : null}
      {answerable || closed ? (
        <PinAnswerFields model={model} panels={panels} />
      ) : null}
      {/* #6803 (R1): what was sent on this pin that left it open. */}
      {answerable ? <PinSentAnswers pin={pin} /> : null}
    </div>
  );
}
