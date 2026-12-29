// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { ExistingBranchSchema, SourceBranchSchema } from "./gitBranches";
import { PERMISSION_MODES } from "./modes";
import { optionalSessionNameSchema } from "./sessionName";
import { ClaudeRemoteLauncherKindSchema } from "./launcherResolver";
import { isQualifiedApiKeyRef, isUsableNodeIdForSharing } from "./apiKeyRef";
import { McpSetSchema } from "./mcpSet";
import { BillableSwitchStartWireSchema } from "./billableSwitch";
import {
  isSpawnModelArgValue,
  isSpawnOutputStyleArgValue,
} from "./spawnArgValues";
import {
  ApiKeyBudgetStatusSchema,
  ApiKeyStatusSchema,
  DaemonCapSourceSchema,
  EffortLevelSchema,
  ModelModeSchema,
  ModelRoutingSchema,
  NativeModelSelectionSchema,
  RedactedApiKeySchema,
  RedactedApiKeyOrganizationSchema,
  ManagerStampReasonSchema,
  SessionRoleSchema,
  type RedactedApiKey,
} from "./schemas";

// ─── Synthesized local-node identity (#2395) ─────────────────
//
// A standalone (federation-disabled) instance still has to report SOMETHING for
// itself. Before #2395 these two literals were duplicated across 7 production
// sites in `server/` and `web/`, with the server and client halves drifting
// independently — and `web/src/routes/settings/federation.tsx` compares `nodeId`
// across that boundary to decide which card is the local node, so a drift
// silently mis-identifies it in the UI.
//
// ⚠️ Note for future readers: three SERVER sites fall back a node *label* to
// `LOCAL_NODE_ID` ("local") rather than `LOCAL_NODE_LABEL` ("This node") —
// `spawnRoster.ts`, `telemetry.ts` and `systemJobs.ts`. That asymmetry predates
// #2395 and is preserved verbatim here because #2395 is a pure extraction;
// changing it would be a behaviour change. The extraction is what makes it
// visible: `?? LOCAL_NODE_ID` in a label position now reads as obviously odd.

/** Synthesized node id a standalone (federation-disabled) instance reports for itself. */
export const LOCAL_NODE_ID = "local";

/** Synthesized node label shown for the local node when no federation label is configured. */
export const LOCAL_NODE_LABEL = "This node";

/**
 * Issue #4462: advertised by every node whose binary carries the
 * `/api/federation/anthropic-login/{start,complete}` receivers, so a hub only
 * routes a node-targeted Anthropic login to a peer that can store it. A peer
 * without the tag is refused before any proxy call (`node_login_unsupported`).
 */
export const ANTHROPIC_LOGIN_CAPABILITY = "accounts:anthropic-login";

/**
 * Issue #6586: advertised by every node whose binary serves the billable
 * interval feed (`POST /api/federation/interval-feed`), in every
 * `HAPI_BILLABLE_INTERVALS` mode, because a node switched to `off` still serves
 * the intervals closed before the switch. A puller sends no request to a polled
 * peer without it, so an older peer logs no `auth` warning every minute.
 */
export const INTERVAL_FEED_CAPABILITY = "billable:interval-feed";

/**
 * Issue #5127: advertised by every node whose binary serves the shared-API-key
 * receivers (`/api/federation/api-keys/{shared,resolve,secret}`) and the
 * key-bound spawn path (`/api/federation/spawn-api-key`). A node only asks a
 * peer for a key, lists a peer's shared keys, or sends a key-bound spawn to a
 * peer that advertises it; an older peer is refused before any call, so it can
 * never strip the key and bill its default account instead.
 */
export const SHARED_API_KEYS_CAPABILITY = "api-keys:shared";

/**
 * Issue #6740: advertised by every node whose session-account receiver
 * (`POST /api/federation/sessions/:id/account`) accepts an Anthropic API key by
 * qualified reference. A hub sends a key target only to an owner that advertises
 * it. `api-keys:shared` cannot stand for it: owners that advertise that tag
 * without this one reject a key on that route.
 */
export const SESSION_API_KEY_SWITCH_CAPABILITY = "sessions:api-key-switch";

/**
 * Issue #6656: advertised by every hub whose own deletion removes no file under
 * `UserFileUploads`. An older one wipes that folder with the last session listed
 * there, so a page may promise that uploads stay only for a machine that shows
 * this tag. It speaks for the hub alone: it says nothing about an older daemon
 * beside it, whose trash can still drop an upload that git ignores. It promises
 * uploads and nothing else, in an own copy for ten days: until #4891's second
 * pull request the copy's other files can go earlier on a nearly full disk. So a
 * page that promises more than uploads needs a tag of its own. A machine with the
 * first word, `sessions:uploads-outlive-delete`, counts as older.
 */
