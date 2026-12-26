// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from "hono";
import type { Machine, Session, SyncEngine } from "../../sync/syncEngine";
import type { WebAppEnv } from "../middleware/auth";
import { DEFAULT_NAMESPACE } from "../../utils/accessToken";

/**
 * Whether this is the namespace the full token signs in with (#7510 R7, #7518,
 * #7534). Unset only where a test drives a route directly.
 */
export function isOwnerNamespace(namespace: string | undefined): boolean {
  return namespace === undefined || namespace === DEFAULT_NAMESPACE;
}

/**
 * #7611: who may use what a node keeps for everyone who works on it: the error log
 * (read and clear), and a project's default MCP set (save and clear). The full
 * token's namespace. It asks `isOwnerNamespace`, as `ownerOnly` does for the
 * settings pages (#7566); both routes ask it here.
 */
export function mayUseNodeWideData(namespace: string | undefined): boolean {
  return isOwnerNamespace(namespace);
}

/**
 * #7534: who is answered with this node's MCP server list: the full token's
 * namespace, or a caller who asks about the folder of a session of their own, running
 * or ended (that session's status view).
 */
export function mayReadMcpList(
  c: Context<WebAppEnv>,
  engine: SyncEngine | null,
  directory: string | undefined
): boolean {
  const namespace = c.get("namespace");
  if (isOwnerNamespace(namespace)) return true;
  if (!engine || !directory) return false;
  // Plain strings only: a git-root lookup for each session is thousands of file calls.
  return engine
    .getSessionsByNamespace(namespace)
    .some(session => session.metadata?.path === directory);
}

export function requireSyncEngine(
  c: Context<WebAppEnv>,
  getSyncEngine: () => SyncEngine | null
): SyncEngine | Response {
  const engine = getSyncEngine();
  if (!engine) {
    return c.json({ error: "Not connected" }, 503);
  }
  return engine;
}

export function requireSession(
  c: Context<WebAppEnv>,
  engine: SyncEngine,
  sessionId: string,
  options?: { requireActive?: boolean }
): Session | Response {
  const namespace = c.get("namespace");
  const session = engine.getSession(sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }
  if (session.namespace !== namespace) {
    return c.json({ error: "Session access denied" }, 403);
  }
  if (options?.requireActive && !session.active) {
    return c.json({ error: "Session is inactive" }, 409);
  }
  return session;
}

export function requireSessionFromParam(
  c: Context<WebAppEnv>,
  engine: SyncEngine,
  options?: { paramName?: string; requireActive?: boolean }
): { sessionId: string; session: Session } | Response {
  const paramName = options?.paramName ?? "id";
  const sessionId = c.req.param(paramName);
  if (sessionId === undefined) {
    // Hono >= 4.12 types a non-literal param name as string | undefined; a route
    // that omits the param used to fall through to the same 404 via getSession.
    return c.json({ error: "Session not found" }, 404);
  }
  const session = requireSession(c, engine, sessionId, {
    requireActive: options?.requireActive,
  });
  if (session instanceof Response) {
    return session;
  }
  return { sessionId, session };
}

export function requireMachine(
  c: Context<WebAppEnv>,
  engine: SyncEngine,
  machineId: string
): Machine | Response {
  const namespace = c.get("namespace");
  const machine = engine.getMachine(machineId);
  if (!machine) {
    return c.json({ error: "Machine not found" }, 404);
  }
  if (machine.namespace !== namespace) {
    return c.json({ error: "Machine access denied" }, 403);
  }
  return machine;
}
