// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7056 (R16): `hapi security audit` coverage for the transcript archive.
 *
 * When the archive's state file exists (`resolveArchiveStatePath`, written by
 * the server's archiver), the audit checks the archive root it names, the
 * root's `hapimatic-v1/` folder and a bounded sample of the folders and files
 * under it for owner-only modes: folders `0700`, files `0600`. The archive
 * holds verbatim, unscrubbed transcript copies, so a looser mode is a `high`
 * `mode-bits` finding that `--fix` can tighten.
 *
 * The root is resolved to its real path first (R5 allows a root on another
 * disk or mount, reached through a link), and every path checked or fixed is
 * under that real directory, so `--fix` never acts through a symlink; the
 * real root joins the audit's fix roots, and `applyChmodFix` keeps every
 * other rule (no symlink, inside a root, the invoking user's own paths). A
 * symlink inside the archive (the archiver never makes one) is a `medium`
 * finding that `--fix` leaves alone.
 *
 * Output rules (the audit's): paths and modes only; no transcript is opened.
 * A state file that exists but cannot be read, is not JSON, or names no root,
 * and a folder in the archive that cannot be listed, are `high` findings
 * (fail closed). With no state file there is nothing to check.
 *
 * Also the home of `octal`, the audit's mode formatter, moved here from
 * `security.ts` (7056-7), because this check formats modes too.
 */
import {
  type Dirent,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  ARCHIVE_LAYOUT_DIR,
  resolveArchiveStatePath,
} from "@hapi/protocol/transcriptArchive";
import type { Finding } from "./security";
import {
  isAbsentError,
  readJsonFile,
  readProblem,
  readRecord,
  unreadableFinding,
} from "./securityFailClosed";

/** The audit help's line that names this check (`security.ts` prints it). */
export const ARCHIVE_HELP_LINE =
  "  the transcript archive's modes, when its state file exists; gitleaks availability;";

/** A mode as octal text, e.g. `0644`. */
export function octal(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

/** Files checked in the sample (each folder on the way is checked too). */
export const ARCHIVE_SAMPLE_FILES = 20;
/** Folder entries read at most, so a large archive keeps the audit quick. */
export const ARCHIVE_SAMPLE_ENTRIES = 500;

const STATE_LABEL =
  "transcript-archive.json (the transcript archive state file)";
const UNCHECKED = "the transcript archive's modes";

export interface TranscriptArchiveAuditInput {
  /** Default: `${XDG_STATE_HOME:-~/.local/state}/hapimatic/transcript-archive.json`. */
  statePath?: string;
}

export interface TranscriptArchiveAuditResult {
  findings: Finding[];
  /** Where `--fix` may tighten: the archive's real root, when it is a directory. */
  fixRoots: string[];
}

interface ArchiveTarget {
  path: string;
  kind: "file" | "dir";
  label: string;
}

/** The audit's mode rule for one archive path. Absent passes. */
function modeFinding(t: ArchiveTarget): Finding | null {
  let st;
  try {
    st = lstatSync(t.path);
  } catch (err) {
    return isAbsentError(err)
      ? null
      : unreadableFinding(t.path, t.label, err, "its mode");
  }
  const want = t.kind === "dir" ? "0700" : "0600";
  if (st.isSymbolicLink()) {
    let target = " (dangling)";
    try {
      target = ` (target mode ${octal(statSync(t.path).mode)})`;
    } catch {
      // dangling link: named as such
    }
    return {
      id: "transcript-archive-symlink",
      severity: "medium",
      message: `${t.label} is a symlink${target}; the archiver never makes one, and the audit does not check or modify archive paths through a link`,
      fixHint: `replace ${t.path} with the regular file or folder it should be, at mode ${want} (--fix never follows symlinks)`,
      fixable: null,
      path: t.path,
    };
  }
  if ((st.mode & 0o077) === 0) return null;
  return {
    id: "mode-bits",
    severity: "high",
    message: `${t.label} is mode ${octal(st.mode)}: group/other can ${t.kind === "dir" ? "reach" : "read"} verbatim transcript copies`,
    fixHint: `chmod ${want.slice(1)} ${t.path} (or run: hapi security audit --fix)`,
    fixable: "chmod",
    path: t.path,
    pathKind: t.kind,
  };
}

function byName(a: Dirent, b: Dirent): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Every folder under `layoutDir` reached, and up to {@link ARCHIVE_SAMPLE_FILES}
 * files, depth first in name order, reading at most
 * {@link ARCHIVE_SAMPLE_ENTRIES} entries. Never follows a symlink: a link is
 * a target of its own, reported by {@link modeFinding}.
 */
function sampleTargets(
  root: string,
  layoutDir: string,
  findings: Finding[]
): ArchiveTarget[] {
  const label = (path: string, dir: boolean): string =>
    `transcript archive ${relative(root, path)}${dir ? "/" : ""}`;
  const targets: ArchiveTarget[] = [];
  let walkable = false;
  try {
    walkable = lstatSync(layoutDir).isDirectory();
  } catch {
    // absent, or reported by its own mode check
  }
  const stack = walkable ? [layoutDir] : [];
  let files = 0;
  let entries = 0;
  while (stack.length > 0 && entries < ARCHIVE_SAMPLE_ENTRIES) {
    const dir = stack.pop() as string;
    let list: Dirent[];
    try {
      list = readdirSync(dir, { withFileTypes: true }).sort(byName);
    } catch (err) {
      if (!isAbsentError(err)) {
        findings.push(unreadableFinding(dir, label(dir, true), err, UNCHECKED));
      }
      continue;
    }
    const subdirs: string[] = [];
    for (const entry of list) {
      if (++entries > ARCHIVE_SAMPLE_ENTRIES) break;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        targets.push({ path, kind: "dir", label: label(path, true) });
        subdirs.push(path);
      } else if (files < ARCHIVE_SAMPLE_FILES) {
        files++;
        targets.push({ path, kind: "file", label: label(path, false) });
      }
    }
    stack.push(...subdirs.reverse());
  }
  return targets;
}

/**
 * The archive's mode check (R16). Read-only; never throws; opens the state
 * file only, never a transcript.
 */
export function checkTranscriptArchive(
  input: TranscriptArchiveAuditInput = {}
): TranscriptArchiveAuditResult {
  const statePath =
    input.statePath ?? resolveArchiveStatePath(process.env, homedir());
  const none: TranscriptArchiveAuditResult = { findings: [], fixRoots: [] };
  const read = readJsonFile(statePath);
  if (read.kind === "absent") return none;
  const problem = readProblem(read, statePath, STATE_LABEL, UNCHECKED);
  if (problem) return { findings: [problem], fixRoots: [] };
  const named = readRecord(read)?.root;
  if (typeof named !== "string" || !named.startsWith("/")) {
    return {
      findings: [
        {
          id: "transcript-archive-state-invalid",
          severity: "high",
          message: `${STATE_LABEL} names no archive root, so ${UNCHECKED} went unchecked; failing closed`,
          fixHint: `repair ${statePath}, or restart the server so its archiver rewrites it`,
          fixable: null,
          path: statePath,
        },
      ],
      fixRoots: [],
    };
  }
  let root: string;
  try {
    root = realpathSync(named);
  } catch (err) {
    if (isAbsentError(err)) return none;
    return {
      findings: [
        unreadableFinding(named, "the transcript archive root", err, UNCHECKED),
      ],
      fixRoots: [],
    };
  }
  const findings: Finding[] = [];
  const layoutDir = join(root, ARCHIVE_LAYOUT_DIR);
  const targets: ArchiveTarget[] = [
    { path: root, kind: "dir", label: "the transcript archive root" },
    {
      path: layoutDir,
      kind: "dir",
      label: `transcript archive ${ARCHIVE_LAYOUT_DIR}/`,
    },
    ...sampleTargets(root, layoutDir, findings),
  ];
  for (const target of targets) {
    const finding = modeFinding(target);
    if (finding) findings.push(finding);
  }
  let rootIsDir = false;
  try {
    rootIsDir = lstatSync(root).isDirectory();
  } catch {
    // unreadable: already reported above
  }
  return { findings, fixRoots: rootIsDir ? [root] : [] };
}
