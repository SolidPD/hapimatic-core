// SPDX-License-Identifier: AGPL-3.0-only
import { SupervisedLoop, type JobRegistry } from "@hapi/protocol";
import type {
  HarnessRegistry,
  HarnessDescriptor,
  HarnessDetectionState,
  RedactedHarnessDescriptor,
} from "@hapi/protocol";
import type { Store } from "../store";
import {
  type HarnessPollConfig,
  loadHarnessPollConfig,
  saveHarnessPollConfig,
} from "../config/harnessPollConfig";
import type { ErrorLogger } from "../logging/errorLogger";
import { toRedactedHarnessDescriptor } from "./registry";
import {
  resolveDetectBinary,
  runDetectCommand,
  fetchLatestVersion,
  fetchChangelog,
  computeUpdateAvailable,
} from "./detection";
import { readBinaryIdentity, type BinaryIdentity } from "./binaryIdentity";
import {
  INSTALLED_MAX_AGE_MS,
  LATEST_MAX_AGE_MS,
  READ_FETCH_TIMEOUT_MS,
  READ_WAIT_MS,
  RETRY_AFTER_FAILURE_MS,
} from "./freshnessBounds";

/**
 * The web-facing harness-detection status: one entry per registry descriptor,
 * each pairing the REDACTED descriptor (no privileged commands) with its
 * persisted state (or null before the first poll). This is the shape both
 * `GET /api/harness/status` and `POST /api/harness/check` return.
 */
export interface HarnessStatusResponse {
  node_id: string;
  harnesses: Array<{
    descriptor: RedactedHarnessDescriptor;
    state: HarnessDetectionState | null;
  }>;
}

/**
 * Everything the poll service needs to read a harness (#6549): binary
 * resolution, the identity of the resolved file, the detect subprocess, the two
 * fetches, the clock and a sleep. Injected WHOLE, never `Partial`, so a test
 * either supplies every member or uses `harnessDetectionFakes`
 * (`server/src/test/harnessDetectionFakes.ts`), whose unset members record the
 * call and throw. The service swallows throws by design, so a missing fake
 * would otherwise reach a real tool through `HAPI_CLAUDE_PATH`, PATH or the
 * well-known install paths. Production uses `defaultHarnessDetectionDeps`.
 */
export interface HarnessDetectionDeps {
  resolveBinary(descriptor: HarnessDescriptor): string | null;
  readIdentity(path: string): BinaryIdentity | null;
  runDetect(
    descriptor: HarnessDescriptor,
    path: string
  ): Promise<string | null>;
  fetchLatest(
    descriptor: HarnessDescriptor,
    timeoutMs?: number
  ): Promise<string | null>;
  fetchChangelog(descriptor: HarnessDescriptor): Promise<string | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The production detection deps (#6549). */
export function defaultHarnessDetectionDeps(
  claudePath?: string
): HarnessDetectionDeps {
  return {
    resolveBinary: descriptor =>
      resolveDetectBinary(descriptor, { claudePath }),
    readIdentity: path => readBinaryIdentity(path),
    runDetect: (descriptor, path) => runDetectCommand(descriptor, path),
    fetchLatest: (descriptor, timeoutMs) =>
      fetchLatestVersion(descriptor, { timeoutMs }),
    fetchChangelog: descriptor => fetchChangelog(descriptor),
    now: () => Date.now(),
    sleep: ms =>
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, ms);
        // A read's bounded wait must never keep the process alive.
        timer.unref?.();
      }),
  };
}

// ─── last_error tokens (#6549) ──────────────────────────────────────────────
// `last_error` is a `; `-joined list of these tokens. A pass replaces the
// tokens of the parts it attempted and keeps the row's tokens for the parts it
// did not attempt (see `mergeErrorTokens`).

/** The detect command failed, or the binary's identity could not be read. */
export const ERR_INSTALLED_UNDETECTED = "installed version undetected";
/** The binary's identity changed again during the single retry. */
export const ERR_BINARY_CHANGED = "binary changed during the check";
/** The detect binary does not resolve. */
export const ERR_BINARY_NOT_FOUND = "binary not found";
/** The latest-version fetch failed. */
export const ERR_LATEST_FAILED = "latest version fetch failed";
/** The changelog fetch failed. */
export const ERR_CHANGELOG_FAILED = "changelog fetch failed";
/** Prefix of an unexpected throw caught on the status read path. */
export const ERR_STATUS_REFRESH_PREFIX = "status refresh failed:";
/** Prefix of an unexpected throw caught by `detectOne`'s outer catch. */
export const ERR_DETECTION_PREFIX = "detection failed:";

const INSTALLED_TOKENS = new Set([
  ERR_INSTALLED_UNDETECTED,
  ERR_BINARY_CHANGED,
  ERR_BINARY_NOT_FOUND,
]);

type ErrorPart = "installed" | "latest" | "changelog";

function tokenPart(token: string): ErrorPart | null {
  if (INSTALLED_TOKENS.has(token)) return "installed";
  if (token === ERR_LATEST_FAILED) return "latest";
  if (token === ERR_CHANGELOG_FAILED) return "changelog";
  return null;
}

