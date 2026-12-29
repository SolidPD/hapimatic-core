// SPDX-License-Identifier: AGPL-3.0-only
import {
  isAutoPickEligible,
  pinDeadlineAfterMs,
  type PinContent,
  type PinDeadlineBy,
} from "@hapi/protocol";

import type { PinRow } from "./pinStore";

/**
 * The rules for a pin's automatic-pick deadline (issue #6452, epic #6446), as
 * pure functions so every transition is one table test. `PinStore` only decides
 * which transition happened and writes the result.
 *
 * Two invariants hold the safety line (rulings D6 and D7):
 * - an agent write only ever moves a running deadline later, never earlier;
 * - an operator's move or turn-off wins over agent writes until the question is
 *   settled and asked again.
 */

export type DeadlineState = {
  /** Epoch ms of the automatic pick; null when none is running. */
  at: number | null;
  by: PinDeadlineBy | null;
  /** The pin revision this state was last reconciled against. */
  revision: number | null;
  /** Changes whenever the deadline is armed or moved; names the automatic message. */
  id: string | null;
  /** When the operator last changed the pick (a pending report until a Submit says so). */
  changedAt: number | null;
};

export const NO_DEADLINE: DeadlineState = {
  at: null,
  by: null,
  revision: null,
  id: null,
  changedAt: null,
};

/**
 * - `create`: a new key.
 * - `update`: an open (or live) pin re-posted with changed content.
 * - `reraise-withdrawn`: a withdrawn pin re-posted, which re-opens it.
 * - `reopen-settled`: an answered, auto-answered or dismissed pin re-posted with
 *   `reopen`, which asks the question again.
 */
export type DeadlineTransition =
  | "create"
  | "update"
  | "reraise-withdrawn"
  | "reopen-settled";

function armed(
  next: PinContent,
  revision: number,
  now: number,
  newId: () => string,
  changedAt: number | null
): DeadlineState {
  const after = next.ifUnanswered?.after;
  if (!after || !isAutoPickEligible(next)) {
    return { ...NO_DEADLINE, revision, changedAt };
  }
  return {
    at: now + pinDeadlineAfterMs(after),
    by: "agent",
    revision,
    id: newId(),
    changedAt,
  };
}

/**
 * Whether the pick the operator would see changed: the duration, the named
 * option, or that option's label or consequence. Context, title, evidence and
 * plain-text edits are not, so an agent that regenerates its text on every loop
 * tick never pushes the deadline (the reason `after` is a duration).
 */
export function pickChanged(
  prev: PinContent | null,
  next: PinContent
): boolean {
  const before = prev?.ifUnanswered;
  const after = next.ifUnanswered;
  if (!before || !after) return true;
  if (before.after !== after.after || before.option !== after.option) {
    return true;
  }
  const optionOf = (content: PinContent) =>
    content.options?.find(option => option.id === after.option);
  const a = optionOf(prev);
  const b = optionOf(next);
  return a?.label !== b?.label || a?.consequence !== b?.consequence;
}

/**
 * #6994 round 9 (A; Matt's R9, 2026-11-29T01:08:22Z): `carryOff` says a pin
 * this one's posts have named holds the operator's off (`replacesOperatorOff`
 * over the pin's kept links), so every agent write, a create, an update, a
 * re-raise or a reopen, gives the same result: an armed pick is turned off as
 * the operator's (a pending report, so the next Submit says "Automatic pick:
 * off"), and a pin with no pick gets the off with none to report. A state
 * already off is kept as it is, with its own pending report.
 */
export function reconcileDeadline(input: {
  prev: DeadlineState;
  prevContent: PinContent | null;
  next: PinContent;
  transition: DeadlineTransition;
  revision: number;
  now: number;
  newId: () => string;
  carryOff?: boolean;
}): DeadlineState {
  const result = reconcileOwn(input);
  if (!input.carryOff || result.by === "off") return result;
  return result.at !== null
    ? operatorDeadline(
        result,
        { off: true },
        input.revision,
        input.now,
        input.newId
      )
    : operatorOffWithoutPick(result, input.revision);
}

