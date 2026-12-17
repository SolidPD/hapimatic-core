// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The operator-facing mark's later-mark routes and node gate (issue #7225,
 * epic #6446).
 *
 * The mark (`operatorFacing` on the session row) tells the Pins turn check that
 * the operator works with a spawned session directly, so its asks are nudged and
 * Detected-pinned like an unmanaged session's (`isManagedPeerSession`,
 * shared/src/managedPeer.ts). It is set at spawn (machines.ts, the federation
 * forward and receiver) or later through:
 *
 * - `PUT /cli/sessions/:id/operator-facing` (CLI token, this module): a sibling
 *   of `cli.ts`, which receives no registry or session service and is at its
 *   `max-lines` cap, so it could not reach another node;
 * - `PUT /api/sessions/:id/operator-facing` (JWT, mounted in sessions.ts with
 *   {@link handleOperatorFacingRequest});
 * - `PUT /api/federation/sessions/:id/operator-facing`, the hand-written
 *   receiver on the owning node (federation/sessionMutations.ts).
 *
 * The rule (R7, ruling Q2-1 as refined by XF2, XF4, XF5 and XF10): anyone in the
 * namespace may SET the mark, the session itself included. A CLEAR (`false` or
 * `null`) is the direction that drops asks, so it is narrower: over the CLI
 * token, or over JWT with `X-Hapi-Session-Id`, it needs that caller header and is
 * applied only for the session's starting PM (the caller its spawn stamp names);
 * only a JWT clear with no session header is the operator's, and it is always
 * applied. For a session on another node the starting-PM check runs on the
 * owning node against its own record, with the caller forwarded. Every applied
 * change is logged once, on the owning node (`SessionCache`).
 *
 * Named limit (L7): the caller header is a floor, not a boundary (FLOOR1): a
 * caller can forge it, any CLI-token holder can mint a JWT, any CLI-token
 * session can re-parent a marked lane to itself through `PUT
 * /cli/sessions/:id/parent` and then clear it, and a federation-token holder can
 * call the receiver directly. Every change and every re-parent of a marked
 * session is logged with the session's parent.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  defineCapability,
  NATIVE_SELECTION_CAPABILITY,
  OPERATOR_FACING_CAPABILITY,
  OPERATOR_FACING_NODE_UNSUPPORTED,
} from "@hapi/protocol";
import type { Session } from "@hapi/protocol/types";

import { cataloged } from "../../capabilities/cataloged";
import { configuration } from "../../configuration";
import type { NodeRegistry } from "../../federation/nodeRegistry";
import type { SessionService } from "../../services/sessionService";
import type { OperatorFacingChange } from "../../sync/sessionCache";
import type { SyncEngine } from "../../sync/syncEngine";
import { parseAccessToken } from "../../utils/accessToken";
import { constantTimeEquals } from "../../utils/crypto";
import type { WebAppEnv } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import { CALLER_SESSION_HEADER } from "./agentEscalation";
import { resolveSessionForNamespace, type CliEnv } from "./cli";
import {
  isStartingPm,
  pinCallerHeaders,
  resolvePinCaller,
  type PinCaller,
} from "./pinRouteHelpers";
import {
  OPERATOR_FACING_INVALID_BODY,
  OPERATOR_FACING_MUTATION,
  operatorFacingBodySchema,
} from "./sessionMutationHandlers";

/**
 * Sent by a hub to the owning node when the later mark is the operator's (a
 * JWT call with no session header). A federation-token holder can send it too
 * (L7).
 */
export const OPERATOR_FACING_OPERATOR_HEADER = "X-Hapi-Caller-Operator";

/**
 * The 400 text of every later-mark route and the receiver, defined beside the
 * body schema (sessionMutationHandlers.ts) and re-exported for its importers.
 */
export { OPERATOR_FACING_INVALID_BODY };

/** The two registry reads the node gate needs. */
export type OperatorFacingNodeRegistry = {
  nodeSupports(nodeId: string, capability: string): boolean;
  hasPolledInfo(nodeId: string): boolean;
  getNodeIdentity?(
    nodeId: string
  ): { nodeLabel?: string | null } | null | undefined;
};

/** A refusal the node gate answers, ready for `c.json(body, status)`. */
export type OperatorFacingNodeRefusal = {
  status: 409 | 503;
  body: {
    type: "error";
    error: string;
    message: string;
    code: string;
    nodeLabel: string;
  };
};

