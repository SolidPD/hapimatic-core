// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { resolveDefaultArchiveRoot } from "@hapi/protocol/transcriptArchive";
import { errorCode, type ArchiveFs } from "./archiveStore";

/**
 * The archive root (#7056 R5, R6): where it comes from, what it may not sit
 * inside, and the free space it must keep. Every call on the root is
 * asynchronous, has a timeout, and is not repeated while an earlier one has
 * not returned ({@link TimedCalls}), because the root is likely a network
 * mount and a mount that stops answering must cost one waiting call, not the
 * server's event loop nor its worker threads.
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const FLOOR_MIN_BYTES = 5 * GiB;
const FLOOR_FRACTION = 0.05;
const BACKUP_MIN_FREE_MB_DEFAULT = 4096;
const GIT_TIMEOUT_MS = 10_000;
const GIT_RECHECK_MS = 10 * 60_000;
const STAGED_DB_FILES =
  "hapi.db telemetry.db transcripts.db scorecard.db provisioner-audit.sqlite".split(
    " "
  );

export type GitIgnoreVerdict = "ignored" | "not-ignored" | "error";

export class RootTimeoutError extends Error {}

/** `settings.json` cannot be read, so whether it names a root is not known. */
export class SettingsUnreadableError extends Error {}

/** Runs calls with a timeout; while a call that timed out has still not returned, starts no other with its key. */
export class TimedCalls {
  private readonly stuck = new Set<string>();

  constructor(private readonly timeoutMs: number) {}

  isStuck(key: string): boolean {
    return this.stuck.has(key);
  }

  run<T>(key: string, call: () => Promise<T>): Promise<T> {
    if (this.stuck.has(key)) {
      return Promise.reject(
        new RootTimeoutError("an earlier call still waits")
      );
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.stuck.add(key);
        reject(new RootTimeoutError("timeout"));
      }, this.timeoutMs);
      const settled = (): void => {
        clearTimeout(timer);
        this.stuck.delete(key);
      };
      Promise.resolve().then(call).finally(settled).then(resolve, reject);
    });
  }
}

export interface RootOptions {
  dataDir: string;
  homeDir: string;
  env: Record<string, string | undefined>;
  fs: ArchiveFs;
  now: () => number;
  uid: number | null;
  sourceRepoRoot: string | null;
  serverSettingsRoot: () => Promise<string | null>;
  gitCheckIgnore: (top: string, path: string) => Promise<GitIgnoreVerdict>;
  isMountPoint: (path: string) => Promise<boolean>;
  isCloudVm: () => boolean;
  stagedDbBytes: () => Promise<number>;
  freeSpace: (
    path: string
  ) => Promise<{ freeBytes: number; totalBytes: number }>;
}

export interface RootTarget {
  path: string;
  /** Named by the environment or the settings (such a root is never created). */
  configured: boolean;
}

function isInside(child: string, parent: string): boolean {
  return (
    child === parent ||
    child.startsWith(parent.endsWith("/") ? parent : `${parent}/`)
  );
}

/**
 * R5's `git check-ignore`, with no shell: the arguments as a list, a timeout,
 * `--` before the path, the fsmonitor hook off and the caller's GIT_*
 * variables dropped. `top` is the work tree found above the root and `path`
 * the root itself, both absolute; nothing a session or a file name shapes.
 */
export function gitCheckIgnore(
  top: string,
  path: string,
  timeoutMs: number = GIT_TIMEOUT_MS
): Promise<GitIgnoreVerdict> {
  const unsafe = (s: string): boolean => !isAbsolute(s) || /[\0\r\n]/.test(s);
  if (unsafe(top) || unsafe(path)) return Promise.resolve("error");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  }
  return new Promise(resolve => {
    execFile(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        top,
        "check-ignore",
        "-q",
        "--",
        path,
      ],
      { timeout: timeoutMs, windowsHide: true, env },
      err => {
        if (!err) return resolve("ignored");
        resolve(
          (err as { code?: unknown }).code === 1 ? "not-ignored" : "error"
        );
      }
    );
  });
}

