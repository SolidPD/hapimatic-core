// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, type Hash } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  type Dirent,
  type Stats,
} from "node:fs";
import * as fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import {
  ARCHIVE_LAYOUT_DIR,
  ArchiveManifestLineSchema,
  type ArchiveFileKind,
  type ArchiveManifestLine,
  type ArchiveReason,
} from "@hapi/protocol/transcriptArchive";

/**
 * Transcript archive store (#7056 Task 2): the layout, segments, manifest and
 * the one write seam and one read seam #7065 wraps. Under the root:
 * `hapimatic-v1/manifest.jsonl` (append-only, one line per segment),
 * `files/<rel>.seg-<n>.gz` (version 1) and `files/<folder>/v<k>/<rest>...`
 * (version k), `files/<folder>/.state.json` (a rebuildable cache), `tmp/`,
 * `totals.json` + `clean.json`, and `.lock` (R8). Copy, never move (R3): a
 * source is only opened O_RDONLY|O_NOFOLLOW. A segment counts only once its
 * O_EXCL 0600 partial is fsynced, read back and its decompressed sha256 equals
 * the bytes read (R2), renamed into place (never over a file), the folder and
 * the manifest line fsynced. Nothing is deleted or rewritten (R4): a proven
 * append gets an append segment, anything else a new version. A commit marks
 * `clean.json` dirty until the tick's `flush()`, so after a crash `reconcile()`
 * rebuilds the caches from the manifest and records any segment file with no
 * line as `reconciled`.
 */

/** Source bytes per segment; a larger file becomes several append segments. */
export const SEGMENT_MAX_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export const FILES_DIR = "files";
export const TMP_DIR = "tmp";
export const MANIFEST_FILE = "manifest.jsonl";
export const FOLDER_STATE_FILE = ".state.json";
export const TOTALS_FILE = "totals.json";
export const CLEAN_MARKER_FILE = "clean.json";
/** The archive folder for Codex rollouts drained from an inbox (`codex_rollouts/<session>`). */
export const CODEX_FOLDER = "codex_rollouts";

/** Work over every archived file or manifest line lets the event loop turn after this many. */
export const YIELD_EVERY = 1000;
/** A copy of a file older than this is backlog, not a day's growth. */
const GROWTH_MAX_AGE_MS = 8 * 86_400_000;
/** What a file system without folder fsync answers (some network mounts). */
const NO_DIR_FSYNC = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);
const TOTALS_DAYS_KEPT = 8;
const FOLDER_CACHE_MAX = 4096;
const SEGMENT_RE = /\.seg-(\d+)\.gz$/;
/** Open flags for a new file that must not exist and must not be a link. */
const CREATE_NEW =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  fsConstants.O_NOFOLLOW;

/**
 * Every filesystem call the store and the archiver make goes through this
 * seam, so a test can spy on it (V8: nothing under an index root is ever
 * opened for writing, renamed, unlinked or created) and inject failures.
 */
export interface ArchiveFs {
  open(path: string, flags: number, mode?: number): Promise<FileHandle>;
  lstat(path: string): Promise<Stats>;
  stat(path: string): Promise<Stats>;
  readdir(path: string): Promise<Dirent[]>;
  realpath(path: string): Promise<string>;
  readFile(path: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Non-recursive. */
  mkdir(path: string, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  rmdir(path: string): Promise<void>;
  access(path: string, mode: number): Promise<void>;
  statfs(path: string): Promise<{ freeBytes: number; totalBytes: number }>;
}

export const nodeArchiveFs: ArchiveFs = {
  open: (path, flags, mode) => fsp.open(path, flags, mode),
  lstat: path => fsp.lstat(path),
  stat: path => fsp.stat(path),
  readdir: path => fsp.readdir(path, { withFileTypes: true }),
  realpath: path => fsp.realpath(path),
  readFile: path => fsp.readFile(path, "utf8"),
  rename: (from, to) => fsp.rename(from, to),
  unlink: path => fsp.unlink(path),
  mkdir: async (path, mode) => {
    await fsp.mkdir(path, { mode });
  },
  chmod: (path, mode) => fsp.chmod(path, mode),
  rmdir: path => fsp.rmdir(path),
  access: (path, mode) => fsp.access(path, mode),
  statfs: async path => {
    const s = await fsp.statfs(path);
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  },
};

/** The write seam (#7065 wraps it): writes one compressed chunk to a partial. */
export type WriteSeam = (fh: FileHandle, chunk: Buffer) => Promise<void>;
/** The read seam (#7065 wraps it): the stored (compressed) bytes of a segment file. */
export type ReadSeam = (path: string) => Readable;

export const defaultWriteSeam: WriteSeam = async (fh, chunk) => {
  await writeAll(fh, chunk);
};
export const defaultReadSeam: ReadSeam = path => createReadStream(path);

export const yieldToEventLoop = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, 0));

/** Whether a failed file call means "not there", the one failure that is no fault. */
export const isGone = (err: unknown): boolean => {
  const code = errorCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * A read inside one folder of the archive failed: that folder's own trouble. Its
 * files wait and it is named; every other folder is copied (the design
 * document's "What counts as healthy").
 */
export class FolderUnreadError extends Error {
  constructor(readonly code: string = "damaged") {
    super(`a folder of the archive cannot be read (${code})`);
  }
}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

async function writeAll(fh: FileHandle, buf: Buffer): Promise<void> {
  let off = 0;
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off);
    off += bytesWritten;
  }
}

/** What the store knows about one source (keyed by its real path). */
export interface SourceRecord {
  /** Archive key under `files/`, `<folder>/<rest>`. */
  rel: string;
  kind: ArchiveFileKind;
  version: number;
  /** Segments of `version` written so far. */
  segments: number;
  /** Archived logical length of `version`. */
  length: number;
  /** sha256 of the logical file from byte 0 to `length`. */
  sha256: string;
  gzBytes: number;
  /** The source's size, mtime and inode when it was last read. */
  size: number;
  mtimeMs: number;
  ino: number;
}

