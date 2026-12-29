// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import type { StoredSession } from "../../../store";
import type { ErrorLogger } from "../../../logging/errorLogger";
import type { TerminalRegistry } from "../../terminalRegistry";
import type { SocketServer, SocketWithData } from "../../socketTypes";
import { safeOn, type SafeOnOptions } from "../safeOn";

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

type SocketNamespace = ReturnType<SocketServer["of"]>;

const terminalReadySchema = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  // #4517: true only when the CLI runs the terminal as a persistent shell.
  // An older CLI omits it.
  persistent: z.boolean().optional(),
});

const terminalOutputSchema = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  data: z.string(),
});

const terminalExitSchema = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
});

const terminalErrorSchema = z.object({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
  message: z.string(),
});

export type TerminalHandlersDeps = {
  terminalRegistry: TerminalRegistry;
  terminalNamespace: SocketNamespace;
  resolveSessionAccess: ResolveSessionAccess;
  emitAccessError: EmitAccessError;
  /** #3726: where a listener's failure is written. */
  errorLogger?: ErrorLogger | null;
};

export function registerTerminalHandlers(
  socket: SocketWithData,
  deps: TerminalHandlersDeps
): void {
  const {
    terminalRegistry,
    terminalNamespace,
    resolveSessionAccess,
    emitAccessError,
  } = deps;
  const net: SafeOnOptions = { errorLogger: deps.errorLogger };

  const forwardTerminalEvent = (
    event: string,
    payload: { sessionId: string; terminalId: string } & Record<string, unknown>
  ) => {
    const entry = terminalRegistry.get(payload.terminalId);
    if (!entry) {
      return;
    }
    if (entry.cliSocketId !== socket.id) {
      return;
    }
    if (payload.sessionId !== entry.sessionId) {
      return;
    }
    const sessionAccess = resolveSessionAccess(payload.sessionId);
    if (!sessionAccess.ok) {
      emitAccessError("session", payload.sessionId, sessionAccess.reason);
      return;
    }
    const terminalSocket = terminalNamespace.sockets.get(entry.socketId);
    if (!terminalSocket) {
      return;
    }
    terminalSocket.emit(event, payload);
  };

  // #6974: exempt from the runner identity gate (socket-bound), see
  // socketEventClasses.ts. D-T2: markActivity below runs before the owner test.
  safeOn(socket, "terminal:ready", net, (data: unknown) => {
    const parsed = terminalReadySchema.safeParse(data);
    if (!parsed.success) {
      return;
    }
    // #4517: a persistent create answered without the CLI's acknowledgement
    // came from an older CLI running an ephemeral shell, so fall back to
    // legacy semantics. The browser gets the CLI's answer as `persistent` and
    // only resets its screen when a snapshot will follow.
    const entry = terminalRegistry.get(parsed.data.terminalId);
    if (
      entry &&
      entry.cliSocketId === socket.id &&
      entry.sessionId === parsed.data.sessionId &&
      parsed.data.persistent !== true
    ) {
      terminalRegistry.downgradeToLegacy(parsed.data.terminalId);
    }
    terminalRegistry.markActivity(parsed.data.terminalId);
    forwardTerminalEvent("terminal:ready", {
      ...parsed.data,
      persistent: parsed.data.persistent === true,
    });
  });

  // #6974: exempt (socket-bound), socketEventClasses.ts; D-T2 as above.
  safeOn(socket, "terminal:output", net, (data: unknown) => {
    const parsed = terminalOutputSchema.safeParse(data);
    if (!parsed.success) {
      return;
    }
    terminalRegistry.markActivity(parsed.data.terminalId);
    forwardTerminalEvent("terminal:output", parsed.data);
  });

  // #6974: exempt (socket-bound), see socketEventClasses.ts.
  safeOn(socket, "terminal:exit", net, (data: unknown) => {
    const parsed = terminalExitSchema.safeParse(data);
    if (!parsed.success) {
      return;
    }
    const entry = terminalRegistry.get(parsed.data.terminalId);
    if (
      !entry ||
      entry.sessionId !== parsed.data.sessionId ||
      entry.cliSocketId !== socket.id
    ) {
      return;
    }
    terminalRegistry.remove(parsed.data.terminalId);
    const terminalSocket = terminalNamespace.sockets.get(entry.socketId);
    if (!terminalSocket) {
      return;
    }
    terminalSocket.emit("terminal:exit", parsed.data);
  });

  // #6974: exempt (socket-bound), see socketEventClasses.ts.
  safeOn(socket, "terminal:error", net, (data: unknown) => {
    const parsed = terminalErrorSchema.safeParse(data);
    if (!parsed.success) {
      return;
    }
    forwardTerminalEvent("terminal:error", parsed.data);
  });
}

export function cleanupTerminalHandlers(
  socket: SocketWithData,
  deps: {
    terminalRegistry: TerminalRegistry;
    terminalNamespace: SocketNamespace;
  }
): void {
  const removed = deps.terminalRegistry.removeByCliSocket(socket.id);
  for (const entry of removed) {
    const terminalSocket = deps.terminalNamespace.sockets.get(entry.socketId);
    if (entry.persistent) {
      // #4517 (R10): the shell survives the CLI drop on the CLI side
      // (closeNonPersistent). Tell the browser to auto-re-attach with backoff
      // once the CLI reconnects, rather than surfacing a hard error.
      terminalSocket?.emit("terminal:detached", {
        terminalId: entry.terminalId,
        reason: "cli-disconnected",
      });
    } else {
      // Legacy clients only understand terminal:error.
      terminalSocket?.emit("terminal:error", {
        terminalId: entry.terminalId,
        message: "CLI disconnected.",
      });
    }
  }
}
