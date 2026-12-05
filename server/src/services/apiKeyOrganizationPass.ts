// SPDX-License-Identifier: AGPL-3.0-only
import { SupervisedLoop, type JobRegistry } from "@hapi/protocol";
import {
  ApiKeyOrganizationSchema,
  type StoredApiKey,
} from "@hapi/protocol/schemas";
import { readSettings } from "../config/settings";
import type { ErrorLogger } from "../logging/errorLogger";
import { errorClass } from "../web/routes/apiKeys";
import { validateApiKeyById, type FetchLike } from "./apiKeyValidation";

/**
 * The organization pass (issue #6790): once per server start, after listen,
 * validate the Anthropic keys that have no recorded organization, so a key
 * stored before #6790 gains one with no user action. A supervised loop (it
 * shows in System Jobs) that stops itself when the pass is done:
 *
 * - the first probe about 60 s after start, then one about every 10 s;
 * - at most 20 keys, one at a time; an `invalid` key is never probed;
 * - not forced: a key probed in the last 60 s answers from its cache;
 * - every tick is wrapped and never throws, so no tick counts toward "dead";
 * - logs carry vault ids, counts and error classes only, never an
 *   organization or workspace ID.
 *
 * At the end of a pass that tried at least one key it writes ONE summary line,
 * `organization pass: probed N, gained M` (category
 * `api-keys-organization-pass`): N counts the keys whose probe got a 2xx
 * answer, M those of them that now hold an organization. A pass in which every
 * probe failed writes `probed 0, gained 0`. The board-26 PM reads this line
 * after the release to settle premise P3 (directive V9).
 *
 * Named bound: a key whose answers never carry the header is probed again at
 * each start, at most 20 per start.
 */

export const API_KEY_ORGANIZATION_PASS_JOB = "api-keys-organization-pass";

/** The part of the server's ErrorLogger the pass writes to. */
export type OrganizationPassLog = Pick<ErrorLogger, "info" | "warn">;

export interface ApiKeyOrganizationPassOptions {
  settingsFile: string;
  /** Federation node id of the registry row. */
  node: string;
  registry?: JobRegistry;
  fetchImpl?: FetchLike;
  now?: () => number;
  setTimeoutFn?: (
    handler: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
  /** Delay before the first probe. Default 60 s. */
  firstDelayMs?: number;
  /** Delay between probes. Default 10 s. */
  spacingMs?: number;
  /** Most keys one pass probes. Default 20. */
  maxKeys?: number;
  /** The server's ErrorLogger; absent (tests), a console fallback prints the
   *  same `[category] message` text. */
  log?: OrganizationPassLog;
}

const CONSOLE_LOG: OrganizationPassLog = {
  info: (message, options) =>
    console.log(`[${options?.category ?? "general"}]`, message),
  warn: (message, options) =>
    console.warn(`[${options?.category ?? "general"}]`, message),
};

/** True when the entry can be probed for its organization now. */
function isCandidate(entry: unknown): entry is StoredApiKey {
  if (entry === null || typeof entry !== "object") return false;
  const e = entry as Partial<StoredApiKey>;
  return (
    typeof e.id === "string" &&
    e.provider === "anthropic" &&
    typeof e.key === "string" &&
    e.status !== "invalid" &&
    !ApiKeyOrganizationSchema.safeParse(e.organization).success
  );
}

export function createApiKeyOrganizationPass(
  opts: ApiKeyOrganizationPassOptions
): SupervisedLoop {
  const firstDelayMs = opts.firstDelayMs ?? 60_000;
  const spacingMs = opts.spacingMs ?? 10_000;
  const maxKeys = opts.maxKeys ?? 20;
  const log = opts.log ?? CONSOLE_LOG;
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((h: () => void, ms: number): ReturnType<typeof setTimeout> =>
      setTimeout(h, ms));

  /** Keys this pass tried, recorded BEFORE each probe's await. */
  const tried = new Set<string>();
  /** Ticks whose settings read failed; they count against `maxKeys` too, so
   *  an unreadable file can never keep the pass alive. */
  let failedSteps = 0;
  let probed2xx = 0;
  let gained = 0;
  let ticks = 0;
  let finished = false;

  function finish(): void {
    if (finished) return;
    finished = true;
    if (tried.size > 0) {
      log.info(`organization pass: probed ${probed2xx}, gained ${gained}`, {
        category: API_KEY_ORGANIZATION_PASS_JOB,
      });
    }
    // A stop() inside the tick would be overwritten: the loop sets its status
    // to "ok" after the tick returns and writes it to the registry. Stopping
    // from a zero-delay timer leaves the System Jobs row reading "stopped".
    setTimeoutFn(() => loop.stop(), 0);
  }

  async function tick(): Promise<void> {
    if (finished) return;
    ticks += 1;
    try {
      if (tried.size + failedSteps >= maxKeys) {
        finish();
        return;
      }
      const settings = await readSettings(opts.settingsFile);
      if (settings === null) {
        failedSteps += 1;
        log.warn("the organization pass could not read the settings file", {
          category: "api-keys-organization",
          context: { step: "read-settings" },
        });
        return;
      }
      const entries: unknown[] = Array.isArray(settings.apiKeys)
        ? settings.apiKeys
        : [];
      const candidate = entries.find(
        (e): e is StoredApiKey => isCandidate(e) && !tried.has(e.id)
      );
      if (!candidate) {
        finish();
        return;
      }
      const vaultId = candidate.id;
      // Before the await: a tick the watchdog restarts never picks it again.
      tried.add(vaultId);
      try {
        const result = await validateApiKeyById(opts.settingsFile, vaultId, {
          fetchImpl: opts.fetchImpl,
          now: opts.now,
        });
        if (!result.ok) {
          // Said aloud, so a pass whose probes all failed never reads as a
          // clean "probed 0, gained 0" with nothing on record.
          log.warn(
            `API key ${vaultId}: the organization check did not run (${result.reason})`,
            {
              category: "api-keys-organization",
              context: { vaultId, reason: result.reason },
            }
          );
        }
        const status = result.ok ? result.probeHttpStatus : undefined;
        if (
          result.ok &&
          status !== undefined &&
          status >= 200 &&
          status < 300
        ) {
          probed2xx += 1;
          if (
            ApiKeyOrganizationSchema.safeParse(result.entry.organization)
              .success
          ) {
            gained += 1;
          }
        }
      } catch (error) {
        const failure = errorClass(error);
        log.warn(
          `API key ${vaultId}: the organization check failed (${failure})`,
          {
            category: "api-keys-organization",
            context: { vaultId, error: failure },
          }
        );
      }
      if (tried.size + failedSteps >= maxKeys) finish();
    } catch (error) {
      failedSteps += 1;
      const failure = errorClass(error);
      log.warn(`the organization pass skipped a step (${failure})`, {
        category: "api-keys-organization",
        context: { error: failure },
      });
    }
  }

  const loop: SupervisedLoop = new SupervisedLoop({
    name: API_KEY_ORGANIZATION_PASS_JOB,
    node: opts.node,
    // The stall threshold is 3 x 60 s, so one slow probe never reads as a
    // stall that pages the operator.
    intervalMs: firstDelayMs,
    getIntervalMs: () => (ticks === 0 ? firstDelayMs : spacingMs),
    immediate: false,
    registry: opts.registry,
    now: opts.now,
    setTimeoutFn: opts.setTimeoutFn,
    clearTimeoutFn: opts.clearTimeoutFn,
    tick,
  });
  return loop;
}
