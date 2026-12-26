// SPDX-License-Identifier: AGPL-3.0-only
import { logger } from "@/ui/logger";
import { normalizeCompactBoundary } from "./utils/harnessSignals";
import { harnessReporterFor } from "./utils/harnessReporterFor";
import { Session } from "./session";
import { Future } from "@/utils/future";
import { createSessionScanner } from "./utils/sessionScanner";
import { resumeSessionIdFromArgs } from "./utils/resumeArgs";
import { createTranscriptForwarder } from "./services/transcriptForwarder";
import { createWebEchoSuppressor } from "./utils/webEchoSuppressor";
import { ToolErrorDetector } from "./utils/toolErrorDetector";
import { ApiErrorDetector } from "./utils/apiErrorDetector";
import { CronUsageDetector } from "./utils/cronUsageDetector";
import { ContextUsageDetector } from "./utils/contextUsageDetector";
import { planTerminalLaunch } from "./modelLaunch";
import {
  createTerminalRefusalWatch,
  processWindowRefusals,
} from "./windowRefusal";
import {
  SurrogateErrorDetector,
  SURROGATE_LOOP_USER_MESSAGE,
} from "./utils/surrogateErrorDetector";
import {
  RefusalDetector,
  buildRefusalUserMessage,
} from "./utils/refusalDetector";
import { createSessionRateLimitDetector } from "./services/sessionRateLimitDetector";
import { TurnEndDetector } from "./utils/turnEndDetector";
import { claudePty, type ClaudePtyHandle } from "./claudePty";
import {
  ABORT_INTERRUPT_DEBOUNCE_MS,
  createInterruptHandler,
} from "./claudeTmuxRemoteLauncher";
import {
  createReadinessGate,
  createTmuxSubmitDelivery,
  type TmuxSubmitDelivery,
} from "./claudeTmuxRemote";
import {
  resolveAccountTokenForSession,
  resolveAccountConfigDirForSession,
  readBoundApiKeyId,
  API_KEY_SDK_ONLY_MESSAGE,
  withAccountToken,
  resolveSpawnClaudeArgs,
  resolveSpawnContextWindow,
} from "./accountTokenInjection";
import {
  dropForeignResume,
  resolveSessionChildEnv,
  transcriptConfigDir,
} from "./testInstanceConfigDir";
import {
  permissionNarrowingHolds,
  settleLaunchPermissionMode,
} from "./spawnPermissionSeed";
import {
  createCleanupHandler,
  createLocalModeRejectionHandler,
} from "./services/mcpToggleService";
import { createLocalModeRejectionHandler as createSetPermissionModeLocalRejection } from "./services/setPermissionModeService";
import { createAnsiQueryResponder } from "./utils/ansiQueryResponder";
import { extractActivityEpochMs } from "./utils/activityEpoch";
import {
  registerActivePty,
  unregisterActivePty,
} from "./utils/activePtyRegistry";
import { wrapBracketedPaste } from "./utils/bracketedPaste";
import { NO_META_TEARDOWN } from "@/api/rpc/types";
import { formatAbortNotice } from "./utils/abortNotice";
import {
  WorkingFolderMissingError,
  workingFolderMessage,
} from "@/utils/workingFolder";

const PTY_INITIAL_COLS = 100;
const PTY_INITIAL_ROWS = 30;

/**
 * Resolve the delay (ms) between writing a message's bracketed-paste body and
 * writing the submit Enter. Overridable via HAPI_PTY_SUBMIT_DELAY_MS for live
 * tuning without a rebuild (issue #1459 Task 6 validation). Defaults to 250ms.
 */
function resolvePtySubmitDelayMs(): number {
  const raw = process.env.HAPI_PTY_SUBMIT_DELAY_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 250;
}

/**
 * Delay between the bracketed-paste body write and the submit-Enter write.
 *
 * Issue #1459: claude's Ink TUI absorbs a `\r` that arrives in the same stdin
 * chunk as a pending bracketed paste (a guard against a different submit race),
 * so the Enter must land in a SEPARATE write after the paste-completion debounce
 * has flushed. claude's paste-completion timeout was 100ms in the v1.0.x source;
 * 250ms is a safety margin.
 */
