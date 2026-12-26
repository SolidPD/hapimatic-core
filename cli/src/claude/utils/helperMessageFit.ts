// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A session takes only helper messages that fit it (#7854).
 *
 * What a message says about the session, its id and its transcript, has to be
 * well formed and has to belong to that session. This reads names, links, the kind
 * of a file and its age, and opens nothing it names. A fault of the disk is no misfit:
 * then the names alone decide, because a session must not lose an honest message
 * by it.
 */
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CLAUDE_SESSION_ID_PATTERN } from "@hapi/protocol";
import { claudeConfigDirs } from "@hapi/protocol/claudeConfigDirs";

import { getProjectPath } from "./path";
import type { SessionHookData } from "./startHookServer";

export interface OwnSessionFacts {
  /** The config folders this session's Claude writes to. */
  configDirs: readonly string[];
  /** Where the session's own reader looks for a conversation by its id. */
  folder: string | null;
  currentId: string | null;
  /** The conversation the session was started for (`--resume`). */
  resumeId: string | null;
  /** What a person has picked by hand. The check itself keeps it, nobody else. */
  pickedIds?: Set<string>;
  startedAtMs: number;
  /** A person at the terminal can pick another conversation by hand. */
  attended: boolean;
}

/** A file is made and stamped by two clocks; this much apart is the same time. */
const CLOCK_SLACK_MS = 2_000;

/** So many picks are kept, the oldest goes first; all go with the session's program. */
const PICKS_KEPT = 50;

/** What the disk says when a name is wrong, as against when it cannot say. */
const WRONG_NAME: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "ERR_INVALID_ARG_VALUE",
]);

const codeOf = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

/** Where `path` leads. The part that is not there yet is kept as written. */
function whereItLeads(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if (
      codeOf(error) !== "ENOENT" ||
      parent === path ||
      lstatSync(path, { throwIfNoEntry: false }) // a link that leads nowhere
    ) {
      throw error;
    }
    return join(whereItLeads(parent), basename(path));
  }
}

/**
 * Why the transcript is not this session's, or null; `madeAtMs` when it is there.
 * Its folder is taken as written, wherever it leads: a linked project folder is the
 * owner's. A folder that is not the session's is compared, never asked: its disk may
 * not answer. The transcript itself is looked at without following it.
 */
function transcriptMisfit(
  path: string,
  configDirs: readonly string[]
): { why: string | null; madeAtMs?: number } {
  const roots = configDirs.map(dir => join(dir, "projects"));
  const projects = dirname(dirname(path)); // <projects>/<one folder>/<file>
  const asWritten = roots.includes(projects);
  try {
    if (!asWritten) {
      if (!roots.some(root => whereItLeads(root) === projects)) {
        return { why: "its transcript is not in the session's folder" };
      }
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      return { why: "its transcript is not a plain file" };
    }
    return { why: null, madeAtMs: stat?.birthtimeMs };
  } catch (error) {
    if (asWritten && !WRONG_NAME.has(codeOf(error))) return { why: null };
    return { why: "its transcript cannot be the session's" };
  }
}

/**
 * When the file was made that the session itself would read for `id`, or 0 when it
 * is not there or cannot be seen. What is no plain file was never a new transcript.
 */
function madeInOwnFolder(id: string, folder: string | null): number {
  if (!folder) return 0;
  try {
    const stat = lstatSync(join(folder, `${id}.jsonl`));
    return stat.isFile() ? stat.birthtimeMs : 1;
  } catch {
    return 0;
  }
}

/**
 * Why a message does not fit the session, in words that hold nothing of the
 * message, or null when it fits. A message that names neither an id nor a
 * transcript says nothing about the session, so it fits.
 */
export function helperMessageMisfit(
  data: SessionHookData,
  own: OwnSessionFacts
): string | null {
  const ids = [data.session_id, data.sessionId].filter(id => id != null);
  const id = ids[0];
  if (ids.some(one => one !== id || typeof one !== "string")) {
    return "its id is not one id";
  }
  if (id !== undefined && !CLAUDE_SESSION_ID_PATTERN.test(id)) {
    return "its id is not a session id";
  }
  const known = id === undefined || id === own.currentId || id === own.resumeId;
  const path: unknown = data.transcript_path;
  if (path == null) {
    // By itself an id speaks for the present conversation only.
    const present = own.currentId ?? own.resumeId;
    if (id === undefined || id === present) return null;
    return "its id comes without its transcript";
  }
  if (
    id === undefined ||
    typeof path !== "string" ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    basename(path) !== `${id}.jsonl`
  ) {
    return "its transcript is not the one of its id";
  }
  const { why, madeAtMs } = transcriptMisfit(path, own.configDirs);
  if (why) return why;
  // A conversation that was there before the session is its own only when it was
  // started for it, or when a person picked it. An unknown time refuses nothing;
  // what is no plain file (its time is 1) is nobody's pick.
  if (known) return null;
  const picks = own.pickedIds;
  const picked = own.attended && (data.source === "resume" || picks?.has(id));
  const before = picked ? 2 : own.startedAtMs - CLOCK_SLACK_MS;
  const project = basename(own.folder ?? "");
  const folders = own.configDirs.map(dir => join(dir, "projects", project));
  const times = [own.folder, ...folders].map(dir => madeInOwnFolder(id, dir));
  times.push(madeAtMs ?? 0);
  if (times.some(made => made && made < before)) {
    return "its id is another conversation's";
  }
  // The pick itself is kept, and only that: it stays a pick when another start has
  // come after it. A message that names a conversation keeps nothing.
  if (picks && picked && data.hook_event_name === "SessionStart") {
    picks.delete(id);
    const [oldest = id] = picks.add(id);
    if (picks.size > PICKS_KEPT) picks.delete(oldest);
  }
  return null;
}

/** A branch goes on under an id of its own: once it is found, only that one is its. */
export function noteId(
  wrapper: { resumeId: string | null; branch?: boolean },
  id: string
): void {
  if (wrapper.branch && id !== wrapper.resumeId) wrapper.resumeId = null;
}

/** The facts a message is held against: the session's and its wrapper's own. */
export function ownSessionFacts(
  session: {
    sessionId: string | null;
    mode: "local" | "remote";
    path: string;
    transcriptConfigDir: string | undefined;
  } | null,
  wrapper: {
    resumeId: string | null;
    pickedIds?: Set<string>;
    launcherKind: string;
    startedAtMs: number;
  }
): OwnSessionFacts {
  const given = session?.transcriptConfigDir;
  const shared = [
    join(homedir(), ".claude"),
    ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []),
  ];
  return {
    configDirs: claudeConfigDirs(given ? [given] : shared),
    folder: session && getProjectPath(session.path, given),
    currentId: session?.sessionId ?? null,
    resumeId: wrapper.resumeId,
    pickedIds: wrapper.pickedIds,
    // The running time does not follow a clock that is set back or forward.
    startedAtMs: Math.min(
      wrapper.startedAtMs,
      Date.now() - process.uptime() * 1000
    ),
    attended: session?.mode === "local" || wrapper.launcherKind !== "sdk",
  };
}
