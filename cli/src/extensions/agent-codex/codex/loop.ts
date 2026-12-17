// SPDX-License-Identifier: AGPL-3.0-only
import { MessageQueue2 } from "@/utils/MessageQueue2";
import { logger } from "@/ui/logger";
import { runLocalRemoteSession } from "@/agent/loopBase";
import { CodexSession } from "./session";
import { codexLocalLauncher } from "./codexLocalLauncher";
import { codexRemoteLauncher } from "./codexRemoteLauncher";
import { ApiClient, ApiSessionClient } from "@/lib";
import type { CodexCliOverrides } from "./utils/codexCliOverrides";
import type { CodexPermissionMode } from "@hapi/protocol/types";

export type PermissionMode = CodexPermissionMode;

export interface EnhancedMode {
  permissionMode: PermissionMode;
  /** Issue #1733: the OpenRouter gateway model. */
  model?: string;
  /** Issue #7281: the native model chosen at spawn (`--hapi-native-model`);
   *  #3962: or the one a live change applied (part of the mode hash). */
  nativeModel?: string;
  /** Issue #7281: the reasoning effort chosen at spawn (`--hapi-reasoning-effort`);
   *  #3962: or the one a live change applied (part of the mode hash). */
  nativeReasoningEffort?: string;
}

interface LoopOptions {
  path: string;
  startingMode?: "local" | "remote";
  startedBy?: "daemon" | "terminal";
  onModeChange: (mode: "local" | "remote") => void;
  messageQueue: MessageQueue2<EnhancedMode>;
  session: ApiSessionClient;
  api: ApiClient;
  codexArgs?: string[];
  codexCliOverrides?: CodexCliOverrides;
  permissionMode?: PermissionMode;
  /**
   * Issue #1082: codex session id to resume (remote-mode recovery). Seeds the
   * CodexSession's initial sessionId so codexRemoteLauncher's first-iteration
   * `findCodexResumeFile(session.sessionId)` re-loads the prior conversation.
   * Undefined on a fresh spawn.
   */
  resumeCodexSessionId?: string;
  onSessionReady?: (session: CodexSession) => void;
}

export async function loop(opts: LoopOptions): Promise<void> {
  const logPath = logger.getLogPath();
  const startedBy = opts.startedBy ?? "terminal";
  const startingMode = opts.startingMode ?? "local";
  const session = new CodexSession({
    api: opts.api,
    client: opts.session,
    path: opts.path,
    // #1082: seed the resume id (remote-mode recovery) or null for a fresh spawn.
    sessionId: opts.resumeCodexSessionId ?? null,
    logPath,
    messageQueue: opts.messageQueue,
    onModeChange: opts.onModeChange,
    mode: startingMode,
    startedBy,
    startingMode,
    codexArgs: opts.codexArgs,
    codexCliOverrides: opts.codexCliOverrides,
    permissionMode: opts.permissionMode ?? "default",
  });

  await runLocalRemoteSession({
    session,
    startingMode: opts.startingMode,
    logTag: "codex-loop",
    runLocal: codexLocalLauncher,
    runRemote: codexRemoteLauncher,
    onSessionReady: opts.onSessionReady,
  });
}
