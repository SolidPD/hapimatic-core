// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The guard around every step of a scheduled task (#7487).
 *
 * One task that throws never keeps another from its run. Its own run is booked
 * as failed and it goes on at its next regular time; the reason is stored and
 * the user is told once. SchedulerService keeps the loops, the door and the
 * start, and hands each step to `forEachTask` or its error to `failStep`.
 */
import type { ErrorLogger } from "../../../logging/errorLogger";
import type { SchedulerStore } from "../store/schedulerStore";
import type { Armed } from "./limitWarnings";
import type { ExecutionResult } from "./taskExecutor";
import { SchedulePlanError } from "./temporalFilter";
import type { ScheduledTask, TaskExecution } from "./types";
import {
  BROKEN_TASK_RECHECK_MS,
  ONESHOT_DEFER_WINDOW_MS,
  TICK_INTERVAL_MS,
} from "./types";

/**
 * A task that waits after an error (#7487). In memory only, because a full disk
 * could not store it. It waits for a locked database, between the tries of a
 * one-time task, or because a run, a failure or a next run could not be stored.
 */
type HeldTask = {
  namespace: string;
  /** Left out of every tick before this time. */
  until: number;
  /** Since when a lock delays a run that is still owed; null when none is. */
  busySince: number | null;
  /** When the booking of the run first met a lock. */
  lockedSince: number | null;
  /** When the run that met the error was due: a save can have moved the task's. */
  due: number | null;
  /** When a one-time task is given up. */
  giveUpAt: number;
  /** The user knows this task's reason, or a stored one was there before. */
  told: boolean;
  /** The user knows that the database cannot be written, from any task. */
  storeTold: boolean;
  /** Why the database cannot be written, or null when it can. */
  store: string | null;
  /** Its next run could not be stored: plan it again, make no old one. */
  replan: boolean;
  /** The run was made and reported a failure; only its booking is missing. */
  failedRun: boolean;
  reason: string;
};

/**
 * What became of a task whose step threw. `settled`: the run was made, and is
 * now stored as it ended. `failed`: a failed run, and it goes on at its next regular
 * time. `stopped`: it cannot be planned. `retried`: a one-time task, due again
 * after the wait. `dropped`: a one-time task given up. `unstored`: nothing
 * could be recorded yet.
 */
type BrokenOutcome =
  | "settled"
  | "failed"
  | "stopped"
  | "retried"
  | "dropped"
  | "unstored";

/**
 * The step that threw: a `run`; a `plan` (the start of the hub, a missed run),
 * after which a recurring task makes no old run; or the booking of a `failed` run.
 */
type BrokenStep = "run" | "plan" | "failed";

/** On the row of a recurring run whose hub went down during its start. */
const STOPPED = "the server stopped while its session was being started";

/** Why a job stands still that nothing is wrong with (#7488). */
const NO_TIME = "no next run was found within its hours, days and dates";

/**
 * A run is made only when its prompt was delivered, never because a session id
 * stands in its row: the id is stored first, and the prompt can stay out.
 */
export function isRunMade(run: TaskExecution): boolean {
  return (
    run.status === "delivered" ||
    run.status === "completed" ||
    (run.status === "timed_out" && run.sessionId !== null)
  );
}

function sqliteCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_") ? code : "";
}

const isBusy = (error: unknown): boolean =>
  sqliteCode(error).startsWith("SQLITE_BUSY");

/** Why the database refused, in plain words; null for any other error. */
function storeProblem(error: unknown): string | null {
  const code = sqliteCode(error);
  if (!code) return null;
  if (code.startsWith("SQLITE_FULL")) return "the disk of this server is full";
  if (isBusy(error)) return "the server's database is locked";
  return "the server's database cannot be written";
}

/** Why a task's step threw, in plain words (#7487). */
function brokenReasonOf(error: unknown): string {
  if (error instanceof SchedulePlanError) return error.message;
  const known = storeProblem(error);
  if (known) return known;
  const message = error instanceof Error ? error.message : String(error);
  return `an unexpected error: ${message.slice(0, 200)}`;
}

/** The runs by hand of one task that are being started together (#7789). */
type RunsByHand = {
  starting: number;
  /** Those that have a session, may have one, or are still being started. */
  withSession: number;
  /** A run by hand was noted before the first of them. */
  notedBefore: boolean;
};

