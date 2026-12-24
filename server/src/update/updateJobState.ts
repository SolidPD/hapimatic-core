// SPDX-License-Identifier: AGPL-3.0-only
import path from "node:path";
import {
  inOwnFolder,
  NotOwnPlaceError,
  type OwnFolder,
  readOwnFile,
  replaceOwnFile,
} from "@hapi/protocol/ownFolder";

/**
 * Durable two-phase-updater lifecycle state (issue #3057).
 *
 * The update flow (the gear badge and the drawer banner, #3277) needs one
 * truthful source of "where is the update right now" that survives the server restarting itself mid-apply. That
 * state lives in `<HAPI_HOME>/staged-update/job.json`, written atomically by
 * BOTH the server (the initial `staging`/`applying` transition, so the UI
 * reflects the phase the instant a POST returns) and `scripts/update-hapimatic.sh`
 * (the durable `ready`/`succeeded`/`failed` transitions the shell alone can
 * prove, since only it fetches, verifies, swaps, restarts, and health-checks).
 *
 * HTTP 202 from `POST /update-stage` or `/update-trigger` means only that
 * `systemd-run` accepted a detached updater — NOT that staging or apply finished.
 * The client keys "staging spinner", "open the confirm dialog" (`ready`), and
 * "terminal reload" (`succeeded`) off THIS record, never off a resolved mutation
 * (issue #3057 R2/R3/R5, expert-review S-1).
 *
 * Reads are fail-safe (a missing/corrupt/foreign-schema file returns null — a
 * bad marker must never strand a phantom phase), mirroring `readMarker` /
 * `readDeferral`. Writes are temp-file + atomic rename so a killed writer never
 * leaves a torn record a concurrent reader could parse. Both go through the opened
 * folder (#7627), so what a link there leads to is neither read nor written.
 */

export type UpdatePhase =
  | "available"
  | "staging"
  | "ready"
  | "applying"
  | "succeeded"
  | "failed";

export interface UpdateJobState {
  schemaVersion: 1;
  phase: UpdatePhase;
  /** The version being staged/applied — pins the record to one target. */
  targetVersion: string;
  /** The systemd-run transient unit name that owns this job (null before launch). */
  jobId: string | null;
  /** ISO 8601 of the last transition. */
  updatedAt: string;
  /** Machine-readable sanitized failure code (never secrets/raw updater output). */
  errorCode?: string;
  /** True when a failed apply was rolled back to the prior binary. */
  rollback?: boolean;
}

/** The folder of the update's records, shared with `deferredApply.ts`. */
const UPDATE_DIR = "staged-update";
const JOB_FILE = "job.json";

/** Places a read met as a link, or as no file, and named; once, because a timer reads (#7627). */
const toldPlaces = new Set<string>();

/** The text of the update record `name`; null when there is none to use. */
export function readUpdateRecord(dataDir: string, name: string): string | null {
  const folder = path.join(dataDir, UPDATE_DIR);
  let refused: NotOwnPlaceError | null = null;
  let text: string | null = null;
  try {
    text = inOwnFolder(dataDir, [UPDATE_DIR], f => readOwnFile(f, name));
  } catch (error) {
    if (error instanceof NotOwnPlaceError) refused = error;
  }
  for (const place of [folder, path.join(folder, name)]) {
    if (refused?.place !== place) toldPlaces.delete(place);
  }
  if (refused && !toldPlaces.has(refused.place)) {
    toldPlaces.add(refused.place);
    console.warn(`[update] ${refused.message}`);
  }
  return text;
}

/** Act in the folder of the update's records; `make` makes it with the default mode. */
export function inUpdateFolder(
  dataDir: string,
  act: (folder: OwnFolder) => void,
  make: boolean
): void {
  inOwnFolder(dataDir, [UPDATE_DIR], act, make ? 0o777 : false);
}

/**
 * TTL after which a record still in an ACTIVE phase (`staging`/`applying`) is
 * treated as expired by `readJobState` — the staleness self-heal for issue #3737.
 * 15 min is far larger than the realistic stage/apply duration (OCI binary fetch +
 * sha256/size/signature verify + atomic swap + restart + health-check, typically
 * < 2-3 min), so a legitimately in-progress apply is never expired, while a stranded
 * `applying` (the 13-day mb1 jam) self-heals to a terminal `failed` on the next read.
 * Only `isActivePhase` records are subject to it; a `ready` staged binary persists
 * indefinitely (a user may confirm the restart hours/days later).
 */
export const STALE_ACTIVE_TTL_MS = 15 * 60 * 1000;

