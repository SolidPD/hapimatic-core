// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7502: where an import goes on a test instance, a "copy" here.
 *
 * On kind `test`, unless the machine is a tenant VM, an import writes only into that copy's
 * data dir: into its own Claude config folder, the one its sessions run on (#6980), or into
 * an isolated destination inside the data dir. Where that folder cannot be told or safely
 * used the import is refused, at the plan and again at the commit before its first write.
 * Kinds `real` and `dev`, and a tenant VM (its sessions run on account folders that link to
 * its `~/.claude`, #4349), keep the destinations `./importDestination` resolves.
 *
 * The rules for the folder itself are `@hapi/protocol/testInstanceFolder`, shared with the
 * cli. The check and the write are two steps: a process of the same user that swaps a folder
 * between them is not stopped. The copies the commit keeps are the exception: their folder
 * is opened for each one (#7627).
 */
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { accountFoldersOffLimits } from "@hapi/protocol/accountConfigLayout";
import {
  INSTANCE_KIND_FILE,
  type InstanceKind,
} from "@hapi/protocol/instanceKind";
import { EXECUTABLE_SETTINGS_KEYS, type Omission } from "@hapi/protocol/porter";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import {
  TestInstanceFolderError,
  checkTestInstanceFolder,
  isInsideNodeFolders,
  openTestInstanceFolder,
  realPathToBe,
  seedTestInstanceFolder,
  testInstanceFolder,
} from "@hapi/protocol/testInstanceFolder";
import {
  describeServerInstanceKind,
  getServerInstanceKind,
  serverInstanceKindDoubt,
} from "../services/serverInstanceKind";
import { assertContained } from "./archiveContainment";
import { TestInstanceDestinationError } from "./importArchiveErrors";
import { heldSettingSurface } from "./planSettingsScripts";
import {
  resolveImportDestination,
  type ImportDestinationOptions,
} from "./importDestination";

/** Where a copy's import goes; `null` on a plan when the import is not a copy's. */
export interface TestInstanceTarget {
  dataDir: string;
  /** The config root of the import: the copy's own folder, or the isolated one's. */
  root: string;
}

export interface InstanceSeams {
  /** Test/DI seams (#7030): this server's kind, and whether it is a tenant VM. */
  instanceKind?: () => InstanceKind;
  tenantVm?: () => boolean;
}

/** True when this server is a copy whose imports stay in its data dir. */
export function isTestCopy(seams: InstanceSeams = {}): boolean {
  return accountFoldersOffLimits(
    (seams.instanceKind ?? getServerInstanceKind)(),
    // Whatever the account layout: the node's folders are never this copy's.
    true,
    (seams.tenantVm ?? isTenantVm)()
  );
}

function realInstallText(dataDir: string): string {
  return `If this is a real install, write "real" on the first line of ${join(dataDir, INSTANCE_KIND_FILE)} and restart Hapimatic.`;
}

function refuse(target: TestInstanceTarget, why: string): never {
  throw new TestInstanceDestinationError(
    `The import into ${target.root} was refused: ${why} On a test instance an import writes only into that instance's own data folder ${target.dataDir}. ${realInstallText(target.dataDir)}`
  );
}

/**
 * Rulings Q1 and D1: refuse every import, on every instance, when the file that declares the
 * instance kind cannot be read or holds an unknown word, or the kind could not be worked
 * out. The kind is read once, at the server's start, so each text asks for a restart; none
 * advises removing the file, because a copy with no other mark would then read as real.
 */
export function refuseUnknownInstanceKind(): void {
  const doubt = serverInstanceKindDoubt();
  if (doubt === null) return;
  const untold = "so it cannot tell whether this is a test instance";
  const again = "then restart Hapimatic and import again.";
  switch (doubt.why) {
    case "unreadable":
      throw new TestInstanceDestinationError(
        `The import was refused: Hapimatic cannot read ${doubt.file}, ${untold}; make it a plain file that the user Hapimatic runs as can read, ${again}`
      );
    case "unknown-word": {
      // The file can hold anything.
      const word = doubt.word.replace(/\p{Cc}/gu, "").slice(0, 40);
      throw new TestInstanceDestinationError(
        `The import was refused: ${doubt.file} says "${word}", which Hapimatic does not know, ${untold}; write one of the words it knows (test, dev or real) on the first line, as plain text (UTF-8), ${again}`
      );
    }
    case "classifier":
      throw new TestInstanceDestinationError(
        "The import was refused: Hapimatic could not work out what kind of instance this is; restart it and import again."
      );
  }
}

/** The copy's own folder, as `checkTestInstanceFolder` judges it. */
function assertOwnFolder(target: TestInstanceTarget): void {
  try {
    checkTestInstanceFolder(target.root);
  } catch (error) {
    if (!(error instanceof TestInstanceFolderError)) throw error;
    refuse(target, error.message);
  }
}

/** An isolated destination really lies inside the data dir, and in no node folder. */
function assertInsideDataDir(target: TestInstanceTarget): void {
  const real = realPathToBe(target.root);
  const data = realPathToBe(target.dataDir);
  if (real === null) {
    refuse(
      target,
      "the path goes through a link that leads nowhere, a plain file, or a folder that cannot be read."
    );
  }
  const it = real === resolve(target.root) ? "it is" : `it leads to ${real},`;
  if (data === null || !real.startsWith(data + sep)) {
    refuse(target, `${it} outside this test instance's data folder.`);
  }
  if (isInsideNodeFolders(real)) {
    refuse(target, `${it} inside this node's own Claude folders.`);
  }
}

/** `null` when nothing is there; below a file or a looped link nothing is. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP")
      return null;
    throw error;
  }
}

/** The import's working folders are no links: its staged files and backups go there. */
function assertWorkFolders(target: TestInstanceTarget): void {
  for (const name of ["porter-staging", "porter-backup"]) {
    const path = join(target.dataDir, name);
    if (lstatOrNull(path)?.isSymbolicLink())
      refuse(target, `${path} is a link.`);
  }
}

const isOwnFolder = (target: TestInstanceTarget): boolean =>
  target.root === testInstanceFolder(target.dataDir);

function assertRoot(target: TestInstanceTarget): void {
  if (isOwnFolder(target)) assertOwnFolder(target);
  else assertInsideDataDir(target);
  assertWorkFolders(target);
}

/**
 * The destination of a plan. A destination a test names (`claudeDir`, `hostConfigPath`)
 * wins, as before. `CLAUDE_CONFIG_DIR` is not read on a copy: a server started from inside a
 * real session inherits that session's account folder.
 */
export function resolvePlanDestination(
  opts: ImportDestinationOptions & InstanceSeams
): {
  claudeDir: string;
  hostConfigPath: string;
  testInstance: TestInstanceTarget | null;
} {
  const named =
    opts.claudeDir !== undefined || opts.hostConfigPath !== undefined;
  if (named || !isTestCopy(opts)) {
    return { ...resolveImportDestination(opts), testInstance: null };
  }
  const { dataDir } = opts;
  const { claudeDir, hostConfigPath } =
    opts.isolatedDest === undefined
      ? resolveImportDestination({
          dataDir,
          claudeDir: testInstanceFolder(dataDir),
        })
      : resolveImportDestination(opts);
  const testInstance = { dataDir, root: claudeDir };
  // The path denylist first, in its own words, for an archive with no files too.
  assertContained(claudeDir, "settings.json");
  assertRoot(testInstance);
  return { claudeDir, hostConfigPath, testInstance };
}

/** What the review says about it (R5). */
export function testInstanceNotice(target: TestInstanceTarget): Omission {
  const what = isOwnFolder(target)
    ? "the test instance's own folder"
    : "a folder in the test instance's data folder which its sessions do not read";
  return {
    surface: "where this import goes",
    reason: `this server reads as a test instance (${describeServerInstanceKind() ?? "kind=test"}), so everything goes into ${target.root}, ${what}, and not to this node's ~/.claude. ${realInstallText(target.dataDir)}`,
  };
}

/**
 * Refuse when a folder link below the root would carry a write out of it, or one of the two
 * merged files is no regular file. A part that is not there yet holds no link.
 */
export function assertNoWayOut(
  target: TestInstanceTarget,
  destPaths: readonly string[]
): void {
  const root = resolve(target.root);
  if (lstatOrNull(root) === null) return;
  const realRoot = realpathSync(root);
  const merged = ["settings.json", ".claude.json"].map(n => join(root, n));
  for (const file of merged) {
    const found = lstatOrNull(file);
    if (found !== null && !found.isFile()) {
      refuse(target, `${file} is not a regular file.`);
    }
  }
  const folders = new Set<string>();
  for (const path of destPaths) {
    for (
      let dir = dirname(resolve(path));
      dir.startsWith(root + sep) && !folders.has(dir);
      dir = dirname(dir)
    ) {
      folders.add(dir);
    }
  }
  for (const dir of folders) {
    if (!lstatOrNull(dir)?.isSymbolicLink()) continue;
    const real = realPathToBe(dir);
    if (real === null) refuse(target, `${dir} is a link that leads nowhere.`);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      refuse(target, `${dir} is a link to ${real}, outside it.`);
    }
  }
}

/**
 * Before the commit's first write: the checks of the plan again, because a plan lives 30
 * minutes, then the copy's own folder is made and gets its two first-run files. They come
 * first because the cli seeds only an absent file: an import that created `settings.json`
 * would leave out the key without which a terminal session waits at a prompt no one sees.
 */
export function prepareTestInstanceCommit(
  target: TestInstanceTarget,
  destPaths: readonly string[]
): void {
  assertRoot(target);
  assertNoWayOut(target, destPaths);
  if (!isOwnFolder(target)) return;
  try {
    openTestInstanceFolder(target.root);
    seedTestInstanceFolder(target.root);
  } catch (error) {
    if (!(error instanceof TestInstanceFolderError)) throw error;
    refuse(target, error.message);
  }
}

/* ── Commands ── */

/**
 * On a copy: take a status line or key helper that would run the node's file out of
 * `settings`, and return what to report. The rule for the plain spelling
 * (`./planSettingsScripts`) does not know a quoted or written-out home.
 */
export function holdNodeSettings(
  settings: Record<string, unknown>,
  root: string
): Omission[] {
  const held: Omission[] = [];
  for (const key of EXECUTABLE_SETTINGS_KEYS) {
    const value = settings[key];
    const command = (value as { command?: unknown } | null | undefined)
      ?.command;
    const text = typeof command === "string" ? command : value;
    if (typeof text !== "string" || !namesNodeClaude(text, root)) continue;
    delete settings[key];
    held.push({
      surface: heldSettingSurface(key, text),
      reason: NODE_CLAUDE_REASON,
    });
  }
  return held;
}

/** The arguments that map a source's home and `.claude` onto this destination. */
export interface CommandPaths {
  destHome: string;
  /** Where the source's `.claude` went, when that is not `<destHome>/.claude`. */
  configRoot?: string;
}

/**
 * True when a command, its mapping done, still names a `.claude` folder that is neither the
 * import's own nor the project's: `${HOME}/.claude`, `"$HOME"/.claude`, a written-out home.
 * On a copy that is the node's folder, so the command would run the node's file. By text,
 * quoted parts joined as a shell joins them; a name a glob or another variable builds is
 * not seen.
 */
export function namesNodeClaude(command: string, root: string): boolean {
  let rest = command.replaceAll(root, "");
  if (!rest.includes("CLAUDE_PROJECT_DIR=")) {
    rest = rest.replace(
      /"?\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})"?\/\.claude(?![\w.-])/g,
      ""
    );
  }
  return [rest, rest.replace(/["'\\]/g, "")].some(text =>
    /(?:^|[^\w.])\.claude(?![\w.-])/i.test(text)
  );
}

export const NODE_CLAUDE_REASON =
  "not merged: it names another .claude folder, not this test instance's own, so it would use a file this import does not write";
