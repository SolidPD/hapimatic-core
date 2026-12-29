// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { ModelMode, PermissionMode } from "@hapi/protocol/types";
import {
  BackgroundAgentsSnapshotSchema,
  ProviderUsageSnapshotMessageSchema,
  type BackgroundAgentsSnapshot,
  type ProviderUsageSnapshotWindow,
} from "@hapi/protocol/schemas";
import type { Store, StoredMessage, StoredSession } from "../../../store";
import { databaseFailed } from "../../../sync/databaseLook";
import type { SyncEvent } from "../../../sync/syncEngine";
import { fitTurnTranscript } from "../../../sync/transcript/transcriptFit";
import type { ErrorLogger } from "../../../logging/errorLogger";
import type {
  TurnOpenEvent,
  TurnFinalizeEvent,
} from "../../../sync/turnLifecycle";
import { extractTodoWriteTodosFromMessageContent } from "../../../sync/todos";
import type { SocketWithData } from "../../socketTypes";
import type { GatedReportKind } from "../../../sync/runnerIdentity";
import type { MessageWriteRetryQueue } from "./messageWriteRetryQueue";
import { safeOn, type SafeOnOptions } from "../safeOn";
import { hasAnswer, type Answer } from "./answer";
import { createReportGate } from "./reportGate";
import {
  CONTEXT_RESET_EVENTS,
  CONTEXT_RESET_META_KEY,
  ContextResetArmRequestSchema,
  ContextResetDisarmSchema,
  ContextResetResultSchema,
  PASTE_NOTE_META_KEY,
  type ContextResetArmRequest,
  type ContextResetArmResult,
  type ContextResetResult,
} from "@hapi/protocol";
import {
  applyConsumedReport,
  type ConsumedReportOutcome,
} from "./consumedCursors";
import {
  type DeferredMessageWrite,
  type Waited,
  HELD_BACK,
  MESSAGE_WRITE_CATEGORY,
  errorMessage,
  isSqliteBusy,
  sqliteErrorContext,
} from "./messageWriteRetryQueue";

type SessionAlivePayload = {
  sid: string;
  time: number;
  thinking?: boolean;
  mode?: "local" | "remote";
  permissionMode?: PermissionMode;
  modelMode?: ModelMode;
  // Issue #2456: live reasoning-effort level → session record → in-session tag.
  effort?: string;
  // Issue #6166: applied effort read back from Claude (`null` = none).
  appliedEffort?: string | null;
  appliedModel?: string;
  appliedForEffort?: string | null;
  // Issue #6169: CLI-reported prompt-cache state (validated in sessionCache).
  promptCache?: unknown;
  // Composer-chip pin integrity: pinned raw model id; `null` = pin cleared.
  rawModel?: string | null;
  resolvedModel?: string;
  contextWindowTokens?: number;
  contextUsedTokens?: number;
  contextPercentage?: number;
  // Issue #7428: the window is an assumption of Claude Code's; whether the
  // session compacts at the setting (both judged in sessionCache).
  contextWindowGuessed?: boolean;
  compactsAtSetting?: boolean;
  // Issue #1647: rate-limited (429 session-limit) state riding the keepAlive
  // runtime. (blockedOnTuiPrompt also flows here untyped at runtime; rateLimited
  // is typed honestly so the handler forward is type-checked.)
  rateLimited?: {
    resetText: string;
    resetAt: number | null;
    since: number;
  } | null;
  // Issue #4383: background-agents snapshot riding the keepAlive runtime (K11 —
  // forwarded whole to syncEngine → sessionCache, which normalises null to absent).
  backgroundAgents?: BackgroundAgentsSnapshot | null;
  // #4194 (Task 3): the consumed watermark's repair copy (SDK launcher only).
  lastConsumedMessageId?: string | null;
};

/** #4194: one consumed report that passed the runner gate, and what came of it. */
export type ConsumedReportEvent = {
  sid: string;
  id: string | null;
  source: "ack" | "keepalive";
  outcome: ConsumedReportOutcome;
};

type SessionEndPayload = {
  sid: string;
  time: number;
};

/**
 * Issue #3809: an OpenAI/codex pacing snapshot resolved to the session's bound
 * account. Forwarded to `ProviderUsageService` (NEVER `turnLifecycle`), so
 * provider usage stays out of turns/history/alerts by construction (D5 = C).
 */
export type ProviderUsageSnapshotEvent = {
  accountUuid: string;
  windows: ProviderUsageSnapshotWindow[];
};

type AccessErrorReason = "namespace-missing" | "access-denied" | "not-found";

type AccessResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: AccessErrorReason };

type ResolveSessionAccess = (sessionId: string) => AccessResult<StoredSession>;

type EmitAccessError = (
  scope: "session" | "machine",
  id: string,
  reason: AccessErrorReason
) => void;

const messageSchema = z.object({
  sid: z.string(),
  message: z.union([z.string(), z.unknown()]),
  localId: z.string().optional(),
});

/**
 * #3631: a successful message write that took at least this long slept on
 * busy_timeout (SQLite's busy ladder resolves at ~100 ms). Logged console-only
 * so the production contention profile is observed rather than assumed.
 */