/**
 * Issue #7225 (R5): may a spawn or a later mark carrying the mark be sent to
 * `nodeId`? A node built before #7225 strips the spawn field and reports
 * success, so refuse loud instead (precedent: `mcp_set_node_unsupported`). A
 * node the hub has not polled yet answers false to `nodeSupports` too; that is
 * a 503 that asks to try again, never a 409 telling the operator to update a
 * node that only needs a poll. Null means "send it".
 */
export function operatorFacingNodeRefusal(
  registry: OperatorFacingNodeRegistry,
  nodeId: string
): OperatorFacingNodeRefusal | null {
  return capabilityNodeRefusal(registry, nodeId, {
    capability: OPERATOR_FACING_CAPABILITY,
    unsupportedCode: OPERATOR_FACING_NODE_UNSUPPORTED,
    notPolled: label =>
      `${label} has not answered yet, so a session cannot be marked operator-facing there. Try again in a moment.`,
    unsupported: label =>
      `${label} runs a Hapimatic version that cannot mark a session operator-facing. Update it first, or start the session without the mark.`,
  });
}

/** Issue #7281: the 409 code for a Codex selection sent to an older node. */
export const NATIVE_SELECTION_NODE_UNSUPPORTED =
  "native_selection_node_unsupported";

/** Issue #7281: the 400 code of the spawn routes' `nativeSelectionProblem` refusal. */
export const NATIVE_SELECTION_INVALID_CODE = "invalid_native_selection";

/**
 * Issue #7281 (ruling D6): may a spawn carrying a Codex model or reasoning
 * effort be sent to `nodeId`? A node built before #7281 drops the choice on
 * every spawn that is not on a managed token and reports success, so refuse
 * loud instead, in #7225's shape: 503 for a node not polled yet, 409 for one
 * that lacks the tag. Null means "send it".
 */
export function nativeSelectionNodeRefusal(
  registry: OperatorFacingNodeRegistry,
  nodeId: string
): OperatorFacingNodeRefusal | null {
  return capabilityNodeRefusal(registry, nodeId, {
    capability: NATIVE_SELECTION_CAPABILITY,
    unsupportedCode: NATIVE_SELECTION_NODE_UNSUPPORTED,
    notPolled: label =>
      `${label} has not answered yet, so a Codex model or reasoning effort cannot be chosen there. Try again in a moment.`,
    unsupported: label =>
      `${label} runs a Hapimatic version that cannot take a Codex model or reasoning effort choice. Update it first, or start the session without the choice.`,
  });
}

/**
 * The node gate behind #7225's mark and #7281's Codex selection: a node that
 * advertises `capability` is sent the spawn (null); one the hub has not polled
 * yet answers 503 `node_not_reachable_yet` (a poll, not an update, is what it
 * needs); any other answers 409 with `unsupportedCode`.
 */
export function capabilityNodeRefusal(
  registry: OperatorFacingNodeRegistry,
  nodeId: string,
  gate: {
    capability: string;
    unsupportedCode: string;
    notPolled: (nodeLabel: string) => string;
    unsupported: (nodeLabel: string) => string;
  }
): OperatorFacingNodeRefusal | null {
  if (registry.nodeSupports(nodeId, gate.capability)) return null;
  const nodeLabel = registry.getNodeIdentity?.(nodeId)?.nodeLabel ?? nodeId;
  const polled = registry.hasPolledInfo(nodeId);
  const message = polled
    ? gate.unsupported(nodeLabel)
    : gate.notPolled(nodeLabel);
  return {
    status: polled ? 409 : 503,
    body: {
      type: "error",
      error: message,
      message,
      code: polled ? gate.unsupportedCode : "node_not_reachable_yet",
      nodeLabel,
    },
  };
}

/**
 * Who asks for a later mark. `operator` is a JWT call with no session header;
 * `session` names the calling session, or `caller: null` when the request
 * carried no usable caller.
 */
export type OperatorFacingCaller =
  | { kind: "operator" }
  | { kind: "session"; caller: PinCaller | null };

/** An HTTP answer of the later-mark routes and the receiver. */
export type OperatorFacingAnswer = {
  status: ContentfulStatusCode;
  body: Record<string, unknown>;
};

function refusal(
  status: ContentfulStatusCode,
  code: string,
  error: string
): OperatorFacingAnswer {
  return { status, body: { error, code } };
}

/** The 403 for a clear that names no usable calling session (R7). */
function callerRequiredRefusal(): OperatorFacingAnswer {
  return refusal(
    403,
    "operator_facing_caller_required",
    "Clearing the operator-facing mark must say which session sends it (X-Hapi-Session-Id)"
  );
}

