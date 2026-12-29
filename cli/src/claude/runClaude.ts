// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { readFileSync } from "node:fs";
import { parseCgroupV2Path } from "@/tmux/sessionSlice";
import { logger } from "@/ui/logger";
import { loop } from "@/claude/loop";
import { AgentState, SessionModelMode, type Metadata } from "@/api/types";
import { EnhancedMode, PermissionMode } from "./loop";
import { MessageQueue2 } from "@/utils/MessageQueue2";
import { hashObject } from "@/utils/deterministicJson";
import { extractSDKMetadataAsync } from "@/claude/sdk/metadataExtractor";
import { applyModelInPlace } from "@/claude/applyModelInPlace";
import {
  PermissionModeChangeRefused,
  createPermissionModeAppliers,
} from "@/claude/applyPermissionModeInPlace";
import { permissionNarrowingHolds } from "@/claude/spawnPermissionSeed";
import { SdkRequestError } from "@/claude/sdk/types";
import { readBackAppliedEffort } from "@/claude/claudeRemote";
import { ContextResetActuator } from "@/claude/services/contextResetActuator";
import {
  createSessionRateLimitDetector,
  noAnswerCause,
  usageLimitRecord,
} from "@/claude/services/sessionRateLimitDetector";
import { getEnvironmentInfo } from "@/ui/doctor";
import {
  autoApprovedHapiToolNames,
  startHappyServer,
} from "@/claude/utils/startHappyServer";
import { stopListApplies } from "@/claude/utils/backgroundTaskFiles";
import {
  startHookServer,
  isBlockingPromptNotification,
  type SessionHookData,
} from "@/claude/utils/startHookServer";
import {
  helperMessageMisfit,
  noteId,
  ownSessionFacts,
} from "@/claude/utils/helperMessageFit";
import { resumeSessionIdFromArgs } from "@/claude/utils/resumeArgs";
import { enqueueUserText } from "@/claude/utils/enqueueUserText";
import {
  SIGN_IN_REFUSED,
  SIGN_IN_REFUSED_LINE,
} from "@/claude/utils/signInRefusal";
import { TurnReporter } from "@/claude/utils/turnReporter";
import { createPinStopNudge } from "@/claude/utils/pinStopNudge";
import { configuration } from "@/configuration";
import { makeGitProbe, turnFolder } from "@/claude/utils/gitProbe";
import { resolveActiveLauncher } from "@/claude/launcherDispatch";
import {
  generateHookSettingsFile,
  cleanupHookSettingsFile,
} from "@/claude/utils/generateHookSettings";
import { resolveSessionCompactionEnv } from "@/claude/utils/sessionCompaction";
import { resolveProfileExcludes } from "@/daemon/roleProfiles";
import type { McpSetLaunchPayload, SessionRole } from "@hapi/protocol";
import {
  HAPI_MCP_SERVER_NAME,
  scrubHapiFromDisabledMcps,
} from "@/claude/utils/scrubHapiOnSpawn";
import {
  buildMcpProbeSettings,
  prepareSessionMcpPolicy,
} from "@/claude/utils/mcpSessionPolicy";
import { registerKillSessionHandler } from "./registerKillSessionHandler";
import type { Session } from "./session";
import {
  readBoundAccountUuid,
  readBoundApiKeyBinding,
  resolveEntitledModelForBoundAccount,
  sessionSettingsDir,
} from "@/claude/accountTokenInjection";
import { resolveSpawnModelState } from "@/claude/spawnModelState";
import { adoptRecordedRefusal, noteCompactAt } from "@/claude/modelLaunch";
import { prepareTestInstanceConfigDir } from "@/claude/testInstanceConfigDir";
import { isTestInstanceProcess } from "@/utils/testInstanceProcess";
import {
  resolveInitialPermissionMode,
  spawnPermissionStamp,
} from "@/claude/spawnPermissionSeed";
import { bootstrapSession } from "@/agent/sessionFactory";
import {
  CLEAR_FINISHED_BACKGROUND_META,
  SET_MODEL_META,
  SET_SESSION_CONFIG_META,
} from "@/api/rpc/capabilityMeta";
import {
  createModeChangeHandler,
  createRunnerLifecycle,
  setControlledByUser,
} from "@/agent/runnerLifecycle";
import {
  CLEAR_FINISHED_BACKGROUND_METHOD,
  deriveModelModeFromRaw,
  isModelModeAllowedForFlavor,
  isPermissionModeAllowedForFlavor,
  resolveRawModelForMode,
  stampedMcpSet,
} from "@hapi/protocol";
import type { ModelMode } from "@hapi/protocol/modes";
import { isEffortLevel, type EffortLevel } from "@hapi/protocol/effort";
import {
  applyEffortToMetadata,
  decideEffortOnConfigChange,
} from "@/claude/utils/sessionEffortPin";
import {
  EffortLevelSchema,
  ModelModeSchema,
  PermissionModeSchema,
} from "@hapi/protocol/schemas";

export interface StartOptions {
  model?: string;
  /** The HARD spawn-time posture: set only by `--yolo` /
   *  `--dangerously-skip-permissions` / a terminal `--permission-mode`
   *  (#6400 P1), and it outranks a saved posture. */
  permissionMode?: PermissionMode;
  /** Issue #6400 P1: the hard mode came from a terminal
   *  `--permission-mode` (not bypass), which is no longer forwarded to the
   *  claude child, so the local launcher passes the session's live mode. */
  permissionModeFromFlag?: boolean;
  /** Issue #6218: the starting-mode SEED from `--hapi-permission-mode` (a
   *  non-bypass Claude mode). A saved posture (`metadata.permissionMode`)
   *  outranks it, so a reconnect or daemon recovery of a session the user
   *  switched comes back in the switched mode. */
  spawnPermissionMode?: PermissionMode;
  startingMode?: "local" | "remote";
  shouldStartDaemon?: boolean;
  claudeEnvVars?: Record<string, string>;
  claudeArgs?: string[];
  /** Issue #5348: the end-of-options marker and the ONE prompt argument after it
   *  (`["--", "<prompt>"]`), kept out of `claudeArgs` and appended LAST by the local
   *  launcher at the first spawn only. The parser refuses it on a remote start. */
  claudeTrailingArgs?: string[];
  startedBy?: "daemon" | "terminal";
  /** Issue #1633: session launched with --safe-mode (scaffolding disabled).
   *  Stamped into session metadata so server-side respawns preserve it. */
  safeMode?: boolean;
  /** Issue #1633: explicit model mode from --hapi-model-mode ("sonnet" |
   *  "opus" | "fable") — seeds the model state at startup. */
  modelMode?: string;
  /** Issue #2456: reasoning-effort level from --hapi-effort ("low" | "medium" |
   *  "high" | "xhigh" | "max") — seeds the effort state at startup and is
   *  stamped into metadata so a respawn preserves it. */
  effort?: string;
  /** Issue #6070: the node's pre-fit default effort from
   *  --hapi-node-default-effort — set by the daemon only when the spawn's effort
   *  was DEFAULTED (env / settings / xhigh), never for an explicit body effort.
   *  Stamped as metadata.nodeDefaultEffort so a model switch re-fits the effort. */
  nodeDefaultEffort?: string;
  /** Issue #2456: a specific pinned raw Claude model id from --hapi-raw-model
   *  ("claude-opus-4-6") — takes precedence over modelMode in the currentModel
   *  resolution below (it is already a resolved id, no mode→model mapping). */
  rawModel?: string;
  /** Issue #2155: role-scoped `@`-include profile from --hapi-session-role
   *  ("pm" | "worker" | "researcher" | "closer" | "interactive"). Resolves to
   *  the profile's `claudeMdExcludes` (merged into the hook-settings file) and
   *  is stamped into session metadata so a respawn preserves the role. Always
   *  a validated SessionRole (commands/claude.ts parses via SessionRoleSchema
   *  and drops invalid values before setting this). */
  sessionRole?: SessionRole;
  /** Issue #2626: per-session output-style name from --hapi-output-style
   *  (built-in "default" | "Explanatory" | "Learning", or a custom style).
   *  Injected into the generated --settings file (generateHookSettingsFile —
   *  the single choke point every launcher delivers) and stamped into session
   *  metadata so a respawn preserves it. A --settings scalar `outputStyle` wins
   *  over ~/.claude/settings.local.json (Task 1 spike, Claude Code 2.1.x). */
  outputStyle?: string;
  /** Issue #6171: the MCP set and the server's known names, from
   *  --hapi-mcp-set (commands/claude.ts drops an unreadable value). Becomes
   *  `deniedMcpServers` in the generated --settings file and is stamped into
   *  metadata so a respawn keeps it. */
  mcpSet?: McpSetLaunchPayload;
}