export const UPLOADS_OUTLIVE_DELETE_CAPABILITY = "sessions:deleted-files-kept";

/**
 * Issue #6978: advertised by every binary that serves
 * `POST /api/federation/api-keys/out-of-credit`. A node reports a peer's key as
 * out of credit only to a home that advertises it; an older home is skipped
 * before any call, and the key stays unstamped there.
 */
export const API_KEY_CREDIT_REPORT_CAPABILITY = "api-keys:credit-report";

/**
 * Issue #6646: the billable switch's three capability tags, appended per call
 * by `detectCapabilities` (never cached with the base set). `billable:switch`:
 * the node's gate is `on`. `billable:switch-closed`: its gate is `closed` (the
 * off direction and the reads are served). `billable:switch-store`: its switch
 * storage is ready, in every gate state, so its summaries carry the switch.
 */
export const BILLABLE_SWITCH_CAPABILITY = "billable:switch";
export const BILLABLE_SWITCH_CLOSED_CAPABILITY = "billable:switch-closed";
export const BILLABLE_SWITCH_STORE_CAPABILITY = "billable:switch-store";
/**
 * Issue #6778 (4.1): the node stores time-tracking records (its widened storage
 * is ready), in every gate state. It says nothing about spawns: the carry tag
 * (`billable:tracking-carry`, PR-C) says the node keeps a carried start.
 */
export const BILLABLE_TRACKING_CAPABILITY = "billable:tracking";
/**
 * Issue #6778 (4.1, PR-C): the node keeps and re-checks a carried start, serves
 * the tracking receivers and answers whether a carried start was applied. A hub
 * proxies a tracking read or write only to a node that advertises it; any other
 * node's session is read from its summary, and a write to it is refused.
 */
export const BILLABLE_TRACKING_CARRY_CAPABILITY = "billable:tracking-carry";

/**
 * Issue #6779: advertised by the node that keeps the billing-category list
 * (the owner, the billing hub), only while its category storage is ready and
 * its billable gate is `on` or `closed`. Every other node reads that node's
 * list through, and fails closed when no single owner can be read.
 */
export const BILLING_CATEGORIES_OWNER_CAPABILITY = "billing:categories-owner";

/**
 * The DNS suffix every cloud-provisioned Hapimatic VM lives under
 * (`scripts/provision.sh`: `FQDN="${SUBDOMAIN}.hapimatic.com"`, and the seeded
 * federation block's `selfUrl` is `https://<subdomain>.hapimatic.com`). Local
 * machines (RP1 / RP2 / SL7) announce Tailscale / LAN URLs and never carry it.
 */
export const CLOUD_NODE_HOST_SUFFIX = ".hapimatic.com";

/** True when a node URL points at a cloud-provisioned VM (see the suffix). */
export function isCloudNodeUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host === CLOUD_NODE_HOST_SUFFIX.slice(1) ||
      host.endsWith(CLOUD_NODE_HOST_SUFFIX)
    );
  } catch {
    return false;
  }
}

/** Longest node web address `normalizeNodeWebUrl` accepts (#6123). */
export const NODE_WEB_URL_MAX_LENGTH = 2048;

/**
 * Issue #6123: the one rule for a node web address that the UI may open as a
 * link — a node's advertised `webUrl`, or its stored federation `url` as the
 * fallback. Returns the URL's origin, or null when the value is not a string,
 * is empty or longer than {@link NODE_WEB_URL_MAX_LENGTH}, does not parse, is
 * not `http:` / `https:`, or carries a username or password. The userinfo
 * refusal matters: `https://trusted.host@evil.example` has the origin
 * `https://evil.example`. A peer's node info is cast, never parsed, and zod's
 * `.url()` accepts `javascript:` and `data:`, so every href built from node
 * data must pass this.
 */
export function normalizeNodeWebUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > NODE_WEB_URL_MAX_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.origin;
}

/**
 * System-wide node-label casing rule (operator ruling, epic #3285 round 11,
 * 2026-09-07): **local machines render UPPER CASE, cloud machines lower case.**
 *
 * Before this, a node's label was whatever its `federation.nodeLabel` config
 * said ("RP1" on the prod hub, "rp1" where an instance fell back to its
 * hostname, "ms1" as `provision.sh` seeds it), so the same machine read
 * differently from surface to surface. The server applies this at the two
 * points a label ENTERS the system — its own config and every peer's
 * announced label — so every consumer (web, CLI, Telegram, alerts) sees one
 * casing; the web also applies it at its badge/label sites as a safety net for
 * a stale peer.
 *
 * Classification: cloud ⇔ the node's URL is under `CLOUD_NODE_HOST_SUFFIX`
 * (`cloud` may be passed explicitly when the caller already knows). The
 * synthesized fallback labels are left untouched.
 */
