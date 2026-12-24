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
 * P-REVOKE skip, the remote-only rotation re-check defer, an unsaved rotation,
 * a pass abort) write nothing: they last one pass or are a true fault, so the
 * copy should read stalled if it stays. Issue #7206 (R6): a failed, refused or
 * not-found rotation also REMOVES the stored hold
 * ({@link rotationOutcomeClearsHold}), and so does a proven rotate decision
 * over a remote-session fault hold, so an old hold cannot mask a failing
 * rotation; an unsaved rotation keeps it (named limit L8). Issue #7554 (R9): a
 * rotation that could not take the login's locks records `login-lock` instead.
 */
import {
  HOLD_REFRESH_MS,
  REMOTE_SESSION_CAUSE_KINDS,
  degradedHoldCause as sharedDegradedHoldCause,
  holdCauseKind,
  remoteSessionHoldCause as sharedRemoteSessionHoldCause,
  type HoldKind,
  type RefreshHold,
} from "@hapi/protocol";
import type { DaemonState, Machine } from "@/api/types";
import type { ChainVerdictCause } from "./remoteChainIndependence";

/**
 * Issue #7206 (R3): every verdict cause is classed in the shared cause table,
 * so a cause #6997 adds later fails typecheck here until it is classed.
 */
void (REMOTE_SESSION_CAUSE_KINDS satisfies Record<
  ChainVerdictCause | "switch-off",
  HoldKind
>);

/** A hold is rewritten at least this often while it lasts (`seenAt`). */
export { HOLD_REFRESH_MS };

/**
 * A change of cause or holders alone is written at most this often, because
 * every write rewrites the record and `index.json`, and a degraded axis or a
 * verdict cause can flap between 60 s passes.
 */
export const HOLD_CHANGE_MIN_MS = 10 * 60_000;

/**
 * The cause of a remote-session skip; an absent cause is the gate-off skip.
 * Typed on the verdict cause; the string comes from the shared table (#7206).
 */
export function remoteSessionHoldCause(
  cause: ChainVerdictCause | null | undefined
): string {
  return sharedRemoteSessionHoldCause(cause);
}

/** The cause of a degraded-view skip, naming each axis the pass lost. */
export function degradedHoldCause(axes: readonly string[]): string {
  return sharedDegradedHoldCause(axes);
}

/**
 * Issue #7206 (R6, M1): whether the backstop's rotation outcome removes the
 * stored hold. The pass chose to rotate, so no hold applies: `transient` (an
 * OAuth failure or any refusal under the lock), `permanent` and `not-found`
 * clear it; `success` moves the expiry (the reader ignores the old hold) and
 * `unsaved` keeps it (L8).
 */
export function rotationOutcomeClearsHold(kind: string): boolean {
  return kind === "transient" || kind === "permanent" || kind === "not-found";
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
 * last written at least {@link HOLD_CHANGE_MIN_MS} ago.
 *
 * Issue #7206 (R5): `since` is the start of the current run of same-kind
 * causes (`holdCauseKind`): kept across a cause change within one kind (a
 * flapping degraded axis does not restart a fault's hour), reset on a change
 * of kind or a new expiry. A change from a fault to a deliberate cause is
 * written at once, without the {@link HOLD_CHANGE_MIN_MS} wait, so a recovered
 * fault never stays on the record. `since` therefore measures the run of
 * written fault holds; passes that write no hold leave it standing (L7).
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
  const currentKind = holdCauseKind(current.cause);
  const wantKind = holdCauseKind(want.cause);
  const sameRun = currentKind === wantKind;
  if (age > HOLD_REFRESH_MS) {
    return next(sameRun ? current.since : nowMs);
  }
  if (sameCause && sameHolders(current.holders, holders)) return null;
  const recovered = currentKind === "fault" && wantKind === "deliberate";
  if (age < HOLD_CHANGE_MIN_MS && !recovered) return null;
  return next(sameRun ? current.since : nowMs);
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

/**
 * Issue #7251 (R4): the machine as the daemon caches it, with this daemon's
 * account-configs layout in its reported state (true = the machine-wide
 * folder). Same shape and travel as {@link withRotatorRole}: the value rides the
 * connect-time state update, and the hub's sign-in reads it to write the one
 * folder this daemon's sessions read.
 */
export function withAccountConfigsLayout<
  T extends Pick<Machine, "daemonState">,
>(machine: T, layout: { shared: boolean }): T {
  const state: DaemonState = machine.daemonState ?? { status: "offline" };
  return {
    ...machine,
    daemonState: { ...state, accountConfigsShared: layout.shared },
  };
}
