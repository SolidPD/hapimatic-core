// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { z } from "zod";
import {
  apiKeyRefVaultId,
  defineCapability,
  isModelModeAllowedForFlavor,
  isPermissionModeAllowedForFlavor,
  isQualifiedApiKeyRef,
  isUsableNodeIdForSharing,
  mcpLiveToggleRefusal,
} from "@hapi/protocol";
import {
  AgentTranscriptQuerySchema,
  ApplySessionConfigSchema,
  RelaunchRequestSchema,
} from "@hapi/protocol/schemas";
import { agentTranscriptPage } from "../../../sync/transcript/agentTranscriptPage";
import { getKnownSecretLiterals } from "../../../services/knownSecretLiterals";
import type { WebAppEnv } from "../../middleware/auth";
import type { FederationDeps } from "./shared";
import { checkCallerNamespace, checkFederationToken } from "./shared";
import { resolveLocalNodeIdentity } from "../../../config/nodeLabel";
import {
  ACCOUNT_EXHAUSTED_CODE,
  checkAccountHeadroom,
  headroomWarnings,
  sessionModelFamily,
} from "../../../accounts/accountHeadroom";
import { cataloged } from "../../../capabilities/cataloged";
import { errorClass } from "../apiKeys";
import { answerClear, clearFinishedOnOwner } from "../backgroundAgents";
import { logAndJson } from "../routeErrorHelper";
import { runCapabilityInvoke } from "../capabilityPolicy";
import {
  applyOperatorFacingOnOwner,
  forwardedOperatorFacingCaller,
  OPERATOR_FACING_INVALID_BODY,
} from "../cliOperatorFacing";
import { forwardedPinCaller } from "../pinRouteHelpers";
import {
  protectedSeatRefusalResponse,
  registerProtectedSeatReceiver,
  runMaybeForwardedConfirmed,
} from "../protectedSeatGuard";
import { isProtectedSeatRefusal } from "../../../sync/protectedSeat";
import {
  NativeConfigError,
  nativeConfigProblem,
  pickNativeConfig,
  readAppliedNativeFields,
} from "../../../sync/nativeSessionConfig";
import {
  OPERATOR_FACING_MUTATION,
  SESSION_FIELD_MUTATIONS,
  RENAME_MUTATION,
  registerFederationFieldReceiver,
  resolveClientInvalidBody,
} from "../sessionMutationHandlers";

