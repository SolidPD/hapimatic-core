// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- One rule, every question it asks in one place (#4891); over the limit of #2077 since the question about uploads (#6656). */
/**
 * The one check that stands before every removal of a worktree (#4891, PR 1).
 *
 * The daemon's purge and session delete, `scripts/hapi-worktree.sh purge` and
 * `scripts/worktree-cleanup.sh clean` all ask here, so they cannot decide one
 * entry differently. The rule: a removal needs a proof, and what was not read is
 * no proof. Every commit it would drop is proven to exist elsewhere, or has been
 * backed up under `refs/hapimatic-backup/` and read back; {@link everyQuestion}
 * is the one place that says yes, and an error, a timeout, an unreadable file, a
 * missing tool or a question nobody answered means keep.
 *
 * "Exists elsewhere" means a remote-tracking reference in this clone holds the
 * commit; nothing here asks GitHub (ruling D1 of #4891).
 *
 * This file and what it imports need `node:` modules only, so
 * `bun scripts/worktree-purge-guard-v1.ts` runs in a checkout with no
 * `node_modules`. Git and the clock are injected.
 */
import { execFile } from "node:child_process";
import {
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

import { filledSubmoduleFolder, hiddenFile } from "./worktreeSubmoduleFolders";

export const BACKUP_REF_PREFIX = "refs/hapimatic-backup/";
/** A backup's name. One of a branch `x-wip` must not read as a snapshot, which a purge deletes. */
const backupRef = (name: string, at: number): string =>
  `${BACKUP_REF_PREFIX}${name}${name.endsWith("-wip") ? "-tip" : ""}-${at}`;
/** A snapshot of unsaved work, the one kind of reference here that a purge deletes. */
const SNAPSHOT_REF = /^refs\/hapimatic-backup\/.+-wip-\d+$/;
const RECORD_SUFFIX = ".meta.json";
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** Mirrors GIT_ENV_VARS_TO_STRIP in worktreeMeta.ts (this file imports `node:` only). */
const GIT_ENV_VARS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
];

/** What a git call answered. `ok` is false for a non-zero exit, a timeout and a missing git. */
export type GitAnswer = {
  ok: boolean;
  /** The exit code, or null when git did not run to its end. */
  code: number | null;
  stdout: string;
  stderr: string;
};

export type PurgeGuardDeps = {
  git: (
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ) => Promise<GitAnswer>;
  now: () => number;
  /** This process's mounts, in the form of `/proc/self/mountinfo`; "" where there is no such list. */
  mounts: () => Promise<string>;
};

export type KeepReason =
  | "repository-unreadable"
  | "cannot-prove"
  | "backup-failed"
  | "head-unknown"
  | "nested-repository"
  | "uncommitted-work"
  | "operation-in-progress"
  | "folder-unreadable"
  | "no-record"
  | "record-unreadable"
  | "record-not-written"
  | "age-unknown"
  | "wrong-root"
  | "move-unfinished"
  | "other-disk"
  | "recover-unfinished"
  | "remove-failed"
  | "error";

export type Keep = { ok: false; reason: KeepReason; detail: string };

export type Protected = {
  ok: true;
  /** The folder's HEAD, or null when it has none to protect. */
  head: string | null;
  /** The commit the branch may be deleted at; null when it is gone or stays. */
  branchTip: string | null;
  /** The backup references that now hold what only this entry held. */
  backups: string[];
  /** `checkOnly`: how many commits a real run would back up first. */
  wouldBackUp: number;
};

export type JudgedEntry =
  | (Protected & {
      verdict: "purge";
      folder: string;
      branch: string;
      deletesBranch: boolean;
      /** Why the branch stays, when it does. */
      branchStays: string | null;
      wipRef: string | null;
      sessionId: string | null;
    })
  | (Keep & { verdict: "keep" })
  /** Younger than the retention, or its record went away meanwhile. */
  | { verdict: "not-due" | "gone"; ok: false };

export type TrashRecord = Record<string, unknown> & { branch: string };

