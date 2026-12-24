// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The in-app support session's working directory (issue #4371, E6 Sub F).
 *
 * `materializeSupportWorkspace` writes `<dataDir>/support/` (0700):
 *
 *   CLAUDE.md, AGENTS.md, GEMINI.md   the support persona (identical text) —
 *                                     every harness loads its instruction file
 *                                     from the cwd, so no spawn-body field and
 *                                     no protocol change is needed
 *   docs/guide/, docs/cloud-*.md,     the bundled public docs pages (offline)
 *   docs/extensions/
 *   .support-version                  the materialization stamp
 *
 * Every file is written 0600. The stamp is `<version>+<content hash>`, so the
 * call is idempotent (same stamp → nothing written) and a build that changes
 * the persona or the docs re-materializes even when the release version did
 * not move. A re-materialization removes the old `docs/` tree first, so a page
 * dropped from the guide does not linger.
 *
 * The workspace holds nothing secret: only the persona and the public docs.
 *
 * It is written and emptied through the opened folder (#7627), so what a link at
 * one of its names leads to is left alone, and the call throws with the place.
 *
 * Pattern: the version-stamped materialization of
 * `scripts/lib/provision-helpers.sh` (`push_agent_self_knowledge`).
 */
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  inOwnFolder,
  type OwnFolder,
  readOwnFile,
  removeOwnEntry,
  writeOwnFile,
} from "@hapi/protocol/ownFolder";
import {
  SUPPORT_DOCS,
  SUPPORT_PERSONA,
  type SupportDoc,
} from "./docsBundle.generated";

export const SUPPORT_DIR_NAME = "support";
export const SUPPORT_VERSION_FILE = ".support-version";
export const PERSONA_FILE_NAMES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"];

/** Mode of the private folders this module and `nodeDocs.ts` write; their files are 0600. */
export const PRIVATE_DIR_MODE = 0o700;

export interface SupportWorkspaceContent {
  persona: string;
  docs: ReadonlyArray<SupportDoc>;
}

export interface MaterializeResult {
  /** Absolute path of the support workspace. */
  path: string;
  /** Whether this call wrote the workspace (false = already current). */
  written: boolean;
  stamp: string;
}

/** Absolute path of the support workspace under a data directory. */
export function supportWorkspacePath(dataDir: string): string {
  return join(resolve(dataDir), SUPPORT_DIR_NAME);
}

/** `<version>+<first 12 hex of sha256(persona, docs)>`. */
export function supportStamp(
  version: string,
  content: SupportWorkspaceContent
): string {
  const hash = createHash("sha256");
  hash.update(content.persona);
  for (const doc of content.docs) {
    hash.update("\0");
    hash.update(doc.path);
    hash.update("\0");
    hash.update(doc.body);
  }
  return `${version}+${hash.digest("hex").slice(0, 12)}`;
}

/**
 * Write the file `name` 0600 in the folder `levels` leads to below `home`, and make
 * its missing folders 0700. Each level is opened from the top again, so a folder that
 * was exchanged for a link since the last file is refused (#7627).
 */
export function writePrivateAt(
  home: string,
  levels: readonly string[],
  name: string,
  text: string
): void {
  inOwnFolder(home, levels, folder => writeOwnFile(folder, name, text), true);
}

/** `writePrivateAt` for a file named by its plain path (`guide/a.md`) below `levels`. */
export function writePrivatePage(
  home: string,
  levels: readonly string[],
  path: string,
  text: string
): void {
  const names = path.split("/");
  const name = names.pop() ?? "";
  writePrivateAt(home, [...levels, ...names], name, text);
}

/**
 * True when every `/`-separated segment of `path` is a plain name: no empty,
 * `.` or `..` segment. Such a path cannot climb out of the folder it is
 * resolved against, or climb out and back in, so a containment check on the
 * resolved path and the write of the same relative path agree on where it
 * lands. Shared by the support workspace and the node docs (#6219).
 */
export function isPlainRelativePath(path: string): boolean {
  return path.split("/").every(s => s !== "" && s !== "." && s !== "..");
}

/**
 * Check a bundled doc path: it lies under the workspace's `docs/`, or this
 * throws. Plain segments only: `docs/../CLAUDE.md` stays inside the workspace
 * yet would overwrite the persona file written before the docs (#6219).
 */
function checkDocPath(workspace: string, docPath: string): void {
  const target = resolve(workspace, docPath);
  if (
    !isPlainRelativePath(docPath) ||
    !docPath.startsWith("docs/") ||
    !target.startsWith(workspace + sep)
  ) {
    throw new Error(`support doc path escapes the workspace: ${docPath}`);
  }
}

/** The stamp of the workspace that is there; null when there is none to rely on. */
function currentStamp(home: string): string | null {
  try {
    return inOwnFolder(home, [SUPPORT_DIR_NAME], folder =>
      readOwnFile(folder, SUPPORT_VERSION_FILE).trim()
    );
  } catch {
    // None yet, or not readable, or not Hapimatic's own: the write says which.
    return null;
  }
}

export function materializeSupportWorkspace(
  dataDir: string,
  version: string,
  content: SupportWorkspaceContent = {
    persona: SUPPORT_PERSONA,
    docs: SUPPORT_DOCS,
  }
): MaterializeResult {
  const workspace = supportWorkspacePath(dataDir);
  const stamp = supportStamp(version, content);
  const home = resolve(dataDir);
  if (currentStamp(home) === stamp) {
    return { path: workspace, written: false, stamp };
  }

  // Check every path before anything on disk changes, so an escaping path
  // throws with the previous workspace intact (#6219).
  for (const doc of content.docs) checkDocPath(workspace, doc.path);

  const levels = [SUPPORT_DIR_NAME];
  const clear = (folder: OwnFolder): void => {
    chmodSync(folder.inside, PRIVATE_DIR_MODE);
    // Remove the old stamp before the old docs (#6219): the stamp sits outside
    // `docs/`, so if the rewrite below is interrupted a surviving stamp would
    // still match an older binary (after an updater rollback) over a
    // half-written tree.
    removeOwnEntry(folder, SUPPORT_VERSION_FILE);
    removeOwnEntry(folder, "docs");
  };
  inOwnFolder(home, levels, clear, true);

  for (const name of PERSONA_FILE_NAMES) {
    writePrivateAt(home, levels, name, content.persona);
  }
  for (const doc of content.docs) {
    writePrivatePage(home, levels, doc.path, doc.body);
  }
  // The stamp goes last: an interrupted write leaves no stamp at all, so the
  // next call rewrites everything.
  writePrivateAt(home, levels, SUPPORT_VERSION_FILE, `${stamp}\n`);

  return { path: workspace, written: true, stamp };
}
