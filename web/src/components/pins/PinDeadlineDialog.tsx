// SPDX-License-Identifier: AGPL-3.0-only
import { useState, type CSSProperties, type ReactNode } from "react";
import { StickyNote, X } from "lucide-react";
import {
  PIN_DEADLINE_MAX_AHEAD_MS,
  PIN_DEADLINE_MIN_LEAD_MS,
  pinDeadlineAfterMs,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { PinActionButton } from "@/components/pins/PinAnswerControls";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/Input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import {
  pinDeadlineErrorMessage,
  useSetPinDeadline,
} from "@/hooks/queries/usePins";
import { ACTION_COLLAPSE_RANK } from "@/lib/pins/actionRowFit";
import { formatCountdown, type AutomaticPickState } from "@/lib/pins/deadline";
import type { PinViewModel } from "@/lib/pins/ledger";
import {
  clearWords,
  moveUnsentToNote,
  unsentWords,
  useStagedPin,
} from "@/lib/pins/staging";
import { useMinuteNow } from "@/lib/pins/useMinuteNow";
import {
  mayRestorePick,
  releaseHeldPick,
  replacedPinWords,
} from "@/lib/pins/wordsGuard";
import { cn } from "@/lib/utils";
import {
  formatZonedWhen,
  instantToZonedInput,
  nextWeekdayAt,
  wallTimeOn,
  zonedInputToInstant,
} from "@/lib/pins/zoneTime";

/**
 * #6452 (R6, R7, R8): the dialog that moves, stops, or restarts a pin's
 * automatic pick (mockup v6 `renderDeadline`, :879-890). Every time is shown
 * and read in the Pins zone (`PinsContext.timeZone`), never the device's: the
 * exact field converts with `zonedInputToInstant`, because the scheduler form's
 * conversion reads the device zone and shifts an edited time by its offset.
 */

const HOUR_MS = 60 * 60 * 1000;
const MOVES: ReadonlyArray<{ label: string; ms: number; what: string }> = [
  { label: "−1 h", ms: -HOUR_MS, what: "an hour earlier" },
  { label: "+1 h", ms: HOUR_MS, what: "an hour later" },
  { label: "+4 h", ms: 4 * HOUR_MS, what: "four hours later" },
  { label: "+1 day", ms: 24 * HOUR_MS, what: "a day later" },
  { label: "+1 week", ms: 7 * 24 * HOUR_MS, what: "a week later" },
];

/** Why an instant cannot be a pick time, or null: the server's own range. */
export function deadlineRangeProblem(at: number, now: number): string | null {
  if (at < now + PIN_DEADLINE_MIN_LEAD_MS) {
    return "That is under a minute from now";
  }
  if (at > now + PIN_DEADLINE_MAX_AHEAD_MS) {
    return "That is more than a year from now";
  }
  return null;
}

type Draft = { off: boolean; at: number };

const ICON: CSSProperties = { width: "12px", height: "12px" };

/**
 * #6994 (R14, RM1, H2r): why a pick cannot be turned on while the pin holds
 * the operator's words, with a draft to add as a note, and without one.
 */
export const PICK_WORDS_KEEP_OFF_TEXT =
  "The automatic pick stays off while this pin holds your words: add them as a note so your next Submit sends them, or clear them";
export const PICK_WORDS_KEEP_OFF_SENT_TEXT =
  "The automatic pick stays off while this pin holds your words: your next Submit sends them, or clear them";
export const PICK_WORDS_SAVE_TOOLTIP =
  "Your words on this pin keep the automatic pick off";
export const PICK_WORDS_NOTE_TOOLTIP =
  "Move the words not yet sent into this pin's note, so your next Submit sends them";
export const PICK_WORDS_CLEAR_TOOLTIP =
  "Forget every word typed on this pin, so its automatic pick can turn on";
/**
 * #6994 round 7 (W1; the Pins PM's words): the same refusal on a pin that
 * re-asks one holding the operator's words, whose Clear forgets those words.
 */
export const PICK_WORDS_REPLACED_KEEP_OFF_TEXT =
  "The automatic pick stays off while your words on the pin this one replaced remain";
export const PICK_WORDS_REPLACED_SAVE_TOOLTIP =
  "Your words on the pin this one replaced keep the automatic pick off";
export const PICK_WORDS_REPLACED_CLEAR_TOOLTIP =
  "Forget every word typed on the pin this one replaced, so this pin's automatic pick can turn on";

export type PinDeadlineDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: ApiClient | null;
  sessionId: string;
  model: PinViewModel;
  /** The pick as the dialog opens: armed at a time, or turned off. */
  state: Extract<AutomaticPickState, { kind: "armed" | "off" }>;
  timeZone: string;
  /** Tests inject the clock; the dialog reads it on every render. */
  now?: () => number;
};

