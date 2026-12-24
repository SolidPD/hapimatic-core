// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  inOwnFolder,
  NotOwnPlaceError,
  openOwnFile,
  type OwnFolder,
} from "@hapi/protocol/ownFolder";
import { readSettingsOrThrow, writeSettings, type Settings } from "./settings";

export type GetOrCreateResult<T> = {
  value: T;
  created: boolean;
};

export type SettingsValueReadResult<T> = {
  value: T;
  writeBack?: boolean;
};

export async function getOrCreateSettingsValue<T>(options: {
  settingsFile: string;
  readValue: (settings: Settings) => SettingsValueReadResult<T> | null;
  writeValue: (settings: Settings, value: T) => void;
  generate: () => T;
}): Promise<GetOrCreateResult<T>> {
  const settings = await readSettingsOrThrow(options.settingsFile);
  const existing = options.readValue(settings);
  if (existing) {
    if (existing.writeBack) {
      await writeSettings(options.settingsFile, settings);
    }
    return { value: existing.value, created: false };
  }

  const generated = options.generate();
  options.writeValue(settings, generated);
  await writeSettings(options.settingsFile, settings);
  return { value: generated, created: true };
}

/**
 * A value of this instance kept in a file of its own: read when the file is there, made
 * and stored once when it is not. The file is only ever touched as it was opened, never
 * by its path (#7627): what a link leads to keeps its mode and content.
 *
 * A file its owner linked is read. A link that leads to nothing usable, and anything else
 * that is no plain file, is left alone with one line, and the value is a fresh one for
 * this run, so the server starts.
 */
export async function getOrCreateJsonFile<T>(options: {
  filePath: string;
  readValue: (raw: string) => T;
  writeValue: (value: T) => string;
  generate: () => T;
  fileMode?: number;
  dirMode?: number;
}): Promise<GetOrCreateResult<T>> {
  const dir = dirname(options.filePath);
  const name = basename(options.filePath);
  const fileMode = options.fileMode ?? 0o600;

  const existing = (): GetOrCreateResult<T> | null => {
    let raw: string;
    try {
      raw = inOwnFolder(dir, [], folder =>
        readValueFile(folder, name, fileMode)
      );
    } catch (error) {
      if (codeOf(error) === "ENOENT") return null;
      const there =
        error instanceof NotOwnPlaceError && error.place === join(dir, name);
      if (!there) throw error;
      const linked = readLinked(options.filePath, options.readValue);
      if (linked) return { value: linked.value, created: false };
      console.warn(
        `[Config] ${options.filePath} is a link that leads to nothing usable, or not a plain file; left alone. A new value is used until the next start.`
      );
      return { value: options.generate(), created: false };
    }
    return { value: options.readValue(raw), created: false };
  };

  const found = existing();
  if (found) return found;

  const generated = options.generate();
  try {
    inOwnFolder(
      dir,
      [],
      folder =>
        makeValueFile(folder, name, fileMode, options.writeValue(generated)),
      options.dirMode ?? 0o700
    );
  } catch (error) {
    // Another process made it meanwhile.
    const other = codeOf(error) === "EEXIST" ? existing() : null;
    if (other) return other;
    throw error;
  }
  return { value: generated, created: true };
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function setMode(fd: number, mode: number, place: string): void {
  try {
    fchmodSync(fd, mode);
  } catch (error) {
    console.warn(`[Config] Failed to chmod ${place}:`, error);
  }
}

function readValueFile(folder: OwnFolder, name: string, mode: number): string {
  let fd: number;
  try {
    fd = openOwnFile(folder, name, constants.O_RDONLY);
  } catch (error) {
    if (codeOf(error) !== "EACCES") throw error;
    makeReadable(folder, name, mode);
    fd = openOwnFile(folder, name, constants.O_RDONLY);
  }
  try {
    setMode(fd, mode, join(folder.path, name));
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Linux opens a file with this flag without the right to read it; node does not name it. */
const O_PATH = 0o10000000;

/** Give the owner of the plain file `name` its mode back, and follow no link. */
function makeReadable(folder: OwnFolder, name: string, mode: number): void {
  if (process.platform !== "linux") {
    chmodSync(folder.at(name), mode);
    return;
  }
  const fd = openOwnFile(folder, name, O_PATH);
  try {
    chmodSync(`/proc/self/fd/${fd}`, mode);
  } finally {
    closeSync(fd);
  }
}

function makeValueFile(
  folder: OwnFolder,
  name: string,
  mode: number,
  text: string
): void {
  const { O_WRONLY, O_CREAT, O_EXCL } = constants;
  const fd = openOwnFile(folder, name, O_WRONLY | O_CREAT | O_EXCL, mode);
  try {
    setMode(fd, mode, join(folder.path, name));
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** The value in the file a link at `path` leads to, which is never changed. Null: none. */
function readLinked<T>(
  path: string,
  readValue: (raw: string) => T
): { value: T } | null {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    // A pipe there does not hold the start. Windows has no such flag.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return null;
    return { value: readValue(readFileSync(fd, "utf8")) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