interface FolderState {
  v: 1;
  sources: Record<string, SourceRecord>;
  /** Highest version used per archive key, across every source. */
  versions: Record<string, number>;
}

export interface ArchiveTotals {
  /** Logical file versions archived (segment 0 lines). */
  files: number;
  /** Versions of kind `main` or `codex-rollout`. */
  transcripts: number;
  bytes: number;
  gzBytes: number;
  /** Bytes archived per UTC day (`YYYY-MM-DD`), the last few days only. */
  days: Record<string, { bytes: number; gzBytes: number }>;
}

function emptyTotals(): ArchiveTotals {
  return { files: 0, transcripts: 0, bytes: 0, gzBytes: 0, days: {} };
}

/** The manifest fields the caller supplies for every segment of one copy. */
export interface SegmentMeta {
  reason: ArchiveReason;
  /** The R7 `rel`: path relative to the index root (or inbox folder). */
  sourceRel: string;
  kind: ArchiveFileKind;
  ccSessionId: string | null;
  parentCcSessionId: string | null;
  hapiSessionId?: string | null;
  namespace?: string | null;
  harness: string;
  /** Extra manifest fields (passthrough). */
  extra?: Record<string, unknown>;
}

export interface CopyRequest {
  /** The source's real path (the record key). */
  source: string;
  /** The per-folder state unit: one segment, or `codex_rollouts/<session>`. */
  folder: string;
  /** Archive key, `<folder>/<rest>`. */
  rel: string;
  meta: SegmentMeta;
}

export type CopyOutcome =
  | "archived"
  | "unchanged"
  | "gone"
  | "not-regular"
  | "source-changed"
  | "verify-failed"
  | "error";

export interface StepBudget {
  maxBytes: number;
  deadlineMs: number;
  now: () => number;
}

export interface ArchiveStoreOptions {
  root: string;
  node: string;
  toolVersion: string;
  fs?: ArchiveFs;
  writeSeam?: WriteSeam;
  readSeam?: ReadSeam;
  now?: () => number;
  segmentMaxBytes?: number;
  /** The server's uid; the root must be owned by it (R16). */
  uid?: number;
  /** Asked just before each commit's rename; false refuses the commit (R8). */
  holdsLock?: () => Promise<boolean>;
  warn?: (message: string) => void;
}

export interface ReconcileReport {
  /** The manifest's last line was torn (ignored with one warning). */
  tornLine: boolean;
  /** The caches were rebuilt from the manifest (an unclean stop). */
  rebuilt: boolean;
  /** Segment files with no manifest line, now recorded as `reconciled`. */
  reconciled: number;
  /** Leftover partials and temps removed from `tmp/`. */
  removedTemps: number;
  /** Manifest lines that did not parse (the torn last line excluded). */
  invalidLines: number;
}

export class RootNotOwnedError extends Error {
  constructor(readonly root: string) {
    super("the archive root is not owned by the server's user");
    this.name = "RootNotOwnedError";
  }
}

/** `tmp/` and `files/` sit on two file systems, so a segment's completing rename would not be atomic. */
export class TmpCrossDeviceError extends Error {
  constructor(readonly root: string) {
    super("the archive's tmp folder is on another file system than files/");
    this.name = "TmpCrossDeviceError";
  }
}

function assertSafeKey(folder: string, rel: string): void {
  const bad = (s: string): boolean =>
    s.length === 0 ||
    s.includes("\0") ||
    s.startsWith("/") ||
    s.split("/").some(p => p === "" || p === "." || p === "..");
  const folderParts = folder.split("/").length;
  if (
    bad(folder) ||
    bad(rel) ||
    folderParts > 2 ||
    !rel.startsWith(`${folder}/`)
  ) {
    throw new Error("unsafe archive key");
  }
}

/** The segment file of (folder, rel, version, segment), relative to the root. */
export function segmentArchivePath(
  folder: string,
  rel: string,
  version: number,
  segment: number
): string {
  assertSafeKey(folder, rel);
  const rest = rel.slice(folder.length + 1);
  const base = version === 1 ? rel : `${folder}/v${version}/${rest}`;
  return `${ARCHIVE_LAYOUT_DIR}/${FILES_DIR}/${base}.seg-${segment}.gz`;
}

