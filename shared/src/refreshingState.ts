// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6162 (R3, R4, R9): the ONE rule for an account copy whose usage status
 * reads `refreshing`. Facts in, a state out; every surface (the account card,
 * its node row, the node card's account row, the "+ Add" modal) reads this rule
 * and never recomputes it, so no two surfaces can disagree.
 *
 * `refreshing` (#2281) begins `EXPIRY_BUFFER_MS` (5 min) before the token's
 * expiry and is meant to be the short wait until the daemon's backstop rotates
 * it. It has no time limit of its own, so a copy nothing rotates (a deferral
 * the backstop keeps on purpose, or a backstop that is not running) read
 * "Refreshing sign-in…" for days. This rule puts the limit on it:
 *
 * - `transient` while `nowMs < expiresAt + REFRESHING_GRACE_MS`: the normal
 *   rotation window; every surface stays as before (R3);
 * - `overdue` past it: the surface says when the token expired and how long
 *   ago (R4).
 *
 * Why 15 minutes past expiry (20 minutes of `refreshing` in all): the backstop
 * runs every 60 s and rotates an unbound copy inside the same 5-minute buffer
 * (its 30-minute lead applies only to locally bound accounts), the usage sampler
 * reads every 2 min, and 15 min still covers a daemon restart. One constant.
 *
 * The store's `expiresAt` is used while the status comes from the folder-first
 * token, so a folder ahead of the store reads `transient` a little longer; that
 * errs quiet.
 *
 * Nothing here reads or sets `unrefreshable` (the HARD spawn gate, #1520): an
 * overdue copy is display-only (R9).
 *
 * Past the window, PR 2 of #6162 reads the idle backstop's hold facts. A copy
 * whose entry carries no hold key (an older node, or an instance whose daemon is
 * not the machine rotator) stays the neutral `overdue`; a cause seen within
 * `2 * HOLD_REFRESH_MS` reads `deferred` (something is deliberately holding it);
 * any other copy, including a stale hold, reads `stalled` (nothing will refresh
 * it here, so sign in again if it stays).
 *
 * Issue #7206 (R1, R2): a current hold whose cause is a FAULT (this node's own
 * view degraded, its own copy unreadable, its own check erroring;
 * `holdCauseKind`) reads `stalled`, carrying the fault, once
 * `FAULT_HOLD_LIMIT_MS` has passed since the hold's `since`; a deliberate hold,
 * a fault under the limit, or a hold with no finite `since` reads `deferred`.
 */
import { FAULT_HOLD_LIMIT_MS, holdCauseKind } from "./refreshHoldCauses";
import type { AccountUsageStatus } from "./usage";

/** How long past its expiry a `refreshing` copy stays `transient`. */
export const REFRESHING_GRACE_MS = 15 * 60_000;

/**
 * Issue #6162 (PR 2): the idle backstop rewrites a lasting hold at least this
 * often, so a hold not seen for twice this long has ended.
 */
export const HOLD_REFRESH_MS = 60 * 60_000;

/** The facts the rule reads (an account-health entry carries both). */
export interface RefreshingStateInput {
  /** The copy's cached usage status. */
  usageStatus: AccountUsageStatus | null | undefined;
  /** The copy's stored token expiry, epoch ms (null or 0 when unknown). */
  expiresAt: number | null | undefined;
  /**
   * Issue #6162 (PR 2): the hold facts. An ABSENT `refreshHoldCause` means the
   * node sends none (`overdue`); null means the rotator holds nothing.
   */
  refreshHoldCause?: string | null;
  refreshHoldHolders?: string[];
  refreshHoldSeenAt?: number | null;
  /**
   * Issue #7206 (R4): when the current hold's run began. A fault hold reads
   * `stalled` once `FAULT_HOLD_LIMIT_MS` has passed since it; absent or null
   * (an older node) reads as 1.6.4 did.
   */
  refreshHoldSince?: number | null;
}

export type RefreshingState =
  /** Inside the normal rotation window: show it as today. */
  | { state: "transient"; expiredAt: number }
  /**
   * Past the window. `overdueMs` is the time since the token expired
   * (`nowMs - expiredAt`, at least `REFRESHING_GRACE_MS`).
   */
  | { state: "overdue"; expiredAt: number; overdueMs: number }
  /** Past the window and deliberately held (#6162 PR 2): `cause` says why. */
  | {
      state: "deferred";
      expiredAt: number;
      overdueMs: number;
      cause: string;
      holders: string[];
    }
  /**
   * Past the window and nothing holds it (#6162 PR 2), or a fault has held it
   * for `FAULT_HOLD_LIMIT_MS` (#7206 R1): then, and only then, `cause` and
   * `holders` name the fault.
   */
  | {
      state: "stalled";
      expiredAt: number;
      overdueMs: number;
      cause?: string;
      holders?: string[];
    };

/**
 * The state of one `refreshing` copy at `nowMs`, or null when the rule does not
 * apply: a status other than `refreshing`, or no usable expiry (null, 0, or not
 * a positive finite number). Pure: no clock read.
 */
export function classifyRefreshingState(
  input: RefreshingStateInput,
  nowMs: number
): RefreshingState | null {
  if (input.usageStatus !== "refreshing") return null;
  const expiresAt = input.expiresAt;
  if (
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0 ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }
  if (nowMs < expiresAt + REFRESHING_GRACE_MS) {
    return { state: "transient", expiredAt: expiresAt };
  }
  const past = { expiredAt: expiresAt, overdueMs: nowMs - expiresAt };
  if (input.refreshHoldCause === undefined)
    return { state: "overdue", ...past };
  const seenAt = input.refreshHoldSeenAt;
  if (
    typeof input.refreshHoldCause === "string" &&
    typeof seenAt === "number" &&
    Number.isFinite(seenAt) &&
    nowMs - seenAt <= 2 * HOLD_REFRESH_MS
  ) {
    const cause = input.refreshHoldCause;
    const holders = input.refreshHoldHolders ?? [];
    const since = input.refreshHoldSince;
    // #7206 (R1): a fault that has lasted the limit is not a hold any more. A
    // `since` later than now (clock skew) reads deferred (L3).
    if (
      holdCauseKind(cause) === "fault" &&
      typeof since === "number" &&
      Number.isFinite(since) &&
      nowMs - since >= FAULT_HOLD_LIMIT_MS
    ) {
      return { state: "stalled", ...past, cause, holders };
    }
    return { state: "deferred", ...past, cause, holders };
  }
  return { state: "stalled", ...past };
}