function reconcileOwn(input: {
  prev: DeadlineState;
  prevContent: PinContent | null;
  next: PinContent;
  transition: DeadlineTransition;
  revision: number;
  now: number;
  newId: () => string;
}): DeadlineState {
  const { prev, prevContent, next, transition, revision, now, newId } = input;
  switch (transition) {
    case "create":
      return armed(next, revision, now, newId, null);
    case "reopen-settled":
      // A settled question asked again is a new question: the operator's old
      // setting and any unreported change go with the old one.
      return armed(next, revision, now, newId, null);
    case "reraise-withdrawn":
      // "Off" is the operator's strongest intent, so it survives a withdraw and
      // re-post; a moved time does not.
      if (prev.by === "off") return { ...prev, at: null, revision };
      return armed(next, revision, now, newId, null);
    case "update":
      break;
  }
  if (prev.by === "off") return { ...prev, revision };
  // An operator's time wins while it stands (D7). Once spent with no pick to
  // fire (the agent removed it and the tick stopped it), re-adding the pick
  // arms it from now below, which is never earlier than the spent time.
  if (prev.by === "operator" && prev.at !== null) {
    return { ...prev, revision };
  }
  // Removed (or no longer eligible, which the schema refuses): suspended, not
  // cleared, so removing and re-adding the pick can never move it earlier. The
  // scheduler and the web both require an eligible `ifUnanswered` to act.
  if (!next.ifUnanswered || !isAutoPickEligible(next)) {
    return { ...prev, revision };
  }
  if (prev.at === null) {
    // The agent arms this time, so it starts with no pending report: an
    // operator's spent move kept here would tell the agent its own time as one
    // the operator chose (#6532 S8).
    return armed(next, revision, now, newId, null);
  }
  if (!pickChanged(prevContent, next)) return { ...prev, revision };
  const pushed = Math.max(
    prev.at,
    now + pinDeadlineAfterMs(next.ifUnanswered.after)
  );
  return pushed === prev.at
    ? { ...prev, revision }
    : { ...prev, at: pushed, id: newId(), revision };
}

/**
 * The operator moved the pick to `at` (or turned a stopped one back on), or
 * turned it off. Always a pending report (ruling D5).
 */
export function operatorDeadline(
  prev: DeadlineState,
  request: { at: number } | { off: true },
  revision: number,
  now: number,
  newId: () => string
): DeadlineState {
  if ("off" in request) {
    return { ...prev, at: null, by: "off", revision, changedAt: now };
  }
  return {
    at: request.at,
    by: "operator",
    revision,
    id: newId(),
    changedAt: now,
  };
}

/**
 * #6994 (Matt's BH1): the operator's off on a pin with no automatic pick yet,
 * which the words guard sends as soon as words appear on it. It is kept like
 * any off: an agent re-post that adds a pick finds `by: "off"` and stays off
 * (`reconcileDeadline`'s `update` and `reraise-withdrawn`), so the pick can
 * never arm beside the words. It sets no pending report (`changedAt` null),
 * because the agent was never told a pick that did not exist, and a Submit must
 * never say "Automatic pick: off" for a pin that had none.
 */
export function operatorOffWithoutPick(
  prev: DeadlineState,
  revision: number
): DeadlineState {
  return { ...prev, at: null, by: "off", revision, changedAt: null };
}

/**
 * A new pin's deadline. #6994 (round 5, D1R; the board-26 PM's reading of
 * Matt's BH1, 2026-11-28T18:14Z): a pin created with `repeats` starts off when
 * any pin of the session it names holds the operator's off, open or closed
 * (round 6, ilv-F3), because the operator's words may still stand on the old
 * pin. A re-ask under a new key keeps the off as a re-post under the same key
 * does (`update` above),
 * and the pin shows "Automatic pick off" with its button. When the agent asked
 * this pin for a pick, the off it now holds is a pending report, as an off on a
 * running pick is (ER2; the Pins PM, round 5), so the next Submit says
 * "Automatic pick: off"; a pin with no pick has none to report
 * ({@link operatorOffWithoutPick}). Round 9 (A): the carry is
 * `reconcileDeadline`'s, so an update, a re-raise and a reopen give the same.
 */
