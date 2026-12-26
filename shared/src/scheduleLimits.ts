// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What do the two stored limits of a scheduled job say (#7488)?
 *
 * REST takes any text for the active hours and the excluded dates. The hub reads
 * them to plan a job, and the edit form to show the job as the hub runs it, so
 * both ask here. Neither function throws, and neither knows a time zone.
 */

/** Parsed from the `operating_schedule` JSON column */
export type OperatingSchedule = {
  everyNWeeks: number; // 1 = every week, 2 = every other week, etc.
  activeDays: number[]; // 0=Sun, 1=Mon, ..., 6=Sat
  clockIn: string; // "HH:MM" in the task's timezone, inclusive
  clockOut: string; // "HH:MM", exclusive; "24:00" is the end of the day
};

/** Parsed from the `exclusion_schedule` JSON column */
export type ExclusionEntry = {
  label: string; // "Christmas", "Sprint Planning"
  month: number; // 1-12
  day: number; // 1-31
  annualRepeat: boolean; // true = recurs every year
  year?: number; // only if annualRepeat === false
};

export type OperatingScheduleReading = {
  limits: OperatingSchedule;
  /** The parts that are no limit, and so count as none. */
  unreadable: string[];
  /** The hours that count, but hold a rest without a meaning. */
  misread: string[];
};

export type ExclusionsReading = {
  entries: ExclusionEntry[];
  unreadable: string[];
  /** True when something that a person wrote is among the unreadable. */
  holdsWritten: boolean;
};

/**
 * Every stored value is read through here: a clean limit, or undefined when the
 * value is none. A value that cannot even be looked at (`Number()` throws on
 * some objects) is none either, so one job can never stop the others (#4067).
 */
export function read<T>(clean: () => T | undefined): T | undefined {
  try {
    return clean();
  } catch {
    return undefined;
  }
}

