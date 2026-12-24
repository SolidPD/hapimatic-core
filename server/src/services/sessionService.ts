// SPDX-License-Identifier: AGPL-3.0-only
import {
  AccountExhaustionSchema,
  MCP_SET_CAPABILITY,
  readProtectedSeatQueueHold,
  SpawnWarningSchema,
  type AccountExhaustion,
  type SpawnWarning,
} from "@hapi/protocol";
import type { QueueDrainAnswer, SyncEngine } from "../sync/syncEngine";
import type { PaymentMethodTarget } from "../sync/accountRestart";
import { protectedSeatForwardHeaders } from "../sync/protectedSeat";
import type { NodeRegistry } from "../federation/nodeRegistry";
import { resolveLocalNodeIdentity } from "../config/nodeLabel";
import {
  federationReadSignal,
  isFetchTransportError,
  readProxyJson,
} from "../federation/proxyFetchSignal";
import type { ErrorLogger } from "../logging/errorLogger";
import type {
  McpBatchSnapshot,
  McpToggleResponse,
  SetModelResponse,
  SetPermissionModeResponse,
  SessionTokenStatsResponse,
  SessionView,
  SessionWorkflowStateResponse,
  UiCollapseState,
} from "@hapi/protocol/types";
import { McpToggleErrorCodeSchema } from "@hapi/protocol/schemas";
import type {
  AgentTranscriptQuery,
  ApplySessionConfig,
  AuthBinding,
  CeilingGuardConfigPatch,
  ClaudeAccountInfo,
  RelaunchRequest,
} from "@hapi/protocol/schemas";
import type { QueuedMessageEnqueueResult, StoredQueuedMessage } from "../store";
import {
  agentTranscriptPage,
  type AgentTranscriptPageResult,
} from "../sync/transcript/agentTranscriptPage";
import { getKnownSecretLiterals } from "./knownSecretLiterals";
import { switchPeerSessionToApiKey } from "./peerSessionKeySwitch";
import {
  nativeProxyRefusal,
  sessionConfigErrorResult,
  sessionConfigSuccess,
} from "../sync/nativeSessionConfig";
import {
  localOrProxyMutation,
  EMOJI_MUTATION,
  LINKED_ISSUE_MUTATION,
  PARENT_MUTATION,
  NEEDS_REVIEW_OVERRIDE_MUTATION,
  AUTO_RECOVER_MUTATION,
  UI_COLLAPSE_STATE_MUTATION,
  NOTES_MUTATION,
  VIEW_MUTATION,
  PROMPT_DRAFT_MUTATION,
  RENAME_MUTATION,
  CEILING_OVERRIDE_MUTATION,
  trackingProxyDetail,
} from "../web/routes/sessionMutationHandlers";
import type {
  SessionMutationResult,
  ProxyResult,
  MutationContext,
} from "../web/routes/sessionMutationHandlers";

// Issue #2082: the field-mutation types + generic now live in the shared
// `sessionMutationHandlers` module. Re-exported here so the many existing
// importers of `SessionMutationResult` from this module keep working.
export type { SessionMutationResult };

export type QueueEnqueueServiceResult =
  | {
      type: "success";
      result: "inserted" | "deduplicated";
      row: StoredQueuedMessage;
    }
  | { type: "not-found" }
  | { type: "error"; message: string; status: number };

export type QueueListServiceResult =
  | { type: "success"; messages: StoredQueuedMessage[] }
  | { type: "not-found" }
  | { type: "error"; message: string; status: number };

export type QueueUpdateServiceResult =
  | { type: "success"; row: StoredQueuedMessage }
  | { type: "not-found" }
  | { type: "error"; message: string; status: number };

export type QueueClearServiceResult =
  | { type: "success"; count: number }
  | { type: "not-found" }
  | { type: "error"; message: string; status: number };

export type QueueDrainServiceResult =
  | ({ type: "success" } & QueueDrainAnswer)
  | { type: "not-found" }
  | { type: "error"; message: string; status: number };

/**
 * Result of SessionService.switchAccount (issue #1456, Sub-Issue J). Mirrors
 * the discriminated shape used by rename/notes; the route maps it to HTTP.
 */
export type SwitchAccountServiceResult =
  // `staged` (issue #3633): true when the session was DISCONNECTED and the
  // account was staged for the next reconnect rather than switched live.
  // `warnings` (issue #5879): the owning node's headroom notes on a peer-owned
  // rebind (a forced or usage-unknown switch), passed through for the caller.
  | {
      type: "success";
      accountEmail: string;
      staged?: boolean;
      warnings?: SpawnWarning[];
    }
  | { type: "not-found" }
  | {
      type: "error";
      message: string;
      status: number;
      code: string;
      // Issue #4461 (R6): set ONLY for `account_unrefreshable` — the node whose
      // store refused (hub-canonical for a peer-owned session) and the target.
      nodeId?: string;
      nodeLabel?: string;
      accountUuid?: string;
      // Issue #5879: a peer's validated `account_exhausted` detail.
      exhaustion?: AccountExhaustion;
    };

/**
 * Issue #4823: result of SessionService.switchPaymentMethod — the account variants
 * of {@link SwitchAccountServiceResult} plus a key success, which names the key
 * by its display label only (never key material).
 */
export type SwitchPaymentMethodServiceResult =
  | SwitchAccountServiceResult
  | { type: "success"; apiKeyLabel: string; staged?: boolean };

