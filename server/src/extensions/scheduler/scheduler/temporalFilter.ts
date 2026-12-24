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

import { Cron } from "croner";
import type { ScheduledTask } from "./types";

// ── Parsed JSON column shapes ──────────────────────────────────────

/** Parsed from `operating_schedule` JSON column */
export type OperatingSchedule = {
  everyNWeeks: number; // 1 = every week, 2 = every other week, etc.
  activeDays: number[]; // 0=Sun, 1=Mon, ..., 6=Sat
  clockIn: string; // "HH:MM" in task's timezone (e.g., "09:00")
  clockOut: string; // "HH:MM" in task's timezone (e.g., "17:00")
};

/** Parsed from `exclusion_schedule` JSON column */
export type ExclusionEntry = {
  label: string; // "Christmas", "Sprint Planning"
  month: number; // 1-12
  day: number; // 1-31
  annualRepeat: boolean; // true = recurs every year
  year?: number; // only if annualRepeat === false
};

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
>;

/** Maximum iterations for the filter loop safety valve */
const MAX_FILTER_ITERATIONS = 1000;

// ── Pure filter functions ──────────────────────────────────────────

/**
 * Compute integer calendar-day difference between two timestamps in a given timezone.
 * DST-safe: converts to YYYY-MM-DD strings first, eliminating 23h/25h day variation.
 */
export function calendarDayDiff(
  anchorMs: number,
  nowMs: number,
  tz: string
): number {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz });
  const anchorStr = fmt.format(new Date(anchorMs)); // "YYYY-MM-DD"
  const nowStr = fmt.format(new Date(nowMs));

  // Parse YYYY-MM-DD to UTC midnight Date for integer arithmetic
  const anchorDate = new Date(anchorStr + "T00:00:00Z");
  const nowDate = new Date(nowStr + "T00:00:00Z");

  return Math.floor((nowDate.getTime() - anchorDate.getTime()) / 86_400_000);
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
  if (activeDays.length === 0) return false;

  // Get day of week in the task's timezone
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
  });
  const weekdayStr = fmt.format(new Date(candidateMs));

  const dayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const dayOfWeek = dayMap[weekdayStr];
  if (dayOfWeek === undefined) return false;

  return activeDays.includes(dayOfWeek);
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
  // Extract HH:MM of candidate in task's timezone
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(candidateMs));
  const h = parts.find(p => p.type === "hour")?.value ?? "00";
  const m = parts.find(p => p.type === "minute")?.value ?? "00";

  // Normalize hour "24" → "00" (some locales produce this)
  const normalizedH = h === "24" ? "00" : h;
  const candidateTime = `${normalizedH.padStart(2, "0")}:${m.padStart(2, "0")}`;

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

  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  const partsList = fmt.formatToParts(new Date(candidateMs));
  const month = Number(partsList.find(p => p.type === "month")?.value);
  const day = Number(partsList.find(p => p.type === "day")?.value);
  const year = Number(partsList.find(p => p.type === "year")?.value);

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

// ── Base candidate calculation ─────────────────────────────────────

/**
 * Calculate the raw next candidate timestamp from the base schedule type.
 * This is the pure logic extracted from the old calculateNextExecution() switch.
 */
function calculateBaseCandidate(
  task: TemporalFilterInput,
  now: number
): number | null {
  switch (task.scheduleType) {
    case "at": {
      if (task.scheduledAt && task.scheduledAt > now) {
        return task.scheduledAt;
      }
      return null;
    }

    case "every": {
      if (!task.intervalMs) return null;
      const base = task.lastExecutedAt ?? now;
      return base + task.intervalMs;
    }

    case "cron": {
      if (!task.cronExpression) return null;
      try {
        const opts: Record<string, unknown> = {
          timezone: task.timezone,
        };
        // Use croner's startAt/stopAt for lifetime if applicable
        if (task.lifetimeStart) {
          opts.startAt = new Date(task.lifetimeStart).toISOString();
        }
        if (task.lifetimeEnd) {
          opts.stopAt = new Date(task.lifetimeEnd).toISOString();
        }
        const cron = new Cron(task.cronExpression, opts);
        const next = cron.nextRun();
        return next ? next.getTime() : null;
      } catch (error) {
        // Null would leave the task on, never running, and nobody told (#7487).
        throw new SchedulePlanError(
          findPlanProblem(task) ?? cannotBeWorkedOut(error)
        );
      }
    }

    default:
      return null;
  }
}

// ── Candidate advancement helpers ──────────────────────────────────

/**
 * Advance a candidate past the current failed layer.
 * Returns the next candidate to evaluate, or null if advancement is impossible.
 */