export function displayNodeLabel(
  label: string,
  opts: { url?: string | null; cloud?: boolean } = {}
): string {
  if (!label) return label;
  if (label === LOCAL_NODE_LABEL || label === "Unknown Node") return label;
  const cloud = opts.cloud ?? isCloudNodeUrl(opts.url);
  return cloud ? label.toLowerCase() : label.toUpperCase();
}

// ─── Configuration schemas ───────────────────────────────────

export const FederationNodeConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  url: z.string().url(),
});

export const FederationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  role: z.enum(["hub", "node", "peer"]).default("node"),
  nodeId: z.string().min(1),
  nodeLabel: z.string().min(1),
  nodes: z.array(FederationNodeConfigSchema).default([]),
  pollIntervalMs: z.number().int().positive().default(15000),
  /** This peer's own URL for announcement payloads. */
  selfUrl: z.string().url().optional(),
  /** Seed peer URLs to contact on startup for mesh discovery. */
  seedPeers: z.array(z.string().url()).default([]),
  /** Interval (ms) between periodic re-announcements to all known peers. */
  announceIntervalMs: z.number().int().positive().default(300_000),
  /** Absolute path to vanilla Claude Code CLI on this node.
   *  Used by the daemon when spawning sessions — overrides auto-detection.
   *  Set this when `claude` is not on PATH or not at ~/.local/bin/claude. */
  claudePath: z.string().optional(),
  /** Per-node opt-out for the turn-ledger mirror pull loop (issue #4614). When
   *  true, this node runs no pull loop and stores no mirror rows. The loop still
   *  registers (as "stopped") in the System Jobs portal so the opt-out is visible. */
  turnMirrorDisabled: z.boolean().optional(),
  /** #6123: this node's user-facing web address, advertised to peers in
   *  `/federation/info` so their node switcher opens it. A plain string, not
   *  `.url()`: `loadFederationConfig` normalizes it with `normalizeNodeWebUrl`
   *  before this parse, so a bad value is dropped instead of failing boot. */
  webUrl: z.string().optional(),
});

export type FederationNodeConfig = z.infer<typeof FederationNodeConfigSchema>;
export type FederationConfig = z.infer<typeof FederationConfigSchema>;

// ─── API response schemas ────────────────────────────────────

export const FederationNodeInfoSchema = z.object({
  nodeId: z.string(),
  nodeLabel: z.string(),
  version: z.string(),
  role: z.enum(["hub", "node", "peer"]),
  capabilities: z.array(z.string()),
  sessionCount: z.number().int(),
  uptime: z.number(),
  platform: z.string().optional(),
  // Issue #2533: node's OS home dir, advertised so the Create page seeds a
  // remote node's real home. Optional — a stale peer (pre-#2533) omits it and
  // consumers degrade to the hub default + DirectoryBrowser recovery walk
  // (mirrors `platform` above; #536 stale-peer resilience).
  homeDir: z.string().optional(),
  // Issue #6123: the node's user-facing web address (its `federation.webUrl`),
  // which a peer's node switcher opens. Optional — a stale peer (pre-#6123)
  // omits it and the switcher falls back to the stored federation url. Peer
  // info is cast, not parsed, so readers pass it through normalizeNodeWebUrl.
  webUrl: z.string().optional(),
  // #1805: per-machine spawn capacity advertised over the federation info
  // channel. Optional for backward-compat — a stale peer (pre-#1805) won't
  // send these, so the consumer degrades to "unknown" instead of crashing
  // (mirrors `platform` above; #536 stale-code-peer resilience).
  effectiveCount: z.number().int().optional(),
  maxConcurrent: z.number().int().optional(),
  // #4417: the warn-at count + which resolver layer set the node's cap, so the
  // hub's Create-page meter can warn on a REMOTE target and Preferences can show
  // the resolved source for a remote node. BOTH optional — a pre-#4417 peer omits
  // them, so a consumer shows no warn threshold and reports the source as "remote"
  // (fail-open by design; the daemon gate is unchanged). [ER 2026-10-01: K3]
  recommendedConcurrent: z.number().int().optional(),
  capSource: DaemonCapSourceSchema.optional(),
  // Issue #6028: the node daemon's resolved spawn default effort, so the hub's
  // Create page names a REMOTE target's default. Optional — a pre-#6028 peer
  // omits it and the label keeps the shared default (stale-peer safe, #536).
  defaultEffort: EffortLevelSchema.optional(),
});

export type FederationNodeInfo = z.infer<typeof FederationNodeInfoSchema>;

export const FederationInfoResponseSchema = z.object({
  node: FederationNodeInfoSchema,
});