/**
 * The owning node's decision and write (R7), shared by the local legs of the
 * two client routes and by the receiver: a set is always applied; a clear only
 * for the operator or the session's starting PM (by its own record). Writes
 * through `SyncEngine.updateSessionOperatorFacing`, which logs the change.
 */
export function applyOperatorFacingOnOwner(
  engine: Pick<SyncEngine, "updateSessionOperatorFacing">,
  session: Pick<Session, "id" | "parentRelationship" | "parentSessionId">,
  value: boolean | null,
  caller: OperatorFacingCaller,
  route: string
): OperatorFacingAnswer {
  if (value !== true && caller.kind === "session") {
    if (!caller.caller) return callerRequiredRefusal();
    if (!isStartingPm(session, caller.caller)) {
      return refusal(
        403,
        "operator_facing_clear_refused",
        "Only the session's starting PM or the operator can clear its operator-facing mark"
      );
    }
  }
  const change: OperatorFacingChange = {
    route,
    caller:
      caller.kind === "operator"
        ? "operator"
        : caller.caller
          ? { id: caller.caller.id, name: caller.caller.name }
          : { id: null, name: "unknown" },
  };
  const result = engine.updateSessionOperatorFacing(session.id, value, change);
  switch (result.status) {
    case "applied":
    case "unchanged":
      return { status: 200, body: { ok: true, operatorFacing: value } };
    case "not_found":
      return refusal(404, "session_not_found", "Session not found");
    default:
      return refusal(
        500,
        "operator_facing_write_failed",
        "The operator-facing mark could not be stored on this node"
      );
  }
}

/** The owning node's read of the caller its hub forwarded. */
export function forwardedOperatorFacingCaller(
  c: Context,
  forwarded: PinCaller | null
): OperatorFacingCaller {
  if (c.req.header(OPERATOR_FACING_OPERATOR_HEADER) === "1") {
    return { kind: "operator" };
  }
  return { kind: "session", caller: forwarded };
}

/** What the shared hub-side handler reads. */
export type OperatorFacingRouteDeps = {
  getSyncEngine: () => SyncEngine | null;
  getSessionService: () => Pick<SessionService, "proxyPinRequest"> | null;
  getNodeRegistry: () => Pick<
    NodeRegistry,
    | "locateSession"
    | "locateSessionByTag"
    | "nodeSupports"
    | "hasPolledInfo"
    | "getNodeIdentity"
    | "updateCachedSessionOperatorFacing"
  > | null;
};

/**
 * The hub side of both client routes: parse the strict body, resolve the
 * session (local by id, tag or Claude id in the caller's namespace; else the
 * federation cache), resolve the caller, then apply locally or forward to the
 * owning node with the caller (after the R5 node gate), and update the hub's
 * cached copy on success. `operatorWithoutHeader` is true only on the JWT route:
 * there a call with no session header is the operator's.
 */
export async function handleOperatorFacingRequest(
  c: Context,
  deps: OperatorFacingRouteDeps,
  route: string,
  operatorWithoutHeader: boolean
): Promise<Response> {
  const answer = (a: OperatorFacingAnswer): Response =>
    c.json(a.body, a.status);
  const engine = deps.getSyncEngine();
  if (!engine) return c.json({ error: "Not ready" }, 503);

  const body = await c.req.json().catch(() => undefined);
  const parsed = operatorFacingBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: OPERATOR_FACING_INVALID_BODY, code: "invalid_body" },
      400
    );
  }
  const value = parsed.data.operatorFacing;

  const registry = deps.getNodeRegistry();
  const header = c.req.header(CALLER_SESSION_HEADER);
  let caller: OperatorFacingCaller;
  if (!header) {
    caller = operatorWithoutHeader
      ? { kind: "operator" }
      : { kind: "session", caller: null };
  } else {
    const resolved = resolvePinCaller(c, engine, registry);
    if (!resolved && value !== true) {
      return answer(
        refusal(
          403,
          "operator_facing_caller_unknown",
          "The sending session was not found"
        )
      );
    }
    caller = { kind: "session", caller: resolved };
  }
  if (value !== true && caller.kind === "session" && !caller.caller) {
    return answer(callerRequiredRefusal());
  }

  const namespace = c.get("namespace") as string;
  const idOrTag = c.req.param("id") as string;
  const local = resolveSessionForNamespace(engine, idOrTag, namespace);
  if (local.ok) {
    return answer(
      applyOperatorFacingOnOwner(engine, local.session, value, caller, route)
    );
  }
  const notFound = c.json({ error: "Session not found" }, 404);
  // #1097: another namespace's session reads as absent, never as 403.
  if (local.status === 403) return notFound;
  const located =
    registry?.locateSession(idOrTag) ??
    registry?.locateSessionByTag(idOrTag) ??
    null;
  if (!registry || !located) return notFound;
  if (located.status === "offline") {
    return c.json(
      {
        error: `The session's node ${located.nodeId} is offline, so the operator-facing mark was not changed`,
        code: "node_offline",
      },
      503
    );
  }
  const gate = operatorFacingNodeRefusal(registry, located.nodeId);
  if (gate) return c.json(gate.body, gate.status);
  const service = deps.getSessionService();
  if (!service) return notFound;

  const sessionId = located.session.id;
  const headers: Record<string, string> =
    caller.kind === "operator"
      ? { [OPERATOR_FACING_OPERATOR_HEADER]: "1" }
      : caller.caller
        ? pinCallerHeaders(caller.caller)
        : {};
  const result = await service.proxyPinRequest(
    sessionId,
    OPERATOR_FACING_MUTATION.pathSuffix,
    "PUT",
    namespace,
    OPERATOR_FACING_MUTATION.proxyBody(value),
    headers
  );
  if (result.type === "success") {
    // The federation development rule: the hub's cached copy follows a proxied
    // mutation at once (OPERATOR_FACING_MUTATION.applyCache's call).
    registry.updateCachedSessionOperatorFacing(sessionId, value);
    return c.json({ ok: true, operatorFacing: value });
  }
  if (result.type === "not-found") return notFound;
  return c.json(
    { error: result.message, ...(result.code ? { code: result.code } : {}) },
    result.status as ContentfulStatusCode
  );
}

