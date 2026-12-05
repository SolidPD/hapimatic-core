// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { defineCapability } from "@hapi/protocol";
import { cataloged } from "../../capabilities/cataloged";
import type { WebAppEnv } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import {
  readSettings,
  SettingsUnreadableError,
  updateSettings,
  type Settings,
} from "../../config/settings";
import {
  AddApiKeyRequestSchema,
  maskApiKey,
  PatchApiKeyRequestSchema,
  type RedactedApiKey,
  type StoredApiKey,
} from "@hapi/protocol/schemas";
import {
  isUsableNodeIdForSharing,
  normalizeAccountMonogram,
  type AccountMonogram,
  type FederationConfig,
  type GoogleStoredAccount,
} from "@hapi/protocol";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import type { SharedApiKeyService } from "../../services/sharedApiKeyService";
import {
  probeProvider,
  toLastValidation,
  validateApiKeyById,
  type FetchLike,
  type ProbeResult,
} from "../../services/apiKeyValidation";
import {
  carryIntoReplacement,
  redactOrganization,
  withOrganizationReport,
} from "../../services/apiKeyOrganization";
import type { AccountService } from "../../services/accountService";
import {
  computeApiKeyBudget,
  lastTopUpAtOrBefore,
  resolveTimeZone,
} from "../../services/apiKeyBudget";
import { uuidV5 } from "../../services/providerAccountImport";
import type { NicknameStore } from "../../accounts/nicknameStore";
import type { MonogramStore } from "../../accounts/monogramStore";
import type { ErrorLogger, ErrorLogOptions } from "../../logging/errorLogger";
import { DEGRADED_LOG_REPEAT_MS } from "./federation/degradedLog";

/**
 * API Keys routes (issue #1955, epic #1954 — the secrets-vault management UI).
 *
 * The data layer for the admin "API Keys" page. Stores node-local provider keys
 * in settings.json's `apiKeys[]` field (written 0600 by writeSettings). Mirrors
 * the `preferences.ts` route-factory pattern.
 *
 * SECURITY (PM-locked, issue #1955):
 * - The raw secret (`key`) crosses the wire EXACTLY ONCE (client → server, on POST).
 * - Every response is a RedactedApiKey — built field-by-field, structurally
 *   incapable of carrying `key` (the RedactedAccount / #1446 discipline). No code
 *   path returns or renders a stored key in plaintext after entry (R5).
 * - The agent never sees these keys: they live only in the 0600 settings file and
 *   are read node-side at spawn; #1734's SECRET_ENV_VARS strip + egress broker keep
 *   them out of the agent environment.
 *
 * Multi-key (#4463 D-2 A): a provider may hold several entries. The default POST
 * (Settings → Keys, the chat registration card) upserts ONE entry in place; an
 * append add (`mode: "append"`, anthropic/openai) and every gemini/google add
 * (each mints its own Google account, R3) add a new entry. An identical key for
 * the same provider is refused (409 `duplicate_key`) where a new entry is added.
 *
 * Validate-then-store (#4463 D-1 A): with `validate: true` the key is probed
 * first and stored only when the provider accepts it — a rejected or unverifiable
 * key stores nothing. Every write goes through `updateSettings` (X5).
 *
 * A Gemini mint whose account write and vault rollback both fail answers 500
 * `mint_rollback_failed` and is logged with the vault id (#5429): the entry is
 * left stored, so the user has to remove it before adding the key again. A
 * mint whose rollback works, and a name or monogram that cannot be copied to
 * the key's Google account, are logged as warnings (#5646). Every line names the
 * vault id, the error class (two for the double fault) and, for a mirror, which
 * sidecar failed; no line carries the key or an error message.
 *
 * SEAM (#1733): a `provider:"openrouter"` add/remove is written through to the flat
 * `openRouterApiKey` setting so the already-merged Codex/OpenRouter gateway consumer
 * works end-to-end with no daemon change (R9/KD-3).
 */

/**
 * The masking rule lives in `@hapi/protocol` (#4568) so the daemon's spawn-time
 * stamp and the launcher's per-launch re-check of an API-key session use the SAME
 * function as this redaction. Re-exported for the existing importers.
 */
export { maskApiKey };

/**
 * Map a StoredApiKey to its redacted view. Explicit field-by-field construction
 * (NEVER a spread) is the structural guarantee the secret cannot leak — adding a
 * secret-bearing field to StoredApiKey cannot accidentally surface it here.
 */
export function toRedactedApiKey(entry: StoredApiKey): RedactedApiKey {
  // #6790: the organization view, re-checked and built field by field.
  const org = redactOrganization(entry);
  return {
    id: entry.id,
    provider: entry.provider,
    label: entry.label,
    maskedKey: maskApiKey(entry.key),
    createdAt: entry.createdAt,
    // B3 (#1956): per-key validation status — derived, non-secret state. Defaults
    // to "none" until the first validate. Surfaced here so the API Keys page AND
    // the SEAM-2 selector (#1947 A3) read it off the standard list response.
    status: entry.status ?? "none",
    lastValidatedAt: entry.lastValidatedAt,
    // #4463 R4: non-secret identity + probe detail, field-by-field. The
    // lastValidation copy is rebuilt from its three numbers — never a provider
    // response text.
    ...(entry.accountUuid ? { accountUuid: entry.accountUuid } : {}),
    ...(entry.monogram ? { monogram: entry.monogram } : {}),
    ...(entry.lastValidation
      ? { lastValidation: toLastValidation(entry.lastValidation) }
      : {}),
    // B4 (#1957): reusable service descriptor — derived, NON-SECRET provider
    // config + provenance. Added field-by-field (NEVER a spread) so the
    // structural no-leak guarantee holds: the secret cannot ride this path.
    ...(entry.descriptor ? { descriptor: entry.descriptor } : {}),
    // #5127: whether other federation nodes may use the key. Always set, so the
    // Settings switch reads an explicit value; only `true` in the vault shares.
    shareAcrossNodes: entry.shareAcrossNodes === true,
    // API key budgets: the operator's budget and monthly top-up — non-secret
    // settings, copied field-by-field. The read-time credit is added on top by
    // `createApiKeyViewer` (#6789), which every list and answer that carries a
    // key to a client goes through.
    ...(entry.budget
      ? {
          budget: {
            amountUsd: entry.budget.amountUsd,
            setAt: entry.budget.setAt,
          },
        }
      : {}),
    ...(entry.budgetRecurrence
      ? {
          budgetRecurrence: {
            amountUsd: entry.budgetRecurrence.amountUsd,
            dayOfMonth: entry.budgetRecurrence.dayOfMonth,
            mode: entry.budgetRecurrence.mode,
            ...(entry.budgetRecurrence.timeZone
              ? { timeZone: entry.budgetRecurrence.timeZone }
              : {}),
          },
        }
      : {}),
    ...(org ? { organization: org } : {}),
  };
}

