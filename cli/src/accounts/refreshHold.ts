// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6162 (PR 2, Task 10): the idle backstop's hold fact.
 *
 * When the machine rotator's idle backstop deliberately does not rotate an
 * expired or near-expiry account (a live session elsewhere holds it, a sibling
 * instance holds it, the view is degraded, …), it records WHY on this
 * instance's store record as `refreshHold`, so the display can tell a deferred
 * copy from a stalled one. This module holds the pure decisions; the service
 * only routes each backstop exit to {@link decideHoldWrite}.
 *
 * Exits that are NOT a hold (busy defers before expiry, the store-cache
 * P-REVOKE skip, the remote-only rotation re-check defer, a failed or unsaved
 * rotation, a pass abort) write nothing: they last one pass or are a true
 * fault, so the copy should read stalled if it stays.
 */
import { HOLD_REFRESH_MS, type RefreshHold } from "@hapi/protocol";
import type { DaemonState, Machine } from "@/api/types";
import type { ChainVerdictCause } from "./remoteChainIndependence";

/** A hold is rewritten at least this often while it lasts (`seenAt`). */
export { HOLD_REFRESH_MS };

/**
 * A change of cause or holders alone is written at most this often, because
 * every write rewrites the record and `index.json`, and a degraded axis or a
 * verdict cause can flap between 60 s passes.
 */
export const HOLD_CHANGE_MIN_MS = 10 * 60_000;

/** The cause of a remote-session skip; an absent cause is the gate-off skip. */
export function remoteSessionHoldCause(
  cause: ChainVerdictCause | null | undefined
): string {
  return `remote-session:${cause ?? "switch-off"}`;
}

/** The cause of a degraded-view skip, naming each axis the pass lost. */
export function degradedHoldCause(axes: readonly string[]): string {
  return `degraded:${axes.join("+")}`;
}

/** The hold an exit wants to record, before `since` and `seenAt`. */
export interface HoldWant {
  cause: string;
  holders: readonly string[];
  forExpiresAt: number;
}

function sameHolders(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * The hold to write, or null for no write. Writes when there is no hold, when
 * the hold is for another expiry, when it was last written more than
 * {@link HOLD_REFRESH_MS} ago, or when its cause or holders changed and it was
 * last written at least {@link HOLD_CHANGE_MIN_MS} ago. `since` is kept while
 * the cause and the expiry are unchanged.
 */
export function decideHoldWrite(
  current: RefreshHold | undefined,
  want: HoldWant,
  nowMs: number
): RefreshHold | null {
  const holders = [...want.holders].sort();
  const next = (since: number): RefreshHold => ({
    cause: want.cause,
    holders,
    forExpiresAt: want.forExpiresAt,
    since,
    seenAt: nowMs,
  });
  if (!current || current.forExpiresAt !== want.forExpiresAt) {
    return next(nowMs);
  }
  const age = nowMs - current.seenAt;
  const sameCause = current.cause === want.cause;
  if (age > HOLD_REFRESH_MS) {
    return next(sameCause ? current.since : nowMs);
  }
  if (sameCause && sameHolders(current.holders, holders)) return null;
  if (age < HOLD_CHANGE_MIN_MS) return null;
  return next(sameCause ? current.since : nowMs);
}

/**
 * Issue #6162 (Expert review M-1): the machine as the daemon caches it, with
 * this daemon's rotator role in its reported state. A machine that already
 * exists keeps its stored state on register, so the role travels in the
 * connect-time state update, which spreads this cached copy.
 */
export function withRotatorRole<T extends Pick<Machine, "daemonState">>(
  machine: T,
  role: { rotator: boolean }
): T {
  const state: DaemonState = machine.daemonState ?? { status: "offline" };
  return {
    ...machine,
    daemonState: { ...state, machineRotator: role.rotator },
  };
}
