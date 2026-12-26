// SPDX-License-Identifier: AGPL-3.0-only
import chalk from "chalk";
import { authAndSetupMachineIfNeeded } from "@/ui/auth";
import { initializeToken } from "@/ui/tokenInit";
import { maybeAutoStartServer } from "@/utils/autoStartServer";
import { requireStartedBy, type StartedBy } from "@/commands/startedBy";
import type { CommandDefinition } from "@/commands/types";
import type { CodexPermissionMode } from "@hapi/protocol/types";
import { CODEX_TMUX_RESUME_FLAG } from "./codex/codexTmuxLauncher";

/**
 * Issue #6218: parse the daemon's `--hapi-permission-mode` starting-mode seed.
 * Only `read-only` and `safe-yolo` are accepted: `yolo` is `--yolo`'s job and
 * `default` needs no seed.
 */
export function parseCodexPermissionSeed(
  value: string | undefined
): CodexPermissionMode | undefined {
  return value === "read-only" || value === "safe-yolo" ? value : undefined;
}

export type CodexCommandOptions = {
  startedBy?: StartedBy;
  codexArgs?: string[];
  permissionMode?: CodexPermissionMode;
  /** Issue #1733: the OpenRouter gateway model id ("provider/model"), from
   *  `--hapi-model`. Never a native model: that is `nativeModel`. */
  model?: string;
  /** Issue #7281: the native (ChatGPT-sign-in) model id, from
   *  `--hapi-native-model`. Rides the thread parameters, never config.toml. */
  nativeModel?: string;
  /** Issue #7281: the Codex reasoning effort, from `--hapi-reasoning-effort`. */
  nativeReasoningEffort?: string;
  /** Issue #1082: codex session id to resume, from the daemon's tmux recovery
   *  respawn. Consumed here (NOT forwarded to the codex binary). */
  resumeCodexSessionId?: string;
};

/**
 * The `hapi codex` arguments: the Hapimatic-internal flags are consumed here
 * (each with its value), and every other argument is kept for the codex binary.
 * Throws when `--started-by` has another word than `daemon` or `terminal` after it, or
 * none (#7541); the command's own `catch` prints that and exits 1.
 */
export function parseCodexCommandArgs(
  commandArgs: readonly string[]
): CodexCommandOptions {
  const options: CodexCommandOptions = {};
  const unknownArgs: string[] = [];
  let permissionSeed: CodexPermissionMode | undefined;

  for (let i = 0; i < commandArgs.length; i++) {
    const arg = commandArgs[i];
    if (arg === "--started-by") {
      options.startedBy = requireStartedBy(commandArgs, i++);
    } else if (arg === "--hapi-permission-mode") {
      // Issue #6218: Hapimatic-internal (NOT forwarded to the codex binary)
      // — the daemon's starting-mode seed; --yolo outranks it below.
      permissionSeed = parseCodexPermissionSeed(commandArgs[++i]);
    } else if (arg === "--hapi-model") {
      // Issue #1733: the OpenRouter gateway model id threaded from the daemon.
      options.model = commandArgs[++i];
    } else if (arg === "--hapi-native-model") {
      // Issue #7281: the native model chosen at spawn, on every branch.
      options.nativeModel = commandArgs[++i];
    } else if (arg === "--hapi-reasoning-effort") {
      // Issue #7281: the reasoning effort chosen at spawn, on every branch.
      options.nativeReasoningEffort = commandArgs[++i];
    } else if (arg === CODEX_TMUX_RESUME_FLAG) {
      // Issue #1082: codex resume id (remote-mode recovery). Seeds
      // runCodex → CodexSession sessionId → findCodexResumeFile.
      options.resumeCodexSessionId = commandArgs[++i];
    } else if (
      arg === "--yolo" ||
      arg === "--dangerously-bypass-approvals-and-sandbox"
    ) {
      options.permissionMode = "yolo";
      unknownArgs.push(arg);
    } else {
      unknownArgs.push(arg);
    }
  }
  options.permissionMode ??= permissionSeed;
  if (unknownArgs.length > 0) {
    options.codexArgs = unknownArgs;
  }
  return options;
}

export const codexCommand: CommandDefinition = {
  name: "codex",
  requiresRuntimeAssets: true,
  run: async ({ commandArgs }) => {
    try {
      const options = parseCodexCommandArgs(commandArgs);

      const { runCodex } = await import("./codex/runCodex");

      await initializeToken();
      await maybeAutoStartServer();
      await authAndSetupMachineIfNeeded();
      await runCodex(options);
    } catch (error) {
      console.error(
        chalk.red("Error:"),
        error instanceof Error ? error.message : "Unknown error"
      );
      if (process.env.DEBUG) {
        console.error(error);
      }
      process.exit(1);
    }
  },
};
