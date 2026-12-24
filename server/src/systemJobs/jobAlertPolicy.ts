// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Which background jobs may page the operator (issue #6245).
 *
 * The rule this table applies: a job may page only when a failure that does not
 * clear by itself does harm that grows while nobody acts, and a restart of the
 * owning process is the fix. Housekeeping, metrics, indexes and loops that only
 * feed a display never page. Their stalls stay in System Jobs and the error log.
 *
 * DEFAULT DENY: a job with no row here can never page ({@link getJobAlertPolicy}
 * returns `null`, which the router treats as never notify). Every supervised
 * loop declared in `server/src` or `cli/src` must have a row, and
 * `jobAlertPolicy.test.ts` fails when one does not, so adding a loop forces the
 * decision instead of leaving it to memory.
 */

/** The process a job runs in, which is the process a restart must name. */
export type JobProcess = "server" | "daemon";

export type JobAlertPolicy =
  | {
      notify: false;
      /** Why a failure of this job needs no human action. */
      why: string;
    }
  | {
      notify: true;
      process: JobProcess;
      /** What a failure affects: one sentence, printed in the alert as written. */
      affects: string;
    };

const HOUSEKEEPING = "Housekeeping that catches up on its next run.";
const DISPLAY_ONLY =
  "Feeds a display or an optimisation; nothing a user started stops.";
const LEDGER_MIRROR = "A ledger mirror that resumes from its cursor.";
const METRICS = "Metrics and records that catch up by themselves.";
const RECONCILER = "A reconciler that converges on its next run.";

export const JOB_ALERT_POLICY: Readonly<Record<string, JobAlertPolicy>> = {
  // ---- May page: the daemon's jobs ----
  "token-refresh": {
    notify: true,
    process: "daemon",
    affects:
      "Account sign-in tokens are not being refreshed, so accounts start to fail as their tokens expire, within hours.",
  },
  "daemon-maintenance": {
    notify: true,
    process: "daemon",
    affects:
      "The daemon's upkeep has stopped: dead sessions are not cleaned up, account sign-in files are not kept in step, and the idle token-refresh backstop does not run.",
  },
  "daemon-job-watchdog": {
    notify: true,
    process: "daemon",
    affects:
      "Nothing checks that token refresh is still running, so a stopped token refresh would go unreported.",
  },
  "slice-pressure-watchdog": {
    notify: true,
    process: "daemon",
    affects:
      "A session that runs out of memory is no longer contained, so one runaway session can slow or freeze this node.",
  },

  // ---- May page: the server's jobs ----
  "daemon-jobs-poll": {
    notify: true,
    process: "server",
    affects:
      "The server no longer sees the daemon's background jobs, so a stuck daemon job would go unreported and System Jobs shows old daemon rows.",
  },
  "usage-sampler": {
    notify: true,
    process: "server",
    affects:
      "Account usage numbers have stopped updating, so usage alerts and account choice run on old numbers.",
  },
  scheduler: {
    notify: true,
    process: "server",
    affects: "Scheduled events do not start.",
  },
  "stall-watchdog": {
    notify: true,
    process: "server",
    affects: "Stalled sessions are no longer detected or reported.",
  },
  heartbeat: {
    notify: true,
    process: "server",
    affects: "Session heartbeats do not run.",
  },
  "node-registry-poll": {
    notify: true,
    process: "server",
    affects:
      "Sessions on other nodes have stopped updating in this node's lists.",
  },
  "sign-in-deadline-alert": {
    notify: true,
    process: "server",
    affects: "You are not warned before an account's sign-in ends.",
  },
  "api-key-credit-alert": {
    notify: true,
    process: "server",
    affects: "You are not warned when an API key's credit runs low.",
  },
  "sign-in-death-alert": {
    notify: true,
    process: "server",
    affects: "You are not told when an account's sign-in has ended.",
  },
  "pin-deadlines": {
    notify: true,
    process: "server",
    affects:
      "A pin with an automatic pick never fires it, so a session waiting on one waits forever.",
  },

  // ---- Never page ----
  "cpu-sampler": {
    notify: false,
    why: "Only feeds the CPU reading on health polls. Its stall is a sign the process paused, and it clears when the process runs again.",
  },
  "transcript-indexer": {
    notify: false,
    why: "The search index catches up by itself. Its slow runs are tracked in #4205.",
  },
  "transcript-archiver": {
    notify: true,
    process: "server",
    affects:
      "Transcripts are not being copied into the archive, so a transcript can reach its deletion age with no verified copy.",
  },
  "error-log-cleanup": { notify: false, why: HOUSEKEEPING },
  "notification-purge": { notify: false, why: HOUSEKEEPING },
  "wal-checkpoint": { notify: false, why: HOUSEKEEPING },
  "worktree-trash-collector": { notify: false, why: HOUSEKEEPING },
  "pin-follow": { notify: false, why: HOUSEKEEPING },
  "health-aggregator": { notify: false, why: DISPLAY_ONLY },
  "cache-keepalive": { notify: false, why: DISPLAY_ONLY },
  "harness-poll": { notify: false, why: DISPLAY_ONLY },
  "peer-announcer": { notify: false, why: DISPLAY_ONLY },
  "feedback-sink-reconcile": { notify: false, why: DISPLAY_ONLY },
  "turn-mirror-pull": { notify: false, why: LEDGER_MIRROR },
  "interval-mirror-pull": { notify: false, why: LEDGER_MIRROR },
  "billable-switch-mirror-pull": { notify: false, why: LEDGER_MIRROR },
  "throughput-facts": { notify: false, why: METRICS },
  "throughput-rollup": { notify: false, why: METRICS },
  "throughput-github": { notify: false, why: METRICS },
  "throughput-quota": { notify: false, why: METRICS },
  "throughput-digest": { notify: false, why: METRICS },
  "throughput-release-health": { notify: false, why: METRICS },
  "record-keeper": { notify: false, why: METRICS },
  "record-board": { notify: false, why: METRICS },
  "output-style-reconcile": { notify: false, why: RECONCILER },
  "settings-reconcile": { notify: false, why: RECONCILER },
  "workflow-reconcile": { notify: false, why: RECONCILER },
  "context-reset": {
    notify: false,
    why: "The loop is only the backstop; the reset timers do the work.",
  },
  "context-watermark": {
    notify: false,
    why: "Off by default, and it only arms a handoff.",
  },
  "sync-working-folder-sweep": {
    notify: false,
    why: "A stall leaves the folder-gone chip and the first gate of the queue and pin holds on their last reading, while a typed send, a send now and a pin Submit, and past that gate the queue drain and the automatic pick, read the folder themselves, and the stall still shows in System Jobs and the error log.",
  },
  "deferred-update-apply": {
    notify: false,
    why: "An accepted update waits; the version shown tells the user.",
  },
  "tenant-utilization-sampler": {
    notify: false,
    why: "Runs on tenant VMs only, which never page.",
  },
  "api-keys-organization-pass": {
    notify: false,
    why: "A one-time pass after each server start that records the organization of stored Anthropic keys. It stops itself when done, and a pass that did not finish runs again at the next start.",
  },
};

/** The policy row for a job, or `null` for an unknown job (which never pages). */
export function getJobAlertPolicy(name: string): JobAlertPolicy | null {
  return Object.prototype.hasOwnProperty.call(JOB_ALERT_POLICY, name)
    ? JOB_ALERT_POLICY[name]
    : null;
}
