// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4194 (Task 7): after the hub interrupts a turn before it kills and
 * respawns the session (an account switch, a token-refresh restart, a
 * relaunch), the SDK launcher's next iteration must take no queued message: a
 * message pushed into the doomed process would be reported consumed and lost.
 *
 * The launcher arms the latch in its abort handler, before it awaits the stop,
 * and holds it at the top of its loop, before any credential read or message
 * fetch. It has its own field because the launcher's `requestedStop` is reset
 * at every iteration start. It is never armed by a user Stop or by the #1883
 * session-fatal auto-abort (that one kills nothing, so the latch would never
 * release). It lets a launcher go that is exiting, and releases after the bound
 * with one warning line; the loop then goes on as before (Fallback Preservation
 * Rule). It lives here, not in the launcher, so the launcher stays under the
 * 1,500-line limit (Lead PM ruling D1).
 *
 * Issue #7449: the session holds the latch (`Session.restartLatch`), not one
 * launcher, and the local launcher arms it too: an interrupt that lands in local
 * mode, or between the two modes, still holds the SDK launcher that comes next,
 * and so does one that a switch to local mode follows before the kill.
 */
import { isPreRestartOrigin } from "@hapi/protocol";
import { logger } from "@/ui/logger";
import { delay } from "@/utils/time";

/** The product bound: how long the latch waits for the kill. */
export const PRE_RESTART_LATCH_BOUND_MS = 10_000;
const PRE_RESTART_LATCH_POLL_MS = 100;

/** Options for {@link PreRestartLatch}; the product passes none. */
export interface PreRestartLatchOptions {
  /** Tests only: a bound other than {@link PRE_RESTART_LATCH_BOUND_MS}. */
  boundMs?: number;
  /** Tests only: the clock. */
  now?: () => number;
  /** Tests only: the wait between two checks of the exit. */
  sleep?: (ms: number) => Promise<unknown>;
}

export class PreRestartLatch {
  readonly boundMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private until: number | null = null;
  private fetched = false; // this iteration (since the loop-top hold) fetched
  private firstRefused = false; // and the latch refused its first fetch

  constructor(options: PreRestartLatchOptions = {}) {
    this.boundMs = options.boundMs ?? PRE_RESTART_LATCH_BOUND_MS;
    // A monotonic clock: a wall-clock step (WSL2 steps it back) never stretches the bound.
    this.now = options.now ?? (() => performance.now());
    this.sleep = options.sleep ?? delay;
  }

  get armed(): boolean {
    return this.until !== null;
  }

  /** Armed, and the iteration's first fetch was refused: no failed start (#4194). */
  get refusedFirst(): boolean {
    return this.until !== null && this.firstRefused;
  }

  /** In the launcher's message fetch: true takes nothing. */
  refusesFetch(): boolean {
    if (this.until !== null && !this.fetched) this.firstRefused = true;
    this.fetched = true;
    return this.until !== null;
  }

  /**
   * Arms for a pre-restart origin; returns whether it armed. Any other stop (a
   * user Stop, the session-fatal auto-abort, a mode-switch stop) does not. The
   * launcher also asks {@link refusesFetch} in its message fetch, so an interrupt
   * that lands inside an iteration (during its credential step, say) takes no
   * queued message either.
   */
  arm(origin: string): boolean {
    if (!isPreRestartOrigin(origin)) return false;
    this.until = this.now() + this.boundMs;
    logger.debug(`[remote]: pre-restart latch armed (${origin})`);
    return true;
  }

  /**
   * At the launcher's loop top: while armed, waits until the launcher is
   * exiting (it stays armed for the next launcher) or the bound passes (it
   * disarms). Returns whether the launcher is exiting (the caller then ends its
   * loop). Never throws.
   */
  async hold(exiting: () => unknown): Promise<boolean> {
    this.fetched = this.firstRefused = false; // the next iteration's record
    if (this.until === null) return Boolean(exiting());
    while (!exiting() && this.now() < this.until) {
      await this.sleep(PRE_RESTART_LATCH_POLL_MS);
    }
    if (exiting()) return true; // still armed: a mode switch is not the kill (#7449)
    this.until = null;
    logger.warn(
      `[remote]: the pre-restart latch ran ${this.boundMs} ms with no kill; taking messages again (#4194)`
    );
    return false;
  }
}
