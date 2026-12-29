// SPDX-License-Identifier: AGPL-3.0-only
import type { ModelMode, PermissionMode } from "@hapi/protocol/types";
import type { BackgroundAgentsSnapshot } from "@hapi/protocol/schemas";
import type { Store, StoredMachine, StoredSession } from "../../../store";
import type { RpcRegistry } from "../../rpcRegistry";
import type { SyncEvent } from "../../../sync/syncEngine";
import type {
  TurnOpenEvent,
  TurnFinalizeEvent,
} from "../../../sync/turnLifecycle";
import type { TerminalRegistry } from "../../terminalRegistry";
import type { ClaudePtyRegistry } from "../../claudePtyRegistry";
import type { SocketServer, SocketWithData } from "../../socketTypes";
import type { ErrorLogger } from "../../../logging/errorLogger";
import type { MessageWriteRetryQueue } from "./messageWriteRetryQueue";
import type { ContextResetSocketPort } from "./sessionHandlers";
import { safeOn } from "../safeOn";
import { hasAnswer } from "./answer";
import { recordFirstCliConnect } from "./cliConnectFloors";
import { registerMachineHandlers } from "./machineHandlers";
import { registerRpcHandlers } from "./rpcHandlers";
import {
  registerSessionHandlers,
  type ProviderUsageSnapshotEvent,
} from "./sessionHandlers";
import {
  cleanupTerminalHandlers,
  registerTerminalHandlers,
} from "./terminalHandlers";
import {
  cleanupClaudePtyCliHandlers,
  registerClaudePtyCliHandlers,
} from "./claudePtyHandlers";
import type { RunnerIdentity } from "../../../sync/runnerIdentity";
import type { AfterDroppedReportFn, GateReportFn } from "./reportGate";
import type { ConsumedReportEvent } from "./sessionHandlers";

type SessionAlivePayload = {
  sid: string;
  time: number;
  thinking?: boolean;
  mode?: "local" | "remote";
  permissionMode?: PermissionMode;
  modelMode?: ModelMode;
  // Issue #2456: live reasoning-effort level riding the keepAlive tick.
  effort?: string;
  // Issue #6166: applied effort read back from Claude (`null` = none).
  appliedEffort?: string | null;
  appliedModel?: string;
  appliedForEffort?: string | null;
  // Issue #6169: CLI-reported prompt-cache state (validated in sessionCache).
  promptCache?: unknown;
  resolvedModel?: string;
  contextWindowTokens?: number;
  contextUsedTokens?: number;
  contextPercentage?: number;
  // Issue #7428: the window is an assumption of Claude Code's; whether the
  // session compacts at the setting (both judged in sessionCache).
  contextWindowGuessed?: boolean;
  compactsAtSetting?: boolean;
  // Issue #4383: background-agents snapshot forwarded whole (K11).
  backgroundAgents?: BackgroundAgentsSnapshot | null;
  // #4194 (Task 3): the consumed watermark's repair copy (SDK launcher only).
  lastConsumedMessageId?: string | null;
};

type SessionEndPayload = {
  sid: string;
  time: number;
};

type MachineAlivePayload = {
  machineId: string;
  time: number;
};

/** #7526: told of a connection, answers what its first heartbeat sets off. */
export type OnSessionConnected = (
  sessionId: string,
  runnerKey?: string
) => (() => boolean) | undefined;

export type CliHandlersDeps = {
  io: SocketServer;
  store: Store;
  rpcRegistry: RpcRegistry;
  terminalRegistry: TerminalRegistry;
  claudePtyRegistry: ClaudePtyRegistry;
  onSessionAlive?: (payload: SessionAlivePayload) => void;
  onSessionEnd?: (payload: SessionEndPayload) => void;
  onMachineAlive?: (payload: MachineAlivePayload) => void;
  onWebappEvent?: (event: SyncEvent) => void;
  onArchiveSession?: (sessionId: string) => void;
  /**
   * #7526: a session's process connected, and is in its room. What it answers is
   * run after each heartbeat on this connection, until it returns true.
   */
  onSessionConnected?: OnSessionConnected;
  onTurnOpen?: (event: TurnOpenEvent) => void;
  onTurnFinalize?: (event: TurnFinalizeEvent) => void;
  /** Issue #3809: an OpenAI/codex pacing snapshot → ProviderUsageService. */
  onProviderUsageSnapshot?: (event: ProviderUsageSnapshotEvent) => void;
  /** #3631: logging channel for the fail-open session `message` store write. */
  errorLogger?: ErrorLogger | null;
  /** #3631: deferred re-attempt queue for a SQLITE_BUSY message write (ruling D1). */
  messageWriteRetryQueue?: MessageWriteRetryQueue | null;
  /** Issue #6647: the runner identity registry (absent: no identity step). */
  runnerIdentity?: RunnerIdentity | null;
  /** #6559: the context-reset service (late-bound; null until constructed). */
  getContextReset?: () => ContextResetSocketPort | null;
  /** #4194: told of each consumed report that passed the runner gate. */
  onMessageConsumed?: (event: ConsumedReportEvent) => void;
};