/**
 * Per-session rate limiter for a later-mark route (the #1099 table): keyed on
 * the namespace and the resolved session id, because an id, a tag and a Claude
 * session id all name the same session, and a node usually has one namespace.
 */
export function createOperatorFacingLimiter(
  name: string,
  getSyncEngine: () => SyncEngine | null
): MiddlewareHandler<WebAppEnv> {
  return createRateLimiter({
    name,
    keyFn: c => {
      const namespace = c.get("namespace") as string;
      const idOrTag = c.req.param("id") as string;
      const engine = getSyncEngine();
      const resolved = engine
        ? resolveSessionForNamespace(engine, idOrTag, namespace)
        : null;
      return `${namespace}:${resolved?.ok ? resolved.session.id : idOrTag}`;
    },
  });
}

const bearerSchema = z.string().regex(/^Bearer\s+\S.*$/i);

/**
 * The CLI-token route `PUT /cli/sessions/:id/operator-facing` (R6, R7, R8):
 * what `hapi api sessions operator-facing <session> on|off` calls.
 */
export function createCliOperatorFacingRoutes(
  getSyncEngine: () => SyncEngine | null,
  options: Omit<OperatorFacingRouteDeps, "getSyncEngine">
): Hono<CliEnv> {
  const app = new Hono<CliEnv>();

  // Bearer auth, deliberately replicated from createCliRoutes as cliPins.ts
  // does: in buildWebApp that router's `*` middleware also covers this path,
  // but only because it is mounted first, and this route must not depend on it.
  const requireCliToken: MiddlewareHandler<CliEnv> = async (c, next) => {
    const raw = c.req.header("authorization");
    if (!raw) return c.json({ error: "Missing Authorization header" }, 401);
    const parsed = bearerSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid Authorization header" }, 401);
    }
    const token = parsed.data.replace(/^Bearer\s+/i, "");
    const parsedToken = parseAccessToken(token);
    if (
      !parsedToken ||
      !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)
    ) {
      return c.json({ error: "Invalid token" }, 401);
    }
    c.set("namespace", parsedToken.namespace);
    return await next();
  };

  app.put(
    "/sessions/:id/operator-facing",
    cataloged(
      defineCapability({
        id: "session-lifecycle.cli-operator-facing",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Mark a spawned session operator-facing (any caller), or clear the mark (only its starting PM, named by X-Hapi-Session-Id), so the Pins turn check treats its asks as the operator's.",
        whenToUse:
          "When a PM spawned a session the operator works with directly, or a session finds it is talking to the operator, so its asks reach the Pins tab.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/cli/sessions/:id/operator-facing",
        },
        auth: "cli-token",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    requireCliToken,
    createOperatorFacingLimiter("cli-operator-facing", getSyncEngine),
    c =>
      handleOperatorFacingRequest(
        c,
        { getSyncEngine, ...options },
        "PUT /cli/sessions/:id/operator-facing",
        false
      )
  );

  return app;
}
