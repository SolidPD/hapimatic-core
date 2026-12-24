// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The next run of a task, with one warning per task and value when a part of a
 * stored limit is no limit, or when the limits leave the task no time at all
 * (#4067). The limits are read again on every run, so each is said once.
 */

import type { ErrorLogger } from "../../../logging/errorLogger";
import {
  calculateNextWithLayers,
  requireKnownZone,
  type JsonLimit,
} from "./temporalFilter";
import type { ScheduledTask, UpdateScheduledTask } from "./types";
import { BACKOFF_DELAYS_MS } from "./types";

/** A save that sends one of these plans the task from now. */
const TIMES = [
  "scheduleType",
  "cronExpression",
  "scheduledAt",
  "intervalMs",
  "timezone",
  "enabled",
] as const;

export class LimitWarnings {
  /** `<task id>:<what>` → the stored text already warned about. */
  private readonly warned = new Map<string, string>();

  constructor(private readonly errorLogger?: ErrorLogger | null) {}

  /** The next run of a task. Throws when it cannot be planned (#7487). */
  planRun(task: ScheduledTask): number | null {
    requireKnownZone(task);
    return this.nextRun(task, Date.now());
  }

  /** The first run after `from` that the task's limits allow. */
  nextRun(task: ScheduledTask, from: number): number | null {
    const next = calculateNextWithLayers(task, from, (limit, parts) =>
      this.warn(
        task,
        limit,
        `cannot read ${parts.join(", ")} in its ${limit}, which counts as no limit`
      )
    );
    const free = { ...task, operatingSchedule: null, exclusionSchedule: null };
    if (next === null && calculateNextWithLayers(free, from) !== null) {
      this.warn(task, "never", "its hours, days and exclusions leave no run");
    }
    return next;
  }

  /**
   * The next run after a save, given the one planned from now: such a plan has
   * lost a run that is due or armed (jitter, backoff, a lock). When the save
   * sent only limits, that run stands if it is the earlier one and the new
   * limits allow it (#7487).
   */
  keepDueRun(
    before: ScheduledTask,
    task: ScheduledTask,
    planned: number | null,
    sent: UpdateScheduledTask
  ): number | null {
    if (TIMES.some(field => sent[field] !== undefined)) return planned;
    const due = before.nextExecutionAt;
    if (due === null || (planned !== null && planned <= due)) return planned;
    // Asked as a one-time run, the limits allow that very time or none.
    const once = { ...task, scheduleType: "at", scheduledAt: due } as const;
    return calculateNextWithLayers(once, due - 1) === due ? due : planned;
  }

  applyJitter(nextExecutionAt: number, jitterMaxMs: number | null): number {
    if (!jitterMaxMs || jitterMaxMs <= 0) return nextExecutionAt;
    return nextExecutionAt + Math.floor(Math.random() * jitterMaxMs);
  }

  applyBackoff(
    nextExecutionAt: number,
    consecutiveErrors: number,
    backoffConfig: string | null = null
  ): number {
    if (consecutiveErrors === 0) return nextExecutionAt;

    let delays: readonly number[] = BACKOFF_DELAYS_MS;

    if (backoffConfig) {
      try {
        const custom = JSON.parse(backoffConfig) as number[];
        if (
          Array.isArray(custom) &&
          custom.length > 0 &&
          custom.every(n => typeof n === "number")
        ) {
          delays = custom;
        }
      } catch (err) {
        if (this.errorLogger) {
          this.errorLogger.warn(
            "[Scheduler] Invalid backoff config — using defaults",
            {
              category: "scheduler-config",
              stack: err instanceof Error ? err.stack : null,
              context: {
                error: err instanceof Error ? err.message : String(err),
              },
            }
          );
        } else {
          console.warn(
            `[Scheduler] Invalid backoff config — using defaults:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }

    const delayIndex = Math.min(consecutiveErrors, delays.length - 1);
    const delay = delays[delayIndex];
    return nextExecutionAt + delay;
  }

  forget(taskId: string): void {
    for (const what of ["operatingSchedule", "exclusionSchedule", "never"]) {
      this.warned.delete(`${taskId}:${what}`);
    }
  }

  private warn(
    task: ScheduledTask,
    what: JsonLimit | "never",
    message: string
  ): void {
    const key = `${task.id}:${what}`;
    const value =
      what === "never"
        ? `${task.operatingSchedule} ${task.exclusionSchedule}`
        : String(task[what]);
    if (this.warned.get(key) === value) return;
    this.warned.set(key, value);
    this.errorLogger?.warn(`[Scheduler] Task "${task.name}": ${message}`, {
      category: "scheduler-config",
      context: { taskId: task.id, value: value.slice(0, 200) },
    });
  }
}
