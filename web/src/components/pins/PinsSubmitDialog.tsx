// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import {
  resolveDenialOutcome,
  type PinSubmissionRequest,
  type PinSubmissionResponse,
  type PinSubmissionResult,
} from "@hapi/protocol";
import { ApiError, type ApiClient } from "@/api/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/Toast";
import { PinKindBadge } from "@/components/pins/pinsShared";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import {
  usePins,
  useSetPinDeadline,
  useSubmitPinAnswers,
} from "@/hooks/queries/usePins";
import { restoredPickAt } from "./PinDismissAction";
import { useSessionProjectManager } from "@/hooks/queries/usePinDashboards";
import {
  buildSubmissionRequest,
  makeSubmissionId,
  type BuiltSubmission,
} from "@/lib/pins/submission";
import { flushNoteDrafts } from "@/lib/pins/noteDrafts";
import { mayRestorePick } from "@/lib/pins/wordsGuard";
import {
  clearPendingSubmission,
  clearSubmitted,
  dropPins,
  getStagedPins,
  loadPendingSubmission,
  pendingStillStaged,
  pinsClientId,
  savePendingSubmission,
  type StagedPin,
  type StagedPins,
} from "@/lib/pins/staging";
import { sentVersions } from "@/lib/pins/stagingMerge";
import { markPinsSubmitDialogOpen } from "@/lib/sw-update";
import {
  allRecorded,
  applyHeldAct,
  carriesAny,
  clearOutdatedPending,
  droppedKeysOf,
  type HeldAct,
  isRelayRefusal,
  keepsStaged,
  provesUndelivered,
  refusalOf,
  refusedFieldsOf,
  refusedNoteMaxOf,
  refusedUnsentKeys,
  refusedWordKeys,
  type RefusableField,
  sentKeepUnsent,
  settleStaging,
  stagingMovedSince,
  STAGING_MOVED_TEXT,
  STALE_DISMISS,
  stampedSubmitted,
  subsetOf,
  UNCERTAIN_TEXT,
  uncertainOf,
  withoutDelivered,
  withoutDismissals,
  withoutFields,
} from "./pinsSubmitRecovery";
import {
  DroppedRows,
  RefusedUnsentRows,
  SentDraftWords,
  UnsentNote,
} from "./PinsSubmitNotes";
import {
  checkPending,
  isMessageRefusal,
  wordsStayed,
  MESSAGE_UNSUPPORTED_TEXT,
  requestFor,
  requestWithoutMessage,
  usePromptMessage,
} from "./pinsSubmitMessage";
import {
  dialogAnswer,
  DISMISSALS_STAY,
  fallbackText,
  refusedFieldsButton,
  refusedFieldsText,
  refusedFieldsTitle,
} from "./pinsSubmitText";

/** What this opening sends; `earlier`: a Submit saved before it, whole. */
type Built = BuiltSubmission & { earlier?: boolean };

type Phase =
  | { kind: "checking" }
  | { kind: "empty"; dropped: PinSubmissionResult[] }
  | { kind: "preview"; preview: PinSubmissionResponse }
  | { kind: "sending"; preview: PinSubmissionResponse }
  /** Delivered; some pins were recorded moot or could not be recorded yet. */
  | { kind: "result"; result: PinSubmissionResponse }
  | {
      kind: "denied";
      preview: PinSubmissionResponse;
      title: string;
      text: string;
    }
  | { kind: "inactive"; preview?: PinSubmissionResponse }
  /** #6454: waiting for a resumed session to come back, then sending. */
  | { kind: "resuming"; preview: PinSubmissionResponse }
  | { kind: "unsupported" }
  /**
   * #6539, #6803, #6969: the session's node predates dismissals, write-ins, or
   * long notes (the fields it refused, and the longest note it takes);
   * nothing was sent.
   */
  | { kind: "refusedFields"; fields: RefusableField[]; maxNoteChars: number }
  | {
      kind: "error";
      message: string;
      preview?: PinSubmissionResponse;
      /** #6521 S2: a lost response or a 5xx: the answers may have been delivered. */
      uncertain?: boolean;
    };

/** #6454: how often, and how long, Resume and send waits for the session. */
export const RESUME_POLL_MS = 1_500;
export const RESUME_TIMEOUT_MS = 90_000;

/** The session a Submit goes to, plus what a relay to its PM needs. */
export type SubmitDialogSession = {
  id: string;
  tag?: string | null;
  active?: boolean;
  /** For naming the session, and the dialog's own title. */
  name?: string | null;
  parentSessionId?: string | null;
  parentRelationship?: string | null;
};

/** A phase that can carry the last preview gets it; any other stays as it is. */
function withPreview(
  phase: Phase,
  preview: PinSubmissionResponse | undefined
): Phase {
  if (!preview) return phase;
  if (phase.kind === "error" || phase.kind === "inactive") {
    return { ...phase, preview };
  }
  return phase;
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => window.setTimeout(resolve, ms));

/**
 * #6450: the Submit dialog (R6), centered. On open it builds the request from
 * what is staged and asks the server for a dry run, so it lists, from the live
 * pins, every entry that will be sent, every staged entry that will be dropped
 * and why, and the exact message. Cancel sends and records nothing. Send uses
 * the same `submissionId`, so a retry can neither deliver twice nor record twice.
 */
