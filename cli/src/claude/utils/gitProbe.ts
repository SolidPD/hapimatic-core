// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Sub D (#1666, epic #1662): local working-tree git probe for per-turn telemetry.
 *
 * The CLI `TurnReporter` captures git_sha / branch / dirty at turn boundaries
 * because the server's git-status RPC is async and cannot run inside the
 * synchronous turn enrichment seams. This runs the SAME
 * `git status --porcelain=v2 --branch` the server's git-status RPC handler uses
 * (`cli/src/modules/common/handlers/git.ts`), parsed into a `GitSnapshot`.
 *
 * Bounded + fail-open (R9): a missing cwd, a non-git directory (exit 128), a
 * missing `git`, or a timeout all return `null` so a probe NEVER disturbs the
 * turn path. The probe fires only at turn boundaries (UserPromptSubmit / Stop
 * hooks), never on the inference hot path — a bounded synchronous git call there
 * is acceptable.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { GitProbe, GitSnapshot } from "./turnReporter";

/** Hard ceiling for the probe subprocess — a hung git must never stall a turn. */
const GIT_PROBE_TIMEOUT_MS = 2000;

/** No folder has a longer name. */
const PATH_MAX = 4096;

const runGit = (args: string[], cwd: string): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_PROBE_TIMEOUT_MS,
    // ignore stdin/stderr; only stdout is parsed. A non-git dir exits 128
    // → execFileSync throws → caught by the caller.
    stdio: ["ignore", "pipe", "ignore"],
  });

/**
 * #7854: a turn's folder, and the one git runs in for it: the session's `own`, or the
 * worktree of its repository that Claude has moved to. Git is asked in `own` alone, and
 * the folder is out of its answer; what a message `named` is only compared with it, and
 * looked at for a `.git` of its own below that worktree: another repository's. When
 * `own` is no repository, a folder below it is a plain name to record, and git runs nowhere.
 */
export function turnFolder(own: string, named: unknown): [string, string] {
  if (typeof named !== "string" || named === own) return [own, own];
  try {
    const list = runGit(["worktree", "list", "--porcelain", "-z"], own);
    const trees = list.match(/(?<=(^|\0)worktree )[^\0]+/g) ?? [];
    trees.sort((a, b) => b.length - a.length); // the innermost first
    const treeOf = (path: string): string | undefined =>
      trees.find(tree => `${path}/`.startsWith(`${tree}/`));
    const at = resolve(named);
    const tree = at.length > PATH_MAX ? undefined : treeOf(at);
    if (!tree || tree === treeOf(own)) return [own, own];
    for (let dir = at; dir.length > tree.length; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) return [own, own];
    }
    return [tree, tree];
  } catch (error) {
    const bare = (error as { status?: number }).status === 128;
    const below = named.startsWith(`${own}/`) && !/\/\.{0,2}(\/|$)/.test(named);
    return bare && below ? [named, ""] : [own, own];
  }
}

/**
 * Parse `git status --porcelain=v2 --branch` stdout into a `GitSnapshot`.
 * - `# branch.oid <sha>` → `sha` (null for the `(initial)` sentinel — unborn HEAD)
 * - `# branch.head <name>` → `branch` (null for the `(detached)` sentinel)
 * - any entry line (`1 `, `2 `, `u `, `? `) → `dirty = true`
 *
 * Exported for unit testing — the porcelain-v2 parse is the bug-prone surface.
 */
export function parseGitStatusPorcelainV2(stdout: string): GitSnapshot {
  let sha: string | null = null;
  let branch: string | null = null;
  let dirty = false;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("# branch.oid ")) {
      const value = line.slice("# branch.oid ".length).trim();
      sha = value === "(initial)" ? null : value;
    } else if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length).trim();
      branch = value === "(detached)" ? null : value;
    } else if (
      line.startsWith("1 ") ||
      line.startsWith("2 ") ||
      line.startsWith("u ") ||
      line.startsWith("? ")
    ) {
      dirty = true;
    }
  }

  return { sha, branch, dirty };
}

/**
 * Build the production git probe: a bounded, synchronous
 * `git status --porcelain=v2 --branch --untracked-files=all` in `cwd`, parsed
 * into a `GitSnapshot`. Returns null on a missing cwd or ANY failure (R9).
 */
export function makeGitProbe(): GitProbe {
  return (cwd: string | undefined): GitSnapshot | null => {
    if (!cwd) return null;
    try {
      const args = ["--porcelain=v2", "--branch", "--untracked-files=all"];
      return parseGitStatusPorcelainV2(runGit(["status", ...args], cwd));
    } catch {
      return null;
    }
  };
}
