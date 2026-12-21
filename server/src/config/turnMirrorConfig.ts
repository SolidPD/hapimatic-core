// SPDX-License-Identifier: AGPL-3.0-only
import type { FederationConfig } from "@hapi/protocol";

/**
 * Turn-ledger mirror pull-loop config (issue #4614).
 *
 * The mirror is a background replication backstop, not a latency-critical path,
 * so the default cadence (60s) is deliberately slower than the 15s session poll.
 * The per-node opt-out has TWO sources and either one disables the loop: the
 * `FEDERATION_TURN_MIRROR_DISABLED` env var and the
 * `settings.federation.turnMirrorDisabled` flag (carried on FederationConfig by
 * loadFederationConfig, #6483). They are OR'd, so unlike the FEDERATION_*
 * overrides loadFederationConfig applies, the env cannot re-enable a loop the
 * settings disable. `enabled:false` does NOT skip constructing the loop —
 * turnMirrorPullService (started by federation/turnMirrorWiring.ts) still builds
 * the SupervisedLoop so it registers as "stopped" and the opt-out stays visible
 * in the System Jobs portal (the KD-9 pattern).
 */
export interface TurnMirrorConfig {
  /** When false, the pull loop registers as "stopped" and stores no mirror rows. */
  enabled: boolean;
  /** Cadence between pull ticks, in ms. Default 60s. */
  pollIntervalMs: number;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;
/** Floor so a hand-edited/env value can't hammer peers. */
const MIN_POLL_INTERVAL_MS = 10_000;

function isTruthyEnv(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

const FALSY_ENV = new Set(["", "0", "false", "no", "off"]);

// Issue #6514 S4: this config is read again on every throughput summary, so
// each bad env value is named once per process, not on every read.
const warnedEnv = new Set<string>();
function warnEnvOnce(name: string, value: string, rule: string): void {
  const key = `${name}=${value}`;
  if (warnedEnv.has(key)) return;
  warnedEnv.add(key);
  console.warn(`[federation] ignoring invalid ${name}: ${rule}`);
}

/**
 * Compute the mirror config from the already-loaded FederationConfig + env.
 * Sync (federationConfig is loaded at boot and never reloaded); loaded fresh
 * wherever called.
 */
export function loadTurnMirrorConfig(
  federationConfig: FederationConfig | null
): TurnMirrorConfig {
  const rawEnvDisabled = process.env.FEDERATION_TURN_MIRROR_DISABLED;
  const envDisabled = isTruthyEnv(rawEnvDisabled);
  if (
    rawEnvDisabled !== undefined &&
    !envDisabled &&
    !FALSY_ENV.has(rawEnvDisabled.trim().toLowerCase())
  ) {
    warnEnvOnce(
      "FEDERATION_TURN_MIRROR_DISABLED",
      rawEnvDisabled,
      "use 1, true, yes or on to disable the turn mirror, so it stays on"
    );
  }
  const settingsDisabled = federationConfig?.turnMirrorDisabled === true;

  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  const rawEnvMs = process.env.FEDERATION_TURN_MIRROR_POLL_MS;
  if (rawEnvMs) {
    const parsed = parseInt(rawEnvMs, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, parsed);
    } else {
      warnEnvOnce(
        "FEDERATION_TURN_MIRROR_POLL_MS",
        rawEnvMs,
        "it must be a positive number of milliseconds, so the default 60000 is used"
      );
    }
  }

  return {
    enabled: !(envDisabled || settingsDisabled),
    pollIntervalMs,
  };
}
