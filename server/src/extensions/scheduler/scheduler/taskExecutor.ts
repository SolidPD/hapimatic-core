// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Task Executor — Session Spawn/Monitor/Notify
 *
 * Handles the execution lifecycle for a single scheduled task:
 *   preconditions → create execution → spawn session → poll active →
 *   send prompt → monitor completion → update status → notify
 *
 * Pre-spawn gates, in order: concurrency, overlap, thermal, machine
 * availability, cap pressure (#2703 — local machine only, fail-open).
 *
 * Each execution is independent and isolated — no shared state between runs.
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import {
  DEFAULT_PRE_WORK_INSTRUCTIONS,
  currentInstructions,
  holdsBlock,
  runsOnce,
} from "@hapi/protocol";
import type { SyncEngine, SyncEvent } from "../../../sync/syncEngine";
import {
  RECORD_CHANGED_CODE,
  WINDOW_TAKEN_CODE,
  WINDOW_UNCLEAR_CODE,
  WINDOW_UNREAD_CODE,
} from "../../../sync/respawnBase";
import type { PushService } from "../../../push/pushService";
import { buildSessionPushPayload } from "../../../push/sessionPushPayload";
import { getSessionName } from "../../../notifications/sessionInfo";
import type { NotificationHub } from "../../../notifications/notificationHub";
import type { SystemEventQueue } from "../../../heartbeat/systemEvents";
import { extractMessageEventType } from "../../../notifications/eventParsing";
import { isStopHookFeedbackRecord } from "../../../sync/needsReviewContent";
import type { SchedulerStore } from "../store/schedulerStore";
import type { RotationConfig } from "./temporalFilter";
import {
  buildHeartbeatPrompt,
  endsTurn,
  isErrorRow,
  readHeartbeatAnswer,
  shouldSuppressResponse,
  turnResult,
  type HeartbeatAnswer,
} from "./heartbeatIntegration";
import { assembleScheduledPrompt, keepsOwnSignIn } from "./promptTemplates";
import type { ScheduledTask, TaskExecution } from "./types";
import { MAX_CONCURRENT_RUNS, THERMAL_THRESHOLD_C } from "./types";
import type { ErrorLogger } from "../../../logging/errorLogger";
import {
  deriveSessionState,
  IDLE_SETTLE_MS,
  type DerivedSessionState,
} from "../../../sync/sessionStateWaiter";
import {
  defaultPressureDeps,
  isPressureOnMachine,
  readCapPressure,
  type PressureReader,
  type PressureReading,
} from "./capPressure";

const execAsync = promisify(exec);

/**
 * How many sessions of scheduled runs the clock opens beside each other at most,
 * those at rest among them (#8267): the machine's places are a person's too.
 */
const MAX_OPEN_RUNS = 3;
/** How long to wait for a session to become active after spawn */
const SESSION_ACTIVE_TIMEOUT_MS = 30_000; // 30 seconds
/** Polling interval when waiting for session to become active */
const SESSION_POLL_INTERVAL_MS = 500;
/** How long a heartbeat run holds the tick for its answer. */
const HEARTBEAT_WAIT_MS = 4.5 * 60 * 1000;
/** After "ready": how long a report that is still on its way is waited for. */
const REPORT_ON_ITS_WAY_MS = 10_000;
/** After "ready": how long a second text behind complete words is waited for. */
const SECOND_TEXT_MS = 500;
/** The note of a run whose words were told with work behind them. */
const END_NOT_SEEN = "The end of the answer was not seen";
/** The note, and behind a report the push, when no answer to a hook came in time. */
const HOOK_NOT_SEEN = "The answer to the hook was not seen";
/** The note of a quiet run whose answer to a hook was stopped. */
const STOPPED = "Stopped, no report";
const NO_ANSWER: HeartbeatAnswer = {
  parts: [],
  replyError: null,
  stopped: false,
  asked: false,
  text: "",
  error: null,
  over: false,
  complete: false,
  closed: true,
  lastId: null,
};

/**
 * Why a pre-spawn gate skipped a run. The executor only reports the reason;
 * SchedulerService decides whether a skipped one-shot is re-armed or dropped
 * (#4033). "cap-pressure" is the #2703 L4 yield-to-interactive gate.
 */
export type SkipReason =
  | "concurrency"
  | "overlap"
  | "thermal"
  | "session-busy"
  | "cap-pressure"
  | "memory";

/** errorMessage prefixes of the other gates' rows, matched by `repeatsGate`. */
const CONCURRENCY_SKIP_PREFIX = "Concurrency limit reached";
const THERMAL_SKIP_PREFIX = "Thermal threshold exceeded";
const NO_MACHINES_MESSAGE = "No machines online in namespace";

/**
 * errorMessage prefix of a run the daemon refused because the node was low on
 * free memory (#6156). The run is deferred like a cap-pressure skip, so a
 * one-shot is re-armed rather than dropped.
 */
export const MEMORY_SKIP_PREFIX = "Deferred — node low on free memory";

/**
 * errorMessage prefix of a cap-pressure skip row. Consecutive cap-pressure
 * skips of one task coalesce into the row carrying this prefix (#2703 R7) —
 * matched by prefix because the skip reason is not persisted as a column.
 */
export const CAP_PRESSURE_SKIP_PREFIX = "Deferred — cap pressure";

/**
 * True when an execution row is a cap-pressure deferral. The ONE place the
 * prefix match lives — if the skip reason is ever persisted as a column,
 * switch this predicate to it.
 */
export function isCapPressureSkip(
  execution: Pick<TaskExecution, "status" | "errorMessage"> | undefined
): boolean {
  return (
    execution?.status === "skipped" &&
    execution.errorMessage?.startsWith(CAP_PRESSURE_SKIP_PREFIX) === true
  );
}

export type ExecuteOptions = {
  /** The tick's shared pressure reader (#2703); absent, or beside a rest: a fresh read. */
  pressure?: PressureReader;
  /** Operator "Run now": skip the cap-pressure gate (#2703 R11) and MAX_OPEN_RUNS. */
  bypassCapPressure?: boolean;
};

export type ExecutionResult = {
  success: boolean;
  execution: TaskExecution;
  error?: string;
  /** Set when execution.status === "skipped". */
  skipReason?: SkipReason;
};

export class TaskExecutor {
  /** Sessions whose look-up threw, each logged once (#7487). */
  private readonly unreadableSessions = new Set<string>();

  /** Jobs of which a run is looking for the kept session, until it has it (#7755). */
  private readonly looking = new Map<string, Promise<void>>();

  constructor(
    private readonly syncEngine: SyncEngine,
    private readonly store: SchedulerStore,
    private readonly pushService: PushService,
    private readonly notificationHub?: NotificationHub,
    private readonly systemEventQueue?: SystemEventQueue,
    private readonly errorLogger?: ErrorLogger | null,
    private readonly capPressure: { readPressure?: PressureReader } = {}
  ) {}

  /**
   * True when the session of any task's run is live. One that cannot be read
   * counts as not live: this is asked before every start, so a throw here would
   * keep every task from its run (#7487).
   */
  private isLiveRun(execution: TaskExecution): boolean {
    const { sessionId } = execution;
    if (!sessionId) return false;
    try {
      return this.syncEngine.getSession(sessionId)?.active === true;
    } catch (error) {
      if (!this.unreadableSessions.has(sessionId)) {
        this.unreadableSessions.add(sessionId);
        this.errorLogger?.warn(
          `[Scheduler] Session ${sessionId} of run ${execution.id} cannot be read, which counts as not live`,
          {
            category: "scheduler-reaper",
            stack: error instanceof Error ? error.stack : null,
            context: { executionId: execution.id, taskId: execution.taskId },
          }
        );
      }
      return false;
    }
  }

  /** At its usage limit a live session rests, for hours or days (#4569, #8267). */
  private rests({ sessionId }: TaskExecution): boolean {
    const session = sessionId && this.syncEngine.getSession(sessionId);
    return !!session && !!session.rateLimited && !session.thinking;
  }

  /**
   * Execute a scheduled task. Returns the execution result.
   * This is the full lifecycle — called by SchedulerService on each due task.
   */
  async execute(
    task: ScheduledTask,
    opts: ExecuteOptions = {}
  ): Promise<ExecutionResult> {
    const now = Date.now();

    // ── Precondition: concurrency limit ──────────────────────────────
    // Count distinct live sessions spawned by the scheduler, not just
    // execution records in 'running' state. Executions transition to
    // 'delivered' in ~2s but sessions can run for hours (#608).
    const live = this.store
      .getActiveExecutions()
      .filter(e => this.isLiveRun(e));
    const liveSessionIds = new Set(live.map(e => e.sessionId));
    // #8267: one at rest keeps no other job from its run, but its own job gets no
    // second session beside it, whatever its overlap policy says.
    const busy = live.filter(e => e.taskId === task.id || !this.rests(e));
    const busySessionIds = new Set(busy.map(e => e.sessionId));
    const isFull =
      liveSessionIds.size >= MAX_OPEN_RUNS && !opts.bypassCapPressure;
    if (busySessionIds.size >= MAX_CONCURRENT_RUNS || isFull) {
      const execution = this.store.createExecution(task.id, now);
      this.store.updateExecution(execution.id, {
        status: "skipped",
        completedAt: Date.now(),
        errorMessage: `${CONCURRENCY_SKIP_PREFIX} (${liveSessionIds.size} live session(s) / max ${MAX_CONCURRENT_RUNS})`,
      });
      if (!this.repeatsGate(execution, CONCURRENCY_SKIP_PREFIX)) {
        this.errorLogger?.info(
          `Skipped task "${task.name}" — concurrency limit (${liveSessionIds.size} live sessions)`,
          { category: "scheduler" }
        );
      }
      return {
        success: false,
        execution: { ...execution, status: "skipped" },
        error: "Concurrency limit reached",
        skipReason: "concurrency",
      };
    }

    // ── Precondition: overlap policy ─────────────────────────────────
    // Check for live sessions belonging to this task, not just execution
    // records in 'running' state (#608).
    if (task.overlapPolicy === "skip") {
      const taskExecs = this.store.getRunningExecutions(task.id);
      const hasLiveSession = taskExecs.some(
        e => e.sessionId && this.syncEngine.getSession(e.sessionId)?.active
      );
      if (hasLiveSession) {
        const execution = this.store.createExecution(task.id, now);
        this.store.updateExecution(execution.id, {
          status: "skipped",
          completedAt: Date.now(),
          errorMessage: "Active session exists for this task (overlap=skip)",
        });
        this.errorLogger?.info(
          `Skipped task "${task.name}" — overlap policy (live session found)`,
          {
            category: "scheduler",
          }
        );
        return {
          success: false,
          execution: { ...execution, status: "skipped" },
          error: "Overlap skipped",
          skipReason: "overlap",
        };
      }
    }

    // ── Precondition: thermal check (Pi-specific) ────────────────────
    const thermal = await this.checkThermal();
    if (thermal.blocked) {
      const execution = this.store.createExecution(task.id, now);
      this.store.updateExecution(execution.id, {
        status: "skipped",
        completedAt: Date.now(),
        errorMessage: `${THERMAL_SKIP_PREFIX}: ${thermal.tempC}°C > ${THERMAL_THRESHOLD_C}°C`,
      });
      if (!this.repeatsGate(execution, THERMAL_SKIP_PREFIX)) {
        this.errorLogger?.info(
          `Skipped task "${task.name}" — thermal ${thermal.tempC}°C`,
          { category: "scheduler" }
        );
      }
      return {
        success: false,
        execution: { ...execution, status: "skipped" },
        error: `Thermal: ${thermal.tempC}°C`,
        skipReason: "thermal",
      };
    }

    // ── Precondition: machine availability ───────────────────────────
    const machines = this.syncEngine.getOnlineMachinesByNamespace(
      task.namespace
    );
    if (machines.length === 0) {
      const execution = this.store.createExecution(task.id, now);
      this.store.updateExecution(execution.id, {
        status: "failed",
        completedAt: Date.now(),
        errorMessage: NO_MACHINES_MESSAGE,
      });
      if (!this.repeatsGate(execution, NO_MACHINES_MESSAGE)) {
        this.errorLogger?.warn(
          `Failed task "${task.name}" — no machines online`,
          { category: "scheduler", namespace: task.namespace }
        );
      }
      // Each retry fails the same way, so only a streak's first failure pushes
      // (#4067). A one-time run is #4036's: it gets a retry, then its push.
      if (task.scheduleType !== "at" && task.consecutiveErrors === 0) {
        await this.notifyFailure(task, NO_MACHINES_MESSAGE);
      }
      return {
        success: false,
        execution: { ...execution, status: "failed" },
        error: "No machines online",
      };
    }

    const machineId = machines[0].id;

    // ── Precondition: cap pressure (#2703, epic #2698 L4) ────────────
    // Yield the slot to interactive / PM work when the LOCAL node is near its
    // cap. Non-heartbeat tasks always spawn fresh, so this sits before the
    // execution record: a deferred run never writes a `running` row. Heartbeat
    // tasks and operator "Run now" are exempt (#2703 R11). A plain pre-spawn
    // check — the spawn below stays synchronous (#1565 R5).
    if (!task.heartbeatMode && !opts.bypassCapPressure) {
      const deferred = await this.deferUnderCapPressure(
        task,
        machineId,
        opts.pressure,
        liveSessionIds,
        now
      );
      if (deferred) return deferred;
    }

    // ── Create execution record ──────────────────────────────────────
    const execution = this.store.createExecution(task.id, now);
    this.store.updateExecution(execution.id, {
      status: "running",
      startedAt: Date.now(),
    });

    let foundSession = (): void => {};
    let keeps = runsOnce(task);
    try {
      // ── Session reuse for heartbeat tasks ────────────────────────
      // Only heartbeat tasks reuse sessions across ticks. Non-heartbeat
      // recurring tasks (auto agents) always spawn fresh — they are
      // ephemeral and should never reconnect to previous sessions.
      let sessionId: string | null = null;
      const isRecurring =
        task.scheduleType === "cron" || task.scheduleType === "every";

      // ── Session rotation check (heartbeat only) ────────────────
      if (
        isRecurring &&
        task.heartbeatMode &&
        task.lastSessionId &&
        task.rotationConfig
      ) {
        try {
          const rotation: RotationConfig = JSON.parse(task.rotationConfig);
          let shouldRotate = false;

          if (rotation.mode === "count" && rotation.count) {
            // Count-based: rotate after X uses
            shouldRotate =
              task.eventCountCurrent > 0 &&
              task.eventCountCurrent % rotation.count === 0;
          } else if (
            rotation.mode === "time" &&
            rotation.day !== undefined &&
            rotation.hour !== undefined
          ) {
            // Time-based: rotate if current day+hour matches config
            const fmt = new Intl.DateTimeFormat("en-US", {
              timeZone: task.timezone,
              weekday: "short",
              hour: "numeric",
              hour12: false,
            });
            const parts = fmt.formatToParts(new Date());
            const dayMap: Record<string, number> = {
              Sun: 0,
              Mon: 1,
              Tue: 2,
              Wed: 3,
              Thu: 4,
              Fri: 5,
              Sat: 6,
            };
            const currentDay =
              dayMap[parts.find(p => p.type === "weekday")?.value ?? ""] ?? -1;
            const currentHour = Number(
              parts.find(p => p.type === "hour")?.value ?? -1
            );

            shouldRotate =
              currentDay === rotation.day && currentHour === rotation.hour;
          }

          if (shouldRotate) {
            this.errorLogger?.info(
              `Task "${task.name}" rotating session (mode: ${rotation.mode})`,
              { category: "scheduler" }
            );
            // Clear lastSessionId to force fresh spawn
            this.store.updateLastSessionId(task.id, null);
            // Nullify local reference for this execution
            task = { ...task, lastSessionId: null };
          }
        } catch (err) {
          this.errorLogger?.warn(
            `Task "${task.name}" has invalid rotation config — skipping rotation`,
            {
              category: "scheduler",
              context: {
                error: err instanceof Error ? err.message : String(err),
                rotationConfig: task.rotationConfig?.substring(0, 200),
              },
            }
          );
        }
      }

      // One run of a job at a time, because a fresh session has no number until its
      // start has answered: another run would begin a second one beside it. Its
      // number is read again, because this run may have been planned before it.
      if (isRecurring && task.heartbeatMode) {
        foundSession = await this.lookForSession(task.id);
        const stored = this.store.getTask(task.id, task.namespace);
        if (!stored) {
          return {
            success: false,
            execution: { ...execution, status: "skipped" },
            error: "The schedule was deleted while this run waited",
          };
        }
        task = { ...task, lastSessionId: stored.lastSessionId };
      }

      if (isRecurring && task.heartbeatMode && task.lastSessionId) {
        const existing = this.syncEngine.getSession(task.lastSessionId);
        if (existing?.active && existing.thinking) {
          // Genuinely busy — Claude is actively generating a response.
          // Skip to avoid spawning duplicates (root cause of session pile-up).
          this.store.updateExecution(execution.id, {
            status: "skipped",
            completedAt: Date.now(),
            errorMessage:
              "Previous session still thinking — waiting for it to finish",
          });
          this.errorLogger?.info(
            `Skipped task "${task.name}" — last session ${task.lastSessionId} still thinking`,
            { category: "scheduler" }
          );
          return {
            success: false,
            execution: { ...execution, status: "skipped" },
            error: "Previous session still thinking",
            skipReason: "session-busy",
          };
        } else if (existing?.active && !existing.thinking) {
          // Session is active but idle (waiting for user input).
          sessionId = task.lastSessionId!;
          this.errorLogger?.info(
            `Task "${task.name}" sending to idle session ${sessionId}`,
            { category: "scheduler" }
          );

          // This branch is heartbeat-only (see the gate above), so the idle
          // session always takes the wait-for-response path. #2701 removed an
          // unreachable non-heartbeat fire-and-forget send that used to follow.
          this.store.updateExecution(execution.id, { sessionId });
          foundSession();
          return await this.executeHeartbeatTask(task, sessionId, execution);
        } else if (existing && !existing.active) {
          this.errorLogger?.info(
            `Task "${task.name}" attempting reconnect to session ${task.lastSessionId}`,
            { category: "scheduler" }
          );
          const reconnect = await this.syncEngine.reconnectSession(
            task.lastSessionId
          );
          if (reconnect.type === "success") {
            sessionId = reconnect.newSessionId;
            this.errorLogger?.info(
              `Task "${task.name}" reconnected to session ${sessionId}`,
              { category: "scheduler" }
            );
          } else if (
            reconnect.code === RECORD_CHANGED_CODE ||
            reconnect.code === WINDOW_UNREAD_CODE
          ) {
            // Issue #7463: someone is changing this session right now. Issue #7546:
            // it may still work. A fresh one beside it would run with bypassed
            // permissions; the next run asks again.
            const error = `Reconnect given up: ${reconnect.message}`;
            this.store.updateExecution(execution.id, {
              status: "skipped",
              completedAt: Date.now(),
              errorMessage: error,
            });
            return {
              success: false,
              execution: { ...execution, status: "skipped" },
              error,
              skipReason: "session-busy",
            };
          } else if (
            reconnect.code === WINDOW_UNCLEAR_CODE ||
            (reconnect.code === WINDOW_TAKEN_CODE &&
              this.store.getExecutionHistory(task.id, 2)[1]?.errorMessage !==
                `Reconnect refused: ${reconnect.message}`)
          ) {
            // #7546: no later run settles this one, so it fails and is told.
            // #7755: unless another session is proven to be there and the run
            // before was refused for it too: then this one starts fresh, below.
            // Until then he can bring the kept session back.
            throw new Error(`Reconnect refused: ${reconnect.message}`);
          } else {
            this.errorLogger?.info(
              `Task "${task.name}" reconnect failed: ${reconnect.message} — spawning fresh`,
              { category: "scheduler" }
            );
          }
        }
        // else: session not found in cache — fall through to spawn fresh
      }

      // ── Spawn fresh session if reconnect didn't work ──────────────
      if (!sessionId) {
        // Issue #1262/#1683 (claim-at-deploy): scheduled worktree tasks no
        // longer pre-claim a 3010-3019 slot at spawn; a worktree-mode task that
        // needs a running Hapimatic instance must deploy via hapi-worktree.sh
        // start like every other worktree. No-op for sessionType:"simple".
        // Issue #1565 (R5): the scheduler calls engine.spawnSession DIRECTLY, not
        // the HTTP /machines/:id/spawn route, so the route-level earlyReturn flag
        // never applies here — this stays the synchronous, throw-on-error path
        // below. Do NOT introduce earlyReturn/polling into the scheduler.
        const spawnResult = await this.syncEngine.spawnSession({
          machineId,
          directory: task.projectDirectory,
          yolo: true,
          claimPort: false,
          scheduleId: task.id,
          // Issue #6646: a schedule's start (AG-1 decides at each run).
          billableSwitchStart: { kind: "schedule", scheduleId: task.id },
          sessionType: task.sessionType ?? "simple",
          worktreeName:
            task.sessionType === "worktree"
              ? (task.worktreeBranchName ?? undefined)
              : undefined,
        });

        if (spawnResult.type === "error") {
          if (spawnResult.code === "insufficient_memory") {
            return this.deferForMemory(task, execution, spawnResult.message);
          }
          throw new Error(`Spawn failed: ${spawnResult.message}`);
        }

        sessionId = spawnResult.sessionId;
        // #7755: now and not at the run's end. A run that fails from here on, or a
        // hub that begins anew, finds this one again and starts none beside it.
        if (isRecurring && task.heartbeatMode) {
          this.store.updateLastSessionId(task.id, sessionId);
        }

        // Set session name, emoji, and source only for fresh sessions
        await this.syncEngine.renameSession(sessionId, task.name);
        const job = this.lookAgain(task);
        const once = runsOnce(task) || runsOnce(job);
        // The run is sent the job that it began with. The standard delete leaves it
        // when the job is to run once now, or when its stored text has none (#7938).
        const stored = currentInstructions(job.preWorkInstructions ?? "");
        keeps = once || !holdsBlock(stored, DEFAULT_PRE_WORK_INSTRUCTIONS);
        await this.syncEngine.updateSessionSource(
          sessionId,
          task.heartbeatMode ? "heartbeat" : "scheduler",
          // #7938: "at" also for a job with a limit of one run. The standard first
          // block passes by such a session, also when the limit is raised later.
          task.heartbeatMode ? undefined : once ? "at" : job.scheduleType,
          task.heartbeatMode ? undefined : task.id
        );
        if (task.emoji) {
          await this.syncEngine.updateSessionEmoji(sessionId, task.emoji);
        }

        this.errorLogger?.info(
          `Task "${task.name}" spawned session ${sessionId}`,
          { category: "scheduler" }
        );
      }

      this.store.updateExecution(execution.id, { sessionId });
      foundSession();

      // ── Wait for session to become active ──────────────────────────
      await this.waitForSessionActive(sessionId);

      // ── Heartbeat tasks: wait-for-response path ────────────────────
      if (task.heartbeatMode) {
        return await this.executeHeartbeatTask(task, sessionId, execution);
      }

      // ── Send the prompt (fire-and-forget for non-heartbeat) ────────
      await this.syncEngine.sendMessage(sessionId, {
        text: this.buildFullPrompt(task, execution.id, keeps),
        // #3124: programmatic scheduler send (was mislabeled "webapp").
        sentFrom: "scheduler",
      });

      this.errorLogger?.info(
        `Task "${task.name}" prompt sent to session ${sessionId}`,
        { category: "scheduler" }
      );

      // ── Mark execution as delivered (fire-and-forget model) ─────────
      // The session will run autonomously. We don't monitor for
      // session completion here — the user can check the session.
      this.store.updateExecution(execution.id, {
        status: "delivered",
        completedAt: Date.now(),
      });

      // ── Notify ─────────────────────────────────────────────────────
      if (task.notifyOn === "completion" || task.notifyOn === "both") {
        await this.notify(task, "delivered", sessionId);
      }

      return {
        success: true,
        execution: { ...execution, status: "delivered", sessionId },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      this.store.updateExecution(execution.id, {
        status: "failed",
        completedAt: Date.now(),
        errorMessage: message,
      });

      this.errorLogger?.error(`Task "${task.name}" failed: ${message}`, {
        category: "scheduler",
        namespace: task.namespace,
      });

      foundSession(); // The next run does not wait for the push.
      await this.notifyFailure(task, message);

      return {
        success: false,
        execution: { ...execution, status: "failed" },
        error: message,
      };
    } finally {
      foundSession();
    }
  }

  /** Waits for the job's other runs; the caller ends its own look with the answer. */
  private async lookForSession(taskId: string): Promise<() => void> {
    let others: Promise<void> | undefined;
    while ((others = this.looking.get(taskId))) await others;
    let end = (): void => {};
    const look = new Promise<void>(resolve => (end = resolve));
    this.looking.set(taskId, look);
    return () => {
      if (this.looking.get(taskId) === look) this.looking.delete(taskId);
      end();
    };
  }

  // ── Heartbeat execution path ──────────────────────────────────────

  /** Runs whose answer had not come when they ended, by task (#7528). */
  private readonly lateAnswers = new Map<string, () => Promise<void>>();

  /**
   * Execute a heartbeat-mode task: send prompt, wait for response,
   * evaluate suppression, and send custom notification if needed.
   *
   * Unlike fire-and-forget tasks, heartbeat tasks monitor the response
   * to decide whether to push-notify the user.
   */
  private async executeHeartbeatTask(
    task: ScheduledTask,
    sessionId: string,
    execution: TaskExecution
  ): Promise<ExecutionResult> {
    // Register managed session (suppresses default ready notifications)
    this.notificationHub?.registerManagedSession(sessionId);

    try {
      // The last run's answer may have come without a sign that it was complete.
      await this.lateAnswers
        .get(task.id)?.()
        .catch(error => this.lateFailed(task, sessionId, error));

      // Drain the system events and add what the job's owner wrote (#7511)
      const systemEvents = this.systemEventQueue?.drain() ?? [];
      const prompt = buildHeartbeatPrompt(systemEvents, task);

      // Send the prompt
      const sent = await this.syncEngine.sendMessage(sessionId, {
        text: prompt,
        // #3124: programmatic scheduler send, heartbeat-mode schedule (was
        // mislabeled "webapp"). The scheduler extension is the origin — the
        // separate `heartbeat` value belongs to the heartbeat SERVICE.
        sentFrom: "scheduler",
      });

      this.errorLogger?.info(
        `Heartbeat task "${task.name}" prompt sent to session ${sessionId}`,
        { category: "scheduler" }
      );

      if (sent?.delivered === false) {
        return await this.failedRun(
          task,
          sessionId,
          execution,
          `The message was refused: ${sent.reason}`
        );
      }

      let noAnswerAt: string | null | undefined;
      const readAnswer = (): HeartbeatAnswer =>
        sent
          ? readHeartbeatAnswer(
              (afterSeq, limit) =>
                this.syncEngine.getMessagesAfter(sessionId, {
                  afterSeq,
                  limit,
                }),
              sent.message,
              noAnswerAt
            )
          : NO_ANSWER;
      const ended = await this.waitForTurnEnd(
        sessionId,
        HEARTBEAT_WAIT_MS,
        readAnswer
      );
      const answer = readAnswer();
      // A turn that ended in the last seconds of the wait is left to the listener,
      // which gives it the same 3 s, unless somebody else has the session now. What
      // stands in front of a hook's question is whole, whatever becomes of its answer.
      const complete = ended || answer.closed || answer.asked;
      const failed = complete && answer.error;
      const answered = complete && answer.parts.length > 0 && !answer.error;
      const keptQuiet = answered && this.isQuiet(task, answer);

      if (answered) {
        await this.tellOwner(task, sessionId, execution.id, answer);
      }
      if (
        !answer.closed &&
        (!answered || (keptQuiet && this.mayGoOn(answer)))
      ) {
        if (!answer.error && !answer.replyError) noAnswerAt = answer.lastId;
        this.listenForLateAnswer(
          task,
          sessionId,
          execution,
          readAnswer,
          !!failed,
          keptQuiet
        );
      }
      if (failed) {
        return await this.failedRun(task, sessionId, execution, failed);
      }

      // Mark as delivered; a run without an answer says so in the history.
      this.store.updateExecution(execution.id, {
        status: "delivered",
        completedAt: Date.now(),
        errorMessage: answered
          ? this.noteOf(task, answer)
          : `No answer: ${!ended ? (answer.asked ? "the answer to the hook was not seen" : "none within 4.5 minutes") : answer.text ? "the session gave no report" : "the session said nothing"}. A later one is in the conversation; it is missing here if somebody wrote there first.`,
      });

      return {
        success: true,
        execution: { ...execution, status: "delivered", sessionId },
      };
    } finally {
      this.notificationHub?.unregisterManagedSession(sessionId);
    }
  }

  /** What the history says of a run that was answered; null when nothing is missing. */
  private noteOf(task: ScheduledTask, answer: HeartbeatAnswer): string | null {
    if (answer.replyError) return answer.replyError;
    if (answer.stopped && this.isQuiet(task, answer)) return STOPPED;
    if (answer.asked) return HOOK_NOT_SEEN;
    return answer.complete ? null : END_NOT_SEEN;
  }

  /** The quiet word silences a remark in front of it, but never a report. */
  private isQuiet(task: ScheduledTask, answer: HeartbeatAnswer): boolean {
    const limit = task.ackMaxChars ?? 300;
    return answer.parts.every(
      p => p.remark || shouldSuppressResponse(p.text, limit)
    );
  }

  /** The session had more to say; an alarm may still come behind a quiet answer. */
  private mayGoOn(answer: HeartbeatAnswer): boolean {
    return answer.replyError !== null || answer.stopped || answer.asked;
  }

  /** Push a run's report to the job's owner; a quiet one is kept at its run instead. */
  private async tellOwner(
    task: ScheduledTask,
    sessionId: string,
    executionId: string,
    answer: HeartbeatAnswer
  ): Promise<void> {
    const limit = task.ackMaxChars ?? 300;
    const quiet = this.isQuiet(task, answer);
    this.errorLogger?.info(
      `Heartbeat task "${task.name}" answered (suppressed: ${quiet})`,
      { category: "scheduler" }
    );
    if (quiet) {
      this.store.updateExecution(executionId, { quietReport: answer.text });
      return;
    }
    this.store.updateExecution(executionId, { quietReport: null });
    const texts = answer.parts.map(p => p.text);
    if (answer.asked) texts.push(HOOK_NOT_SEEN);
    // The push holds 200 characters: a quiet text stands only at its very end.
    const words = texts
      .filter(
        (t, n) => n === texts.length - 1 || !shouldSuppressResponse(t, limit)
      )
      .join("\n");
    const session = this.syncEngine.getSession(sessionId);
    // #4921: titled by the session, per-session tag, and a deep link that
    // resolves (was `/session/<id>`, a route that does not exist).
    await this.pushService.sendToNamespace(
      session?.namespace ?? task.namespace,
      buildSessionPushPayload({
        kind: "heartbeat",
        type: "heartbeat",
        sessionId,
        sessionTitle: session ? getSessionName(session) : null,
        sessionEmoji: session?.emoji,
        body: words.length > 200 ? words.substring(0, 197) + "..." : words,
      })
    );
  }

  /**
   * The job's message was refused, or the session's turn ended in an error.
   */
  private async failedRun(
    task: ScheduledTask,
    sessionId: string,
    execution: TaskExecution,
    message: string
  ): Promise<ExecutionResult> {
    this.store.updateExecution(execution.id, {
      status: "failed",
      completedAt: Date.now(),
      errorMessage: message,
    });
    this.errorLogger?.error(`Task "${task.name}" failed: ${message}`, {
      category: "scheduler",
      namespace: task.namespace,
    });
    if (task.notifyOn === "error" || task.notifyOn === "both") {
      await this.notify(task, "failed", sessionId, message);
    }
    return {
      success: false,
      execution: { ...execution, status: "failed", sessionId },
      error: message,
    };
  }

  /**
   * Go on listening after the run has ended without an answer, so that the tick is
   * free and the answer still reaches the owner. Ends with the answer or with the
   * job's next run, which looks once more. In memory: a hub that stops forgets it.
   * `keptQuiet`: the run was told as quiet, and its answer to a hook broke off or
   * was not seen. Only an alarm changes it then.
   */
  private listenForLateAnswer(
    task: ScheduledTask,
    sessionId: string,
    execution: TaskExecution,
    readAnswer: () => HeartbeatAnswer,
    failureTold: boolean,
    keptQuiet: boolean
  ): void {
    /** `waited`: nobody waits any longer for the end of the last turn. */
    const tell = async (waited: boolean): Promise<void> => {
      const answer = readAnswer();
      // Without an end `parts` holds what the turns before this one ended with.
      const whole = answer.parts.length > 0 && (waited || answer.closed);
      if (!answer.over && !whole) {
        if (answer.closed) stop();
        return;
      }
      const report = answer.parts.length > 0 && !answer.error;
      const quiet = report && this.isQuiet(task, answer);
      if ((report && !(quiet && this.mayGoOn(answer))) || answer.closed) stop();
      if (!report && (!answer.error || failureTold)) return;
      if (!this.store.getTask(task.id, task.namespace)) return stop(); // deleted meanwhile
      // A run that recovery or the reaper has closed stays closed.
      const row = this.store.getExecutionWithTask(execution.id)?.execution;
      const open = row && row.reapedAt == null && row.status !== "timed_out";
      if (answer.error) {
        failureTold = true; // and go on listening: auto-recovery may bring the report
        if (open) {
          await this.failedRun(task, sessionId, execution, answer.error);
        }
        return;
      }
      if (open && !(quiet && keptQuiet)) {
        this.store.updateExecution(execution.id, {
          status: "delivered",
          completedAt: Date.now(),
          errorMessage: this.noteOf(task, answer),
        });
      }
      keptQuiet = quiet;
      await this.tellOwner(task, sessionId, execution.id, answer);
    };
    const failed = (error: unknown): void =>
      this.lateFailed(task, sessionId, error);
    const stopListening = this.onTurnEnd(
      sessionId,
      waited => void tell(waited).catch(failed),
      readAnswer,
      readAnswer()
    );
    const stop = (): void => {
      stopListening();
      if (this.lateAnswers.get(task.id) === finish) {
        this.lateAnswers.delete(task.id);
      }
    };
    const finish = async (): Promise<void> => {
      stop();
      await tell(true);
    };
    // "Run now" beside the tick: the other run's listener looks once more and ends.
    void this.lateAnswers.get(task.id)?.().catch(failed);
    this.lateAnswers.set(task.id, finish);
  }

  private lateFailed(
    task: ScheduledTask,
    sessionId: string,
    error: unknown
  ): void {
    this.errorLogger?.error(
      `Late answer of "${task.name}" was not told: ${error instanceof Error ? error.message : String(error)}`,
      { category: "scheduler", sessionId }
    );
  }

  /** True when the session's turn ended within `ms`. */
  private waitForTurnEnd(
    sessionId: string,
    ms: number,
    readAnswer: () => HeartbeatAnswer
  ): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      let stop: (() => void) | null = null;
      const done = (ended: boolean): void => {
        clearTimeout(timer);
        stop?.();
        resolve(ended);
      };
      const timer = setTimeout(() => done(false), ms);
      stop = this.onTurnEnd(sessionId, () => done(true), readAnswer);
    });
  }

  /**
   * Call `onEnd` at each end of the session's turn; returns the unsubscribe.
   * The SDK's result row is the end, and "ready" where a launcher sends it (SDK,
   * Codex, ACP), once the words it can overtake are there (rules 1 and 2 of the
   * reader). The tmux and pty launchers send neither: there it is the row that ends
   * the turn, once the session has then been idle for a moment. `stored`: what the
   * turn has brought already; its end may be among it. A Stop hook's question puts
   * the end off; when no answer has ended after the whole wait, `onEnd` gets true.
   */
  private onTurnEnd(
    sessionId: string,
    onEnd: (waited: boolean) => void,
    readAnswer: () => HeartbeatAnswer,
    stored?: HeartbeatAnswer
  ): () => void {
    let settle: NodeJS.Timeout | null = null;
    let unanswered: NodeJS.Timeout | undefined;
    let ready = false;
    const drop = (): void => {
      if (settle) clearTimeout(settle);
      settle = null;
    };
    const check = (): void => {
      settle = null;
      let state: DerivedSessionState = "busy";
      try {
        const session = this.syncEngine.getSession(sessionId);
        if (!session) return;
        const queued = this.syncEngine.listQueuedMessages(
          sessionId,
          session.namespace
        );
        state = deriveSessionState(session, queued.length);
      } catch (error) {
        // Nobody catches a throw in a timer: it would end the hub. Asked again.
        this.errorLogger?.warn(
          `Could not read session ${sessionId} or its queue: ${error instanceof Error ? error.message : String(error)}`,
          { category: "scheduler", sessionId }
        );
      }
      // Only work holds the end back: a session that is gone, or stands at its
      // limit, says no more.
      if (state === "busy" || state === "blocked") {
        settle = setTimeout(check, IDLE_SETTLE_MS);
      } else onEnd(false);
    };
    // On tmux and pty a program from before #4684 never reads as idle after an error.
    const wait = (isError: boolean): void => {
      settle = setTimeout(isError ? () => onEnd(false) : check, IDLE_SETTLE_MS);
    };
    const waitForWords = (): void => {
      let ms = REPORT_ON_ITS_WAY_MS;
      try {
        const { complete, error, closed } = readAnswer();
        if (complete || error !== null || closed) ms = SECOND_TEXT_MS;
      } catch {
        // The hub could not read its store: the long wait, and then it asks again.
      }
      settle = setTimeout(() => onEnd(false), ms);
    };
    /** An empty result leaves the run as it was; only the reader can tell it. */
    const isEnd = (): boolean => {
      try {
        return readAnswer().over;
      } catch {
        return true; // `waitForWords` asks again
      }
    };
    if (stored?.over) wait((stored.error ?? stored.replyError) !== null);
    const unsubscribe = this.syncEngine.subscribe((event: SyncEvent) => {
      if (event.type !== "message-received" || event.sessionId !== sessionId) {
        return;
      }
      if (
        extractMessageEventType(event) === "ready" ||
        (turnResult(event.message?.content) && isEnd())
      ) {
        drop();
        ready = true;
        waitForWords();
        return;
      }
      if (isStopHookFeedbackRecord(event.message?.content)) {
        drop();
        clearTimeout(unanswered);
        unanswered = setTimeout(() => onEnd(true), HEARTBEAT_WAIT_MS);
        return;
      }
      const ends = endsTurn(event.message?.content);
      if (ends === null) return;
      drop();
      if (!ends)
        ready = false; // the session works on
      else if (ready && !isErrorRow(event.message?.content)) waitForWords();
      else wait(isErrorRow(event.message?.content));
    });
    return () => {
      drop();
      clearTimeout(unanswered);
      unsubscribe();
    };
  }

  /**
   * Poll until session.active === true or timeout.
   * Uses exponential backoff: 500ms, 1s, 2s, 4s...
   */
  private async waitForSessionActive(sessionId: string): Promise<void> {
    const deadline = Date.now() + SESSION_ACTIVE_TIMEOUT_MS;
    let interval = SESSION_POLL_INTERVAL_MS;

    while (Date.now() < deadline) {
      const session = this.syncEngine.getSession(sessionId);
      if (session?.active) return;

      await new Promise(resolve => setTimeout(resolve, interval));
      interval = Math.min(interval * 2, 5000);
    }

    throw new Error(
      `Session ${sessionId} did not become active within ${SESSION_ACTIVE_TIMEOUT_MS}ms`
    );
  }

  /**
   * The job as it is stored now (#7938). The copy that a run began with can be
   * minutes old, because the jobs of one tick are read at its start and begun one
   * behind the other. A run that has its session never fails for this look: then
   * its copy counts.
   */
  private lookAgain(task: ScheduledTask): ScheduledTask {
    try {
      return this.store.getTask(task.id, task.namespace) ?? task;
    } catch {
      return task;
    }
  }

  /**
   * Build the full prompt for a non-heartbeat spawn: pre-work, user prompt,
   * the system completion signal for THIS execution, then the user's closing
   * block (#2701). Assembly lives in `assembleScheduledPrompt` so it is
   * unit-testable without a live executor.
   */
  private buildFullPrompt(
    task: ScheduledTask,
    executionId: string,
    once: boolean
  ): string {
    if (keepsOwnSignIn(task)) {
      this.errorLogger?.info(
        `Task "${task.name}" signs in with its own saved text, sent as it stands`,
        { category: "scheduler" }
      );
    }
    return assembleScheduledPrompt(task, executionId, once);
  }

  /**
   * True when the task's previous run was stopped by the same gate, so logging
   * this one would only repeat that line. A deferred run meets its gate on
   * every tick, and the repeats filled the "scheduler" category's rate limit,
   * which then hid real failures (#4067).
   */
  private repeatsGate(
    execution: Pick<TaskExecution, "id" | "taskId">,
    messagePrefix: string
  ): boolean {
    const previous = this.store
      .getExecutionHistory(execution.taskId, 2)
      .find(row => row.id !== execution.id);
    return previous?.errorMessage?.startsWith(messagePrefix) === true;
  }

  /**
   * The cap-pressure gate (#2703). Returns a skipped result when the LOCAL
   * node is under pressure and `machineId` is this node's machine, else null.
   * Fails open: an unavailable reading, another machine, or an unknown local
   * machine id all spawn normally — the daemon's hard cap still protects the
   * node. Consecutive cap-pressure skips of one task coalesce into one row
   * (R7): the episode's first row keeps its `created_at`; only its
   * `completed_at` and message are refreshed, so #4033's re-arm (latest row
   * `skipped`) and creation-run readers (`MIN(created_at)`) are unaffected.
   */
  private async deferUnderCapPressure(
    task: ScheduledTask,
    machineId: string,
    pressure: PressureReader | undefined,
    /** Live runs: past the concurrency gate each is another job's, at rest (#8288). */
    restingIds: Set<string | null>,
    now: number
  ): Promise<ExecutionResult | null> {
    const readNow =
      this.capPressure.readPressure ??
      (() => readCapPressure(defaultPressureDeps()));
    let reading: PressureReading;
    try {
      reading = await (pressure ?? readNow)();
      // Beside one at rest: the tick's count can be from before that run's start.
      const again = restingIds.size > 0 ? await readNow() : reading;
      if (again.available) reading = again;
    } catch {
      return null; // fail open
    }
    if (!isPressureOnMachine(reading, machineId) || !reading.available) {
      return null;
    }
    // A run at rest here fills no place kept for people; the last one stays free.
    const { effectiveCount: open, maxConcurrent, floor } = reading;
    const resting = [...restingIds].filter(
      id => this.syncEngine.getSession(id!)?.metadata?.machineId === machineId
    ).length;
    if (open - resting < floor && open + 1 < maxConcurrent) return null;

    const errorMessage = `${CAP_PRESSURE_SKIP_PREFIX} (${reading.effectiveCount}/${reading.maxConcurrent} live, floor ${reading.floor}) — yielding the slot to interactive work`;
    const latest = this.store.getExecutionHistory(task.id, 1)[0];
    let execution: TaskExecution;
    if (latest && isCapPressureSkip(latest)) {
      // Coalesced into the episode's row, and not logged again (#4067).
      execution = latest;
      this.store.updateExecution(execution.id, {
        completedAt: Date.now(),
        errorMessage,
      });
    } else {
      execution = this.store.createExecution(task.id, now);
      this.store.updateExecution(execution.id, {
        status: "skipped",
        completedAt: Date.now(),
        errorMessage,
      });
      this.errorLogger?.warn(
        `Deferred task "${task.name}" — cap pressure (${reading.effectiveCount}/${reading.maxConcurrent} live, floor ${reading.floor}); yielding to interactive work`,
        { category: "scheduler" }
      );
    }
    return {
      success: false,
      execution: { ...execution, status: "skipped", errorMessage },
      error: "Cap pressure — deferred",
      skipReason: "cap-pressure",
    };
  }

  /**
   * The daemon refused the spawn for low memory (#6156): record the run as
   * skipped, so SchedulerService re-arms a one-shot (#4033) instead of the
   * failure path leaving it enabled with no next run.
   */
  private deferForMemory(
    task: ScheduledTask,
    execution: TaskExecution,
    reason: string
  ): ExecutionResult {
    const errorMessage = `${MEMORY_SKIP_PREFIX}: ${reason}`;
    // Like the other skips, one row per tick; but only the episode's first is a
    // warning, so a long low-memory spell cannot crowd other scheduler warnings out
    // of the category's rate limit.
    const continuing = this.repeatsGate(execution, MEMORY_SKIP_PREFIX);
    this.store.updateExecution(execution.id, {
      status: "skipped",
      completedAt: Date.now(),
      errorMessage,
    });
    const log = `Deferred task "${task.name}" — ${errorMessage}`;
    const meta = { category: "scheduler", namespace: task.namespace };
    if (continuing) this.errorLogger?.info(log, meta);
    else this.errorLogger?.warn(log, meta);
    return {
      success: false,
      execution: { ...execution, status: "skipped", errorMessage },
      error: "Low memory — deferred",
      skipReason: "memory",
    };
  }

  /**
   * Check Pi CPU temperature. Returns { blocked, tempC }.
   * Non-blocking — if vcgencmd isn't available, allows execution.
   */
  private async checkThermal(): Promise<{
    blocked: boolean;
    tempC: number | null;
  }> {
    try {
      const { stdout } = await execAsync("vcgencmd measure_temp");
      const match = stdout.match(/temp=([\d.]+)/);
      if (!match) return { blocked: false, tempC: null };

      const tempC = parseFloat(match[1]);
      return {
        blocked: tempC > THERMAL_THRESHOLD_C,
        tempC,
      };
    } catch {
      // vcgencmd not available (not a Pi, or restricted)
      return { blocked: false, tempC: null };
    }
  }

  /**
   * Push "Scheduled task failed" when the task's notifyOn asks for failures.
   * Public for the runs SchedulerService gives up on outside execute() (#4067).
   */
  async notifyFailure(task: ScheduledTask, message: string): Promise<void> {
    if (task.notifyOn === "error" || task.notifyOn === "both") {
      await this.notify(task, "failed", null, message);
    }
  }

  /** Send a push notification about task execution */
  private async notify(
    task: ScheduledTask,
    status: "delivered" | "failed",
    sessionId: string | null,
    errorMessage?: string
  ): Promise<void> {
    try {
      const title =
        status === "delivered"
          ? `Scheduled task delivered: ${task.name}`
          : `Scheduled task failed: ${task.name}`;

      const body =
        status === "delivered"
          ? `Task "${task.name}" prompt delivered to session.`
          : `Task "${task.name}" failed: ${errorMessage ?? "Unknown error"}`;

      if (sessionId) {
        // #4921: a session-targeted task push is titled by its session, with
        // the status word leading the body, and opens the session.
        const session = this.syncEngine.getSession(sessionId);
        await this.pushService.sendToNamespace(
          task.namespace,
          buildSessionPushPayload({
            kind: "scheduled-task",
            type: "scheduled-task",
            sessionId,
            sessionTitle: session ? getSessionName(session) : null,
            sessionEmoji: session?.emoji,
            body: `${status === "delivered" ? "Delivered" : "Failed"}: ${body}`,
          })
        );
      } else {
        await this.pushService.sendToNamespace(task.namespace, {
          title,
          body,
          tag: `scheduler-${task.id}`,
          data: { type: "scheduled-task", url: "/" },
        });
      }
    } catch (error) {
      this.errorLogger?.error(
        `Failed to send notification for task "${task.name}"`,
        {
          category: "scheduler",
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
        }
      );
    }
  }
}