export type FederationInfoResponse = z.infer<
  typeof FederationInfoResponseSchema
>;

export const FederationSessionsResponseSchema = z.object({
  nodeId: z.string(),
  nodeLabel: z.string(),
  sessions: z.array(z.record(z.string(), z.unknown())),
  fetchedAt: z.number(),
});

export type FederationSessionsResponse = z.infer<
  typeof FederationSessionsResponseSchema
>;

// ─── Spawn request schema (node-to-node) ─────────────────────

export const FederationSpawnBodySchema = z.object({
  directory: z.string().min(1),
  agent: z.enum(["claude", "codex", "gemini", "opencode"]).optional(),
  yolo: z.boolean().optional(),
  /** Issue #6218: the starting permission mode. A plain z.object strips an
   *  un-enumerated key at the hub forwarder AND here, so it must be listed to
   *  reach a peer. Omitted with `yolo` too → the RECEIVING node's default
   *  spawn permission mode preference applies (its `syncEngine.spawnSession`). */
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  /** Issue #1262/#1683: opt-in to spawn-time port claim. When omitted, the
   *  receiving federation route defaults to `false` (claim-at-deploy;
   *  `peerSpawn.ts` uses `claimPort ?? false`). */
  claimPort: z.boolean().optional(),
  sessionType: z.enum(["simple", "worktree"]).optional(),
  worktreeName: z.string().optional(),
  /** hapimatic-private#4481: open the worktree on this EXISTING branch. A peer
   *  that serves `/api/federation/git-branches` also honors this field (same
   *  release), and the web only offers existing branches from such a listing. */
  existingBranch: ExistingBranchSchema.optional(),
  /** hapimatic-private#4370: cut a new worktree from exactly this branch. A
   *  plain z.object strips an un-enumerated key here AND at the hub forwarder,
   *  so the field must be listed for it to reach a peer node. */
  sourceBranch: SourceBranchSchema.optional(),
  name: optionalSessionNameSchema,
  emoji: z.string().optional(),
  /** NodeId of the peer that initiated this spawn (attribution, spawn-status callbacks and API-key placement; it no longer limits which hubs list the session, #6759) */
  originatingNodeId: z.string().optional(),
  /** Multi-account (epic #1446, R5 of Sub-Issue F #1452): bind the spawned
   *  session to this stored account on the receiving node. The receiver threads
   *  it into engine.spawnSession → HAPI_ACCOUNT_UUID; D's launcher injection
   *  (cli/src/claude/accountTokenInjection.ts) resolves the token node-locally.
   *  Only the UUID crosses the boundary — never a token. Absent → receiving
   *  node's default account. Validated as a UUID to match the sibling local
   *  spawnBodySchema (#1455). */
  accountUuid: z.string().uuid().optional(),
  /** Issue #5879: bypass the receiving node's account-headroom refusal (409
   *  `account_exhausted`) for the `accountUuid` above. A plain z.object strips
   *  an un-enumerated key at the hub forwarder AND the receiver, so it must be
   *  listed here to reach the peer. Harmless (schema-dropped) on older peers. */
  forceAccount: z.boolean().optional(),
  /** Issue #2822 (epic #2478 D2a): managed-peer attribution — link the spawned
   *  session to its parent (the spawning PM). Mirrors the local spawnBodySchema
   *  (#2479), with one asymmetry: the hub forward (webClient.ts) resolves a
   *  tag-valued id to the parent's store uuid BEFORE forwarding, because the
   *  parent lives on the hub, not on the receiving node; the receiver stores it
   *  raw. Plain `.optional()` (not `.catch(undefined)`) like the local field — a
   *  malformed linkage 400s. Harmless (schema-dropped) on older peers. */
  parentSessionId: z.string().optional(),
  /** Issue #2822: "branch" | "spawn". The hub forward defaults it to "spawn" when
   *  a parent resolves, and omits both fields when it does not. */
  parentRelationship: z.enum(["branch", "spawn"]).optional(),
  /** Issue #6918 (R7, R8): the manager stamp the SENDING node derived from the
   *  local parent and the caller header. The receiver keeps it only beside a
   *  spawn parent, with its own switch on, when the pair is consistent; it
   *  never derives one itself. A malformed pair reads as absent (undecided);
   *  an older receiver strips the field. The hub's client route deletes any
   *  client-sent copy before parsing. */
  managerStamp: z
    .object({
      managerSessionId: z.string().uuid().nullable(),
      reason: ManagerStampReasonSchema,
    })
    .optional()
    .catch(undefined),
  /** Issue #7225: the operator-facing mark for the spawned session (only
   *  `true` is ever sent). Plain `.optional()` like the local field, so a
   *  malformed value answers 400. An older receiver strips the key, which is
   *  why the hub forward refuses a marked spawn with 409
   *  `operator_facing_node_unsupported` unless the target advertises
   *  `OPERATOR_FACING_CAPABILITY`. */
  operatorFacing: z.boolean().optional(),
  /** Issue #1633: launch the claude child with --safe-mode (scaffolding
   *  disabled) on the receiving node. Mirrors the local spawnBodySchema. */
  safeMode: z.boolean().optional(),
  /** Issue #1660: per-session launcher override (sdk | tmux | pty) on the
   *  receiving node. Mirrors the local spawnBodySchema; validated by
   *  ClaudeRemoteLauncherKindSchema. Absent → receiving node's resolved
   *  default launcher (env > settings > sdk). */
  launcher: ClaudeRemoteLauncherKindSchema.optional(),
  /** Issue #1733: gateway model id ("provider/model") for an OpenRouter-routed
   *  Codex session on the receiving node. Mirrors the local spawnBodySchema.
   *  Issue #5348: refused when the spawned hapi would read it as a flag. */
  model: z
    .string()
    .refine(v => isSpawnModelArgValue(v), {
      message:
        "must start with a letter or a digit and hold no whitespace (#5348)",
    })
    .optional(),
  /** Issue #3349 (D4(a)): native-vs-OpenRouter routing discriminator for the
   *  receiving node. Mirrors the local spawnBodySchema (#1262 — the federation
   *  hop is the "worst" silent-drop site; this mirror closes it). Absent → the
   *  receiving daemon degrades to model-presence-means-OpenRouter (R6 skew-safe).
   *  Harmless (schema-dropped) on older peers. */
  modelRouting: ModelRoutingSchema.optional(),
  /** Issue #2434: Claude model-mode pin ("sonnet"|"opus"|"fable"|"default") for
   *  the receiving node. Mirrors the local spawnBodySchema. DISTINCT from
   *  `model` above (the #1733 OpenRouter gateway axis) — the two coexist.
   *  Harmless (schema-dropped) on older peers. */
  modelMode: ModelModeSchema.optional(),
  /** Issue #2456: reasoning-effort level for the receiving node. Mirrors the
   *  local spawnBodySchema. Harmless (schema-dropped) on older peers. */
  effort: EffortLevelSchema.optional(),
  /** Issue #2456: specific pinned raw Claude model id (full-catalog "More
   *  models" selection) for the receiving node. Mirrors the local
   *  spawnBodySchema; threaded daemon-ward as --hapi-raw-model. Harmless
   *  (schema-dropped) on older peers. Issue #5348: refused when the spawned
   *  hapi would read the trimmed value as a flag. */
  rawModel: z
    .string()
    .refine(v => isSpawnModelArgValue(v), {
      message:
        "must start with a letter or a digit and hold no whitespace (#5348)",
    })
    .optional(),
  /** Issue #1953 (A6): clone-on-spawn repo ("owner/repo") for the receiving
   *  node. Mirrors the local spawnBodySchema; the peer clones it on spawn. */
  cloneRepo: z.string().optional(),
  /** Issue #2155: role-scoped `@`-include profile for the receiving node.
   *  Mirrors the local spawnBodySchema (incl. `.catch(undefined)` — an
   *  unrecognized role coerces to the FULL stack rather than 400ing, R3/V3). */
  sessionRole: SessionRoleSchema.optional().catch(undefined),
  /** Issue #2626 (D): per-session output style name ("default" | "Explanatory"
   *  | "Learning" or a custom style) for the receiving node. Mirrors the local
   *  spawnBodySchema; the peer threads it daemon-ward as --hapi-output-style.
   *  Lockstep-deploy caveat: a stale peer schema-STRIPS this field → the style
   *  is silently unset on the old peer (harmless), the same caveat the effort
   *  field documents. Issue #5348: refused when the spawned hapi would read it
   *  as a flag. */
  outputStyle: z
    .string()
    .refine(v => isSpawnOutputStyleArgValue(v), {
      message:
        "must not start with a dash or with whitespace, nor end with whitespace (#5348)",
    })
    .optional(),
  /** Issue #3348: bundled non-claude native model selection (gemini id →
   *  GEMINI_MODEL env; codex id + effort → config.toml bake) for the receiving
   *  node. Mirrors the local spawnBodySchema; the peer conveys it per-agent at
   *  spawn. Harmless (schema-dropped) on older peers — the same lockstep caveat
   *  the effort/outputStyle fields document. */
  nativeModelSelection: NativeModelSelectionSchema.optional(),
  /** Issue #6171: the session's MCP set on the receiving node, whose own catalog
   *  and project default apply. An older peer would strip it and start every server,
   *  so the hub refuses an explicit set for a peer without MCP_SET_CAPABILITY. */
  mcpSet: McpSetSchema.optional(),
  /** Issue #6646: the start context, built by the ENTRY hub (never taken from a
   *  client) and never sent to the daemon. Tolerant on purpose (see
   *  BillableSwitchStartWireSchema); an older receiver strips it, and the hub
   *  refuses an explicit answer for a peer without BILLABLE_SWITCH_CAPABILITY. */
  billableSwitchStart: BillableSwitchStartWireSchema.optional(),
  /** Correlation ID generated by the client to match the pending spawn stub
   *  with the real session once it appears in federation poll data. */
  spawnCorrelationId: z.string().uuid().optional(),
});

