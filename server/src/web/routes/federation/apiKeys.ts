// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getConnInfo } from "hono/bun";
import {
  defineCapability,
  FederationApiKeyOutOfCreditRequestSchema,
  FederationApiKeyRequestSchema,
  FederationSharedApiKeysRequestSchema,
  isUsableNodeIdForSharing,
  type FederationApiKeyRequest,
} from "@hapi/protocol";
import {
  maskApiKey,
  StoredApiKeySchema,
  type StoredApiKey,
} from "@hapi/protocol/schemas";
import { isTenantVm as defaultIsTenantVm } from "@hapi/protocol/tenantMode";
import type { WebAppEnv } from "../../middleware/auth";
import { cataloged } from "../../../capabilities/cataloged";
import { readSettings } from "../../../config/settings";
import { homePeerAllowed } from "../../../federation/secretTransport";
import {
  stampOutOfCredit,
  type ApiKeyCreditStampOutcome,
} from "../../../services/apiKeyCreditStamp";
import type { ApiKeySharePurpose } from "../../../store/apiKeyShareAuditStore";
import { FixedWindowCounter } from "../../../utils/rateLimitCounter";
import {
  createApiKeyViewer,
  createCreditWorkLog,
  errorClass,
  SHARED_LIST_CREDIT_DEADLINE_MS,
} from "../apiKeys";
import { checkFederationToken, type FederationDeps } from "./shared";

/**
 * Shared API keys, home side (issue #5127).
 *
 *   POST /api/federation/api-keys/shared  — this node's shared keys, redacted
 *   POST /api/federation/api-keys/resolve — one shared key's identity (no secret)
 *   POST /api/federation/api-keys/secret  — one shared key's secret
 *   POST /api/federation/api-keys/out-of-credit — a peer's report that the
 *        provider refused one of its sessions for lack of credit on a shared
 *        key; this node stamps `outOfCreditAt` on it (issue #6978)
 *
 * A key stays in this node's vault. Another node of the same federation asks for
 * it each time one of its sessions needs it, and only a key the operator marked
 * "Make available to all nodes" (`shareAcrossNodes: true`) is ever served.
 *
 * The out-of-credit receiver passes the same checks in the same order, with
 * `expectedMasked` required. It stamps with THIS node's clock (the body carries
 * no time), re-checking existence, sharing and the mask inside the settings
 * write chain, and writes ONE audit row with purpose `out-of-credit` and the
 * request's true outcome (`ok`, the refusal code, or `internal`) before it
 * answers; with no audit store it refuses as `api_key_audit_unavailable` before
 * any stamp. A stamp's only effects are the key's card, the "use first" ranking
 * and, once the low-credit notice ships, one notice; it clears itself at the
 * next spend, budget edit or top-up.
 *
 * Every request is checked, in this order: the mesh token (401); the body
 * (refused as `invalid_request`, unaudited: it names no requester); a hosted
 * customer VM; this node's own id and the home id the body names; the transport
 * (Tailscale or a direct same-host request only, never a proxied one); a
 * per-peer rate limit; a requester this node knows; then, for one key, the key's
 * own checks and a per-requester-and-key rate limit. The vault is read fresh on
 * every call, so an untick or a removal takes effect at once. Refusals answer
 * HTTP 200 `{ ok: false, code, message }` so the code survives every hop (the
 * `./anthropicLogin.ts` convention); only a bad token answers 401.
 *
 * Both rate limits are bounded: the per-peer one keys only tailnet or loopback
 * addresses (it runs after the transport check), and the per-key one is charged
 * only once a shared key is found, so a made-up id creates no bucket.
 *
 * Every outcome with a requester is written to `api_key_share_audit` before the
 * response leaves (the store coalesces a burst of identical refusals).
 * No body, error message or key ever reaches a log: faults are logged as an
 * error class only (`errorClass`, #5429), and a thrown error becomes the fixed
 * refusal `internal` before the root `onError` (which logs messages) sees it.
 */

