// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Permission Handler for canCallTool integration
 *
 * Replaces the MCP permission server with direct SDK integration.
 * Handles tool permission requests, responses, and state management.
 */

import { logger } from "@/lib";
import { SDKAssistantMessage, SDKMessage, SDKUserMessage } from "../sdk";
import { type AskFacts, PermissionResult } from "../sdk/types";
import { PLAN_FAKE_REJECT, PLAN_FAKE_RESTART } from "../sdk/prompts";
import { Session } from "../session";
import { deepEqual } from "@/utils/deepEqual";
import { EnhancedMode, PermissionMode } from "../loop";
import { isWiderPermissionMode } from "../applyPermissionModeInPlace";
import { getToolDescriptor } from "./getToolDescriptor";
import { isOneBashCommand } from "./bashOneCommand";
import { type AskKind, askKind, asksAPerson, personAsksOn } from "./personAsks";
import { delay } from "@/utils/time";
import { isClaudePermissionMode } from "@hapi/protocol/modes";
import {
  liveChildMode,
  permissionNarrowingHolds,
} from "../spawnPermissionSeed";
import {
  BasePermissionHandler,
  type PendingPermissionRequest,
  type PermissionCompletion,
} from "@/modules/common/permission/BasePermissionHandler";

interface PermissionResponse {
  id: string;
  approved: boolean;
  reason?: string;
  mode?: PermissionMode;
  allowTools?: string[];
  decision?: string;
  answers?: Record<string, string[]>;
  receivedAt?: number;
}

const PLAN_EXIT_MODES: PermissionMode[] = [
  "default",
  "acceptEdits",
  "bypassPermissions",
];

/** How long a card of a person stands in YOLO before it ends as a No (#7942). */
export const YOLO_ASK_LIMIT_MS = 30 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

/** True for a No, whichever way the answer came in. */
function saysNo(answer: PermissionResponse, toolName = ""): boolean {
  return (
    !answer.approved ||
    answer.decision === "denied" ||
    answer.decision === "abort" ||
    // A question with no answer in it is denied below
    (isAskUserQuestionToolName(toolName) &&
      Object.keys(answer.answers ?? {}).length === 0)
  );
}

/** What a saved yes names: the tool, or the command that the card shows. */
function savedName(toolName: string, input: unknown): string {
  if (toolName !== "Monitor" && toolName !== "PowerShell") return toolName;
  const command = isObject(input) ? input.command : "";
  return `${toolName}(${typeof command === "string" ? command : ""})`;
}

/** True when `command` begins with `prefix` and a word ends there. */
function beginsWithWords(command: string, prefix: string): boolean {
  return (
    command.startsWith(prefix) &&
    (/[ \t]$/.test(prefix) ||
      /^(?:$|[ \t\n])/.test(command.slice(prefix.length)))
  );
}

function isAskUserQuestionToolName(toolName: string): boolean {
  return toolName === "AskUserQuestion" || toolName === "ask_user_question";
}

function isPlanToolName(toolName: string): boolean {
  return toolName === "ExitPlanMode" || toolName === "exit_plan_mode";
}

function formatAskUserQuestionAnswers(
  answers: Record<string, string[]>,
  input: unknown
): string {
  const questions = (() => {
    if (!isObject(input)) return null;
    const raw = input.questions;
    if (!Array.isArray(raw)) return null;
    return raw.filter(q => isObject(q));
  })();

  const keys = Object.keys(answers).sort((a, b) => {
    const aNum = Number.parseInt(a, 10);
    const bNum = Number.parseInt(b, 10);
    if (Number.isFinite(aNum) && Number.isFinite(bNum)) return aNum - bNum;
    if (Number.isFinite(aNum)) return -1;
    if (Number.isFinite(bNum)) return 1;
    return a.localeCompare(b);
  });

  const lines = keys.map(key => {
    const idx = Number.parseInt(key, 10);
    const q = questions && Number.isFinite(idx) ? questions[idx] : null;
    const header =
      q && typeof q.header === "string" && q.header.trim().length > 0
        ? q.header.trim()
        : Number.isFinite(idx)
          ? `Question ${idx + 1}`
          : `Question ${key}`;
    const value = answers[key] ?? [];
    const joined = value
      .map(v => String(v))
      .filter(v => v.trim().length > 0)
      .join(", ");
    return `${header}: ${joined || "(no answer)"}`;
  });

  const rawJson = (() => {
    try {
      return JSON.stringify(answers);
    } catch {
      return null;
    }
  })();

  const body = lines.length > 0 ? lines.join("\n") : "(no answers)";
  return rawJson
    ? `User answered:\n${body}\n\nRaw answers JSON:\n${rawJson}`
    : `User answered:\n${body}`;
}

