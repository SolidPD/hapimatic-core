// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { EnhancedMode } from "./loop";
import {
  query,
  type QueryOptions as Options,
  type SDKMessage,
  type SDKSystemMessage,
  type SDKResultMessage,
  type Query,
  AbortError,
  SDKUserMessage,
} from "@/claude/sdk";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join } from "node:path";
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import {
  buildSystemPrompt,
  resolveSdkSystemPrompts,
} from "./utils/systemPrompt";
import type { AskFacts } from "./sdk/types";
import { PermissionResult } from "./sdk/types";
import { getDefaultClaudeCodePath } from "./sdk/utils";
import { buildImageContent } from "./utils/parseImageAttachments";
import {
  cleanupHookSettingsFile,
  generateApiKeyHelperSettingsFile,
  retentionSettingsJson,
} from "./utils/generateHookSettings";
import {
  readBoundAccountUuid,
  readBoundApiKeyBinding,
} from "./accountTokenInjection";
import {
  noteRunningLaunch,
  noteWindowIgnored,
  planSdkLaunch,
  reportedWindowFlags,
  type WindowFlags,
} from "./modelLaunch";
import {
  REFUSED_SDK_LINE,
  isWindowRefusal,
  processWindowRefusals,
  type WindowRefusals,
} from "./windowRefusal";
import { sdkStartPermissionMode } from "./spawnPermissionSeed";
import { classifyInitModelMismatch } from "./utils/harnessSignals";
import {
  COMPACTION_STARTED_LINE,
  COMPACTION_UNFINISHED_LINE,
  CompactOutcomeReader,
} from "./utils/compactOutcome";
import { SIGN_IN_REFUSED_LINE, signInRefusal } from "./utils/signInRefusal";
import { UnansweredMessages } from "./utils/unansweredMessages";
import {
  ACCOUNT_DIALOG_ENV,
  sessionConfigDirOverride,
} from "./testInstanceConfigDir";
import type { ClaudePermissionMode } from "@hapi/protocol/modes";
import type { EffortLevel } from "@hapi/protocol/effort";
import { isVersionAtLeast, type McpServerUsage } from "@hapi/protocol";
import { delay } from "@/utils/time";
import {
  checkWorkingFolder,
  WorkingFolderMissingError,
} from "@/utils/workingFolder";
import type { MessageIdentity, QueueControl } from "@/utils/MessageQueue2";

/**
 * Issue #6627: how long the end of claudeRemote() waits for a resolved fetch's
 * handling (a local image read) before it returns. Issue #7449: and for the
 * fetch that a hand-back wakes.
 */
const FETCH_HANDOFF_WAIT_MS = 5_000;

/**
 * Issue #6166: read back the effort (and model) the Claude process applies, via
 * get_settings, and report it. Never awaited — the answer can queue behind a
 * permission prompt, so nothing may wait on it. An unknown effort, an answer
 * that arrives once `isStale()` is true, and any error report nothing, so the
 * applied effort stays absent (unknown).
 */
export function readBackAppliedEffort(
  query: Pick<Query, "getAppliedSettings">,
  report: (applied: { effort: EffortLevel | null; model?: string }) => void,
  isStale: () => boolean = () => false
): void {
  void query
    .getAppliedSettings()
    .then(applied => {
      if (applied.effort === undefined || isStale()) return;
      report({ effort: applied.effort, model: applied.model });
    })
    .catch(() => {
      // An older binary, an exited child, or a transient error: unknown.
    });
}

/**
 * Runs one Claude child until its input ends. Issue #7428: resolves
 * "start-over" when it ended a healthy child only so that the next one starts
 * without the 1M option, which is no launch failure.
 */