/** Map a SyncEngine.switchAccount error code to an HTTP status (issue #1456). */
function switchAccountCodeToStatus(code: string | undefined): number {
  switch (code) {
    // Issue #4823: `api_key_not_found` — the key id is not an Anthropic entry in
    // the owning node's vault.
    case "session_not_found":
    case "account_not_found":
    case "api_key_not_found":
      return 404;
    // Issue #4823: a key target the session cannot take (launcher, local mode,
    // agent, or a peer-owned session, #6542). Refused BEFORE any kill: 409.
    case "api_key_launcher_unsupported":
    case "api_key_local_mode_unsupported":
    case "api_key_agent_unsupported":
    case "api_key_remote_unsupported":
      return 409;
    // Issue #2299: `at_capacity` (pre-kill pre-check failed — instance at capacity
    // and this session's own slot is not creditable) joins the 409 group. Distinct
    // from the generic switch_failed_* codes: the session was NOT killed, so 409
    // (capacity conflict, retryable) rather than 500. #2300 maps it client-side.
    // `stage_failed` (issue #3633): a staged-write failure on a disconnected
    // session is a conflict, not a 5xx — triageable and distinct from a crash.
    // `account_exhausted` (issue #5879): defense in depth. The local engine never
    // emits it (the rebind route checks headroom before the engine runs, and a
    // peer's refusal keeps its own status); if it ever does, it is a conflict
    // with the account's state — 409, never the 500 an unmapped code falls to.
    case "not_active":
    case "account_unrefreshable":
    case "native_account_off_tenant": // #5354 (R3): refused before any kill
    case "native_sign_in_unreadable": // #5354 R-1 (#7178): refused before any kill
    case "account_exhausted":
    case "no_change":
    case "at_capacity":
    case "insufficient_memory": // #6156
    case "switch_failed_rolled_back":
    case "switch_failed_rollback_failed":
    case "stage_failed":
      return 409;
    default:
      return 500;
  }
}

/**
 * Result of SessionService.relaunch (issue #2149). Mirrors
 * SwitchAccountServiceResult; the route maps it to HTTP.
 */
export type RelaunchServiceResult =
  | { type: "success" }
  | { type: "not-found" }
  | {
      type: "error";
      message: string;
      status: number;
      code: string;
      /** Issue #6171: the servers an `mcp_server_project_disabled` names. */
      servers?: string[];
    };

/** Map a SessionRelaunch error code to an HTTP status (issue #2149). */
function relaunchCodeToStatus(code: string | undefined): number {
  switch (code) {
    // Issue #5819: `api_key_not_found` — the bound key is gone from this
    // node's vault.
    case "not_found":
    case "api_key_not_found":
      return 404;
    // Issue #4568 (SF-3): the same 400 the spawn route returns for a key
    // session; issue #6171: the MCP set refusals, as on the spawn route.
    case "api_key_launcher_unsupported":
    case "invalid_request":
    case "mcp_set_agent_unsupported":
    case "mcp_set_safe_mode_unsupported":
      return 400;
    case "mcp_server_project_disabled":
    case "mcp_set_node_unsupported":
      return 409;
    // Issue #5819: `api_key_not_shared` — a cross-node placement whose key was
    // unshared, refused before the teardown (the session keeps running).
    case "not_active":
    case "not_claude":
    case "missing_metadata":
    case "relaunch_failed_rolled_back":
    case "api_key_not_shared":
      return 409;
    case "relaunch_and_rollback_failed":
      return 502;
    default:
      return 500;
  }
}

/**
 * Serialize a validated AgentTranscriptQuery into a URL query string (issue
 * #4387). Forwards EVERY defined key rather than naming `limit`/`before` one by
 * one, so #4388's `after=<seq>:<byteOffset>` live-tail and #4386's `full=1`
 * cut-entry read cross the federation proxy unchanged. (`null`-valued keys are
 * never produced by AgentTranscriptQuerySchema; the guard is defensive.)
 */
function serializeAgentTranscriptQuery(query: AgentTranscriptQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }
  return params.toString();
}

/**
 * SessionService — client-API mutation facade.
 *
 * AUDIENCE: routes that handle requests from the LOCAL CLIENT (web UI / mobile app).
 *           These routes may target a session owned by any peer in the federation,
 *           so SessionService transparently proxies to the owning peer when the
 *           session isn't local, and updates the local NodeRegistry cache after
 *           a successful local mutation so all clients see fresh data within ~10s.
 *
 * NOT FOR: routes under server/src/web/routes/federation/. Those are the
 *          peer-incoming RPC surface — the proxy has already happened on the
 *          calling peer's side, so the request is always local. Federation routes
 *          call engine.* directly by design. See server/CLAUDE.md.
 */
export class SessionService {
  private readonly engine: SyncEngine;
  private readonly registry: NodeRegistry | null;
  private readonly apiToken: string | null;
  private readonly localNode: () => { nodeId: string; nodeLabel: string };
  private readonly errorLogger: ErrorLogger | null;

  constructor(
    engine: SyncEngine,
    registry: NodeRegistry | null,
    apiToken: string | null,
    // Issue #4461 (R6): THIS node's identity for an account_unrefreshable stamp.
    // Optional: absent ⇒ the non-federated identity (`LOCAL_NODE_ID`).
    localNode?: () => { nodeId: string; nodeLabel: string },
    // Issue #5408: logs a failed peer proxy. Optional: absent ⇒ console only.
    errorLogger?: ErrorLogger | null
  ) {
    this.engine = engine;
    this.registry = registry;
    this.apiToken = apiToken;
    this.localNode = localNode ?? (() => resolveLocalNodeIdentity(null));
    this.errorLogger = errorLogger ?? null;
  }

  /**
   * Issue #4461 (R6): the identity of the node whose store refused an
   * `account_unrefreshable` switch, or `{}` for every other code so its body
   * stays byte-identical. A peer-owned session's node comes from the hub's
   * registry (never the peer's body — the proxy forwards only error/code).
   */
  private refusalStamp(
    code: string | undefined,
    accountUuid: string | undefined,
    // `null` = this node; otherwise the peer that owns the session.
    nodeId: string | null
  ): { nodeId?: string; nodeLabel?: string; accountUuid?: string } {
    if (code !== "account_unrefreshable") return {};
    const identity =
      nodeId === null
        ? this.localNode()
        : (this.registry?.getNodeIdentity(nodeId) ?? {
            nodeId,
            nodeLabel: nodeId,
          });
    return accountUuid ? { ...identity, accountUuid } : identity;
  }

