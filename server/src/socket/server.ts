// SPDX-License-Identifier: AGPL-3.0-only
import { Server as Engine } from "@socket.io/bun-engine";
import { Server, type DefaultEventsMap } from "socket.io";
import type { Store } from "../store";
import { configuration } from "../configuration";
import { constantTimeEquals } from "../utils/crypto";
import { parseAccessToken } from "../utils/accessToken";
import { verifyWebSocketToken } from "./webSocketAuth";
import { registerCliHandlers, type OnSessionConnected } from "./handlers/cli";
import { registerTerminalHandlers } from "./handlers/terminal";
import { registerClaudePtyWebHandlers } from "./handlers/claudePty";
import { closeFailed, safeConnections } from "./handlers/safeOn";
import { RpcRegistry } from "./rpcRegistry";
import type { SyncEvent } from "../sync/syncEngine";
import type { BackgroundAgentsSnapshot } from "@hapi/protocol/schemas";
import type { TurnOpenEvent, TurnFinalizeEvent } from "../sync/turnLifecycle";
import type { ProviderUsageSnapshotEvent } from "./handlers/cli/sessionHandlers";
import { TerminalRegistry } from "./terminalRegistry";
import { ClaudePtyRegistry } from "./claudePtyRegistry";
import type { SocketData, SocketServer } from "./socketTypes";
import type { RemoteTerminalProxy } from "../federation/remoteTerminalProxy";
import type { ErrorLogger } from "../logging/errorLogger";
import type { MessageWriteRetryQueue } from "./handlers/cli/messageWriteRetryQueue";
import {
  type RunnerIdentity,
  runnerHandshakeStep,
} from "../sync/runnerIdentity";
import type { ContextResetSocketPort } from "./handlers/cli/sessionHandlers";

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_TERMINALS = 4;

function resolveEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export type SocketServerDeps = {
  store: Store;
  /** Issue #6647: the one runner identity registry (absent: no identity step). */
  runnerIdentity?: RunnerIdentity | null;
  jwtSecret: Uint8Array;
  getSession?: (
    sessionId: string
  ) => { active: boolean; namespace: string } | null;
  onWebappEvent?: (event: SyncEvent) => void;
  onSessionAlive?: (payload: {
    sid: string;
    time: number;
    thinking?: boolean;
    mode?: "local" | "remote";
    effort?: string;
    // Issue #6166: applied effort read back from Claude (`null` = none).
    appliedEffort?: string | null;
    appliedModel?: string;
    appliedForEffort?: string | null;
    // Issue #6169: CLI-reported prompt-cache state (validated in sessionCache).
    promptCache?: unknown;
    rawModel?: string | null;
    resolvedModel?: string;
    contextWindowTokens?: number;
    contextUsedTokens?: number;
    contextPercentage?: number;
    // Issue #7428: the window is an assumption of Claude Code's; whether the
    // session compacts at the setting (both judged in sessionCache).
    contextWindowGuessed?: boolean;
    compactsAtSetting?: boolean;
    // Issue #4383: background-agents snapshot forwarded whole to the engine (K11).
    backgroundAgents?: BackgroundAgentsSnapshot | null;
  }) => void;
  onSessionEnd?: (payload: { sid: string; time: number }) => void;
  onMachineAlive?: (payload: { machineId: string; time: number }) => void;
  /** Archive a session after disconnect grace timeout. (Issue #849) */
  onArchiveSession?: (sessionId: string) => void;
  /** #7526: a session's process connected (see `registerCliHandlers`). */
  onSessionConnected?: OnSessionConnected;
  /** Issue #1664 (Sub B): per-turn telemetry open/finalize → turnLifecycle. */
  onTurnOpen?: (event: TurnOpenEvent) => void;
  onTurnFinalize?: (event: TurnFinalizeEvent) => void;
  /** Issue #3809: an OpenAI/codex pacing snapshot → ProviderUsageService. */
  onProviderUsageSnapshot?: (event: ProviderUsageSnapshotEvent) => void;
  /** #6559: the context-reset service for the CLI socket's arm, disarm and
   *  result events (late-bound; null until constructed). */
  getContextReset?: () => ContextResetSocketPort | null;
  /** Federation: proxy for remote terminal I/O (hub only, late-bound). */
  getRemoteTerminalProxy?: () => RemoteTerminalProxy | null;
  /** Federation: resolve sessionId → remote node URL (hub only, late-bound). */
  findNodeForSession?: (
    sessionId: string
  ) => { nodeId: string; url: string } | null;
  /** #3631: logging channel for the CLI handlers' fail-open store writes. */
  errorLogger?: ErrorLogger | null;
  /** #3631: deferred re-attempt queue for a SQLITE_BUSY message write (ruling D1). */
  messageWriteRetryQueue?: MessageWriteRetryQueue | null;
};

