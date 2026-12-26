// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from "hono";
import {
  BackgroundClearedSchema,
  CLEAR_FINISHED_BACKGROUND_METHOD,
  defineCapability,
  isBackgroundClearCode,
  type BackgroundClearCode,
  type BackgroundClearRefusal,
  type BackgroundClearResult,
} from "@hapi/protocol";
import { AgentTranscriptQuerySchema } from "@hapi/protocol/schemas";
import type { WebAppEnv } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import { isPeerWithoutBillableSwitch } from "./billableSwitch";
import { requireSyncEngine } from "./guards";
import type { ProxyResult } from "./sessionMutationHandlers";
import { cataloged } from "../../capabilities/cataloged";
import { getKnownSecretLiterals } from "../../services/knownSecretLiterals";
import type { SyncEngine } from "../../sync/syncEngine";
import type { SessionService } from "../../services/sessionService";
import { agentTranscriptPage } from "../../sync/transcript/agentTranscriptPage";

/**
 * Background-agent peek route (issue #4386, R3/R4). Serves one background
 * agent's `subagents/agent-<id>.jsonl` from the owning node's disk, newest-first
 * and scrubbed, through the transcript-serve seam (see `agentTranscriptPage`).
 *
 * **Gate = token-stats, NOT requireSessionFromParam.** `engine.getSession(id)`;
 * a missing session OR one in another namespace answers **404 `Session not
 * found`** (never 403 — that form leaks no existence, #1097). Local sessions
 * only: a federated session has no local record and answers the same 404 until
 * #4387 moves the read behind `SessionService`.
 *
 * **Never `readonly` (#3837 R12).** Historical conversation content must not be
 * generically invocable, so the capability is the sensitive-read tier
 * (`riskTier: "mutating"`) and the route is listed in the never-readonly catalog
 * test (`shared/src/capabilityCatalog/never-readonly.test.ts`).
 */

/** This node's known instance tokens (cached by the service), as the transcript routes use. */
const defaultLiterals = (): readonly string[] =>
  getKnownSecretLiterals({ ownToken: null });

// ── "Clear finished" (issue #7774) ────────────────────────────────────────────

const CLEAR_REFUSALS: Record<BackgroundClearCode, string> = {
  session_not_found: "Session not found",
  unsupported: "The session's program or node is older than this button",
  not_connected: "The session's program is not connected",
  transport_failed: "The session's program did not answer",
};

function clearRefusal(code: BackgroundClearCode): BackgroundClearRefusal {
  return { ok: false, error: CLEAR_REFUSALS[code], code };
}

/**
 * Ask the program of a session that lives on this node to drop what has ended.
 * The list is the program's own, so nothing is cleared on the hub. An older
 * program and a closed session both lack the method: the older program has
 * registered `set-model`, which every program registers after this one.
 */
export async function clearFinishedOnOwner(
  engine: Pick<SyncEngine, "hasSessionMethod" | "invokeCapability">,
  sessionId: string
): Promise<BackgroundClearResult> {
  if (!engine.hasSessionMethod(sessionId, CLEAR_FINISHED_BACKGROUND_METHOD)) {
    return clearRefusal(
      engine.hasSessionMethod(sessionId, "set-model")
        ? "unsupported"
        : "not_connected"
    );
  }
  try {
    const answer = BackgroundClearedSchema.safeParse(
      await engine.invokeCapability(
        sessionId,
        CLEAR_FINISHED_BACKGROUND_METHOD,
        {}
      )
    );
    return answer.success ? answer.data : clearRefusal("transport_failed");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return clearRefusal(
      message.includes("RPC handler not registered") ||
        message.includes("RPC socket disconnected")
        ? "not_connected"
        : "transport_failed"
    );
  }
}

/** What the node that owns the session answered, in the same words. */
function clearResultFromPeer(result: ProxyResult): BackgroundClearResult {
  if (result.type === "not-found") return clearRefusal("session_not_found");
  if (result.type === "success") {
    const answer = BackgroundClearedSchema.safeParse(result.data);
    return answer.success ? answer.data : clearRefusal("transport_failed");
  }
  if (isBackgroundClearCode(result.code)) return clearRefusal(result.code);
  return clearRefusal(
    isPeerWithoutBillableSwitch(result) ? "unsupported" : "transport_failed"
  );
}

export function answerClear(c: Context, result: BackgroundClearResult) {
  if (result.ok) return c.json(result, 200);
  return c.json(result, result.code === "session_not_found" ? 404 : 409);
}