const BUSY_WAIT_WARN_MS = 250;

const updateMetadataSchema = z.object({
  sid: z.string(),
  expectedVersion: z.number().int(),
  metadata: z.unknown(),
});

const updateStateSchema = z.object({
  sid: z.string(),
  expectedVersion: z.number().int(),
  agentState: z.unknown().nullable(),
});

// Issue #1664 (epic #1662, Sub B): per-turn telemetry payloads. `.passthrough()`
// tolerates the redundant client `kind` discriminator (the event name already
// discriminates) and any future additive field without rejecting the event.
const turnOpenSchema = z
  .object({
    sid: z.string(),
    turnLocalId: z.string(),
    startedAtMs: z.number(),
    ccSessionId: z.string().optional(),
    launcher: z.string().optional(),
    cwd: z.string().optional(),
    transcriptPath: z.string().optional(),
    // Sub D (#1666, CLI-wire git): working-tree state captured by the CLI
    // reporter at turn-open. Optional — a failed local probe sends nothing.
    gitShaStart: z.string().optional(),
    gitBranch: z.string().optional(),
    gitDirty: z.boolean().optional(),
  })
  .passthrough();

const turnFinalizeSchema = z
  .object({
    sid: z.string(),
    turnLocalId: z.string(),
    outcome: z.enum(["completed", "interrupted", "errored"]),
    endedAtMs: z.number(),
    durationMs: z.number(),
    spansSleep: z.boolean().optional(),
    ccSessionId: z.string().optional(),
    transcriptPath: z.string().optional(),
    // Sub D (#1666, CLI-wire git): working-tree state captured by the CLI
    // reporter at turn-finalize. Optional — a dead session sends no finalize.
    gitShaEnd: z.string().optional(),
    interruptOrigin: z.string().optional(),
    gitDirty: z.boolean().optional(),
    // Issue #3352: optional per-turn usage from a non-claude runner. Every field
    // is optional (R4 — an absent cache split is simply omitted, never a 0); the
    // whole block is absent on claude finalizes (R7). `.passthrough()` tolerates
    // any additive field a future runner adds.
    usage: z
      .object({
        modelId: z.string().optional(),
        modelProvider: z.string().optional(),
        tokIn: z.number().optional(),
        tokOut: z.number().optional(),
        tokCacheRead: z.number().optional(),
        tokCacheWrite: z.number().optional(),
        contextUsedTokens: z.number().optional(),
        contextWindowTokens: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * #6559: what the CLI socket's context-reset handlers call on the service
 * (`ContextResetService`). A narrow port so the handlers stay testable.
 */
export interface ContextResetSocketPort {
  arm(
    sessionId: string,
    request: ContextResetArmRequest
  ): Promise<ContextResetArmResult>;
  disarm(sessionId: string, armId: string): boolean;
  recordResult(sessionId: string, result: ContextResetResult): boolean;
}

/** #6559: every context-reset socket payload names its session as `sid`. */
const contextResetSidSchema = z
  .object({ sid: z.string().min(1) })
  .passthrough();

/**
 * The socket's `message` path stores caller-written content with any `meta`, so a
 * key that is the server's alone goes out before the content is stored or
 * rebroadcast. Returns the content unchanged when it carries no such key; never
 * mutates the caller's object.
 */
function stripServerMeta(content: unknown, key: string): unknown {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return content;
  }
  const record = content as Record<string, unknown>;
  const meta = record.meta;
  if (
    !meta ||
    typeof meta !== "object" ||
    Array.isArray(meta) ||
    !Object.prototype.hasOwnProperty.call(meta, key)
  ) {
    return content;
  }
  const { [key]: _dropped, ...restMeta } = meta as Record<string, unknown>;
  return { ...record, meta: restMeta };
}

/** #6559 (binding 2): the reset flag is the server's alone (R9). */
export function stripContextResetMeta(content: unknown): unknown {
  return stripServerMeta(content, CONTEXT_RESET_META_KEY);
}

/** #7908: a paste note says what the page's message box saw, and the hub writes
 *  it; what a program writes over the socket stays "not known". */
export function stripPasteNoteMeta(content: unknown): unknown {
  return stripServerMeta(content, PASTE_NOTE_META_KEY);
}

export type SessionHandlersDeps = {
  store: Store;
  resolveSessionAccess: ResolveSessionAccess;
  emitAccessError: EmitAccessError;
  onSessionAlive?: (payload: SessionAlivePayload) => void;
  onSessionEnd?: (payload: SessionEndPayload) => void;
  onWebappEvent?: (event: SyncEvent) => void;
  onTurnOpen?: (event: TurnOpenEvent) => void;
  onTurnFinalize?: (event: TurnFinalizeEvent) => void;
  /** Issue #3809: an OpenAI/codex pacing snapshot → ProviderUsageService. */
  onProviderUsageSnapshot?: (event: ProviderUsageSnapshotEvent) => void;
  /** #3631: logging channel for the fail-open `message` store write (optional — tests omit). */
  errorLogger?: ErrorLogger | null;
  /** #3631: deferred re-attempt queue for a SQLITE_BUSY message write (ruling D1). */
  messageWriteRetryQueue?: MessageWriteRetryQueue | null;
  /**
   * Issue #6647 (Tasks 6 and 12, R7): the runner identity backstop on four
   * reports. `false` is a drop, in `enforce` only.
   */
  gateReport?: (
    socket: SocketWithData,
    sid: string,
    kind: GatedReportKind
  ) => boolean;
  /** Issue #6647 (Task 12, R5): after a drop was answered, cut its socket off. */
  afterDroppedReport?: (socket: SocketWithData) => void;
  /** #6559: the context-reset service (late-bound; null until constructed). */
  getContextReset?: () => ContextResetSocketPort | null;
  /** #4194: told of each consumed report that passed the runner gate. */
  onMessageConsumed?: (event: ConsumedReportEvent) => void;
};

/**
 * #4657: bounds on a `session-alive` `backgroundAgents` snapshot, never below
 * what the CLI tracker sends (a 50-entry list that keeps the newest 500 running
 * agents and drops the oldest finished first, so max(50, running) entries up to
 * 500; descriptions capped at 200 chars) so a well-formed snapshot always
 * passes, while an oversized one is dropped before it reaches the cache.
 */
export const MAX_BACKGROUND_AGENTS = 500;
export const MAX_BACKGROUND_AGENT_STRING = 10_000;

const BACKGROUND_AGENT_STRING_FIELDS = [
  "id",
  "agentType",
  "description",
  "toolUseId",
  "parentAgentId",
] as const;

export type SanitizedBackgroundAgents =
  | { ok: true; value: BackgroundAgentsSnapshot | null | undefined }
  | { ok: false; reason: string };

/**
 * #4657: validate a CLI-supplied `backgroundAgents` snapshot at the socket
 * boundary. Absent / `null` pass through unchanged (old CLIs omit the field).
 * A snapshot that fails `BackgroundAgentsSnapshotSchema` or the bounds above is
 * rejected with a reason. On success the ORIGINAL object is returned (not the
 * parsed copy), so `.passthrough()` fields and identity are exactly as before.
 */
export function sanitizeBackgroundAgents(
  value: unknown
): SanitizedBackgroundAgents {
  if (value === undefined || value === null) {
    return { ok: true, value };
  }
  const parsed = BackgroundAgentsSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") || "(root)";
    return { ok: false, reason: `${path}: ${issue?.message ?? "invalid"}` };
  }
  const { agents } = parsed.data;
  if (agents.length > MAX_BACKGROUND_AGENTS) {
    return {
      ok: false,
      reason: `agents: ${agents.length} entries exceeds ${MAX_BACKGROUND_AGENTS}`,
    };
  }
  for (let i = 0; i < agents.length; i += 1) {
    const agent = agents[i];
    for (const field of BACKGROUND_AGENT_STRING_FIELDS) {
      const fieldValue = agent[field];
      if (
        typeof fieldValue === "string" &&
        fieldValue.length > MAX_BACKGROUND_AGENT_STRING
      ) {
        return {
          ok: false,
          reason: `agents.${i}.${field}: length ${fieldValue.length} exceeds ${MAX_BACKGROUND_AGENT_STRING}`,
        };
      }
    }
  }
  return { ok: true, value: value as BackgroundAgentsSnapshot };
}

/** #4194: the `message-consumed` payload. */
const consumedEventSchema = z.object({
  sid: z.string().min(1),
  id: z.string().min(1).max(200).nullable(),
});

const misfitNoted = new Set<string>(); // #7854: one quiet line for each session

export function registerSessionHandlers(
  socket: SocketWithData,
  deps: SessionHandlersDeps
): void {
  const {
    store,
    resolveSessionAccess,
    emitAccessError,
    onSessionAlive,
    onSessionEnd,
    onWebappEvent,
    onTurnOpen,
    onTurnFinalize,
    onProviderUsageSnapshot,
    errorLogger,
    messageWriteRetryQueue,
    getContextReset,
    onMessageConsumed,
  } = deps;

  // #3726: every listener below is put on with `safeOn`; a throw ends there.
  const net: SafeOnOptions = { errorLogger };

  // Issue #6647 (Tasks 6 and 12, R7, R11): the runner identity backstop, after
  // a handler's access check; fail-open (`reportGate.ts`, #6974 Task 3).
  const { gate, dropped } = createReportGate(
    socket,
    deps.gateReport,
    deps.afterDroppedReport
  );

  // #6559 (binding 3): the context-reset events. Each is accepted only for the
  // session this socket declared at its handshake (`socket.data.cliSessionId`),
  // whatever `sid` the payload names; a result is further accepted by the
  // service only for a `firing` row with that arm id. FAIL-OPEN like the turn
  // handlers: a throw or a rejection is caught here, and the arm handler always
  // answers its ack, because the wrapper's tool is waiting on it.
  const contextResetSessionOf = (data: unknown): string | null => {
    const parsed = contextResetSidSchema.safeParse(data);
    if (!parsed.success) return null;
    const declared = socket.data.cliSessionId;
    return declared && declared === parsed.data.sid ? declared : null;
  };
  const warnContextReset = (
    message: string,
    sid: string | null,
    extra?: Record<string, unknown>
  ): void => {
    try {
      errorLogger?.warn(`context-reset socket: ${message}`, {
        category: "context-reset",
        sessionId: sid,
        context: extra ?? null,
      });
    } catch {
      // never let a logging failure reach the socket
    }
  };

  safeOn(
    socket,
    CONTEXT_RESET_EVENTS.arm,
    net,
    (data: unknown, cb?: (answer: ContextResetArmResult) => void) => {
      const answer = (result: ContextResetArmResult): void => {
        try {
          if (typeof cb === "function") cb(result);
        } catch {
          // fail-open
        }
      };
      try {
        const sid = contextResetSessionOf(data);
        if (!sid) {
          warnContextReset("arm refused: not the socket's own session", null);
          answer({ armed: false });
          return;
        }
        const request = ContextResetArmRequestSchema.safeParse(data);
        const service = getContextReset?.() ?? null;
        if (!request.success || !service) {
          answer({ armed: false });
          return;
        }
        // #6974 (O3, C1): the backstop; a dropped arm reads as not armed.
        if (!gate(sid, "context-reset:arm")) {
          answer({ armed: false });
          dropped();
          return;
        }
        service
          .arm(sid, request.data)
          .then(answer)
          .catch(error => {
            warnContextReset("arm failed", sid, { error: errorMessage(error) });
            answer({ armed: false });
          });
      } catch (error) {
        warnContextReset("arm handler failed", null, {
          error: errorMessage(error),
        });
        answer({ armed: false });
      }
    }
  );

  safeOn(socket, CONTEXT_RESET_EVENTS.disarm, net, (data: unknown) => {
    try {
      const sid = contextResetSessionOf(data);
      if (!sid) {
        warnContextReset("disarm refused: not the socket's own session", null);
        return;
      }
      const parsed = ContextResetDisarmSchema.safeParse(data);
      if (!parsed.success) return;
      if (!gate(sid, "context-reset:disarm")) {
        dropped();
        return;
      }
      getContextReset?.()?.disarm(sid, parsed.data.armId);
    } catch (error) {
      warnContextReset("disarm handler failed", null, {
        error: errorMessage(error),
      });
    }
  });

  safeOn(socket, CONTEXT_RESET_EVENTS.result, net, (data: unknown) => {
    try {
      const sid = contextResetSessionOf(data);
      if (!sid) {
        warnContextReset("result refused: not the socket's own session", null);
        return;
      }
      const parsed = ContextResetResultSchema.safeParse(data);
      if (!parsed.success) {
        // ROUND RV10 item 8: a firing row would wait out its deadline for a
        // result that came and was dropped, so the drop is one line. The keys
        // and the parse issues, not the values.
        warnContextReset("result refused: malformed payload", sid, {
          keys:
            data && typeof data === "object"
              ? Object.keys(data as Record<string, unknown>)
              : typeof data,
          issues: parsed.error.issues.map(
            issue => `${issue.path.join(".") || "(root)"}: ${issue.message}`
          ),
        });
        return;
      }
      if (!gate(sid, "context-reset:result")) {
        dropped();
        return;
      }
      getContextReset?.()?.recordResult(sid, parsed.data);
    } catch (error) {
      warnContextReset("result handler failed", null, {
        error: errorMessage(error),
      });
    }
  });

  // Issue #1664 (epic #1662, Sub B): per-turn telemetry boundaries. Both
  // handlers are FAIL-OPEN (R8) — a malformed/unknown payload is dropped
  // silently (tolerant Zod parse, no access-error noise) and any handler throw
  // is one line of the net's (#3726). Turn telemetry is a rebuildable index and, since #6559, also
  // decides a pending context reset, so both events pass the runner identity
  // backstop (#6974 O2). The server (turnLifecycle) allocates `seq`.
  // #6974 O7 (Task 4a; Matt Starfield's answer T1, 2026-11-26): a turn event
  // must name the sending socket's own session, its handshake session (set
  // only after the access check passed at the connection, as for the reset
  // events), and pass the access check. A refused event is dropped silently
  // for the socket, with one warning in its own category; never
  // `runner-identity-report`, whose bucket K3 keeps for the gate. In every mode.
  const turnEventRefused = (event: string, sid: string): boolean => {
    const declared = socket.data.cliSessionId ?? null;
    const own = declared !== null && declared === sid;
    if (own && resolveSessionAccess(sid).ok) return false;
    const why =
      declared === null
        ? "the socket declared no session"
        : own
          ? "no access"
          : "not the socket's own session";
    try {
      // The payload's sid is unbounded: log a bounded prefix and its length.
      errorLogger?.warn(`turn socket: ${event} refused: ${why}`, {
        category: "turn-socket",
        sessionId: declared,
        context: { event, sid: sid.slice(0, 64), sidLength: sid.length },
      });
    } catch {
      // never let a logging failure reach the socket
    }
    return true;
  };

  // Issue #7854: a session takes only helper messages that fit it; what an older
  // session's program sends on is asked once more here. The turn itself is kept.
  const fitting = (
    event: string,
    turn: { sid: string; ccSessionId?: string; transcriptPath?: string }
  ): { ccSessionId?: string; transcriptPath?: string } => {
    const { misfit, ...fit } = fitTurnTranscript(turn);
    if (misfit && !misfitNoted.has(turn.sid)) {
      misfitNoted.add(turn.sid);
      errorLogger?.info(`turn socket: ${event} does not fit: ${misfit}`, {
        category: "turn-socket",
        sessionId: turn.sid,
      });
    }
    return fit;
  };

  safeOn(socket, "turn:open", net, (data: unknown) => {
    const parsed = turnOpenSchema.safeParse(data);
    if (!parsed.success) return;
    if (turnEventRefused("turn:open", parsed.data.sid)) return;
    if (!gate(parsed.data.sid, "turn:open")) {
      dropped();
      return;
    }
    const fit = fitting("turn:open", parsed.data);
    onTurnOpen?.({
      sid: parsed.data.sid,
      turnLocalId: parsed.data.turnLocalId,
      startedAtMs: parsed.data.startedAtMs,
      ccSessionId: fit.ccSessionId,
      launcher: parsed.data.launcher,
      cwd: parsed.data.cwd,
      transcriptPath: fit.transcriptPath,
      gitShaStart: parsed.data.gitShaStart,
      gitBranch: parsed.data.gitBranch,
      gitDirty: parsed.data.gitDirty,
    });
  });

  safeOn(socket, "turn:finalize", net, (data: unknown) => {
    const parsed = turnFinalizeSchema.safeParse(data);
    if (!parsed.success) return;
    if (turnEventRefused("turn:finalize", parsed.data.sid)) return;
    if (!gate(parsed.data.sid, "turn:finalize")) {
      dropped();
      return;
    }
    const fit = fitting("turn:finalize", parsed.data);
    onTurnFinalize?.({
      sid: parsed.data.sid,
      turnLocalId: parsed.data.turnLocalId,
      outcome: parsed.data.outcome,
      endedAtMs: parsed.data.endedAtMs,
      durationMs: parsed.data.durationMs,
      spansSleep: parsed.data.spansSleep,
      ccSessionId: fit.ccSessionId,
      transcriptPath: fit.transcriptPath,
      gitShaEnd: parsed.data.gitShaEnd,
      interruptOrigin: parsed.data.interruptOrigin,
      gitDirty: parsed.data.gitDirty,
      // Issue #3352: forward the optional non-claude usage block (undefined on
      // claude → the finalize seam's cliUsageStep no-ops).
      usage: parsed.data.usage,
    });
  });

  // Issue #3809: OpenAI/codex pacing-snapshot carrier. FAIL-OPEN (mirrors the
  // two turn:* siblings) — a malformed/unknown payload or an unattributable
  // session is dropped silently (no access-error noise). The snapshot is
  // attributed to the session's bound account (session.metadata.accountUuid —
  // the SAME key turnEnrichment stamps on turns.account_id, so OpenAI snapshots
  // and the Google turn-counter key identically) and forwarded to
  // ProviderUsageService, NEVER turnLifecycle — so provider usage stays out of
  // turns/history/alerts by construction (D5 = C).
  safeOn(socket, "provider-usage-snapshot", net, (data: unknown) => {
    const parsed = ProviderUsageSnapshotMessageSchema.safeParse(data);
    if (!parsed.success) return;
    const access = resolveSessionAccess(parsed.data.sid);
    if (!access.ok) return;
    // session.metadata is the loosely-typed store blob; accountUuid is the SAME
    // field turnEnrichment reads (turnEnrichment.ts: `m?.accountUuid`).
    const accountUuid = (
      access.value.metadata as { accountUuid?: string } | null | undefined
    )?.accountUuid;
    if (!accountUuid) return; // host-credential codex session: nothing to attribute
    if (!gate(parsed.data.sid, "provider-usage-snapshot")) {
      dropped();
      return;
    }
    onProviderUsageSnapshot?.({
      accountUuid,
      windows: parsed.data.windows,
    });
  });

  // #3631: a store write that throws inside this socket.io listener is uncaught at
  // the process level (the server installs no uncaughtException handler) and exits
  // the server — 10 prod crashes on 2026-09-08 came from a SQLITE_BUSY thrown by
  // addMessage below. The listener is now exception-safe, modelled on the two
  // fail-open turn:* siblings above, with one difference (ruling D1): a busy write
  // is not dropped but handed to `messageWriteRetryQueue`, which re-attempts it off
  // the socket path and publishes with the REAL persisted seq. NEVER throw back to
  // the socket, and NEVER perform a store write inside a catch (error_logs lives on
  // the same contended connection; ErrorLogger guards its own persist).
  // `persist: false` = console (+ Sentry) only. A persisted error_logs row is an
  // autocommit INSERT on the SAME hapi.db connection: inside a held-lock window it
  // would block the event loop for up to busy_timeout again and then fail, so a
  // BUSY event is never persisted from here — the drainer writes the durable row
  // once the deferred write lands (lock free) or is finally dropped.
  const logMessageWrite = (
    severity: "error" | "warn",
    message: string,
    sid: string | null,
    context: Record<string, unknown>,
    persist = true
  ): void => {
    try {
      errorLogger?.[severity](message, {
        category: MESSAGE_WRITE_CATEGORY,
        sessionId: sid,
        context,
        persist,
      });
    } catch {
      // never let a logging failure surface to the socket
    }
  };

  // Post-write fan-out for a LANDED row: todo extraction, the `update` broadcast
  // and the `message-received` webapp event. Shared by the synchronous path and
  // the deferred-retry drainer, so both publish the same shape from the real seq.
  const publishStoredMessage = (
    sid: string,
    namespace: string,
    content: unknown,
    msg: StoredMessage,
    waited: Waited = {}
  ): void => {
    // The todo index is ancillary: its write failing must not suppress the
    // broadcast of a message that has already been persisted.
    try {
      const todos = extractTodoWriteTodosFromMessageContent(content);
      if (todos) {
        const updated = store.sessions.setSessionTodos(
          sid,
          todos,
          msg.createdAt,
          namespace
        );
        if (updated) {
          onWebappEvent?.({
            type: "session-updated",
            sessionId: sid,
            data: { sid },
          });
        }
      }
    } catch (error) {
      logMessageWrite(
        "warn",
        `session todo update failed after message ${msg.id} landed: ${errorMessage(error)}`,
        sid,
        { ...sqliteErrorContext(error), messageId: msg.id, seq: msg.seq }
      );
    }

    const update = {
      id: msg.id,
      seq: Date.now(),
      createdAt: Date.now(),
      body: {
        t: "new-message" as const,
        sid,
        message: {
          id: msg.id,
          seq: msg.seq,
          createdAt: msg.createdAt,
          localId: msg.localId,
          content: msg.content,
        },
      },
    };
    socket.to(`session:${sid}`).emit("update", update);

    onWebappEvent?.({
      type: "message-received",
      sessionId: sid,
      message: {
        id: msg.id,
        seq: msg.seq,
        localId: msg.localId,
        content: msg.content,
        createdAt: msg.createdAt,
        ...waited,
      },
    });
  };

  const handleMessage = (data: unknown): void => {
    const parsed = messageSchema.safeParse(data);
    if (!parsed.success) {
      return;
    }

    const { sid, localId } = parsed.data;
    const raw = parsed.data.message;

    // #6559 (binding 2) and #7908: strip the server's own keys, the reset flag
    // and the paste note, from socket-written content.
    const content = stripPasteNoteMeta(
      stripContextResetMeta(
        typeof raw === "string"
          ? (() => {
              try {
                return JSON.parse(raw) as unknown;
              } catch {
                return raw;
              }
            })()
          : raw
      )
    );

    // Extract generatedAt from message meta for chronological ordering (Issue #952)
    let generatedAt: number | undefined;
    if (content && typeof content === "object" && "meta" in content) {
      const meta = (content as Record<string, unknown>).meta;
      if (meta && typeof meta === "object" && "generatedAt" in meta) {
        const ts = (meta as Record<string, unknown>).generatedAt;
        if (typeof ts === "number" && ts > 0) {
          generatedAt = ts;
        }
      }
    }

    const sessionAccess = resolveSessionAccess(sid);
    if (!sessionAccess.ok) {
      emitAccessError("session", sid, sessionAccess.reason);
      return;
    }
    // #6974 (O1, M1): the backstop, before the write and its broadcast.
    if (!gate(sid, "message")) {
      dropped();
      return;
    }
    const session = sessionAccess.value;
    const namespace = session.namespace;
    const writeMessage = (): StoredMessage =>
      store.messages.addMessage(sid, content, localId, generatedAt);

    let msg: StoredMessage;
    const startedAt = performance.now();
    const cameAt = Date.now();
    try {
      // ONE blocking attempt (ruling D1): addMessage runs BEGIN IMMEDIATE, so a
      // contended write sleeps the event loop up to busy_timeout (5 s, connection-
      // wide) before throwing SQLITE_BUSY — a synchronous retry loop here would
      // multiply that stall across the whole server.
      msg = writeMessage();
    } catch (error) {
      databaseFailed(error);
      const waitedMs = Math.round(performance.now() - startedAt);
      const busy = isSqliteBusy(error);
      // #8191: a held one counts from when it was written, because it can have come late
      // over the line. A stamp still to come (the clock went back on the way) says only
      // that it is old: 1.12.1 lost every held one.
      const age = cameAt - (generatedAt ?? cameAt);
      const writtenAt = age < 0 ? 0 : startedAt - age;
      const op: DeferredMessageWrite = {
        sid,
        localId: localId ?? null,
        write: writeMessage,
        // #8191: it waited; when it was taken in goes along.
        publish: (msg, waited) =>
          publishStoredMessage(sid, namespace, content, msg, {
            [waited]: waited === HELD_BACK ? writtenAt : startedAt,
          }),
        content,
        generatedAt,
      };
      // #8019: a full disk, or one that takes no writing, gives no message up.
      if (!busy && messageWriteRetryQueue?.refused(op, error)) return;
      const deferred = busy && messageWriteRetryQueue != null;
      // A busy failure means the lock is STILL held → console-only (see
      // logMessageWrite). A non-busy failure is persisted: it is not a lock event.
      logMessageWrite(
        deferred ? "warn" : "error",
        `message write ${deferred ? "deferred" : "failed"} for session ${sid} after ${waitedMs} ms: ${errorMessage(error)}`,
        sid,
        {
          ...sqliteErrorContext(error),
          localId: localId ?? null,
          generatedAt: generatedAt ?? null,
          waitedMs,
          busy,
          deferred,
          queueDepthBefore: messageWriteRetryQueue?.queueDepth ?? null,
        },
        !busy
      );
      if (busy && messageWriteRetryQueue) {
        messageWriteRetryQueue.enqueue(op);
      }
      return;
    }
    const waitedMs = Math.round(performance.now() - startedAt);
    if (waitedMs >= BUSY_WAIT_WARN_MS) {
      // Observability for the prod hold profile: a write that succeeded only after
      // sleeping on busy_timeout. Console-only — the lock may still be contended.
      logMessageWrite(
        "warn",
        `message write waited ${waitedMs} ms on busy_timeout for session ${sid} (landed, seq ${msg.seq})`,
        sid,
        { waitedMs, localId: localId ?? null, seq: msg.seq },
        false
      );
    }
    publishStoredMessage(sid, namespace, content, msg);
  };

  safeOn(socket, "message", net, (data: unknown) => {
    try {
      handleMessage(data);
    } catch (error) {
      // Last-resort net for anything outside the write itself (parse, access
      // resolution, broadcast) — fail-open, never throw back to the socket.
      databaseFailed(error);
      logMessageWrite(
        "error",
        `socket message listener failed: ${errorMessage(error)}`,
        null,
        sqliteErrorContext(error)
      );
    }
  });

  safeOn(
    socket,
    "update-metadata",
    net,
    (data: unknown, cb?: (answer: unknown) => void) => {
      if (!hasAnswer(socket, "update-metadata", cb)) return;
      const parsed = updateMetadataSchema.safeParse(data);
      if (!parsed.success) {
        cb({ result: "error" });
        return;
      }

      const { sid, metadata, expectedVersion } = parsed.data;
      const sessionAccess = resolveSessionAccess(sid);
      if (!sessionAccess.ok) {
        cb({ result: "error", reason: sessionAccess.reason });
        return;
      }
      if (!gate(sid, "update-metadata")) {
        // R7, K6: success-shaped with the stored value, so an older CLI's
        // retry ends; a newer CLI reads `superseded`.
        cb({
          result: "success",
          version: sessionAccess.value.metadataVersion,
          metadata: sessionAccess.value.metadata,
          superseded: true,
        });
        dropped();
        return;
      }

      const result = store.sessions.updateSessionMetadata(
        sid,
        metadata,
        expectedVersion,
        sessionAccess.value.namespace
      );
      if (result.result === "success") {
        cb({
          result: "success",
          version: result.version,
          metadata: result.value,
        });
      } else if (result.result === "version-mismatch") {
        cb({
          result: "version-mismatch",
          version: result.version,
          metadata: result.value,
        });
      } else {
        cb({ result: "error" });
      }

      if (result.result === "success") {
        const update = {
          id: randomUUID(),
          seq: Date.now(),
          createdAt: Date.now(),
          body: {
            t: "update-session" as const,
            sid,
            // #7812: the stored value, not the one that came in.
            metadata: { version: result.version, value: result.value },
            agentState: null,
          },
        };
        socket.to(`session:${sid}`).emit("update", update);
        onWebappEvent?.({
          type: "session-updated",
          sessionId: sid,
          data: { sid },
        });
      }
    }
  );

  safeOn(socket, "update-state", net, (data: unknown, cb?: Answer) => {
    if (!hasAnswer(socket, "update-state", cb)) return;
    const parsed = updateStateSchema.safeParse(data);
    if (!parsed.success) {
      cb({ result: "error" });
      return;
    }

    const { sid, agentState, expectedVersion } = parsed.data;
    const sessionAccess = resolveSessionAccess(sid);
    if (!sessionAccess.ok) {
      cb({ result: "error", reason: sessionAccess.reason });
      return;
    }
    if (!gate(sid, "update-state")) {
      // R7, K6: as for update-metadata above.
      cb({
        result: "success",
        version: sessionAccess.value.agentStateVersion,
        agentState: sessionAccess.value.agentState,
        superseded: true,
      });
      dropped();
      return;
    }

    const result = store.sessions.updateSessionAgentState(
      sid,
      agentState,
      expectedVersion,
      sessionAccess.value.namespace
    );
    if (result.result === "success") {
      cb({
        result: "success",
        version: result.version,
        agentState: result.value,
      });
    } else if (result.result === "version-mismatch") {
      cb({
        result: "version-mismatch",
        version: result.version,
        agentState: result.value,
      });
    } else {
      cb({ result: "error" });
    }

    if (result.result === "success") {
      const update = {
        id: randomUUID(),
        seq: Date.now(),
        createdAt: Date.now(),
        body: {
          t: "update-session" as const,
          sid,
          metadata: null,
          agentState: { version: result.version, value: agentState },
        },
      };
      socket.to(`session:${sid}`).emit("update", update);
      onWebappEvent?.({
        type: "session-updated",
        sessionId: sid,
        data: { sid },
      });
    }
  });

  // #4194 (Task 3): one consumed report into the Store-keyed cursor (memory
  // only, never throws), then the observer. Kept apart from the store write
  // rules of #3631: nothing here writes the database.
  const consumedReport = (
    sid: string,
    id: string | null,
    source: "ack" | "keepalive"
  ): void => {
    const outcome = applyConsumedReport(
      store,
      sid,
      socket.data.runnerKey,
      id,
      source,
      {
        socketSessionId: socket.data.sessionId,
        recordKey: () => {
          const namespace = socket.data.namespace;
          return namespace
            ? (store.sessions.getRunnerRecord(sid, namespace)?.runnerKey ??
                null)
            : null;
        },
      }
    );
    if (outcome !== "applied") {
      try {
        errorLogger?.debug(`consumed report ${outcome}`, {
          category: "message-consumed",
          sessionId: sid,
          context: { source },
          persist: false,
        });
      } catch {
        // never let a logging failure reach the socket
      }
    }
    onMessageConsumed?.({ sid, id, source, outcome });
  };

  // #4194 (Task 3): the wrapper's consumed watermark after a real push. Gated
  // like every report, then taken only from the cursor's own runner key.
  // A failure is the net's one line; the next keepalive repairs the cursor.
  safeOn(socket, "message-consumed", net, (data: unknown) => {
    const parsed = consumedEventSchema.safeParse(data);
    if (!parsed.success) return;
    const { sid, id } = parsed.data;
    const sessionAccess = resolveSessionAccess(sid);
    if (!sessionAccess.ok) {
      emitAccessError("session", sid, sessionAccess.reason);
      return;
    }
    if (!gate(sid, "message-consumed")) {
      dropped();
      return;
    }
    consumedReport(sid, id, "ack");
  });

  // #4657: sessions whose malformed `backgroundAgents` was already warned about
  // on this socket — the CLI resends its keepalive every 2 s, so warn once.
  const warnedBackgroundAgents = new Set<string>();

  // #4657: FAIL-OPEN like its siblings. A throw here is uncaught at the process
  // level and exits the server (#3631), and the CLI resends every 2 s, so a bad
  // payload would crash-loop the hub. The `backgroundAgents` field is validated
  // at this boundary; an invalid one is dropped (the badge clears exactly as for
  // an absent field) and the rest of the keepalive is processed normally. No
  // store write may happen in the catch, hence `persist: false` (#3631).
  safeOn(socket, "session-alive", net, (data: SessionAlivePayload) => {
    let sid: string | null = null;
    try {
      if (
        !data ||
        typeof data.sid !== "string" ||
        typeof data.time !== "number"
      ) {
        return;
      }
      sid = data.sid;
      const sessionAccess = resolveSessionAccess(data.sid);
      if (!sessionAccess.ok) {
        emitAccessError("session", data.sid, sessionAccess.reason);
        return;
      }
      if (!gate(data.sid, "session-alive")) {
        dropped();
        return;
      }
      let payload = data;
      const agents = sanitizeBackgroundAgents(data.backgroundAgents);
      if (!agents.ok) {
        payload = { ...data, backgroundAgents: undefined };
        if (!warnedBackgroundAgents.has(data.sid)) {
          warnedBackgroundAgents.add(data.sid);
          errorLogger?.warn(
            "dropped malformed backgroundAgents on session-alive",
            {
              category: "session-alive",
              sessionId: data.sid,
              context: { reason: agents.reason },
              persist: false,
            }
          );
        }
      }
      // #4194 (Task 3): the keepalive's repair copy of the consumed watermark;
      // a key that is absent (an older CLI, a tmux or pty process) changes nothing.
      if (
        typeof data.lastConsumedMessageId === "string" ||
        data.lastConsumedMessageId === null
      ) {
        consumedReport(data.sid, data.lastConsumedMessageId, "keepalive");
      }
      onSessionAlive?.(payload);
    } catch (err) {
      try {
        errorLogger?.error("session-alive handler failed", {
          category: "session-alive",
          sessionId: sid,
          context: { error: errorMessage(err) },
          persist: false,
        });
      } catch {
        // never let a logging failure surface to the socket
      }
    }
  });

  // #3726: sent once and never again, so no write on its way may lose the end:
  // the cache takes it in whatever its own write does (`storeServerTime`).
  safeOn(socket, "session-end", net, (data: SessionEndPayload) => {
    if (
      !data ||
      typeof data.sid !== "string" ||
      typeof data.time !== "number"
    ) {
      return;
    }
    const sessionAccess = resolveSessionAccess(data.sid);
    if (!sessionAccess.ok) {
      emitAccessError("session", data.sid, sessionAccess.reason);
      return;
    }
    if (!gate(data.sid, "session-end")) {
      dropped();
      return;
    }
    // #3478: forward only the typed fields. `respawn` / `archived` are
    // server-side facts (set by archiveSession); a CLI socket that sent them
    // could otherwise skip a real loop-cron pause or arm the #678 archive guard.
    onSessionEnd?.({ sid: data.sid, time: data.time });
  });
}