/** How long a probe result stands before a list read re-checks the key in the
 *  background, so a key revoked at the provider stops showing "Valid". */
export const STALE_VALIDATION_MS = 6 * 60 * 60 * 1000;

/** Dollars metered on one vault key for work started in [fromMs, toMs). */
export type ApiKeySpendLookup = (
  apiKeyId: string,
  fromMs: number,
  toMs: number
) => number;

/** #6789 (Task 6, rung 2): the earliest start any key of ONE list may ask
 *  spend for, so the source can build one reader for the whole list. */
export type ApiKeySpendWindow = { sinceMs: number };

/** This node's spend reader. Called with a window ⇒ one reader for one list
 *  (built and dropped with it); with none ⇒ a reader for one key. */
export type ApiKeySpendSource = (
  window?: ApiKeySpendWindow
) => ApiKeySpendLookup | null;

/** #6789: how long one list may spend on credit work before its remaining
 *  budgeted keys answer `creditUnavailable`. Well inside the requester's 3 s
 *  (`NOTIFICATION_PROXY_TIMEOUT_MS`), past which a home reads as offline. */
export const SHARED_LIST_CREDIT_DEADLINE_MS = 1000;

export type ApiKeyViewerOptions = {
  /** This node's metered spend per key; absent ⇒ no estimate, and a budgeted
   *  key says so (`creditUnavailable`). A list view takes it ONCE, with the
   *  list's window; a single key's view takes it with no window. */
  getApiKeySpend?: ApiKeySpendSource;
  /** Wall clock for the budget arithmetic. Default `Date.now`. */
  now?: () => number;
  /** ONE monotonic clock for the deadline and every elapsed time. Default
   *  `() => performance.now()`. */
  clock?: () => number;
  /** One non-secret warn line. Default: `console.warn`. */
  warn?: (
    message: string,
    options: { category: string; context: Record<string, unknown> }
  ) => void;
};

export type ApiKeyViewOptions = {
  /** On `viewer.clock`'s scale. Once reached, no further spend lookup starts
   *  for this key. */
  creditDeadlineAtMs?: number;
  /** Called once for each key the deadline left without a reading (the caller
   *  counts them). */
  onCreditDeadline?: () => void;
};

export type ApiKeyViewer = {
  /** "The key as a user sees it": the redacted view plus its read-time credit.
   *  Every response that carries a key to a client goes through this;
   *  `toRedactedApiKey` stays the one redaction point under it. The credit part
   *  never throws. */
  userView: (entry: StoredApiKey, opts?: ApiKeyViewOptions) => RedactedApiKey;
  /** The user view without `descriptor` (it stays on this node), for the
   *  federation shared list. */
  peerView: (entry: StoredApiKey, opts?: ApiKeyViewOptions) => RedactedApiKey;
  /** Every key of one list, as `userView` builds each, from ONE spend reader
   *  taken for the list's earliest window (Task 6, rung 2). */
  listView: (
    entries: readonly StoredApiKey[],
    opts?: ApiKeyViewOptions
  ) => RedactedApiKey[];
  /** `listView` without `descriptor`, for the federation shared list. */
  peerListView: (
    entries: readonly StoredApiKey[],
    opts?: ApiKeyViewOptions
  ) => RedactedApiKey[];
  /** The injected monotonic clock, so a caller computes its deadline and its
   *  elapsed time on the same scale. */
  clock: () => number;
};

/** #6789: a list whose credit work took longer than this is logged, deadline
 *  reached or not (the event-loop signal, directive §11). */
export const SLOW_CREDIT_WORK_MS = 250;

/** One list's credit work, reported once per request. */
export type CreditWorkReport = {
  /** Keys the deadline left without a reading. */
  skipped: number;
  /** The list's credit work, on the viewer's clock. */
  elapsedMs: number;
};

/**
 * #6789: the one warn line for a list whose credit work hit the deadline or ran
 * slow (category `api-keys-budget`, shared with the per-key line under the
 * ErrorLogger's per-category rate limit). Throttled the way `createDegradedLog`
 * throttles: logged when it first appears, again when its reason changes, and
 * otherwise at most once per {@link DEGRADED_LOG_REPEAT_MS}; a line the logger
 * dropped (`false`) counts as unlogged, so the next request tries again.
 */
export function createCreditWorkLog(
  log: (
    message: string,
    options: { category: string; context: Record<string, unknown> }
  ) => boolean | void,
  wallNow: () => number = Date.now
): (list: string, report: CreditWorkReport) => void {
  const last = new Map<string, { reason: string; at: number }>();
  return (list, { skipped, elapsedMs }) => {
    const deadline = skipped > 0;
    if (!deadline && elapsedMs <= SLOW_CREDIT_WORK_MS) return;
    const reason = deadline ? "deadline" : "slow";
    const t = wallNow();
    const prev = last.get(list);
    if (
      prev &&
      prev.reason === reason &&
      t - prev.at < DEGRADED_LOG_REPEAT_MS
    ) {
      return;
    }
    const ms = Math.round(elapsedMs);
    const message = deadline
      ? `API keys (${list}): ${skipped} key(s) got no credit reading; the credit work passed its ${SHARED_LIST_CREDIT_DEADLINE_MS} ms deadline (${ms} ms)`
      : `API keys (${list}): the credit work took ${ms} ms`;
    let recorded: boolean | void;
    try {
      recorded = log(message, {
        category: "api-keys-budget",
        context: { list, skipped, elapsedMs: ms },
      });
    } catch {
      return;
    }
    if (recorded === false) return;
    last.set(list, { reason, at: t });
  };
}

/** Thrown by the deadline-guarded spend lookup; never leaves the viewer. */
class CreditDeadlineError extends Error {
  constructor() {
    super("credit deadline reached");
    this.name = "CreditDeadlineError";
  }
}

