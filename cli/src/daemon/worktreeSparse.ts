// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Sparse lane worktrees (hapimatic-private#5023).
 *
 * A daemon-spawned worktree checks out every tracked file. Most of the bytes
 * are media nothing in a lane reads from disk: issue screenshots, the film
 * folder, the status-report PDFs. When the worktree's own HEAD carries the
 * profile `scripts/lib/worktree-sparse-profile-v1.txt`, phase 2 of the
 * two-phase add (`checkoutNewWorktree` in `worktree.ts`) leaves those files out
 * with `git sparse-checkout set --no-cone`, then checks the result.
 *
 * Git reports success with a clean status for a damaged profile (no `/*` line
 * gives a lane with no files; `!/cli/**` drops code), so this module checks
 * results, not exit codes: the profile is validated against fixed sets of trees
 * and extensions before any git write, and after phase 2 the skip-worktree
 * entries must be exactly the tracked paths the profile leaves out. Anything
 * else gives today's FULL lane and says so in the daemon log (warn plus
 * `reportCaught`, category `daemon-worktree-sparse-fallback`). If a full lane
 * cannot be confirmed, `verifyWorktreeSparseCheckout` throws, and the caller's
 * after-add rollback removes the worktree: no empty or half lane passes.
 *
 * The switch `HAPI_WORKTREE_SPARSE` is on by default (unset or empty); any
 * `DISABLE_TOKENS` word turns it off. It is read once per process, from the
 * daemon's own environment. Git below 2.36.0 always gets a full lane: on 2.35
 * the first `set` raises the shared repository's format and moves nothing.
 *
 * A `git worktree add` run from inside a sparse lane inherits its sparse
 * settings (git 2.36+); the daemon always adds from the main checkout.
 *
 * Every git call is injected (`WorktreeSparseDeps.git`, bound by `worktree.ts`
 * to `runGit` with the worktree's own `GIT_DIR` and `GIT_WORK_TREE`), so this
 * module imports nothing from `worktree.ts`.
 */

import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { DISABLE_TOKENS } from "@/tmux/sessionSlice";
import { logger } from "@/ui/logger";

export const WORKTREE_SPARSE_ENV = "HAPI_WORKTREE_SPARSE";
export const WORKTREE_SPARSE_PROFILE_PATH =
  "scripts/lib/worktree-sparse-profile-v1.txt";
export const WORKTREE_SPARSE_FALLBACK_CATEGORY =
  "daemon-worktree-sparse-fallback";

/** The oldest git whose `worktree add` and present-file handling sparse lanes need. */
export const WORKTREE_SPARSE_GIT_FLOOR: readonly [number, number, number] = [
  2, 36, 0,
];

/**
 * The trees a profile may leave files out of (D1, ruled by SL1). Widening the
 * set is a reviewed code change here AND in the profile; the regrowth gate
 * (`scripts/check-worktree-weight-v1.ts`) carries the same grammar.
 */
export const SPARSE_LEFT_OUT_TREES: readonly string[] = [
  ".github/issue-assets",
  "docs/agentic-workflow-explanation",
  "docs/repo-status-updates",
];

/** The extensions a profile may leave out. `raw` is absent on purpose (#4785 fixtures). */
export const SPARSE_LEFT_OUT_EXTENSIONS: readonly string[] = [
  "png",
  "PNG",
  "jpg",
  "JPG",
  "jpeg",
  "JPEG",
  "gif",
  "webp",
  "pdf",
  "PDF",
  "m4a",
  "mp4",
  "mov",
  "gz",
  "xz",
  "zip",
];

const ENABLE_TOKENS: ReadonlySet<string> = new Set(["on", "1", "true", "yes"]);

export interface SparseRule {
  /** The validated pattern lines, `/*` first, passed to `set --no-cone` as arguments. */
  patterns: string[];
  /** One `{tree, ext}` pair per `!/<tree>/**\/*.<ext>` line. */
  leftOut: { tree: string; ext: string }[];
}

export type SparseProfileParse =
  | { ok: true; rule: SparseRule }
  | { ok: false; reason: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

const LEFT_OUT_LINE = new RegExp(
  `^!/(${SPARSE_LEFT_OUT_TREES.map(escapeRegExp).join("|")})/\\*\\*/\\*\\.(${SPARSE_LEFT_OUT_EXTENSIONS.map(escapeRegExp).join("|")})$`
);

/**
 * Validate a profile. Comment lines start with `#`; a final newline ends the
 * file. Every other line counts: the first is exactly `/*`, each of the rest is
 * `!/<tree>/**\/*.<ext>` from the fixed sets, and there is at least one. A
 * carriage return anywhere, a blank line, or any other line fails it.
 */
export function parseSparseProfile(text: string): SparseProfileParse {
  if (text.includes("\r")) {
    return { ok: false, reason: "a line holds a carriage return" };
  }
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = body.split("\n").filter(line => !line.startsWith("#"));
  if (lines.length === 0 || lines[0] !== "/*") {
    return {
      ok: false,
      reason:
        "the first pattern line is not exactly /* (a lane would hold no files)",
    };
  }
  const leftOut: { tree: string; ext: string }[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    const match = LEFT_OUT_LINE.exec(line);
    if (!match) {
      return {
        ok: false,
        reason: `line ${JSON.stringify(line)} is not !/<tree>/**/*.<ext> with a known tree and extension`,
      };
    }
    const key = `${match[1]}\0${match[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      leftOut.push({ tree: match[1], ext: match[2] });
    }
  }
  if (leftOut.length === 0) {
    return { ok: false, reason: "the profile leaves nothing out" };
  }
  return { ok: true, rule: { patterns: lines, leftOut } };
}

/**
 * True when the rule leaves `path` (repo-relative, `/`-separated) out: it sits
 * under a left-out tree and its basename ends in that line's extension
 * (case-sensitive, as git matches on Linux). Git's non-cone matching would also
 * apply `*.<ext>` to a DIRECTORY name; no tracked directory under the three
 * trees is named that way, and if one appears the after-checkout check sees the
 * mismatch and the lane falls back to full.
 */
export function isSparseLeftOutPath(path: string, rule: SparseRule): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return rule.leftOut.some(
    ({ tree, ext }) => path.startsWith(`${tree}/`) && base.endsWith(`.${ext}`)
  );
}

export type SparseSwitch = { on: boolean; reason: string; warning?: string };

/** The switch from the daemon's environment: on unless a `DISABLE_TOKENS` word or an unknown value. */
export function resolveSparseSwitch(raw: string | undefined): SparseSwitch {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") {
    return { on: true, reason: `${WORKTREE_SPARSE_ENV} unset (default on)` };
  }
  if (DISABLE_TOKENS.has(value)) {
    return { on: false, reason: `${WORKTREE_SPARSE_ENV}=${raw}` };
  }
  if (ENABLE_TOKENS.has(value)) {
    return { on: true, reason: `${WORKTREE_SPARSE_ENV}=${raw}` };
  }
  return {
    on: false,
    reason: `${WORKTREE_SPARSE_ENV}=${raw} is not a known value`,
    warning: `[worktree] #5023: ${WORKTREE_SPARSE_ENV}=${JSON.stringify(raw)} is not on, 1, true, yes or an off word; sparse lane worktrees are OFF until it is fixed`,
  };
}

/** `git --version` output to `[major, minor, patch]`, or null when unreadable. */
export function parseGitVersion(
  output: string
): [number, number, number] | null {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/** True when `version` is at or above the 2.36.0 floor. */
export function meetsSparseGitFloor(
  version: readonly [number, number, number]
): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== WORKTREE_SPARSE_GIT_FLOOR[i]) {
      return version[i] > WORKTREE_SPARSE_GIT_FLOOR[i];
    }
  }
  return true;
}

