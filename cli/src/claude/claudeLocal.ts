// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { mkdirSync } from "node:fs";
import { logger } from "@/ui/logger";
import { restoreTerminalState } from "@/ui/terminalState";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { getProjectPath } from "./utils/path";
import { appendMcpConfigArg } from "./utils/mcpConfig";
import { appendSafeModeRetentionSettingsArg } from "./utils/generateHookSettings";
import { buildSystemPrompt } from "./utils/systemPrompt";
import { withBunRuntimeEnv } from "@/utils/bunRuntime";
import { spawnWithAbort } from "@/utils/spawnWithAbort";
import { getDefaultClaudeCodePath } from "./sdk/utils";
import { buildSdkSpawnEnv } from "./launcherShared";
import { planTerminalLaunch } from "./modelLaunch";
import { processWindowRefusals } from "./windowRefusal";
import { sessionConfigDirOverride } from "./testInstanceConfigDir";

export async function claudeLocal(opts: {
  abort: AbortSignal;
  sessionId: string | null;
  mcpServers?: Record<string, any>;
  /** Issue #6458: this session's Pins gate; `true` adds the Pins block. Required (A1). */
  pinsEnabled: boolean;
  path: string;
  claudeEnvVars?: Record<string, string>;
  claudeArgs?: string[];
  /** Issue #5348: `["--", "<prompt>"]`, appended after every flag. */
  claudeTrailingArgs?: string[];
  /** Issue #5348 F2: called just before Claude is spawned, so the caller knows the
   *  prompt after -- went out. Not called when the abort was already set. */
  onSpawn?: () => void;
  allowedTools?: string[];
  hookSettingsPath: string;
}) {
  // Issue #6980: where this child's transcripts are, on a test instance; else undefined.
  const configDir = sessionConfigDirOverride(opts.claudeEnvVars);
  // Ensure project directory exists
  const projectDir = getProjectPath(opts.path, configDir);
  mkdirSync(projectDir, { recursive: true });

  // Check if user passed explicit session control flags.
  const hasContinueFlag = opts.claudeArgs?.includes("--continue");
  const hasResumeFlag = opts.claudeArgs?.includes("--resume");
  const hasUserSessionControl = Boolean(hasContinueFlag || hasResumeFlag);

  // Determine session strategy:
  // - If resuming an existing session: use --resume (unless user already supplied session control)
  // - If starting fresh: let Claude create a new session ID (reported via SessionStart hook)
  let startFrom = opts.sessionId;
  if (
    opts.sessionId &&
    !claudeCheckSession(opts.sessionId, opts.path, configDir)
  ) {
    startFrom = null;
  }

  // Issue #7428: only the custom arguments below can name a model.
  const planned = await planTerminalLaunch({
    args: opts.claudeArgs ?? [],
    childEnv: opts.claudeEnvVars,
    cwd: opts.path,
    refused: processWindowRefusals.read(),
    signal: opts.abort,
  });

  if (opts.abort.aborted) {
    logger.debug(
      "[ClaudeLocal] Abort already signaled before spawn; skipping launch"
    );
    return startFrom ?? null;
  }

  // Build args for Claude CLI
  const args: string[] = [];

  if (startFrom && !hasUserSessionControl) {
    // Resume existing session
    args.push("--resume", startFrom);
  }

  // Issue #1633: a --safe-mode spawn suppresses Hapimatic's own injections.
  // Empirically (v2.1.170) --safe-mode disables CLI-arg --mcp-config servers
  // and --settings hooks anyway, while --append-system-prompt SURVIVES — so
  // without suppression every safe-mode session starts with a system prompt
  // instructing calls to hapi MCP tools that do not exist. Omitting all four
  // injections keeps the preamble minimal (the feature's purpose). Expected
  // degradations: no change_title/image_fetch, no hook-driven thinking-state.
  const safeMode = opts.claudeArgs?.includes("--safe-mode") ?? false;
  if (!safeMode) {
    args.push(
      "--append-system-prompt",
      buildSystemPrompt(opts.path, { pinsEnabled: opts.pinsEnabled })
    );
  }

  // Prepare environment variables
  // Note: Local mode uses global Claude installation
  // Issue #3731 (R1): the account binding comes ONLY from the explicit
  // `claudeEnvVars` — ambient BINDING_ENV_VARS (a stray CLAUDE_CODE_OAUTH_TOKEN /
  // CLAUDE_CONFIG_DIR / HAPI_ACCOUNT_UUID) never reach the child. Same precedence as
  // before: DISABLE_AUTOUPDATER sits in the base, the explicit set layers last.
  // Before the MCP config: its test-instance guard throws before a file is written (#6980).
  const env = buildSdkSpawnEnv(
    { ...process.env, DISABLE_AUTOUPDATER: "1" },
    planned.env
  );

  const cleanupMcpConfig = safeMode
    ? null
    : appendMcpConfigArg(args, opts.mcpServers, {
        baseDir: projectDir,
      });

  if (!safeMode && opts.allowedTools && opts.allowedTools.length > 0) {
    args.push("--allowedTools", opts.allowedTools.join(","));
  }

  // Add custom Claude arguments
  args.push(...planned.args);

  // Add hook settings for session tracking
  if (!safeMode) {
    args.push("--settings", opts.hookSettingsPath);
  } else {
    // Issue #7056 (R9): safe mode drops the hook file; while the transcript
    // archive holds the retention, that key alone goes inline instead.
    appendSafeModeRetentionSettingsArg(args);
  }
  logger.debug(`[ClaudeLocal] Using hook settings: ${opts.hookSettingsPath}`);

  // Issue #5348 (R9): the end-of-options marker and its one prompt argument go LAST,
  // so Claude reads the prompt as text and every flag above still takes effect.
  if (opts.claudeTrailingArgs) {
    args.push(...opts.claudeTrailingArgs);
  }

  // Issue #5348: the flags only; the prompt after the -- marker is not written to the log.
  const loggedArgs = opts.claudeTrailingArgs
    ? args.slice(0, args.length - opts.claudeTrailingArgs.length)
    : args;
  logger.debug(
    `[ClaudeLocal] Spawning claude with args: ${JSON.stringify(loggedArgs)}${
      opts.claudeTrailingArgs ? " (+ the prompt after --)" : ""
    }`
  );

  // Spawn the process
  try {
    process.stdin.pause();
    const claudePath = getDefaultClaudeCodePath();
    opts.onSpawn?.();
    await spawnWithAbort({
      command: claudePath,
      args,
      cwd: opts.path,
      env: withBunRuntimeEnv(env, { allowBunBeBun: false }),
      signal: opts.abort,
      logLabel: "ClaudeLocal",
      spawnName: claudePath,
      installHint: "Claude CLI",
      includeCause: true,
      logExit: true,
      shell: process.platform === "win32",
    });
  } finally {
    cleanupMcpConfig?.();
    process.stdin.resume();
    restoreTerminalState();
  }

  return startFrom ?? null;
}