export function createDeadline(input: {
  next: PinContent;
  now: number;
  newId: () => string;
  replacesOff: boolean;
}): DeadlineState {
  return reconcileDeadline({
    prev: NO_DEADLINE,
    prevContent: null,
    next: input.next,
    transition: "create",
    revision: 1,
    now: input.now,
    newId: input.newId,
    carryOff: input.replacesOff,
  });
}

/**
 * #6994 (Matt's BH1): the operator's change to an open pin's pick. A move needs
 * an eligible pick ("no_pick" otherwise); an off does not
 * ({@link operatorOffWithoutPick}). An off names the running time it replaced,
 * or null when none ran, so the words guard holds that time with no read.
 */
export function operatorChange(
  prev: DeadlineState,
  content: PinContent,
  request: { at: number } | { off: true },
  revision: number,
  now: number,
  newId: () => string
): { next: DeadlineState; replacedAt?: number | null } | "no_pick" {
  const eligible = isAutoPickEligible(content);
  if (!("off" in request)) {
    return eligible
      ? { next: operatorDeadline(prev, request, revision, now, newId) }
      : "no_pick";
  }
  return {
    next: eligible
      ? operatorDeadline(prev, request, revision, now, newId)
      : operatorOffWithoutPick(prev, revision),
    replacedAt:
      eligible && prev.at !== null && prev.by !== "off" ? prev.at : null,
  };
}

/**
 * An operator's question or note turns a running pick off (ruling D3): they are
 * engaged, so the default should not land while the agent answers them.
 */
export function deadlineOffForQuestion(
  prev: DeadlineState,
  now: number
): DeadlineState {
  return { ...prev, at: null, by: "off", changedAt: now };
}

/**
 * #8157: an answer or dismissal of the operator's was recorded moot. No pick may
 * answer the pin against it: their own off, but silent, because the message that
 * brought the answer says it; an untold change of a running pick stays to be told.
 * Null on an off or a closed pin (superseded: withdrawn, a closure not reopened).
 */
export function deadlineOffForMootAnswer(
  row: PinRow,
  content: PinContent
): DeadlineState | null {
  const prev = deadlineOf(row);
  const waits =
    row.status === "open" ||
    (row.status === "withdrawn" && (!row.closure_json || row.reopened_at));
  if (!waits || prev.by === "off") return null;
  return prev.at !== null && isAutoPickEligible(content)
    ? { ...prev, at: null, by: "off" }
    : operatorOffWithoutPick(prev, row.revision);
}

/**
 * A pin whose revision moved without these rules running (a build without
 * #6452 edited it). Re-arm as if the pick changed, never earlier than it was;
 * an operator's setting stands.
 */
export function reconcileForeignEdit(
  prev: DeadlineState,
  content: PinContent,
  revision: number,
  now: number,
  newId: () => string
): DeadlineState {
  return reconcileDeadline({
    prev,
    prevContent: null,
    next: content,
    transition: "update",
    revision,
    now,
    newId,
  });
}

/** A report is pending when the operator changed the pick after the last report. */
export function isDeadlineReportPending(
  changedAt: number | null,
  reportedAt: number | null
): boolean {
  return changedAt !== null && (reportedAt === null || reportedAt < changedAt);
}

// ── The stored form (`session_pins`), shared by pinStore.ts and pinClosures.ts ──

/** A row's deadline columns; absent on a row read before the #6452 migration. */
export type DeadlineColumns = {
  deadline_at?: number | null;
  deadline_by?: PinDeadlineBy | null;
  deadline_revision?: number | null;
  deadline_id?: string | null;
  deadline_changed_at?: number | null;
};

/** The SQL assignments for a deadline state; bind them with `deadlineParams`. */
export const DEADLINE_ASSIGN =
  "deadline_at = ?, deadline_by = ?, deadline_revision = ?, deadline_id = ?, deadline_changed_at = ?";

export function deadlineParams(
  state: DeadlineState
): [number | null, string | null, number | null, string | null, number | null] {
  return [state.at, state.by, state.revision, state.id, state.changedAt];
}

export function deadlineOf(row: DeadlineColumns): DeadlineState {
  return {
    at: row.deadline_at ?? null,
    by: row.deadline_by ?? null,
    revision: row.deadline_revision ?? null,
    id: row.deadline_id ?? null,
    changedAt: row.deadline_changed_at ?? null,
  };
}
