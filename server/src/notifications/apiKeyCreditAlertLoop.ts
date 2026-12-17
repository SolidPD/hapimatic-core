// SPDX-License-Identifier: AGPL-3.0-only
import {
  type JobRegistry,
  SupervisedLoop,
  type SupervisedLoopOptions,
  WORKTREE_PORT_MAX,
  WORKTREE_PORT_MIN,
} from "@hapi/protocol";
import { StoredApiKeySchema, type StoredApiKey } from "@hapi/protocol/schemas";
import { readSettings } from "../config/settings";
import type { Store } from "../store";
import { DEV_WEBAPP_PORT } from "../web/instanceManifest";
import {
  createApiKeyViewer,
  type ApiKeySpendSource,
  type ApiKeyViewerOptions,
} from "../web/routes/apiKeys";
import {
  ApiKeyCreditAlertService,
  type ApiKeyCreditAlertDeps,
  type ApiKeyCreditAlertInput,
} from "../services/apiKeyCreditAlertService";
import { createApiKeySpendSource } from "../services/apiKeySpendSource";

/** How often the producer checks this node's vault keys (#6978, DN4 = A). */
export const API_KEY_CREDIT_ALERT_INTERVAL_MS = 5 * 60_000;

const SWITCH_ON = new Set(["1", "true", "yes", "on"]);
const SWITCH_OFF = new Set(["0", "false", "no", "off"]);

export type ApiKeyCreditAlertSwitch = {
  enabled: boolean;
  reason: "env-on" | "env-off" | "default" | "worktree-default" | "dev-default";
  /** A value that was neither on nor off and was ignored. */
  ignored?: string;
};

/**
 * Issue #6978 (R10): whether this instance runs the low-credit producer.
 * `HAPI_API_KEY_CREDIT_ALERT_ENABLED` = `1` (or true/yes/on) or `0` (or
 * false/no/off) wins; unset means on, except on the worktree port range and on
 * the dev port, where it is off. One instance per node runs it, so a key's
 * owner gets one notice per level per period. Named limit N11: the vault is per
 * instance, so a key stored only on the dev or a worktree instance gets no
 * notice there unless the switch is set on. Modelled on
 * `resolveSignInEndingAlertSwitch` (`signInDeadlineAlertLoop.ts`).
 */
export function resolveApiKeyCreditAlertSwitch(
  env: Record<string, string | undefined> = process.env,
  opts: { listenPort?: number } = {}
): ApiKeyCreditAlertSwitch {
  const raw = env.HAPI_API_KEY_CREDIT_ALERT_ENABLED;
  const value = raw?.trim().toLowerCase() ?? "";
  if (SWITCH_ON.has(value)) return { enabled: true, reason: "env-on" };
  if (SWITCH_OFF.has(value)) return { enabled: false, reason: "env-off" };
  const ignored = value !== "" ? { ignored: raw } : {};
  const port = opts.listenPort;
  if (
    port !== undefined &&
    port >= WORKTREE_PORT_MIN &&
    port <= WORKTREE_PORT_MAX
  ) {
    return { enabled: false, reason: "worktree-default", ...ignored };
  }
  if (port === DEV_WEBAPP_PORT) {
    return { enabled: false, reason: "dev-default", ...ignored };
  }
  return { enabled: true, reason: "default", ...ignored };
}

/** The one boot line: on or off, and why. */
export function describeApiKeyCreditAlertSwitch(
  s: ApiKeyCreditAlertSwitch
): string {
  const why: Record<ApiKeyCreditAlertSwitch["reason"], string> = {
    "env-on": "HAPI_API_KEY_CREDIT_ALERT_ENABLED is on",
    "env-off": "HAPI_API_KEY_CREDIT_ALERT_ENABLED is off",
    default: "default for this instance",
    "worktree-default": "off by default on a worktree instance",
    "dev-default": "off by default on the dev instance",
  };
  const ignored =
    s.ignored !== undefined
      ? `; ignored HAPI_API_KEY_CREDIT_ALERT_ENABLED=${JSON.stringify(s.ignored)} (use 1 or 0)`
      : "";
  return `[api-key-credit-alert] notifications ${s.enabled ? "on" : "off"} (${why[s.reason]}${ignored})`;
}

