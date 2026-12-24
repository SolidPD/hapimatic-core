// SPDX-License-Identifier: AGPL-3.0-only
// Two things `git status` says nothing about. Needs `node:` modules only, like the
// purge guard that asks (#4891).
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { PurgeGuardDeps } from "./worktreePurgeGuard";

/**
 * The first submodule folder that holds files although the submodule was never
 * initialised (no `.git` in it), or null. Neither `git status` nor `git add -A`
 * says a word about those files. `staged` is what `git ls-files -s -z` printed.
 * Throws on a folder that cannot be read.
 */
export async function filledSubmoduleFolder(
  root: string,
  staged: string
): Promise<string | null> {
  for (const entry of staged.split("\0")) {
    const path = /^160000 [0-9a-f]+ \d\t(.+)$/s.exec(entry)?.[1];
    if (path === undefined) continue;
    // A name that is not valid UTF-8: its folder cannot be found under this one.
    if (path.includes("\uFFFD")) return path;
    let inside: string[];
    try {
      inside = await readdir(join(root, path));
    } catch (error) {
      // No folder (left out of a sparse lane), or a file in its place: git
      // itself reports that one.
      const code = String((error as NodeJS.ErrnoException).code);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    if (inside.length > 0 && !inside.includes(".git")) return path;
  }
  return null;
}

/**
 * What to say of the first file on disk that git was told not to look at
 * (`assume-unchanged`, or `skip-worktree` where a sparse checkout left the file
 * there), or null. Nobody can tell from git whether it was edited. Asked of a
 * worktree or repository INSIDE a folder: the snapshot reads the folder's own files,
 * and never those. Throws when git or a name cannot be read.
 */
export async function hiddenFile(
  root: string,
  git: PurgeGuardDeps["git"],
  env: Record<string, string>
): Promise<string | null> {
  const tags = await git(["ls-files", "-v", "-z"], root, env);
  if (!tags.ok) throw new Error(`git ls-files -v: ${tags.stderr.trim()}`);
  for (const entry of tags.stdout.split("\0")) {
    if (!/^[a-zS] /.test(entry)) continue;
    const path = entry.slice(2);
    const said = `${path}: git was told not to look for changes in it`;
    // A name that is not valid UTF-8 cannot be looked up.
    if (path.includes("\uFFFD")) return said;
    try {
      await lstat(join(root, path));
      return said;
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException).code);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  return null;
}
