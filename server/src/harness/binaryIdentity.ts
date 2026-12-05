// SPDX-License-Identifier: AGPL-3.0-only
import { realpathSync, statSync } from "node:fs";

/**
 * The identity of a resolved harness binary (issue #6549): what tells a status
 * read that the file behind a stored version reading has changed, so the read
 * re-detects instead of serving the old row.
 *
 * The key is the REAL path plus the file's dev, ino, size, mtimeNs and ctimeNs
 * (bigint stat). The found path (the PATH or configured entry that led to the
 * file) is kept as a field but is NOT in the key: two found paths to one real
 * file are one binary and one version.
 *
 * What it catches:
 *   - a native install changes the real path on every update
 *     (`~/.local/bin/claude` -> `~/.local/share/claude/versions/<v>`);
 *   - an npm reinstall keeps the real path but replaces the file, which changes
 *     inode, size, mtime and ctime (measured: npm 11.6.2);
 *   - on a local filesystem every replace method moves at least ctime, which
 *     no user call can set (measured: in-place rewrite, a rewrite with mtime
 *     restored, `cp -p`, tar extract, hard link, chmod to the same mode,
 *     rename-over).
 *
 * What it does NOT catch: a wrapper script at a configured path
 * (`HAPI_CLAUDE_PATH`, the federation `claudePath`) or a version-manager shim
 * keeps its identity through an update of the tool it starts, and so does an
 * npm launcher whose separate platform binary is replaced out of band; only
 * `INSTALLED_MAX_AGE_MS` (`freshnessBounds.ts`) covers them. Network or FUSE
 * mounts may synthesize inode or ctime.
 *
 * Ownership (the contract with #6546, word for word):
 * "`server/src/harness/binaryIdentity.ts` belongs to #6549: whichever of #6549
 * and #6546 merges first creates it as #6549 Task 1 specifies
 * (`readBinaryIdentity`, key `realPath|dev|ino|size|mtimeNs|ctimeNs`), the other
 * imports `readBinaryIdentity` unchanged and adds no second identity helper, and
 * a later key change is made under #6549's lineage with #6546's model-support
 * tests kept green."
 */
export interface BinaryIdentity {
  /** Comparable identity key (see the module comment for what it holds). */
  key: string;
  realPath: string;
  foundPath: string;
}

export interface BinaryStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface BinaryIdentityDeps {
  realpath?: (p: string) => string;
  stat?: (p: string) => BinaryStat;
}

function defaultStat(p: string): BinaryStat {
  const st = statSync(p, { bigint: true });
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

/**
 * Read the identity of the binary at `foundPath`. TOTAL and NON-THROWING: any
 * error (missing file, dangling symlink, a stat that throws) returns null, and
 * the caller treats null as a failed attempt. No subprocess: one realpath and
 * one stat. The key is a JSON array, so a `|` in a path cannot make two
 * different identities collide.
 */
export function readBinaryIdentity(
  foundPath: string,
  deps: BinaryIdentityDeps = {}
): BinaryIdentity | null {
  try {
    const realpath = deps.realpath ?? realpathSync;
    const stat = deps.stat ?? defaultStat;
    const realPath = realpath(foundPath);
    const st = stat(realPath);
    const key = JSON.stringify([
      realPath,
      String(st.dev),
      String(st.ino),
      String(st.size),
      String(st.mtimeNs),
      String(st.ctimeNs),
    ]);
    return { key, realPath, foundPath };
  } catch {
    return null;
  }
}
