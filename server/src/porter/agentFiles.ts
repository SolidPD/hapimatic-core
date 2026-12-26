// SPDX-License-Identifier: AGPL-3.0-only
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";

/**
 * The agent files the Configuration page names (#7597): what Claude Code loads
 * from `agents/`. It reads all subfolders
 * (https://code.claude.com/docs/en/sub-agents), linked and hidden ones too, and
 * hidden files. The preview opens fewer: see {@link isRefusedAgentName}.
 */

/** The file types that count directly in `agents/`, and that a preview shows. */
export const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".mdc",
]);

/**
 * How far the list goes below `agents/`. The limits are for a link to a wrong or
 * slow place, such as a whole project or a network share: the list then ends early
 * and says so.
 */
export const AGENT_LIMITS = {
  /** Folders one below the other. A preview deeper than this is refused too. */
  depth: 8,
  /** Folders and entries below `agents/`; what lies directly in it is free. */
  folders: 500,
  /** Counted after each folder, so the last one read may pass it. */
  entries: 5000,
  /** For the whole list, `agents/` itself included. */
  ms: 2000,
};

/** In subfolders, and for hidden files, Claude Code loads `.md` alone. */
function isAgentFile(name: string, isTop: boolean): boolean {
  return isTop && !name.startsWith(".")
    ? MARKDOWN_EXTENSIONS.has(extname(name).toLowerCase())
    : name.endsWith(".md");
}

/** A folder, or a link to anything, that the walk still has to visit. */
interface Place {
  /** Below `agents/`, as the page names it. */
  path: string;
  /** The real path of a folder; for a link, where the link itself stands. */
  at: string;
  /** Folders below `agents/`, this one included. */
  depth: number;
  isLink: boolean;
  /** Named like an agent file, so a link here to a file is one. */
  isAgentName: boolean;
}

interface Walk {
  names: string[];
  /** Something was left out: a limit, or a folder that cannot be read. */
  cut: boolean;
  /** The time is up: after the disk call it waits for, the walk ends. */
  stop: boolean;
}

/** The disk calls that a test replaces. */
interface Disk {
  readdir: typeof readdir;
  stat: typeof stat;
}

export const isNothingThere = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR", "ELOOP"].includes(
    (err as NodeJS.ErrnoException).code ?? ""
  );