/** Splits a segment file path (relative to `files/`) back into its key. */
export function parseSegmentPath(
  underFiles: string
): { folder: string; rel: string; version: number; segment: number } | null {
  const seg = SEGMENT_RE.exec(underFiles);
  if (!seg) return null;
  const parts = underFiles.slice(0, -seg[0].length).split("/");
  const folderLen = parts[0] === CODEX_FOLDER ? 2 : 1;
  if (parts.length <= folderLen) return null;
  const folder = parts.slice(0, folderLen).join("/");
  let rest = parts.slice(folderLen);
  let version = 1;
  const v = /^v(\d+)$/.exec(rest[0] ?? "");
  if (v && rest.length > 1) {
    version = Number(v[1]);
    rest = rest.slice(1);
  }
  return {
    folder,
    rel: `${folder}/${rest.join("/")}`,
    version,
    segment: Number(seg[1]),
  };
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Streams a gzip segment file once: decompressed bytes and hashes. */
export async function verifySegment(
  path: string,
  readSeam: ReadSeam = defaultReadSeam
): Promise<{
  bytes: number;
  sha256: string;
  gzBytes: number;
  gzSha256: string;
}> {
  const gzHash = createHash("sha256");
  const rawHash = createHash("sha256");
  let gzBytes = 0;
  let bytes = 0;
  const src = readSeam(path);
  const gunzip = createGunzip();
  src.on("data", (chunk: Buffer) => {
    gzHash.update(chunk);
    gzBytes += chunk.length;
  });
  src.on("error", err => gunzip.destroy(err));
  src.pipe(gunzip);
  try {
    for await (const chunk of gunzip) {
      rawHash.update(chunk as Buffer);
      bytes += (chunk as Buffer).length;
    }
  } finally {
    src.destroy();
  }
  return {
    bytes,
    sha256: rawHash.digest("hex"),
    gzBytes,
    gzSha256: gzHash.digest("hex"),
  };
}

/**
 * The read seam for later sub-issues (#7057, #7061, #7065): a stream of the
 * logical file `entry` belongs to, from byte 0 to the end of `entry`'s segment
 * (its segments 0..n of the same version, decompressed and concatenated).
 */
export function openLogical(
  root: string,
  entry: Pick<ArchiveManifestLine, "archive" | "segment">,
  readSeam: ReadSeam = defaultReadSeam
): Readable {
  const base = entry.archive.replace(SEGMENT_RE, "");
  async function* segments(): AsyncGenerator<Buffer> {
    for (let k = 0; k <= entry.segment; k++) {
      const src = readSeam(join(root, `${base}.seg-${k}.gz`));
      const gunzip = createGunzip();
      src.on("error", err => gunzip.destroy(err));
      src.pipe(gunzip);
      try {
        for await (const chunk of gunzip) yield chunk as Buffer;
      } finally {
        src.destroy();
      }
    }
  }
  return Readable.from(segments());
}

/** Gzip one segment into an open partial, through the write seam, in order. */
class GzipSink {
  private readonly gz = createGzip({ level: 6 });
  private chain: Promise<void> = Promise.resolve();
  private failure: unknown = null;

  constructor(fh: FileHandle, write: WriteSeam) {
    this.gz.on("error", err => {
      this.failure ??= err;
    });
    this.gz.on("data", (chunk: Buffer) => {
      this.chain = this.chain
        .then(() => write(fh, chunk))
        .catch(err => {
          this.failure ??= err;
        });
    });
  }

  push(buf: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      this.gz.write(buf, err => (err ? reject(err) : resolve()));
    });
  }

  async drain(): Promise<void> {
    await this.chain;
    if (this.failure) throw this.failure;
  }

  async end(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.gz.once("end", () => resolve());
      this.gz.once("error", reject);
      this.gz.end();
    });
    await this.drain();
  }

  destroy(): void {
    this.gz.destroy();
  }
}

interface CommitInput {
  req: CopyRequest;
  version: number;
  segment: number;
  offset: number;
  bytes: number;
  sha256: string;
  gzBytes: number;
  gzSha256: string;
  partialPath: string;
  record: SourceRecord;
}

/**
 * One source's copy, resumable across ticks: `step()` reads at most the
 * budget's bytes (or until its deadline), keeps the source descriptor and the
 * gzip state open between calls, and commits each segment as it completes.
 */
export class CopyJob {
  outcome: CopyOutcome | null = null;
  /** Segments committed by this job. */
  segmentsWritten = 0;
  error: unknown = null;
  /** The failure came from reading the source, not from the archive. */
  sourceFailed = false;
  private fh: FileHandle | null = null;
  private phase: "open" | "prefix" | "copy" = "open";
  private record: SourceRecord | null = null;
  private end = 0;
  private pos = 0;
  private ino = 0;
  private mtimeMs = 0;
  private ctimeMs = 0;
  private logical: Hash = createHash("sha256");
  private version = 1;
  private segment = 0;
  private segStart = 0;
  private segHash: Hash | null = null;
  private gzPrior = 0;
  private partialPath: string | null = null;
  private partialFh: FileHandle | null = null;
  private sink: GzipSink | null = null;

  constructor(
    private readonly store: ArchiveStore,
    readonly req: CopyRequest
  ) {}

  async step(
    budget: StepBudget
  ): Promise<{ done: boolean; bytesRead: number }> {
    let read = 0;
    const spent = (): boolean =>
      read >= budget.maxBytes ||
      (read > 0 && budget.now() >= budget.deadlineMs);
    const room = (): number =>
      Math.max(1, Math.min(READ_CHUNK_BYTES, budget.maxBytes - read));
    try {
      if (this.phase === "open") await this.open();
      while (this.outcome === null) {
        if (this.phase === "prefix") {
          const record = this.record as SourceRecord;
          if (this.pos >= record.length) {
            await this.decideAfterPrefix(record);
            continue;
          }
          if (spent()) break;
          const buf = await this.readAt(
            Math.min(room(), record.length - this.pos)
          );
          if (!buf) break;
          this.logical.update(buf);
          this.pos += buf.length;
          read += buf.length;
          continue;
        }
        if (!this.sink) await this.startSegment();
        const segMax = this.store.segmentMaxBytes;
        if (this.pos >= this.end || this.pos - this.segStart >= segMax) {
          await this.finishSegment();
          if (this.outcome === null && this.pos >= this.end) {
            this.outcome = "archived";
          }
          continue;
        }
        if (spent()) break;
        const buf = await this.readAt(
          Math.min(
            room(),
            this.end - this.pos,
            this.segStart + segMax - this.pos
          )
        );
        if (!buf) break;
        this.logical.update(buf);
        this.segHash?.update(buf);
        await this.sink?.push(buf);
        this.pos += buf.length;
        read += buf.length;
      }
      if (this.outcome === null) await this.sink?.drain();
    } catch (err) {
      this.error = err;
      this.outcome = "error";
    }
    if (this.outcome !== null) await this.release();
    return { done: this.outcome !== null, bytesRead: read };
  }

  /** Stop without finishing: drop the partial, close the source. */
  async abort(): Promise<void> {
    if (this.outcome === null) this.outcome = "error";
    await this.release();
  }

  /** Marks a failure of a call on the source itself. */
  private async source<T>(call: Promise<T>): Promise<T> {
    try {
      return await call;
    } catch (err) {
      this.sourceFailed = true;
      throw err;
    }
  }

  private async open(): Promise<void> {
    const fs = this.store.fs;
    let fh: FileHandle;
    try {
      fh = await fs.open(
        this.req.source,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
      );
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") this.outcome = "gone";
      else if (code === "ELOOP") this.outcome = "not-regular";
      else {
        this.sourceFailed = true;
        throw err;
      }
      return;
    }
    this.fh = fh;
    const st = await this.source(fh.stat());
    if (!st.isFile()) {
      this.outcome = "not-regular";
      return;
    }
    this.end = st.size;
    this.ino = st.ino;
    this.mtimeMs = st.mtimeMs;
    this.ctimeMs = st.ctimeMs;
    this.record = await this.store.getRecord(this.req.folder, this.req.source);
    if (this.record && this.record.length <= this.end) {
      this.phase = "prefix";
    } else {
      await this.beginNewVersion();
    }
  }