  private async proxyToNode(
    sessionId: string,
    pathSuffix: string,
    method: string,
    namespace: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<ProxyResult> {
    const node = this.registry?.findNodeForSession(sessionId);
    if (!node) return { type: "not-found" };
    return this.proxyToResolvedNode(
      node,
      sessionId,
      pathSuffix,
      method,
      namespace,
      body,
      headers
    );
  }

  /**
   * Issue #6447: forward a request to the node that owns the session, generic (the
   * pin routes and #6646's billable routes use it), because `localOrProxyMutation`
   * drops the peer's body these routes return, and this file is at `max-lines`.
   * `headers` (#6456): what the hub resolved itself, e.g. the caller's session.
   */
  proxyPinRequest(
    sessionId: string,
    path: string,
    method: string,
    namespace: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<ProxyResult> {
    return this.proxyToNode(sessionId, path, method, namespace, body, headers);
  }

  /**
   * The send half of {@link proxyToNode}, for a node already resolved. Issue
   * #4461: `switchPaymentMethod` resolves the node ONCE and keeps it, so an
   * `account_unrefreshable` refusal is stamped with the node that answered — a
   * second lookup after the call could miss a node that just went offline.
   */
  private async proxyToResolvedNode(
    node: { nodeId: string; url: string },
    sessionId: string,
    pathSuffix: string,
    method: string,
    namespace: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<ProxyResult> {
    const headers: Record<string, string> = {
      ...extraHeaders,
      ...protectedSeatForwardHeaders(), // #7405: a confirmed change's confirm
      "Content-Type": "application/json",
      // Issue #1097: forward the caller's JWT namespace so the receiver can
      // re-assert namespace ownership (federation token authenticates the
      // peer node, not the user).
      "X-Hapi-Caller-Namespace": namespace,
    };
    if (this.apiToken) {
      headers["Authorization"] = `Bearer ${this.apiToken}`;
    }

    try {
      const url = `${node.url}/api/federation/sessions/${encodeURIComponent(sessionId)}${pathSuffix}`;
      const resp = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // #5375: bound READ-ONLY proxies only. A timed-out mutation may already
        // have been applied on the peer (duplicate risk) — tracked in #3627.
        signal: method === "GET" ? federationReadSignal() : undefined,
      });

      // #5375/#5408: readProxyJson returns null for an empty body, and a bare
      // null made the `.error` read below throw and masked the peer's real
      // status as a transport failure. `?? {}` restores the intended
      // empty-object fallback.
      // readProxyJson rethrows a body read cut off by the GET timeout or a
      // connection reset mid-body, and an unparseable OK body (#5408), so each
      // reaches the catch below instead of reading as an empty success.
      if (resp.ok) {
        const data = (await readProxyJson(resp)) ?? {};
        return {
          type: "success",
          data: data as Record<string, unknown>,
        };
      }

      const errBody = (await readProxyJson(resp)) ?? {};
      const message =
        (errBody as { error?: string }).error ??
        `Remote node returned ${resp.status}`;
      // Issue #2300 (Task 8, R4): thread the peer's error `code` (e.g.
      // "at_capacity" / "account_unrefreshable") so a federated (peer-owned)
      // session's coded failure reaches the hub client instead of collapsing to
      // "transport_failed" at the switchAccount stamp below. Absent on a genuine
      // transport fault (the catch below leaves code undefined).
      const code = (errBody as { code?: string }).code;
      // Issue #5879: keep a peer's account_exhausted detail when it validates
      // (whitelist schema — no token can ride through).
      const exhaustion = AccountExhaustionSchema.safeParse(
        (errBody as { exhaustion?: unknown }).exhaustion
      );
      // Issue #6171: the servers a peer's `mcp_server_project_disabled` names.
      const servers = (errBody as { servers?: unknown }).servers;
      return {
        type: "error",
        message,
        status: resp.status,
        ...(typeof code === "string" ? { code } : {}),
        ...(exhaustion.success ? { exhaustion: exhaustion.data } : {}),
        ...(Array.isArray(servers) &&
        servers.every(name => typeof name === "string")
          ? { servers: servers as string[] }
          : {}),
        ...trackingProxyDetail(errBody),
      };
    } catch (error) {
      // Both branches leave `code` undefined: switchPaymentMethod maps that to
      // "transport_failed" and refusalStamp stamps only account_unrefreshable
      // (#4461 / #2300).
      if (isFetchTransportError(error)) {
        this.logProxyFailure("warn", error, node, method, pathSuffix, 502);
        return {
          type: "error",
          message: "Remote node unreachable",
          status: 502,
        };
      }
      // #5404/#5408: not a transport failure (a malformed node URL, an
      // unparseable OK body, a bug) — never dressed up as an unreachable node.
      this.logProxyFailure("error", error, node, method, pathSuffix, 500);
      return {
        type: "error",
        message: "Federation proxy failed",
        status: 500,
      };
    }
  }

  /**
   * Issue #5408: log a failed peer proxy in the same category / stack /
   * context shape as the routes' proxyTransportFailure (no user agent; the
   * path is templated so the session id is never logged, and no body is).
   */
  private logProxyFailure(
    severity: "warn" | "error",
    error: unknown,
    node: { nodeId: string },
    method: string,
    pathSuffix: string,
    statusCode: number
  ): void {
    const detail = error instanceof Error ? error.message : String(error);
    const message =
      severity === "warn"
        ? `federation proxy: peer unreachable (${detail})`
        : `federation proxy: request failed (${detail})`;
    if (!this.errorLogger) {
      const log = severity === "warn" ? console.warn : console.error;
      log("[federation]", message, { nodeId: node.nodeId });
      return;
    }
    const rawCode = (error as { code?: unknown } | null)?.code;
    const code =
      typeof rawCode === "string"
        ? rawCode
        : ((error as { name?: unknown } | null)?.name ?? null);
    this.errorLogger[severity](message, {
      category: "federation",
      stack: error instanceof Error ? error.stack : null,
      requestMethod: method,
      requestPath: `/api/federation/sessions/:id${pathSuffix}`,
      statusCode,
      context: { nodeId: node.nodeId, code },
    });
  }

  private isLocalSession(sessionId: string): boolean {
    return this.engine.getSession(sessionId) !== undefined;
  }

  /**
   * Issue #2082: build the injected context for the shared field-mutation
   * generic. `proxyToNode` stays private to this class (it is also used by
   * mcpToggle / switchAccount / setMcpDesired / the token-stats + queue
   * methods); binding it keeps ONE proxy implementation with the #1097
   * caller-namespace header.
   */
  private mutationContext(): MutationContext {
    return {
      engine: this.engine,
      registry: this.registry,
      proxy: this.proxyToNode.bind(this),
    };
  }

  /**
   * Toggle an MCP server on the session. Issue #1077. Delivers an
   * mcp_toggle SDK control_request via the active Claude Query in remote
   * mode; local-mode sessions receive a 501-shaped rejection.
   */
  async mcpToggle(
    sessionId: string,
    serverName: string,
    enabled: boolean,
    namespace: string
  ): Promise<McpToggleResponse> {
    if (this.isLocalSession(sessionId)) {
      try {
        return await this.engine.mcpToggle(sessionId, serverName, enabled);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: "transport_failed",
        };
      }
    }

    const result = await this.proxyToNode(
      sessionId,
      "/mcp-toggle",
      "POST",
      namespace,
      { serverName, enabled }
    );
    if (result.type === "success") {
      // The owning node's response already matches the McpToggleResponse
      // shape — forward it verbatim so callers see the original method/code.
      return result.data as unknown as McpToggleResponse;
    }
    if (result.type === "not-found") {
      return {
        ok: false,
        error: "Session not found",
        code: "session_not_found",
      };
    }
    // #6171 review SS-3: a peer's refusal (hapi_protected,
    // mcp_set_requires_relaunch) keeps its code; anything else is transport.
    const code = McpToggleErrorCodeSchema.safeParse(result.code);
    return {
      ok: false,
      error: result.message,
      code: code.success ? code.data : "transport_failed",
    };
  }

