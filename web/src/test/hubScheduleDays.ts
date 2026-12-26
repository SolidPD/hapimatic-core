// SPDX-License-Identifier: AGPL-3.0-only
/**
 * On which days does the hub run a job whose limits the page has just sent (#7503)?
 *
 * The answer comes from the hub's own reader
 * (`server/src/extensions/scheduler/scheduler/temporalFilter.ts`), never from a
 * copy of its rule. The page counted the days from Monday and the hub from
 * Sunday, each with green tests of its own, and every chosen day ran one day early.
 */
import { vi } from "vitest";
import type { ScheduledTask } from "@/types/api";

// Loaded at run time, because an `import` would pull the hub's types into the
// page's typecheck, and those need Node's types, which `web/` does not have.
const { calculateNextWithLayers, isActiveDayOfWeek } = await vi.importActual<{
  calculateNextWithLayers: (
    task: Record<string, unknown>,
    now: number
  ) => number | null;
  isActiveDayOfWeek: (
    candidateMs: number,
    activeDays: number[],
    tz: string
  ) => boolean;
}>("../../../server/src/extensions/scheduler/scheduler/temporalFilter.ts");

/** When the hub next runs this stored job, as it plans it at `now` (#7488). */
export function hubNextRun(
  job: Partial<ScheduledTask>,
  now: number
): number | null {
  const stored = {
    lastExecutedAt: null,
    createdAt: now,
    operatingSchedule: null,
    exclusionSchedule: null,
    lifetimeStart: null,
    lifetimeEnd: null,
    eventCountCurrent: 0,
    eventCountLimit: null,
    ...job,
  };
  return calculateNextWithLayers(stored, now);
}

/** The stored job after this save: what is not sent stays as it was. */
export function savedJob(
  job: Partial<ScheduledTask>,
  request: object
): Partial<ScheduledTask> {
  return {
    ...job,
    ...Object.fromEntries(
      Object.entries(request).filter(([, value]) => value !== undefined)
    ),
  };
}

const DAY_MS = 86_400_000;
/** Noon UTC on seven days in a row, so that each weekday comes once. */
const NOONS = Array.from(
  { length: 7 },
  (_, i) => Date.UTC(2026, 11, 21, 12) + i * DAY_MS
);

/** The calendar's own name of a day, so that no test holds a day number. */
function weekdayName(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    timeZone: "UTC",
  }).format(new Date(ms));
}

/** The seven days in the order of the page's buttons: M T W T F S S. */
export const PAGE_WEEK = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

/** The days on which the hub lets a run of this job through, Monday first. */
export function hubRunDays(operatingSchedule: string | undefined): string[] {
  const { activeDays } = JSON.parse(operatingSchedule ?? "null") as {
    activeDays: number[];
  };
  return NOONS.filter(ms => isActiveDayOfWeek(ms, activeDays, "UTC")).map(
    weekdayName
  );
}
