// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Scheduler Service — Core Lifecycle
 *
 * Orchestrates the scheduled task execution engine:
 *   start → tick loop → evaluate due tasks → execute via TaskExecutor →
 *   update next execution → handle errors/backoff → repeat
 *
 * Uses setTimeout-based timer (not setInterval) for drift-free scheduling
 * and to prevent overlapping ticks. This pattern is validated by both the
 * HeartbeatService in this codebase and Open Claw's production scheduler.
 *
 * croner is used ONLY as a "next run" calculator — no croner callbacks.
 */

import type {
  ScheduleChangeKind,
  SyncEngine,
  SyncEvent,
} from "../../../sync/syncEngine";
import type { PushService } from "../../../push/pushService";
import type { NotificationHub } from "../../../notifications/notificationHub";
import type { SystemEventQueue } from "../../../heartbeat/systemEvents";
import type { SchedulerStore } from "../store/schedulerStore";
import type { RpcRegistry } from "../../../socket/rpcRegistry";
import type { ErrorLogger } from "../../../logging/errorLogger";
import { configuration } from "../../../configuration";
import {
  isCapPressureSkip,
  TaskExecutor,
  type ExecutionResult,
} from "./taskExecutor";
import { SessionReaper, type CompleteExecutionResult } from "./reaper";
import {
  createTickPressureReader,
  defaultPressureDeps,
  type PressureDeps,
} from "./capPressure";
import { migrateHeartbeatConfig } from "./heartbeatIntegration";
import { BrokenTasks, isRunMade } from "./brokenTasks";
import { LimitWarnings, type Armed } from "./limitWarnings";
import { RetryQueue } from "./retryQueue";
import { isLastMinute, planOrRefuse, refuseFaults } from "./temporalFilter";
import type {
  CreateScheduledTask,
  ScheduledTask,
  TaskExecution,
  UpdateScheduledTask,
} from "./types";
import {
  MISSED_TASK_GRACE_MS,
  ONESHOT_DEFER_WINDOW_MS,
  REAPER_TICK_INTERVAL,
  SCHEDULER_BOOT_LIVENESS_GRACE_MS,
  STUCK_RUN_TIMEOUT_MS,
  TICK_INTERVAL_MS,
} from "./types";
import {
  SupervisedLoop,
  type JobRegistry,
  type TickOutcome,
} from "@hapi/protocol";

/** #3172: what a user-initiated schedule delete does with its spawned sessions. */
export type ScheduleChildDisposition = "cascade" | "orphan";

export type DeleteTaskChildrenResult = {
  disposition: ScheduleChildDisposition;
  /** Children deleted (cascade) or dissolved to top-level (orphan). */
  affected: string[];
  /** Children the disposition could not apply to (cascade failures are dissolved). */
  failed: Array<{ sessionId: string; error: string }>;
};

const LAUNCH_TASK_TIMEOUT_MS = 60_000;
/**
 * How soon after createdAt a task's first execution must be written to count
 * as its run_once_at_creation attempt (#4033): fireOnCreation fires at once or
 * within LAUNCH_TASK_TIMEOUT_MS, plus one tick of slack.
 */
const CREATION_RUN_ATTEMPT_WINDOW_MS =
  LAUNCH_TASK_TIMEOUT_MS + TICK_INTERVAL_MS;
/**
 * Consecutive pressured reaper passes required before the idle pass uses the
 * shorter pressure threshold (#2703 R8 hysteresis): 2 passes ≈ 60 s, so one
 * transient spike never shortens anyone's idle budget.
 */
const CAP_PRESSURE_REAP_MIN_STREAK = 2;

export class SchedulerService {
  private readonly store: SchedulerStore;
  private readonly syncEngine: SyncEngine;
  private readonly rpcRegistry: RpcRegistry | null;
  private readonly executor: TaskExecutor;
  private readonly loop: SupervisedLoop;
  private readonly reaper: SessionReaper;
  private unsubscribeSyncEvents: (() => void) | null = null;
  private running = false;
  private tickCount = 0;
  /** Consecutive reaper passes that read the local node under pressure (#2703). */
  private pressureStreak = 0;
  /** Source of each tick's pressure reading; swapped by tests (#2703). */
  private pressureDepsFactory: () => PressureDeps = defaultPressureDeps;
  /** When start() ran; anchors SCHEDULER_BOOT_LIVENESS_GRACE_MS (#4111). */
  private startedAtMs = 0;
  /**
   * Stuck executions startup recovery left for the reapers (#4111): settled
   * once, after the boot grace, if their session never came back.
   */
  private readonly deferredRecovery = new Set<string>();
  /**
   * Task id → anchor of the deferred one-shot run whose re-arm was logged, so
   * a deferral logs once instead of on every tick (#4067).
   */
  private readonly loggedRearms = new Map<string, number>();
  private readonly limits: LimitWarnings;
  /** One-time runs the database failed on; every tick tries them again (#4067). */
  private readonly retries = new RetryQueue();
  /** The guard around every step of a task (#7487). */
  private readonly broken: BrokenTasks;

  constructor(
    store: SchedulerStore,
    syncEngine: SyncEngine,
    pushService: PushService,
    notificationHub?: NotificationHub,
    systemEventQueue?: SystemEventQueue,
    private readonly errorLogger?: ErrorLogger | null,
    rpcRegistry?: RpcRegistry | null,
    jobOpts?: { node?: string; jobRegistry?: JobRegistry | null }
  ) {
    this.store = store;
    this.syncEngine = syncEngine;
    this.rpcRegistry = rpcRegistry ?? null;
    this.limits = new LimitWarnings(errorLogger);
    this.executor = new TaskExecutor(
      syncEngine,
      store,
      pushService,
      notificationHub,
      systemEventQueue,
      errorLogger
    );
    this.broken = new BrokenTasks({
      store,
      errorLogger,
      planNext: (task, armed) => this.planNext(task, armed),
      consumeOneShot: task => this.consumeOneShot(task),
      dropOneShot: (task, anchor, message, now, tell) =>
        this.dropOneShot(task, anchor, message, now, tell),
      notifyFailure: (task, message) =>
        this.executor.notifyFailure(task, message),
      emitExecuted: task => this.emitScheduleChanged(task, "executed"),
      isNotOwed: task => {
        try {
          return this.scheduledRunMade(task);
        } catch {
          return false; // a plan that throws rules nothing out
        }
      },
      mayBegin: (task, now) => this.limits.mayBegin(task, now),
      waitsForStart: task => this.waitsForStart(task),
    });
    // #2701: the reap action stays the terminal archive (#1603 reap window B).
    this.reaper = new SessionReaper({
      store,
      getSession: id => syncEngine.getSession(id),
      archiveSession: id =>
        syncEngine.archiveSession(id, { reapRemoteWindow: true }),
      emitScheduleChanged: (task, changeKind) =>
        this.emitScheduleChanged(task, changeKind),
      errorLogger,
    });
    // #1963: supervised-loop wrapper owns tick scheduling (finally-reschedule
    // + stall watchdog + job-registry registration). tick() remains the work.
    this.loop = new SupervisedLoop({
      name: "scheduler",
      node: jobOpts?.node ?? "standalone",
      intervalMs: TICK_INTERVAL_MS,
      immediate: false, // first tick after one interval (preserves prior cadence)
      registry: jobOpts?.jobRegistry ?? undefined,
      tick: () => this.runSchedulerTick(),
    });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    console.log(
      `[Scheduler] Starting with ${TICK_INTERVAL_MS / 1000}s tick interval`
    );

    // Auto-migrate heartbeat config from settings.json to DB
    await this.migrateHeartbeatIfNeeded();

    // Recover stuck executions from previous run
    this.startedAtMs = Date.now();
    await this.runBootPhase("stuck-execution recovery", () =>
      this.recoverStuckExecutions()
    );

    // Catch up missed one-shot tasks
    await this.runBootPhase("catch-up", () => this.catchUpMissedTasks());

    // Calculate next execution times for all enabled tasks
    await this.runBootPhase("next-run recalculation", () =>
      this.recalculateAllNextExecutions()
    );

    // THE persistent scheduler subscription (#2701, epic #2698). Reaper layers
    // that react to session state changes attach here — #2702's idle tracker
    // included — never to the self-unsubscribing fireOnCreation subscription.
    this.unsubscribeSyncEvents = this.syncEngine.subscribe(event =>
      this.onSyncEvent(event)
    );

    // Start the supervised tick loop (#1963).
    this.loop.start();
  }