/** What the guard needs of the service. */
export type BrokenTasksDeps = {
  store: SchedulerStore;
  errorLogger?: ErrorLogger | null;
  /** `armed`: what became of the run that it was armed for. */
  planNext: (task: ScheduledTask, armed: Armed) => void;
  consumeOneShot: (task: ScheduledTask) => void;
  dropOneShot: (
    task: ScheduledTask,
    anchor: number,
    message: string,
    now: number,
    tell: boolean
  ) => void;
  notifyFailure: (task: ScheduledTask, message: string) => Promise<void>;
  emitExecuted: (task: ScheduledTask) => void;
  /** True when the limits of a one-time task rule its run out, or it was made. */
  isNotOwed: (task: ScheduledTask) => boolean;
  /** False when the limits of a task exclude this time. */
  mayBegin: (task: ScheduledTask, now: number) => boolean;
  /** True for a late one-time run, and for a run at creation. */
  waitsForStart: (task: ScheduledTask) => boolean;
};

export class BrokenTasks {
  /** Task id → its wait after an error. */
  private readonly held = new Map<string, HeldTask>();
  /** Clean-up pass → failures in a row. */
  private readonly passFailures = new Map<string, number>();
  /** Task id → sessions being started: their loop books that run. */
  private readonly inFlight = new Map<string, number>();
  /**
   * Task id → its runs by hand, and its own run, while they are being started.
   * Only to take a note back (#7789): lost with the hub, the job is kept.
   */
  private readonly byHand = new Map<string, RunsByHand>();
  private readonly byClock = new Map<string, { overtaken: boolean }>();

  constructor(private readonly deps: BrokenTasksDeps) {}

  holds(taskId: string): boolean {
    return this.held.has(taskId);
  }

  /** True when what waits is the run at creation, which no plan has. */
  holdsCreationRun(task: ScheduledTask): boolean {
    return (
      task.scheduleType !== "at" &&
      this.held.get(task.id)?.due === task.createdAt
    );
  }

  /**
   * True when a run at creation that had no try is known to wait: it is held,
   * was noted at a switch-off, or is armed, as a start of the hub leaves it.
   */
  hasCreationRun(task: ScheduledTask): boolean {
    const armedAt = task.nextExecutionAt ?? Infinity;
    return (
      this.holdsCreationRun(task) ||
      Boolean(task.brokenReason) ||
      armedAt <= Date.now() + TICK_INTERVAL_MS
    );
  }

  forget(taskId: string): void {
    this.held.delete(taskId);
  }

  waits(task: ScheduledTask, now: number): boolean {
    const hold = this.held.get(task.id);
    // While "Run now" starts a one-time task, or one whose hold nobody has
    // settled yet, the run that is due waits.
    const byHand =
      this.inFlight.has(task.id) && (hold || task.scheduleType === "at");
    return Boolean(byHand) || (hold?.until ?? 0) > now;
  }

  /** Why a held task's database cannot be written; null when none waits for it. */
  storeProblem(): string | null {
    for (const { store, busySince } of this.held.values()) {
      if (store !== null && busySince === null) return store;
    }
    return null;
  }

  /**
   * Give every task its step; an error stays with the task that threw it.
   */
  async forEachTask(
    tasks: Iterable<ScheduledTask>,
    step: (task: ScheduledTask) => void | Promise<void>,
    kind: BrokenStep = "run"
  ): Promise<void> {
    for (const task of tasks) {
      try {
        await step(task);
      } catch (error) {
        this.failStep(task, error, kind);
      }
    }
  }

  /**
   * The one gate before a run of the timer (#7488), whoever armed it: a start of
   * the hub, a save, a switch-on or a retry. A run at an excluded time is not
   * made, and its task stands at its next allowed time. A save can have come
   * since the tick began, so the task is read again.
   */
  refuses(due: ScheduledTask, now: number): boolean {
    const { store, ...deps } = this.deps;
    const task = store.getTask(due.id, due.namespace);
    if (task?.enabled === false) return true; // switched off since then
    if (!task || deps.mayBegin(task, now)) return false;
    const isOneTime = task.scheduleType === "at";
    const isAtCreation =
      !isOneTime && (this.holdsCreationRun(task) || deps.waitsForStart(task));
    // A run at creation is asked for by hand, for the hour it may wait.
    const isNew = now < task.createdAt + ONESHOT_DEFER_WINDOW_MS;
    if (isAtCreation && isNew) return false;
    const at = isOneTime ? task.scheduledAt! : task.createdAt;
    if ((isOneTime || isAtCreation) && at <= now) {
      const lateMin = Math.round((now - at) / 60_000);
      const message = `Dropped: one-shot run was due ${lateMin}min ago, and its limits exclude this time`;
      deps.dropOneShot(task, at, message, now, true);
    } else {
      const row = store.createExecution(task.id, due.nextExecutionAt!);
      const errorMessage = "Not run: its hours or days exclude this time";
      const skipped = { status: "skipped", completedAt: now } as const;
      store.updateExecution(row.id, { ...skipped, errorMessage });
    }
    deps.planNext(task, "refused");
    this.held.delete(task.id);
    deps.emitExecuted(task);
    return true;
  }

