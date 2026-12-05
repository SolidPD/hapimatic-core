// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";

import type { JobFailureEvent, JobStatus } from "@hapi/protocol";
import type { InstanceKind } from "@hapi/protocol/instanceKind";

import type { ErrorLogger } from "../logging/errorLogger";
import { resolveNotifyPmPath } from "../notifications/notifier";
import type { PushService } from "../push/pushService";
import { DEV_WEBAPP_PORT } from "../web/instanceManifest";
import {
  buildJobAlert,
  SYSTEM_JOBS_PATH,
  type SelfUnit,
} from "./jobAlertMessage";
import {
  getJobAlertPolicy,
  type JobAlertPolicy,
  type JobProcess,
} from "./jobAlertPolicy";

/**
 * Decides whether a background job's failure pages the operator (issue #1964,
 * Sub-Issue D; rewritten by issue #6245).
 *
 * It consumes the job event stream (`JobRegistry.setEventSink` for the server's
 * loops, `DaemonJobsMonitor` for the daemon's; both wired in `index.ts`) and
 * sends through two channels: Web Push (`pushService.sendToAll`) and
 * `notify-pm.sh` (the Telegram, AgentMail, Gmail cascade).
 *
 * The rules (#6245):
 *   - A `stalled` event sends nothing by itself. The router waits out a
 *     confirmation window, the larger of {@link MIN_CONFIRM_MS} and
 *     {@link CONFIRM_THRESHOLD_FACTOR} x the stall threshold, then reads the
 *     job's CURRENT row. It alerts only when the row is still `stalled` and no
 *     run has completed since the event. A process pause, a slow run and one
 *     hung run all clear by themselves before that (the loop abandons a hung
 *     run at its hang ceiling and retries it).
 *   - A `dead` event (several runs in a row threw) alerts at once.
 *   - An `ok` event ends the wait early and records how long the stall lasted.
 *     The timer and the row read stay the source of truth, so a missed or
 *     replayed event can neither page falsely nor hide a real outage.
 *   - Only a job whose row in `jobAlertPolicy.ts` says `notify: true` can
 *     alert. A job with no row never does.
 *   - Only an instance whose gate is on alerts (see
 *     {@link resolveJobAlertGate}): not a test instance, not the dev instance,
 *     not a tenant VM.
 *   - One outage pages once: after an alert, no later `stalled` or `dead`
 *     event for that job sends anything until the job is seen to recover (an
 *     `ok` or `stopped` event, or a check that reads its row healthy). A new
 *     outage after a recovery is eligible again.
 *   - Two alerts for one job are at least `cooldownMs` apart. An outage that
 *     starts inside that time is not dropped: the job emits nothing more while
 *     it stays unhealthy, so the router reads its row again when the cooldown
 *     ends and alerts then if it is still unhealthy.
 *   - A row that cannot be read at the check because its process did not
 *     answer (a daemon that is restarting, or wedged) is read again every
 *     {@link ROW_RECHECK_MS}, up to {@link MAX_ROW_RECHECKS} times. If the
 *     process still has not answered, the job was last seen unhealthy and was
 *     never seen to recover, so it alerts.
 *
 * Every send is fire-and-forget and absorbs its own failure, and `route()`
 * never throws: alerting must never crash a supervised loop or the registry's
 * event sink.
 */

/** The shortest confirmation window, for jobs with a short interval. */
export const MIN_CONFIRM_MS = 10 * 60_000;
/**
 * The window as a multiple of the stall threshold. With the loop's default
 * factors a run starts one interval after the last one ended, is flagged
 * `stalled` three intervals after that end (the threshold), and is abandoned and
 * retried six intervals after its own start: four intervals, or 1.33 thresholds,
 * after the `stalled` event. The retry then needs up to one more threshold
 * before it too would count as stalled. That is 2.33 thresholds after the event;
 * 3 leaves a margin.
 */
export const CONFIRM_THRESHOLD_FACTOR = 3;
/**
 * How long to wait before reading again a row whose process did not answer:
 * four of the daemon monitor's 15 s polls, longer than a daemon restart.
 */
