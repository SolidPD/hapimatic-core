// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Temporal Filter Chain — Pure Functions
 *
 * 5-layer filter chain for the Advanced Scheduling System:
 *   1. Lifetime — Is the candidate within schedule start/end bounds?
 *   2. Operating Schedule — Is the candidate in an active week, day, and hour window?
 *   3. Exclusion Schedule — Is the candidate NOT on an excluded date?
 *   4. Interval — Does the candidate satisfy the interval/cron requirement? (handled by base calculation)
 *   5. Event Count — Has the event count limit been reached?
 *
 * All functions are pure (no side effects, no DB access, no imports from other
 * scheduler modules except types). This makes them testable without mocks.
 */

import {
  MAX_WEEKS,
  read,
  readExclusions as readStoredExclusions,
  readOperatingSchedule as readStoredHours,
  type ExclusionEntry,
  type OperatingSchedule,
} from "@hapi/protocol/scheduleLimits";
import { Cron } from "croner";
import type { ScheduledTask } from "./types";
import {
  laterByTheClock,
  offsetAt,
  onTheWall,
  turnOfTheClock,
} from "./wallClock";

// ── Parsed JSON column shapes ──────────────────────────────────────

export type { ExclusionEntry, OperatingSchedule };

/** Parsed from `rotation_config` JSON column */
export type RotationConfig = {
  mode: "count" | "time";
  count?: number; // rotate after X uses (count mode)
  day?: number; // 0-6 day of week to rotate (time mode)
  hour?: number; // 0-23 hour to rotate (time mode)
};

/** Parsed from `backoff_config` JSON column */
export type BackoffConfig = number[]; // Array of delay values in ms, indexed by error count

// ── Minimal input type for calculateNextWithLayers ─────────────────

/** Only the fields needed by the temporal filter chain */
export type TemporalFilterInput = Pick<
  ScheduledTask,
  | "scheduleType"
  | "cronExpression"
  | "scheduledAt"
  | "intervalMs"
  | "timezone"
  | "lastExecutedAt"
  | "createdAt"
  | "operatingSchedule"
  | "exclusionSchedule"
  | "lifetimeStart"
  | "lifetimeEnd"
  | "eventCountCurrent"
  | "eventCountLimit"
> &
  Partial<Pick<ScheduledTask, "nextExecutionAt">>;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * A 29 February comes again within eight years. What lies behind this is not looked
 * for: a next active week more than 571 weeks away counts as no time.
 */
const HORIZON_MS = 4000 * DAY_MS;

/** So many steps of its own does a job look at, or openings that its calendar misses. */
const MAX_TRIES = 1000;

/** Within 40 years each date has had each weekday, a 29 February too. */
const CALENDAR_MS = 40 * 366 * DAY_MS;

/**
 * Where an interval counts from, and the first step from there that it may take;
 * in elapsed time, or by the clock on the wall of its zone.
 */
export type Pace = {
  start: number;
  first: number;
  byTheClock: boolean;
  /**
   * How far it goes when its steps are never allowed: `step` stops there, `day`
   * goes on to an allowed day at its time of day. Without it, to the opening.
   */
  upTo?: "step" | "day";
};

// ── Pure filter functions ──────────────────────────────────────────

/**
 * Compute integer calendar-day difference between two timestamps in a given timezone.
 * DST-safe: counts the dates on the wall, eliminating 23h/25h day variation.
 */
export function calendarDayDiff(
  anchorMs: number,
  nowMs: number,
  tz: string
): number {
  const dayOf = (at: number): number =>
    Math.floor(onTheWall(at, tz).getTime() / DAY_MS);
  return dayOf(nowMs) - dayOf(anchorMs);
}

/**
 * Is the candidate timestamp in an active week?
 * Weeks are counted from an anchor (typically lifetime start or task creation).
 */