  /**
   * Set the session model family/mode (issue #2256). Mirrors mcpToggle: local
   * sessions go through engine.setModel; federated sessions proxy to the owning
   * node's POST /federation/sessions/:id/set-model. There is no local-mode 501
   * branch — the runClaude "set-model" handler exists on every launcher class
   * and degrades to method:"config" when no live query is present.
   */
  async setModel(
    sessionId: string,
    modelMode: string,
    namespace: string
  ): Promise<SetModelResponse> {
    if (this.isLocalSession(sessionId)) {
      try {
        return await this.engine.setModel(sessionId, modelMode);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: "transport_failed",
        };
      }
    }

    const result = await this.proxyToNode(
      sessionId,
      "/set-model",
      "POST",
      namespace,
      { modelMode }
    );
    if (result.type === "success") {
      // The owning node's response already matches the SetModelResponse shape —
      // forward it verbatim so callers see the original method/applied/code.
      return result.data as unknown as SetModelResponse;
    }
    if (result.type === "not-found") {
      return {
        ok: false,
        error: "Session not found",
        code: "session_not_found",
      };
    }
    return { ok: false, error: result.message, code: "transport_failed" };
  }

  /**
   * Set the session permission mode (issue #2346). Mirrors mcpToggle: local
   * sessions go through engine.setPermissionMode; federated sessions proxy to the
   * owning node's POST /federation/sessions/:id/set-permission-mode. Unlike
   * set-model this KEEPS the 501 local_mode_not_supported branch — the handler is
   * launcher-registered per-flavor, so a non-sdk / local-mode session rejects
   * rather than degrading to a durable pin.
   */
  async setPermissionMode(
    sessionId: string,
    mode: string,
    namespace: string
  ): Promise<SetPermissionModeResponse> {
    if (this.isLocalSession(sessionId)) {
      try {
        return await this.engine.setPermissionMode(sessionId, mode);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: "transport_failed",
        };
      }
    }

    const result = await this.proxyToNode(
      sessionId,
      "/set-permission-mode",
      "POST",
      namespace,
      { mode }
    );
    if (result.type === "success") {
      // The owning node's response already matches SetPermissionModeResponse —
      // forward it verbatim so callers see the original method/code.
      return result.data as unknown as SetPermissionModeResponse;
    }
    if (result.type === "not-found") {
      return {
        ok: false,
        error: "Session not found",
        code: "session_not_found",
      };
    }
    // Preserve a federated local-mode rejection so it still maps to 501 (the
    // #2300 code-threading; mcp-toggle predates it and collapses this edge to
    // transport_failed — set-permission-mode does better).
    if (result.code === "local_mode_not_supported") {
      return {
        ok: false,
        error: result.message,
        code: "local_mode_not_supported",
      };
    }
    return { ok: false, error: result.message, code: "transport_failed" };
  }

  /**
   * Switch the Anthropic account bound to a session (issue #1456, Sub-Issue J).
   * Local sessions go through engine.switchAccount; federated sessions proxy to
   * the owning node's POST /federation/sessions/:id/account (mirrors mcpToggle).
   */
  async switchAccount(
    sessionId: string,
    accountUuid: string,
    namespace: string,
    // Issue #2299 (Task 4): the client request's abort signal, threaded to the
    // engine so a client disconnect cancels the bounded pre-kill wait. Only the
    // LOCAL path forwards it; a proxied federated switch passes none (the owner's
    // receiver runs it to the end).
    signal?: AbortSignal
  ): Promise<SwitchAccountServiceResult> {
    // Issue #4823: the account-only entry point, kept for every existing caller.
    const result = await this.switchPaymentMethod(
      sessionId,
      { kind: "account", accountUuid },
      namespace,
      signal
    );
    if (result.type === "success" && !("accountEmail" in result)) {
      // Unreachable: an account target only ever produces an account success.
      return {
        type: "error",
        message: "Unexpected switch result",
        status: 500,
        code: "unknown",
      };
    }
    return result;
  }

  /**
   * Issue #4823: switch (or stage) a session's payment method — an account or an
   * API-key reference (#6542: a key another node shares, too). Local → the
   * engine's body. Remote → proxied to the owner, a key only by qualified ref and
   * only to an owner that takes one (#6740, `peerSessionKeySwitch.ts`).
   */
  async switchPaymentMethod(
    sessionId: string,
    target: PaymentMethodTarget,
    namespace: string,
    signal?: AbortSignal,
    // Issue #5879: forwarded to a peer-owned session's owner, which runs the
    // account-headroom check (the local path is checked by the route itself).
    opts?: { forceAccount?: boolean }
  ): Promise<SwitchPaymentMethodServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const result = await this.engine.switchPaymentMethod(
        sessionId,
        target,
        signal
      );
      if (result.type === "success") {
        // issue #3633: thread `staged` so the route can answer
        // { restartRequired: false, staged: true } for a disconnected session.
        const staged = "staged" in result ? result.staged : undefined;
        return result.paymentMethod === "account"
          ? { type: "success", accountEmail: result.accountEmail, staged }
          : { type: "success", apiKeyLabel: result.apiKeyLabel, staged };
      }
      return {
        type: "error",
        message: result.message,
        status: result.httpStatus ?? switchAccountCodeToStatus(result.code),
        code: result.code ?? "unknown",
        ...this.refusalStamp(
          result.code,
          target.kind === "account" ? target.accountUuid : undefined,
          null
        ),
      };
    }

    if (target.kind === "api-key") {
      return switchPeerSessionToApiKey(
        this.registry,
        this.localNode().nodeId,
        this.proxyToResolvedNode.bind(this),
        { sessionId, apiKeyId: target.apiKeyId, namespace }
      );
    }

    // Issue #4461 (R6): resolve the owning node once and keep it for the stamp.
    const node = this.registry?.findNodeForSession(sessionId) ?? null;
    if (!node) {
      return { type: "not-found" };
    }
    const result = await this.proxyToResolvedNode(
      node,
      sessionId,
      "/account",
      "POST",
      namespace,
      {
        accountUuid: target.accountUuid,
        ...(opts?.forceAccount ? { forceAccount: true } : {}),
      }
    );
    if (result.type === "success") {
      // Issue #1517 (R6): the owning node persisted the switch locally; update
      // the HUB's NodeRegistry cache for this peer-owned session so all clients
      // see the new account immediately (not ~10s later at the next poll).
      // Issue #4823: thread the receiver's `authBinding` so a key→account switch
      // of a peer-owned key session stops naming the key in the hub cache.
      const data = result.data as {
        accountEmail?: string;
        accountUuid?: string;
        claudeAccount?: ClaudeAccountInfo;
        authBinding?: AuthBinding;
        warnings?: unknown;
      };
      if (data.accountUuid && data.claudeAccount) {
        this.registry?.updateCachedSessionAccount(
          sessionId,
          data.accountUuid,
          data.claudeAccount,
          data.authBinding
        );
      }
      // Issue #5879: keep the owner's headroom notes (validated, unknown entries
      // dropped) so a forced or usage-unknown rebind of a peer-owned session
      // tells the caller, as a local one does.
      const warnings = Array.isArray(data.warnings)
        ? data.warnings.flatMap(w => {
            const p = SpawnWarningSchema.safeParse(w);
            return p.success ? [p.data] : [];
          })
        : [];
      return {
        type: "success",
        accountEmail: data.accountEmail ?? "",
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    if (result.type === "not-found") {
      return { type: "not-found" };
    }
    return {
      type: "error",
      message: result.message,
      status: result.status,
      // Issue #2300 (Task 8): prefer the peer's threaded code (e.g.
      // "at_capacity") so a federated switch failure surfaces its real reason;
      // fall back to "transport_failed" for a genuine transport fault
      // (proxyToNode's catch leaves result.code undefined).
      code: result.code ?? "transport_failed",
      ...this.refusalStamp(result.code, target.accountUuid, node.nodeId),
      ...(result.exhaustion ? { exhaustion: result.exhaustion } : {}),
    };
  }

  /**
   * Issue #2149: relaunch a session with new spawn-frozen params (launcher /
   * safeMode). Local → engine.relaunchSession. Remote → proxy to the owning node,
   * then EVICT the hub's cached session so the next poll fetches fresh state — a
   * relaunch mutates several fields at once, so evict + repoll beats adding N new
   * cache-updater methods (server/CLAUDE.md "Federation Development Rules", R6).
   */
  async relaunch(
    sessionId: string,
    overrides: RelaunchRequest,
    namespace: string
  ): Promise<RelaunchServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const result = await this.engine.relaunchSession(sessionId, overrides);
      if (result.type === "success") return { type: "success" };
      return {
        type: "error",
        message: result.message,
        status: relaunchCodeToStatus(result.code),
        code: result.code ?? "unknown",
        ...(result.servers ? { servers: result.servers } : {}),
      };
    }

    // Issue #6171: `RelaunchRequestSchema` is `.passthrough()`, so a peer built
    // before #6171 would accept `mcpSet`, ignore it and report success. Refuse
    // before the proxy instead.
    if (overrides.mcpSet !== undefined && this.registry) {
      const owner = this.registry.findNodeForSession(sessionId);
      if (
        owner &&
        !this.registry.nodeSupports(owner.nodeId, MCP_SET_CAPABILITY)
      ) {
        return {
          type: "error",
          message:
            "This session's node runs a Hapimatic version that cannot choose MCP servers yet. Update it first.",
          status: 409,
          code: "mcp_set_node_unsupported",
        };
      }
    }

    const result = await this.proxyToNode(
      sessionId,
      "/relaunch",
      "POST",
      namespace,
      overrides
    );
    if (result.type === "success") {
      // #6740: a saved set restarts nothing, and the modal's next call needs the
      // cached entry, so it takes the new set in place (ruling A-D4).
      if (!overrides.persistOnly) {
        this.registry?.evictSessionFromCache(sessionId, undefined, "relaunch");
      } else if (overrides.mcpSet) {
        this.registry?.updateCachedSessionMcpSet(sessionId, overrides.mcpSet);
      }
      return { type: "success" };
    }
    if (result.type === "not-found") return { type: "not-found" };
    // #6171 review SS-3: keep the peer's code (409 mcp_server_project_disabled
    // and its servers, 400 hapi_protected), not a transport failure.
    return {
      type: "error",
      message: result.message,
      status: result.status,
      code: result.code ?? "transport_failed",
      ...(result.servers ? { servers: result.servers } : {}),
    };
  }

  /**
   * Issue #3083: apply a §4.2 live-plane config change (permission-mode / model /
   * effort / raw-model) to a session that may be owned by a remote federation node.
   * Local → engine.applySessionConfig (which itself routes an ACTIVE session to the
   * config RPC and a DISCONNECTED session to stageSessionConfig — round-11, #3285).
   * Remote → proxy to the owning node, then update the hub's cached SessionSummary
   * IN PLACE (ruling A-D4; never evict — the Edit-session-params modal applies fields
   * as sequential awaited calls and an evicted entry 404s the next one until the poll).
   */
  async applySessionConfig(
    sessionId: string,
    config: ApplySessionConfig,
    namespace: string
  ): Promise<SessionMutationResult> {
    if (this.isLocalSession(sessionId)) {
      try {
        // #3769: the live-apply method; #3962 (L1): the applied native set.
        const out = await this.engine.applySessionConfig(sessionId, config);
        return sessionConfigSuccess(out);
      } catch (err) {
        // Issue #3962: status 409, plus a named refusal's code.
        return sessionConfigErrorResult(err);
      }
    }

    const result = await this.proxyToNode(
      sessionId,
      "/apply-config",
      "POST",
      namespace,
      config
    );
    // Issue #3962 (R6, R13): a native change counts only when the owner applied it.
    const nativeRefusal = nativeProxyRefusal(config, result);
    if (nativeRefusal) return nativeRefusal;
    if (result.type === "success") {
      // Ruling A-D4: update the hub cache in place after a successful proxy, never
      // evict — keeps the session resolvable for the modal's next sequential call.
      this.registry?.updateCachedSessionConfig(sessionId, config);
      // #3769: the owner's method (old peer → "config"); #3962: its applied set.
      return sessionConfigSuccess(result.data);
    }
    if (result.type === "not-found") return { type: "not-found" };
    // #3962 (L7): the owner's named refusal keeps its code for the client.
    const { message, status, code } = result;
    return { type: "error", message, status, ...(code ? { code } : {}) };
  }

  /**
   * Server-side MCP batch coordinator entry point (issue #989 follow-up).
   * For local sessions, delegate to the engine. For federated sessions,
   * proxy to the owning node — the worker loop runs there, and progress
   * events are forwarded over the federation event bridge.
   */
  async setMcpDesired(
    sessionId: string,
    desired: Record<string, boolean>,
    namespace: string
  ): Promise<
    | { type: "success"; snapshot: McpBatchSnapshot }
    | { type: "not-found" }
    // `code`: a peer's refusal code (#6171 delta review DS-2).
    | { type: "error"; message: string; status: number; code?: string }
  > {
    if (this.isLocalSession(sessionId)) {
      const snapshot = this.engine.setMcpDesired(sessionId, desired);
      return { type: "success", snapshot };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/mcp-set-desired",
      "POST",
      namespace,
      { desired }
    );
    if (result.type === "success") {
      return {
        type: "success",
        snapshot: (result.data as { snapshot: McpBatchSnapshot }).snapshot,
      };
    }
    return result;
  }

  async getMcpBatchState(
    sessionId: string,
    namespace: string
  ): Promise<
    | { type: "success"; snapshot: McpBatchSnapshot | null }
    | { type: "not-found" }
    | { type: "error"; message: string; status: number }
  > {
    if (this.isLocalSession(sessionId)) {
      return {
        type: "success",
        snapshot: this.engine.getMcpBatchState(sessionId),
      };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/mcp-batch-state",
      "GET",
      namespace
    );
    if (result.type === "success") {
      const data = result.data as { snapshot: McpBatchSnapshot | null };
      return { type: "success", snapshot: data.snapshot ?? null };
    }
    return result;
  }

  /**
   * Session token stats (issue #1671, epic #1662 Sub I). Local sessions read the
   * authoritative `v_session_totals` + per-turn breakdown directly; federated
   * sessions proxy the GET to the owning node (mirrors getMcpBatchState). The
   * web client falls back to its own aggregate (R7) when this returns
   * not-found / error.
   */
  async getSessionTokenStats(
    sessionId: string,
    namespace: string
  ): Promise<
    | { type: "success"; data: SessionTokenStatsResponse }
    | { type: "not-found" }
    | { type: "error"; message: string; status: number }
  > {
    if (this.isLocalSession(sessionId)) {
      return {
        type: "success",
        data: this.engine.getSessionTokenStats(sessionId),
      };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/token-stats",
      "GET",
      namespace
    );
    if (result.type === "success") {
      return {
        type: "success",
        data: result.data as unknown as SessionTokenStatsResponse,
      };
    }
    return result;
  }

  /**
   * Session workflow-state (issue #1672, epic #1662 Sub J). Local sessions read
   * the `v_workflow_state` badge + per-turn label events directly; federated
   * sessions proxy the GET to the owning node (mirrors getSessionTokenStats). The
   * web client renders nothing (R7) when this returns not-found / error.
   */
  async getSessionWorkflowState(
    sessionId: string,
    namespace: string
  ): Promise<
    | { type: "success"; data: SessionWorkflowStateResponse }
    | { type: "not-found" }
    | { type: "error"; message: string; status: number }
  > {
    if (this.isLocalSession(sessionId)) {
      return {
        type: "success",
        data: this.engine.getSessionWorkflowState(sessionId),
      };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/workflow-state",
      "GET",
      namespace
    );
    if (result.type === "success") {
      return {
        type: "success",
        data: result.data as unknown as SessionWorkflowStateResponse,
      };
    }
    return result;
  }

  /**
   * Background-agent peek page (issue #4387, R3). Local sessions read #4386's
   * on-disk pager directly (the owning node redacts before anything crosses);
   * federated sessions proxy the GET to the owning node's receiver (mirrors
   * getSessionTokenStats). The WHOLE validated query is forwarded unchanged —
   * `limit`, `before`, `after`, `full` — so #4388's `after` live-tail and
   * #4386's `full=1&limit=1&after=<seq-1>:0` cut-entry read cross the hub
   * untouched; `AgentPeek` (R5) renders an unavailable sentinel on a 404 /
   * not-supported from an older peer.
   */
  async getAgentTranscriptPage(
    sessionId: string,
    agentId: string,
    query: AgentTranscriptQuery,
    namespace: string
  ): Promise<
    | { type: "success"; data: AgentTranscriptPageResult }
    | { type: "not-found" }
    | { type: "error"; message: string; status: number }
  > {
    if (this.isLocalSession(sessionId)) {
      const paths = this.engine.getAgentTranscriptPaths(sessionId);
      if (!paths) {
        return { type: "not-found" };
      }
      const result = await agentTranscriptPage({
        subagentsDir: paths.subagentsDir,
        ccSessionId: paths.ccSessionId,
        agentId,
        query: {
          limit: query.limit,
          before: query.before,
          after: query.after,
          full: query.full === "1",
        },
        literals: getKnownSecretLiterals({ ownToken: null }),
      });
      if (!result.ok) {
        return { type: "error", message: result.error, status: result.status };
      }
      return { type: "success", data: result.page };
    }

    const qs = serializeAgentTranscriptQuery(query);
    const result = await this.proxyToNode(
      sessionId,
      `/background-agents/${encodeURIComponent(agentId)}/transcript${qs ? `?${qs}` : ""}`,
      "GET",
      namespace
    );
    if (result.type === "success") {
      return {
        type: "success",
        data: result.data as unknown as AgentTranscriptPageResult,
      };
    }
    return result;
  }

  async updateEmoji(
    sessionId: string,
    emoji: string | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      EMOJI_MUTATION,
      sessionId,
      emoji,
      namespace
    );
  }

  async updateLinkedIssue(
    sessionId: string,
    linkedIssue: {
      number: number;
      title: string;
      repo: string;
      state?: "open" | "closed";
    } | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    // Issue #1584 duplicate-active-link 409 pre-check is encoded in the
    // descriptor's preHook (LINKED_ISSUE_MUTATION) — see sessionMutationHandlers.
    return localOrProxyMutation(
      this.mutationContext(),
      LINKED_ISSUE_MUTATION,
      sessionId,
      linkedIssue,
      namespace
    );
  }

  /**
   * Issue #2862 (Fix 1): retroactively stamp a session's managed-peer parent
   * link (federation-aware), mirroring {@link updateLinkedIssue}. `parentSessionId`
   * is resolved uuid-then-tag by the CALLER (the hub route, layer 1) before this
   * runs, so the RESOLVED uuid is forwarded to the owning peer (expert-review
   * 2862-5: applyLocal on the peer cannot resolve a parent it may not know).
   */
  async updateParent(
    sessionId: string,
    parent: { parentSessionId: string; parentRelationship: "spawn" },
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      PARENT_MUTATION,
      sessionId,
      parent,
      namespace
    );
  }

  async updateNeedsReviewOverride(
    sessionId: string,
    override: "read" | "unread" | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      NEEDS_REVIEW_OVERRIDE_MUTATION,
      sessionId,
      override,
      namespace
    );
  }

  async updateAutoRecoverFromApiError(
    sessionId: string,
    autoRecover: boolean | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      AUTO_RECOVER_MUTATION,
      sessionId,
      autoRecover,
      namespace
    );
  }

  /**
   * Issue #1905: set or clear a session's per-session runaway-guard ceiling
   * override (federation-aware), mirroring {@link updateAutoRecoverFromApiError}.
   * Local sessions mutate via the engine; a federated session proxies to the
   * owning node's `PUT /federation/sessions/:id/ceiling-override` receiver.
   */
  async updateCeilingOverride(
    sessionId: string,
    value: CeilingGuardConfigPatch | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      CEILING_OVERRIDE_MUTATION,
      sessionId,
      value,
      namespace
    );
  }

  async updateUiCollapseState(
    sessionId: string,
    uiCollapseState: UiCollapseState | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      UI_COLLAPSE_STATE_MUTATION,
      sessionId,
      uiCollapseState,
      namespace
    );
  }

  async updateNotes(
    sessionId: string,
    write: import("@hapi/protocol").NotesWrite,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      NOTES_MUTATION,
      sessionId,
      write,
      namespace
    );
  }

  async updateView(
    sessionId: string,
    view: SessionView | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      VIEW_MUTATION,
      sessionId,
      view,
      namespace
    );
  }

  async updatePromptDraft(
    sessionId: string,
    promptDraft: string | null,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      PROMPT_DRAFT_MUTATION,
      sessionId,
      promptDraft,
      namespace
    );
  }

  async rename(
    sessionId: string,
    name: string,
    options: { skipTmuxSync?: boolean } | undefined,
    namespace: string
  ): Promise<SessionMutationResult> {
    return localOrProxyMutation(
      this.mutationContext(),
      RENAME_MUTATION,
      sessionId,
      { name, options },
      namespace
    );
  }

  // ── Issue #1325: server-backed message queue ──────────────────────
  // Queue mutations DO NOT update NodeRegistry cache. Per directive Task 13,
  // queue contents are not cached at the hub; clients refetch via SSE-driven
  // `queue-changed` events. SessionService's role here is the standard
  // local-vs-proxy fallback only.

  async enqueueMessage(
    sessionId: string,
    namespace: string,
    body: string,
    clientGeneratedId?: string | null,
    origin?: StoredQueuedMessage["origin"]
  ): Promise<QueueEnqueueServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const enqueued: QueuedMessageEnqueueResult =
        this.engine.enqueueQueuedMessage({
          sessionId,
          namespace,
          body,
          clientGeneratedId,
          ...(origin ? { origin } : {}),
        });
      return { type: "success", ...enqueued };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/queue/enqueue",
      "POST",
      namespace,
      { body, clientGeneratedId, ...(origin ? { origin } : {}) }
    );
    if (result.type === "success") {
      const data = result.data as {
        result: "inserted" | "deduplicated";
        row: StoredQueuedMessage;
      };
      return { type: "success", result: data.result, row: data.row };
    }
    return result;
  }

  async listQueuedMessages(
    sessionId: string,
    namespace: string
  ): Promise<QueueListServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const messages = this.engine.listQueueView(sessionId, namespace);
      return { type: "success", messages };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/queue",
      "GET",
      namespace
    );
    if (result.type === "success") {
      const data = result.data as { messages: StoredQueuedMessage[] };
      return { type: "success", messages: data.messages ?? [] };
    }
    return result;
  }

  async updateQueuedMessageAt(
    sessionId: string,
    namespace: string,
    position: number,
    body: string,
    origin?: StoredQueuedMessage["origin"]
  ): Promise<QueueUpdateServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const row = this.engine.updateQueuedMessageAt(
        sessionId,
        namespace,
        position,
        body,
        ...(origin ? ([origin] as const) : [])
      );
      if (!row) {
        return { type: "not-found" };
      }
      return { type: "success", row };
    }

    const result = await this.proxyToNode(
      sessionId,
      `/queue/${encodeURIComponent(String(position))}`,
      "PATCH",
      namespace,
      { body, ...(origin ? { origin } : {}) }
    );
    if (result.type === "success") {
      const data = result.data as { row: StoredQueuedMessage };
      return { type: "success", row: data.row };
    }
    return result;
  }

  async removeQueuedMessageAt(
    sessionId: string,
    namespace: string,
    position: number
  ): Promise<SessionMutationResult> {
    if (this.isLocalSession(sessionId)) {
      const removed = this.engine.removeQueuedMessageAt(
        sessionId,
        namespace,
        position
      );
      return removed ? { type: "success" } : { type: "not-found" };
    }

    const result = await this.proxyToNode(
      sessionId,
      `/queue/${encodeURIComponent(String(position))}`,
      "DELETE",
      namespace
    );
    return result.type === "success" ? { type: "success" } : result;
  }

  async clearQueuedMessages(
    sessionId: string,
    namespace: string
  ): Promise<QueueClearServiceResult> {
    if (this.isLocalSession(sessionId)) {
      const count = this.engine.clearQueuedMessages(sessionId, namespace);
      return { type: "success", count };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/queue",
      "DELETE",
      namespace
    );
    if (result.type === "success") {
      const data = result.data as { count: number };
      return { type: "success", count: data.count ?? 0 };
    }
    return result;
  }

  /**
   * Issue #1325 / Task 17 — manual drain of the head message.
   *
   * Server-atomic equivalent of the old "Send Queue" client path:
   * pops the head and dispatches it. Same idempotency guarantees as the
   * observer-driven drain (localId = row.id).
   */
  async drainQueueHead(
    sessionId: string,
    namespace: string
  ): Promise<QueueDrainServiceResult> {
    if (this.isLocalSession(sessionId)) {
      // #6911: the engine sends held only when true; carry it as is.
      const result = await this.engine.drainQueueHead(sessionId, namespace);
      return { type: "success", ...result };
    }

    const result = await this.proxyToNode(
      sessionId,
      "/queue/drain",
      "POST",
      namespace
    );
    if (result.type === "success") {
      const data = result.data as { sent: boolean; remaining: number };
      const queueHold = readProtectedSeatQueueHold(result.data.queueHold);
      return {
        type: "success",
        sent: data.sent ?? false,
        remaining: data.remaining ?? 0,
        ...(result.data.held === true ? { held: true as const } : {}),
        // #7405 fix round 4: only held messages are left; the owner says why.
        ...(queueHold ? { queueHold } : {}),
      };
    }
    return result;
  }
}