/** What one check needs: the service, the vault reader and this node. */
export type ApiKeyCreditAlertCheckOptions = {
  service: Pick<ApiKeyCreditAlertService, "checkAndNotify">;
  /** Reads this node's vault keys afresh, with their credit estimate. Throws
   *  when a spend read failed, so no notice goes out on a partial reading (R9). */
  readKeys: () => Promise<ApiKeyCreditAlertInput[]>;
  identity: { nodeId: string; nodeLabel: string };
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * One check: read the vault, then check every key. A read error is logged and
 * thrown on, as `runSignInDeadlineAlertTick` does, so the loop's job status
 * shows it (three in a row mark the job `dead` in System Jobs) instead of
 * staying `ok` while no key is checked.
 */
export async function runApiKeyCreditAlertCheck(
  opts: ApiKeyCreditAlertCheckOptions
): Promise<void> {
  const log = opts.log ?? console.log;
  let keys: ApiKeyCreditAlertInput[];
  try {
    keys = await opts.readKeys();
  } catch (err) {
    log(
      `[api-key-credit-alert] key read failed; skipping this check: ${err instanceof Error ? err.message : String(err)}`
    );
    throw err;
  }
  await opts.service.checkAndNotify(
    keys,
    opts.identity.nodeId,
    opts.identity.nodeLabel,
    (opts.now ?? Date.now)()
  );
}

/**
 * Issue #6978 (R12): the ONE serializer that both the timer's tick and the
 * stamp kick go through. At most one check runs at a time. A request while a
 * check runs sets `again`, so exactly one trailing check follows it and reads
 * the vault afresh, however many requests arrived; nothing is dropped. Every
 * request made during a run resolves (or rejects with the run's FIRST error)
 * when the run, trailing checks included, ends. A failed check does not end
 * the run while a request is pending.
 *
 * Why not `SupervisedLoop.triggerNow()`: it is not serialized against a
 * running tick, and before R14 an overlapping trigger left a second timer
 * chain. Nothing here ever calls it.
 */
export function createApiKeyCreditAlertSerializer(check: () => Promise<void>): {
  request: () => Promise<void>;
} {
  let inFlight: Promise<void> | null = null;
  let again = false;

  const drain = async (): Promise<void> => {
    let failed = false;
    let firstError: unknown;
    for (;;) {
      again = false;
      try {
        await check();
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
      }
      // Read `again` and clear `inFlight` in the same synchronous step, so a
      // request can never land between "no more requests" and "idle".
      if (!again) {
        inFlight = null;
        break;
      }
    }
    if (failed) throw firstError;
  };

  return {
    request: () => {
      if (inFlight) {
        again = true;
        return inFlight;
      }
      const run = drain();
      inFlight = run;
      // `drain` clears `inFlight` itself when it ends after an await. A check
      // that throws synchronously ends it before the line above runs, so the
      // run also clears its own entry when it settles.
      run.then(
        () => {
          if (inFlight === run) inFlight = null;
        },
        () => {
          if (inFlight === run) inFlight = null;
        }
      );
      return run;
    },
  };
}

export type ApiKeyCreditAlertProducer = {
  /** The supervised loop: start it at boot, stop it at shutdown. */
  loop: SupervisedLoop;
  /**
   * A stamp landed on this home (R12): check now, through the serializer.
   * A no-op while the loop is stopped (the switch is off, or after shutdown).
   * Never throws; a failed check is logged by the check itself.
   */
  kick: () => void;
};

/**
 * Issue #6978 (R10, R12): the producer, a `SupervisedLoop` named
 * `api-key-credit-alert`, every 5 minutes with its first tick one interval
 * after boot, and the stamp kick. Its tick and the kick share one serializer.
 * `enabled: false` (the switch is off) registers the loop as `stopped`.
 * Modelled on `createSignInDeadlineAlertLoop`. The caller starts and stops it.
 */
export function createApiKeyCreditAlertLoop(
  opts: ApiKeyCreditAlertCheckOptions & {
    node: string;
    registry: JobRegistry;
    enabled: boolean;
    /** Virtual time for tests (the loop's own `now` and timers). */
    scheduler?: Pick<
      SupervisedLoopOptions,
      "now" | "setTimeoutFn" | "clearTimeoutFn"
    >;
  }
): ApiKeyCreditAlertProducer {
  const now = opts.now ?? opts.scheduler?.now;
  const serializer = createApiKeyCreditAlertSerializer(() =>
    runApiKeyCreditAlertCheck({ ...opts, ...(now ? { now } : {}) })
  );
  const loop = new SupervisedLoop({
    name: "api-key-credit-alert",
    node: opts.node,
    intervalMs: API_KEY_CREDIT_ALERT_INTERVAL_MS,
    immediate: false,
    enabled: opts.enabled,
    registry: opts.registry,
    ...(opts.scheduler ?? {}),
    tick: () => serializer.request(),
  });
  return {
    loop,
    kick: () => {
      if (loop.getStatus() === "stopped") return;
      serializer.request().catch(() => undefined);
    },
  };
}

/**
 * Issue #6978 (Task 14, R9): reads this node's vault afresh and returns each
 * key as a user sees it (the same `createApiKeyViewer` and the same spend
 * source as every other credit surface), with its stored stamp beside it. The
 * stamp stays on the server; it is never sent on the wire.
 *
 * Throws when the vault cannot be read (an unparsable settings file) or when
 * any key's spend could not be read, so the check sends nothing on a partial
 * reading. An absent settings file is a node with no keys.
 */
export function createApiKeyCreditVaultReader(opts: {
  settingsFile: string;
  getApiKeySpend: ApiKeySpendSource;
  now?: () => number;
  /** Where the viewer's own warn line goes (default `console.warn`). */
  warn?: ApiKeyViewerOptions["warn"];
}): () => Promise<ApiKeyCreditAlertInput[]> {
  return async () => {
    const settings = await readSettings(opts.settingsFile);
    if (!settings || typeof settings !== "object") {
      throw new Error("the API-key vault cannot be read");
    }
    const entries: StoredApiKey[] = [];
    for (const raw of Array.isArray(settings.apiKeys) ? settings.apiKeys : []) {
      const parsed = StoredApiKeySchema.safeParse(raw);
      if (parsed.success) entries.push(parsed.data);
    }
    let unreadable = 0;
    const viewer = createApiKeyViewer({
      getApiKeySpend: opts.getApiKeySpend,
      ...(opts.now ? { now: opts.now } : {}),
      warn: (message, o) => {
        unreadable++;
        try {
          if (opts.warn) opts.warn(message, o);
          else console.warn(`[${o.category}]`, message);
        } catch {
          // A logger that throws must not hide the failed reading.
        }
      },
    });
    const views = viewer.listView(entries);
    if (unreadable > 0) {
      throw new Error(
        `the spend of ${unreadable} key(s) could not be read; no notice on a partial reading`
      );
    }
    return entries.map((entry, i) => ({
      view: views[i] as (typeof views)[number],
      ...(entry.outOfCreditAt ? { outOfCreditAt: entry.outOfCreditAt } : {}),
    }));
  };
}

/** What `index.ts` hands the producer: the deps builder below is the ONE place
 *  they are put together, so its test drives the wiring `index.ts` uses. */
export type ApiKeyCreditAlertProducerDeps = {
  settingsFile: string;
  store: Pick<Store, "turns" | "usageAlertState">;
  notify: ApiKeyCreditAlertDeps["notify"];
  /** The push service itself (never its bare method, so `this` stays bound). */
  push: ApiKeyCreditAlertDeps["push"];
  /** The node owner's namespace. */
  namespace: string;
  identity: { nodeId: string; nodeLabel: string };
  /** The job registry's node id. */
  node: string;
  registry: JobRegistry;
  listenPort?: number;
  env?: Record<string, string | undefined>;
  /** The boot line and the check's own lines. Default `console.log`. */
  log?: (line: string) => void;
  /** The viewer's spend-read warn line. Default `console.warn`. */
  warn?: ApiKeyViewerOptions["warn"];
  now?: () => number;
  scheduler?: Pick<
    SupervisedLoopOptions,
    "now" | "setTimeoutFn" | "clearTimeoutFn"
  >;
};

/**
 * Issue #6978 (Task 14): builds the producer exactly as `index.ts` runs it:
 * resolves the switch and prints its ONE boot line, builds the service with the
 * push service object itself (review B-1: a bare `sendToNamespace` loses its
 * `this`), and reads the vault through `createApiKeyCreditVaultReader` with the
 * shared spend source. The caller starts the loop and stops it at shutdown.
 */
export function buildApiKeyCreditAlertProducer(
  deps: ApiKeyCreditAlertProducerDeps
): ApiKeyCreditAlertProducer {
  const log = deps.log ?? console.log;
  const alertSwitch = resolveApiKeyCreditAlertSwitch(deps.env ?? process.env, {
    ...(deps.listenPort !== undefined ? { listenPort: deps.listenPort } : {}),
  });
  log(describeApiKeyCreditAlertSwitch(alertSwitch));
  const service = new ApiKeyCreditAlertService({
    store: deps.store.usageAlertState,
    notify: deps.notify,
    push: deps.push,
    namespace: deps.namespace,
    log,
  });
  const now = deps.now ?? deps.scheduler?.now;
  return createApiKeyCreditAlertLoop({
    service,
    readKeys: createApiKeyCreditVaultReader({
      settingsFile: deps.settingsFile,
      getApiKeySpend: createApiKeySpendSource(deps.store),
      ...(now ? { now } : {}),
      ...(deps.warn ? { warn: deps.warn } : {}),
    }),
    identity: deps.identity,
    node: deps.node,
    registry: deps.registry,
    enabled: alertSwitch.enabled,
    log,
    ...(now ? { now } : {}),
    ...(deps.scheduler ? { scheduler: deps.scheduler } : {}),
  });
}
