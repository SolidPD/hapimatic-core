// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The CLI's own build version (issue #4594).
 *
 * `cli/package.json` has carried the upstream "0.6.0" since 2026-01-05 and is
 * never bumped: scripts/version-bump.ts writes only the ROOT package.json and
 * server/src/version.generated.ts. The server half of the same binary already
 * reads the real version from that generated file, which `build:single-exe`
 * regenerates from the root package.json and version-bump.ts commits beside it.
 * The CLI reads the same file, so `hapi --version`, `hapi doctor`, the machine
 * and session metadata and daemon.state.json all name the build that is running.
 * Always take the version from here, never from cli/package.json.
 */
import {
  compareBuildVersions,
  LEGACY_RECORD_CLI_VERSION,
} from "@hapi/protocol";
import { VERSION, VERSION_TIMESTAMP } from "../../server/src/version.generated";

export const CLI_VERSION: string = VERSION;
export const CLI_VERSION_TIMESTAMP: string = VERSION_TIMESTAMP;

// Issue #6800: the build order moved to shared, so the server's sign-in warning
// and the CLI's shared-chain detector use the same rule.
export { compareBuildVersions } from "@hapi/protocol";

/**
 * Issue #7602: the version fields of this daemon's record, for every writer of
 * it. The old field says 0.6.0 so that old programs leave this daemon alone; the
 * real build is beside it. Always keep the file's time out of here: the oldest
 * programs compare it first (`oldProgramRecord.test.ts` pins both).
 */
export function daemonRecordVersionFields(): {
  startedWithCliVersion: string;
  buildVersion: string;
} {
  return {
    startedWithCliVersion: LEGACY_RECORD_CLI_VERSION,
    buildVersion: CLI_VERSION,
  };
}

/**
 * The line `hapi doctor` and `daemon start` print when the running daemon
 * recorded a different build from this CLI's, or null when they match or the
 * daemon recorded no version.
 *
 * D-4594-1 (ruled A, 2026-10-03): a build difference is REPORTED, never acted on.
 * No CLI command stops or replaces a running daemon because of it; the deploy
 * flows restart the daemon's unit, and that stays the only upgrade path.
 */
export function describeDaemonBuildSkew(
  daemonVersion: string | null | undefined,
  cliVersion: string = CLI_VERSION
): string | null {
  if (!daemonVersion || daemonVersion === cliVersion) {
    return null;
  }
  const order = compareBuildVersions(daemonVersion, cliVersion);
  if (order !== null && order < 0) {
    return `the daemon runs an older build (${daemonVersion}) than this CLI (${cliVersion}) — restart its unit to run this build`;
  }
  if (order !== null && order > 0) {
    return `the daemon runs a newer build (${daemonVersion}) than this CLI (${cliVersion}) — this CLI binary is older than the one the daemon started from`;
  }
  return `the daemon's build (${daemonVersion}) differs from this CLI's (${cliVersion}) — restart its unit to run this build`;
}

/**
 * #5103: the "Build skew: …" line `daemon start`, `daemon start-sync` and
 * `hapi claude` report for a live daemon whose build differs, or null.
 */
export function formatDaemonBuildSkew(daemon: {
  running: boolean;
  skew: string | null;
}): string | null {
  return daemon.running && daemon.skew ? `Build skew: ${daemon.skew}` : null;
}