  /** Start a task's session. A save meanwhile leaves the run to its loop. */
  async whileStarting<T>(
    task: ScheduledTask,
    start: () => Promise<T>
  ): Promise<T> {
    this.inFlight.set(task.id, (this.inFlight.get(task.id) ?? 0) + 1);
    try {
      return await start();
    } finally {
      const others = this.inFlight.get(task.id)! - 1;
      if (others) this.inFlight.set(task.id, others);
      else this.inFlight.delete(task.id);
    }
  }

  /**
   * Start a session by hand. Such a run never deletes its one-time job (#7789):
   * the clean-up deletes one that is off, is to be deleted after its run and
   * has a run with a session, so the run by hand is noted in the store first.
   * When that write fails nothing is started, and whatever fails, stops or is
   * saved after it finds the note. A run that got no session takes it back.
   */
  async startByHand(
    task: ScheduledTask,
    start: () => Promise<ExecutionResult>
  ): Promise<ExecutionResult> {
    const { store } = this.deps;
    const begunAt = Date.now();
    const notedBefore = store.wasRunByHand(task.id);
    const canBeDeleted = task.scheduleType === "at" || task.deleteAfterRun;
    if (canBeDeleted && !notedBefore) store.noteRunByHand(task.id, true);

    const runs = this.byHand.get(task.id) ?? {
      starting: 0,
      withSession: 0,
      notedBefore,
    };
    this.byHand.set(task.id, runs);
    runs.starting++;
    runs.withSession++;
    let result: ExecutionResult | null = null;
    try {
      result = await this.whileStarting(task, start);
      return result;
    } finally {
      if (--runs.starting === 0) this.byHand.delete(task.id);
      if (!this.gotSession(task, begunAt, result)) {
        runs.withSession--;
      } else if (this.byClock.has(task.id)) {
        this.byClock.get(task.id)!.overtaken = true;
      }
      // The last of them decides: another may have got its session.
      const isUndone = runs.starting === 0 && runs.withSession === 0;
      if (canBeDeleted && isUndone && !runs.notedBefore) {
        store.noteRunByHand(task.id, false);
      }
    }
  }

  /** True when a run by hand has a session, or when nobody can rule it out. */
  private gotSession(
    task: ScheduledTask,
    begunAt: number,
    result: ExecutionResult | null
  ): boolean {
    if (result?.success) return true;
    try {
      if (!result) {
        return this.mayHaveSession({ ...task, nextExecutionAt: begunAt });
      }
      const run = this.deps.store.getExecutionWithTask(result.execution.id);
      return Boolean(run?.execution.sessionId);
    } catch {
      return true;
    }
  }

  /**
   * Start a session at the task's own time. A one-time job is deleted after
   * this run, also when a run by hand came before it, but not when one came
   * while it was being started.
   */
  async startByClock(
    task: ScheduledTask,
    start: () => Promise<ExecutionResult>
  ): Promise<ExecutionResult> {
    const { store } = this.deps;
    const own = { overtaken: false };
    this.byClock.set(task.id, own);
    try {
      const result = await this.whileStarting(task, start);
      if (result.success && task.scheduleType === "at" && !own.overtaken) {
        const runs = this.byHand.get(task.id);
        if (runs) runs.notedBefore = false;
        else if (store.wasRunByHand(task.id)) {
          store.noteRunByHand(task.id, false);
        }
      }
      return result;
    } finally {
      this.byClock.delete(task.id);
    }
  }

  /** Every execution since the run was due, the newest first. */
  private rowsSince(task: ScheduledTask): TaskExecution[] {
    const due = task.nextExecutionAt;
    if (due === null || due > Date.now()) return [];
    // The limit covers every row a defer window can write.
    return this.deps.store
      .getExecutionHistory(
        task.id,
        (2 * ONESHOT_DEFER_WINDOW_MS) / TICK_INTERVAL_MS
      )
      .filter(e => e.createdAt >= due);
  }

  /** The newest of them. */
  rowSince(task: ScheduledTask): TaskExecution | null {
    return this.rowsSince(task)[0] ?? null;
  }

  /**
   * When the run that is due was made, or null. The history is asked because
   * `last_executed_at` is what a failed write leaves behind, and a next run
   * planned from it would start the task a second time. A heartbeat's row reads
   * `running` for minutes after its prompt, until its answer comes.
   */
  private madeSince(task: ScheduledTask): number | null {
    const awaitsAnswer = (e: TaskExecution): boolean =>
      task.heartbeatMode && e.status === "running" && e.sessionId !== null;
    const run = this.rowsSince(task).find(e => isRunMade(e) || awaitsAnswer(e));
    return run?.createdAt ?? null;
  }

