// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { logger } from "@/ui/logger";
import { loop, type EnhancedMode, type PermissionMode } from "./loop";
import { MessageQueue2 } from "@/utils/MessageQueue2";
import { hashObject } from "@/utils/deterministicJson";
import { registerKillSessionHandler } from "@/claude/registerKillSessionHandler";
import type { AgentState } from "@/api/types";
import type { CodexSession } from "./session";
import {
  hasCodexCliOverrides,
  parseCodexCliOverrides,
} from "./utils/codexCliOverrides";
import { CodexStartError } from "./types";
import {
  bootstrapSession,
  stampNativeSelection,
  type NativeSelectionStamp,
} from "@/agent/sessionFactory";
import {
  createModeChangeHandler,
  createRunnerLifecycle,
  setControlledByUser,
} from "@/agent/runnerLifecycle";
import {
  codexEffortAllowedForModel,
  codexEffortsForModel,
  isCodexReasoningEffort,
  isPermissionModeAllowedForFlavor,
  isSpawnModelArgValue,
  refitCodexEffort,
  type CodexReasoningEffort,
} from "@hapi/protocol";
import {
  PermissionModeSchema,
  type Metadata,
  type NativeSessionConfigApplied,
} from "@hapi/protocol/schemas";
import { NO_META_TEARDOWN } from "@/api/rpc/types";
import { stampSpawnPosture } from "@/agent/runners/spawnPostureStamp";

export { emitReadyIfIdle } from "./utils/emitReadyIfIdle";

/** Issue #3962: the living native model and effort of a Codex runner. */
export type CodexNativeSelection = {
  model: string | undefined;
  effort: CodexReasoningEffort | undefined;
};

/**
 * Issue #3962 (R5): the native selection a runner starts on. This process's own
 * arguments win when they carry one (a spawn, or a respawn that re-sends it);
 * otherwise the session's record keeps the last applied pair, so a reconnect
 * that carries no selection does not fall back to Codex's default. An
 * OpenRouter session (`--hapi-model`) has no native selection: the provider is
 * fixed per thread.
 */
export function seedCodexNativeSelection(
  args: {
    model?: string;
    nativeModel?: string;
    nativeReasoningEffort?: string;
  },
  metadata:
    | Pick<Metadata, "nativeModel" | "nativeReasoningEffort">
    | null
    | undefined
): CodexNativeSelection {
  if (args.model) return { model: undefined, effort: undefined };
  const fromArgs = Boolean(args.nativeModel || args.nativeReasoningEffort);
  const model = fromArgs ? args.nativeModel : metadata?.nativeModel;
  const effort = fromArgs
    ? args.nativeReasoningEffort
    : metadata?.nativeReasoningEffort;
  return {
    model: typeof model === "string" && model.length > 0 ? model : undefined,
    effort: isCodexReasoningEffort(effort) ? effort : undefined,
  };
}

/**
 * Issue #3962: judge a live `set-session-config` change to the native model or
 * effort against the current selection. Throws (nothing applied) on an
 * OpenRouter session, an invalid value, or an effort the chosen model does not
 * offer (R14). A model-only change whose current effort the new model does not
 * offer is re-fitted to the nearest lower effort, and the re-fit is named.
 * Returns null when the payload names neither field.
 */
