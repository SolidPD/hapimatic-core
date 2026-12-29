// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The places that the page's steps with files leave alone: where Hapimatic keeps its own
 * data, and the sign-ins (issue #8045). One table, and one question with two forms:
 *
 * - {@link closedAsWritten}, for the hub: by the text of the path, before the session is
 *   asked. A session may run on another machine, so it takes the home folder and the data
 *   folder from the session's record.
 * - {@link openForStep}, for whoever takes the step: on the disk, where a folder is known
 *   by its identity, whatever link or name led to it. It opens the folder that it judges
 *   and hands it on, so the step acts in that folder and in no other.
 *
 * What is a person's own, or what a session tells him to open, stays open below a place,
 * and a link is judged by where it leads. The places are looked up fresh each time.
 *
 * Node-only: import it as `@hapi/protocol/closedPlaces`, never from the package root.
 */
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import hostPaths, {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  posix,
  resolve,
  sep,
  win32,
} from "node:path";
import {
  REPAIRABLE_FILE_DIMS,
  USER_SCOPE_CONFIG_DIMS,
} from "./accountConfigDims";
import { CLOSED_PLACE_TEXTS, type ClosedPlaceTexts } from "./closedPlaceTexts";
import {
  openFolder,
  openFolderToWrite,
  openOwnFolder,
  type OwnFolder,
  withOrdinaryPath,
} from "./ownFolder";

/**
 * What a step does with the entry at a path. `remove` is also the start of a rename: it
 * looks at the entry itself, never at what a link there leads to.
 */
export type FileStep = "read" | "change" | "remove";

/** Where the places are looked for. */
export interface PlacesAt {
  /** The home folder of the user that the session runs as. */
  readonly home: string;
  /** The data folder of the session's own Hapimatic. */
  readonly dataDir: string;
  /** `XDG_CONFIG_HOME`, when it is set. */
  readonly configHome?: string;
}

/** A name below a place that stays open, for the steps that it names. */
interface OpenName {
  /** The names from the place down to it; `*` is any one name. */
  readonly names: readonly string[];
  /** For the entry of that name itself. */
  readonly itself: readonly FileStep[];
  readonly below: readonly FileStep[];
  /** In the data folder of the session's own Hapimatic alone. */
  readonly ownOnly?: true;
}

interface Entry {
  readonly closes: readonly FileStep[];
  readonly open: readonly OpenName[];
  readonly texts: ClosedPlaceTexts;
}

const ALL: readonly FileStep[] = ["read", "change", "remove"];

/** What lies below `names` is open; the name itself is not made, renamed or removed. */
function openBelow(...names: string[]): OpenName {
  return { names, itself: ["read"], below: ALL };
}

/** An account folder. Most of these names are links to the person's own `~/.claude`. */
const OPEN_IN_ACCOUNTS: readonly OpenName[] = [
  openBelow("account-configs", "*", "plans"),
  ...USER_SCOPE_CONFIG_DIMS.map((dim): OpenName => {
    const name = openBelow("account-configs", "*", dim);
    return REPAIRABLE_FILE_DIMS.includes(dim)
      ? { ...name, itself: ["read", "change"] }
      : name;
  }),
];

const DATA_FOLDER: Entry = {
  closes: ALL,
  open: [
    openBelow("pins"),
    { ...openBelow("support"), ownOnly: true },
    { names: ["docs"], itself: ["read"], below: ["read"] },
    openBelow("claude-toolkit"),
    ...OPEN_IN_ACCOUNTS,
  ],
  texts: CLOSED_PLACE_TEXTS.data,
};

const SIGN_INS: Entry = {
  closes: ALL,
  open: OPEN_IN_ACCOUNTS,
  texts: CLOSED_PLACE_TEXTS.signIns,
};

const NEIGHBOUR: Entry = {
  closes: ALL,
  open: [],
  texts: CLOSED_PLACE_TEXTS.data,
};

/** One of these in it makes a folder with such a name a data folder. */
const DATA_FILES = ["settings.json", "hapi.db", "daemon.state.json"];

interface Place {
  readonly entry: Entry;
  readonly path: string;
  /** The data folder of the session's own Hapimatic. */
  readonly own: boolean;
}

/** The places that have a fixed name, or that the session's record names. */
function namedPlaces(at: PlacesAt, paths: typeof posix): Place[] {
  const config = paths.join(at.home, ".config");
  const place = (entry: Entry, path: string, own = false): Place => ({
    entry,
    path,
    own,
  });
  return [
    place(DATA_FOLDER, at.dataDir, true),
    ...[config, ...(at.configHome ? [at.configHome] : [])].map(folder =>
      place(SIGN_INS, paths.join(folder, "hapimatic"))
    ),
    place(NEIGHBOUR, paths.join(config, "hapimatic-gateway")),
    place(NEIGHBOUR, paths.join(config, "hapimatic-backup")),
  ];
}

/**
 * For a look that failed. Without a free descriptor or memory this program could not look
 * at all: then nothing is known, so the error goes up and the step is not taken.
 */
function unlessNoRoom(error: unknown): void {
  const { code = "" } = error as NodeJS.ErrnoException;
  if (["EMFILE", "ENFILE", "ENOMEM"].includes(code)) throw error;
}

/** The data folders that this disk has in the home folder. */
function foundPlaces({ home, dataDir }: PlacesAt): Place[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch (error) {
    unlessNoRoom(error);
    // It may be entered but not listed: then one of them has a name to look at.
    names = [".hapi"];
  }
  const ownId = idAt(dataDir);
  const fold = foldFor(process.platform);
  return names
    .filter(
      name => fold(name) === ".hapi" || fold(name).startsWith(".hapimatic-")
    )
    .map(name => join(home, name))
    .filter(folder => DATA_FILES.some(file => isThere(join(folder, file))))
    .map(path => ({
      entry: DATA_FOLDER,
      path,
      own: ownId !== undefined && idAt(path) === ownId,
    }));
}

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Whether `step` may go on at `tail`, the names from a place down to the path. */
function isOpen(
  { entry, own }: Place,
  tail: readonly string[],
  step: FileStep,
  fold: (name: string) => string
): boolean {
  return entry.open.some(
    ({ names, itself, below, ownOnly }) =>
      (own || !ownOnly) &&
      tail.length >= names.length &&
      names.every((name, i) => name === "*" || fold(name) === fold(tail[i]!)) &&
      (tail.length === names.length ? itself : below).includes(step)
  );
}

/** On macOS and Windows a name is the same with other capitals. */
function foldFor(platform: string): (name: string) => string {
  return platform === "darwin" || platform === "win32"
    ? name => name.toLowerCase()
    : name => name;
}

/** `names` without `start` when they begin with it. */
function after(
  start: readonly string[],
  names: readonly string[]
): readonly string[] | undefined {
  return start.every((name, i) => names[i] === name)
    ? names.slice(start.length)
    : undefined;
}

/**
 * The question by the text of the path: whether `step` at `path`, written from the
 * session's folder `cwd`, meets a place. `holding`: also whether the path holds one, as
 * `remove` always asks. `platform` is that of the session's machine, and `onThisDisk`
 * says that its home folder is the one of this process: only then is this disk asked.
 */
export function closedAsWritten(
  asked: { cwd: string; path: string; step: FileStep; holding?: boolean },
  at: PlacesAt & { platform: string; onThisDisk: boolean }
): ClosedPlaceTexts | undefined {
  const { step, holding = step === "remove" } = asked;
  const paths = at.platform === "win32" ? win32 : posix;
  const fold = foldFor(at.platform);
  const namesOf = (path: string): string[] =>
    paths.resolve(path).split(paths.sep).filter(Boolean).map(fold);
  const target = namesOf(paths.resolve(asked.cwd, asked.path));
  const home = namesOf(at.home);
  const homeId = at.onThisDisk ? idAt(at.home) : undefined;
  const places = [
    ...namedPlaces(at, paths),
    ...(at.onThisDisk ? foundPlaces(at) : []),
  ];
  return places.find(place => {
    const names = namesOf(place.path);
    // The home folder, or one above it, never is a place.
    if (after(names, home)) return false;
    if (homeId !== undefined && idAt(place.path) === homeId) return false;
    const tail = after(names, target);
    if (tail) {
      return (
        place.entry.closes.includes(step) && !isOpen(place, tail, step, fold)
      );
    }
    return (
      holding &&
      after(target, names) !== undefined &&
      (at.onThisDisk ? isThere(place.path) : place.own)
    );
  })?.entry.texts;
}

/** What a file or folder is, as `stat` answers it: the same for each path to it. */
function idOf(info: BigIntStats): string {
  // `bigint`, because a number above 2^53 may be another folder's too.
  return `${info.dev}:${info.ino}`;
}

function idAt(path: string): string | undefined {
  try {
    return idOf(statSync(path, { bigint: true }));
  } catch {
    return undefined;
  }
}

/** The identity of a real folder at `path`: a link there is none. */
function folderIdAt(path: string): string | undefined {
  try {
    const info = lstatSync(path, { bigint: true });
    return info.isDirectory() ? idOf(info) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The path `levels` above `path`, for the disk to find. `join` would fold the dots away,
 * and with them where a link leads and where an opened folder is now.
 */
function up(path: string, levels: number): string {
  return path + `${sep}..`.repeat(levels);
}

/** A real folder with the folders above it. */
interface Ancestry {
  /** The names from the root down to it, as they are now. */
  readonly names: readonly string[];
  /** The identity of each folder: itself first, the root last. */
  readonly ids: readonly string[];
}

/** `inside` leads to the folder, and `path` is its real path. */
function ancestryOf(inside: string, path: string): Ancestry {
  // An opened folder tells its path itself, as it is by now.
  const names = (inside === path ? path : readlinkSync(inside))
    .split(sep)
    .filter(Boolean);
  const ids: string[] = [];
  for (let levels = 0; ; levels++) {
    const id = idOf(statSync(up(inside, levels), { bigint: true }));
    // Above the root is the root. A folder that is mounted into itself looks the same.
    if (levels > names.length && id === ids.at(-1)) return { names, ids };
    ids.push(id);
  }
}

/** The identities of the folder at `path` and of all above it; none when it is not there. */
function idsUpFrom(path: string): readonly string[] {
  try {
    const real = realpathSync(path);
    return ancestryOf(real, real).ids;
  } catch (error) {
    unlessNoRoom(error);
    return [];
  }
}

/**
 * The names that lead from the folder `levels` above `inside` down to it. Undefined when
 * a folder was moved while it was looked at, so that no name is sure.
 */
function namesDown(
  inside: string,
  { names, ids }: Ancestry,
  levels: number
): readonly string[] | undefined {
  const down = names.slice(Math.max(0, names.length - levels));
  const sure = down.every((name, i) => {
    const below = levels - i - 1;
    return folderIdAt(up(inside, below + 1) + sep + name) === ids[below];
  });
  return down.length === levels && sure ? down : undefined;
}

/**
 * The deepest folder on `path` that is there, and the names below it: of what is not, or
 * of a file. A file counts where it really is, like a folder.
 */
function deepestFolder(path: string): { folder: string; names: string[] } {
  const names: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      const real = realpathSync(at);
      return statSync(real).isDirectory()
        ? { folder: real, names }
        : { folder: dirname(real), names: [basename(real), ...names] };
    } catch (error) {
      unlessNoRoom(error);
      // Not there, or no way to it: the folder above says where it would be.
    }
    if (dirname(at) === at) return { folder: at, names };
    names.unshift(basename(at));
  }
}

/** What the link at `path` says; undefined when there is none. */
function linkAt(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Whether the disk passes the entry `name` of the folder `id` on its way to `path`: a name
 * of the path, or of what a link on the way says. Without it the path leads nowhere.
 */
function isOnTheWayTo(
  path: string,
  id: string | undefined,
  name: string,
  fold: (name: string) => string
): boolean {
  const namesIn = (text: string): string[] => text.split(sep).filter(Boolean);
  let { root: folder } = parse(resolve(path));
  let ahead = namesIn(resolve(path).slice(folder.length));
  // A link that leads to itself never ends; the disk gives up after 40 too.
  for (let links = 0; ahead.length > 0 && links <= 40; ) {
    const next = ahead.shift()!;
    if (fold(next) === fold(name) && idAt(folder) === id) return true;
    // `folder` holds no link, so its text can be taken for what is above.
    const entry = join(folder, next);
    const target = linkAt(entry);
    if (target === undefined) {
      folder = entry;
    } else {
      links++;
      if (isAbsolute(target)) folder = parse(target).root;
      ahead = [...namesIn(target.slice(parse(target).root.length)), ...ahead];
    }
  }
  return false;
}

/**
 * The question on the disk, about the entry that `names` lead to below `folder`, and
 * about `folder` itself without names. `holding` as in {@link closedAsWritten}.
 */
export function closedOnDisk(
  folder: Pick<OwnFolder, "inside" | "path">,
  names: readonly string[],
  step: FileStep,
  at: PlacesAt,
  holding = step === "remove"
): ClosedPlaceTexts | undefined {
  const { inside } = folder;
  const fold = foldFor(process.platform);
  const ancestry = ancestryOf(inside, folder.path);
  const only = names.length === 1 ? names[0] : undefined;
  const entryId =
    only === undefined ? undefined : folderIdAt(inside + sep + only);
  const targetId = names.length === 0 ? ancestry.ids[0] : entryId;
  const homeIds = idsUpFrom(at.home);

  return [...namedPlaces(at, hostPaths), ...foundPlaces(at)].find(place => {
    const start = deepestFolder(place.path);
    const id = idAt(start.folder);
    const isPlaceThere = start.names.length === 0;
    // The home folder, or one above it, never is a place.
    if (id === undefined || (isPlaceThere && homeIds.includes(id)))
      return false;

    const isClosed = (tail: readonly string[]): boolean =>
      place.entry.closes.includes(step) && !isOpen(place, tail, step, fold);
    if (isPlaceThere && id === entryId) return isClosed([]);
    const levels = ancestry.ids.indexOf(id);
    if (levels !== -1) {
      const down = namesDown(inside, ancestry, levels);
      // Nothing lies in a place that is not there, so there it needs no sure name.
      if (!down && isPlaceThere) return place.entry.closes.includes(step);
      const tail =
        down && after(start.names.map(fold), [...down, ...names].map(fold));
      if (tail) return isClosed(tail);
    }
    if (!holding || !isThere(place.path)) return false;
    return (
      (targetId !== undefined && idsUpFrom(place.path).includes(targetId)) ||
      (only !== undefined &&
        isOnTheWayTo(place.path, ancestry.ids[0], only, fold))
    );
  })?.entry.texts;
}

function realpathIfThere(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    unlessNoRoom(error);
    return undefined;
  }
}

/** Open the folder at `path`, whatever links lead to it, to judge it and to act in it. */
function openToJudge(path: string): OwnFolder {
  try {
    // By the path as asked: a real name can be no text at all, and would not be found
    // again. Elsewhere the ordinary path is all there is, so it has to be the real one.
    return process.platform === "linux"
      ? openOwnFolder(path, [])
      : openFolder(realpathSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    // It may be entered but not listed, and so not opened: a look, then the ordinary
    // path, as everywhere outside Linux.
    return openFolderToWrite(realpathSync(path), [], { sandboxOn: false });
  }
}

/**
 * The question on the disk about `path`, a whole path, and the folder to take the step in:
 * the real one that `name` lies in. Close it when done. A link at `path` itself is followed
 * first, except by `remove`. The name is not opened, so a link may stand there by the time
 * of the step: read and write it with `openOwnFileHandle`.
 *
 * Throws what the disk answers when there is no folder for the step.
 */
export function openForStep(
  path: string,
  step: FileStep,
  at: PlacesAt
): { closed: ClosedPlaceTexts } | { folder: OwnFolder; name: string } {
  const target =
    step !== "remove" && linkAt(path) !== undefined
      ? (realpathIfThere(path) ?? path)
      : path;
  const name = basename(target);
  let folder: OwnFolder;
  try {
    folder = openToJudge(dirname(target));
  } catch (error) {
    const { folder: deepest, names } = deepestFolder(target);
    const above = { inside: deepest, path: deepest };
    const closed = closedOnDisk(above, names, step, at);
    if (closed) return { closed };
    // The same failure, told with the path that was asked for.
    lstatSync(path);
    throw error;
  }
  try {
    const closed = closedOnDisk(folder, name ? [name] : [], step, at);
    if (!closed) return { folder, name };
    folder.close();
    return { closed };
  } catch (error) {
    folder.close();
    lstatSync(path);
    throw withOrdinaryPath(folder, error);
  }
}

/**
 * The question for the diff of the file or folder at `path`, which git is asked for by its
 * path: a look before the step, that opens nothing. A diff tells what a folder holds, so
 * one that holds a place is closed too. The file, and the folders above it, may be gone.
 */
export function closedToDiff(
  path: string,
  at: PlacesAt
): ClosedPlaceTexts | undefined {
  const { folder, names } = deepestFolder(realpathIfThere(path) ?? path);
  const place = { inside: folder, path: folder };
  return closedOnDisk(place, names, "read", at, true);
}
