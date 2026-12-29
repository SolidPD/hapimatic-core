// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Bidirectional converters between ScheduledTask (API) and ScheduleState (UI).
 *
 * scheduledTaskToScheduleState() — hydrates the ScheduleSection UI from an
 *   existing schedule returned by the API.
 * scheduleStateToUpdateRequest() — serializes ScheduleSection UI state back
 *   into an UpdateScheduledTaskRequest for the API.
 * dropUntouchedLimits(): takes the limits out of a save that changed none.
 */
import {
  DEFAULT_CLOSING_INSTRUCTIONS,
  DEFAULT_PRE_WORK_INSTRUCTIONS,
} from "@hapi/protocol";
import {
  readExclusions,
  readOperatingSchedule,
  type ExclusionEntry,
  type OperatingSchedule,
} from "@hapi/protocol/scheduleLimits";
import { standingOrdersPath } from "@hapi/protocol/standingOrders";
import type { ScheduledTask, UpdateScheduledTaskRequest } from "@/types/api";
import type { ScheduleState } from "@/components/NewSession/ScheduleSection";
import type { ExclusionEntryUI } from "@/components/NewSession/ExclusionListEditor";
import { defaultScheduleState } from "@/components/NewSession/ScheduleSection";
import { buttonsToHubDays, hubDaysToButtons } from "@/lib/scheduleDays";

// ── Helpers ────────────────────────────────────────────────

