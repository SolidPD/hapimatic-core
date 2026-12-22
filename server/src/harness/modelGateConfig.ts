// SPDX-License-Identifier: AGPL-3.0-only
import { readSettings, type Settings } from "../config/settings";

/**
 * The switches of the harness model gate (issue #6546).
 *
 * `enabled`: env `HAPI_HARNESS_MODEL_GATE` (read from the server's environment,
 * which changes only at a restart) > `settings.harnessModelGate.enabled` (read
 * again within 5 seconds, no restart) > on. Off means that nothing is refused
 * and no probe runs.
 *
 * `refuseUnverified`: `settings.harnessModelGate.refuseUnverified` > on. Off
 * lets a model the node could not verify start with a logged warning; a model
 * the harness positively does not recognize is still refused.
 *
 * An unreadable value fails the other way than the keep-alive's switch
 * (`cacheKeepalive/config.ts`), on purpose: it is listed in `rejected` and
 * leaves the gate ON, because a typo must not silently remove the protection.
 * The one way to turn the gate off is a clean "off" value.
 */

/** Decision D2 of issue #6546: a model that cannot be verified is refused. */
const DEFAULT_REFUSE_UNVERIFIED = true;
const DEFAULT_TTL_MS = 5_000;
const OFF = new Set(["0", "false", "no", "off"]);
const ON = new Set(["1", "true", "yes", "on"]);

export interface GateConfig {
  enabled: boolean;
  refuseUnverified: boolean;
  /** Where `enabled` came from. */
  source: "env" | "settings" | "default";
  /** Ignored values, e.g. `HAPI_HARNESS_MODEL_GATE=maybe`. */
  rejected: string[];
}

export function loadHarnessModelGateConfig(input: {
  settings: Settings | null;
  env?: Record<string, string | undefined>;
}): GateConfig {
  const env = input.env ?? process.env;
  const config: GateConfig = {
    enabled: true,
    refuseUnverified: DEFAULT_REFUSE_UNVERIFIED,
    source: "default",
    rejected: [],
  };

  // settings.json is hand-edited, so the section can hold any JSON value.
  const raw: unknown = input.settings?.harnessModelGate;
  let section: Record<string, unknown> = {};
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    section = raw as Record<string, unknown>;
  } else if (raw !== undefined && raw !== null) {
    config.rejected.push(
      `harnessModelGate=${JSON.stringify(raw)} (not an object: the gate stays on)`
    );
  }

  const { enabled, refuseUnverified } = section;
  if (typeof enabled === "boolean") {
    config.enabled = enabled;
    config.source = "settings";
  } else if (enabled !== undefined) {
    config.rejected.push(
      `harnessModelGate.enabled=${JSON.stringify(enabled)} (not a boolean: the gate stays on)`
    );
  }
  if (typeof refuseUnverified === "boolean") {
    config.refuseUnverified = refuseUnverified;
  } else if (refuseUnverified !== undefined) {
    config.rejected.push(
      `harnessModelGate.refuseUnverified=${JSON.stringify(refuseUnverified)} (not a boolean: refusing unverified models)`
    );
  }

  const rawEnv = env.HAPI_HARNESS_MODEL_GATE?.trim().toLowerCase() ?? "";
  if (ON.has(rawEnv) || OFF.has(rawEnv)) {
    config.enabled = ON.has(rawEnv);
    config.source = "env";
  } else if (rawEnv !== "") {
    config.rejected.push(
      `HAPI_HARNESS_MODEL_GATE=${env.HAPI_HARNESS_MODEL_GATE}`
    );
  }
  return config;
}

/**
 * The live configuration: `settings.json` is read at most once per `ttlMs`, by
 * whoever asks first. While the file cannot be read, the last good value stays
 * (the environment and the defaults, when no read has succeeded yet). Each
 * rejected value is logged once. Never throws.
 */
export function createGateConfigReader(opts: {
  settingsFile: string;
  ttlMs?: number;
  env?: Record<string, string | undefined>;
  now?: () => number;
}): () => Promise<GateConfig> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const logged = new Set<string>();
  let current: GateConfig | null = null;
  let readAt = 0;
  let inflight: Promise<GateConfig> | null = null;

  const read = async (): Promise<GateConfig> => {
    const settings = await readSettings(opts.settingsFile).catch(() => null);
    readAt = now();
    if (settings !== null || current === null) {
      current = loadHarnessModelGateConfig({ settings, env: opts.env });
      for (const value of current.rejected) {
        if (logged.has(value)) continue;
        logged.add(value);
        console.warn(`[harness-model-gate] ignored ${value}`);
      }
    }
    return current;
  };

  return () => {
    // `abs`: after the clock stepped back, an old value must not look fresh.
    if (current && Math.abs(now() - readAt) < ttlMs)
      return Promise.resolve(current);
    inflight ??= read().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}
