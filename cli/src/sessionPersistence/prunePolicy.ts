// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Prune policy for the daemon's session store (#4320).
 *
 * Decides which persisted records are dead: the server deleted their session
 * and nothing local still owns them. Pure: no fs, tmux or logger imports. The
 * one async helper, {@link runPrunePass}, takes every read and write it needs
 * as a parameter, so both trigger sites (daemon start, hourly heartbeat) share
 * one pass and the store keeps locking, atomicity and the side file.
 *
 * Rulings: O1 deleted-only (an archived session is on the server and is
 * kept); D10 report-then-apply (`HAPI_STORE_PRUNE_MODE`, default `report`);
 * D11 liveness from ONE fault-discriminating `listWindowsWithIdentity()`
 * listing (a throw skips the pass); D-4453-2 a record carrying a truthy
 * `pendingKill` is kept.
 */

import type { PersistedSession } from "./types";

/** A record younger than this is never pruned (the detector's spawn grace). */
export const PRUNE_MIN_AGE_MS = 30_000;

export type PruneReason = "server-deleted";
export type PruneMode = "report" | "apply";

/** One row of a `listWindowsWithIdentity()` listing. */
export interface LiveWindow {
  id: string;
  identity: string | null;
}

/** What one pass knows about the world besides the records. */
export interface PruneContext {
  liveWindows: LiveWindow[];
  /** hapiSessionIds of sessions the daemon tracks right now. */
  trackedIds: Set<string>;
  /** Tags from one successful `/cli/sessions` response, or null without one. */
  serverTags: Set<string> | null;
  now: number;
}

/**
 * `apply` only for the exact value `apply`; unset, empty, `APPLY` or a typo is
 * `report`, which removes nothing (D10).
 */
export function resolvePruneMode(
  env: NodeJS.ProcessEnv = process.env
): PruneMode {
  return env.HAPI_STORE_PRUNE_MODE === "apply" ? "apply" : "report";
}

/**
 * Whether the server answer can decide deletions (R1(a)): at least one
 * session, and at least one store tag in it. A response that shares no tag
 * with the store is a wrong server, namespace or token, not "all deleted".
 */
export function isServerDataUsable(
  records: PersistedSession[],
  serverTags: Set<string> | null
): boolean {
  if (!serverTags || serverTags.size === 0) return false;
  return records.some(r => serverTags.has(r.hapiSessionId));
}

/**
 * Build the per-record decision for one pass. The returned function answers
 * the reason a record is pruned, or null to keep it. It assumes
 * {@link isServerDataUsable} already held for this pass.
 */
export function buildPruneDecider(
  ctx: PruneContext
): (record: PersistedSession) => PruneReason | null {
  const identityByWindow = new Map<string, string | null>();
  const liveIdentities = new Set<string>();
  for (const w of ctx.liveWindows) {
    identityByWindow.set(w.id, w.identity);
    if (w.identity) liveIdentities.add(w.identity);
  }

  return (record: PersistedSession): PruneReason | null => {
    const id = record.hapiSessionId;
    if (ctx.trackedIds.has(id)) return null;
    if (liveIdentities.has(id)) return null;
    const windowId = record.tmuxWindowId;
    if (windowId && identityByWindow.has(windowId)) {
      const identity = identityByWindow.get(windowId);
      // Owned (its own tag) or unknown owner (no identity): live. A window
      // carrying ANOTHER session's identity is an alias and keeps nothing.
      if (!identity || identity === id) return null;
    }
    const createdAt = Date.parse(record.createdAt);
    // An unreadable age cannot prove the record is old enough: keep it.
    if (Number.isNaN(createdAt) || ctx.now - createdAt < PRUNE_MIN_AGE_MS) {
      return null;
    }
    if ((record as { pendingKill?: unknown }).pendingKill) return null;
    if (ctx.serverTags?.has(id)) return null;
    return "server-deleted";
  };
}