  private async beginNewVersion(): Promise<void> {
    this.logical = createHash("sha256");
    this.pos = 0;
    this.version = await this.store.nextVersion(
      this.req.folder,
      this.req.rel,
      this.record
    );
    this.segment = 0;
    this.gzPrior = 0;
    this.phase = "copy";
  }

  private async decideAfterPrefix(record: SourceRecord): Promise<void> {
    if (this.logical.copy().digest("hex") !== record.sha256) {
      await this.beginNewVersion();
      return;
    }
    if (this.end === record.length) {
      await this.store.touchRecord(this.req.folder, this.req.source, {
        size: this.end,
        mtimeMs: this.mtimeMs,
        ino: this.ino,
      });
      this.outcome = "unchanged";
      return;
    }
    const { folder, rel } = this.req;
    const { version, segments } = record;
    if (await this.store.segmentExists(folder, rel, version, segments)) {
      // A segment file no manifest line names holds the place: a new version
      // starts beside it, or this source could never be copied again.
      await this.beginNewVersion();
      return;
    }
    this.version = record.version;
    this.segment = record.segments;
    this.gzPrior = record.gzBytes;
    this.phase = "copy";
  }

  /** Reads `n` bytes at `pos`; null (and `source-changed`) when the file shrank. */
  private async readAt(n: number): Promise<Buffer | null> {
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await this.source(
      (this.fh as FileHandle).read(buf, 0, n, this.pos)
    );
    if (bytesRead === 0) {
      this.outcome = "source-changed";
      return null;
    }
    return buf.subarray(0, bytesRead);
  }

  private async startSegment(): Promise<void> {
    this.segStart = this.pos;
    this.segHash = createHash("sha256");
    this.partialPath = join(
      this.store.tmpDir,
      `${randomBytes(12).toString("hex")}.partial`
    );
    const fh = await this.store.fs.open(
      this.partialPath,
      CREATE_NEW,
      FILE_MODE
    );
    this.partialFh = fh;
    await fh.chmod(FILE_MODE);
    this.sink = new GzipSink(fh, this.store.writeSeam);
  }

  private async finishSegment(): Promise<void> {
    const sink = this.sink as GzipSink;
    const partialFh = this.partialFh as FileHandle;
    const partialPath = this.partialPath as string;
    await sink.end();
    await partialFh.sync();
    await partialFh.close();
    this.partialFh = null;
    this.sink = null;
    const bytes = this.pos - this.segStart;
    const segSha = (this.segHash as Hash).digest("hex");
    // R2 / V8: the bytes came from the open descriptor, over many reads. Any
    // write since the open discards the partial, or old and new bytes would be
    // one "verified" copy of a file that never was. A source unlinked meanwhile
    // is whole, so its own change time does not count.
    const st = await this.source((this.fh as FileHandle).stat());
    let replaced = st.size !== this.end || st.mtimeMs !== this.mtimeMs;
    try {
      const atPath = await this.store.fs.lstat(this.req.source);
      if (atPath.ino !== this.ino || atPath.ctimeMs !== this.ctimeMs)
        replaced = true;
    } catch (err) {
      if (errorCode(err) !== "ENOENT") {
        this.sourceFailed = true;
        throw err;
      }
    }
    if (replaced) {
      this.outcome = "source-changed";
      return;
    }
    let check: Awaited<ReturnType<typeof verifySegment>> | null = null;
    try {
      check = await verifySegment(partialPath, this.store.readSeam);
    } catch {
      check = null;
    }
    if (!check || check.bytes !== bytes || check.sha256 !== segSha) {
      this.outcome = "verify-failed";
      return;
    }
    const sha256 = this.logical.copy().digest("hex");
    const gzTotal = this.gzPrior + check.gzBytes;
    await this.store.commitSegment({
      req: this.req,
      version: this.version,
      segment: this.segment,
      offset: this.segStart,
      bytes,
      sha256,
      gzBytes: check.gzBytes,
      gzSha256: check.gzSha256,
      partialPath,
      record: {
        rel: this.req.rel,
        kind: this.req.meta.kind,
        version: this.version,
        segments: this.segment + 1,
        length: this.pos,
        sha256,
        gzBytes: gzTotal,
        size: this.end,
        mtimeMs: this.mtimeMs,
        ino: this.ino,
      },
    });
    this.partialPath = null;
    this.gzPrior = gzTotal;
    this.segment += 1;
    this.segmentsWritten += 1;
  }

  private async release(): Promise<void> {
    this.sink?.destroy();
    this.sink = null;
    if (this.partialFh) await this.partialFh.close().catch(() => undefined);
    this.partialFh = null;
    if (this.partialPath) {
      await this.store.fs.unlink(this.partialPath).catch(() => undefined);
      this.partialPath = null;
    }
    if (this.fh) await this.fh.close().catch(() => undefined);
    this.fh = null;
  }
}

export class ArchiveStore {
  readonly root: string;
  readonly layoutDir: string;
  readonly filesDir: string;
  readonly tmpDir: string;
  readonly manifestPath: string;
  readonly fs: ArchiveFs;
  readonly writeSeam: WriteSeam;
  readonly readSeam: ReadSeam;
  readonly segmentMaxBytes: number;
  private readonly node: string;
  private readonly toolVersion: string;
  private readonly now: () => number;
  private readonly uid: number | null;
  private readonly holdsLock: () => Promise<boolean>;
  private readonly warn: (message: string) => void;
  private readonly folders = new Map<string, FolderState>();
  private readonly dirty = new Set<string>();
  private totalsState: ArchiveTotals = emptyTotals();
  private manifestBytes = 0;
  private needsNewline = false;
  private markedDirty = false;
  private rebuildNeeded = false;
  /** Folders with a damaged cache: the next rebuild writes them a new one. */
  private readonly damaged = new Set<string>();
  /** Folders and segments with no manifest line that the last rebuild could not read. */
  unreadPlaces = 0;
  private lookedAgain = false;
  private layoutReady = false;

