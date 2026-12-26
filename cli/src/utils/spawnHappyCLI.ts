// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Cross-platform HAPI CLI spawning utility
 *
 * ## Background
 *
 * HAPI CLI runs in two modes:
 * 1. **Compiled binary**: A single executable built with `bun build --compile`
 * 2. **Development mode**: Running TypeScript directly via `bun`
 *
 * ## Execution Modes
 *
 * **Compiled Binary (Production):**
 * - The executable is self-contained and runs directly
 * - `process.execPath` points to the compiled binary itself
 * - No additional entrypoint needed - just pass args to `process.execPath`
 *
 * **Development Mode:**
 * - Running via `bun src/index.ts`
 * - Spawn child processes using the same runtime with `src/index.ts` entrypoint
 *
 * ## Cross-Platform Support
 *
 * This utility handles spawning HAPI CLI subprocesses (for daemon processes)
 * in a cross-platform way, detecting the current runtime mode and using
 * the appropriate command and arguments.
 */

import { spawn, SpawnOptions, type ChildProcess } from "child_process";
import { join } from "node:path";
import { isBunCompiled, projectPath } from "@/projectPath";
import { logger } from "@/ui/logger";
import { accessSync, constants, existsSync } from "node:fs";

/**
 * Resolve the TypeScript entrypoint for development mode.
 */
function resolveEntrypoint(projectRoot: string): string {
  const srcEntrypoint = join(projectRoot, "src", "index.ts");
  if (existsSync(srcEntrypoint)) {
    return srcEntrypoint;
  }

  throw new Error("No CLI entrypoint found (expected src/index.ts)");
}

export interface HappyCliCommand {
  command: string;
  args: string[];
}

export function getHappyCliCommand(args: string[]): HappyCliCommand {
  // Compiled binary mode: just use the executable directly
  if (isBunCompiled()) {
    return {
      command: process.execPath,
      args,
    };
  }

  // Development mode: spawn with TypeScript entrypoint
  const projectRoot = projectPath();
  const entrypoint = resolveEntrypoint(projectRoot);
  const isBunRuntime = Boolean(
    (process.versions as Record<string, string | undefined>).bun
  );

  if (isBunRuntime) {
    // Bun can run TypeScript directly
    return {
      command: process.execPath,
      args: [entrypoint, ...args],
    };
  }

  // Node.js fallback: preserve execArgv (for compatibility)
  return {
    command: process.execPath,
    args: [...process.execArgv, entrypoint, ...args],
  };
}

/** bash by its full path, or `null` off Linux and where neither path exists. */
function findBash(): string | null {
  if (process.platform !== "linux") return null;
  return ["/bin/bash", "/usr/bin/bash"].find(path => existsSync(path)) ?? null;
}

/** May this user run the file? Behind bash a refusal is only an exit code. */
function mayRun(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the CLI. With `extra.scopeText` (#7623, a session the daemon starts directly) bash
 * runs that text first, which moves the process into a scope of its own, and then `exec`s
 * the program: the process number, the pipes and `detached` stay those of this child. The
 * program and its arguments travel as an array, never joined into the text. Without a text,
 * off Linux or without bash the start is the plain one.
 */
export function spawnHappyCLI(
  args: string[],
  options: SpawnOptions = {},
  extra: { scopeText?: string | null } = {}
): ChildProcess {
  let directory: string | URL | undefined;
  if ("cwd" in options) {
    directory = options.cwd;
  } else {
    directory = process.cwd();
  }
  // Note: We're executing the current runtime with the calculated entrypoint path below,
  // bypassing the 'hapi' wrapper that would normally be found in the shell's PATH.
  // However, we log it as 'hapi' here because other engineers are typically looking
  // for when "hapi" was started and don't care about the underlying node process
  // details and flags we use to achieve the same result.
  const fullCommand = `hapi ${args.join(" ")}`;
  logger.debug(`[SPAWN HAPI CLI] Spawning: ${fullCommand} in ${directory}`);

  const { command: spawnCommand, args: spawnArgs } = getHappyCliCommand(args);

  // Sanity check that the entrypoint/binary exists before spawning
  if (isBunCompiled()) {
    if (!existsSync(spawnCommand)) {
      const errorMessage = `Binary ${spawnCommand} does not exist`;
      logger.debug(`[SPAWN HAPI CLI] ${errorMessage}`);
      throw new Error(errorMessage);
    }
  } else {
    const entrypoint = spawnArgs.find(arg => arg.endsWith("index.ts"));
    if (entrypoint && !existsSync(entrypoint)) {
      const errorMessage = `Entrypoint ${entrypoint} does not exist`;
      logger.debug(`[SPAWN HAPI CLI] ${errorMessage}`);
      throw new Error(errorMessage);
    }
  }

  // A program that may not run is started plainly, so its caller gets the reason (#7678).
  const scopeText = mayRun(spawnCommand) ? extra.scopeText : null;
  const bash = scopeText ? findBash() : null;
  if (bash !== null) {
    const script = `${scopeText}; exec "$@"`;
    return spawn(
      bash,
      ["-c", script, "hapi", spawnCommand, ...spawnArgs],
      options
    );
  }
  if (scopeText) {
    logger.warn(
      "[SPAWN HAPI CLI] no bash at /bin/bash or /usr/bin/bash: this session starts without its own limits (#7623)"
    );
  }
  return spawn(spawnCommand, spawnArgs, options);
}