function epochToDatetimeLocal(ms: number | null | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function safeParse<T>(json: string | null | undefined, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

/**
 * The hours for the page's time fields, which have no 24:00: 23:59 stands for
 * the end of a whole day, and an empty end for midnight after any other start.
 */
function shownHours({
  clockIn,
  clockOut,
}: OperatingSchedule): Pick<ScheduleState, "clockIn" | "clockOut"> {
  const from = clockIn === "24:00" ? "00:00" : clockIn;
  if (clockOut !== "24:00") return { clockIn: from, clockOut };
  // The same start and end let no time through.
  if (clockIn === clockOut) return { clockIn: from, clockOut: from };
  return { clockIn: from, clockOut: from === "00:00" ? "23:59" : "" };
}

/** The year in which a date is shown: a yearly 29 February needs a leap year. */
function shownYear({ month, day, year }: ExclusionEntry): number {
  const thisYear = new Date().getFullYear();
  const isLeapDay = month === 2 && day === 29;
  return year ?? (isLeapDay ? Math.ceil(thisYear / 4) * 4 : thisYear);
}

// ── API → UI ───────────────────────────────────────────────

export function scheduledTaskToScheduleState(
  task: ScheduledTask
): ScheduleState {
  // Both limits as the hub counts them (#7488). The hub's day numbers are shown
  // on the page's buttons; an empty list means no day, so the job never runs.
  const { limits } = readOperatingSchedule(task.operatingSchedule);
  const { entries } = readExclusions(task.exclusionSchedule);

  const exclusions: ExclusionEntryUI[] = entries.map((e, i) => {
    const startAt = epochToDatetimeLocal(
      new Date(shownYear(e), e.month - 1, e.day).getTime()
    );
    return {
      id: `exc-${i}`,
      startAt,
      endAt: startAt,
      description: e.label,
      annualRepeat: e.annualRepeat,
    };
  });

  // Parse rotation config. A stored `null` parses, and is none.
  const rotation =
    safeParse<{
      mode?: "time" | "count";
      count?: number;
      days?: boolean[];
      time?: string;
    } | null>(task.rotationConfig, null) ?? {};

  // Parse backoff config
  const backoff = task.backoffConfig
    ? safeParse<{ multiplier?: number; threshold?: number }>(
        task.backoffConfig,
        { multiplier: 2, threshold: 3 }
      )
    : null;

  // Show the standing orders as the hub sends them: as text or as a path
  const standingOrders = task.standingOrders ?? "";
  const isFilePath = standingOrdersPath(standingOrders) !== null;

  return {
    prompt: task.prompt,
    scheduleEnabled: task.enabled,
    timezone: task.timezone || "America/New_York",
    dstAdjustment: task.dstAdjustment === "skip",
    runOnceAtCreation: task.runOnceAtCreation,

    intervalMs: task.intervalMs ?? defaultScheduleState.intervalMs,

    lifetimeStart: epochToDatetimeLocal(task.lifetimeStart),
    lifetimeEnd: epochToDatetimeLocal(task.lifetimeEnd),

    everyNWeeks: limits.everyNWeeks,
    activeDays: hubDaysToButtons(limits.activeDays),
    ...shownHours(limits),

    exclusions,

    eventCountLimit: task.eventCountLimit ? String(task.eventCountLimit) : "",
    rotationMode: rotation.mode ?? "count",
    rotationDays: rotation.days ?? defaultScheduleState.rotationDays,
    rotationTime: rotation.time ?? "00:00",
    rotationCount: rotation.count ? String(rotation.count) : "5",
    backoffEnabled: backoff !== null,
    backoffMultiplier: backoff?.multiplier ? String(backoff.multiplier) : "2",
    backoffThreshold: backoff?.threshold ? String(backoff.threshold) : "3",
    jitterMs: task.jitterMaxMs ?? defaultScheduleState.jitterMs,

    responseSuppression: task.ackMaxChars ? String(task.ackMaxChars) : "100",

    // Without first instructions a job deletes no session: a save must not give it
    // the standard ones (#7938). A heartbeat job has no field for them.
    preWorkInstructions:
      task.preWorkInstructions ??
      (task.heartbeatMode ? DEFAULT_PRE_WORK_INSTRUCTIONS : ""),
    closingInstructions:
      task.closingInstructions ?? DEFAULT_CLOSING_INSTRUCTIONS,

    heartbeatMode: task.heartbeatMode,
    standingOrdersMode: isFilePath ? "file" : "inline",
    standingOrdersText: isFilePath ? "" : standingOrders,
    standingOrdersFile: isFilePath ? standingOrders : "",
    ackToken: "HEARTBEAT_OK",

    maxRuntimeMinutes: task.maxRuntimeMs
      ? String(Math.round(task.maxRuntimeMs / 60_000))
      : "",
    notifyOn: task.notifyOn,
    overlapPolicy: task.overlapPolicy,
  };
}

// ── UI → API ───────────────────────────────────────────────

export function scheduleStateToUpdateRequest(
  state: ScheduleState
): UpdateScheduledTaskRequest {
  const req: UpdateScheduledTaskRequest = {
    prompt: state.prompt.trim(),
    scheduleType: "every",
    timezone: state.timezone,
    enabled: state.scheduleEnabled,
    notifyOn: state.notifyOn,
    overlapPolicy: state.overlapPolicy,
    intervalMs: state.intervalMs,

    operatingSchedule: JSON.stringify({
      everyNWeeks: state.everyNWeeks,
      activeDays: buttonsToHubDays(state.activeDays),
      clockIn: state.clockIn,
      clockOut: state.clockOut,
    }),

    exclusionSchedule: JSON.stringify(
      state.exclusions.map(e => ({
        label: e.description,
        month: new Date(e.startAt).getMonth() + 1,
        day: new Date(e.startAt).getDate(),
        annualRepeat: e.annualRepeat,
        year: e.annualRepeat ? undefined : new Date(e.startAt).getFullYear(),
      }))
    ),

    lifetimeStart: state.lifetimeStart
      ? new Date(state.lifetimeStart).getTime()
      : undefined,
    lifetimeEnd: state.lifetimeEnd
      ? new Date(state.lifetimeEnd).getTime()
      : undefined,

    eventCountLimit: state.eventCountLimit
      ? parseInt(state.eventCountLimit, 10)
      : undefined,

    jitterMaxMs: state.jitterMs || undefined,
    heartbeatMode: state.heartbeatMode,

    // Sent also when it is empty, or the job would keep its old text (#7938).
    preWorkInstructions: !state.heartbeatMode
      ? state.preWorkInstructions
      : undefined,
    closingInstructions: !state.heartbeatMode
      ? state.closingInstructions || undefined
      : undefined,

    standingOrders: state.heartbeatMode
      ? state.standingOrdersMode === "inline"
        ? state.standingOrdersText
        : state.standingOrdersFile
      : undefined,

    ackMaxChars: parseInt(state.responseSuppression, 10) || 100,

    rotationConfig: JSON.stringify({
      mode: state.rotationMode,
      ...(state.rotationMode === "count"
        ? { count: parseInt(state.rotationCount, 10) || 5 }
        : { days: state.rotationDays, time: state.rotationTime }),
    }),

    backoffConfig: state.backoffEnabled
      ? JSON.stringify({
          multiplier: parseFloat(state.backoffMultiplier) || 2,
          threshold: parseInt(state.backoffThreshold, 10) || 3,
        })
      : undefined,

    runOnceAtCreation: state.runOnceAtCreation,
    dstAdjustment: state.dstAdjustment ? "skip" : "none",
  };

  if (state.maxRuntimeMinutes) {
    req.maxRuntimeMs = parseInt(state.maxRuntimeMinutes, 10) * 60_000;
  } else {
    req.maxRuntimeMs = null;
  }

  return req;
}

// ── A save that changed no limit (#7488) ───────────────────

type Limits = Pick<
  UpdateScheduledTaskRequest,
  "operatingSchedule" | "exclusionSchedule"
>;

/**
 * The limits that a save without a change would send. Take them when the form
 * opens, because the list can bring a newer job while it is open. One that the
 * hub cannot read whole is left out, so that a save mends it; excluded dates
 * only when nothing that a person wrote is lost with it.
 */
export function untouchedLimits(task: ScheduledTask): Limits {
  const { operatingSchedule, exclusionSchedule } = scheduleStateToUpdateRequest(
    scheduledTaskToScheduleState(task)
  );
  const hours = readOperatingSchedule(task.operatingSchedule);
  const dates = readExclusions(task.exclusionSchedule);
  const needsHours = hours.unreadable.length > 0 || hours.misread.length > 0;
  const needsDates = dates.unreadable.length > 0 && !dates.holdsWritten;
  return {
    operatingSchedule: needsHours ? undefined : operatingSchedule,
    exclusionSchedule: needsDates ? undefined : exclusionSchedule,
  };
}

/** Takes each limit out of the save that is still the untouched one. */
export function dropUntouchedLimits(
  request: UpdateScheduledTaskRequest,
  untouched: Limits
): void {
  for (const limit of ["operatingSchedule", "exclusionSchedule"] as const) {
    if (request[limit] === untouched[limit]) delete request[limit];
  }
}
