// SPDX-License-Identifier: AGPL-3.0-only
import { memo, useCallback, type CSSProperties, type ReactNode } from "react";
import { Check, PenLine, RefreshCw, Star, X } from "lucide-react";
import { isReservedPinKey } from "@hapi/protocol";
import { tokens } from "@/design/tokens";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import {
  KEPT_DRAFTS_TOOLTIP,
  Receipt,
  useReopenAction,
} from "@/components/pins/CompletedPinRow";
import { PinDetail } from "@/components/pins/PinDetail";
import {
  DISMISS_LABEL,
  WILL_DISMISS,
} from "@/components/pins/PinDismissAction";
import { PinSignals } from "@/components/pins/PinSignals";
import { ReservedPinPill } from "@/components/pins/ReservedPinParts";
import { OptionIdText } from "@/components/pins/optionId";
import {
  PIN_BOX_CLASS,
  PIN_PILL_CLASS as PILL_CLASS,
  PIN_PILL_STYLE as PILL_STYLE,
  PinDetailsToggle,
  PinIndicator,
  PinKindBadge,
  PinRowMarker,
  PinTipButton,
  stopRowToggle,
  usePinsContext,
  useTitleWraps,
} from "@/components/pins/pinsShared";
import {
  COMPLETED_STATUSES,
  isPinNew,
  isPinRevised,
  mootNotice,
  mootSentence,
  recommendedOption,
  stagedIsStale,
  stepsSent,
  type PinViewModel,
} from "@/lib/pins/ledger";
import {
  hasChosenWriteIn,
  useStagedPin,
  useStepTicks,
} from "@/lib/pins/staging";
import { usePickOffFailure } from "@/lib/pins/wordsGuard";
import { pinRowMarkerLabel } from "@/components/pins/PinAnswerControls";
import { useUnsentMarkLag } from "@/components/pins/usePinsWordsGuard";

// Mockup v6 :144-169, with the session list's 32px chevron box (the issue
// names it; the mockup drew 26px). #6555: 32px, because the pin's box adds a
// 1px border above and below, so a collapsed pin is still 34px tall.
const ROW_STYLE: CSSProperties = {
  gridTemplateColumns: "18px 18px minmax(0, 1fr) auto auto 32px",
  minHeight: "32px",
};
const STAR_ICON: CSSProperties = { width: "13px", height: "13px" };
const NEW_DOT: CSSProperties = {
  width: "6px",
  height: "6px",
  borderRadius: "50%",
  marginRight: "5px",
  verticalAlign: "2px",
  backgroundColor: "var(--view-accent-pins)",
};
const CHECK_ICON: CSSProperties = { width: "10px", height: "10px" };
/** The New dot's place for a pin that changed: the same accent, a refresh glyph. */
const UPDATED_MARK: CSSProperties = {
  fontSize: "10.5px",
  marginRight: "5px",
  color: "var(--view-accent-pins)",
};
/** #6803: how much of a write-in the row's tooltip shows. */
const WORDS_TOOLTIP_MAX = 80;

/** #6803: the first line of `text`, cut with an ellipsis when it goes on. */
function oneLine(text: string): string {
  const trimmed = text.trim();
  const first = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const cut = first.length > WORDS_TOOLTIP_MAX;
  const shown = cut ? first.slice(0, WORDS_TOOLTIP_MAX - 1) : first;
  return cut || shown.length < trimmed.length ? `${shown.trimEnd()}…` : shown;
}
const STALE_STYLE: CSSProperties = {
  ...PILL_STYLE,
  boxShadow: "0 0 0 1.5px var(--status-warn)",
};
const FILLED =
  "border-transparent bg-[var(--app-accent)] text-[var(--palette-accent-fg)]";

/**
 * The answer pill (mockup v6 :683-687): the staged choice with a check (a warning
 * outline when the pin changed since), a Moot warning for an operator answer
 * that changed nothing, a steps count (the larger of what the server has and the
 * local ticks), or
 * the recommendation.
 */