export function createSocketServer(deps: SocketServerDeps): {
  io: SocketServer;
  engine: Engine;
  rpcRegistry: RpcRegistry;
  terminalRegistry: TerminalRegistry;
  claudePtyRegistry: ClaudePtyRegistry;
} {
  const corsOrigins = configuration.corsOrigins;
  const allowAllOrigins = corsOrigins.includes("*");

  const io = new Server<
    DefaultEventsMap,
    DefaultEventsMap,
    DefaultEventsMap,
    SocketData
  >({
    cors: {
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }

        if (allowAllOrigins || corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }

        callback(new Error("Origin not allowed"), false);
      },
      methods: ["GET", "POST"],
      credentials: false,
    },
  });

  // maxHttpBufferSize controls Bun.serve's maxRequestBodySize (via
  // socketEngine.handler() in web/server.ts), so it holds for plain HTTP only.
  // A websocket message has a smaller limit of its own, 16 MiB, set in
  // web/server.ts (SOCKET_MESSAGE_LIMIT_BYTES, #7897). Default is 1MB which is
  // too small for file uploads. Set to 220MB (issue #2030) to support video
  // uploads, strictly greater than the 200MB application MAX_FILE_SIZE
  // (upload.ts) so the friendly app-level 400 fires before this bare transport
  // 413.
  const engine = new Engine({
    path: "/socket.io/",
    maxHttpBufferSize: 220 * 1024 * 1024,
  });
  io.bind(engine);

  const rpcRegistry = new RpcRegistry();
  const idleTimeoutMs = resolveEnvNumber(
    "HAPI_TERMINAL_IDLE_TIMEOUT_MS",
    DEFAULT_IDLE_TIMEOUT_MS
  );
  const maxTerminals = resolveEnvNumber(
    "HAPI_TERMINAL_MAX_TERMINALS",
    DEFAULT_MAX_TERMINALS
  );
  const maxTerminalsPerSocket = maxTerminals;
  const maxTerminalsPerSession = maxTerminals;
  const cliNs = io.of("/cli");
  const terminalNs = io.of("/terminal");
  const claudePtyNs = io.of("/claude-pty");
  const claudePtyRegistry = new ClaudePtyRegistry();
  const terminalRegistry = new TerminalRegistry({
    idleTimeoutMs,
    onIdle: entry => {
      const terminalSocket = terminalNs.sockets.get(entry.socketId);
      terminalSocket?.emit("terminal:error", {
        terminalId: entry.terminalId,
        message: "Terminal closed due to inactivity.",
      });
      const cliSocket = cliNs.sockets.get(entry.cliSocketId);
      cliSocket?.emit("terminal:close", {
        sessionId: entry.sessionId,
        terminalId: entry.terminalId,
      });
    },
  });

  cliNs.use((socket, next) => {
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    const token = typeof auth?.token === "string" ? auth.token : null;
    const parsedToken = token ? parseAccessToken(token) : null;
    if (
      !parsedToken ||
      !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)
    ) {
      return next(new Error("Invalid token"));
    }
    const { namespace } = parsedToken;
    socket.data.namespace = namespace;
    // Issue #6647 (Tasks 6 and 12, R6, R11): the runner identity at handshake.
    // `off` adds nothing. The step calls `next` once: with the
    // `runner-superseded` refusal only in `enforce`, and a plain `next()` on a
    // throw (a throw here exits the server).
    runnerHandshakeStep(socket, auth, deps.runnerIdentity, refusal => {
      // #3726: the read its taking begins with, once before it. Told that it is
      // taken, a runner empties its waiting words into the line. So a line that
      // cannot be taken is closed before that: the words stay with the runner
      // and go out once, in their order, when it is. `next` sees it closed.
      try {
        if (!refusal && typeof auth?.sessionId === "string")
          deps.store.sessions.getSessionByNamespace(auth.sessionId, namespace);
      } catch (error) {
        closeFailed(socket, error, deps.errorLogger);
      }
      next(refusal);
    });
  });
  // Issue #6647 (Task 12, R5): a cut-off acts on the namespace's own socket.
  deps.runnerIdentity?.bindSocketLookup(id => cliNs.sockets.get(id));
  safeConnections(cliNs, deps.errorLogger, socket =>
    registerCliHandlers(socket, {
      io,
      store: deps.store,
      rpcRegistry,
      terminalRegistry,
      claudePtyRegistry,
      onSessionAlive: deps.onSessionAlive,
      onSessionEnd: deps.onSessionEnd,
      onTurnOpen: deps.onTurnOpen,
      onTurnFinalize: deps.onTurnFinalize,
      onProviderUsageSnapshot: deps.onProviderUsageSnapshot,
      onMachineAlive: deps.onMachineAlive,
      onWebappEvent: deps.onWebappEvent,
      onArchiveSession: deps.onArchiveSession,
      onSessionConnected: deps.onSessionConnected,
      errorLogger: deps.errorLogger,
      messageWriteRetryQueue: deps.messageWriteRetryQueue,
      runnerIdentity: deps.runnerIdentity,
      getContextReset: deps.getContextReset,
    })
  );

  terminalNs.use(async (socket, next) => {
    // #5444 (D10): one verifier for both browser namespaces; it also refuses
    // the hcp_ pairing token and the hhr_ health read token by name.
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    const result = await verifyWebSocketToken(auth?.token, deps.jwtSecret);
    if (!result.ok) {
      return next(new Error(result.error));
    }
    socket.data.userId = result.uid;
    socket.data.namespace = result.ns;
    next();
  });
  safeConnections(terminalNs, deps.errorLogger, socket =>
    registerTerminalHandlers(socket, {
      io,
      errorLogger: deps.errorLogger,
      getSession: sessionId =>
        deps.getSession?.(sessionId) ??
        deps.store.sessions.getSession(sessionId),
      terminalRegistry,
      maxTerminalsPerSocket,
      maxTerminalsPerSession,
      getRemoteTerminalProxy: deps.getRemoteTerminalProxy,
      findNodeForSession: deps.findNodeForSession,
    })
  );

  claudePtyNs.use(async (socket, next) => {
    // #5444 (D10): one verifier for both browser namespaces; it also refuses
    // the hcp_ pairing token and the hhr_ health read token by name.
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    const result = await verifyWebSocketToken(auth?.token, deps.jwtSecret);
    if (!result.ok) {
      return next(new Error(result.error));
    }
    socket.data.userId = result.uid;
    socket.data.namespace = result.ns;
    next();
  });
  safeConnections(claudePtyNs, deps.errorLogger, socket =>
    registerClaudePtyWebHandlers(socket, {
      io,
      errorLogger: deps.errorLogger,
      getSession: sessionId =>
        deps.getSession?.(sessionId) ??
        deps.store.sessions.getSession(sessionId),
      claudePtyRegistry,
    })
  );

  return { io, engine, rpcRegistry, terminalRegistry, claudePtyRegistry };
}
