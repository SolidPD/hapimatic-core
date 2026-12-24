// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { isQualifiedApiKeyRef } from "@hapi/protocol/apiKeyRef";
import { createAuthMiddleware, type WebAppEnv } from "../../middleware/auth";
import { ownerOnly } from "../../middleware/ownerOnly";
import { resolveLocalNodeIdentity } from "../../../config/nodeLabel";
import type { FederationDeps } from "./shared";
import type { TrackingReceiverDeps } from "./billableTrackingReceivers";
import {
  BILLABLE_SWITCH_CAPABILITY,
  BILLABLE_TRACKING_CARRY_CAPABILITY,
  BillableSwitchStartBodySchema,
  FederationSpawnBodySchema,
  LOCAL_NODE_ID,
  MCP_SET_CAPABILITY,
  carriedCopyOf,
  defineCapability,
  nativeSelectionPresent,
  nativeSelectionProblem,
  type BillableSwitchStartChoice,
  type SpawnWarning,
  type TrackingSettingsInput,
} from "@hapi/protocol";
import {
  buildBillableSwitchStart,
  CALLER_SESSION_HEADER,
  floorAgentMcpEnable,
  refuseRetiredBillableAnswer,
  resolveAgentParent,
  resolveCallerSession,
  resolvePersonTrackedStart,
} from "../agentEscalation";
import type { ManagerStampWrite } from "../../../store/sessions";
import { lookUpCategory } from "../billableTracking";
import { createTrackingCategoryLookupGetter } from "../../../billingCategories/billingCategoryService";
import {
  recordCopyNotSent,
  TRACKING_START_ERROR_CATEGORY,
} from "../../../billableSwitch/trackingStart";
import { trackingCopyNotSentNotification } from "../../../notifications/producerNotifications";
import { cataloged } from "../../../capabilities/cataloged";
import { createRateLimiter } from "../../middleware/rateLimit";
import {
  NATIVE_SELECTION_INVALID_CODE,
  nativeSelectionNodeRefusal,
  operatorFacingNodeRefusal,
} from "../cliOperatorFacing";
import {
  addFederationPendingSpawn,
  dismissPendingSpawn,
  listFederationForNamespace,
} from "../../../sync/pendingSpawns";

/** Said to anybody but the hub's owner by the two routes that change the mesh (#7566).
 *  The gate stands after `jwtAuth`: before it no namespace is set, and it would pass. */
const NODES_OWNER_ONLY = "Only the owner of this hub can change its nodes.";

/** #5127: the statuses a key-bound remote spawn's refusal keeps. */
const PASSED_REFUSAL_STATUSES = new Set([400, 403, 404, 409, 503]);