export type FederationSpawnBody = z.infer<typeof FederationSpawnBodySchema>;

// ─── Shared API keys across nodes (#5127) ────────────────────
//
// A key stays in its home node's vault. Another node reads its non-secret view
// (`shared`, `resolve`) and fetches its secret (`secret`) from the home over the
// federation link, each time a session there needs it. Every body names the
// key by vault id and the home by its own node id; `requestingNodeId` is the
// caller's claimed id, used for the home's audit trail and rate limit (it is not
// authentication — the mesh token is).

/** Body of the three home-node receivers. */
export const FederationApiKeyRequestSchema = z.object({
  id: z.string().uuid(),
  homeNodeId: z.string().min(1).max(64),
  /** The masked form the requester holds. A mismatch means the key was replaced
   *  since it was picked, and the home refuses rather than serve a new key. */
  expectedMasked: z.string().max(64).optional(),
  // #5127 (security review F5): a node id, so the audit log and report never
  // carry control characters a peer chose.
  requestingNodeId: z.string().min(1).max(64).refine(isUsableNodeIdForSharing),
  /** The requester's session, for the audit trail only. */
  sessionId: z.string().max(128).optional(),
});
export type FederationApiKeyRequest = z.infer<
  typeof FederationApiKeyRequestSchema
>;

