// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7083: the working-folder sweep. Every 60 s (and once at start) it reads
 * the working folder of each of THIS host's sessions and sets or clears the
 * ephemeral `workingFolderMissing` field, so the list and the header can show a
 * folder-gone session without any disk read on a render.
 *
 * One read per distinct folder per tick, one at a time (the probe allows one
 * raw `stat` in flight per server). An `unknown` read changes nothing. The first
 * tick sets fields silently: clients and the hub poll read them from the
 * summary, and one emit per record at start would make every tab refetch.
 */
import * as os from "node:os";

import {
  type JobFailureEvent,
  type JobRegistry,
  SupervisedLoop,
} from "@hapi/protocol";
import type { Session } from "@hapi/protocol/types";

import {
  heldFolderReads,
  isThisHostSession,
  probeWorkingFolder,
  sessionWorkingFolder,
} from "./workingFolder";

export const WORKING_FOLDER_SWEEP_JOB = "sync-working-folder-sweep";
export const WORKING_FOLDER_SWEEP_INTERVAL_MS = 60_000;

export type WorkingFolderSweepEngine = {
  getSessions(): Session[];
  setWorkingFolderMissing(
    sessionId: string,
    value: { path: string; since: number } | null,
    opts?: { silent?: boolean }
  ): boolean;
};

type SweepLogger = {
  warn(message: string, options?: { category?: string }): void;
  info(message: string, options?: { category?: string }): void;
};

export type WorkingFolderSweepDeps = {
  engine: WorkingFolderSweepEngine;
  host?: string;
  probe?: typeof probeWorkingFolder;
  heldReads?: () => string[];
  now?: () => number;
  logger?: SweepLogger | null;
  /** Called when a tick clears a session's field (its folder is back). */
  onFolderRestored?: (sessionId: string) => void;
};

export type WorkingFolderSweepState = { firstTick: boolean; degraded: boolean };

export function createWorkingFolderSweepState(): WorkingFolderSweepState {
  return { firstTick: true, degraded: false };
}

function log(
  logger: SweepLogger | null | undefined,
  level: "warn" | "info",
  message: string
): void {
  if (logger) logger[level](message, { category: "sync" });
  else if (level === "warn") console.warn(message);
  else console.log(message);
}

/** One sweep pass. Exported for tests. */
export async function runWorkingFolderSweepTick(
  deps: WorkingFolderSweepDeps,
  state: WorkingFolderSweepState
): Promise<void> {
  const host = deps.host ?? os.hostname();
  const probe = deps.probe ?? probeWorkingFolder;
  const now = deps.now ?? Date.now;
  const silent = state.firstTick;
  state.firstTick = false;

  const byFolder = new Map<string, Session[]>();
  for (const session of deps.engine.getSessions()) {
    if (!isThisHostSession(session, host)) continue;
    const folder = sessionWorkingFolder(session.metadata);
    if (!folder) continue;
    const group = byFolder.get(folder);
    if (group) group.push(session);
    else byFolder.set(folder, [session]);
  }

  const unknownByCause = new Map<string, number>();
  for (const [folder, sessions] of byFolder) {
    const read = await probe(folder);
    if (read.state === "unknown") {
      unknownByCause.set(read.cause, (unknownByCause.get(read.cause) ?? 0) + 1);
      continue;
    }
    for (const session of sessions) {
      if (read.state === "missing") {
        deps.engine.setWorkingFolderMissing(
          session.id,
          { path: folder, since: now() },
          { silent }
        );
      } else if (
        deps.engine.setWorkingFolderMissing(session.id, null, { silent })
      ) {
        deps.onFolderRestored?.(session.id);
      }
    }
  }

  // R1a: one line when the node enters a degraded state, one when it leaves.
  const held = (deps.heldReads ?? heldFolderReads)();
  const degraded = unknownByCause.size > 0 || held.length > 0;
  if (degraded && !state.degraded) {
    state.degraded = true;
    const counts = [...unknownByCause].map(([c, n]) => `${c}=${n}`).join(", ");
    log(
      deps.logger,
      "warn",
      `[sync] working-folder sweep degraded: unknown reads ${counts || "none"}; held reads: ${held.join(", ") || "none"}`
    );
  } else if (!degraded && state.degraded) {
    state.degraded = false;
    log(deps.logger, "info", "[sync] working-folder sweep clean again");
  }
}

export function createWorkingFolderSweepLoop(
  deps: WorkingFolderSweepDeps & {
    node: string;
    registry?: JobRegistry;
    onEvent?: (event: JobFailureEvent) => void;
    state?: WorkingFolderSweepState;
  }
): SupervisedLoop {
  const state = deps.state ?? createWorkingFolderSweepState();
  return new SupervisedLoop({
    name: WORKING_FOLDER_SWEEP_JOB,
    node: deps.node,
    intervalMs: WORKING_FOLDER_SWEEP_INTERVAL_MS,
    immediate: true,
    registry: deps.registry,
    onEvent: deps.onEvent,
    tick: async () => {
      await runWorkingFolderSweepTick(deps, state);
    },
  });
}