export function PinsSubmitDialog(props: {
  api: ApiClient | null;
  session: SubmitDialogSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The operator's words from the prompt field, sent with the answers. */
  message?: string;
  /** Send pressed in the prompt field: a clean check goes out without a second press. */
  autoSend?: boolean;
  onMessageDelivered?: (message: string) => void;
  /** Messages queued in the prompt field when Send was pressed there. */
  queued?: number;
  /** This opening's own Send reached the session itself (now, or on an earlier try). */
  onSendDelivered?: (when: "now" | "earlier") => void;
}) {
  const { api, session, open, onOpenChange } = props;
  const sessionId = session.id;
  // #7310 (F1): a reload held for answers that exist only in memory waits until
  // this dialog closes, so its result or Resume view is not reloaded away.
  useEffect(() => (open ? markPinsSubmitDialogOpen() : undefined), [open]);
  const pinsQuery = usePins(api, sessionId, open);
  const submit = useSubmitPinAnswers(api, sessionId);
  const { showToast } = useToast();
  const [phase, setPhase] = useState<Phase>({ kind: "checking" });
  const [built, setBuilt] = useState<Built | null>(null);
  // Bumped by Check again, so the opening's check runs again even when `built`
  // was already null (a failed reopen dry run never sets it; #6458 round 6).
  const [recheck, setRecheck] = useState(0);
  const busy = useRef(false);
  // #6454: mirrors `busy` for rendering, so Cancel is disabled whenever a
  // request or the Resume wait is out.
  const [working, setWorking] = useState(false);
  const setBusy = (on: boolean) => {
    busy.current = on;
    setWorking(on);
  };
  const { setDeadline } = useSetPinDeadline(api, sessionId);
  // #6539: a dismissal that did not take gives back the pick it held off, as
  // Undo does; a failed restore leaves the pin's line reading "off".
  const releasePicks = (
    held: Readonly<Record<string, StagedPin>>,
    keys: string[]
  ) => {
    for (const key of keys) {
      const pickAt = held[key]?.dismiss ? held[key]?.pickAt : undefined;
      // #6994 (RM1): never over the pin's words; the words guard keeps the
      // time, with the revision the dismissal was staged at (round 6, sfh-F3).
      if (
        pickAt === undefined ||
        !mayRestorePick(sessionId, key, pickAt, held[key]?.rev)
      )
        continue;
      const at = new Date(restoredPickAt(pickAt, Date.now())).toISOString();
      void setDeadline(key, { at }).catch(() => undefined);
    }
  };
  // #6768 R6: one Not sent pin's Clear forgets its entry, as Clear these does.
  const clearOne = (key: string) => {
    releasePicks(getStagedPins(sessionId), [key]);
    dropPins(sessionId, [key]);
  };
  // #6454: where the answers go: the session (null) or its Project Manager.
  const [target, setTarget] = useState<string | null>(null);
  // The target a pending (unanswered) Submit already used: its id may only go
  // there again. Undefined when nothing is pending.
  const [pinnedTarget, setPinnedTarget] = useState<string | null | undefined>(
    undefined
  );
  // Running again: resumed here, or the server said so.
  const [resumed, setResumed] = useState(false);
  // The server refused a send because the session is not running, whatever
  // the session record this dialog was opened with said.
  const [stopped, setStopped] = useState(false);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  // #6521 S2/S3 (ER-D2): said when an earlier Submit turned out delivered and
  // the edits made since go as a new Submit.
  const [carryNotice, setCarryNotice] = useState<string | null>(null);
  // #6768 R3: staging moved on after the check, so this opening checked again.
  const [moved, setMoved] = useState(false);
  // #6521 S2: the pending Submit may have been delivered (a lost response or a
  // 5xx), so a later 4xx proves nothing about the first send.
  const uncertainRef = useRef(false);
  // An opening whose frozen pending Submit is being dry-run (ER-D2).
  const reopening = useRef(false);
  // False once this dialog closes or unmounts: an async step that resumes after
  // that (the Resume wait, a dry run) does nothing (#6454 review).
  const alive = useRef(open);
  alive.current = open;
  useEffect(
    () => () => {
      alive.current = false;
    },
    []
  );
  // Each opening's dry run, so a late answer from a previous opening is ignored.
  const opening = useRef(0);
  // The latest `refused`, for the opening's dry run (an effect, which keeps its
  // first render's closures).
  const refusedRef = useRef<typeof refused | null>(null);
  const sessionRunning = resumed || (session.active === true && !stopped);
  const pm = useSessionProjectManager(api, session, open && !sessionRunning);
  const pins = useMemo(
    () => (pinsQuery.data?.kind === "ready" ? pinsQuery.data.pins : []),
    [pinsQuery.data]
  );
  const pinsSettled = pinsQuery.data !== undefined || pinsQuery.isError;
  // #6969 (R-4): the limit the session's note counter shows, null when unread.
  const noteMaxChars =
    pinsQuery.data?.kind === "ready" ? pinsQuery.data.noteMaxChars : null;
  // #6994 (PR-B, Task 6): the pins this opening sends without their words.
  const released = useRef(new Set<string>());
  // Every build of this dialog; #6994 (R13): each carries this copy's id.
  // Called only from handlers and effects, so it reads `wordsToSend` (below)
  // when it runs: words an earlier Submit delivered do not go again (#7266).
  const build = (staged: StagedPins, submissionId: string, frozen?: true) =>
    buildSubmissionRequest({
      ...{ staged, pins, noteMaxChars, submissionId, frozen },
      pinsClient: pinsClientId(),
      message: wordsToSend(),
      releasedUnsent: released.current,
    });

  // One request per opening, built once the list has answered; every retry in
  // this opening reuses it and its id.
  useEffect(() => {
    if (!open) {
      opening.current += 1;
      setBuilt(null);
      setPhase({ kind: "checking" });
      busy.current = false;
      setWorking(false);
      setTarget(null);
      setPinnedTarget(undefined);
      setResumed(false);
      setStopped(false);
      setRelayNotice(null);
      setCarryNotice(null);
      setMoved(false);
      uncertainRef.current = false;
      reopening.current = false;
      released.current = new Set();
      return;
    }
    if (built || !pinsSettled || reopening.current) return;
    // #6768 R2: words still open in a note field are staged before this reads.
    flushNoteDrafts();
    const staged = getStagedPins(sessionId);
    const pending = loadPendingSubmission(sessionId);
    uncertainRef.current = pending?.uncertain === true;
    // A staged set that is not a pending Submit's frozen request goes under a
    // new id (#6521 S2/S3): one id belongs to one request.
    const asNewSubmit = (set: StagedPins): BuiltSubmission =>
      build(set, makeSubmissionId());
    if (pending && !pendingStillStaged(pending, staged)) {
      // #6521 S2/S3 (ER-D2): one id belongs to one frozen request. The staged
      // entries changed since this Submit went out, so first ask the server
      // about the ORIGINAL request under its own id: reusing the id for the
      // edited set would replay the old message and lose the edit, and a new
      // id alone could deliver its notes and questions twice.
      reopening.current = true;
      const token = opening.current;
      void checkPending(submit, pending.request).then(
        frozen => {
          if (token !== opening.current || !alive.current) return;
          reopening.current = false;
          const current = getStagedPins(sessionId);
          const sentAs = stampedSubmitted(pending);
          if (frozen.delivered) onDelivered(pending.request, frozen);
          if (frozen.delivered && !allRecorded(frozen)) {
            // Delivered, not all on record: Retry records it under its own id.
            const firstTarget = pending.request.deliverTo ?? null;
            setPinnedTarget(firstTarget);
            setTarget(firstTarget);
            settleStaging(sessionId, frozen, sentAs, pending.stamps);
            setBuilt({
              ...build(subsetOf(current, pending), pending.submissionId, true),
              request: pending.request,
            });
            setPhase({ kind: "result", result: frozen });
            return;
          }
          clearPendingSubmission(sessionId);
          uncertainRef.current = false;
          if (frozen.delivered) {
            // Delivered: settle what it carried, then the edits go as a new
            // Submit, without the questions and notes the agent already has.
            settleStaging(sessionId, frozen, sentAs, pending.stamps);
            setCarryNotice(
              "Your earlier Submit was delivered. The changes you made since go as a new Submit"
            );
            previewFresh(
              withoutDelivered(
                asNewSubmit(getStagedPins(sessionId)),
                pending.request,
                frozen,
                sessionId
              )
            );
            return;
          }
          // Not delivered: the edited set is a new request under a new id.
          previewFresh(asNewSubmit(current));
        },
        (error: unknown) => {
          if (token !== opening.current || !alive.current) return;
          reopening.current = false;
          if (provesUndelivered(error)) {
            // The server refuses this way only after it found the id in
            // neither the session's chat nor the named PM's, so the frozen
            // request never arrived: the edited set goes as a new request
            // under a new id, and the dialog's own refusal handling takes it
            // from there (a relay that no longer works falls back to the
            // session).
            clearPendingSubmission(sessionId);
            uncertainRef.current = false;
            previewFresh(asNewSubmit(getStagedPins(sessionId)));
            return;
          }
          // The pending Submit stays: nothing here says it was not delivered.
          setPhase({ ...phaseForError(error), ...uncertainOf(error) });
        }
      );
      return;
    }
    let next: Built;
    let firstTarget: string | null = null;
    if (pending) {
      // #6454: a pending id goes only where it went before.
      firstTarget = pending.request.deliverTo ?? null;
      setPinnedTarget(firstTarget);
      setTarget(firstTarget);
      // A Submit whose answer never arrived: finish it under its own id, so the
      // server replays it instead of delivering a second message.
      const subset = Object.fromEntries(
        Object.keys(pending.stamps).map(key => [key, staged[key] as StagedPin])
      );
      next = {
        ...build(subset, pending.submissionId, true),
        ...{ request: pending.request, earlier: true },
      };
    } else {
      next = asNewSubmit(staged);
    }
    previewFresh(next, firstTarget);
    // previewFresh is recreated each render and reads only state setters and
    // the deps listed here; listing it would re-run this effect every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    built,
    pinsSettled,
    pins,
    noteMaxChars,
    sessionId,
    submit,
    recheck,
  ]);

  /**
   * Whether this request may have arrived already. Its id is saved before a send
   * leaves, so a page closed before the reply left no `uncertain` mark (#7440).
   * For one use: whether the answers go again under the same id when the node
   * refuses his words. What the dialog says of the outcome is as in 1.9.
   */
  const unknownOutcome = (request: PinSubmissionRequest): boolean =>
    uncertainRef.current ||
    loadPendingSubmission(sessionId)?.submissionId === request.submissionId;

  /** Show `next` and dry-run it for its first target. */
  function previewFresh(next: Built, firstTarget: string | null = null) {
    setBuilt(next);
    const request = requestFor(next.request, firstTarget);
    if (!request) {
      setPhase({ kind: "empty", dropped: [] });
      return;
    }
    const token = opening.current;
    void submit({ ...request, dryRun: true }).then(
      preview => {
        if (token !== opening.current || !alive.current) return;
        if (preview.delivered) {
          // Already delivered and on record: settle it, send nothing.
          settleStaging(sessionId, preview, next.submitted);
          onDelivered(request, preview);
          if (allRecorded(preview)) clearPendingSubmission(sessionId);
          setPhase({ kind: "result", result: preview });
          return;
        }
        setPhase(
          preview.entries.some(e => e.outcome === "sent")
            ? { kind: "preview", preview }
            : { kind: "empty", dropped: preview.entries }
        );
      },
      (error: unknown) => {
        if (token !== opening.current || !alive.current) return;
        // #6454 review GR-1: a pending relay the server now refuses (the session
        // runs again, or its PM stopped or dropped it) delivered nothing, so it
        // falls back to the session as a send or Check again would; `built` is
        // not set yet in this closure, so the request goes with it.
        // An older node's refusal of the operator's words goes the same way.
        if (
          (isRelayRefusal(refusalOf(error)?.code) || isMessageRefusal(error)) &&
          refusedRef.current
        ) {
          void refusedRef.current(error, undefined, next.request);
          return;
        }
        // #6994 (R13): a pending Submit an older copy saved never arrived, so
        // the staging goes again under a new id, where the hold applies.
        if (clearOutdatedPending(error, sessionId)) {
          uncertainRef.current = false;
          setPinnedTarget(undefined);
          setTarget(null);
          previewFresh(build(getStagedPins(sessionId), makeSubmissionId()));
          return;
        }
        // A pending Submit whose response was lost may have arrived: its
        // outcome stays unknown, as on the changed-staging path (#6458 round 6).
        setPhase({
          ...phaseForError(error),
          ...(uncertainRef.current ? { uncertain: true } : {}),
        });
      }
    );
  }

  /**
   * #6969 (closer review F1): a held row's Clear changes what can go, so the
   * dialog checks again at once, keeping the target; otherwise the row kept a
   * reason for words now gone, and an empty Submit offered no Send. As Send's
   * own check: only while nothing is pending, because a saved id keeps its
   * frozen request (#6521), and never while sending.
   */
  const clearHeld = (key: string, act: HeldAct = "words") => {
    applyHeldAct(sessionId, key, act, released.current);
    if (busy.current || pinnedTarget !== undefined) return;
    if (uncertainRef.current) return;
    setPhase({ kind: "checking" });
    previewFresh(build(getStagedPins(sessionId), makeSubmissionId()), target);
  };

  const preview =
    "preview" in phase && phase.preview ? phase.preview : undefined;
  const sent = preview?.entries.filter(e => e.outcome === "sent") ?? [];
  const dropped = preview?.entries.filter(e => e.outcome === "dropped") ?? [];
  const droppedKeys = droppedKeysOf(dropped);
  const titleOf = (key: string) =>
    pins.find(pin => pin.key === key)?.title ?? key;
  const kindOf = (key: string) =>
    pins.find(pin => pin.key === key)?.kind ??
    built?.submitted[key]?.kind ??
    "";

  /** #6454: a dry run for one target, so the dialog previews what it receives. */
  const check = async (
    to: string | null,
    base: PinSubmissionRequest | null | undefined = built?.request
  ) => {
    const request = requestFor(base, to);
    if (!request) return;
    setTarget(to);
    setBusy(true);
    setPhase({ kind: "checking" });
    try {
      const next = await submit({ ...request, dryRun: true });
      setPhase(
        next.entries.some(e => e.outcome === "sent")
          ? { kind: "preview", preview: next }
          : { kind: "empty", dropped: next.entries }
      );
    } catch (error) {
      if (!isRelayRefusal(refusalOf(error)?.code)) {
        // Nothing was sent by a dry run: leave the relay target behind (an
        // older owning node, a network fault) unless a pending id pins it.
        setTarget(typeof pinnedTarget === "string" ? pinnedTarget : null);
      }
      await refused(error, undefined, base);
    } finally {
      setBusy(false);
    }
  };

  /**
   * A refusal: a relay the server would not take falls back to the session
   * (#6454); anything else is shown with the last preview.
   */
  const refused = async (
    error: unknown,
    last: PinSubmissionResponse | undefined,
    base: PinSubmissionRequest | null | undefined = built?.request
  ) => {
    const refusal = refusalOf(error);
    // The node predates a message with the answers: nothing was sent, so the
    // answers are checked again alone and the words stay in the prompt field.
    if (isMessageRefusal(error) && base) {
      const alone = requestWithoutMessage(base, unknownOutcome(base));
      setBuilt(prev => (prev ? { ...prev, request: alone } : prev));
      setRelayNotice(MESSAGE_UNSUPPORTED_TEXT);
      await check(null, alone);
      return;
    }
    // The PM the refused request named: a reopened relay may have gone to
    // one that is no longer the running PM this dialog found (#6454 review).
    const refusedPm = base?.deliverTo;
    const pmName =
      pm && (refusedPm === undefined || refusedPm === pm.id)
        ? pm.name
        : "Its Project Manager";
    if (refusal?.code === "session_inactive") {
      setResumed(false);
      setStopped(true);
    }
    if (refusal?.code === "session_active") {
      setResumed(true);
      setRelayNotice(
        "The session is running again, so your answers go to it directly"
      );
      await check(null, base);
      return;
    }
    if (
      refusal?.code === "parent_unavailable" ||
      refusal?.code === "parent_mismatch"
    ) {
      setRelayNotice(
        `${pmName} cannot take them: ${refusal.error}. Resume the session to send`
      );
      setPinnedTarget(prev => (prev === undefined ? prev : null));
      await check(null, base);
      return;
    }
    setPhase(withPreview(phaseForError(error), last));
  };
  refusedRef.current = refused;
  const currentBuilt = built;
  const currentPreview = preview;

  /**
   * #6539 (ruling D2), #6803 (R7): the session's node cannot take dismissals or
   * write-ins, so send the other answers through the normal Submit, which
   * records them, and leave every entry carrying a refused field staged, whole,
   * with its note and its held pick. One press: the dry run for the smaller
   * request, then the send under the same new id.
   */
  const sendWithoutRefused = async (
    fields: readonly RefusableField[],
    maxNoteChars: number
  ) => {
    if (!built || busy.current) return;
    const next = withoutFields(built, fields, maxNoteChars);
    const request = requestFor(next.request, target);
    if (!request) return;
    // A new id (#6458 review): the node refused the dismissals outright, so
    // the earlier attempt's unknown outcome does not carry over to this one.
    uncertainRef.current = false;
    setBuilt(next);
    setBusy(true);
    setPhase({ kind: "checking" });
    let nextPreview: PinSubmissionResponse;
    try {
      nextPreview = await submit({ ...request, dryRun: true });
    } catch (error) {
      setBusy(false);
      await refused(error, undefined, next.request);
      return;
    }
    setBusy(false);
    if (!alive.current) return;
    if (!nextPreview.entries.some(e => e.outcome === "sent")) {
      setPhase({ kind: "empty", dropped: nextPreview.entries });
      return;
    }
    setPhase({ kind: "preview", preview: nextPreview });
    // #6539 R2: what this dry run drops is shown, with its reason, before
    // anything is sent; the operator then presses Send. #6994 (R9): so are
    // words typed on a pin it sends that it does not carry.
    if (nextPreview.entries.some(e => e.outcome === "dropped")) return;
    if (sentKeepUnsent(nextPreview, getStagedPins(sessionId))) return;
    await send(target, { built: next, preview: nextPreview });
  };

  const send = async (
    to: string | null = target,
    // #6539: a request built in this same turn (Send without the refused fields),
    // which the state this closure read does not hold yet.
    override?: { built: BuiltSubmission; preview: PinSubmissionResponse }
  ) => {
    const built = override?.built ?? currentBuilt;
    const preview = override?.preview ?? currentPreview;
    const request = requestFor(built?.request, to);
    if (!request || busy.current || !preview || !built) return;
    // #6768 R3: staging moved on since this request was built (a note staged
    // late, an edit in another tab), so check the current staging under a new
    // id. Only while nothing is pending: a saved id keeps its frozen request
    // (#6521). Send without the dismissals builds in this same turn.
    if (!override && pinnedTarget === undefined && !uncertainRef.current) {
      flushNoteDrafts();
      const now = getStagedPins(sessionId);
      if (stagingMovedSince(built, now)) {
        setMoved(true);
        setPhase({ kind: "checking" });
        previewFresh(build(now, makeSubmissionId()), to);
        return;
      }
    }
    setBusy(true);
    setPhase({ kind: "sending", preview });
    // Before the request leaves: a lost response or a closed app must reopen on
    // the same id, and on the same target (#6454): from here this id may only
    // go where it went, so the relay stops being offered for it, and Resume too
    // once it went to the PM.
    setPinnedTarget(to);
    const pendingRecord = {
      submissionId: request.submissionId,
      request,
      stamps: Object.fromEntries(
        Object.entries(built.submitted).map(([key, entry]) => [
          key,
          entry.updatedAt,
        ])
      ),
      // #6994 (round 18): the versions the request carries.
      versions: sentVersions(built.submitted),
      at: Date.now(),
      ...(uncertainRef.current ? { uncertain: true } : {}),
    };
    savePendingSubmission(sessionId, pendingRecord);
    try {
      const result = await submit({ ...request, dryRun: false });
      if (!result.delivered) {
        clearPendingSubmission(sessionId);
        setPinnedTarget(undefined);
        const outcome =
          (result.denied?.outcome as {
            title?: string;
            explanation?: string;
          }) ??
          resolveDenialOutcome(
            result.denied?.hookId ?? "",
            result.denied?.reason ?? "denied",
            {}
          );
        setPhase({
          kind: "denied",
          preview,
          title: outcome.title ?? "The session refused the message",
          text: outcome.explanation ?? "",
        });
        return;
      }
      settleStaging(sessionId, result, built.submitted);
      onDelivered(request, result, uncertainRef.current ? "retry" : "first");
      const unmade = result.entries.filter(
        e => (e.outcome !== "sent" || e.moot) && e.code !== STALE_DISMISS
      );
      const unmadeKeys = unmade.map(e => e.key);
      releasePicks(built.submitted, unmadeKeys);
      if (allRecorded(result)) clearPendingSubmission(sessionId);
      const pending = result.entries.filter(
        e => e.outcome === "sent" && (e.recorded === false || e.moot)
      );
      // #6539 R1: an entry the real Send dropped that the preview listed as
      // sent (the agent revised the pin meanwhile) is shown, never closed on.
      const shown = droppedKeysOf(preview.entries);
      const lateDrop = result.entries.some(
        e => e.outcome === "dropped" && !shown.has(e.key)
      );
      // Gone meanwhile (Back), it can only say in the toast that they stayed.
      const stayed = alive.current && wordsStayed(request, result, unheard());
      if (pending.length > 0 || lateDrop || stayed) {
        setPhase({ kind: "result", result });
        return;
      }
      // #6803 (R8): the toast names what went, by what it did to each pin.
      showToast(closingText(request, result), { type: "success" });
      onOpenChange(false);
    } catch (error) {
      // #6521 S2/S3: a lost response or a 5xx may have delivered; the pending
      // Submit is marked uncertain and the next send replays its id. A 4xx
      // proves nothing was delivered only on a first attempt that was not
      // uncertain, and a 429 (the Submit rate limiter) never does. The client
      // gives up after 30 s (`api/client.ts`) while a proxied owner node may
      // still be sending, which is why an unknown outcome keeps the id.
      const lost = uncertainOf(error).uncertain === true;
      if (lost) {
        uncertainRef.current = true;
        savePendingSubmission(sessionId, { ...pendingRecord, uncertain: true });
      } else if (
        error instanceof ApiError &&
        error.status !== 429 &&
        !uncertainRef.current
      ) {
        clearPendingSubmission(sessionId);
        setPinnedTarget(undefined);
      }
      setBusy(false);
      // The request that was sent: its target names the PM a refusal is
      // about. A relay leaves the operator's words behind, so they come from
      // the built request: a fallback to the session then checks what its
      // Send will carry (#7266 R12).
      const whole = built.request;
      const pmSent = request.deliverTo;
      const base = whole && pmSent ? { ...whole, deliverTo: pmSent } : request;
      await refused(error, preview, base);
      if (lost) {
        setPhase(prev =>
          prev.kind === "error"
            ? {
                ...prev,
                uncertain: true,
                message: `${UNCERTAIN_TEXT} (${prev.message})`,
              }
            : prev
        );
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * #6454: reconnect the session (it keeps its id), wait until it runs, then
   * send the same request. A timeout or a failed reconnect leaves the answers
   * staged and says so.
   */
  const resumeAndSend = async () => {
    if (!api || busy.current || !preview) return;
    setBusy(true);
    setPhase({ kind: "resuming", preview });
    try {
      const reconnected = await api.reconnectSession(sessionId);
      if (reconnected?.newSessionId && reconnected.newSessionId !== sessionId) {
        throw new Error(
          "The session came back under a new id. Open Submit there to send"
        );
      }
      const deadline = Date.now() + RESUME_TIMEOUT_MS;
      for (;;) {
        if (!alive.current) return;
        const current = await api.getSession(sessionId);
        if (current.session.active) break;
        if (Date.now() >= deadline) {
          throw new Error(
            "The session did not come back within 90 seconds. Your answers are still staged"
          );
        }
        await sleep(RESUME_POLL_MS);
      }
    } catch (error) {
      setPhase({
        kind: "error",
        message: error instanceof Error ? error.message : "Could not resume",
        preview,
      });
      setBusy(false);
      return;
    }
    if (!alive.current) return;
    setResumed(true);
    setStopped(false);
    setBusy(false);
    await send(null);
  };

  const sendPlain = async () => {
    // #6539 (KD9): a plain message records nothing, so a dismissal never goes
    // out this way. It stays staged; only the other entries are sent and cleared.
    const plain = built ? withoutDismissals(built) : null;
    const request = plain?.request;
    if (!api || !request || busy.current) return;
    const text = fallbackText(request, pins, session.tag ?? sessionId);
    if (!text) {
      setPhase({ kind: "error", message: "The message is too large to send" });
      return;
    }
    setBusy(true);
    try {
      const result = await api.sendMessage(
        sessionId,
        text,
        `pins-${request.submissionId}`
      );
      if (!result.ok) {
        setPhase({ kind: "error", message: "The session refused the message" });
        return;
      }
      // Sent: the same answers must not go again with the next Submit.
      if (plain) clearSubmitted(sessionId, plain.submitted);
      clearPendingSubmission(sessionId);
      showToast("Sent as a plain message. The pins stay open", {
        type: "info",
      });
      onOpenChange(false);
    } catch (error) {
      setPhase({
        kind: "error",
        message: error instanceof Error ? error.message : "Could not send",
      });
    } finally {
      setBusy(false);
    }
  };

  const sending = phase.kind === "sending";
  const ready =
    (phase.kind === "preview" || phase.kind === "error") && Boolean(preview);
  const canSend = ready && (target !== null || sessionRunning);
  const pmName = pm?.name ?? "its Project Manager";
  // The operator's own message (#7266). Called last: its effect, the one try
  // at sending without a second press, follows every effect above.
  const { onDelivered, messageLine, wordsToSend, closingText, unheard } =
    usePromptMessage({
      ...{ open, sessionId, phase, preview, target, sessionRunning, send },
      ...{ autoSend: props.autoSend, message: props.message },
      ...{ request: built?.request, held: built?.held.length ?? 0 },
      ...{ queued: props.queued, onSendDelivered: props.onSendDelivered },
      ...{ submitted: built?.submitted, earlier: built?.earlier },
      onMessageDelivered: props.onMessageDelivered,
      notices: Boolean(relayNotice || carryNotice || moved),
      pending: () => pinnedTarget !== undefined || uncertainRef.current,
    });
  // #6454: a stopped session offers Resume and, through its Project Manager on
  // the same node, a relay; a pending id keeps to the target it used.
  const offerRelay =
    ready &&
    !sessionRunning &&
    target === null &&
    pm !== null &&
    pm.sameNode &&
    pinnedTarget !== null;
  const offerResume =
    (ready || phase.kind === "inactive") &&
    Boolean(preview) &&
    !sessionRunning &&
    target === null &&
    typeof pinnedTarget !== "string";
  // #6539: what a node that cannot take dismissals can still be sent.
  const isDismissal = (key: string) =>
    built?.request?.entries.some(e => e.key === key && e.dismiss === true) ??
    false;
  const hasDismissals =
    built?.request?.entries.some(e => e.dismiss === true) ?? false;
  const hasOthers =
    built?.request?.entries.some(e => e.dismiss !== true) ?? false;
  // #6803 (R7): what a node that refused some fields can still be sent.
  const refusedFields = phase.kind === "refusedFields" ? phase.fields : null;
  const refusedMax = phase.kind === "refusedFields" ? phase.maxNoteChars : 0;
  const hasUnrefused =
    refusedFields !== null &&
    (built?.request?.entries.some(
      e => !carriesAny(e, refusedFields, refusedMax)
    ) ??
      false);
  // Listed when nothing else can go: the write-ins and long notes, with their
  // words at hand. A dismissal has no words to keep, so it is never a row.
  const refusedWriteInKeys = refusedWordKeys(
    built?.request?.entries ?? [],
    refusedFields ?? [],
    refusedMax
  );
  // #6994 (Task 7, SR8): refused for their notice alone; Clear keeps the note.
  const refusedUnsent = refusedUnsentKeys(
    built?.request?.entries ?? [],
    refusedFields ?? [],
    refusedMax
  );
  // Named wherever the dialog says which session it means: opened from a
  // Project Manager's page, "the session" would read as the page's own.
  const sessionName = session.name?.trim() || session.tag || null;

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        // Never while a request is out: closing then would lose its answer.
        if (!next && busy.current) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="max-w-md"
        description="Review the answers that will be sent to the session"
        hideCloseButton={sending}
        onEscapeKeyDown={event => {
          if (busy.current) event.preventDefault();
        }}
        onInteractOutside={event => {
          if (busy.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {target !== null
              ? `Send to ${pmName}`
              : `Send to ${sessionName ?? "the session"}`}
          </DialogTitle>
        </DialogHeader>

        <div className="mt-2 max-h-[55vh] overflow-y-auto text-[length:var(--text-body)]">
          {phase.kind === "checking" ? (
            <Line text="Checking your answers against the pins…" />
          ) : null}
          {phase.kind === "resuming" ? (
            <Line
              text={`Resuming ${sessionName ?? "the session"}, then sending (up to 90 seconds)…`}
            />
          ) : null}
          {relayNotice ? <Notice title={relayNotice} text="" /> : null}
          {carryNotice ? <Notice title={carryNotice} text="" /> : null}
          {moved ? <Notice title={STAGING_MOVED_TEXT} text="" /> : null}
          {messageLine}
          {target !== null && preview ? (
            <Line
              text={`${sessionName ?? "This session"} is not running, so ${pm ? `${pm.name}, its Project Manager,` : "its Project Manager"} receives these answers. They are recorded on ${sessionName ? `${sessionName}'s` : "this session's"} pins`}
            />
          ) : null}
          {phase.kind === "empty" ? (
            <>
              <Line text="Nothing staged can be sent." />
              <DroppedRows
                sessionId={sessionId}
                rows={phase.dropped}
                held={built?.held}
                titleOf={titleOf}
                onClear={clearOne}
                onClearHeld={clearHeld}
                forgetsKept
              />
            </>
          ) : null}
          {preview && phase.kind !== "result" ? (
            <>
              <ul className="border-t border-[var(--app-divider)]">
                {sent.map(entry => {
                  const answer = dialogAnswer(
                    droppedKeys.has(entry.key)
                      ? undefined
                      : built?.request?.entries.find(e => e.key === entry.key),
                    entry.pin,
                    pins.find(pin => pin.key === entry.key)
                  );
                  return (
                    <li
                      key={entry.key}
                      className="border-b border-[var(--app-divider)] py-1"
                    >
                      <div className="flex min-h-6 items-center gap-1.5">
                        <PinKindBadge kind={kindOf(entry.key)} armed={false} />
                        {/* #6458 (TITLE-D): a pin title fades, never an ellipsis. */}
                        <FadeTruncate className="flex-1 font-semibold">
                          {titleOf(entry.key)}
                        </FadeTruncate>
                        {entry.stale ? (
                          <span
                            className="shrink-0 rounded-full border px-1.5 text-[length:var(--text-caption)] text-[var(--status-warn)]"
                            style={{ borderColor: "var(--status-warn)" }}
                          >
                            Changed since you chose
                          </span>
                        ) : null}
                        {answer.cell ? (
                          <span
                            className={`max-w-[40%] shrink-0 truncate ${
                              isDismissal(entry.key) &&
                              !droppedKeys.has(entry.key)
                                ? "text-[var(--app-badge-error-text)]"
                                : "text-[var(--app-hint)]"
                            }`}
                          >
                            {answer.cell}
                          </span>
                        ) : null}
                      </div>
                      {/* #6803 (R8): its own line, so 393 px never cuts it. */}
                      {answer.caption ? (
                        <span className="block text-[length:var(--text-caption)] text-[var(--app-hint)]">
                          {answer.caption}
                        </span>
                      ) : null}
                      <SentDraftWords
                        sessionId={sessionId}
                        pinKey={entry.key}
                        held={built?.held}
                        result={entry}
                      />
                    </li>
                  );
                })}
              </ul>
              <DroppedRows
                sessionId={sessionId}
                rows={dropped}
                held={built?.held}
                titleOf={titleOf}
                onClear={clearOne}
                onClearHeld={clearHeld}
                heldLocked={pinnedTarget !== undefined || uncertainRef.current}
              />
              <details className="mt-2">
                <summary className="cursor-pointer text-[var(--app-hint)]">
                  Message
                </summary>
                <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--app-subtle-bg)] p-2 text-[length:var(--text-caption)]">
                  {preview.text}
                </pre>
              </details>
            </>
          ) : null}
          {phase.kind === "result" ? (
            <ResultRows
              result={phase.result}
              titleOf={titleOf}
              isDismissal={isDismissal}
              sessionId={sessionId}
              onClear={clearOne}
            />
          ) : null}
          {phase.kind === "denied" ? (
            <Notice
              title={phase.title}
              text={phase.text || "Your answers are still staged."}
            />
          ) : null}
          {target === null &&
          !sessionRunning &&
          (phase.kind === "inactive" || ready) ? (
            <Notice
              title={`${sessionName ?? "The session"} is not running`}
              text={
                pm && !pm.sameNode
                  ? `${pm.name} runs on ${pm.nodeLabel ?? "another node"}, so only Resume can reach ${sessionName ?? "this session"}. Your answers stay staged until you send them`
                  : offerRelay
                    ? `Resume it and send, or send your answers to ${pmName}, its Project Manager. Your answers stay staged until you send them`
                    : "Resume it and send. Your answers stay staged until you send them"
              }
            />
          ) : null}
          {phase.kind === "unsupported" ? (
            <>
              <Notice
                title="This session's node is older and cannot receive pin answers"
                text={
                  !hasOthers
                    ? DISMISSALS_STAY
                    : hasDismissals
                      ? `Send your other answers as a plain message instead? Pins will stay open. ${DISMISSALS_STAY}`
                      : "Send them as a plain message instead? Pins will stay open."
                }
              />
              {/* #6880 item 5: the choices held back are listed too. */}
              <DroppedRows
                sessionId={sessionId}
                rows={[]}
                held={built?.held}
                titleOf={titleOf}
                onClear={clearOne}
                onClearHeld={clearHeld}
              />
            </>
          ) : null}
          {refusedFields !== null ? (
            <>
              <Notice
                title={refusedFieldsTitle(refusedFields, refusedMax)}
                text={refusedFieldsText(refusedFields, hasUnrefused)}
              />
              {/* #6803 (R7): nothing else can go, so the words are at hand. */}
              {!hasUnrefused
                ? refusedWriteInKeys.map(key => (
                    <div key={key} className="mt-2">
                      <FadeTruncate className="block font-semibold">
                        {titleOf(key)}
                      </FadeTruncate>
                      <UnsentNote
                        sessionId={sessionId}
                        pinKey={key}
                        onClear={clearOne}
                      />
                    </div>
                  ))
                : null}
              {!hasUnrefused ? (
                <RefusedUnsentRows
                  {...{ sessionId, titleOf }}
                  keys={refusedUnsent}
                  locked={pinnedTarget !== undefined || uncertainRef.current}
                  onAct={clearHeld}
                />
              ) : null}
              {/* #6880 item 5: the choices held back are listed too. */}
              <DroppedRows
                sessionId={sessionId}
                rows={[]}
                held={built?.held}
                titleOf={titleOf}
                onClear={clearOne}
                onClearHeld={clearHeld}
                releaseHeld={false}
              />
            </>
          ) : null}
          {phase.kind === "error" ? (
            <Notice
              title={phase.uncertain ? "Outcome unknown" : "Not sent"}
              text={phase.message}
            />
          ) : null}
        </div>

        {/* Wraps on a phone, where Cancel, the relay and Resume do not fit one line. */}
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              // Never while a request or the Resume wait is out (#6454).
              if (busy.current) return;
              onOpenChange(false);
            }}
            disabled={working}
          >
            {phase.kind === "result" ? "Close" : "Cancel"}
          </Button>
          {offerRelay ? (
            <Button
              type="button"
              variant="secondary"
              disabled={working}
              onClick={() => void (pm ? check(pm.id) : undefined)}
              title={`Send your answers to ${pmName}, its Project Manager`}
            >
              <span className="truncate" style={{ maxWidth: "14rem" }}>
                {`Send to ${pmName}`}
              </span>
            </Button>
          ) : null}
          {offerResume ? (
            <Button
              type="button"
              disabled={working}
              onClick={() => void resumeAndSend()}
            >
              Resume and send
            </Button>
          ) : phase.kind === "unsupported" ? (
            hasOthers ? (
              <Button type="button" onClick={() => void sendPlain()}>
                Send as a message
              </Button>
            ) : null
          ) : refusedFields !== null ? (
            // Only refused entries staged: nothing this node can take, so no send.
            hasUnrefused ? (
              <Button
                type="button"
                disabled={working}
                onClick={() =>
                  void sendWithoutRefused(refusedFields, refusedMax)
                }
              >
                {refusedFieldsButton(refusedFields)}
              </Button>
            ) : null
          ) : phase.kind === "empty" && staleKeys(phase, built).length > 0 ? (
            <Button
              type="button"
              onClick={() => {
                releasePicks(built?.submitted ?? {}, staleKeys(phase, built));
                dropPins(sessionId, staleKeys(phase, built));
                onOpenChange(false);
              }}
            >
              Clear these
            </Button>
          ) : phase.kind === "error" && !preview ? (
            <Button
              type="button"
              onClick={() => {
                // The reopen path re-derives the target from any pending id.
                setTarget(null);
                setBuilt(null);
                setPhase({ kind: "checking" });
                setRecheck(n => n + 1);
              }}
            >
              Check again
            </Button>
          ) : phase.kind === "result" &&
            phase.result.entries.some(e => e.recorded === false) ? (
            <Button
              type="button"
              onClick={() => void retryRecord(phase.result)}
            >
              Retry
            </Button>
          ) : phase.kind !== "result" && phase.kind !== "resuming" ? (
            <Button
              type="button"
              disabled={!canSend || working}
              onClick={() => void send()}
            >
              {sending
                ? "Sending…"
                : phase.kind === "error"
                  ? "Retry"
                  : target !== null
                    ? `Send to ${pmName}`
                    : "Send"}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );

  // A delivered Submit whose record failed: the same id delivers nothing new
  // and records once.
  async function retryRecord(previous: PinSubmissionResponse) {
    const request = built?.request;
    if (!request || busy.current) return;
    setBusy(true);
    try {
      const result = await submit({
        ...(requestFor(request, target) ?? request),
        dryRun: false,
      });
      if (built) settleStaging(sessionId, result, built.submitted);
      if (allRecorded(result)) clearPendingSubmission(sessionId);
      setPhase({ kind: "result", result });
    } catch (error) {
      setPhase({
        kind: "result",
        result: previous,
      });
      showToast(
        error instanceof Error ? error.message : "Could not record the answers",
        { type: "error" }
      );
    } finally {
      setBusy(false);
    }
  }
}

/** Staged pins the server would not take: offered for clearing. */
function staleKeys(
  phase: Extract<Phase, { kind: "empty" }>,
  built: BuiltSubmission | null
): string[] {
  return phase.dropped
    .map(row => row.key)
    .filter(key => built?.submitted[key] !== undefined);
}

function phaseForError(error: unknown): Phase {
  const refusal = refusalOf(error);
  if (refusal?.code === "session_inactive") return { kind: "inactive" };
  if (refusal?.code === "pin_answers_unsupported")
    return { kind: "unsupported" };
  // #6539, #6803 (R7): the fields an older node refused, in one phase.
  const fields = refusedFieldsOf(refusal);
  if (fields) {
    return {
      kind: "refusedFields",
      fields,
      maxNoteChars: refusedNoteMaxOf(refusal),
    };
  }
  if (refusal?.code === "pin_submission_empty") {
    return { kind: "empty", dropped: refusal.entries ?? [] };
  }
  return {
    kind: "error",
    message:
      refusal?.error ??
      (error instanceof Error ? error.message : "Could not reach the session"),
  };
}

/**
 * #6539 R1: why a pin was not sent, in plain words. A stale dismissal names
 * what happened and that it is still staged; any other drop keeps the
 * server's reason.
 */
export const STALE_DISMISS_TEXT =
  "Not dismissed: the agent changed this pin after you chose to dismiss it. It is still marked Will dismiss.";
function droppedText(entry: PinSubmissionResult): string {
  if (entry.code === STALE_DISMISS) return STALE_DISMISS_TEXT;
  return entry.reason ? `Not sent: ${entry.reason}` : "Not sent";
}

function Line(props: { text: string }) {
  return <div className="py-2 text-[var(--app-hint)]">{props.text}</div>;
}

function Notice(props: { title: string; text: string }) {
  return (
    <div className="mt-2 flex gap-1.5 rounded-md border border-[var(--app-border)] p-2">
      <TriangleAlert
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-warn)]"
        aria-hidden
      />
      <div>
        <div className="font-semibold">{props.title}</div>
        {props.text ? (
          <div className="text-[var(--app-hint)]">{props.text}</div>
        ) : null}
      </div>
    </div>
  );
}

function ResultRows(props: {
  result: PinSubmissionResponse;
  titleOf: (key: string) => string;
  /** #6539: a dismissal is worded as one, never as an answer. */
  isDismissal: (key: string) => boolean;
  sessionId: string;
  onClear: (key: string) => void;
}) {
  const sent = props.result.entries.filter(e => e.outcome === "sent");
  const dropped = props.result.entries.filter(e => e.outcome === "dropped");
  const droppedKeys = droppedKeysOf(props.result.entries);
  const isDismissal = (key: string) =>
    props.isDismissal(key) && !droppedKeys.has(key);
  const unrecorded = sent.filter(e => e.recorded === false);
  const undismissed = unrecorded.filter(e => isDismissal(e.key)).length;
  const unanswered = unrecorded.length - undismissed;
  const pins = (n: number) => `${n} pin${n === 1 ? "" : "s"}`;
  const failures = [
    unanswered > 0 ? `${pins(unanswered)} could not be marked answered` : null,
    undismissed > 0 ? `${pins(undismissed)} could not be dismissed` : null,
  ].filter(Boolean);
  return (
    <>
      <Line
        text={
          failures.length > 0
            ? `Sent to the session. ${failures.join(", and ")}.`
            : "Sent to the session."
        }
      />
      <ul className="border-t border-[var(--app-divider)]">
        {sent.map(entry => {
          const dismissal = isDismissal(entry.key);
          return (
            <li
              key={entry.key}
              className="border-b border-[var(--app-divider)] py-1"
            >
              {/* The status on its own line, so a long one never hides the title. */}
              <FadeTruncate className="block">
                {props.titleOf(entry.key)}
              </FadeTruncate>
              <span
                className={`block text-[length:var(--text-caption)] ${entry.moot || entry.recorded === false ? "text-[var(--status-warn)]" : "text-[var(--app-hint)]"}`}
              >
                {entry.recorded === false
                  ? dismissal
                    ? "Not dismissed yet"
                    : "Not marked answered yet"
                  : entry.moot
                    ? dismissal
                      ? "Not dismissed: the pin changed since you chose to dismiss"
                      : "Recorded as moot: the pin changed since you chose"
                    : dismissal
                      ? "Dismissed"
                      : "Recorded"}
              </span>
            </li>
          );
        })}
      </ul>
      {dropped.length > 0 ? (
        <ul className="mt-2">
          {dropped.map((entry, index) => (
            <li
              key={`${entry.key}:${index}`}
              className="border-b border-[var(--app-divider)] py-1"
            >
              <FadeTruncate className="block">
                {props.titleOf(entry.key)}
              </FadeTruncate>
              <span className="block text-[length:var(--text-caption)] text-[var(--status-warn)]">
                {droppedText(entry)}
              </span>
              {keepsStaged(entry) ? null : (
                <UnsentNote
                  sessionId={props.sessionId}
                  pinKey={entry.key}
                  onClear={props.onClear}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
