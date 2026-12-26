// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * A test instance's own Claude config folder, `<data dir>/claude-config`: its path, and the
 * rules for using it. The cli runs that instance's sessions on it (#6980) and the server's
 * import writes into it (#7502), so the rules are here once.
 *
 * Node-only: import it as `@hapi/protocol/testInstanceFolder`, never from the package root,
 * so the web bundle never pulls in `node:fs`. Nothing here opens a login file.
 */

/** Enough for a terminal session to start past onboarding; nothing else. */
const SEED_CLAUDE_JSON = JSON.stringify({
  hasCompletedOnboarding: true,
  lastOnboardingVersion: "99.0.0",
});

/**
 * Without this key a pty or tmux session started in bypass mode stops on a warning no one
 * can see (measured, Claude Code 2.1.321).
 */
const SEED_SETTINGS = JSON.stringify({
  skipDangerousModePermissionPrompt: true,
});

/** Why the folder cannot be used: one plain sentence that names the path. */
export class TestInstanceFolderError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "TestInstanceFolderError";
  }
}

/** The folder of the instance with this data dir. Absolute; does no I/O. */
export function testInstanceFolder(dataDir: string): string {
  return resolve(dataDir, "claude-config");
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** `path`'s realpath, or `path` itself when there is nothing there yet. */
function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Where `path` would really be made: the realpath of its deepest part that exists, plus the
 * rest. `null` when that part is a dangling link or cannot be read.
 */
export function realPathToBe(path: string): string | null {
  let existing = resolve(path);
  try {
    while (lstatOrNull(existing) === null) existing = dirname(existing);
    return resolve(
      realpathSync(existing),
      resolve(path)
        .slice(existing.length)
        .replace(/^[/\\]+/, "")
    );
  } catch {
    return null;
  }
}

const isAtOrUnder = (path: string, root: string): boolean =>
  path === root || path.startsWith(root + sep);

/**
 * True for a real path at or under what the node's own sessions read: `~/.claude`,
 * `~/.claude.json` and the machine-wide account folders, each by its text and by where it
 * really is.
 */
export function isInsideNodeFolders(realPath: string): boolean {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return [
    join(homedir(), ".claude"),
    join(homedir(), ".claude.json"),
    join(config, "hapimatic", "account-configs"),
  ].some(folder =>
    [
      folder,
      join(realpathOr(dirname(folder)), basename(folder)),
      realPathToBe(folder) ?? folder,
    ].some(root => isAtOrUnder(realPath, root))
  );
}

/** Refuse a path at or under the host's `~/.claude`, however either is linked. */
function refuseInsideHostClaude(dir: string, path: string): void {
  const hosts = [
    join(homedir(), ".claude"),
    join(realpathOr(homedir()), ".claude"),
    realpathOr(join(homedir(), ".claude")),
  ];
  if (hosts.some(host => isAtOrUnder(path, host))) {
    throw new TestInstanceFolderError(
      `the test instance's Claude config folder ${dir} is inside the node's own ~/.claude.`
    );
  }
}

/** `found` is what `dir` itself is (lstat), so a link to a folder is not a folder here. */
function refuseNotOwnFolder(dir: string, found: Stats): void {
  if (!found.isDirectory()) {
    throw new TestInstanceFolderError(
      `the test instance's Claude config folder ${dir} is not a plain folder.`
    );
  }
  // Windows has no owner to check.
  if (typeof process.getuid === "function" && found.uid !== process.getuid()) {
    throw new TestInstanceFolderError(
      `the test instance's Claude config folder ${dir} belongs to another user.`
    );
  }
}

/** Make `dir`, or accept it: a real folder, this user's, with no group or other bits. */
function makePrivateFolder(dir: string): void {
  if (lstatOrNull(dir) === null) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const found = lstatSync(dir);
  refuseNotOwnFolder(dir, found);
  // Windows has no mode bits either.
  if (typeof process.getuid !== "function") return;
  if ((found.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
    if ((lstatSync(dir).mode & 0o777) !== 0o700) {
      throw new TestInstanceFolderError(
        `the test instance's Claude config folder ${dir} cannot be made private.`
      );
    }
  }
}

/** A name in the folder is absent or a regular file: a link could lead back to the host. */
export function regularFileOrAbsent(file: string): boolean {
  const found = lstatOrNull(file);
  if (found !== null && !found.isFile()) {
    throw new TestInstanceFolderError(
      `${file} is not a regular file, so this test instance's Claude config folder cannot be used. Nothing was changed.`
    );
  }
  return found !== null;
}

/** Create `file` with `content`, 0600; an existing file is left as it is. */
function seed(file: string, content: string): void {
  if (regularFileOrAbsent(file)) return;
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (error) {
    // Another process seeded it first.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // This call made it: left empty on a full disk, it would pass for a seeded file.
    rmSync(file, { force: true });
    throw error;
  }
}

/** Every failure of the disk itself becomes the one error class, naming the folder. */
function naming(dir: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    if (error instanceof TestInstanceFolderError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new TestInstanceFolderError(
      `the test instance's Claude config folder ${dir} cannot be used (${code}).`
    );
  }
}

/** Throw when `dir` cannot be used, or is really in a node folder. Writes nothing. */
export function checkTestInstanceFolder(dir: string): void {
  naming(dir, () => {
    const real = realPathToBe(dir);
    refuseInsideHostClaude(dir, dir);
    if (real !== null && isInsideNodeFolders(real)) {
      throw new TestInstanceFolderError(
        `the test instance's Claude config folder ${dir} is really ${real}, inside the node's own Claude folders.`
      );
    }
    const found = lstatOrNull(dir);
    if (found === null) return;
    refuseNotOwnFolder(dir, found);
    regularFileOrAbsent(join(dir, ".claude.json"));
    regularFileOrAbsent(join(dir, "settings.json"));
  });
}

/** Make `dir` (0700) or accept it, checked before anything is made and again after. */
export function openTestInstanceFolder(dir: string): void {
  naming(dir, () => {
    refuseInsideHostClaude(dir, dir);
    refuseInsideHostClaude(dir, join(realpathOr(dirname(dir)), basename(dir)));
    makePrivateFolder(dir);
    refuseInsideHostClaude(dir, realpathSync(dir));
  });
}

/** Put the two first-run files in; a file that is there is left as it is. */
export function seedTestInstanceFolder(dir: string): void {
  naming(dir, () => {
    seed(join(dir, ".claude.json"), SEED_CLAUDE_JSON);
    seed(join(dir, "settings.json"), SEED_SETTINGS);
  });
}
