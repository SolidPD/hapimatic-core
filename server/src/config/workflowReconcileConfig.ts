// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Workflow reconcile service config (issue #1672, epic #1662 Sub J — R6).
 *
 * Gates the periodic GitHub-timeline poller that absorbs out-of-band label edits
 * into `workflow_reconcile` (which `v_workflow_state` UNIONs). DEFAULT DISABLED
 * (KD3): the read path (badge + chips, derived from turn events) ships
 * independently; the poller is opt-in until its gh-quota + federation behavior
 * are validated in the field.
 *
 * Env-gated, read once at boot (mirrors the rate-limit configs):
 *   HAPI_WORKFLOW_RECONCILE_ENABLED      "true" to enable (default: false)
 *   HAPI_WORKFLOW_RECONCILE_INTERVAL_MS  poll cadence ms (default: 300000 = 5 min,
 *                                        matching github.ts ISSUE_CACHE_TTL_MS)
 */
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import { getServerInstanceKind } from "../services/serverInstanceKind";
import { hostGitHubOff, logHostGitHubOff } from "../utils/hostGitHub";

export interface WorkflowReconcileConfig {
  enabled: boolean;
  intervalMs: number;
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * #7031: on a test instance the poller reads as DISABLED whatever the switch says, because it
 * reads GitHub with the node's own login. Leaving it enabled would be worse than useless: the
 * link trigger clears a session's rows first and then fails to fetch new ones.
 */
export function loadWorkflowReconcileConfig(
  kind: InstanceKind = getServerInstanceKind()
): WorkflowReconcileConfig {
  const switchedOn = process.env.HAPI_WORKFLOW_RECONCILE_ENABLED === "true";
  const enabled = switchedOn && !hostGitHubOff(kind);
  if (switchedOn && !enabled) logHostGitHubOff();
  const raw = process.env.HAPI_WORKFLOW_RECONCILE_INTERVAL_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  const intervalMs =
    Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_INTERVAL_MS;
  return { enabled, intervalMs };
}