/** Requests per requester and key (per requester for `shared`) per window. */
export const FEDERATION_API_KEYS_RATE_LIMIT = 60;
/** Requests per peer address per receiver per window, whatever they ask for. */
export const FEDERATION_API_KEYS_PEER_RATE_LIMIT = 240;
export const FEDERATION_API_KEYS_RATE_WINDOW_MS = 60_000;

type Refusal = { ok: false; code: string; message: string };

const refuse = (code: string, message: string): Refusal => ({
  ok: false,
  code,
  message,
});

/** How a key is named in a message: its label, else its masked form. */
function keyName(entry: StoredApiKey): string {
  return entry.label?.trim()
    ? `"${entry.label.trim()}"`
    : maskApiKey(entry.key);
}

function defaultPeerAddress(c: Context<WebAppEnv>): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export function createFederationApiKeyRoutes(
  deps: FederationDeps
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const isTenant = deps.isTenantVm ?? (() => defaultIsTenantVm());
  const peerOf = deps.getPeerAddress ?? defaultPeerAddress;
  // #6789: each shared key's credit is computed here, on its home, where the
  // turn ledger holds this node's spend plus the turns mirrored from its peers.
  const logger = deps.errorLogger;
  const viewer = createApiKeyViewer({
    getApiKeySpend: deps.getApiKeySpend,
    now: deps.now,
    clock: deps.clock,
    warn: logger ? (m, o) => logger.warn(m, o) : undefined,
  });
  const creditWorkLog = createCreditWorkLog((m, o) =>
    !logger
      ? console.warn(`[${o.category}]`, m)
      : typeof logger.log === "function"
        ? logger.log("warn", m, o)
        : logger.warn(m, o)
  );
  /** #6978 (R12): the producer kick never fails the receiver's answer. */
  const kickProducer = (): void => {
    try {
      deps.onApiKeyStamped?.();
    } catch (error) {
      logger?.warn(
        "Low-credit check kick failed after an out-of-credit stamp",
        {
          category: "api-keys",
          context: { purpose: "out-of-credit", error: errorClass(error) },
        }
      );
    }
  };
  const keyLimiter = new FixedWindowCounter({
    limit: FEDERATION_API_KEYS_RATE_LIMIT,
    windowMs: FEDERATION_API_KEYS_RATE_WINDOW_MS,
  });
  const peerLimiter = new FixedWindowCounter({
    limit: FEDERATION_API_KEYS_PEER_RATE_LIMIT,
    windowMs: FEDERATION_API_KEYS_RATE_WINDOW_MS,
  });
  let lastLimiterPrune = 0;
  /** Charge one request; false when over the limit. Prunes at most once per
   *  window, so a flood cannot make every request scan the bucket maps. */
  function allow(counter: FixedWindowCounter, key: string): boolean {
    const now = Date.now();
    if (now - lastLimiterPrune >= FEDERATION_API_KEYS_RATE_WINDOW_MS) {
      lastLimiterPrune = now;
      keyLimiter.pruneOlderThan(2 * FEDERATION_API_KEYS_RATE_WINDOW_MS);
      peerLimiter.pruneOlderThan(2 * FEDERATION_API_KEYS_RATE_WINDOW_MS);
    }
    return counter.check(key).action === "forward";
  }
  const rateLimited = () =>
    refuse(
      "api_key_rate_limited",
      `Too many requests for API keys on ${selfLabel()}; try again in a minute`
    );
  const selfLabel = () =>
    deps.federationConfig?.nodeLabel?.trim() ||
    deps.federationConfig?.nodeId ||
    "this node";

  /** The mesh token, before anything else (also keeps an unauthenticated caller
   *  from touching the rate limiter or the audit table). */
  const requireToken: MiddlewareHandler<WebAppEnv> = async (c, next) => {
    if (!checkFederationToken(deps, c.req.header("authorization"))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  };

  type Gate =
    | { ok: true; entries: StoredApiKey[]; peer: string | null }
    | { ok: false; refusal: Refusal; peer: string | null };

  /** The checks shared by all three receivers, after the token. */
  async function gate(
    c: Context<WebAppEnv>,
    purpose: ApiKeySharePurpose,
    requestingNodeId: string,
    homeNodeId: string | null
  ): Promise<Gate> {
    const peer = peerOf(c) ?? null;
    if (isTenant()) {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "tenant_vm",
          "This node is a hosted VM and does not share API keys"
        ),
      };
    }
    const selfId = deps.federationConfig?.nodeId;
    if (!deps.federationConfig?.enabled || !isUsableNodeIdForSharing(selfId)) {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "home_mismatch",
          `${selfLabel()} has no federation node id it can share keys under`
        ),
      };
    }
    if (homeNodeId !== null && homeNodeId !== selfId) {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "home_mismatch",
          `This API key belongs to another node, not ${selfLabel()}`
        ),
      };
    }
    if (!homePeerAllowed(peer, c.req.raw.headers)) {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "api_key_transport_refused",
          `Keys on ${selfLabel()} can be shared only over Tailscale`
        ),
      };
    }
    // After the transport check, so only a tailnet or loopback peer can create
    // a bucket here.
    if (!allow(peerLimiter, `${purpose}|${peer}`)) {
      return { ok: false, peer, refusal: rateLimited() };
    }
    const registry = deps.getNodeRegistry();
    if (
      requestingNodeId === selfId ||
      !registry ||
      !registry.knowsNode(requestingNodeId)
    ) {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "api_key_requester_unknown",
          `${selfLabel()} does not know the node asking for this key`
        ),
      };
    }
    if (purpose === "list" && !allow(keyLimiter, `list|${requestingNodeId}`)) {
      return { ok: false, peer, refusal: rateLimited() };
    }
    const settingsFile = deps.getSettingsFile?.();
    const settings = settingsFile ? await readSettings(settingsFile) : null;
    if (!settings || typeof settings !== "object") {
      return {
        ok: false,
        peer,
        refusal: refuse(
          "api_key_vault_unreadable",
          `The API-key vault on ${selfLabel()} cannot be read`
        ),
      };
    }
    const entries: StoredApiKey[] = [];
    for (const raw of Array.isArray(settings.apiKeys) ? settings.apiKeys : []) {
      const parsed = StoredApiKeySchema.safeParse(raw);
      if (parsed.success) entries.push(parsed.data);
    }
    return { ok: true, entries, peer };
  }

  type AuditFields = {
    keyId: string;
    entry?: StoredApiKey;
    requestingNodeId: string;
    sessionId: string | null;
    peer: string | null;
    purpose: ApiKeySharePurpose;
    outcome: string;
  };

  /** Write the audit row. Returns false when no audit store is wired, so the
   *  caller refuses instead of serving an unaudited request. */
  function audit(f: AuditFields): boolean {
    const store = deps.getApiKeyShareAudit?.();
    if (!store) return false;
    store.append({
      timestamp: Date.now(),
      keyId: f.keyId,
      keyLabel: f.entry?.label ?? null,
      maskedKey: f.entry ? maskApiKey(f.entry.key) : null,
      requestingNodeId: f.requestingNodeId.slice(0, 64),
      peerAddress: f.peer,
      sessionId: f.sessionId,
      purpose: f.purpose,
      outcome: f.outcome,
      detail: null,
    });
    return true;
  }

  const NO_AUDIT = refuse(
    "api_key_audit_unavailable",
    "This node cannot record API-key requests, so it serves none"
  );

  /** The fixed answer to a request that failed inside this node: a receiver
   *  body that threw (`guarded`), or an out-of-credit stamp that threw. */
  const INTERNAL = refuse("internal", "The API key request failed");

  /** Run a receiver body; a throw becomes the fixed refusal `internal`, logged
   *  by error class only. The message never leaves this function. */
  async function guarded(
    purpose: ApiKeySharePurpose,
    body: () => Promise<Response>,
    c: Context<WebAppEnv>
  ): Promise<Response> {
    try {
      return await body();
    } catch (error) {
      deps.errorLogger?.error("Shared API key request failed", {
        category: "api-keys",
        context: { purpose, error: errorClass(error) },
      });
      return c.json(INTERNAL);
    }
  }

  /** The three key refusals, shared by `checkKey` and the out-of-credit stamp
   *  (which re-makes the same checks inside the settings write chain). */
  const notFound = () =>
    refuse(
      "api_key_not_found",
      `This API key is no longer stored on ${selfLabel()}`
    );
  const notShared = () =>
    refuse(
      "api_key_not_shared",
      `This API key on ${selfLabel()} is not available to other nodes`
    );
  const replaced = (entry: StoredApiKey) =>
    refuse(
      "api_key_changed",
      `The API key ${keyName(entry)} on ${selfLabel()} was replaced; pick it again`
    );

  /** The checks a key must pass before its identity or secret is served. */
  function checkKey(
    entries: StoredApiKey[],
    req: FederationApiKeyRequest
  ): { entry: StoredApiKey } | { entry?: StoredApiKey; refusal: Refusal } {
    const entry = entries.find(e => e.id === req.id);
    if (!entry || entry.provider !== "anthropic") {
      return { refusal: notFound() };
    }
    if (entry.shareAcrossNodes !== true) {
      return { entry, refusal: notShared() };
    }
    if (
      req.expectedMasked !== undefined &&
      req.expectedMasked !== maskApiKey(entry.key)
    ) {
      return { entry, refusal: replaced(entry) };
    }
    return { entry };
  }

  app.post(
    "/federation/api-keys/shared",
    cataloged(
      defineCapability({
        id: "accounts.federation-api-keys-shared",
        domain: "accounts",
        surface: "rest",
        description:
          "List the Anthropic keys THIS node shares with its federation, redacted, with each key's credit estimate, never a key.",
        whenToUse:
          "Only node-to-node: a federation peer asking this node about a key it shares.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/api-keys/shared",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        telemetry: "off",
        probe: "skip",
      })
    ),
    requireToken,
    c =>
      guarded(
        "list",
        async () => {
          const body = FederationSharedApiKeysRequestSchema.safeParse(
            await c.req.json().catch(() => null)
          );
          if (!body.success) {
            return c.json(
              refuse("invalid_request", "requestingNodeId is required")
            );
          }
          const requester = body.data.requestingNodeId;
          const g = await gate(c, "list", requester, null);
          const outcome = g.ok ? "ok" : g.refusal.code;
          const audited = audit({
            keyId: "*",
            requestingNodeId: requester,
            sessionId: null,
            peer: g.peer,
            purpose: "list",
            outcome,
          });
          if (!audited) return c.json(NO_AUDIT);
          if (!g.ok) return c.json(g.refusal);
          // #6789 (R10): ONE deadline for the request, well inside the
          // requester's 3 s timeout, checked before every spend lookup. A
          // budgeted key it reaches answers `creditUnavailable` and keeps a
          // standing "Out of credit"; the list always answers.
          const started = viewer.clock();
          const creditDeadlineAtMs = started + SHARED_LIST_CREDIT_DEADLINE_MS;
          let skipped = 0;
          // One spend reader for the whole list (Task 6, rung 2).
          const keys = viewer.peerListView(
            g.entries.filter(
              e => e.provider === "anthropic" && e.shareAcrossNodes === true
            ),
            {
              creditDeadlineAtMs,
              onCreditDeadline: () => {
                skipped += 1;
              },
            }
          );
          creditWorkLog("federation-shared", {
            skipped,
            elapsedMs: viewer.clock() - started,
          });
          return c.json({
            ok: true,
            homeNodeId: deps.federationConfig?.nodeId,
            keys,
            // What this build reports on each key beyond the redacted view,
            // whatever the spend reader's state: the per-key
            // `creditUnavailable` says when a key has no reading. #6790: each
            // key may carry its `organization` view (absent until it reports).
            includes: ["credit", "organization"],
          });
        },
        c
      )
  );

  const keyRoute =
    (purpose: "resolve" | "secret") => async (c: Context<WebAppEnv>) =>
      guarded(
        purpose,
        async () => {
          const body = FederationApiKeyRequestSchema.safeParse(
            await c.req.json().catch(() => null)
          );
          if (!body.success) {
            return c.json(
              refuse(
                "invalid_request",
                "id, homeNodeId and requestingNodeId are required"
              )
            );
          }
          const req = body.data;
          const g = await gate(
            c,
            purpose,
            req.requestingNodeId,
            req.homeNodeId
          );
          const fields = {
            keyId: req.id,
            requestingNodeId: req.requestingNodeId,
            sessionId: req.sessionId ?? null,
            peer: g.peer,
            purpose,
          };
          // Every refusal is audited before it is sent; one whose audit row
          // cannot be written goes out as NO_AUDIT instead.
          const refuseAudited = (refusal: Refusal, entry?: StoredApiKey) =>
            c.json(
              audit({ ...fields, entry, outcome: refusal.code })
                ? refusal
                : NO_AUDIT
            );
          if (!g.ok) return refuseAudited(g.refusal);
          const checked = checkKey(g.entries, req);
          if ("refusal" in checked) {
            return refuseAudited(checked.refusal, checked.entry);
          }
          const { entry } = checked;
          // Charged only for a key that exists and is shared, so a made-up id
          // creates no bucket.
          if (
            !allow(keyLimiter, `${purpose}|${req.requestingNodeId}|${req.id}`)
          ) {
            return refuseAudited(rateLimited(), entry);
          }
          if (!audit({ ...fields, entry, outcome: "ok" })) {
            return c.json(NO_AUDIT);
          }
          if (purpose === "resolve") {
            return c.json({
              ok: true,
              id: entry.id,
              provider: "anthropic",
              ...(entry.label ? { label: entry.label } : {}),
              maskedKey: maskApiKey(entry.key),
              status: entry.status ?? "none",
            });
          }
          c.header("Cache-Control", "no-store");
          return c.json({ ok: true, apiKey: entry.key });
        },
        c
      );

  app.post(
    "/federation/api-keys/resolve",
    cataloged(
      defineCapability({
        id: "accounts.federation-api-keys-resolve",
        domain: "accounts",
        surface: "rest",
        description:
          "Confirm one key THIS node shares and return its label, masked form and status, never the key.",
        whenToUse:
          "Only node-to-node: a federation peer asking this node about a key it shares.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/api-keys/resolve",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        telemetry: "off",
        probe: "skip",
      })
    ),
    requireToken,
    keyRoute("resolve")
  );

  app.post(
    "/federation/api-keys/secret",
    cataloged(
      defineCapability({
        id: "accounts.federation-api-keys-secret",
        domain: "accounts",
        surface: "rest",
        description:
          "Return the secret of one key THIS node shares, to a federation peer whose session uses it. Audited; never generically invocable.",
        whenToUse:
          "Only node-to-node: a federation peer asking this node about a key it shares.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/api-keys/secret",
        },
        auth: "federation-token",
        riskTier: "destructive",
        availability: { scope: "operator" },
        telemetry: "off",
        probe: "skip",
      })
    ),
    requireToken,
    keyRoute("secret")
  );

  // Issue #6978: a peer reports that the provider refused one of its sessions
  // for lack of credit on a key THIS node shares. The key is stamped here, with
  // this node's clock, so its card, `/api/api-keys/available` and every peer's
  // shared list read `outOfCredit: true`.
  app.post(
    "/federation/api-keys/out-of-credit",
    cataloged(
      defineCapability({
        id: "accounts.federation-api-keys-out-of-credit",
        domain: "accounts",
        surface: "rest",
        description:
          "Record that a federation peer's session was refused by the provider for lack of credit on a key THIS node shares, so the key reads Out of credit here. Audited; never returns a key.",
        whenToUse:
          "Only node-to-node: a federation peer reporting that a key this node shares ran out of credit.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/api-keys/out-of-credit",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        telemetry: "off",
        probe: "skip",
      })
    ),
    requireToken,
    c =>
      guarded(
        "out-of-credit",
        async () => {
          const body = FederationApiKeyOutOfCreditRequestSchema.safeParse(
            await c.req.json().catch(() => null)
          );
          if (!body.success) {
            return c.json(
              refuse(
                "invalid_request",
                "id, homeNodeId, expectedMasked and requestingNodeId are required"
              )
            );
          }
          const req = body.data;
          // Ruling D3: no stamp without a place to record it. That includes a
          // store whose table still refuses this purpose (its one-time widen
          // failed at boot): stamping first would leave the stamp unaudited.
          // Checked before the gate, because every refusal below writes an
          // `out-of-credit` row that such a table refuses too, which would
          // answer `internal` with no row (#6978 F1).
          const auditStore = deps.getApiKeyShareAudit?.();
          if (!auditStore || !auditStore.acceptsPurpose("out-of-credit")) {
            return c.json(NO_AUDIT);
          }
          const g = await gate(
            c,
            "out-of-credit",
            req.requestingNodeId,
            req.homeNodeId
          );
          const fields = {
            keyId: req.id,
            requestingNodeId: req.requestingNodeId,
            sessionId: req.sessionId ?? null,
            peer: g.peer,
            purpose: "out-of-credit" as const,
          };
          const refuseAudited = (refusal: Refusal, entry?: StoredApiKey) =>
            c.json(
              audit({ ...fields, entry, outcome: refusal.code })
                ? refusal
                : NO_AUDIT
            );
          if (!g.ok) return refuseAudited(g.refusal);
          const checked = checkKey(g.entries, req);
          if ("refusal" in checked) {
            return refuseAudited(checked.refusal, checked.entry);
          }
          const { entry } = checked;
          if (
            !allow(
              keyLimiter,
              `out-of-credit|${req.requestingNodeId}|${req.id}`
            )
          ) {
            return refuseAudited(rateLimited(), entry);
          }

          // The checks are re-made on the settings read inside the write chain,
          // so a key replaced or unshared since the gate's read is refused.
          let stamped: ApiKeyCreditStampOutcome | null = null;
          try {
            const settingsFile = deps.getSettingsFile?.();
            if (settingsFile) {
              stamped = await stampOutOfCredit(
                settingsFile,
                req.id,
                (deps.now ?? Date.now)(),
                { requireShared: true, expectedMasked: req.expectedMasked }
              );
            }
          } catch (error) {
            deps.errorLogger?.error(
              "Shared API key out-of-credit stamp failed",
              {
                category: "api-keys",
                context: { purpose: "out-of-credit", error: errorClass(error) },
              }
            );
          }
          // #6978 (R12): a stamp that landed kicks this home's low-credit
          // producer, whatever the audit append does next.
          if (stamped?.result === "stamped") kickProducer();
          // ONE audit row with the request's true outcome (ruling D3). If the
          // append itself throws after a stamp, `guarded` answers `internal`
          // and that stamp is unaudited; the requester's retry answers
          // `recent` and is audited.
          if (
            stamped === null ||
            stamped.result === "not_found" ||
            stamped.result === "not_shared" ||
            stamped.result === "changed"
          ) {
            const refusal =
              stamped === null
                ? INTERNAL
                : stamped.result === "not_found"
                  ? notFound()
                  : stamped.result === "not_shared"
                    ? notShared()
                    : replaced(entry);
            return refuseAudited(refusal, entry);
          }
          if (!audit({ ...fields, entry, outcome: "ok" })) {
            return c.json(NO_AUDIT);
          }
          return c.json({
            ok: true,
            ...(stamped.stampedAt ? { stampedAt: stamped.stampedAt } : {}),
            changed: stamped.result === "stamped",
          });
        },
        c
      )
  );

  return app;
}
