// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SupervisedLoop, type JobRegistry } from "@hapi/protocol";
import { resolveAgentBinary } from "@hapi/protocol/agentBinary";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import {
  inOwnFolder,
  NotOwnPlaceError,
  removeEmptyFoldersInTurns,
  ToldPlaces,
  type OwnFolder,
} from "@hapi/protocol/ownFolder";
import { readVmTier } from "@hapi/protocol/tenantMode";
import {
  ARCHIVE_HANDOFF_META_FILE,
  ARCHIVE_STATE_FRESH_MS,
  ARCHIVE_INBOX_DIR,
  ArchiveHandoffMetaSchema,
  archiveRetentionDays,
  claudeVersionSupportsRetention,
  parseArchiveState,
  parseArchiveSwitch,
  readClaudeVersionAt,
  resolveArchiveStatePath,
  type ArchiveFileKind,
  type ArchiveHandoffMeta,
  type ArchiveReason,
  type TranscriptArchiveStatus,
} from "@hapi/protocol/transcriptArchive";
import type { ErrorLogOptions } from "../../logging/errorLogger";
import { VERSION } from "../../version.generated";
import { getServerInstanceKind } from "../serverInstanceKind";
import {
  defaultRootCandidates,
  type IndexerSession,
} from "../transcriptIndexer";
import {
  ArchiveRoot,
  RootTimeoutError,
  SettingsUnreadableError,
  TimedCalls,
  findSourceRepoRoot,
  gitCheckIgnore,
  isMountPoint,
  readServerSettingsRoot,
  stagedDbBytes,
  type GitIgnoreVerdict,
} from "./archiveRoot";
import {
  ArchiveStore,
  CODEX_FOLDER,
  YIELD_EVERY,
  errorCode,
  FolderUnreadError,
  isGone,
  nodeArchiveFs,
  TmpCrossDeviceError,
  utcDay,
  yieldToEventLoop,
  type ArchiveFs,
  type ArchiveStoreOptions,
  type SourceRecord,
  type CopyJob,
  type CopyRequest,
} from "./archiveStore";
import {
  LockHeldElsewhereError,
  acquireRootLock,
  pidAlive,
  type RootLock,
  type RootLockOptions,
} from "./rootLock";

/**
 * The transcript archiver (#7056 Task 3): copies every transcript file under
 * every root the index reads, and every Codex rollout in an inbox (nothing
 * fills one until #7056's second pull request, the daemon's half of the
 * hand-off), into the archive store, and keeps the state file the daemon and every
 * wrapper read for the retention hold (R9). Dark ship: only with
 * `HAPI_TRANSCRIPT_ARCHIVE` exactly `1`, never on instance kind `test`, only
 * while holding the root's lock (R8). Each tick, on one promise chain: validate
 * the root (R5, timed), take the lock, write the state file, check the floor
 * (R6), reconcile once, preflight (R14), advance a resumable stat-only pass,
 * then copy at most 32 MiB or 1,000 ms, deadline lane first (R1). Sources are
 * only opened read-only (R3); an inbox file goes only after its copy verified
 * and 10 quiet minutes (R10).
 */

const MiB = 1024 * 1024;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Source bytes copied per tick at most (R1). */
export const TICK_BYTES = 32 * MiB;
/** Wall time per tick at most, the pass and the copy together (R1). */
export const TICK_BUDGET_MS = 1000;
export const BUSY_INTERVAL_MS = 2000;
export const IDLE_INTERVAL_MS = 5 * 60_000;
/** A file not written for this long is copied (R1). */
export const QUIET_MS = 6 * HOUR;
/** An inbox file is unlinked only after this long with no change (R10). */
export const INBOX_QUIET_MS = 10 * 60_000;
/** A pending file quiet this long past QUIET_MS raises the R12 alarm. */
export const OVERDUE_GRACE_MS = HOUR;
/** The preflight's compressed-size projection (R14). */
export const PREFLIGHT_RATIO = 0.35;
const LARGE_SOURCE_BYTES = 50 * 1000 * 1000;
const FS_TIMEOUT_MS = 10_000;
/** How long a shutdown waits for the lock's release on a slow root. */
const STOP_TIMEOUT_MS = 2000;
/** A modification time this far ahead comes from another clock: the file counts as quiet. */
const FUTURE_SLACK_MS = 5 * 60_000;
/** Copies the archive refused in a row before the archiver calls itself unhealthy. */
const COPY_FAILING_STREAK = 3;
const VERSION_REREAD_MS = 60_000;
const ENDED_KEEP_MS = DAY;
const SESSION_DIR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
/** The ErrorLogger surface the alarms use (R12). */
export interface ArchiveErrorLogger {
  warn(message: string, options?: ErrorLogOptions): void;
}

export interface ArchiverOptions {
  /** This server's HAPI_HOME (its own inbox lives here). */
  dataDir: string;
  /** Federation node id, written to the manifest and the state file. */
  node: string;
  homeDir?: string;
  /** Read every tick: the root, the mount, XDG dirs. Default `process.env`. */
  env?: Record<string, string | undefined>;
  toolVersion?: string;
  /** Default: the state path from `env` and `homeDir`. */
  statePath?: string;
  getSessions?: () => IndexerSession[];
  /** Default: the indexer's `defaultRootCandidates(dataDir)`; it reports what it could not list. */
  rootCandidates?: (onUnread?: (err: unknown) => void) => Promise<string[]>;
  /** Default: this server's inbox, `~/.hapi`'s and every `~/.hapimatic-*`'s. */
  inboxDirs?: () => Promise<string[]>;
  now?: () => number;
  fs?: ArchiveFs;
  freeSpace?: (
    path: string
  ) => Promise<{ freeBytes: number; totalBytes: number }>;
  /** The resolved Claude Code version, never by running it. */
  claudeVersion?: () => string | null;
  hostSettingsPath?: string;
  managedSettingsPath?: string;
  /** The server settings' `transcriptArchiveRoot`. */
  serverSettingsRoot?: () => Promise<string | null>;
  gitCheckIgnore?: (top: string, path: string) => Promise<GitIgnoreVerdict>;
  /** The Hapimatic source repository (null in a compiled binary). */
  sourceRepoRoot?: string | null;
  isCloudVm?: () => boolean;
  stagedDbBytes?: () => Promise<number>;
  isMountPoint?: (path: string) => Promise<boolean>;
  errorLogger?: ArchiveErrorLogger | null;
  tickBytes?: number;
  uid?: number;
  lockOptions?: RootLockOptions;
  storeOptions?: Pick<
    ArchiveStoreOptions,
    "writeSeam" | "readSeam" | "segmentMaxBytes"
  >;
  fsTimeoutMs?: number;
}