  constructor(opts: ArchiveStoreOptions) {
    this.root = opts.root;
    this.layoutDir = join(opts.root, ARCHIVE_LAYOUT_DIR);
    this.filesDir = join(this.layoutDir, FILES_DIR);
    this.tmpDir = join(this.layoutDir, TMP_DIR);
    this.manifestPath = join(this.layoutDir, MANIFEST_FILE);
    this.fs = opts.fs ?? nodeArchiveFs;
    this.writeSeam = opts.writeSeam ?? defaultWriteSeam;
    this.readSeam = opts.readSeam ?? defaultReadSeam;
    this.segmentMaxBytes = opts.segmentMaxBytes ?? SEGMENT_MAX_BYTES;
    this.node = opts.node;
    this.toolVersion = opts.toolVersion;
    this.now = opts.now ?? Date.now;
    this.uid =
      opts.uid ??
      (typeof process.getuid === "function" ? process.getuid() : null);
    this.holdsLock = opts.holdsLock ?? (async () => true);
    this.warn = opts.warn ?? (message => console.warn(message));
  }

  /** A commit failed after its rename; the next reconcile() rebuilds. */
  get needsRebuild(): boolean {
    return this.rebuildNeeded;
  }

  totals(): ArchiveTotals {
    return this.totalsState;
  }

  /** Average compressed and raw bytes archived per day over the last 7 days. */
  dailyRate(): { bytes: number; gzBytes: number } {
    const cutoff = utcDay(this.now() - 7 * 86_400_000);
    let bytes = 0;
    let gzBytes = 0;
    for (const [day, v] of Object.entries(this.totalsState.days)) {
      if (day <= cutoff) continue;
      bytes += v.bytes;
      gzBytes += v.gzBytes;
    }
    return { bytes: bytes / 7, gzBytes: gzBytes / 7 };
  }

  /** Creates `hapimatic-v1/`, `files/` and `tmp/` (0700); refuses a foreign root. */
  async ensureLayout(): Promise<void> {
    const st = await this.fs.lstat(this.root);
    if (!st.isDirectory() || (this.uid !== null && st.uid !== this.uid)) {
      throw new RootNotOwnedError(this.root);
    }
    await this.ensureDir(this.filesDir);
    await this.ensureDir(this.tmpDir);
    const filesDev = (await this.fs.lstat(this.filesDir)).dev;
    if ((await this.fs.lstat(this.tmpDir)).dev !== filesDev) {
      throw new TmpCrossDeviceError(this.root);
    }
    this.layoutReady = true;
  }

  /** mkdir each missing level below the root with an explicit 0700 chmod. */
  async ensureDir(abs: string): Promise<void> {
    const relPath = abs.slice(this.root.length + 1);
    if (!abs.startsWith(`${this.root}/`) || relPath.length === 0) {
      throw new Error("archive folder outside the root");
    }
    let cur = this.root;
    for (const part of relPath.split("/")) {
      cur = join(cur, part);
      try {
        await this.fs.mkdir(cur, DIR_MODE);
        await this.fs.chmod(cur, DIR_MODE);
        await this.fsyncDir(dirname(cur)); // the new folder's own name
      } catch (err) {
        if (errorCode(err) !== "EEXIST") throw err;
        const st = await this.fs.lstat(cur);
        if (!st.isDirectory()) throw new Error("archive path is not a folder");
      }
    }
  }

  private async fsyncDir(dir: string): Promise<void> {
    const fh = await this.fs.open(
      dir,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY
    );
    try {
      await fh.sync();
    } catch (err) {
      if (!NO_DIR_FSYNC.has(errorCode(err) ?? "")) throw err;
    } finally {
      await fh.close();
    }
  }

  /** Atomic JSON write: a 0600 temp in `tmp/`, fsynced, renamed over `path`. */
  private async writeJsonAtomic(path: string, value: unknown): Promise<void> {
    const tmp = join(this.tmpDir, `${randomBytes(12).toString("hex")}.tmp`);
    const fh = await this.fs.open(tmp, CREATE_NEW, FILE_MODE);
    try {
      await fh.chmod(FILE_MODE);
      await writeAll(fh, Buffer.from(`${JSON.stringify(value)}\n`));
      await fh.sync();
    } finally {
      await fh.close();
    }
    await this.fs.rename(tmp, path).catch(async err => {
      await this.fs.unlink(tmp).catch(() => undefined);
      throw err;
    });
  }

  private async readJson(path: string): Promise<unknown> {
    try {
      return JSON.parse(await this.fs.readFile(path)) as unknown;
    } catch {
      return null;
    }
  }

  private folderStatePath(folder: string): string {
    return join(this.filesDir, folder, FOLDER_STATE_FILE);
  }

  private async loadFolder(folder: string): Promise<FolderState> {
    const cached = this.folders.get(folder);
    if (cached) {
      this.folders.delete(folder);
      this.folders.set(folder, cached);
      return cached;
    }
    let state: FolderState = { v: 1, sources: {}, versions: {} };
    try {
      const text = await this.fs.readFile(this.folderStatePath(folder));
      const raw = JSON.parse(text) as FolderState | null;
      if (raw?.v !== 1 || !raw.sources || !raw.versions)
        throw new SyntaxError("not a folder cache");
      state = raw;
    } catch (err) {
      // Not read is not empty: the folder would be stored again, for good. It
      // waits instead; the rebuild from the manifest replaces a damaged cache.
      if (err instanceof SyntaxError) {
        this.damaged.add(folder);
        this.rebuildNeeded = true;
      }
      if (!isGone(err)) throw new FolderUnreadError(errorCode(err));
    }
    this.folders.set(folder, state);
    if (this.folders.size > FOLDER_CACHE_MAX) {
      for (const key of this.folders.keys()) {
        if (this.folders.size <= FOLDER_CACHE_MAX) break;
        if (!this.dirty.has(key)) this.folders.delete(key);
      }
    }
    return state;
  }