/** Body of `POST /federation/api-keys/shared`. */
export const FederationSharedApiKeysRequestSchema = z.object({
  // #5127 (security review F5): a node id, so the audit log and report never
  // carry control characters a peer chose.
  requestingNodeId: z.string().min(1).max(64).refine(isUsableNodeIdForSharing),
});
export type FederationSharedApiKeysRequest = z.infer<
  typeof FederationSharedApiKeysRequestSchema
>;

/** A refusal from a home receiver. Answered as HTTP 200 so the code survives
 *  every proxy hop (the `anthropicLogin.ts` convention). */
export const FederationApiKeyRefusalSchema = z.object({
  ok: z.literal(false),
  code: z.string().min(1).max(64),
  message: z.string().max(400),
});
export type FederationApiKeyRefusal = z.infer<
  typeof FederationApiKeyRefusalSchema
>;

/**
 * #6789: one key of a home's shared list, with its credit fields read leniently.
 * The list parse is all or nothing, and the credit fields are the first ones a
 * home computes and a requester reads, so ONE unreadable credit value
 * (`budgetStatus`, `outOfCredit`, `creditUnavailable`) degrades that key alone:
 * its credit fields are dropped, and a key with a budget or a top-up comes out
 * `creditUnavailable` (the picker reads "No estimate"). Every other field,
 * `id`, `provider` and `maskedKey` included, stays strict. Used by this schema
 * only: `RedactedApiKeySchema` stays strict everywhere else.
 *
 * #6790: the key's `organization` view is read leniently too, and on its own:
 * an unreadable value drops that field alone, the key stays, and its credit is
 * untouched (it never sets {@link CREDIT_UNREADABLE}). It is checked before the
 * credit branch, so an unchecked value can never pass through either branch.
 */
/**
 * #6789 (closer, adjacent): marks a parsed key whose credit this build could
 * not read, so the requester can log it. Non-enumerable, so a spread or a
 * JSON copy (what reaches a client) never carries it.
 */
export const CREDIT_UNREADABLE: unique symbol = Symbol("creditUnreadable");
export function isCreditUnreadable(key: object): boolean {
  return (key as Record<symbol, unknown>)[CREDIT_UNREADABLE] === true;
}