const keep = (reason: KeepReason, detail: string): Keep => ({
  ok: false,
  reason,
  // One line without quotes, so a shell can cut it out of the JSON line; and no
  // control character, because a file name in it reaches a terminal.
  detail: detail
    .replace(/[\s"\\\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, 300),
});

const text = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Definitely not there: no such name, or a parent of it is a file. */
const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes(
    String((error as NodeJS.ErrnoException | null)?.code)
  );

/** An answer to one question about a removal: proven, or the reason to keep. */
type Answer = Promise<"proven" | Keep>;

/**
 * THE place that decides. Every question is asked in its order; the first one
 * that is not answered with "proven" keeps: a reason, a failure, a question with
 * no answer at all. Null: everything is proven.
 */
export async function everyQuestion<Question extends string>(
  questions: readonly Question[],
  answers: Partial<Record<Question, () => Answer>>
): Promise<Keep | null> {
  for (const question of questions) {
    let answer: "proven" | Keep | undefined;
    try {
      answer = await answers[question]?.();
    } catch (error) {
      return keep("error", text(error));
    }
    if (answer !== "proven") {
      return answer ?? keep("cannot-prove", `nobody answered: ${question}`);
    }
  }
  return null;
}

/** What a removal has to know, in this order: unsaved work last, right before it. */
const QUESTIONS = [
  "branch", // the commit its branch points at
  "snapshot", // the commit its work-in-progress snapshot stands on
  "place", // the folder is there, or proven not to be; how git lists it
  "moved", // its move into the trash ended
  "inside", // every folder was read, no other disk, no commit of a repository in it
  "head", // the commits it stands on: git's, and the one its record names
  "commits", // each of them is on a reference that stays, or can be backed up
  "clean", // outside the trash: no unsaved work, in it or in a repository inside
] as const;

const isCommitId = (value: unknown): value is string =>
  typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

const why = (answer: GitAnswer): string =>
  answer.stderr.trim().split("\n")[0] ||
  (answer.code === null ? "git did not finish" : `git exit ${answer.code}`);

/** The real git, scrubbed and bounded. Never throws. */
export function defaultPurgeGuardDeps(options?: {
  timeoutMs?: number;
}): PurgeGuardDeps {
  const configured = Number(process.env.HAPI_GIT_TIMEOUT_MS);
  const timeout =
    options?.timeoutMs ??
    (Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_GIT_TIMEOUT_MS);
  return {
    now: () => Date.now(),
    mounts: async () => {
      try {
        return await readFile("/proc/self/mountinfo", "latin1");
      } catch (error) {
        // No such list off Linux: the walk compares each folder's disk instead.
        if (isMissing(error) && process.platform !== "linux") return "";
        throw error;
      }
    },
    git: (args, cwd, env) => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of GIT_ENV_VARS_TO_STRIP) delete childEnv[key];
      // English messages, no lock files for a read, and real parents only. No
      // transport either: a nested repository with a missing commit would fetch
      // it with the program that its own settings name.
      Object.assign(childEnv, {
        LC_ALL: "C",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "none",
        ...env,
      });
      delete childEnv.LANGUAGE;
      return new Promise<GitAnswer>(done => {
        // Our own timer, not `execFile`'s: that one drops the output when it
        // fires, and a git that had already ended well then reads as a success
        // with nothing to say.
        let late = false;
        const child = execFile(
          "git",
          args,
          { cwd, env: childEnv, maxBuffer: GIT_MAX_BUFFER },
          (error, stdout, stderr) => {
            clearTimeout(timer);
            const code =
              error === null ? 0 : (error as { code?: unknown }).code;
            const ended = !late && typeof code === "number";
            done({
              ok: ended && error === null,
              code: ended ? code : null,
              stdout: String(stdout),
              stderr: late
                ? `git ${args[0]}: timed out after ${timeout} ms`
                : String(stderr) ||
                  (ended ? "" : `git ${args[0]}: ${text(error)}`),
            });
          }
        );
        const timer = setTimeout(() => {
          late = true;
          child.kill("SIGKILL");
          // A child of git may still hold the pipes open.
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, timeout);
      });
    },
  };
}

// ───────────────────────────── the repository ─────────────────────────────

/**
 * One question per repository, before its entries: can git walk its history and
 * its remote-tracking references at all? One empty file under `refs/remotes/`
 * is enough for no, and then every entry stays under one reason.
 */
export async function probeRepository(
  repoRoot: string,
  deps: PurgeGuardDeps
): Promise<Keep | { ok: true }> {
  const answer = await deps.git(
    ["rev-list", "-n1", "HEAD", "--not", "--remotes"],
    repoRoot
  );
  return answer.ok ? { ok: true } : keep("repository-unreadable", why(answer));
}

/** Every way git may spell a folder, which need not exist any more. */
async function spellings(folder: string): Promise<Set<string>> {
  const out = new Set([folder, resolve(folder)]);
  try {
    out.add(await realpath(folder));
  } catch {
    // Gone: the parent's real path below still names it.
  }
  try {
    out.add(join(await realpath(dirname(folder)), basename(folder)));
  } catch {
    // The parent is gone too.
  }
  return out;
}

type Listed =
  | { listed: false }
  | { listed: true; head: string; branch: string | null };

/** The folder's line in `git worktree list`, which survives the folder. */
async function readRegistration(
  repoRoot: string,
  folder: string,
  deps: PurgeGuardDeps
): Promise<Listed | Keep> {
  const answer = await deps.git(["worktree", "list", "--porcelain"], repoRoot);
  if (!answer.ok) return keep("cannot-prove", why(answer));
  const wanted = await spellings(folder);
  for (const block of answer.stdout.split("\n\n")) {
    const lines = block.split("\n");
    const path = lines.find(l => l.startsWith("worktree "))?.slice(9);
    if (path === undefined) continue;
    const same = wanted.has(path)
      ? true
      : [...(await spellings(path))].some(s => wanted.has(s));
    if (!same) continue;
    return {
      listed: true,
      head: lines.find(l => l.startsWith("HEAD "))?.slice(5) ?? "",
      branch: lines.find(l => l.startsWith("branch "))?.slice(7) ?? null,
    };
  }
  return { listed: false };
}

/** True when `folder` is on git's worktree list. An error is an answer of its own. */
export async function isListedWorktree(
  repoRoot: string,
  folder: string,
  deps: PurgeGuardDeps
): Promise<boolean | Keep> {
  const answer = await readRegistration(repoRoot, folder, deps);
  return "ok" in answer ? answer : answer.listed;
}

/**
 * The commit one reference points at, by exact name. `null` = the reference is
 * definitely gone: git answered with exit 0, no such line and no warning, and
 * no file stands under its name. Git skips a folder it cannot open without a word.
 */
async function readRef(
  repoRoot: string,
  ref: string,
  deps: PurgeGuardDeps
): Promise<string | null | Keep> {
  const answer = await deps.git(
    ["for-each-ref", "--format=%(objectname) %(refname)", ref],
    repoRoot
  );
  if (!answer.ok) return keep("cannot-prove", why(answer));
  for (const line of answer.stdout.split("\n")) {
    const at = line.indexOf(" ");
    // The pattern `refs/heads/x` lists `refs/heads/x/y` too.
    if (at > 0 && line.slice(at + 1) === ref) return line.slice(0, at);
  }
  // "ignoring broken ref": it is there, and git cannot read it.
  if (answer.stderr.trim()) return keep("cannot-prove", why(answer));
  try {
    const file = join(await commonGitDir(repoRoot, deps), ref);
    if ((await isPresent(file)) && !(await isFolder(file))) {
      return keep("cannot-prove", `${ref} is there and git does not list it`);
    }
  } catch (error) {
    return keep("cannot-prove", `${ref} cannot be read: ${text(error)}`);
  }
  return null;
}

/** The git directory all worktrees of a repository share. Throws. */
async function commonGitDir(
  repoRoot: string,
  deps: PurgeGuardDeps
): Promise<string> {
  const answer = await deps.git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repoRoot
  );
  if (!answer.ok) throw new Error(why(answer));
  return answer.stdout.trim();
}