interface Candidate {
  /** Real path: the record key. */
  source: string;
  folder: string;
  rel: string;
  sourceRel: string;
  kind: ArchiveFileKind;
  cc: string | null;
  parent: string | null;
  size: number;
  mtimeMs: number;
  ino: number;
  inbox: { sessionDir: string; meta: ArchiveHandoffMeta | null } | null;
}

/** The pause code while the check that opens a start still runs. */
const RECONCILING = "reconciling";
/** Pauses that say the archive could not be read: the hold goes on, because it keeps what has no copy yet. */
const HOLD_GOES_ON: ReadonlySet<string | null> = new Set([
  RECONCILING,
  "reconcile-failed",
  "root-unreadable",
  "root-timeout",
]);

const LANE_DEADLINE = 0;
const LANE_SESSION_END = 1;
const LANE_QUIET = 2;

interface QueueItem {
  cand: Candidate;
  lane: number;
  reason: ArchiveReason;
}

type PassUnit =
  | { t: "root"; root: string }
  | { t: "slug"; root: string; slug: string }
  | { t: "inbox"; inbox: string }
  | { t: "session"; inbox: string; session: string };

interface PassState {
  startedAtMs: number;
  units: PassUnit[];
  files: Map<string, Candidate>;
  sessionDirs: string[];
}

/** The resolved `claude` install's version, from its real path; never runs it. */
export function readClaudeVersion(): string | null {
  try {
    const found = resolveAgentBinary("claude")?.path;
    if (!found) return null;
    return readClaudeVersionAt(realpathSync(found), path =>
      readFileSync(path, "utf8")
    );
  } catch {
    return null;
  }
}

/** This server's inbox, `~/.hapi`'s and every `~/.hapimatic-*`'s (R10). */
async function defaultInboxDirs(
  fs: ArchiveFs,
  dataDir: string,
  homeDir: string
): Promise<string[]> {
  const dirs = [dataDir, join(homeDir, ".hapi")];
  const entries = await fs.readdir(homeDir).catch(() => []);
  for (const e of entries) {
    if (e.isDirectory() && e.name.startsWith(".hapimatic-")) {
      dirs.push(join(homeDir, e.name));
    }
  }
  return dirs.map(d => join(d, ARCHIVE_INBOX_DIR));
}

function classifyUnderSession(relUnderId: string): ArchiveFileKind {
  const first = relUnderId.split("/")[0];
  if (first === "subagents") return "subagent";
  if (first === "tool-results") return "tool-result";
  if (first === "mcp-tasks") return "mcp-task";
  return "other";
}

/** The session id a top-level file of a project folder belongs to, or null. */
function topLevelSession(
  name: string
): { cc: string; kind: ArchiveFileKind } | null {
  const superseded = name.indexOf(".jsonl.superseded-");
  if (superseded > 0)
    return { cc: name.slice(0, superseded), kind: "set-aside" };
  const orphaned = name.indexOf(".orphaned-");
  if (orphaned > 0) {
    return {
      cc: name.slice(0, orphaned).replace(/\.jsonl$/, ""),
      kind: "set-aside",
    };
  }
  if (name.endsWith(".jsonl") && name.length > ".jsonl".length) {
    return { cc: name.slice(0, -".jsonl".length), kind: "main" };
  }
  return null;
}

type ResolvedOptions = Required<
  Omit<
    ArchiverOptions,
    "errorLogger" | "uid" | "sourceRepoRoot" | "storeOptions" | "statePath"
  >
> & {
  statePath: string;
  errorLogger: ArchiveErrorLogger | null;
  uid: number | null;
  sourceRepoRoot: string | null;
  storeOptions: ArchiverOptions["storeOptions"];
};

export class TranscriptArchiver {
  private readonly o: ResolvedOptions;
  private readonly root: ArchiveRoot;
  private releasing: Promise<void> = Promise.resolve();
  private chain: Promise<unknown> = Promise.resolve();
  private rootPath: string | null = null;
  private store: ArchiveStore | null = null;
  private lock: RootLock | null = null;
  private reconciled = false;
  private preflightPassed = false;
  private passedOnRoot = false;
  private pass: PassState | null = null;
  private candidates = new Map<string, Candidate>();
  private pendingKeys = new Set<string>();
  private backlogBytes = 0;
  private queue: QueueItem[] = [];
  private job: { item: QueueItem; job: CopyJob } | null = null;
  private readonly ended = new Map<string, number>();
  private paused: string | null = null;
  private pausedSinceMs: number | null = null;
  private sourceDiskLow = false;
  private stoppedAtMs: number | null = null;
  private lastPassAtMs: number | null = null;
  private errors = 0;
  private largeSources = 0;
  /** Copies the archive refused since the last one that landed. */
  private archiveFailures = 0;
  private copiedInQueue = 0;
  private copyFailing = false;
  private freeAboveFloor: number | null = null;
  private hostUserDays: number | undefined;
  private managedDays: number | undefined;
  private version: string | null = null;
  private versionReadAtMs: number | null = null;
  private readonly alarmDays = new Map<string, string>();
  private readonly warnedRoots = new Set<string>();
  // The health rule: what could not be read is counted, never taken as absent.
  private unreadRoots = 0;
  private unreadInPass = 0;
  private readonly notOwn = new ToldPlaces(); // inbox places (#7627)
  private unreadInLastPass = 0;
  private readonly unreadFiles = new Set<string>();
  /** When the state file was last written; null while it is not. */
  private stateWrittenAtMs: number | null = null;
  private hostSettingsUnreadable = false;
  /** Since when each lasting condition of {@link checkAlarms} holds. */
  private readonly since = new Map<string, number>();
  /** The root the pass is in: its calls time out under one key. */
  private scanning = "";