export interface SparseGitOptions {
  timeoutMs?: number;
  timeoutEnvHint?: string;
  /** The call reads the whole index (about 2 MB of output on this repository). */
  wholeIndex?: boolean;
}

/** One git call in the new worktree's own repository; throws on a non-zero exit. */
export type SparseGit = (
  args: string[],
  options?: SparseGitOptions
) => Promise<{ stdout: string; stderr: string }>;

export interface WorktreeSparseDeps {
  git: SparseGit;
  /** The checkout budget, for `sparse-checkout disable` (it may rewrite every file). */
  checkoutTimeoutMs: number;
  checkoutTimeoutEnvHint?: string;
  /** The daemon's environment; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** `git --version` output; defaults to the injected git. */
  gitVersion?: () => Promise<string>;
  /** True when the path exists on disk; defaults to `lstat`. */
  fileExists?: (path: string) => Promise<boolean>;
}

/**
 * What phase 1 decided. `full` with `wrote: false` is today's lane, untouched
 * by this module; `wrote: true` means a sparse step wrote to git and recovery
 * already ran, so the lane is checked again after phase 2.
 */
export type WorktreeSparseState =
  | { mode: "full"; reason: string; wrote: boolean }
  | { mode: "sparse"; rule: SparseRule };

export interface WorktreeSparseTestSeams {
  gitVersion?: () => Promise<string>;
  wrapGit?: (git: SparseGit) => SparseGit;
}