/** Is `sha` held by a remote-tracking reference (or by one of `also`)? */
async function heldElsewhere(
  repoRoot: string,
  sha: string,
  also: string[],
  deps: PurgeGuardDeps
): Promise<boolean | Keep> {
  const answer = await deps.git(
    ["rev-list", "-n1", sha, "--not", "--remotes", ...also],
    repoRoot
  );
  if (!answer.ok) return keep("cannot-prove", why(answer));
  return answer.stdout.trim() === "";
}

/** A folder or branch name as one valid part of a reference name. */
function refPart(name: string): string {
  return (
    name
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/\.{2,}/g, "-")
      .replace(/^[.-]+/, "") || "worktree"
  );
}

/**
 * Make sure a reference under `refs/hapimatic-backup/` points at exactly `sha`,
 * and read it back. An existing one counts, so a kept entry gains no second one
 * at each pass and a full disk does not block an entry that is already backed
 * up; a `-wip-<ms>` one does not count, because a purge deletes those.
 */
async function backUp(
  repoRoot: string,
  sha: string,
  ref: string,
  deps: PurgeGuardDeps
): Promise<{ ref: string } | Keep> {
  const existing = await deps.git(
    [
      "for-each-ref",
      "--points-at",
      sha,
      "--format=%(refname)",
      BACKUP_REF_PREFIX,
    ],
    repoRoot
  );
  if (!existing.ok) return keep("cannot-prove", why(existing));
  const counted = existing.stdout
    .split("\n")
    .find(name => name && !/-wip-\d+$/.test(name));
  if (counted) return { ref: counted };
  // The empty old value makes git refuse to move a reference that exists.
  const made = await deps.git(["update-ref", ref, sha, ""], repoRoot);
  if (!made.ok) return keep("backup-failed", why(made));
  const back = await deps.git(["rev-parse", "--verify", ref], repoRoot);
  if (!back.ok || back.stdout.trim() !== sha) {
    return keep("backup-failed", `${ref} did not read back as ${sha}`);
  }
  return { ref };
}

/**
 * Back up a branch whose tip no remote-tracking reference holds. The caller
 * decides what a failure means; a session delete goes on, a purge keeps.
 */
export async function backUpBranchTip(
  repoRoot: string,
  branch: string,
  deps: PurgeGuardDeps
): Promise<{ ok: true; tip: string | null; backup: string | null } | Keep> {
  const tip = await readRef(repoRoot, `refs/heads/${branch}`, deps);
  if (tip === null) return { ok: true, tip: null, backup: null };
  if (typeof tip !== "string") return tip;
  const held = await heldElsewhere(repoRoot, tip, [], deps);
  if (typeof held !== "boolean") return held;
  if (held) return { ok: true, tip, backup: null };
  const made = await backUp(repoRoot, tip, backupRef(branch, deps.now()), deps);
  return "ref" in made ? { ok: true, tip, backup: made.ref } : made;
}

// ─────────────────────────── nested repositories ───────────────────────────

const joinBytes = (dir: Buffer, name: Buffer): Buffer =>
  Buffer.concat([dir, Buffer.from(sep), name]);

/** A path git can be given, or null: an argument cannot carry other bytes. */
function asArgument(path: Buffer): string | null {
  const decoded = path.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(path) ? decoded : null;
}

type NestedRepository = { gitDir: Buffer; workTree: Buffer | null };

type Child = { name: Buffer; kind: "folder" | "file" | "other" };

const kindOf = (of: {
  isDirectory(): boolean;
  isFile(): boolean;
}): Child["kind"] =>
  of.isDirectory() ? "folder" : of.isFile() ? "file" : "other";

/**
 * A folder's children, names as bytes. The names come decoded with their types
 * (one read, no `lstat` per file); a folder where one did not decode is read
 * again as bytes, because the decoded name names nothing. Not in one call:
 * Bun, which runs the daemon and the script, returns entries without a name
 * for bytes and types together (measured on 1.4.4).
 */
async function children(dir: Buffer): Promise<Child[]> {
  const typed = await readdir(dir, { withFileTypes: true });
  if (!typed.some(entry => entry.name.includes("\uFFFD"))) {
    return typed.map(entry => ({
      name: Buffer.from(entry.name, "utf8"),
      kind: kindOf(entry),
    }));
  }
  const out: Child[] = [];
  for (const name of await readdir(dir, { encoding: "buffer" })) {
    try {
      out.push({ name, kind: kindOf(await lstat(joinBytes(dir, name))) });
    } catch (error) {
      if (!isMissing(error)) throw error; // this name went away, not its folder
    }
  }
  return out;
}

/**
 * Every other repository in `root`: each `.git` below it and each bare one (a
 * folder holding `HEAD`, `objects` and `refs`), ignored folders included.
 * Follows no link and does not enter `node_modules`. It reads a repository's own
 * folders too, all but `objects`: git skips a reference or worktree folder that
 * it cannot open, with exit 0. Throws on a folder that cannot be read, and on one
 * that lies on another disk.
 */
async function findNested(
  root: string,
  rootHoldsOwnGitFile: boolean
): Promise<NestedRepository[]> {
  const found: NestedRepository[] = [];
  const start = Buffer.from(root, "utf8");
  const pending: Buffer[] = [start];
  const disk = (await lstat(start)).dev;
  for (let dir = pending.pop(); dir; dir = pending.pop()) {
    let entries: Child[];
    try {
      if ((await lstat(dir)).dev !== disk) throw new OtherDisk(dir);
      entries = await children(dir);
    } catch (error) {
      if (isMissing(error) && dir !== start) continue; // it went away
      throw error;
    }
    const kinds = new Map(
      entries.map(entry => [entry.name.toString("latin1"), entry.kind])
    );
    // A link counts, as it does for git: the objects may lie on a larger disk.
    const isPart = (name: string): boolean =>
      ["folder", "other"].includes(kinds.get(name) ?? "");
    const bare = kinds.has("HEAD") && isPart("objects") && isPart("refs");
    // A `.git` was found with its worktree, in the folder above.
    const ownGit = basename(dir.toString("latin1")) === ".git";
    if (bare && !ownGit) found.push({ gitDir: dir, workTree: null });
    for (const { name, kind } of entries) {
      const path = joinBytes(dir, name);
      const plain = name.toString("latin1");
      if (plain === ".git") {
        const own = dir === start && rootHoldsOwnGitFile && kind === "file";
        if (!own) found.push({ gitDir: path, workTree: dir });
        // Also for the repositories of submodules that are not checked out.
        if (kind === "folder") pending.push(path);
      } else if (
        kind === "folder" &&
        plain !== "node_modules" &&
        !(bare && plain === "objects")
      ) {
        pending.push(path);
      }
    }
  }
  return found;
}