function AnswerPill(props: { model: PinViewModel; armed: boolean }) {
  const { model, armed } = props;
  const { pin } = model;
  const { sessionId, via } = usePinsContext();
  const staged = useStagedPin(sessionId, pin.key);
  const { checked } = useStepTicks(
    sessionId,
    pin,
    model.steps.map(step => step.id),
    via
  );
  const stale = stagedIsStale(staged, pin);
  const staleLabel = staged
    ? `You chose on revision ${staged.rev}; this pin is now revision ${pin.revision}`
    : "";
  // #6539: a staged dismissal comes first, or a steps pin would never show it.
  // A stale one is dropped at Submit and the pin stays open, so it says so.
  if (staged?.dismiss === true) {
    return (
      <PinIndicator
        armed={armed}
        label={
          stale
            ? `You chose to dismiss revision ${staged.rev}; this pin is now revision ${pin.revision}, so Submit will not dismiss it. Undo, then Dismiss again`
            : WILL_DISMISS
        }
        className={`${PILL_CLASS} text-[var(--app-badge-error-text)]`}
        style={{
          ...(stale ? STALE_STYLE : PILL_STYLE),
          borderColor: "var(--status-hot)",
        }}
      >
        <X style={CHECK_ICON} aria-hidden />
        <span className="max-sm:hidden">{DISMISS_LABEL}</span>
      </PinIndicator>
    );
  }
  if (pin.kind === "steps" && model.steps.length > 0) {
    const total = model.steps.length;
    const done = Math.min(total, Math.max(stepsSent(pin), checked.size));
    return (
      <PinIndicator
        armed={armed}
        label={stale ? staleLabel : `${done} of ${total} steps done`}
        className={`${PILL_CLASS} ${
          done === total
            ? FILLED
            : "border-[var(--app-border)] text-[var(--app-hint)]"
        }`}
        style={stale ? STALE_STYLE : PILL_STYLE}
      >
        {done}/{total}
      </PinIndicator>
    );
  }
  if (staged?.choice !== undefined) {
    const choice = `${staged.choice}${staged.label ? `. ${staged.label}` : ""}`;
    return (
      <PinIndicator
        armed={armed}
        label={
          stale
            ? `You chose ${staged.choice} on revision ${staged.rev}; this pin is now revision ${pin.revision}`
            : `Your answer: ${choice}`
        }
        className={`${PILL_CLASS} ${FILLED}`}
        style={stale ? STALE_STYLE : PILL_STYLE}
      >
        <OptionIdText id={staged.choice} />
        <Check style={CHECK_ICON} aria-hidden />
      </PinIndicator>
    );
  }
  if (staged && hasChosenWriteIn(staged)) {
    // #6803: the operator's own answer, cut to one line in the tooltip.
    return (
      <PinIndicator
        armed={armed}
        label={
          stale
            ? `You wrote your own answer on revision ${staged.rev}; this pin is now revision ${pin.revision}`
            : `Your answer: ${oneLine(staged.writeIn ?? "")}`
        }
        className={`${PILL_CLASS} ${FILLED}`}
        style={stale ? STALE_STYLE : PILL_STYLE}
      >
        <PenLine style={CHECK_ICON} aria-hidden />
        <Check style={CHECK_ICON} aria-hidden />
      </PinIndicator>
    );
  }
  const moot = mootNotice(pin);
  if (moot) {
    return (
      <PinIndicator
        armed={armed}
        label={mootSentence(moot)}
        className={`${PILL_CLASS} text-[var(--status-warn)]`}
        style={{ ...PILL_STYLE, borderColor: "var(--status-warn)" }}
      >
        Moot
      </PinIndicator>
    );
  }
  const recommended = recommendedOption(model);
  if (!recommended) return null;
  return (
    <PinIndicator
      armed={armed}
      label={`Recommended: ${recommended.id}. ${recommended.label}`}
      className={`${PILL_CLASS} text-[var(--app-accent)]`}
      style={{
        ...PILL_STYLE,
        borderColor: "color-mix(in srgb, var(--app-accent) 45%, transparent)",
      }}
    >
      <OptionIdText id={recommended.id} />★
    </PinIndicator>
  );
}