function splitTokens(lastError: string | null | undefined): string[] {
  if (!lastError) return [];
  return lastError
    .split("; ")
    .map(t => t.trim())
    .filter(t => t.length > 0);
}

/**
 * Merge this pass's error tokens with the row's (#6549 step 6). The tokens of
 * every part the pass attempted come from the pass; the row's tokens for the
 * parts it did not attempt are kept. Unrecognized row text (a caught throw, an
 * older message) is dropped only by a pass that attempted both installed and
 * latest. `extra` tokens (a caught throw's message) replace any row token with
 * the same prefix. `last_error_at` changes only when the token set changes.
 */
export function mergeErrorTokens(opts: {
  rowError: string | null | undefined;
  rowErrorAt: number | null | undefined;
  attempted: ReadonlySet<ErrorPart>;
  passTokens: readonly string[];
  extra?: string;
  now: number;
}): { last_error: string | null; last_error_at: number | null } {
  const rowTokens = splitTokens(opts.rowError);
  const dropUnrecognized =
    opts.attempted.has("installed") && opts.attempted.has("latest");
  const colon = opts.extra === undefined ? -1 : opts.extra.indexOf(":");
  const extraPrefix =
    opts.extra === undefined || colon < 0
      ? null
      : opts.extra.slice(0, colon + 1);
  const ordered: string[] = [];
  const add = (t: string) => {
    if (!ordered.includes(t)) ordered.push(t);
  };
  for (const part of ["installed", "latest", "changelog"] as const) {
    if (opts.attempted.has(part)) {
      for (const t of opts.passTokens) if (tokenPart(t) === part) add(t);
    } else {
      for (const t of rowTokens) if (tokenPart(t) === part) add(t);
    }
  }
  if (!dropUnrecognized) {
    for (const t of rowTokens) {
      if (tokenPart(t) !== null) continue;
      if (extraPrefix && t.startsWith(extraPrefix)) continue;
      add(t);
    }
  }
  if (opts.extra !== undefined) add(opts.extra);
  const last_error = ordered.length > 0 ? ordered.join("; ") : null;
  const sameSet =
    ordered.length === rowTokens.length &&
    ordered.every(t => rowTokens.includes(t));
  let last_error_at: number | null;
  if (last_error === null) last_error_at = null;
  else if (sameSet && opts.rowErrorAt != null) last_error_at = opts.rowErrorAt;
  else last_error_at = opts.now;
  return { last_error, last_error_at };
}

/** Attempt-key sentinels; a real identity key is a JSON array and starts with
 *  `[`, so these can never equal one. */
const KEY_MISS = "miss";
const KEY_NO_IDENTITY = "no-identity";

/**
 * In-memory installed-reading memo for one harness (#6549, KD2: never
 * persisted, so no home-directory path or another host's identity lands in the
 * row; the boot tick refills it). `goodKey` is the identity key of the last
 * SUCCESSFUL reading; `attemptKey` the key (or sentinel) of the last attempt.
 */
interface InstalledMemo {
  goodKey: string | null;
  attemptKey: string | null;
  ok: boolean;
  attemptAt: number;
  missSince: number | null;
}

interface Need {
  installed: boolean;
  latest: boolean;
  bin: string | null;
  idBefore: BinaryIdentity | null;
  t: number;
}

/** The outcome of one installed reading inside a pass. */
type InstalledOutcome =
  | { kind: "ok"; version: string; key: string; at: number }
  | { kind: "fail"; token: string; key: string; forceNull: boolean }
  | { kind: "miss" };

/** The outcome of one latest fetch inside a pass. */
type LatestOutcome =
  | { kind: "ok"; version: string; at: number }
  | { kind: "fail" };

interface HarnessPollServiceDeps {
  store: Store;
  registry: HarnessRegistry;
  config: HarnessPollConfig;
  /** #1775: the data dir whose settings.json holds the `harnessPoll` config.
   *  Threaded via deps (not the global `configuration` singleton the watchdog
   *  uses) so `updateConfig()` re-reads fresh + `setPollConfig()` persists — and
   *  so both stay unit-testable against a temp settings dir. */
  dataDir: string;
  nodeId: string;
  claudePath?: string;
  errorLogger?: ErrorLogger | null;
  /** #6549: the detection deps, whole. Omitted in production, which uses
   *  `defaultHarnessDetectionDeps(claudePath)`. */
  detection?: HarnessDetectionDeps;
}

