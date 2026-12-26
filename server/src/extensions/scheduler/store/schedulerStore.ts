// SPDX-License-Identifier: AGPL-3.0-only
/**
 * SchedulerStore — Thin wrapper around scheduler SQL queries.
 *
 * Receives a Database instance in the constructor and delegates all
 * operations to the pure query functions in schedulerQueries.ts.
 *
 * Pattern: follows server/src/store/timeLogStore.ts
 */

import type { Database } from "bun:sqlite";

import type {
  CompletedExecution,
  ConsumedOneShot,
  CreateScheduledTask,
  ExecutionStatus,
  ExecutionWithTask,
  IdleReapCandidate,
  ReapReason,
  ScheduledTask,
  StaleExecution,
  TaskExecution,
  UpdateScheduledTask,
} from "../scheduler/types";
import { SCHEDULER_EXECS_TABLE, SCHEDULER_TASKS_TABLE } from "../tableNames";
import {
  clearBroken,
  completeExecution,
  createExecution,
  createTask,
  deleteTask,
  getAllTasks,
  getDueTasks,
  getEnabledTasks,
  getExecutionHistory,
  getActiveExecutions,
  getCompletedUnreapedExecutions,
  getConsumedOneShotTasks,
  getCreationRunState,
  getExecutionWithTask,
  getIdleReapCandidates,
  getRunningExecutions,
  getStaleScheduledExecutions,
  getStuckExecutions,
  getTask,
  getUnreapedConsumedOneShotExecutions,
  markBroken,
  markExecutionReaped,
  noteRunByHand,
  toggleTask,
  updateConsecutiveErrors,
  updateEventCount,
  updateExecution,
  updateLastExecuted,
  updateLastSessionId,
  updateNextExecution,
  updateTask,
  wasRunByHand,
} from "./schedulerQueries";

export class SchedulerStore {
  private readonly db: Database;
  private canStoreReason = false;
  private canStoreQuietReport = false;
  private toldNoQuietReport = false;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Run `fn` whole or not at all (#7487). BEGIN IMMEDIATE, because every caller
   * reads before it writes. Nested calls join the outer transaction.
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  // ── Task operations ────────────────────────────────────────────────

  createTask(input: CreateScheduledTask, namespace: string): ScheduledTask {
    return createTask(this.db, input, namespace);
  }

  getTask(id: string, namespace: string): ScheduledTask | null {
    return getTask(this.db, id, namespace);
  }

  getAllTasks(namespace: string): ScheduledTask[] {
    return getAllTasks(this.db, namespace);
  }

  getEnabledTasks(): ScheduledTask[] {
    return getEnabledTasks(this.db);
  }

  updateTask(
    id: string,
    input: UpdateScheduledTask,
    namespace: string
  ): ScheduledTask | null {
    return updateTask(this.db, id, input, namespace);
  }

  deleteTask(id: string, namespace: string): boolean {
    return deleteTask(this.db, id, namespace);
  }

  toggleTask(id: string, namespace: string): ScheduledTask | null {
    return toggleTask(this.db, id, namespace);
  }

  wasRunByHand(id: string): boolean {
    return wasRunByHand(this.db, id);
  }

  noteRunByHand(id: string, was: boolean): void {
    noteRunByHand(this.db, id, was);
  }

  updateNextExecution(id: string, nextExecutionAt: number | null): void {
    updateNextExecution(this.db, id, nextExecutionAt);
  }

  updateLastExecuted(id: string, lastExecutedAt: number): void {
    updateLastExecuted(this.db, id, lastExecutedAt);
  }

  updateConsecutiveErrors(id: string, count: number): void {
    updateConsecutiveErrors(this.db, id, count);
  }

  updateEventCount(id: string, count: number): void {
    updateEventCount(this.db, id, count);
  }

  updateLastSessionId(id: string, sessionId: string | null): void {
    updateLastSessionId(this.db, id, sessionId);
  }

  markBroken(id: string, reason: string): void {
    if (this.hasReasonColumn()) markBroken(this.db, id, reason);
  }

  clearBroken(id: string): void {
    if (this.hasReasonColumn()) clearBroken(this.db, id);
  }

  /**
   * False when the migration that adds the column failed at this start. The
   * reason is lost then, a job that breaks at each run sends a push each time,
   * and a one-time run switched off while it is due is not found again. A write
   * that throws would take the booking of every run with it (#7487).
   */
  private hasReasonColumn(): boolean {
    this.canStoreReason ||= this.hasColumn(
      SCHEDULER_TASKS_TABLE,
      "broken_reason"
    );
    return this.canStoreReason;
  }

  /**
   * The same for the text of a quiet heartbeat run (#7528): it is lost then. A
   * write that throws would stop the report behind it.
   */
  private hasQuietReportColumn(): boolean {
    this.canStoreQuietReport ||= this.hasColumn(
      SCHEDULER_EXECS_TABLE,
      "quiet_report"
    );
    if (!this.canStoreQuietReport && !this.toldNoQuietReport) {
      this.toldNoQuietReport = true;
      console.error(
        `[Scheduler] ${SCHEDULER_EXECS_TABLE} has no column quiet_report: the texts of quiet heartbeat runs are not kept until a start of the hub adds it`
      );
    }
    return this.canStoreQuietReport;
  }

  private hasColumn(table: string, column: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?")
        .get(table, column) !== null
    );
  }

