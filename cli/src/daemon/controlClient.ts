// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * HTTP client helpers for daemon communication
 * Used by CLI commands to interact with running daemon
 */

import { logger } from "@/ui/logger";
import { configuration } from "@/configuration";
import {
  clearDaemonState,
  describeErrorKind,
  readDaemonState,
  type DaemonLocallyPersistedState,
} from "@/persistence";
import { Metadata } from "@/api/types";
import { CLI_VERSION, describeDaemonBuildSkew } from "@/version";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { isBunCompiled, projectPath } from "@/projectPath";
import { killProcess } from "@/utils/process";
import {
  carriesIdentity,
  probeDaemonIdentity,
  readReaderIdentity,
  type IdentityProbeResult,
  type IdentityVerdict,
} from "@/utils/processIdentity";

export function getInstalledCliMtimeMs(): number | undefined {
  if (isBunCompiled()) {
    try {
      return statSync(process.execPath).mtimeMs;
    } catch {
      return undefined;
    }
  }

  const packageJsonPath = join(projectPath(), "package.json");
  if (!existsSync(packageJsonPath)) {
    return undefined;
  }

  try {
    return statSync(packageJsonPath).mtimeMs;
  } catch {
    return undefined;
  }
}

async function daemonPost(
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    const errorMessage = "No daemon running, no state file found";
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage,
    };
  }

  // #4161 (R3): only a dead daemon refuses the call. `alive` and `unknown`
  // both try HTTP: the bearer token makes a wrong target harmless.
  if (probeDaemonIdentity(state).verdict === "dead") {
    const errorMessage = "Daemon is not running, file is stale";
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage,
    };
  }

  try {
    const timeout = process.env.HAPI_DAEMON_HTTP_TIMEOUT
      ? parseInt(process.env.HAPI_DAEMON_HTTP_TIMEOUT)
      : 10_000;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    // Defense-in-depth bearer token (issue #1738). The guard avoids sending
    // "Bearer undefined" against a pre-#1738 daemon state file; same-binary
    // coherence guarantees the token is present in steady state.
    if (state.controlToken) {
      headers["Authorization"] = `Bearer ${state.controlToken}`;
    }
    const response = await fetch(`http://127.0.0.1:${state.httpPort}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body || {}),
      // Mostly increased for stress test
      signal: AbortSignal.timeout(timeout),
    });

    if (!response.ok) {
      const errorMessage = `Request failed: ${path}, HTTP ${response.status}`;
      logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
      return {
        error: errorMessage,
      };
    }

    return (await response.json()) as Record<string, unknown>;
  } catch (error) {
    const errorMessage = `Request failed: ${path}, ${error instanceof Error ? error.message : "Unknown error"}`;
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage,
    };
  }
}

export async function notifyDaemonSessionStarted(
  sessionId: string,
  metadata: Metadata
): Promise<Record<string, unknown>> {
  return await daemonPost("/session-started", {
    sessionId,
    metadata,
  });
}

export async function listDaemonSessions(): Promise<Record<string, unknown>[]> {
  const result = await daemonPost("/list");
  return (result.children as Record<string, unknown>[]) || [];
}

export async function stopDaemonSession(sessionId: string): Promise<boolean> {
  const result = await daemonPost("/stop-session", { sessionId });
  return (result.success as boolean) || false;
}

export async function spawnDaemonSession(
  directory: string,
  sessionId?: string
): Promise<Record<string, unknown>> {
  const result = await daemonPost("/spawn-session", { directory, sessionId });
  return result;
}

export async function stopDaemonHttp(): Promise<void> {
  await daemonPost("/stop");
}

/**
 * Force an immediate token refresh for one account through the running daemon
 * (issue #1547). Returns the daemon's ForceRefreshReport (shaped as a plain
 * record here), or `{ error }` when no daemon is running / reachable — the CLI
 * command surfaces that as the "start the daemon" message (R7).
 */
export async function forceRefreshDaemonAccount(
  accountUuid: string
): Promise<Record<string, unknown>> {
  return await daemonPost("/force-refresh-account", { accountUuid });
}

/**
 * Query the daemon's authoritative effective active-session count (issue #1477) —
 * the SAME number the spawn gate uses: max(tracked PIDs, active tmux windows),
 * excluding dead panes / idle shells (#603/#633). Returns `{ error }` (from
 * daemonPost) when no daemon is running / reachable, so callers must guard on the
 * numeric `effectiveCount` shape.
 */
export async function getDaemonEffectiveCount(): Promise<
  Record<string, unknown>
> {
  return await daemonPost("/effective-count");
}

/**
 * Issue #4161: is this HAPI_HOME's recorded daemon alive, dead or unknown to
 * this caller (`probeDaemonIdentity`, the one identity rule)? Only `dead`
 * deletes the state file on the way, as the daemon-start paths rely on; an
 * `unknown` record (another pid namespace, EPERM with no recorded identity, an
 * unreadable /proc) is left in place, because it may be a live daemon this
 * caller cannot see (the OmniBox jail, R5). `hapi doctor` deliberately does not
 * call this (#4155 R12: a read-only probe).
 *
 * Upgrades never go through here. Since #4594 (D-4594-1 A) a running daemon of
 * any build is left in place, and the deploy flows restart the daemon's unit.
 */
export async function probeDaemonAndCleanupStaleState(): Promise<IdentityProbeResult> {
  return (await probeRecordedDaemon()).probe;
}

/** `probeDaemonAndCleanupStaleState`, as a boolean: true only for `alive`. */
export async function checkIfDaemonRunningAndCleanupStaleState(): Promise<boolean> {
  return (await probeDaemonAndCleanupStaleState()).verdict === "alive";
}

async function probeRecordedDaemon(): Promise<{
  probe: IdentityProbeResult;
  state: DaemonLocallyPersistedState | null;
}> {
  const state = await readDaemonState();
  if (!state) {
    return { probe: { verdict: "dead", reason: "no daemon record" }, state };
  }
  const probe = probeDaemonIdentity(state);
  if (probe.verdict === "unknown") {
    logger.debug(
      `[DAEMON STATE] Daemon state unverifiable (${probe.reason}); left in place`
    );
  } else if (probe.verdict === "dead") {
    // #4196 (R2): caller-neutral prefix: the CLI (`daemon start`, `hapi claude`)
    // and the daemon's start-sync both reach this.
    logger.debug(
      `[DAEMON STATE] Daemon not running (${probe.reason}), cleaning up state`
    );
    await cleanupDaemonState("stale-state cleanup");
  }
  return { probe, state };
}

/**
 * What `daemon start`, `daemon start-sync` and `hapi claude` learn about this
 * HAPI_HOME's daemon.
 */
export interface DaemonBuildSkew {
  /** A daemon process for this HAPI_HOME is alive (`verdict === "alive"`). */
  running: boolean;
  /**
   * #4161: the identity verdict, and its reason (no file content). Always set
   * by readDaemonBuildSkew; optional only so a hand-built value stays valid.
   */
  verdict?: IdentityVerdict;
  reason?: string;
  /** The live daemon's pid. */
  pid?: number;
  /** The build the live daemon recorded at boot (`startedWithCliVersion`). */
  daemonVersion?: string;
  /** This CLI's build. */
  cliVersion: string;
  /** describeDaemonBuildSkew() for a live daemon whose build differs, else null. */
  skew: string | null;
}

/**
 * Issue #4594 (D-4594-1 A): whether a daemon is live for this HAPI_HOME and which
 * build it recorded. Callers never stop or replace a live daemon because its
 * build differs; they report the skew. A state file with a dead pid is cleaned
 * up, as every daemon-start path did before.
 */
export async function readDaemonBuildSkew(): Promise<DaemonBuildSkew> {
  const cliVersion = CLI_VERSION;
  const { probe, state } = await probeRecordedDaemon();
  const { verdict, reason } = probe;
  // #4161: `unknown` is not running here. A start path then contends for the
  // daemon lock, which decides (judged with the record's identity, R7).
  if (verdict !== "alive" || !state) {
    return { running: false, verdict, reason, cliVersion, skew: null };
  }
  return {
    running: true,
    verdict,
    reason,
    pid: state.pid,
    daemonVersion: state.startedWithCliVersion,
    cliVersion,
    skew: describeDaemonBuildSkew(state.startedWithCliVersion, cliVersion),
  };
}

/**
 * Remove this HAPI_HOME's stale daemon state and lock, and log what actually
 * happened (#4196 R2): "removed", or "kept (left in place)" with the live pid or
 * the error code. Every line is path + pid/code only, because both files hold the
 * daemon's controlToken. `caller` names who asked ("daemon shutdown",
 * "stale-state cleanup"), because both the CLI and the daemon call this.
 */
export async function cleanupDaemonState(caller: string): Promise<void> {
  const prefix = `[DAEMON STATE] (${caller})`;
  try {
    const result = await clearDaemonState();
    if (result.stateRemoved) {
      logger.debug(
        `${prefix} Daemon state file removed: ${configuration.daemonStateFile}`
      );
    }
    if (result.lockRemoved) {
      logger.debug(
        `${prefix} Daemon lock file removed: ${configuration.daemonLockFile}`
      );
    }
    for (const note of result.notes) {
      logger.debug(`${prefix} ${note}`);
    }
    for (const path of result.raceLeft) {
      logger.error(
        `${prefix} Daemon file race: a concurrent starter's file was left under a stale name next to ${path}`
      );
      logger.reportCaught(
        new Error(`daemon file race left a stale-named file next to ${path}`),
        { category: "daemon-lock-race", severity: "error" }
      );
    }
  } catch (error) {
    logger.debug(
      `${prefix} Error cleaning up daemon metadata (${describeErrorKind(error)})`
    );
  }
}