/**
 * Server-side harness detection (issue #1770, fresh reads #6549). Scheduling
 * of the daily poll is owned entirely by the shared `SupervisedLoop`
 * (finally-reschedule, tick no-overlap, stall watchdog, System Jobs portal row,
 * job-death alerts) — there is NO hand-rolled timer or `setInterval` here.
 *
 * Fresh status read (#6549): `getFreshStatus()` (behind
 * `GET /api/harness/status`) re-detects a harness whose resolved binary's
 * identity (`binaryIdentity.ts`) differs from the one behind its last reading,
 * or whose installed reading is older than `INSTALLED_MAX_AGE_MS`, and
 * re-fetches a latest version older than `LATEST_MAX_AGE_MS`, before it
 * answers. With nothing changed a read costs stat calls only (no subprocess,
 * no network), and it never waits on a busy harness when it needs nothing. A
 * failed attempt is retried after `RETRY_AFTER_FAILURE_MS`, never on every
 * read. Bounds: `freshnessBounds.ts`.
 *
 * Lanes: every operation that writes one harness's row with a version (a read
 * refresh, `detectOne`) runs in that harness's lane, a promise chain that
 * serializes them; each lane body reads the row after it starts and merges and
 * writes with no await in between. A read that needs a refresh and finds the
 * lane busy waits at most `READ_WAIT_MS`, then re-checks the need once;
 * concurrent reads therefore share one refresh per harness.
 *
 * KD-8: `detectNow()` is the detection core of the loop tick and the
 * "check now" route. An unscoped call that finds a full pass running (the
 * `inFlight` guard) waits for it and reports `coalesced: true`. A scoped call
 * (`detectNow(harnessId)`, the update orchestrator's re-detection) always runs
 * a full detection after whatever is running in that harness's lane, so its
 * caller reads the version on disk now (R7). Manual checks do NOT use
 * `loop.triggerNow()` — it no-ops when the loop is not running, which would
 * break "check now" while the daily poll is disabled.
 *
 * KD-9: the loop is constructed with `enabled: config.enabled` and `start()` is
 * called UNCONDITIONALLY — when disabled it registers a `"stopped"` job row and
 * never ticks, but the service is still constructed and `detectNow()` still
 * works, so "check now" (R7) functions with the daily poll disabled. The boot
 * tick and a first GET may each detect a harness once (benign).
 *
 * R5: `detectNow`/`detectOne`/`getFreshStatus` never throw — a failed
 * detection is recorded as state (`last_error`), so a tick never trips the
 * loop's death handling. The last good installed version is kept on a failed
 * reading only while the binary's identity equals the one that produced it.
 */
export class HarnessPollService {
  private readonly store: Store;
  private readonly registry: HarnessRegistry;
  private config: HarnessPollConfig;
  private readonly dataDir: string;
  private readonly nodeId: string;
  private readonly claudePath?: string;
  private readonly errorLogger: ErrorLogger | null;
  private readonly loop: SupervisedLoop;
  private readonly detection: HarnessDetectionDeps;
  /** The running unscoped (full) pass, or null (the KD-8 guard). */
  private inFlight: Promise<void> | null = null;
  /** Per-harness lanes (#6549): the tail of each harness's operation chain. */
  private readonly lanes = new Map<string, Promise<void>>();
  /** Per-harness installed-reading memo (#6549, in memory only). */
  private readonly installedMemo = new Map<string, InstalledMemo>();
  /** Per-harness time of the last latest-version fetch attempt (#6549). */
  private readonly latestAttemptAt = new Map<string, number>();
  /** Background changelog refreshes in flight (#6549 R9). */
  private readonly background = new Set<Promise<void>>();
  /** #1775: whether the poll loop is actively ticking. Drives the enable/disable
   *  and cadence-re-arm decisions in updateConfig(). */
  private running = false;

  constructor(
    deps: HarnessPollServiceDeps,
    jobOpts?: { node?: string; jobRegistry?: JobRegistry | null }
  ) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.config = deps.config;
    this.dataDir = deps.dataDir;
    this.nodeId = deps.nodeId;
    this.claudePath = deps.claudePath;
    this.errorLogger = deps.errorLogger ?? null;
    this.detection =
      deps.detection ?? defaultHarnessDetectionDeps(deps.claudePath);

