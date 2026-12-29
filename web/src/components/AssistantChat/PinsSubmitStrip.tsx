// SPDX-License-Identifier: AGPL-3.0-only
import { Suspense, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { ApiClient } from "@/api/client";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import { WithPromptToggle } from "@/components/pins/WithPromptToggle";
import { lazyWithLoadError } from "@/lib/lazyWithPreload";
import { usePinsAttached } from "@/hooks/usePinsPromptSend";
import { clearPromptDraftIfEquals } from "@/hooks/usePromptDraft";
import { isReloadHeldForPins, pinsAnswersAtRisk } from "@/lib/sw-update";
import { useVersion } from "@/hooks/useVersion";
import {
  attachToPrompt,
  detachFromPrompt,
  endPromptSend,
  markPromptSendDelivered,
  markPromptWordsDelivered,
  setPromptSendReady,
  takePromptSend,
  usePromptSend,
  useSubmitWithPrompt,
  type PromptSend,
} from "@/lib/pins/promptAttach";
import { useStagedCount } from "@/lib/pins/staging";
import { useStagingFailureToast } from "@/lib/pins/useStagingFailureToast";
// Types only: the dialog itself loads lazily, in the Pins chunk.
import type { SubmitDialogSession } from "@/components/pins/PinsSubmitDialog";

type SubmitDialogProps = {
  api: ApiClient | null;
  session: SubmitDialogSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  message?: string;
  autoSend?: boolean;
  onMessageDelivered?: (message: string) => void;
  queued?: number;
  onSendDelivered?: (when: "now" | "earlier") => void;
};

/**
 * #7310 (F1): while a reload waits for answers that exist only in memory, a
 * reload would lose them, and the Pins page cannot load either (it imports the
 * dialog through PinsSubmitBar), so the text says they are kept instead. #8060:
 * also when no reload waits, because the one for a missing part is used up.
 */
const LOAD_ERROR_HELD_TEXT =
  "Could not load Submit. Your answers are kept while this page stays open, and a refresh loses them.";

/** A dialog whose chunk cannot load says so once and closes. */
export function SubmitDialogLoadError(props: SubmitDialogProps): null {
  const { showToast } = useToast();
  const said = useRef(false);
  const { onOpenChange } = props;
  useEffect(() => {
    if (said.current) return;
    said.current = true;
    showToast(
      isReloadHeldForPins() || pinsAnswersAtRisk()
        ? LOAD_ERROR_HELD_TEXT
        : "Could not load Submit. Reload the app and try again",
      { type: "error" }
    );
    onOpenChange(false);
  }, [onOpenChange, showToast]);
  return null;
}

// The dialog loads its schemas, so it lives in the Pins chunk.
const LazyPinsSubmitDialog = lazyWithLoadError<SubmitDialogProps>(
  () =>
    import("@/components/pins/PinsSubmitDialog").then(m => ({
      default: m.PinsSubmitDialog,
    })),
  SubmitDialogLoadError
);

const DETACH = "Take your answers off the next message. They stay staged";
/**
 * The rule for words sent with answers, on the attached line (#7266 R7). Short
 * enough to show in full beside the count at 393 px, with room to spare (the
 * longer "approves nothing" cut the count off there); the title says it whole.
 */
export const ATTACHED_RULE_TEXT = "· no approvals";
export const ATTACHED_RULE_TITLE =
  "Words sent with your answers approve nothing and run no command";

/**
 * #6450: Submit from the chat (KD10), one compact row above the composer beside
 * the rate-limit and terminal-prompt banners. Nothing while the Pins gate is
 * closed or nothing is staged. Main bundle, so it reads only the Zod-free
 * staging store and lazy-loads the dialog.
 *
 * With "With prompt" on, Submit attaches the staged answers to the prompt
 * field below instead of sending them (`@/lib/pins/promptAttach`): the line
 * then says they go with the next message, and the prompt field's Send hands
 * its words here, to go out through the same dialog after the answers. A lane
 * box (`forName`) is another session's Submit on this page, with no prompt
 * field of its own here, so it always sends directly.
 */
export function PinsSubmitStrip(props: {
  api: ApiClient | null;
  session: SubmitDialogSession & { metadata?: { name?: string | null } | null };
  /**
   * #6454: name the session on the line, where one page shows several Submit
   * surfaces (a Project Manager's lane boxes), so none reads as the page's own.
   */
  forName?: string;
}) {
  const { api, session } = props;
  const own = props.forName === undefined;
  const version = useVersion().data;
  const pinsEnabled = version?.pinsEnabled === true;
  const count = useStagedCount(session.id);
  const withPrompt = useSubmitWithPrompt();
  const attached = usePinsAttached(own ? session.id : undefined);
  const request = usePromptSend(own ? session.id : "");
  // The dialog is open for ONE session. The chat is not remounted when the
  // operator moves to another session, so both are held with the session they
  // belong to: on another session's page the dialog is closed and unmounted,
  // and can never send one session's request to another (#7266 review).
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === session.id;
  // The prompt field's Send this opening of the dialog carries, if any.
  const [held, setHeld] = useState<{ for: string; send: PromptSend } | null>(
    null
  );
  const sending = held?.for === session.id ? held.send : null;
  // The Send this line took, as of the last render: read when the line
  // leaves, where a value captured by the effect would be stale.
  const taken = useRef(held);
  taken.current = held;
  useStagingFailureToast();

  // Pins was turned off after answers were attached: this line is gone, so
  // nothing may stay attached, or the prompt field's Send would wait on it.
  const pinsOff = version !== undefined && !pinsEnabled;
  useEffect(() => {
    if (own && pinsOff) detachFromPrompt(session.id);
  }, [own, pinsOff, session.id]);

  const sessionId = session.id;
  // This line can take the session's Send only while Pins is known to be on:
  // until then it draws nothing, so a Send taken here would open no dialog.
  useEffect(() => {
    if (!own || !pinsEnabled) return;
    setPromptSendReady(sessionId, true);
    return () => setPromptSendReady(sessionId, false);
  }, [own, pinsEnabled, sessionId]);

  useEffect(() => {
    if (!request || open) return;
    if (!pinsEnabled) {
      endPromptSend(sessionId, request.id);
      return;
    }
    // Another line of this session already has it: one Send, one dialog.
    if (!takePromptSend(sessionId, request.id)) return;
    // Recorded at once too: a line that leaves before this state is drawn
    // must still end the Send it took.
    taken.current = { for: sessionId, send: request };
    setHeld({ for: sessionId, send: request });
    setOpenFor(sessionId);
  }, [request, open, pinsEnabled, sessionId]);

  // On another session's page the dialog is already closed (`open` above).
  // Forget it too, with its Send, so it cannot come back, and go out with no
  // press, when the operator returns to the first session.
  useEffect(() => {
    if (openFor === null || openFor === sessionId) return;
    setOpenFor(null);
    setHeld(null);
  }, [openFor, sessionId]);

  // Pins went off under an open dialog: close it, so it cannot come back with
  // its Send, and go out with no press, when Pins is turned on again.
  useEffect(() => {
    if (pinsEnabled || openFor === null) return;
    setOpenFor(null);
    setHeld(null);
    if (taken.current) {
      endPromptSend(taken.current.for, taken.current.send.id);
    }
  }, [pinsEnabled, openFor]);

  // Leaving the chat or the session ends the Send this line took, so it
  // cannot fire with old words, and no press, on return. By its id: another
  // line of the session (a second pane) may hold a Send of its own. When the
  // session's last line leaves, whatever is left goes (`setPromptSendReady`).
  // A request already on its way to the server is not touched: its answer
  // still reports the words.
  useEffect(
    () => () => {
      if (taken.current) {
        endPromptSend(taken.current.for, taken.current.send.id);
      }
    },
    [sessionId]
  );

  const onOpenChange = (next: boolean) => {
    setOpenFor(next ? sessionId : null);
    if (next) return;
    if (sending) endPromptSend(sessionId, sending.id);
    setHeld(null);
  };

  if (!pinsEnabled || (count === 0 && !open)) return null;
  const inactive = session.active !== true;
  const pins = count === 1 ? "pin" : "pins";
  return (
    <div className="px-3 pb-1">
      <div className="mx-auto flex w-full max-w-content items-center gap-2 rounded-md border border-[var(--app-border)] px-2.5 py-1">
        {/* The count and, while attached, the rule: on one row where both
            fit (393 px). Where they do not (a narrower screen, a wider
            font), the rule goes under the count, so neither is ever cut. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-[length:var(--text-body-dense)] text-[var(--app-hint)]">
          <span className="min-w-0 truncate">
            <span aria-hidden>📌 </span>
            <b className="text-[var(--app-fg)]">{count}</b>{" "}
            {/* Inside a lane box the name matters most: kept short so it shows. */}
            {props.forName
              ? `${pins} ready for ${props.forName}`
              : attached
                ? `${pins} ${count === 1 ? "goes" : "go"} with your next message`
                : `${pins} with updates ready`}
          </span>
          {attached ? (
            <span
              data-testid="pins-attached-rule"
              title={ATTACHED_RULE_TITLE}
              className="shrink-0"
            >
              <span aria-hidden>{ATTACHED_RULE_TEXT}</span>
              <span className="sr-only">{ATTACHED_RULE_TITLE}</span>
            </span>
          ) : null}
        </span>
        {attached ? (
          <HoverTooltipButton
            type="button"
            aria-label={DETACH}
            content={DETACH}
            onClick={() => detachFromPrompt(session.id)}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--app-border)] text-[var(--app-fg)] hover:bg-[var(--app-hover)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </HoverTooltipButton>
        ) : (
          <>
            {own ? <WithPromptToggle /> : null}
            <Button
              type="button"
              variant="accent"
              size="sm"
              tooltipOnDisabled
              title={
                own && withPrompt
                  ? "Add your answers to the prompt field below. They go with your next message"
                  : inactive
                    ? "The session is not running. Submit offers to resume it, or to send your answers to its Project Manager when one runs on this node"
                    : "Review and send your pin answers to the session"
              }
              disabled={count === 0}
              onClick={() =>
                own && withPrompt
                  ? attachToPrompt(session.id)
                  : setOpenFor(session.id)
              }
              className="h-7 shrink-0"
            >
              Submit
            </Button>
          </>
        )}
      </div>
      {open ? (
        <Suspense fallback={null}>
          <LazyPinsSubmitDialog
            api={api}
            session={{
              ...session,
              name: session.name ?? session.metadata?.name ?? null,
            }}
            open={open}
            onOpenChange={onOpenChange}
            message={sending?.text}
            autoSend={sending !== null}
            queued={sending?.queued}
            onMessageDelivered={text => {
              markPromptWordsDelivered(session.id, text);
              // No prompt field may be mounted to drop them (the chat was left).
              clearPromptDraftIfEquals(session.id, text, api);
            }}
            // The prompt field's own Send reached the session: the field then
            // does what it does after an ordinary send. Not for a Submit
            // pressed on this line, which no prompt field sent.
            onSendDelivered={when => {
              if (!sending) return;
              const turnStarts = when === "now";
              markPromptSendDelivered(session.id, sending.id, { turnStarts });
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