  /**
   * A throw out of start() would skip loop.start() and leave the scheduler dead
   * for the life of the process, so each boot phase is logged and passed over
   * instead (#4067). The two per-task phases also guard each task (#7487).
   */
  private async runBootPhase(
    phase: string,
    run: () => void | Promise<void>
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logBootFailure(phase, error);
    }
  }

  private logBootFailure(phase: string, error: unknown, taskId?: string): void {
    if (this.errorLogger) {
      this.errorLogger.error(`[Scheduler] Startup ${phase} failed`, {
        category: "scheduler-catchup",
        stack: error instanceof Error ? error.stack : null,
        context: { taskId },
      });
    } else {
      console.error(`[Scheduler] Startup ${phase} failed:`, error);
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.loop.stop();
    this.unsubscribeSyncEvents?.();
    this.unsubscribeSyncEvents = null;
    this.deferredRecovery.clear();
    console.log("[Scheduler] Stopped");
  }

  /**
   * Dispatch for the persistent subscription: feeds the #2701 completion fast
   * path and the #2702 idle tracker. Session state is resolved by the
   * consumer via `getSession`, never read off the (partial) event data.
   * Must never throw into the event publisher.
   */
  private onSyncEvent(event: SyncEvent): void {
    if (event.type !== "session-updated" && event.type !== "session-removed") {
      return;
    }
    const sessionId = event.sessionId;
    if (!sessionId) return;
    void this.reaper.onSessionEvent(sessionId);
  }

  // ── Run-once-at-creation ──────────────────────────────────────────

  /**
   * Fire a task immediately after creation. Waits for the daemon's
   * spawn-happy-session RPC handler if it hasn't registered yet
   * (race between scheduler service and daemon startup).
   */
  private fireOnCreation(task: ScheduledTask): void {
    // Daemon already connected — fire immediately
    if (this.rpcRegistry?.hasAnyHandlerMatching(":spawn-happy-session")) {
      console.log(
        `[Scheduler] Daemon available — firing run_once_at_creation task "${task.name}" immediately`
      );
      this.fireCreationRun(task);
      return;
    }

    // Wait for daemon to connect
    console.log(
      `[Scheduler] Deferring run_once_at_creation task "${task.name}" until daemon connects`
    );

    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      unsub?.();
      void this.dropUnstartedCreationRun(task);
    }, LAUNCH_TASK_TIMEOUT_MS);

    unsub = this.syncEngine.subscribe((event: SyncEvent) => {
      if (event.type !== "machine-updated") return;
      if (!this.rpcRegistry?.hasAnyHandlerMatching(":spawn-happy-session")) {
        return;
      }
      clearTimeout(timer);
      unsub?.();
      console.log(
        `[Scheduler] Daemon connected — firing run_once_at_creation task "${task.name}"`
      );
      this.fireCreationRun(task);
    });
  }

  /**
   * Start a creation run without awaiting it. The task is re-read first: a
   * deferred run holds a snapshot up to LAUNCH_TASK_TIMEOUT_MS old, and a task
   * deleted or disabled since then must not run. No failure may escape: the
   * server has no `unhandledRejection` handler and Bun exits on one (#4067).
   */
  private fireCreationRun(task: ScheduledTask): void {
    const run = async (): Promise<void> => {
      const fresh = this.store.getTask(task.id, task.namespace);
      if (fresh?.enabled) await this.executeAndRecord(fresh);
    };
    run().catch(error => {
      try {
        this.logCreationRunFailure(task, error);
      } catch {
        /* never rethrow out of a rejection handler */
      }
    });
  }

  /**
   * Record a creation run no daemon came for (#4067). Nothing was lost when the
   * task was deleted or disabled meanwhile, or when an execution that is not a
   * skip shows it ran another way ("Run now").
   */
  private dropUnstartedCreationRun(task: ScheduledTask): Promise<void> {
    const drop = (): void => {
      const fresh = this.store.getTask(task.id, task.namespace);
      if (!fresh?.enabled) return;
      if (this.store.getCreationRunState(task.id).nonSkipped > 0) return;
      this.dropOneShot(
        fresh,
        fresh.createdAt,
        `Dropped: no daemon connected within ${LAUNCH_TASK_TIMEOUT_MS / 1000}s, so the run at creation did not start`,
        Date.now()
      );
      // Without that run nobody has heard yet when it has no other one.
      if (fresh.scheduleType !== "at") this.planNext(fresh, "kept");
    };
    return this.retries.attempt(`creation:${task.id}`, drop, error =>
      this.logCreationRunFailure(task, error)
    );
  }

  private logCreationRunFailure(task: ScheduledTask, error: unknown): void {
    if (this.errorLogger) {
      this.errorLogger.error("[Scheduler] creation run failed", {
        category: "scheduler-creation-run",
        stack: error instanceof Error ? error.stack : null,
        context: { taskId: task.id, namespace: task.namespace },
      });
    } else {
      console.error("[Scheduler] creation run failed:", error);
    }
  }

  /**
   * #2700: notify browsers (and federation peers) that a task was created,
   * deleted, or executed, so the web's schedules + sessions queries refetch live
   * and an orphaned scheduler-spawned session re-homes into the main list.
   * Fail-soft: a notification failure must never break scheduling itself.
   */
  private emitScheduleChanged(
    task: Pick<ScheduledTask, "id" | "namespace">,
    changeKind: ScheduleChangeKind
  ): void {
    try {
      this.syncEngine.emitScheduleChanged({
        namespace: task.namespace,
        scheduleId: task.id,
        changeKind,
      });
    } catch (error) {
      // Logged to error_logs (not just the console): a persistently failing emit
      // would otherwise stop live refreshes invisibly — the very symptom #2700 fixes.
      if (this.errorLogger) {
        this.errorLogger.error("[Scheduler] schedule-changed emit failed", {
          category: "scheduler-emit",
          stack: error instanceof Error ? error.stack : null,
          context: { scheduleId: task.id, changeKind },
        });
      } else {
        console.error("[Scheduler] schedule-changed emit failed:", error);
      }
    }
  }

  private async executeAndRecord(task: ScheduledTask): Promise<void> {
    // Its first regular run is ahead, or was due while this one started.
    let armed: Armed = "kept";
    try {
      const result = await this.executor.execute(task);
      this.emitScheduleChanged(task, "executed");
      if (result.success) {
        this.store.updateLastExecuted(task.id, result.execution.createdAt);
        if (task.eventCountLimit !== null) {
          this.store.updateEventCount(task.id, task.eventCountCurrent + 1);
        }
      }
      // #4033: a skipped creation run is re-armed (or dropped) instead of being
      // recomputed away by updateNextExecution.
      if (!result.success && result.execution.status === "skipped") {
        const skipped = this.store.getTask(task.id, task.namespace);
        if (!skipped) return;
        const outcome = this.handleSkippedRun(skipped, result, Date.now());
        if (this.isSkipResolved(outcome, skipped)) return;
        if (outcome === "dropped") armed = "refused";
      }
    } catch (error) {
      // #4067: a failed write must not cost the task its next run.
      this.logCreationRunFailure(task, error);
      if (task.scheduleType !== "at") {
        // Made at the next tick after a lock, else told as a failed run (#7487).
        this.broken.failStep(
          { ...task, nextExecutionAt: task.createdAt },
          error
        );
      }
    }
    this.planNext(task, armed);
  }

  // ── Tick loop ──────────────────────────────────────────────────────

  /**
   * One supervised tick: run tick(), log any error (preserving the prior
   * "[Scheduler] Tick error" log), then rethrow so the SupervisedLoop records
   * lastError + re-arms. Overlap is prevented structurally by the loop
   * (reschedule-after-completion), so the old tickInProgress guard is gone.
   * A task's own error never comes this far (#7487); a database that refuses
   * the guard's writes for longer than a short lock is reported as a degraded
   * run, so System Jobs shows it.
   */
  private async runSchedulerTick(): Promise<void | TickOutcome> {
    if (!this.running) return;
    try {
      await this.tick();
      // A task's error stays in the guard; the disk's is everybody's.
      const degraded = this.broken.storeProblem();
      if (degraded !== null) return { degraded };
    } catch (error) {
      if (this.errorLogger) {
        this.errorLogger.error("[Scheduler] Tick error", {
          category: "scheduler-tick",
          stack: error instanceof Error ? error.stack : null,
          context: { tickCount: this.tickCount },
        });
      } else {
        console.error("[Scheduler] Tick error:", error);
      }
      throw error;
    }
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    this.tickCount++;
    await this.retries.retryAll();
    // #2703: ONE lazily-read cap-pressure reading shared by the whole tick —
    // at most one /effective-count POST, and every decision sees the same view.
    const pressure = createTickPressureReader(this.pressureDepsFactory());

    // ── Periodic session reaper ──────────────────────────────────────
    if (this.tickCount % REAPER_TICK_INTERVAL === 0) {
      // #7487: each in its own guard, so one that throws costs the others nothing.
      await this.broken.runPass("deferred recovery", () =>
        this.settleDeferredRecovery(now)
      ); // #4111: once, after the boot grace
      await this.broken.runPass("stale sessions", () =>
        this.reapStaleSessions(now)
      );
      await this.broken.runPass("completed runs", () =>
        this.reaper.reapCompleted(now)
      ); // #2701: cooperative completion
      const reading = await this.broken.runPass("cap pressure", pressure);
      this.pressureStreak =
        reading?.available && reading.underPressure
          ? this.pressureStreak + 1
          : 0;
      // #2702: continuous-idle backstop; #2703: shorter threshold once
      // pressure has held for CAP_PRESSURE_REAP_MIN_STREAK passes.
      await this.broken.runPass("idle sessions", () =>
        this.reaper.reapIdle(now, {
          pressure: reading,
          accelerate: this.pressureStreak >= CAP_PRESSURE_REAP_MIN_STREAK,
        })
      );
      await this.broken.runPass("spent one-time tasks", () =>
        this.reaper.sweepConsumedOneShots(now)
      ); // #2701: deferred one-shot delete
    }

    // #7487: tasks that wait after an error are left out until their time.
    await this.broken.settleHeldTasks(now);
    const dueTasks = this.store
      .getDueTasks(now)
      .filter(t => !this.broken.waits(t, now) && !this.owesCatchUp(t.id));

    if (dueTasks.length === 0) return;

    // ── Missed schedule detection ─────────────────────────────────────
    // For recurring tasks overdue by more than 1.5x their interval,
    // log missed executions as "skipped" and recalculate from now.
    const missedTaskIds: string[] = [];
    await this.broken.forEachTask(
      dueTasks,
      task => {
        if (task.scheduleType === "at") return; // One-shots don't "miss"
        if (this.broken.holds(task.id)) return; // Its run is owed: made below
        if (!task.nextExecutionAt || !task.intervalMs) return;

        const overdueMs = now - task.nextExecutionAt;
        if (overdueMs > task.intervalMs * 1.5) {
          missedTaskIds.push(task.id); // first: an error below makes no late run
          const missedCount = Math.min(
            Math.floor(overdueMs / task.intervalMs),
            100 // Cap to prevent flood
          );
          // #2703: under sustained cap pressure an `every` task reaches this
          // branch because its runs were deferred, not because the server was
          // down — say so.
          const missedCause = isCapPressureSkip(
            this.store.getExecutionHistory(task.id, 1)[0]
          )
            ? "deferred under cap pressure"
            : "server was offline";

          for (let i = 0; i < missedCount; i++) {
            const missedTime = task.nextExecutionAt + i * task.intervalMs;
            const exec = this.store.createExecution(task.id, missedTime);
            this.store.updateExecution(exec.id, {
              status: "skipped",
              completedAt: now,
              errorMessage: `Missed execution — ${missedCause} (${missedCount} total missed)`,
            });
          }

          console.log(
            `[Scheduler] Task "${task.name}" missed ${missedCount} execution(s) — logged as skipped`
          );

          // Advance lastExecutedAt to now so calculateBaseCandidate computes
          // next = now + intervalMs (in the future), then re-fetch fresh task.
          // Counted from a time its limits exclude, it could never run (#7488).
          if (this.limits.mayBegin(task, now)) {
            this.store.updateLastExecuted(task.id, now);
          }
          this.planNext(task, "refused");
        }
      },
      "plan"
    );

    // Filter out missed tasks (they've been rescheduled)
    const activeDueTasks = dueTasks.filter(
      t => !missedTaskIds.includes(t.id) && !this.broken.waits(t, now)
    );

    if (activeDueTasks.length === 0) return;

    await this.broken.forEachTask(activeDueTasks, async task => {
      // Asked again: "Run now" can have come while an earlier task started.
      if (!this.running || this.broken.waits(task, Date.now())) return;
      // Its limits are asked at the time of this tick, and its pace counts from
      // there: a slow start before it does not carry it out of its hours.
      if (this.broken.refuses(task, now)) return;

      const result = await this.broken.startByClock(task, () =>
        this.executor.execute(task, { pressure })
      );
      // #2700: one emit per execution, placed BEFORE the result handling below.
      // A consumed one-shot is only disabled in this iteration (#2701); its
      // `deleteAfterRun` delete happens later in SessionReaper.sweepConsumedOneShots
      // once its session is reaped, and that sweep emits its own "deleted".
      this.emitScheduleChanged(task, "executed");

      // Update task state based on result
      if (result.success) {
        this.loggedRearms.delete(task.id);
        const begunAt = Math.max(now, result.execution.createdAt);
        this.broken.settleRun(task, now, begunAt);
        return;
      }
      // Increment consecutive errors (skipped executions don't count)
      if (result.execution.status !== "skipped") {
        this.broken.settleFailedRun(task, now);
        return;
      }

      // #4033: a skipped one-shot run must not reach the null-recompute
      // below — that would leave it enabled with next_execution_at = NULL.
      const fresh = this.store.getTask(task.id, task.namespace);
      if (!fresh) return;
      const outcome = this.handleSkippedRun(fresh, result, Date.now());
      this.broken.forget(task.id);
      if (this.isSkipResolved(outcome, fresh)) return;
      this.planNext(task, outcome === "dropped" ? "refused" : "found");
    });
  }

  /**
   * Retire a one-shot whose run just spawned its session: disable it and
   * clear its next execution. A `deleteAfterRun` one-shot is NOT deleted here
   * — deleting it now would CASCADE its execution row away while the session
   * is still running, blinding the completion endpoint and every reaper pass
   * (#2701, review finding 2701-1). `SessionReaper.sweepConsumedOneShots`
   * deletes it once none of its executions holds a session. The guard's hold
   * ends with the caller, after the commit: until then the run is not booked.
   */
  private consumeOneShot(task: ScheduledTask): void {
    this.store.updateTask(task.id, { enabled: false }, task.namespace);
    this.store.updateNextExecution(task.id, null);
    this.store.clearBroken(task.id);
    if (task.deleteAfterRun && !this.store.wasRunByHand(task.id)) {
      console.log(
        `[Scheduler] Consumed one-shot task "${task.name}" — deletion deferred until its session is reaped`
      );
    }
  }

  /**
   * consumeOneShot for a run made outside the run loop, at the time of its row:
   * a write that fails is made up for later, and the run is not made again.
   * Read again, because it may have been moved while its session started.
   */
  private retireOneShot(given: ScheduledTask, result: ExecutionResult): void {
    const task = this.store.getTask(given.id, given.namespace);
    if (task?.scheduleType !== "at" || task.scheduledAt === null) return;
    if (task.scheduledAt > result.execution.createdAt) return;
    try {
      this.store.transaction(() => this.consumeOneShot(task));
      this.broken.forget(task.id);
    } catch (error) {
      const nextExecutionAt = result.execution.createdAt;
      this.broken.failStep({ ...task, nextExecutionAt }, error);
    }
  }

  // ── Next execution calculation ─────────────────────────────────────

  /** Plan a task, store its next run, and tell its owner when it has none. */
  private updateNextExecution(
    task: ScheduledTask,
    armed: Armed
  ): number | null {
    const next = this.limits.plan(task, armed);
    this.store.updateNextExecution(task.id, next);
    if (next === null && this.limits.standsStill(task, armed)) {
      this.broken.tellStill(task);
    }
    return next;
  }

  /** Read the task again, so its new last run counts, and plan the next one. */
  private planNext(task: ScheduledTask, armed: Armed): void {
    const fresh = this.store.getTask(task.id, task.namespace);
    if (fresh) this.updateNextExecution(fresh, armed);
  }

  // ── Skipped one-shot deferral (#4033) ──────────────────────────────

  /**
   * Anchor time of a pending one-shot run that deferral applies to, or null.
   * - an `at` task whose scheduledAt has arrived → scheduledAt
   * - a run_once_at_creation run that has never executed → createdAt, except
   *   for an `at` task whose scheduledAt is still ahead: that scheduled run
   *   subsumes the creation run, and re-arming it early would let the tick
   *   success branch retire the task before its real run. The creation run
   *   is pending only while its execution history is creation-time skips.
   */
  private pendingRunAnchor(task: ScheduledTask, now: number): number | null {
    if (task.scheduleType === "at") {
      if (task.scheduledAt !== null && task.scheduledAt <= now) {
        return task.scheduledAt;
      }
      return null;
    }
    if (task.runOnceAtCreation && task.lastExecutedAt === null) {
      // lastExecutedAt alone is not proof the creation run is pending: a task
      // created disabled, a failed creation run, or a daemon-wait timeout all
      // leave it null. Require the durable trace of a deferred creation run —
      // only skipped executions, the first written at creation time. A drop
      // row (status failed) retires it, so the drop is recorded once.
      const { firstExecutionAt, nonSkipped } = this.store.getCreationRunState(
        task.id
      );
      if (
        nonSkipped === 0 &&
        firstExecutionAt !== null &&
        firstExecutionAt - task.createdAt <= CREATION_RUN_ATTEMPT_WINDOW_MS
      ) {
        return task.createdAt;
      }
    }
    return null;
  }

  /**
   * True when the task's latest execution is a skip — i.e. a run is waiting
   * on a gate. Guards the restart re-arm against re-firing a one-shot that
   * already ran (catchUpMissedTasks does not set lastExecutedAt), also when a
   * later "Run now" was the one skipped (#4067).
   */
  private isDeferralPending(task: ScheduledTask): boolean {
    if (this.scheduledRunMade(task)) return false;
    return this.store.getExecutionHistory(task.id, 1)[0]?.status === "skipped";
  }

  /**
   * True when an `at` task's scheduled run is not owed, or no longer. A run is
   * owed only if the task's own limits still allow it, and a run made by hand
   * after its time is that run. An earlier run (its creation run) does not
   * count. A tick sets lastExecutedAt; catch-up and "Run now" leave only their
   * execution row, which counts once its session got the prompt: a run cut off
   * by a restart (`running`, or timed out with no session) was never made. The
   * history limit covers every row a defer window can write.
   */
  private scheduledRunMade(task: ScheduledTask): boolean {
    const due = task.scheduledAt;
    if (task.scheduleType !== "at" || due === null) return false;
    // Null: the limits rule it out. Later than now: its lifetime has not begun.
    const owedAt = this.limits.nextRun(task, due - 1);
    if (owedAt === null || owedAt > Date.now()) return true;
    if (task.lastExecutedAt !== null && task.lastExecutedAt >= due) return true;
    return this.store
      .getExecutionHistory(
        task.id,
        (2 * ONESHOT_DEFER_WINDOW_MS) / TICK_INTERVAL_MS
      )
      .some(e => e.createdAt >= due && isRunMade(e));
  }

  /**
   * Decide what happens to a skipped run. Shared by tick(), executeAndRecord()
   * and the startup recalc so every skip source (including #2703's
   * cap-pressure defer) gets one re-arm + one budget:
   * - "rearmed": next_execution_at = now + one tick
   * - "dropped": defer window exhausted — recorded as a `failed` execution
   *   ("Dropped: …"); an `at` task is disabled, never deleted, so the record
   *   survives the executions cascade delete
   * - "not-deferrable": the caller keeps its normal next-execution path
   *
   * A cap-pressure skip of an `every` / `cron` run is "not-deferrable" by
   * design (#2703): like the concurrency / overlap / thermal skips, the run is
   * yielded to the task's next occurrence rather than caught up in a burst
   * that would compete with the interactive work L4 protects.
   */
  private handleSkippedRun(
    task: ScheduledTask,
    result: ExecutionResult | null,
    now: number
  ): "rearmed" | "dropped" | "not-deferrable" {
    const anchor = this.pendingRunAnchor(task, now);
    if (anchor === null) return "not-deferrable";

    const reason = result?.skipReason ?? "unknown";
    const lifetimeOver = task.lifetimeEnd !== null && task.lifetimeEnd <= now;
    if (now < anchor + ONESHOT_DEFER_WINDOW_MS && !lifetimeOver) {
      this.store.updateNextExecution(task.id, now + TICK_INTERVAL_MS);
      if (this.loggedRearms.get(task.id) !== anchor) {
        this.loggedRearms.set(task.id, anchor);
        this.errorLogger?.info(
          `[Scheduler] Deferred one-shot run of "${task.name}" (${reason} gate) — re-armed for next tick`,
          { category: "scheduler" }
        );
      }
      return "rearmed";
    }

    const deferredMin = Math.round((now - anchor) / 60_000);
    const message = lifetimeOver
      ? `Dropped: one-shot run deferred ${deferredMin}min by ${reason} gate — task lifetime ended`
      : `Dropped: one-shot run deferred ${deferredMin}min by ${reason} gate — defer window (${ONESHOT_DEFER_WINDOW_MS / 60_000}min) exhausted`;
    this.dropOneShot(task, anchor, message, now);
    return "dropped";
  }

  /**
   * Give up on a one-time run (#4067): the one place that records a drop, warns
   * about it and tells the user. An `at` task is switched off with its scheduled
   * run. A dropped creation run leaves a scheduled run that is still ahead armed.
   * Until its row is written the run is not given up: a throw leaves it due.
   * `tell` is false when the user knows the reason from the first try (#7487).
   */
  private dropOneShot(
    task: ScheduledTask,
    anchor: number,
    message: string,
    nowMs: number,
    tell = true
  ): void {
    const switchOff =
      task.scheduleType === "at" &&
      (anchor === task.scheduledAt || task.nextExecutionAt === null);
    const row = this.broken.rowSince(task);
    const cutOff = row?.status === "running" && row.sessionId === null;
    this.store.recordDroppedRun(task, anchor, message, {
      nowMs,
      switchOff,
      openRun: cutOff ? row.id : undefined,
    });
    this.loggedRearms.delete(task.id);
    this.broken.forget(task.id);
    // Its own category: deferred tasks can use up the "scheduler" one's limit.
    this.errorLogger?.warn(`[Scheduler] Task "${task.name}": ${message}`, {
      category: "scheduler-drop",
    });
    if (tell) void this.executor.notifyFailure(task, message).catch(() => {});
  }

  /**
   * True when handleSkippedRun fully resolved the skip, so the caller must NOT
   * run its normal next-execution path: the run was re-armed, or a one-shot
   * was dropped and disabled. A dropped creation run of a recurring task is
   * not resolved — its regular schedule still needs computing.
   */
  private isSkipResolved(
    outcome: ReturnType<SchedulerService["handleSkippedRun"]>,
    task: ScheduledTask
  ): boolean {
    return (
      outcome === "rearmed" ||
      (outcome === "dropped" && task.scheduleType === "at")
    );
  }

  private recalculateAllNextExecutions(): void {
    const tasks = this.store.getEnabledTasks();
    let calculated = 0;

    for (const stored of tasks) {
      if (this.broken.holds(stored.id)) continue; // The catch-up put it on hold
      let task = stored;
      let armed: Armed = "found";
      let atCreation = false;
      try {
        if (this.owesCatchUp(stored.id)) {
          this.store.updateNextExecution(stored.id, null);
          continue;
        }
        atCreation =
          task.scheduleType !== "at" &&
          (this.pendingRunAnchor(task, Date.now()) !== null ||
            this.isCreationRunUntried(task));
        // #7487: a run whose session started, but was never stored, was made.
        const noted = this.store.transaction(() =>
          this.broken.noteUnstoredRun(stored, true)
        );
        if (noted !== null) {
          task = this.store.getTask(task.id, task.namespace) ?? task;
        }
        // #4033: keep a pending deferral armed across restarts — the recompute
        // below returns null for every past-due `at` task.
        const nowMs = Date.now();
        if (
          this.pendingRunAnchor(task, nowMs) !== null &&
          this.isDeferralPending(task)
        ) {
          const outcome = this.handleSkippedRun(task, null, nowMs);
          if (outcome === "rearmed") calculated++;
          if (this.isSkipResolved(outcome, task)) continue;
          if (outcome === "dropped") armed = "refused";
        }

        if (this.isCreationRunUntried(task)) {
          this.store.updateNextExecution(task.id, nowMs + TICK_INTERVAL_MS);
          calculated++;
          continue;
        }

        atCreation = false; // Made, or given up just now
        if (this.updateNextExecution(task, armed) !== null) {
          if (stored.nextExecutionAt === null) this.store.clearBroken(task.id);
          calculated++;
        }
      } catch (error) {
        if (this.owesCatchUp(task.id)) {
          this.logBootFailure("next-run recalculation", error, task.id);
        } else if (atCreation) {
          // No plan has this run: after a lock it is made, else it is told.
          const nextExecutionAt = task.createdAt;
          this.broken.failStep({ ...task, nextExecutionAt }, error);
        } else {
          this.broken.failStep(task, error, "plan");
        }
      }
    }

    if (calculated > 0) {
      console.log(
        `[Scheduler] Calculated next executions for ${calculated} tasks`
      );
    }
  }

  // ── Heartbeat migration ─────────────────────────────────────────────

  /**
   * Auto-migrate legacy heartbeat config from settings.json to a DB-backed
   * scheduled task. Idempotent: skips if a heartbeat task already exists
   * or if no legacy config is found.
   */
  private async migrateHeartbeatIfNeeded(): Promise<void> {
    try {
      const migrationInput = await migrateHeartbeatConfig(
        configuration.dataDir,
        "default"
      );
      if (!migrationInput) return;

      // Check if heartbeat DB task already exists
      const existingTasks = this.store.getEnabledTasks();
      const hasHeartbeatTask = existingTasks.some(t => t.heartbeatMode);
      if (hasHeartbeatTask) return;

      // Whole or not at all (#7487): the old heartbeat goes on without it.
      const task = this.store.transaction(() => {
        const created = this.store.createTask(migrationInput, "default");
        this.updateNextExecution({ ...created, jitterMaxMs: null }, "moved");
        return created;
      });
      console.log(
        `[Scheduler] Migrated heartbeat config to scheduled task: ${task.id}`
      );
    } catch (error) {
      if (this.errorLogger) {
        this.errorLogger.warn("[Scheduler] Heartbeat migration failed", {
          category: "scheduler-migration",
          stack: error instanceof Error ? error.stack : null,
          context: { migration: "heartbeat" },
        });
      } else {
        console.error("[Scheduler] Heartbeat migration failed:", error);
      }
      // Non-fatal — old HeartbeatService continues to work
    }
  }

  // ── Session reaper (periodic) ──────────────────────────────────────

  /**
   * Force-archive scheduled sessions that have outlived their runtime ceiling.
   * The ceiling is the task's explicit `maxRuntimeMs`, else
   * `SCHEDULED_SESSION_DEFAULT_MAX_RUNTIME_MS` (#2699); heartbeat tasks get only
   * an explicit ceiling, never the default (their session is reused across
   * runs). Runs periodically from tick() to prevent zombie session accumulation.
   */
  private async reapStaleSessions(nowMs: number): Promise<void> {
    const stale = this.store.getStaleScheduledExecutions(nowMs);
    if (stale.length === 0) return;

    for (const entry of stale) {
      try {
        const session = this.syncEngine.getSession(entry.sessionId);
        if (!session?.active) {
          // #4111: inactive ≠ gone until CLIs have had time to reconnect.
          if (nowMs - this.startedAtMs < SCHEDULER_BOOT_LIVENESS_GRACE_MS) {
            continue;
          }
          // Session already inactive — just mark the execution as timed out
          this.store.markExecutionReaped(entry.executionId, "inactive", nowMs, {
            status: "timed_out",
            errorMessage: `Session already inactive — marking execution timed out (maxRuntime: ${Math.round(entry.maxRuntimeMs / 60_000)}min)`,
          });
          continue;
        }

        // #1603: scheduler reaper is a TERMINAL archive — reap window B. The
        // reaper's shared archive step (#2703 R9) is that same
        // archiveSession(id, { reapRemoteWindow: true }) call.
        if (
          !(await this.reaper.archiveForReap(
            entry.sessionId,
            "stale",
            entry.taskName
          ))
        ) {
          // Archive failed — leave for next reap cycle instead of falsely marking timed_out
          continue;
        }

        this.store.markExecutionReaped(entry.executionId, "ceiling", nowMs, {
          status: "timed_out",
          errorMessage: `Reaped — session exceeded maxRuntime (${Math.round(entry.maxRuntimeMs / 60_000)}min, ran ${Math.round((nowMs - entry.startedAt) / 60_000)}min)`,
        });

        this.errorLogger?.info(
          `[Reaper] Archived stale session ${entry.sessionId} for task "${entry.taskName}" — ran ${Math.round((nowMs - entry.startedAt) / 60_000)}min (max: ${Math.round(entry.maxRuntimeMs / 60_000)}min)`,
          { category: "scheduler" }
        );
      } catch (error) {
        this.broken.warnRunFailed("Stale sessions", entry.executionId, error);
      }
    }

    console.log(
      `[Scheduler] Reaped ${stale.length} stale session(s) exceeding maxRuntime`
    );
  }

  // ── Startup recovery ───────────────────────────────────────────────

  /**
   * Settle executions a previous run left `running`/`delivered` (#4111).
   *
   * Heartbeat rows (one reused session, never reaped by default) and rows that
   * never got a session are timed out here, as before. Any other row may still
   * hold a live session — its CLI simply has not reconnected yet — so it is left
   * in the reap candidate set for the normal reapers, and only settled by
   * `settleDeferredRecovery` if its session is still gone after the boot grace.
   * Recovery never archives anything.
   */
  private recoverStuckExecutions(): void {
    const stuck = this.store.getStuckExecutions(STUCK_RUN_TIMEOUT_MS);
    if (stuck.length === 0) return;

    let recovered = 0;
    for (const execution of stuck) {
      try {
        const found = this.store.getExecutionWithTask(execution.id);
        if (found && !found.heartbeatMode && execution.sessionId) {
          this.deferredRecovery.add(execution.id);
          continue;
        }
        this.store.updateExecution(execution.id, {
          status: "timed_out",
          completedAt: Date.now(),
          errorMessage: `Recovered on startup — execution ran longer than ${STUCK_RUN_TIMEOUT_MS / 1000 / 60} minutes`,
        });
        recovered++;
      } catch (error) {
        this.broken.warnRunFailed("Startup recovery", execution.id, error);
      }
    }

    console.log(
      `[Scheduler] Recovered ${recovered} stuck execution(s); deferred ${this.deferredRecovery.size} live-candidate execution(s) to the reaper (#4111)`
    );
  }

  /**
   * One pass, after the boot grace (#4111): an execution recovery deferred
   * whose session never came back is settled `timed_out` / `inactive`. A live
   * one is left to the reapers. Never archives.
   */
  private settleDeferredRecovery(nowMs: number): void {
    if (this.deferredRecovery.size === 0) return;
    if (nowMs - this.startedAtMs < SCHEDULER_BOOT_LIVENESS_GRACE_MS) return;

    let settled = 0;
    for (const executionId of this.deferredRecovery) {
      try {
        const execution =
          this.store.getExecutionWithTask(executionId)?.execution;
        if (
          execution?.sessionId &&
          execution.reapedAt == null &&
          (execution.status === "running" ||
            execution.status === "delivered") &&
          !this.syncEngine.getSession(execution.sessionId)?.active &&
          this.store.markExecutionReaped(executionId, "inactive", nowMs, {
            status: "timed_out",
            errorMessage:
              "Recovered after startup — session did not reconnect within the boot grace",
            onlyFromStatuses: ["running", "delivered"],
          })
        ) {
          settled++;
        }
        // Handled: one that threw stays for the next pass (#7487).
        this.deferredRecovery.delete(executionId);
      } catch (error) {
        this.broken.warnRunFailed("Deferred recovery", executionId, error);
      }
    }

    if (settled > 0) {
      console.log(
        `[Scheduler] Settled ${settled} deferred execution(s) whose session did not reconnect (#4111)`
      );
    }
  }

  /**
   * True while the list of #4067 owes a missed one-time run. The list alone
   * makes that run: no due run, no plan and no hold of the guard (#7487).
   */
  private owesCatchUp(taskId: string): boolean {
    return this.retries.owes(`catch-up:${taskId}`);
  }

  /** A task the database fails on is tried again by every tick (#4067). */
  private catchUpMissedTasks(): Promise<void> {
    const catchUpAll = async (): Promise<void> => {
      for (const task of this.store.getEnabledTasks()) {
        if (task.scheduleType !== "at") continue;
        let triedAt = Infinity;
        const catchUp = async (): Promise<void> => {
          // A try that got as far as a session is not started a second time.
          const last = this.store.getExecutionHistory(task.id, 1)[0];
          if (last?.sessionId && last.createdAt >= triedAt) return;
          triedAt = Math.min(triedAt, Date.now());
          await this.catchUpMissedTask(task);
        };
        await this.retries.attempt(`catch-up:${task.id}`, catchUp, error =>
          this.logBootFailure("catch-up", error, task.id)
        );
      }
    };
    return this.retries.attempt("catch-up", catchUpAll, error =>
      this.logBootFailure("catch-up", error)
    );
  }

  private async catchUpMissedTask(stale: ScheduledTask): Promise<void> {
    const now = Date.now();
    const task = this.store.getTask(stale.id, stale.namespace);
    if (!task?.enabled || !task.scheduledAt || task.scheduledAt > now) return;
    if (task.scheduleType !== "at") return; // Changed since: the tick's (#7488)
    if (this.broken.waits(task, now)) {
      throw new Error("Its session is being started by hand"); // still owed
    }
    const due = { ...task, nextExecutionAt: task.scheduledAt };
    try {
      this.limits.nextRun(task, task.scheduledAt - 1);
    } catch (error) {
      // No plan can be made, now or at the next tick: the guard's, not the list's.
      this.broken.failStep(due, error, "plan");
      return;
    }
    if (this.scheduledRunMade(task)) return; // Already ran
    const isOver = task.scheduledAt < now - MISSED_TASK_GRACE_MS;
    if (isOver || isLastMinute(task)) {
      const missedMin = Math.round((now - task.scheduledAt) / 60_000);
      const why = isOver
        ? `past the ${MISSED_TASK_GRACE_MS / 60_000}min limit for a late start`
        : "and one of 23:59 is not started late";
      this.dropOneShot(
        task,
        task.scheduledAt,
        `Dropped: one-shot run was due ${missedMin}min ago, ${why}`,
        now
      );
      return;
    }
    // #4033: a deferred one-shot is re-armed by recalculateAllNextExecutions
    // and retried by tick() once the daemon is connected. Executing it here
    // (daemon not yet connected at boot) would write a "no machines" failure
    // row that hides the pending deferral.
    if (this.isDeferralPending(task)) {
      this.handleSkippedRun(task, null, now); // the list can come after the recalc
      return;
    }

    console.log(`[Scheduler] Catching up missed one-shot task "${task.name}"`);
    let result: ExecutionResult;
    try {
      result = await this.broken.startByClock(task, () =>
        this.executor.execute(task)
      );
    } catch (error) {
      // A run that may have its session is booked by the guard, never made again.
      if (!this.broken.mayHaveSession(due)) throw error;
      this.broken.failStep(due, error);
      return;
    }
    if (result.success) this.retireOneShot(task, result);
    else if (result.execution.status === "skipped") {
      const fresh = this.store.getTask(task.id, task.namespace);
      if (fresh) this.handleSkippedRun(fresh, result, Date.now());
    }
    this.emitScheduleChanged(task, "executed");
  }

  // ── CRUD operations (called by API routes) ─────────────────────────

  createTask(input: CreateScheduledTask, namespace: string): ScheduledTask {
    // Stored with its next run or not at all (#7487).
    const created = this.store.transaction(() => {
      const task = this.store.createTask(input, namespace);
      refuseFaults(task, null);

      // Set default for one-shot tasks
      if (task.scheduleType === "at" && !task.deleteAfterRun) {
        this.store.updateTask(task.id, { deleteAfterRun: true }, namespace);
      }

      // Its initial next execution, without a spread. The run at creation plans
      // it again, and tells then that it is the only one.
      const first = { ...task, jitterMaxMs: null };
      planOrRefuse(() => {
        if (task.runOnceAtCreation) {
          const next = this.limits.plan(first, "moved");
          this.store.updateNextExecution(task.id, next);
        } else this.updateNextExecution(first, "moved");
      });

      return this.store.getTask(task.id, namespace)!;
    });
    this.emitScheduleChanged(created, "created");

    // Fire immediately if runOnceAtCreation is enabled
    if (created.runOnceAtCreation && created.enabled) {
      this.fireOnCreation(created);
    }

    return created;
  }

  getTask(id: string, namespace: string): ScheduledTask | null {
    return this.store.getTask(id, namespace);
  }

  getAllTasks(namespace: string): ScheduledTask[] {
    return this.store.getAllTasks(namespace);
  }

  /**
   * Every enabled task ACROSS all namespaces. Added by #1274: core's
   * legacy-heartbeat hand-off used to reach `store.scheduler.getEnabledTasks()`
   * directly, and core no longer owns the store. Deliberately cross-namespace —
   * narrowing it to one namespace would change which installs disable the
   * legacy HeartbeatService.
   */
  getEnabledTasks(): ScheduledTask[] {
    return this.store.getEnabledTasks();
  }

  updateTask(
    id: string,
    input: UpdateScheduledTask,
    namespace: string
  ): ScheduledTask | null {
    // Only these plan the task anew; the others count from its next plan on.
    const plans =
      input.scheduleType !== undefined ||
      input.cronExpression !== undefined ||
      input.scheduledAt !== undefined ||
      input.intervalMs !== undefined ||
      input.timezone !== undefined ||
      input.enabled !== undefined ||
      input.operatingSchedule !== undefined ||
      input.exclusionSchedule !== undefined ||
      input.lifetimeStart !== undefined ||
      input.lifetimeEnd !== undefined ||
      input.eventCountLimit !== undefined;
    if (!plans) return this.store.updateTask(id, input, namespace);

    // The change and its next run are stored together or not at all (#7487).
    return this.changeTask(id, namespace, () =>
      this.store.updateTask(id, input, namespace)
    );
  }

  /** Change a task and plan it anew, both or neither (#7487). */
  private changeTask(
    id: string,
    namespace: string,
    change: () => ScheduledTask | null
  ): ScheduledTask | null {
    let endsHold = true;
    const changed = this.store.transaction(() => {
      const before = this.store.getTask(id, namespace);
      const started = this.broken.noteUnstoredRun(before);
      const task = change();
      if (!before || !task) return null;
      refuseFaults(task, before);

      const waits = this.waitsForStart(before) && this.waitsForStart(task);
      const isOwed = waits && this.isOwed(before);
      if (!task.enabled) {
        this.broken.noteWait(before, isOwed, this.owesCatchUp(id));
        this.store.updateNextExecution(id, null);
      } else if (started !== null && task.scheduleType === "at" && waits) {
        this.consumeOneShot(task);
      } else if (isOwed) {
        // A plan gives a run whose time is past no next one, and loses it.
        if (
          !before.enabled ||
          before.nextExecutionAt === null ||
          this.broken.holdsCreationRun(before)
        ) {
          const isOneTime = task.scheduleType === "at";
          this.store.updateNextExecution(
            id,
            isOneTime ? task.scheduledAt : Date.now()
          );
        }
        // One that may have started keeps its hold: it is dropped.
        endsHold = !this.broken.mayHaveStarted(before);
        if (endsHold) this.store.clearBroken(id);
      } else {
        // Switched off: its run at creation, or the job while a run started.
        const isGone =
          before.runOnceAtCreation &&
          !task.runOnceAtCreation &&
          this.waitsForStart(before);
        if (isGone || !before.enabled) this.store.updateNextExecution(id, null);
        const armed = isGone
          ? "refused"
          : this.limits.armedAfterSave(before, task);
        this.store.clearBroken(id);
        planOrRefuse(() =>
          this.planNext(task, started === null ? armed : "ran")
        );
      }
      return this.store.getTask(id, namespace);
    });
    if (changed && endsHold) this.broken.forget(id);
    return changed;
  }

  /**
   * A run at creation that left no row: its hub went down, or its database was
   * locked, before the first try (#7487). A failed or dropped one has its row.
   */
  private isCreationRunUntried(task: ScheduledTask): boolean {
    return (
      task.runOnceAtCreation &&
      task.scheduleType !== "at" &&
      task.lastExecutedAt === null &&
      Date.now() < task.createdAt + ONESHOT_DEFER_WINDOW_MS &&
      this.store.getCreationRunState(task.id).firstExecutionAt === null
    );
  }

  /** True for a one-time run whose time is past, or a run at creation. */
  private waitsForStart(task: ScheduledTask): boolean {
    if (this.pendingRunAnchor(task, Date.now()) !== null) return true;
    return this.broken.hasCreationRun(task) && this.isCreationRunUntried(task);
  }

  /** True when that run is still to be made: held, armed, or left waiting. */
  private isOwed(before: ScheduledTask): boolean {
    if (this.broken.holds(before.id)) return true;
    if (before.enabled) return before.nextExecutionAt !== null;
    return before.scheduleType === "at"
      ? this.broken.isWaitingOneShot(before)
      : Date.now() < before.createdAt + ONESHOT_DEFER_WINDOW_MS;
  }

  deleteTask(id: string, namespace: string): boolean {
    const deleted = this.store.deleteTask(id, namespace);
    if (deleted) {
      this.loggedRearms.delete(id);
      this.limits.forget(id);
      this.broken.forget(id);
      this.emitScheduleChanged({ id, namespace }, "deleted");
    }
    return deleted;
  }

  /**
   * #3172: USER-initiated schedule delete that also disposes of the sessions the
   * schedule spawned, per the caller's explicit choice (mirrors #2479/#2480's
   * managed-peer parent delete):
   *  - `orphan`  — dissolve: null each child's `metadata.scheduleId` so it
   *               survives as an independent top-level session (never a ghost
   *               pointing at a deleted schedule).
   *  - `cascade` — archive (terminal, reaps window B) then delete each child.
   *               Archive-first is mandatory: `deleteSession` refuses any
   *               active, non-orphaned session, and scheduler children are
   *               usually active.
   * A child that fails to cascade is dissolved instead (fallback), so it stays
   * visible and removable by hand. Children are enumerated AFTER the store
   * delete: with the schedule gone no new tick can start a spawn for it.
   * Heartbeat schedules stamp no `scheduleId`, so they have zero children here
   * (expected no-op). The not-user-initiated `deleteAfterRun` self-deletes call
   * the store directly and are unaffected. Returns null when the schedule does
   * not exist.
   */
  async deleteTaskWithChildren(
    id: string,
    namespace: string,
    disposition: ScheduleChildDisposition
  ): Promise<DeleteTaskChildrenResult | null> {
    if (!this.deleteTask(id, namespace)) return null;

    const childIds = this.syncEngine
      .getSessionsByNamespace(namespace)
      .filter(
        s => s.metadata?.source === "scheduler" && s.metadata?.scheduleId === id
      )
      .map(s => s.id);

    const affected: string[] = [];
    const failed: DeleteTaskChildrenResult["failed"] = [];

    for (const sessionId of childIds) {
      try {
        if (disposition === "cascade") {
          if (this.syncEngine.getSession(sessionId)?.active) {
            await this.syncEngine.archiveSession(sessionId, {
              reapRemoteWindow: true,
            });
          }
          await this.syncEngine.deleteSession(sessionId);
        } else if (
          !(await this.syncEngine.clearSessionScheduleLink(sessionId))
        ) {
          throw new Error("Failed to dissolve schedule link");
        }
        affected.push(sessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed.push({ sessionId, error: message });
        this.errorLogger?.warn(
          `[Scheduler] Failed to ${disposition} session ${sessionId} of deleted schedule ${id}`,
          {
            category: "scheduler-delete",
            context: { scheduleId: id, sessionId, disposition, error: message },
          }
        );
        if (disposition === "cascade") {
          await this.syncEngine
            .clearSessionScheduleLink(sessionId)
            .catch(() => false);
        }
      }
    }

    return { disposition, affected, failed };
  }

  toggleTask(id: string, namespace: string): ScheduledTask | null {
    return this.changeTask(id, namespace, () =>
      this.store.toggleTask(id, namespace)
    );
  }

  async runNow(id: string, namespace: string): Promise<ExecutionResult> {
    const task = this.store.getTask(id, namespace);
    if (!task) {
      return {
        success: false,
        execution: {
          id: "",
          taskId: id,
          sessionId: null,
          scheduledFor: Date.now(),
          startedAt: null,
          completedAt: null,
          status: "failed",
          errorMessage: "Task not found",
          createdAt: Date.now(),
        },
        error: "Task not found",
      };
    }

    // #2703 R11: "Run now" is the operator's own interactive intent — it is
    // never deferred by the cap-pressure gate (the daemon hard cap still applies).
    const result = await this.broken.startByHand(task, () =>
      this.executor.execute(task, { bypassCapPressure: true })
    );
    // Started after its time, this was the one-time run (see scheduledRunMade).
    if (result.success) this.retireOneShot(task, result);
    this.emitScheduleChanged(task, "executed");
    return result;
  }

  /**
   * A scheduled session declares its own execution done (#2701). Delegates to
   * the reaper, which authorizes it and marks the row; the session is reaped
   * once it is safe to.
   */
  completeExecution(
    executionId: string,
    namespace: string,
    sessionTag: string | undefined
  ): CompleteExecutionResult {
    return this.reaper.completeExecution(executionId, namespace, sessionTag);
  }

  getExecutionHistory(
    taskId: string,
    limit?: number,
    offset?: number
  ): TaskExecution[] {
    return this.store.getExecutionHistory(taskId, limit, offset);
  }
}