export function createWebClientRoutes(
  deps: FederationDeps & TrackingReceiverDeps
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  // #6779 P-8 point 1: the category lookup for a person's tracked start (#6778).
  const getTrackingCategoryLookup = createTrackingCategoryLookupGetter(
    () => deps.getBillingCategoryService?.() ?? null
  );

  // ─── Web client endpoint: GET /federation/nodes (JWT auth) ─────
  const jwtAuth = createAuthMiddleware(deps.jwtSecret);

  // issue #3498 (#1099 convention): the JWT-facing mutating node-create-directory
  // route is rate-limited. Instantiated once per mount (fresh bucket map).
  const createNodeDirLimiter = createRateLimiter({
    name: "federation-create-directory",
  });

  // ─── Web client endpoint: GET /federation/active-accounts (JWT, HUB aggregation) ─
  // Issue #1452 (Sub-Issue F): per-node active-account summary across the local
  // node + all remote nodes. Partial-success (R6): an unreachable/erroring node
  // yields status:"error" rather than failing the whole aggregate.
  app.get(
    "/federation/active-accounts",
    cataloged(
      defineCapability({
        id: "federation.active-accounts",
        domain: "federation",
        surface: "rest",
        description:
          "Summarize the active Anthropic account (email, org, uuid) on the local node and every reachable peer, marking unreachable nodes with an error status.",
        whenToUse:
          "When the user asks which account each federation node is currently running under.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/active-accounts",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
        telemetry: "off",
      })
    ),
    jwtAuth,
    async c => {
      const registry = deps.getNodeRegistry();
      const accountService = deps.getAccountService();
      const localNodeId = deps.federationConfig?.nodeId ?? null;

      type NodeActiveAccount = {
        nodeId: string;
        accountUuid: string | null;
        emailAddress: string | null;
        organizationName: string | null;
        status: string;
      };
      const nodes: NodeActiveAccount[] = [];

      // Local node (the hub is itself a node; not present in getNodeSummaries()).
      if (accountService) {
        const local = accountService.getActiveAccount();
        nodes.push({
          nodeId: localNodeId ?? LOCAL_NODE_ID,
          accountUuid: local?.accountUuid ?? null,
          emailAddress: local?.emailAddress ?? null,
          organizationName: local?.organizationName ?? null,
          status: "ok",
        });
      }

      // Remote nodes — concurrent, partial-success (R6).
      if (registry) {
        const summaries = registry.getNodeSummaries();
        const results = await Promise.allSettled(
          summaries.map(s => registry.getActiveAccountOnNode(s.nodeId))
        );
        summaries.forEach((s, i) => {
          const r = results[i];
          if (r.status === "fulfilled" && r.value.type === "success") {
            const acct = r.value.account;
            nodes.push({
              nodeId: s.nodeId,
              accountUuid: acct?.accountUuid ?? null,
              emailAddress: acct?.emailAddress ?? null,
              organizationName: acct?.organizationName ?? null,
              status: "ok",
            });
          } else {
            nodes.push({
              nodeId: s.nodeId,
              accountUuid: null,
              emailAddress: null,
              organizationName: null,
              status: "error",
            });
          }
        });
      }

      return c.json({ nodes });
    }
  );

  app.get(
    "/federation/nodes",
    cataloged(
      defineCapability({
        id: "federation.nodes",
        domain: "federation",
        surface: "rest",
        description:
          "Report federation enablement, this node's own identity and role, and the live state of every known peer node in the mesh.",
        whenToUse:
          "When the user wants the federation node list or this node's identity.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/nodes",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
        telemetry: "off",
      })
    ),
    jwtAuth,
    c => {
      const config = deps.federationConfig;
      const registry = deps.getNodeRegistry();

      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      return c.json({
        enabled: Boolean(config),
        role: config?.role ?? "node",
        // #2332: a node must at minimum be able to name ITSELF. Federation-disabled
        // deployments (every freshly-provisioned cloud VM) previously got
        // `localNode: null` here — an HTTP 200 that withholds the node's identity —
        // which starved /admin/federation's identity-only fallback and rendered a
        // zero-node page. `enabled`/`role` still report federation state, so callers
        // that need to distinguish standalone from federated are unaffected.
        // Matches the sibling synthesis at :35 (/federation/active-accounts) and the
        // client-side fallback at web/src/routes/admin/account-usage.tsx:155.
        // #4461: one copy of the identity rule (`||` hostname fallback, casing)
        // shared with the account-health read and the 409 / SSE stamps.
        localNode: resolveLocalNodeIdentity(config),
        // #6217: whether this node serves /api/federation/health/* and
        // /api/federation/alerts (every node from #6217 on). An older server
        // sends no field, and the web falls back to `enabled && role !== "node"`.
        healthAvailable: deps.getHealthAggregator() !== null,
        nodes: registry ? registry.getNodeStates() : [],
      });
    }
  );

  // ─── Web client endpoint: GET /federation/all-sessions (JWT) ───
  app.get(
    "/federation/all-sessions",
    cataloged(
      defineCapability({
        id: "federation.all-sessions",
        domain: "federation",
        surface: "rest",
        description:
          "List the sessions running across every remote federation node, with a summary of each node.",
        whenToUse:
          "When the user wants to see sessions on other machines in the mesh.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/all-sessions",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
        telemetry: "off",
      })
    ),
    jwtAuth,
    c => {
      const registry = deps.getNodeRegistry();
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      if (!registry) {
        return c.json({ sessions: [], nodes: [] });
      }

      // Issue #2150 (R1/R4): append this caller's hub-side federation spawn
      // placeholders — a `spawning` row while the peer works, a `failed` row
      // carrying the peer's error — as ADDITIVE members of `sessions`. A request
      // with no pending federation spawn returns exactly the pre-#2150 payload.
      const placeholders = listFederationForNamespace(
        c.get("namespace") ?? "default"
      );
      const remote = registry.getAllRemoteSessions();
      return c.json({
        sessions:
          placeholders.length > 0 ? [...remote, ...placeholders] : remote,
        nodes: registry.getNodeSummaries(),
      });
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/spawn (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/spawn",
    cataloged(
      defineCapability({
        id: "federation.spawn-on-node",
        domain: "federation",
        surface: "rest",
        description:
          "Start a new Claude session on a named remote federation node, tagged with this node's origin id.",
        whenToUse:
          "When the user wants to launch a session on a specific other machine.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/spawn",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      // Issue #6646 (review P2): the browser sends `billableSwitchStart` as
      // `{ choice }` only. Read it with the client-only strict schema and take it
      // out of the raw body BEFORE the shared federation schema parses it (that
      // schema's wire form would read the client's shape differently); the hub
      // adds only the context it builds itself. A client value that carries a
      // kind, an actor or any other key is refused, and nothing it sent goes on.
      // Issue #6918 (R7): a client never sets a manager stamp; only this hub's
      // own derivation below is forwarded.
      if (body && typeof body === "object") {
        delete (body as Record<string, unknown>).managerStamp;
      }
      let clientChoice: BillableSwitchStartChoice | undefined;
      let clientTracking: TrackingSettingsInput | undefined;
      if (body && typeof body === "object" && "billableSwitchStart" in body) {
        const raw = (body as Record<string, unknown>).billableSwitchStart;
        delete (body as Record<string, unknown>).billableSwitchStart;
        if (raw !== undefined) {
          // #6778: `{ choice }` or a person's `{ tracking }`, exactly one key.
          const client = BillableSwitchStartBodySchema.safeParse(raw);
          if (!client.success) {
            return c.json(
              {
                type: "error",
                message:
                  "billableSwitchStart accepts only { choice } or { tracking } from a client",
              },
              400
            );
          }
          if ("choice" in client.data) clientChoice = client.data.choice;
          else clientTracking = client.data.tracking;
        }
      }
      // Issue #4568 (R8): a BARE API-key id names a key in THIS node's vault, so
      // it cannot bind a session on another node. Refused loudly here — before
      // the peer schema below silently strips the field and the remote session
      // bills its own default. Issue #5127: a QUALIFIED ref (`<uuid>@<home>`)
      // names a key shared from its home, which the target fetches itself; it
      // goes to the target's /federation/spawn-api-key below.
      const requestedKey =
        body && typeof body === "object"
          ? (body as { apiKeyId?: unknown }).apiKeyId
          : undefined;
      const sharedKeyRef =
        typeof requestedKey === "string" && isQualifiedApiKeyRef(requestedKey)
          ? requestedKey
          : undefined;
      if (requestedKey !== undefined && sharedKeyRef === undefined) {
        return c.json(
          {
            type: "error",
            message:
              "API-key sessions are available on this node only — a remote node cannot use this node's API keys",
            code: "api_key_remote_unsupported",
          },
          400
        );
      }
      const parsed = FederationSpawnBodySchema.safeParse(body);
      if (!parsed.success) {
        const message = parsed.error.issues[0]?.message ?? "Invalid body";
        return c.json({ type: "error", message }, 400);
      }

      // Issue #7281 (ruling D2): the shared guard the local spawn route and the
      // peer receiver also call, so a body the target would refuse is refused
      // here, naming the field, before anything is forwarded.
      const modelProblem = nativeSelectionProblem({
        agent: parsed.data.agent,
        model: parsed.data.model,
        modelRouting: parsed.data.modelRouting,
        nativeModelSelection: parsed.data.nativeModelSelection,
        modelMode: parsed.data.modelMode,
      });
      if (modelProblem) {
        return c.json(
          {
            type: "error",
            message: modelProblem.error,
            code: NATIVE_SELECTION_INVALID_CODE,
            field: modelProblem.field,
          },
          400
        );
      }

      // Issue #6171: an explicit MCP set. `enableForProject` writes the target
      // project's config, so a non-bypass agent caller may not send it; and a
      // peer built before #6171 would strip the field and start every server,
      // so refuse here rather than report a spawn that ignored the pick. An
      // omitted set passes through (the target applies its project default).
      if (parsed.data.mcpSet !== undefined) {
        const mcpFloor = floorAgentMcpEnable(
          c,
          deps.getSyncEngine(),
          parsed.data.mcpSet
        );
        if (mcpFloor) return mcpFloor;
        const targetNodeId = c.req.param("nodeId");
        if (!registry.nodeSupports(targetNodeId, MCP_SET_CAPABILITY)) {
          return c.json(
            {
              type: "error",
              message:
                "This node's Hapimatic version cannot choose MCP servers yet. Update it first, or start the session with every server.",
              code: "mcp_set_node_unsupported",
            },
            409
          );
        }
      }

      // Issue #7225 (R5): a marked spawn goes only to a node that can store the
      // mark (an older peer strips the field and reports success); a node not
      // polled yet answers 503, never a 409 that asks for an update.
      if (parsed.data.operatorFacing === true) {
        const refusal = operatorFacingNodeRefusal(
          registry,
          c.req.param("nodeId")
        );
        if (refusal) return c.json(refusal.body, refusal.status);
      }

      // Issue #7281 (ruling D6): a Codex model or effort goes only to a node
      // whose daemon conveys it on every branch (an older peer drops it with no
      // message and reports success). Gated on a PRESENT selection, so an empty
      // object passes, and on Codex: an older peer conveys a Gemini model.
      if (
        parsed.data.agent === "codex" &&
        nativeSelectionPresent(parsed.data.nativeModelSelection)
      ) {
        const refusal = nativeSelectionNodeRefusal(
          registry,
          c.req.param("nodeId")
        );
        if (refusal) return c.json(refusal.body, refusal.status);
      }

      // Issue #2822 (epic #2478 D2a): resolve the managed-peer parent HERE, on
      // the sending node. The parent (the spawning PM) is local to this hub, NOT
      // to the receiving node — and the producer (`hapi-spawn.sh
      // --federation-node`, rp1-home#1130/#1540) sends HAPI_SESSION_ID, a session
      // TAG, while grouping matches parentSessionId against the parent's store
      // uuid (grouping.ts). Resolve uuid-then-tag in the caller's namespace
      // (mirrors routes/machines.ts); the receiver stores the result raw. The raw
      // fields are pulled out of the spread so an unresolved TAG never reaches the
      // wire. Fail-OPEN: an unresolved parent forwards NEITHER field and never
      // fails the spawn. (Deliberately stricter than the retroactive
      // `PUT /sessions/:id/parent` route, which forwards an unresolved value
      // unchanged — PM ruling D-2822-1: the spawn producer posts to the PM's OWN
      // node, where its parent always resolves; anything this hub cannot resolve,
      // including an explicit remote-node uuid, is forwarded with no link, and a
      // raw tag stored on the receiving node could never match a uuid.)
      const {
        parentSessionId: requestedParentId,
        parentRelationship: requestedRelationship,
        // Issue #6646: never forwarded as received; the hub's own context goes on.
        billableSwitchStart: _droppedBillableSwitchStart,
        // Issue #6918: never forwarded as received (deleted above as well).
        managerStamp: _droppedManagerStamp,
        ...forwardable
      } = parsed.data;
      let parentAttribution:
        | { parentSessionId: string; parentRelationship: "branch" | "spawn" }
        | undefined;
      let managerStamp: ManagerStampWrite | undefined;
      if (requestedParentId) {
        const engine = deps.getSyncEngine();
        const namespace = c.get("namespace");
        const parent =
          engine?.getSessionByNamespace(requestedParentId, namespace) ??
          engine?.getSessionByTagAndNamespace(requestedParentId, namespace);
        if (parent) {
          parentAttribution = {
            parentSessionId: parent.id,
            parentRelationship: requestedRelationship ?? "spawn",
          };
          // Issue #6918 (R7): the parent lives here, so this hub derives the
          // pair from it and the request's caller header, and forwards it.
          // A failed derivation never fails the spawn: it goes undecided.
          if (parentAttribution.parentRelationship === "spawn") {
            try {
              managerStamp = engine?.deriveManagerStampForSpawn({
                parentSessionId: parent.id,
                parentRelationship: "spawn",
                spawnRequestedByParent:
                  resolveCallerSession(c, engine ?? null)?.id === parent.id,
                spawnCallerHeaderPresent: Boolean(
                  c.req.header(CALLER_SESSION_HEADER)
                ),
              });
            } catch {
              managerStamp = undefined;
            }
          }
        } else {
          deps.errorLogger?.warn(
            engine
              ? `Federation spawn: parentSessionId "${requestedParentId}" did not resolve to a session in namespace "${namespace}" — forwarding with no parent link`
              : `Federation spawn: sync engine unavailable, cannot resolve parentSessionId "${requestedParentId}" — forwarding with no parent link`,
            { category: "federation" }
          );
        }
      }

      // Inject this peer's nodeId so the remote node can tag the session's origin
      const fedConfig = deps.federationConfig;
      const nodeId = c.req.param("nodeId");

      // Issue #6646: the start context, built HERE by the entry hub (Task 6's
      // signal order). A person's retired answer is refused first, whatever the
      // target (#6778 PR-A, R12: 400 billable_choice_retired). From #6778 PR-C
      // (Task 15) `not-billable` and `follow-header` mean no settings and go to
      // any node; a person's settings and an agent's copy follow 4.1's one
      // predicate below.
      const hubEngine = deps.getSyncEngine();
      const hubNamespace = c.get("namespace");
      const hubNodeId =
        hubEngine?.getBillableSwitchService?.()?.localNodeId() ??
        fedConfig?.nodeId;
      const routeStart = buildBillableSwitchStart(
        c,
        hubEngine,
        {
          choice: clientChoice,
          tracking: clientTracking,
          parentSessionId: parentAttribution?.parentSessionId,
          parentRelationship: parentAttribution?.parentRelationship,
        },
        hubNodeId
      );
      const retiredRefusal = refuseRetiredBillableAnswer(c, routeStart);
      if (retiredRefusal) {
        return retiredRefusal;
      }
      // #6778 (7.2): this hub's own gate decides a person's tracked start,
      // whatever the target's; the category goes through its lookup.
      const hubMode = hubEngine?.getBillableSwitchMode?.() ?? "off";
      const personStart = await resolvePersonTrackedStart(
        c,
        routeStart,
        clientTracking,
        {
          mode: hubMode,
          nodeLabel:
            hubEngine?.getBillableSwitchService?.()?.localNodeLabel?.() ??
            fedConfig?.nodeLabel ??
            "This node",
          lookUp: ref =>
            lookUpCategory(getTrackingCategoryLookup, hubNamespace, ref),
        }
      );
      if (personStart instanceof Response) return personStart;
      // #6778 (4.1; reviews C10, A8): one predicate decides both a person's
      // refusal and C3: the target's gate is `on` (billable:switch) and it
      // keeps a carried start (billable:tracking-carry), by its last poll.
      // Read only for a start that carries settings or may copy a parent, so
      // a plain spawn reads nothing of the target's billable state.
      const target = () => {
        const view = registry
          .getBillableSwitchNodeViews()
          .find(v => v.nodeId === nodeId);
        const notPolled =
          view?.awaitingInitialPoll === true || view?.status === "offline";
        return {
          nodeLabel:
            view?.nodeLabel ??
            registry.getNodeIdentity(nodeId)?.nodeLabel ??
            nodeId,
          notPolled,
          canTakeTrackedStart:
            !notPolled &&
            registry.nodeSupports(nodeId, BILLABLE_SWITCH_CAPABILITY) &&
            registry.nodeSupports(nodeId, BILLABLE_TRACKING_CARRY_CAPABILITY),
        };
      };
      const personTarget = personStart.tracking ? target() : null;
      if (personTarget && !personTarget.canTakeTrackedStart) {
        const { nodeLabel, notPolled } = personTarget;
        if (notPolled) {
          return c.json(
            {
              type: "error",
              message: `${nodeLabel} has not answered yet, so a session with tracking settings cannot be sent to it. Try again in a moment.`,
              code: "node_not_reachable_yet",
              nodeLabel,
            },
            503
          );
        }
        return c.json(
          {
            type: "error",
            message: `${nodeLabel} cannot start a session with tracking settings: billable sessions are not on there, or it runs an older version.`,
            code: "tracking_unsupported",
            nodeLabel,
          },
          409
        );
      }
      // An agent's copy (C9, then C3 = a): carried when the target can take
      // it, else the start goes without it, with a warning and, once the peer
      // has accepted, one `copy-not-sent` row on the parent's history.
      const store = deps.getStore?.() ?? null;
      const copy = resolveAgentParent(c, hubEngine, personStart, {
        mode: hubMode,
        parentSessionId: parentAttribution?.parentSessionId,
        hasRecord: id =>
          (store?.billableTracking.get(id, hubNamespace) ?? null) !== null,
        nodeId: hubNodeId ?? null,
        lookup: hubEngine ? { engine: hubEngine, registry } : null,
      });
      const hubWarnings: SpawnWarning[] = copy.warning ? [copy.warning] : [];
      let start = copy.start;
      let copyNotSentFor: string | null = null;
      let carriedFrom: string | null = null;
      if (start.inheritedFrom) {
        const { nodeLabel, canTakeTrackedStart } = target();
        const parentRecord =
          store?.billableTracking.get(
            start.inheritedFrom.sessionId,
            hubNamespace
          )?.record ?? null;
        if (canTakeTrackedStart && parentRecord) {
          start = { ...start, inheritedCopy: carriedCopyOf(parentRecord) };
          carriedFrom = start.inheritedFrom?.sessionId ?? null;
        } else {
          copyNotSentFor = start.inheritedFrom.sessionId;
          const { inheritedFrom: _notCarried, ...withoutParent } = start;
          start = withoutParent;
          hubWarnings.push({
            code: "tracking_copy_not_sent",
            message: `The new session on ${nodeLabel} started untracked: ${nodeLabel} cannot take its parent's tracking settings, so they were not copied.`,
          });
        }
      }
      const spawnBody = {
        ...forwardable,
        ...parentAttribution,
        ...(managerStamp ? { managerStamp } : {}),
        originatingNodeId: fedConfig?.nodeId,
        billableSwitchStart: {
          kind: start.kind,
          ...(start.choice ? { choice: start.choice } : {}),
          actor: start.actor,
          via: start.via,
          ...(start.entryNodeId ? { entryNodeId: start.entryNodeId } : {}),
          ...(start.tracking ? { tracking: start.tracking } : {}),
          ...(start.inheritedFrom
            ? { inheritedFrom: start.inheritedFrom }
            : {}),
          ...(start.inheritedCopy
            ? { inheritedCopy: start.inheritedCopy }
            : {}),
        },
      };
      // After the peer accepted (4.2 rows 6 and 10): the parent's row when
      // the copy was not sent, or was sent and the peer did not apply it; the
      // hub's own warnings beside the peer's. Never fails the accepted spawn.
      const afterAccept = <T extends { type: "success" }>(
        accepted: T & { warnings?: SpawnWarning[] }
      ): T & { warnings?: SpawnWarning[] } => {
        const notAppliedWarned = (accepted.warnings ?? []).some(
          w => w.code === "tracking_not_applied"
        );
        const notApplied = carriedFrom !== null && notAppliedWarned;
        const parentId = copyNotSentFor ?? (notApplied ? carriedFrom : null);
        const reason = copyNotSentFor ? "tracking-unsupported" : "not-applied";
        // Moved item 3: each such row raises a notice (4.2 rows 6 and 10), and
        // so does a person's carried start the peer did not apply (6.3).
        const notice = (parentSessionId: string | null) =>
          hubEngine?.notifyUser?.(
            trackingCopyNotSentNotification({
              reason,
              nodeId,
              nodeLabel: registry.getNodeIdentity(nodeId)?.nodeLabel ?? nodeId,
              parentSessionId,
              namespace: hubNamespace,
              // #6780 (Task 8): pairs this notice with the tab's other pop-ups.
              spawnCorrelationId: forwardable.spawnCorrelationId,
            })
          );
        if (parentId && store) {
          try {
            const written = recordCopyNotSent(store, {
              namespace: hubNamespace,
              parentSessionId: parentId,
              targetNodeId: nodeId,
              reason,
              actor: start.actor,
              via: start.via,
              entryNodeId: hubNodeId ?? null,
              now: Date.now(),
            });
            if (written) notice(parentId);
          } catch (err) {
            // FND-7 (B2): the person still hears of it; the logs carry the
            // error's name only, never its text (it may hold a value).
            const errorName = err instanceof Error ? err.name : "unknown error";
            const message = `The copy-not-sent row on session ${parentId}'s history could not be written (${errorName}); its notice was raised.`;
            console.error(`[BillableTracking] ${message}`);
            notice(parentId);
            try {
              store.errorLogs.createEntry({
                severity: "error",
                category: TRACKING_START_ERROR_CATEGORY,
                source: "server",
                message,
                context: JSON.stringify({
                  parentSessionId: parentId,
                  targetNodeId: nodeId,
                  reason,
                  error: errorName,
                }),
              });
            } catch (logError) {
              console.error(
                `[BillableTracking] the error log could not record it either: ${logError instanceof Error ? logError.name : "unknown error"}`
              );
            }
          }
        } else if (start.tracking && notAppliedWarned) {
          notice(null);
        }
        const warnings = [...hubWarnings, ...(accepted.warnings ?? [])];
        return warnings.length > 0 ? { ...accepted, warnings } : accepted;
      };

      // Issue #2150 (R1, ruling D2-A): register the hub-side placeholder BEFORE
      // forwarding — a fast peer refusal callback can race the accept response —
      // keyed by the caller's spawnCorrelationId (the only id it holds). The
      // spawn-status handler marks THIS entry failed or settles it, and reads the
      // caller's namespace from it for the outcome events (K-4497-1). A body
      // without a correlation id registers nothing (the field is optional).
      const spawnCorrelationId = forwardable.spawnCorrelationId;
      if (spawnCorrelationId) {
        addFederationPendingSpawn({
          spawnCorrelationId,
          namespace: c.get("namespace") ?? "default",
          directory: forwardable.directory,
          nodeId,
          nodeLabel: registry.getNodeIdentity(nodeId)?.nodeLabel,
        });
      }

      // Issue #5127: a key-bound spawn goes to the target's own path, which
      // confirms the key with its home before it accepts (or refuses with a
      // code). The plain path is byte-identical.
      if (sharedKeyRef !== undefined) {
        const keyed = await registry.spawnApiKeyOnNode(
          nodeId,
          {
            ...spawnBody,
            apiKeyId: sharedKeyRef,
          },
          hubNamespace
        );
        if (keyed.type === "error") {
          if (spawnCorrelationId) dismissPendingSpawn(spawnCorrelationId);
          const { status, ...answer } = keyed;
          // Only a refusal status passes through (security review F3): a
          // peer's 401 would make the web client sign the user out.
          const passed =
            status !== undefined && PASSED_REFUSAL_STATUSES.has(status)
              ? status
              : 502;
          return c.json(answer, passed as ContentfulStatusCode);
        }
        return c.json(afterAccept(keyed));
      }

      const result = await registry.spawnOnNode(
        nodeId,
        spawnBody,
        hubNamespace
      );

      if (result.type === "error") {
        // The peer never accepted it — the error IS the caller's answer, so no
        // placeholder may linger as a second, stale signal.
        if (spawnCorrelationId) dismissPendingSpawn(spawnCorrelationId);
        // Issue #5879: a peer's coded refusal (e.g. 409 account_exhausted with
        // its exhaustion detail) keeps its status, as on the keyed path above.
        // Only a refusal status passes through (security review F3: a peer's
        // 401 would make the web client sign the user out); the rest stay 502.
        const { status, ...answer } = result;
        const passed =
          status !== undefined &&
          answer.code !== undefined &&
          PASSED_REFUSAL_STATUSES.has(status)
            ? status
            : 502;
        return c.json(answer, passed as ContentfulStatusCode);
      }
      return c.json(afterAccept(result));
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/list-directory (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/list-directory",
    cataloged(
      defineCapability({
        id: "federation.node-list-directory",
        domain: "federation",
        surface: "rest",
        description:
          "List the contents of a directory on a named remote federation node's filesystem.",
        whenToUse:
          "When the user browses files on another machine to pick a project directory.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/list-directory",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      if (!body?.path || typeof body.path !== "string") {
        return c.json({ type: "error", message: "Invalid body" }, 400);
      }

      const nodeId = c.req.param("nodeId");
      const result = await registry.listDirectoryOnNode(nodeId, body.path);

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/create-directory (JWT) ─
  // issue #3498: create a folder on a remote node (New Session form). Mirrors the
  // node list-directory route above; the peer receiver runs the authoritative
  // create-target UNION guard. Rate-limited (#1099). Peer {type:"error"} bodies
  // are flattened to 502 (the double-encoded shape humanizeFsError handles).
  app.post(
    "/federation/nodes/:nodeId/create-directory",
    cataloged(
      defineCapability({
        id: "federation.node-create-directory",
        domain: "federation",
        surface: "rest",
        description:
          "Create a directory on a named remote federation node's filesystem.",
        whenToUse:
          "When the user creates a new folder on another machine from the New Session directory browser.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/create-directory",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    createNodeDirLimiter,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      if (
        !body?.path ||
        typeof body.path !== "string" ||
        typeof body.recursive !== "boolean"
      ) {
        return c.json({ type: "error", message: "Invalid body" }, 400);
      }
      if (body.path.includes("\0")) {
        return c.json({ type: "error", message: "Invalid path" }, 400);
      }

      const nodeId = c.req.param("nodeId");
      const result = await registry.createDirectoryOnNode(
        nodeId,
        body.path,
        body.recursive
      );

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/paths/exists (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/paths/exists",
    cataloged(
      defineCapability({
        id: "federation.node-paths-exists",
        domain: "federation",
        surface: "rest",
        description:
          "Check, on a named remote node, which of a set of candidate directory paths exist.",
        whenToUse:
          "When validating that project paths are present on a remote machine.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/paths/exists",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      if (!body?.paths || !Array.isArray(body.paths)) {
        return c.json({ type: "error", message: "Invalid body" }, 400);
      }

      const nodeId = c.req.param("nodeId");
      const result = await registry.checkPathsExistOnNode(nodeId, body.paths);

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/recent-paths (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/recent-paths",
    cataloged(
      defineCapability({
        id: "federation.node-recent-paths",
        domain: "federation",
        surface: "rest",
        description:
          "List the recently used project directories cached for a named remote node in the caller's namespace.",
        whenToUse:
          "When offering recent directories for a remote spawn target.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/recent-paths",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const nodeId = c.req.param("nodeId");
      const namespace = c.get("namespace") ?? "default";

      const result = await registry.getRecentPathsOnNode(nodeId, namespace);

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/recent-paths/add (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/recent-paths/add",
    cataloged(
      defineCapability({
        id: "federation.node-recent-paths-add",
        domain: "federation",
        surface: "rest",
        description:
          "Record a project directory as recently used for a named remote node in the caller's namespace.",
        whenToUse:
          "When a directory opened on a remote machine should be remembered.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/recent-paths/add",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      if (!body?.path || typeof body.path !== "string") {
        return c.json({ type: "error", message: "Invalid body" }, 400);
      }

      const nodeId = c.req.param("nodeId");
      const namespace = c.get("namespace") ?? "default";

      const result = await registry.addRecentPathOnNode(
        nodeId,
        namespace,
        body.path.trim()
      );

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/recent-paths/remove (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/recent-paths/remove",
    cataloged(
      defineCapability({
        id: "federation.node-recent-paths-remove",
        domain: "federation",
        surface: "rest",
        description:
          "Forget a recently used project directory for a named remote node in the caller's namespace.",
        whenToUse:
          "When the user removes a directory from the remote recent list.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/recent-paths/remove",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    jwtAuth,
    async c => {
      c.header(
        "X-Deprecated",
        "Migration planned to /api/sessions/* - see issue #978"
      );
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const body = await c.req.json().catch(() => null);
      if (!body?.path || typeof body.path !== "string") {
        return c.json({ type: "error", message: "Invalid body" }, 400);
      }

      const nodeId = c.req.param("nodeId");
      const namespace = c.get("namespace") ?? "default";

      const result = await registry.removeRecentPathOnNode(
        nodeId,
        namespace,
        body.path.trim()
      );

      if ("type" in result && result.type === "error") {
        return c.json(result, 502);
      }
      return c.json(result);
    }
  );

  // ─── Web client endpoint: POST /federation/nodes/:nodeId/drain (JWT) ─
  app.post(
    "/federation/nodes/:nodeId/drain",
    cataloged(
      defineCapability({
        id: "federation.drain-node",
        domain: "federation",
        surface: "rest",
        description:
          "Mark a named remote node as draining so it stops accepting new session spawns while existing sessions keep running.",
        whenToUse: "When taking a machine out of rotation without evicting it.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/nodes/:nodeId/drain",
        },
        auth: "jwt",
        riskTier: "mutating",
        // #3837 R12: fleet node-lifecycle management (take a machine out of
        // rotation) — no per-user use case, no web-UI consumer, so it must never
        // be advertised to a user-VM agent (R5). [ER 2026-09-19: D17]
        availability: { scope: "operator" },
      })
    ),
    jwtAuth,
    ownerOnly(NODES_OWNER_ONLY),
    async c => {
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const nodeId = c.req.param("nodeId");
      registry.drainNode(nodeId);
      return c.json({ ok: true, nodeId, status: "draining" });
    }
  );

  // ─── Web client endpoint: DELETE /federation/nodes/:nodeId (JWT) ─
  app.delete(
    "/federation/nodes/:nodeId",
    cataloged(
      defineCapability({
        id: "federation.evict-node",
        domain: "federation",
        surface: "rest",
        description:
          "Remove a named node from the federation mesh, writing a death-certificate tombstone so gossip does not resurrect it.",
        whenToUse: "When permanently removing a machine from the mesh.",
        invocation: {
          kind: "rest",
          method: "DELETE",
          path: "/api/federation/nodes/:nodeId",
        },
        auth: "jwt",
        riskTier: "destructive",
        // #3837 R12: fleet node-lifecycle management (permanently remove a
        // machine from the mesh) — no per-user use case, no web-UI consumer, so
        // it must never be advertised to a user-VM agent (R5). [ER 2026-09-19: D17]
        availability: { scope: "operator" },
      })
    ),
    jwtAuth,
    ownerOnly(NODES_OWNER_ONLY),
    async c => {
      const registry = deps.getNodeRegistry();
      if (!registry) {
        return c.json(
          { type: "error", message: "Federation not enabled" },
          503
        );
      }

      const nodeId = c.req.param("nodeId");
      // #2531: explicit eviction. evictNode() removes the in-memory registry entry
      // AND writes a death-certificate tombstone (replacing the old store-only
      // `announcer.peerStore.remove()` cast), so a single eviction propagates
      // mesh-wide via gossip instead of being resurrected within one announce
      // cycle. The response reflects BOTH store and in-memory removal (AC).
      const result = registry.evictNode(nodeId);
      return c.json({
        ok: true,
        removed: nodeId,
        inMemoryRemoved: result.inMemoryRemoved,
        tombstoned: result.storeUpdated,
        isStatic: result.isStatic,
      });
    }
  );

  return app;
}
