// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The next run of a task, with one warning per task and value when a part of a
 * stored limit is no limit, or when the limits leave the task no time at all
 * (#4067). The limits are read again on every run, so each is said once.
 */

import { read } from "@hapi/protocol/scheduleLimits";
import type { ErrorLogger } from "../../../logging/errorLogger";
import {
  calculateNextWithLayers,
  isLastMinute,
  requireKnownZone,
  type JsonLimit,
  type Pace,
} from "./temporalFilter";
import type { ScheduledTask } from "./types";
import {
  BACKOFF_DELAYS_MS,
  MISSED_TASK_GRACE_MS,
  ONESHOT_DEFER_WINDOW_MS,
  TICK_INTERVAL_MS,
} from "./types";
import { laterByTheClock, onTheWall } from "./wallClock";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** What an owner changes to move a task's runs; its limits only choose among them. */
const MOVES = [
  "scheduleType",
  "cronExpression",
  "scheduledAt",
  "intervalMs",
] as const;

/**
 * What became of the time a task is armed for (#7488). It stands until its run
 * has begun or its owner changes what decides it.
 * - `found`: by a start of the hub, or by a gate that skipped the run. A calendar
 *   run whose time is past is not made up;
 * - `kept`: a save left it as it is, or changed only the limits;
 * - `moved`: a save changed when the task runs;
 * - `ran`: its run has begun, or is booked as failed;
 * - `refused`: it is over, and no run was made.
 */
export type Armed = "found" | "kept" | "moved" | "ran" | "refused";

export class LimitWarnings {
  /** `<task id>:<what>` → the stored text already warned about. */
  private readonly warned = new Map<string, string>();

  constructor(private readonly errorLogger?: ErrorLogger | null) {}

  /**
   * The time a task is armed for next: the one rule for every plan (#7488).
   * Throws when it cannot be planned (#7487).
   */
  plan(task: ScheduledTask, armed: Armed): number | null {
    requireKnownZone(task);
    const now = Date.now();
    const { scheduleType, lastExecutedAt: last } = task;
    const due = task.nextExecutionAt ?? 0;
    // A last run since then is its run, whatever the caller knows.
    const hasRun = due > 0 && last !== null && last >= due;
    const stands = (armed === "found" || armed === "kept") && !hasRun;

    if (stands && due > 0 && due <= now) {
      // It is the tick's, which asks for its limits before it begins. A save
      // leaves it there when the new limits allow its time; a start of the hub
      // can come long after the end date.
      const free = {
        ...task,
        operatingSchedule: null,
        exclusionSchedule: null,
      };
      const isTicks =
        armed === "kept"
          ? this.allows(task, due)
          : scheduleType === "every" && this.allows(free, now);
      if (isTicks) return due;
    }

    const isAhead = stands && due > now;
    // While the hub was off, the one after that run can have come due as well.
    const became = hasRun && armed !== "found" ? "ran" : armed;
    const step = this.firstStep(task, became, isAhead, now);
    const next = step === null ? null : this.afterErrors(task, step, now);
    // Limits that changed, or that an update reads anew, give a time that is
    // earlier than the one it is armed for; so does the clock on the wall, for a
    // job that never ran and was armed by elapsed time. A one-time run that waits
    // for the begin of its lifetime has none.
    const spread = task.jitterMaxMs ?? 0;
    const isFirst = next === null || due <= next + spread;
    if (isAhead && isFirst && this.allows(task, due)) return due;
    if (next === null || next <= now) return next;
    const later = this.applyJitter(next, spread);
    return this.allows(task, later + TICK_INTERVAL_MS)
      ? later
      : this.inTime(task, next);
  }

  /** What a save does to the time a task is armed for. */
  armedAfterSave(before: ScheduledTask, task: ScheduledTask): Armed {
    if (!before.enabled) return "found";
    const isMoved =
      MOVES.some(field => before[field] !== task[field]) ||
      (task.scheduleType === "cron" && before.timezone !== task.timezone) ||
      // A job that never ran may be armed for its old start date: plan it anew.
      (task.lastExecutedAt === null &&
        before.lifetimeStart !== task.lifetimeStart);
    return isMoved ? "moved" : "kept";
  }

  /** True when the limits of a task whose plan found nothing never leave it a run. */
  standsStill(task: ScheduledTask, armed: Armed): boolean {
    const isPast =
      task.scheduleType === "at" && (task.scheduledAt ?? 0) <= Date.now();
    if (!task.enabled || isPast) return false;
    // One that came to its end date, or to its count, is over.
    if (task.lifetimeEnd === null && task.eventCountLimit === null) return true;
    const endless = { ...task, lifetimeEnd: null, eventCountLimit: null };
    return this.plan(endless, armed) === null;
  }

  /** The first time that the pace and the limits of a task allow. */
  private firstStep(
    task: ScheduledTask,
    armed: Armed,
    isAhead: boolean,
    now: number
  ): number | null {
    const { lastExecutedAt: last, intervalMs, nextExecutionAt: due } = task;
    if (task.scheduleType !== "every" || !intervalMs) {
      return this.nextRun(task, now);
    }
    if (last !== null) {
      const isOverdue = last + intervalMs <= now;
      // Nothing is overdue behind a run that began, was refused or is ahead.
      const isOwed = isOverdue && !isAhead && armed !== "ran";
      if (isOwed && armed !== "refused" && this.allows(task, now)) {
        // It owes the first of its own steps that was allowed, or the one behind
        // its last run or a later start date. One that goes on by days had no
        // step on its own day, so it owes none (#7757).
        // Its end date takes no step away: one behind it was not owed before it.
        const endless = { ...task, lifetimeEnd: null };
        const own = this.onPace(endless, last, last, "step");
        const isByDays =
          own === null && this.onPace(endless, last, last, "day") !== null;
        const start = Math.max(last, (task.lifetimeStart ?? 0) - intervalMs);
        const owed = own ?? start + intervalMs;
        if (!isByDays && owed <= now) return armed === "moved" ? now : owed;
      }
      return this.onPaceSince(task, last, now);
    }
    // One that never ran keeps the pace it was armed at, or else that of its
    // creation. Without an armed time, or when its owner moves it, it counts
    // from now, if that leaves it any time at all.
    const { createdAt } = task;
    // While its run at creation waits, it is armed for that one.
    const waitsUntil = createdAt + ONESHOT_DEFER_WINDOW_MS + TICK_INTERVAL_MS;
    const isWait = task.runOnceAtCreation && (due ?? 0) <= waitsUntil;
    // Nor is an armed time before the start date a pace. A start date that was
    // changed is "moved" and does not come here: there the armed time stays one,
    // unless it is an opening.
    const isNone = isWait || (due ?? 0) < (task.lifetimeStart ?? 0);
    // Nor an opening that it waited for: its limits made it that time, unless it is
    // the time of day that it began at: that of its start date, or of its creation
    // when that came later (#7732). Its spread can lie behind both.
    const spread = task.jitterMaxMs ?? 0;
    const timeOf = (at: number): number =>
      onTheWall(at, task.timezone).getTime() % DAY_MS;
    const begun = timeOf(Math.max(task.lifetimeStart ?? 0, createdAt));
    const isOpening =
      due !== null &&
      !this.allows(task, due - 1 - spread) &&
      (timeOf(due) < begun || timeOf(due) > begun + spread);
    const paces =
      isAhead || armed === "refused"
        ? [isNone || (isAhead && isOpening) ? null : due, createdAt, now]
        : [now, isOpening ? null : due, createdAt];
    // First a step of its own on one of them. Only then a job of whole days goes on
    // day by day (#7757), and only then the opening counts, both from its creation.
    const ways = [
      ["step", paces],
      ["day", intervalMs % DAY_MS === 0 ? [createdAt, ...paces] : []],
      [undefined, [createdAt]],
    ] as const;
    for (const [upTo, from] of ways) {
      for (const pace of new Set(from)) {
        const next = pace === null ? null : this.onPace(task, pace, now, upTo);
        if (next !== null) return next;
      }
    }
    return null;
  }

  /**
   * The pace of a last run. A run at creation may wait an hour, also to a time
   * that the limits exclude: it moves the next run by that hour at the most.
   */
  private onPaceSince(
    task: ScheduledTask,
    last: number,
    now: number
  ): number | null {
    const { createdAt, intervalMs, runOnceAtCreation } = task;
    const wait = Math.min(intervalMs!, ONESHOT_DEFER_WINDOW_MS);
    const isAtCreation = runOnceAtCreation && last < createdAt + wait;
    const made = { ...task, lastExecutedAt: null };
    for (const upTo of ["day", undefined] as const) {
      const next = this.onPace(task, last, now, upTo);
      const own = isAtCreation ? this.onPace(made, createdAt, now, upTo) : null;
      if (own !== null && (next === null || next > own + wait)) return own;
      if (next !== null) return next;
    }
    return null;
  }

  /**
   * The first allowed time after `from` on the pace that begins at `start`; the
   * planner decides the steps, and `upTo` how far they go. Since a last run these
   * are elapsed time; a task that never ran counts by the clock on the wall of its
   * zone, where a change of the clocks moves nothing.
   */
  private onPace(
    task: ScheduledTask,
    start: number,
    from: number,
    upTo?: Pace["upTo"]
  ): number | null {
    const { createdAt, intervalMs, lastExecutedAt: last } = task;
    const every = intervalMs!;
    // An hour more or less changes nothing for steps that divide the hour.
    const byTheClock = last === null && HOUR_MS % every !== 0;
    const begins = task.lifetimeStart ?? 0;
    // A start date behind its last run's next step began a pace of its own.
    if (last !== null && last + every < begins) start = begins;
    if (last === null && begins > Math.max(from, start)) {
      // One within the first interval begins none, or the job would run early and
      // at another time of day; but where its own pace has no time, it does.
      const free = { ...task, lifetimeStart: null, lifetimeEnd: null };
      // Only whole weeks go by days before it (#7757).
      const upToOwn = every % (7 * DAY_MS) === 0 ? "day" : "step";
      const own = { start, first: 1, byTheClock: true, upTo: upToOwn } as const;
      const isWithin = begins < laterByTheClock(start, every, task);
      if (!isWithin || !calculateNextWithLayers(free, start, undefined, own)) {
        const pace = { start: begins, first: 0, byTheClock, upTo };
        return this.nextRun(task, from, pace);
      }
    }
    // Never before one interval: from its last run, also when the hub's clock was
    // set back, or from its creation, unless it was set back behind that. The
    // slack is for a change of the clocks, which takes two hours at the most.
    let after = Math.max(from, begins - 1);
    let first: number;
    if (last !== null) first = Math.ceil((last + every - start) / every);
    else {
      const soonest = createdAt > from ? 0 : createdAt + every - 3 * HOUR_MS;
      after = Math.max(after, soonest);
      first = Math.floor((after - start) / every) - 1;
    }
    return this.nextRun(task, after, { start, first, byTheClock, upTo });
  }

  /**
   * The wait after errors is put on the next step. When that leaves the limits,
   * it counts from the failed run: over by that step, the step stands; else the
   * task waits for its next allowed time (#7488).
   */
  private afterErrors(
    task: ScheduledTask,
    step: number,
    now: number
  ): number | null {
    const { scheduleType, consecutiveErrors, backoffConfig } = task;
    const { lastExecutedAt: last } = task;
    const over = this.applyBackoff(step, consecutiveErrors, backoffConfig);
    if (over <= now || over === step) return step;
    if (this.allows(task, over + TICK_INTERVAL_MS)) return over;
    if (scheduleType === "at") return step; // it has no other time
    if (last !== null && last + (over - step) <= step) return step;
    if (scheduleType === "every") return this.onPace(task, step, over - 1);
    return this.nextRun(task, over - 1);
  }

  /**
   * The tick comes up to 30 s after a run is due. A run in the last 30 s of its
   * hours is due that much earlier, or chance would decide whether it is made.
   */
  private inTime(task: ScheduledTask, at: number): number {
    const limits = { ...task, lifetimeEnd: null, eventCountLimit: null };
    const sooner = at - TICK_INTERVAL_MS;
    const isLate =
      task.scheduleType === "every" &&
      !this.allows(limits, at + TICK_INTERVAL_MS) &&
      this.allows(limits, sooner);
    return isLate ? sooner : at;
  }

  /**
   * May a run begin now? Not in an hour or on a day that its owner excluded
   * (#7488), whatever moved it here: a hub that was off, a lock, a slow start.
   * A one-time run is still made up to an hour late, if its own time counts.
   */
  mayBegin(task: ScheduledTask, now: number): boolean {
    // An end date and a count are the plan's: a last run may be a little late.
    const limits = { ...task, lifetimeEnd: null, eventCountLimit: null };
    // Limits that cannot be asked exclude nothing, as one that cannot be read.
    if (read(() => this.allows(limits, now)) !== false) return true;
    const at = task.scheduledAt ?? now;
    const isLate = at < now && now - at <= MISSED_TASK_GRACE_MS;
    if (task.scheduleType !== "at" || !isLate) return false;
    return this.nextRun(task, at - 1) !== null && !isLastMinute(task);
  }

  /** Asked as a one-time run, the limits of a task allow that very time or none. */
  private allows(task: ScheduledTask, at: number): boolean {
    const once = { ...task, scheduleType: "at", scheduledAt: at } as const;
    return calculateNextWithLayers(once, at - 1) === at;
  }

  /** The first run after `from` that the task's limits allow. */
  nextRun(task: ScheduledTask, from: number, pace?: Pace): number | null {
    const next = calculateNextWithLayers(
      task,
      from,
      (limit, parts, misread) => {
        // One message for both, because a second one for the same text is not said.
        const faults = [
          ...(parts.length
            ? [`${parts.join(", ")} in its ${limit}, which counts as no limit`]
            : []),
          ...(misread.length
            ? [`all of ${misread.join(", ")} in its ${limit}`]
            : []),
        ];
        this.warn(task, limit, `cannot read ${faults.join("; nor ")}`);
      },
      pace
    );
    if (next !== null || pace?.upTo) return next;
    const free = { ...task, operatingSchedule: null, exclusionSchedule: null };
    if (calculateNextWithLayers(free, from, undefined, pace) !== null) {
      this.warn(task, "never", "its hours, days and exclusions leave no run");
    }
    return null;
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
