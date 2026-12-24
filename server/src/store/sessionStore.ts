// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import type { NotesWrite, SessionView, UiCollapseState } from "@hapi/protocol";

import type { StoredSession, VersionedUpdateResult } from "./types";
import {
  deleteSession,
  deleteSessions,
  getMessageCountForSession,
  getLastOperatorMessageAt,
  getMessageCountsByNamespace,
  getOrCreateSession,
  getOrCreateSessionWithFlag,
  type BillableSwitchInitial,
  getSession,
  getSessionByNamespace,
  getSessions,
  getSessionsByNamespace,
  setSessionTodos,
  updateSessionAgentState,
  updateSessionMetadata,
  updateSessionNotes,
  type NotesWriteOutcome,
  updateSessionView,
  updateSessionPromptDraft,
  updateSessionEmoji,
  updateSessionServerTime,
  updateSessionLinkedIssue,
  updateSessionResolvedModel,
  updateSessionContextUsage,
  updateSessionNeedsReviewOverride,
  updateSessionAutoRecoverFromApiError,
  clearSessionNeedsReviewOverride,
  updateSessionUiCollapseState,
  updateSessionBranchInfo,
  updateSessionParentRelationship,
  setManagerStamp,
  updateSessionOperatorFacing,
  updateSessionProtectedSeat,
  type ManagerStampWrite,
  getChildBranchCount,
  getChildBranchCounts,
  dissolveChildSessions,
  getRunnerRecord,
  setRunnerRecord,
  setRunnerCutAt,
  addRefusedRunnerKey,
  findSessionIdByTag,
  runnerColumnsPresent,
  type RunnerRecord,
} from "./sessions";

