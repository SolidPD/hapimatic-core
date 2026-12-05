// SPDX-License-Identifier: AGPL-3.0-only
import { type JobRegistry, SupervisedLoop } from "@hapi/protocol";
import type {
  SignInDeathAlertInput,
  SignInDeathAlertService,
} from "../accounts/signInDeathAlertService";
import type { SignInEndingAlertSwitch } from "./signInDeadlineAlertLoop";

/** How often the producer checks this node's accounts (issue #6162). */
export const SIGN_IN_DEATH_ALERT_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Issue #6162 (M-3): the death notifier's boot line. It runs on the SAME switch
 * as the #6161 deadline producer (`resolveSignInEndingAlertSwitch`,
 * `HAPI_SIGN_IN_ENDING_ALERT_ENABLED`), so each node has one notifying
 * instance: every instance has its own database, inbox and push subscriptions
 * while the account folders are shared, so without it one death would notify
 * once per instance (RP1's prod and dev).
 */
export function describeSignInDeathAlertSwitch(
  s: SignInEndingAlertSwitch
): string {
  return `[sign-in-death] notifications ${s.enabled ? "on" : "off"} (the sign-in deadline switch: ${s.reason})`;
}

/**
 * Issue #6162 (R7): the producer's loop, a `SupervisedLoop` named
 * `sign-in-death-alert`, every 10 minutes with its first tick one interval
 * after boot (the deadline loop's cadence). `enabled: false` (the switch is
 * off) registers it as `stopped`, so it reads nothing and writes no row. The
 * caller starts and stops it.
 */
export function createSignInDeathAlertLoop(opts: {
  service: Pick<SignInDeathAlertService, "checkAndNotify">;
  readEntries: () => SignInDeathAlertInput[];
  node: string;
  registry: JobRegistry;
  enabled: boolean;
  now?: () => number;
  log?: (line: string) => void;
}): SupervisedLoop {
  return new SupervisedLoop({
    name: "sign-in-death-alert",
    node: opts.node,
    intervalMs: SIGN_IN_DEATH_ALERT_INTERVAL_MS,
    immediate: false,
    enabled: opts.enabled,
    registry: opts.registry,
    tick: () => runSignInDeathAlertTick(opts),
  });
}

/**
 * One tick: read this node's entries, then check them. A reader error is
 * logged and thrown on, so the `SupervisedLoop` re-arms in `finally` and three
 * in a row mark the job `dead` in System Jobs (the deadline loop's rule).
 */
export async function runSignInDeathAlertTick(opts: {
  service: Pick<SignInDeathAlertService, "checkAndNotify">;
  readEntries: () => SignInDeathAlertInput[];
  now?: () => number;
  log?: (line: string) => void;
}): Promise<void> {
  const log = opts.log ?? console.log;
  let entries: SignInDeathAlertInput[];
  try {
    entries = opts.readEntries();
  } catch (err) {
    log(
      `[sign-in-death] account read failed; skipping this tick: ${err instanceof Error ? err.message : String(err)}`
    );
    throw err;
  }
  await opts.service.checkAndNotify(entries, (opts.now ?? Date.now)());
}