export function createSessionMutationRoutes(
  deps: FederationDeps
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  // ─── Schemas ───
  // Issue #2082: the 8 per-session field-mutation schemas moved to the shared
  // `sessionMutationHandlers` descriptor table (single source of truth for both
  // the client route and these receivers). The rename receiver + the 7 looped
  // PUT receivers reference `<descriptor>.schema`. Only the non-field receiver
  // schemas (mcp-toggle / mcp-set-desired / account) remain local.
  const federationMcpToggleSchema = z.object({
    serverName: z.string().min(1),
    enabled: z.boolean(),
  });

  // Issue #2256: set-model federation receiver schema (field is `modelMode`,
  // matching the landed #2421 handler contract).
  const federationSetModelSchema = z.object({
    modelMode: z.string().min(1),
  });

  // Issue #2346: set-permission-mode federation receiver schema. Field is `mode`;
  // kept as z.string() here — the client route's SetPermissionModeRequestSchema
  // and the CLI resolvePermissionMode enum-validate it; the receiver only forwards.
  const federationSetPermissionModeSchema = z.object({
    mode: z.string().min(1),
  });

  const federationMcpSetDesiredSchema = z.object({
    desired: z.record(z.string(), z.boolean()),
  });

  // Issue #6740: exactly one of an account or an API key, the key by QUALIFIED
  // ref only: a bare id means "the resolving node's vault", so a hub never sends one.
  const federationAccountSchema = z
    .object({
      accountUuid: z.string().optional(),
      apiKeyId: z.string().refine(isQualifiedApiKeyRef).optional(),
      originatingNodeId: z.string().optional(),
      // Issue #5879: the hub forwards the caller's override of the headroom check.
      forceAccount: z.boolean().optional(),
    })
    .refine(b => (b.accountUuid === undefined) !== (b.apiKeyId === undefined));

  // ─── Node-to-node endpoint: PATCH /federation/sessions/:id (rename) ─
  app.patch(
    "/federation/sessions/:id",
    cataloged(
      defineCapability({
        id: "session-lifecycle.api-federation-sessions-rename",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Rename a session on the federation node that owns it. Peer-incoming receiver; the hub proxies here when the target session runs on this node.",
        whenToUse:
          "When a rename must be applied to a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "PATCH",
          path: "/api/federation/sessions/:id",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = RENAME_MUTATION.schema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: resolveClientInvalidBody(RENAME_MUTATION, parsed.error) },
          400
        );
      }

      try {
        await RENAME_MUTATION.applyLocal(
          engine,
          sessionId,
          RENAME_MUTATION.extractValue(parsed.data)
        );
        return c.json({ ok: true });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to rename session";
        if (message.includes("concurrently") || message.includes("version")) {
          return logAndJson(c, error, 409, {
            errorLogger: deps.errorLogger ?? null,
            category: "federation-rename-session",
            fallbackMessage: "Failed to rename session",
          });
        }
        return logAndJson(c, error, 500, {
          errorLogger: deps.errorLogger ?? null,
          category: "federation-rename-session",
          fallbackMessage: "Failed to rename session",
        });
      }
    }
  );

  // ─── Node-to-node endpoint: GET /federation/sessions/:id/token-stats ─
  // Issue #1671 (epic #1662, Sub I): peer-incoming READ of the owning node's
  // `v_session_totals` + per-turn breakdown. A per-session token-stats read must
  // not leak another namespace's data, so checkCallerNamespace is applied (404
  // on mismatch, mirroring the mutation receivers).
  app.get(
    "/federation/sessions/:id/token-stats",
    cataloged(
      defineCapability({
        id: "session-introspection.api-federation-sessions-token-stats",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Read a session's token-usage totals and per-turn breakdown from the node that owns it. Peer-incoming receiver behind namespace ownership.",
        whenToUse:
          "When the hub needs token statistics for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/sessions/:id/token-stats",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      return c.json(engine.getSessionTokenStats(sessionId));
    }
  );

  // ─── Node-to-node endpoint: GET /federation/sessions/:id/workflow-state ─
  // Issue #1672 (epic #1662, Sub J): peer-incoming READ of the owning node's
  // `v_workflow_state` badge + per-turn label events. Mirrors the token-stats
  // receiver — checkCallerNamespace guards against cross-namespace leakage.
  app.get(
    "/federation/sessions/:id/workflow-state",
    cataloged(
      defineCapability({
        id: "session-introspection.api-federation-sessions-workflow-state",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Read a session's workflow-state badge and per-turn label events from the node that owns it. Peer-incoming receiver behind namespace ownership.",
        whenToUse:
          "When the hub needs the workflow-state badge for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/sessions/:id/workflow-state",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      return c.json(engine.getSessionWorkflowState(sessionId));
    }
  );

  // ─── Node-to-node endpoint: GET /federation/sessions/:id/background-agents/:agentId/transcript ─
  // Issue #4387 (epic #4382, Sub E): peer-incoming READ of ONE background
  // agent's sub-transcript, served newest-first and REDACTED from the owning
  // node's disk via #4386's reader (`agentTranscriptPage`, which validates the
  // agentId, guards path-traversal, caps and scrubs). The owning node redacts
  // before anything crosses — the hub never sees raw text. checkCallerNamespace
  // guards against cross-namespace leakage (404 on mismatch, mirroring the
  // token-stats / workflow-state receivers). Cataloged at the sensitive-read
  // tier (riskTier "mutating", #3837 R12 — historical conversation content is
  // never generically invocable), matching #4386's local route.
  const numQuery = (raw: string | undefined): number | undefined => {
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const strQuery = (raw: string | undefined): string | undefined =>
    raw === undefined || raw === "" ? undefined : raw;

  app.get(
    "/federation/sessions/:id/background-agents/:agentId/transcript",
    cataloged(
      defineCapability({
        id: "session-introspection.api-federation-sessions-background-agent-transcript",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Read one background agent's sub-transcript (newest-first, scrubbed, capped) from the node that owns the session. Peer-incoming receiver behind namespace ownership.",
        whenToUse:
          "When the hub needs a background agent's peek pages for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/sessions/:id/background-agents/:agentId/transcript",
        },
        auth: "federation-token",
        // Historical conversation content → never readonly (#3837 R12), same
        // tier as #4386's local route.
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const agentId = c.req.param("agentId");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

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
        literals: getKnownSecretLiterals({ ownToken: null }),
      });
      if (!result.ok) {
        return c.json({ error: result.error }, result.status);
      }
      return c.json(result.page);
    }
  );

  // Issue #7405 (R2): the protected-seat flag's receiver (protectedSeatGuard.ts).
  registerProtectedSeatReceiver(app, deps);

  // ─── Node-to-node endpoint: PUT /federation/sessions/:id/operator-facing ─
  // Issue #7225 (R6, R7; expert review XF4): hand-written, never the generic
  // loop, because a clear is decided HERE, on the owning node, against this
  // node's own record of the session and the caller its hub forwarded (the
  // hub's cached summary can be a poll behind after a re-parent), and because
  // the generic receiver reads a garbled body as `null`, which for this mark is
  // a clear. Strict namespace check (#6224: a receiver added later is strict).
  app.put(
    "/federation/sessions/:id/operator-facing",
    cataloged(
      defineCapability({
        id: "session-lifecycle.api-federation-sessions-operator-facing",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Set or clear a session's operator-facing mark on the node that owns it, deciding a clear against this node's record and the caller the hub forwarded. Peer-incoming receiver.",
        whenToUse:
          "When the operator-facing mark of a session whose process lives on a remote federation node is set or cleared.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/federation/sessions/:id/operator-facing",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }
      const session = engine.getSession(c.req.param("id"));
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      const body = await c.req.json().catch(() => undefined);
      const parsed = OPERATOR_FACING_MUTATION.schema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: OPERATOR_FACING_INVALID_BODY, code: "invalid_body" },
          400
        );
      }
      const answer = applyOperatorFacingOnOwner(
        engine,
        session,
        OPERATOR_FACING_MUTATION.extractValue(parsed.data),
        forwardedOperatorFacingCaller(c, forwardedPinCaller(c)),
        "PUT /api/federation/sessions/:id/operator-facing"
      );
      return c.json(answer.body, answer.status);
    }
  );

  // ─── Node-to-node endpoints: the 7 uniform PUT field receivers ─
  // Issue #2082: loop the shared descriptor table. Each PUT receiver is
  // token → engine-null → getSession → checkCallerNamespace → schema →
  // engine.update → logAndJson. rename is PATCH (dynamic 400 +
  // concurrency→409), so it keeps its hand-written receiver above.
  for (const descriptor of SESSION_FIELD_MUTATIONS) {
    // Issue #7225: a hand-written receiver (operator-facing) is skipped too.
    if (descriptor.method !== "PUT" || descriptor.handWrittenReceiver) continue;
    registerFederationFieldReceiver(
      app,
      deps,
      descriptor,
      checkCallerNamespace
    );
  }

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/background/clear-finished ─
  // (issue #7774: "Clear finished" for a session this node owns)
  app.post(
    "/federation/sessions/:id/background/clear-finished",
    cataloged(
      defineCapability({
        id: "session-lifecycle.api-federation-background-clear-finished",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Drop what has ended from the background list of a session this node owns. Peer-incoming receiver; the hub proxies here for a remote-owned session.",
        whenToUse:
          "When Clear finished is pressed for a session whose program runs on another node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/background/clear-finished",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }
      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }
      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;
      return answerClear(c, await clearFinishedOnOwner(engine, sessionId));
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/mcp-toggle ─
  // (closes the federation gap left by issue #1077 — the route was
  // expected by SessionService.mcpToggle but never implemented)
  app.post(
    "/federation/sessions/:id/mcp-toggle",
    cataloged(
      defineCapability({
        id: "mcp.api-federation-sessions-mcp-toggle",
        domain: "mcp",
        surface: "rest",
        description:
          "Enable or disable one MCP server for a session on the node that owns it. Peer-incoming receiver; the hub proxies here for a remote-owned session.",
        whenToUse:
          "When toggling an MCP server for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/mcp-toggle",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = federationMcpToggleSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      try {
        const result = await engine.mcpToggle(
          sessionId,
          parsed.data.serverName,
          parsed.data.enabled
        );
        if (result.ok) return c.json(result, 200);
        if (result.code === "local_mode_not_supported")
          return c.json(result, 501);
        // Issue #6171: refused by engine.mcpToggle before any write.
        if (result.code === "hapi_protected") return c.json(result, 400);
        return c.json(result, 409);
      } catch (err) {
        deps.errorLogger?.warn("[Federation] mcpToggle failed", {
          category: "federation-mcp-toggle",
          stack: err instanceof Error ? err.stack : null,
          context: { sessionId },
        });
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: "transport_failed",
          },
          409
        );
      }
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/set-model ─
  // Issue #2256: federation half of set-model, mirroring the mcp-toggle
  // receiver above. No 501 branch (the runClaude "set-model" handler exists on
  // every launcher class → method:"config" when no live query). Federation
  // receivers call engine.* directly (never SessionService).
  app.post(
    "/federation/sessions/:id/set-model",
    cataloged(
      defineCapability({
        id: "model-permission.api-federation-sessions-set-model",
        domain: "model-permission",
        surface: "rest",
        description:
          "Change the model mode for a session on the node that owns it. Peer-incoming receiver; the hub proxies here for a remote-owned session.",
        whenToUse:
          "When switching the model for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/set-model",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = federationSetModelSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      try {
        const result = await engine.setModel(sessionId, parsed.data.modelMode);
        if (result.ok) return c.json(result, 200);
        return c.json(result, 409);
      } catch (err) {
        deps.errorLogger?.warn("[Federation] setModel failed", {
          category: "federation-set-model",
          stack: err instanceof Error ? err.stack : null,
          context: { sessionId },
        });
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: "transport_failed",
          },
          409
        );
      }
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/set-permission-mode ─
  // Issue #2346: federation half of set-permission-mode, mirroring the mcp-toggle
  // receiver (KEEPS the 501 local_mode_not_supported branch — unlike set-model,
  // whose handler exists on every launcher). Federation receivers call engine.*
  // directly (never SessionService — see server/CLAUDE.md audience boundary).
  app.post(
    "/federation/sessions/:id/set-permission-mode",
    cataloged(
      defineCapability({
        id: "model-permission.api-federation-sessions-set-permission-mode",
        domain: "model-permission",
        surface: "rest",
        description:
          "Change the permission mode for a session on the node that owns it. Peer-incoming receiver; the hub proxies here for a remote-owned session.",
        whenToUse:
          "When changing the permission mode for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/set-permission-mode",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = federationSetPermissionModeSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      try {
        const result = await engine.setPermissionMode(
          sessionId,
          parsed.data.mode
        );
        if (result.ok) return c.json(result, 200);
        if (result.code === "local_mode_not_supported")
          return c.json(result, 501);
        return c.json(result, 409);
      } catch (err) {
        deps.errorLogger?.warn("[Federation] setPermissionMode failed", {
          category: "federation-set-permission-mode",
          stack: err instanceof Error ? err.stack : null,
          context: { sessionId },
        });
        return c.json(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: "transport_failed",
          },
          409
        );
      }
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/capabilities/:method ─
  // Issue #2419 (epic #2416 Sub-Issue C — TRUST-CRITICAL): federation half of the
  // generic capability invoke. The hub proxies here when THIS node owns the
  // session. KD-3: the receiver re-runs the FULL fail-closed gate + input
  // validation + dispatch (`runCapabilityInvoke`) — a peer's gate result is
  // never trusted. Federation receivers call engine.* directly (never
  // SessionService — see server/CLAUDE.md "SessionService Audience Boundary").
  app.post(
    "/federation/sessions/:id/capabilities/:method",
    cataloged(
      defineCapability({
        id: "session-introspection.api-federation-sessions-capabilities-invoke",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Invoke a named session capability on the node that owns the session, re-running the full fail-closed gate. Peer-incoming receiver; a peer's gate result is never trusted.",
        whenToUse:
          "When the hub proxies a generic capability invoke to a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/capabilities/:method",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const method = c.req.param("method");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      // Re-assert namespace ownership on the owning node (envelope-shape 404).
      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => undefined);
      // Federation leg: only the forwarded namespace is known (no userId) —
      // [1B-17]. It is guaranteed present here (checkCallerNamespace passed).
      const caller = {
        namespace: c.req.header("x-hapi-caller-namespace") ?? null,
      };
      const result = await runCapabilityInvoke({
        engine,
        sessionId,
        method,
        body,
        caller,
        logger: deps.errorLogger ?? null,
      });
      return c.json(result.body, result.status);
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/account ─
  // Issue #1456 (Sub-Issue J): federation half of the mid-session account
  // switch. SessionService.switchAccount on the HUB proxies here when this node
  // owns the session; validate caller namespace, then call engine.switchAccount
  // directly (federation receivers call engine.*, never SessionService — see
  // server/CLAUDE.md "SessionService Audience Boundary"). Issue #6740: an API key
  // by qualified ref goes to engine.switchPaymentMethod. This route's acceptance of
  // one is what SESSION_API_KEY_SWITCH_CAPABILITY advertises.
  app.post(
    "/federation/sessions/:id/account",
    cataloged(
      defineCapability({
        id: "accounts.api-federation-sessions-account",
        domain: "accounts",
        surface: "rest",
        description:
          "Switch a session's payment method on the node that owns it, restarting or staging it: an account, or an API key by reference. Peer-incoming receiver for a remote-owned session.",
        whenToUse:
          "When switching the account or API key for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/account",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = federationAccountSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      // #7405: a confirmed change opens the context the payment facade reads.
      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        session.active ? "payment-switch" : "payment-stage",
        "POST /api/federation/sessions/:id/account",
        async () => {
          // Issue #6740: a key target has no headroom check. The engine resolves the
          // key once, requires it shared, and stamps the #5819 marker for a key on
          // this node; a peer's `originatingNodeId` only names the placer.
          if (parsed.data.apiKeyId !== undefined) {
            const { apiKeyId, originatingNodeId } = parsed.data;
            const placedBy = isUsableNodeIdForSharing(originatingNodeId)
              ? originatingNodeId
              : "peer";
            try {
              const result = await engine.switchPaymentMethod(sessionId, {
                kind: "api-key",
                apiKeyId,
                placedBy,
              });
              if (
                result.type === "success" &&
                result.paymentMethod === "api-key"
              ) {
                deps.errorLogger?.info("[Federation] API-key switch", {
                  category: "federation-account-switch",
                  context: {
                    sessionId,
                    apiKeyId: apiKeyRefVaultId(result.apiKeyId),
                    placedBy,
                  },
                });
                const staged = "staged" in result && result.staged;
                return c.json({
                  ok: true,
                  restartRequired: !staged,
                  ...(staged ? { staged: true } : {}),
                  apiKeyId: result.apiKeyId,
                  apiKeyLabel: result.apiKeyLabel,
                  authBinding: result.authBinding,
                });
              }
              const refusal: {
                message: string;
                code?: string;
                httpStatus?: number;
              } =
                result.type === "error"
                  ? result
                  : { message: "Unexpected switch result" };
              const code = refusal.code ?? "unknown";
              const status =
                refusal.httpStatus ??
                (code === "session_not_found" || code === "api_key_not_found"
                  ? 404
                  : code === "unknown"
                    ? 500
                    : 409);
              return c.json(
                { ok: false, error: refusal.message, code },
                status as 400 | 403 | 404 | 409 | 500 | 502 | 503
              );
            } catch (err) {
              // #7405 (R13): a protected-seat refusal is 403, never 500 `unknown`.
              if (isProtectedSeatRefusal(err)) {
                return protectedSeatRefusalResponse(c, err);
              }
              // The class only: a thrown message can carry what it was handling.
              deps.errorLogger?.warn(
                `[Federation] API-key switch failed (${errorClass(err)})`,
                {
                  category: "federation-account-switch",
                  context: { sessionId },
                }
              );
              return c.json(
                {
                  ok: false,
                  error: "The switch failed on this session's node.",
                  code: "unknown",
                },
                500
              );
            }
          }
          const accountUuid = parsed.data.accountUuid!;

          // Issue #5879: THIS node owns the session and holds the account, so it
          // decides headroom — before the kill, so a refusal leaves the session as is.
          const verdict = await checkAccountHeadroom(
            {
              usageService: deps.getUsageService?.() ?? null,
              accountService: deps.getAccountService(),
              nodeIdentity: resolveLocalNodeIdentity(deps.federationConfig),
              errorLogger: deps.errorLogger ?? null,
            },
            {
              accountUuid,
              modelFamily: sessionModelFamily(session),
              forceAccount: parsed.data.forceAccount === true,
            }
          );
          if (verdict.kind === "exhausted" && !verdict.forced) {
            return c.json(
              {
                ok: false,
                error: verdict.message,
                code: ACCOUNT_EXHAUSTED_CODE,
                exhaustion: verdict.exhaustion,
              },
              409
            );
          }
          const rebindWarnings = headroomWarnings(verdict);

          try {
            const result = await engine.switchAccount(sessionId, accountUuid);
            if (result.type === "success") {
              // Issue #1517: return the new accountUuid + claudeAccount so the HUB's
              // SessionService.switchAccount can update its NodeRegistry cache for
              // this peer-owned session (R6) — else other clients stay stale ~10s.
              // Issue #4823: plus the new `authBinding`, so a key→account switch of
              // a peer-owned key session stops naming the key in the hub cache. The
              // body carries no key field: an account binds the session now.
              return c.json(
                {
                  ok: true,
                  restartRequired: true,
                  accountEmail: result.accountEmail,
                  accountUuid: result.accountUuid,
                  claudeAccount: result.claudeAccount,
                  authBinding: result.authBinding,
                  ...(rebindWarnings.length > 0
                    ? { warnings: rebindWarnings }
                    : {}),
                },
                200
              );
            }
            const code = result.code ?? "unknown";
            return c.json(
              { ok: false, error: result.message, code },
              code === "account_not_found" || code === "session_not_found"
                ? 404
                : code === "unknown"
                  ? 500
                  : 409
            );
          } catch (err) {
            // #7405 (R13): a protected-seat refusal is 403, never 409 `transport_failed`.
            if (isProtectedSeatRefusal(err)) {
              return protectedSeatRefusalResponse(c, err);
            }
            deps.errorLogger?.warn("[Federation] switchAccount failed", {
              category: "federation-account-switch",
              stack: err instanceof Error ? err.stack : null,
              context: { sessionId },
            });
            return c.json(
              {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                code: "transport_failed",
              },
              409
            );
          }
        }
      );
    }
  );

  /** Issue #6171: the MCP-set relaunch refusals that are a bad request. */
  const MCP_SET_BAD_REQUEST_CODES = new Set([
    "invalid_request",
    "mcp_set_agent_unsupported",
    "mcp_set_safe_mode_unsupported",
  ]);

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/relaunch ───
  // Issue #2149: federation half of the launcher/safeMode relaunch.
  // SessionService.relaunch on the HUB proxies here when this node owns the
  // session; validate caller namespace, then call engine.relaunchSession directly
  // (federation receivers call engine.*, never SessionService — server/CLAUDE.md
  // "SessionService Audience Boundary"). Placed in sessionMutations.ts for the
  // STRICT checkCallerNamespace guard, NOT sessionLifecycle.ts (whose receivers
  // skip it — the pre-#1097 gap the directive's Task 12 warns against inheriting).
  app.post(
    "/federation/sessions/:id/relaunch",
    cataloged(
      defineCapability({
        id: "session-lifecycle.api-federation-sessions-relaunch",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Relaunch a session on the node that owns it, applying a new launcher, safe-mode or MCP set selection and restarting the process. Peer-incoming receiver for a remote-owned session.",
        whenToUse:
          "When relaunching a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/relaunch",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = RelaunchRequestSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "relaunch",
        "POST /api/federation/sessions/:id/relaunch",
        async () => {
          try {
            const result = await engine.relaunchSession(sessionId, parsed.data);
            if (result.type === "success") {
              return c.json({ ok: true }, 200);
            }
            const code = result.code ?? "unknown";
            return c.json(
              {
                ok: false,
                error: result.message,
                code,
                // Issue #6171: the servers a project-disabled refusal names.
                ...(result.servers ? { servers: result.servers } : {}),
              },
              code === "not_found"
                ? 404
                : code === "relaunch_and_rollback_failed"
                  ? 502
                  : code === "unknown"
                    ? 500
                    : MCP_SET_BAD_REQUEST_CODES.has(code)
                      ? 400
                      : 409
            );
          } catch (err) {
            // #7405 (R13): a protected-seat refusal is 403, never 409 `transport_failed`.
            if (isProtectedSeatRefusal(err)) {
              return protectedSeatRefusalResponse(c, err);
            }
            deps.errorLogger?.warn("[Federation] relaunch failed", {
              category: "federation-relaunch",
              stack: err instanceof Error ? err.stack : null,
              context: { sessionId },
            });
            return c.json(
              {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                code: "transport_failed",
              },
              409
            );
          }
        }
      );
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/apply-config ────
  // Issue #3083: receiver for the four §4.2 live-plane config mutations
  // (permission-mode / model / effort / raw-model). The hub's
  // SessionService.applySessionConfig proxies here for a remote-owned session.
  app.post(
    "/federation/sessions/:id/apply-config",
    cataloged(
      defineCapability({
        id: "model-permission.api-federation-sessions-apply-config",
        domain: "model-permission",
        surface: "rest",
        description:
          "Apply live-plane config (permission mode, model, effort, raw model) to a session on the node that owns it, validated per session flavor. Peer-incoming receiver.",
        whenToUse:
          "When applying a config change to a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/apply-config",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json(
          { ok: false, error: "Session not found", code: "session_not_found" },
          404
        );
      }

      const nsCheck = checkCallerNamespace(c, session, true);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = ApplySessionConfigSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { ok: false, error: "Invalid body", code: "invalid_request" },
          400
        );
      }

      // Ruling A-D5: the receiver is authoritative for per-flavor validation — the
      // only place that holds BOTH the session's namespace and its metadata.flavor.
      // engine.applySessionConfig validates nothing, so without this a peer-token
      // caller could set Claude-only fields on a codex session. NO !active guard:
      // engine.applySessionConfig routes a disconnected session to stageSessionConfig
      // (round-11, #3285), so a remote disconnected session stages here.
      const flavor = session.metadata?.flavor ?? "claude";
      const cfg = parsed.data;
      if (
        (cfg.permissionMode !== undefined &&
          !isPermissionModeAllowedForFlavor(cfg.permissionMode, flavor)) ||
        (cfg.modelMode !== undefined &&
          !isModelModeAllowedForFlavor(cfg.modelMode, flavor)) ||
        ((cfg.effort !== undefined || cfg.rawModel !== undefined) &&
          flavor !== "claude")
      ) {
        return c.json(
          {
            ok: false,
            error: "Config not supported for this session flavor",
            code: "invalid_request",
          },
          400
        );
      }
      // Issue #3962 (R2, R14): a native model or effort change is judged by the
      // session's manifest and the model's efforts, here as on the hub.
      const nativeProblem = pickNativeConfig(cfg)
        ? nativeConfigProblem(session.metadata, cfg)
        : null;
      if (nativeProblem) {
        return c.json(
          { ok: false, error: nativeProblem, code: "invalid_request" },
          400
        );
      }

      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "config-restart",
        "POST /api/federation/sessions/:id/apply-config",
        async () => {
          try {
            // Issue #3769 (Task 1d): forward the owning node's live-apply method to
            // the hub additively, so a remote-owned session's /model route can report
            // {ok:true, method:"sdk"} just like a local one.
            const result = await engine.applySessionConfig(
              sessionId,
              parsed.data
            );
            // Issue #3962 (R13): the runner's applied native fields, which the hub
            // checks before it counts the change as applied.
            const applied = pickNativeConfig(cfg)
              ? readAppliedNativeFields(result)
              : undefined;
            return c.json(
              {
                ok: true,
                method: result.method,
                ...(applied ? { applied } : {}),
              },
              200
            );
          } catch (err) {
            // #7405 (R13): a protected-seat refusal is 403, never 409 `transport_failed`.
            if (isProtectedSeatRefusal(err)) {
              return protectedSeatRefusalResponse(c, err);
            }
            deps.errorLogger?.warn("[Federation] apply-config failed", {
              category: "federation-apply-config",
              stack: err instanceof Error ? err.stack : null,
              context: { sessionId },
            });
            return c.json(
              {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                // Issue #3962: a named native-config refusal keeps its code.
                code:
                  err instanceof NativeConfigError
                    ? err.code
                    : "transport_failed",
              },
              409
            );
          }
        }
      );
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/mcp-set-desired ─
  app.post(
    "/federation/sessions/:id/mcp-set-desired",
    cataloged(
      defineCapability({
        id: "mcp.api-federation-sessions-mcp-set-desired",
        domain: "mcp",
        surface: "rest",
        description:
          "Set the desired enabled/disabled state for a batch of MCP servers on a session on the node that owns it. Peer-incoming receiver for a remote-owned session.",
        whenToUse:
          "When applying a batch MCP desired-state change to a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/mcp-set-desired",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      const body = await c.req.json().catch(() => null);
      const parsed = federationMcpSetDesiredSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "Invalid body" }, 400);
      }

      // Issue #6171: refused before anything is queued or staged.
      const refusal = mcpLiveToggleRefusal(
        session.metadata?.mcpSet,
        parsed.data.desired
      );
      if (refusal) {
        return c.json(
          { ok: false, error: refusal.message, code: refusal.code },
          refusal.code === "hapi_protected" ? 400 : 409
        );
      }

      try {
        const snapshot = engine.setMcpDesired(sessionId, parsed.data.desired);
        return c.json({ ok: true, snapshot });
      } catch (err) {
        return logAndJson(c, err, 500, {
          errorLogger: deps.errorLogger ?? null,
          category: "federation-set-mcp-desired",
          fallbackMessage: "Failed to set MCP desired",
        });
      }
    }
  );

  // ─── Node-to-node endpoint: GET /federation/sessions/:id/mcp-batch-state ─
  app.get(
    "/federation/sessions/:id/mcp-batch-state",
    cataloged(
      defineCapability({
        id: "mcp.api-federation-sessions-mcp-batch-state",
        domain: "mcp",
        surface: "rest",
        description:
          "Read the in-flight MCP batch-apply snapshot for a session from the node that owns it. Peer-incoming receiver behind namespace ownership.",
        whenToUse:
          "When the hub needs the MCP batch-state snapshot for a session whose process lives on a remote federation node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/sessions/:id/mcp-batch-state",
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
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }

      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      return c.json({ snapshot: engine.getMcpBatchState(sessionId) });
    }
  );

  return app;
}