const FederationSharedApiKeySchema = RedactedApiKeySchema.extend({
  budgetStatus: z.unknown().optional(),
  outOfCredit: z.unknown().optional(),
  creditUnavailable: z.unknown().optional(),
  organization: z.unknown().optional(),
}).transform((raw): RedactedApiKey => {
  const {
    budgetStatus,
    outOfCredit,
    creditUnavailable,
    organization,
    ...base
  } = raw;
  const org =
    organization === undefined
      ? undefined
      : RedactedApiKeyOrganizationSchema.safeParse(organization);
  const rest: RedactedApiKey = org?.success
    ? { ...base, organization: org.data }
    : base;
  const status =
    budgetStatus === undefined
      ? undefined
      : ApiKeyBudgetStatusSchema.safeParse(budgetStatus);
  const readable =
    (status === undefined || status.success) &&
    (outOfCredit === undefined || typeof outOfCredit === "boolean") &&
    (creditUnavailable === undefined || typeof creditUnavailable === "boolean");
  if (!readable) {
    const budgeted =
      rest.budget !== undefined || rest.budgetRecurrence !== undefined;
    const degraded = budgeted ? { ...rest, creditUnavailable: true } : rest;
    return Object.defineProperty(degraded, CREDIT_UNREADABLE, { value: true });
  }
  return {
    ...rest,
    ...(status?.success ? { budgetStatus: status.data } : {}),
    ...(typeof outOfCredit === "boolean" ? { outOfCredit } : {}),
    ...(typeof creditUnavailable === "boolean" ? { creditUnavailable } : {}),
  };
});

/** `shared`: the home's shared Anthropic keys, redacted. */
export const FederationSharedApiKeysSchema = z.object({
  ok: z.literal(true),
  homeNodeId: z.string(),
  keys: z.array(FederationSharedApiKeySchema),
  /**
   * #6789: what this home's build reports on each key beyond the redacted view:
   * `"credit"` from #6789 on, and `"organization"` from #6790 on (each key may
   * carry its `organization` view). Absent or without `"credit"` ⇒ the
   * requester treats every budgeted key as `creditUnavailable`. Free strings,
   * so an older requester parses a newer home's list. Read tolerantly:
   * non-string entries are dropped, a non-array reads as absent, and nothing
   * here can fail the list.
   */
  includes: z
    .unknown()
    .optional()
    .transform((value): string[] | undefined =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : undefined
    ),
});
export type FederationSharedApiKeys = z.infer<
  typeof FederationSharedApiKeysSchema
>;

/** `resolve`: one shared key's non-secret identity. */
export const FederationApiKeyResolvedSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
  provider: z.literal("anthropic"),
  label: z.string().optional(),
  maskedKey: z.string(),
  status: ApiKeyStatusSchema,
});
export type FederationApiKeyResolved = z.infer<
  typeof FederationApiKeyResolvedSchema
>;

/** `secret`: the key itself. The field is `apiKey` (not `key`) so the Sentry
 *  scrubber's sensitive-name rule masks it if this body is ever captured. */
export const FederationApiKeySecretSchema = z.object({
  ok: z.literal(true),
  apiKey: z.string().min(1).max(4096),
});
export type FederationApiKeySecret = z.infer<
  typeof FederationApiKeySecretSchema
>;

/**
 * #6978: body of `POST /federation/api-keys/out-of-credit`, a requester's report
 * that a session there was refused by the provider for lack of credit on this
 * home's key. `expectedMasked` is required: a key whose stored secret no longer
 * matches the mask the session picked is refused (a consistency check, not a
 * defence). A replace through the vault writes a new id, so a match by id with
 * another mask means the stored secret was edited outside the vault's writers.
 * The body carries no time: the home stamps with its own clock.
 */
export const FederationApiKeyOutOfCreditRequestSchema =
  FederationApiKeyRequestSchema.extend({
    expectedMasked: z.string().min(1).max(64),
  });
export type FederationApiKeyOutOfCreditRequest = z.infer<
  typeof FederationApiKeyOutOfCreditRequestSchema
>;

/**
 * #6978: the home's answer to an out-of-credit report. `stampedAt` is the
 * vault's stamp after the call (the home's clock); `changed` is true when this
 * report wrote it and false when a recent stamp already stood. Both are
 * optional on the wire, as every new federation field is.
 */
export const FederationApiKeyOutOfCreditSchema = z.object({
  ok: z.literal(true),
  stampedAt: z.string().optional(),
  changed: z.boolean().optional(),
});
export type FederationApiKeyOutOfCredit = z.infer<
  typeof FederationApiKeyOutOfCreditSchema
>;

/** Body of `POST /federation/spawn-api-key`: a spawn bound to a key homed on
 *  another node. `apiKeyId` must be a qualified `<uuid>@<homeNodeId>` ref; a
 *  bare id is refused (a local key spawns locally, never through this path). */
export const FederationApiKeySpawnBodySchema = FederationSpawnBodySchema.extend(
  {
    apiKeyId: z.string().refine(isQualifiedApiKeyRef, {
      message: "apiKeyId must be a qualified <uuid>@<homeNodeId> reference",
    }),
  }
);
export type FederationApiKeySpawnBody = z.infer<
  typeof FederationApiKeySpawnBodySchema
>;

// ─── Spawn status callback (node → hub) ─────────────────────

