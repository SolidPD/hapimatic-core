// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Live Claude model catalog (issue #2456).
 *
 * Fetches Anthropic's Models API (`GET /v1/models`) so the "More models" flyout
 * and the create-page model dropdown always reflect the CURRENT set of models —
 * a new model Anthropic ships appears with no code change. Verified 2026-07-30:
 * the endpoint returns HTTP 200 with a Hapimatic subscription OAuth token (no
 * API key needed) and carries `id`, `display_name`, `max_input_tokens`, and a
 * `capabilities.effort` per-level support tree.
 *
 * Resilience (Fallback Preservation Rule): a fresh cache is served first; on a
 * live-fetch failure it degrades to the last-good cache, then to the static
 * {@link FALLBACK_CLAUDE_MODELS} — the picker is never empty. A short failure
 * cooldown keeps a downed API from being hit on every page load.
 *
 * Security: the resolved OAuth token is NEVER logged. Failures log the HTTP
 * status / error message only, never the token (mirrors accountTokenInjection).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  EFFORT_LEVELS,
  FALLBACK_CLAUDE_MODELS,
  findCatalogModel,
  HOST_CHAIN_SHARED_REASON,
  resolveModelEffortLevels,
  splitModelPin,
  type ClaudeModelInfo,
  type ClaudeModelsResponse,
  type EffortLevel,
} from "@hapi/protocol";
import type { ModelEffortLevelsResolver } from "../sync/syncEngine";
import type { AccountService } from "./accountService";
import {
  isTenantVm,
  providerUsageReadAllowed,
} from "@hapi/protocol/tenantMode";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import type { ErrorLogger } from "../logging/errorLogger";
import { recordHoldsNodeLogin } from "./isolatedCredentialsSync";
import { getServerInstanceKind } from "./serverInstanceKind";

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=100";
const CACHE_TTL_MS = 10 * 60 * 1000; // serve a live catalog for 10 minutes
const FAIL_COOLDOWN_MS = 60 * 1000; // after a failure, wait 60s before retrying live
const FETCH_TIMEOUT_MS = 8000;
/**
 * Issue #6070: the longest a fresh spawn waits on a catalog fetch that is already
 * in flight before it falls back to the static catalog (see
 * {@link ClaudeModelCatalogService.modelsForSpawn}).
 */
export const SPAWN_CATALOG_WAIT_MS = 3000;
/** Issue #7428: how long the start of a model the list lacks waits for a fetch. */
const NEW_MODEL_WAIT_MS = 3000;
/** One live fetch per model id in this time, for the ids starts ask about. */
const NEW_MODEL_FETCH_MIN_MS = 60 * 1000;
const NEW_MODEL_MEMORY = 200;
/** One live fetch in this time for the keep-alives, whatever they ask about. */
const WINDOW_FETCH_MIN_MS = 10 * 60 * 1000;

interface CacheEntry {
  at: number;
  models: ClaudeModelInfo[];
}

/** Where the catalog reads credential files, and whose they are. */
export interface CatalogCredentialPaths {
  /** #4349: defaults to `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs` (test seam). */
  accountConfigsDir?: string;
  /**
   * #7030: the layout this instance's sessions read, as the usage and account health readers
   * take it. Asked on a test instance only.
   */
  accountConfigsShared?: () => boolean;
  /** #7030: this server's kind; defaults to the boot's reading (test seam). */
  instanceKind?: () => InstanceKind;
}

