// SPDX-License-Identifier: AGPL-3.0-only
import type { BillingCategoryService } from "../../../billingCategories/billingCategoryService";
import type { Context } from "hono";
import type { FederationConfig, SpawnTrackingAnswer } from "@hapi/protocol";
import type { SyncEngine } from "../../../sync/syncEngine";
import type { SSEManager } from "../../../sse/sseManager";
import type { NodeRegistry } from "../../../federation/nodeRegistry";
import type { HealthAggregator } from "../../../federation/healthAggregator";
import type { PeerAnnouncer } from "../../../federation/peerAnnouncer";
import type { ErrorLogger } from "../../../logging/errorLogger";
import type { AccountService } from "../../../services/accountService";
import type { ChainFactsOptions } from "../../../services/isolatedCredentialsSync";
import type { UsageService } from "../../../accounts/usageService";
import type { McpCatalogService } from "../../../services/mcpCatalogService";
import type { ProviderUsageService } from "../../../accounts/providerUsageService";
import type { ProviderAuthFacts } from "../../../services/providerAuthState";
import type { CodexLoginService } from "../../../services/codexLoginService";
import type { AccountLoginService } from "../../../services/accountLoginService";
import type { LeaseStore } from "../../../store/leaseStore";
import type { ApiKeyShareAuditStore } from "../../../store/apiKeyShareAuditStore";
import type { ApiKeySpendSource } from "../apiKeys";
import type { SharedApiKeyService } from "../../../services/sharedApiKeyService";
import type { SystemJobsService } from "../../../systemJobs/service";
import type { OutputStyleSyncService } from "../../../services/outputStyleSyncService";
import type { SettingsSyncService } from "../../../services/settingsSyncService";
import type { LiveCatalog } from "../../../capabilities/catalogCollector";
import type { ServerAuditResult } from "../../../capabilities/auditCollector";
import type {
  AvailabilityContext,
  NodeAccountHealthFacts,
} from "@hapi/protocol";
import type {
  Caller,
  SessionLike,
} from "../../../capabilities/availabilityContext";
import { constantTimeEquals } from "../../../utils/crypto";
import type { WebAppEnv } from "../../middleware/auth";
import type { NotificationService } from "../../../notifications/notificationService";