/**
 * #6789: the one function that builds a key as a user sees it (the redacted
 * view plus its credit). Every case without an estimate — no spend reader, a
 * spend read that throws, the deadline, an unreadable budget date — returns
 * through ONE "no reading" path, so a standing "Out of credit" survives each of
 * them alike and a budgeted key always says `creditUnavailable`, never reads
 * as a key with no budget.
 *
 * The deadline is checked before EVERY spend lookup, not only between keys:
 * one key makes one lookup per top-up since its budget was set (up to 241), so
 * a list's credit work is bounded by the deadline plus one lookup.
 */
export function createApiKeyViewer(
  opts: ApiKeyViewerOptions = {}
): ApiKeyViewer {
  const now = opts.now ?? Date.now;
  const clock = opts.clock ?? (() => performance.now());
  const warn =
    opts.warn ??
    ((message: string, o: { category: string }) =>
      console.warn(`[${o.category}]`, message));

  function warnUnreadable(entry: StoredApiKey, error: unknown): void {
    const failure = errorClass(error);
    try {
      warn(`API key ${entry.id}: its spend could not be read (${failure})`, {
        category: "api-keys-budget",
        context: { vaultId: entry.id, error: failure },
      });
    } catch {
      // A logger that throws must not fail the list it reports on.
    }
  }

  /** The view when no estimate exists. `outOfCredit` stands when the stamp
   *  stands on the checks that need no spend (no later budget edit, no top-up
   *  after it): a zero spend is assumed, and only its `outOfCredit` is taken,
   *  never its `status` (that would print the whole budget as left). */
  function noReading(
    entry: StoredApiKey,
    redacted: RedactedApiKey,
    nowMs: number
  ): RedactedApiKey {
    const flag =
      entry.budget !== undefined || entry.budgetRecurrence !== undefined
        ? { creditUnavailable: true as const }
        : {};
    if (!entry.outOfCreditAt) return { ...redacted, ...flag };
    try {
      const { outOfCredit } = computeApiKeyBudget({
        budget: entry.budget,
        recurrence: entry.budgetRecurrence,
        outOfCreditAt: entry.outOfCreditAt,
        nowMs,
        spend: () => 0,
      });
      return {
        ...redacted,
        ...flag,
        ...(outOfCredit ? { outOfCredit: true } : {}),
      };
    } catch (error) {
      // A recurrence the route's unparsed read let through (no `dayOfMonth`).
      warnUnreadable(entry, error);
      return { ...redacted, ...flag };
    }
  }

  /** A reader taken at most once, on first need: `undefined` until then. */
  type Reader = () =>
    | { lookup: ApiKeySpendLookup | null }
    | { lookup: null; error: unknown };
  function readerOnce(window?: ApiKeySpendWindow): Reader {
    let taken:
      | { lookup: ApiKeySpendLookup | null }
      | { lookup: null; error: unknown }
      | undefined;
    return () => {
      if (taken) return taken;
      try {
        taken = { lookup: opts.getApiKeySpend?.(window) ?? null };
      } catch (error) {
        taken = { lookup: null, error };
      }
      return taken;
    };
  }

  const needsReading = (entry: StoredApiKey): boolean =>
    Boolean(entry.budget || entry.budgetRecurrence || entry.outOfCreditAt);

  /** The earliest start the budget walk can ask spend for: the budget's
   *  `setAt` (capped at now), else the latest top-up, and the stamp. Null when
   *  none is readable (a reader then reloads on its first earlier window). */
  function readingStart(entry: StoredApiKey, nowMs: number): number | null {
    const starts: number[] = [];
    const setAt = entry.budget ? Date.parse(entry.budget.setAt) : Number.NaN;
    if (Number.isFinite(setAt)) {
      starts.push(Math.min(setAt, nowMs));
    } else if (entry.budgetRecurrence) {
      try {
        starts.push(lastTopUpAtOrBefore(entry.budgetRecurrence, nowMs));
      } catch {
        // An unparsed recurrence; the view itself answers creditUnavailable.
      }
    }
    const outAt = entry.outOfCreditAt
      ? Date.parse(entry.outOfCreditAt)
      : Number.NaN;
    if (Number.isFinite(outAt)) starts.push(outAt);
    const earliest = Math.min(...starts);
    return Number.isFinite(earliest) ? earliest : null;
  }

  function userView(
    entry: StoredApiKey,
    viewOpts: ApiKeyViewOptions = {}
  ): RedactedApiKey {
    return viewWith(entry, viewOpts, readerOnce());
  }

  function listView(
    entries: readonly StoredApiKey[],
    viewOpts: ApiKeyViewOptions = {}
  ): RedactedApiKey[] {
    const nowMs = now();
    let since = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      if (!needsReading(entry)) continue;
      const start = readingStart(entry, nowMs);
      if (start !== null && start < since) since = start;
    }
    const reader = readerOnce(
      Number.isFinite(since) ? { sinceMs: since } : undefined
    );
    return entries.map(entry => viewWith(entry, viewOpts, reader));
  }

  function viewWith(
    entry: StoredApiKey,
    viewOpts: ApiKeyViewOptions,
    reader: Reader
  ): RedactedApiKey {
    const redacted = toRedactedApiKey(entry);
    if (!needsReading(entry)) return redacted;
    const nowMs = now();
    const taken = reader();
    if ("error" in taken) {
      warnUnreadable(entry, taken.error);
      return noReading(entry, redacted, nowMs);
    }
    const lookup = taken.lookup;
    if (!lookup) return noReading(entry, redacted, nowMs);
    const read = lookup;
    const deadline = viewOpts.creditDeadlineAtMs;
    if (deadline !== undefined && clock() >= deadline) {
      viewOpts.onCreditDeadline?.();
      return noReading(entry, redacted, nowMs);
    }
    const spend =
      deadline === undefined
        ? (fromMs: number, toMs: number) => read(entry.id, fromMs, toMs)
        : (fromMs: number, toMs: number) => {
            if (clock() >= deadline) throw new CreditDeadlineError();
            return read(entry.id, fromMs, toMs);
          };
    try {
      const { status, outOfCredit } = computeApiKeyBudget({
        budget: entry.budget,
        recurrence: entry.budgetRecurrence,
        outOfCreditAt: entry.outOfCreditAt,
        nowMs,
        spend,
      });
      const budgeted =
        entry.budget !== undefined || entry.budgetRecurrence !== undefined;
      return {
        ...redacted,
        ...(status ? { budgetStatus: status } : {}),
        // A budget whose `setAt` cannot be read gives no status.
        ...(!status && budgeted ? { creditUnavailable: true } : {}),
        ...(outOfCredit ? { outOfCredit: true } : {}),
      };
    } catch (error) {
      if (error instanceof CreditDeadlineError) {
        // A partly computed status is discarded.
        viewOpts.onCreditDeadline?.();
      } else {
        warnUnreadable(entry, error);
      }
      return noReading(entry, redacted, nowMs);
    }
  }

  /** `descriptor` stays on this node: a passthrough object with free-text
   *  notes, which the picker does not need. */
  const withoutDescriptor = (view: RedactedApiKey): RedactedApiKey => {
    const { descriptor: _descriptor, ...rest } = view;
    return rest;
  };

  return {
    userView,
    peerView: (entry, viewOpts) => withoutDescriptor(userView(entry, viewOpts)),
    listView,
    peerListView: (entries, viewOpts) =>
      listView(entries, viewOpts).map(withoutDescriptor),
    clock,
  };
}

