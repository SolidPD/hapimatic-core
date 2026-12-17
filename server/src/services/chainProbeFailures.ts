// SPDX-License-Identifier: AGPL-3.0-only
import { HOLD_REFRESH_MS } from "@hapi/protocol";

/**
 * Issue #7206 (R13, A6-3 conditions b and c): the peers the chain-fingerprint
 * aggregator (`GET /api/federation/account-chain-fingerprints`) could not reach,
 * per account, and when a row last named each peer.
 *
 * The aggregator runs on this node's own server for this node's own daemon, and
 * the daemon receives only `degraded: true`, so the failing node can be named
 * only here, where the failure is seen. The node's account-health reader
 * attaches the ids to an entry whose hold is `remote-session:degraded`.
 *
 * In memory only, like `namespaceAbsentWarnedAt`
 * (`web/routes/federation/shared.ts`): a restart forgets it, and the daemon's
 * next skip pass probes again. Nothing here is written to the account store, so
 * the stored hold and its schema do not change.
 */

/** A peer the aggregator asked and could not reach. */
export type UnreachedNode = { id: string; label: string };

/** At most one `error_logs` row per peer per hour (condition c). */
const NODE_FAILURE_LOG_INTERVAL_MS = 60 * 60_000;

/**
 * A recorded list is read for two hold periods, the window in which a hold
 * itself still reads fresh (`classifyRefreshingState`): the daemon probes again
 * on every skip pass, so an older list belongs to a hold that is gone.
 */
const UNREACHED_MAX_AGE_MS = 2 * HOLD_REFRESH_MS;

const unreachedByAccount = new Map<
  string,
  { nodes: UnreachedNode[]; recordedAt: number }
>();
const nodeFailureLoggedAt = new Map<string, number>();

/**
 * Keep the latest aggregation's unreached peers for an account; an aggregation
 * with no failure clears the account's list. Each write also drops every list
 * past its age, so the map holds only accounts probed within two hold periods.
 */
export function recordProbeResult(
  accountUuid: string,
  unreached: readonly UnreachedNode[],
  nowMs: number
): void {
  for (const [uuid, entry] of unreachedByAccount) {
    if (nowMs - entry.recordedAt > UNREACHED_MAX_AGE_MS) {
      unreachedByAccount.delete(uuid);
    }
  }
  if (unreached.length === 0) {
    unreachedByAccount.delete(accountUuid);
    return;
  }
  unreachedByAccount.set(accountUuid, {
    nodes: unreached.map(n => ({ id: n.id, label: n.label })),
    recordedAt: nowMs,
  });
}

/** The ids of the peers last recorded for the account within two hold periods. */
export function unreachedNodeIdsFor(
  accountUuid: string,
  nowMs: number
): string[] {
  const entry = unreachedByAccount.get(accountUuid);
  if (!entry || nowMs - entry.recordedAt > UNREACHED_MAX_AGE_MS) return [];
  return entry.nodes.map(n => n.id);
}

/**
 * True at most once per peer per hour, and it marks the hour when it answers
 * true, so the caller writes the row whenever this returns true.
 */
export function shouldLogNodeFailure(nodeId: string, nowMs: number): boolean {
  const last = nodeFailureLoggedAt.get(nodeId);
  if (last !== undefined && nowMs - last < NODE_FAILURE_LOG_INTERVAL_MS) {
    return false;
  }
  nodeFailureLoggedAt.set(nodeId, nowMs);
  return true;
}

/** Tests only: forget every list and every hourly mark. */
export function resetChainProbeFailuresForTests(): void {
  unreachedByAccount.clear();
  nodeFailureLoggedAt.clear();
}
