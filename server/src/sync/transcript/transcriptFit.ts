// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A session takes only helper messages that fit it (#7854): the hub's half.
 *
 * A session's program holds each message against its own facts. The hub asks once
 * more where a turn comes in, because a session of an older version sends on what
 * it was given. It reads names, links and the kind of a file, and opens nothing that
 * a turn names.
 */
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CLAUDE_SESSION_ID_PATTERN } from "@hapi/protocol";
import { claudeConfigDirs } from "@hapi/protocol/claudeConfigDirs";

import { resolveDataPaths } from "../../configuration";
import { recordedAccountBases } from "../../utils/daemonControlClient";

/** Where Claude's sessions of this node keep their transcripts. */
export interface TranscriptFolders {
  /** Config folders, each with a `projects` folder. */
  configDirs: readonly string[];
  /** Folders that hold one config folder for each account. */
  accountBases: readonly string[];
}

/** The indexer's folders, a test instance's own, the settings' and the daemon's. */
export function hubTranscriptFolders(): TranscriptFolders {
  const { dataDir } = resolveDataPaths();
  const ambient = process.env.CLAUDE_CONFIG_DIR?.trim();
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return {
    configDirs: claudeConfigDirs([
      join(homedir(), ".claude"),
      ...(ambient ? [ambient] : []),
      join(resolve(dataDir), "claude-config"),
    ]),
    accountBases: [
      join(xdg, "hapimatic", "account-configs"),
      join(resolve(dataDir), "account-configs"),
      ...recordedAccountBases(),
    ],
  };
}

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

function leadsTo(path: string, folder: string): boolean {
  try {
    return whereItLeads(folder) === path;
  } catch {
    return false;
  }
}

/**
 * Why the transcript is not one of this node's sessions', or null. Its folder is
 * taken as written, wherever it leads: a linked project folder is the owner's. The
 * transcript itself is looked at without following it.
 */
function transcriptMisfit(
  path: string,
  id: string,
  folders: TranscriptFolders
): string | null {
  const name = `${id}.jsonl`;
  if (!isAbsolute(path) || resolve(path) !== path || basename(path) !== name) {
    return "its transcript is not the one of its id";
  }
  try {
    const written = dirname(dirname(path)); // <projects>/<one folder>/<file>
    const projects = whereItLeads(written);
    const known =
      folders.configDirs.some(dir =>
        leadsTo(projects, join(dir, "projects"))
      ) ||
      (basename(written) === "projects" &&
        folders.accountBases.some(base =>
          leadsTo(whereItLeads(dirname(dirname(written))), base)
        ));
    if (!known) {
      return "its transcript is not in a folder of this node's sessions";
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return !stat || stat.isFile() ? null : "its transcript is no plain file";
  } catch {
    return "its transcript cannot be looked at";
  }
}

/**
 * The turn's id and transcript as far as they fit, and why not when one does not,
 * in words that hold nothing of the message. The rest of the turn is untouched.
 */
export function fitTurnTranscript(
  turn: { ccSessionId?: string; transcriptPath?: string },
  folders: TranscriptFolders = hubTranscriptFolders()
): { ccSessionId?: string; transcriptPath?: string; misfit?: string } {
  const { ccSessionId, transcriptPath } = turn;
  if (ccSessionId === undefined && transcriptPath === undefined) return {};
  if (!ccSessionId || !CLAUDE_SESSION_ID_PATTERN.test(ccSessionId)) {
    return { misfit: "its id is not a session id" };
  }
  if (transcriptPath === undefined) return { ccSessionId };
  const misfit = transcriptMisfit(transcriptPath, ccSessionId, folders);
  return misfit ? { ccSessionId, misfit } : { ccSessionId, transcriptPath };
}