export class ClaudeModelCatalogService {
  private cache: CacheEntry | null = null;
  private cooldownUntil = 0;
  private inflight: Promise<ClaudeModelInfo[]> | null = null;
  /** A failed fetch was logged and none has succeeded since (#7428, F11). */
  private outageLogged = false;
  /** Model id -> when a start last caused a fetch for it, oldest first. */
  private readonly asked = new Map<string, number>();
  private windowFetchAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly accountService: AccountService,
    private readonly errorLogger?: ErrorLogger | null,
    // Injectable for tests; defaults to the global fetch.
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly paths: CatalogCredentialPaths = {}
  ) {}

  /**
   * Resolve the model catalog. Never throws — always returns a usable list,
   * tagged with where it came from (`live` | `cache` | `fallback`).
   */
  async getModels(): Promise<ClaudeModelsResponse> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < CACHE_TTL_MS) {
      return { models: this.cache.models, source: "cache" };
    }
    // Recently failed: don't hammer Anthropic — serve stale cache or fallback.
    if (now < this.cooldownUntil) {
      return this.cache
        ? { models: this.cache.models, source: "cache" }
        : { models: FALLBACK_CLAUDE_MODELS, source: "fallback" };
    }
    try {
      return { models: await this.fetchLive(), source: "live" };
    } catch {
      return this.inMemory();
    }
  }

  /**
   * The catalog for the start of one model (issue #7428, F6): on a model's first
   * day the list in memory can be older than the model. When that list lacks
   * `id`, waits up to `maxWaitMs` for one live fetch, at most one a minute per
   * id, and shares one already in flight; a fresh cache or a failure pause does
   * not stop it. Never throws; answers what is in memory then.
   */
  async modelsFor(
    id: string,
    maxWaitMs = NEW_MODEL_WAIT_MS
  ): Promise<ClaudeModelsResponse> {
    if (!this.cacheHolds(id) && (this.inflight || this.mayFetchFor(id))) {
      await settledWithin(this.fetchLive(), maxWaitMs);
    }
    return this.peekModels();
  }

  /**
   * The list in memory for the window a keep-alive shows (issue #7428, D-4).
   * Every open session reads it every few seconds, so it never waits, and it
   * starts a fetch only for a model the list lacks, at most one in ten minutes
   * ({@link peekModels} would poll whenever the list is old).
   */
  modelsForWindow(id: string): ClaudeModelsResponse {
    const list = this.inMemory();
    const now = Date.now();
    if (
      !holdsModel(list.models, id) &&
      now - this.windowFetchAt >= WINDOW_FETCH_MIN_MS
    ) {
      this.windowFetchAt = now;
      this.fetchLive().catch(() => undefined);
    }
    return list;
  }

  private inMemory(): ClaudeModelsResponse {
    return this.cache
      ? { models: this.cache.models, source: "cache" }
      : { models: FALLBACK_CLAUDE_MODELS, source: "fallback" };
  }

  private cacheHolds(id: string): boolean {
    return this.cache !== null && holdsModel(this.cache.models, id);
  }

  private mayFetchFor(id: string): boolean {
    const now = Date.now();
    const last = this.asked.get(id);
    if (last !== undefined && now - last < NEW_MODEL_FETCH_MIN_MS) return false;
    this.asked.delete(id);
    if (this.asked.size >= NEW_MODEL_MEMORY) {
      const [oldest] = this.asked.keys();
      this.asked.delete(oldest);
    }
    this.asked.set(id, now);
    return true;
  }

  /**
   * The spawn path's model-effort resolver (issue #6028), wired into
   * `SyncEngine.setModelEffortLevelsResolver` by `buildWebApp.ts`. Issue #6166:
   * a resume asks with `wait: false` and reads {@link peekModels}, so it never
   * waits; any other call reads {@link modelsForSpawn}, which waits only in the
   * boot window (#6070).
   */
  effortLevelsResolver(): ModelEffortLevelsResolver {
    return async (pin, resolveOpts) => {
      const { models, source } =
        resolveOpts?.wait === false
          ? this.peekModels()
          : await this.modelsForSpawn();
      return resolveModelEffortLevels(models, source, pin);
    };
  }

  /**
   * The catalog without waiting on Anthropic (issue #6028), used by
   * {@link modelsForSpawn}, which waits only in the narrow case it documents.
   * Serves the cached catalog of any age, else {@link FALLBACK_CLAUDE_MODELS}. When the
   * cache is missing or past `CACHE_TTL_MS` and no failure cooldown is active,
   * it starts a background {@link getModels} so a later read serves the refreshed cache.
   */
  peekModels(): ClaudeModelsResponse {
    const now = Date.now();
    const stale = !this.cache || now - this.cache.at >= CACHE_TTL_MS;
    if (stale && now >= this.cooldownUntil) void this.getModels();
    return this.inMemory();
  }

  /**
   * The catalog for a fresh spawn or a model switch's re-fit (issue #6070). Like
   * {@link peekModels}, except in the boot window: on a catalog that has never
   * been cached and has never failed a fetch, with the first fetch in flight (the
   * boot warm, a New Session page load's `GET /api/claude/models`, or an earlier
   * `peekModels` refresh), it waits up to `maxWaitMs` for that fetch, so the first
   * spawn after a boot fits its effort from the live catalog the New Session label
   * reads rather than the static fallback. It never waits on a fetch it starts
   * itself, and once a fetch has failed it never waits again, so a node whose
   * fetch keeps failing never stalls a spawn (`peekModels` still starts the
   * background retry after each cooldown). This revises #6028's "a spawn never
   * waits" only for that boot window.
   */
  async modelsForSpawn(
    maxWaitMs = SPAWN_CATALOG_WAIT_MS
  ): Promise<ClaudeModelsResponse> {
    const inflight = this.inflight;
    // cooldownUntil is set on a failed fetch and never reset (a success sets the
    // cache instead), so a non-zero value means "has failed with nothing cached".
    if (this.cache || !inflight || this.cooldownUntil !== 0) {
      return this.peekModels();
    }
    await settledWithin(inflight, maxWaitMs);
    return this.peekModels();
  }

  /**
   * One live fetch, shared by everyone who asks while it runs (many tabs opening
   * the create page at once). Its result is cached; a failure starts the pause
   * and is logged once per outage.
   */
  private fetchLive(): Promise<ClaudeModelInfo[]> {
    this.inflight ??= this.doFetch()
      .then(
        models => {
          this.cache = { at: Date.now(), models };
          this.outageLogged = false;
          return models;
        },
        (err: unknown) => {
          this.cooldownUntil = Date.now() + FAIL_COOLDOWN_MS;
          if (!this.outageLogged) {
            this.outageLogged = true;
            this.errorLogger?.warn(
              `Claude model catalog live fetch failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
              { category: "claude-models" }
            );
          }
          throw err;
        }
      )
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async doFetch(): Promise<ClaudeModelInfo[]> {
    const tokens = this.resolveTokens();
    if (tokens.length === 0) {
      throw new Error("no OAuth token available to call /v1/models");
    }
    // Try each candidate token until one authenticates. Any single stored token
    // can be stale (a worktree instance without a running TokenRefreshService, an
    // expired snapshot); the host token is the fresh safety net. The catalog is
    // account-independent, so any 200 is correct. Bounded by the token count.
    let lastStatus = 0;
    for (const token of tokens) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await this.fetchImpl(ANTHROPIC_MODELS_URL, {
          headers: {
            Authorization: `Bearer ${token}`,
            "anthropic-version": "2023-06-01",
            // OAuth (subscription) tokens require this beta header on most
            // endpoints; harmless on the rest. See the claude-api skill.
            "anthropic-beta": "oauth-2025-04-20",
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) {
        return normalizeModels(await res.json());
      }
      lastStatus = res.status;
      // Non-2xx (typically 401 from a stale token) → try the next candidate.
    }
    throw new Error(
      `/v1/models: all ${tokens.length} token(s) failed (last HTTP ${lastStatus})`
    );
  }

  /**
   * All candidate subscription OAuth tokens, in preference order (deduped): the
   * node's active account, then every stored account (kept fresh by the daemon's
   * TokenRefreshService). doFetch tries each until one authenticates, so a single
   * stale token never forces a fallback; with none, the static catalog is served.
   * #6800: the `~/.claude` login is never read, and a record quarantined
   * `host-chain-shared` (its token is that login's chain) is skipped. #7030: so is, on a
   * test instance, a record that holds the node's own login. Never logs a token value.
   */
  private resolveTokens(): string[] {
    const tokens: string[] = [];
    const add = (token: string | null | undefined): void => {
      if (token && !tokens.includes(token)) tokens.push(token);
    };
    // #4349 (ruling D10): on a TENANT VM the catalog read uses only the credential the binary keeps
    // in each account's own dir — never the account store — and HAPI_TENANT_USAGE_READ=0 turns it
    // off (the static fallback catalog is served instead). #6800 overrides D10's "and the host
    // login's own file": R5 forbids reading ~/.claude/.credentials.json as an account credential,
    // so that read is gone here too.
    if (isTenantVm()) {
      if (!providerUsageReadAllowed(process.env, true)) return tokens;
      for (const account of this.accountService.list()) {
        if ((account.provider ?? "anthropic") !== "anthropic") continue;
        add(readIsolatedToken(this.paths, account.accountUuid));
      }
      return tokens;
    }
    const instanceKind = (this.paths.instanceKind ?? getServerInstanceKind)();
    const folders = {
      accountConfigsDir: this.paths.accountConfigsDir,
      accountConfigsShared:
        instanceKind === "test"
          ? this.paths.accountConfigsShared?.()
          : undefined,
      instanceKind,
    };
    const usable = (uuid: string): string | undefined => {
      const rec = this.accountService.getRaw(uuid);
      if (
        rec?.unrefreshable === true &&
        rec.unrefreshableReason === HOST_CHAIN_SHARED_REASON
      ) {
        return undefined;
      }
      if (rec && recordHoldsNodeLogin(rec, folders)) return undefined;
      return rec?.accessToken;
    };
    const activeUuid = this.accountService.getActiveAccount()?.accountUuid;
    if (activeUuid) add(usable(activeUuid));
    for (const account of this.accountService.list()) {
      // #3808 (R7): only Anthropic accounts carry an accessToken usable against
      // api.anthropic.com/v1/models. getRaw() is Anthropic-only (a provider record
      // returns null), so this skip is defence in depth + avoids a wasted read.
      // (absent provider ⇒ anthropic)
      if ((account.provider ?? "anthropic") !== "anthropic") continue;
      add(usable(account.accountUuid));
    }
    return tokens;
  }
}

/** Resolves when `work` has settled or `ms` have passed, whichever is first. */
async function settledWithin(
  work: Promise<unknown>,
  ms: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.then(
      () => undefined,
      () => undefined
    ),
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** Whether a list has a model, by its exact, dated or undated id. */
function holdsModel(models: ClaudeModelInfo[], id: string): boolean {
  const pin = splitModelPin(id);
  return pin !== undefined && findCatalogModel(models, pin.id) !== undefined;
}

/** Normalize Anthropic's `/v1/models` payload into the shared shape. */
export function normalizeModels(body: unknown): ClaudeModelInfo[] {
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new Error("unexpected /v1/models response shape (no data array)");
  }
  const out: ClaudeModelInfo[] = [];
  for (const entry of data) {
    const model = entry as {
      id?: unknown;
      display_name?: unknown;
      max_input_tokens?: unknown;
      capabilities?: {
        effort?: { supported?: boolean } & Record<
          string,
          { supported?: boolean } | boolean | undefined
        >;
      };
    };
    if (typeof model.id !== "string") continue;
    const displayName =
      typeof model.display_name === "string" ? model.display_name : model.id;
    const effortCap = model.capabilities?.effort;
    const effortLevels: EffortLevel[] = [];
    if (effortCap?.supported) {
      for (const level of EFFORT_LEVELS) {
        const levelCap = effortCap[level];
        if (
          typeof levelCap === "object" &&
          levelCap !== null &&
          levelCap.supported
        ) {
          effortLevels.push(level);
        }
      }
    }
    out.push({
      id: model.id,
      displayName,
      effortLevels,
      ...(typeof model.max_input_tokens === "number"
        ? { maxInputTokens: model.max_input_tokens }
        : {}),
    });
  }
  if (out.length === 0) {
    throw new Error("no Claude models parsed from /v1/models");
  }
  return out;
}

/**
 * #4349 (D10): an account's OAuth token from its own isolated dir — the file the unmodified binary
 * writes and rotates (`<account-configs>/<uuid>/.credentials.json`), or null. Read-only, VM-local.
 */
function readIsolatedToken(
  paths: CatalogCredentialPaths,
  accountUuid: string
): string | null {
  const base =
    paths.accountConfigsDir ??
    join(
      process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"),
      "hapimatic",
      "account-configs"
    );
  return readOauthToken(join(base, accountUuid, ".credentials.json"));
}

/** The `claudeAiOauth.accessToken` of a credentials file, or null. Never logs it. */
function readOauthToken(path: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as {
      claudeAiOauth?: { accessToken?: unknown };
    };
    const token = raw.claudeAiOauth?.accessToken;
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}