  getDueTasks(nowMs: number): ScheduledTask[] {
    return getDueTasks(this.db, nowMs);
  }

  // ── Execution operations ───────────────────────────────────────────

  createExecution(taskId: string, scheduledFor: number): TaskExecution {
    return createExecution(this.db, taskId, scheduledFor);
  }

  updateExecution(
    id: string,
    updates: {
      sessionId?: string | null;
      startedAt?: number;
      completedAt?: number;
      status?: ExecutionStatus;
      errorMessage?: string | null;
      quietReport?: string | null;
    }
  ): void {
    if (updates.quietReport !== undefined && !this.hasQuietReportColumn()) {
      updates = { ...updates, quietReport: undefined };
    }
    updateExecution(this.db, id, updates);
  }

  /**
   * Give up on a run: its failed row and, if `switchOff`, the end of its task,
   * all of it or nothing (#4067). The task is kept (deleteAfterRun off, or the
   * consumed-one-shot sweep could delete it and cascade the record away).
   */
  recordDroppedRun(
    task: ScheduledTask,
    scheduledFor: number,
    errorMessage: string,
    {
      nowMs,
      switchOff,
      openRun,
    }: { nowMs: number; switchOff: boolean; openRun?: string }
  ): void {
    this.transaction(() => {
      const id = openRun ?? this.createExecution(task.id, scheduledFor).id;
      this.updateExecution(id, {
        status: "failed",
        completedAt: nowMs,
        errorMessage,
      });
      if (!switchOff) return;
      const off = { enabled: false, deleteAfterRun: false };
      this.updateTask(task.id, off, task.namespace);
      this.updateNextExecution(task.id, null);
    });
  }

  getExecutionHistory(
    taskId: string,
    limit?: number,
    offset?: number
  ): TaskExecution[] {
    return getExecutionHistory(this.db, taskId, limit, offset);
  }

  getCreationRunState(taskId: string): {
    firstExecutionAt: number | null;
    nonSkipped: number;
  } {
    return getCreationRunState(this.db, taskId);
  }

  getRunningExecutions(taskId: string, nowMs?: number): TaskExecution[] {
    return getRunningExecutions(this.db, taskId, nowMs);
  }

  getStuckExecutions(timeoutMs: number): TaskExecution[] {
    return getStuckExecutions(this.db, timeoutMs);
  }

  getActiveExecutions(
    opts: { excludeHeartbeat?: boolean } = {},
    nowMs?: number
  ): TaskExecution[] {
    return getActiveExecutions(this.db, opts, nowMs);
  }

  getIdleReapCandidates(nowMs: number): IdleReapCandidate[] {
    return getIdleReapCandidates(this.db, nowMs);
  }

  getStaleScheduledExecutions(nowMs: number): StaleExecution[] {
    return getStaleScheduledExecutions(this.db, nowMs);
  }

  // ── Reaper (#2701) ──────────────────────────────────────────────────

  getExecutionWithTask(executionId: string): ExecutionWithTask | null {
    return getExecutionWithTask(this.db, executionId);
  }

  completeExecution(executionId: string, nowMs: number): boolean {
    return completeExecution(this.db, executionId, nowMs);
  }

  getCompletedUnreapedExecutions(sessionId?: string): CompletedExecution[] {
    return getCompletedUnreapedExecutions(this.db, sessionId);
  }

  markExecutionReaped(
    executionId: string,
    reason: ReapReason,
    nowMs: number,
    extra?: {
      status?: ExecutionStatus;
      errorMessage?: string;
      onlyFromStatuses?: ExecutionStatus[];
    }
  ): boolean {
    return markExecutionReaped(this.db, executionId, reason, nowMs, extra);
  }

  getUnreapedConsumedOneShotExecutions(): Array<{
    executionId: string;
    sessionId: string;
    status: ExecutionStatus;
  }> {
    return getUnreapedConsumedOneShotExecutions(this.db);
  }

  getConsumedOneShotTasks(): ConsumedOneShot[] {
    return getConsumedOneShotTasks(this.db);
  }
}