export type FederationDeps = {
  // Issue #6779: the billing-category service, for the two receivers (and
  // #6778's federation spawn). Absent: the receivers answer 404.
  getBillingCategoryService?: () => BillingCategoryService | null;
  // Issue #6447: the Pins gate. Absent reads as closed, so a federation test stub
  // that omits it serves no pin route and no count.
  pinsEnabled?: boolean;
  // Issue #6450: the zone for a proxied Submit's summary line: the operator's
  // Time Log zone, else the zone the browser sent. Optional because federation
  // test stubs omit it; absent ⇒ the browser's zone, else the host's.
  getPinAnswersTimeZone?: (browserZone?: string) => Promise<string>;
  // Issue #6452: the operator's Time Log zone, or null when none is set, carried
  // on proxied pin reads. This node's, because its loop fires automatic picks.
  // Optional because federation test stubs omit it; absent ⇒ null.
  getPinPreferenceTimeZone?: () => Promise<string | null>;
  // Issue #4913: the LOCAL-node notifications service for the peer-incoming
  // /federation/notifications/* receivers. Optional because federation test
  // stubs omit it (mirrors getSystemJobsService).
  getNotificationService?: () => NotificationService | null;
  getSyncEngine: () => SyncEngine | null;
  getSseManager: () => SSEManager | null;
  getNodeRegistry: () => NodeRegistry | null;
  getHealthAggregator: () => HealthAggregator | null;
  getPeerAnnouncer: () => PeerAnnouncer | null;
  getAccountService: () => AccountService | null;
  // Issue #6997 (M10): how the chain-fingerprint routes read this node's account
  // folders — every layout, the per-instance one through `dataDir`, as
  // account-health reads them. Optional because federation test stubs omit it;
  // absent ⇒ the machine-global layout only (the pre-#6997 read).
  chainFactsOptions?: ChainFactsOptions;
  // Issue #1644: the hub's authoritative rotation-lease ledger. Optional because
  // only the real server.ts construction wires it; federation test stubs omit it.
  getLeaseStore?: () => LeaseStore | null;
  // Issue #1536: per-node system-jobs engine (list + mutate). Optional because
  // only the real server.ts construction wires it; federation test stubs omit it.
  getSystemJobsService?: () => SystemJobsService | null;
  // Epic #1855, Sub-Issue C (#1858): local per-account usage source for the
  // /federation/accounts/usage aggregator + peer receiver. Optional because
  // federation test stubs omit it (mirrors getLeaseStore / getSystemJobsService).
  getUsageService?: () => UsageService | null;
  // Issue #6171: this node's MCP catalog, for a peer-incoming spawn's project
  // default and project-disabled refusal. Optional because federation test stubs
  // omit it; absent ⇒ no default and no project check.
  getMcpCatalog?: () => McpCatalogService | null;
  // Issue #3809 (epic #3345, D5 = C): the LOCAL-node non-Anthropic provider usage
  // source for the /federation/accounts/usage aggregator (local providerUsage[])
  // + peer receiver. Optional (federation test stubs omit it, mirrors
  // getUsageService).
  getProviderUsageService?: () => ProviderUsageService | null;
  // Issue #3806 (epic #3345): the LOCAL-node provider auth-state reader (Codex +
  // Gemini derived state) for the /federation/provider-auth-state GET aggregator
  // + POST receiver. Optional because federation test stubs omit it (mirrors
  // getUsageService). [ER 2026-09-19: 3806-5]
  getProviderAuthState?: () => Promise<ProviderAuthFacts>;
  // Issue #4461 (epic #4460 A): the LOCAL-node account-health reader for the
  // /federation/account-health GET aggregator + POST receiver. Synchronous and
  // cache-only (never refreshes, never fetches usage). Optional because
  // federation test stubs omit it (mirrors getProviderAuthState).
  getAccountHealth?: () => NodeAccountHealthFacts;
  // Issue #3807 (epic #3345, K9 chain): the LOCAL-node Codex login driver, for
  // the peer-incoming /federation/openai-login/{start,status,cancel} receivers
  // so node-side codex auth executes on the OWNING node (R4). Optional because
  // federation test stubs omit it (mirrors getProviderAuthState). [ER 2026-09-19: 3807-4]
  getCodexLoginService?: () => CodexLoginService | null;
  // Issue #4462 (epic #4460 B): the LOCAL-node Anthropic login service — the SAME
  // instance the /api/accounts/login/* routes use, because its PKCE pending map is
  // per process — for the peer-incoming /federation/anthropic-login/{start,complete}
  // receivers, so a node-targeted login is stored on the OWNING node. Optional
  // because federation test stubs omit it (mirrors getCodexLoginService).
  getAccountLoginService?: () => AccountLoginService | null;
  /**
   * Issue #6800: this node's live sibling daemons on an older build, for the
   * sign-in start answer's warning. Defaults to the daemon.state.json reader;
   * tests inject.
   */
  listOlderSiblingDaemons?: () => Promise<string[]>;
  // Issue #4462 Task 8 (epic #4460 overview T7): re-import provider records after a
  // peer-side OpenAI login lands, so the new account surfaces without a restart.
  // Injected (never imported from routes/accounts.ts) so a stub that omits it stays
  // hermetic: the real trigger reads this host's account-configs, ~/.codex and
  // settings.json. Swallows its own errors.
  forceProviderImport?: () => Promise<void>;
  // Issue #2627 (Sub-Issue E): the custom output-style store + federation
  // replicator, for the peer-incoming /federation/output-style-sync receiver +
  // /federation/output-style-digest reconcile endpoint. Optional because
  // federation test stubs omit it (mirrors getLeaseStore / getUsageService).
  getOutputStyleSyncService?: () => OutputStyleSyncService | null;
  // Issue #2624 (Sub-Issue B): the federation-global settings store + replicator,
  // for the peer-incoming /federation/settings-sync receiver + /federation/settings-digest
  // reconcile endpoint. Optional because federation test stubs omit it (mirrors
  // getOutputStyleSyncService).
  getSettingsSyncService?: () => SettingsSyncService | null;
  // Issue #3743 (Sub-Issue C): this node's live capability catalog, for the
  // peer-incoming /federation/capabilities/catalog receiver (serves the OWNING
  // binary's catalog). Optional because federation test stubs omit it (mirrors
  // getSettingsSyncService).
  getCapabilityCatalog?: () => LiveCatalog | null;
  // Issue #3744 (Sub-Issue D): this node's runtime self-audit result, for the
  // peer-incoming /federation/capabilities/audit receiver (serves the OWNING
  // binary's audit). Optional because federation test stubs omit it (mirrors
  // getCapabilityCatalog).
  getCapabilityAudit?: () => ServerAuditResult | null;
  // Issue #3749 (Sub-Issue I): builds a session's AvailabilityContext so the
  // peer-incoming /federation/capabilities/catalog receiver annotates + HARD-
  // FILTERS with the OWNING binary's context (never relays a raw catalog across
  // the wire). Optional because federation test stubs omit it (mirrors
  // getCapabilityCatalog).
  getAvailabilityContext?: (args: {
    session?: SessionLike;
    caller: Caller;
    nodeVersion?: string;
  }) => AvailabilityContext;
  // Issue #5127: the shared-API-key receivers (`./apiKeys.ts`) read THIS node's
  // vault (settings.json `apiKeys[]`) on every request and audit every request.
  // Optional because federation test stubs omit them; a receiver with no vault
  // or no audit store refuses rather than serve unaudited.
  getSettingsFile?: () => string;
  getApiKeyShareAudit?: () => ApiKeyShareAuditStore | null;
  /** Issue #6789: this node's metered spend per key, so the shared list answers
   *  each key's credit computed here, on its home. Optional (federation test
   *  stubs omit it): absent ⇒ every budgeted key answers `creditUnavailable`. */
  getApiKeySpend?: ApiKeySpendSource;
  /** Issue #6978 (R12): called after the out-of-credit receiver wrote a stamp
   *  (result `stamped`, never `recent`), so this home's low-credit producer
   *  checks at once. Optional: absent ⇒ the stamp waits for the next tick. */
  onApiKeyStamped?: () => void;
  /** Issue #6789 test seam: the wall clock for the budget arithmetic. */
  now?: () => number;
  /** Issue #6789 test seam: the monotonic clock of the credit deadline. */
  clock?: () => number;
  /** Issue #5127: the requesting-side service the api-key spawn receiver
   *  confirms a key with before it accepts the spawn. */
  getSharedApiKeyService?: () => SharedApiKeyService | null;
  /** Issue #5127: true on a hosted customer VM (defaults to `isTenantVm`). */
  isTenantVm?: () => boolean;
  /** Issue #5127 test seam: the TCP peer of a request. Defaults to Bun's
   *  `getConnInfo`, which is unavailable under `app.request()` in tests. */
  getPeerAddress?: (c: Context<WebAppEnv>) => string | undefined;
  federationConfig: FederationConfig | null;
  apiToken: string | null;
  jwtSecret: Uint8Array;
  errorLogger?: ErrorLogger | null;
};