  async getRecord(
    folder: string,
    source: string
  ): Promise<SourceRecord | null> {
    const state = await this.loadFolder(folder);
    return state.sources[source] ?? null;
  }

  /** True when the record says this exact source state is archived. */
  static matches(
    record: SourceRecord | null,
    st: { size: number; mtimeMs: number; ino: number }
  ): boolean {
    return (
      record !== null &&
      record.length === st.size &&
      record.size === st.size &&
      record.mtimeMs === st.mtimeMs &&
      record.ino === st.ino
    );
  }

  /** True when a segment file already sits at that key, recorded or not. */
  async segmentExists(
    folder: string,
    rel: string,
    version: number,
    segment: number
  ): Promise<boolean> {
    const path = segmentArchivePath(folder, rel, version, segment);
    try {
      await this.fs.lstat(join(this.root, path));
      return true;
    } catch (err) {
      if (isGone(err)) return false;
      throw new FolderUnreadError(errorCode(err));
    }
  }

  /** The next version of `rel`; a number taken by an unrecorded segment file is skipped. */
  async nextVersion(
    folder: string,
    rel: string,
    record: SourceRecord | null
  ): Promise<number> {
    const state = await this.loadFolder(folder);
    let version = Math.max(state.versions[rel] ?? 0, record?.version ?? 0) + 1;
    while (await this.segmentExists(folder, rel, version, 0)) version += 1;
    return version;
  }

  async touchRecord(
    folder: string,
    source: string,
    st: { size: number; mtimeMs: number; ino: number }
  ): Promise<void> {
    const state = await this.loadFolder(folder);
    const record = state.sources[source];
    if (!record) return;
    state.sources[source] = { ...record, ...st };
    this.dirty.add(folder);
  }

  beginCopy(req: CopyRequest): CopyJob {
    assertSafeKey(req.folder, req.rel);
    if (!this.layoutReady) throw new Error("archive layout not ready");
    return new CopyJob(this, req);
  }

  private lineHead(): Record<string, unknown> {
    const tool = { name: "hapimatic", version: this.toolVersion };
    const at = new Date(this.now()).toISOString();
    return { v: 1, at, tool, node: this.node };
  }

  private buildLine(input: CommitInput, archive: string): ArchiveManifestLine {
    const { req } = input;
    return ArchiveManifestLineSchema.parse({
      ...this.lineHead(),
      reason: req.meta.reason,
      source: req.source,
      rel: req.meta.sourceRel,
      kind: req.meta.kind,
      ccSessionId: req.meta.ccSessionId,
      parentCcSessionId: req.meta.parentCcSessionId,
      hapiSessionId: req.meta.hapiSessionId ?? null,
      namespace: req.meta.namespace ?? null,
      harness: req.meta.harness,
      version: input.version,
      segment: input.segment,
      offset: input.offset,
      bytes: input.bytes,
      sha256: input.sha256,
      gzBytes: input.gzBytes,
      gzSha256: input.gzSha256,
      archive,
      ...req.meta.extra,
      key: req.rel,
      srcMtimeMs: input.record.mtimeMs,
      srcIno: input.record.ino,
    });
  }

  /** rename (never over a file), fsync the folder, append + fsync the line. */
  async commitSegment(input: CommitInput): Promise<void> {
    if (this.rebuildNeeded) throw new Error("the archive needs a rebuild");
    const { req } = input;
    const archive = segmentArchivePath(
      req.folder,
      req.rel,
      input.version,
      input.segment
    );
    const target = join(this.root, archive);
    const line = this.buildLine(input, archive);
    await this.ensureDir(dirname(target));
    if (
      await this.segmentExists(
        req.folder,
        req.rel,
        input.version,
        input.segment
      )
    ) {
      throw new Error("archive segment already exists");
    }
    // Before the rename: a cache that cannot be read fails this copy with nothing in place.
    const state = await this.loadFolder(req.folder);
    this.dirty.add(req.folder); // it stays loaded until it is written
    await this.markDirty();
    if (!(await this.holdsLock())) throw new Error("the root's lock is lost");
    await this.fs.rename(input.partialPath, target);
    try {
      await this.fsyncDir(dirname(target));
      await this.appendLine(line);
    } catch (err) {
      // The segment file is in place with no manifest line: the caches must
      // not be marked clean, and reconcile() records it (reviewer I1).
      this.rebuildNeeded = true;
      throw err;
    }
    state.sources[req.source] = input.record;
    state.versions[req.rel] = Math.max(
      state.versions[req.rel] ?? 0,
      input.version
    );
    this.addToTotals(line);
  }

  private async markDirty(): Promise<void> {
    if (this.markedDirty) return;
    await this.writeJsonAtomic(join(this.layoutDir, CLEAN_MARKER_FILE), {
      v: 1,
      clean: false,
    });
    this.markedDirty = true;
  }