  /**
   * The row of a run that may have started, or null: `running` means that the
   * start was asked for and nobody stored that its prompt went out (`timed_out`
   * without a session once a start of the hub has settled it). Of a run that is
   * in flight the row says nothing yet.
   */
  private lostStart(task: ScheduledTask): TaskExecution | null {
    const run = this.rowsSince(task).find(
      e => (e.status === "running" || e.status === "timed_out") && !isRunMade(e)
    );
    return run ?? null;
  }

  /** True when the run that is due has its session, or may have it. */
  mayHaveSession(task: ScheduledTask): boolean {
    const hasSession = this.rowsSince(task).some(e => e.sessionId !== null);
    return hasSession || this.lostStart(task) !== null;
  }

  /** True when a held task's run may have started: it is not made again. */
  mayHaveStarted(task: ScheduledTask): boolean {
    const hold = this.held.get(task.id);
    if (!hold) return false;
    return this.mayHaveSession({ ...task, nextExecutionAt: hold.due });
  }

  /** The columns a run whose session started leaves behind. */
  private noteRun(task: ScheduledTask, startedAt: number): void {
    this.deps.store.updateConsecutiveErrors(task.id, 0);
    this.deps.store.updateLastExecuted(task.id, startedAt);
    if (task.eventCountLimit !== null) {
      this.deps.store.updateEventCount(task.id, task.eventCountCurrent + 1);
    }
  }

  /** The `failed` row of the run that is due, and one more error in a row. */
  private noteFailedRun(
    task: ScheduledTask,
    reason: string,
    now: number
  ): void {
    const due = task.nextExecutionAt;
    if (due === null || due > now) return;
    const row = this.rowSince(task);
    if (row?.status !== "failed") {
      // A row with a session stays open: the clean-up passes end it by that row.
      const open =
        row?.sessionId === null &&
        (row.status === "pending" || row.status === "running");
      const failed = open ? row : this.deps.store.createExecution(task.id, due);
      this.deps.store.updateExecution(failed.id, {
        status: "failed",
        completedAt: now,
        errorMessage: reason,
      });
    }
    this.deps.store.updateConsecutiveErrors(
      task.id,
      task.consecutiveErrors + 1
    );
    if (task.scheduleType === "every" && task.intervalMs) {
      // The due time plus whole intervals, not now: a task due at the end of
      // its hours would otherwise leave them for good.
      const missed = Math.floor((now - due) / task.intervalMs);
      this.deps.store.updateLastExecuted(
        task.id,
        due + missed * task.intervalMs
      );
    }
  }

  /**
   * Store a run whose session started, whole or not at all, and plan the next.
   * Its pace counts from `startedAt`; `begunAt` is when its start was ordered.
   */
  settleRun(
    given: ScheduledTask,
    startedAt: number,
    begunAt = startedAt
  ): void {
    // Its owner can have changed it while its session started (#7488).
    const task = this.deps.store.getTask(given.id, given.namespace) ?? given;
    const isOneTime = task.scheduleType === "at";
    const isMoved = (task.scheduledAt ?? 0) > begunAt;
    const count = task.eventCountCurrent + 1;
    const limitReached =
      task.eventCountLimit !== null && count >= task.eventCountLimit;
    this.deps.store.transaction(() => {
      this.noteRun(task, startedAt);
      this.deps.store.clearBroken(task.id);
      if (limitReached) {
        this.deps.store.updateTask(task.id, { enabled: false }, task.namespace);
        this.deps.store.updateNextExecution(task.id, null);
      } else if (isOneTime && !isMoved) {
        this.deps.consumeOneShot(task); // disabled now, deleted later
      } else {
        this.deps.planNext(task, isOneTime ? "kept" : "ran");
      }
    });
    this.held.delete(task.id);
    if (limitReached) {
      console.log(
        `[Scheduler] Task "${task.name}" reached event count limit (${count}/${task.eventCountLimit}) — disabled`
      );
    }
  }

  /** Store a run that reported a failure, and plan the next. */
  settleFailedRun(task: ScheduledTask, startedAt: number): void {
    try {
      this.storeFailedRun(task, startedAt);
    } catch (error) {
      this.failStep(task, error, "failed");
    }
  }

  private storeFailedRun(task: ScheduledTask, startedAt?: number): void {
    this.deps.store.transaction(() => {
      this.noteReportedFailure(task, startedAt);
      this.deps.planNext(task, "ran");
    });
    this.held.delete(task.id);
  }