export function resolveNativeSessionConfigChange(
  config: { nativeModel?: unknown; nativeReasoningEffort?: unknown },
  current: CodexNativeSelection,
  openRouterModel: string | undefined
): {
  next: CodexNativeSelection;
  refit?: NativeSessionConfigApplied["nativeEffortRefit"];
} | null {
  const wantsModel = config.nativeModel !== undefined;
  const wantsEffort = config.nativeReasoningEffort !== undefined;
  if (!wantsModel && !wantsEffort) return null;
  if (openRouterModel) {
    throw new Error(
      `This Codex session runs on the OpenRouter model ${openRouterModel}; ` +
        "the model provider is fixed per thread, so a ChatGPT model or effort " +
        "cannot be applied to it"
    );
  }
  let model = current.model;
  if (wantsModel) {
    const raw = config.nativeModel;
    if (
      typeof raw !== "string" ||
      raw.length === 0 ||
      raw.length > 200 ||
      !isSpawnModelArgValue(raw)
    ) {
      throw new Error("Invalid Codex model");
    }
    model = raw;
  }
  let effort = current.effort;
  let refit: NativeSessionConfigApplied["nativeEffortRefit"];
  if (wantsEffort) {
    if (!isCodexReasoningEffort(config.nativeReasoningEffort)) {
      throw new Error("Invalid Codex reasoning effort");
    }
    effort = config.nativeReasoningEffort;
    if (!codexEffortAllowedForModel(model, effort)) {
      throw new Error(
        `${model} does not offer the reasoning effort ${effort}; it offers ` +
          `${codexEffortsForModel(model).join(", ") || "none"}`
      );
    }
  } else if (effort && !codexEffortAllowedForModel(model, effort)) {
    const fitted = refitCodexEffort(model, effort);
    refit = { from: effort, to: fitted ?? null };
    effort = fitted;
  }
  return { next: { model, effort }, ...(refit ? { refit } : {}) };
}