function buildAskUserQuestionUpdatedInput(
  input: unknown,
  answers: Record<string, string[]>
): Record<string, unknown> {
  if (!isObject(input)) {
    return { answers };
  }

  return {
    ...input,
    answers,
  };
}

export class PermissionHandler extends BasePermissionHandler<
  PermissionResponse,
  PermissionResult
> {
  private toolCalls: {
    id: string;
    name: string;
    input: unknown;
    used: boolean;
  }[] = [];
  private responses = new Map<string, PermissionResponse>();
  private session: Session;
  private allowedTools = new Set<string>();
  private allowedBashLiterals = new Set<string>();
  private allowedBashPrefixes = new Set<string>();
  private permissionMode: PermissionMode = "default";
  // Issue #6617: the narrowing switch, read once per handler (one per launcher
  // entry, as the launcher reads it). Off, every decision below is today's.
  private readonly narrowingHolds = permissionNarrowingHolds();
  // Issue #7942: its switch, read once per handler too.
  private readonly personAsks = personAsksOn();
  private readonly answeredByItself = new Map<AskKind, number>();
  private onPermissionRequestCallback?: (toolCallId: string) => void;

  constructor(session: Session) {
    super(session.client);
    this.session = session;
  }

  /**
   * Set callback to trigger when permission request is made
   */
  setOnPermissionRequest(callback: (toolCallId: string) => void) {
    this.onPermissionRequestCallback = callback;
  }

  handleModeChange(mode: PermissionMode) {
    this.permissionMode = mode;
    this.session.setPermissionMode(mode);
  }

  /**
   * Issue #6617 (D4 g3-1): record a mode chosen on a permission card or a plan
   * approval where every later decision reads it: the handler's copy and, through
   * runClaude's record-only function, runClaude's own copy, the saved
   * `metadata.permissionMode` and the session. Never the full applier: the SDK
   * reader is awaiting this very answer, so a live switch sent from here would
   * wait for a reply it cannot read and the answer would hang. Never called from
   * {@link handleModeChange}, which runs on every message pull and query start.
   * Round 4 (the board-26 PM's option 2): because nothing reaches the child, the
   * recorder then ends a running query whose child is wider than this mode (a
   * card answered with plan over an acceptEdits child), so the next message
   * starts in the mode shown. A plan approval's child is in plan, the narrowest
   * mode, so an approval never ends its query here; it relaunches as before.
   */
  private recordChosenMode(mode: PermissionMode): void {
    this.permissionMode = mode;
    const record = this.session.getPermissionModeRecorder();
    if (record) {
      record(mode);
    } else {
      this.session.setPermissionMode(mode);
    }
  }

  /** The session's mode of now, as {@link handleToolCall} reads it. */
  private modeOfNow(): PermissionMode {
    return this.narrowingHolds
      ? liveChildMode(this.session.getPermissionMode())
      : this.permissionMode;
  }

  /** Whether `mode` lets the session do more than its mode of now. */
  private isWiderThanNow(mode: PermissionMode | undefined): boolean {
    return mode !== undefined && isWiderPermissionMode(mode, this.modeOfNow());
  }

  /**
   * The answer as it is kept. On the card of a call for a person a yes counts
   * once (#7942): it saves no tool, and in YOLO "Allow all edits" leaves the
   * session in YOLO, where its mode would narrow the session and end the turn.
   */
  private asKept(
    answer: PermissionResponse,
    pending: PendingPermissionRequest<PermissionResult> | undefined
  ): PermissionResponse {
    if (!pending?.person) return answer;
    const once =
      answer.mode === "acceptEdits" &&
      !saysNo(answer, pending.toolName) &&
      this.modeOfNow() === "bypassPermissions";
    return {
      ...answer,
      allowTools: undefined,
      mode: once ? undefined : answer.mode,
    };
  }

  /**
   * Handler response
   */
  protected handlePermissionResponse(
    answer: PermissionResponse,
    pending: PendingPermissionRequest<PermissionResult>
  ): PermissionCompletion {
    // Nothing is saved at a No (#7921): no command, no tool and no wider mode.
    // A narrower mode chosen with a No holds, as before (#6617).
    const response = saysNo(answer, pending.toolName)
      ? {
          ...answer,
          approved: false,
          allowTools: undefined,
          mode: this.isWiderThanNow(answer.mode) ? undefined : answer.mode,
        }
      : this.asKept(answer, pending);
    const completion: PermissionCompletion = {
      status: response.approved ? "approved" : "denied",
      reason: response.reason,
      mode: response.mode,
      allowTools: response.allowTools,
      answers: response.answers,
    };

    // Update allowed tools
    if (response.allowTools && response.allowTools.length > 0) {
      response.allowTools.forEach(tool => {
        if (isAskUserQuestionToolName(tool)) {
          return;
        }
        if (tool.startsWith("Bash(") || tool === "Bash") {
          this.parseBashPermission(tool, pending);
        } else if (!/^(Monitor|PowerShell)\(\)$/.test(tool)) {
          // A saved name without a command saves nothing
          this.allowedTools.add(tool);
        }
      });
    }

    // Update permission mode
    if (response.mode) {
      if (!this.narrowingHolds) {
        this.permissionMode = response.mode;
        this.session.setPermissionMode(response.mode);
      } else if (isClaudePermissionMode(response.mode)) {
        this.recordChosenMode(response.mode);
      } else {
        // Issue #6617 (R7 i): a card answer can carry any string (the
        // federation approve body does not validate it); one that is not a
        // Claude mode is refused here, where it enters, and never recorded.
        logger.warn(
          `[permission]: card answer named mode ${JSON.stringify(response.mode)}, which is not a Claude mode; ignored (#6617)`
        );
        completion.mode = undefined;
      }
    }

    // Handle ask_user_question
    if (isAskUserQuestionToolName(pending.toolName)) {
      const answers = response.answers ?? {};
      if (!response.approved) {
        pending.resolve({
          behavior: "deny",
          message: "No answers were provided.",
        });
        completion.status = "denied";
        completion.reason = completion.reason ?? "No answers were provided.";
      } else {
        pending.resolve({
          behavior: "allow",
          updatedInput: buildAskUserQuestionUpdatedInput(
            pending.input,
            answers
          ),
        });
      }
      return completion;
    }

    if (isPlanToolName(pending.toolName)) {
      // Handle exit_plan_mode specially
      logger.debug("Plan mode result received", response);
      if (response.approved) {
        logger.debug("Plan approved - injecting PLAN_FAKE_RESTART");
        // Inject the approval message at the beginning of the queue.
        // Issue #2346: mark it `isolate:true` so the relaunch fence always
        // re-spawns the query out of plan mode for the approved plan to execute.
        // Pre-#2346 this relaunch was guaranteed by the isPlan flip in the mode
        // hasher; #2346 dropped isPlan from the hasher (a general permission-mode
        // change now applies in-place without a relaunch), so plan-approval needs
        // this explicit isolate trigger to keep relaunching — otherwise, for an
        // all-default session whose other 7 hashed fields match the partial mode,
        // PLAN_FAKE_RESTART would be delivered into the still-plan-mode subprocess
        // and the model would re-plan instead of executing (ruling D2 / 2346-1).
        if (response.mode && PLAN_EXIT_MODES.includes(response.mode)) {
          this.session.queue.unshift(
            PLAN_FAKE_RESTART,
            {
              permissionMode: response.mode,
            },
            { isolate: true }
          );
        } else {
          // Issue #6617 (Task 4): an approval with no exit mode relaunches in
          // `default`. Record it, so the relaunch, which reads the live mode,
          // leaves plan instead of re-planning, and a later effort or model
          // change does not put the older mode back.
          if (this.narrowingHolds) {
            this.recordChosenMode("default");
          }
          this.session.queue.unshift(
            PLAN_FAKE_RESTART,
            {
              permissionMode: "default",
            },
            { isolate: true }
          );
        }
        pending.resolve({ behavior: "deny", message: PLAN_FAKE_REJECT });
      } else {
        pending.resolve({
          behavior: "deny",
          message: response.reason || "Plan rejected",
        });
      }
      return completion;
    }

    // Handle default case for all other tools
    const result: PermissionResult = response.approved
      ? {
          behavior: "allow",
          updatedInput: (pending.input as Record<string, unknown>) || {},
        }
      : {
          behavior: "deny",
          message:
            response.reason ||
            `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.`,
        };

    pending.resolve(result);
    return completion;
  }

  /**
   * Creates the canCallTool callback for the SDK
   */
  handleToolCall = async (
    toolName: string,
    input: unknown,
    mode: EnhancedMode,
    options: { signal: AbortSignal; ask?: AskFacts }
  ): Promise<PermissionResult> => {
    const isAskUserQuestion = isAskUserQuestionToolName(toolName);

    // Issue #7942: a call that Claude Code sends to a person gets its card in
    // every mode, before any saved yes and any answer by the mode. The question
    // and the plan have ways of their own and keep them.
    const kind =
      this.personAsks && !isAskUserQuestion && !isPlanToolName(toolName)
        ? askKind(options.ask)
        : null;
    const person = kind !== null && asksAPerson(kind);

    // Check if tool is explicitly allowed
    if (!person && !isAskUserQuestion && toolName === "Bash") {
      const inputObj = input as {
        command?: string;
        dangerouslyDisableSandbox?: unknown;
      };
      if (inputObj?.command) {
        // Check literal matches
        if (this.allowedBashLiterals.has(inputObj.command)) {
          return this.allowByItself("a saved yes", kind, input);
        }
        // Check prefix matches: a beginning answers for a single command (#7921)
        for (const prefix of this.allowedBashPrefixes) {
          if (
            !inputObj.dangerouslyDisableSandbox &&
            beginsWithWords(inputObj.command, prefix) &&
            isOneBashCommand(inputObj.command)
          ) {
            return this.allowByItself("a saved yes", kind, input);
          }
        }
      }
    } else if (
      !person &&
      !isAskUserQuestion &&
      this.allowedTools.has(savedName(toolName, input))
    ) {
      return this.allowByItself("a saved yes", kind, input);
    }

    // Calculate descriptor
    const descriptor = getToolDescriptor(toolName);

    //
    // Handle special cases
    //

    // Issue #6617 (D6-1, ruled under Matt's 43a): with the switch on, the
    // wrapper's own "allow" answers decide from the session's LIVE mode, so a
    // narrowing inside a running turn stops them at once. The handler's copy is
    // updated only by handleModeChange and a card answer, which a UI change
    // never reaches; it stays the switch-off path.
    const decisionMode = this.modeOfNow();

    if (!person && !isAskUserQuestion && decisionMode === "bypassPermissions") {
      return this.allowByItself("YOLO", kind, input);
    }

    if (
      !person &&
      !isAskUserQuestion &&
      decisionMode === "acceptEdits" &&
      descriptor.edit
    ) {
      return this.allowByItself("accept edits", kind, input);
    }

    //
    // Approval flow
    //

    // The request names its own call. The search below goes by the input, which
    // a hook may have changed on the way (#7942).
    let toolCallId =
      (person && options.ask?.toolUseId) ||
      this.resolveToolCallId(toolName, input);
    if (!toolCallId) {
      // What if we got permission before tool call
      await delay(1000);
      toolCallId = this.resolveToolCallId(toolName, input);
      if (!toolCallId) {
        throw new Error(`Could not resolve tool call ID for ${toolName}`);
      }
    }
    return this.handlePermissionRequest(
      toolCallId,
      toolName,
      input,
      options.signal,
      person,
      person && decisionMode === "bypassPermissions"
    );
  };

  /**
   * The yes that is given without a card. Its log line holds what gave it, the
   * call's kind and a number (#7942), never a word of the call.
   */
  private allowByItself(
    by: "a saved yes" | "accept edits" | "YOLO",
    kind: AskKind | null,
    input: unknown
  ): PermissionResult {
    if (kind) {
      const n = (this.answeredByItself.get(kind) ?? 0) + 1;
      this.answeredByItself.set(kind, n);
      // Most calls are "other"
      if (kind !== "other" || /^10*$/.test(String(n))) {
        logger.debug(
          `[permission] ${by} answered by itself: kind=${kind} n=${n}`
        );
      }
    }
    return {
      behavior: "allow",
      updatedInput: input as Record<string, unknown>,
    };
  }

  /**
   * Issue #7942: a card that nobody answered ends as a No, and the session goes
   * on. It is not kept as a response, because a person's No ends the turn
   * ({@link isAborted}). Runs from a timer, so nothing may be thrown.
   */
  private endUnanswered(
    id: string,
    pending: PendingPermissionRequest<PermissionResult>
  ): void {
    if (this.pendingRequests.get(id) !== pending) return;
    this.pendingRequests.delete(id);
    const limit = `within ${YOLO_ASK_LIMIT_MS / 60_000} minutes`;
    pending.resolve({
      behavior: "deny",
      message: `Nobody answered ${limit}, so this call did not run. Do not try it again in another way. Go on with what does not need it, and say at the end what was left out.`,
    });
    try {
      this.finalizeRequest(id, {
        // Nobody refused it: "denied" would stand in the Pins tab as the
        // operator's own answer
        status: "canceled",
        reason: `no answer ${limit}`,
      });
      this.session.client.sendSessionEvent({
        type: "message",
        message: `Nobody answered the card for ${pending.toolName} ${limit}. The call did not run.`,
      });
    } catch (error) {
      logger.debug("[permission] the end of an unanswered card", error);
    }
  }

  /**
   * Handles individual permission requests
   */
  private async handlePermissionRequest(
    id: string,
    toolName: string,
    input: unknown,
    signal: AbortSignal,
    person: boolean,
    limited: boolean
  ): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve, reject) => {
      let limit: ReturnType<typeof setTimeout> | undefined;

      // Set up abort signal handling
      const abortHandler = () => {
        clearTimeout(limit);
        this.pendingRequests.delete(id);
        this.finalizeRequest(id, {
          status: "canceled",
          reason: "Permission request aborted",
        });
        reject(new Error("Permission request aborted"));
      };
      signal.addEventListener("abort", abortHandler, { once: true });

      // Store the pending request
      this.addPendingRequest(id, toolName, input, {
        resolve: (result: PermissionResult) => {
          clearTimeout(limit);
          signal.removeEventListener("abort", abortHandler);
          resolve(result);
        },
        reject: (error: Error) => {
          clearTimeout(limit);
          signal.removeEventListener("abort", abortHandler);
          reject(error);
        },
        person,
      });

      const pending = this.pendingRequests.get(id);
      if (limited && pending) {
        limit = setTimeout(
          () => this.endUnanswered(id, pending),
          YOLO_ASK_LIMIT_MS
        );
      }

      logger.debug(`Permission request sent for tool call ${id}: ${toolName}`);
    });
  }

  /**
   * Parses Bash permission strings into literal and prefix sets
   */
  private parseBashPermission(
    permission: string,
    pending: PendingPermissionRequest<PermissionResult>
  ): void {
    // Ignore plain "Bash"
    if (permission === "Bash") {
      return;
    }

    // Match Bash(command) or Bash(command:*)
    const bashPattern = /^Bash\((.+?)\)$/;
    const match = permission.match(bashPattern);

    if (!match) {
      return;
    }

    const command = match[1];

    // Check if it's a prefix pattern (ends with :*). The command on the card
    // itself is saved whole, whatever it ends in (#7921).
    const shown = isObject(pending.input) ? pending.input.command : undefined;
    if (command.endsWith(":*") && command !== shown) {
      const prefix = command.slice(0, -2); // Remove :*
      // A saved beginning holds a word (#7921)
      if (prefix.trim()) this.allowedBashPrefixes.add(prefix);
    } else {
      // Literal match
      this.allowedBashLiterals.add(command);
    }
  }

  /**
   * Resolves tool call ID based on tool name and input
   */
  private resolveToolCallId(name: string, args: unknown): string | null {
    // Search in reverse (most recent first)
    for (let i = this.toolCalls.length - 1; i >= 0; i--) {
      const call = this.toolCalls[i];
      if (call.name === name && deepEqual(call.input, args)) {
        if (call.used) {
          return null;
        }
        // Found unused match - mark as used and return
        call.used = true;
        return call.id;
      }
    }

    return null;
  }

  /**
   * Handles messages to track tool calls
   */
  onMessage(message: SDKMessage): void {
    if (message.type === "assistant") {
      const assistantMsg = message as SDKAssistantMessage;
      if (assistantMsg.message && assistantMsg.message.content) {
        for (const block of assistantMsg.message.content) {
          if (block.type === "tool_use") {
            this.toolCalls.push({
              id: block.id!,
              name: block.name!,
              input: block.input,
              used: false,
            });
          }
        }
      }
    }
    if (message.type === "user") {
      const userMsg = message as SDKUserMessage;
      if (
        userMsg.message &&
        userMsg.message.content &&
        Array.isArray(userMsg.message.content)
      ) {
        for (const block of userMsg.message.content) {
          if (block.type === "tool_result" && block.tool_use_id) {
            const toolCall = this.toolCalls.find(
              tc => tc.id === block.tool_use_id
            );
            if (toolCall && !toolCall.used) {
              toolCall.used = true;
            }
          }
        }
      }
    }
  }

  /**
   * Checks if a tool call is rejected
   */
  isAborted(toolCallId: string): boolean {
    // If tool not approved, it's aborted
    if (this.responses.get(toolCallId)?.approved === false) {
      return true;
    }

    // Always abort exit_plan_mode
    const toolCall = this.toolCalls.find(tc => tc.id === toolCallId);
    if (
      toolCall &&
      (toolCall.name === "exit_plan_mode" || toolCall.name === "ExitPlanMode")
    ) {
      return true;
    }

    // Tool call is not aborted
    return false;
  }

  /**
   * Resets all state for new sessions
   */
  reset(): void {
    this.toolCalls = [];
    this.responses.clear();
    this.allowedTools.clear();
    this.allowedBashLiterals.clear();
    this.allowedBashPrefixes.clear();

    this.cancelPendingRequests({
      completedReason: "Session switched to local mode",
      rejectMessage: "Session reset",
    });
  }

  /**
   * Gets the responses map (for compatibility with existing code)
   */
  getResponses(): Map<string, PermissionResponse> {
    return this.responses;
  }

  protected handleMissingPendingResponse(_response: PermissionResponse): void {
    logger.debug("Permission request not found or already resolved");
  }

  protected onResponseReceived(answer: PermissionResponse): void {
    const response = this.asKept(answer, this.pendingRequests.get(answer.id));
    logger.debug(`Permission response: ${JSON.stringify(response)}`);
    const read = { approved: !saysNo(response), receivedAt: Date.now() };
    this.responses.set(response.id, { ...response, ...read });
  }

  protected onRequestRegistered(toolCallId: string): void {
    if (this.onPermissionRequestCallback) {
      this.onPermissionRequestCallback(toolCallId);
    }
  }
}