  constructor(opts: ArchiverOptions) {
    // An option passed as `undefined` takes its default.
    const given = Object.fromEntries(
      Object.entries(opts).filter(([, v]) => v !== undefined)
    ) as ArchiverOptions;
    const homeDir = given.homeDir ?? homedir();
    const env = given.env ?? process.env;
    const fs = given.fs ?? nodeArchiveFs;
    const dataDir = opts.dataDir;
    this.o = {
      homeDir,
      env,
      fs,
      toolVersion: VERSION,
      statePath: resolveArchiveStatePath(env, homeDir),
      getSessions: () => [],
      rootCandidates: unread => defaultRootCandidates(dataDir, unread),
      inboxDirs: () => defaultInboxDirs(fs, dataDir, homeDir),
      now: Date.now,
      freeSpace: path => fs.statfs(path),
      claudeVersion: readClaudeVersion,
      hostSettingsPath: join(homeDir, ".claude", "settings.json"),
      managedSettingsPath: "/etc/claude-code/managed-settings.json",
      serverSettingsRoot: () => readServerSettingsRoot(fs, dataDir),
      gitCheckIgnore: (top, path) => gitCheckIgnore(top, path),
      sourceRepoRoot: findSourceRepoRoot(),
      isCloudVm: () => (readVmTier() ?? "").trim() !== "",
      stagedDbBytes: () => stagedDbBytes(fs, dataDir),
      isMountPoint: path => isMountPoint(fs, path),
      errorLogger: null,
      tickBytes: TICK_BYTES,
      uid: typeof process.getuid === "function" ? process.getuid() : null,
      lockOptions: {},
      storeOptions: undefined,
      fsTimeoutMs: FS_TIMEOUT_MS,
      ...given,
    };
    this.root = new ArchiveRoot(this.o, new TimedCalls(this.o.fsTimeoutMs));
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** A call outside the root, timed under the path it reads. */
  private timed<T>(path: string, call: () => Promise<T>): Promise<T> {
    return this.root.calls.run(path, call);
  }

  /** The loop's next delay: busy while a pass, a queue or a copy is in flight. */
  nextIntervalMs(): number {
    // Paused for space or failing copies, the pass goes on: it is what ends that pause.
    const scanning =
      this.paused === null ||
      this.paused === "preflight-space" ||
      this.paused === "copy-failing";
    const busy =
      (scanning && this.pass !== null) ||
      (this.paused === null &&
        (this.lastPassAtMs === null ||
          this.queue.length > 0 ||
          this.job !== null));
    return busy ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS;
  }

  /** One supervised tick. Never throws. */
  tick(): Promise<void> {
    return this.serialize(async () => {
      if (this.stoppedAtMs !== null) return;
      let code: string | null;
      try {
        code = await this.runTick();
      } catch (err) {
        this.countError("tick failed", err);
        code = "tick-failed"; // never left reading as healthy
      }
      this.setPaused(code);
      await this.endOfTick();
    });
  }

  /** Session-end trigger: queue that session's unarchived files now. */
  notifySessionEnded(ccSessionId: string | null | undefined): Promise<void> {
    if (!ccSessionId) return Promise.resolve();
    const cc = ccSessionId;
    return this.serialize(async () => {
      if (this.stoppedAtMs !== null) return;
      this.ended.set(cc, this.o.now());
      if (!this.store) return;
      for (const q of this.queue) {
        if (q.cand.cc !== cc || q.lane <= LANE_SESSION_END) continue;
        q.lane = LANE_SESSION_END;
        q.reason = "session-end";
      }
      const queued = new Set(this.queue.map(q => q.cand.source));
      if (this.job) queued.add(this.job.item.cand.source);
      for (const cand of this.candidates.values()) {
        if (cand.cc !== cc || cand.inbox || queued.has(cand.source)) continue;
        const st = await this.o.fs.lstat(cand.source).catch(() => null);
        if (!st) continue;
        const { size, mtimeMs, ino } = st;
        const fresh: Candidate = { ...cand, size, mtimeMs, ino };
        const record = await this.store.getRecord(cand.folder, cand.source);
        if (ArchiveStore.matches(record, fresh)) continue;
        const reason = "session-end";
        this.queue.push({ cand: fresh, lane: LANE_SESSION_END, reason });
        this.pendingKeys.add(cand.source);
      }
      this.sortQueue();
    });
  }

  /** Ticks until the pass, the queue and the copy are done, or a pause (tests, diagnostics). */
  async drain(maxTicks = 20_000): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      await this.tick();
      if (this.paused !== null || this.stoppedAtMs !== null) return;
      if (this.pass === null && this.queue.length === 0 && this.job === null)
        return;
    }
  }

  /** R11: counts and codes only, never paths. */
  status(): TranscriptArchiveStatus {
    const totals = this.store?.totals();
    let oldest: number | null = null;
    for (const key of this.pendingKeys) {
      const mtime = this.candidates.get(key)?.mtimeMs ?? Infinity;
      if (mtime < (oldest ?? Infinity)) oldest = mtime;
    }
    return {
      enabled: true,
      transcripts: totals?.transcripts ?? 0,
      files: totals?.files ?? 0,
      bytes: totals?.bytes ?? 0,
      gzBytes: totals?.gzBytes ?? 0,
      lastPassAtMs: this.lastPassAtMs,
      pendingFiles: this.pendingKeys.size,
      oldestUnarchivedAgeDays:
        oldest === null ? null : (this.o.now() - oldest) / DAY,
      daysToFloor: this.daysToFloor(),
      paused: this.paused,
      hold: this.holdStatus(),
      errors: this.errors,
      largeSources: this.largeSources,
      unreadable: this.unreadable(),
    };
  }

  /**
   * Mark the state file stopped (kept for the restart grace), drop the copy,
   * release the lock. The state is written at once; the promise is the lock's
   * release, bounded, because the root may not answer.
   */
  stop(): Promise<void> {
    if (this.stoppedAtMs !== null) return this.releasing;
    this.stoppedAtMs = this.o.now();
    const { job, lock } = this;
    this.job = null;
    void job?.job.abort();
    if (lock) {
      this.writeState();
      this.lock = null;
      this.releasing = this.releaseLock(lock);
    }
    return this.releasing;
  }

  /** Bounded, and never refused because another call on the root still waits: a lock not released stays refreshed for good. */
  private releaseLock(lock: RootLock): Promise<void> {
    return new TimedCalls(STOP_TIMEOUT_MS)
      .run("release", () => lock.release())
      .catch(() => undefined);
  }

  private holdStatus(): string {
    if (this.stoppedAtMs !== null) return "off:stopped";
    if (this.paused !== null && !HOLD_GOES_ON.has(this.paused))
      return "off:paused";
    if (this.sourceDiskLow) return "off:source-disk-low";
    if (this.managedDays !== undefined) return "off:managed";
    // On only while a session started now reads it (`holdActive`).
    const written = this.stateWrittenAtMs ?? -Infinity;
    if (this.o.now() - written >= ARCHIVE_STATE_FRESH_MS)
      return "off:state-unwritten";
    if (this.hostSettingsUnreadable) return "off:host-settings-unreadable";
    if (claudeVersionSupportsRetention(this.version)) return "on";
    return this.version === null ? "off:version-unknown" : "off:version-older";
  }

  private daysToFloor(): number | null {
    if (!this.store || this.freeAboveFloor === null) return null;
    const rate = this.store.dailyRate();
    const perDay = rate.gzBytes + (this.holdStatus() === "on" ? rate.bytes : 0);
    if (perDay <= 0) return null;
    return Math.max(0, this.freeAboveFloor) / perDay;
  }

  private unreadable(): number {
    const inPass = Math.max(this.unreadInPass, this.unreadInLastPass);
    const stored = this.store?.unreadPlaces ?? 0;
    return this.unreadRoots + inPass + this.unreadFiles.size + stored;
  }

  /** A folder or file of the pass that could not be read; one that is gone is none. */
  private unread(what: string, err: unknown): void {
    if (isGone(err)) return;
    if (this.unreadInPass++ === 0) this.countError(what, err);
    else this.errors += 1; // one console line for each pass
  }

  /** Whether `on` has held for over an hour without a break. */
  private lasting(condition: string, on: boolean, now: number): boolean {
    if (!on) this.since.delete(condition);
    else if (!this.since.has(condition)) this.since.set(condition, now);
    return now - (this.since.get(condition) ?? now) > HOUR;
  }

  private countError(what: string, err: unknown): void {
    this.errors += 1;
    const why = errorCode(err) ?? (err as Error)?.name ?? "error";
    console.warn(`[TranscriptArchive] ${what} (${why})`);
  }

  /** Sets or clears the pause; one pause that changes its reason keeps its start (R12's hour). */
  private setPaused(code: string | null): void {
    const goesOn = this.paused !== null && this.paused !== "lock-held";
    if (code === null) this.pausedSinceMs = null;
    else if (!goesOn) this.pausedSinceMs = this.o.now();
    this.paused = code;
  }

  /** One tick's work; returns the pause code it ends with, or null. */
  private async runTick(): Promise<string | null> {
    const now = this.o.now();
    const deadline = now + TICK_BUDGET_MS;
    await this.readRetention();
    if (now - (this.versionReadAtMs ?? -Infinity) >= VERSION_REREAD_MS) {
      this.version = this.o.claudeVersion();
      this.versionReadAtMs = now;
    }
    const indexRoots = await this.resolveIndexRoots();
    let target;
    try {
      target = await this.root.resolveTarget();
    } catch (err) {
      // The last root, its lock and its queue stay as they are.
      if (err instanceof SettingsUnreadableError) return "settings-unreadable";
      throw err;
    }
    if (target.path !== this.rootPath) {
      await this.dropRoot();
      this.rootPath = target.path;
    }
    const checked = await this.root.validate(target, indexRoots);
    if ("code" in checked) return checked.code;
    let space;
    try {
      space = await this.root.space(checked.real);
    } catch (err) {
      if (err instanceof RootTimeoutError) return "root-timeout";
      this.countError("the archive's free space cannot be read", err);
      return "root-unreadable";
    }
    // Before the first state file: a restart never turns on a hold a low source disk ended.
    this.sourceDiskLow =
      this.managedDays === undefined &&
      claudeVersionSupportsRetention(this.version) &&
      (await this.anySourceDiskLow(indexRoots));
    const low = space.free < space.floor;
    if (!this.lock && low) return "disk-low";
    const lockCode = await this.holdLock(checked.real);
    if (lockCode) return lockCode;
    if (!this.lock || !this.store) return this.paused; // stopped meanwhile
    this.freeAboveFloor = space.free - space.floor;
    if (low) return "disk-low";
    // The state file first, before reconcile and the preflight (7056-2).
    this.writeState();
    if (!this.reconciled) {
      if (this.paused === null) this.setPaused(RECONCILING);
      try {
        await this.store.reconcile();
      } catch (err) {
        if (err instanceof TmpCrossDeviceError) return "tmp-cross-device";
        this.countError("the archive check failed", err);
        return "reconcile-failed";
      }
      this.reconciled = true;
      if (this.paused === RECONCILING) this.setPaused(null);
    }
    const idle = this.queue.length === 0 && this.job === null;
    // Until the backlog fits, every tick looks at it again and copies nothing.
    if (this.pass !== null || idle || !this.preflightPassed) {
      this.pass ??= await this.newPass(indexRoots);
      if (await this.advancePass(deadline)) await this.completePass();
    }
    if (this.passedOnRoot && !this.preflightFits(space)) {
      return "preflight-space";
    }
    await this.processQueue(deadline);
    return this.copyFailing ? "copy-failing" : null;
  }

  /** Takes the root's lock, or checks that it is still held: a pause code, or null. */
  private async holdLock(real: string): Promise<string | null> {
    if (this.stoppedAtMs !== null) return null;
    try {
      const held = this.lock;
      if (held) {
        if (await this.root.root(() => held.stillHeld())) return null;
        await this.dropRoot(); // another server took the lock: stop writing there
        return "lock-held";
      }
      if (!(await this.acquire(real))) return "lock-held";
      if (this.paused === "lock-held") this.setPaused(null); // it is ours now
      return null;
    } catch (err) {
      if (err instanceof RootTimeoutError) return "root-timeout";
      if (err instanceof LockHeldElsewhereError) return "lock-held-elsewhere";
      this.countError("the root's lock cannot be taken or read", err);
      return "lock-failed";
    }
  }

  /** R14: the first pass's backlog, projected, must fit above the floor. */
  private preflightFits(space: { free: number; floor: number }): boolean {
    if (this.preflightPassed) return true;
    if (this.backlogBytes * PREFLIGHT_RATIO > space.free - space.floor) {
      return false;
    }
    this.preflightPassed = true;
    return true;
  }

  private async endOfTick(): Promise<void> {
    if (this.store?.needsRebuild) this.reconciled = false; // reviewer I1
    if (this.lock && this.store && this.stoppedAtMs === null) {
      try {
        if (!this.root.isStuck()) await this.store.flush();
      } catch (err) {
        this.countError("flush failed", err);
      }
      this.writeState();
    }
    this.checkAlarms();
  }

  /**
   * A settings file's `cleanupPeriodDays` (that key only), when valid. A file
   * that is there and cannot be read or parsed is `unreadable`, as the wrapper
   * has it (`transcriptRetention.ts` `readHostRetention`): it hands out no hold.
   */
  private async readCleanupPeriod(
    path: string
  ): Promise<number | undefined | "unreadable"> {
    try {
      const text = await this.timed(path, () => this.o.fs.readFile(path));
      const value = (JSON.parse(text) as { cleanupPeriodDays?: unknown } | null)
        ?.cleanupPeriodDays;
      return typeof value === "number" && value >= 1 ? value : undefined;
    } catch (err) {
      return errorCode(err) === "ENOENT" ? undefined : "unreadable";
    }
  }

  /** The host user value and the managed one, re-read every tick (7056-15). */
  private async readRetention(): Promise<void> {
    const host = await this.readCleanupPeriod(this.o.hostSettingsPath);
    this.hostSettingsUnreadable = host === "unreadable";
    this.hostUserDays = host === "unreadable" ? undefined : host;
    // Claude Code, run by the same user, cannot read this one either.
    const managed = await this.readCleanupPeriod(this.o.managedSettingsPath);
    this.managedDays = managed === "unreadable" ? undefined : managed;
  }

  /** R1's deadline: the period minus 7 days, or half the period when it is 7 days or less. */
  private deadlineThresholdMs(): number {
    const set = [this.hostUserDays, this.managedDays].filter(
      (v): v is number => v !== undefined
    );
    const period = set.length > 0 ? Math.min(...set) : 30;
    return (period > 7 ? period - 7 : period / 2) * DAY;
  }

  /** Drops the copy, the lock and the store: a changed root or a lost lock. */
  private async dropRoot(): Promise<void> {
    const { job, lock } = this;
    this.job = null;
    void job?.job.abort();
    this.lock = null;
    this.store = null;
    this.reconciled = false;
    this.preflightPassed = false;
    this.passedOnRoot = false;
    this.pass = null;
    this.queue = [];
    this.candidates = new Map();
    this.pendingKeys = new Set();
    this.archiveFailures = 0;
    this.copyFailing = false;
    if (lock) await this.releaseLock(lock);
  }

  /** Existing candidate roots by real path; an unreadable one is reported, not dropped silently. */
  private async resolveIndexRoots(): Promise<string[]> {
    const out: string[] = [];
    let unread = 0;
    const missed = (err: unknown): void => {
      if (!isGone(err)) unread += 1;
    };
    for (const candidate of await this.o.rootCandidates(missed)) {
      try {
        const real = await this.timed(candidate, () =>
          this.o.fs.realpath(candidate)
        );
        const st = await this.timed(candidate, () => this.o.fs.stat(real));
        if (st.isDirectory() && !out.includes(real)) out.push(real);
      } catch (err) {
        if (isGone(err)) continue;
        missed(err);
        const code = errorCode(err);
        const key = `${candidate}:${code ?? "error"}`;
        if (!this.warnedRoots.has(key)) {
          this.warnedRoots.add(key);
          this.errors += 1;
          console.warn(
            `[TranscriptArchive] cannot read an index root (${code ?? "timeout"}); its files are not archived until it can be read`
          );
        }
      }
    }
    this.unreadRoots = unread;
    return out;
  }

  private async anySourceDiskLow(indexRoots: string[]): Promise<boolean> {
    for (const root of indexRoots) {
      try {
        const s = await this.root.space(root, root);
        if (s.free < s.floor) return true;
      } catch {
        this.unreadRoots += 1; // not known to be low, and not healthy either
      }
    }
    return false;
  }

  private async acquire(real: string): Promise<boolean> {
    if (!this.store) {
      this.store = new ArchiveStore({
        root: real,
        node: this.o.node,
        toolVersion: this.o.toolVersion,
        fs: this.o.fs,
        now: this.o.now,
        holdsLock: async () => (await this.lock?.stillHeld()) ?? false,
        ...(this.o.uid !== null ? { uid: this.o.uid } : {}),
        ...this.o.storeOptions,
      });
    }
    const store = this.store;
    let givenUp = false;
    const lock = await this.root
      .root(async () => {
        await store.ensureDir(store.layoutDir);
        const taken = await acquireRootLock(store.layoutDir, {
          fs: this.o.fs,
          ...this.o.lockOptions,
        });
        // Taken after the timeout, or while stopping: nobody would hold it.
        if (!givenUp && this.stoppedAtMs === null) return taken;
        await taken?.release();
        return null;
      })
      .catch(err => {
        givenUp = true;
        throw err;
      });
    if (this.stoppedAtMs !== null) {
      await lock?.release();
      return true;
    }
    if (!lock) return false;
    this.lock = lock;
    this.reconciled = false;
    return true;
  }

  /** Only the lock holder writes the state file (R8): tmp + rename, 0600. */
  private writeState(): void {
    if (!this.lock || this.rootPath === null) return;
    // The check that opens a start is not a reason to end the hold (7056-2).
    const paused = HOLD_GOES_ON.has(this.paused) ? null : this.paused;
    const running = this.stoppedAtMs === null && paused === null;
    const state = {
      v: 1,
      enabled: true,
      healthy: running && !this.sourceDiskLow,
      paused,
      reason: this.sourceDiskLow ? "source-disk-low" : null,
      stoppedAtMs: this.stoppedAtMs,
      root: this.rootPath,
      retentionDays: archiveRetentionDays(this.hostUserDays),
      updatedAtMs: this.o.now(),
      pid: process.pid,
      node: this.o.node,
      home: resolve(this.o.dataDir),
    };
    const dir = dirname(this.o.statePath);
    const tmp = `${this.o.statePath}.${process.pid}.tmp`;
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.o.statePath);
      this.stateWrittenAtMs = state.updatedAtMs;
    } catch (err) {
      this.stateWrittenAtMs = null;
      this.countError("cannot write the state file", err);
    }
  }

  private async newPass(indexRoots: string[]): Promise<PassState> {
    this.unreadInPass = 0;
    this.notOwn.nextRound();
    const units: PassUnit[] = indexRoots.map(root => ({ t: "root", root }));
    const seen = new Set<string>();
    for (const inbox of await this.o.inboxDirs()) {
      if (!(await this.inInbox(inbox))) continue;
      try {
        const home = await this.o.fs.realpath(dirname(inbox)); // never the inbox
        const real = join(home, basename(inbox));
        if (seen.has(real)) continue;
        seen.add(real);
        units.push({ t: "inbox", inbox: real });
      } catch (err) {
        this.unread("cannot read an inbox", err);
      }
    }
    return {
      startedAtMs: this.o.now(),
      units: units.reverse(),
      files: new Map(),
      sessionDirs: [],
    };
  }

  private async listDir(dir: string): Promise<Dirent[]> {
    try {
      return await this.timed(this.scanning, () => this.o.fs.readdir(dir));
    } catch (err) {
      this.unread("cannot list a folder", err);
      return [];
    }
  }

  /** Regular files under `dir` (lstat types: a symlink is never followed). */
  private async walkFiles(dir: string, prefix = ""): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await this.listDir(dir)) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile()) out.push(rel);
      if (!entry.isDirectory()) continue;
      for (const r of await this.walkFiles(join(dir, entry.name), rel)) {
        out.push(r);
      }
    }
    return out;
  }

  /** Adds one regular file (lstat: a symlink is never followed). */
  private async addCandidate(
    pass: PassState,
    path: string,
    base: Omit<Candidate, "source" | "size" | "mtimeMs" | "ino">
  ): Promise<void> {
    const st = await this.timed(this.scanning, () =>
      this.o.fs.lstat(path)
    ).catch(err => this.unread("cannot read a file's size and time", err));
    if (!st?.isFile()) return;
    const { size, mtimeMs, ino } = st;
    pass.files.set(path, { ...base, source: path, size, mtimeMs, ino });
  }

  /** A project folder: `<id>.jsonl`, its set-aside siblings, and every file under `<id>/`. */
  private async scanSlug(
    pass: PassState,
    root: string,
    slug: string
  ): Promise<void> {
    const entries = await this.listDir(join(root, slug));
    const stems = new Set(
      entries.filter(e => e.isFile()).map(e => e.name.replace(/\.jsonl$/, ""))
    );
    const found: [string, ArchiveFileKind, string, string | null][] = [];
    for (const entry of entries) {
      const owner = entry.isFile() ? topLevelSession(entry.name) : null;
      if (owner) found.push([entry.name, owner.kind, owner.cc, null]);
      const isSession =
        entry.isDirectory() &&
        (SESSION_DIR_RE.test(entry.name) || stems.has(entry.name));
      if (!isSession) continue;
      for (const rel of await this.walkFiles(join(root, slug, entry.name))) {
        const kind = classifyUnderSession(rel);
        found.push([`${entry.name}/${rel}`, kind, entry.name, entry.name]);
      }
    }
    for (const [name, kind, cc, parent] of found) {
      const rel = `${slug}/${name}`;
      await this.addCandidate(pass, join(root, rel), {
        ...{ folder: slug, rel, sourceRel: rel, kind, cc, parent },
        inbox: null,
      });
    }
  }

  /** A Codex hand-off folder: its `sessions/` and `archived_sessions/` trees (R10). */
  private async scanInboxSession(
    pass: PassState,
    inbox: string,
    session: string
  ): Promise<void> {
    const sessionDir = join(inbox, session);
    pass.sessionDirs.push(sessionDir);
    const metaPath = join(sessionDir, ARCHIVE_HANDOFF_META_FILE);
    const meta = await this.o.fs
      .readFile(metaPath)
      .then(text => ArchiveHandoffMetaSchema.safeParse(JSON.parse(text)))
      .then(parsed => (parsed.success ? parsed.data : null))
      .catch(() => null);
    const folder = `${CODEX_FOLDER}/${session}`;
    for (const tree of ["sessions", "archived_sessions"]) {
      if (!(await this.inInbox(inbox, [session, tree]))) continue;
      for (const rel of await this.walkFiles(join(sessionDir, tree))) {
        const id = ROLLOUT_ID_RE.exec(rel);
        await this.addCandidate(pass, join(sessionDir, tree, rel), {
          folder,
          rel: `${folder}/${tree}/${rel}`,
          sourceRel: `${session}/${tree}/${rel}`,
          kind: "codex-rollout",
          cc: id ? id[1] : null,
          parent: null,
          inbox: { sessionDir, meta },
        });
      }
    }
  }

  /** Advances the pass until done or the deadline (at least one unit). */
  private async advancePass(deadline: number): Promise<boolean> {
    const pass = this.pass as PassState;
    do {
      const unit = pass.units.pop();
      if (!unit) return true;
      this.scanning = "root" in unit ? unit.root : unit.inbox;
      if (unit.t === "root") {
        const slugs = (await this.listDir(unit.root)).filter(e =>
          e.isDirectory()
        );
        for (const e of slugs.reverse())
          pass.units.push({ t: "slug", root: unit.root, slug: e.name });
      } else if (unit.t === "slug") {
        await this.scanSlug(pass, unit.root, unit.slug);
      } else if (unit.t === "inbox") {
        const sessions = (await this.listDir(unit.inbox)).filter(e =>
          e.isDirectory()
        );
        for (const e of sessions)
          pass.units.push({ t: "session", inbox: unit.inbox, session: e.name });
      } else {
        await this.scanInboxSession(pass, unit.inbox, unit.session);
      }
    } while (this.o.now() < deadline);
    return pass.units.length === 0;
  }

  private sortQueue(): void {
    this.queue.sort((a, b) => {
      if (a.lane !== b.lane) return a.lane - b.lane;
      const oldestFirst =
        a.lane === LANE_DEADLINE ||
        (a.lane === LANE_QUIET && a.reason === "backfill");
      return oldestFirst
        ? a.cand.mtimeMs - b.cand.mtimeMs
        : b.cand.mtimeMs - a.cand.mtimeMs;
    });
  }

  /** A complete pass: the pending set, the lanes, inbox unlinks, the backlog. */
  private async completePass(): Promise<void> {
    const store = this.store as ArchiveStore;
    const pass = this.pass as PassState;
    const now = this.o.now();
    const threshold = this.deadlineThresholdMs();
    // Until the preflight has passed, what is found is the backlog (R14).
    const firstPass = !this.preflightPassed;
    const queue: QueueItem[] = [];
    const unlink: Candidate[] = [];
    const pending = new Set<string>();
    const pendingSessions = new Set<string>();
    const unread = new Set<string>();
    let backlog = 0;
    let large = 0;
    let n = 0;
    for (const cand of pass.files.values()) {
      if (++n % YIELD_EVERY === 0) {
        await yieldToEventLoop();
        if (this.stoppedAtMs !== null) return;
      }
      if (!cand.inbox && cand.size > LARGE_SOURCE_BYTES) large += 1;
      let record: SourceRecord | null = null;
      try {
        if (!unread.has(cand.folder))
          record = await store.getRecord(cand.folder, cand.source);
      } catch (err) {
        unread.add(cand.folder);
        this.unread("cannot read a folder's cache in the archive", err);
      }
      if (ArchiveStore.matches(record, cand)) {
        if (cand.inbox && now - cand.mtimeMs >= INBOX_QUIET_MS)
          unlink.push(cand);
        continue;
      }
      pending.add(cand.source);
      if (cand.cc !== null) pendingSessions.add(cand.cc);
      if (unread.has(cand.folder)) continue; // it waits; the others go on
      backlog += Math.max(0, cand.size - (record?.length ?? 0));
      const sinceWrite = now - cand.mtimeMs;
      const age = sinceWrite < -FUTURE_SLACK_MS ? QUIET_MS : sinceWrite;
      const ended = cand.cc !== null && this.ended.has(cand.cc);
      const [lane, reason]: [number, ArchiveReason] | [null, null] = cand.inbox
        ? [LANE_SESSION_END, "codex-handoff"]
        : age > threshold
          ? [LANE_DEADLINE, "deadline"]
          : ended
            ? [LANE_SESSION_END, "session-end"]
            : age >= QUIET_MS
              ? [LANE_QUIET, firstPass ? "backfill" : "quiet"]
              : [null, null];
      const item = lane === null ? null : { cand, lane, reason };
      if (item) queue.push(item);
    }
    this.pass = null;
    this.lastPassAtMs = now;
    this.candidates = pass.files;
    this.pendingKeys = pending;
    this.unreadInLastPass = this.unreadInPass;
    for (const f of this.unreadFiles)
      if (!pending.has(f)) this.unreadFiles.delete(f);
    this.largeSources = large;
    this.queue = queue;
    this.sortQueue();
    this.copiedInQueue = 0;
    if (!this.copyFailing) this.archiveFailures = 0;
    if (queue.length === 0) this.copyLanded(); // nothing is waiting on a failure
    // An ended session keeps its priority while one of its files waits.
    for (const [cc, at] of this.ended) {
      const done = at <= pass.startedAtMs && !pendingSessions.has(cc);
      if (done || now - at > ENDED_KEEP_MS) this.ended.delete(cc);
    }
    this.backlogBytes = backlog;
    this.passedOnRoot = true;
    await this.unlinkInbox(unlink, pass.sessionDirs, now);
  }

  /** Acts in a folder of an inbox, as it was opened (#7627). False for a link: left alone, told once. */
  private async inInbox(
    inbox: string,
    below: string[] = [],
    act: (folder: OwnFolder) => unknown = () => undefined
  ): Promise<boolean> {
    try {
      await inOwnFolder(dirname(inbox), [basename(inbox), ...below], act);
      return true;
    } catch (err) {
      if (!(err instanceof NotOwnPlaceError)) return true; // for the next pass
      if (this.notOwn.isNew(err.place))
        console.warn(`[TranscriptArchive] ${err.message}`);
      return false;
    }
  }

  /** R10: unlink verified, quiet inbox files, then prune emptied hand-off folders. */
  private async unlinkInbox(
    files: Candidate[],
    sessionDirs: string[],
    now: number
  ): Promise<void> {
    const emptied = new Set<string>();
    for (const cand of files) {
      if (!cand.inbox) continue; // only an inbox is emptied
      const dir = cand.inbox.sessionDir;
      const below = relative(dirname(dir), dirname(cand.source)).split(sep);
      await this.inInbox(dirname(dir), below, async folder => {
        const path = folder.at(basename(cand.source));
        const st = await this.o.fs.lstat(path);
        const same = st.size === cand.size && st.mtimeMs === cand.mtimeMs;
        if (!same || st.ino !== cand.ino) return;
        await this.o.fs.unlink(path);
        this.candidates.delete(cand.source);
        emptied.add(dir);
      });
    }
    for (const dir of sessionDirs) {
      const [inbox, name] = [dirname(dir), basename(dir)];
      await this.inInbox(inbox, [name], async folder => {
        // A folder is pruned only after this pass emptied it, or once quiet,
        // so a hand-off the daemon is still writing is never removed.
        const quiet = now - folder.info.mtimeMs >= INBOX_QUIET_MS;
        if (!emptied.has(dir) && !quiet) return;
        await removeEmptyFoldersInTurns(folder);
        const left = await this.o.fs.readdir(folder.inside);
        if (left.some(e => e.name !== ARCHIVE_HANDOFF_META_FILE)) return;
        const meta = folder.at(ARCHIVE_HANDOFF_META_FILE);
        await this.o.fs.unlink(meta).catch(() => undefined);
        await this.inInbox(inbox, [], up => this.o.fs.rmdir(up.at(name)));
      });
    }
  }

  private requestFor(
    item: QueueItem,
    sessions: Map<string, IndexerSession>
  ): CopyRequest {
    const { cand } = item;
    const meta = cand.inbox?.meta ?? null;
    const session = cand.cc ? sessions.get(cand.cc) : undefined;
    const fields = cand.inbox
      ? {
          hapiSessionId: meta?.serverSessionId ?? null,
          namespace: meta?.namespace ?? null,
          harness: meta?.harness ?? "codex",
          ...(meta ? { extra: { hapiSessionTag: meta.hapiSessionTag } } : {}),
        }
      : {
          hapiSessionId: session?.id ?? null,
          namespace: session?.namespace ?? null,
          harness: session?.metadata?.flavor ?? "claude",
        };
    return {
      source: cand.source,
      folder: cand.folder,
      rel: cand.rel,
      meta: {
        reason: item.reason,
        sourceRel: cand.sourceRel,
        kind: cand.kind,
        ccSessionId: cand.cc,
        parentCcSessionId: cand.parent,
        ...fields,
      },
    };
  }

  private copyLanded(): void {
    this.archiveFailures = 0;
    this.copyFailing = false;
  }

  /**
   * Copies up to the tick's byte budget or its deadline (R1). A tick stops at
   * the first commit that left the manifest behind, and when the archive keeps
   * refusing copies: a queue that ends that way with none landed is a pause,
   * `copy-failing`. A source that cannot be read is that file's own failure
   * (R12 names it once it is overdue) and never ends the hold.
   */
  private async processQueue(deadline: number): Promise<void> {
    const store = this.store as ArchiveStore;
    let sessions: Map<string, IndexerSession> | null = null;
    let bytes = 0;
    let items = 0;
    const failed = new Map<string, number>();
    while (bytes < this.o.tickBytes && this.stoppedAtMs === null) {
      if (store.needsRebuild) break;
      if (items > 0 && this.o.now() >= deadline) break;
      if (!this.job) {
        const item = this.queue.shift();
        if (!item) break;
        if (!sessions) {
          sessions = new Map();
          for (const s of this.o.getSessions()) {
            const cc = s.metadata?.claudeSessionId;
            if (cc) sessions.set(cc, s);
          }
        }
        this.job = {
          item,
          job: store.beginCopy(this.requestFor(item, sessions)),
        };
      }
      items += 1;
      const current = this.job;
      const r = await current.job.step({
        maxBytes: this.o.tickBytes - bytes,
        deadlineMs: deadline,
        now: this.o.now,
      });
      bytes += r.bytesRead;
      if (!r.done) break;
      if (this.job === current) this.job = null;
      const why = this.finishJob(current.item, current.job);
      if (why) failed.set(why, (failed.get(why) ?? 0) + 1);
      if (this.archiveFailures >= COPY_FAILING_STREAK) break;
    }
    if (failed.size > 0) {
      const counts = [...failed].map(([why, n]) => `${why} x${n}`).join(", ");
      console.warn(
        `[TranscriptArchive] copies that did not complete: ${counts}; the sources are untouched and are retried on the next pass`
      );
    }
    const ended = this.queue.length === 0 && this.job === null;
    if (
      this.archiveFailures >= COPY_FAILING_STREAK ||
      (ended && this.archiveFailures > 0 && this.copiedInQueue === 0)
    ) {
      this.copyFailing = true;
    }
  }

  /** Books a finished copy; returns why it failed, or null. */
  private finishJob(item: QueueItem, job: CopyJob): string | null {
    const { cc, source } = item.cand;
    // Not the archive's failure: the file's own, or its folder's in the archive.
    const own = job.sourceFailed || job.error instanceof FolderUnreadError;
    if (own) this.unreadFiles.add(source);
    else this.unreadFiles.delete(source);
    switch (job.outcome) {
      case "archived":
        this.copiedInQueue += 1;
        this.copyLanded();
      // falls through
      case "unchanged":
      case "gone":
      case "not-regular":
        this.pendingKeys.delete(source);
        if (job.outcome === "gone") this.candidates.delete(source);
        if (cc && item.reason === "session-end" && !this.hasPending(cc)) {
          this.ended.delete(cc);
        }
        return null;
      case "source-changed":
        return null; // the next pass takes it again
      default: {
        this.errors += 1;
        // A name too long for the archive is that file's own failure too: it
        // would otherwise keep the hold off for every other file.
        if (!own && errorCode(job.error) !== "ENAMETOOLONG") {
          this.archiveFailures += 1;
        }
        return errorCode(job.error) ?? job.outcome ?? "error";
      }
    }
  }

  private hasPending(cc: string): boolean {
    if (this.queue.some(q => q.cand.cc === cc)) return true;
    for (const key of this.pendingKeys) {
      if (this.candidates.get(key)?.cc === cc) return true;
    }
    return false;
  }

  /** R12: one error_logs entry per condition per day; counts and codes only. */
  private checkAlarms(): void {
    const now = this.o.now();
    const days = this.daysToFloor();
    let overdue = 0;
    for (const key of this.pendingKeys) {
      const cand = this.candidates.get(key);
      if (cand && now - cand.mtimeMs > QUIET_MS + OVERDUE_GRACE_MS) {
        overdue += 1;
      }
    }
    const longPause =
      this.paused !== null &&
      this.paused !== "lock-held" &&
      now - (this.pausedSinceMs ?? now) > HOUR;
    // Named on the page at once, and here once it has lasted an hour.
    const unreadable = this.unreadable();
    const hold = this.holdStatus();
    const off = this.paused === null && !this.sourceDiskLow && hold !== "on";
    const alarms: [boolean, string, string, Record<string, unknown>][] = [
      [
        this.lasting("source-unreadable", unreadable > 0, now),
        "source-unreadable",
        "Transcript folders or files cannot be read, so they are not archived",
        { count: unreadable },
      ],
      [
        this.lasting("hold-off", off, now),
        "hold-off",
        "New sessions are not told to keep their transcripts longer",
        { code: hold },
      ],
      [
        longPause,
        "paused",
        "Transcript archive paused over an hour",
        { code: this.paused },
      ],
      [
        days !== null && days < 30,
        "days-to-floor",
        "Transcript archive reaches its disk floor within 30 days",
        { days: Math.floor(days ?? 0) },
      ],
      [
        overdue > 0,
        "unarchived-past-deadline",
        "Transcript files are unarchived past their deadline",
        { files: overdue },
      ],
      [
        this.sourceDiskLow,
        "source-disk-low",
        "A transcript source disk is below the floor; the keep-time hold is off for new sessions",
        {},
      ],
    ];
    const day = utcDay(now);
    for (const [on, condition, message, context] of alarms) {
      if (!on || this.alarmDays.get(condition) === day) continue;
      this.alarmDays.set(condition, day);
      const options: ErrorLogOptions = {
        category: "transcript-archive",
        context: { condition, ...context },
      };
      if (this.o.errorLogger) this.o.errorLogger.warn(message, options);
      else console.warn(`[TranscriptArchive] ${message}`);
    }
  }
}