  /**
   * Returns when that run began: the next one counts from there (#7488). An older
   * reason goes off the row, before the plan can store a new one (#7755).
   */
  private noteReportedFailure(
    task: ScheduledTask,
    at = this.rowSince(task)?.createdAt ?? Date.now()
  ): number {
    const errors = task.consecutiveErrors + 1;
    this.deps.store.updateConsecutiveErrors(task.id, errors);
    this.deps.store.updateLastExecuted(task.id, at);
    this.deps.store.clearBroken(task.id);
    return at;
  }

  /**
   * A plan found no time for a task: it stands still until its owner changes it,
   * and nobody would see that (#7488). Said once while it lasts.
   */
  tellStill(task: ScheduledTask): void {
    if (task.brokenReason === NO_TIME) return;
    this.deps.store.markBroken(task.id, NO_TIME);
    const word = `${NO_TIME}. It does not run until this is changed on the Schedules page.`;
    void this.deps.notifyFailure(task, word).catch(() => {});
  }

  /** Book the run of a task whose step threw. Never starts a session. */
  private book(
    task: ScheduledTask,
    hold: HeldTask,
    now: number
  ): BrokenOutcome {
    const { reason } = hold;
    if (hold.failedRun) {
      this.storeFailedRun(task); // it told the user itself
      return "settled";
    }
    const started = this.madeSince(task);
    if (started !== null) {
      this.settleRun(task, started);
      return "settled";
    }
    const { scheduledAt } = task;
    // One that was moved while it started has a next run: it is not dropped.
    const isMoved = (scheduledAt ?? 0) > now && (hold.due ?? now) <= now;
    if (task.scheduleType === "at" && scheduledAt !== null && !isMoved) {
      if (now < hold.giveUpAt && !this.mayHaveStarted(task)) {
        this.deps.store.markBroken(task.id, reason);
        return "retried"; // settleHeldTasks makes it due again
      }
      this.deps.dropOneShot(
        task,
        scheduledAt,
        `Dropped: ${reason}`,
        now,
        !hold.told
      );
      return "dropped";
    }
    this.deps.store.transaction(() => {
      this.noteFailedRun(task, reason, now);
      this.deps.store.markBroken(task.id, reason);
      const isAhead = (task.nextExecutionAt ?? 0) > now;
      this.deps.planNext(task, isAhead ? "found" : "ran");
    });
    this.held.delete(task.id);
    return "failed";
  }

  /** No next run until the hub starts, or a person saves or switches it on. */
  private stopTask(task: ScheduledTask, reason: string, now: number): void {
    const started = this.madeSince(task);
    this.deps.store.transaction(() => {
      if (started !== null) this.noteRun(task, started);
      else this.noteFailedRun(task, reason, now);
      this.deps.store.markBroken(task.id, reason);
      this.deps.store.updateNextExecution(task.id, null);
    });
    this.held.delete(task.id);
  }