const isInside = (path: string, folder: string): boolean => {
  const rel = relative(folder, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/**
 * When a place is visited. The time or a limit can end the walk anywhere, so real
 * folders, whose files the preview opens, come first: no dead link hides a real
 * file, and a file that also lies behind a link keeps the name it opens by. Then
 * links named like an agent file, then other links, then what is hidden, but no
 * `.git`: it holds no agent and would use up the limits.
 */
function ownRank(name: string, isLink: boolean, isAgentName: boolean): number {
  if (name.startsWith(".")) return 3;
  if (!isLink) return 0;
  return isAgentName ? 1 : 2;
}

/**
 * Fills `walk`. One disk call at a time, so a network folder that is gone holds one
 * of the process's few file workers and not all of them.
 */
async function walkAgentFolders(
  walk: Walk,
  dir: string,
  home: string,
  limits: typeof AGENT_LIMITS,
  disk: Disk
): Promise<void> {
  const seen = new Set<string>();
  let folders = 0;
  let entries = 0;
  const realHome = await realpath(home).catch(() => home);

  /** By rank: see {@link ownRank}. */
  const waiting: Place[][] = [[], [], [], []];

  const visit = async (place: Place, rank: number): Promise<void> => {
    let folder = place.at;
    if (place.isLink) {
      const target = await disk.stat(place.at);
      if (walk.stop) return;
      if (target.isFile() && place.isAgentName) walk.names.push(place.path);
      if (!target.isDirectory()) return;
      folder = await realpath(place.at);
      if (walk.stop) return;
    }
    if (seen.has(folder)) return;
    if (place.isLink && !isInside(folder, realHome)) {
      walk.names.push(place.path);
      return;
    }
    if (
      place.depth > limits.depth ||
      folders >= limits.folders ||
      entries > limits.entries
    ) {
      walk.cut = true;
      return;
    }
    seen.add(folder);
    const list = await disk.readdir(folder, { withFileTypes: true });
    if (walk.stop) return;
    if (place.depth > 0) {
      folders++;
      entries += list.length;
    }
    const found: { place: Place; rank: number }[] = [];
    for (const entry of list) {
      if (entry.name === ".git") continue;
      const path = join(place.path, entry.name);
      const isLink = entry.isSymbolicLink();
      const isAgentName = isAgentFile(entry.name, place.depth === 0);
      if (isLink || entry.isDirectory()) {
        found.push({
          place: {
            path,
            at: join(folder, entry.name),
            depth: place.depth + 1,
            isLink,
            isAgentName,
          },
          rank: Math.max(rank, ownRank(entry.name, isLink, isAgentName)),
        });
      } else if (entry.isFile() && isAgentName) {
        walk.names.push(path);
      }
    }
    // By name, so each load shows the same of two links to one place.
    found.sort((a, b) => (a.place.path < b.place.path ? -1 : 1));
    for (const next of found) waiting[next.rank]?.push(next.place);
  };

  try {
    const at = await realpath(dir);
    waiting[0]?.push({
      path: "",
      at,
      depth: 0,
      isLink: false,
      isAgentName: false,
    });
  } catch (err) {
    walk.cut = !isNothingThere(err);
  }
  // A place never goes to a queue before its own, so none is missed.
  for (const [rank, places] of waiting.entries()) {
    for (const place of places) {
      if (walk.stop) return;
      try {
        await visit(place, rank);
      } catch (err) {
        // Nothing there is no loss for a link, or for `agents/` itself.
        const mayBeGone = place.isLink || place.depth === 0;
        if (!mayBeGone || !isNothingThere(err)) walk.cut = true;
      }
    }
  }
}

/** The walks that have not ended, by their `agents/` folder. */
const openWalks = new Map<string, { walk: Walk; done: Promise<void> }>();

/**
 * The agent files of `dir`, each by its path below it. A linked folder that leads
 * out of `home` is not read: its own path stands for it. `cut` says that some may
 * be missing.
 *
 * While a walk of `dir` is still open, a further call takes what that one has at the
 * end of its time and begins none, so a folder that never answers holds one read,
 * not one for each load of the page.
 */
export async function listAgentFiles(
  dir: string,
  home: string,
  limits: typeof AGENT_LIMITS = AGENT_LIMITS,
  disk: Disk = { readdir, stat }
): Promise<{ names: string[]; cut: boolean }> {
  let open = openWalks.get(dir);
  if (open === undefined) {
    const walk: Walk = { names: [], cut: false, stop: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeUp = new Promise<void>(end => {
      timer = setTimeout(() => {
        walk.stop = true;
        walk.cut = true;
        end();
      }, limits.ms);
    });
    const ended = walkAgentFolders(walk, dir, home, limits, disk).finally(
      () => {
        clearTimeout(timer);
        openWalks.delete(dir);
      }
    );
    open = { walk, done: Promise.race([ended, timeUp]) };
    openWalks.set(dir, open);
  }
  await open.done;
  return { names: [...open.walk.names].sort(), cut: open.walk.cut };
}

/**
 * Is `asked`, a path below `agents/`, a name whose preview is refused before the
 * disk is asked? The list names more than the preview opens: a part with a leading
 * dot is refused, and below a folder so is what lies too deep or is not `.md`. A
 * linked folder on the way is refused by the caller, who asks the disk. The type of
 * a file directly in `agents/` is not judged here.
 */
export function isRefusedAgentName(asked: string): boolean {
  const parts = asked.split(sep);
  const depth = parts.length - 1;
  return (
    parts.some(part => part.startsWith(".")) ||
    (depth > 0 && (depth > AGENT_LIMITS.depth || !asked.endsWith(".md")))
  );
}
