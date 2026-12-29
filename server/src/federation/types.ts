// SPDX-License-Identifier: AGPL-3.0-only
import type {
  FederationConfig,
  FederationNodeState,
  JobRegistry,
  SessionSummary,
} from "@hapi/protocol";
import type { PeerStore } from "../store/peerStore";
import type { FileClaimSync } from "./fileClaimSync";

export type NodeRegistryOptions = {
  config: FederationConfig;
  apiToken: string | null;
  getLocalSessionCount: () => number;
  peerStore?: PeerStore;
  /** Override the default eviction threshold (default: 10 consecutive failures). */
  evictionThreshold?: number;
  /** Issue #6447: the Pins gate. Defaults to `resolvePinsEnabled()`; tests override it. */
  pinsEnabled?: boolean;
  /** Runtime job registry to register the poll loop into (#1963). */
  jobRegistry?: JobRegistry | null;
  /**
   * Issue #1969 (File Conflict Monitor Sub D): the federation claim-sync replica.
   * NodeRegistry merges bridged + polled peer snapshots into it (R4) and drops a
   * peer's register on eviction / the offline transition (R6). Optional so tests
   * that construct a NodeRegistry without claim-sync still compile.
   */
  fileClaimSync?: FileClaimSync | null;
  /**
   * Inactivity ceiling for one SSE event-bridge stream, in ms (default
   * `EVENT_BRIDGE_IDLE_TIMEOUT_MS`, 90 s = three remote heartbeat periods).
   * A connect or read that makes no progress for this long is treated as a
   * dead stream and reconnected. Tests lower it to exercise the watchdog.
   */
  eventBridgeIdleTimeoutMs?: number;
  /**
   * Issue #5127: decides whether a home node's URL may be sent a shared-API-key
   * request (Tailscale or loopback only). Defaults to `createHomeUrlGuard()`;
   * tests inject one to avoid DNS.
   */
  homeUrlGuard?: (url: string) => Promise<boolean>;
};

/**
 * #7862: the request header by which a hub asks a machine to say whose each row
 * of `GET /federation/sessions` is; the value is `1`. A machine sends the name
 * only to a hub that asks, so a hub that does not ask gets the rows as they were.
 */
export const SESSION_NAMESPACES_HEADER = "X-Hapi-Session-Namespaces";

/**
 * A row as the hub stores it (#7862): the shared summary, and the name its
 * machine said. Absent: the machine does not say it. The name stays on the hub:
 * `getAllRemoteSessions` takes it off, and a caller of `locateSession` or
 * `locateSessionByTag` puts it in no answer.
 */
export type StoredRemoteSession = SessionSummary & { namespace?: string };

export type CachedRemoteSessions = {
  nodeId: string;
  nodeLabel: string;
  sessions: StoredRemoteSession[];
  fetchedAt: number;
};
