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
 * overdue copy is display-only (R9). PR 2 of #6162 adds the backstop's hold
 * facts and splits `overdue` into `deferred` and `stalled`.
 */
import type { AccountUsageStatus } from "./usage";

/** How long past its expiry a `refreshing` copy stays `transient`. */
export const REFRESHING_GRACE_MS = 15 * 60_000;

/** The facts the rule reads (an account-health entry carries both). */
export interface RefreshingStateInput {
  /** The copy's cached usage status. */
  usageStatus: AccountUsageStatus | null | undefined;
  /** The copy's stored token expiry, epoch ms (null or 0 when unknown). */
  expiresAt: number | null | undefined;
}

export type RefreshingState =
  /** Inside the normal rotation window: show it as today. */
  | { state: "transient"; expiredAt: number }
  /**
   * Past the window. `overdueMs` is the time since the token expired
   * (`nowMs - expiredAt`, at least `REFRESHING_GRACE_MS`).
   */
  | { state: "overdue"; expiredAt: number; overdueMs: number };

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
  return {
    state: "overdue",
    expiredAt: expiresAt,
    overdueMs: nowMs - expiresAt,
  };
}