  private async appendLine(line: ArchiveManifestLine): Promise<void> {
    const text = `${this.needsNewline ? "\n" : ""}${JSON.stringify(line)}\n`;
    const created = this.manifestBytes === 0;
    const fh = await this.fs.open(
      this.manifestPath,
      fsConstants.O_WRONLY |
        fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_NOFOLLOW,
      FILE_MODE
    );
    const buf = Buffer.from(text);
    try {
      if (created) await fh.chmod(FILE_MODE);
      await writeAll(fh, buf);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (created) await this.fsyncDir(this.layoutDir);
    this.needsNewline = false;
    this.manifestBytes += buf.length;
  }

  private addToTotals(line: ArchiveManifestLine): void {
    const t = this.totalsState;
    if (line.segment === 0) {
      t.files += 1;
      if (line.kind === "main" || line.kind === "codex-rollout") {
        t.transcripts += 1;
      }
    }
    t.bytes += line.bytes;
    t.gzBytes += line.gzBytes;
    // The daily growth (daysToFloor) counts steady-state copies only: a
    // first-pass backlog or a reconciled segment is not a day's growth.
    if (line.reason === "backfill" || line.reason === "reconciled") return;
    const at = Date.parse(line.at) || this.now();
    const written = line.srcMtimeMs;
    if (typeof written === "number" && at - written > GROWTH_MAX_AGE_MS) return;
    const day = utcDay(at);
    const d = (t.days[day] ??= { bytes: 0, gzBytes: 0 });
    d.bytes += line.bytes;
    d.gzBytes += line.gzBytes;
    const keep = Object.keys(t.days).sort().slice(-TOTALS_DAYS_KEPT);
    for (const k of Object.keys(t.days))
      if (!keep.includes(k)) delete t.days[k];
  }

  /** Writes dirty folder states and the totals, then marks the caches clean. */
  async flush(): Promise<void> {
    if (!this.layoutReady || this.rebuildNeeded) return;
    if (this.dirty.size === 0 && !this.markedDirty) return;
    const failed = await this.writeCaches();
    if (failed) throw failed;
  }

  /** Returns why a folder's cache could not be written: it stays loaded, and the archive unclean. */
  private async writeCaches(): Promise<unknown> {
    let failed: unknown = null;
    for (const folder of [...this.dirty]) {
      const state = this.folders.get(folder);
      try {
        if (state) {
          await this.ensureDir(join(this.filesDir, folder));
          await this.writeJsonAtomic(this.folderStatePath(folder), state);
        }
        this.dirty.delete(folder);
      } catch (err) {
        failed ??= err;
      }
    }
    await this.writeJsonAtomic(join(this.layoutDir, TOTALS_FILE), {
      v: 1,
      manifestBytes: this.manifestBytes,
      ...this.totalsState,
    });
    await this.writeJsonAtomic(join(this.layoutDir, CLEAN_MARKER_FILE), {
      v: 1,
      clean: this.unreadPlaces === 0 && failed === null, // else the next start looks again
      manifestBytes: this.manifestBytes,
    });
    this.markedDirty = false;
    return failed;
  }

  /**
   * Once per start, before any copy: remove leftover temps, note a torn last
   * manifest line, and after an unclean stop rebuild the caches from the
   * manifest and record segment files that have no line (`reconciled`).
   */
  async reconcile(): Promise<ReconcileReport> {
    await this.ensureLayout();
    const report: ReconcileReport = {
      tornLine: false,
      rebuilt: false,
      reconciled: 0,
      removedTemps: 0,
      invalidLines: 0,
    };
    for (const entry of await this.fs.readdir(this.tmpDir)) {
      if (entry.isDirectory()) continue;
      await this.fs
        .unlink(join(this.tmpDir, entry.name))
        .catch(() => undefined);
      report.removedTemps += 1;
    }
    this.manifestBytes = 0;
    this.needsNewline = false;
    try {
      const st = await this.fs.lstat(this.manifestPath);
      this.manifestBytes = st.size;
      if (st.size > 0) {
        const fh = await this.fs.open(
          this.manifestPath,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
        );
        try {
          const last = Buffer.alloc(1);
          await fh.read(last, 0, 1, st.size - 1);
          this.needsNewline = last[0] !== 0x0a;
        } finally {
          await fh.close();
        }
      }
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
    if (this.needsNewline) {
      report.tornLine = true;
      this.warn(
        "[TranscriptArchive] ignoring a torn last manifest line (a crash mid-append)"
      );
    }
    const marker = (await this.readJson(
      join(this.layoutDir, CLEAN_MARKER_FILE)
    )) as { clean?: boolean; manifestBytes?: number } | null;
    const totals = (await this.readJson(join(this.layoutDir, TOTALS_FILE))) as
      | (ArchiveTotals & { manifestBytes?: number })
      | null;
    const clean =
      (!this.rebuildNeeded &&
        marker?.clean === true &&
        marker.manifestBytes === this.manifestBytes &&
        totals?.manifestBytes === this.manifestBytes) ||
      (!this.rebuildNeeded && marker === null && this.manifestBytes === 0);
    if (clean) {
      this.totalsState = totals
        ? {
            files: totals.files ?? 0,
            transcripts: totals.transcripts ?? 0,
            bytes: totals.bytes ?? 0,
            gzBytes: totals.gzBytes ?? 0,
            days: totals.days ?? {},
          }
        : emptyTotals();
      this.markedDirty = false;
      return report;
    }
    report.rebuilt = true;
    this.rebuildNeeded = true; // until the rebuilt caches are written
    await this.rebuildFromManifest(report);
    this.rebuildNeeded = false;
    return report;
  }

  /** The manifest's lines, one at a time; the event loop turns between batches. */
  private async *manifestLines(
    report: ReconcileReport
  ): AsyncGenerator<ArchiveManifestLine> {
    if (this.manifestBytes === 0) return;
    const text = await this.fs.readFile(this.manifestPath);
    for (let from = 0, n = 1; from < text.length; n++) {
      if (n % YIELD_EVERY === 0) await yieldToEventLoop();
      const end = text.indexOf("\n", from);
      const raw = text.slice(from, end < 0 ? text.length : end);
      from = end < 0 ? text.length : end + 1;
      if (!raw.trim()) continue;
      let parsed: ArchiveManifestLine | null = null;
      try {
        const result = ArchiveManifestLineSchema.safeParse(JSON.parse(raw));
        parsed = result.success ? result.data : null;
      } catch {
        parsed = null;
      }
      if (parsed) yield parsed;
      else if (!(end < 0 && report.tornLine)) report.invalidLines += 1;
    }
  }

  private async rebuildFromManifest(report: ReconcileReport): Promise<void> {
    const byArchive = new Map<string, ArchiveManifestLine>();
    this.folders.clear();
    this.dirty.clear();
    this.totalsState = emptyTotals();
    this.unreadPlaces = 0;
    for await (const line of this.manifestLines(report)) {
      byArchive.set(line.archive, line);
      this.applyLine(line);
    }
    for (const folder of this.damaged) {
      if (!this.folders.has(folder))
        this.folders.set(folder, { v: 1, sources: {}, versions: {} });
      this.dirty.add(folder);
    }
    const orphans = (await this.walkSegments(this.filesDir, ""))
      .filter(p => !byArchive.has(`${ARCHIVE_LAYOUT_DIR}/${FILES_DIR}/${p}`))
      .map(p => ({ path: p, key: parseSegmentPath(p) }))
      .filter(o => o.key !== null)
      .sort((a, b) =>
        a.key!.rel === b.key!.rel
          ? a.key!.version - b.key!.version || a.key!.segment - b.key!.segment
          : a.key!.rel < b.key!.rel
            ? -1
            : 1
      );
    for (const orphan of orphans) {
      const line = await this.reconcileOrphan(
        orphan.path,
        orphan.key!,
        byArchive
      );
      if (!line) continue;
      byArchive.set(line.archive, line);
      this.applyLine(line);
      report.reconciled += 1;
    }
    // A refusal may pass: one more look on the next tick, then the rest goes on.
    if (this.unreadPlaces > 0 && !this.lookedAgain) {
      this.lookedAgain = true;
      throw new FolderUnreadError("looking again");
    }
    this.markedDirty = true;
    if (await this.writeCaches()) this.unreadPlaces ||= 1;
    this.damaged.clear();
  }

  /** Folds one manifest line into the in-memory caches (the rebuild path). */
  private applyLine(line: ArchiveManifestLine): void {
    this.addToTotals(line);
    const key = typeof line.key === "string" ? line.key : null;
    const parsed = parseSegmentPath(
      line.archive.slice(`${ARCHIVE_LAYOUT_DIR}/${FILES_DIR}/`.length)
    );
    if (!parsed) return;
    const rel = key ?? parsed.rel;
    let state = this.folders.get(parsed.folder);
    if (!state) {
      state = { v: 1, sources: {}, versions: {} };
      this.folders.set(parsed.folder, state);
    }
    state.versions[rel] = Math.max(state.versions[rel] ?? 0, line.version);
    this.dirty.add(parsed.folder);
    if (!line.source) return;
    const prior = state.sources[line.source];
    // A segment recorded late never takes its source back to an older version.
    if (prior && prior.version > line.version) return;
    const sameVersion = prior && prior.version === line.version;
    const end = line.offset + line.bytes;
    state.sources[line.source] = {
      rel,
      kind: line.kind,
      version: line.version,
      segments: line.segment + 1,
      length: end,
      sha256: line.sha256,
      gzBytes: (sameVersion ? prior.gzBytes : 0) + line.gzBytes,
      size: end,
      mtimeMs: typeof line.srcMtimeMs === "number" ? line.srcMtimeMs : -1,
      ino: typeof line.srcIno === "number" ? line.srcIno : -1,
    };
  }

  private async walkSegments(dir: string, prefix: string): Promise<string[]> {
    const out: string[] = [];
    let entries: Dirent[];
    try {
      entries = await this.fs.readdir(dir);
    } catch (err) {
      if (!isGone(err) && prefix === "") throw err;
      if (!isGone(err)) this.unreadPlaces += 1; // a segment in it may have no line
      return out;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        for (const p of await this.walkSegments(join(dir, entry.name), rel)) {
          out.push(p);
        }
      } else if (entry.isFile() && SEGMENT_RE.test(entry.name)) {
        out.push(rel);
      }
    }
    return out;
  }

  private async reconcileOrphan(
    underFiles: string,
    key: { folder: string; rel: string; version: number; segment: number },
    byArchive: Map<string, ArchiveManifestLine>
  ): Promise<ArchiveManifestLine | null> {
    const archive = `${ARCHIVE_LAYOUT_DIR}/${FILES_DIR}/${underFiles}`;
    let prev: ArchiveManifestLine | null = null;
    if (key.segment > 0) {
      const prevArchive = segmentArchivePath(
        key.folder,
        key.rel,
        key.version,
        key.segment - 1
      );
      prev = byArchive.get(prevArchive) ?? null;
      if (!prev) {
        this.warn(
          "[TranscriptArchive] a segment file has no manifest line and no prior segment; left unrecorded"
        );
        return null;
      }
    }
    let line: ArchiveManifestLine;
    try {
      const own = await verifySegment(join(this.root, archive), this.readSeam);
      const logical = createHash("sha256");
      for await (const chunk of openLogical(
        this.root,
        { archive, segment: key.segment },
        this.readSeam
      )) {
        logical.update(chunk as Buffer);
      }
      line = ArchiveManifestLineSchema.parse({
        ...this.lineHead(),
        reason: "reconciled",
        source: prev?.source ?? "",
        rel: prev?.rel ?? key.rel.slice(key.folder.length + 1),
        kind: prev?.kind ?? "other",
        ccSessionId: prev?.ccSessionId ?? null,
        parentCcSessionId: prev?.parentCcSessionId ?? null,
        hapiSessionId: prev?.hapiSessionId ?? null,
        namespace: prev?.namespace ?? null,
        harness: prev?.harness ?? "unknown",
        version: key.version,
        segment: key.segment,
        offset: prev ? prev.offset + prev.bytes : 0,
        bytes: own.bytes,
        sha256: logical.digest("hex"),
        gzBytes: own.gzBytes,
        gzSha256: own.gzSha256,
        archive,
        key: key.rel,
        srcMtimeMs: -1,
        srcIno: typeof prev?.srcIno === "number" ? prev.srcIno : -1,
      });
    } catch (err) {
      // A system error says "not read", not "bad": the segment stays named.
      if (/^E[A-Z]+$/.test(errorCode(err) ?? "")) this.unreadPlaces += 1;
      this.warn(
        "[TranscriptArchive] a segment file with no manifest line did not verify; left unrecorded"
      );
      return null;
    }
    // Outside the try: a line that cannot be written is the archive's failure,
    // never a bad segment, and the rebuild must run again.
    await this.appendLine(line);
    return line;
  }
}