const PTY_SUBMIT_DELAY_MS = resolvePtySubmitDelayMs();

export type PtySubmitDelivery = TmuxSubmitDelivery;

/**
 * Message-delivery sequencer for the PTY launcher (issue #1459).
 *
 * Each delivered message is written as TWO PTY writes:
 *   1. the bracketed-paste body (ESC[200~ … ESC[201~, no CR);
 *   2. the submit Enter (`\r`), written after `submitDelayMs`, in its own
 *      write, so claude's paste debounce has flushed and the CR is treated as a
 *      submit rather than absorbed into the pending paste.
 *
 * Issue #7442 (R7): one message at a time, over the same line as the tmux
 * launcher ({@link createTmuxSubmitDelivery}): the order, the liveness check
 * before each write and the reports of what was dropped are the same there.
 *
 * Exported for unit testing (mirrors the helper-export convention in
 * claudeTmuxRemoteLauncher.ts).
 */
export function createPtySubmitDelivery(opts: {
  write: (data: string) => void;
  isAlive: () => boolean;
  submitDelayMs: number;
  /**
   * Issue #1488 (Gap 3): invoked for every message that will not be submitted,
   * whether its body already stands in the prompt or it was still in line:
   * the handle died, `clearPending()` ran on teardown, or the wrapper's process
   * ends. The caller surfaces an operator signal (log + toast) instead of
   * dropping it silently.
   */
  onSubmitDropped?: (message: string) => void;
}): PtySubmitDelivery {
  return createTmuxSubmitDelivery({
    sendBody: message => opts.write(wrapBracketedPaste(message)),
    sendEnter: () => opts.write("\r"),
    isAlive: opts.isAlive,
    submitDelayMs: opts.submitDelayMs,
    onSubmitDropped: opts.onSubmitDropped,
  });
}