/**
 * Issue #4823: read ONE vault entry by id, redacted. The mid-session payment-method
 * switch validates its key target with this BEFORE killing the session (the
 * daemon's own check runs only at respawn, after the kill). Returns the redacted
 * view only — the field-by-field `toRedactedApiKey` mapping above stays the single
 * no-leak boundary. Fails closed: an unreadable settings file reads as "no such
 * key" (`null`), never as an exception the caller could mistake for success.
 */
export async function readRedactedApiKeyById(
  settingsFile: string,
  id: string
): Promise<RedactedApiKey | null> {
  const settings = await readSettings(settingsFile);
  const entry = settings?.apiKeys?.find(k => k.id === id);
  return entry ? toRedactedApiKey(entry) : null;
}

const UNREADABLE_BODY = {
  error: "Settings file is unreadable; refusing to overwrite",
} as const;

/** gemini and google are one API (#4463 R2): one duplicate scope, one mint. */
function isGoogleProvider(provider: string): boolean {
  return provider === "gemini" || provider === "google";
}

function sameProviderFamily(a: string, b: string): boolean {
  return a === b || (isGoogleProvider(a) && isGoogleProvider(b));
}

/** The providers D-2 A keeps single-key: an append add is refused for them. */
const SINGLE_KEY_PROVIDERS = new Set(["openrouter", "custom"]);

/**
 * Does `entries` already hold `key` for `provider` where a new entry would be
 * added (#4463 R2)? Comparison is on trimmed strings, and gemini/google are one
 * provider. `ownAccountUuid` excludes a bound gemini/google add's own bucket: a
 * re-save of the same key onto the same account replaces it, it is no duplicate.
 */
function findDuplicate(
  entries: StoredApiKey[],
  provider: string,
  key: string,
  ownAccountUuid: string | undefined
): boolean {
  const wanted = key.trim();
  return entries.some(
    e =>
      sameProviderFamily(e.provider, provider) &&
      e.key.trim() === wanted &&
      !(ownAccountUuid !== undefined && e.accountUuid === ownAccountUuid)
  );
}

/** A non-secret label for an error (#5429). In order: its errno-style `code`
 *  when that matches the pattern (ENOSPC, EACCES …); else, for an Error, its
 *  `name` when that matches ("Error" otherwise, and for a subclass that sets
 *  no name); else `typeof error`; "unknown" when reading either property
 *  throws. Never the message text, which can quote paths or file content, so
 *  an error carrying free text in `code` or `name` still yields a fixed label. */
export function errorClass(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) {
      return code;
    }
    if (error instanceof Error) {
      return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
        ? error.name
        : "Error";
    }
    return typeof error;
  } catch {
    // A throwing `code` or `name` getter must not escape the catch it labels.
    return "unknown";
  }
}

/** The flat `openRouterApiKey` mirrors the first remaining openrouter entry
 *  (R9/KD-3); with none left it is removed. */
function withOpenRouterFlat(settings: Settings): Settings {
  const first = (settings.apiKeys ?? []).find(e => e.provider === "openrouter");
  return {
    ...settings,
    openRouterApiKey: first ? first.key : undefined,
  } as Settings;
}

export interface ApiKeysRoutesOptions {
  /** #4463 R3/R7: mints a Gemini key's Google account on add, removes it on delete. */
  getAccountService?: () => AccountService | null;
  /** #4463 R6: a Gemini key's name and monogram mirror onto its Google account. */
  getNicknameStore?: () => NicknameStore | null;
  getMonogramStore?: () => MonogramStore | null;
  /** #5429/#5646: mint faults and failed sidecar mirrors are logged here
   *  (console fallback). */
  errorLogger?: ErrorLogger | null;
  /** Test seam: the provider probe's fetch. */
  fetchImpl?: FetchLike;
  /** #5127: this node's federation config, for whether a key can be shared. */
  getFederationConfig?: () => FederationConfig | null;
  /** #5127: true on a hosted customer VM (defaults to `isTenantVm`). */
  isTenantVm?: () => boolean;
  /** #5127: the picker's cross-node key list (`GET /api-keys/available`). */
  getSharedApiKeyService?: () => SharedApiKeyService | null;
  /** API key budgets: the spend this node metered on a key (the turn ledger).
   *  Absent ⇒ answers carry the budget settings and `creditUnavailable` on a
   *  budgeted key. */
  getApiKeySpend?: ApiKeySpendSource;
  /** Test seam: the clock for budget estimates and stale-probe checks. */
  now?: () => number;
  /** Re-probe a key in the background when a list read finds its last probe
   *  older than {@link STALE_VALIDATION_MS}. Off unless the server wires it, so
   *  a route test never reaches a provider. */
  revalidateStaleKeys?: boolean;
}