/** Sent by a remote node back to the originating hub when a background
 *  spawn completes (success or failure). Enables the hub to surface
 *  spawn errors to the client immediately instead of waiting for the
 *  120s pending-spawn timeout. */
export const FederationSpawnStatusSchema = z.object({
  /** Node that attempted the spawn */
  nodeId: z.string().min(1),
  /** Directory the spawn was requested for */
  directory: z.string().min(1),
  /** Client-generated correlation ID (if provided) */
  spawnCorrelationId: z.string().uuid().optional(),
  /** Whether the spawn succeeded */
  success: z.boolean(),
  /** Error message on failure */
  error: z.string().optional(),
  /** Issue #2150 (K-4497-1 §3): the peer's refusal code on failure
   *  (account_unrefreshable / account_token_expired / at_capacity …), so the
   *  caller can show code-specific copy. Optional — an older peer omits it and
   *  an older hub's schema strips it. */
  code: z.string().optional(),
  /** The sessionId of the spawned session (on success) */
  sessionId: z.string().optional(),
  /** #6778 PRC-R9: the owning node's answer for a start that carried settings
   *  or a copy, read by the hub with `SpawnTrackingAnswerSchema` itself, so a
   *  value it cannot read is left out and the status still lands. Absent means
   *  unknown (an older peer, or such a value), never applied. */
  trackingStart: z.unknown().optional(),
});

export type FederationSpawnStatus = z.infer<typeof FederationSpawnStatusSchema>;

// ─── Peer discovery schemas ─────────────────────────────────

/** Sent by a peer when it announces itself to another peer. */
export const PeerAnnouncementSchema = z.object({
  selfId: z.string().min(1),
  selfUrl: z.string().url(),
  selfLabel: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  version: z.string().optional(),
});

export type PeerAnnouncement = z.infer<typeof PeerAnnouncementSchema>;

/** A peer death-certificate (#2531). `evictedAt` is the epoch-ms eviction time.
 *  Propagated in the peer exchange so an explicit eviction (DELETE route /
 *  deprovision) removes a dead node mesh-wide; a newer DIRECT announce from the
 *  peer overrides a stale tombstone (proof of life). */
export const PeerTombstoneSchema = z.object({
  id: z.string().min(1),
  evictedAt: z.number().int(),
});

export type PeerTombstone = z.infer<typeof PeerTombstoneSchema>;

/** Returned by the announce endpoint — the receiving peer's known peer list. */
export const PeerExchangeResponseSchema = z.object({
  peers: z.array(
    z.object({
      id: z.string().min(1),
      url: z.string().url(),
      label: z.string().min(1),
      capabilities: z.array(z.string()).default([]),
      lastSeen: z.number().int(),
    })
  ),
  // Issue #2531: optional death-certificate list. `.default([])` keeps a pre-fix
  // peer's response (no `tombstones` field) valid during the lockstep-deploy
  // window (mixed-version safety, R5) — new nodes read tombstones when present,
  // old nodes simply omit them. Mirrors the `.default([])` on `capabilities`.
  tombstones: z.array(PeerTombstoneSchema).default([]),
});

export type PeerExchangeResponse = z.infer<typeof PeerExchangeResponseSchema>;

/** Returned by GET /api/federation/health. */
export const PeerHealthResponseSchema = z.object({
  selfId: z.string(),
  selfLabel: z.string(),
  version: z.string(),
  role: z.enum(["hub", "node", "peer"]),
  status: z.enum(["ok", "degraded"]),
  knownPeerCount: z.number().int(),
  uptime: z.number(),
});

export type PeerHealthResponse = z.infer<typeof PeerHealthResponseSchema>;

// ─── Node status for hub tracking ────────────────────────────

export type FederationNodeStatus = "online" | "degraded" | "offline";

export type FederationNodeState = {
  config: FederationNodeConfig;
  status: FederationNodeStatus;
  info: FederationNodeInfo | null;
  lastSuccessfulPoll: number | null;
  lastError: string | null;
  consecutiveFailures: number;
};

// ─── Force-poll result diff (#3456) ──────────────────────────
//
// Returned by `NodeRegistry.forcePoll()` (via `POST /api/nodes/poll`): a diff of
// what the forced federation sweep changed. `newlyOnline` = a node that was not
// `online` before the sweep and is `online` after; `stillOffline` = a node still
// `offline` after, with its `lastError` for the toast.

export const FederationPollResultSchema = z.object({
  newlyOnline: z.array(z.object({ id: z.string(), label: z.string() })),
  stillOffline: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      lastError: z.string().nullable(),
    })
  ),
  polledAt: z.number(),
});

export type FederationPollResult = z.infer<typeof FederationPollResultSchema>;
