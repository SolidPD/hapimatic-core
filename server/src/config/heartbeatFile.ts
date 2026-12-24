// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The heartbeat's instructions file and the one place it may lie (#7000).
 *
 * The path is a setting, so it is settled at every use, never trusted because it
 * is stored: who reads, writes, runs or takes over the file goes through here.
 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import type { HeartbeatConfig } from "../heartbeat/types";
import { expandTilde } from "../utils/expandTilde";

/** What the owner reads, in the page, in the history and in the hub's log. */
export const HEARTBEAT_FILE_SENTENCE =
  "The heartbeat's instructions file has to be a Markdown file directly in the hub's data folder or in the heartbeat's session folder; the file that is set is not, so it is not used.";

/** The code of the refusal of a stored path; the pages show its sentence. */
export const HEARTBEAT_FILE_CODE = "heartbeat_file_refused";

export class HeartbeatFileRefused extends Error {
  constructor() {
    super(HEARTBEAT_FILE_SENTENCE);
    this.name = "HeartbeatFileRefused";
  }
}

type FileSettings = Pick<
  HeartbeatConfig,
  "instructionsFile" | "sessionDirectory"
>;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** No way in for the hub: the file may well be in its place. */
function isShut(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * The real path of `path`, or null when there is none to be had. A path with no
 * way in keeps its written name, so that opening it gives the real error.
 */
async function realOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    return isShut(error) ? resolve(path) : null;
  }
}

/** The session folder as the spawner reads it: "~" is the home folder. */
async function sessionFolder(path: string): Promise<string | null> {
  const full = expandTilde(path);
  return isAbsolute(full) ? realOrNull(full) : null;
}

/** Where `path` really leads; a file that is not there yet leads into its folder. */
async function whereItLeads(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error) && !isShut(error)) return null;
  }
  // Nothing there, or a link to nothing: only the first may be made.
  const isLink = await lstat(path).then(
    () => true,
    () => false
  );
  const folder = isLink ? null : await realOrNull(dirname(path));
  return folder && join(folder, basename(path));
}

/**
 * The real path of the instructions file, or {@link HeartbeatFileRefused}: a
 * Markdown file directly in the data folder or directly in the session folder,
 * after every link and ".." is resolved. "Anywhere inside" would be too much:
 * the data folder holds the hub's own settings, and the session folder is the
 * home folder by default. A session folder that is not on this machine (the
 * session may run on another one) is left out, and refuses nothing.
 */
export async function settleHeartbeatFile(
  dataDir: string,
  settings: FileSettings
): Promise<string> {
  const file = await whereItLeads(resolve(settings.instructionsFile));
  if (!file || extname(file).toLowerCase() !== ".md") {
    throw new HeartbeatFileRefused();
  }
  const places = await Promise.all([
    realOrNull(resolve(dataDir)),
    sessionFolder(settings.sessionDirectory),
  ]);
  if (!places.includes(dirname(file))) throw new HeartbeatFileRefused();
  const entry = await lstat(file).catch(() => null);
  if (entry && !entry.isFile()) throw new HeartbeatFileRefused();
  return file;
}

/** Open the settled path; a link put there meanwhile is not followed. */
async function openSettled(
  dataDir: string,
  settings: FileSettings,
  flags: number
) {
  const file = await settleHeartbeatFile(dataDir, settings);
  try {
    return await open(file, flags | constants.O_NOFOLLOW, 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new HeartbeatFileRefused();
    }
    throw error;
  }
}

/** The instructions, or null when there is no file yet. */
export async function readHeartbeatFile(
  dataDir: string,
  settings: FileSettings
): Promise<string | null> {
  try {
    const file = await openSettled(dataDir, settings, constants.O_RDONLY);
    try {
      return await file.readFile("utf-8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function writeHeartbeatFile(
  dataDir: string,
  settings: FileSettings,
  content: string
): Promise<void> {
  const { O_WRONLY, O_CREAT, O_TRUNC } = constants;
  const file = await openSettled(
    dataDir,
    settings,
    O_WRONLY | O_CREAT | O_TRUNC
  );
  try {
    await file.writeFile(content, "utf-8");
  } finally {
    await file.close();
  }
}