/**
 * The records one pass would prune (R1). Empty when the server data is not
 * usable. Every session still on the server is kept, archived included (O1).
 */
export function selectPrunable(
  input: PruneContext & { records: PersistedSession[] }
): Array<{ id: string; reason: PruneReason }> {
  if (!isServerDataUsable(input.records, input.serverTags)) return [];
  const decide = buildPruneDecider(input);
  const out: Array<{ id: string; reason: PruneReason }> = [];
  for (const record of input.records) {
    const reason = decide(record);
    if (reason) out.push({ id: record.hapiSessionId, reason });
  }
  return out;
}

/** What one pass did, for the trigger's log line. */
export type PrunePassResult =
  | { status: "skipped"; why: string; error?: unknown }
  | {
      status: "ran";
      mode: PruneMode;
      /** Pruned (apply) or would-be-pruned (report) records. */
      selected: Array<{ id: string; reason: string }>;
      kept: number;
    };

/** The reads and the write one pass uses; the trigger site supplies them. */
export interface PrunePassDeps {
  /** A strict store read: throws on a missing or unparseable store. */
  readRecords: () => Promise<PersistedSession[]>;
  /** ONE `listWindowsWithIdentity()`; a throw skips the pass (D11). */
  listLiveWindows: () => Promise<LiveWindow[]>;
  /** The store's locked prune, called only in `apply` mode. */
  prune: (
    select: (record: PersistedSession) => string | null
  ) => Promise<Array<{ id: string; reason: string }>>;
}

/**
 * One prune pass (#4320 R1, R6, R8). `report` reads and selects, and writes
 * nothing; `apply` calls the store's prune with the same decision, which the
 * store re-applies to the records it reads under its lock.
 */
export async function runPrunePass(
  deps: PrunePassDeps,
  input: Omit<PruneContext, "liveWindows"> & { mode: PruneMode }
): Promise<PrunePassResult> {
  let liveWindows: LiveWindow[];
  try {
    liveWindows = await deps.listLiveWindows();
  } catch (error) {
    return { status: "skipped", why: "window listing failed", error };
  }
  let records: PersistedSession[];
  try {
    records = await deps.readRecords();
  } catch (error) {
    return { status: "skipped", why: "store read failed", error };
  }
  if (!isServerDataUsable(records, input.serverTags)) {
    return {
      status: "skipped",
      why: "server data not usable (no response, empty, or no shared tag)",
    };
  }
  const decide = buildPruneDecider({ ...input, liveWindows });
  if (input.mode === "report") {
    const selected: Array<{ id: string; reason: string }> = [];
    for (const record of records) {
      const reason = decide(record);
      if (reason) selected.push({ id: record.hapiSessionId, reason });
    }
    return {
      status: "ran",
      mode: "report",
      selected,
      kept: records.length - selected.length,
    };
  }
  // The keep count comes from the store's own locked read, which the decider
  // sees record by record (#4320, finding 3bda46ed): a save between the two
  // reads would make `records.length - selected.length` wrong.
  let kept = 0;
  const selected = await deps.prune(record => {
    const reason = decide(record);
    if (!reason) kept++;
    return reason;
  });
  return { status: "ran", mode: "apply", selected, kept };
}

/**
 * The pass's one info line (R7), or null when nothing is or would be pruned
 * (silent). `[report] would prune N (server-deleted) / keep M`.
 */
export function formatPruneSummary(result: PrunePassResult): string | null {
  if (result.status !== "ran" || result.selected.length === 0) return null;
  const byReason = new Map<string, number>();
  for (const s of result.selected) {
    byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
  }
  const reasons = [...byReason.keys()].sort().join(", ");
  const n = result.selected.length;
  return result.mode === "report"
    ? `[report] would prune ${n} (${reasons}) / keep ${result.kept}`
    : `pruned ${n} (${reasons}) / keep ${result.kept}`;
}