export function isActiveWeek(
  anchorMs: number,
  candidateMs: number,
  everyNWeeks: number,
  tz: string
): boolean {
  if (everyNWeeks <= 1) return true; // Every week is active
  const dayDiff = calendarDayDiff(anchorMs, candidateMs, tz);
  const weeksSinceAnchor = Math.floor(dayDiff / 7);
  return weeksSinceAnchor % everyNWeeks === 0;
}

/**
 * Is the candidate timestamp on an active day of the week?
 */
export function isActiveDayOfWeek(
  candidateMs: number,
  activeDays: number[],
  tz: string
): boolean {
  return activeDays.includes(onTheWall(candidateMs, tz).getUTCDay());
}

/**
 * Is the candidate timestamp within the active hours window?
 * Handles overnight spans (clockOut < clockIn, e.g., 22:00-06:00).
 */
export function isWithinActiveHours(
  candidateMs: number,
  clockIn: string,
  clockOut: string,
  tz: string
): boolean {
  // HH:MM of the candidate in the task's timezone
  const candidateTime = onTheWall(candidateMs, tz).toISOString().slice(11, 16);

  if (clockIn <= clockOut) {
    // Normal span: e.g., 09:00-17:00
    // clockIn is inclusive, clockOut is exclusive
    return candidateTime >= clockIn && candidateTime < clockOut;
  } else {
    // Overnight span: e.g., 22:00-06:00
    // Active if time >= clockIn OR time < clockOut
    return candidateTime >= clockIn || candidateTime < clockOut;
  }
}

/**
 * Is the candidate timestamp on an excluded date?
 */
export function isExcluded(
  candidateMs: number,
  exclusions: ExclusionEntry[],
  tz: string
): boolean {
  if (exclusions.length === 0) return false;

  const date = onTheWall(candidateMs, tz);
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();

  return exclusions.some(
    ex =>
      ex.month === month &&
      ex.day === day &&
      (ex.annualRepeat || ex.year === year)
  );
}

/**
 * Is the candidate timestamp within the schedule's lifetime bounds?
 */
export function isWithinLifetime(
  candidateMs: number,
  lifetimeStart: number | null,
  lifetimeEnd: number | null
): boolean {
  if (lifetimeStart !== null && candidateMs < lifetimeStart) return false;
  if (lifetimeEnd !== null && candidateMs > lifetimeEnd) return false;
  return true;
}

/**
 * Has the event count limit been reached?
 */
export function hasReachedEventLimit(
  eventCountCurrent: number,
  eventCountLimit: number | null
): boolean {
  if (eventCountLimit === null) return false;
  return eventCountCurrent >= eventCountLimit;
}

// ── Reading the stored limits ──────────────────────────────────────

/** The limits stored as JSON text. The REST schema takes any string for both. */
export type JsonLimit = "operatingSchedule" | "exclusionSchedule";

/**
 * Told which parts of a stored limit are no limit, and which hours count but
 * hold a rest without a meaning.
 */
type OnUnreadable = (
  limit: JsonLimit,
  parts: string[],
  misread: string[]
) => void;

/** A zone that does not exist makes every question about a day or hour throw. */
function isKnownTimeZone(timezone: string): boolean {
  return (
    read(() => new Intl.DateTimeFormat("en-US", { timeZone: timezone })) !==
    undefined
  );
}

/** What a reader reports when a limit is asked for in such a zone. */
const ZONE = "the time zone";

/**
 * Each part that is a limit limits the task; one that is none is left out and
 * reported (`@hapi/protocol/scheduleLimits`, which the edit form reads by too).
 * In a time zone that does not exist, a limit is dropped whole, so that it never
 * throws; a plan asks `requireKnownZone` first (#7487).
 */
function readOperatingSchedule(
  text: string | null,
  timezone: string,
  onUnreadable: (parts: string[], misread: string[]) => void
): OperatingSchedule | null {
  if (!text) return null;
  const { limits, unreadable, misread } = readStoredHours(text);
  const isKnownZone = isKnownTimeZone(timezone);
  const parts = isKnownZone ? unreadable : [...unreadable, ZONE];
  if (parts.length || misread.length) onUnreadable(parts, misread);
  return isKnownZone ? limits : null;
}