export const ROW_RECHECK_MS = 60_000;
/** How many times an unanswered read is repeated before the job alerts anyway. */
export const MAX_ROW_RECHECKS = 10;
/** The error-log category of recovery rows (its own rate-limit bucket). */
export const RECOVERY_LOG_CATEGORY = "supervised-loop-recovery";
export const JOB_ALERTS_ENV = "HAPI_JOB_ALERTS";
export const JOB_ALERT_CONFIRM_MS_ENV = "HAPI_JOB_ALERT_CONFIRM_MS";

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
/** The stall factor assumed for an event that carries no threshold. */
const DEFAULT_STALL_FACTOR = 3;
/** `setTimeout` fires at once past this delay, so no wait may exceed it. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const GATE_OFF = new Set(["0", "false", "no", "off"]);
const GATE_ON = new Set(["1", "true", "yes", "on"]);

export type JobAlertGateSource =
  | "env"
  | "test-instance"
  | "dev-instance"
  | "tenant-vm"
  | "default";

export interface JobAlertGate {
  enabled: boolean;
  source: JobAlertGateSource;
  /** A `HAPI_JOB_ALERTS` value that is neither an on word nor an off word. */
  ignored?: string;
}

/**
 * May this instance page anyone? `HAPI_JOB_ALERTS` wins in both directions
 * (`1/true/yes/on`, `0/false/no/off`). Otherwise a test instance, the dev
 * instance (declared `dev`, or listening on the dev port: the dev instance on
 * RP1 is not declared and reads as `real`) and a tenant VM (whose Web Push
 * would reach the customer's own devices) are off, and every other instance is
 * on.
 */
export function resolveJobAlertGate(
  env: Record<string, string | undefined>,
  opts: { instanceKind: InstanceKind; listenPort?: number; tenantVm: boolean }
): JobAlertGate {
  const raw = env[JOB_ALERTS_ENV];
  const value = raw?.trim().toLowerCase() ?? "";
  if (GATE_OFF.has(value)) return { enabled: false, source: "env" };
  if (GATE_ON.has(value)) return { enabled: true, source: "env" };
  const ignored = value !== "" && raw !== undefined ? { ignored: raw } : {};
  if (opts.instanceKind === "test") {
    return { enabled: false, source: "test-instance", ...ignored };
  }
  if (opts.instanceKind === "dev" || opts.listenPort === DEV_WEBAPP_PORT) {
    return { enabled: false, source: "dev-instance", ...ignored };
  }
  if (opts.tenantVm) {
    return { enabled: false, source: "tenant-vm", ...ignored };
  }
  return { enabled: true, source: "default", ...ignored };
}

/**
 * The confirmation floor: `HAPI_JOB_ALERT_CONFIRM_MS` when it is a positive
 * whole number of milliseconds, else {@link MIN_CONFIRM_MS}. Any other value is
 * reported in `ignored`.
 */