/** What `hapi daemon stop` did (#4161 R4), and the line it prints. */
export interface StopDaemonResult {
  outcome:
    | "no-record"
    | "stopped"
    | "force-killed"
    | "stale"
    | "unverifiable"
    | "not-stopped";
  message: string;
}

/**
 * Issue #4161 (R4): signal only a daemon verified by identity. No record ->
 * the line says so and never that no daemon runs. A record is probed first: `dead` -> "daemon not running (stale record)" and `unknown` ->
 * "daemon state unverifiable", each with no HTTP call and no signal. `alive` ->
 * the HTTP stop, then a wait that ends when the probe reads `dead`. The force
 * kill runs only when a probe made right before it still reads `alive` from a
 * record that carries an identity: a record with one that probes `alive` has
 * matched its bootId, pidNs and pidStartTime. A legacy record (no identity, or
 * any record off Linux) gets the HTTP stop and the wait only.
 */
export async function stopDaemon(): Promise<StopDaemonResult> {
  try {
    const state = await readDaemonState();
    if (!state) {
      logger.debug("No daemon state found");
      // No record is no proof that none runs: a starting daemon holds its lock
      // before it writes its record, and an unreadable record reads as none.
      return {
        outcome: "no-record",
        message:
          "no daemon record found, so nothing was stopped; a daemon that is still starting, or whose record cannot be read, may be running",
      };
    }

    const reader = readReaderIdentity();
    const first = probeDaemonIdentity(state, reader);
    if (first.verdict === "dead") {
      logger.debug(`Not stopping daemon: ${first.reason}`);
      return { outcome: "stale", message: "daemon not running (stale record)" };
    }
    if (first.verdict === "unknown") {
      logger.debug(`Not stopping daemon: ${first.reason}`);
      return {
        outcome: "unverifiable",
        message: `daemon state unverifiable (${first.reason}); no signal was sent`,
      };
    }

    logger.debug(`Stopping daemon with PID ${state.pid}`);
    await stopDaemonHttp();
    if (await waitForDaemonDeath(state, 2000)) {
      logger.debug("Daemon stopped gracefully via HTTP");
      return { outcome: "stopped", message: "Daemon stopped" };
    }

    const last = probeDaemonIdentity(state, readReaderIdentity());
    if (last.verdict === "dead") {
      return { outcome: "stopped", message: "Daemon stopped" };
    }
    if (last.verdict !== "alive" || !carriesIdentity(state)) {
      const why =
        last.verdict === "alive"
          ? "its record carries no identity"
          : `its state is unverifiable (${last.reason})`;
      logger.debug(`Daemon did not stop; no signal sent: ${why}`);
      return {
        outcome: "not-stopped",
        message: `daemon did not stop; ${why}, so no signal was sent`,
      };
    }

    const killed = await killProcess(state.pid, true);
    logger.debug(
      killed
        ? "Force killed daemon"
        : "Daemon already dead or could not be killed"
    );
    return killed
      ? { outcome: "force-killed", message: "Daemon force-killed" }
      : {
          outcome: "not-stopped",
          message: "daemon did not stop and could not be killed",
        };
  } catch (error) {
    logger.debug("Error stopping daemon", error);
    return {
      outcome: "not-stopped",
      message: `Error stopping daemon (${describeErrorKind(error)})`,
    };
  }
}

/** Polls the identity probe until it reads `dead`; true when it did in time. */
async function waitForDaemonDeath(
  state: DaemonLocallyPersistedState,
  timeout: number
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (probeDaemonIdentity(state, readReaderIdentity()).verdict === "dead") {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}