/** The entries that can be read. The time zone counts as above. */
function readExclusions(
  text: string | null,
  timezone: string,
  onUnreadable: (parts: string[]) => void
): ExclusionEntry[] {
  const { entries, unreadable } = readStoredExclusions(text);
  const isKnownZone = isKnownTimeZone(timezone);
  if (unreadable.length) onUnreadable(unreadable);
  else if (entries.length && !isKnownZone) onUnreadable([ZONE]);
  return isKnownZone ? entries : [];
}

/**
 * A one-time run in the minute that "all day" left out before #7488. It is made
 * at its time now; one that was missed is not made up, as it was not before.
 */
export function isLastMinute(task: TemporalFilterInput): boolean {
  const { operatingSchedule, scheduledAt: at, timezone } = task;
  const isInside = read(() => {
    const end = JSON.parse(operatingSchedule!).clockOut;
    return end !== "23:59" || isWithinActiveHours(at!, "", end, timezone);
  });
  return isInside === false;
}

// ── The next allowed time (#7732) ──────────────────────────────────

/** What chooses among the times of a task, as it was read. */
type Limits = {
  os: OperatingSchedule | null;
  exclusions: ExclusionEntry[];
  /** The weeks are counted from here. */
  anchor: number;
  tz: string;
};

/** Do the weekday, the week and the excluded dates allow this day? */
function isDayOpen(at: number, limits: Limits): boolean {
  const { os, exclusions, anchor, tz } = limits;
  return (
    (!os ||
      (isActiveDayOfWeek(at, os.activeDays, tz) &&
        isActiveWeek(anchor, at, os.everyNWeeks, tz))) &&
    !isExcluded(at, exclusions, tz)
  );
}

function isOpen(at: number, limits: Limits): boolean {
  const { os, tz } = limits;
  return (
    (!os || isWithinActiveHours(at, os.clockIn, os.clockOut, tz)) &&
    isDayOpen(at, limits)
  );
}

/** Limits that everybody can see to leave no time, so that nobody looks for one. */
function areNever({ os, exclusions }: Limits): boolean {
  const yearly = exclusions.filter(entry => entry.annualRepeat);
  return (
    os?.activeDays.length === 0 ||
    os?.clockIn === (os?.clockOut ?? "") ||
    (os?.clockIn === "24:00" && os.clockOut === "00:00") ||
    new Set(yearly.map(({ month, day }) => month * 100 + day)).size === 366
  );
}

/** Days until the next week of its rhythm; within such a week, to the next day. */
function daysToActiveWeek(at: number, { os, anchor, tz }: Limits): number {
  const rhythm = (os?.everyNWeeks ?? 1) * 7;
  const day = calendarDayDiff(anchor, at, tz) % rhythm;
  const inRhythm = day < 0 ? day + rhythm : day;
  return inRhythm < 7 ? 1 : rhythm - inRhythm;
}

/**
 * The first allowed time at or after `from`, or null when the limits leave none.
 * A closed time can open only when the hours begin, at midnight, or where the
 * clocks change, so it goes from one of these to the next, and over the weeks
 * that are off in one step.
 */
export function nextOpening(from: number, limits: Limits): number | null {
  const { os, tz } = limits;
  const [hours, minutes] = (os?.clockIn ?? "00:00").split(":").map(Number);
  const begin = hours * HOUR_MS + minutes * 60_000;
  let at = from;
  while (!isOpen(at, limits)) {
    const time = onTheWall(at, tz).getTime() % DAY_MS;
    const isToday = time < begin && isDayOpen(at, limits);
    const opens = isToday ? begin : daysToActiveWeek(at, limits) * DAY_MS;
    if (at + opens > from + HORIZON_MS) return null;
    at = turnOfTheClock(at, opens - time, tz);
  }
  return at;
}

function commonDivisor(a: number, b: number): number {
  return b === 0 ? a : commonDivisor(b, a % b);
}