/** A folder inside an entry that a removal would empty on another disk. */
class OtherDisk extends Error {
  constructor(at: Buffer | string) {
    super(`${at.toString("utf8")} is a mount or lies on another disk`);
  }
}

/** Throws {@link OtherDisk} when something is mounted at or below `folder`. */
async function refuseMounts(
  folder: string,
  deps: PurgeGuardDeps
): Promise<void> {
  const real = Buffer.from(await realpath(folder)).toString("latin1");
  for (const line of (await deps.mounts()).split("\n")) {
    const at = line
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(parseInt(octal, 8))
      );
    if (at === real || at?.startsWith(real + sep)) {
      throw new OtherDisk(Buffer.from(at, "latin1"));
    }
  }
}

async function isFolder(path: Buffer | string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** The path a remote's address names on this machine, or null for a network one. */
function localAddress(url: string, base: string): string | null {
  if (/^file:\/\//i.test(url)) {
    try {
      return decodeURIComponent(new URL(url).pathname);
    } catch {
      return "";
    }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) return null;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  // scp form, host:path: a colon before the first slash.
  if (colon > 0 && (slash < 0 || colon < slash)) return null;
  return resolve(base, url);
}

/** Does this address prove anything once every folder of `doomed` is gone? */
async function outlives(
  url: string,
  base: string,
  doomed: string[]
): Promise<boolean> {
  const local = localAddress(url, base);
  if (local === null) return true;
  const inside = (path: string): boolean =>
    doomed.some(d => path === d || path.startsWith(d + sep));
  try {
    return !inside(await realpath(local));
  } catch {
    return false; // nothing there (a lane that was moved): it proves nothing
  }
}

/**
 * Why the folder must stay because of what is inside it, or null: it is a link,
 * another disk is mounted in it, a folder cannot be read, or a repository in it
 * holds a commit of its own. Each repository is asked by its own git directory:
 * with a nested `.git` that git cannot open, a plain `git -C` walks up and
 * answers for the lane around it.
 */
export async function nestedRepositoryProblem(
  args: {
    repoRoot: string;
    folder: string;
    /** Where the folder stood before the trash; a clone in it still names that path. */
    originalPath?: string;
    /** Extra `rev-list` exclusions a nested worktree of this repository may count on. */
    also?: string[];
    /** Filled with every worktree inside, with the name an answer gives it. */
    worktrees?: { at: string; label: string }[];
  },
  deps: PurgeGuardDeps
): Promise<Keep | null> {
  const { repoRoot, folder } = args;
  const doomed = [...(await spellings(folder))];
  if (args.originalPath) doomed.push(...(await spellings(args.originalPath)));
  let nested: NestedRepository[];
  try {
    nested = [];
    if (await isPresent(folder)) {
      // git would follow a link and remove the worktree it points to.
      if ((await lstat(folder)).isSymbolicLink()) {
        return keep("folder-unreadable", "the folder is a link");
      }
      await refuseMounts(folder, deps);
      nested = await findNested(folder, true);
    }
    // `git worktree remove` takes the lane's own git directory with it, and the
    // repositories of its submodules live there, also when the folder is gone.
    const adminDir =
      (await readGitFile(folder)) ??
      (await registeredGitDir(repoRoot, folder, deps));
    if (adminDir) {
      doomed.push(adminDir);
      const modules = join(adminDir, "modules");
      if (await isFolder(modules)) {
        nested.push(...(await findNested(modules, false)));
      }
    }
  } catch (error) {
    return keep(
      error instanceof OtherDisk ? "other-disk" : "folder-unreadable",
      text(error)
    );
  }
  if (nested.length === 0) return null;

  const commonDir = async (gitDir: string[], cwd: string): Promise<string> => {
    const answer = await deps.git(
      [...gitDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      cwd
    );
    if (!answer.ok) throw new Error(why(answer));
    return realpath(answer.stdout.trim());
  };
  let ownCommon: string;
  try {
    ownCommon = await commonDir([], repoRoot);
  } catch (error) {
    return keep("cannot-prove", text(error));
  }

  for (const repo of nested) {
    const at = asArgument(repo.workTree ?? repo.gitDir);
    const gitDir = asArgument(repo.gitDir);
    const shown = (repo.workTree ?? repo.gitDir).toString("utf8");
    const label =
      shown === folder
        ? "."
        : shown.startsWith(folder + sep)
          ? shown.slice(folder.length + 1)
          : shown;
    const stay = (detail: string): Keep =>
      keep("nested-repository", `${label}: ${detail}`);
    if (at === null || gitDir === null) {
      return stay("its path is not valid UTF-8, so git cannot be asked");
    }
    const named = `--git-dir=${gitDir}`;
    try {
      if (repo.workTree) {
        const top = await deps.git(["rev-parse", "--show-toplevel"], at, {
          GIT_CEILING_DIRECTORIES: dirname(await realpath(at)),
        });
        if (!top.ok) return stay(why(top));
        if ((await realpath(top.stdout.trim())) !== (await realpath(at))) {
          return stay("git resolves it to another folder");
        }
        args.worktrees?.push({ at, label });
      }
      if ((await commonDir([named], at)) === ownCommon) {
        // Another worktree of this same repository: only its HEAD is its own.
        const head = await deps.git(
          [named, "rev-parse", "--verify", "HEAD^{commit}"],
          at
        );
        if (!head.ok) return stay(why(head));
        const held = await heldElsewhere(
          repoRoot,
          head.stdout.trim(),
          args.also ?? ["--branches"],
          deps
        );
        if (typeof held !== "boolean") return stay(held.detail);
        if (!held) return stay("a worktree whose HEAD exists only there");
        continue;
      }
      const remotes = await deps.git([named, "remote"], at);
      if (!remotes.ok) return stay(why(remotes));
      // Only what a remote that lasts can be asked for again. A reference of no
      // configured remote was fetched once, and may name the only copy.
      const lasting: string[] = [];
      for (const remote of remotes.stdout.split("\n").filter(Boolean)) {
        const urls = await deps.git(
          [named, "remote", "get-url", "--all", remote],
          at
        );
        const addresses = urls.stdout.split("\n").filter(Boolean);
        let lasts = urls.ok && addresses.length > 0;
        for (const url of addresses) {
          lasts = lasts && (await outlives(url, at, doomed));
        }
        if (lasts) lasting.push(`--remotes=${remote}`);
      }
      const unproven = await deps.git(
        [named, "rev-list", "--all", "-n1", "--not", ...lasting],
        at
      );
      // A warning here names a reference git left out of `--all`.
      if (!unproven.ok || unproven.stderr.trim()) return stay(why(unproven));
      if (unproven.stdout.trim()) {
        return stay("it holds a commit that is on none of its remotes");
      }
    } catch (error) {
      return stay(text(error));
    }
  }
  return null;
}

/** The git directory that names `folder` as its worktree, from the repository's side. */
async function registeredGitDir(
  repoRoot: string,
  folder: string,
  deps: PurgeGuardDeps
): Promise<string | null> {
  const all = join(await commonGitDir(repoRoot, deps), "worktrees");
  if (!(await isFolder(all))) return null;
  const wanted = await spellings(folder);
  for (const name of await readdir(all)) {
    let gitFile: string;
    try {
      gitFile = (await readFile(join(all, name, "gitdir"), "utf8")).trim();
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    const named = await spellings(dirname(resolve(all, name, gitFile)));
    if ([...named].some(path => wanted.has(path))) return join(all, name);
  }
  return null;
}

/**
 * The commit a folder's own HEAD log ends with, for one whose branch is gone and
 * whose record names none; null when it never stood on a commit.
 */
async function lastLoggedHead(
  repoRoot: string,
  folder: string,
  deps: PurgeGuardDeps
): Promise<string | null> {
  const gitDir =
    (await readGitFile(folder)) ??
    (await registeredGitDir(repoRoot, folder, deps));
  if (!gitDir) return null;
  let log: string;
  try {
    log = await readFile(join(gitDir, "logs", "HEAD"), "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return log.trim().split("\n").at(-1)?.split(" ")[1] ?? null;
}

/** The git directory a worktree's `.git` file names; null when there is no such file. */
async function readGitFile(folder: string): Promise<string | null> {
  try {
    const raw = await readFile(join(folder, ".git"), "utf8");
    const named = /^gitdir: (.+)$/m.exec(raw)?.[1];
    return named ? resolve(folder, named) : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (isMissing(error) || code === "EISDIR") return null;
    throw error;
  }
}

// ────────────────────────────── unsaved work ──────────────────────────────

/** Files in a worktree's git directory that mean git is in the middle of something. */
export const OPERATION_MARKERS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "NOTES_MERGE_PARTIAL",
  "sequencer",
];

/**
 * #6656: a person's upload is work, also where git ignores it and so calls the
 * folder clean. The first one in this folder, by its path; null: none. The first
 * pathspec finds a link of that name. A repository inside is not looked into:
 * `unsavedInside` asks each of them for itself.
 */
export async function ignoredUploads(
  folder: string,
  git: PurgeGuardDeps["git"]
): Promise<Keep | null> {
  const real = await realpath(folder);
  const answer = await git(
    [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--",
      ":(top,glob)**/UserFileUploads",
      ":(top,glob)**/UserFileUploads/**",
    ],
    real,
    // Set in the environment, "literal" would make the patterns plain names.
    { GIT_CEILING_DIRECTORIES: dirname(real), GIT_LITERAL_PATHSPECS: "0" }
  );
  if (!answer.ok) return keep("cannot-prove", why(answer));
  const upload = answer.stdout
    .split("\0")
    .find(path => path.split("/").includes("UserFileUploads"));
  if (upload === undefined) return null;
  const what = `${upload}: an uploaded file that git ignores`;
  return keep("uncommitted-work", what);
}

/**
 * Why a worktree outside the trash must stay: it has work no commit holds. Every
 * call is pinned to the folder's own repository, because the folder lies inside
 * the main checkout and one that lost its `.git` would get that one's answer.
 */
async function unsavedWork(
  folder: string,
  deps: PurgeGuardDeps,
  inside = false
): Promise<Keep | null> {
  try {
    const real = await realpath(folder);
    const pinned = { GIT_CEILING_DIRECTORIES: dirname(real) };
    const top = await deps.git(["rev-parse", "--show-toplevel"], real, pinned);
    if (!top.ok) return keep("cannot-prove", why(top));
    if ((await realpath(top.stdout.trim())) !== real) {
      return keep("cannot-prove", "git resolves the folder to another one");
    }
    const status = await deps.git(
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
      real,
      pinned
    );
    if (!status.ok) return keep("cannot-prove", why(status));
    if (status.stdout !== "") {
      const files = status.stdout.split("\0").filter(Boolean);
      return keep(
        "uncommitted-work",
        `${files.length} changed or untracked: ${files[0].slice(3)}`
      );
    }
    const upload = await ignoredUploads(real, deps.git);
    if (upload !== null) return upload;
    const staged = await deps.git(["ls-files", "-s", "-z"], real, pinned);
    if (!staged.ok) return keep("cannot-prove", why(staged));
    const filled = await filledSubmoduleFolder(real, staged.stdout);
    if (filled !== null) {
      const what = `${filled}: files in a submodule that was never initialised`;
      return keep("uncommitted-work", what);
    }
    const hidden = inside ? await hiddenFile(real, deps.git, pinned) : null;
    if (hidden !== null) return keep("uncommitted-work", hidden);
    const gitDir = await deps.git(
      ["rev-parse", "--absolute-git-dir"],
      real,
      pinned
    );
    if (!gitDir.ok) return keep("cannot-prove", why(gitDir));
    // A stopped rebase with autostash reads as clean while only a file here
    // holds the stashed work.
    for (const marker of OPERATION_MARKERS) {
      try {
        await lstat(join(gitDir.stdout.trim(), marker));
        return keep("operation-in-progress", marker);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return null;
  } catch (error) {
    return keep("folder-unreadable", text(error));
  }
}

/** The first worktree of this list with unsaved work, by its label; null: none. */
export async function unsavedInside(
  worktrees: { at: string; label: string }[],
  deps: PurgeGuardDeps
): Promise<Keep | null> {
  for (const { at, label } of worktrees) {
    const unsaved = await unsavedWork(at, deps, true);
    if (unsaved) return keep(unsaved.reason, `${label}: ${unsaved.detail}`);
  }
  return null;
}

// ──────────────────────────────── the guard ────────────────────────────────

export type ProtectArgs = {
  repoRoot: string;
  /** The folder that is about to go; it may be gone already. Omitted: the branch alone. */
  folder?: string;
  /** The name a backup of HEAD carries. */
  name: string;
  branch?: string;
  deletesBranch: boolean;
  /** The work-in-progress snapshot that is about to go; its first parent is the entry's HEAD. */
  wipRef?: string;
  recordedHead?: string;
  /** When an earlier pass had protected everything and began to remove the folder. */
  protectedAt?: string;
  /** False while the record says that the move into the trash had only begun. */
  moved?: boolean;
  requireClean?: boolean;
  originalPath?: string;
  /** Answer only; write no backup. */
  checkOnly?: boolean;
};

/** May this folder, and this branch, go? See the header for the rule. */
export async function protectBeforePurge(
  args: ProtectArgs,
  deps: PurgeGuardDeps
): Promise<Protected | Keep> {
  try {
    return await protect(args, deps);
  } catch (error) {
    return keep("error", text(error));
  }
}

async function protect(
  args: ProtectArgs,
  deps: PurgeGuardDeps
): Promise<Protected | Keep> {
  const { repoRoot, folder, name } = args;
  const deletes = args.deletesBranch && args.branch ? args.branch : null;

  // What the answers below find out. Each one is asked for exactly once, by
  // `everyQuestion`; `Record` makes a question without an answer a type error.
  let branchTip: string | null = null;
  let staying: string[] = [];
  let present = false;
  let listed: Listed = { listed: false };
  let resumed = false;
  let head: string | null = null;
  const heads = new Set<string>();
  const inside: { at: string; label: string }[] = [];
  const toBackUp: { sha: string; ref: string }[] = [];

  const isClean = async (): Answer => {
    if (folder === undefined || !present || !args.requireClean) return "proven";
    const own = await unsavedWork(folder, deps);
    return own ?? (await unsavedInside(inside, deps)) ?? "proven";
  };

  const answers: Record<(typeof QUESTIONS)[number], () => Answer> = {
    // The branch first: once its tip is safe, HEAD needs no backup of its own.
    branch: async () => {
      if (deletes) {
        const tip = await readRef(repoRoot, `refs/heads/${deletes}`, deps);
        if (tip !== null && typeof tip !== "string") return tip;
        branchTip = tip;
      }
      staying = [
        ...(deletes ? [`--exclude=${deletes}`] : []),
        "--branches",
        ...(branchTip ? [branchTip] : []),
      ];
      return "proven";
    },
    snapshot: async () => {
      if (!args.wipRef) return "proven";
      if (!SNAPSHOT_REF.test(args.wipRef)) {
        return keep("record-unreadable", `wipRef is ${args.wipRef}`);
      }
      const snapshot = await readRef(repoRoot, args.wipRef, deps);
      if (snapshot === null) return "proven";
      if (typeof snapshot !== "string") return snapshot;
      const parent = await deps.git(
        ["rev-parse", "--verify", `${snapshot}^1`],
        repoRoot
      );
      if (!parent.ok) return keep("cannot-prove", why(parent));
      head = parent.stdout.trim();
      heads.add(head);
      return "proven";
    },
    place: async () => {
      if (folder === undefined) return "proven";
      try {
        present = await isPresent(folder);
      } catch (error) {
        return keep("folder-unreadable", text(error));
      }
      const found = await readRegistration(repoRoot, folder, deps);
      if ("ok" in found) return found;
      listed = found;
      // An unregistered folder that an earlier pass had already protected is what
      // is left of a removal that was cut off; it can never be judged again.
      resumed = !found.listed && !!args.protectedAt;
      return "proven";
    },
    // Git writes the new place into its list as the last step of a move, so its
    // list is the second proof: a full disk may refuse the one in the record. A
    // pass that protected everything had proven it already.
    moved: async () =>
      args.moved === false && present && !listed.listed && !resumed
        ? keep(
            "move-unfinished",
            "it was renamed into the trash, and git does not list it there"
          )
        : "proven",
    inside: async () => {
      if (folder === undefined || resumed) return "proven";
      if (!present && !listed.listed) return "proven";
      return (
        (await nestedRepositoryProblem(
          {
            repoRoot,
            folder,
            originalPath: args.originalPath,
            also: staying,
            worktrees: inside,
          },
          deps
        )) ?? "proven"
      );
    },
    head: async () => {
      if (folder === undefined) return "proven";
      const recorded = args.recordedHead;
      if (recorded !== undefined) {
        if (!isCommitId(recorded)) {
          return keep("record-unreadable", "its head is no commit id");
        }
        heads.add(recorded);
      }
      if (listed.listed && !/^0+$/.test(listed.head)) {
        if (!isCommitId(listed.head)) {
          return keep("head-unknown", "git's worktree list names no HEAD");
        }
        head = listed.head;
        heads.add(head);
      } else if (listed.listed) {
        // All zeros: an unborn branch, or one that is gone, unless its reference
        // is there unread.
        if (!listed.branch) return keep("head-unknown", "git reads no HEAD");
        const born = await readRef(repoRoot, listed.branch, deps);
        if (born !== null) {
          return typeof born === "string"
            ? keep("head-unknown", "git reads no HEAD")
            : born;
        }
        head = recorded ?? head;
        const logged = await lastLoggedHead(repoRoot, folder, deps);
        if (isCommitId(logged)) heads.add(logged);
      } else if (recorded !== undefined) {
        head = recorded;
      } else if (!resumed && head === null && present) {
        return keep(
          "head-unknown",
          "the folder is not on git's worktree list and its record names no HEAD"
        );
      }
      return "proven";
    },
    // Read only: an entry that stays for another reason gains no reference.
    commits: async () => {
      if (branchTip) {
        const held = await heldElsewhere(repoRoot, branchTip, [], deps);
        if (typeof held !== "boolean") return held;
        if (!held) {
          const ref = backupRef(String(deletes), deps.now());
          toBackUp.push({ sha: branchTip, ref });
        }
      }
      for (const sha of heads) {
        const held = await heldElsewhere(repoRoot, sha, staying, deps);
        if (typeof held !== "boolean") return held;
        if (held) continue;
        const at = deps.now() + toBackUp.length;
        toBackUp.push({ sha, ref: backupRef(`head-${refPart(name)}`, at) });
      }
      return "proven";
    },
    clean: isClean,
  };
  const no = await everyQuestion(QUESTIONS, answers);
  if (no) return no;

  const backups: string[] = [];
  if (!args.checkOnly && toBackUp.length > 0) {
    for (const { sha, ref } of toBackUp) {
      const made = await backUp(repoRoot, sha, ref, deps);
      if (!("ref" in made)) return made;
      backups.push(made.ref);
    }
    // The backups took their time: the last question once more.
    const late = await everyQuestion(["clean"], { clean: isClean });
    if (late) return late;
  }
  return {
    ok: true,
    head,
    branchTip,
    backups,
    wouldBackUp: args.checkOnly ? toBackUp.length : 0,
  };
}

// ────────────────────────────── trash entries ──────────────────────────────

/** A record's file name without its suffix is its folder's name. */
export const isTrashRecord = (file: string): boolean =>
  file.endsWith(RECORD_SUFFIX);
export const trashEntryName = (file: string): string =>
  basename(file).slice(0, -RECORD_SUFFIX.length);

/** Read one trash record. `null` = it is gone. */
export async function readTrashRecord(
  recordPath: string
): Promise<TrashRecord | null | Keep> {
  let raw: string;
  try {
    raw = await readFile(recordPath, "utf8");
  } catch (error) {
    return isMissing(error) ? null : keep("record-unreadable", text(error));
  }
  if (raw === "") return keep("record-unreadable", "the record is empty");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return keep("record-unreadable", "the record is not an object");
    }
    const branch = (parsed as Record<string, unknown>).branch;
    if (typeof branch !== "string" || branch === "") {
      return keep("record-unreadable", "the record names no branch");
    }
    return parsed as TrashRecord;
  } catch (error) {
    return keep("record-unreadable", text(error));
  }
}

export const isKeep = (value: object | null): value is Keep =>
  value !== null && (value as { ok?: unknown }).ok === false;

/** Write a record through a temporary file, so a full disk never leaves half of one. */
export async function writeTrashRecord(
  recordPath: string,
  record: object
): Promise<void> {
  const temporary = `${recordPath}.tmp-${process.pid}`;
  try {
    await writeFile(temporary, JSON.stringify(record, null, 2));
    await rename(temporary, recordPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * May a branch go with its worktree? It stays when a record or its git setting
 * says it existed before the session (#4481), when a record in the same trash
 * names it (#6158), and when one of those cannot be read.
 */
export async function branchStays(
  args: {
    repoRoot: string;
    branch: string;
    /** `branchOrigin` of the trash record, or `branch_origin` of the worktree's own. */
    origin?: unknown;
    trashDir: string;
    /** The entry's own record file. */
    selfFile?: string;
  },
  deps: PurgeGuardDeps
): Promise<string | null> {
  const { repoRoot, branch, trashDir, selfFile } = args;
  if (args.origin === "existing-local") return "it existed before the session";
  const marker = await deps.git(
    ["config", "--get", `branch.${branch}.hapimaticOrigin`],
    repoRoot
  );
  // Exit 1 is git's "not set".
  if (!marker.ok && marker.code !== 1) {
    return `its git setting cannot be read (${why(marker)})`;
  }
  if (marker.stdout.trim() === "existing-local") {
    return "it existed before the session";
  }
  let files: string[];
  try {
    files = await readdir(trashDir);
  } catch (error) {
    return isMissing(error) ? null : `the trash cannot be read: ${text(error)}`;
  }
  for (const file of files) {
    if (!isTrashRecord(file) || file === selfFile) continue;
    const other = await readTrashRecord(join(trashDir, file));
    if (other === null) continue;
    if (isKeep(other)) {
      return `the record ${file} cannot be read, and may name it`;
    }
    if (other.branch === branch) return `the record ${file} names it too`;
  }
  return null;
}

/** The one spelling of a repository root both sides are compared in. */
async function normalRoot(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** When was this entry deleted? The record file's own time stands in for an unreadable date. */
async function deletedAt(
  record: TrashRecord,
  recordPath: string
): Promise<number | null> {
  const parsed =
    typeof record.deletedAt === "string" ? Date.parse(record.deletedAt) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  try {
    return (await stat(recordPath)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Everything there is to decide about one trash entry: is it this repository's,
 * is it due, may its branch go, is all of its work safe. Without `checkOnly` it
 * also writes the backups and notes in the record that the removal may begin.
 */
export async function judgeTrashEntry(
  args: {
    repoRoot: string;
    recordPath: string;
    retentionDays: number;
    checkOnly?: boolean;
  },
  deps: PurgeGuardDeps
): Promise<JudgedEntry> {
  const stay = (kept: Keep): JudgedEntry => ({ ...kept, verdict: "keep" });
  try {
    const { repoRoot, recordPath, checkOnly } = args;
    const record = await readTrashRecord(recordPath);
    if (record === null) return { verdict: "gone", ok: false };
    if (isKeep(record)) return stay(record);

    const age = await deletedAt(record, recordPath);
    if (age === null) {
      return stay(keep("age-unknown", "no deletion date can be read"));
    }
    if (age > deps.now() - args.retentionDays * 86_400_000) {
      return { verdict: "not-due", ok: false };
    }
    // #3451: a record of another repository would delete a branch in this one. A
    // record from before the field exists belongs here by where it lies.
    if (
      record.basePath &&
      (typeof record.basePath !== "string" ||
        (await normalRoot(record.basePath)) !== (await normalRoot(repoRoot)))
    ) {
      return stay(keep("wrong-root", `it belongs to ${record.basePath}`));
    }

    const trashDir = dirname(recordPath);
    const name = trashEntryName(recordPath);
    const folder = join(trashDir, name);
    const string = (value: unknown): string | undefined =>
      typeof value === "string" && value !== "" ? value : undefined;
    const originalPath = string(record.originalPath);
    const wipRef = string(record.wipRef);

    let stays = await branchStays(
      {
        repoRoot,
        branch: record.branch,
        origin: record.branchOrigin,
        trashDir,
        selfFile: basename(recordPath),
      },
      deps
    );
    if (originalPath) {
      const listed = await isListedWorktree(repoRoot, originalPath, deps);
      if (typeof listed !== "boolean") return stay(listed);
      if (listed && wipRef) {
        // #6391 item 1: a recover rebuilt the folder and has not finished.
        return stay(
          keep("recover-unfinished", `${originalPath} is a worktree again`)
        );
      }
      if (listed && !record.evictedAt && !(await isPresent(folder))) {
        // The record was written and the move never happened.
        stays ??= `its worktree still stands at ${originalPath}`;
      }
    }

    const safe = await protectBeforePurge(
      {
        repoRoot,
        folder,
        name,
        branch: record.branch,
        deletesBranch: stays === null,
        wipRef,
        // Anything but a commit id is a record that cannot be read, never "none".
        recordedHead:
          record.head === undefined ? undefined : String(record.head),
        moved: record.moved === undefined || record.moved === true,
        protectedAt: string(record.protectedAt),
        originalPath,
        checkOnly,
      },
      deps
    );
    if (!safe.ok) return stay(safe);

    if (!checkOnly) {
      try {
        await writeTrashRecord(recordPath, {
          ...record,
          protectedAt: new Date(deps.now()).toISOString(),
          ...(safe.backups.length > 0 ? { backups: safe.backups } : {}),
        });
      } catch (error) {
        // On a full disk a pushed entry may still go: it needed no backup.
        if (safe.backups.length > 0) {
          return stay(keep("record-not-written", text(error)));
        }
      }
    }
    return {
      ...safe,
      verdict: "purge",
      folder,
      branch: record.branch,
      deletesBranch: stays === null,
      branchStays: stays,
      wipRef: wipRef ?? null,
      sessionId: string(record.sessionId) ?? null,
    };
  } catch (error) {
    return stay(keep("error", text(error)));
  }
}

/** Is something there? Throws when it cannot be told, which is never "no". */
export async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Delete a branch, only at the commit that was proven. A tip that moved since,
 * or git's own refusal (it is checked out somewhere), leaves it.
 */
export async function deleteBranchAt(
  repoRoot: string,
  branch: string,
  tip: string,
  deps: PurgeGuardDeps
): Promise<{ deleted: boolean; detail: string }> {
  const now = await readRef(repoRoot, `refs/heads/${branch}`, deps);
  if (now === null) return { deleted: true, detail: "it was gone" };
  if (now !== tip) {
    return {
      deleted: false,
      detail:
        typeof now === "string" ? "its tip moved since the check" : now.detail,
    };
  }
  const answer = await deps.git(["branch", "-D", branch], repoRoot);
  return { deleted: answer.ok, detail: answer.ok ? "" : why(answer) };
}

/**
 * What follows a removal, in this order: the folder must be gone, then the
 * branch, then the snapshot reference, then the record.
 */
export async function finishPurge(
  args: {
    repoRoot: string;
    folder: string;
    branch?: string;
    /** From the verdict; null when the branch stays or was gone. */
    branchTip: string | null;
    wipRef?: string | null;
    recordPath?: string;
  },
  deps: PurgeGuardDeps
): Promise<
  | {
      ok: true;
      branchDetail: string;
      /** Only when it stays. */ snapshotDetail?: string;
    }
  | Keep
> {
  try {
    if (await isPresent(args.folder)) {
      return keep("remove-failed", "the folder survived its removal");
    }
    let branchDetail = "";
    let branchGone = true;
    let snapshotDetail = "";
    if (args.branch && args.branchTip) {
      const result = await deleteBranchAt(
        args.repoRoot,
        args.branch,
        args.branchTip,
        deps
      );
      branchGone = result.deleted;
      branchDetail = result.deleted ? "" : result.detail;
    }
    // The snapshot is the only copy of unsaved work: it goes with the branch,
    // and stays when git would not delete that.
    if (args.wipRef && SNAPSHOT_REF.test(args.wipRef)) {
      if (branchGone) {
        const gone = await deps.git(
          ["update-ref", "-d", args.wipRef],
          args.repoRoot
        );
        if (!gone.ok) {
          snapshotDetail = keep("error", `${args.wipRef}: ${why(gone)}`).detail;
        }
      } else {
        branchDetail += `; its snapshot stays at ${args.wipRef}`;
      }
    }
    if (args.recordPath) await rm(args.recordPath, { force: true });
    return {
      ok: true,
      branchDetail,
      ...(snapshotDetail ? { snapshotDetail } : {}),
    };
  } catch (error) {
    return keep("error", text(error));
  }
}
