// SPDX-License-Identifier: AGPL-3.0-only
import {
  HARNESS_INSTALLED_MAX_AGE_MS,
  HARNESS_LATEST_MAX_AGE_MS,
} from "@hapi/protocol";

/**
 * Every freshness bound of a harness reading (issue #6549), in one place.
 *
 * Consumers:
 *   - the poll service's status read (`harnessPollService.ts` `getFreshStatus`),
 *   - the About gatherer's per-identity version cache (`metrics/aboutInfo.ts`),
 *   - the update orchestrator's allowlist age check
 *     (`selfUpdate/updateOrchestrator.ts`),
 *   - and, through `@hapi/protocol`, the web harness update card, which reads
 *     the two display bounds below to decide when to show the reading ages.
 *
 * The two display bounds are DEFINED in `shared/src/harness.ts` (so the browser
 * reads the same numbers) and only re-exported here.
 */

/**
 * Re-detect an installed version older than this, even when the binary's
 * identity is unchanged: the safety net for what the identity cannot see (a
 * wrapper script at a configured path, a version-manager shim, an npm launcher
 * whose platform binary is replaced out of band). 60 min.
 */
export const INSTALLED_MAX_AGE_MS = HARNESS_INSTALLED_MAX_AGE_MS;

/** Re-fetch a latest version older than this. 15 min. */
export const LATEST_MAX_AGE_MS = HARNESS_LATEST_MAX_AGE_MS;

/**
 * A failed attempt (detect, identity read, latest fetch, About probe) is
 * retried no sooner than this, so a broken tool is not re-run on every read.
 * A changed binary identity is always re-read at once. 5 min.
 */
export const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

/** Timeout of a latest-version fetch made on the status read path. 5 s. */
export const READ_FETCH_TIMEOUT_MS = 5_000;

/**
 * A status read's longest wait behind a busy harness lane: one read-path
 * refresh is a 10 s detect run beside a 5 s fetch. After this the read answers
 * from the stored row. 12 s.
 */
export const READ_WAIT_MS = 12_000;

/**
 * An update is refused when its latest reading is missing or older than this.
 * It equals the default daily poll interval
 * (`server/src/config/harnessPollConfig.ts`), so no target today's daily poll
 * would accept is refused, and a registry outage cannot keep a latest version
 * without limit. 24 h.
 */
export const ALLOWLIST_LATEST_MAX_AGE_MS = 24 * 60 * 60_000;