/**
 * The first allowed step at or after `from`, or null when the limits never allow
 * one. It goes from opening to opening, so the way there costs nothing.
 *
 * After one round of its weeks the steps come to the same places again, so what
 * was closed stays closed. A step that only an excluded date closes is such a
 * place: from there the round begins again. When the clocks change within a round
 * they move the places of elapsed time, so one more round is looked at. The first
 * opening always counts, however short the steps are that lead there.
 */
function allowedStep(
  every: number,
  stepFrom: (time: number) => number,
  from: number,
  limits: Limits,
  byWall: boolean
): number | null {
  const { os, exclusions, tz } = limits;
  const anyDate = { ...limits, exclusions: [] };
  const weeks = (os?.everyNWeeks ?? 1) * 7 * DAY_MS;
  const round =
    Math.min(weeks / commonDivisor(every, weeks), MAX_TRIES) * every;

  let end = from + round;
  let isLast = byWall;
  let open = nextOpening(from, anyDate);
  while (open !== null && open < from + HORIZON_MS) {
    const at = stepFrom(open);
    const isPlace = isOpen(at, anyDate);
    if (isPlace && !isExcluded(at, exclusions, tz)) return at;
    const next = nextOpening(at, isPlace ? limits : anyDate);
    if (next === null) return null;
    if (isPlace) end = next + round;
    else if (next >= end) {
      const isSame = offsetAt(end, tz) === offsetAt(end - round, tz);
      if (isLast || isSame) return null;
      isLast = true;
      end = next + round;
    }
    open = next;
  }
  return null;
}

/**
 * The step of an interval (#7488, #7757, #7732). `onPace` in limitWarnings.ts says
 * from where, by which clock and after when it counts; the step is chosen here:
 * 1. Its own steps: whole intervals of elapsed time from its last run; one that
 *    never ran counts by the clock on the wall. The first one that is allowed.
 * 2. When none of them is, a change of the clocks has moved them out of its hours or
 *    off its day: then the same steps by the clock on the wall count. For a job that
 *    comes at the same times each day they also count when its own ones would be
 *    allowed again, but more than a day later than these.
 * 3. When none of these is allowed, whole days go on day by day, at their time of
 *    day, never before one interval. Such a day had no run, so it owes none.
 * 4. When its time of day is never allowed, the next opening.
 */
function nextStep(
  every: number,
  { start, first, byTheClock, upTo }: Pace,
  limits: Limits,
  /** Its own steps, and the days it goes on by, come later than these. */
  after: { step: number; day: number }
): number | null {
  const later = (ms: number, byWall: boolean): number =>
    byWall ? laterByTheClock(start, ms, { timezone: limits.tz }) : start + ms;
  const from = (step: number, byWall: boolean): number =>
    Math.max(
      (step === every ? after.step : after.day) + 1,
      later(first * every, byWall)
    );
  /**
   * The first step at or after a time, counted from the lowest offset around it.
   * The clocks take two hours at the most.
   */
  const stepFrom = (step: number, byWall: boolean) => {
    return (time: number): number => {
      const around = [-2, 2].map(n => offsetAt(time + n * HOUR_MS, limits.tz));
      const slack = byWall
        ? offsetAt(start, limits.tz) - Math.min(...around)
        : 0;
      let i = Math.ceil((time - slack - start) / step);
      while (later(i * step, byWall) < time) i++;
      return later(i * step, byWall);
    };
  };

  const byDays = every % DAY_MS === 0 && upTo !== "step" ? [DAY_MS] : [];
  for (const step of new Set([every, ...byDays])) {
    const find = (byWall: boolean): number | null =>
      allowedStep(
        step,
        stepFrom(step, byWall),
        from(step, byWall),
        limits,
        byWall
      );
    const own = find(byTheClock);
    const isDaily =
      step % DAY_MS === 0 || (DAY_MS % step === 0 && HOUR_MS % step !== 0);
    const isFar = isDaily && own !== null && own > from(step, true) + DAY_MS;
    const wall = byTheClock || (own !== null && !isFar) ? null : find(true);
    if (wall !== null && (own === null || wall < own - DAY_MS)) return wall;
    if (own !== null) return own;
  }
  if (upTo) return null;
  // Behind its next step, by the clock that brings it first.
  const next = [true, false].map(byWall =>
    stepFrom(every, byWall)(from(every, byWall))
  );
  return nextOpening(Math.min(...next), limits);
}