export function resolveConfirmFloorMs(
  env: Record<string, string | undefined>
): { ms: number; ignored?: string } {
  const raw = env[JOB_ALERT_CONFIRM_MS_ENV];
  const value = raw?.trim() ?? "";
  if (value === "" || raw === undefined) return { ms: MIN_CONFIRM_MS };
  const parsed = Number(value);
  if (/^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0) {
    return { ms: parsed };
  }
  return { ms: MIN_CONFIRM_MS, ignored: raw };
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface JobAlertRouterDeps {
  /** Web Push surface. Null/absent: push alerts are skipped (notify-pm still fires). */
  pushService?: Pick<PushService, "sendToAll"> | null;
  /** Receives recovery rows and send failures. */
  errorLogger?: Pick<ErrorLogger, "info" | "warn"> | null;
  /**
   * May this instance send at all (the gate's `enabled`). Default `true`, so a
   * router built without the gate behaves as an ordinary real instance.
   */
  enabled?: boolean;
  /**
   * Reads a job's current row: the server registry for a server job, the daemon
   * monitor's cache for a daemon job. Without it no stall can be confirmed, so
   * none alerts.
   */
  getJob?: (name: string, process: JobProcess) => JobStatus | undefined;
  /**
   * Did the process that owns these jobs answer its last read? `false` means a
   * missing row says nothing (the daemon is restarting or not answering), so
   * the check is repeated. `true` means a missing row is a job that no longer
   * exists. Default: always `true`.
   */
  canReadJobs?: (process: JobProcess) => boolean;
  /** This server's own systemd unit, for the restart command in the alert. */
  self?: SelfUnit | null;
  /** The confirmation floor in ms (default {@link MIN_CONFIRM_MS}). */
  minConfirmMs?: number;
  /** Per-job minimum time between two alerts, in ms (default 5 min). */
  cooldownMs?: number;
  /** Path to notify-pm.sh; defaults to `resolveNotifyPmPath()`. */
  notifyPmPath?: string;
  /** Injectable spawner (test seam). Defaults to a detached fire-and-forget spawn. */
  spawnFn?: (command: string, args: string[]) => void;
  /** Injectable clock (test seam). Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable `setTimeout` (test seam). The default timer is unref'd. */
  setTimeoutFn?: (handler: () => void, ms: number) => TimerHandle;
  /** Injectable `clearTimeout` (test seam). */
  clearTimeoutFn?: (handle: TimerHandle) => void;
}

interface PendingCheck {
  event: JobFailureEvent;
  process: JobProcess;
  timer: TimerHandle;
  /** How many times this check found its process not answering. */
  rechecks: number;
  /** When this check first found its process not answering. */
  unreadableSince: number | null;
}

/** The outage a job was last alerted for. */
interface AlertedOutage {
  status: "stalled" | "dead";
  /** When the alert went out. */
  at: number;
  /**
   * The job's last completed run when the alert went out, or `undefined` when
   * its row could not be read then (the process was not answering).
   */
  lastTickAt: number | null | undefined;
}

/** One read of a job's row. */
interface RowRead {
  row: JobStatus | undefined;
  /** `false`: the owning process did not answer, so a missing row says nothing. */
  readable: boolean;
}

export class JobAlertRouter {
  private readonly pushService: Pick<PushService, "sendToAll"> | null;
  private readonly errorLogger: Pick<ErrorLogger, "info" | "warn"> | null;
  private readonly enabled: boolean;
  private readonly getJob:
    | ((name: string, process: JobProcess) => JobStatus | undefined)
    | null;
  private readonly canReadJobs: (process: JobProcess) => boolean;
  private readonly self: SelfUnit | null;
  private readonly minConfirmMs: number;
  private readonly cooldownMs: number;
  private readonly notifyPmPath: string;
  private readonly spawnFn: (command: string, args: string[]) => void;
  private readonly now: () => number;
  private readonly setTimeoutFn: (
    handler: () => void,
    ms: number
  ) => TimerHandle;
  private readonly clearTimeoutFn: (handle: TimerHandle) => void;

  // Every map is keyed by `${node}\n${name}`.
  /** When each unhealthy job's stall or failure began (every job, any policy). */
  private readonly unhealthySince = new Map<string, number>();
  /** Stalls waiting out their confirmation window. */
  private readonly pending = new Map<string, PendingCheck>();
  /** The outage each job was last alerted for; cleared when the job recovers. */
  private readonly alerted = new Map<string, AlertedOutage>();
  /** When each job last alerted (the cooldown clock). */
  private readonly lastSent = new Map<string, number>();
  /** Set by `stop()`: nothing is armed or sent after shutdown began. */
  private stopped = false;

  constructor(deps: JobAlertRouterDeps = {}) {
    this.pushService = deps.pushService ?? null;
    this.errorLogger = deps.errorLogger ?? null;
    this.enabled = deps.enabled ?? true;
    this.getJob = deps.getJob ?? null;
    this.canReadJobs = deps.canReadJobs ?? ((): boolean => true);
    this.self = deps.self ?? null;
    this.minConfirmMs = deps.minConfirmMs ?? MIN_CONFIRM_MS;
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.notifyPmPath = deps.notifyPmPath ?? resolveNotifyPmPath();
    this.spawnFn = deps.spawnFn ?? defaultSpawn;
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn = deps.setTimeoutFn ?? defaultSetTimeout;
    this.clearTimeoutFn =
      deps.clearTimeoutFn ?? ((handle): void => clearTimeout(handle));
  }

  /**
   * Take one job event. `process` says which process the job runs in: the
   * registry sink passes `"server"`, the daemon monitor `"daemon"`. Never
   * throws.
   */
  route(event: JobFailureEvent, process: JobProcess = "server"): void {
    // A loop that fails while the server shuts down must not page.
    if (this.stopped) return;
    try {
      const key = `${event.node}\n${event.name}`;
      if (event.status === "stalled") this.onStalled(key, event, process);
      else if (event.status === "dead") this.onDead(key, event, process);
      else this.onRecovered(key, event, process);
    } catch (err) {
      this.logFailure("route", err);
    }
  }

  /**
   * Cancel every pending check and take no more events. Called at server
   * shutdown; the router is not restarted.
   */
  stop(): void {
    this.stopped = true;
    for (const check of this.pending.values()) {
      this.clearTimeoutFn(check.timer);
    }
    this.pending.clear();
  }

  /**
   * The policy row of a job that may page from this instance, or `null` when
   * it may not: the instance's gate is off, the job has no row, or its row
   * says no-notify.
   */
  private pagingPolicy(
    name: string
  ): Extract<JobAlertPolicy, { notify: true }> | null {
    if (!this.enabled) return null;
    const policy = getJobAlertPolicy(name);
    return policy !== null && policy.notify ? policy : null;
  }

  /** Note when a job's outage began. A later event of the same outage keeps the first time. */
  private beginOutage(key: string, at: number): void {
    if (!this.unhealthySince.has(key)) this.unhealthySince.set(key, at);
  }

  /**
   * The outage is over: forget when it began and that it was alerted, so the
   * job's next outage counts as a new one. Returns when it began, or
   * `undefined` when no outage was being tracked.
   */
  private endOutage(key: string): number | undefined {
    const since = this.unhealthySince.get(key);
    this.unhealthySince.delete(key);
    this.alerted.delete(key);
    return since;
  }

  /**
   * Read a job's current row. A reader that throws counts as a process that
   * did not answer, so the outage it was read for is checked again instead of
   * being lost.
   */
  private readRow(name: string, process: JobProcess): RowRead {
    if (this.getJob === null) return { row: undefined, readable: true };
    try {
      const row = this.getJob(name, process);
      if (row !== undefined) return { row, readable: true };
      return { row: undefined, readable: this.canReadJobs(process) };
    } catch (err) {
      this.logFailure("row read", err);
      return { row: undefined, readable: false };
    }
  }

  private cancelPending(key: string): void {
    const check = this.pending.get(key);
    if (check === undefined) return;
    this.clearTimeoutFn(check.timer);
    this.pending.delete(key);
  }

  /** Arm the one pending check for a job, replacing any that was armed. */
  private arm(
    key: string,
    event: JobFailureEvent,
    process: JobProcess,
    waitMs: number,
    unreadable: { rechecks: number; since: number } | null = null
  ): void {
    this.cancelPending(key);
    const timer = this.setTimeoutFn(
      () => this.confirm(key),
      Math.min(MAX_TIMER_MS, Math.max(1, waitMs))
    );
    this.pending.set(key, {
      event,
      process,
      timer,
      rechecks: unreadable?.rechecks ?? 0,
      unreadableSince: unreadable?.since ?? null,
    });
  }

  /** The confirmation window of one stall. */
  private windowMs(event: JobFailureEvent, row: JobStatus | undefined): number {
    const thresholdMs =
      event.thresholdMs ?? DEFAULT_STALL_FACTOR * (row?.intervalMs ?? 0);
    return Math.max(this.minConfirmMs, CONFIRM_THRESHOLD_FACTOR * thresholdMs);
  }

  private onRecovered(
    key: string,
    event: JobFailureEvent,
    process: JobProcess
  ): void {
    this.cancelPending(key);
    const since = this.endOutage(key);
    // A `stopped` loop did not recover; only an `ok` is recorded as one.
    if (since !== undefined && event.status === "ok") {
      this.logRecovery(event, process, Math.max(0, event.at - since));
    }
  }

  private onStalled(
    key: string,
    event: JobFailureEvent,
    process: JobProcess
  ): void {
    this.beginOutage(key, event.at);
    if (this.pagingPolicy(event.name) === null) return;

    const { row } = this.readRow(event.name, process);
    const alerted = this.alerted.get(key);
    if (alerted !== undefined) {
      // Already alerted, with no recovery seen since: the same outage, unless
      // the job completed a run after that alert (a recovery the daemon
      // monitor could not see), which makes this stall a new one.
      // When the alert went out with no row to read, compare against the
      // time of the alert instead of a last run it never saw.
      const ranSince =
        alerted.status === "stalled" &&
        row !== undefined &&
        (alerted.lastTickAt === undefined
          ? (row.lastTickAt ?? 0) > alerted.at
          : row.lastTickAt !== alerted.lastTickAt);
      if (!ranSince) return;
      this.alerted.delete(key);
    }
    const waiting = this.pending.get(key);
    if (waiting !== undefined) {
      // A replayed event for the same unbroken stall (a daemon read that
      // failed and came back) must not move the check later.
      if (row === undefined || (row.lastTickAt ?? 0) <= waiting.event.at) {
        return;
      }
    }
    this.arm(key, event, process, this.windowMs(event, row));
  }

  /** A pending check came due: read the job's row, then decide. */
  private confirm(key: string): void {
    try {
      const check = this.pending.get(key);
      if (check === undefined || this.stopped) return;
      this.pending.delete(key);
      const { event, process } = check;

      const { row, readable } = this.readRow(event.name, process);
      if (row === undefined && !readable) {
        this.onUnreadable(key, check);
        return;
      }
      if (row === undefined) {
        // The process answered and has no such job any more.
        this.endOutage(key);
        this.errorLogger?.info(
          `Supervised loop ${event.name}: its row is gone at the check, not alerting`,
          {
            category: RECOVERY_LOG_CATEGORY,
            context: {
              job: event.name,
              node: event.node,
              process,
              outcome: "row-gone",
            },
          }
        );
        return;
      }
      if (row.status === "dead") {
        // A daemon row can go from stalled to dead with no event in between.
        this.send(
          key,
          { ...event, status: "dead", error: row.lastError },
          process,
          row
        );
        return;
      }
      if (row.status === "stalled") {
        if ((row.lastTickAt ?? 0) <= event.at) {
          this.send(key, { ...event, status: "stalled" }, process, row);
          return;
        }
        // A run completed after the event, and the job stalled again with no
        // event in between (a daemon row, between two polls). That is a new
        // stall: it gets its own window, counted from now.
        const at = this.now();
        this.unhealthySince.set(key, at);
        const next = {
          ...event,
          status: "stalled" as const,
          error: row.lastError,
          at,
        };
        this.arm(key, next, process, this.windowMs(next, row));
        return;
      }
      // `ok` or `stopped`: the outage is over. The `ok` event normally
      // recorded it already; record it here when none arrived (a daemon row
      // can recover between two polls).
      const since = this.endOutage(key);
      if (row.status === "ok" && since !== undefined) {
        this.logRecovery(event, process, null);
      }
    } catch (err) {
      this.logFailure("confirm", err);
    }
  }

  /**
   * The check found the job's process not answering. Read again shortly; once
   * the retries are used up, alert: the job was last seen unhealthy, was never
   * seen to recover, and its process has been silent since.
   */
  private onUnreadable(key: string, check: PendingCheck): void {
    const { event, process } = check;
    const now = this.now();
    const since = check.unreadableSince ?? now;
    if (check.rechecks < MAX_ROW_RECHECKS) {
      this.arm(key, event, process, ROW_RECHECK_MS, {
        rechecks: check.rechecks + 1,
        since,
      });
      return;
    }
    this.send(key, event, process, undefined, now - since);
  }

  private onDead(
    key: string,
    event: JobFailureEvent,
    process: JobProcess
  ): void {
    this.beginOutage(key, event.at);
    // A failing job supersedes a stall that was still being confirmed.
    this.cancelPending(key);
    if (this.pagingPolicy(event.name) === null) return;
    // Already alerted, with no recovery seen since: the same outage (a stall
    // that turned into failures, or a replayed event).
    if (this.alerted.has(key)) return;

    const { row } = this.readRow(event.name, process);
    this.send(key, event, process, row);
  }

  private send(
    key: string,
    event: JobFailureEvent,
    process: JobProcess,
    row: JobStatus | undefined,
    unreadableForMs: number | null = null
  ): void {
    const policy = this.pagingPolicy(event.name);
    if (policy === null) return;
    if (event.status !== "stalled" && event.status !== "dead") return;

    const now = this.now();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < this.cooldownMs) {
      // Too soon after this job's last alert. The job emits nothing more
      // while it stays unhealthy, so dropping this would hide the outage for
      // good: read the row again when the cooldown ends and decide then.
      this.arm(key, event, process, last + this.cooldownMs - now);
      return;
    }
    this.lastSent.set(key, now);
    this.alerted.set(key, {
      status: event.status,
      at: now,
      lastTickAt: row === undefined ? undefined : row.lastTickAt,
    });

    const lastTickAt = row?.lastTickAt ?? null;
    const { subject, body } = buildJobAlert({
      job: event.name,
      node: event.node,
      status: event.status,
      policy,
      sinceLastRunMs:
        lastTickAt === null ? null : Math.max(0, now - lastTickAt),
      lastError: row?.lastError ?? event.error,
      self: this.self,
      intervalMs: row?.intervalMs ?? null,
      unreadableForMs,
    });

    // Web Push: durable, user-facing. Fire-and-forget; absorb failure.
    try {
      void Promise.resolve(
        this.pushService?.sendToAll({
          title: subject,
          body,
          tag: `job-alert-${event.node}-${event.name}`,
          data: { type: "job-alert", url: SYSTEM_JOBS_PATH },
        })
      ).catch(err => this.logFailure("push", err));
    } catch (err) {
      this.logFailure("push", err);
    }

    // notify-pm three-tier cascade. Fire-and-forget spawn; absorb failure.
    try {
      this.spawnFn(this.notifyPmPath, [subject, body]);
    } catch (err) {
      this.logFailure("notify-pm", err);
    }
  }

  private logRecovery(
    event: JobFailureEvent,
    process: JobProcess,
    stalledForMs: number | null
  ): void {
    this.errorLogger?.info(
      stalledForMs === null
        ? `Supervised loop ${event.name} recovered`
        : `Supervised loop ${event.name} recovered after ${stalledForMs}ms`,
      {
        category: RECOVERY_LOG_CATEGORY,
        context: { job: event.name, node: event.node, process, stalledForMs },
      }
    );
  }

  private logFailure(what: string, err: unknown): void {
    try {
      this.errorLogger?.warn(
        `JobAlertRouter ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
        { category: "job-alert" }
      );
    } catch {
      // The logger must never make the router throw.
    }
  }
}

/** A real timer that never holds the process open. */
function defaultSetTimeout(handler: () => void, ms: number): TimerHandle {
  const timer = setTimeout(handler, ms);
  timer.unref?.();
  return timer;
}

/** Detached, fire-and-forget spawn that can never crash the caller (e.g. ENOENT). */
function defaultSpawn(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {
    // A missing notify-pm.sh (ENOENT) or spawn failure must not propagate.
  });
  child.unref();
}