    this.loop = new SupervisedLoop({
      name: "harness-poll",
      node: jobOpts?.node ?? "standalone",
      intervalMs: this.config.pollIntervalMs,
      // Re-read live config so a runtime interval change (via #1775) takes
      // effect on the next reschedule.
      getIntervalMs: () => this.config.pollIntervalMs,
      // Run the first detection at start() (non-blocking void tick) so boot is
      // not slowed and the admin drawer has data on first load — and so there is
      // no second untracked bootstrap timer for stop() to miss.
      immediate: true,
      enabled: this.config.enabled,
      registry: jobOpts?.jobRegistry ?? undefined,
      // Wrap so the tick returns Promise<void>: detectNow now returns a coalesce
      // flag for #1775's "check now" route, which the loop tick discards.
      tick: async () => {
        await this.detectNow();
      },
    });
  }

  /** Start the poll. Called UNCONDITIONALLY (KD-9): a disabled loop registers a
   *  `"stopped"` job row and stays visible in the System Jobs portal. */
  start(): void {
    this.loop.start();
    // #1775: a loop built with enabled:false registers a "stopped" row and never
    // arms (KD-9), so `running` reflects config.enabled — not merely that start()
    // was called. Drives updateConfig()'s transition decisions.
    this.running = this.config.enabled;
  }

  /** Stop the poll (clears the loop's tick + watchdog timers, marks the row
   *  `"stopped"`). */
  stop(): void {
    this.loop.stop();
    this.running = false;
  }

  /** Snapshot of the live config (#1775) — what the settings surface displays
   *  (R5) and the read-back after a mutation. In-memory tracks on-disk truth
   *  because updateConfig() re-reads on every change. */
  getConfig(): HarnessPollConfig {
    return { ...this.config };
  }

  /**
   * Apply a config change at runtime (#1775, R1/R3). Re-reads config FRESH from
   * disk (ignoring the argument, mirroring the watchdog template — the route
   * saves first, so disk is the just-persisted truth), then reconciles:
   *   - enable/disable transition → start()/stop();
   *   - cadence change while running → RESTART the loop so the next tick arms
   *     with the new interval (KD-6, in-path bug #1). `SupervisedLoop` reads
   *     `getIntervalMs()` only when ARMING the next tick, so an already-armed
   *     tick keeps the OLD delay — without this restart, R3 fails. The
   *     stall-watchdog's own updateConfig OMITS this restart; #1775 must not copy
   *     that bug.
   */
  async updateConfig(_updates?: Partial<HarnessPollConfig>): Promise<void> {
    const old = this.config;
    this.config = await loadHarnessPollConfig(this.dataDir);

    if (this.config.enabled && !this.running) {
      // Enable transition. Caveat (inherited from #1770's constructor-frozen
      // loop, KD-6): a loop BUILT with enabled:false at boot cannot be armed at
      // runtime — this start() is a no-op in the narrow booted-disabled →
      // runtime-enable case. The v1 cadence-only UI never triggers it; a full
      // fix belongs to #1770's loop design (out of #1775's scope).
      this.start();
    } else if (!this.config.enabled && this.running) {
      this.stop();
    } else if (
      this.running &&
      this.config.pollIntervalMs !== old.pollIntervalMs
    ) {
      // Cadence changed while running → re-arm at the new interval (KD-6/R3).
      // Use the loop directly (not this.stop()/start()) so `running` stays true
      // throughout. Note: #1770's loop is immediate:true, so this restart also
      // fires one immediate (benign, read-only, bounded) re-detection.
      this.loop.stop();
      this.loop.start();
    }
  }

  /**
   * Persist a cadence/enable change, then apply it live without a server restart
   * (#1775, R2/R3). Returns the resolved on-disk config (save-then-read-back —
   * the response reflects exactly what will run, including any minimum clamp).
   */
  async setPollConfig(
    updates: Partial<HarnessPollConfig>
  ): Promise<HarnessPollConfig> {
    await saveHarnessPollConfig(this.dataDir, updates);
    await this.updateConfig();
    return this.getConfig();
  }

  /**
   * The shared detection core (KD-8) — PUBLIC, called by the loop tick, the
   * "check now" route and the update orchestrator. Works regardless of loop
   * state (KD-9). Never throws (R5).
   *
   * Unscoped (the tick and "check now"): when a full pass is already running,
   * wait for it and return `coalesced: true` without a redundant pass (#1775
   * R4: the UI says "a check is already running"). Otherwise run every
   * registry entry through its lane in turn.
   *
   * Scoped (`harnessId`, #6549 R7): ALWAYS run a full detection of that
   * harness, queued after whatever is already running in its lane, and never
   * return early, so the caller (the update orchestrator, before it reads the
   * row and after it applies an update) reads the version on disk now.
   */
  async detectNow(harnessId?: string): Promise<{ coalesced: boolean }> {
    if (harnessId !== undefined) {
      const descriptor = this.registry.find(d => d.id === harnessId);
      if (descriptor) {
        await this.enqueue(descriptor.id, () => this.detectOne(descriptor));
      }
      return { coalesced: false };
    }
    if (this.inFlight) {
      await this.inFlight;
      return { coalesced: true };
    }
    const pass = (async () => {
      for (const descriptor of this.registry) {
        await this.enqueue(descriptor.id, () => this.detectOne(descriptor));
      }
    })();
    this.inFlight = pass;
    try {
      await pass;
    } finally {
      if (this.inFlight === pass) this.inFlight = null;
    }
    return { coalesced: false };
  }

  /**
   * The current web-facing status: the redacted descriptor + persisted state for
   * every registry entry. Redaction happens HERE (server-side, next to the
   * registry) so the route cannot accidentally leak a command (R6), and the
   * state getters never carry `changelog_text`. Synchronous: the stored
   * snapshot, with no refresh (see `getFreshStatus`). `prior_version` is the
   * version "go back" leads to, read from the audit rows (#6553).
   */
  getStatus(): HarnessStatusResponse {
    return {
      node_id: this.nodeId,
      harnesses: this.registry.map(descriptor => ({
        descriptor: toRedactedHarnessDescriptor(descriptor),
        state: this.withWayBack(
          this.store.harness.getDetectionState(this.nodeId, descriptor.id)
        ),
      })),
    };
  }

  /**
   * The same answer the update orchestrator acts on (`AuditStore.wayBack`), so
   * the page offers what "go back" will do, and stops offering it once it was
   * taken (#6553, F4). When the rows cannot be read, the stored slot stays: the
   * status page must not fail because of them.
   */
  private withWayBack(
    state: HarnessDetectionState | null
  ): HarnessDetectionState | null {
    if (state === null) return null;
    try {
      return {
        ...state,
        prior_version: this.store.audit.wayBack(
          state.node_id,
          state.harness_id,
          {
            version: state.installed_version,
            checkedAt: state.installed_checked_at ?? null,
          },
          state.prior_version
        ),
      };
    } catch (err) {
      this.warn(
        `[harness-poll] ${state.harness_id}: the way back was not read from the audit rows: ${err instanceof Error ? err.message : String(err)}`
      );
      return state;
    }
  }

  /**
   * The status after a fresh read (#6549): every harness whose binary changed
   * or whose reading is past its bound is refreshed first (in parallel), then
   * the stored snapshot is returned. Never throws: a refresh that throws is
   * logged and recorded in that harness's `last_error`.
   */
  async getFreshStatus(): Promise<HarnessStatusResponse> {
    await Promise.all(this.registry.map(d => this.refreshForRead(d)));
    return this.getStatus();
  }

  /** Test seam (#6549): resolves when every background changelog refresh has
   *  settled. */
  async _backgroundIdleForTests(): Promise<void> {
    while (this.background.size > 0) {
      await Promise.allSettled([...this.background]);
    }
  }

  // ─── lanes ────────────────────────────────────────────────────────────────

  /**
   * Run `op` in harness `id`'s lane, after every operation already queued
   * there. The busy check a reader makes and this enqueue have no await
   * between them, and the entry is removed on settle only while it is still
   * the tail.
   */
  private enqueue(id: string, op: () => Promise<void>): Promise<void> {
    const prev = this.lanes.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(op);
    this.lanes.set(id, next);
    const clear = () => {
      if (this.lanes.get(id) === next) this.lanes.delete(id);
    };
    next.then(clear, clear);
    return next;
  }

  // ─── the fresh read ───────────────────────────────────────────────────────

  /**
   * Whether a read must refresh this harness (#6549 step 5). Stat calls only:
   * resolve the binary and read its identity; no subprocess, no network.
   */
  private computeNeed(descriptor: HarnessDescriptor): Need {
    const d = this.detection;
    const t = d.now();
    const row = this.store.harness.getDetectionState(
      this.nodeId,
      descriptor.id
    );
    const memo = this.installedMemo.get(descriptor.id);
    const bin = d.resolveBinary(descriptor);
    let idBefore: BinaryIdentity | null = null;
    // A failed attempt (a miss, an unreadable identity, a failed detect) is
    // held for RETRY_AFTER_FAILURE_MS; a good one for INSTALLED_MAX_AGE_MS. A
    // changed identity (or a binary that resolves again) refreshes at once.
    const held = (key: string): boolean =>
      memo !== undefined &&
      memo.attemptKey === key &&
      t - memo.attemptAt <
        (memo.ok ? INSTALLED_MAX_AGE_MS : RETRY_AFTER_FAILURE_MS);
    let installed: boolean;
    if (bin === null) {
      installed = !held(KEY_MISS);
    } else {
      idBefore = d.readIdentity(bin);
      installed = !held(idBefore === null ? KEY_NO_IDENTITY : idBefore.key);
    }
    const lastAttempt = this.latestAttemptAt.get(descriptor.id);
    const latestStale =
      row?.latest_checked_at == null ||
      row.latest_version == null ||
      t - row.latest_checked_at >= LATEST_MAX_AGE_MS;
    const latest =
      latestStale &&
      (lastAttempt === undefined || t - lastAttempt >= RETRY_AFTER_FAILURE_MS);
    return { installed, latest, bin, idBefore, t };
  }

  /**
   * One harness's part of a fresh read (#6549 step 5). Need first: a harness
   * that needs nothing answers at once, even while its lane is busy.
   */
  private async refreshForRead(descriptor: HarnessDescriptor): Promise<void> {
    try {
      let need = this.computeNeed(descriptor);
      if (!need.installed && !need.latest) return;
      const lane = this.lanes.get(descriptor.id);
      if (lane) {
        const outcome = await Promise.race([
          lane.then(
            () => "lane" as const,
            () => "lane" as const
          ),
          this.detection.sleep(READ_WAIT_MS).then(() => "timeout" as const),
        ]);
        // Timed out: answer from the stored row; the lane's own writer
        // updates it.
        if (outcome === "timeout") return;
        need = this.computeNeed(descriptor);
        if (!need.installed && !need.latest) return;
      }
      await this.enqueue(descriptor.id, () => this.readRefresh(descriptor));
    } catch (err) {
      this.recordCaughtError(
        descriptor,
        ERR_STATUS_REFRESH_PREFIX,
        err,
        "warn"
      );
    }
  }

  /**
   * The lane body of a read refresh. The need is computed again inside the
   * lane, so a refresh queued behind another one that already did the work
   * does nothing.
   */
  private async readRefresh(descriptor: HarnessDescriptor): Promise<void> {
    const need = this.computeNeed(descriptor);
    if (!need.installed && !need.latest) return;
    const rowBefore = this.store.harness.getDetectionState(
      this.nodeId,
      descriptor.id
    );
    const [installed, latest] = await Promise.all([
      need.installed
        ? this.readInstalled(descriptor, need.bin, need.idBefore)
        : Promise.resolve(null),
      need.latest
        ? this.readLatest(descriptor, READ_FETCH_TIMEOUT_MS)
        : Promise.resolve(null),
    ]);
    const merged = this.mergeAndWrite(descriptor, {
      t: need.t,
      installed,
      latest,
      changelog: undefined,
    });
    if (merged.passTokens.length > 0 && merged.errorChanged) {
      this.warn(
        `[harness-poll] ${descriptor.id}: ${merged.passTokens.join("; ")}`
      );
    }
    // R9: a changed latest version refreshes the cached changelog in the
    // background, outside the lane, without delaying the response.
    if (
      latest?.kind === "ok" &&
      latest.version !== (rowBefore?.latest_version ?? null)
    ) {
      this.startBackgroundChangelog(descriptor);
    }
  }

  // ─── the two readings ─────────────────────────────────────────────────────

  /**
   * Read the installed version (#6549). A missing binary is a miss (no
   * subprocess); an unreadable identity is a failed attempt (no subprocess).
   * Otherwise run the detect command, then re-read the identity: a change
   * during the run retries the detect ONCE against the new identity, and a
   * second change fails with `binary changed during the check`.
   */
  private async readInstalled(
    descriptor: HarnessDescriptor,
    bin: string | null,
    idBefore: BinaryIdentity | null
  ): Promise<InstalledOutcome> {
    const d = this.detection;
    if (bin === null) return { kind: "miss" };
    if (idBefore === null) {
      return {
        kind: "fail",
        token: ERR_INSTALLED_UNDETECTED,
        key: KEY_NO_IDENTITY,
        forceNull: false,
      };
    }
    let before: BinaryIdentity = idBefore;
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = await d.runDetect(descriptor, bin);
      const at = d.now();
      const after = d.readIdentity(bin);
      if (after === null) {
        return {
          kind: "fail",
          token: ERR_INSTALLED_UNDETECTED,
          key: KEY_NO_IDENTITY,
          forceNull: false,
        };
      }
      if (after.key === before.key) {
        return version !== null
          ? { kind: "ok", version, key: after.key, at }
          : {
              kind: "fail",
              token: ERR_INSTALLED_UNDETECTED,
              key: after.key,
              forceNull: false,
            };
      }
      if (attempt === 1) {
        return {
          kind: "fail",
          token: ERR_BINARY_CHANGED,
          key: after.key,
          forceNull: true,
        };
      }
      before = after;
    }
    // Unreachable: the loop returns on its second pass.
    return {
      kind: "fail",
      token: ERR_BINARY_CHANGED,
      key: KEY_NO_IDENTITY,
      forceNull: true,
    };
  }

  private async readLatest(
    descriptor: HarnessDescriptor,
    timeoutMs?: number
  ): Promise<LatestOutcome> {
    const d = this.detection;
    const version = await d.fetchLatest(descriptor, timeoutMs);
    const at = d.now();
    return version !== null ? { kind: "ok", version, at } : { kind: "fail" };
  }

  // ─── merge and write (#6549 step 6) ───────────────────────────────────────

  /**
   * The one merge-and-write both writers of a harness's row pass through (the
   * read path and `detectOne`); the hook point for #4010's out-of-band version
   * change detection. Reads the row and writes it with no await in between.
   * `installed` / `latest` null = not attempted this pass; `changelog`
   * undefined = not attempted, otherwise the fetched text or null.
   */
  private mergeAndWrite(
    descriptor: HarnessDescriptor,
    pass: {
      t: number;
      installed: InstalledOutcome | null;
      latest: LatestOutcome | null;
      changelog: string | null | undefined;
    }
  ): { passTokens: string[]; errorChanged: boolean } {
    const d = this.detection;
    const row = this.store.harness.getDetectionState(
      this.nodeId,
      descriptor.id
    );
    const memo = this.installedMemo.get(descriptor.id);
    const attempted = new Set<ErrorPart>();
    const passTokens: string[] = [];

    // Installed.
    let installedVersion = row?.installed_version ?? null;
    let installedCheckedAt: number | undefined;
    let nextMemo: InstalledMemo | undefined = memo;
    const o = pass.installed;
    if (o !== null) {
      attempted.add("installed");
      if (o.kind === "ok") {
        installedVersion = o.version;
        installedCheckedAt = o.at;
        nextMemo = {
          goodKey: o.key,
          attemptKey: o.key,
          ok: true,
          attemptAt: o.at,
          missSince: null,
        };
      } else if (o.kind === "fail") {
        // Keep the last good value only for the binary that produced it
        // (XR-1 D2); a changed or unknown identity reads as not installed.
        const keep =
          !o.forceNull && memo?.goodKey != null && memo.goodKey === o.key;
        if (!keep) installedVersion = null;
        passTokens.push(o.token);
        nextMemo = {
          goodKey: memo?.goodKey ?? null,
          attemptKey: o.key,
          ok: false,
          attemptAt: pass.t,
          missSince: null,
        };
      } else {
        // Miss rule (R5): keep the row's value with the error until the miss
        // has lasted RETRY_AFTER_FAILURE_MS, then record not installed.
        const missSince = memo?.missSince ?? pass.t;
        if (pass.t - missSince >= RETRY_AFTER_FAILURE_MS)
          installedVersion = null;
        passTokens.push(ERR_BINARY_NOT_FOUND);
        nextMemo = {
          goodKey: memo?.goodKey ?? null,
          attemptKey: KEY_MISS,
          ok: false,
          attemptAt: pass.t,
          missSince,
        };
      }
    }

    // Latest.
    let latestVersion = row?.latest_version ?? null;
    let latestCheckedAt: number | undefined;
    if (pass.latest !== null) {
      attempted.add("latest");
      if (pass.latest.kind === "ok") {
        latestVersion = pass.latest.version;
        latestCheckedAt = pass.latest.at;
      } else {
        passTokens.push(ERR_LATEST_FAILED);
      }
    }

    // Changelog (detectOne only).
    if (pass.changelog !== undefined) {
      attempted.add("changelog");
      if (pass.changelog === null) passTokens.push(ERR_CHANGELOG_FAILED);
    }

    const now = d.now();
    const merged = mergeErrorTokens({
      rowError: row?.last_error,
      rowErrorAt: row?.last_error_at,
      attempted,
      passTokens,
      now,
    });
    this.store.harness.upsertDetectionState({
      node_id: this.nodeId,
      harness_id: descriptor.id,
      installed_version: installedVersion,
      latest_version: latestVersion,
      update_available: computeUpdateAvailable(installedVersion, latestVersion),
      // null keeps the stored text (COALESCE in the store).
      changelog_text: pass.changelog ?? null,
      last_checked_at: now,
      last_error: merged.last_error,
      last_error_at: merged.last_error_at,
      installed_checked_at: installedCheckedAt,
      latest_checked_at: latestCheckedAt,
    });

    // The write landed: record the attempts.
    if (nextMemo !== undefined) this.installedMemo.set(descriptor.id, nextMemo);
    if (pass.latest !== null) {
      this.latestAttemptAt.set(
        descriptor.id,
        pass.latest.kind === "ok" ? pass.latest.at : pass.t
      );
    }
    return {
      passTokens,
      errorChanged: merged.last_error_at !== (row?.last_error_at ?? null),
    };
  }

  // ─── background changelog (#6549 R9) ──────────────────────────────────────

  private startBackgroundChangelog(descriptor: HarnessDescriptor): void {
    const job = this.refreshChangelog(descriptor);
    this.background.add(job);
    void job.finally(() => this.background.delete(job));
  }

  private async refreshChangelog(descriptor: HarnessDescriptor): Promise<void> {
    try {
      const text = await this.detection.fetchChangelog(descriptor);
      if (text === null) {
        this.warn(
          `[harness-poll] ${descriptor.id}: changelog refresh failed; keeping the cached text`
        );
        this.recordChangelogFailure(descriptor);
        return;
      }
      this.store.harness.setChangelogText(this.nodeId, descriptor.id, text);
      const row = this.store.harness.getDetectionState(
        this.nodeId,
        descriptor.id
      );
      if (row && splitTokens(row.last_error).includes(ERR_CHANGELOG_FAILED)) {
        const merged = mergeErrorTokens({
          rowError: row.last_error,
          rowErrorAt: row.last_error_at,
          attempted: new Set<ErrorPart>(["changelog"]),
          passTokens: [],
          now: this.detection.now(),
        });
        this.store.harness.setLastError(
          this.nodeId,
          descriptor.id,
          merged.last_error,
          merged.last_error_at
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.warn(
        `[harness-poll] ${descriptor.id}: changelog refresh failed: ${message}`
      );
      this.recordChangelogFailure(descriptor);
    }
  }

  /**
   * #6549 FR-1 (plan adjustment 9): a failed background changelog refresh
   * records the same `changelog fetch failed` token that detectOne records, so
   * the failure shows on the card instead of only in the server log. The read
   * path does not retry it; the daily pass and Check now do. Never throws.
   */
  private recordChangelogFailure(descriptor: HarnessDescriptor): void {
    try {
      const row = this.store.harness.getDetectionState(
        this.nodeId,
        descriptor.id
      );
      if (!row) return;
      const merged = mergeErrorTokens({
        rowError: row.last_error,
        rowErrorAt: row.last_error_at,
        attempted: new Set<ErrorPart>(["changelog"]),
        passTokens: [ERR_CHANGELOG_FAILED],
        now: this.detection.now(),
      });
      if (
        merged.last_error === row.last_error &&
        merged.last_error_at === row.last_error_at
      ) {
        return;
      }
      this.store.harness.setLastError(
        this.nodeId,
        descriptor.id,
        merged.last_error,
        merged.last_error_at
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.warn(
        `[harness-poll] ${descriptor.id}: recording the changelog failure failed: ${message}`
      );
    }
  }

  // ─── detectOne ────────────────────────────────────────────────────────────

  /**
   * Detect one harness and persist its state (the tick, "check now" and the
   * scoped re-detection; always called inside the harness's lane). Every
   * reading is attempted: installed (with the identity before/after rule and
   * one retry), latest and changelog. Each timestamp is taken when its reading
   * lands. Total + non-throwing (R5).
   */
  private async detectOne(descriptor: HarnessDescriptor): Promise<void> {
    try {
      const d = this.detection;
      const t = d.now();
      const bin = d.resolveBinary(descriptor);
      const idBefore = bin === null ? null : d.readIdentity(bin);
      const [installed, latest, changelog] = await Promise.all([
        this.readInstalled(descriptor, bin, idBefore),
        this.readLatest(descriptor),
        d.fetchChangelog(descriptor),
      ]);
      const merged = this.mergeAndWrite(descriptor, {
        t,
        installed,
        latest,
        changelog,
      });
      if (merged.passTokens.length > 0) {
        this.errorLogger?.warn(
          `[harness-poll] ${descriptor.id}: ${merged.passTokens.join("; ")}`,
          { category: "harness-poll" }
        );
      }
    } catch (err) {
      // Defense-in-depth (R5): the detection deps swallow their own errors;
      // this catches an unexpected throw (e.g. a store failure) so a tick never
      // dies. It writes only last_error / last_error_at, so every version, the
      // update flag and the timestamps stay as they were.
      this.recordCaughtError(descriptor, ERR_DETECTION_PREFIX, err, "error");
    }
  }

  // ─── catch paths and logging ──────────────────────────────────────────────

  /**
   * Record an unexpected throw (#6549): log it, then write the
   * `<prefix> <message>` token into `last_error` (merged with the row's
   * tokens) through `setLastError`, which touches no version. Never throws.
   */
  private recordCaughtError(
    descriptor: HarnessDescriptor,
    prefix: string,
    err: unknown,
    level: "warn" | "error"
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    const line = `[harness-poll] ${descriptor.id} ${prefix} ${message}`;
    if (level === "error") {
      if (this.errorLogger) {
        this.errorLogger.error(line, { category: "harness-poll" });
      } else {
        console.error(line);
      }
    } else {
      this.warn(line);
    }
    try {
      const now = this.safeNow();
      // Hold the next attempt for the retry interval, so a throwing refresh
      // is not re-run on every read.
      const memo = this.installedMemo.get(descriptor.id);
      this.installedMemo.set(descriptor.id, {
        goodKey: memo?.goodKey ?? null,
        attemptKey: this.currentAttemptKey(descriptor),
        ok: false,
        attemptAt: now,
        missSince: memo?.missSince ?? null,
      });
      this.latestAttemptAt.set(descriptor.id, now);
      const row = this.store.harness.getDetectionState(
        this.nodeId,
        descriptor.id
      );
      const token = `${prefix} ${message}`;
      if (!row) {
        // No row yet: create one, so the error still reaches the payload.
        // There is no earlier version to preserve.
        this.store.harness.upsertDetectionState({
          node_id: this.nodeId,
          harness_id: descriptor.id,
          installed_version: null,
          latest_version: null,
          update_available: false,
          last_checked_at: now,
          last_error: token,
          last_error_at: now,
        });
        return;
      }
      const merged = mergeErrorTokens({
        rowError: row.last_error,
        rowErrorAt: row.last_error_at,
        attempted: new Set<ErrorPart>(),
        passTokens: [],
        extra: token,
        now,
      });
      this.store.harness.setLastError(
        this.nodeId,
        descriptor.id,
        merged.last_error,
        merged.last_error_at
      );
    } catch (recordErr) {
      // The store itself is broken: the throw above is already logged.
      const m =
        recordErr instanceof Error ? recordErr.message : String(recordErr);
      console.error(
        `[harness-poll] ${descriptor.id}: could not record the error: ${m}`
      );
    }
  }

  /** The attempt key of the binary on disk now (for the retry hold after a
   *  caught throw), or null when it cannot be read. Never throws. */
  private currentAttemptKey(descriptor: HarnessDescriptor): string | null {
    try {
      const bin = this.detection.resolveBinary(descriptor);
      if (bin === null) return KEY_MISS;
      return this.detection.readIdentity(bin)?.key ?? KEY_NO_IDENTITY;
    } catch {
      return null;
    }
  }

  private safeNow(): number {
    try {
      return this.detection.now();
    } catch {
      return Date.now();
    }
  }

  private warn(message: string): void {
    if (this.errorLogger) {
      this.errorLogger.warn(message, { category: "harness-poll" });
    } else {
      console.warn(message);
    }
  }
}