  /**
   * The guard's handler of a throw in a step of a task; a missed run that is
   * still to be made stays with the list of #4067. Never throws: the task waits
   * first, so that nothing below can make it repeat at every tick.
   */
  failStep(
    given: ScheduledTask,
    error: unknown,
    step: BrokenStep = "run"
  ): void {
    const now = Date.now();
    let task = given;
    let known = false;
    try {
      const fresh = this.deps.store.getTask(given.id, given.namespace);
      if (!fresh) {
        this.held.delete(given.id);
        return;
      }
      task = { ...fresh, nextExecutionAt: this.dueOf(given, fresh, now) };
      known = (task.brokenReason ?? null) !== null;
    } catch {
      /* a store that cannot be read: go on with the task as given */
    }
    const old = this.held.get(task.id);
    const isOneShot = task.scheduleType === "at";
    // The lock or the full disk that delays a booking is not the task's reason.
    const keepsReason =
      old && old.busySince === null && storeProblem(error) !== null;
    const hold: HeldTask = {
      namespace: task.namespace,
      until: now + BROKEN_TASK_RECHECK_MS,
      busySince: null,
      lockedSince: null,
      due: task.nextExecutionAt,
      giveUpAt: old?.giveUpAt ?? this.giveUpAt(task),
      told: known || old?.told === true,
      storeTold: old?.storeTold === true,
      store: null,
      replan: !isOneShot && (step === "plan" || old?.replan === true),
      failedRun: step === "failed" || old?.failedRun === true,
      reason: keepsReason ? old.reason : brokenReasonOf(error),
    };

    if (!task.enabled) {
      this.held.set(task.id, hold);
      this.noteRunOfDisabled(task, hold, now);
      return;
    }

    if (isBusy(error) && old && old.busySince === null) {
      // Its run is given up, or a one-time task tries again: only this step
      // waits, and the run does not become owed by the lock.
      old.failedRun ||= step === "failed";
      this.waitForLock(task, old, error, now);
      return;
    }
    this.held.set(task.id, hold);
    if (isBusy(error)) {
      const busySince = old?.busySince ?? now;
      if (now - busySince < BROKEN_TASK_RECHECK_MS) {
        // No write here: each one could block the hub for busy_timeout again.
        hold.busySince = busySince;
        hold.until = now + TICK_INTERVAL_MS;
        console.warn(
          `[Scheduler] Task "${task.name}" waits one tick: the database is locked`
        );
        return;
      }
      hold.lockedSince = busySince;
    }

    let outcome: BrokenOutcome;
    try {
      outcome = this.book(task, hold, now);
    } catch (second) {
      if (isBusy(second)) {
        this.waitForLock(task, hold, second, now);
        return;
      }
      outcome = "unstored";
      hold.store = storeProblem(second);
      if (hold.store === null) {
        const reason = brokenReasonOf(second);
        try {
          this.stopTask(task, reason, now);
          hold.reason = reason;
          outcome = "stopped";
        } catch (third) {
          hold.store =
            storeProblem(third) ?? "the server's database cannot be written";
        }
      }
    }
    this.tellBroken(task, hold, outcome);

    const what =
      outcome === "settled" ? "ran, but a step after it failed" : "is broken";
    this.deps.errorLogger?.error(
      `[Scheduler] Task "${task.name}" ${what}: ${hold.store ?? hold.reason}`,
      {
        category: "scheduler-broken-task",
        stack: error instanceof Error ? error.stack : null,
        context: { taskId: task.id, outcome },
      }
    );
    this.deps.emitExecuted(task);
  }

  /**
   * Book the run at the next tick, with the reason it has. A lock past its limit
   * is told and logged once, as a full disk is: until it ends no task runs.
   */
  private waitForLock(
    task: ScheduledTask,
    hold: HeldTask,
    error: unknown,
    now: number
  ): void {
    hold.until = now + TICK_INTERVAL_MS;
    hold.lockedSince ??= now;
    if (hold.store || now - hold.lockedSince < BROKEN_TASK_RECHECK_MS) return;
    hold.store = storeProblem(error);
    this.tellBroken(task, hold, "unstored");
    this.deps.errorLogger?.error(
      `[Scheduler] Task "${task.name}" waits: ${hold.store}`,
      // Not stored: that write would wait for the same lock.
      { category: "scheduler-broken-task", persist: false }
    );
  }

  /**
   * When the run that met the error was due. `given` was read before its
   * session started; a save since then has planned `fresh` anew.
   */
  private dueOf(
    given: ScheduledTask,
    fresh: ScheduledTask,
    now: number
  ): number | null {
    if (given.nextExecutionAt !== null && given.nextExecutionAt <= now) {
      return given.nextExecutionAt;
    }
    if (fresh.nextExecutionAt !== null) return fresh.nextExecutionAt;
    return fresh.scheduleType === "at" ? fresh.scheduledAt : null;
  }

  /**
   * Switched off while its session started: count that run, or switching it on
   * starts it again. Held until it is counted, and for nothing else.
   */
  private noteRunOfDisabled(
    task: ScheduledTask,
    hold: HeldTask,
    now: number
  ): void {
    try {
      this.deps.store.transaction(() => this.noteUnstoredRun(task));
      this.held.delete(task.id);
    } catch {
      hold.until = now + TICK_INTERVAL_MS;
    }
  }

  /**
   * One hour after a one-time task was due. A run that a gate has deferred
   * already keeps the hour of its own time, as handleSkippedRun counts it.
   */
  private giveUpAt(task: ScheduledTask): number {
    const at = task.scheduledAt ?? 0;
    let due = Math.max(at, task.nextExecutionAt ?? 0);
    try {
      const since = this.rowsSince({ ...task, nextExecutionAt: at });
      if (since.some(e => e.status === "skipped")) due = at;
    } catch {
      /* a store that cannot be read: the due time it is */
    }
    return due + ONESHOT_DEFER_WINDOW_MS;
  }