/** The first allowed time of a calendar (cron) expression at or after `from`. */
function nextCalendarTime(
  task: TemporalFilterInput,
  from: number,
  limits: Limits
): number | null {
  const { cronExpression, timezone, lifetimeEnd } = task;
  if (!cronExpression) return null;
  try {
    const stopAt = lifetimeEnd
      ? new Date(lifetimeEnd).toISOString()
      : undefined;
    const cron = new Cron(cronExpression, { timezone, stopAt });
    const isNear = (at: number): boolean => at < from + CALENDAR_MS;
    let open: number | null = from;
    for (let i = 0; open !== null && isNear(open) && i < MAX_TRIES; i++) {
      const next = cron.nextRun(new Date(open - 1))?.getTime();
      if (next === undefined) return null;
      // In the hour that comes twice, croner answers with the first one again.
      if (next < open) open = (Math.floor(open / 60_000) + 1) * 60_000;
      else if (isOpen(next, limits)) return next;
      else open = nextOpening(next, limits);
    }
    return null;
  } catch (error) {
    // Null would leave the task on, never running, and nobody told (#7487).
    throw new SchedulePlanError(
      findPlanProblem(task) ?? cannotBeWorkedOut(error)
    );
  }
}

/**
 * The next time that a task may run: its count, its lifetime, its hours, days and
 * excluded dates, and its interval, calendar expression or one time. Null when
 * there is none. A part of a stored limit that is no limit is left out and passed
 * to `onUnreadable`.
 *
 * With a `pace` it is a time after `now`. Without one an interval counts from the
 * last run, and a step that is over is still owed; but no day that it goes on by,
 * unless its stored next run is owed, which jitter and backoff put less than a
 * day later (#7757).
 */
export function calculateNextWithLayers(
  task: TemporalFilterInput,
  now: number,
  onUnreadable?: OnUnreadable,
  pace?: Pace
): number | null {
  const { scheduleType, intervalMs, scheduledAt, timezone: tz } = task;
  if (hasReachedEventLimit(task.eventCountCurrent, task.eventCountLimit)) {
    return null;
  }
  const os = readOperatingSchedule(
    task.operatingSchedule,
    tz,
    (parts, misread) => onUnreadable?.("operatingSchedule", parts, misread)
  );
  const exclusions = readExclusions(task.exclusionSchedule, tz, parts =>
    onUnreadable?.("exclusionSchedule", parts, [])
  );
  const anchor = task.lifetimeStart ?? task.createdAt;
  const limits: Limits = { os, exclusions, anchor, tz };
  if (areNever(limits)) return null;
  const begin = task.lifetimeStart ?? 0;

  let next: number | null = null;
  // The door takes a minute at the least; a stored step of under a second is none.
  if (scheduleType === "every" && intervalMs && intervalMs >= 1000) {
    const start = task.lastExecutedAt ?? now;
    const own =
      start + intervalMs < begin
        ? { start: begin, first: 0, byTheClock: false }
        : { start, first: 1, byTheClock: false };
    const owed = Math.min(now, (task.nextExecutionAt ?? Infinity) - DAY_MS);
    const after = pace
      ? { step: now, day: now }
      : { step: -Infinity, day: owed };
    next = nextStep(intervalMs, pace ?? own, limits, after);
  } else if (scheduleType === "cron") {
    next = nextCalendarTime(task, Math.max(now + 1, begin), limits);
  } else if (scheduleType === "at" && scheduledAt && scheduledAt > now) {
    const once = Math.max(scheduledAt, begin);
    next = isOpen(once, limits) ? once : null;
  }
  return isWithinLifetime(next ?? 0, null, task.lifetimeEnd) ? next : null;
}