function advanceCandidate(
  task: TemporalFilterInput,
  candidate: number,
  _os: OperatingSchedule | null
): number | null {
  if (task.scheduleType === "at") {
    // One-shot: if the one time doesn't pass filters, it's blocked
    return null;
  }

  if (task.scheduleType === "every" && task.intervalMs) {
    // For interval-based: advance by one interval
    return candidate + task.intervalMs;
  }

  if (task.scheduleType === "cron" && task.cronExpression) {
    // For cron-based: ask croner for the next tick after this candidate
    try {
      const opts: Record<string, unknown> = {
        timezone: task.timezone,
        startAt: new Date(candidate + 1000).toISOString(), // 1s past current
      };
      if (task.lifetimeEnd) {
        opts.stopAt = new Date(task.lifetimeEnd).toISOString();
      }
      const cron = new Cron(task.cronExpression, opts);
      const next = cron.nextRun();
      return next ? next.getTime() : null;
    } catch {
      return null;
    }
  }

  return null;
}

// ── Reading the stored limits ──────────────────────────────────────

/** The limits stored as JSON text. The REST schema takes any string for both. */
export type JsonLimit = "operatingSchedule" | "exclusionSchedule";

/** Told which parts of a stored limit are no limit. */
type OnUnreadable = (limit: JsonLimit, parts: string[]) => void;

/**
 * Every stored value is read through here: a clean limit, or undefined when the
 * value is none. A value that cannot even be looked at (`Number()` throws on
 * some objects) is none either, so one job can never stop the others (#4067).
 */
function read<T>(clean: () => T | undefined): T | undefined {
  try {
    return clean();
  } catch {
    return undefined;
  }
}

/** A zone that does not exist makes every question about a day or hour throw. */
function isKnownTimeZone(timezone: string): boolean {
  return (
    read(() => new Intl.DateTimeFormat("en-US", { timeZone: timezone })) !==
    undefined
  );
}

/** What a reader reports when a limit is asked for in such a zone. */
const ZONE = "the time zone";

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

function readWeeks(value: unknown): number | undefined {
  const weeks = Number(value);
  return Number.isInteger(weeks) && weeks >= 1 ? weeks : undefined;
}

/** An empty list is a limit: no day at all. Text counts by the digits in it. */
function readDays(value: unknown): number[] | undefined {
  if (value === "") return EVERY_DAY;
  const days =
    typeof value === "string"
      ? EVERY_DAY.filter(day => value.includes(String(day)))
      : (value as number[]).filter(day => EVERY_DAY.includes(day));
  return days.length || (value as unknown[]).length === 0 ? days : undefined;
}

/**
 * A two-digit hour, then minutes or nothing. What follows them stays, because
 * the filter compares times as text; only an afternoon mark would be misread.
 */
const CLOCK_TIME = /^([01]\d|2[0-4])(:?[0-5]\d|$)(?!.*pm)/i;

/** An hour left empty is no limit on that side. */
function readHour(value: unknown, none: string): string | undefined {
  if (value === "") return none;
  return typeof value === "string" && CLOCK_TIME.test(value)
    ? value
    : undefined;
}

/**
 * Each part that is a limit limits the task; one that is none is left out and
 * reported. In a time zone that does not exist, a limit is dropped whole, so
 * that it never throws; a plan asks `requireKnownZone` first (#7487).
 */
function readOperatingSchedule(
  text: string | null,
  timezone: string,
  onUnreadable: (parts: string[]) => void
): OperatingSchedule | null {
  if (!text) return null;
  const stored = (read(() => JSON.parse(text)) ?? {}) as Partial<
    Record<keyof OperatingSchedule, unknown>
  >;
  const { everyNWeeks, activeDays, clockIn, clockOut } = stored;
  const weeks = read(() => readWeeks(everyNWeeks));
  const days = read(() => readDays(activeDays));
  const from = readHour(clockIn, "00:00");
  const to = readHour(clockOut, "24:00");

  const unreadable: string[] = [];
  if (weeks === undefined) unreadable.push("everyNWeeks");
  if (
    days === undefined ||
    (Array.isArray(activeDays) && days.length < activeDays.length)
  ) {
    unreadable.push("activeDays");
  }
  if (from === undefined) unreadable.push("clockIn");
  if (to === undefined) unreadable.push("clockOut");
  if (!isKnownTimeZone(timezone)) unreadable.push(ZONE);

  const os: OperatingSchedule = {
    everyNWeeks: weeks ?? 1,
    activeDays: days ?? EVERY_DAY,
    clockIn: from ?? "00:00",
    clockOut: to ?? "24:00",
  };
  if (!unreadable.length) return os;
  onUnreadable(unreadable);
  return unreadable.includes(ZONE) ? null : os;
}

function isExclusion(entry: Partial<ExclusionEntry> | null): boolean {
  return (
    typeof entry?.month === "number" &&
    typeof entry.day === "number" &&
    (Boolean(entry.annualRepeat) || typeof entry.year === "number")
  );
}

