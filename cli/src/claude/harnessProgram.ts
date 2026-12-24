// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7428: which Claude Code a start runs, and its version. The version comes
 * from the program's path or its package.json; the program itself is never opened
 * and never started for this.
 */
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** One Claude Code program, as it was when a start resolved it. */
export interface HarnessProgram {
  /** The real path: an update moves the link, never the running process. */
  path: string;
  /** `x.y.z`, or `null` when neither the path nor a package.json tells it. */
  version: string | null;
}

/**
 * The native install keeps each release as `versions/<x.y.z>`. Only the program
 * itself counts: a node manager also has a `versions/<x.y.z>` folder.
 */
const NATIVE_INSTALL =
  /[\\/]versions[\\/](\d+\.\d+\.\d+)(?:[\\/]claude(?:\.exe)?)?$/;
const PACKAGE_NAME = "@anthropic-ai/claude-code";

/** An npm install: the package.json beside the program, or above its `bin`. */
async function packageVersion(program: string): Promise<string | null> {
  const folder = dirname(program);
  const folders =
    basename(folder) === "bin" ? [folder, dirname(folder)] : [folder];
  for (const dir of folders) {
    try {
      const pkg = JSON.parse(
        await readFile(join(dir, "package.json"), "utf8")
      ) as { name?: unknown; version?: unknown };
      if (
        typeof pkg.name === "string" &&
        pkg.name.startsWith(PACKAGE_NAME) &&
        typeof pkg.version === "string"
      ) {
        return pkg.version;
      }
    } catch {
      // Not there, or not JSON: no version from here.
    }
  }
  return null;
}

/** The program a start of `command` runs, or `null` when there is none. */
export async function readHarnessProgram(
  command: string
): Promise<HarnessProgram | null> {
  try {
    const path = await realpath(command);
    const version =
      NATIVE_INSTALL.exec(path)?.[1] ?? (await packageVersion(path));
    return { path, version };
  } catch {
    return null;
  }
}