export const startTime = Date.now();

export function checkFederationToken(
  deps: FederationDeps,
  authHeader: string | undefined
): boolean {
  // Fail-closed: a missing apiToken used to allow all requests (effectively
  // dev-mode). That's a latent auth bypass — a config typo that drops the
  // token silently opened every federation endpoint. With federation enabled,
  // a missing token is a fatal configuration error; reject all requests.
  if (!deps.apiToken) return false;
  if (!authHeader?.startsWith("Bearer ")) return false;
  const token = authHeader.slice("Bearer ".length);
  return constantTimeEquals(token, deps.apiToken);
}

/**
 * Issue #1097: validate the caller's namespace against the resolved
 * session. The federation token authenticates the peer node only —
 * namespace ownership is a separate authorization layer that must be
 * re-asserted at the receiver. Returns 404 (not 403) on mismatch to
 * avoid leaking session existence across namespaces. A missing
 * `X-Hapi-Caller-Namespace` header fails closed the same way.
 */
export function checkCallerNamespace(
  c: Context<WebAppEnv>,
  session: { namespace: string },
  envelopeShape = false
): Response | null {
  const callerNamespace = c.req.header("x-hapi-caller-namespace");
  if (!callerNamespace || session.namespace !== callerNamespace) {
    if (envelopeShape) {
      return c.json(
        { ok: false, error: "Session not found", code: "session_not_found" },
        404
      );
    }
    return c.json({ error: "Session not found" }, 404);
  }
  return null;
}