/**
 * Grace timers for CLI socket disconnects. When a CLI socket disconnects,
 * we wait 30s before the hub asks what runs in the session's window and, when it
 * has ended, archives it (#7582) — the CLI may reconnect (e.g., during context
 * compaction or brief network drops). (Issue #849)
 */
const disconnectGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const DISCONNECT_GRACE_MS = 30_000;

type AccessErrorReason = "namespace-missing" | "access-denied" | "not-found";

type AccessResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: AccessErrorReason };

export function registerCliHandlers(
  socket: SocketWithData,
  deps: CliHandlersDeps
): void {
  const {
    io,
    store,
    rpcRegistry,
    terminalRegistry,
    claudePtyRegistry,
    onSessionAlive,
    onSessionEnd,
    onMachineAlive,
    onWebappEvent,
    errorLogger,
  } = deps;
  const terminalNamespace = io.of("/terminal");
  const claudePtyNamespace = io.of("/claude-pty");
  const namespace =
    typeof socket.data.namespace === "string" ? socket.data.namespace : null;

  const resolveSessionAccess = (
    sessionId: string
  ): AccessResult<StoredSession> => {
    if (!namespace) {
      return { ok: false, reason: "namespace-missing" };
    }
    const session = store.sessions.getSessionByNamespace(sessionId, namespace);
    if (session) {
      return { ok: true, value: session };
    }
    if (store.sessions.getSession(sessionId)) {
      return { ok: false, reason: "access-denied" };
    }
    return { ok: false, reason: "not-found" };
  };

  const resolveMachineAccess = (
    machineId: string
  ): AccessResult<StoredMachine> => {
    if (!namespace) {
      return { ok: false, reason: "namespace-missing" };
    }
    const machine = store.machines.getMachineByNamespace(machineId, namespace);
    if (machine) {
      return { ok: true, value: machine };
    }
    if (store.machines.getMachine(machineId)) {
      return { ok: false, reason: "access-denied" };
    }
    return { ok: false, reason: "not-found" };
  };

  const auth = socket.handshake.auth as Record<string, unknown> | undefined;
  const sessionId = typeof auth?.sessionId === "string" ? auth.sessionId : null;
  let firstHeartbeat: ReturnType<OnSessionConnected>;
  if (sessionId && resolveSessionAccess(sessionId).ok) {
    socket.join(`session:${sessionId}`);
    // #6559 (binding 3): the handshake session, the only one this socket may
    // arm, disarm or report a context reset for.
    socket.data.cliSessionId = sessionId;
    // #4682 (R15): the floor an old wrapper's from-zero backfill is served
    // from. This listener runs before any packet from the client is
    // processed, so the floor never includes the client's flushed buffered
    // writes. Never throws.
    recordFirstCliConnect(store, sessionId);

    // Cancel any pending disconnect grace timer — this session reconnected. (Issue #849)
    const pendingTimer = disconnectGraceTimers.get(sessionId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      disconnectGraceTimers.delete(sessionId);
    }

    // Issue #6647 (Task 6, R5, R15): an accepted socket joined the room. Clears
    // the cut-off mark in every mode; in PR1 it counts what a cut would hit.
    try {
      deps.runnerIdentity?.socketConnected(socket, sessionId);
    } catch {
      // Fail open (R11): nothing on the connection path may throw.
    }
    firstHeartbeat = deps.onSessionConnected?.(
      sessionId,
      socket.data.runnerKey
    );
  }

  const machineId = typeof auth?.machineId === "string" ? auth.machineId : null;
  if (machineId && resolveMachineAccess(machineId).ok) {
    socket.join(`machine:${machineId}`);
  }

  const emitAccessError = (
    scope: "session" | "machine",
    id: string,
    reason: AccessErrorReason
  ) => {
    const message =
      reason === "access-denied"
        ? `${scope} access denied`
        : reason === "not-found"
          ? `${scope} not found`
          : "Namespace missing";
    socket.emit("error", { message, code: reason, scope, id });
  };

  // Issue #6647 / #6974 (Task 5): one pair of backstop closures for every
  // handler file that asks the gate.
  const gateReport: GateReportFn | undefined = deps.runnerIdentity
    ? (s, sid, kind) => deps.runnerIdentity?.gateReport(s, sid, kind) ?? true
    : undefined;
  const afterDroppedReport: AfterDroppedReportFn | undefined =
    deps.runnerIdentity
      ? s => deps.runnerIdentity?.afterDroppedReport(s)
      : undefined;

  registerRpcHandlers(socket, rpcRegistry, errorLogger);
  registerSessionHandlers(socket, {
    store,
    resolveSessionAccess,
    emitAccessError,
    onSessionAlive: payload => {
      onSessionAlive?.(payload);
      if (payload.sid !== sessionId) return;
      if (firstHeartbeat?.()) firstHeartbeat = undefined;
    },
    onSessionEnd,
    onWebappEvent,
    onTurnOpen: deps.onTurnOpen,
    onTurnFinalize: deps.onTurnFinalize,
    onProviderUsageSnapshot: deps.onProviderUsageSnapshot,
    errorLogger,
    messageWriteRetryQueue: deps.messageWriteRetryQueue,
    gateReport,
    afterDroppedReport,
    getContextReset: deps.getContextReset,
    onMessageConsumed: deps.onMessageConsumed,
  });
  registerMachineHandlers(socket, {
    store,
    resolveMachineAccess,
    emitAccessError,
    onMachineAlive,
    onWebappEvent,
    errorLogger,
  });
  registerTerminalHandlers(socket, {
    terminalRegistry,
    terminalNamespace,
    resolveSessionAccess,
    emitAccessError,
    errorLogger,
  });
  registerClaudePtyCliHandlers(socket, {
    claudePtyRegistry,
    claudePtyNamespace,
    resolveSessionAccess,
    emitAccessError,
    gateReport,
    afterDroppedReport,
    errorLogger,
  });

  safeOn(socket, "ping", { errorLogger }, (...args: unknown[]) => {
    const answer = args.at(-1);
    if (hasAnswer(socket, "ping", answer)) answer();
  });

  safeOn(socket, "disconnect", { errorLogger }, () => {
    rpcRegistry.unregisterAll(socket);
    cleanupTerminalHandlers(socket, { terminalRegistry, terminalNamespace });
    cleanupClaudePtyCliHandlers(socket, {
      claudePtyRegistry,
      claudePtyNamespace,
    });

    // Start disconnect grace timer — if the CLI doesn't reconnect within
    // DISCONNECT_GRACE_MS, ask what runs in its window, and archive the session
    // to trigger process cleanup once it is found ended (#7582).
    // This catches tab closes, network drops, and browser crashes that
    // previously left MCP server processes orphaned. (Issue #849)
    // Issue #6647 (Task 12, R5): a socket the identity layer cut off arms no
    // timer; its session has a new runner, or is recovered by Reconnect (R15).
    if (sessionId && deps.onArchiveSession && !socket.data.evicted) {
      const archiveCallback = deps.onArchiveSession;
      // #6264: replace, never orphan, a pending timer. An overwritten handle can
      // no longer be cancelled by a reconnect and would archive a live session.
      clearTimeout(disconnectGraceTimers.get(sessionId));
      const cliNamespace = socket.nsp;
      const timer = setTimeout(() => {
        disconnectGraceTimers.delete(sessionId);
        // #6264: a stale socket's disconnect (e.g. one that outlived a server
        // stall) must not archive a session another socket now serves. By the
        // "disconnect" event socket.io has already removed THIS socket from its
        // rooms, so any live member is a different connection.
        if (hasLiveCliSocket(cliNamespace, sessionId)) {
          deps.errorLogger?.warn(
            `Disconnect grace expired for ${sessionId} but a live CLI socket is connected — skipping archive (issue #6264)`,
            { category: "socket", sessionId }
          );
          return;
        }
        // #7997: a throw inside a timer would end the hub.
        try {
          archiveCallback(sessionId);
        } catch (error) {
          console.error(
            `[hub] archiving session ${sessionId} after its lost connection failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }, DISCONNECT_GRACE_MS);
      disconnectGraceTimers.set(sessionId, timer);
    }
  });
}

/** True when room `session:<id>` holds a socket the namespace still knows. */
function hasLiveCliSocket(
  cliNamespace: SocketWithData["nsp"],
  sessionId: string
): boolean {
  const room = cliNamespace.adapter.rooms.get(`session:${sessionId}`);
  for (const id of room ?? []) {
    if (cliNamespace.sockets.get(id)) return true;
  }
  return false;
}