export async function claudePtyLauncher(
  session: Session
): Promise<"switch" | "exit"> {
  // Issue #4568 (R5, D-4568-2 A): REFUSE an API-key session before any side
  // effect. API billing is verified and supported on the SDK launcher only (the
  // ruling); this launcher's credential path was never verified for a key, so it
  // refuses rather than risk billing the wrong credential. The daemon forces the
  // SDK launcher for a key spawn; this is the backstop.
  if (readBoundApiKeyId()) {
    session.client.sendSessionEvent({
      type: "message",
      message: API_KEY_SDK_ONLY_MESSAGE,
    });
    throw new Error(API_KEY_SDK_ONLY_MESSAGE);
  }
  const toolErrorDetector = new ToolErrorDetector();
  // Issue #1232: detect Anthropic API errors (exhausted/retrying) → error_logs
  const apiErrorDetector = new ApiErrorDetector();
  // Issue #1488 (Gap 1): surface the in-session-cron reliability warning (#1460)
  // on the PTY launcher, mirroring the SDK launcher's CronUsageDetector wiring.
  const cronUsageDetector = new CronUsageDetector();
  // Issue #1488 (Gap 2): assigned just before spawn, once the spawn `--model`
  // (and thus the context window) is known. The scanner closure reads it lazily;
  // scanner messages only arrive after the spawn, so the null guard is sufficient.
  let contextUsageDetector: ContextUsageDetector | null = null;
  // Issue #7428: the running model whose `[1m]` came from us, and the watch for
  // the API's refusal of it.
  let suffixedModel: string | null = null;
  const isRefusedWindow = createTerminalRefusalWatch(session);
  // Issue #1604: detect the UTF-16 surrogate-truncation 400 death-loop and break
  // it via this launcher's existing terminate (doAbort, defined below — referenced
  // lazily, only fires after spawn). reportError (server error_logs) happens inside
  // the detector; the callback adds the loud session-chat notify + the terminate.
  // Issue #1633: surface model content-policy refusals (stop_reason: refusal)
  // visibly in the chat thread — notify-only, never terminate (a refusal is
  // per-turn and recoverable, unlike the surrogate loop's persisted poison).
  const refusalDetector = new RefusalDetector((sessionId, model) => {
    logger.warn(
      `[pty]: model refusal detected for session ${sessionId} (model: ${model ?? "unknown"}) — notifying chat (issue #1633)`
    );
    try {
      session.client.sendSessionEvent({
        type: "message",
        message: buildRefusalUserMessage(model),
      });
    } catch {
      // best-effort notify
    }
  });
  const surrogateErrorDetector = new SurrogateErrorDetector(
    (sessionId, errorText) => {
      logger.warn(
        `[pty]: surrogate-400 compaction death-loop detected for session ${sessionId} — terminating (issue #1604). Error: ${errorText.slice(0, 200)}`
      );
      try {
        session.client.sendSessionEvent({
          type: "message",
          message: SURROGATE_LOOP_USER_MESSAGE,
        });
      } catch {
        // best-effort notify
      }
      void doAbort();
    }
  );

  // Issues #1647 / #3235 / #4936: the shared transcript-launcher wiring (#6065).
  // The rising edge flips the session into the rate-limited state (which also
  // clears `thinking`: a rate-limited turn fires no Stop hook under tmux/pty),
  // the falling edge clears the chip, and a spend cap clears `thinking`.
  const rateLimitDetector = createSessionRateLimitDetector(session);

  // Issue #1742: clear `thinking` on a clean turn-end the same way the SDK
  // launcher does (stream `result` → updateThinking(false)). The Stop hook
  // (#1611) is the fast path but is not reliably delivered out-of-process, so
  // the transcript is the reliable fallback (Fallback Preservation Rule).
  const turnEndDetector = new TurnEndDetector(() => {
    session.onThinkingChange(false);
  });

  // Issue #1573: resolve the account config dir up front (it never throws —
  // returns null for host/non-isolated sessions) so the scanner watches the SAME
  // projects tree the account-bound claude child writes to under isolation,
  // instead of host ~/.claude/projects. Reused for token/model resolution below.
  const accountConfigDir = await resolveAccountConfigDirForSession(session);
  // Issue #6980: a test instance's own folder, when that is where the child runs.
  dropForeignResume(session, accountConfigDir);
  const transcriptDir = transcriptConfigDir(accountConfigDir);

  // Issue #1719: suppress the scanner's re-emit of a web-originated user
  // message — the web POST already persisted it (Message A, with localId).
  // Records every web-queue submit (readiness gate below); the scanner consumes
  // a matching record and skips the duplicate. TUI-typed messages never pass
  // through submit, so their echo is never suppressed (Fallback Preservation).
  const webEchoSuppressor = createWebEchoSuppressor();

  // Issue #1719 / #6088: what reaches the chat. The forwarder skips the
  // duplicate web-user echo (Message A already rendered it) and Claude Code's
  // "No response requested." placeholder; only the chat send is gated — the
  // detectors below still see every record.
  const forwardToChat = createTranscriptForwarder(session.client, {
    webEchoSuppressor,
  });

  // Issue #6550: compactions from the scanner's raw-line tap, posted to this
  // node's server (the storm is counted there). A --fork-session copy or a
  // re-read from byte 0 replays old lines; the reporter's age filter and uuid
  // dedupe drop them.
  const harnessReporter = harnessReporterFor("pty", () => session);

  const scanner = await createSessionScanner({
    sessionId: session.sessionId,
    // Issue #6088 (SINK-1): a fresh `--resume` process seeds the scanner from
    // the resumed transcript, so its history reaches neither the chat nor the
    // detectors below.
    resumeSessionId: resumeSessionIdFromArgs(session.claudeArgs) ?? undefined,
    workingDirectory: session.path,
    configDir: transcriptDir,
    onMessage: message => {
      forwardToChat(message);
      // Issue #6586 (as tmux does, #1653 clear-site (ii)): transcript activity
      // means Claude has moved past a pending TUI prompt, so the blocked flag
      // clears and billing resumes. The since-guard inside
      // clearTuiPromptOnActivity skips backlog older than the prompt; it is a
      // no-op when nothing is blocked.
      session.clearTuiPromptOnActivity(extractActivityEpochMs(message));
      toolErrorDetector.processMessage(message, session.sessionId);
      // Issue #7428: a refused 1M option is answered in the chat, and neither
      // auto-recovery nor the rate-limit chip can help with it.
      const refusedWindow = isRefusedWindow(message, suffixedModel);
      // Detect and report Anthropic API errors to the error log system (#1232)
      if (!refusedWindow) {
        apiErrorDetector.processMessage(message, session.sessionId);
      }
      cronUsageDetector.processMessage(message, session.sessionId);
      contextUsageDetector?.processMessage(message, session.sessionId);
      // Detect the surrogate-truncation 400 death-loop (#1604)
      surrogateErrorDetector.processMessage(message, session.sessionId);
      // Surface model content-policy refusals in the chat thread (#1633)
      refusalDetector.processMessage(message, session.sessionId);
      // Surface the 429 session-limit rate-limited state + clear thinking (#1647)
      if (!refusedWindow) {
        rateLimitDetector.processMessage(message, session.sessionId);
      }
      // Clear thinking on a clean turn-end — the Stop hook (#1611) is the fast
      // path but unreliable under tmux/pty; the transcript is the reliable
      // fallback (#1742).
      turnEndDetector.processMessage(message, session.sessionId);
    },
    // Issue #4383: feed the background-Agent tracker every raw transcript line.
    onRawLine: raw => {
      session.backgroundAgentTracker.onTranscriptLine(raw);
      harnessReporter.reportCompaction(
        normalizeCompactBoundary(raw, Date.now())
      );
    },
  });

  // Issue #4383: hand the tracker this session's reconcile context (the same
  // account-config dir the scanner watches, #1573).
  session.setBackgroundAgentContext({
    configDir: transcriptDir,
    workingDirectory: session.path,
  });

  let exitReason: "switch" | "exit" | null = null;
  const processAbortController = new AbortController();
  const exitFuture = new Future<void>();
  let exitFutureResolved = false;
  const resolveExitFuture = () => {
    if (exitFutureResolved) return;
    exitFutureResolved = true;
    exitFuture.resolve(undefined);
  };
  let ptyHandle: ClaudePtyHandle | null = null;

  // Issue #1459: sequences each remote message as a bracketed-paste body write
  // followed by a SEPARATE, delayed submit-Enter write (see
  // createPtySubmitDelivery). The closures read the live `ptyHandle` at call
  // time and re-check it when the submit timer fires.
  const submitDelivery = createPtySubmitDelivery({
    write: data => {
      if (ptyHandle !== null && !ptyHandle.killed()) {
        ptyHandle.write(data);
      }
    },
    isAlive: () => ptyHandle !== null && !ptyHandle.killed(),
    submitDelayMs: PTY_SUBMIT_DELAY_MS,
    // Issue #1488 (Gap 3): a message not submitted before the teardown, typed or
    // still in line, is surfaced as a warning toast (reusing the #1078/#1460 toast
    // path) rather than silently dropped. The user message text is kept out of
    // the toast body (it can be long/sensitive) — only a length preview is logged.
    onSubmitDropped: message => {
      logger.reportError({
        message: `PTY submit cancelled on teardown — unsubmitted body (${message.length} chars)`,
        category: "pty-submit-dropped",
        severity: "warn",
        sessionId: session.sessionId,
        context: JSON.stringify({
          toolName: "PTY message delivery",
          errorContent:
            "A message was not submitted before the session was torn down. Its text may stand unsubmitted in the prompt.",
        }),
      });
    },
  });

  // #1703: readiness gate — hold queued messages until Claude's Ink TUI is
  // interactive (the SessionStart-driven handleSessionFound below), then flush
  // them exactly once via the #1459 split-Enter submitDelivery.deliver path.
  // Before this gate, setOnMessage submitted the instant ptyHandle was non-null
  // — when `claude` was SPAWNED, not when the TUI mounted — so a cold-start
  // prompt was typed into a not-yet-ready PTY and lost. The gate drains
  // session.queue (catching items pushed before this listener attached too) and
  // never writes to a dead handle (onDropped surfaces an undeliverable message).
  // Mirrors claudeTmuxRemoteLauncher.ts's gate wiring (#1701).
  const readinessGate = createReadinessGate({
    submit: message => {
      // Issue #1719: record the web-origin body so the scanner's echo of it is
      // suppressed (the web POST already persisted this message as Message A).
      webEchoSuppressor.record(message);
      submitDelivery.deliver(message);
    },
    isAlive: () => ptyHandle !== null && !ptyHandle.killed(),
    drainPending: () => session.queue.drainAll().map(item => item.message),
    onDropped: message =>
      logger.warn(
        `[pty]: queued message dropped — PTY not alive at flush (${message.length} chars)`
      ),
  });

  const handleSessionFound = (sessionId: string) => {
    scanner.onNewSession(sessionId);
    // #1703: TUI is ready (SessionStart) → flush messages held during cold start.
    readinessGate.markReady();
  };
  session.addSessionFoundCallback(handleSessionFound);

  const abort = async () => {
    submitDelivery.clearPending();
    if (!processAbortController.signal.aborted) {
      processAbortController.abort();
    }
    if (ptyHandle && !ptyHandle.killed()) {
      ptyHandle.kill();
    }
    await exitFuture.promise;
  };

  const doAbort = async () => {
    logger.debug("[pty]: doAbort");
    if (!exitReason) {
      exitReason = "exit";
    }
    session.queue.reset();
    await abort();
  };

  try {
    // #1654: abort = turn interrupt, not process kill — mirrors the tmux
    // launcher's re-map (launchers mirror line-for-line by design). The PTY
    // equivalent of the tmux Escape named key is a raw ESC byte ("\x1b" —
    // escaped form mandatory; a literal ESC char in source ships an empty
    // write. Matches the submit-Enter precedent write("\r")). Kill semantics
    // preserved for `switch` + teardown (Fallback Preservation Rule).
    session.client.rpcHandlerManager.registerHandler(
      "abort",
      createInterruptHandler({
        getHandle: () => {
          const handle = ptyHandle;
          if (handle === null || handle.killed()) return null;
          return { interruptTurn: () => handle.write("\x1b") };
        },
        debounceMs: ABORT_INTERRUPT_DEBOUNCE_MS,
        log: message => logger.debug(`[pty]: ${message}`),
        // #4193: a hub interrupt says so before the ESC byte, as the tmux
        // launcher does; Claude Code's own interrupt line still follows.
        onServerInitiated: origin =>
          session.client.sendSessionEvent({
            type: "message",
            message: formatAbortNotice(origin),
          }),
        // Interrupted turns get no Stop hook — release the thinking dot so
        // the web client doesn't queue follow-ups behind thinking=true.
        onInterrupted: origin => {
          session.onThinkingChange(false);
          // Issue #1664 (Sub B): web-stop fires Escape (\x1b) → no Stop hook
          // (#1611 R4 / #1654). Finalize the open turn as interrupted here.
          // "switch" below uses doAbort (teardown) and is NOT finalized — a
          // turn left open by teardown/kill is the orphan case (server sweep,
          // KD-4). The reporter's idempotency guard makes a race safe.
          // #4193: the finalize carries who interrupted the turn.
          session.turnReporter?.finalize("interrupted", {
            interruptOrigin: origin,
          });
        },
      }),
      NO_META_TEARDOWN
    );
    session.client.rpcHandlerManager.registerHandler(
      "switch",
      doAbort,
      NO_META_TEARDOWN
    );
    session.client.rpcHandlerManager.registerHandler(
      "mcp-toggle",
      createLocalModeRejectionHandler(),
      NO_META_TEARDOWN
    );
    // Issue #2346: PTY launcher has no SDK control channel → local_mode_not_supported.
    session.client.rpcHandlerManager.registerHandler(
      "set-permission-mode",
      createSetPermissionModeLocalRejection(),
      NO_META_TEARDOWN
    );

    // #1703: delegate to the readiness gate — held until TUI-ready (markReady),
    // then flushed via submitDelivery.deliver (the #1459 split-Enter path).
    // Mirrors the tmux launcher's setOnMessage → gate.onMessage wiring (#1701).
    session.queue.setOnMessage(() => {
      readinessGate.onMessage();
    });

    const ansiResponder = createAnsiQueryResponder({
      cols: PTY_INITIAL_COLS,
      rows: PTY_INITIAL_ROWS,
      xtversionId: "hapimatic",
    });

    logger.debug("[pty]: spawning claude in PTY");
    // Multi-account (epic #1446, Sub-Issue D): resolve the bound account's token
    // at each launcher (re)entry (R7). Throws on unknown/unrefreshable (R3).
    // Issue #1551: prefer per-account CLAUDE_CONFIG_DIR isolation for a bound
    // non-host account (native owns refresh). null falls through to the env-token
    // path, which AUGMENTS — never replaces — isolation (Fallback Preservation
    // Rule) and carries the unknown/unrefreshable throws (R3/R4).
    // accountConfigDir was resolved up front (above createSessionScanner, #1573)
    // and is reused here. resolveAccountTokenForSession still runs lazily here
    // because it THROWS on unknown/unrefreshable (R3) and must stay in the try.
    const accountToken = accountConfigDir
      ? null
      : await resolveAccountTokenForSession(session);
    // Issue #1488 (Gap 4): append the entitled `--model` pin at spawn time when
    // the session is account-bound and has no explicit model selection, so the
    // child does not silently fall back to Sonnet 4.6 (the #1506/#1509 downgrade).
    // Issue #1551: SKIP the pin for a CLAUDE_CONFIG_DIR-isolated session — native
    // reads the isolated credentials and self-resolves the SAME entitled model
    // (verified: `CLAUDE_CONFIG_DIR=<iso> claude -p` → claude-opus-4-8[1m] @ 1M), so
    // the pin is redundant AND collides with native's self-resolution, oscillating
    // modelMode (default<->opus) → respawn loop → SIGTERM 143 / code=1. The
    // host/env-token paths (accountConfigDir === null) keep the pin — they have no
    // isolated config to self-resolve from.
    // Issue #1608: the isolated-vs-env-token branch + entitled-pin derivation now
    // live in resolveSpawnClaudeArgs, which keys the pin off session.getModel()
    // (the #1506-resilient discriminator) instead of the display-overloaded
    // session.getModelMode() that previously leaked "opus" → dropped the pin.
    // Issue #6617 (R3, R7 ii): with the switch on, the live mode decides the
    // child's permission flags (inside resolveSpawnClaudeArgs); an unreadable
    // mode is written back as `default` first, so the screen shows what runs.
    if (permissionNarrowingHolds()) {
      settleLaunchPermissionMode(session, message =>
        logger.warn(`[pty]: ${message}`)
      );
    }
    // Issue #7428: the launch step on the final arguments.
    const launch = await planTerminalLaunch({
      args: await resolveSpawnClaudeArgs(
        session,
        accountConfigDir,
        session.claudeArgs
      ),
      childEnv: resolveSessionChildEnv({
        session,
        base: withAccountToken(session.claudeEnvVars, accountToken),
        accountConfigDir,
        hasCredential: accountToken !== null,
      }),
      cwd: session.path,
      refused: processWindowRefusals.read(),
      signal: processAbortController.signal,
    });
    // Switched to local or ended during that wait: there is no child to end, and
    // the signal has fired, so one started now would never hear of it.
    if (processAbortController.signal.aborted) return exitReason ?? "exit";
    const claudeArgs = launch.args;
    suffixedModel = launch.suffixedModel;
    // Issue #1488 (Gap 2) + #1556: derive the context window from the spawn
    // `--model` value (pinned entitled model or explicit user selection), OR —
    // for a CLAUDE_CONFIG_DIR-isolated session that carries no `--model` pin
    // (#1551 default-mode path) — from the entitled model native self-resolves.
    // Reads claudeArgs only; never mutates them (no `--model` re-added — R3).
    const contextWindowTokens = await resolveSpawnContextWindow(
      claudeArgs,
      accountConfigDir
    );
    contextUsageDetector = new ContextUsageDetector({
      contextWindowTokens,
      onContextUsage: session.onContextUsage,
      compactsAtSetting: launch.compactsAtSetting,
    });
    ptyHandle = await claudePty({
      path: session.path,
      sessionId: session.sessionId,
      abort: processAbortController.signal,
      claudeEnvVars: launch.env,
      claudeArgs,
      mcpServers: session.mcpServers,
      pinsEnabled: session.pinsEnabled,
      allowedTools: session.allowedTools,
      hookSettingsPath: session.hookSettingsPath,
      initialCols: PTY_INITIAL_COLS,
      initialRows: PTY_INITIAL_ROWS,
      onPtyOutput: data => {
        const responses = ansiResponder.scan(data);
        if (responses.length > 0 && ptyHandle && !ptyHandle.killed()) {
          for (const r of responses) {
            ptyHandle.write(r);
          }
        }
        session.client.sendClaudePtyOutput(data);
      },
      onExit: (code, signal) => {
        logger.debug(`[pty]: pty exit code=${code} signal=${signal}`);
        if (!exitReason) {
          exitReason = "exit";
        }
        resolveExitFuture();
      },
    });

    registerActivePty(session.client.sessionId, ptyHandle);

    session.consumeOneTimeFlags();

    if (session.queue.size() > 0) {
      logger.debug(
        `[pty]: pre-existing queue items: ${session.queue.size()}; held by the readiness gate, will flush on TUI-ready (SessionStart) — #1703`
      );
    }

    await exitFuture.promise;
  } catch (error) {
    logger.debug("[pty]: launcher error", { error });
    const message = error instanceof Error ? error.message : String(error);
    try {
      session.client.sendSessionEvent({
        type: "message",
        // Issue #7083 (R4): a missing working folder gets the plain folder line.
        message:
          error instanceof WorkingFolderMissingError
            ? workingFolderMessage(error.path)
            : `PTY launcher failed: ${message}`,
      });
    } catch {
      // ignore
    }
    if (!exitReason) {
      exitReason = "exit";
    }
  } finally {
    // Issue #1611 (R4): a session aborted/interrupted/switched mid-turn never
    // receives a Stop hook, so force thinking=false on teardown to release the
    // status dot (mirrors the sdk path's finally thinking reset).
    session.onThinkingChange(false);
    // Issue #3235: onThinkingChange no longer clears `rateLimited`, so clear the
    // chip explicitly on teardown — a dead session must not show a stale chip.
    session.setRateLimited(null);

    session.client.rpcHandlerManager.registerHandler(
      "abort",
      async () => {},
      NO_META_TEARDOWN
    );
    session.client.rpcHandlerManager.registerHandler(
      "switch",
      async () => {},
      NO_META_TEARDOWN
    );
    session.client.rpcHandlerManager.registerHandler(
      "mcp-toggle",
      createCleanupHandler({ sessionPath: session.path }),
      NO_META_TEARDOWN
    );
    session.queue.setOnMessage(null);
    submitDelivery.clearPending();

    session.removeSessionFoundCallback(handleSessionFound);

    unregisterActivePty(session.client.sessionId);

    if (ptyHandle && !ptyHandle.killed()) {
      ptyHandle.kill();
    }

    await scanner.cleanup();
    // #6065: a scan in flight during cleanup can still deliver a 429 after the
    // clear above (runScan does not re-check `stopped` once it has read the
    // file), so clear once more now that no scan can run.
    session.setRateLimited(null);
    // Issue #7774 (R8): Claude has ended, and what it ran in the background with
    // it. No scan can feed the tracker any more.
    session.backgroundAgentTracker.reset();

    resolveExitFuture();
  }

  return exitReason ?? "exit";
}