export function createBackgroundAgentsRoutes(
  getSyncEngine: () => SyncEngine | null,
  getLiterals: () => readonly string[] = defaultLiterals,
  // Issue #4387: federation-aware peek. When wired, the route proxies a
  // federated session's read to the owning node via SessionService; when
  // absent (unit tests) it falls back to the local on-disk reader below.
  getSessionService?: () => SessionService | null
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  const numQuery = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const strQuery = (raw: string | undefined): string | undefined =>
    raw === undefined || raw === "" ? undefined : raw;

  app.get(
    "/sessions/:id/background-agents/:agentId/transcript",
    cataloged(
      defineCapability({
        id: "session-introspection.background-agent-transcript",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Read one background agent's sub-transcript (tool calls + reasoning) newest-first, secret tokens and approval nonces masked, tool results capped. Read-only. Namespace-scoped, local sessions only.",
        whenToUse:
          "When peeking into a background agent from the Background Agents modal.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/sessions/:id/background-agents/:agentId/transcript",
        },
        auth: "jwt",
        // Historical conversation content → never readonly (#3837 R12).
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    async c => {
      const engine = requireSyncEngine(c, getSyncEngine);
      if (engine instanceof Response) return engine;

      const sessionId = c.req.param("id");
      const agentId = c.req.param("agentId");
      const namespace = c.get("namespace");

      // Sender-side gate (#4387, federation checklist step 4): a cross-namespace
      // LOCAL session → 404 (no existence leak, never 403). A session that is
      // NOT local is NOT rejected here — it may be federated, so it falls
      // through to SessionService, which proxies the read to the owning node
      // (the receiver re-asserts namespace ownership there). This replaces
      // #4386's local-only `!localSession → 404` gate.
      const localSession = engine.getSession(sessionId);
      if (localSession && localSession.namespace !== namespace) {
        return c.json({ error: "Session not found" }, 404);
      }

      const parsed = AgentTranscriptQuerySchema.safeParse({
        limit: numQuery(c.req.query("limit")),
        before: strQuery(c.req.query("before")),
        after: strQuery(c.req.query("after")),
        full: strQuery(c.req.query("full")),
      });
      if (!parsed.success) {
        return c.json(
          { error: "Invalid query", details: parsed.error.issues },
          400
        );
      }

      // Federation-aware read (#4387): local → #4386's on-disk reader; federated
      // → proxy to the owning node. The whole validated query is forwarded
      // unchanged so #4388's `after` live-tail crosses the hub untouched.
      const sessionService = getSessionService?.();
      if (sessionService) {
        const result = await sessionService.getAgentTranscriptPage(
          sessionId,
          agentId,
          parsed.data,
          namespace
        );
        if (result.type === "not-found") {
          return c.json({ error: "Session not found" }, 404);
        }
        if (result.type === "error") {
          return c.json(
            { error: result.message },
            result.status as 400 | 404 | 500 | 502 | 503
          );
        }
        return c.json(result.data);
      }

      // Fallback: SessionService not wired (e.g. unit tests) — local node only.
      if (!localSession) {
        return c.json({ error: "Session not found" }, 404);
      }
      const paths = engine.getAgentTranscriptPaths(sessionId);
      if (!paths) {
        return c.json({ error: "transcript not yet available" }, 404);
      }

      const result = await agentTranscriptPage({
        subagentsDir: paths.subagentsDir,
        ccSessionId: paths.ccSessionId,
        agentId,
        query: {
          limit: parsed.data.limit,
          before: parsed.data.before,
          after: parsed.data.after,
          full: parsed.data.full === "1",
        },
        literals: getLiterals(),
      });
      if (!result.ok) {
        return c.json({ error: result.error }, result.status);
      }
      return c.json(result.page);
    }
  );

  const clearLimiter = createRateLimiter({ name: "background-clear" });

  app.post(
    "/sessions/:id/background/clear-finished",
    cataloged(
      defineCapability({
        id: "session-lifecycle.background-clear-finished",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Drop the finished and failed background agents and shells from a session's list; what runs stays. The session's own program does it, on the node that owns the session.",
        whenToUse:
          "When the user presses Clear finished in the Background Agents window.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/background/clear-finished",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    clearLimiter,
    async c => {
      const engine = requireSyncEngine(c, getSyncEngine);
      if (engine instanceof Response) return engine;
      const sessionId = c.req.param("id");
      const namespace = c.get("namespace");
      const localSession = engine.getSession(sessionId);
      if (localSession) {
        // Another namespace's session reads as absent (#1097), and is not proxied.
        return answerClear(
          c,
          localSession.namespace === namespace
            ? await clearFinishedOnOwner(engine, sessionId)
            : clearRefusal("session_not_found")
        );
      }
      const service = getSessionService?.();
      if (!service) return answerClear(c, clearRefusal("session_not_found"));
      return answerClear(
        c,
        clearResultFromPeer(
          await service.proxyPinRequest(
            sessionId,
            "/background/clear-finished",
            "POST",
            namespace
          )
        )
      );
    }
  );

  return app;
}