  /**
   * One push while a reason stands, also when another follows it, unless that
   * one stops the task: the first said that it goes on (#7488). A full disk
   * is told once in each namespace, by its first task whose own setting lets the
   * push out. A settled run needs none, and dropOneShot tells of a drop.
   */
  private tellBroken(
    task: ScheduledTask,
    hold: HeldTask,
    outcome: BrokenOutcome
  ): void {
    if (outcome === "settled" || outcome === "dropped") return;
    const wants = task.notifyOn === "error" || task.notifyOn === "both";
    const push = (reason: string | null, next: string): void => {
      void this.deps.notifyFailure(task, `${reason}. ${next}`).catch(() => {});
    };
    if (outcome === "unstored") {
      const told = [...this.held.values()].some(
        h => h.storeTold && h.namespace === task.namespace
      );
      if (!told) push(hold.store, "Scheduled jobs wait until this is mended.");
      hold.storeTold = told || wants;
      // The database is this task's own reason too: nothing is left to tell,
      // but that a one-time run was given up is.
      if (hold.reason === hold.store && task.scheduleType !== "at") {
        hold.told ||= hold.storeTold;
      }
      return;
    }
    const isNews = outcome === "stopped" && hold.reason !== task.brokenReason;
    if (hold.told && !isNews) return;
    hold.told = wants;
    push(
      hold.reason,
      {
        failed: "It goes on at its next regular time.",
        stopped: "It does not run until this is changed on the Schedules page.",
        retried: `It is tried again until ${this.clock(task, hold.giveUpAt)} and then given up.`,
      }[outcome]
    );
  }

  /** A time of day on the clock of the task's own zone. */
  private clock(task: ScheduledTask, time: number): string {
    const format = (timeZone: string): string =>
      new Date(time).toLocaleTimeString("en-US", {
        timeZone,
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      });
    try {
      return format(task.timezone);
    } catch {
      return format("UTC");
    }
  }

  /**
   * Held tasks whose wait is over. One whose run is still owed (a lock, or a
   * one-time task within its hour) is left to the run loop; any other is booked
   * here, and its run is not made.
   */
  async settleHeldTasks(now: number): Promise<void> {
    const over: ScheduledTask[] = [];
    for (const [id, hold] of this.held) {
      if (hold.until > now || this.inFlight.has(id)) continue;
      try {
        const task = this.deps.store.getTask(id, hold.namespace);
        if (task?.enabled) over.push({ ...task, nextExecutionAt: hold.due });
        else if (task) this.noteRunOfDisabled(task, hold, now);
        else this.held.delete(id);
      } catch {
        /* a store that cannot be read: looked at again in the next tick */
      }
    }
    await this.forEachTask(over, task => {
      const hold = this.held.get(task.id);
      if (!hold) return;
      const { store } = this.deps;
      const planned =
        store.getTask(task.id, task.namespace)?.nextExecutionAt ?? null;
      if (hold.replan || hold.due === null) {
        store.transaction(() => {
          this.noteUnstoredRun(task, true);
          this.deps.planNext(task, "found");
          const fresh = store.getTask(task.id, task.namespace);
          if (planned === null && fresh?.nextExecutionAt) {
            store.clearBroken(task.id);
          }
        });
        this.held.delete(task.id);
        return;
      }
      if (hold.due > now) {
        // A stored next run stands; a one-time task without one gets its own.
        if (planned === null) store.updateNextExecution(task.id, hold.due);
        this.held.delete(task.id);
        return;
      }
      const isOneShot = task.scheduleType === "at";
      const made = hold.failedRun || this.mayHaveSession(task);
      if (
        !made &&
        (isOneShot ? now < hold.giveUpAt : hold.busySince !== null)
      ) {
        if (isOneShot && this.deps.isNotOwed(task)) {
          this.deps.planNext(task, "refused");
          this.held.delete(task.id);
        } else if (isOneShot && planned === null) {
          store.updateNextExecution(task.id, hold.due); // due again
        } else if (this.holdsCreationRun(task)) {
          store.updateNextExecution(task.id, now); // no plan has a creation run
        } else if (planned === null || planned > now) {
          this.held.delete(task.id); // a save since then has planned it anew
        }
        return;
      }
      hold.told ||= (task.brokenReason ?? null) !== null;
      this.tellBroken(task, hold, this.book(task, hold, now));
      this.deps.emitExecuted(task);
    });
  }

  /**
   * Run one clean-up pass of the tick. A pass that throws leaves the other
   * passes and the due tasks their turn, and is tried again at its next tick.
   */
  async runPass<T>(
    name: string,
    pass: () => T | Promise<T>
  ): Promise<T | undefined> {
    const failures = this.passFailures.get(name) ?? 0;
    try {
      const result = await pass();
      if (failures > 0) {
        this.passFailures.delete(name);
        this.deps.errorLogger?.info(
          `[Scheduler] Clean-up pass "${name}" works again after ${failures} failure(s)`,
          { category: "scheduler-reaper" }
        );
      }
      return result;
    } catch (error) {
      this.passFailures.set(name, failures + 1);
      // The first of a streak and the fifth: seen, and not at every pass.
      if (failures === 0 || failures === 4) {
        this.deps.errorLogger?.error(
          `[Scheduler] Clean-up pass "${name}" failed (${failures + 1} in a row)`,
          {
            category: "scheduler-reaper",
            stack: error instanceof Error ? error.stack : null,
            context: { pass: name },
          }
        );
      }
      return undefined;
    }
  }