/**
 * The entries that can be read; one that cannot does not cost the others. An
 * entry for one year only needs its year. The time zone counts as above.
 */
function readExclusions(
  text: string | null,
  timezone: string,
  onUnreadable: (parts: string[]) => void
): ExclusionEntry[] {
  if (!text) return [];
  const stored: unknown = read(() => JSON.parse(text));
  if (!Array.isArray(stored)) {
    onUnreadable(["the list"]);
    return [];
  }
  const readable = (stored as ExclusionEntry[]).filter(isExclusion);
  if (readable.length === stored.length) {
    if (!stored.length || isKnownTimeZone(timezone)) return readable;
    onUnreadable([ZONE]);
    return [];
  }
  const first = stored.findIndex(entry => !isExclusion(entry)) + 1;
  const others = stored.length - readable.length - 1;
  onUnreadable([`entry ${first}`, ...(others ? [`${others} more`] : [])]);
  return isKnownTimeZone(timezone) ? readable : [];
}

// ── Main filter chain ──────────────────────────────────────────────

/**
 * Calculate the next execution time applying all 5 temporal filter layers.
 *
 * 1. Lifetime — reject if candidate is outside lifetime bounds
 * 2. Operating Schedule — reject if wrong week, day, or hour
 * 3. Exclusion Schedule — reject if on an excluded date
 * 4. Interval — already satisfied by the base candidate
 * 5. Event Count — reject if limit reached
 *
 * Returns the next valid execution time in ms, or null if no valid time exists.
 * A part of a stored limit that is no limit is left out and passed to
 * `onUnreadable`.
 */
export function calculateNextWithLayers(
  task: TemporalFilterInput,
  now: number,
  onUnreadable?: OnUnreadable
): number | null {
  // Layer 5 (Event Count) — check early, it's independent of candidate
  if (hasReachedEventLimit(task.eventCountCurrent, task.eventCountLimit)) {
    return null;
  }

  // Calculate raw candidate from base schedule type
  let candidate = calculateBaseCandidate(task, now);
  if (candidate === null) return null;

  // Read the JSON columns (once, before the loop)
  const os = readOperatingSchedule(
    task.operatingSchedule,
    task.timezone,
    parts => onUnreadable?.("operatingSchedule", parts)
  );
  const exclusions = readExclusions(
    task.exclusionSchedule,
    task.timezone,
    parts => onUnreadable?.("exclusionSchedule", parts)
  );

  const anchor = task.lifetimeStart ?? task.createdAt;

  // Filter loop with safety valve
  for (let i = 0; i < MAX_FILTER_ITERATIONS; i++) {
    // Layer 1 — Lifetime
    if (!isWithinLifetime(candidate, task.lifetimeStart, task.lifetimeEnd)) {
      // If we've passed the lifetime end, no future candidate will work
      if (task.lifetimeEnd !== null && candidate > task.lifetimeEnd) {
        return null;
      }
      // If before lifetime start, advance to lifetime start
      if (task.lifetimeStart !== null && candidate < task.lifetimeStart) {
        candidate = task.lifetimeStart;
        continue;
      }
    }

    // Layer 2 — Operating Schedule
    if (os) {
      if (!isActiveWeek(anchor, candidate, os.everyNWeeks, task.timezone)) {
        const advanced = advanceCandidate(task, candidate, os);
        if (advanced === null) return null;
        candidate = advanced;
        continue;
      }

      if (!isActiveDayOfWeek(candidate, os.activeDays, task.timezone)) {
        const advanced = advanceCandidate(task, candidate, os);
        if (advanced === null) return null;
        candidate = advanced;
        continue;
      }

      if (
        !isWithinActiveHours(candidate, os.clockIn, os.clockOut, task.timezone)
      ) {
        const advanced = advanceCandidate(task, candidate, os);
        if (advanced === null) return null;
        candidate = advanced;
        continue;
      }
    }

    // Layer 3 — Exclusion Schedule
    if (isExcluded(candidate, exclusions, task.timezone)) {
      const advanced = advanceCandidate(task, candidate, os);
      if (advanced === null) return null;
      candidate = advanced;
      continue;
    }

    // Layer 4 — Interval: already satisfied by base candidate calculation

    // All layers passed
    return candidate;
  }

  // Safety valve — max iterations reached
  console.warn(
    `[TemporalFilter] Safety valve: max ${MAX_FILTER_ITERATIONS} iterations reached. ` +
      `Returning null. Check schedule configuration.`
  );
  return null;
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
      !(isExclusion(entry) || (entry.year ?? "") === "")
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
  readOperatingSchedule(task.operatingSchedule, zone, parts => {
    for (const part of faultyHourParts(task.operatingSchedule, parts)) {
      faults.push({
        field: "operatingSchedule",
        message: "the active hours cannot be read",
        value: partValue(task.operatingSchedule, part),
      });
    }
  });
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