export async function runCodex(opts: {
  startedBy?: "daemon" | "terminal";
  codexArgs?: string[];
  permissionMode?: PermissionMode;
  /** Issue #1733: the OpenRouter gateway model id ("provider/model"), from
   *  `--hapi-model`; flows into EnhancedMode.model (codexStartConfig maps it to
   *  the thread's model). Provider routing comes from config.toml. */
  model?: string;
  /** Issue #7281: the native model chosen at spawn (`--hapi-native-model`);
   *  flows into EnhancedMode.nativeModel and the thread's model. */
  nativeModel?: string;
  /** Issue #7281: the reasoning effort chosen at spawn
   *  (`--hapi-reasoning-effort`); flows into the thread's
   *  `config.model_reasoning_effort`. */
  nativeReasoningEffort?: string;
  /** Issue #1082: codex session id to resume, from the daemon's
   *  CODEX_TMUX_RESUME_FLAG on a recovery respawn. Seeds the CodexSession
   *  sessionId → remote-mode findCodexResumeFile. Undefined on a fresh spawn. */
  resumeCodexSessionId?: string;
}): Promise<void> {
  const workingDirectory = process.cwd();
  const startedBy = opts.startedBy ?? "terminal";

  logger.debug(`[codex] Starting with options: startedBy=${startedBy}`);

  let state: AgentState = {
    controlledByUser: false,
  };
  // Issue #7281: the selection from this process's own arguments is the record,
  // on every spawn branch.
  const nativeSelection: NativeSelectionStamp | undefined =
    opts.nativeModel || opts.nativeReasoningEffort
      ? {
          ...(opts.nativeModel ? { model: opts.nativeModel } : {}),
          ...(opts.nativeReasoningEffort
            ? { reasoningEffort: opts.nativeReasoningEffort }
            : {}),
        }
      : undefined;
  const { api, session } = await bootstrapSession({
    flavor: "codex",
    startedBy,
    workingDirectory,
    agentState: state,
    nativeSelection,
  });
  // The start-time stamp lands only when the tag is first created; a respawn
  // that re-sends a selection rewrites the stored one here.
  stampNativeSelection(session, nativeSelection);
  // Issue #3962: the record names the OpenRouter model this runner
  // runs on, so the hub refuses a native change it would not carry; a runner
  // started without one removes the name.
  const gatewayModel = opts.model;
  if (gatewayModel || session.getMetadata()?.gatewayModel) {
    session.updateMetadata(prev => {
      const next: Metadata = { ...prev };
      if (gatewayModel) next.gatewayModel = gatewayModel;
      else delete next.gatewayModel;
      return next;
    });
  }

  const startingMode: "local" | "remote" =
    startedBy === "daemon" ? "remote" : "local";

  setControlledByUser(session, startingMode);

  // Issue #7824: the permission words this session was started with. They count
  // until a person chooses a mode, and are `undefined` from then on.
  const typed = parseCodexCliOverrides(opts.codexArgs);
  let startWords = hasCodexCliOverrides(typed) ? typed : undefined;

  // Issue #3962: the native model and effort are part of the hash, so a live
  // change restarts the launcher's session on the next message, which keeps the
  // loaded thread and sends the new pair on its next turn/start.
  const messageQueue = new MessageQueue2<EnhancedMode>(mode =>
    hashObject({
      permissionMode: mode.permissionMode,
      model: mode.model,
      nativeModel: mode.nativeModel,
      nativeReasoningEffort: mode.nativeReasoningEffort,
      // #7824: what Codex is given in `default`, the one mode in which the
      // start words count (codexStartConfig.ts).
      startWords: mode.permissionMode === "default" && {
        approvalPolicy: "untrusted",
        sandbox: "workspace-write",
        ...startWords,
      },
    })
  );

  const sessionWrapperRef: { current: CodexSession | null } = { current: null };

  // Issue #6218: a saved posture (metadata.permissionMode — stamped below at
  // spawn and on every live change, or staged by a disconnected Session
  // Configuration save) seeds a respawn, as runClaude does. Precedence: a
  // --yolo typed in a terminal > the saved posture > the start words of the
  // daemon (#7824: it makes them from the record, which may have changed since).
  const savedParse = PermissionModeSchema.safeParse(
    session.getMetadata()?.permissionMode
  );
  const savedPermissionMode: PermissionMode | undefined =
    savedParse.success &&
    isPermissionModeAllowedForFlavor(savedParse.data, "codex")
      ? (savedParse.data as PermissionMode)
      : undefined;
  if (startedBy === "daemon" && savedPermissionMode) startWords = undefined;
  let currentPermissionMode: PermissionMode =
    opts.permissionMode === "yolo" && startWords
      ? "yolo"
      : (savedPermissionMode ?? opts.permissionMode ?? "default");
  // Record the starting posture so a respawn does not relaunch in YOLO.
  stampSpawnPosture(session, currentPermissionMode);
  // Issue #3962 (R5): the living native model and effort, seeded from this
  // process's arguments or else the session's record.
  let currentNative: CodexNativeSelection = seedCodexNativeSelection(
    opts,
    session.getMetadata()
  );

  const lifecycle = createRunnerLifecycle({
    session,
    logTag: "codex",
    stopKeepAlive: () => sessionWrapperRef.current?.stopKeepAlive(),
  });

  lifecycle.registerProcessHandlers();
  registerKillSessionHandler(
    session.rpcHandlerManager,
    lifecycle.cleanupAndExit
  );

  const syncSessionMode = () => {
    const sessionInstance = sessionWrapperRef.current;
    if (!sessionInstance) {
      return;
    }
    if (startWords) sessionInstance.setPermissionMode(currentPermissionMode);
    else sessionInstance.chooseMode(currentPermissionMode);
    logger.debug(
      `[Codex] Synced session permission mode for keepalive: ${currentPermissionMode}`
    );
  };

  session.onUserMessage(message => {
    const messagePermissionMode = currentPermissionMode;
    logger.debug(
      `[Codex] User message received with permission mode: ${currentPermissionMode}`
    );

    const enhancedMode: EnhancedMode = {
      permissionMode: messagePermissionMode ?? "default",
    };
    // Issue #1733: carry the OpenRouter model into the codex session config
    // (codexStartConfig maps mode.model → the thread's model).
    if (opts.model) {
      enhancedMode.model = opts.model;
    }
    // Issue #7281: the native selection; #3962: the living one, which a
    // set-session-config change replaces (it is part of the mode hash).
    if (currentNative.model) {
      enhancedMode.nativeModel = currentNative.model;
    }
    if (currentNative.effort) {
      enhancedMode.nativeReasoningEffort = currentNative.effort;
    }
    messageQueue.push(message.content.text, enhancedMode);
  });

  const formatFailureReason = (message: string): string => {
    const maxLength = 200;
    if (message.length <= maxLength) {
      return message;
    }
    return `${message.slice(0, maxLength)}...`;
  };

  const resolvePermissionMode = (value: unknown): PermissionMode => {
    const parsed = PermissionModeSchema.safeParse(value);
    if (
      !parsed.success ||
      !isPermissionModeAllowedForFlavor(parsed.data, "codex")
    ) {
      throw new Error("Invalid permission mode");
    }
    return parsed.data as PermissionMode;
  };

  session.rpcHandlerManager.registerHandler(
    "set-session-config",
    async (payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        throw new Error("Invalid session config payload");
      }
      const config = payload as {
        permissionMode?: unknown;
        nativeModel?: unknown;
        nativeReasoningEffort?: unknown;
      };
      // Judge every field before applying any, so a refused change applies
      // nothing (#3962: never ignore a native field, R13).
      const nextPermissionMode =
        config.permissionMode !== undefined
          ? resolvePermissionMode(config.permissionMode)
          : undefined;
      const native = resolveNativeSessionConfigChange(
        config,
        currentNative,
        opts.model
      );

      if (nextPermissionMode !== undefined) {
        currentPermissionMode = nextPermissionMode;
        // #7824: from here on the chosen mode alone decides, for the messages
        // that still wait as well. In place: push() and reset() would wake the
        // launchers.
        startWords = undefined;
        for (const item of messageQueue.queue) {
          item.mode = { ...item.mode, permissionMode: nextPermissionMode };
          item.modeHash = messageQueue.modeHasher(item.mode);
        }
        // #6218: a live change is the session's new saved posture.
        const applied = currentPermissionMode;
        session.updateMetadata(prev => ({ ...prev, permissionMode: applied }));
      }
      let nativeApplied: NativeSessionConfigApplied | undefined;
      if (native) {
        currentNative = native.next;
        const { model, effort } = native.next;
        // #3962: the CLI is the single writer of the living pair (R5).
        session.updateMetadata(prev => {
          const next: Metadata = { ...prev };
          if (model) next.nativeModel = model;
          else delete next.nativeModel;
          if (effort) next.nativeReasoningEffort = effort;
          else delete next.nativeReasoningEffort;
          return next;
        });
        nativeApplied = {
          ...(model ? { nativeModel: model } : {}),
          ...(effort ? { nativeReasoningEffort: effort } : {}),
          ...(native.refit ? { nativeEffortRefit: native.refit } : {}),
        };
        logger.debug(
          `[Codex] Native selection applied from the next turn: model=${model ?? "default"} effort=${effort ?? "default"}`
        );
      }

      syncSessionMode();
      return {
        applied: { permissionMode: currentPermissionMode, ...nativeApplied },
      };
    },
    NO_META_TEARDOWN
  );

  try {
    await loop({
      path: workingDirectory,
      startingMode,
      messageQueue,
      api,
      session,
      codexArgs: opts.codexArgs,
      codexCliOverrides: startWords,
      startedBy,
      // #1082: thread the resume id into the CodexSession sessionId.
      resumeCodexSessionId: opts.resumeCodexSessionId,
      permissionMode: currentPermissionMode,
      onModeChange: createModeChangeHandler(session),
      onSessionReady: instance => {
        sessionWrapperRef.current = instance;
        syncSessionMode();
      },
    });
  } catch (error) {
    if (error instanceof CodexStartError) {
      // #6263 R4: name the cause in the archive reason instead of
      // "Session crashed"; the launcher already showed it in the chat, and
      // archiveAndClose flushes that event before the socket closes.
      lifecycle.setExitCode(1);
      lifecycle.setArchiveReason(
        `Codex failed to start: ${formatFailureReason(error.summary ?? error.detail)}`
      );
    } else {
      lifecycle.markCrash(error);
    }
    logger.debug("[codex] Loop error:", error);
  } finally {
    const localFailure = sessionWrapperRef.current?.localLaunchFailure;
    if (localFailure?.exitReason === "exit") {
      lifecycle.setExitCode(1);
      lifecycle.setArchiveReason(
        `Local launch failed: ${formatFailureReason(localFailure.message)}`
      );
    }
    await lifecycle.cleanupAndExit();
  }
}
