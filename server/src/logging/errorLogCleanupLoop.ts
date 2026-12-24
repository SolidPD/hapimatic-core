// SPDX-License-Identifier: AGPL-3.0-only
import {
  type JobRegistry,
  SupervisedLoop,
  type SupervisedLoopOptions,
} from "@hapi/protocol";

import type { ErrorLogger } from "./errorLogger";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The wait between the end of one cleanup pass and the start of the next. */
export const ERROR_LOG_CLEANUP_INTERVAL_MS = DAY_MS;

/** The wait from the hub's start to its first pass. A restart stays fast, and a
 *  billing check that is overdue at the start (it comes after 5 minutes,
 *  `billable/reconcile.ts`) still runs before it. */
export const ERROR_LOG_CLEANUP_FIRST_DELAY_MS = 15 * 60 * 1000;

/** The most rows one step deletes. On made-up rows a step took a median of 6 ms
 *  on a laptop, and up to 2.4 s on a busy server's disk. Steps of 250 rows were
 *  no better: the longest step waits for the disk, not for the rows. */
export const ERROR_LOG_CLEANUP_STEP_ROWS = 500;

/** The wait between two steps of one pass, in which the hub does other work. */
export const ERROR_LOG_CLEANUP_STEP_PAUSE_MS = 1000;

/** Error-log entries older than this many days are deleted. */
export const ERROR_LOG_RETENTION_DAYS = 30;

export interface ErrorLogCleanupDeps {
  store: {
    errorLogs: {
      deleteOldestEntriesBefore(cutoffMs: number, maxRows: number): number;
    };
  };
  errorLogger: Pick<ErrorLogger, "info">;
}

/** What the running pass has done so far. */
interface CleanupPass {
  cutoffMs: number;
  startedAtMs: number;
  deleted: number;
  steps: number;
  longestStepMs: number;
}

/**
 * The error-log cleanup (#7467). One run of the loop is one step: it deletes at
 * most {@link ERROR_LOG_CLEANUP_STEP_ROWS} entries and names the wait to the
 * next run, a second while old entries may be left and a day once a step found
 * fewer. The first pass begins {@link ERROR_LOG_CLEANUP_FIRST_DELAY_MS} after
 * the start, so a hub that is restarted every day cleans up too.
 *
 * No last run is remembered across a restart: a pass that finds nothing costs
 * microseconds. `stop()` clears the waiting timer, so a stop in the middle of a
 * pass leaves whole steps done, and the first pass of the next start goes on
 * with the rest. The caller starts and stops the loop.
 */
export function createErrorLogCleanupLoop(
  opts: ErrorLogCleanupDeps & { node: string; registry: JobRegistry } & Pick<
      SupervisedLoopOptions,
      "now" | "setTimeoutFn" | "clearTimeoutFn"
    >
): SupervisedLoop {
  const now = opts.now ?? Date.now;
  let nextDelayMs = ERROR_LOG_CLEANUP_FIRST_DELAY_MS;
  let pass: CleanupPass | null = null;

  function step(): void {
    const nowMs = now();
    const cutoffNowMs = nowMs - ERROR_LOG_RETENTION_DAYS * DAY_MS;
    const current = (pass ??= {
      cutoffMs: cutoffNowMs,
      startedAtMs: nowMs,
      deleted: 0,
      steps: 0,
      longestStepMs: 0,
    });
    // The cut-off never moves on within a pass, so the pass has an end. It does
    // move back with a clock that was set back: by the corrected clock the old
    // cut-off could take entries that are younger than 30 days.
    current.cutoffMs = Math.min(current.cutoffMs, cutoffNowMs);
    // Set before the delete, so the retry after a failed step waits a day too.
    nextDelayMs = ERROR_LOG_CLEANUP_INTERVAL_MS;

    const stepStart = performance.now();
    let deleted: number;
    try {
      deleted = opts.store.errorLogs.deleteOldestEntriesBefore(
        current.cutoffMs,
        ERROR_LOG_CLEANUP_STEP_ROWS
      );
    } catch (err) {
      pass = null;
      console.error(
        `[ErrorLog] Cleanup failed after ${current.deleted} deleted entries:`,
        err
      );
      throw err; // the supervised loop records the failed run
    }
    current.longestStepMs = Math.max(
      current.longestStepMs,
      performance.now() - stepStart
    );
    current.deleted += deleted;
    current.steps += 1;

    if (deleted >= ERROR_LOG_CLEANUP_STEP_ROWS) {
      nextDelayMs = ERROR_LOG_CLEANUP_STEP_PAUSE_MS;
      return;
    }
    pass = null;
    if (current.deleted > 0) {
      opts.errorLogger.info(
        `Cleaned up ${current.deleted} error log entries older than 30 days`,
        {
          category: "error-log-cleanup",
          context: {
            steps: current.steps,
            longestStepMs: Math.round(current.longestStepMs),
            tookMs: Math.max(0, now() - current.startedAtMs),
          },
        }
      );
    }
  }

  return new SupervisedLoop({
    name: "error-log-cleanup",
    node: opts.node,
    intervalMs: ERROR_LOG_CLEANUP_INTERVAL_MS,
    getIntervalMs: () => nextDelayMs,
    immediate: false,
    registry: opts.registry,
    now: opts.now,
    setTimeoutFn: opts.setTimeoutFn,
    clearTimeoutFn: opts.clearTimeoutFn,
    tick: step,
  });
}