const START_OF_DAY = "00:00";
const END_OF_DAY = "24:00";
/** The last minute that a time field of the page can say. */
const LAST_MINUTE = "23:59";
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** The top limit of "every X weeks" (#7732): one with more runs in its first week alone. */
export const MAX_WEEKS = 10_000;

function readWeeks(value: unknown): number | undefined {
  const weeks = Number(value);
  if (weeks > MAX_WEEKS) return MAX_WEEKS + 1;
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

/** Hour, minutes and seconds. */
const CLOCK_TIME = /^(\d{1,2})(?::?([0-5]\d)(?::([0-5]\d))?)?/;
/** AM or PM, right behind them. */
const HALF_OF_DAY = /^([ap])\.?\s?m\b\.?/i;
/** An afternoon mark that stands elsewhere: the hour before it is not the one meant. */
const LATER_PM = /pm/i;

type Hour = { time: string; hasRest: boolean; isRounded?: boolean };

/** An hour left empty is no limit on that side. */
function readHour(value: unknown, none: string): Hour | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return { time: none, hasRest: false };
  const clock = CLOCK_TIME.exec(text);
  if (!clock) return undefined;
  const [time, digits, minutes, seconds] = clock;
  const behind = text.slice(time.length).trimStart();
  const [half, mark] = HALF_OF_DAY.exec(behind) ?? [""];
  const rest = behind.slice(half.length).trim();
  if (LATER_PM.test(rest)) return undefined;
  // "9.30" or "900": the hour alone would not be what was meant.
  if (rest && !minutes && !mark) return undefined;

  let hour = Number(digits);
  if (hour > 24) return undefined;
  const countsMark = Boolean(mark) && hour >= 1 && hour <= 12;
  if (countsMark) hour = (hour % 12) + (mark.toLowerCase() === "p" ? 12 : 0);
  // The filter compares whole minutes, so 09:00:30 begins, or ends, at 09:01.
  const isRounded = Number(seconds ?? 0) > 0;
  const minute = hour * 60 + Number(minutes ?? 0) + (isRounded ? 1 : 0);
  const inDay = Math.min(minute, 24 * 60);
  const two = (n: number): string => String(n).padStart(2, "0");
  return {
    time: `${two(Math.floor(inDay / 60))}:${two(inDay % 60)}`,
    hasRest: Boolean(rest) || (Boolean(mark) && !countsMark),
    isRounded,
  };
}

/** Each part that is a limit limits the job; one that is none is named (#4067). */
export function readOperatingSchedule(
  text: string | null | undefined
): OperatingScheduleReading {
  const unreadable: string[] = [];
  const misread: string[] = [];
  const limits: OperatingSchedule = {
    everyNWeeks: 1,
    activeDays: EVERY_DAY,
    clockIn: START_OF_DAY,
    clockOut: END_OF_DAY,
  };
  if (!text) return { limits, unreadable, misread };

  const stored = (read(() => JSON.parse(text)) ?? {}) as Partial<
    Record<keyof OperatingSchedule, unknown>
  >;
  const { everyNWeeks, activeDays, clockIn, clockOut } = stored;
  const weeks = read(() => readWeeks(everyNWeeks));
  const days = read(() => readDays(activeDays));
  if (weeks === undefined) unreadable.push("everyNWeeks");
  if (
    days === undefined ||
    (Array.isArray(activeDays) && days.length < activeDays.length)
  ) {
    unreadable.push("activeDays");
  }
  limits.everyNWeeks = weeks ?? limits.everyNWeeks;
  limits.activeDays = days ?? limits.activeDays;

  const hours = {
    clockIn: readHour(clockIn, START_OF_DAY),
    clockOut: readHour(clockOut, END_OF_DAY),
  };
  for (const part of ["clockIn", "clockOut"] as const) {
    const hour = hours[part];
    if (!hour) unreadable.push(part);
    else limits[part] = hour.time;
    if (hour?.hasRest) misread.push(`${part} (read as ${hour.time})`);
  }
  // The page has no other way to say "all day" (#7488). Both hours must be read:
  // next to a start that counts as none, 23:59 stays the end that was written.
  if (
    hours.clockIn?.time === START_OF_DAY &&
    hours.clockOut?.time === LAST_MINUTE &&
    !hours.clockOut.isRounded
  ) {
    limits.clockOut = END_OF_DAY;
  }
  return { limits, unreadable, misread };
}

/** A whole number, or the text of one. */
function readWhole(value: unknown): number | undefined {
  const isWhole =
    typeof value === "string"
      ? /^\s*\d+\s*$/.test(value)
      : Number.isInteger(value);
  return isWhole ? Number(value) : undefined;
}

/** NaN in a year that no calendar has. February has 29 days without a year. */
function daysInMonth(month: number, year = 2000): number {
  return month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 0;
}

/** An entry for one year only needs its year, and that day has to exist in it. */
function readExclusion(entry: unknown): ExclusionEntry | undefined {
  const { label, month, day, annualRepeat, year } = entry as Record<
    keyof ExclusionEntry,
    unknown
  >;
  const inMonth = readWhole(month);
  const onDay = readWhole(day);
  const inYear = readWhole(year);
  if (inMonth === undefined || onDay === undefined) return undefined;
  const isYearly = Boolean(annualRepeat);
  if (!isYearly && inYear === undefined) return undefined;
  const last = daysInMonth(inMonth, isYearly ? undefined : inYear);
  if (!(onDay >= 1 && onDay <= last)) return undefined;
  return {
    label: typeof label === "string" ? label : "",
    month: inMonth,
    day: onDay,
    annualRepeat: isYearly,
    ...(isYearly ? {} : { year: inYear }),
  };
}

const isWritten = (value: unknown): boolean =>
  typeof value === "string"
    ? value.trim() !== ""
    : typeof value === "object" &&
      value !== null &&
      Object.keys(value).length > 0;

/** The entries that can be read; one that cannot does not cost the others. */
export function readExclusions(
  text: string | null | undefined
): ExclusionsReading {
  if (!text) return { entries: [], unreadable: [], holdsWritten: false };
  const stored: unknown = read(() => JSON.parse(text));
  if (!Array.isArray(stored)) {
    return {
      entries: [],
      unreadable: ["the list"],
      // Text that does not parse, such as a list without its end: a date has a digit.
      holdsWritten: stored === undefined ? /\d/.test(text) : isWritten(stored),
    };
  }
  const readings = stored.map(entry => read(() => readExclusion(entry)));
  const lost = stored.filter((_, i) => !readings[i]);
  const first = readings.findIndex(entry => !entry) + 1;
  return {
    entries: readings.filter(entry => entry !== undefined),
    unreadable: [
      ...(lost.length ? [`entry ${first}`] : []),
      ...(lost.length > 1 ? [`${lost.length - 1} more`] : []),
    ],
    holdsWritten: lost.some(isWritten),
  };
}
