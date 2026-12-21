// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The protected seat's route helper (issue #7405, Task 7). The guard halts
 * accidents by tools and scripts; a process that holds its node's token and
 * sends the confirm header on purpose still gets through until the passkey of
 * hp 7229.
 *
 * - {@link readProtectedSeatConfirm} is the ONE test of the web app's confirm
 *   (R4); #7229's passkey replaces this one function.
 * - {@link withConfirmedChange} is the ONE caller of `runConfirmedChange`
 *   (a source-scan test pins it): the SyncEngine facades pass a change on a
 *   protected seat only inside the context it opens, and a missing context is
 *   no confirm.
 * - {@link protectedSeatForwardHeaders} carries the confirm to the owning node
 *   on every proxy leg made inside that context; the owner checks it again
 *   ({@link forwardedProtectedSeatConfirm}) and decides.
 * - Every refusal answers 403 `protected_seat_refused` (409
 *   `protected_seat_busy` for a second change while one runs), R13.
 */
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  defineCapability,
  protectedSeatMessageAction,
  isProtectedSeat,
  PROTECTED_SEAT_BUSY,
  PROTECTED_SEAT_CAPABILITY,
  PROTECTED_SEAT_CONFIRM_HEADER,
  PROTECTED_SEAT_REFUSAL_CATEGORY,
  PROTECTED_SEAT_REFUSED,
  PROTECTED_SEAT_UNSUPPORTED,
  type ProtectedSeatAction,
} from "@hapi/protocol";
import type { Session } from "@hapi/protocol/types";
import { cataloged } from "../../capabilities/cataloged";
import type { NodeRegistry } from "../../federation/nodeRegistry";
import type { ErrorLogger } from "../../logging/errorLogger";
import type { SessionService } from "../../services/sessionService";
import {
  CALLER_SESSION_HEADER,
  CAPABILITY_DEPTH_HEADER,
  deriveCallerOrigin,
  readRequestFacts,
  receiveForwardedOrigin,
  type CallerOrigin,
} from "../../sync/callerOrigin";
import {
  actionRestarts,
  isProtectedSeatRefusal,
  logProtectedSeat,
  PROTECTED_SEAT_ORIGIN_HEADER,
  ProtectedSeatHold,
  ProtectedSeatRefusal,
  protectedSeatName,
  runConfirmedChange,
  seatIsGuarded,
  sendProtectedSeatNotice,
  type GuardedSession,
} from "../../sync/protectedSeat";

// Defined beside the context in `sync/` (services must not import `web/`);
// SessionService.proxyToResolvedNode spreads them.
export {
  PROTECTED_SEAT_ORIGIN_HEADER,
  protectedSeatForwardHeaders,
} from "../../sync/protectedSeat";
import type { SyncEngine } from "../../sync/syncEngine";
import type { WebAppEnv } from "../middleware/auth";
import { resolveSessionForNamespace } from "./cli";
import { capabilityNodeRefusal } from "./cliOperatorFacing";
import {
  checkCallerNamespace,
  checkFederationToken,
  type FederationDeps,
} from "./federation/shared";

/**
 * The spawn route's caller stamp (`machines.ts`, SPAWN_CALLER_HEADER): a
 * request carrying it comes from a session, never from the operator's tab.
 */
export const SPAWN_CALLER_HEADER = "X-Hapi-Spawn-Caller";

/** The longest forwarded origin header the owning node reads. */
const MAX_FORWARDED_ORIGIN_LENGTH = 2048;

// ── the confirm (R4) ────────────────────────────────────────────────────────

/**
 * C1 (DX-C): the browser-evidence half of the confirm test. Built and SWITCHED
 * OFF in pull request 1 by this one value (the Lead PM's ruling at the build,
 * 2026-12-19): its WebKit proof at iPhone size (V11) could not be made on the
 * build node, so R4 is the header test alone until that proof is made; it is
 * planned with pull request 2. Tests read both positions, and one pins this
 * shipped value.
 */
export const PROTECTED_SEAT_CONFIRM_RULES = { browserEvidence: false };

/**
 * C1 (Task 24): the answer to a confirm refused ONLY because the browser check
 * failed (the header test passed), in place of R7's text.
 */
export const PROTECTED_SEAT_BROWSER_CHECK_TEXT =
  "This browser's request did not carry what the check reads, so the confirm was not accepted. Nothing was changed. Use a desktop browser, or turn the guard off with HAPI_PROTECTED_SEAT_GUARD.";