export async function claudeRemote(opts: {
  // Fixed parameters
  sessionId: string | null;
  path: string;
  mcpServers?: Record<string, any>;
  /** Issue #6458: this session's Pins gate; `true` adds the Pins block. Required (A1). */
  pinsEnabled: boolean;
  claudeEnvVars?: Record<string, string>;
  /** Issue #4568 (F1): the session bills an API key through its `apiKeyHelper`. */
  apiKeyHelperSession?: boolean;
  claudeArgs?: string[];
  allowedTools: string[];
  hookSettingsPath: string;
  signal?: AbortSignal;
  canCallTool: (
    toolName: string,
    input: unknown,
    mode: EnhancedMode,
    options: { signal: AbortSignal; ask?: AskFacts }
  ) => Promise<PermissionResult>;

  // Dynamic parameters
  nextMessage: () => Promise<{
    message: string;
    mode: EnhancedMode;
    /** Issue #6559: on the initial item only; "reset" starts a fresh conversation. */
    control?: QueueControl;
    /** Issue #7428: on the initial item only, for a message put back again. */
    isolate?: boolean;
    /** Issue #4194: the stored message the item came from, when it has one. */
    identity?: MessageIdentity;
    /** Issue #7449: it got no answer in an earlier conversation and was put back. */
    handedBack?: true;
  } | null>;
  /**
   * Issue #6627 (R3): hands back a message that a fetch took after this call
   * began to end its claude child, so it reaches the next child, never the
   * ended one. The launcher puts it back at the front of the session queue.
   * Issue #7449: `how` marks one that got no answer, so it goes back only once.
   * Issue #7428: it also puts a first message back as it was queued. A caller
   * without this callback (an editor session) never starts a second child, so
   * its running one is never ended for a refused 1M option either.
   */
  requeueMessage?: (
    message: string,
    mode: EnhancedMode,
    identity?: MessageIdentity,
    how?: { handedBack?: true; isolate?: boolean; control?: QueueControl }
  ) => void;
  onReady: () => void;
  isAborted: (toolCallId: string) => boolean;
  /**
   * Issue #4194 (Task 2): a message this call consumed: called right after its
   * push into the child, or when the call takes it with no push (a `/clear`, a
   * working-folder refusal). Never for a handed-back message. Must not block.
   */
  onMessageConsumed?: (identity: MessageIdentity | undefined) => void;
  /**
   * Issue #4194 (Task 2): messages that were pushed and reported go back (the
   * bounce exit; #7449: the hub's interrupt before its kill); this names the
   * first one, so the report is lowered to what was consumed before it.
   */
  onConsumedRewind?: (first: MessageIdentity) => void;
  /** Issue #8037: Claude's own frame: its sign-in was refused, or it answered. */
  onSignInRefused?: (refused: boolean) => void;
  /**
   * Issue #4569: Claude's own frame, and whether the message had no answer yet.
   * True when a usage limit refused it, or (#8233) Claude could not answer it.
   */
  onAssistantFrame?: (frame: SDKMessage, unanswered: boolean) => boolean;
  /**
   * Issue #7449: whether the abort of `signal` is the hub's interrupt before it
   * kills this wrapper. While Claude is in no turn, a message with no answer (not
   * begun, or only empty results) then goes back, so the next wrapper gets it.
   */
  killAhead?: () => boolean;

  // Callbacks
  onSessionFound: (id: string) => void;
  onThinkingChange?: (thinking: boolean) => void;
  // Issue #1469: first-order per-turn context usage (model name + window),
  // sourced from get_context_usage. Replaces the stale system.init onModelResolved.
  onContextUsage?: (usage: {
    resolvedModel: string;
    contextWindowTokens: number;
    contextUsedTokens: number;
    contextPercentage: number;
    contextWindowGuessed?: WindowFlags["contextWindowGuessed"];
    compactsAtSetting?: WindowFlags["compactsAtSetting"];
  }) => void;
  /** Issue #7428: refusals of the 1M option; without it, this process's own. */
  windowRefusals?: WindowRefusals;
  // Issue #6550: Claude Code's stderr marker for a model it does not recognize.
  onUnrecognizedModel?: (model: string, querySource: string | null) => void;
  // Issue #6550 (R7): a system.init model other than the one asked for.
  onModelMismatch?: (launched: string, reported: string) => void;
  // Issue #6171: each MCP server's context cost from the same per-turn reply.
  onMcpContextCosts?: (servers: McpServerUsage[]) => void;
  // Issue #6166: the effort (and model) the Claude process actually applies,
  // read back once per query start via get_settings; `null` = it sends none.
  // Never fires after claudeRemote returns (`queryEnded` drops a late answer).
  onAppliedEffort?: (applied: {
    effort: EffortLevel | null;
    model?: string;
  }) => void;
  // Issue #6166: the SDK query (one Claude process) started, with this effort on
  // its argv, and later ended — so a measurement is tied to the launch it
  // describes and dropped when that process is gone.
  onQueryStart?: (launch: { effort?: string }) => void;
  onQueryEnd?: () => void;
  onMessage: (message: SDKMessage) => void;
  onCompletionEvent?: (message: string) => void;
  onSessionReset?: () => void;
  /**
   * Fires after the SDK Query instance is created. The remote launcher uses
   * this to capture the instance for out-of-band control requests (e.g. the
   * mcp-toggle RPC in issue #1077).
   */
  onQueryCreated?: (query: Query) => void;

  /**
   * Issue #6627: called once, just before the child is ended, so the caller
   * stops handing this query to requests (one sent while the child is being
   * ended fails as claude_exited). Must not throw.
   */
  onQueryEnding?: () => void;

  /**
   * Issue #1442: invoked with the list of attached-file paths present in the
   * message footer that failed to stat()/read at parse time (uploads the server
   * confirmed but whose bytes never reached disk). The remote launcher wires
   * this to the #1078 tool-error toast so the sender is no longer silently
   * fooled into thinking all attachments were delivered.
   */
  onMissingAttachments?: (missingPaths: string[]) => void;

  /**
   * Issue #6617 (Matt 43a / D2-1): the mode this query starts in, read
   * synchronously just before `query()`. The launcher supplies it with the
   * narrowing switch on (the session's live mode); without it the start mode is
   * the pre-#6617 {@link sdkStartPermissionMode} value.
   */
  startPermissionMode?: () => ClaudePermissionMode;
}): Promise<void | "start-over"> {
  const debugPrefix = "[claudeRemote][async-debug]";

  // Issue #6980: where this child's transcripts are, on a test instance; else undefined.
  const configDir = sessionConfigDirOverride(opts.claudeEnvVars);

  // Check if session is valid
  let startFrom = opts.sessionId;
  if (
    opts.sessionId &&
    !claudeCheckSession(opts.sessionId, opts.path, configDir)
  ) {
    startFrom = null;
  }

  // Extract --resume from claudeArgs if present (for first spawn)
  if (!startFrom && opts.claudeArgs) {
    for (let i = 0; i < opts.claudeArgs.length; i++) {
      if (opts.claudeArgs[i] === "--resume") {
        // Check if next arg exists and looks like a session ID
        if (i + 1 < opts.claudeArgs.length) {
          const nextArg = opts.claudeArgs[i + 1];
          // If next arg doesn't start with dash and contains dashes, it's likely a UUID
          if (!nextArg.startsWith("-") && nextArg.includes("-")) {
            startFrom = nextArg;
            logger.debug(
              `[claudeRemote] Found --resume with session ID: ${startFrom}`
            );
            break;
          } else {
            logger.debug(
              "[claudeRemote] Found --resume without session ID - not supported in remote mode"
            );
            break;
          }
        } else {
          logger.debug(
            "[claudeRemote] Found --resume without session ID - not supported in remote mode"
          );
          break;
        }
      }
    }
  }

  // Set environment variables for Claude Code SDK.
  // #1734 (OmniBox Phase 0a, in-path hardening — research code-review #3): the
  // SDK path writes opts.claudeEnvVars (incl. CLAUDE_CODE_OAUTH_TOKEN /
  // CLAUDE_CONFIG_DIR) into the long-lived wrapper process.env and never cleaned
  // up. Capture each touched key's PRIOR value so the outer finally can RESTORE
  // it — preventing a binding var from persisting into a later same-process
  // spawn. (Restoration is stricter than a blind delete: a pre-existing value is
  // put back, an absent key is removed.) Issue #7083 (ruling P8-1): every way
  // out after the mirror (the early returns, a throw from any statement, the
  // query loop's end) restores exactly once, through ONE try/finally that
  // begins at the mirror and ends with the function.
  // Issue #4568: `ANTHROPIC_API_KEY` is never mirrored into the wrapper's own
  // process.env, where every other wrapper child (a web-terminal shell, a hook)
  // would inherit it. An API-key session carries no key in claudeEnvVars at all:
  // Claude Code reads it from the settings-file `apiKeyHelper` (F1).
  // Issue #6647 (R13): nor is `HAPI_SESSION_ID`, the session's own tag. One
  // `hapi acp` process runs several sessions, each with its own tag, so a
  // process-wide write would hand one session's tag to another. Both still
  // reach the child through `bindingEnvVars` below.
  const claudeEnvVarsPrior = new Map<string, string | undefined>();

  // Issue #4568 (F1): set below for a safe-mode API-key session; declared here
  // so restoreRemoteEnv (#7083) can clean it up from any way out.
  let safeModeHelperSettingsPath: string | undefined;

  // #1734 / #7083: put back every process.env key opts.claudeEnvVars overwrote
  // and remove the safe-mode helper file. Run ONLY by the outer finally at the
  // end of this function (ruling P8-1), so it runs exactly once whatever ends
  // the call: a missed restore while the wrapper lives on would let its next
  // call capture the leaked values as "prior".
  const restoreRemoteEnv = (): void => {
    for (const [key, prior] of claudeEnvVarsPrior) {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
    claudeEnvVarsPrior.clear();
    if (safeModeHelperSettingsPath) {
      cleanupHookSettingsFile(safeModeHelperSettingsPath);
      safeModeHelperSettingsPath = undefined;
    }
  };

  // Issue #7083 (ruling P8-1): from the mirror below to the end of the
  // function, every way out runs restoreRemoteEnv exactly once, in the finally
  // that closes this try.
  try {
    if (opts.claudeEnvVars) {
      const mirrored = Object.entries(opts.claudeEnvVars).filter(
        ([key]) =>
          key !== "ANTHROPIC_API_KEY" &&
          key !== "HAPI_SESSION_ID" &&
          // Issue #6918: the agent marker belongs to the agent child only.
          key !== "HAPI_AGENT_CALLER" &&
          // Issue #7988: a start after a reset would inherit it from here.
          key !== ACCOUNT_DIALOG_ENV
      );
      for (const [key] of mirrored) {
        claudeEnvVarsPrior.set(key, process.env[key]);
      }
      mirrored.forEach(([key, value]) => {
        process.env[key] = value;
      });
    }
    process.env.DISABLE_AUTOUPDATER = "1";

    // Issue #4194 (Task 2): the consumed report never reaches the loop as a throw.
    const reportConsumed = (identity: MessageIdentity | undefined): void => {
      try {
        opts.onMessageConsumed?.(identity);
      } catch (error) {
        logger.debug(`${debugPrefix} the consumed report failed`, error);
      }
    };

    // Get initial message
    let initial;
    try {
      initial = await opts.nextMessage();
    } catch (e) {
      if (e instanceof AbortError) {
        logger.debug(`[claudeRemote] Aborted during initial message`);
        return;
      }
      throw e;
    }
    if (!initial) {
      // No initial message - exit
      logger.debug(`${debugPrefix} initial nextMessage returned null; exiting`);
      return;
    }
    logger.debug(`${debugPrefix} initial message acquired`);

    // Issue #7083 (R4): a session whose working folder is gone cannot run the
    // prompt. Checked AFTER the pull (a throw that consumed no message would make
    // the launcher loop spin straight back here) and BEFORE the reset and /clear
    // handling (which would drop the conversation id). An unknown read goes on
    // to the spawn as today. The launcher answers the throw with one chat line
    // and waits for the next message.
    if ((await checkWorkingFolder(opts.path)) === "missing") {
      // Issue #4194: the message is taken and answered with one line, so it is
      // consumed and must not come back after a respawn.
      reportConsumed(initial.identity);
      throw new WorkingFolderMissingError(opts.path); // the outer finally restores
    }

    // Issue #6559 (Task 2, R3): a context reset arrives as ONE item that carries
    // its text. The old conversation ends here and a fresh one starts with that
    // text as its first prompt: no resume id, forced AFTER the --resume scan
    // above (which reads claudeArgs whenever the id is null and would bring the
    // old conversation back), and no fork.
    const resetLaunch = initial.control === "reset";
    if (resetLaunch) {
      opts.onCompletionEvent?.("Context was reset");
      opts.onSessionReset?.();
      startFrom = null;
      delete opts.claudeEnvVars?.[ACCOUNT_DIALOG_ENV]; // #7988: a new conversation
    }

    // Handle special commands
    const specialCommand = parseSpecialCommand(initial.message);

    // Handle /clear command
    if (specialCommand.type === "clear") {
      reportConsumed(initial.identity); // #4194: handled with no push
      if (opts.onCompletionEvent) {
        opts.onCompletionEvent("Context was reset");
      }
      if (opts.onSessionReset) {
        opts.onSessionReset();
      }
      return;
    }

    // Handle /compact command. Issue #7442 (R4): the reader below says from
    // Claude Code's own frames whether the compaction worked.
    let compaction: CompactOutcomeReader | null = null;
    if (specialCommand.type === "compact") {
      logger.debug(
        "[claudeRemote] /compact command detected - will process as normal but with compaction behavior"
      );
      compaction = new CompactOutcomeReader();
      opts.onCompletionEvent?.(COMPACTION_STARTED_LINE);
    }

    // Prepare SDK options
    let mode = initial.mode;

    // Issue #1633: mirror the spawn-time bypass pattern below for --safe-mode.
    // The SDK path builds its own argv (claudeArgs are NOT forwarded), so the
    // flag must be threaded explicitly via the safeMode SDK option. When active,
    // Hapimatic's own injections (hapi MCP, hook settings, hapi allowedTools,
    // system-prompt block) are suppressed — empirically --safe-mode disables
    // CLI-arg MCP servers and settings hooks anyway, while --append-system-prompt
    // SURVIVES and would instruct calls to hapi tools that do not exist.
    const spawnTimeSafeMode = opts.claudeArgs?.includes("--safe-mode") ?? false;
    // Issue #1854: branch spawns carry --fork-session in claudeArgs (the daemon's
    // buildClaudeCommand pushes it when forkSession is requested), but the SDK
    // launcher builds its own typed argv and does NOT forward claudeArgs verbatim
    // — so without this extraction it silently drops --fork-session and the branch
    // shares the parent's claudeSessionId/transcript. Mirror the spawnTimeSafeMode
    // extraction and feed it to the query builder via sdkOptions.forkSession.
    const spawnTimeForkSession =
      !resetLaunch && (opts.claudeArgs?.includes("--fork-session") ?? false);
    const resolvedSystemPrompt = spawnTimeSafeMode
      ? undefined
      : buildSystemPrompt(opts.path, { pinsEnabled: opts.pinsEnabled });
    // R4b (#3748): resolve the custom/append pair so the base prompt (and its
    // Tier-0 block) is injected EXACTLY ONCE — previously folded into BOTH fields,
    // doubling it whenever a customSystemPrompt was set.
    const { customSystemPrompt, appendSystemPrompt } = resolveSdkSystemPrompts(
      initial.mode,
      resolvedSystemPrompt
    );

    // Spawn-time --dangerously-skip-permissions (via --yolo) takes precedence
    // over the web client's message mode. In remote/daemon mode, the SDK is
    // called programmatically — claudeArgs like --dangerously-skip-permissions
    // are not automatically applied to the SDK options the way they are in
    // claudeLocal.ts (where they're passed as subprocess CLI args).
    // Issue #6617: with the narrowing switch on, the spawn-time flag is not
    // consulted at a query start; the launcher's `startPermissionMode` callback
    // is, just before `query()` below. This value stays the switch-off path.
    const effectivePermissionMode = sdkStartPermissionMode(
      opts.claudeArgs,
      initial.mode.permissionMode
    );

    // Issue #4568 (F1): an API-key session's ONLY credential is the
    // `apiKeyHelper` in its settings file. Safe mode drops the hook settings file
    // (#1633), so a safe-mode key session gets a helper-only file instead —
    // `--safe-mode` still honours it (measured on 2.1.280) while hooks stay off.
    // A key session with no binding fails CLOSED: with no helper the child would
    // fall through to the host login. (safeModeHelperSettingsPath is declared
    // above, beside restoreRemoteEnv.)
    if (opts.apiKeyHelperSession) {
      const binding = readBoundApiKeyBinding();
      if (!binding) {
        throw new Error(
          "API-key session has no vault binding — refusing to start without its key"
        );
      }
      if (spawnTimeSafeMode) {
        safeModeHelperSettingsPath = generateApiKeyHelperSettingsFile(binding);
      }
    }

    // Issue #7428: what this start gets so that Claude Code runs the model at the
    // window the live list has. The session's own pick (`initial.mode`) stays.
    const claudePath = getDefaultClaudeCodePath();
    const refusals = opts.windowRefusals ?? processWindowRefusals;
    const launch = await planSdkLaunch({
      command: claudePath,
      model: initial.mode.model,
      childEnv: opts.claudeEnvVars,
      cwd: opts.path,
      refused: refusals.read(),
      signal: opts.signal,
    });

    const sdkOptions: Options = {
      cwd: opts.path,
      resume: startFrom ?? undefined,
      mcpServers: spawnTimeSafeMode ? {} : opts.mcpServers,
      permissionMode: effectivePermissionMode,
      model: launch.model,
      fallbackModel: initial.mode.fallbackModel,
      // Issue #6550: the stderr unrecognized-model marker.
      onUnrecognizedModel: opts.onUnrecognizedModel,
      // Issue #2456: reasoning-effort passthrough → buildClaudeSpawnArgs --effort.
      effort: initial.mode.effort,
      customSystemPrompt,
      appendSystemPrompt,
      allowedTools: spawnTimeSafeMode
        ? initial.mode.allowedTools
        : initial.mode.allowedTools
          ? initial.mode.allowedTools.concat(opts.allowedTools)
          : opts.allowedTools,
      disallowedTools: [
        ...(initial.mode.disallowedTools ?? []),
        "AskUserQuestion",
      ],
      canCallTool: (
        toolName: string,
        input: unknown,
        options: { signal: AbortSignal; ask?: AskFacts }
      ) => opts.canCallTool(toolName, input, mode, options),
      abort: opts.signal,
      pathToClaudeCodeExecutable: claudePath,
      // Issue #7056 (R9): a keyless safe-mode spawn carries the retention key
      // alone, inline and never as a file, while the transcript archive holds
      // it, else nothing. A key session's helper file carries the key itself.
      settingsPath: spawnTimeSafeMode
        ? (safeModeHelperSettingsPath ?? retentionSettingsJson())
        : opts.hookSettingsPath,
      safeMode: spawnTimeSafeMode,
      forkSession: spawnTimeForkSession,
      // Issue #8010: since 2.1.348 `claude -p` stops a plan's conversation under
      // an API key; this flag (2.1.341 or later) lets it go on. A fork needs none.
      allowAccountSwitch:
        opts.apiKeyHelperSession === true &&
        startFrom != null &&
        !spawnTimeForkSession &&
        isVersionAtLeast(launch.running.program?.version, "2.1.341"),
      // Issue #3731 (R1/R2): the EXPLICIT binding set. query() rebuilds the child env
      // from it (buildSdkSpawnEnv) instead of trusting the ambient process.env, which
      // by now is ambient ∪ explicit (the write above) and may carry a stray
      // onboarding token that would override an isolated CLAUDE_CONFIG_DIR.
      // Issue #7428: with the compaction window, when the launch plan adds one.
      bindingEnvVars: launch.env,
      // Issue #4568 (F1): a key session's credential is its settings-file
      // `apiKeyHelper`; query() strips the env credentials that outrank it.
      apiKeyHelperSession: opts.apiKeyHelperSession,
    };

    // Track whether session ID has been found (to avoid duplicate calls)
    let sessionIdFound = false;

    // Issue #1854 regression sentinel (R4): when a fork was requested but the
    // launched session reports the parent's id (startFrom = the --resume target),
    // the fork silently failed — the branch is aliasing the parent's transcript.
    // Log-only (the session is still usable; this is a regression alarm, not a
    // fatal error). Route both onSessionFound call sites through this helper.
    const reportSessionFound = (id: string) => {
      if (spawnTimeForkSession && startFrom && id === startFrom) {
        logger.error(
          `[claudeRemote] FORK SENTINEL: branch reported parent's claudeSessionId ${id} — --fork-session was dropped/ignored (issue #1854)`
        );
      }
      opts.onSessionFound(id);
    };

    // Track thinking state
    let thinking = false;
    const updateThinking = (newThinking: boolean) => {
      if (thinking !== newThinking) {
        thinking = newThinking;
        logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
        if (opts.onThinkingChange) {
          opts.onThinkingChange(thinking);
        }
      }
    };

    // Issue #6550 (R7, X-17): the input text of the turn the next system.init
    // belongs to; a `/` turn's init carries a skill's own model override.
    let turnInputText = initial.message;

    // Push initial message (convert image attachments to base64 content blocks)
    let messages = new PushableAsyncIterable<SDKUserMessage>();
    const initialContent = await buildImageContent(
      initial.message,
      opts.path,
      opts.onMissingAttachments
    );
    messages.push({
      type: "user",
      message: {
        role: "user",
        content: initialContent,
      },
    });
    reportConsumed(initial.identity); // #4194 (Task 2): after the real push

    // Issue #6617 (R1, finding 6617-M2): read the start mode HERE, after the
    // image read above (the one await between the message pull and the query),
    // so a narrowing made during that read still holds. Synchronous, and there is
    // no await from here to onQueryCreated, so the child starts in the mode the
    // screen shows now.
    if (opts.startPermissionMode) {
      sdkOptions.permissionMode = opts.startPermissionMode();
    }

    // Start the loop
    const response = query({
      prompt: messages,
      options: sdkOptions,
    });

    noteRunningLaunch(response, launch.running);

    // Expose Query to the caller (e.g. the remote launcher) so it can dispatch
    // out-of-band control requests such as mcp-toggle. Invoked once per
    // claudeRemote() call; ownership ends when this function returns.
    opts.onQueryCreated?.(response);
    opts.onQueryStart?.({ effort: initial.mode.effort });

    // Bounce detection: track consecutive empty results to detect degenerate sessions
    // (e.g., heavily-compacted sessions that return instant empty results without hitting the API)
    const MAX_CONSECUTIVE_EMPTY_RESULTS = 3;
    let consecutiveEmptyResults = 0;

    // Non-blocking message scheduling (ported from upstream tiann/hapi#354).
    // Decouples user input fetching from the for-await message processing loop
    // so SDK messages (background task notifications, held-back results) are
    // consumed continuously even while waiting for user input.
    let nextMessageFetchInFlight = false;
    let inputEnded = false;
    let nextMessageFetchSeq = 0;
    let streamMessageSeq = 0;
    let resultSeq = 0;

    // Issue #1469: fire get_context_usage once per turn (on the first assistant
    // message, where the query is provably active) to push the first-order model
    // name + context window. Reset on each result (turn boundary).
    let contextUsageNeedsRefresh = true;
    // Issue #7428: a report whose flags waited for the hub never lands on a newer one.
    let usageAsked = 0;
    let usageReported = 0;

    // Issue #6166: read the applied effort once per query start — on the FIRST
    // system/init of this call (init is re-emitted at turn starts). `queryEnded`
    // drops an answer that arrives after this call has returned.
    let appliedEffortRequested = false;
    let queryEnded = false;

    // Issue #6627 (R3): a message that must not go to the child this call is
    // ending goes back to the front of the session queue, for the next child.
    type QueuedMessage = {
      message: string;
      mode: EnhancedMode;
      identity?: MessageIdentity;
      handedBack?: true;
      isolate?: boolean;
      control?: QueueControl;
    };

    // Issue #7428: the message no reply has answered yet, whether the API refused
    // the 1M option in this turn, and whether the next message starts a new child.
    let unreplied: QueuedMessage | null = initial;
    let windowRefused = false;
    let refusedOutright = false; // Issue #8037, #4569: in this turn.
    let startOver = false;

    const handBack = (next: QueuedMessage, why: string): void => {
      try {
        if (!opts.requeueMessage) {
          throw new Error("no requeueMessage was supplied");
        }
        const { handedBack, isolate, control } = next; // #7449: a mark it came with stays
        opts.requeueMessage(next.message, next.mode, next.identity, {
          handedBack,
          isolate,
          control,
        });
        logger.debug(`${debugPrefix} message handed back (${why})`);
      } catch (error) {
        logger.warn(
          `${debugPrefix} a message could not be handed back (${why})`,
          error
        );
      }
    };
    // Issue #4194 (Task 2): a message that was pushed and reported goes back, so
    // the report is lowered to what was consumed before it.
    const rewindConsumed = (first: MessageIdentity | undefined): void => {
      if (!first) return;
      try {
        opts.onConsumedRewind?.(first);
      } catch (error) {
        logger.debug(`${debugPrefix} the consumed rewind failed`, error);
      }
    };
    // Issue #6627: the handling of a fetch that has resolved (its image read and
    // its push or hand-back). The finally waits for it, so a message handed back
    // late never lands behind one the next child has already taken.
    let fetchedInFlight: Promise<void> | null = null;
    // Issue #7449: the last fetch, from its start to its end.
    let lastFetch: Promise<void> = Promise.resolve();
    // Issues #6627, #7449: the messages pushed since the last answer. If the
    // bounce exit follows, they got nothing but empty results (what those are:
    // UnansweredMessages) and go back to the fresh session, the first included.
    // Never a `/compact`: its result is no answer (at most why it did nothing),
    // and it has its own line (#7442). Messages pushed after it here are kept.
    const unanswered = new UnansweredMessages<QueuedMessage>();
    if (!compaction) unanswered.pushed(initial);
    // Issue #7449: Claude has begun a turn that has no result yet. Every frame
    // says so but a `system` one (a hook's, a task's notice), which can come with
    // no turn; `init` does, as the frames after it can lie unread for a while.
    let turnBegun = false;

    const scheduleNextMessage = () => {
      if (nextMessageFetchInFlight || inputEnded) {
        logger.debug(
          `${debugPrefix} scheduleNextMessage skipped ` +
            `(inFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded})`
        );
        return;
      }

      const fetchId = ++nextMessageFetchSeq;
      const startedAt = Date.now();
      nextMessageFetchInFlight = true;
      logger.debug(
        `${debugPrefix} scheduleNextMessage start fetchId=${fetchId}`
      );
      lastFetch = (async () => {
        try {
          const next = await opts.nextMessage();
          if (!next) {
            inputEnded = true;
            messages.end();
            logger.debug(
              `${debugPrefix} nextMessage resolved null fetchId=${fetchId} elapsedMs=${Date.now() - startedAt}; input ended`
            );
            return;
          }
          let handled = (): void => {};
          fetchedInFlight = new Promise<void>(resolve => {
            handled = resolve;
          });
          try {
            // Issue #6627 (R3): a fetch that resolves after the finally began to
            // end the child (inputEnded is set there first) hands its message
            // back, never into the ended child.
            if (inputEnded) {
              handBack(
                next,
                `fetched after the query ended, fetchId=${fetchId}`
              );
              return;
            }
            // Issue #7428: as at a mode change, the message ends this child and
            // starts the next one, which goes without the 1M option.
            if (startOver) {
              inputEnded = true;
              handBack(next, "the next child starts without the 1M option");
              messages.end();
              return;
            }
            // Hapimatic-specific: convert image attachments to base64 content blocks
            const nextContent = await buildImageContent(
              next.message,
              opts.path,
              opts.onMissingAttachments
            );
            if (inputEnded) {
              handBack(
                next,
                `fetched after the query ended, fetchId=${fetchId}`
              );
              return;
            }
            mode = next.mode;
            turnInputText = next.message;
            messages.push({
              type: "user",
              message: { role: "user", content: nextContent },
            });
            unreplied = next;
            reportConsumed(next.identity); // #4194 (Task 2): after the real push
            unanswered.pushed(next);
          } finally {
            fetchedInFlight = null;
            handled();
          }
          logger.debug(
            `${debugPrefix} nextMessage resolved fetchId=${fetchId} elapsedMs=${Date.now() - startedAt} ` +
              `messageLength=${next.message.length} permissionMode=${next.mode.permissionMode}`
          );
        } catch (e) {
          inputEnded = true;
          if (e instanceof AbortError) {
            messages.end();
            logger.debug(
              `${debugPrefix} nextMessage aborted fetchId=${fetchId}`
            );
            return;
          }
          messages.setError(e instanceof Error ? e : new Error(String(e)));
          logger.warn(`${debugPrefix} nextMessage error fetchId=${fetchId}`, e);
        } finally {
          nextMessageFetchInFlight = false;
          logger.debug(
            `${debugPrefix} scheduleNextMessage done fetchId=${fetchId}`
          );
        }
      })();
    };

    // Issue #6627: why the stream loop ended, for the child's end line.
    let exitReason:
      | "aborted-tool"
      | "bounce-reset"
      | "window-refused"
      | "stream-error"
      | "aborted"
      | "stream-ended" = "stream-ended";

    updateThinking(true);
    try {
      logger.debug(`[claudeRemote] Starting to iterate over response`);

      for await (const message of response) {
        streamMessageSeq += 1;
        logger.debug(
          `${debugPrefix} stream message #${streamMessageSeq} type=${message.type} ` +
            `subtype=${"subtype" in message ? String((message as any).subtype) : "n/a"}`
        );
        logger.debugLargeJson(
          `[claudeRemote] Message ${message.type}`,
          message
        );

        // Handle messages
        opts.onMessage(message);
        compaction?.observe(message);
        if (message.type !== "system" || message.subtype === "init") {
          turnBegun = message.type !== "result";
        }

        // Issue #7428: the raw message, because the converter drops the marks.
        if (message.type === "assistant") {
          // Issue #8037: here, because the hub has to hear it no later than that
          // the session is at rest. The line is for a message that Claude had not
          // begun to answer; a background task's own turn has none.
          const refused = signInRefusal(message);
          if (refused !== null) opts.onSignInRefused?.(refused);
          if (refused) {
            refusedOutright = true;
            if (unreplied) opts.onCompletionEvent?.(SIGN_IN_REFUSED_LINE);
          }
          if (opts.onAssistantFrame?.(message, unreplied !== null))
            refusedOutright = true;
          const { suffixedModel } = launch.running;
          if (suffixedModel !== null && isWindowRefusal(message)) {
            launch.running.suffixedModel = null; // once per child
            windowRefused = true;
            refusals.record({
              accountUuid: readBoundAccountUuid(),
              model: suffixedModel,
            });
          } else {
            unreplied = null;
          }
        }

        // Issue #1469: on the first assistant message of each turn, fetch the
        // first-order context usage (model + window) while the query is active.
        // Fire-and-forget — never block the message stream; a no_active_query
        // race is swallowed (retain last-known, no proxy fallback).
        if (
          message.type === "assistant" &&
          contextUsageNeedsRefresh &&
          opts.onContextUsage
        ) {
          contextUsageNeedsRefresh = false;
          const onContextUsage = opts.onContextUsage;
          const onMcpContextCosts = opts.onMcpContextCosts;
          const asked = ++usageAsked;
          void response
            .getTurnContextUsage()
            .then(async ({ usage: u, mcpServers }) => {
              // Issue #6171: the session decides whether this list is new.
              onMcpContextCosts?.(mcpServers);
              // Issue #7428: with the suffix still on the model.
              const { windowIgnored, ...flags } = await reportedWindowFlags(
                launch.running,
                u,
                refusals.read()
              );
              if (queryEnded || asked < usageReported) return;
              usageReported = asked;
              if (windowIgnored && !startOver) {
                noteWindowIgnored(launch.running);
                startOver = opts.requeueMessage !== undefined;
              }
              // Strip the tier suffix (e.g. "claude-opus-4-8[1m]" ->
              // "claude-opus-4-8") so formatModelName matches. The "[" only ever
              // appears as the tier suffix in a model id.
              const bareModel = u.model.includes("[")
                ? u.model.slice(0, u.model.indexOf("["))
                : u.model;
              onContextUsage({
                resolvedModel: bareModel,
                contextWindowTokens: u.maxTokens,
                contextUsedTokens: u.totalTokens,
                contextPercentage: u.percentage,
                ...flags,
              });
            })
            .catch(() => {
              // Idle / no_active_query / transient — retain last-known value.
            });
        }

        // Handle special system messages
        if (message.type === "system" && message.subtype === "init") {
          // Start thinking when session initializes
          updateThinking(true);

          // Issue #6166: read back the effort the process applies (after any env
          // override or model remap). Fire-and-forget and before the session-file
          // wait below, so neither the stream nor the init handling waits on it.
          if (!appliedEffortRequested && opts.onAppliedEffort) {
            appliedEffortRequested = true;
            readBackAppliedEffort(
              response,
              opts.onAppliedEffort,
              () => queryEnded
            );
          }

          const systemInit = message as SDKSystemMessage;

          // Log model resolution for debugging
          logger.debug(
            `[claudeRemote] system.init received - model: ${systemInit.model ?? "undefined"}, session_id: ${systemInit.session_id ?? "undefined"}`
          );

          // Issue #1469: model name + context window are sourced first-order
          // per turn from get_context_usage (see the assistant-message handler
          // above), NOT from this one-time system.init snapshot. The stale-
          // snapshot read was removed here to break the proxy chain.

          // Issue #6550 (R7): a model other than the one asked for is a session
          // error. Before the session-file wait; resolvedModel stays unchanged (D1).
          checkInitModelMismatch({
            launchModel: launch.model,
            fallbackModel: initial.mode.fallbackModel,
            lastSetModel: response.lastSetModel,
            inflightModel: response.inflightModel,
            initModel: systemInit.model,
            turnInputText,
            onModelMismatch: opts.onModelMismatch,
          });

          // Session id is still in memory, wait until session file is written to disk
          // Start a watcher for to detect the session id
          if (systemInit.session_id && !sessionIdFound) {
            logger.debug(
              `[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`
            );
            const projectDir = getProjectPath(opts.path, configDir);
            const found = await awaitFileExist(
              join(projectDir, `${systemInit.session_id}.jsonl`)
            );
            logger.debug(
              `[claudeRemote] Session file found: ${systemInit.session_id} ${found}`
            );
            reportSessionFound(systemInit.session_id);
            sessionIdFound = true;
            logger.debug(
              `[claudeRemote] Session ID found from system.init: ${systemInit.session_id}`
            );
          } else if (!systemInit.session_id) {
            logger.debug(
              "[claudeRemote] system.init message missing session_id - will fallback to result message"
            );
          }
        }

        // Handle result messages
        if (message.type === "result") {
          resultSeq += 1;
          updateThinking(false);
          // Issue #1469: turn boundary — allow the next turn to refresh context usage.
          contextUsageNeedsRefresh = true;

          const resultMsg = message as SDKResultMessage;

          // Structured result logging for debugging
          logger.debug(
            `${debugPrefix} result #${resultSeq} received ` +
              `(nextInFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded}); ` +
              `subtype=${resultMsg.subtype}, ` +
              `api_ms=${resultMsg.duration_api_ms}, cost=$${resultMsg.total_cost_usd}, ` +
              `turns=${resultMsg.num_turns}, error=${resultMsg.is_error}, ` +
              `stop_reason=${resultMsg.stop_reason ?? "null"}, ` +
              `result_length=${resultMsg.result?.length ?? 0}`
          );

          // Issue #2346 (R6): per-turn cache telemetry. Surface the cache_read /
          // cache_creation token counts Hapimatic already receives on the
          // SDKResultMessage so the saving from eliminating the isPlan mode-hash
          // relaunch (Task 6) is MEASURED, not asserted (#1739 gathered these by
          // hand from transcripts; this productionizes the capture). Both usage
          // fields are OPTIONAL and absent on some result subtypes → guard with
          // `?? 0` (an unguarded read logs `undefined` and defeats the measurement).
          // One structured line per result message (turn boundary) — no hot-path cost.
          logger.debug(
            `${debugPrefix} [cache-telemetry] turn=${resultMsg.num_turns} ` +
              `cache_read=${resultMsg.usage?.cache_read_input_tokens ?? 0} ` +
              `cache_creation=${resultMsg.usage?.cache_creation_input_tokens ?? 0} ` +
              `input=${resultMsg.usage?.input_tokens ?? 0} ` +
              `output=${resultMsg.usage?.output_tokens ?? 0} ` +
              `claudeSessionId=${resultMsg.session_id ?? "unknown"}`
          );

          // Bounce detection: `duration_api_ms` (SDKResultMessage) 0 and an empty
          // result. What 0 means is observed (#635, utils/unansweredMessages.ts).
          // Issue #8037: a refused sign-in is an answer, or its message would be
          // handed back at the restart and go out a second time. #4569: a usage
          // limit too.
          const isEmptyBounce =
            !refusedOutright &&
            resultMsg.duration_api_ms === 0 &&
            (!resultMsg.result || resultMsg.result === "");

          if (isEmptyBounce) {
            consecutiveEmptyResults++;
            logger.warn(
              `[claudeRemote] Empty result bounce detected ` +
                `(${consecutiveEmptyResults}/${MAX_CONSECUTIVE_EMPTY_RESULTS}): ` +
                `duration_api_ms=${resultMsg.duration_api_ms}, ` +
                `stop_reason=${resultMsg.stop_reason ?? "null"}, ` +
                `num_turns=${resultMsg.num_turns}`
            );
            // Issue #7449: named here, not at the third one.
            for (const line of unanswered.empty()) {
              logger.warn("[claudeRemote] No answer a second time; not resent");
              opts.onCompletionEvent?.(line);
            }

            if (consecutiveEmptyResults >= MAX_CONSECUTIVE_EMPTY_RESULTS) {
              logger.warn(
                `[claudeRemote] Bounce loop detected — ${consecutiveEmptyResults} consecutive ` +
                  `empty results with 0 API ms. Session is unresponsive. Resetting.`
              );

              if (opts.onCompletionEvent) {
                opts.onCompletionEvent(
                  `Session is unresponsive — Claude returned ${consecutiveEmptyResults} ` +
                    `consecutive empty results with no API activity. ` +
                    `This typically happens with heavily-compacted sessions. ` +
                    `Starting a new session...`
                );
              }

              if (opts.onSessionReset) {
                opts.onSessionReset();
              }

              // Exit claudeRemote; the launcher's outer loop will restart with a
              // fresh session. The finally ends this child first (#6627).
              exitReason = "bounce-reset";
              return;
            }
          } else {
            // Successful result — reset bounce counter
            consecutiveEmptyResults = 0;
            unanswered.answered();
          }

          refusedOutright = false;

          // Fallback: Extract session ID from result message if not found from system.init
          // SDKResultMessage always includes session_id (required field)
          if (!sessionIdFound) {
            if (resultMsg.session_id) {
              logger.debug(
                `[claudeRemote] Session ID found from result message (fallback): ${resultMsg.session_id}`
              );
              const projectDir = getProjectPath(opts.path, configDir);
              const found = await awaitFileExist(
                join(projectDir, `${resultMsg.session_id}.jsonl`)
              );
              logger.debug(
                `[claudeRemote] Session file found (fallback): ${resultMsg.session_id} ${found}`
              );
              reportSessionFound(resultMsg.session_id);
              sessionIdFound = true;
            } else {
              logger.warn(
                "[claudeRemote] No session_id found in result message - this is unexpected"
              );
            }
          }

          // Issue #7428: the API refused the 1M option in this turn. A message
          // that got no reply goes back and starts once more without the option;
          // after a reply or a tool call nothing is sent again.
          if (windowRefused) {
            windowRefused = false;
            startOver = opts.requeueMessage !== undefined;
            if (startOver && unreplied) {
              exitReason = "window-refused";
              return "start-over";
            }
            opts.onCompletionEvent?.(REFUSED_SDK_LINE);
          }
          unreplied = null;

          // Issue #7442 (R4): the compaction's outcome, once. A stop the user
          // asked for has its own line.
          const compactionLine = opts.signal?.aborted
            ? null
            : compaction?.settle(resultMsg);
          if (compactionLine) {
            logger.debug(`[claudeRemote] ${compactionLine}`);
            opts.onCompletionEvent?.(compactionLine);
          }

          // Send ready event
          opts.onReady();
          logger.debug(
            `${debugPrefix} onReady emitted for result #${resultSeq}`
          );

          // Pull next user message without blocking response stream processing.
          // Claude may emit autonomous async messages (e.g. background task notifications)
          // after a result, and we must keep consuming those messages immediately.
          scheduleNextMessage();
        }

        // Handle tool result
        if (message.type === "user") {
          const msg = message as SDKUserMessage;
          if (
            msg.message.role === "user" &&
            Array.isArray(msg.message.content)
          ) {
            for (let c of msg.message.content) {
              if (
                c.type === "tool_result" &&
                c.tool_use_id &&
                opts.isAborted(c.tool_use_id)
              ) {
                logger.debug(
                  "[claudeRemote] Tool aborted, exiting claudeRemote"
                );
                logger.debug(
                  `${debugPrefix} tool aborted via tool_result; exiting stream loop`
                );
                exitReason = "aborted-tool";
                return;
              }
            }
          }
        }
      }
      logger.debug(`${debugPrefix} response stream exhausted`);
      exitReason = "stream-ended";
    } catch (e) {
      if (e instanceof AbortError) {
        exitReason = "aborted";
        logger.debug(`[claudeRemote] Aborted`);
        // Ignore
      } else {
        exitReason = "stream-error";
        logger.debug(`${debugPrefix} response stream error`, e);
        throw e;
      }
    } finally {
      logger.debug(
        `${debugPrefix} finally ` +
          `(streamMessages=${streamMessageSeq}, results=${resultSeq}, nextFetches=${nextMessageFetchSeq}, inputEnded=${inputEnded})`
      );
      // Issue #6627 (R1): end this call's claude child, and confirm it gone,
      // before anything reports the query as over, so the launcher never starts
      // a second child beside it. Every exit comes here: the aborted tool result
      // (each plan approval and denied card), the bounce reset (the exit seen on
      // ms1), a throw from the loop body, an abort, a stream error, the stream's
      // end. inputEnded is set first, so a fetch still in flight hands its
      // message back. Never through opts.signal: the launcher reads an abort as a
      // user stop. end() never throws; the catch only guards against a change.
      inputEnded = true;
      messages.end();
      opts.onQueryEnding?.();
      // The bounce exit: the messages pushed since the last answer got nothing but
      // empty results, so they go back to the queue below. Issue #7449: the same
      // before the hub's kill, unless Claude is in a turn: an interrupt ends
      // the turn it was sent for, and that turn is not run a second time.
      const bounced = exitReason === "bounce-reset";
      const stoppedForKill = opts.signal?.aborted && opts.killAhead?.();
      const goBack =
        bounced || (stoppedForKill && !turnBegun) ? unanswered.takeAll() : [];
      // Issue #4194 (Task 2): these were pushed and reported; lower the report
      // to what was consumed before the first of them. Issue #7449: before the
      // wait for the child (up to 8 s), because a wrapper killed in that wait
      // hands nothing back, and the next one gets only what stands above the
      // report. Nothing is pushed or reported any more (inputEnded).
      const firstReported = goBack.find(
        queued => queued.identity !== undefined
      )?.identity;
      if (firstReported) {
        try {
          opts.onConsumedRewind?.(firstReported);
        } catch (error) {
          logger.debug(`${debugPrefix} the consumed rewind failed`, error);
        }
      }
      // Issue #7428: so does a message the API refused the 1M option for, also when
      // the hub's interrupt cut its turn before the result.
      const refused =
        exitReason === "window-refused" || (windowRefused && stoppedForKill)
          ? unreplied
          : null;
      const refusedBack = refused && !goBack.includes(refused) ? refused : null;
      if (refusedBack) rewindConsumed(refusedBack.identity);
      try {
        await response.end(exitReason);
      } catch (error) {
        logger.warn(
          `[claudeRemote] ending the claude child failed (reason=${exitReason})`,
          error
        );
      }
      // A fetch that resolved before the end began may still be reading images;
      // its hand-back must land before the next child takes a message.
      if (fetchedInFlight) {
        await Promise.race([fetchedInFlight, delay(FETCH_HANDOFF_WAIT_MS)]);
      }
      // Unshifted newest first, so they keep their order.
      for (const queued of [...goBack].reverse()) {
        if (!bounced) handBack(queued, "not begun before the hub's kill");
        else handBack({ ...queued, handedBack: true }, "no answer (bounce)");
      }
      if (refusedBack) handBack(refusedBack, "the API refused the 1M option");
      // Issue #7449: a fetch that still waits on the queue is woken by the
      // first of them, takes the front one and hands it back again. Let it end
      // first, or the next child could take the second one before the first.
      if (
        goBack.length > 0 &&
        opts.requeueMessage &&
        nextMessageFetchInFlight
      ) {
        await Promise.race([lastFetch, delay(FETCH_HANDOFF_WAIT_MS)]);
      }
      // Issue #7442 (R5): Claude ended before the compaction had an outcome,
      // and nobody asked it to stop.
      if (
        compaction?.open &&
        (exitReason === "stream-ended" || exitReason === "stream-error") &&
        !opts.signal?.aborted
      ) {
        opts.onCompletionEvent?.(COMPACTION_UNFINISHED_LINE);
      }
      updateThinking(false);
      queryEnded = true;
      opts.onQueryEnd?.();
    }
    if (startOver) return "start-over";
  } finally {
    // #1734 / #7083 (ruling P8-1): restore process.env for every key
    // opts.claudeEnvVars overwrote, so a binding var (e.g.
    // CLAUDE_CODE_OAUTH_TOKEN) does not persist into a later same-process spawn
    // (research code-review #3), and remove the safe-mode helper file: once,
    // on every way out after the mirror.
    restoreRemoteEnv();
  }
}

/**
 * Issue #6550 (R7): compare one `system.init` model with the models the
 * session may legitimately run (the launch model, the last successful and the
 * in-flight `set_model` target, the fallback), and report a mismatch. The init
 * of a turn whose input starts with `/` is skipped, because it carries a skill's
 * own `model:` override (X-17). Never throws.
 */
export function checkInitModelMismatch(args: {
  launchModel: string | undefined;
  fallbackModel: string | undefined;
  lastSetModel: string | null;
  inflightModel: string | null;
  initModel: string | undefined;
  turnInputText: string;
  onModelMismatch: ((launched: string, reported: string) => void) | undefined;
}): void {
  if (!args.onModelMismatch) return;
  if (args.turnInputText.trimStart().startsWith("/")) return;
  try {
    const mismatch = classifyInitModelMismatch(
      args.launchModel,
      args.lastSetModel,
      args.inflightModel,
      args.initModel,
      args.fallbackModel,
      message => logger.debug(message)
    );
    if (mismatch) args.onModelMismatch(mismatch.launched, mismatch.reported);
  } catch (err) {
    logger.debug(
      `[claudeRemote] model-mismatch check failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