let switchCache: SparseSwitch | undefined;
let versionCache:
  | Promise<{ version: [number, number, number] | null; raw: string }>
  | undefined;
let modeLogged = false;
const warnedOnce = new Set<string>();
let testSeams: WorktreeSparseTestSeams | undefined;

/** Test seam: forget the cached switch, git version and logged warnings. */
export function resetWorktreeSparseStateForTest(): void {
  switchCache = undefined;
  versionCache = undefined;
  modeLogged = false;
  warnedOnce.clear();
  testSeams = undefined;
}

/** Test seam: a git-version probe and a wrapper around every git call. */
export function setWorktreeSparseSeamsForTest(
  seams: WorktreeSparseTestSeams | undefined
): void {
  testSeams = seams;
}

function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  logger.warn(message);
}

function gitOf(deps: WorktreeSparseDeps): SparseGit {
  return testSeams?.wrapGit ? testSeams.wrapGit(deps.git) : deps.git;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.split("\n")[0].trim() || "git failed with no message";
}

function reportFallback(worktreePath: string, why: string, err: unknown): void {
  logger.warn(
    `[worktree] #5023: ${worktreePath}: ${why}; the lane is a FULL checkout`
  );
  logger.reportCaught(err, {
    category: WORKTREE_SPARSE_FALLBACK_CATEGORY,
    severity: "warn",
    messagePrefix: `sparse lane fallback (${why})`,
  });
}

async function defaultFileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The profile at the worktree's own HEAD, or null when HEAD has none. */
async function readProfileAtHead(git: SparseGit): Promise<string | null> {
  const listed = (
    await git(["ls-tree", "-z", "HEAD", "--", WORKTREE_SPARSE_PROFILE_PATH])
  ).stdout;
  const entry = listed.split("\0").find(Boolean);
  if (!entry) return null;
  const match = /^\d+ (\w+) ([0-9a-f]+)\t/.exec(entry);
  if (!match || match[1] !== "blob") {
    throw new Error(
      `${WORKTREE_SPARSE_PROFILE_PATH} at HEAD is not a regular file (${entry.split("\t")[0]})`
    );
  }
  return (await git(["cat-file", "blob", match[2]])).stdout;
}

/** The effective `core.sparseCheckout` as `true`/`false`; null when it cannot be read. */
async function readSparseConfig(git: SparseGit): Promise<string | null> {
  try {
    return (
      await git([
        "config",
        "--type=bool",
        "--default=false",
        "--get",
        "core.sparseCheckout",
      ])
    ).stdout.trim();
  } catch {
    return null;
  }
}

type IndexScan = { total: number; skipped: string[]; mismatched: string[] };

/** One pass over `git ls-files -t -z`: entry count, skip-worktree paths, rule mismatches. */
async function scanIndex(
  git: SparseGit,
  rule: SparseRule | null
): Promise<IndexScan> {
  const out = (await git(["ls-files", "-t", "-z"], { wholeIndex: true }))
    .stdout;
  const scan: IndexScan = { total: 0, skipped: [], mismatched: [] };
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    scan.total++;
    const path = entry.slice(2);
    const isSkipped = entry.startsWith("S ");
    if (isSkipped) scan.skipped.push(path);
    if (rule && isSkipped !== isSparseLeftOutPath(path, rule)) {
      scan.mismatched.push(path);
    }
  }
  return scan;
}