export type PinRowProps = {
  model: PinViewModel;
  expanded: boolean;
  /** The age from the Ledger's per-minute clock, and its tooltip. */
  ageLabel: string;
  ageTooltip: string;
  /** Whether the row is near the screen and renders its tooltips. */
  armed: boolean;
  onToggle: (key: string) => void;
  onStar: (key: string, starred: boolean) => void;
  /** #6456 (R8), #8155: Reopen on a kept pin that was superseded. */
  onReopen?: (key: string) => Promise<unknown>;
  /** Registers the row with the list's one IntersectionObserver. */
  observe: (key: string, element: Element | null) => void;
  /** Extra actions in the expanded pin (a slot; G adds links). */
  actions?: ReactNode;
  /**
   * #6454: the row's element id. Keys are unique only per session, so a row of
   * another session's pin (a Project Manager's lane box) passes
   * `pin-row-<sessionId>-<key>`; the default keeps `pin-row-<key>`.
   */
  rowId?: string;
  /**
   * #6555: where the pin is shown. The chat card passes `"chat"`, so a pin's
   * detail there offers no button that leads to the chat it is already in.
   */
  mode?: "tab" | "chat";
};

/**
 * #6449: one Action Items row on one line at 393px (R6): star, kind, the New
 * dot (a refresh mark once the pin has been updated) and title, signals, the
 * answer pill, and the details chevron. The title
 * and the chevron toggle the pin in place (R7); the star and every indicator
 * sit in click-stopping wrappers, so a tap shows a tooltip without toggling.
 * #6555: the pin is one rounded box (`PIN_BOX_CLASS`) that holds the row and,
 * when it is open, its detail. The row keeps the element id and the observer
 * ref, because a reveal scrolls the row, not the whole box, to the centre.
 * Memoized: the list passes the pin's cached view model and primitives with
 * stable handlers.
 * #6458 (TITLE-D, Matt 2026-11-12): the title is one line that fades at its
 * edge (`FadeTruncate`), never an ellipsis. An expanded pin whose title does
 * not fit shows it whole: the title wraps, the star, kind, pill and chevron
 * keep the first line, and the signals move to the end of the facts line.
 * #8155: a closed pin is drawn here only when a list kept it for the words typed
 * on it (`useKeptOpen`). It has no star and no signals, and the Completed
 * receipt stands in place of the answer pill, so it never looks open.
 */