/** The facts C1 read on a request whose confirm failed only its browser check. */
type BrowserMiss = {
  evidence: string;
  origin?: string;
  secFetchSite?: string;
  host?: string;
};
const browserMisses = new WeakMap<Request, BrowserMiss>();

/**
 * Take this request's browser miss for a refusal it answers (once: the one
 * refusal-category line is written here), or null when the refusal is not one.
 */
function takeBrowserMiss(c: Context, code: string): BrowserMiss | null {
  if (code !== PROTECTED_SEAT_REFUSED) return null;
  const miss = browserMisses.get(c.req.raw);
  if (!miss) return null;
  browserMisses.delete(c.req.raw);
  return miss;
}

function browserMissLine(miss: BrowserMiss): string {
  return `confirm refused by the browser check (C1): evidence ${miss.evidence}; Origin ${miss.origin ?? "absent"}; Sec-Fetch-Site ${miss.secFetchSite ?? "absent"}; Host ${miss.host ?? "absent"}`;
}

/** Write C1's one refusal-category line for a session, to the logger or the console. */
function logBrowserMiss(
  miss: BrowserMiss,
  sessionId: string,
  errorLogger?: ErrorLogger | null
): void {
  const line = browserMissLine(miss);
  if (errorLogger) {
    errorLogger.warn(line, {
      category: PROTECTED_SEAT_REFUSAL_CATEGORY,
      sessionId,
    });
  } else {
    console.log(`[${PROTECTED_SEAT_REFUSAL_CATEGORY}] ${line}`);
  }
}

/**
 * The caller origin of this request, as `callerOrigin.ts` derives it from the
 * authenticated request's own headers (never from a body).
 */
export function requestCallerOrigin(c: Context<WebAppEnv>): CallerOrigin {
  return deriveCallerOrigin(
    readRequestFacts(
      name => c.req.header(name),
      c.get("userId") as number | undefined
    )
  );
}

/**
 * R4, the ONE confirm test (#7229's passkey replaces this function): the
 * request carries `X-Hapi-Protected-Confirm` equal to the resolved session's
 * id, none of the agent-origin headers (`X-Hapi-Session-Id`,
 * `X-Hapi-Capability-Depth`, `X-Hapi-Spawn-Caller`), and (C1) the browser's
 * own facts: `deriveCallerOrigin(...)` reads `evidence: "browser"`. A header
 * is present when sent at all, even empty.
 */
export function readProtectedSeatConfirm(
  c: Context<WebAppEnv>,
  session: { id: string }
): boolean {
  if (c.req.header(PROTECTED_SEAT_CONFIRM_HEADER) !== session.id) return false;
  if (c.req.header(CALLER_SESSION_HEADER) !== undefined) return false;
  if (c.req.header(CAPABILITY_DEPTH_HEADER) !== undefined) return false;
  if (c.req.header(SPAWN_CALLER_HEADER) !== undefined) return false;
  if (!PROTECTED_SEAT_CONFIRM_RULES.browserEvidence) return true;
  const evidence = requestCallerOrigin(c).evidence;
  if (evidence === "browser") return true;
  // Only the browser check failed: the refusal answers C1's own text.
  browserMisses.set(c.req.raw, {
    evidence,
    origin: c.req.header("Origin"),
    secFetchSite: c.req.header("Sec-Fetch-Site"),
    host: c.req.header("Host"),
  });
  return false;
}

/**
 * Whether a route opens a confirmed change for this request: the confirm
 * passed, and the session is a guarded protected seat on this node, or lives
 * on another node (its owner decides, so the confirm rides along even when
 * this hub's cached flag is a poll behind). An unprotected local session
 * takes today's path, byte for byte (R10).
 */
export function confirmedChangeFor(
  c: Context<WebAppEnv>,
  engine: Pick<SyncEngine, "getSession"> | null,
  session: { id: string }
): boolean {
  if (!readProtectedSeatConfirm(c, session)) return false;
  const local = engine?.getSession(session.id);
  return local ? seatIsGuarded(local) : true;
}

