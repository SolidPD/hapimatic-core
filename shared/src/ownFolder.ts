// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one check for what a program writes and removes in Hapimatic's own folder
 * (issue #7606): open the folder, then each name below it without following a link,
 * and act only through what was opened. What is not a real folder, or not a plain
 * file, is left alone and named in a {@link NotOwnPlaceError}.
 *
 * An opened folder keeps leading to the folder that was checked, whatever stands at
 * its old path a moment later. Neither Bun nor node offers `openat` or `unlinkat`, but
 * on Linux the path `/proc/self/fd/<fd>/<name>` acts in the opened folder. Elsewhere
 * there is no such path, and no sandbox either: there the check is a look before the
 * act, by ordinary paths.
 *
 * Node-only: import it as `@hapi/protocol/ownFolder`, never from the package root, so
 * the web bundle never pulls in `node:fs`. It knows no configuration and writes no log
 * line, because a logger uses it: whether the sandbox is on is the caller's to say.
 *
 * Nothing here rests on a step following another at once: another process can act between
 * any two calls, and each act goes through what was opened.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { type FileHandle, open as openHandle } from "node:fs/promises";
import { join, sep } from "node:path";

/** Something else stands where Hapimatic's own folder or file belongs. */
export class NotOwnPlaceError extends Error {
  constructor(
    /** Its ordinary path. Never what it holds, or where a link leads. */
    readonly place: string,
    why: string,
    /** A `name` that cannot name an entry leaves nothing to move away at `place`. */
    readonly kind: "place" | "name" = "place"
  ) {
    // A session may have chosen a name in it, and this goes into logs: one line, whatever it is.
    const named = place.replace(/\p{Cc}/gu, "?");
    super(`${named} is not Hapimatic's own (${why}); left alone`);
    this.name = "NotOwnPlaceError";
  }
}

/** A folder that was opened, and so checked. Close it when done. */
export interface OwnFolder {
  /** Its ordinary path: for messages, and for what is handed on. */
  readonly path: string;
  /** The path to list: it leads to the opened folder. */
  readonly inside: string;
  /** What was opened. */
  readonly info: Stats;
  /** The path that acts on the entry `name` of the opened folder. */
  at(name: string): string;
  close(): void;
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function folderOf(
  path: string,
  inside: string,
  info: Stats,
  close: () => void
): OwnFolder {
  return {
    path,
    inside,
    info,
    close,
    at: name => {
      if (
        ["", ".", ".."].includes(name) ||
        ["/", sep, "\0"].some(part => name.includes(part))
      ) {
        throw new NotOwnPlaceError(
          path,
          "an entry of it has no plain name",
          "name"
        );
      }
      return join(inside, name);
    },
  };
}

/**
 * The ordinary path of the folder `name` in `folder`, for a walk that goes down level by
 * level. A template, not `join`: the runtimes then keep the path above and the name, and
 * put the whole text together only when it is read. With `join`, a walk that is thousands
 * of folders deep holds as many whole paths.
 */
function pathBelow(folder: OwnFolder, name: string | Buffer): string {
  return `${folder.path}${sep}${name.toString()}`;
}

/**
 * The error of a failed act in `folder` with ordinary paths in its text: the path that
 * leads to an opened folder says nothing to the person who reads it. An error that names
 * no path through `folder` is returned as it is: it was told before, or has no such path.
 */
export function withOrdinaryPath(folder: OwnFolder, error: unknown): unknown {
  const { inside, path } = folder;
  if (!(error instanceof Error) || inside === path) return error;
  const failure = error as NodeJS.ErrnoException & { dest?: string };
  if (!failure.path?.startsWith(inside)) return failure;
  // One of the two, and by a function: a session chose the names in `path`, so they may
  // look like `inside`, or like the marks of a replacement text.
  const told = (text: string): string =>
    text.includes(`${inside}/`)
      ? text.replaceAll(`${inside}/`, () => `${path}/`)
      : text.replaceAll(`'${inside}'`, () => `'${path}'`);
  // Read first: a runtime may put the stack together, message and all, when it is read.
  const { stack } = failure;
  failure.message = told(failure.message);
  if (stack) failure.stack = told(stack);
  failure.path = told(failure.path);
  if (typeof failure.dest === "string") failure.dest = told(failure.dest);
  return failure;
}

function notFolder(place: string): NotOwnPlaceError {
  return new NotOwnPlaceError(place, "a link, or not a folder");
}

/** Open the folder at `path`, named `place` in a refusal; `follow` lets it be a link. */
function open(
  path: string | Buffer,
  place: string,
  follow: boolean
): OwnFolder {
  if (process.platform !== "linux") {
    const info = follow ? statSync(path) : lstatSync(path);
    if (!info.isDirectory()) throw notFolder(place);
    return folderOf(place, place, info, () => undefined);
  }
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = constants;
  let fd: number;
  try {
    fd = openSync(path, O_RDONLY | O_DIRECTORY | (follow ? 0 : O_NOFOLLOW));
  } catch (error) {
    if (codeOf(error) === "ELOOP" || codeOf(error) === "ENOTDIR") {
      throw notFolder(place);
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    const inside = `/proc/self/fd/${fd}`;
    const there = statSync(inside, { throwIfNoEntry: false });
    if (there?.dev !== info.dev || there.ino !== info.ino) {
      throw new NotOwnPlaceError(place, "no path to an opened folder");
    }
    let closed = false;
    return folderOf(place, inside, info, () => {
      // Its number may be another file's by the time a second call comes.
      if (!closed) closeSync(fd);
      closed = true;
    });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Open the real folder at `path`; a link there is refused. A missing one is `ENOENT`. */
export function openFolder(path: string): OwnFolder {
  return open(path, path, false);
}

/**
 * Open the folder `names` leads to below Hapimatic's own folder `home`, each name
 * through the one before. A link its owner made at `home` itself is followed; one below
 * it is refused. `make` makes what is missing, for the owner alone; a number is the mode
 * to make it with, for a folder that others may read today.
 *
 * For a removal, and wherever fixed file names lie in the folder.
 */
export function openOwnFolder(
  home: string,
  names: readonly string[],
  make: boolean | number = false
): OwnFolder {
  const mode = make === true ? 0o700 : make;
  let folder: OwnFolder;
  try {
    folder = open(home, home, true);
  } catch (error) {
    if (mode === false || codeOf(error) !== "ENOENT") throw error;
    mkdirSync(home, { recursive: true, mode });
    folder = open(home, home, true);
  }
  for (const name of names) {
    const above = folder;
    try {
      const path = above.at(name);
      const place = join(above.path, name);
      try {
        folder = open(path, place, false);
      } catch (error) {
        if (mode === false || codeOf(error) !== "ENOENT") throw error;
        makeFolder(path, mode);
        folder = open(path, place, false);
      }
    } catch (error) {
      throw withOrdinaryPath(above, error);
    } finally {
      above.close();
    }
  }
  return folder;
}

function makeFolder(path: string, mode: number): void {
  try {
    mkdirSync(path, { mode });
  } catch (error) {
    // Another process made it meanwhile.
    if (codeOf(error) !== "EEXIST") throw error;
  }
}

/**
 * Open a folder as `openOwnFolder` does, run `act` in it, and close it when `act`, or the
 * promise it returns, is done. An error of `act` names ordinary paths.
 */
export function inOwnFolder<T>(
  home: string,
  names: readonly string[],
  act: (folder: OwnFolder) => T,
  make: boolean | number = false
): T {
  const folder = openOwnFolder(home, names, make);
  const failed = (error: unknown): never => {
    folder.close();
    throw withOrdinaryPath(folder, error);
  };
  let result: T;
  try {
    result = act(folder);
  } catch (error) {
    return failed(error);
  }
  if (result instanceof Promise) {
    return result.then(value => {
      folder.close();
      return value as unknown;
    }, failed) as T;
  }
  folder.close();
  return result;
}

/**
 * Which places a caller names that comes back again and again: each once, until a round
 * no longer meets it.
 */
export class ToldPlaces {
  private lastRound = new Set<string>();
  private thisRound = new Set<string>();

  nextRound(): void {
    this.lastRound = this.thisRound;
    this.thisRound = new Set();
  }

  /** Note that `place` was met. True when it was not in this round or the last. */
  isNew(place: string): boolean {
    const known = this.lastRound.has(place) || this.thisRound.has(place);
    this.thisRound.add(place);
    return !known;
  }
}

/**
 * The folder of a file with a name of its own (a log file, an unpacked build). While the
 * sandbox is on this is `openOwnFolder`. While it is off, a folder its owner linked keeps
 * working, so nothing is checked and every path is the ordinary one.
 */
export function openFolderToWrite(
  home: string,
  names: readonly string[],
  options: { sandboxOn: boolean; make?: boolean }
): OwnFolder {
  if (options.sandboxOn) return openOwnFolder(home, names, options.make);
  const path = join(home, ...names);
  try {
    if (options.make) mkdirSync(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    // A link that leads nowhere, or a file: no folder can be made there. The runtimes
    // answer with different codes.
    const there = lstatSync(path, { throwIfNoEntry: false });
    if (there !== undefined && !there.isDirectory()) throw notFolder(path);
    throw error;
  }
  return folderOf(path, path, statSync(path), () => undefined);
}

/** Opens no link, and does not wait at a pipe. Windows has neither flag. */
const FILE_GUARD = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function notPlainFile(place: string): NotOwnPlaceError {
  return new NotOwnPlaceError(place, "a link, or not a plain file");
}

/** What a failed open of `place`, an entry of `folder`, throws. */
function openError(error: unknown, folder: OwnFolder, place: string): unknown {
  return ["ELOOP", "ENXIO", "EISDIR"].includes(codeOf(error) ?? "")
    ? notPlainFile(place)
    : withOrdinaryPath(folder, error);
}

/**
 * Open the plain file `name` of `folder` and return its descriptor. A link, a folder and
 * a pipe are refused, and a pipe never stops the caller. A second name of a plain file
 * (a hard link) is not refused: a session cannot make one to a file outside the folder,
 * and backups make them.
 */
export function openOwnFile(
  folder: OwnFolder,
  name: string,
  flags: number,
  mode = 0o600
): number {
  const path = folder.at(name);
  const place = join(folder.path, name);
  let fd: number;
  try {
    fd = openSync(path, flags | FILE_GUARD, mode);
  } catch (error) {
    throw openError(error, folder, place);
  }
  try {
    if (!fstatSync(fd).isFile()) throw notPlainFile(place);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** `openOwnFile` for a caller that works with an async handle. Keep `folder` open meanwhile. */
export async function openOwnFileHandle(
  folder: OwnFolder,
  name: string,
  flags: number,
  mode = 0o600
): Promise<FileHandle> {
  const path = folder.at(name);
  const place = join(folder.path, name);
  let handle: FileHandle;
  try {
    handle = await openHandle(path, flags | FILE_GUARD, mode);
  } catch (error) {
    throw openError(error, folder, place);
  }
  try {
    if (!(await handle.stat()).isFile()) throw notPlainFile(place);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** The text of the plain file `name` of `folder`. */
export function readOwnFile(folder: OwnFolder, name: string): string {
  const fd = openOwnFile(folder, name, constants.O_RDONLY);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Write `text` as the whole of the file `name` of `folder`, for the owner alone. */
export function writeOwnFile(
  folder: OwnFolder,
  name: string,
  text: string
): void {
  const { O_WRONLY, O_CREAT, O_TRUNC } = constants;
  const fd = openOwnFile(folder, name, O_WRONLY | O_CREAT | O_TRUNC);
  try {
    try {
      // The mode given to `open` counts only for a new file.
      fchmodSync(fd, 0o600);
    } catch {
      // A file system without modes; the text still has to be written.
    }
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Put `text` in the place of the file `name` of `folder`, in one step: a new file with a
 * name nobody can know, then a rename. What stood at `name` is replaced and never
 * followed; a folder there is left, and throws.
 */
export function replaceOwnFile(
  folder: OwnFolder,
  name: string,
  text: string | Uint8Array,
  options: { mode?: number } = {}
): void {
  const path = folder.at(name);
  const temp = `.${name}.tmp-${randomBytes(4).toString("hex")}`;
  const { O_WRONLY, O_CREAT, O_EXCL } = constants;
  const flags = O_WRONLY | O_CREAT | O_EXCL;
  const fd = openOwnFile(folder, temp, flags, options.mode ?? 0o666);
  try {
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(folder.at(temp), path);
  } catch (error) {
    try {
      unlinkSync(folder.at(temp));
    } catch {
      // The first error is the one to tell.
    }
    throw withOrdinaryPath(folder, error);
  }
}

/** After so many entries of a removal in turns, the rest of the process gets its turn. */
const ENTRIES_A_TURN = 100;
/** So often, at most, a folder that another process still fills is emptied. */
const TRIES = 20;
/** What comes into a folder after its listing goes only so long after the first step, in ms. */
const YOUNG_FOR = 10_000;

/** A clock that only goes on, whatever the time of day is set to. */
const runningTime = (): number => performance.now();

/** One walk down through folders. */
interface Walk {
  entries: number;
  /** The folders it has open. Each level closes its own, unless the walk ends elsewhere. */
  readonly opened: Set<OwnFolder>;
}

/**
 * Close what a walk that has ended still holds open. A turn comes back to the deepest
 * folder through every level above it. When the stack ends on that way, the levels below
 * are never entered again, and so never close their folders themselves (#7627).
 */
function closeLeft({ opened }: Walk): void {
  for (const folder of opened) folder.close();
}

/** Take the steps of a walk, and let the rest of the process go on between them. */
async function inTurns(
  walk: Walk,
  steps: Generator<undefined, void>
): Promise<void> {
  try {
    for (const _turn of steps) {
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    closeLeft(walk);
  }
}

/** One removal, with all the folders below its entry. */
interface Removal extends Walk {
  /** How many entries it has taken away. */
  gone: number;
  /** Whether it no longer takes what came into a folder after its listing. */
  old(): boolean;
  /** Its first error, which is the one it throws in the end. */
  first?: unknown;
}

function newRemoval(clock: () => number): Removal {
  const start = clock();
  const old = (): boolean => clock() - start >= YOUNG_FOR;
  return { entries: 0, gone: 0, opened: new Set(), old };
}

/**
 * Remove the entry `name` of `folder`: a real folder with all it holds, anything else by
 * its name, so a link goes and what it leads to stays. A missing entry is fine. Throws
 * the first error when something stays, once all that can and may go is gone.
 *
 * What a folder holds when it is listed goes, however long that takes, and so on in the
 * folders found there. What another process puts into a folder after its listing goes,
 * with all below it, only in the first ten seconds of the whole removal, because such a
 * process would hold the caller for as long as it goes on.
 *
 * It empties folders itself because the runtime's own removal of a tree makes no promise
 * here: node's follows a folder that is exchanged for a link meanwhile.
 */
export function removeOwnEntry(
  folder: OwnFolder,
  name: string,
  clock: () => number = runningTime
): void {
  const run = newRemoval(clock);
  try {
    const steps = removal(folder, name, run, false);
    while (!steps.next().done) continue;
  } finally {
    closeLeft(run);
  }
}

/** The errors of removals that had taken something away before they ended. */
const inPart = new WeakSet<Error>();

/** Whether `error` ended a removal in turns that has taken a part of its folder away. */
export function isRemovedInPart(error: unknown): boolean {
  return error instanceof Error && inPart.has(error);
}

/** `removeOwnEntry` for a daemon that has other work: a session chooses how many files lie there. */
export async function removeOwnEntryInTurns(
  folder: OwnFolder,
  name: string,
  clock: () => number = runningTime
): Promise<void> {
  const run = newRemoval(clock);
  try {
    await inTurns(run, removal(folder, name, run, false));
  } catch (error) {
    if (run.gone > 0 && error instanceof Error) inPart.add(error);
    throw error;
  }
}

/**
 * The steps of a removal; it yields where a caller may let others go on. `late`: the
 * entry, or a folder it lies in, came after the listing of the folder above it.
 */
function* removal(
  folder: OwnFolder,
  name: string | Buffer,
  run: Removal,
  late: boolean
): Generator<undefined, void> {
  // A name is bytes: one that is no UTF-8 text would not be found again as a string.
  const path =
    typeof name === "string"
      ? folder.at(name)
      : Buffer.concat([Buffer.from(`${folder.inside}${sep}`), name]);
  if (++run.entries % ENTRIES_A_TURN === 0) yield;
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined) return;
    if (!info.isDirectory()) {
      unlinkSync(path);
      run.gone++;
      return;
    }
    const below = open(path, pathBelow(folder, name), false);
    try {
      run.opened.add(below);
      yield* emptyAndRemove(below, path, run, late);
    } finally {
      below.close();
      run.opened.delete(below);
    }
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    // Told once; every level above passes it on as it is. No other error is told or kept,
    // because each would be a text as long as the whole path.
    throw (run.first ??= withOrdinaryPath(folder, error));
  }
}

function* emptyAndRemove(
  below: OwnFolder,
  path: string | Buffer,
  run: Removal,
  late: boolean
): Generator<undefined, void> {
  for (let tries = 1; ; tries++) {
    // A second look finds only names that came after the first; all below them is late too.
    const lateHere = late || tries > 1;
    let failure: unknown;
    for (const entry of readdirSync(below.inside, { encoding: "buffer" })) {
      if (lateHere && run.old()) break;
      try {
        yield* removal(below, entry, run, lateHere);
      } catch (error) {
        failure = error;
      }
    }
    if (failure !== undefined) throw failure;
    try {
      rmdirSync(path);
      run.gone++;
      return;
    } catch (error) {
      if (codeOf(error) !== "ENOTEMPTY" || tries === TRIES || run.old()) {
        throw error;
      }
    }
  }
}

/**
 * Remove the folders below `folder` that hold nothing, each through the one it lies in.
 * Whatever is no folder stays, a link included, and with it every folder above it. In
 * turns, as a session chooses how many lie there. A folder that cannot be listed throws:
 * it is never taken for an empty one.
 */
export async function removeEmptyFoldersInTurns(
  folder: OwnFolder
): Promise<void> {
  const walk: Walk = { entries: 0, opened: new Set() };
  await inTurns(walk, emptyFolders(folder, walk));
}

function* emptyFolders(
  folder: OwnFolder,
  walk: Walk
): Generator<undefined, void> {
  for (const name of readdirSync(folder.inside, { encoding: "buffer" })) {
    if (++walk.entries % ENTRIES_A_TURN === 0) yield;
    const path = Buffer.concat([Buffer.from(`${folder.inside}${sep}`), name]);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    const below = open(path, pathBelow(folder, name), false);
    try {
      walk.opened.add(below);
      yield* emptyFolders(below, walk);
    } finally {
      below.close();
      walk.opened.delete(below);
    }
    try {
      rmdirSync(path);
    } catch {
      // It holds something.
    }
  }
}
