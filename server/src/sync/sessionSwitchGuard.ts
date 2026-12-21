// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6771 (D3): one payment-method change per session at a time.
 *
 * A per-session hold that `AccountRestart` takes at the start of a live switch,
 * a staged switch and a token-refresh restart, before its first `await`, so a
 * second change for the same session is refused instead of running blind (two
 * kills and two respawns into one tmux window, the 2026-12-18 overlap).
 *
 * The hold has two phases:
 *  - `running`: the change is in progress. A second `tryEnter` is refused, until
 *    the entry is older than {@link RUNNING_MAX_MS}; then the new change takes
 *    over (R11) and the old holder's {@link SessionSwitchGuard.owns} reads false,
 *    so it acts on nothing further.
 *  - `settling`: the change returned after it dispatched a spawn. A switch
 *    answers before its session is back (#1555), so the next change is refused
 *    while the session is not active again, for at most {@link SWITCH_SETTLE_MS}.
 *
 * Pure and in memory: no timers (expired entries are cleared lazily on the next
 * `tryEnter`), so nothing outlives the engine; the clock is a plain public
 * property so a test can move it without importing this module.
 */

/**
 * How long a session refuses the next change after a change dispatched a spawn,
 * while the session is not active again: the daemon's 60 s startup timer for a
 * spawned session (`cli/src/daemon/sessionSpawner.ts`, the tmux webhook timeout)
 * plus 15 s. A respawn that never comes up blocks the session for this long at
 * most. The daemon side of an overlapping respawn is #7392.
 */
export const SWITCH_SETTLE_MS = 75_000;

/**
 * The ceiling on a `running` hold (R11). Above the computed worst case of a
 * running change: about 305 s for a live switch (home check 13 s, two
 * conversation RPCs 30 s each, the capacity wait 75 s, the interrupt 1.5 s, the
 * archive's kill 60 s, the spawn tail 10 s, the rollback about 86 s) and about
 * 308 s for a token-refresh restart. A hold this old belongs to a change stuck
 * on an await with no timeout; the next change ends it and takes over.
 */
export const RUNNING_MAX_MS = 360_000;

/** Which change holds the session. */
export type SwitchKind = "switch" | "stage" | "token-refresh";

/** Why a `tryEnter` was refused. */
export type SwitchRefusalReason = "running" | "settling";

export type SwitchEnterResult =
  | {
      ok: true;
      /** The ownership token: pass it to `owns` and `leave`. */
      holder: number;
      /** Set when an over-age `running` hold was ended to let this change in. */
      tookOver?: { kind: SwitchKind; ageMs: number };
    }
  | { ok: false; reason: SwitchRefusalReason; kind: SwitchKind };

/** One change's hold, threaded through its steps by `AccountRestart`. */
export interface ChangeRun {
  readonly holder: number;
  /** The method name the change's log lines carry. */
  readonly label: string;
  /** A spawn call was dispatched after the archive (R4): the hold settles. */
  respawnStarted: boolean;
  /** The lost-hold line was logged (R11: once). */
  lost: boolean;
}

/** A refusal of this module's rules; `httpStatus` keeps 409 on every route. */
export interface SwitchRefusal {
  type: "error";
  code: "switch_in_progress" | "switch_superseded" | "session_reconnected";
  httpStatus: 409;
  message: string;
}

/** R1: a second change while one holds the session (the payment method is unchanged). */
export function switchInProgressError(): SwitchRefusal {
  return {
    type: "error",
    code: "switch_in_progress",
    httpStatus: 409,
    message:
      "Another payment-method change for this session is still running, so this payment-method change was not made. Wait for it to finish and check the session before trying again.",
  };
}

/** R11: a change that lost its hold past the running ceiling; it did nothing further. */
export function switchSupersededError(): SwitchRefusal {
  return {
    type: "error",
    code: "switch_superseded",
    httpStatus: 409,
    message:
      "This payment-method change ran past its time limit and another change for this session took over, so it stopped. Check the session.",
  };
}

/** R5 (ER-8): a staged change whose session reconnected during its check; nothing was written. */
export function sessionReconnectedError(): SwitchRefusal {
  return {
    type: "error",
    code: "session_reconnected",
    httpStatus: 409,
    message:
      "The session reconnected while the change was checked, so the payment method was not changed. Apply it again to switch the running session.",
  };
}

interface SwitchHold {
  holder: number;
  kind: SwitchKind;
  phase: "running" | "settling";
  enteredAt: number;
  settleUntil?: number;
}

export class SessionSwitchGuard {
  /**
   * The clock. A hold measures a duration, so it is monotonic
   * (`performance.now`): a wall-clock jump (a node waking from sleep, an NTP
   * step) neither ends nor lengthens a hold (#6771 RES-2). A test moves it
   * with `guard.now = () => t`.
   */
  now: () => number = () => performance.now();

  /** Keyed on the resolved `session.id`, never a caller's id or tag (XR-13). */
  private readonly holds = new Map<string, SwitchHold>();
  /** Which session a live holder's token belongs to. */
  private readonly sessionOfHolder = new Map<number, string>();
  private nextHolder = 1;

  /**
   * Take the session's hold, or say why not. Synchronous, so a caller that runs
   * it before its first `await` cannot interleave with another change.
   */
  tryEnter(
    sessionId: string,
    kind: SwitchKind,
    sessionActive: boolean
  ): SwitchEnterResult {
    const now = this.now();
    this.clearExpiredSettling(now);
    const existing = this.holds.get(sessionId);
    let tookOver: { kind: SwitchKind; ageMs: number } | undefined;
    if (existing) {
      if (existing.phase === "running") {
        const ageMs = now - existing.enteredAt;
        if (ageMs < RUNNING_MAX_MS) {
          return { ok: false, reason: "running", kind: existing.kind };
        }
        // R11: the old holder is stuck past the ceiling. End its hold; its
        // ownership checks now read false, so it acts on nothing further.
        tookOver = { kind: existing.kind, ageMs };
        this.sessionOfHolder.delete(existing.holder);
      } else if (
        !sessionActive &&
        now < (existing.settleUntil ?? Number.NEGATIVE_INFINITY)
      ) {
        return { ok: false, reason: "settling", kind: existing.kind };
      }
      this.holds.delete(sessionId);
    }
    const holder = this.nextHolder++;
    this.holds.set(sessionId, {
      holder,
      kind,
      phase: "running",
      enteredAt: now,
    });
    this.sessionOfHolder.set(holder, sessionId);
    return tookOver ? { ok: true, holder, tookOver } : { ok: true, holder };
  }

  /** Whether this holder still holds its session's hold and is still running (R11). */
  owns(holder: number): boolean {
    const sessionId = this.sessionOfHolder.get(holder);
    if (sessionId === undefined) return false;
    const hold = this.holds.get(sessionId);
    return hold?.holder === holder && hold.phase === "running";
  }

  /**
   * Release the hold. With `respawnStarted` (a spawn call was dispatched after
   * the archive, whatever it answered) the hold turns `settling` for
   * {@link SWITCH_SETTLE_MS}; else it is deleted. A holder that no longer owns
   * the hold (ended by a take-over, or already left) changes nothing.
   */
  leave(holder: number, opts: { respawnStarted: boolean }): void {
    const sessionId = this.sessionOfHolder.get(holder);
    if (sessionId === undefined) return;
    this.sessionOfHolder.delete(holder);
    const hold = this.holds.get(sessionId);
    if (!hold || hold.holder !== holder || hold.phase !== "running") return;
    if (opts.respawnStarted) {
      this.holds.set(sessionId, {
        ...hold,
        phase: "settling",
        settleUntil: this.now() + SWITCH_SETTLE_MS,
      });
    } else {
      this.holds.delete(sessionId);
    }
  }

  /** Lazy clean-up: a settle window that has passed holds nothing back. */
  private clearExpiredSettling(now: number): void {
    for (const [sessionId, hold] of this.holds) {
      if (
        hold.phase === "settling" &&
        now >= (hold.settleUntil ?? Number.NEGATIVE_INFINITY)
      ) {
        this.holds.delete(sessionId);
      }
    }
  }
}
