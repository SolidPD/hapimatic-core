// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";

import type { JobAlertPolicy, JobProcess } from "./jobAlertPolicy";

/**
 * The text of a background-job alert (issue #6245, R3). Every alert states what
 * happened, what it affects, the exact command to run, where to run it, what
 * that restarts, and how to confirm it worked. Nothing here sends anything:
 * `jobAlertRouter.ts` decides whether an alert goes out at all.
 */

/** The systemd unit this server runs as, read from its own cgroup. */
export interface SelfUnit {
  /** The unit name without `.service`, e.g. `hapimatic-private`. */
  unit: string;
  /** True for a user unit (`systemctl --user`), false for a system unit. */
  userManager: boolean;
}

const USER_MANAGER_UNIT = /^user@\d+\.service$/;

/**
 * Find this process's own unit in `/proc/self/cgroup` text: the last
 * `*.service` token that is not the user manager (`user@<uid>.service`), the
 * same rule as the daemon's `detectSelfUnitName`
 * (`cli/src/daemon/systemdInvariants.ts`), which the server cannot import.
 * Returns `null` when the process is not under a `.service` unit.
 */
export function parseSelfUnit(cgroupText: string): SelfUnit | null {
  // Split on path and line separators rather than matching `*.service` with a
  // regex, which backtracks quadratically on a long path with no match.
  const SERVICE_SUFFIX = ".service";
  const tokens = cgroupText
    .split(/[/\s]+/)
    .filter(
      t => t.endsWith(SERVICE_SUFFIX) && t.length > SERVICE_SUFFIX.length
    );
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (!USER_MANAGER_UNIT.test(tokens[i])) {
      return {
        unit: tokens[i].slice(0, -SERVICE_SUFFIX.length),
        userManager: tokens.some(t => USER_MANAGER_UNIT.test(t)),
      };
    }
  }
  return null;
}

/** This server's own unit, or `null` when it cannot be read (not Linux, not systemd). */
export function readSelfUnit(): SelfUnit | null {
  try {
    return parseSelfUnit(readFileSync("/proc/self/cgroup", "utf8"));
  } catch {
    return null;
  }
}

/**
 * The unit to restart for a job's owning process. The daemon's unit is the
 * server's with `-daemon`: `hapimatic-private` gives `hapimatic-private-daemon`,
 * and a worktree's `hapimatic-wt-3011-server` gives `hapimatic-wt-3011-daemon`.
 */
export function unitFor(process: JobProcess, self: SelfUnit): string {
  if (process === "server") return self.unit;
  const SERVER_SUFFIX = "-server";
  return self.unit.endsWith(SERVER_SUFFIX)
    ? `${self.unit.slice(0, -SERVER_SUFFIX.length)}-daemon`
    : `${self.unit}-daemon`;
}

export interface JobAlertInput {
  job: string;
  node: string;
  status: "stalled" | "dead";
  /** The job's policy row; only a `notify: true` row reaches the builder. */
  policy: Extract<JobAlertPolicy, { notify: true }>;
  /** Time since the job last completed a run, or `null` when unknown. */
  sinceLastRunMs: number | null;
  lastError: string | null;
  /** This server's own unit, or `null` when it is not running under systemd. */
  self: SelfUnit | null;
  /** The job's nominal interval, or `null` when unknown. */
  intervalMs: number | null;
  /**
   * Set when the job's process stopped answering after the job was last seen
   * unhealthy: how long it has been silent. The alert then says the job could
   * not be seen to recover, instead of claiming it is still stuck.
   */
  unreadableForMs?: number | null;
}

export interface JobAlert {
  subject: string;
  body: string;
}

/**
 * The System Jobs page in the web app (`web/src/router.tsx`). The older
 * `/admin/system-jobs` still works, but only through a redirect.
 */
export const SYSTEM_JOBS_PATH = "/settings/system-jobs";

const MINUTE_MS = 60_000;
const UNKNOWN_INTERVAL_CONFIRM_MINUTES = 5;

function minutes(ms: number): string {
  const n = Math.max(1, Math.round(ms / MINUTE_MS));
  return n === 1 ? "1 minute" : `${n} minutes`;
}

function whatHappened(input: JobAlertInput): string {
  const subject = `"${input.job}" on ${input.node}`;
  const silentMs = input.unreadableForMs ?? null;
  if (silentMs !== null) {
    const was =
      input.status === "dead"
        ? `${subject} was failing: several runs in a row ended in an error.`
        : `${subject} stopped finishing its runs.`;
    return `${was} The Hapimatic ${input.policy.process} on ${input.node} has not answered for ${minutes(silentMs)} since, so the job could not be seen to recover.`;
  }
  if (input.status === "dead") {
    return `${subject} is failing: several runs in a row ended in an error. It keeps retrying.`;
  }
  return input.sinceLastRunMs === null
    ? `${subject} stopped finishing its runs and did not recover by itself.`
    : `${subject} has not finished a run for ${minutes(input.sinceLastRunMs)} and did not recover by itself.`;
}

function restartStep(input: JobAlertInput): string[] {
  const processName = input.policy.process;
  if (input.self === null) {
    return [
      `2. Otherwise this server is not running under systemd, so restart the Hapimatic ${processName} process on ${input.node} the way it was started.`,
    ];
  }
  const unit = unitFor(processName, input.self);
  const command = input.self.userManager
    ? `systemctl --user restart ${unit}`
    : `sudo systemctl restart ${unit}`;
  return [
    `2. Otherwise, in a terminal on ${input.node} (over SSH, not from a session on this instance), run:`,
    `   ${command}`,
  ];
}

function whatThatRestarts(input: JobAlertInput): string {
  return input.policy.process === "server"
    ? `The Hapimatic server on ${input.node}. The web app drops for a few seconds; running sessions keep running and reconnect.`
    : `The Hapimatic daemon on ${input.node}. New sessions cannot start for a few seconds; running sessions keep running.`;
}

function howToConfirm(input: JobAlertInput): string {
  const within =
    input.intervalMs === null
      ? UNKNOWN_INTERVAL_CONFIRM_MINUTES
      : Math.max(2, Math.ceil((2 * input.intervalMs) / MINUTE_MS));
  const base = `Within ${within} minutes "${input.job}" shows ok in System Jobs with a recent last run, and no second alert arrives.`;
  return input.status === "dead"
    ? `${base} If it shows failing again after the restart, the fault is in the job itself: start a session and give it this message.`
    : base;
}

/** Build the subject and body of one alert. Pure; sends nothing. */
export function buildJobAlert(input: JobAlertInput): JobAlert {
  const subject =
    input.status === "dead"
      ? `⚠️ Background job failing: ${input.job} on ${input.node}`
      : `⚠️ Background job stuck: ${input.job} on ${input.node}`;
  const body = [
    `What happened: ${whatHappened(input)}`,
    `What it affects: ${input.policy.affects}`,
    "What to do:",
    `1. Open System Jobs (${SYSTEM_JOBS_PATH}) on ${input.node}. If "${input.job}" shows ok, do nothing: it recovered.`,
    ...restartStep(input),
    `What that restarts: ${whatThatRestarts(input)}`,
    `How to confirm: ${howToConfirm(input)}`,
    `Last error: ${input.lastError ?? "none recorded"}`,
  ].join("\n");
  return { subject, body };
}