const VALID_PHASES: ReadonlySet<UpdatePhase> = new Set<UpdatePhase>([
  "available",
  "staging",
  "ready",
  "applying",
  "succeeded",
  "failed",
]);

/**
 * Read the durable job-state record. Returns null on missing / malformed /
 * unknown-schema / unknown-phase (fail-safe — a corrupt record must never strand
 * a phantom phase). A `jobId` of `null` is valid; only string-or-null passes.
 *
 * Staleness self-heal (issue #3737): a record still in an ACTIVE phase
 * (`staging`/`applying`) whose `updatedAt` is older than `ttlMs` is returned as a
 * synthesized terminal `failed` (errorCode `stale_timeout`) — transient and
 * read-only, the on-disk record is untouched. This un-jams a stranded `applying`
 * (the mb1 outage) so `/api/update-status` re-exposes the genuine available update,
 * the mutating routes stop 409'ing, and the DeferredApplyWatcher's terminal-phase
 * check self-clears a stuck deferral. A `ready`/terminal/`available` record is never
 * expired; an unparseable `updatedAt` is treated as NOT stale. `opts.now`/`opts.ttlMs`
 * are injectable for deterministic tests (defaults: `Date.now()` / `STALE_ACTIVE_TTL_MS`).
 */
export function readJobState(
  dataDir: string,
  opts?: { now?: number; ttlMs?: number }
): UpdateJobState | null {
  try {
    const raw = readUpdateRecord(dataDir, JOB_FILE);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<UpdateJobState>;
    if (parsed.schemaVersion !== 1) return null;
    if (
      typeof parsed.phase !== "string" ||
      !VALID_PHASES.has(parsed.phase as UpdatePhase)
    ) {
      return null;
    }
    if (typeof parsed.targetVersion !== "string") return null;
    if (typeof parsed.updatedAt !== "string") return null;
    if (
      parsed.jobId !== null &&
      parsed.jobId !== undefined &&
      typeof parsed.jobId !== "string"
    ) {
      return null;
    }
    const job: UpdateJobState = {
      schemaVersion: 1,
      phase: parsed.phase as UpdatePhase,
      targetVersion: parsed.targetVersion,
      jobId: parsed.jobId ?? null,
      updatedAt: parsed.updatedAt,
      ...(typeof parsed.errorCode === "string"
        ? { errorCode: parsed.errorCode }
        : {}),
      ...(parsed.rollback === true ? { rollback: true } : {}),
    };
    // #3737 defect #3: staleness self-heal for a stranded ACTIVE-phase record. A
    // real stage/apply lands a terminal phase within minutes, so an active record
    // older than the TTL means the writer died mid-flight — treat it as a terminal
    // `failed` on read (transient; disk untouched) so a stranded `applying` can never
    // jam the updater forever. `ready`/terminal/`available` records are unaffected;
    // an unparseable `updatedAt` falls through as NOT stale.
    if (isActivePhase(job.phase)) {
      const now = opts?.now ?? Date.now();
      const ttlMs = opts?.ttlMs ?? STALE_ACTIVE_TTL_MS;
      const updatedMs = Date.parse(job.updatedAt);
      if (!Number.isNaN(updatedMs) && now - updatedMs > ttlMs) {
        return {
          schemaVersion: 1,
          phase: "failed",
          targetVersion: job.targetVersion,
          jobId: job.jobId,
          updatedAt: job.updatedAt,
          errorCode: "stale_timeout",
        };
      }
    }
    return job;
  } catch {
    return null;
  }
}

/**
 * Write (overwrite) the job-state record via temp-file + atomic rename. The
 * server uses this for the initial `staging`/`applying` transition so the UI
 * reflects the phase before the shell's own writes land; the shell owns the
 * durable `ready`/`succeeded`/`failed` transitions.
 */
export function writeJobState(dataDir: string, state: UpdateJobState): void {
  const text = JSON.stringify(state, null, 2);
  inUpdateFolder(dataDir, f => replaceOwnFile(f, JOB_FILE, text), true);
}

/** A phase in which a stage/apply process is actively running (409-worthy). */
export function isActivePhase(phase: UpdatePhase): boolean {
  return phase === "staging" || phase === "applying";
}

/**
 * True when `job` is a `ready` staged record for exactly `targetVersion` — the
 * precondition `POST /update-trigger` requires before launching an apply.
 */
export function isReadyForTarget(
  job: UpdateJobState | null,
  targetVersion: string
): boolean {
  return (
    job !== null && job.phase === "ready" && job.targetVersion === targetVersion
  );
}