// ── What cannot be planned (#7487) ─────────────────────────────────

/** The stored field that cannot be planned with, and why, in plain words. */
export type PlanProblem = { field: string; message: string };

export class SchedulePlanError extends Error {
  constructor(
    readonly problem: PlanProblem,
    options?: ErrorOptions
  ) {
    super(problem.message, options);
    this.name = "SchedulePlanError";
  }
}

const unknownZone = (timezone: string): PlanProblem => ({
  field: "timezone",
  message: `the time zone ${timezone} does not exist`,
});

const cannotBeWorkedOut = (error: unknown): PlanProblem => ({
  field: "schedule",
  message: `the next run cannot be worked out: ${error instanceof Error ? error.message : String(error)}`,
});

/**
 * Throws when only the zone keeps a stored limit from being read, because the
 * task would lose its hours in silence (#7487). A limit that is damaged as well
 * counts as none (#4067). Without a limit only a calendar expression uses the
 * zone, and its own calculation throws.
 */
export function requireKnownZone(task: TemporalFilterInput): void {
  const { timezone } = task;
  const check = (parts: string[]): void => {
    if (parts.length === 1 && parts[0] === ZONE) {
      throw new SchedulePlanError(unknownZone(timezone));
    }
  };
  readOperatingSchedule(task.operatingSchedule, timezone, check);
  readExclusions(task.exclusionSchedule, timezone, check);
}

function throws(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch {
    return true;
  }
}

/** A problem and what is wrong in its field, so that an old one is known again. */
type Fault = PlanProblem & { value: string };

const HOUR_PARTS = 4;

/** What a stored limit says in one part, null when it lacks it. */
function storedPart(text: string | null, part: string): unknown {
  return (
    read(() => (JSON.parse(text ?? "") as Record<string, unknown>)[part]) ??
    null
  );
}

/** That value as text, or the whole limit when it lacks the part. */
function partValue(text: string | null, part: string): string {
  const value = storedPart(text, part);
  return `${part}: ${value === null ? text : JSON.stringify(value)}`;
}

/**
 * The door takes what `OperatingScheduleSchema` takes, with its times as HH:MM,
 * and what a job runs with today: a part that is absent, null or empty is left
 * out, and that is no fault beside a part that can be read. The reader names it all the same, for the log.
 */
function faultyHourParts(text: string | null, unreadable: string[]): string[] {
  if (unreadable.length === HOUR_PARTS) return unreadable;
  return unreadable.filter(part => (storedPart(text, part) ?? "") !== "");
}

/**
 * So for `ExclusionEntrySchema`: an entry needs its month and day, and a year
 * that is a number if it has one. Without a year, one that is not repeated never
 * applies, and the log names it.
 */
function hasFaultyEntry(text: string | null): boolean {
  const list = read(() => JSON.parse(text ?? "") as unknown);
  if (!Array.isArray(list)) return true;
  return (list as Array<Partial<ExclusionEntry> | null>).some(
    entry =>
      typeof entry?.month !== "number" ||
      typeof entry.day !== "number" ||
      !(
        entry.annualRepeat ||
        typeof entry.year === "number" ||
        (entry.year ?? "") === ""
      )
  );
}

/** A limit reads its days and hours in the zone, so it is lost without one. */
function bringsLimit(task: TemporalFilterInput, before: SavedTask): boolean {
  const { operatingSchedule: hours, exclusionSchedule: dates } = task;
  const areNewDates = dates !== before.exclusionSchedule;
  return (
    Boolean(hours && hours !== before.operatingSchedule) ||
    (areNewDates && readExclusions(dates, "UTC", () => {}).length > 0)
  );
}

/** What each kind of task is planned by; without it there is no next run. */
const PLANNED_BY = {
  at: ["scheduledAt", "the time of the run is missing"],
  every: ["intervalMs", "the interval is missing"],
  cron: ["cronExpression", "the cron expression is missing"],
} as const;

/**
 * Every field of a task that cannot be read, the zone first. No gate for every
 * plan: an `every` task without hours never uses its zone, and a part of the
 * hours that cannot be read counts as no limit (#4067).
 */