// ───────────────────────── process singleton ─────────────────────────
//
// Wired from `index.ts` like the indexer: a namespace import, one `start(...)`
// after listen and one `stop()` at shutdown; the route reads the status through
// `getArchiveStatus()`, and the indexer's session-end hook forwards here.

let instance: TranscriptArchiver | null = null;
let loop: SupervisedLoop | null = null;

export interface ArchiverStartOptions {
  config: { dataDir: string; cliApiToken: string; webappPort?: number };
  jobNodeId: string;
  jobRegistry: JobRegistry;
  syncEngine: { getSessions(): IndexerSession[] } | null;
  errorLogger?: ArchiveErrorLogger | null;
  /** Tests: the environment (default `process.env`), the home and the kind. */
  env?: Record<string, string | undefined>;
  homeDir?: string;
  instanceKind?: () => InstanceKind;
  overrides?: Partial<ArchiverOptions>;
}

/**
 * R13 (7056-2): a server that starts with the switch off removes the state file
 * its own switched-on run left behind, and touches nothing else. The state file
 * is machine-wide while the switch is per instance, so another instance's file
 * is left (after a reboot its writer is gone and it has not written yet), and
 * so is a file whose writer is another live process.
 */
function removeLeftoverState(statePath: string, dataDir: string): void {
  if (!existsSync(statePath)) return;
  const state = parseArchiveState(readFileSync(statePath, "utf8"));
  if (state?.home !== resolve(dataDir)) return;
  if (state.pid !== process.pid && pidAlive(state.pid)) return;
  rmSync(statePath, { force: true });
  console.log("[TranscriptArchive] switch off: removed a leftover state file");
}