export function PinDeadlineDialog(props: PinDeadlineDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        className="max-w-lg"
        description="Change when the session picks this pin's option for you"
      >
        <DialogHeader>
          <DialogTitle>Automatic pick</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so each opening starts from the pin. */}
        <DeadlineForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

function DeadlineForm(props: PinDeadlineDialogProps) {
  const { model, state, timeZone: zone } = props;
  useMinuteNow(); // re-render each minute, so the countdown and limits move
  const clock = props.now ?? Date.now;
  const now = clock();
  const afterMs = pinDeadlineAfterMs(model.ifUnanswered?.after ?? "");
  const [initial] = useState<Draft>(() =>
    state.kind === "armed"
      ? { off: false, at: state.at }
      : { off: true, at: now + afterMs }
  );
  const [draft, setDraft] = useState<Draft>(initial);
  const { setDeadline, isPending } = useSetPinDeadline(
    props.api,
    props.sessionId
  );
  const { showToast } = useToast();
  const { sessionId } = props;
  const key = model.pin.key;
  // #6994 (R14, RM1, H2r): a pick turned on, or moved, is a restore: refused
  // while the pin holds the operator's words. Turning it off never is.
  const drafts = unsentWords(useStagedPin(sessionId, key));
  const wordsKeepOff = !draft.off && !mayRestorePick(sessionId, key);
  // Round 7 (W1): words on the pin this one re-asks keep it off; the second
  // read re-renders the dialog when that pin's words change (its Clear).
  const replaced = wordsKeepOff ? replacedPinWords(sessionId, key) : undefined;
  useStagedPin(sessionId, replaced ?? key);

  const target =
    state.label === state.option
      ? state.option
      : `${state.option}. ${state.label}`;
  const changed =
    draft.off !== initial.off || (!draft.off && draft.at !== initial.at);
  const tomorrow = wallTimeOn(now, zone, { addDays: 1, hour: 9 });
  const monday = nextWeekdayAt(now, zone, 1, 9);

  // Each time control turns the pick on at the time it names.
  const choose = (at: number) => setDraft({ off: false, at });

  const save = async () => {
    if (isPending || !changed) return;
    if (!draft.off && !mayRestorePick(sessionId, key)) return;
    if (!draft.off) {
      // Checked again at Save: the dialog may have stayed open a while.
      const problem = deadlineRangeProblem(draft.at, clock());
      if (problem) {
        showToast(`${problem}: choose another time`, { type: "error" });
        return;
      }
    }
    try {
      await setDeadline(
        key,
        draft.off ? { off: true } : { at: new Date(draft.at).toISOString() }
      );
      // The operator's own choice now rules: the guard restores no time of its own.
      releaseHeldPick(sessionId, key);
      showToast(
        draft.off
          ? "Automatic pick off: the pin waits for you"
          : `Automatic pick at ${formatZonedWhen(draft.at, zone)}`,
        { type: "success" }
      );
      props.onOpenChange(false);
    } catch (error) {
      showToast(pinDeadlineErrorMessage(error), { type: "error" });
    }
  };

  return (
    <div className="mt-2 text-[length:var(--text-body)]">
      <p className="text-[var(--app-hint)]">
        If you haven&rsquo;t answered &ldquo;{model.pin.title}&rdquo;, the
        session picks <b className="text-[var(--app-fg)]">{target}</b> at:
      </p>
      <p className="mt-1 text-[length:var(--text-label-strong)] font-bold tabular-nums">
        {draft.off ? "Off: waits for you" : formatZonedWhen(draft.at, zone)}
      </p>
      {draft.off ? null : (
        <p className="text-[var(--status-warn)] tabular-nums">
          in {formatCountdown(draft.at, now)}
        </p>
      )}
      {wordsKeepOff && replaced !== undefined ? (
        <div
          role="status"
          data-pick-words-keep-off="replaced"
          className="mt-2 flex min-w-0 items-start gap-1.5"
        >
          <span className="min-w-0 flex-1 text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
            {PICK_WORDS_REPLACED_KEEP_OFF_TEXT}
          </span>
          <PinActionButton
            rank={ACTION_COLLAPSE_RANK.clear}
            content={PICK_WORDS_REPLACED_CLEAR_TOOLTIP}
            onClick={() => clearWords(sessionId, replaced)}
            icon={<X style={ICON} aria-hidden />}
            label="Clear"
          />
        </div>
      ) : wordsKeepOff ? (
        <div
          role="status"
          data-pick-words-keep-off=""
          className="mt-2 flex min-w-0 items-start gap-1.5"
        >
          <span className="min-w-0 flex-1 text-[length:var(--text-body-dense)] text-[var(--status-warn)]">
            {drafts ? PICK_WORDS_KEEP_OFF_TEXT : PICK_WORDS_KEEP_OFF_SENT_TEXT}
          </span>
          {drafts ? (
            <PinActionButton
              rank={ACTION_COLLAPSE_RANK.note}
              content={PICK_WORDS_NOTE_TOOLTIP}
              onClick={() => moveUnsentToNote(sessionId, key)}
              icon={<StickyNote style={ICON} aria-hidden />}
              label="Add as note"
            />
          ) : null}
          <PinActionButton
            rank={ACTION_COLLAPSE_RANK.clear}
            content={PICK_WORDS_CLEAR_TOOLTIP}
            onClick={() => clearWords(sessionId, key)}
            icon={<X style={ICON} aria-hidden />}
            label="Clear"
          />
        </div>
      ) : null}

      <Label>Move it by</Label>
      <div className="flex flex-wrap gap-1.5">
        {MOVES.map(move => (
          <Chip
            key={move.label}
            tooltip={`Move the pick ${move.what}`}
            problem={deadlineRangeProblem(draft.at + move.ms, now)}
            onPick={() => choose(draft.at + move.ms)}
          >
            {move.label}
          </Chip>
        ))}
      </div>

      <Label>Jump to</Label>
      <div className="flex flex-wrap gap-1.5">
        <Chip
          tooltip={`Pick at ${formatZonedWhen(tomorrow, zone)}`}
          problem={deadlineRangeProblem(tomorrow, now)}
          onPick={() => choose(tomorrow)}
        >
          Tomorrow 9 AM
        </Chip>
        <Chip
          tooltip={`Pick at ${formatZonedWhen(monday, zone)}`}
          problem={deadlineRangeProblem(monday, now)}
          onPick={() => choose(monday)}
        >
          Next Monday 9 AM
        </Chip>
      </div>

      <Label htmlFor="pin-deadline-exact">Exact date and time</Label>
      <Input
        id="pin-deadline-exact"
        type="datetime-local"
        value={instantToZonedInput(draft.at, zone)}
        min={instantToZonedInput(now + PIN_DEADLINE_MIN_LEAD_MS, zone)}
        max={instantToZonedInput(now + PIN_DEADLINE_MAX_AHEAD_MS, zone)}
        onChange={event => {
          const at = zonedInputToInstant(event.target.value, zone);
          if (at !== null) choose(at);
        }}
        className="w-full tabular-nums"
      />
      <p className="mt-1 text-[length:var(--text-caption)] text-[var(--app-hint)]">
        Times in {zone}
      </p>

      <div className="mt-3 flex items-center gap-2">
        <HoverTooltipButton
          type="button"
          content={
            draft.off
              ? "Turn the pick back on, the pin's own time from now"
              : "Never pick automatically: the pin waits for you"
          }
          onClick={() =>
            setDraft(
              draft.off
                ? { off: false, at: now + afterMs }
                : { ...draft, off: true }
            )
          }
          className="min-w-0 truncate text-left text-[length:var(--text-body-dense)] text-[var(--app-link)] hover:underline"
        >
          {draft.off ? "Turn automatic pick on" : "Turn automatic pick off"}
        </HoverTooltipButton>
        <span className="flex-1" />
        <Button
          type="button"
          variant="secondary"
          onClick={() => props.onOpenChange(false)}
          disabled={isPending}
        >
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => void save()}
          disabled={!changed || isPending || wordsKeepOff}
          tooltipOnDisabled
          title={
            wordsKeepOff
              ? replaced !== undefined
                ? PICK_WORDS_REPLACED_SAVE_TOOLTIP
                : PICK_WORDS_SAVE_TOOLTIP
              : changed
                ? undefined
                : "Nothing has changed"
          }
        >
          {isPending ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

function Label(props: { children: ReactNode; htmlFor?: string }) {
  return (
    <label
      htmlFor={props.htmlFor}
      className="mb-1 mt-3 block text-[length:var(--text-caption)] font-semibold text-[var(--app-hint)]"
    >
      {props.children}
    </label>
  );
}

/**
 * A preset time control. One out of range stays focusable, with its reason in
 * the tooltip, and does nothing (`aria-disabled`, as `Button`'s inert state).
 */
function Chip(props: {
  children: ReactNode;
  tooltip: string;
  problem: string | null;
  onPick: () => void;
}) {
  const { problem } = props;
  return (
    <HoverTooltipButton
      type="button"
      content={problem ?? props.tooltip}
      aria-disabled={problem ? true : undefined}
      onClick={problem ? undefined : props.onPick}
      className={cn(
        "rounded-md border border-[var(--app-border)] px-2 py-1 text-xs tabular-nums transition-colors",
        problem
          ? "cursor-not-allowed text-[var(--app-hint)] opacity-50"
          : "text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]"
      )}
    >
      {props.children}
    </HoverTooltipButton>
  );
}