export class SessionStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  getOrCreateSession(
    tag: string,
    metadata: unknown,
    agentState: unknown,
    namespace: string
  ): StoredSession {
    return getOrCreateSession(this.db, tag, metadata, agentState, namespace);
  }

  /**
   * Issue #6646: create-or-find with the start value applied on the INSERT
   * branch only, in one transaction (see `getOrCreateSessionWithFlag`).
   */
  getOrCreateSessionWithFlag(
    tag: string,
    metadata: unknown,
    agentState: unknown,
    namespace: string,
    initial?: () => BillableSwitchInitial | null
  ): { session: StoredSession; created: boolean } {
    return getOrCreateSessionWithFlag(
      this.db,
      tag,
      metadata,
      agentState,
      namespace,
      initial
    );
  }

  updateSessionMetadata(
    id: string,
    metadata: unknown,
    expectedVersion: number,
    namespace: string,
    options?: { touchUpdatedAt?: boolean }
  ): VersionedUpdateResult<unknown | null> {
    return updateSessionMetadata(
      this.db,
      id,
      metadata,
      expectedVersion,
      namespace,
      options
    );
  }

  updateSessionAgentState(
    id: string,
    agentState: unknown,
    expectedVersion: number,
    namespace: string
  ): VersionedUpdateResult<unknown | null> {
    return updateSessionAgentState(
      this.db,
      id,
      agentState,
      expectedVersion,
      namespace
    );
  }

  setSessionTodos(
    id: string,
    todos: unknown,
    todosUpdatedAt: number,
    namespace: string
  ): boolean {
    return setSessionTodos(this.db, id, todos, todosUpdatedAt, namespace);
  }

  getSession(id: string): StoredSession | null {
    return getSession(this.db, id);
  }

  getSessionByNamespace(id: string, namespace: string): StoredSession | null {
    return getSessionByNamespace(this.db, id, namespace);
  }

  getSessions(): StoredSession[] {
    return getSessions(this.db);
  }

  getSessionsByNamespace(namespace: string): StoredSession[] {
    return getSessionsByNamespace(this.db, namespace);
  }

  deleteSession(id: string, namespace: string): boolean {
    return deleteSession(this.db, id, namespace);
  }

  deleteSessions(ids: string[], namespace: string): number {
    return deleteSessions(this.db, ids, namespace);
  }

  updateSessionNotes(
    id: string,
    write: NotesWrite,
    namespace: string,
    isGuarded = true
  ): NotesWriteOutcome {
    return updateSessionNotes(this.db, id, write, namespace, isGuarded);
  }

  updateSessionView(
    id: string,
    view: SessionView | null,
    namespace: string
  ): boolean {
    return updateSessionView(this.db, id, view, namespace);
  }

  updateSessionPromptDraft(
    id: string,
    promptDraft: string | null,
    namespace: string
  ): boolean {
    return updateSessionPromptDraft(this.db, id, promptDraft, namespace);
  }

  updateSessionEmoji(
    id: string,
    emoji: string | null,
    namespace: string
  ): boolean {
    return updateSessionEmoji(this.db, id, emoji, namespace);
  }

  updateSessionServerTime(
    id: string,
    serverAccumulatedMs: number,
    namespace: string
  ): boolean {
    return updateSessionServerTime(this.db, id, serverAccumulatedMs, namespace);
  }

  updateSessionLinkedIssue(
    id: string,
    linkedIssue: {
      number: number;
      title: string;
      repo: string;
      state?: "open" | "closed";
    } | null,
    namespace: string
  ): boolean {
    return updateSessionLinkedIssue(this.db, id, linkedIssue, namespace);
  }

  updateSessionResolvedModel(
    id: string,
    resolvedModel: string | null,
    namespace: string
  ): boolean {
    return updateSessionResolvedModel(this.db, id, resolvedModel, namespace);
  }

  // Issue #1469: persist first-order context window + live usage.
  updateSessionContextUsage(
    id: string,
    contextWindowTokens: number | null,
    contextUsedTokens: number | null,
    contextPercentage: number | null,
    namespace: string
  ): boolean {
    return updateSessionContextUsage(
      this.db,
      id,
      contextWindowTokens,
      contextUsedTokens,
      contextPercentage,
      namespace
    );
  }

  updateSessionNeedsReviewOverride(
    id: string,
    needsReviewOverride: "read" | "unread" | null,
    namespace: string
  ): boolean {
    return updateSessionNeedsReviewOverride(
      this.db,
      id,
      needsReviewOverride,
      namespace
    );
  }

  updateSessionAutoRecoverFromApiError(
    id: string,
    autoRecover: boolean | null,
    namespace: string
  ): boolean {
    return updateSessionAutoRecoverFromApiError(
      this.db,
      id,
      autoRecover,
      namespace
    );
  }

  clearSessionNeedsReviewOverride(id: string, namespace: string): boolean {
    return clearSessionNeedsReviewOverride(this.db, id, namespace);
  }

  updateSessionUiCollapseState(
    id: string,
    uiCollapseState: UiCollapseState | null,
    namespace: string
  ): boolean {
    return updateSessionUiCollapseState(
      this.db,
      id,
      uiCollapseState,
      namespace
    );
  }

  getMessageCountForSession(sessionId: string): number {
    return getMessageCountForSession(this.db, sessionId);
  }

  /** #5254: last operator (human) message time for the ceiling guard, or null. */
  getLastOperatorMessageAt(sessionId: string): number | null {
    return getLastOperatorMessageAt(this.db, sessionId);
  }

  getMessageCountsByNamespace(namespace: string): Map<string, number> {
    return getMessageCountsByNamespace(this.db, namespace);
  }

  updateSessionBranchInfo(
    id: string,
    parentSessionId: string,
    branchLabel: string | null,
    namespace: string
  ): boolean {
    return updateSessionBranchInfo(
      this.db,
      id,
      parentSessionId,
      branchLabel,
      namespace
    );
  }

  /** Persist a spawn-originated parent link (issue #2479). See store fn docs. */
  updateSessionParentRelationship(
    id: string,
    parentSessionId: string,
    parentRelationship: "branch" | "spawn",
    namespace: string
  ): boolean {
    return updateSessionParentRelationship(
      this.db,
      id,
      parentSessionId,
      parentRelationship,
      namespace
    );
  }

  /** Issue #6918: write the set-once manager stamp. See store fn docs. */
  setManagerStamp(
    id: string,
    stamp: ManagerStampWrite,
    namespace: string
  ): boolean {
    return setManagerStamp(this.db, id, stamp, namespace);
  }

  /** Issue #7225: write the operator-facing mark. See store fn docs. */
  updateSessionOperatorFacing(
    id: string,
    value: boolean | null,
    namespace: string
  ): boolean {
    return updateSessionOperatorFacing(this.db, id, value, namespace);
  }

  /** Issue #7405: write the protected-seat flag. See store fn docs. */
  updateSessionProtectedSeat(
    id: string,
    value: boolean | null,
    namespace: string
  ): boolean {
    return updateSessionProtectedSeat(this.db, id, value, namespace);
  }

  getChildBranchCount(parentSessionId: string): number {
    return getChildBranchCount(this.db, parentSessionId);
  }

  getChildBranchCounts(namespace: string): Map<string, number> {
    return getChildBranchCounts(this.db, namespace);
  }

  /**
   * #2480: dissolve the children of one or more deleted parents (null the
   * parent link + bump seq) so a parent delete leaves them as independent
   * top-level sessions. Returns the dissolved child ids for the caller's emit.
   * See {@link dissolveChildSessions} for the single/bulk + excludeIds contract.
   */
  dissolveChildSessions(
    parentIds: string | string[],
    namespace: string,
    excludeIds: string[] = []
  ): string[] {
    return dissolveChildSessions(this.db, parentIds, namespace, excludeIds);
  }

  /** Issue #6647: the session's runner record, or null when the row is absent. */
  getRunnerRecord(sessionId: string, namespace: string): RunnerRecord | null {
    return getRunnerRecord(this.db, sessionId, namespace);
  }

  /** Issue #6647: writes the `runner_*` columns only (never seq/updated_at). */
  setRunnerRecord(
    sessionId: string,
    namespace: string,
    record: RunnerRecord
  ): boolean {
    return setRunnerRecord(this.db, sessionId, namespace, record);
  }

  /** Issue #6647 (R15): the cut-off mark, `runner_cut_at` only. */
  setRunnerCutAt(sessionId: string, cutAt: number | null): boolean {
    return setRunnerCutAt(this.db, sessionId, cutAt);
  }

  /** Issue #6647: adds a key to the refused list (capped at 16). */
  addRefusedRunnerKey(
    sessionId: string,
    namespace: string,
    key: string
  ): boolean {
    return addRefusedRunnerKey(this.db, sessionId, namespace, key);
  }

  /** Issue #6647: the attach's tag lookup (newest row with the tag). */
  findSessionIdByTag(tag: string, namespace: string): string | null {
    return findSessionIdByTag(this.db, tag, namespace);
  }

  /** Issue #6647 (Task 9): whether the seven runner columns exist. */
  runnerColumnsPresent(): boolean {
    return runnerColumnsPresent(this.db);
  }
}