function findFaults(task: TemporalFilterInput): Fault[] {
  const { timezone, cronExpression } = task;
  const faults: Fault[] = [];
  const isKnownZone = isKnownTimeZone(timezone);
  if (!isKnownZone) faults.push({ ...unknownZone(timezone), value: timezone });
  // An unknown zone is one fault: the others are looked for in one that exists.
  const zone = isKnownZone ? timezone : "UTC";
  const [field, message] = PLANNED_BY[task.scheduleType];
  if (!task[field]) faults.push({ field, message, value: "" });
  if (
    task.scheduleType === "cron" &&
    cronExpression &&
    throws(() => new Cron(cronExpression, { timezone: zone }).nextRun())
  ) {
    faults.push({
      field: "cronExpression",
      message: `the cron expression "${cronExpression}" cannot be read`,
      value: cronExpression,
    });
  }
  const hours = readOperatingSchedule(task.operatingSchedule, zone, parts => {
    for (const part of faultyHourParts(task.operatingSchedule, parts)) {
      faults.push({
        field: "operatingSchedule",
        message: "the active hours cannot be read",
        value: partValue(task.operatingSchedule, part),
      });
    }
  });
  if ((hours?.everyNWeeks ?? 1) > MAX_WEEKS) {
    faults.push({
      field: "operatingSchedule",
      message: `"every X weeks" goes up to ${MAX_WEEKS}`,
      value: "weeks",
    });
  }
  readExclusions(task.exclusionSchedule, zone, () => {
    if (!hasFaultyEntry(task.exclusionSchedule)) return;
    faults.push({
      field: "exclusionSchedule",
      message: "the excluded dates cannot be read",
      value: task.exclusionSchedule ?? "",
    });
  });
  return faults;
}

const toProblem = ({ field, message }: Fault): PlanProblem => ({
  field,
  message,
});

/**
 * The first field of a task that cannot be read, or null. It names why a
 * calendar plan throws.
 */
export function findPlanProblem(task: TemporalFilterInput): PlanProblem | null {
  const [first] = findFaults(task);
  return first ? toProblem(first) : null;
}

type SavedTask = TemporalFilterInput & { enabled: boolean };

/** All that `findFaults` reads: a change of none of them brings no fault. */
const READ_FIELDS = [
  "scheduleType",
  "scheduledAt",
  "intervalMs",
  "cronExpression",
  "timezone",
  "operatingSchedule",
  "exclusionSchedule",
] as const;

/**
 * The door of a save. A new task (`before` is null) and a switch-on are refused
 * for any fault, a change only for a fault that it brings: one that the task had
 * already never blocks another change, and a task that is off may keep it. Only
 * an old zone that does not exist refuses new hours or dates, which it would
 * lose in silence.
 */
export function refuseFaults(task: SavedTask, before: SavedTask | null): void {
  const isChange = before !== null && (before.enabled || !task.enabled);
  if (isChange && READ_FIELDS.every(field => task[field] === before[field])) {
    return;
  }
  const old = isChange ? findFaults(before) : [];
  const fault = findFaults(task).find(
    ({ field, value }) =>
      !old.some(known => known.field === field && known.value === value)
  );
  if (fault) throw new SchedulePlanError(toProblem(fault));
  if (isChange && task.enabled && !isKnownTimeZone(task.timezone)) {
    if (bringsLimit(task, before)) {
      throw new SchedulePlanError(unknownZone(task.timezone));
    }
  }
}

/** Plan for a save: an error of the calculation says so and names the schedule. */
export function planOrRefuse<T>(plan: () => T): T {
  try {
    return plan();
  } catch (error) {
    const { code } = Object(error) as { code?: unknown };
    const isStoreError = typeof code === "string" && code.startsWith("SQLITE_");
    if (error instanceof SchedulePlanError || isStoreError) throw error;
    throw new SchedulePlanError(cannotBeWorkedOut(error), { cause: error });
  }
}