/**
 * Turn sparse checkout off in a lane after a failed step and confirm the lane is
 * full: `sparse-checkout disable`, then, when it failed or the setting still
 * reads true, `config --worktree --unset core.sparseCheckout`. After phase 2 the
 * index must also hold no skip-worktree entry. Throws when that cannot be
 * confirmed, so the caller's rollback removes the worktree.
 */
async function recoverToFull(
  worktreePath: string,
  deps: WorktreeSparseDeps,
  phase2Ran: boolean
): Promise<void> {
  const git = gitOf(deps);
  const steps: string[] = [];
  let disableFailed = false;
  try {
    await git(["sparse-checkout", "disable"], {
      timeoutMs: deps.checkoutTimeoutMs,
      timeoutEnvHint: deps.checkoutTimeoutEnvHint,
    });
    steps.push("sparse-checkout disable: ok");
  } catch (err) {
    disableFailed = true;
    steps.push(`sparse-checkout disable: failed (${errorText(err)})`);
  }
  let setting = await readSparseConfig(git);
  if (disableFailed || setting !== "false") {
    try {
      await git(["config", "--worktree", "--unset", "core.sparseCheckout"]);
      steps.push("config --worktree --unset core.sparseCheckout: ok");
    } catch (err) {
      steps.push(
        `config --worktree --unset core.sparseCheckout: failed (${errorText(err)})`
      );
    }
    setting = await readSparseConfig(git);
  }
  steps.push(`core.sparseCheckout reads ${setting ?? "unreadable"}`);
  if (setting !== "false") {
    throw new Error(
      `#5023: cannot confirm a full checkout of ${worktreePath} (${steps.join("; ")})`
    );
  }
  if (phase2Ran) {
    let skipped: number;
    try {
      skipped = (await scanIndex(git, null)).skipped.length;
    } catch (err) {
      throw new Error(
        `#5023: cannot confirm a full checkout of ${worktreePath}: its index cannot be read (${errorText(err)}; ${steps.join("; ")})`
      );
    }
    steps.push(`${skipped} skip-worktree entries`);
    if (skipped > 0) {
      throw new Error(
        `#5023: cannot confirm a full checkout of ${worktreePath} (${steps.join("; ")})`
      );
    }
  }
  logger.warn(
    `[worktree] #5023: ${worktreePath}: recovered to a full checkout (${steps.join("; ")})`
  );
}

/**
 * Phase 1 of a sparse lane, run before phase 2's `reset --hard`: decide, and
 * when sparse, apply the validated profile. Returns what was decided; a failed
 * `set` is recovered here (and throws only when a full lane cannot be confirmed).
 */