/** The source checkout this module runs from, or null (a compiled binary). */
export function findSourceRepoRoot(): string | null {
  try {
    let dir = import.meta.dir;
    if (!existsSync(dir)) return null;
    for (;;) {
      if (existsSync(join(dir, ".git"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

export async function isMountPoint(
  fs: ArchiveFs,
  path: string
): Promise<boolean> {
  const parent = dirname(path);
  if (parent === path) return true;
  const [own, up] = await Promise.all([fs.stat(path), fs.stat(parent)]);
  return own.dev !== up.dev;
}

/** An estimate of the backup's staged databases: the live stores' sizes. */
export async function stagedDbBytes(
  fs: ArchiveFs,
  dataDir: string
): Promise<number> {
  let total = 0;
  for (const name of STAGED_DB_FILES) {
    total += await fs.stat(join(dataDir, name)).then(
      st => st.size,
      () => 0
    );
  }
  return total;
}

/**
 * The server settings' `transcriptArchiveRoot`. Null (use the default root)
 * only when the file or the key is absent: a file that cannot be read or
 * parsed, or a value that is not a string, throws, because reading it as "not
 * set" would start a second full archive on the home disk (R6).
 */
export async function readServerSettingsRoot(
  fs: ArchiveFs,
  dataDir: string
): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(join(dataDir, "settings.json")));
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw new SettingsUnreadableError("settings.json cannot be read");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsUnreadableError("settings.json is not an object");
  }
  const value = (parsed as { transcriptArchiveRoot?: unknown })
    .transcriptArchiveRoot;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new SettingsUnreadableError("transcriptArchiveRoot is not a string");
  }
  return value.trim() || null;
}

/** One archiver's view of its root. */
export class ArchiveRoot {
  /** The root path the checks run for: the key of its timed calls. */
  private key = "";
  private readonly gitVerdicts = new Map<
    string,
    { ignored: boolean; at: number }
  >();

  constructor(
    private readonly o: RootOptions,
    readonly calls: TimedCalls
  ) {}

  /** A call on the root itself, under its own key. */
  root<T>(call: () => Promise<T>): Promise<T> {
    return this.calls.run(this.key, call);
  }

  /** True while a timed-out call on the root has still not returned. */
  isStuck(): boolean {
    return this.calls.isStuck(this.key);
  }

  /** R5's order: the environment, the server settings, the machine-wide default. */
  async resolveTarget(): Promise<RootTarget> {
    const expand = (p: string): string =>
      p.startsWith("~/") ? join(this.o.homeDir, p.slice(2)) : p;
    const fromEnv = this.o.env.HAPI_TRANSCRIPT_ARCHIVE_ROOT?.trim();
    if (fromEnv) return { path: expand(fromEnv), configured: true };
    const fromSettings = await this.calls
      .run("settings.json", () => this.o.serverSettingsRoot())
      .catch(err => {
        if (!(err instanceof RootTimeoutError)) throw err;
        throw new SettingsUnreadableError("settings.json does not answer");
      });
    if (fromSettings) return { path: expand(fromSettings), configured: true };
    return {
      path: resolveDefaultArchiveRoot(this.o.env, this.o.homeDir),
      configured: false,
    };
  }

  /** The real path of `p`, through its nearest existing ancestor. */
  private async realOf(p: string): Promise<string> {
    let cur = p;
    const rest: string[] = [];
    for (;;) {
      try {
        const real = await this.o.fs.realpath(cur);
        return rest.length > 0 ? join(real, ...rest.reverse()) : real;
      } catch (err) {
        const code = errorCode(err);
        if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
        const parent = dirname(cur);
        if (parent === cur) return p;
        rest.push(basename(cur));
        cur = parent;
      }
    }
  }

  /** The nearest ancestor of `p` (itself included) holding `child`, if any. */
  private async upward(p: string, child = ""): Promise<string | null> {
    for (let cur = p; ; cur = dirname(cur)) {
      const found = await this.o.fs.lstat(join(cur, child)).then(
        () => true,
        () => false
      );
      if (found) return cur;
      if (dirname(cur) === cur) return null;
    }
  }

  /** The real path of a folder on the home disk, timed under its own key. */
  private home(path: string): Promise<string> {
    return this.calls.run(path, () => this.realOf(path));
  }

  /** R5 and R6's root checks: a pause code, or the root's real path. */
  async validate(
    target: RootTarget,
    indexRoots: string[]
  ): Promise<{ code: string } | { real: string }> {
    this.key = target.path;
    const code = (reason: string): { code: string } => ({ code: reason });
    const uploads = (p: string): boolean =>
      p.split("/").some(c => c === "UserFileUploads" || c === "GeneratedFiles");
    const p = target.path;
    if (!isAbsolute(p) || p.includes("\0")) return code("root-invalid");
    if (uploads(p)) return code("root-in-uploads");
    try {
      const mount = this.o.env.HAPI_TRANSCRIPT_ARCHIVE_MOUNT?.trim();
      if (mount && !(await this.root(() => this.o.isMountPoint(mount)))) {
        return code("root-not-mounted");
      }
      const real = await this.root(() => this.realOf(p));
      if (uploads(real)) return code("root-in-uploads");
      if (this.o.sourceRepoRoot) {
        const repo = await this.home(this.o.sourceRepoRoot);
        if (isInside(real, repo) || isInside(real, this.o.sourceRepoRoot)) {
          return code("root-in-source-repo");
        }
      }
      if (indexRoots.some(r => isInside(real, r)))
        return code("root-in-index-root");
      const claudeDir = join(this.o.homeDir, ".claude");
      const claudeReal = await this.home(claudeDir);
      if (isInside(real, claudeDir) || isInside(real, claudeReal)) {
        return code("root-in-claude-dir");
      }
      const top = await this.root(() => this.upward(real, ".git"));
      if (top !== null && !(await this.ignoredByGit(top, real))) {
        return code("root-in-git-worktree");
      }
      let st;
      try {
        st = await this.root(() => this.o.fs.lstat(real));
      } catch (err) {
        if (errorCode(err) !== "ENOENT") throw err;
        if (target.configured) return code("root-missing");
        await this.root(() => this.createDefaultRoot(real));
        st = await this.root(() => this.o.fs.lstat(real));
      }
      if (!st.isDirectory()) return code("root-invalid");
      if (this.o.uid !== null && st.uid !== this.o.uid)
        return code("root-not-owned");
      try {
        await this.root(() =>
          this.o.fs.access(real, fsConstants.W_OK | fsConstants.X_OK)
        );
      } catch (err) {
        if (err instanceof RootTimeoutError) throw err;
        return code("root-unwritable");
      }
      return { real };
    } catch (err) {
      return code(
        err instanceof RootTimeoutError ? "root-timeout" : "root-unreadable"
      );
    }
  }

  /** `git check-ignore`'s verdict, kept for GIT_RECHECK_MS per root. */
  private async ignoredByGit(top: string, real: string): Promise<boolean> {
    const key = `${top}\n${real}`;
    const hit = this.gitVerdicts.get(key);
    const now = this.o.now();
    if (hit && now - hit.at < GIT_RECHECK_MS) return hit.ignored;
    const verdict = await this.root(() => this.o.gitCheckIgnore(top, real));
    const ignored = verdict === "ignored";
    if (verdict !== "error") this.gitVerdicts.set(key, { ignored, at: now });
    return ignored;
  }

  /** The default root only: each missing level made 0700 by an explicit chmod. */
  private async createDefaultRoot(real: string): Promise<void> {
    const base = (await this.upward(real)) ?? "/";
    let cur = base;
    for (const part of relative(base, real).split("/").filter(Boolean)) {
      cur = join(cur, part);
      try {
        await this.o.fs.mkdir(cur, 0o700);
        await this.o.fs.chmod(cur, 0o700);
      } catch (err) {
        if (errorCode(err) !== "EEXIST") throw err;
      }
    }
  }

  /** Free space and R6's floor for the filesystem holding `path`; `key` is the timed call's. */
  async space(
    path: string,
    key = this.key
  ): Promise<{ free: number; floor: number }> {
    const { freeBytes, totalBytes } = await this.calls.run(key, () =>
      this.o.freeSpace(path)
    );
    let floor = Math.max(
      FLOOR_MIN_BYTES,
      Math.floor(totalBytes * FLOOR_FRACTION)
    );
    if (this.o.isCloudVm()) {
      const mb = Number(this.o.env.BACKUP_MIN_FREE_MB);
      const backupFloor =
        (Number.isFinite(mb) && mb >= 0 ? mb : BACKUP_MIN_FREE_MB_DEFAULT) *
        MiB;
      floor = Math.max(floor, backupFloor + (await this.o.stagedDbBytes()));
    }
    return { free: freeBytes, floor };
  }
}