/** Parse the forwarded origin header; anything unreadable is no origin. */
function forwardedOrigin(c: Context<WebAppEnv>): unknown {
  const raw = c.req.header(PROTECTED_SEAT_ORIGIN_HEADER);
  if (!raw || raw.length > MAX_FORWARDED_ORIGIN_LENGTH) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * The owning node's read of a forwarded confirm (R4): the confirm names this
 * session and (C1) the forwarded caller-origin facts still show a browser
 * through `receiveForwardedOrigin`. The federation token authenticates the
 * peer; it does not prove who stood behind the forwarding hub (L2).
 */
export function forwardedProtectedSeatConfirm(
  c: Context<WebAppEnv>,
  session: { id: string }
): boolean {
  if (c.req.header(PROTECTED_SEAT_CONFIRM_HEADER) !== session.id) return false;
  if (!PROTECTED_SEAT_CONFIRM_RULES.browserEvidence) return true;
  const received = receiveForwardedOrigin(forwardedOrigin(c), "send");
  return received?.via.evidence === "browser";
}

/**
 * The headers an INLINE hub proxy (abort, archive, delete) adds for a session
 * on another node: the confirm and this request's caller origin when the
 * request passed {@link readProtectedSeatConfirm} for that session, else
 * nothing. The hub changes nothing itself there; the owner decides.
 */
export function protectedSeatProxyHeaders(
  c: Context<WebAppEnv>,
  sessionId: string
): Record<string, string> {
  if (!readProtectedSeatConfirm(c, { id: sessionId })) return {};
  return {
    [PROTECTED_SEAT_CONFIRM_HEADER]: sessionId,
    [PROTECTED_SEAT_ORIGIN_HEADER]: JSON.stringify(requestCallerOrigin(c)),
  };
}

// ── the answers (R7, R13) ───────────────────────────────────────────────────

/** The body of every protected-seat refusal, on every hub leg and receiver. */
export function protectedSeatRefusalBody(refusal: ProtectedSeatRefusal): {
  ok: false;
  code: string;
  error: string;
  sessionId: string;
  sessionName: string;
  action: ProtectedSeatAction;
} {
  return {
    ok: false,
    code: refusal.code,
    error: refusal.message,
    sessionId: refusal.sessionId,
    sessionName: refusal.sessionName,
    action: refusal.action,
  };
}

/** 403 `protected_seat_refused`, or 409 `protected_seat_busy` ("one change at a time"). */
export function protectedSeatRefusalResponse(
  c: Context,
  refusal: ProtectedSeatRefusal,
  errorLogger?: ErrorLogger | null
): Response {
  const miss = takeBrowserMiss(c, refusal.code);
  if (miss) logBrowserMiss(miss, refusal.sessionId, errorLogger);
  return c.json(
    {
      ...protectedSeatRefusalBody(refusal),
      ...(miss ? { error: PROTECTED_SEAT_BROWSER_CHECK_TEXT } : {}),
    },
    refusal.status as ContentfulStatusCode
  );
}

/**
 * A SessionService result that carries a protected-seat refusal (the local
 * `sessionConfigErrorResult` mapping, or a peer's proxied answer) as its own
 * answer, code and status kept (R13); `null` for any other result.
 */
export function protectedSeatResultRefusal(
  c: Context,
  result: { type: string; message?: string; status?: number; code?: string },
  seat: { sessionId: string; sessionName: string; action: ProtectedSeatAction }
): Response | null {
  if (
    result.type !== "error" ||
    (result.code !== PROTECTED_SEAT_REFUSED &&
      result.code !== PROTECTED_SEAT_BUSY)
  ) {
    return null;
  }
  // R8, R13: the same body as every other refusal, so the web app's one
  // confirm can name the session and resend with the confirm; a peer's
  // proxied answer carries only code and text, so the route supplies these.
  const miss = takeBrowserMiss(c, result.code);
  if (miss) logBrowserMiss(miss, seat.sessionId);
  return c.json(
    {
      ok: false,
      code: result.code,
      error: miss ? PROTECTED_SEAT_BROWSER_CHECK_TEXT : (result.message ?? ""),
      sessionId: seat.sessionId,
      sessionName: seat.sessionName,
      action: seat.action,
    },
    (result.status ?? 403) as ContentfulStatusCode
  );
}

/**
 * The name a route's refusal shows for a session it resolved locally or
 * through the hub's federation cache (R7), else its id.
 */
export function refusalSeatName(
  engine: Pick<SyncEngine, "getSession"> | null,
  registry: {
    getAllRemoteSessions: () => Array<{
      id: string;
      metadata?: { name?: string } | null;
    }>;
  } | null,
  sessionId: string
): string {
  const local = engine?.getSession(sessionId);
  if (local) return protectedSeatName(local);
  const remote = registry?.getAllRemoteSessions().find(s => s.id === sessionId);
  return remote?.metadata?.name || sessionId;
}

/**
 * `app.onError`'s protected-seat branch (R13, `buildWebApp.ts`): a refusal that
 * reached it is the caller's answer, logged at warn so it never reaches
 * Sentry; `null` for any other error.
 */
export function protectedSeatErrorResponse(
  err: unknown,
  c: Context,
  errorLogger?: ErrorLogger | null
): Response | null {
  if (!isProtectedSeatRefusal(err)) return null;
  // C1: a browser-only miss writes its own line in place of this one.
  if (!browserMisses.has(c.req.raw) || err.code !== PROTECTED_SEAT_REFUSED) {
    errorLogger?.warn(err.message, {
      category: PROTECTED_SEAT_REFUSAL_CATEGORY,
      statusCode: err.status,
      requestPath: c.req.path,
      requestMethod: c.req.method,
    });
  }
  return protectedSeatRefusalResponse(c, err, errorLogger);
}

// ── the notice (R14, C3; Task 17) ───────────────────────────────────────────

/**
 * R14 (C3): one push notice to the operator per confirmed change and per flag
 * set or clear, so a forged confirm or a stray scripted click is seen at once.
 * Task 17: it goes through the one sender (`push/protectedSeatNotice.ts`,
 * wired at start), which pushes here and on every online peer with the notice
 * tag, writes the one `protected-seat` line with the counts, and is never
 * awaited. Its push type is exempt from the per-session mute (OP-8).
 */
export function notifyProtectedSeatChange(
  session: Session,
  action: ProtectedSeatAction,
  route: string,
  evidence?: string
): void {
  sendProtectedSeatNotice(
    session,
    action === "set-flag"
      ? {
          kind: isProtectedSeat(session) ? "flag-set" : "flag-cleared",
          action,
        }
      : { kind: "change-confirmed", action },
    route,
    evidence
  );
}

// ── one confirmed change (R9) ───────────────────────────────────────────────

/** The node's one hold: a second confirmed change while one runs answers 409. */
export const protectedSeatHold = new ProtectedSeatHold();

export type ConfirmedChangeDeps = {
  engine: Pick<SyncEngine, "getSession"> | null;
  errorLogger?: ErrorLogger | null;
};

/**
 * Run a route's existing call as ONE operator-confirmed change (R4, R9, R14):
 * on the node that holds the session, enter the hold (409 busy when another
 * confirmed change runs or settles) and leave it in `finally`; run `fn` inside
 * the confirmed-change context; map a `ProtectedSeatRefusal` to its answer; on
 * a successful answer on that node, send the R14 notice. On a hub that only
 * forwards (the session lives elsewhere) the context carries the confirm to
 * the owner, which holds and notifies itself.
 */
export async function withConfirmedChange(
  c: Context,
  deps: ConfirmedChangeDeps,
  session: GuardedSession,
  action: ProtectedSeatAction,
  route: string,
  fn: () => Promise<Response>,
  origin?: CallerOrigin
): Promise<Response> {
  const local = deps.engine?.getSession(session.id) ?? null;
  let holder: number | null = null;
  if (local) {
    const entered = protectedSeatHold.tryEnter(
      session.id,
      local.active === true
    );
    if (!entered.ok) {
      return protectedSeatRefusalResponse(
        c,
        new ProtectedSeatRefusal(local, action, true)
      );
    }
    holder = entered.holder;
    if (entered.tookOverAgeMs !== undefined) {
      logProtectedSeat(
        deps.errorLogger,
        local,
        `hold:${action}`,
        "warn",
        `took over a confirmed change still running after ${Math.round(entered.tookOverAgeMs)} ms`
      );
    }
  }
  let succeeded = false;
  try {
    const response = await runConfirmedChange(
      { sessionId: session.id, action, route, ...(origin ? { origin } : {}) },
      fn
    );
    succeeded = response.status < 400;
    if (succeeded && local) {
      // The seat as it reads after the change (a set or a clear of the flag).
      // Task 24 (V11): the caller's origin class, from this request's own
      // facts, or from the forwarded ones on an owner a hub proxied to.
      notifyProtectedSeatChange(
        deps.engine?.getSession(session.id) ?? local,
        action,
        route,
        origin?.evidence ??
          receiveForwardedOrigin(forwardedOrigin(c), "send")?.via.evidence
      );
    }
    return response;
  } catch (err) {
    if (isProtectedSeatRefusal(err)) {
      return protectedSeatRefusalResponse(c, err, deps.errorLogger);
    }
    throw err;
  } finally {
    if (holder !== null) {
      protectedSeatHold.leave(session.id, holder, {
        respawnStarted: succeeded && actionRestarts(action),
      });
    }
  }
}

/**
 * A route's shape in one call: when the request is operator-confirmed for this
 * session ({@link confirmedChangeFor}), run `fn` as one confirmed change, with
 * this request's caller origin to forward; otherwise run `fn` as today (on a
 * protected seat the engine facade then refuses by itself).
 */
export function runMaybeConfirmed(
  c: Context<WebAppEnv>,
  deps: ConfirmedChangeDeps,
  session: GuardedSession,
  action: ProtectedSeatAction,
  route: string,
  fn: () => Promise<Response>
): Promise<Response> {
  if (!confirmedChangeFor(c, deps.engine, session)) return fn();
  return withConfirmedChange(
    c,
    deps,
    session,
    action,
    route,
    fn,
    requestCallerOrigin(c)
  );
}

/**
 * The receivers' shape: when the forwarded confirm names this protected
 * session ({@link forwardedProtectedSeatConfirm}), run `fn` as one confirmed
 * change on this (the owning) node; otherwise as today.
 */
export function runMaybeForwardedConfirmed(
  c: Context<WebAppEnv>,
  deps: ConfirmedChangeDeps,
  session: Session,
  action: ProtectedSeatAction,
  route: string,
  fn: () => Promise<Response>
): Promise<Response> {
  if (!seatIsGuarded(session) || !forwardedProtectedSeatConfirm(c, session)) {
    return fn();
  }
  return withConfirmedChange(c, deps, session, action, route, fn);
}

/**
 * Task 26 (LP-5): a message send the agent program runs as a session command
 * (`protectedSeatMessageAction`: `/clear` and, since fix round 2, its other
 * names, `/exit` and `/stop`) runs as one maybe-confirmed change of that
 * command's action (the hub's own confirm test, or the owner's forwarded one),
 * so a confirmed command reaches the engine's check inside its context; any
 * other text is sent as today. A refusal or a busy seat comes back as
 * `{response}`.
 */
export async function sendMaybeConfirmedClear<T>(
  c: Context<WebAppEnv>,
  deps: ConfirmedChangeDeps,
  seat: { session: Session; forwarded: boolean } | { id: string },
  text: string,
  route: string,
  send: () => Promise<T>
): Promise<{ result: T } | { response: Response }> {
  const action = protectedSeatMessageAction(text);
  if (!action) return { result: await send() };
  let sent: { result: T } | undefined;
  const fn = async (): Promise<Response> => {
    sent = { result: await send() };
    return c.body(null, 204);
  };
  const response =
    "session" in seat && seat.forwarded
      ? await runMaybeForwardedConfirmed(
          c,
          deps,
          seat.session,
          action,
          route,
          fn
        )
      : await runMaybeConfirmed(
          c,
          deps,
          "session" in seat ? seat.session : seat,
          action,
          route,
          fn
        );
  return sent ?? { response };
}

// ── the flag's own routes (R2) ──────────────────────────────────────────────

const protectedSeatBodySchema = z
  .object({ protectedSeat: z.boolean() })
  .strict();

/** The 403 of an unconfirmed set or clear: it names the session, never a caller. */
function flagRefusal(
  c: Context,
  session: GuardedSession,
  errorLogger?: ErrorLogger | null
): Response {
  const sessionName = protectedSeatName(session);
  const miss = takeBrowserMiss(c, PROTECTED_SEAT_REFUSED);
  if (miss) logBrowserMiss(miss, session.id, errorLogger);
  return c.json(
    {
      ok: false,
      code: PROTECTED_SEAT_REFUSED,
      error: miss
        ? PROTECTED_SEAT_BROWSER_CHECK_TEXT
        : `Changing the protection of "${sessionName}" needs the operator's confirm in the web app. The session was not changed.`,
      sessionId: session.id,
      sessionName,
      action: "set-flag",
    },
    403
  );
}

/** The owning node's write, shared by the local leg and the receiver. */
export function applyProtectedSeatOnOwner(
  c: Context,
  engine: Pick<SyncEngine, "updateSessionProtectedSeat">,
  session: { id: string },
  value: boolean,
  route: string
): Response {
  const result = engine.updateSessionProtectedSeat(session.id, value, route);
  switch (result.status) {
    case "applied":
    case "unchanged":
      return c.json({ ok: true, protectedSeat: value });
    case "not_found":
      return c.json({ error: "Session not found" }, 404);
    default:
      return c.json(
        {
          error: "The protected-seat flag could not be stored on this node",
          code: "protected_seat_write_failed",
        },
        500
      );
  }
}

/** What the hub-side flag route reads. */
export type ProtectedSeatRouteDeps = {
  getSyncEngine: () => SyncEngine | null;
  getSessionService: () => Pick<SessionService, "proxyPinRequest"> | null;
  getNodeRegistry: () => Pick<
    NodeRegistry,
    | "locateSession"
    | "locateSessionByTag"
    | "nodeSupports"
    | "hasPolledInfo"
    | "getNodeIdentity"
    | "updateCachedSessionProtectedSeat"
  > | null;
  errorLogger?: ErrorLogger | null;
};

const FLAG_ROUTE = "PUT /api/sessions/:id/protected-seat";
const FLAG_RECEIVER_ROUTE = "PUT /api/federation/sessions/:id/protected-seat";

/**
 * `PUT /api/sessions/:id/protected-seat` (R2): set or clear the flag, only
 * with the web app's confirm (R4). A local session is written here; a remote
 * one is forwarded to its owner (after the capability gate: 409
 * `protected_seat_unsupported` for an owner that cannot store the flag) with
 * the confirm, and the hub's cached copy follows on success.
 */
export async function handleProtectedSeatRequest(
  c: Context<WebAppEnv>,
  deps: ProtectedSeatRouteDeps
): Promise<Response> {
  const engine = deps.getSyncEngine();
  if (!engine) return c.json({ error: "Not ready" }, 503);
  const body = await c.req.json().catch(() => undefined);
  const parsed = protectedSeatBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: "The body must be exactly { protectedSeat: boolean }",
        code: "invalid_body",
      },
      400
    );
  }
  const value = parsed.data.protectedSeat;
  const namespace = c.get("namespace") as string;
  const idOrTag = c.req.param("id") as string;
  const confirmDeps: ConfirmedChangeDeps = {
    engine,
    errorLogger: deps.errorLogger ?? null,
  };

  const local = resolveSessionForNamespace(engine, idOrTag, namespace);
  if (local.ok) {
    if (!readProtectedSeatConfirm(c, local.session)) {
      return flagRefusal(c, local.session, deps.errorLogger);
    }
    return withConfirmedChange(
      c,
      confirmDeps,
      local.session,
      "set-flag",
      FLAG_ROUTE,
      async () =>
        applyProtectedSeatOnOwner(c, engine, local.session, value, FLAG_ROUTE),
      requestCallerOrigin(c)
    );
  }
  const notFound = c.json({ error: "Session not found" }, 404);
  // #1097: another namespace's session reads as absent, never as 403.
  if (local.status === 403) return notFound;
  const registry = deps.getNodeRegistry();
  const located =
    registry?.locateSession(idOrTag) ??
    registry?.locateSessionByTag(idOrTag) ??
    null;
  if (!registry || !located) return notFound;
  if (!readProtectedSeatConfirm(c, located.session)) {
    // #1097: a summary carries no namespace, so the hub cannot tell another
    // namespace's session from this caller's: the owner decides (404 for
    // another namespace, 403 for no confirm), and a refusal never names a
    // session the caller may not see. The proxy carries no confirm here.
    const unconfirmed = deps.getSessionService();
    if (!unconfirmed || located.status === "offline") return notFound;
    const answer = await unconfirmed.proxyPinRequest(
      located.session.id,
      "/protected-seat",
      "PUT",
      namespace,
      { protectedSeat: value }
    );
    if (answer.type !== "error") return notFound;
    return c.json(
      {
        ok: false,
        error: answer.message,
        ...(answer.code ? { code: answer.code } : {}),
      },
      answer.status as ContentfulStatusCode
    );
  }
  if (located.status === "offline") {
    return c.json(
      {
        error: `The session's node ${located.nodeId} is offline, so its protection was not changed`,
        code: "node_offline",
      },
      503
    );
  }
  const gate = capabilityNodeRefusal(registry, located.nodeId, {
    capability: PROTECTED_SEAT_CAPABILITY,
    unsupportedCode: PROTECTED_SEAT_UNSUPPORTED,
    notPolled: label =>
      `${label} has not answered yet, so a session cannot be protected there. Try again in a moment.`,
    unsupported: label =>
      `${label} runs a Hapimatic version that cannot protect a session. Update it first.`,
  });
  if (gate) return c.json(gate.body, gate.status);
  const service = deps.getSessionService();
  if (!service) return notFound;
  const sessionId = located.session.id;
  return withConfirmedChange(
    c,
    confirmDeps,
    located.session,
    "set-flag",
    FLAG_ROUTE,
    async () => {
      // The confirm rides in the proxy's headers (protectedSeatForwardHeaders,
      // spread by SessionService.proxyToResolvedNode inside this context).
      const result = await service.proxyPinRequest(
        sessionId,
        "/protected-seat",
        "PUT",
        namespace,
        { protectedSeat: value }
      );
      if (result.type === "success") {
        // The federation development rule: the hub's cached copy follows a
        // proxied mutation at once.
        registry.updateCachedSessionProtectedSeat(sessionId, value);
        return c.json({ ok: true, protectedSeat: value });
      }
      if (result.type === "not-found") return notFound;
      return c.json(
        {
          error: result.message,
          ...(result.code ? { code: result.code } : {}),
        },
        result.status as ContentfulStatusCode
      );
    },
    requestCallerOrigin(c)
  );
}