  /** One run of a loop over runs could not be handled; the next has its turn. */
  warnRunFailed(pass: string, executionId: string, error: unknown): void {
    let taskName = "unknown";
    try {
      const found = this.deps.store.getExecutionWithTask(executionId);
      taskName = found?.taskName ?? taskName;
    } catch {
      /* the name is only for the reader of the log */
    }
    this.deps.errorLogger?.warn(
      `[Scheduler] ${pass}: run ${executionId} of task "${taskName}" could not be handled`,
      {
        category: "scheduler-reaper",
        stack: error instanceof Error ? error.stack : null,
        context: { pass, executionId },
      }
    );
  }

  /**
   * A task is switched off while its one run waits: what only the memory or the
   * plan knows goes into the store, so that switching it on finds the run
   * (#7487). `owed`: it is due or held; `missed`: the list of #4067 has it.
   */
  noteWait(task: ScheduledTask, owed: boolean, missed: boolean): void {
    if (task.brokenReason || (!owed && !missed)) return;
    const reason = missed
      ? "its start failed after the server came back"
      : "it was switched off before its run could start";
    const hold = this.held.get(task.id);
    this.deps.store.markBroken(task.id, hold?.reason ?? reason);
  }

  /** A one-time run that met an error or a gate, within its hour, not made since. */
  isWaitingOneShot(task: ScheduledTask): boolean {
    const { scheduledAt } = task;
    if (task.scheduleType !== "at" || scheduledAt === null) return false;
    const lateBy = Date.now() - scheduledAt;
    if (lateBy < 0 || lateBy >= ONESHOT_DEFER_WINDOW_MS) return false;
    const rows = this.rowsSince({ ...task, nextExecutionAt: scheduledAt });
    const isSkip = (e: TaskExecution): boolean => e.status === "skipped";
    // A row that never got to its start, or that a gate skipped, is no run.
    return (
      ((task.brokenReason ?? null) !== null || rows.some(isSkip)) &&
      rows.every(e => !e.sessionId && (e.status === "pending" || isSkip(e)))
    );
  }

  /**
   * Count a due run that started but was never stored, before the task is
   * planned anew: from its old last run it would be due at once and start a
   * second time. Returns when that run started, or null. `interrupted`: a start
   * of the hub, or a held task that is planned again; no answer comes any more,
   * so the rows alone say what became of the run.
   */
  noteUnstoredRun(
    stored: ScheduledTask | null,
    interrupted = false
  ): number | null {
    if (!stored || this.inFlight.has(stored.id)) return null;
    const hold = this.held.get(stored.id);
    if (!stored.enabled && !hold) return null;
    const task = hold ? { ...stored, nextExecutionAt: hold.due } : stored;
    const isOneShot = task.scheduleType === "at";

    const newest = interrupted && !isOneShot ? this.rowSince(task) : null;
    if (hold?.failedRun || newest?.status === "failed") {
      return this.noteReportedFailure(task);
    }
    const started = this.madeSince(task);
    if (started !== null) {
      this.noteRun(task, started);
      return started;
    }
    if (isOneShot || (!interrupted && !hold)) return null;
    // The run at creation was due then, whatever the plan says of the next one.
    const { createdAt, runOnceAtCreation, lastExecutedAt } = task;
    const atCreation = runOnceAtCreation && lastExecutedAt === null;
    const lost = this.lostStart(
      atCreation ? { ...task, nextExecutionAt: createdAt } : task
    );
    if (lost === null) return null;
    this.deps.store.updateLastExecuted(task.id, lost.createdAt);
    // Its row would read "running" for good, and nobody would see the lost run.
    // One with a session stays open for the clean-up: the word gets its own row.
    const row =
      lost.sessionId === null
        ? lost
        : this.deps.store.createExecution(task.id, lost.scheduledFor);
    this.deps.store.updateExecution(row.id, {
      status: "failed",
      completedAt: Date.now(),
      // With a session the prompt can have gone out just before the stop.
      errorMessage:
        hold || lost.sessionId !== null
          ? `Its start was not confirmed: ${hold?.reason ?? STOPPED}`
          : `Did not run: ${STOPPED}`,
    });
    return lost.createdAt;
  }
}
