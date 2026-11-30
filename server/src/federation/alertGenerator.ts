// SPDX-License-Identifier: AGPL-3.0-only
// Federation alert generator (issue #1445, Task 6).
//
// Translates per-node health transitions into alerts and pushes them to a
// bounded AlertRingBuffer. Fires on a RISE only — recovery (critical→healthy)
// is silent for the MVP (#1037 derives current state from the aggregate, not by
// replaying the alert feed).
//
// Three rules, one alert per logical event (no double-firing):
//   R4 — online→offline transition ⇒ ONE "reachability"/critical alert.
//   R5 — a resource dimension RISING into warning/critical ⇒ ONE alert tagged
//        with that dimension. General non-offline severity worsening is fully
//        represented by its causing dimension(s), so there is no separate
//        "overall" alert for non-offline cases.
//   R6 — (#5216) a node whose capability list does not advertise
//        `agent:claude` ⇒ ONE "harness"/warning alert per transition into that
//        state (a first sighting counts). It names the Create page only when
//        the node advertises another `agent:*` tag (a node with none is offered
//        every harness there). Recovery is silent; an unknown list
//        (offline, never polled) leaves the state unchanged, so an offline-and-
//        back cycle does not fire again. The state lives here, never in the
//        health schema the web reads.
import type {
  FederationAlert,
  FederationAlertDimension,
  FederationAlertsResponse,
  FederationHealthDimension,
  FederationHealthSeverity,
  FederationNodeHealth,
} from "@hapi/protocol";
import type { AlertRingBuffer, AlertQuery } from "./alertRingBuffer";
import type { AlertEvaluator, AlertSource } from "./healthAggregator";

const SEVERITY_RANK: Record<FederationHealthSeverity, number> = {
  healthy: 0,
  degraded: 1,
  warning: 2,
  critical: 3,
};

const RESOURCE_DIMENSIONS: FederationHealthDimension[] = [
  "cpu",
  "ram",
  "disk",
  "latency",
];

function newAlertId(): string {
  try {
    if (
      typeof crypto !== "undefined" &&
      typeof crypto.randomUUID === "function"
    ) {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `alert-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
}

function dimensionMessage(
  dim: FederationHealthDimension,
  node: FederationNodeHealth
): string {
  const sev = node[dim].severity;
  const value = node[dim].value;
  if (dim === "latency") {
    const v = value == null ? "?" : `${Math.round(value)}ms`;
    return `latency ${v} on ${node.nodeLabel} (${sev})`;
  }
  const v = value == null ? "?" : `${Math.round(value)}%`;
  return `${dim} usage ${v} on ${node.nodeLabel} (${sev})`;
}

export class AlertGenerator implements AlertEvaluator, AlertSource {
  private readonly buffer: AlertRingBuffer;
  private readonly getNow: () => number;
  /** R6: last known claude advertisement per node (absent = never known). */
  private readonly harnessState = new Map<string, "present" | "missing">();

  constructor(
    buffer: AlertRingBuffer,
    getNow: () => number = () => Date.now()
  ) {
    this.buffer = buffer;
    this.getNow = getNow;
  }

  /**
   * Inspect a node's prev→next health and push alerts for any rises.
   * `prev === null` (first sighting) is treated as a healthy/online baseline.
   */
  evaluate(
    prev: FederationNodeHealth | null,
    next: FederationNodeHealth
  ): void {
    const ts = next.lastSampleAt ?? this.getNow();

    // R4 — reachability: fire once when a node transitions INTO offline.
    const prevOffline = prev?.status === "offline";
    if (next.status === "offline" && !prevOffline) {
      this.emit({
        severity: "critical",
        nodeId: next.nodeId,
        nodeLabel: next.nodeLabel,
        timestamp: ts,
        message: `${next.nodeLabel} went offline (no recent metrics)`,
        dimension: "reachability",
      });
      // While offline, the resource dimensions are not meaningful (no sample),
      // so do not also evaluate R5 for this cycle.
      return;
    }

    // R5 — per-dimension rise into warning/critical.
    for (const dim of RESOURCE_DIMENSIONS) {
      const nextSev = next[dim].severity;
      const prevSev = prev ? prev[dim].severity : "healthy";
      const rose = SEVERITY_RANK[nextSev] > SEVERITY_RANK[prevSev];
      const intoActionable = SEVERITY_RANK[nextSev] >= SEVERITY_RANK.warning;
      if (rose && intoActionable) {
        this.emit({
          severity: nextSev,
          nodeId: next.nodeId,
          nodeLabel: next.nodeLabel,
          timestamp: ts,
          message: dimensionMessage(dim, next),
          dimension: dim as FederationAlertDimension,
        });
      }
    }
  }

  /**
   * R6 (#5216): track whether a node advertises `agent:claude`, from its
   * capability list. `null` means the list is unknown this cycle (offline, not
   * yet polled, no list) and leaves the state as it was. A list without
   * `agent:claude`, after any state other than "missing" (a first sighting
   * included), emits ONE warning. The message says what the node advertises,
   * not whether claude is installed, so it stays true for a peer still running
   * a binary from before #5216. It names the Create page only when the node
   * advertises another `agent:*` tag: a node that advertises none is offered
   * every harness there (the optimistic empty-set rule).
   */
  evaluateHarness(
    nodeId: string,
    nodeLabel: string,
    capabilities: readonly string[] | null,
    ts: number = this.getNow()
  ): void {
    if (capabilities === null) return;
    const prev = this.harnessState.get(nodeId);
    if (capabilities.includes("agent:claude")) {
      this.harnessState.set(nodeId, "present");
      return;
    }
    this.harnessState.set(nodeId, "missing");
    if (prev === "missing") return;
    const createPageNote = capabilities.some(c => c.startsWith("agent:"))
      ? "; the Create page shows it unavailable there"
      : "";
    this.emit({
      severity: "warning",
      nodeId,
      nodeLabel,
      timestamp: ts,
      message: `${nodeLabel} does not advertise Claude Code (agent:claude)${createPageNote}`,
      dimension: "harness",
    });
  }

  private emit(alert: Omit<FederationAlert, "seq" | "id">): FederationAlert {
    return this.buffer.push({ ...alert, id: newAlertId() });
  }

  /** Cursor-paginated alert read (AlertSource — used by HealthAggregator). */
  getAlerts(query: AlertQuery = {}): FederationAlertsResponse {
    return this.buffer.query(query);
  }
}