/** Boot wiring (called once from `index.ts`, AFTER listen). Fail-soft. */
export function start(opts: ArchiverStartOptions): void {
  if (instance) return;
  try {
    const env = opts.env ?? process.env;
    const homeDir = opts.homeDir ?? homedir();
    const kind = (opts.instanceKind ?? getServerInstanceKind)();
    if (kind === "test") {
      console.log("[TranscriptArchive] off (instance kind test)");
      return;
    }
    if (!parseArchiveSwitch(env.HAPI_TRANSCRIPT_ARCHIVE)) {
      removeLeftoverState(
        resolveArchiveStatePath(env, homeDir),
        opts.config.dataDir
      );
      return;
    }
    const archiver = new TranscriptArchiver({
      dataDir: opts.config.dataDir,
      node: opts.jobNodeId,
      homeDir,
      env,
      getSessions: () => opts.syncEngine?.getSessions() ?? [],
      errorLogger: opts.errorLogger ?? null,
      ...opts.overrides,
    });
    instance = archiver;
    loop = new SupervisedLoop({
      name: "transcript-archiver",
      node: opts.jobNodeId,
      intervalMs: BUSY_INTERVAL_MS,
      getIntervalMs: () => archiver.nextIntervalMs(),
      immediate: false,
      registry: opts.jobRegistry,
      tick: () => archiver.tick(),
    });
    loop.start();
    console.log("[TranscriptArchive] on");
  } catch (error) {
    instance = null;
    loop = null;
    console.error("[TranscriptArchive] failed to start:", error);
  }
}

/** Resolves once the root's lock is released (bounded: a slow root cannot hold a shutdown). */
export function stop(): Promise<void> {
  loop?.stop();
  loop = null;
  const stopping = instance?.stop() ?? Promise.resolve();
  instance = null;
  return stopping;
}

/** The indexer's session-end hook forwards here; a no-op while off. */
export function notifySessionEnded(
  claudeSessionId: string | null | undefined
): void {
  if (!instance) return;
  instance.notifySessionEnded(claudeSessionId).catch(error => {
    console.warn("[TranscriptArchive] session-end copy failed:", error);
  });
}

export function isEnabled(): boolean {
  return instance !== null;
}

/** R11's block, or undefined while the archive is off. */
export function getArchiveStatus(): TranscriptArchiveStatus | undefined {
  return instance?.status();
}

export function getTranscriptArchiver(): TranscriptArchiver | null {
  return instance;
}
