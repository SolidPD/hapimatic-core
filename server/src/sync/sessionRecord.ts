// SPDX-License-Identifier: AGPL-3.0-only
import type { Session } from "@hapi/protocol/types";
import type { StoredSession } from "../store/types";

/**
 * Build the in-memory `Session` record from its persisted row, carrying the
 * EPHEMERAL runtime fields over from the previous in-memory record.
 *
 * Extracted from `SessionCache.refreshSession` (composer-chip pin integrity)
 * so the rebuild is a pure, directly-testable function. The cache calls this
 * on EVERY store write (rename, notes, prompt-draft clear on send, linked
 * issue, the CLI's own metadata stamp, …), so any ephemeral field omitted here
 * silently vanishes from the record until its next keepAlive tick — or, for a
 * field no tick carries, until the next explicit write.
 *
 * #2479: load-bearing enumeration — EVERY web session summary flows through
 * this build (routes/sessions → syncEngine → toSessionSummary), so a missed
 * field here silently dies before the web ever sees it. tsc does NOT catch a
 * dropped optional field — verify by grep, not compile.
 */
export function buildSessionRecord(input: {
  stored: StoredSession;
  existing: Session | undefined;
  metadata: Session["metadata"];
  agentState: Session["agentState"];
  todos: Session["todos"];
}): Session {
  const { stored, existing, metadata, agentState, todos } = input;
  return {
    id: stored.id,
    tag: stored.tag ?? null,
    namespace: stored.namespace,
    seq: stored.seq,
    createdAt: stored.createdAt,
    updatedAt: Math.max(stored.updatedAt, existing?.updatedAt ?? 0),
    active: existing?.active ?? stored.active,
    activeAt: existing?.activeAt ?? stored.activeAt ?? stored.createdAt,
    metadata,
    metadataVersion: stored.metadataVersion,
    agentState,
    agentStateVersion: stored.agentStateVersion,
    thinking: existing?.thinking ?? false,
    // Issue #1653: ephemeral blocked-on-TUI-prompt state (preserved across a
    // cache refresh; never sourced from the DB — same lifetime as `thinking`).
    blockedOnTuiPrompt: existing?.blockedOnTuiPrompt ?? null,
    // Issue #1647: ephemeral rate-limited state (same lifetime as `thinking`).
    rateLimited: existing?.rateLimited ?? null,
    // Issue #7083: ephemeral folder-gone state (set by the working-folder sweep
    // and the prompt check). Carried so a store write (rename, notes, drafts)
    // does not wipe it until the next sweep.
    workingFolderMissing: existing?.workingFolderMissing ?? null,
    // Issue #8019: carried for the same reason (set by the waiting room).
    messagesNotSaved: existing?.messagesNotSaved ?? null,
    // Issue #7735: why its restart for a new sign-in waits; same lifetime.
    signInRestartWait: existing?.signInRestartWait ?? null,
    terminalAt: existing?.terminalAt,
    // Issue #8037: a restart's last look writes metadata, and that rebuilds the
    // record: without this line the queue's hold would open in that very moment.
    signInRefused: existing?.signInRefused ?? null,
    noAnswer: existing?.noAnswer ?? null, // Issue #8219: the same.
    // Issue #4569: he has stopped it under its usage limit; same lifetime.
    limitWaitsForPress: existing?.limitWaitsForPress ?? null,
    // Issue #4383: ephemeral background-agents snapshot. K11 contract — carried as
    // ABSENT (undefined), NOT null: a rebuild (refreshSession emits the whole
    // record) must not CLEAR the hub's cached count, and the whole-record emit
    // drops an absent key. A live alive-tick carries the current snapshot forward;
    // a clear is an explicit null on the delta emits only (NEW-4383-1).
    backgroundAgents: existing?.backgroundAgents ?? undefined,
    thinkingAt: existing?.thinkingAt ?? 0,
    thinkingStartedAt: existing?.thinkingStartedAt,
    serverAccumulatedMs:
      existing?.serverAccumulatedMs ??
      ((stored as Record<string, unknown>).serverAccumulatedMs as
        | number
        | undefined) ??
      0,
    todos,
    permissionMode: existing?.permissionMode,
    modelMode: existing?.modelMode,
    // Composer-chip pin integrity: carry the EPHEMERAL effort / rawModel across
    // a rebuild, seeded from the durable metadata pins when there is no
    // in-memory value (mirrors resolvedModel's existing→stored fallback).
    // Before this, every rebuild dropped them: `effort` read as undefined for
    // up to one keepAlive tick (the chip's "High" flash on an xhigh session),
    // and `rawModel` — which no keepAlive tick carried — was gone until the
    // next Apply, so the chip fell back to the PREVIOUS turn's resolvedModel
    // until the first token of the next response.
    effort: existing?.effort ?? metadata?.effort,
    rawModel: existing?.rawModel ?? metadata?.rawModel,
    // Issue #6166: the applied effort is an observation of the live process —
    // carried as-is (a `??` would turn `null`, "Claude sends no effort", into
    // absent) and never seeded from metadata, which holds the REQUEST.
    appliedEffort: existing?.appliedEffort,
    appliedModel: existing?.appliedModel,
    appliedForEffort: existing?.appliedForEffort,
    // Issue #6169: live keep-alive cache state, carried across a record rebuild.
    promptCache: existing?.promptCache,
    notes: stored.notes ?? undefined,
    notesRev: stored.notesRev, // #7742
    // #3286: hydrate the persisted view (undefined when no row value → the
    // client falls back to DEFAULT_SESSION_VIEW).
    persistedView: stored.persistedView ?? undefined,
    // #1261: emit promptDraft as null (NOT undefined) when there is no draft,
    // so the web usePromptDraft hydration gate (serverDraft === undefined =
    // "not loaded") opens for empty sessions and enables autosave.
    promptDraft: stored.promptDraft ?? null,
    emoji: stored.emoji ?? undefined,
    timerData: stored.timerData ?? undefined,
    linkedIssue: stored.linkedIssue ?? undefined,
    resolvedModel: existing?.resolvedModel ?? stored.resolvedModel ?? undefined,
    // Issue #1469: prefer in-memory live value, fall back to persisted last-known.
    contextWindowTokens:
      existing?.contextWindowTokens ?? stored.contextWindowTokens ?? undefined,
    contextUsedTokens:
      existing?.contextUsedTokens ?? stored.contextUsedTokens ?? undefined,
    contextPercentage:
      existing?.contextPercentage ?? stored.contextPercentage ?? undefined,
    // Issue #7428: in memory only; a keep-alive works it out again.
    contextWindowSource: existing?.contextWindowSource,
    needsReviewOverride: stored.needsReviewOverride ?? undefined,
    autoRecoverFromApiError: stored.autoRecoverFromApiError ?? null,
    uiCollapseState: stored.uiCollapseState ?? undefined,
    parentSessionId: stored.parentSessionId ?? undefined,
    parentRelationship: stored.parentRelationship ?? undefined,
    branchLabel: stored.branchLabel ?? undefined,
    branchCreatedAt: stored.branchCreatedAt ?? undefined,
    // Issue #6918: the manager stamp is store-owned and set once at spawn.
    managerSessionId: stored.managerSessionId ?? null,
    ...(stored.managerStampReason
      ? { managerStampReason: stored.managerStampReason }
      : {}),
    // Issue #7225: the operator-facing mark is store-owned (null: not marked).
    // Carried on every rebuild, or the mark is stored but the turn check never
    // sees it.
    operatorFacing: stored.operatorFacing ?? null,
    protectedSeat: stored.protectedSeat ?? null, // #7405, store-owned like the mark above
    // Issue #6646: the billable switch, present whatever the gate when the
    // node's switch storage is ready (the store leaves both out otherwise, so
    // the record and the summary read "unknown", never "non-billable").
    ...(stored.billable !== undefined ? { billable: stored.billable } : {}),
    ...(stored.billableConfirm !== undefined
      ? { billableConfirm: stored.billableConfirm }
      : {}),
  };
}