export const PinRow = memo(function PinRow(props: PinRowProps) {
  const { model, expanded, armed, onToggle, onStar, observe } = props;
  const { pin } = model;
  const closed = COMPLETED_STATUSES.has(pin.status);
  const isNew = !closed && isPinNew(pin);
  const reopen = useReopenAction(pin, props.onReopen);
  // #6994 (the Pins PM's Q2): a failed turn-off may leave the automatic pick
  // armed beside the operator's words, or let one be added (round 4, BH1), so
  // the collapsed row shows it; the expanded pin shows the line itself, with
  // Retry.
  const { sessionId } = usePinsContext();
  const pickFailure = usePickOffFailure(sessionId, pin.key);
  // #6994 PR-C round 14: the same dot while the pin's unsent-words mark has not
  // reached its node for the bound; one dot whatever holds.
  const markLag = useUnsentMarkLag(sessionId, pin.key);
  const markerLabel = closed
    ? KEPT_DRAFTS_TOOLTIP
    : pinRowMarkerLabel(pickFailure, markLag);
  const toggle = useCallback(() => onToggle(pin.key), [onToggle, pin.key]);
  const register = useCallback(
    (element: HTMLDivElement | null) => observe(pin.key, element),
    [observe, pin.key]
  );
  const { cellRef, wraps } = useTitleWraps<HTMLDivElement>(
    expanded,
    pin.title,
    props.ageLabel
  );
  // One set of props for the row's signals and their facts-line copy: the row's
  // (stowed) copy is the one the title measurement reads, so the two must match.
  const signals = {
    model,
    ageLabel: props.ageLabel,
    ageTooltip: props.ageTooltip,
    armed,
  };
  return (
    <div data-pin-box className={PIN_BOX_CLASS}>
      <div
        id={props.rowId ?? `pin-row-${pin.key}`}
        ref={armed ? undefined : register}
        data-title-wraps={wraps ? "" : undefined}
        className={`grid ${wraps ? "items-start" : "items-center"} gap-x-1.5 px-0.5 py-0.5 ${
          expanded ? "bg-[var(--app-subtle-bg)]" : "hover:bg-[var(--app-hover)]"
        }`}
        style={ROW_STYLE}
      >
        <span onClick={stopRowToggle} className="flex">
          {closed ? null : (
            <PinTipButton
              armed={armed}
              type="button"
              tooltip={
                pin.starred
                  ? "Starred: kept at the top. Click to unstar"
                  : "Star to keep it at the top"
              }
              aria-label={pin.starred ? "Unstar pin" : "Star pin"}
              aria-pressed={pin.starred}
              onClick={() => onStar(pin.key, !pin.starred)}
              className="grid place-items-center"
              style={{
                width: "18px",
                height: "28px",
                color: pin.starred
                  ? tokens.pins.star
                  : "color-mix(in srgb, var(--app-hint) 70%, transparent)",
              }}
            >
              <Star
                style={STAR_ICON}
                fill={pin.starred ? "currentColor" : "none"}
                aria-hidden
              />
            </PinTipButton>
          )}
        </span>
        <PinKindBadge
          kind={pin.kind}
          armed={armed}
          className={wraps ? "h-7 items-center" : undefined}
        />
        <div
          ref={cellRef}
          onClick={toggle}
          className={`flex min-w-0 cursor-pointer ${
            wraps ? "items-start py-1.25 leading-4.5" : "items-center"
          } text-[length:var(--text-body)] font-semibold text-[var(--app-fg)]`}
        >
          {isNew ? (
            <span onClick={stopRowToggle} className="flex-none">
              {isPinRevised(pin) ? (
                <PinIndicator
                  armed={armed}
                  label="Updated: changed, and not opened since"
                  className="inline-flex items-center gap-1 font-bold"
                  style={UPDATED_MARK}
                >
                  <RefreshCw style={CHECK_ICON} aria-hidden />
                  <span className="max-sm:hidden">Updated</span>
                </PinIndicator>
              ) : (
                <PinIndicator
                  armed={armed}
                  label="New: not opened since it was raised"
                  className="inline-block"
                  style={NEW_DOT}
                >
                  {null}
                </PinIndicator>
              )}
            </span>
          ) : null}
          {wraps ? (
            <span
              data-pin-title-text=""
              className="min-w-0 whitespace-normal [overflow-wrap:anywhere]"
            >
              {pin.title}
            </span>
          ) : (
            <FadeTruncate data-pin-title-text="">{pin.title}</FadeTruncate>
          )}
          {markerLabel !== null && !expanded ? (
            <PinRowMarker armed={armed} label={markerLabel} />
          ) : null}
        </div>
        {closed ? <span /> : <PinSignals {...signals} stowed={wraps} />}
        <span
          onClick={stopRowToggle}
          className={`flex justify-end${wraps ? " h-7 items-center" : ""}`}
        >
          {closed ? (
            <Receipt model={model} armed={armed} />
          ) : isReservedPinKey(pin.key) ? (
            <ReservedPinPill
              pin={pin}
              armed={armed}
              mode={props.mode ?? "tab"}
            />
          ) : (
            <AnswerPill model={model} armed={armed} />
          )}
        </span>
        <PinDetailsToggle
          pinKey={pin.key}
          expanded={expanded}
          armed={armed}
          onToggle={toggle}
          firstLine={wraps}
        />
      </div>
      {expanded ? (
        <PinDetail
          model={model}
          actions={reopen.button ?? props.actions}
          mode={props.mode}
          factsEnd={wraps && !closed ? <PinSignals {...signals} /> : undefined}
        />
      ) : null}
      {reopen.error ? (
        <p
          role="status"
          className="px-2 pb-1 text-[length:var(--text-body-dense)] text-[var(--status-warn)]"
        >
          {reopen.error}
        </p>
      ) : null}
    </div>
  );
});