/**
 * #6224 Task 9: the version-tolerant namespace check for the session FILE-OP
 * receivers that existed before #6224 (file read/write, directory list/create,
 * search, rename, delete, and the git reads).
 *
 * Every node built with #6224 forwards `X-Hapi-Caller-Namespace` on these
 * routes, and a forwarded namespace that does not match the session is refused
 * with 404, the same as `checkCallerNamespace`. A request WITHOUT the header can
 * only come from a node built before #6224, so it is allowed exactly as before
 * and logged once per route per hour. Mesh nodes update at different times
 * (there is no lockstep deploy), so failing closed here would break every older
 * sender for as long as the rollout takes.
 *
 * The receiver cannot work the namespace out for itself: the federation token is
 * one shared mesh secret, and the user's JWT is signed by the sending node.
 * The routes #6224's later PRs add will use the strict `checkCallerNamespace`
 * instead, because only a node that sends the header knows them.
 *
 * #5291: the message-send receiver (`POST /federation/sessions/:id/messages`)
 * uses this check for the same reason: no sender forwarded the header on that
 * route before #5291. `since` names the change a header-less sender predates,
 * so the warning stays accurate for each route.
 *
 * #7676: the reads of one session (the detail, the messages, the capability
 * list, the slash commands and the approval state) use it too. For the detail, a
 * missing name does not always mean an older sender: a hub that looks whether its
 * own delete went through (`NodeRegistry.confirmDeletedOnNode`) names nobody on
 * purpose, and takes "Session not found" as "gone". Give that look an answer of
 * its own before the detail read turns strict (#6349).
 */
const NAMESPACE_ABSENT_WARN_INTERVAL_MS = 60 * 60 * 1000;
const namespaceAbsentWarnedAt = new Map<string, number>();

export function checkCallerNamespaceIfPresent(
  c: Context<WebAppEnv>,
  session: { namespace: string },
  deps: Pick<FederationDeps, "errorLogger">,
  route: string,
  since = "#6224"
): Response | null {
  const callerNamespace = readCallerNamespace(c, deps, route, since);
  if (callerNamespace === undefined) return null;
  if (session.namespace !== callerNamespace) {
    return c.json({ error: "Session not found" }, 404);
  }
  return null;
}

/**
 * The name of the person who asks, as the sending node forwards it. Undefined
 * only from a node built before `since`, which is noted once per route per hour.
 */
export function readCallerNamespace(
  c: Context<WebAppEnv>,
  deps: Pick<FederationDeps, "errorLogger">,
  route: string,
  since: string
): string | undefined {
  const callerNamespace = c.req.header("x-hapi-caller-namespace");
  if (callerNamespace === undefined) {
    const now = Date.now();
    const last = namespaceAbsentWarnedAt.get(route);
    if (last === undefined || now - last >= NAMESPACE_ABSENT_WARN_INTERVAL_MS) {
      namespaceAbsentWarnedAt.set(route, now);
      deps.errorLogger?.warn(
        `Federation ${route} request carried no caller namespace (a sender built before ${since}); allowed`,
        { category: "federation-namespace-absent", context: { route } }
      );
    }
  }
  return callerNamespace;
}

/** Test-only: forget which routes already logged a missing namespace. */
export function resetNamespaceAbsentWarningsForTests(): void {
  namespaceAbsentWarnedAt.clear();
}

export async function notifyOriginatingHub(params: {
  originatingNodeId?: string;
  nodeId: string;
  directory: string;
  spawnCorrelationId?: string;
  success: boolean;
  error?: string;
  /** Issue #2150 (K-4497-1 §3): the refusal code on failure, when the engine
   *  returned one — forwarded so the hub can surface it to the caller. */
  code?: string;
  sessionId?: string;
  /** #6778 PRC-R9: whether a start that carried settings or a copy was applied. */
  trackingStart?: SpawnTrackingAnswer;
  deps: FederationDeps;
}): Promise<void> {
  if (!params.originatingNodeId) return;

  const announcer = params.deps.getPeerAnnouncer?.();
  let hubUrl: string | undefined;

  if (announcer) {
    const peers = announcer.getKnownPeers();
    const hub = peers?.find(
      (p: { id: string }) => p.id === params.originatingNodeId
    );
    hubUrl = hub?.url;
  }

  if (!hubUrl && params.deps.federationConfig?.nodes) {
    const node = params.deps.federationConfig.nodes.find(
      n => n.id === params.originatingNodeId
    );
    hubUrl = node?.url;
  }

  if (!hubUrl) {
    console.warn(
      `[Federation] Cannot notify hub ${params.originatingNodeId}: URL not found`
    );
    return;
  }

  try {
    const body = {
      nodeId: params.nodeId,
      directory: params.directory,
      spawnCorrelationId: params.spawnCorrelationId,
      success: params.success,
      error: params.error,
      code: params.code,
      sessionId: params.sessionId,
      trackingStart: params.trackingStart,
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (params.deps.apiToken) {
      headers["Authorization"] = `Bearer ${params.deps.apiToken}`;
    }

    await fetch(`${hubUrl}/api/federation/spawn-status`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn(
      `[Federation] Failed to notify hub ${params.originatingNodeId} about spawn status:`,
      err
    );
  }
}