/** The JWT route's catalog entry: operator scope, never promoted. */
export const PROTECTED_SEAT_JWT_CATALOG_ENTRY = defineCapability({
  id: "session-lifecycle.protected-seat",
  domain: "session-lifecycle",
  surface: "rest",
  description:
    "Set or clear a session's protected-seat flag (#7405), only with the web app's confirm; its node then refuses restarts, payment changes, archive, abort and delete without one.",
  whenToUse:
    "When the operator protects the Lead PM's session (or removes the protection) in the web app.",
  invocation: {
    kind: "rest",
    method: "PUT",
    path: "/api/sessions/:id/protected-seat",
  },
  auth: "jwt",
  riskTier: "mutating",
  availability: { scope: "operator" },
});

/**
 * `PUT /api/federation/sessions/:id/protected-seat` (R2), the owner's
 * receiver, registered by `sessionMutations.ts` in one line: federation token,
 * strict namespace, the strict body, and the forwarded confirm.
 */
export function registerProtectedSeatReceiver(
  app: Hono<WebAppEnv>,
  deps: FederationDeps
): void {
  app.put(
    "/federation/sessions/:id/protected-seat",
    cataloged(
      defineCapability({
        id: "session-lifecycle.api-federation-sessions-protected-seat",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Set or clear a session's protected-seat flag on the node that owns it, only with the confirm its hub forwarded (#7405). Peer-incoming receiver.",
        whenToUse:
          "When the protected-seat flag of a session whose process lives on a remote federation node is set or cleared from the web app.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/federation/sessions/:id/protected-seat",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      const engine = deps.getSyncEngine();
      if (!engine) return c.json({ error: "Not connected" }, 503);
      const session = engine.getSession(c.req.param("id"));
      if (!session) return c.json({ error: "Session not found" }, 404);
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      const body = await c.req.json().catch(() => undefined);
      const parsed = protectedSeatBodySchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          {
            error: "The body must be exactly { protectedSeat: boolean }",
            code: "invalid_body",
          },
          400
        );
      }
      if (!forwardedProtectedSeatConfirm(c, session)) {
        return flagRefusal(c, session);
      }
      return withConfirmedChange(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "set-flag",
        FLAG_RECEIVER_ROUTE,
        async () =>
          applyProtectedSeatOnOwner(
            c,
            engine,
            session,
            parsed.data.protectedSeat,
            FLAG_RECEIVER_ROUTE
          )
      );
    }
  );
}