/** `/proc/self/cgroup`'s v2 path, or a reason it is unknown (never throws). */
function readOwnCgroup(): string {
  try {
    return (
      parseCgroupV2Path(readFileSync("/proc/self/cgroup", "utf8")) ??
      "unknown (no cgroup v2 entry)"
    );
  } catch {
    return "unknown (unreadable)";
  }
}

export async function runClaude(options: StartOptions = {}): Promise<void> {
  const workingDirectory = process.cwd();
  const startedBy = options.startedBy ?? "terminal";

  // Log environment info at startup
  logger.debugLargeJson("[START] HAPI process started", getEnvironmentInfo());
  logger.debug(
    `[START] Options: startedBy=${startedBy}, startingMode=${options.startingMode}`
  );
  // #6156 (S3): name this process's cgroup, so a per-session scope that failed to
  // apply (the launch script fails open) shows in the session log.
  logger.info(`[START] cgroup: ${readOwnCgroup()}`);

  // Validate daemon spawn requirements
  if (startedBy === "daemon" && options.startingMode === "local") {
    logger.debug(
      "Daemon spawn requested with local mode - forcing remote mode"
    );
    options.startingMode = "remote";
    // TODO: Eventually we should error here instead of silently switching
    // throw new Error('Daemon-spawned sessions cannot use local/interactive mode');
  }

  // Issue #6980: on a test instance the scrub below writes in the instance's own Claude
  // config folder, and its lock file needs the folder to exist. A folder that cannot be
  // used is left for the launcher, which refuses the session with the reason.
  if (isTestInstanceProcess()) {
    try {
      prepareTestInstanceConfigDir();
    } catch (error) {
      logger.debug("[START] test instance config folder not ready", error);
    }
  }

  // #1347: Remove HAPI_MCP_SERVER_NAME from this project's disabledMcpServers
  // in ~/.claude.json so Claude Code's project-config disable filter does NOT
  // silently drop the --mcp-config injection built below. Non-fatal: spawn
  // proceeds even if the scrub fails (logged at WARN).
  await scrubHapiFromDisabledMcps(workingDirectory);
  // Issue #6171: resolve the MCP set (none = every server, as before), turn its
  // `enableForProject` names on for the project beside the scrub above, and set
  // HAPI_MCP_SET_ENABLED for the Claude child. Never throws.
  const mcpPolicy = await prepareSessionMcpPolicy(
    options.mcpSet,
    workingDirectory
  );

  // Issue #6617 round 5: the launcher is resolved ONCE, here (env > settings >
  // default), and loop() selects the remote launcher from this same value, so
  // the kind here IS the launcher that runs; the D7-1 refusal (`launcherKind`
  // below) keys on it. A `hapi launcher set` after this read changes only later
  // wrappers. #7754: before the bootstrap, because what this program can say of
  // itself when it connects (`keepsWaitingMessages`) hangs on the launcher.
  const activeLauncher = resolveActiveLauncher();
  const activeLauncherKind = activeLauncher.kind;

  const initialState: AgentState = {};
  const { api, session, sessionInfo } = await bootstrapSession({
    flavor: "claude",
    startedBy,
    workingDirectory,
    agentState: initialState,
    safeMode: options.safeMode === true,
    sessionRole: options.sessionRole,
  });
  logger.debug(`Session created: ${sessionInfo.id}`);
  // Issue #7428: a refused 1M option outlives the wrapper that met it.
  await adoptRecordedRefusal(session);

  // Extract SDK metadata in background and update session when ready
  extractSDKMetadataAsync(
    async sdkMetadata => {
      logger.debug(
        "[start] SDK metadata extracted, updating session:",
        sdkMetadata
      );
      try {
        // Update session metadata with tools and slash commands
        session.updateMetadata(currentMetadata => ({
          ...currentMetadata,
          tools: sdkMetadata.tools,
          slashCommands: sdkMetadata.slashCommands,
        }));
        logger.debug("[start] Session metadata updated with SDK capabilities");
      } catch (error) {
        logger.debug("[start] Failed to update session metadata:", error);
        logger.reportCaught(error, {
          category: "claude-metadata-update",
          severity: "warn",
        });
      }
    },
    {
      settings: buildMcpProbeSettings(mcpPolicy),
      // #6800 (ruling P1): the probe runs in the session's own account folder.
      accountUuid: readBoundAccountUuid() ?? undefined,
    }
  );

  // Start HAPI MCP server. This launcher owns an `allowedTools` list, so it may
  // be handed the operator tools (#4450 R7); the server lists them only on an
  // operator host.
  const happyServer = await startHappyServer(session, {
    operatorTools: true,
    // Issue #6559 (Task 5): the arm tool reaches the session's actuator once
    // onSessionReady has attached it.
    getContextReset: () => currentSessionRef.current?.contextReset,
  });
  logger.debug(`[START] HAPI MCP server started at ${happyServer.url}`);

  // Variable to track current session instance (updated via onSessionReady callback)
  const currentSessionRef: { current: Session | null } = { current: null };
  // Issue #6166: after a live (in-place) model switch, read back the effort the
  // process now applies — a per-model settings effort or the new model's
  // supported levels can change it. Fire-and-forget, like the query-start read.
  const rereadAppliedEffort = (): void => {
    const liveQuery = currentSessionRef.current?.getLiveQuery();
    if (!liveQuery) return;
    readBackAppliedEffort(
      liveQuery,
      applied => currentSessionRef.current?.onAppliedEffort(applied),
      // A later answer for a query that has since been replaced is dropped.
      () => currentSessionRef.current?.getLiveQuery() !== liveQuery
    );
  };

  const formatFailureReason = (message: string): string => {
    const maxLength = 200;
    if (message.length <= maxLength) {
      return message;
    }
    return `${message.slice(0, maxLength)}...`;
  };

  // Issue #1611: terminal-attached launchers (pty/tmux) have no SDK message
  // stream to derive Claude's thinking state from, so the web session status dot
  // stays stuck. Derive `thinking` from UserPromptSubmit/Stop lifecycle hooks
  // instead. Scoped to non-sdk launchers so the sdk launcher's existing
  // stream-driven thinking is NOT double-driven (R5): `activeLauncherKind`,
  // resolved before the bootstrap above.
  // Issue #6617 (R8, Task 6b): the narrowing switch this wrapper runs with. A
  // running wrapper keeps the value it started with, so this line, with
  // `hapi daemon status` for new wrappers, is how a node reads back which value
  // is live.
  logger.info(
    `permission narrowing holds: ${permissionNarrowingHolds() ? "on" : "off"} (HAPI_PERMISSION_NARROWING_HOLDS=${process.env.HAPI_PERMISSION_NARROWING_HOLDS ?? "unset"})`
  );

  // #1613: Record the launcher kind resolved for THIS spawn onto session
  // metadata, FROZEN for the session's lifetime. Later `hapi launcher set`
  // changes to the global default do NOT retroactively alter a running
  // session's launcher, so the web UI shows the viewed session's actual
  // launcher rather than the global default the footer badge reflects.
  // Reuses #1611's already-resolved `activeLauncherKind` (same value).
  // Issue #2434: stamp the DURABLE model pin in the SAME metadata write as
  // launcherKind — deliberately atomic with it.
  //
  // 🔴 This MUST be written CLI-side, not server-side. `updateMetadata` builds
  // the new blob from the CLI's LOCALLY CACHED `this.metadata` (apiSession.ts),
  // so a server-side write racing this one is silently clobbered: the launcherKind
  // stamp spreads a cached base that predates it. A server-side spawn-time write
  // was tried first and lost this race every time — `metadata.modelMode` came back
  // null while `metadata.launcherKind` landed. Folding the pin into THIS call makes
  // the two fields one atomic write, which is exactly why safeMode / launcherKind /
  // sessionRole are all stamped here too.
  //
  // `"default"` is never stored — it is the ABSENCE of a pin, and storing it would
  // make respawn paths thread `--hapi-model-mode default`, shadowing the #1506
  // entitled-model resolution.
  //
  // 🔴 Issue #2456: this durable write is DEFERRED to just after the spawn-pin
  // computation below (see the write site tagged "durable launcher + model pin
  // stamp"). `updateMetadata` runs its mutator inside an `AsyncLock` — even when
  // uncontended, `await lock()` yields a microtask, so the mutator does NOT run
  // here; it runs at the NEXT `await` (the `startHookServer` call just below),
  // which is BEFORE `spawnModelModePin` / `spawnEffortPin` / `spawnRawModelPin`
  // are assigned (~line 380). Stamping here wrote `launcherKind` but silently
  // dropped all three pins (they were still `undefined`) — the durable respawn
  // metadata came back with no model/effort pin.

  // Issue #6455: the Pins nudge answers Claude Code's Stop hook. Stop fires for
  // every launcher, so this is not scoped to non-sdk ones. With the Pins gate
  // closed there is no callback and the Stop branch is unchanged; a safe-mode
  // session has no hook settings, so no Stop hook and no nudge.
  const pinNudge =
    happyServer.pinsEnabled === true
      ? createPinStopNudge({
          selfSessionId: session.sessionId,
          serverUrl: configuration.serverUrl,
          getCliApiToken: () => configuration.cliApiToken,
        })
      : null;

  // Issue #7854: what a message says about the session is held against the
  // session's own facts. These are its wrapper's, as it was started.
  const wrapperFacts = {
    resumeId: resumeSessionIdFromArgs(options.claudeArgs),
    launcherKind: activeLauncherKind,
    startedAtMs: Date.now(),
    branch: options.claudeArgs?.includes("--fork-session"),
    pickedIds: new Set<string>(),
  };
  // Start Hook server for receiving Claude session notifications
  const hookServer = await startHookServer({
    misfit: data =>
      helperMessageMisfit(
        data,
        ownSessionFacts(currentSessionRef.current, wrapperFacts)
      ),
    onSessionHook: (sessionId, data) => {
      logger.debug(`[START] Session hook received: ${sessionId}`, data);

      const currentSession = currentSessionRef.current;
      if (currentSession) {
        const previousSessionId = currentSession.sessionId;
        if (previousSessionId !== sessionId) {
          logger.debug(
            `[START] Claude session ID changed: ${previousSessionId} -> ${sessionId}`
          );
          currentSession.onSessionFound(sessionId);
        }
      }
    },
    onThinkingChange:
      activeLauncherKind === "sdk"
        ? undefined
        : (thinking: boolean) => {
            currentSessionRef.current?.onThinkingChange(thinking);
          },
    // Issue #1653: a TUI prompt (permission ask, etc.) is invisible to the web
    // chat under the tmux/pty launchers. Scoped to non-sdk launchers exactly
    // like onThinkingChange (the sdk launcher surfaces prompts through its own
    // can_use_tool channel). The message-class filter
    // (isBlockingPromptNotification) is the single source of truth: only a
    // genuinely TUI-blocking prompt sets the banner; everything else (e.g.
    // idle_prompt) clears it (R4 — no false positives).
    onNotification:
      activeLauncherKind === "sdk"
        ? undefined
        : (data: SessionHookData) => {
            const currentSession = currentSessionRef.current;
            if (!currentSession) {
              return;
            }
            if (isBlockingPromptNotification(data)) {
              const message =
                typeof data.message === "string" && data.message.length > 0
                  ? data.message
                  : "Claude is waiting for input in the terminal";
              currentSession.setBlockedOnTuiPrompt({
                message,
                since: Date.now(),
              });
            } else {
              currentSession.setBlockedOnTuiPrompt(null);
            }
          },
    // Issue #1664 (epic #1662, Sub B): open/finalize a turn row on the shared
    // hook boundary. CRITICAL — unlike onThinkingChange/onNotification above,
    // these are NOT scoped to non-sdk: the hook settings file is passed to ALL
    // launchers and the UserPromptSubmit/Stop hooks fire for the sdk launcher
    // too, so turns must be recorded uniformly. The reporter (attached to the
    // session in onSessionReady) owns idempotency + the monotonic clock.
    onTurnOpen: (data: SessionHookData) => {
      pinNudge?.onTurnOpen();
      const current = currentSessionRef.current;
      // #8037: a background helper's report comes through this hook too.
      const report = String(data.prompt).includes("<task-notification>");
      if (current) current.promptUnanswered = !report;
      const [cwd, gitCwd] = turnFolder(workingDirectory, data.cwd);
      currentSessionRef.current?.turnReporter?.open({
        ccSessionId: data.session_id ?? data.sessionId,
        cwd,
        gitCwd,
        transcriptPath: data.transcript_path,
      });
    },
    onTurnFinalize: (data: SessionHookData) => {
      currentSessionRef.current?.setSignInRefused(false); // #8037: Claude answered
      currentSessionRef.current?.setNoAnswer(null); // #8219
      currentSessionRef.current?.turnReporter?.finalize("completed", {
        ccSessionId: data.session_id ?? data.sessionId,
        transcriptPath: data.transcript_path,
      });
    },
    // Issue #4684: a turn that Claude gave up on. Terminal launchers alone, as
    // the hook is registered for them alone.
    onTurnFail:
      activeLauncherKind === "sdk"
        ? undefined
        : (data: SessionHookData) => {
            const current = currentSessionRef.current;
            current?.turnReporter?.finalize("errored", {
              ccSessionId: data.session_id ?? data.sessionId,
              transcriptPath: data.transcript_path,
            });
            if (!current) return;
            // Issue #8037: before `thinking` falls. The line is for a prompt that
            // Claude had not begun to answer (`onTurnOpen`); one out of its own
            // queue comes with no hook and gets none. At the terminal he reads
            // Claude's words.
            if (data.error === SIGN_IN_REFUSED) {
              current.setSignInRefused(true);
              if (current.promptUnanswered && current.mode === "remote") {
                const message = SIGN_IN_REFUSED_LINE;
                current.client.sendSessionEvent({ type: "message", message });
              }
            }
            // Issue #4569: a usage limit, in the same words as the transcript's
            // record of it, which is read later. At this moment, because the half
            // answer from before it comes later too.
            const limit = usageLimitRecord(
              data.error,
              { content: data.last_assistant_message },
              { timestamp: new Date().toISOString() }
            );
            if (limit) {
              createSessionRateLimitDetector(current).processMessage(
                limit,
                current.sessionId,
                current.promptUnanswered && current.mode === "remote"
              );
            }
            // Issue #8219: Claude could not answer, or (null) it did.
            current.setNoAnswer(noAnswerCause(data, limit !== null));
            current.promptUnanswered = false;
          },
    onStopDecision: pinNudge ? data => pinNudge.onStop(data) : undefined,
    // Issue #7774: Claude's full list of what runs in the background.
    onBackgroundTasks: tasks => {
      const current = currentSessionRef.current;
      if (current && stopListApplies(activeLauncherKind, current.mode))
        current.backgroundAgentTracker.onStopTasks(tasks);
    },
  });
  logger.debug(`[START] Hook server started on port ${hookServer.port}`);

  // Issue #2155: merge the role profile's `claudeMdExcludes` into the single
  // hook-settings `--settings` file (ruling D3). Skip the merge under safe-mode
  // — the launchers already drop this settings file entirely for safe-mode
  // sessions (claudeRemote.ts settingsPath:undefined; the terminal launchers
  // gate the `--settings` push on `!safeMode`), so V4 (safeMode + role →
  // --safe-mode present, no excludes) holds for free. A null/unknown role or a
  // missing profile file yields [] → no key → the full stack (fail-open, R3).
  const profileExcludes =
    options.safeMode === true
      ? []
      : resolveProfileExcludes(options.sessionRole);
  // Issue #2626: inject the per-session output style into the SAME --settings
  // file (fail-open — generateHookSettingsFile omits the key when outputStyle
  // is undefined, R2). options.outputStyle arrives via
  // the --hapi-output-style argv hop (commands/claude.ts → StartOptions).
  // Issue #4568 (F1): an API-key session's settings file names its
  // `apiKeyHelper` (vault id + mask, never the key); the launcher verifies the
  // binding before the first turn.
  // Issue #6171: the MCP set's deny list and connector switch ride the same
  // file. Safe mode drops this file, and the server refuses a set in safe mode.
  // Issue #6570: the node's compact-at value rides it too, as the file's `env`
  // block (R6). Safe mode drops the file anyway (#1633), so it is skipped there.
  // The value is read once here: a running process keeps the value it started
  // with, and a changed preference reaches new and restarted sessions only.
  // Issue #7428: the launch step of every child goes by this read as well.
  const compactAt = resolveSessionCompactionEnv();
  noteCompactAt(compactAt !== null);
  const compactionEnv =
    options.safeMode === true ? undefined : (compactAt ?? undefined);
  const hookSettingsPath = generateHookSettingsFile(
    hookServer.port,
    hookServer.token,
    {
      userConfigDir: sessionSettingsDir(),
      claudeMdExcludes: profileExcludes,
      outputStyle: options.outputStyle,
      apiKeyBinding: readBoundApiKeyBinding() ?? undefined,
      mcpPolicy,
      env: compactionEnv,
      stopFailure: activeLauncherKind !== "sdk",
    }
  );
  logger.debug(
    `[START] Generated hook settings file: ${hookSettingsPath}` +
      (profileExcludes.length > 0
        ? ` (role "${options.sessionRole}" → ${profileExcludes.length} claudeMdExcludes)`
        : "")
  );

  // Print log file path
  const logPath = logger.logFilePath;
  logger.infoDeveloper(`Session: ${sessionInfo.id}`);
  logger.infoDeveloper(`Logs: ${logPath}`);

  const lifecycle = createRunnerLifecycle({
    session,
    logTag: "claude",
    stopKeepAlive: () => currentSessionRef.current?.stopKeepAlive(),
    onAfterClose: () => {
      happyServer.stop();
      hookServer.stop();
      cleanupHookSettingsFile(hookSettingsPath);
    },
  });

  lifecycle.registerProcessHandlers();
  registerKillSessionHandler(
    session.rpcHandlerManager,
    lifecycle.cleanupAndExit
  );

  // Set initial agent state
  const startingMode =
    options.startingMode ?? (startedBy === "daemon" ? "remote" : "local");
  setControlledByUser(session, startingMode);

  // Import MessageQueue2 and create message queue
  const messageQueue = new MessageQueue2<EnhancedMode>(mode =>
    // Issue #2346: `isPlan` is intentionally NOT hashed (was here pre-#2346). A
    // permission-mode-only change is now delivered to the live query IN-PLACE via
    // the set_permission_mode control_request (applyPermissionModeInPlace + the
    // set-session-config wiring), so it must NOT force a query relaunch — that
    // eliminated relaunch is this issue's perf win. The ExitPlanMode approval
    // flow keeps its relaunch via an explicit `isolate` trigger on
    // PLAN_FAKE_RESTART (permissionHandler), NOT via this hash. The remaining 7
    // fields still legitimately relaunch: model/fallbackModel/effort change the
    // spawn argv; the prompt/tool fields change request assembly.
    hashObject({
      model: mode.model,
      fallbackModel: mode.fallbackModel,
      // Issue #2456: include effort so a mid-session effort switch changes the
      // mode hash → MessageQueue2 re-spawns the SDK query with the new --effort.
      effort: mode.effort,
      customSystemPrompt: mode.customSystemPrompt,
      appendSystemPrompt: mode.appendSystemPrompt,
      allowedTools: mode.allowedTools,
      disallowedTools: mode.disallowedTools,
    })
  );

  // Round 11 (epic #3285): a saved permission posture (metadata.permissionMode
  // — stamped at spawn (#6218), by set-session-config on a live change, or
  // staged by the disconnected Session Configuration save) seeds the initial
  // mode of a respawn, so "save Plan while disconnected → reconnect" comes back
  // IN plan mode from the first message. Precedence (#6218): a spawn-time --yolo
  // (options.permissionMode = bypassPermissions) > the saved posture > the
  // --hapi-permission-mode seed (options.spawnPermissionMode); an
  // invalid/foreign pin is ignored.
  const pinnedPermissionParse = PermissionModeSchema.safeParse(
    session.getMetadata()?.permissionMode
  );
  const pinnedPermissionMode: PermissionMode | undefined =
    pinnedPermissionParse.success &&
    isPermissionModeAllowedForFlavor(pinnedPermissionParse.data, "claude")
      ? (pinnedPermissionParse.data as PermissionMode)
      : undefined;
  const initialPermissionMode: PermissionMode | undefined =
    resolveInitialPermissionMode({
      hard: options.permissionMode,
      saved: pinnedPermissionMode,
      seed: options.spawnPermissionMode,
    });
  // Forward messages to the queue
  let currentPermissionMode: PermissionMode =
    initialPermissionMode ?? "default";
  // Issue #3616: resolve the entitled-account pin FIRST, then seed the model
  // state via the pure `resolveSpawnModelState` helper (Shape B extraction of
  // the former inline seeding + #1506 block). Hoisting the resolve ABOVE the
  // seeding — before ANY RPC handler is registered, and with no top-level await
  // between here and the loop() call — folds the #1506 entitled decision into
  // the helper's `!currentModel` test and closes the deferred-clobber race the
  // old in-line #1506 block (formerly below the RPC handlers, keyed on the
  // display mode) carried. The helper is unit-tested in spawnModelState.test.ts
  // (runClaude has no test seam of its own).
  const entitledModel = await resolveEntitledModelForBoundAccount();
  const seededModel = resolveSpawnModelState(
    {
      model: options.model,
      rawModel: options.rawModel,
      modelMode: options.modelMode,
    },
    entitledModel
  );
  let currentModel = seededModel.currentModel; // Track current model state
  // Issue #2456: the specific pinned raw Claude model id (--hapi-raw-model),
  // captured for the durable stamp. It ALWAYS stays the BARE catalog id.
  const spawnRawModelPin = seededModel.spawnRawModelPin;
  // Issue #2456: track the current specific raw-model pin (mutated below by
  // set-session-config's "More models" branch), seeded from the spawn pin.
  let currentRawModel: string | undefined = seededModel.currentRawModel;
  // Issue #2434: the VALIDATED spawn-time model-mode pin for the durable stamp.
  // (Issue #2438: the assignment just below MUST remain textually BEFORE the
  // durable updateMetadata stamp reads the pin into metadata.modelMode — the
  // #2438 source-order guard asserts that byte order. This comment deliberately
  // avoids the two exact guarded tokens so the guard's indexOf lands on the real
  // code, not on this comment.)
  const spawnModelModePin = seededModel.spawnModelModePin;
  // Issue #1633: display model-mode; the entitled branch (inside the helper)
  // sets it to "opus" for display only.
  let currentModelMode: SessionModelMode = seededModel.currentModelMode;
  // Issue #3616/#1506: debug trace when the entitled pin was applied — i.e. no
  // explicit pick was supplied (no rawModel pin, no model-mode pin) and the
  // helper folded in the entitled default. Moved here from the removed in-line
  // #1506 block below.
  if (
    entitledModel &&
    currentModel === entitledModel &&
    !spawnRawModelPin &&
    !spawnModelModePin
  ) {
    logger.debug(
      `[START] Issue #1506: pinned entitled model for bound account -> ${entitledModel}`
    );
  }
  // Issue #2456: track the reasoning-effort level. Seeded from --hapi-effort;
  // updated by set-session-config. `spawnEffortPin` is the validated value for
  // the durable metadata stamp (undefined when absent/invalid). Orthogonal to
  // model resolution, so it stays here (not in the model-state helper).
  let currentEffort: EffortLevel | undefined;
  let spawnEffortPin: EffortLevel | undefined;
  if (options.effort) {
    const parsedEffort = EffortLevelSchema.safeParse(options.effort);
    if (parsedEffort.success) {
      currentEffort = parsedEffort.data;
      spawnEffortPin = parsedEffort.data;
    }
  }
  // Issue #6070: the node default this session's effort follows (present ⇒ the
  // effort was defaulted, so a model switch re-fits it). A defaulted spawn carries
  // it as --hapi-node-default-effort: a fresh spawn, or (#6166) a resume that
  // named no effort. A respawn that re-threads its recorded effort carries no
  // flag, and the marker comes from the stored metadata (`/cli/sessions` returns
  // the existing record for a known tag). An explicit effort pick clears it
  // (set-session-config below).
  const spawnNodeDefaultEffortPin: EffortLevel | undefined = isEffortLevel(
    options.nodeDefaultEffort
  )
    ? options.nodeDefaultEffort
    : undefined;
  const storedNodeDefaultEffort = session.getMetadata()?.nodeDefaultEffort;
  let currentNodeDefaultEffort: EffortLevel | undefined =
    spawnNodeDefaultEffortPin ??
    (isEffortLevel(storedNodeDefaultEffort)
      ? storedNodeDefaultEffort
      : undefined);

  // 🔴 Durable launcher + model pin stamp (moved here from above — issue #2456).
  // Stamps launcherKind (#1613) + the spawn model/effort/rawModel pins (#2434/
  // #2456) in ONE atomic CLI-side `updateMetadata` write, so server-side respawn
  // paths (model switch, account switch, reconnect) re-thread the pin. It MUST
  // run AFTER `spawnModelModePin` / `spawnEffortPin` / `spawnRawModelPin` are
  // assigned (just above) — writing it before they exist dropped them silently
  // (the mutator runs deferred in an AsyncLock microtask; see the note above the
  // startHookServer call). It MUST be CLI-side, not server-side: `updateMetadata`
  // rebuilds the blob from the CLI's LOCALLY CACHED metadata, so a racing
  // server-side write is silently clobbered (measured: modelMode came back null
  // while launcherKind landed). `"default"` is never stored — absence = no pin.
  session.updateMetadata(currentMetadata => ({
    ...currentMetadata,
    launcherKind: activeLauncherKind,
    // Issue #6918 (R10): this wrapper sets HAPI_AGENT_CALLER in its agent child,
    // so a header-less spawn under it can be decided not-from-parent.
    agentCallerMarker: true,
    // Issue #4877 item 1: a respawn reattaches to the stored record, whose
    // cached `hostPid` is the killed runner's; stamp this process's own.
    hostPid: process.pid,
    ...(spawnModelModePin && spawnModelModePin !== "default"
      ? { modelMode: spawnModelModePin }
      : {}),
    ...(spawnEffortPin ? { effort: spawnEffortPin } : {}),
    // Issue #6070: the pre-fit node default (only on a defaulted spawn — fresh,
    // or a resume that named no effort, #6166; a respawn that re-threads its
    // recorded effort keeps the stored marker through the spread above).
    ...(spawnNodeDefaultEffortPin
      ? { nodeDefaultEffort: spawnNodeDefaultEffortPin }
      : {}),
    ...(spawnRawModelPin ? { rawModel: spawnRawModelPin } : {}),
    // Issue #2626: stamp the per-session output style CLI-side in the SAME
    // atomic write (same clobber-race rationale as the model pins) so the
    // server-side respawn paths (model/account switch, reconnect) re-source it
    // from metadata.outputStyle. Absence = no key = default (fail-open).
    ...(options.outputStyle ? { outputStyle: options.outputStyle } : {}),
    // Issue #6171: stamp the MCP set in the same atomic write so every respawn
    // re-sources it. Stamped explicitly for `all` too (a spread cannot clear an
    // older `only`); `enableForProject` is single-use and never stamped. No set
    // leaves any stored value alone, which a resume then keeps. Stamped only
    // when its policy applied: when it could not, the session starts every
    // server, and the record must not claim a set (#6171 review CLI-5).
    ...(options.mcpSet && mcpPolicy
      ? { mcpSet: stampedMcpSet(options.mcpSet.set) }
      : {}),
    // Issue #6218 (absorbs #5353 R3): stamp the posture the session STARTS in, in
    // the same atomic CLI-side write, so every server respawn (reconnect, account
    // switch, token-refresh restart, relaunch, config restart, branch) derives its
    // `yolo` from it instead of relaunching in bypass. A posture already saved
    // (a respawn, or a disconnected save) is kept by the spread above.
    ...spawnPermissionStamp(pinnedPermissionMode, initialPermissionMode),
  }));
  let currentFallbackModel: string | undefined = undefined; // Track current fallback model
  let currentCustomSystemPrompt: string | undefined = undefined; // Track current custom system prompt
  let currentAppendSystemPrompt: string | undefined = undefined; // Track current append system prompt
  let currentAllowedTools: string[] | undefined = undefined; // Track current allowed tools
  let currentDisallowedTools: string[] | undefined = undefined; // Track current disallowed tools

  const syncSessionModes = () => {
    const sessionInstance = currentSessionRef.current;
    if (!sessionInstance) {
      return;
    }
    sessionInstance.setPermissionMode(currentPermissionMode);
    sessionInstance.setModelMode(currentModelMode);
    // Issue #1608: keep the launcher's entitled-pin discriminator in sync with
    // the CURRENT effective spawn model. `currentModel` is "opus[1m]" at
    // entitled-default startup (set by the #1506 block) and becomes
    // "sonnet"/"opus"/undefined after a mid-session set-session-config switch.
    // Unlike currentModelMode (overloaded to "opus" for display above), this
    // preserves the "[1m]" alias the launcher keys off to distinguish an
    // entitled pin from an explicit user selection.
    sessionInstance.setModel(currentModel, activeLauncherKind === "sdk");
    // Issue #2456: keep the session's effort carrier current so the keepAlive
    // tick reports the live effort and the launcher's --effort derivation is fresh.
    sessionInstance.setEffort(currentEffort);
    // Composer-chip pin integrity: keep the raw-model pin on the keepAlive
    // carrier too, so the server's ephemeral `session.rawModel` self-heals
    // after a record rebuild (and a cleared pin propagates as `null`).
    sessionInstance.setRawModel(currentRawModel);
    logger.debug(
      `[loop] Synced session modes for keepalive: permissionMode=${currentPermissionMode}, modelMode=${currentModelMode}, model=${currentModel}, effort=${currentEffort ?? "none"}, rawModel=${currentRawModel ?? "none"}`
    );
  };

  // Issue #6617 (D4 g3-1, g2-1, D1-1, D7-1): the applier below and a RECORD-ONLY
  // twin now come from `createPermissionModeAppliers`, over runClaude's own
  // state. `record` is what a permission card and a plan approval call (through
  // the Session); `apply` adds the tmux/pty refusal and the bounded live switch.
  // With the narrowing switch off, `apply` is the #2346 applier described next,
  // line for line.
  // Issue #2346 (ruling D2, Task 5): ONE in-place permission-mode applier, shared
  // by BOTH callers — the EXISTING set-session-config permissionMode branch (the
  // product's only real mode path) and the new launcher-registered
  // "set-permission-mode" RPC (published onto the Session below so the launcher
  // reaches it without threading a callback through the loop). Mirrors #2256's
  // set-model live wiring: resync the durable + display state FIRST (so a respawn
  // and the keepalive see the new mode), THEN reach the LIVE query out-of-band via
  // set_permission_mode. Non-sdk launchers / pre-launch / post-teardown never
  // publish the live-query accessor → getLiveQuery() is null → method "config"
  // (the durable pin is the record; the mode takes effect on the next spawn).
  // Throws on a live-query failure — callers decide whether to swallow (the
  // set-session-config branch, whose other fields already applied) or shape it
  // (the new RPC, via the service's error mapping).
  const { record: recordPermissionMode, apply: applyPermissionModeInPlace } =
    createPermissionModeAppliers({
      getCurrentMode: () => currentPermissionMode,
      setCurrentMode: mode => {
        currentPermissionMode = mode;
      },
      // Round 11 (epic #3285) durable pin — same write the set-session-config
      // permissionMode branch did inline before #2346 folded it into this applier.
      saveMode: mode =>
        session.updateMetadata(currentMetadata => ({
          ...currentMetadata,
          permissionMode: mode,
        })),
      sync: syncSessionModes,
      getSession: () => currentSessionRef.current,
      postMessage: text =>
        session.sendSessionEvent({ type: "message", message: text }),
      sendEvent: event => session.sendSessionEvent(event),
      log: {
        info: message => logger.info(message),
        warn: message => logger.warn(message),
      },
      launcherKind: activeLauncherKind,
    });
  session.onUserMessage((message, frame) => {
    const sessionPermissionMode =
      currentSessionRef.current?.getPermissionMode();
    if (
      sessionPermissionMode &&
      isPermissionModeAllowedForFlavor(sessionPermissionMode, "claude")
    ) {
      currentPermissionMode = sessionPermissionMode as PermissionMode;
    }
    const messagePermissionMode = currentPermissionMode;
    const messageModel = currentModel;
    // Issue #2456: effort is session-level (changed only via set-session-config,
    // never per-message like fallbackModel), so it is captured directly from the
    // current state without a message.meta override branch.
    const messageEffort = currentEffort;
    logger.debug(
      `[loop] User message received with permission mode: ${currentPermissionMode}, model: ${currentModelMode}`
    );

    // Resolve custom system prompt - use message.meta.customSystemPrompt if provided, otherwise use current
    let messageCustomSystemPrompt = currentCustomSystemPrompt;
    if (message.meta?.hasOwnProperty("customSystemPrompt")) {
      messageCustomSystemPrompt = message.meta.customSystemPrompt || undefined; // null becomes undefined
      currentCustomSystemPrompt = messageCustomSystemPrompt;
      logger.debug(
        `[loop] Custom system prompt updated from user message: ${messageCustomSystemPrompt ? "set" : "reset to none"}`
      );
    } else {
      logger.debug(
        `[loop] User message received with no custom system prompt override, using current: ${currentCustomSystemPrompt ? "set" : "none"}`
      );
    }

    // Resolve fallback model - use message.meta.fallbackModel if provided, otherwise use current fallback model
    let messageFallbackModel = currentFallbackModel;
    if (message.meta?.hasOwnProperty("fallbackModel")) {
      messageFallbackModel = message.meta.fallbackModel || undefined; // null becomes undefined
      currentFallbackModel = messageFallbackModel;
      logger.debug(
        `[loop] Fallback model updated from user message: ${messageFallbackModel || "reset to none"}`
      );
    } else {
      logger.debug(
        `[loop] User message received with no fallback model override, using current: ${currentFallbackModel || "none"}`
      );
    }

    // Resolve append system prompt - use message.meta.appendSystemPrompt if provided, otherwise use current
    let messageAppendSystemPrompt = currentAppendSystemPrompt;
    if (message.meta?.hasOwnProperty("appendSystemPrompt")) {
      messageAppendSystemPrompt = message.meta.appendSystemPrompt || undefined; // null becomes undefined
      currentAppendSystemPrompt = messageAppendSystemPrompt;
      logger.debug(
        `[loop] Append system prompt updated from user message: ${messageAppendSystemPrompt ? "set" : "reset to none"}`
      );
    } else {
      logger.debug(
        `[loop] User message received with no append system prompt override, using current: ${currentAppendSystemPrompt ? "set" : "none"}`
      );
    }

    // Resolve allowed tools - use message.meta.allowedTools if provided, otherwise use current
    let messageAllowedTools = currentAllowedTools;
    if (message.meta?.hasOwnProperty("allowedTools")) {
      messageAllowedTools = message.meta.allowedTools || undefined; // null becomes undefined
      currentAllowedTools = messageAllowedTools;
      logger.debug(
        `[loop] Allowed tools updated from user message: ${messageAllowedTools ? messageAllowedTools.join(", ") : "reset to none"}`
      );
    } else {
      logger.debug(
        `[loop] User message received with no allowed tools override, using current: ${currentAllowedTools ? currentAllowedTools.join(", ") : "none"}`
      );
    }

    // Resolve disallowed tools - use message.meta.disallowedTools if provided, otherwise use current
    let messageDisallowedTools = currentDisallowedTools;
    if (message.meta?.hasOwnProperty("disallowedTools")) {
      messageDisallowedTools = message.meta.disallowedTools || undefined; // null becomes undefined
      currentDisallowedTools = messageDisallowedTools;
      logger.debug(
        `[loop] Disallowed tools updated from user message: ${messageDisallowedTools ? messageDisallowedTools.join(", ") : "reset to none"}`
      );
    } else {
      logger.debug(
        `[loop] User message received with no disallowed tools override, using current: ${currentDisallowedTools ? currentDisallowedTools.join(", ") : "none"}`
      );
    }

    // The mode every branch below pushes with (resolved once).
    const enhancedMode: EnhancedMode = {
      permissionMode: messagePermissionMode ?? "default",
      model: messageModel,
      fallbackModel: messageFallbackModel,
      effort: messageEffort,
      customSystemPrompt: messageCustomSystemPrompt,
      appendSystemPrompt: messageAppendSystemPrompt,
      allowedTools: messageAllowedTools,
      disallowedTools: messageDisallowedTools,
    };

    // Issue #6559 (Task 4): the server's reset flag, read before the special-
    // command parse. A reset pushes its ONE item and stops here; anything else
    // (no flag, or a flag the wrapper does not reset for) takes the path below,
    // so the text is delivered as an ordinary message.
    if (
      currentSessionRef.current?.contextReset?.onUserMessage(
        message,
        frame,
        enhancedMode
      )
    ) {
      return;
    }

    // Push with resolved permission mode, model, system prompts, and tools; a
    // typed /compact or /clear runs alone (issue #7442).
    enqueueUserText({
      queue: messageQueue,
      text: message.content.text,
      mode: enhancedMode,
      identity: frame.identity,
      postLine: line =>
        session.sendSessionEvent({ type: "message", message: line }),
    });
    logger.debugLargeJson("User message pushed to queue:", message);
  });

  const resolvePermissionMode = (value: unknown): PermissionMode => {
    const parsed = PermissionModeSchema.safeParse(value);
    if (
      !parsed.success ||
      !isPermissionModeAllowedForFlavor(parsed.data, "claude")
    ) {
      throw new Error("Invalid permission mode");
    }
    return parsed.data as PermissionMode;
  };

  const resolveModelMode = (value: unknown): SessionModelMode => {
    const parsed = ModelModeSchema.safeParse(value);
    if (
      !parsed.success ||
      !isModelModeAllowedForFlavor(parsed.data, "claude")
    ) {
      throw new Error("Invalid model mode");
    }
    return parsed.data;
  };

  session.rpcHandlerManager.registerHandler(
    "set-session-config",
    async (payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        throw new Error("Invalid session config payload");
      }
      const config = payload as {
        permissionMode?: unknown;
        modelMode?: unknown;
        effort?: unknown;
        rawModel?: unknown;
        /** Issue #6070: the new model's levels, server-stamped from its catalog. */
        modelEffortLevels?: unknown;
      };

      // Issue #6070: decide the effort outcome ONCE, before any metadata write, so
      // the model branches below can fold it into their own (single) write — a
      // separate queued write could still be in flight when the server's tmux/pty
      // restart kills this process. Explicit effort → set it and drop the
      // node-default marker; a model switch on a defaulted effort → re-fit it.
      const effortModelChanged =
        config.modelMode !== undefined || config.rawModel !== undefined;
      const effortNextPin: { rawModel?: string; modelMode?: string } =
        typeof config.rawModel === "string" && config.rawModel.length > 0
          ? { rawModel: config.rawModel }
          : config.modelMode !== undefined
            ? { modelMode: resolveModelMode(config.modelMode) }
            : { rawModel: currentRawModel, modelMode: currentModelMode };
      const effortDecision = decideEffortOnConfigChange({
        effort: config.effort,
        modelChanged: effortModelChanged,
        nodeDefault: currentNodeDefaultEffort,
        modelEffortLevels: config.modelEffortLevels,
        pin: effortNextPin,
      });
      if (effortDecision.kind !== "none") {
        currentEffort = effortDecision.effort ?? undefined;
        if (effortDecision.kind === "explicit") {
          currentNodeDefaultEffort = undefined;
        }
      }
      const foldEffort = (metadata: Metadata): Metadata =>
        effortDecision.kind === "none"
          ? metadata
          : applyEffortToMetadata(metadata, effortDecision);

      // Issue #3769 (ruling D6): capture the model BEFORE any branch mutates it,
      // so the shared applyModelInPlace applier below fires the live SDK switch
      // at most once and only when the model actually changed (an effort-only /
      // permission-only / unchanged Apply reports method:"config").
      const modelBefore = currentModel;
      // Issue #6617 (D4 g2-1): what happened to the live permission switch, when
      // there was one; returned beside `method` (additive).
      let permissionSwitch:
        | "applied"
        | "pending"
        | "ended"
        | "failed"
        | undefined;

      if (config.permissionMode !== undefined) {
        // Issue #2346 (ruling D2): this is the product's ONLY real permission-mode
        // path (web UI → POST /permission-mode → applySessionConfig → set-session-
        // config → here). Apply in-place via the shared applier — it does the state
        // resync + the Round-11 (#3285) durable pin (formerly inline here) AND fires
        // Query.setPermissionMode on the live query. Before #2346 this branch set
        // currentPermissionMode + the pin and relied on the isPlan mode-hash
        // relaunch to carry the change to the subprocess; Task 6 removes that
        // relaunch, so this live-query wiring is what delivers the mode in-place.
        // resolvePermissionMode still validates + throws on an invalid / foreign-
        // flavor mode BEFORE the applier runs.
        const resolvedPermissionMode = resolvePermissionMode(
          config.permissionMode
        );
        try {
          ({ permissionSwitch } = await applyPermissionModeInPlace(
            resolvedPermissionMode
          ));
        } catch (err) {
          // Issue #6617 (D7-1): a change refused on a running tmux / pty session
          // recorded nothing; rethrow it, so the RPC answers with the CLI's error
          // envelope and the user sees the refusal's message. Nothing else in
          // this call is applied: this branch runs before the model and effort
          // branches, and the web client sends each changed field on its own.
          if (err instanceof PermissionModeChangeRefused) {
            throw err;
          }
          // The state resync + durable pin already applied inside the applier
          // before the live-query call threw; only the live switch failed.
          // Issue #6617 (D4 g2-1): with the narrowing switch on, the applier has
          // already ended the running query (unless the child exited, which the
          // launcher's crash path handles) and posted one chat line, so the next
          // message starts a new query in the shown mode. Nothing relaunches on
          // a mode change any more (#2346 removed the isPlan relaunch).
          if (permissionNarrowingHolds()) {
            permissionSwitch =
              err instanceof SdkRequestError && err.code === "claude_exited"
                ? "failed"
                : "ended";
          }
          logger.warn(
            `[set-session-config] live permission switch to ${resolvedPermissionMode} failed: ${
              err instanceof Error ? err.message : String(err)
            } (durable pin applied)`
          );
        }
      }

      if (config.modelMode !== undefined) {
        const resolvedModelMode = resolveModelMode(config.modelMode);
        currentModelMode = resolvedModelMode;
        // Issue #1633: derive the raw --model value from the mode. For
        // sonnet/opus this is the bare alias (unchanged behavior); for fable
        // it is "fable[1m]" — the 1M-context alias the ModelMode enum cannot
        // carry (same reason #1506 threads opus[1m] as a raw string).
        currentModel = resolveRawModelForMode(resolvedModelMode);
        // Issue #2434: a mid-session model change becomes the NEW durable pin —
        // "last manual selection wins". It overwrites any spawn-time value in
        // the same `metadata.modelMode` the server-side respawn paths (model
        // switch, account switch, reconnect) re-source from, so the manual
        // choice survives a later restart exactly as a spawn-time pin does.
        //
        // Written here, CLI-side, for the same reason as the spawn stamp above:
        // this process owns the cached metadata base, so a server-side write
        // would be clobbered by the next CLI stamp.
        //
        // Reverting to "default" CLEARS the pin rather than storing it, so the
        // session falls back to normal default-mode resolution (#1506 entitled
        // pin) instead of being pinned to a literal "default".
        session.updateMetadata(currentMetadata => {
          const next = { ...currentMetadata };
          if (resolvedModelMode === "default") {
            delete next.modelMode;
          } else {
            next.modelMode = resolvedModelMode;
          }
          // Issue #2456: a family/mode selection supersedes a specific pinned
          // version — clear the rawModel pin so the two axes never both persist.
          delete next.rawModel;
          currentRawModel = undefined;
          // Issue #6070: the effort outcome rides this same write.
          return foldEffort(next);
        });
      }

      // Issue #2456: a specific pinned raw Claude model id ("More models"). It
      // becomes the new durable pin AND overrides currentModel directly (already
      // a resolved id — no mode→model mapping). Clears the modelMode pin (mutual
      // exclusion) and sets the display modelMode via deriveModelModeFromRaw
      // (a specific version usually derives "default", mirroring #1506's pinned
      // entitled model whose display mode is also a plain alias/default).
      if (config.rawModel !== undefined) {
        const raw =
          typeof config.rawModel === "string" && config.rawModel.length > 0
            ? config.rawModel
            : undefined;
        currentRawModel = raw;
        if (raw) {
          currentModel = raw;
          currentModelMode = deriveModelModeFromRaw(raw);
        }
        session.updateMetadata(currentMetadata => {
          const next = { ...currentMetadata };
          if (raw) {
            next.rawModel = raw;
            delete next.modelMode;
          } else {
            delete next.rawModel;
          }
          // Issue #6070: the effort outcome rides this same write.
          return foldEffort(next);
        });
      }

      // Issue #2456: reasoning-effort change. Validated against EffortLevelSchema;
      // an empty/invalid value CLEARS the effort pin (falls back to binary default).
      // Written CLI-side (same clobber-race reason as modelMode above). Issue
      // #6070: decided above (an explicit pick also drops nodeDefaultEffort); a
      // model branch already folded it into its write, so write here only for an
      // effort-only change.
      if (effortDecision.kind !== "none" && !effortModelChanged) {
        session.updateMetadata(foldEffort);
      }

      syncSessionModes();

      // Issue #3769 (ruling D6): reach the LIVE SDK query for a model change so a
      // web pick applies IN-PLACE (no extra user message) instead of next-turn.
      // Called ONCE after all branches + syncSessionModes(); the change-gate
      // inside the applier suppresses the live switch for a permission-only /
      // effort-only / unchanged Apply. tmux/pty sessions have no live query →
      // method:"config" and the existing sessionConfigRestart respawn applies the
      // pick (byte-identical). A failed live switch is swallowed to
      // method:"config" (the durable pin above is the record).
      const { method } = await applyModelInPlace({
        getLiveQuery: () => currentSessionRef.current?.getLiveQuery() ?? null,
        currentModel,
        modelBefore,
        pinNow: () => currentModel,
        // Issue #7428: while a query runs, `process.env` holds the launcher's
        // own additions (claudeRemote mirrors them).
        childEnv: options.claudeEnvVars,
        cwd: workingDirectory,
        warn: msg => logger.warn(msg),
      });
      if (method === "sdk") rereadAppliedEffort();

      // Issue #3769 (R6): diagnostics — the path taken, the payload received, the
      // model before/after, and the method the fold used (an in-session "Default"
      // pick on a Max-bound account lands on Claude Code's own default, not the
      // entitled opus[1m] spawn pin, so currentModel before/after tells them apart).
      logger.info(
        `[set-session-config] applied={modelMode:${currentModelMode},effort:${
          currentEffort ?? "none"
        },rawModel:${
          currentRawModel ?? "none"
        }} currentModel: ${modelBefore ?? "none"} -> ${
          currentModel ?? "none"
        } method=${method}`
      );

      return {
        applied: {
          permissionMode: currentPermissionMode,
          modelMode: currentModelMode,
          effort: currentEffort,
          rawModel: currentRawModel,
        },
        // Issue #3769 (Task 1d): additive — surfaced through
        // sessionLifecycleOps.applySessionConfig → sessionService → the
        // /model,/effort,/raw-model routes as {ok:true, method}. Old clients
        // ignore it (the `applied` envelope is unchanged).
        method,
        // Issue #6617 (D4 g2-1): additive — what happened to a live permission
        // switch. Older servers read only applied, method and effortRefit.
        ...(permissionSwitch ? { permissionSwitch } : {}),
        // Issue #6070: additive — present only when a model switch re-fitted the
        // effort, so the server's tmux/pty restart respawns with it (`null` = no
        // effort; JSON keeps null where `applied.effort` would drop undefined).
        ...(effortDecision.kind === "refit"
          ? { effortRefit: { effort: effortDecision.effort } }
          : {}),
      };
    },
    SET_SESSION_CONFIG_META
  );

  // Issue #7774: "Clear finished". Registered BEFORE `set-model`: the hub takes a
  // program that has `set-model` and lacks this one for an older program.
  session.rpcHandlerManager.registerHandler(
    CLEAR_FINISHED_BACKGROUND_METHOD,
    async () => ({
      ok: true,
      cleared: currentSessionRef.current?.clearFinishedBackground() ?? {
        agents: 0,
        shells: 0,
      },
    }),
    CLEAR_FINISHED_BACKGROUND_META
  );

  // Issue #2421 (epic #2416, Sub-Issue E): `set-model` — the model-set control
  // exposed through the registry as a MUTATING capability. It reuses the same
  // closure model-change machinery as `set-session-config`'s modelMode branch
  // (currentModelMode/currentModel/currentRawModel + updateMetadata +
  // syncSessionModes), so it is a real, functional handler — NOT a stub. But
  // because it is `mutating`, the #2419 readonly-only invoke gate BLOCKS it with
  // `tier_not_invocable`: it is the epic's deliberate enumerable-but-not-
  // invocable demonstration (the registry's discovery value even where invoke
  // stays gated; promotion to generic invoke is a future reviewed change to
  // INVOCABLE_TIERS). Registered on the SAME ApiSessionClient rpcHandlerManager
  // (scopePrefix = sessionId) as the launcher's get-context-usage/mcp-status, so
  // all three enumerate together for the session. `mcp_reconnect` is NOT
  // registered — it has zero implementation repo-wide (ruling 1B-29).
  session.rpcHandlerManager.registerHandler(
    "set-model",
    async (payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        throw new Error("Invalid set-model payload");
      }
      const { modelMode, modelEffortLevels } = payload as {
        modelMode?: unknown;
        /** Issue #6070: the new model's levels, server-stamped from its catalog. */
        modelEffortLevels?: unknown;
      };
      if (modelMode === undefined) {
        throw new Error("set-model requires a modelMode");
      }
      const resolvedModelMode = resolveModelMode(modelMode);
      // Issue #6070: a set-model never names an effort, so the outcome is a re-fit
      // of a defaulted effort or nothing; it rides the model write below.
      const effortDecision = decideEffortOnConfigChange({
        effort: undefined,
        modelChanged: true,
        nodeDefault: currentNodeDefaultEffort,
        modelEffortLevels,
        pin: { modelMode: resolvedModelMode },
      });
      if (effortDecision.kind !== "none") {
        currentEffort = effortDecision.effort ?? undefined;
      }
      // Issue #3769: capture before the durable resync mutates currentModel, so
      // the shared applier's change-gate fires the live switch only on an actual
      // change (re-selecting the same model → method:"config").
      const modelBefore = currentModel;
      currentModelMode = resolvedModelMode;
      currentModel = resolveRawModelForMode(resolvedModelMode);
      session.updateMetadata(currentMetadata => {
        const next = { ...currentMetadata };
        if (resolvedModelMode === "default") {
          delete next.modelMode;
        } else {
          next.modelMode = resolvedModelMode;
        }
        // A family/mode selection supersedes a specific pinned version (#2456).
        delete next.rawModel;
        currentRawModel = undefined;
        return effortDecision.kind === "none"
          ? next
          : applyEffortToMetadata(next, effortDecision);
      });
      syncSessionModes();

      // Issue #2256 / #3769 (ruling D6): after the durable resync above, ALSO
      // reach the LIVE SDK query out-of-band via set_model — through the SAME
      // applyModelInPlace applier the set-session-config handler uses, so the two
      // model paths can never drift (the #2346 rationale for permission mode).
      // The applier reads the live-query accessor off the Session WRAPPER
      // (currentSessionRef.current, published at onSessionReady), not the
      // ApiSessionClient `session` this handler closes over. Non-sdk launchers /
      // pre-launch / post-teardown never publish → method:"config" (the durable
      // pin above is the record). `currentModel` is undefined for a "default"
      // pick → no live switch. A live-switch throw is swallowed to
      // method:"config" (the pin is applied; the next message reconciles via the
      // mode-hash relaunch) with the SdkRequestError classification logged.
      const { method } = await applyModelInPlace({
        getLiveQuery: () => currentSessionRef.current?.getLiveQuery() ?? null,
        currentModel,
        modelBefore,
        pinNow: () => currentModel,
        // Issue #7428: while a query runs, `process.env` holds the launcher's
        // own additions (claudeRemote mirrors them).
        childEnv: options.claudeEnvVars,
        cwd: workingDirectory,
        warn: msg => logger.warn(msg),
      });
      if (method === "sdk") rereadAppliedEffort();

      // Issue #3769 (R6): diagnostics for the set-model path.
      logger.info(
        `[set-model] currentModel: ${modelBefore ?? "none"} -> ${
          currentModel ?? "none"
        } method=${method}`
      );

      return {
        ok: true,
        method,
        applied: {
          modelMode: currentModelMode,
          rawModel: currentRawModel,
          // Issue #6070: the effort after any re-fit (additive; passthrough schema).
          effort: currentEffort,
        },
        ...(effortDecision.kind === "refit"
          ? { effortRefit: { effort: effortDecision.effort } }
          : {}),
      };
    },
    SET_MODEL_META
  );

  // Issue #3616: the #1506 entitled-pin decision moved UP into
  // resolveSpawnModelState (called at the seeding site above), where it keys on
  // explicit-model ABSENCE (`!currentModel`) rather than the derived DISPLAY
  // mode. Keying on the display mode misfired here: deriveModelModeFromRaw maps
  // every concrete id to "default", so a concrete rawModel pick (e.g.
  // "claude-fable-5-1") on a Max-bound account was clobbered with opus[1m].
  // Resolving it at seed time — before any RPC handler is registered — also
  // removes the deferred-clobber race that would otherwise need a post-await
  // re-check here.

  let loopError: unknown = null;
  let loopFailed = false;
  try {
    await loop({
      path: workingDirectory,
      model: currentModel,
      effort: currentEffort,
      // Round 11: the pin-aware initial posture (see initialPermissionMode).
      permissionMode: initialPermissionMode,
      permissionModeFromFlag: options.permissionModeFromFlag === true,
      startingMode,
      messageQueue,
      api,
      // #4450 D2 = A: an operator tool keeps its permission prompt.
      allowedTools: autoApprovedHapiToolNames(happyServer.toolNames).map(
        toolName => `mcp__${HAPI_MCP_SERVER_NAME}__${toolName}`
      ),
      onModeChange: createModeChangeHandler(session),
      // Issue #6617 round 5: the one read above, so the launcher that runs is
      // the kind the D7-1 refusal holds.
      launcher: activeLauncher,
      onSessionReady: sessionInstance => {
        currentSessionRef.current = sessionInstance;
        // Issue #2346 (ruling D2): publish the shared in-place applier onto the
        // Session so the launcher-registered "set-permission-mode" RPC handler can
        // reach it (mirror of #2256's setLiveQueryAccessor, opposite direction).
        sessionInstance.setPermissionModeApplier(applyPermissionModeInPlace);
        // Issue #6617 (D4 g3-1): the record-only twin, for a permission card and
        // a plan approval (the handler must never call the full applier). Round
        // 4: it ends a running query whose child is wider than the mode recorded.
        sessionInstance.setPermissionModeRecorder(recordPermissionMode);
        // Issue #1664: attach the per-turn reporter — one instance for the
        // session's whole lifetime (it survives local↔remote switches because
        // loop.ts holds a single Session). Emits are fire-and-forget over the
        // session's socket client; the reporter never awaits on the turn path.
        sessionInstance.turnReporter = new TurnReporter({
          emit: payload => sessionInstance.client.sendTurnEvent(payload),
          launcher: activeLauncherKind,
          // Sub D (#1666): local working-tree git probe (sha/branch/dirty),
          // fail-open and bounded; fires only at turn boundaries.
          gitProbe: makeGitProbe(),
        });
        // Issue #6559 (Task 4): the context-reset actuator, one per session
        // like the reporter above. It reads the session through these closures
        // and reports results over the session's own socket.
        const contextReset = new ContextResetActuator({
          conversationId: () => sessionInstance.sessionId,
          launcherKind: () => activeLauncherKind,
          localMode: () => sessionInstance.mode === "local",
          liveSdkQuery: () => sessionInstance.getLiveQuery() !== null,
          thinking: () => sessionInstance.thinking,
          queueSize: () => messageQueue.size(),
          backgroundAgents: () =>
            sessionInstance.backgroundAgentTracker.snapshot(),
          pushReset: (text, mode, identity) =>
            messageQueue.pushIsolate(text, mode as EnhancedMode, {
              control: "reset",
              identity,
            }),
          emitResult: result =>
            sessionInstance.client.sendContextResetResult(result),
          now: () => Date.now(),
        });
        sessionInstance.contextReset = contextReset;
        sessionInstance.addSessionFoundCallback(id => noteId(wrapperFacts, id));
        sessionInstance.addSessionFoundCallback(id =>
          contextReset.onSessionFound(id)
        );
        syncSessionModes();
      },
      mcpServers: {
        [HAPI_MCP_SERVER_NAME]: {
          type: "http" as const,
          url: happyServer.url,
        },
      },
      // #6458: the gate this session's own probe read; renders the Pins block.
      pinsEnabled: happyServer.pinsEnabled === true,
      session,
      claudeEnvVars: options.claudeEnvVars,
      claudeArgs: options.claudeArgs,
      claudeTrailingArgs: options.claudeTrailingArgs,
      startedBy,
      hookSettingsPath,
    });
  } catch (error) {
    loopError = error;
    loopFailed = true;
    lifecycle.markCrash(error);
  }

  const localFailure = currentSessionRef.current?.localLaunchFailure;
  if (localFailure?.exitReason === "exit") {
    lifecycle.setExitCode(1);
    lifecycle.setArchiveReason(
      `Local launch failed: ${formatFailureReason(localFailure.message)}`
    );
  }

  if (loopFailed) {
    await lifecycle.cleanup();
    throw loopError;
  }

  await lifecycle.cleanupAndExit();
}