export async function applyWorktreeSparseProfile(
  worktreePath: string,
  deps: WorktreeSparseDeps
): Promise<WorktreeSparseState> {
  const git = gitOf(deps);
  if (!switchCache) {
    switchCache = resolveSparseSwitch(
      (deps.env ?? process.env)[WORKTREE_SPARSE_ENV]
    );
    if (switchCache.warning) warnOnce("switch", switchCache.warning);
  }
  const sparseSwitch = switchCache;
  if (!sparseSwitch.on) {
    if (!modeLogged) {
      modeLogged = true;
      logger.info(
        `[worktree] #5023: sparse lane worktrees are off (${sparseSwitch.reason}); new lanes are full checkouts`
      );
    }
    logger.info(
      `[worktree] #5023: ${worktreePath}: full lane (sparse lanes off)`
    );
    return { mode: "full", reason: "switch off", wrote: false };
  }

  if (!versionCache) {
    const probe =
      testSeams?.gitVersion ??
      deps.gitVersion ??
      (async () => (await git(["--version"])).stdout);
    versionCache = probe().then(
      raw => ({ version: parseGitVersion(raw), raw: raw.trim() }),
      err => ({ version: null, raw: errorText(err) })
    );
  }
  const { version, raw } = await versionCache;
  if (!modeLogged) {
    modeLogged = true;
    logger.info(
      `[worktree] #5023: sparse lane worktrees are on (${sparseSwitch.reason}); ${raw}`
    );
  }
  if (!version || !meetsSparseGitFloor(version)) {
    warnOnce(
      "git-floor",
      `[worktree] #5023: sparse lane worktrees need git ${WORKTREE_SPARSE_GIT_FLOOR.join(".")} or newer and this node has ${version ? version.join(".") : `an unreadable version (${raw})`}; new lanes are full checkouts`
    );
    return { mode: "full", reason: "git below the floor", wrote: false };
  }

  let text: string | null;
  try {
    text = await readProfileAtHead(git);
  } catch (err) {
    reportFallback(worktreePath, "the profile at HEAD cannot be read", err);
    return { mode: "full", reason: "profile unreadable", wrote: false };
  }
  if (text === null) {
    logger.info(
      `[worktree] #5023: ${worktreePath}: full lane (HEAD has no ${WORKTREE_SPARSE_PROFILE_PATH})`
    );
    return { mode: "full", reason: "no profile", wrote: false };
  }
  const parsed = parseSparseProfile(text);
  if (!parsed.ok) {
    reportFallback(
      worktreePath,
      `the profile fails validation: ${parsed.reason}`,
      new Error(`invalid ${WORKTREE_SPARSE_PROFILE_PATH}: ${parsed.reason}`)
    );
    return { mode: "full", reason: "profile invalid", wrote: false };
  }

  try {
    // Arguments, never --stdin: runGit never ends a child's stdin, so --stdin
    // waits out the whole timeout (measured: 8,018 ms against an 8 s limit).
    await git(["sparse-checkout", "set", "--no-cone", ...parsed.rule.patterns]);
  } catch (err) {
    reportFallback(worktreePath, "git sparse-checkout set failed", err);
    await recoverToFull(worktreePath, deps, false);
    return { mode: "full", reason: "set failed", wrote: true };
  }
  return { mode: "sparse", rule: parsed.rule };
}

/**
 * The check after phase 2 (R9). A sparse lane: its skip-worktree entries are
 * exactly the tracked paths the rule leaves out, the index is not empty, and
 * `package.json` and the profile are on disk; otherwise it is recovered to a
 * full lane. A lane a sparse step wrote to and recovered: no skip-worktree
 * entry and `core.sparseCheckout` not true. Throws when a full lane cannot be
 * confirmed. Today's full lane (nothing written) is left as it is.
 */
export async function verifyWorktreeSparseCheckout(
  worktreePath: string,
  state: WorktreeSparseState,
  deps: WorktreeSparseDeps
): Promise<void> {
  if (state.mode === "full") {
    if (state.wrote) await recoverToFull(worktreePath, deps, true);
    return;
  }
  const git = gitOf(deps);
  const fileExists = deps.fileExists ?? defaultFileExists;
  let problem: string | null = null;
  let leftOut = 0;
  try {
    const scan = await scanIndex(git, state.rule);
    leftOut = scan.skipped.length;
    if (scan.total === 0) {
      problem = "the index is empty";
    } else if (scan.mismatched.length > 0) {
      problem = `${scan.mismatched.length} paths differ from the profile (first: ${scan.mismatched[0]})`;
    } else {
      for (const required of ["package.json", WORKTREE_SPARSE_PROFILE_PATH]) {
        if (!(await fileExists(join(worktreePath, required)))) {
          problem = `${required} is not on disk`;
          break;
        }
      }
    }
  } catch (err) {
    problem = `the index cannot be read (${errorText(err)})`;
  }
  if (problem === null) {
    logger.info(
      `[worktree] #5023: ${worktreePath}: sparse lane, ${leftOut} files left out by ${WORKTREE_SPARSE_PROFILE_PATH}`
    );
    return;
  }
  reportFallback(
    worktreePath,
    `the lane failed its check after checkout: ${problem}`,
    new Error(`sparse lane check failed: ${problem}`)
  );
  await recoverToFull(worktreePath, deps, true);
}
