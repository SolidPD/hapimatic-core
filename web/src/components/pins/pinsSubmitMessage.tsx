// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Submit dialog's handling of the operator's own message: what they typed
 * in the prompt field, sent right after the answers as a chat message of its
 * own (#7440; `@/lib/pins/promptAttach`) or inside the answers message (#7754).
 * The session's node says in its answer when it is a message of its own
 * (`messageApart`), and the dialog's words follow it. Out of
 * `PinsSubmitDialog.tsx` so the component stays under the `max-lines` guard
 * (#2077).
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  PIN_MESSAGE_UNSUPPORTED_CODE,
  type PinSubmissionRequest,
  type PinSubmissionResponse,
} from "@hapi/protocol";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import { makeSubmissionId } from "@/lib/pins/submission";
import { getStagedPins, type StagedPins } from "@/lib/pins/staging";
import {
  AFTER_PICK_CODE,
  droppedKeysOf,
  refusalOf,
  sentKeepUnsent,
} from "./pinsSubmitRecovery";
import { sentToastText } from "./pinsSubmitText";

/** The answers of a request, without the operator's words. */
function withoutWords(request: PinSubmissionRequest): PinSubmissionRequest {
  const { message: _words, ...answers } = request;
  return answers;
}

/**
 * The request for one target: the session (no `deliverTo`) or its Project
 * Manager. A relay goes to another session's chat, so the operator's own
 * words, typed to this one, never go with it.
 */
export function requestFor(
  request: PinSubmissionRequest | null | undefined,
  target: string | null
): PinSubmissionRequest | null {
  if (!request) return null;
  const { deliverTo: _previous, ...rest } = request;
  return target ? { ...withoutWords(rest), deliverTo: target } : rest;
}

/**
 * The operator's words a delivered Submit carried, or undefined. The request
 * carrying them is not enough: a Submit can succeed without sending a message
 * at all (only saves the agent already had), and the answers can go without
 * his message, so the server says whether his went (`messageDelivered`), and
 * the prompt field drops its words only on that.
 */
export function deliveredWords(
  request: PinSubmissionRequest | null | undefined,
  result: Pick<PinSubmissionResponse, "messageDelivered">
): string | undefined {
  return result.messageDelivered === true ? request?.message : undefined;
}

/** The session's node predates a message with the answers; nothing was sent. */
export function isMessageRefusal(error: unknown): boolean {
  return refusalOf(error)?.code === PIN_MESSAGE_UNSUPPORTED_CODE;
}

/**
 * The check of a pending Submit, whole, so the hub can say whether his words
 * went too; the answers alone when his words are what the node refuses.
 */
export async function checkPending(
  submit: (request: PinSubmissionRequest) => Promise<PinSubmissionResponse>,
  request: PinSubmissionRequest
): Promise<PinSubmissionResponse> {
  try {
    return await submit({ ...request, dryRun: true });
  } catch (error) {
    if (!isMessageRefusal(error)) throw error;
    return submit({ ...withoutWords(request), dryRun: true });
  }
}

/**
 * The machine said that the answers went and that the message this Submit
 * carried did not (#7440, R3). Not beside a dropped answer: another device may
 * have sent the same answer with the same words first, so his words can stand
 * in the chat. The page then does what 1.9 does.
 */
export function answersWentAlone(
  request: PinSubmissionRequest | null,
  result: Pick<PinSubmissionResponse, "messageDelivered" | "entries">
): boolean {
  return (
    result.messageDelivered === false &&
    request?.message !== undefined &&
    result.entries.every(entry => entry.outcome !== "dropped")
  );
}

/** The same, and the prompt field still holds that message. */
export function wordsStayed(
  request: PinSubmissionRequest | null,
  result: Pick<PinSubmissionResponse, "messageDelivered" | "entries">,
  field: string | undefined
): boolean {
  return (
    answersWentAlone(request, result) &&
    request?.message?.trim() === field?.trim()
  );
}

export const MESSAGE_NOT_WITH_THEM_TEXT =
  "Your answers were sent. Your message was not";

/** Said once the dialog has dropped the words from a Submit an older node refused. */
export const MESSAGE_UNSUPPORTED_TEXT =
  "This session's node is older and cannot take a message with your answers, so the answers go alone";
export const MESSAGE_NOT_RELAYED_TEXT =
  "Your message is not sent to the Project Manager. It stays in the prompt field";
export const MESSAGE_NOT_CARRIED_TEXT =
  "Your message is not part of this Submit. It stays in the prompt field";
export const MESSAGE_EARLIER_TEXT =
  "This finishes an earlier Submit, with the message you sent then. Your new words stay in the prompt field";
/** #7440: the same, when the prompt field holds no other words. */
export const MESSAGE_FINISHES_TEXT =
  "This finishes an earlier Submit, with the message you sent then.";

/**
 * Said while messages are queued in the prompt field: a message with answers
 * goes ahead of them, so the dialog waits for Send (#7266 R11).
 */
export function queuedAheadText(queued: number): string {
  return queued === 1
    ? "1 message is queued ahead of this"
    : `${queued} messages are queued ahead of this`;
}

/**
 * The same answers without the operator's words. As a new Submit when the node
 * refused the first outright, because nothing of it was delivered; under the
 * SAME id while an earlier outcome is `uncertain`, because that attempt may
 * have been delivered, and a new id would then send the answers twice.
 */
export function requestWithoutMessage(
  request: PinSubmissionRequest,
  uncertain: boolean
): PinSubmissionRequest {
  const answers = withoutWords(request);
  return uncertain ? answers : { ...answers, submissionId: makeSubmissionId() };
}

/**
 * Whether a Send pressed in the prompt field goes straight out. The operator
 * already committed the answers with Submit and pressed Send, so a check that
 * comes back clean needs no second press. Anything they should see first
 * stops in the dialog instead: an entry dropped, held back or changed since
 * they chose, an answer the automatic pick settled first (only its words
 * go), a moot entry, words typed on a pin that no Submit sends, a session
 * that is not running, an earlier Submit still being finished, a message
 * this Submit cannot carry, or messages queued in the prompt field, which
 * this one would go ahead of.
 */
export function mayAutoSend(input: {
  preview: Pick<PinSubmissionResponse, "entries">;
  request: PinSubmissionRequest | null;
  message: string | undefined;
  staged: StagedPins;
  /** Staged pins the request left out (`BuiltSubmission.held`). */
  held: number;
  /** The dialog has something to say first (a relay, a carry-over, moved staging). */
  notices: boolean;
  /** An earlier Submit's id is being finished, or its outcome is unknown. */
  pending: boolean;
  /** The answers go to the session itself, and it is running. */
  toSession: boolean;
  /** Messages queued in the prompt field when Send was pressed. */
  queued: number;
}): boolean {
  if (!input.toSession || input.pending || input.notices) return false;
  if (!input.request || input.held > 0 || input.queued > 0) return false;
  // The request must carry exactly the words Send was pressed with: none it
  // could not take, and not an earlier Submit's.
  const words = input.message?.trim() ?? "";
  if (words !== "" && input.request.message?.trim() !== words) return false;
  // The check reports an after-pick row as "sent": only its words go, and the
  // dialog says so on that row. A check never sets `moot`; a replay can.
  const needsALook = input.preview.entries.some(
    e =>
      e.outcome !== "sent" ||
      e.stale === true ||
      e.moot === true ||
      e.code === AFTER_PICK_CODE
  );
  if (needsALook) return false;
  return !sentKeepUnsent(input.preview, input.staged);
}

/**
 * The dialog's lines for the operator's message: the words that go with the
 * answers, and why the words in the prompt field do not when they do not.
 *
 * `sent` is what the request about to go carries, which is not always what the
 * prompt field holds: a Submit whose answer never arrived is finished whole,
 * under its own request, with the words it had then (`earlier`). The page
 * cannot know why the field holds others, or none, so it asks the field
 * nothing: it shows the words that go, and says before the press that they are
 * from an earlier Submit (#7440).
 *
 * While some staged answers are held back, the line says how many the words
 * go after, so it is not read as "after all your answers".
 */
export function MessageLine(props: {
  /** The words in the prompt field when Send was pressed. */
  message: string | undefined;
  /** The words the request about to go carries, if any. */
  sent: string | undefined;
  /** The answers go to the Project Manager instead of the session. */
  relayed: boolean;
  /** The node says that his words go as a message of their own. */
  apart: boolean;
  /** The request about to go is one an earlier Submit saved. */
  earlier?: boolean;
  /** How many answers go with the words, of how many are staged. */
  answers?: { going: number; staged: number };
}): ReactElement | null {
  const words = props.message?.trim() ?? "";
  const sent = props.sent?.trim() ?? "";
  if (words === "" && sent === "") return null;
  const label =
    props.answers && props.answers.staged > props.answers.going
      ? `Your message goes ${props.apart ? "after" : "with"} ${props.answers.going} of ${props.answers.staged} answers`
      : props.apart
        ? "Then your message, on its own"
        : "With your message";
  const left =
    words === "" || words === sent
      ? props.earlier && sent !== ""
        ? MESSAGE_FINISHES_TEXT
        : null
      : sent !== ""
        ? MESSAGE_EARLIER_TEXT
        : props.relayed
          ? MESSAGE_NOT_RELAYED_TEXT
          : MESSAGE_NOT_CARRIED_TEXT;
  return (
    <>
      {sent !== "" ? (
        <div className="flex min-h-6 items-center gap-1.5 border-t border-[var(--app-divider)] py-1">
          <span className="shrink-0 font-semibold">{label}</span>
          <FadeTruncate className="flex-1 text-[var(--app-hint)]">
            {sent.split("\n", 1)[0]}
          </FadeTruncate>
        </div>
      ) : null}
      {left ? (
        <div className="py-1 text-[var(--status-warn)]">{left}</div>
      ) : null}
    </>
  );
}

/**
 * Everything the Submit dialog does for the operator's own message: the
 * request that goes to the chosen target (`going`), the line that shows its
 * words, the one try at sending without a second press, and the call that
 * tells the prompt field what a Submit delivered (`onDelivered`): the words
 * it may drop, and that this opening's own Send reached the session.
 *
 * `message` is the Pins line's copy of the prompt field, made when Send was
 * pressed: it still holds the words after a Submit delivered them and the
 * field dropped them. So every request this opening builds takes its words
 * from `wordsToSend()`, which leaves out words already delivered here, or one
 * press would deliver them twice (#7266 R10).
 *
 * The dialog calls it once, after its own effects, so the effect here runs
 * last in each commit and reads what the others settled. The effect has no
 * dependency list on purpose: it reads `send` and `pending` as they are on the
 * render it follows.
 */
export function usePromptMessage(input: {
  open: boolean;
  sessionId: string;
  phase: {
    kind: string;
    preview?: PinSubmissionResponse;
    result?: PinSubmissionResponse;
  };
  /** The check on screen, in whichever phase holds one. */
  preview: PinSubmissionResponse | undefined;
  /** The request built for this opening (`BuiltSubmission.request`). */
  request: PinSubmissionRequest | null | undefined;
  /** The staged entries that request was built from, by key (`BuiltSubmission.submitted`). */
  submitted: Readonly<Record<string, unknown>> | undefined;
  /** Staged pins the request left out (`BuiltSubmission.held`). */
  held: number;
  /** That request is one an earlier Submit saved. */
  earlier: boolean | undefined;
  /** The Project Manager the answers go to, or null for the session itself. */
  target: string | null;
  sessionRunning: boolean;
  /** Send was pressed in the prompt field (`autoSend`), with these words. */
  autoSend: boolean | undefined;
  message: string | undefined;
  onMessageDelivered: ((message: string) => void) | undefined;
  /** Messages queued in the prompt field when Send was pressed there. */
  queued: number | undefined;
  /**
   * This opening's own Send reached the session itself: `now`, or `earlier`
   * for a retry whose first answer was lost (the message is already there).
   */
  onSendDelivered: ((when: "now" | "earlier") => void) | undefined;
  /** The dialog has something to say first (a relay, a carry-over, moved staging). */
  notices: boolean;
  /** Read when called: an earlier Submit is being finished, or its outcome is unknown. */
  pending: () => boolean;
  send: () => unknown;
}): {
  /**
   * `sent` marks the answer to this opening's own Send: `first` for a first
   * attempt, `retry` when an earlier attempt's answer was lost. Without it
   * the request is an earlier Submit found delivered, whose message reached
   * the chat long ago: its words may still leave the field, and nothing else.
   */
  onDelivered: (
    request: PinSubmissionRequest | null | undefined,
    result: Pick<
      PinSubmissionResponse,
      "delivered" | "messageDelivered" | "text"
    >,
    sent?: "first" | "retry"
  ) => void;
  going: PinSubmissionRequest | null;
  messageLine: ReactElement | null;
  /**
   * The operator's words for a request built now: `message`, unless a Submit
   * of this opening already delivered them. Read when called, because the
   * dialog reports a delivery and builds the next request in one callback,
   * before any render.
   */
  wordsToSend: () => string | undefined;
  /** `message`, while no Submit of this opening delivered any words. */
  unheard: () => string | undefined;
  closingText: (
    request: PinSubmissionRequest,
    result: PinSubmissionResponse
  ) => string;
} {
  const going = requestFor(input.request, input.target);
  const queued = input.queued ?? 0;
  // The answers that go: those the request was built from, less the ones the
  // check drops. Held answers are staged too, and stay behind.
  const droppedKeys = droppedKeysOf(input.preview?.entries ?? []);
  const goingCount = Object.keys(input.submitted ?? {}).filter(
    key => !droppedKeys.has(key)
  ).length;
  // The words a Submit delivered in this opening: a ref for `wordsToSend`,
  // and state for the line, which is drawn.
  const deliveredNow = useRef<string | undefined>(undefined);
  const [deliveredShown, setDeliveredShown] = useState<string>();
  const stillToSend = (delivered: string | undefined) => {
    const words = input.message?.trim() ?? "";
    return words !== "" && words === delivered ? undefined : input.message;
  };
  // The sentences of #7440 stand only while this opening has heard of no words
  // that went, because it remembers the last ones alone; else as 1.10.1.
  const unheard = () => (deliveredNow.current ? undefined : input.message);
  // The record is one opening's: closed, the dialog starts over.
  useEffect(() => {
    if (input.open) return;
    deliveredNow.current = undefined;
    setDeliveredShown(undefined);
  }, [input.open]);
  // One try per opening, used by the first check that settles, whatever it
  // settles as: a clean preview goes out, and anything else waits for Send.
  // A later clean preview (after Clear on a held row, or Check again) is the
  // operator's to send, because they have seen the dialog by then.
  const autoTried = useRef(false);
  useEffect(() => {
    if (!input.open) {
      autoTried.current = false;
      return;
    }
    if (autoTried.current || input.phase.kind === "checking") return;
    autoTried.current = true;
    const check = input.phase.kind === "preview" ? input.phase.preview : null;
    if (!input.autoSend || !check) return;
    const clean = mayAutoSend({
      ...{ preview: check, request: going, message: input.message },
      ...{ staged: getStagedPins(input.sessionId), held: input.held },
      ...{ notices: input.notices, pending: input.pending(), queued },
      toSession: input.target === null && input.sessionRunning,
    });
    if (clean) void input.send();
  });
  const left = stillToSend(deliveredShown);
  // The page says of his message only what the machine has answered about it;
  // else it shows what 1.9 shows (#7440, the ruling of 2026-12-23).
  const { kind } = input.phase;
  const result = deliveredShown ? undefined : input.phase.result;
  const said = !result
    ? null
    : answersWentAlone(going, result) && MESSAGE_NOT_WITH_THEM_TEXT;
  return {
    closingText: sentToastText,
    // The words a delivered request carried can leave the prompt field.
    onDelivered: (request, result, sent) => {
      const words = deliveredWords(request, result);
      if (words) {
        deliveredNow.current = words.trim();
        setDeliveredShown(words.trim());
        input.onMessageDelivered?.(words);
      }
      // A relay goes to another session's chat: no send in this one.
      if (!sent || !result.delivered || request?.deliverTo) return;
      // The answer holds the message's text when it went out now. An empty
      // text is a replay (the first attempt's message is in the chat) or a
      // Submit that had nothing new to send; only a retry can be a replay.
      if (result.text !== "") input.onSendDelivered?.("now");
      else if (sent === "retry") input.onSendDelivered?.("earlier");
    },
    going,
    wordsToSend: () => stillToSend(deliveredNow.current),
    unheard,
    messageLine: said ? (
      <div className="py-1 text-[var(--status-warn)]">{said}</div>
    ) : (
      <>
        {input.preview || kind === "unsupported" ? (
          <MessageLine
            message={left}
            sent={input.preview ? going?.message : undefined}
            apart={input.preview?.messageApart === true}
            earlier={input.earlier}
            relayed={input.target !== null}
            answers={{ going: goingCount, staged: goingCount + input.held }}
          />
        ) : null}
        {queued > 0 && kind === "preview" ? (
          <div className="py-1 text-[var(--status-warn)]">
            {queuedAheadText(queued)}
          </div>
        ) : null}
      </>
    ),
  };
}