export function createApiKeysRoutes(
  settingsFile: string,
  opts: ApiKeysRoutesOptions = {}
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const mutateLimiter = createRateLimiter({ name: "api-keys-mutate" });
  // B3 (#1956): the validate probe hits an external provider endpoint — rate-limit
  // it (defense-in-depth; the per-key TTL cache is the primary anti-hammering control).
  const validateLimiter = createRateLimiter({ name: "api-keys-validate" });
  // #5127: the picker reads every node's shared keys on each Create-page open.
  const availableLimiter = createRateLimiter({ name: "api-keys-available" });

  /** #5127: why this node cannot share a key, or null when it can. */
  function shareUnavailableReason(): string | null {
    if ((opts.isTenantVm ?? (() => isTenantVm()))()) {
      return "A hosted VM does not share API keys with other nodes";
    }
    const cfg = opts.getFederationConfig?.();
    if (!cfg?.enabled) {
      return "Federation is off on this node, so its keys cannot be shared";
    }
    if (!isUsableNodeIdForSharing(cfg.nodeId)) {
      return "This node has no federation node id its keys can be shared under";
    }
    return null;
  }

  /** One non-secret api-keys log line (#5429, #5646): the ErrorLogger when
   *  wired, else the console with the same `[category] message` text. The
   *  console prints only the message, so every id goes in the message. */
  function logFault(
    severity: "error" | "warn",
    message: string,
    options: ErrorLogOptions & { category: string }
  ): void {
    if (opts.errorLogger) {
      opts.errorLogger[severity](message, options);
    } else if (severity === "error") {
      console.error(`[${options.category}]`, message);
    } else {
      console.warn(`[${options.category}]`, message);
    }
  }

  const now = opts.now ?? Date.now;

  /** #6789: the key as a user sees it (the redacted view plus its read-time
   *  credit). A spend read that throws is logged and the key answers
   *  `creditUnavailable` (keeping a standing "Out of credit"); the list still
   *  answers. Lists use `viewer.listView` (one spend reader per list); one
   *  key's answer uses `withCredit`, which takes one argument only, so it can
   *  never receive an array index as the view's options. */
  const viewer = createApiKeyViewer({
    getApiKeySpend: opts.getApiKeySpend,
    now,
    warn: (message, o) => logFault("warn", message, o),
  });
  const withCredit = (entry: StoredApiKey): RedactedApiKey =>
    viewer.userView(entry);

  /** Keys being re-probed in the background (one probe per key at a time). */
  const revalidating = new Set<string>();

  /** Re-probe a key whose last result is older than {@link STALE_VALIDATION_MS}
   *  (or that was never probed), off the request path; the next list read shows
   *  the new status. A rejected key is left alone — a 401 does not heal. */
  function revalidateIfStale(entry: StoredApiKey): void {
    if (!opts.revalidateStaleKeys) return;
    if (entry.status === "invalid" || revalidating.has(entry.id)) return;
    const last = entry.lastValidatedAt
      ? Date.parse(entry.lastValidatedAt)
      : NaN;
    if (Number.isFinite(last) && now() - last < STALE_VALIDATION_MS) return;
    revalidating.add(entry.id);
    // `force`: staleness is decided here, so the probe's own 60 s cache must
    // not answer it a second time.
    void validateApiKeyById(settingsFile, entry.id, {
      fetchImpl: opts.fetchImpl,
      force: true,
    })
      .catch(error => {
        const failure = errorClass(error);
        logFault(
          "warn",
          `API key ${entry.id}: the background re-check failed (${failure})`,
          {
            category: "api-keys-revalidate",
            context: { vaultId: entry.id, error: failure },
          }
        );
      })
      .finally(() => revalidating.delete(entry.id));
  }

  /** Mirror a Gemini key's name and/or monogram onto its Google account's
   *  sidecar stores (#4463 R6). Best-effort: the vault entry is the record. A
   *  failed write leaves the account showing its old identity until the next
   *  edit retries it; it is logged, and the other write is still tried
   *  (#5646 F3). */
  function syncAccountIdentity(
    vaultId: string,
    accountUuid: string,
    change: { label?: string; monogram?: AccountMonogram }
  ): void {
    const mirror = (
      sidecar: "nickname" | "monogram",
      write: () => void
    ): void => {
      try {
        write();
      } catch (error) {
        const what = sidecar === "nickname" ? "name" : "monogram";
        const failure = errorClass(error);
        logFault(
          "warn",
          `Gemini key ${vaultId}: its ${what} could not be copied to its Google account (${failure})`,
          {
            category: "api-keys-mirror",
            context: { vaultId, sidecar, error: failure },
          }
        );
      }
    };
    if (change.label !== undefined) {
      const label = change.label;
      mirror("nickname", () =>
        opts.getNicknameStore?.()?.set(accountUuid, label)
      );
    }
    if (change.monogram !== undefined) {
      const monogram = change.monogram;
      mirror("monogram", () =>
        opts.getMonogramStore?.()?.set(accountUuid, monogram)
      );
    }
  }

  // GET /api-keys — list stored keys, redacted (masked). Never returns `key`.
  app.get(
    "/api-keys",
    cataloged(
      defineCapability({
        id: "accounts.list-api-keys",
        domain: "accounts",
        surface: "rest",
        description:
          "List stored provider API keys with the secret masked (never the raw key), including each key's validation status and descriptor.",
        whenToUse: "When the user opens the API Keys settings page.",
        invocation: { kind: "rest", method: "GET", path: "/api/api-keys" },
        auth: "jwt",
        // #3837 R12 (never-readonly class): reveals which providers have keys
        // configured — a generic auto-invoke would enumerate the user's key
        // config, so it must not be `readonly` (KD-1). [ER 2026-09-19: D17]
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    async c => {
      const settings = await readSettings(settingsFile);
      const entries = settings?.apiKeys ?? [];
      for (const entry of entries) revalidateIfStale(entry);
      return c.json(viewer.listView(entries));
    }
  );

  // GET /api-keys/available — the keys the Create-page picker may bind for a
  // spawn target, from every node of the federation (#5127). Redacted; each
  // entry carries the exact `apiKeyId` the spawn must send (`bindingRef`).
  app.get(
    "/api-keys/available",
    cataloged(
      defineCapability({
        id: "accounts.list-available-api-keys",
        domain: "accounts",
        surface: "rest",
        description:
          "List the Anthropic keys a spawn on a given node may use: this node's keys and every federation node's shared keys, redacted, each with the reference the spawn must send and each key's credit.",
        whenToUse:
          "When the Create page offers API keys for a local or remote target.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/api-keys/available",
        },
        auth: "jwt",
        // #3837 R12 (never-readonly class): reveals which providers and nodes
        // hold keys, so it is not generically invocable.
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    availableLimiter,
    async c => {
      const service = opts.getSharedApiKeyService?.();
      if (!service) {
        return c.json({ error: "Shared API keys are unavailable" }, 503);
      }
      const target = c.req.query("targetNodeId")?.trim() || null;
      return c.json(await service.listAvailable(target));
    }
  );

  // POST /api-keys — add a provider key: upsert by default, append on request,
  // validate-then-store when `validate` is set (#4463).
  app.post(
    "/api-keys",
    cataloged(
      defineCapability({
        id: "accounts.add-api-key",
        domain: "accounts",
        surface: "rest",
        description:
          "Add a provider API key (replace in place, or append on request), optionally validated first; the raw secret is accepted once and never returned.",
        whenToUse: "When the user saves a provider API key.",
        invocation: { kind: "rest", method: "POST", path: "/api/api-keys" },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    mutateLimiter,
    async c => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const parsed = AddApiKeyRequestSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid API key request", details: parsed.error.issues },
          400
        );
      }
      const { provider, accountUuid, label, key, descriptor } = parsed.data;
      const mode = parsed.data.mode ?? "upsert";
      // #5127: only an Anthropic key can be shared with the other nodes (only
      // Claude Code binds a key by id). Absent ⇒ not shared, even when this
      // upsert replaces a shared entry (the replacement is a new entry).
      const share = parsed.data.shareAcrossNodes === true;
      if (share && provider !== "anthropic") {
        return c.json(
          {
            error: "Only Anthropic keys can be made available to all nodes",
            code: "share_unsupported",
          },
          400
        );
      }
      // Refused on add exactly as on edit (security review F6, code review
      // F8): a hosted VM, federation off, or no usable node id — so no flag
      // waits there to go live later.
      if (share) {
        const unavailable = shareUnavailableReason();
        if (unavailable) {
          return c.json({ error: unavailable, code: "share_unavailable" }, 400);
        }
      }
      if (mode === "append" && SINGLE_KEY_PROVIDERS.has(provider)) {
        return c.json(
          {
            error: `${provider} keeps one key per node; append is not supported`,
            code: "append_unsupported",
          },
          400
        );
      }
      let monogram: AccountMonogram | undefined;
      if (parsed.data.monogram !== undefined) {
        const normalized = normalizeAccountMonogram(parsed.data.monogram);
        if (!normalized.ok) return c.json({ error: normalized.error }, 400);
        if (Object.keys(normalized.value).length > 0) {
          monogram = normalized.value;
        }
      }

      const google = isGoogleProvider(provider);
      // R2: a duplicate is refused wherever the add creates a new entry.
      const checkDuplicate = mode === "append" || google;
      // R3: a gemini/google add without a binding mints its own Google account.
      const mint = google && !accountUuid;
      const accountService = mint ? opts.getAccountService?.() : null;
      if (mint && !accountService) {
        return c.json({ error: "Account service unavailable" }, 503);
      }

      const settings = await readSettings(settingsFile);
      // Refuse to write over an unparseable settings file — clobbering it would
      // lose existing secrets. readSettings returns null ONLY on a parse error
      // (a missing file returns {}).
      if (settings === null) return c.json(UNREADABLE_BODY, 500);
      const duplicateBody = {
        error: "This key is already stored for this provider",
        code: "duplicate_key",
      } as const;
      // An append always adds a new entry, so it never excludes its own
      // account's entries from the duplicate scan — only a bound upsert that
      // REPLACES its own entry may (#4463 review F1).
      const dupOwnUuid = mode === "append" ? undefined : accountUuid;
      if (
        checkDuplicate &&
        findDuplicate(settings.apiKeys ?? [], provider, key, dupOwnUuid)
      ) {
        return c.json(duplicateBody, 409);
      }

      // D-1 A: probe first; only a `valid` key is stored. Neither refusal writes.
      // #6790: `probed` keeps the probe's organization report for the write.
      let probed: ProbeResult | null = null;
      if (parsed.data.validate) {
        const probe = await probeProvider(provider, key, {
          fetchImpl: opts.fetchImpl,
        });
        const upstream =
          probe.httpStatus !== undefined
            ? { upstreamStatus: probe.httpStatus }
            : {};
        if (probe.outcome === "invalid") {
          return c.json(
            {
              error: "The provider rejected this key",
              code: "key_rejected",
              ...upstream,
            },
            422
          );
        }
        if (probe.outcome !== "valid") {
          return c.json(
            {
              error: "The key could not be verified, so it was not stored",
              code: "key_unverified",
              ...upstream,
            },
            424
          );
        }
        probed = probe;
      }
      // #6790: one clock for every time this add writes.
      const nowIso = new Date(now()).toISOString();
      const validated: Pick<
        StoredApiKey,
        "status" | "lastValidatedAt" | "lastValidation"
      > = probed
        ? {
            status: "valid",
            lastValidatedAt: nowIso,
            lastValidation: toLastValidation(probed),
          }
        : {};

      const id = randomUUID();
      const boundUuid = mint ? uuidV5(`google:${id}`) : accountUuid;
      const entry: StoredApiKey = {
        id,
        provider,
        // #3808: bind the key to an account when the request carries one, so N
        // per-account Gemini keys coexist under one provider. #4463 R3: a
        // gemini/google add without one is bound to its freshly minted account.
        ...(boundUuid ? { accountUuid: boundUuid } : {}),
        ...(label ? { label } : {}),
        key,
        createdAt: nowIso,
        // B4 (#1957): persist the conversational-registration descriptor when the
        // (secure entry card's) request carries one. Non-secret provider config.
        ...(descriptor ? { descriptor } : {}),
        ...(monogram ? { monogram } : {}),
        ...validated,
        ...(share ? { shareAcrossNodes: true } : {}),
      };

      // #6790 R7: `stored` is the entry as written (after the carry and the
      // organization merge), and is what the 201 answers.
      const outcome: { duplicate: boolean; stored: StoredApiKey | null } = {
        duplicate: false,
        stored: null,
      };
      const place = (base: StoredApiKey): StoredApiKey =>
        (outcome.stored = probed
          ? withOrganizationReport(base, probed, nowIso)
          : base);
      try {
        await updateSettings(settingsFile, fresh => {
          const existing = fresh.apiKeys ?? [];
          if (
            checkDuplicate &&
            findDuplicate(existing, provider, key, dupOwnUuid)
          ) {
            outcome.duplicate = true;
            return fresh;
          }
          let apiKeys: StoredApiKey[];
          if (mode === "append" || mint) {
            apiKeys = [...existing, place(entry)];
          } else {
            // Upsert by (provider, accountUuid ?? null) (#3808): replace EXACTLY
            // ONE match in place — the one already holding this key, else the
            // first in stored order (the key OpenCode uses) — and leave every
            // other entry untouched (#4463 R8). The replacement is a NEW entry
            // with a new id: #4568 binds sessions to a vault id, so an id is
            // never reused for a different key string (T38).
            const matches = existing
              .map((e, i) => ({ e, i }))
              .filter(
                ({ e }) =>
                  // gemini and google are one provider here too, matching the
                  // duplicate rule (#4463 review F2).
                  sameProviderFamily(e.provider, provider) &&
                  (e.accountUuid ?? null) === (accountUuid ?? null)
              );
            const target =
              matches.find(({ e }) => e.key.trim() === key.trim()) ??
              matches[0];
            // #6790 R6: the replaced entry's organization state is carried.
            const written = place(
              target ? carryIntoReplacement(target.e, entry, nowIso) : entry
            );
            apiKeys = target
              ? existing.map((e, i) => (i === target.i ? written : e))
              : [...existing, written];
          }
          const next: Settings = { ...fresh, apiKeys };
          // OpenRouter write-through (R9/KD-3).
          return provider === "openrouter" ? withOpenRouterFlat(next) : next;
        });
      } catch (error) {
        if (error instanceof SettingsUnreadableError) {
          return c.json(UNREADABLE_BODY, 500);
        }
        throw error;
      }
      if (outcome.duplicate) return c.json(duplicateBody, 409);
      // Never answer the pre-write object (#6790 R7).
      const stored = outcome.stored;
      if (!stored) return c.json({ error: "Failed to store the key" }, 500);

      if (mint && accountService && boundUuid) {
        // The record is exactly the importer's shape (providerAccountImport.ts):
        // GoogleStoredAccountSchema rejects any other, and a rejected record is
        // invisible to accountService.list(). vaultKeyRef.provider is "gemini"
        // even for a `google` vault entry.
        const record: GoogleStoredAccount = {
          schema_version: 1,
          provider: "google",
          accountUuid: boundUuid,
          label: label ?? "Gemini",
          vaultKeyRef: { provider: "gemini", accountUuid: boundUuid },
          capturedAt: Date.now(),
          lastUsedAt: 0,
        };
        try {
          accountService.add(record);
        } catch (addError) {
          const addClass = errorClass(addError);
          // Undo the vault write so neither half survives alone.
          try {
            await updateSettings(settingsFile, fresh => ({
              ...fresh,
              apiKeys: (fresh.apiKeys ?? []).filter(e => e.id !== id),
            }));
          } catch (rollbackError) {
            // #5429 S1: both halves failed (e.g. a full disk). The vault entry
            // is left bound to an account that was never written, so a retry of
            // the same key answers 409 duplicate_key until the user removes it.
            // Log the vault id only — never the key, an error message or a
            // stack. The id goes in the message text: ErrorLogger prints only
            // `[category] message` to the console, never its context.
            const rollbackClass = errorClass(rollbackError);
            logFault(
              "error",
              `Gemini key ${id}: its account could not be created and the vault rollback failed, so the vault entry is orphaned (add: ${addClass}, rollback: ${rollbackClass})`,
              {
                category: "api-keys",
                requestPath: c.req.path,
                requestMethod: c.req.method,
                statusCode: 500,
                context: {
                  vaultId: id,
                  addError: addClass,
                  rollbackError: rollbackClass,
                },
              }
            );
            return c.json(
              {
                error:
                  "The key was saved but its account could not be created, and the save could not be undone. Remove the key, then add it again",
                code: "mint_rollback_failed",
              },
              500
            );
          }
          // #5646 F2: the rollback worked, so no entry is left, but say why the
          // account write failed: the client's report carries only the answer.
          // Its own category, so a burst of these never rate-drops the double
          // fault's `api-keys` line.
          logFault(
            "warn",
            `Gemini key ${id}: its account could not be created, so the vault entry was rolled back (add: ${addClass})`,
            {
              category: "api-keys-mint",
              requestPath: c.req.path,
              requestMethod: c.req.method,
              statusCode: 500,
              context: { vaultId: id, addError: addClass },
            }
          );
          return c.json({ error: "Failed to create the key's account" }, 500);
        }
        if (monogram) syncAccountIdentity(id, boundUuid, { monogram });
      }
      return c.json(withCredit(stored), 201);
    }
  );

  // PATCH /api-keys/:id — set a key's name and monogram (#4463 R6), sharing (#5127),
  // budget and monthly top-up in one write.
  app.patch(
    "/api-keys/:id",
    cataloged(
      defineCapability({
        id: "accounts.update-api-key",
        domain: "accounts",
        surface: "rest",
        description:
          "Set a stored provider key's name, monogram, sharing, budget and monthly top-up in one write; a Gemini key's Google account shows the same identity.",
        whenToUse: "When the user renames a saved key or edits its monogram.",
        invocation: {
          kind: "rest",
          method: "PATCH",
          path: "/api/api-keys/:id",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    mutateLimiter,
    async c => {
      const id = c.req.param("id");
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const parsed = PatchApiKeyRequestSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid API key update", details: parsed.error.issues },
          400
        );
      }
      let monogram: AccountMonogram | undefined;
      if (parsed.data.monogram !== undefined) {
        const normalized = normalizeAccountMonogram(parsed.data.monogram);
        if (!normalized.ok) return c.json({ error: normalized.error }, 400);
        monogram = normalized.value;
      }
      const label =
        parsed.data.label !== undefined ? parsed.data.label.trim() : undefined;
      // #5127: turning sharing ON needs a node that can share under its own
      // federation id; turning it OFF always works.
      const share = parsed.data.shareAcrossNodes;
      if (share === true) {
        const unavailable = shareUnavailableReason();
        if (unavailable) {
          return c.json({ error: unavailable, code: "share_unavailable" }, 400);
        }
      }
      // API key budgets: the server stamps when the amount was true.
      const budget = parsed.data.budget;
      const recurrence = parsed.data.budgetRecurrence;
      if (
        recurrence?.timeZone !== undefined &&
        resolveTimeZone(recurrence.timeZone) !== recurrence.timeZone
      ) {
        return c.json(
          { error: "Unknown time zone", code: "invalid_time_zone" },
          400
        );
      }
      const stampedAt = new Date(now()).toISOString();

      const applied: {
        entry: StoredApiKey | null;
        refused: "share_unsupported" | null;
      } = { entry: null, refused: null };
      try {
        await updateSettings(settingsFile, fresh => {
          const entries = fresh.apiKeys ?? [];
          const idx = entries.findIndex(e => e.id === id);
          if (idx === -1) return fresh;
          const next: StoredApiKey = { ...entries[idx]! };
          if (label !== undefined) {
            if (label) next.label = label;
            else delete next.label;
          }
          if (monogram !== undefined) {
            if (Object.keys(monogram).length > 0) next.monogram = monogram;
            else delete next.monogram;
          }
          if (share === true && next.provider !== "anthropic") {
            applied.refused = "share_unsupported";
            return fresh;
          }
          if (share === true) next.shareAcrossNodes = true;
          else if (share === false) delete next.shareAcrossNodes;
          if (budget === null) delete next.budget;
          else if (budget !== undefined) {
            next.budget = { amountUsd: budget.amountUsd, setAt: stampedAt };
            // A balance the operator just entered supersedes the provider's
            // earlier "credit balance is too low".
            delete next.outOfCreditAt;
          }
          if (recurrence === null) delete next.budgetRecurrence;
          else if (recurrence !== undefined) {
            next.budgetRecurrence = { ...recurrence };
          }
          applied.entry = next;
          return {
            ...fresh,
            apiKeys: entries.map((e, i) => (i === idx ? next : e)),
          };
        });
      } catch (error) {
        if (error instanceof SettingsUnreadableError) {
          return c.json(UNREADABLE_BODY, 500);
        }
        throw error;
      }
      if (applied.refused === "share_unsupported") {
        return c.json(
          {
            error: "Only Anthropic keys can be made available to all nodes",
            code: "share_unsupported",
          },
          400
        );
      }
      const updated = applied.entry;
      if (!updated) return c.json({ error: "API key not found" }, 404);
      if (updated.accountUuid && isGoogleProvider(updated.provider)) {
        syncAccountIdentity(updated.id, updated.accountUuid, {
          label,
          monogram,
        });
      }
      return c.json(withCredit(updated));
    }
  );

  // DELETE /api-keys/:id — remove a stored key by id. A Gemini key's Google
  // mirror record goes with it (#4463 R7, epic #4460 O-2 A).
  app.delete(
    "/api-keys/:id",
    cataloged(
      defineCapability({
        id: "accounts.delete-api-key",
        domain: "accounts",
        surface: "rest",
        description: "Remove a stored provider API key by id.",
        whenToUse: "When the user deletes a saved provider key.",
        invocation: {
          kind: "rest",
          method: "DELETE",
          path: "/api/api-keys/:id",
        },
        auth: "jwt",
        riskTier: "destructive",
        availability: { scope: "user" },
      })
    ),
    mutateLimiter,
    async c => {
      const id = c.req.param("id");
      const settings = await readSettings(settingsFile);
      if (settings === null) return c.json(UNREADABLE_BODY, 500);
      const removed = (settings.apiKeys ?? []).find(e => e.id === id);
      if (!removed) {
        return c.json({ error: "API key not found" }, 404);
      }

      // Record first, vault entry second: a failure in between leaves the key
      // listed, and a second Remove Key finishes the job. The record is removed
      // ONLY when it is this key's own Google mirror — POST accepts any string as
      // accountUuid, and a key bound to some other account leaves that account.
      // A record already gone (or tombstoned by #3982) is success.
      // #4463 review F2: an account another stored key still references is KEPT
      // (only this key is removed), and the response says so in the
      // X-Hapi-Account-Kept header — the list body's contract is unchanged.
      let accountKept: string | null = null;
      if (removed.accountUuid && isGoogleProvider(removed.provider)) {
        const accountService = opts.getAccountService?.();
        const raw = accountService?.getRawAny(removed.accountUuid);
        const isMirror =
          raw !== null &&
          raw !== undefined &&
          (raw as { provider?: string }).provider === "google" &&
          (raw as GoogleStoredAccount).vaultKeyRef?.accountUuid ===
            removed.accountUuid;
        const stillReferenced = (settings.apiKeys ?? []).some(
          e => e.id !== id && e.accountUuid === removed.accountUuid
        );
        if (stillReferenced) {
          accountKept = removed.accountUuid;
        } else if (accountService && isMirror) {
          const result = accountService.delete(removed.accountUuid, {
            allowLastOfProvider: true,
          });
          if (!result.ok && result.code !== "not_found") {
            return c.json(
              {
                error: "Failed to remove the key's account",
                code: result.code,
              },
              500
            );
          }
        }
      }

      let remaining: StoredApiKey[] = [];
      try {
        const written = await updateSettings(settingsFile, fresh => {
          const existing = fresh.apiKeys ?? [];
          if (!existing.some(e => e.id === id)) return fresh;
          const next: Settings = {
            ...fresh,
            apiKeys: existing.filter(e => e.id !== id),
          };
          // OpenRouter write-through: the flat field follows any remaining
          // openrouter entry rather than being cleared outright (#4463 R7).
          return removed.provider === "openrouter"
            ? withOpenRouterFlat(next)
            : next;
        });
        remaining = written.apiKeys ?? [];
      } catch (error) {
        if (error instanceof SettingsUnreadableError) {
          return c.json(UNREADABLE_BODY, 500);
        }
        throw error;
      }
      if (accountKept) c.header("X-Hapi-Account-Kept", accountKept);
      return c.json(viewer.listView(remaining));
    }
  );

  // POST /api-keys/:id/validate — probe the stored key and update its status
  // (B3 #1956). Resolves the plaintext key node-side, probes the provider via the
  // per-provider adapter, and returns the redacted view with the updated status.
  // The secret never crosses the wire — the service hands back the StoredApiKey
  // in-process and toRedactedApiKey is the single redaction chokepoint (R8).
  // #4463 R5: `?force=1` bypasses the TTL cache (a re-Test from the UI).
  app.post(
    "/api-keys/:id/validate",
    cataloged(
      defineCapability({
        id: "accounts.validate-api-key",
        domain: "accounts",
        surface: "rest",
        description:
          "Probe a stored provider key against its provider and update its validation status; the secret never leaves the node.",
        whenToUse: "When the user validates a saved provider key.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/api-keys/:id/validate",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    validateLimiter,
    async c => {
      const id = c.req.param("id");
      const force = c.req.query("force");
      const result = await validateApiKeyById(settingsFile, id, {
        fetchImpl: opts.fetchImpl,
        force: force === "1" || force === "true",
      });
      if (!result.ok) {
        if (result.reason === "unreadable") {
          return c.json(UNREADABLE_BODY, 500);
        }
        return c.json({ error: "API key not found" }, 404);
      }
      return c.json(withCredit(result.entry));
    }
  );

  return app;
}
