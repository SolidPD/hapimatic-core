// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { ApiClient } from "@/api/client";
import type { SessionMetadataSummary } from "@/types/api";
import type { ChatToolCall, ToolPermission } from "@/chat/types";
import { usePlatform } from "@/hooks/usePlatform";
import { Spinner } from "@/components/Spinner";
import { Button } from "@/components/ui/button";
import {
  cardAnswerSent,
  cardFooterDrawn,
  cardFooterGone,
  heldPressProps,
  holdOtherCards,
} from "@/components/ToolCard/elicitationPressHold";

/** Tools whose card shows one command: a yes for the session names it. */
const COMMAND_TOOLS = ["Bash", "Monitor", "PowerShell"];

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function getInputStringAny(input: unknown, keys: string[]): string | null {
  if (!isObject(input)) return null;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function isToolAllowedForSession(
  toolName: string,
  toolInput: unknown,
  allowedTools: string[] | undefined
): boolean {
  if (!allowedTools || allowedTools.length === 0) return false;
  if (allowedTools.includes(toolName)) return true;

  if (toolName === "Bash") {
    const command = getInputStringAny(toolInput, ["command", "cmd"]);
    if (command) {
      return allowedTools.includes(`Bash(${command})`);
    }
  }

  return false;
}

function isCodexSession(
  metadata: SessionMetadataSummary | null,
  toolName: string
): boolean {
  return (
    metadata?.flavor === "codex" ||
    metadata?.flavor === "gemini" ||
    toolName.startsWith("Codex") ||
    toolName.startsWith("Gemini")
  );
}

function formatPermissionSummary(
  permission: ToolPermission,
  toolName: string,
  toolInput: unknown,
  codex: boolean
): string {
  if (permission.status === "pending") return "Waiting for approval…";
  if (permission.status === "canceled")
    return permission.reason ? `Canceled: ${permission.reason}` : "Canceled";

  if (codex) {
    if (
      permission.status === "approved" &&
      permission.decision === "approved_for_session"
    )
      return "Approved for session";
    if (permission.status === "approved") return "Approved";
    if (permission.status === "denied" && permission.decision === "abort")
      return permission.reason ? `Aborted: ${permission.reason}` : "Aborted";
    if (permission.status === "denied")
      return permission.reason ? `Denied: ${permission.reason}` : "Denied";
    return "Permission";
  }

  if (permission.status === "approved") {
    if (permission.mode === "acceptEdits") return "Approved: Allow all edits";
    if (isToolAllowedForSession(toolName, toolInput, permission.allowedTools))
      return "Approved: Allow for session";
    return "Approved";
  }

  if (permission.status === "denied") {
    return permission.reason ? `Denied: ${permission.reason}` : "Denied";
  }

  return "Permission";
}

function PermissionRowButton(props: {
  label: string;
  tone: "allow" | "deny" | "neutral";
  loading?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  // Ghost variant + appearance-preserving overrides (GroupToggleHeader convert-
  // with-overrides norm): h-auto/font-normal/whitespace-normal cancel the base
  // control-height/font-medium/nowrap; the row keeps its own justify-between +
  // hover:bg-[var(--app-subtle-bg)]. The tone colors are behavior-coupled
  // (permission decision) and are carried through unchanged — with an explicit
  // hover:text so ghost's hover:text-[var(--app-fg)] can't recolor them on hover.
  const base =
    "flex h-auto w-full items-center justify-between whitespace-normal rounded-md px-2 py-2 text-sm font-normal text-left hover:bg-[var(--app-subtle-bg)]";
  const tone =
    props.tone === "allow"
      ? "text-emerald-600 hover:text-emerald-600"
      : props.tone === "deny"
        ? "text-red-600 hover:text-red-600"
        : "text-[var(--app-link)] hover:text-[var(--app-link)]";

  return (
    <Button
      type="button"
      variant="ghost"
      className={`${base} ${tone}`}
      disabled={props.disabled}
      aria-busy={props.loading === true}
      onClick={props.onClick}
    >
      <span className="flex-1">{props.label}</span>
      {props.loading ? (
        <span className="ml-2 shrink-0">
          <Spinner size="sm" label={null} className="text-current" />
        </span>
      ) : null}
    </Button>
  );
}

export function PermissionFooter(props: {
  api: ApiClient;
  sessionId: string;
  metadata: SessionMetadataSummary | null;
  tool: ChatToolCall;
  disabled: boolean;
  onDone: () => void;
  /** The request could not be shown (#8047): a no to it alone, and no yes. */
  onlyNo?: boolean;
}) {
  const { haptic } = usePlatform();
  const permission = props.tool.permission;
  const [loading, setLoading] = useState<"allow" | "deny" | "abort" | null>(
    null
  );
  const [loadingAllEdits, setLoadingAllEdits] = useState(false);
  const [loadingForSession, setLoadingForSession] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const codex = useMemo(
    () => isCodexSession(props.metadata, props.tool.name),
    [props.metadata, props.tool.name]
  );

  // The card of a request that is asked again (#7975) can come under a finger
  // that just answered the first one, and another card can come under it when
  // this one goes. The hold goes by the card's own id, so it holds this card
  // too, whose presses go by the id of its request.
  useEffect(() => {
    if (!permission?.askedAgain) return;
    holdOtherCards(props.tool.id);
    return () => holdOtherCards(props.tool.id);
  }, [permission?.askedAgain, props.tool.id]);

  // A lost card (#8047) holds them as a whole form does: when it leaves after
  // its No was sent from here, not when it is only drawn anew.
  const lostId = props.onlyNo && permission?.id;
  useLayoutEffect(() => {
    if (!lostId) return;
    cardFooterDrawn(lostId);
    return () => cardFooterGone(lostId);
  }, [lostId]);

  if (!permission) return null;

  const summary = formatPermissionSummary(
    permission,
    props.tool.name,
    props.tool.input,
    codex
  );
  const isPending = permission.status === "pending";
  // Codex asks for the same command again to run it outside its sandbox: only
  // the reason tells the two cards apart (#7975).
  const whyAgain =
    permission.askedAgain && getInputStringAny(props.tool.input, ["reason"]);

  const run = async (
    action: () => Promise<void>,
    hapticType: "success" | "error"
  ) => {
    if (props.disabled) return;
    setError(null);
    try {
      await action();
      haptic.notification(hapticType);
      props.onDone();
    } catch (e) {
      haptic.notification("error");
      setError(e instanceof Error ? e.message : "Request failed");
    }
  };

  const toolName = props.tool.name;
  const isEditTool =
    toolName === "Edit" ||
    toolName === "MultiEdit" ||
    toolName === "Write" ||
    toolName === "NotebookEdit";
  const hideAllowForSession =
    // With no command a yes names nothing, as for a Monitor on an address
    (COMMAND_TOOLS.includes(toolName) &&
      !getInputStringAny(props.tool.input, ["command", "cmd"])) ||
    toolName === "Edit" ||
    toolName === "MultiEdit" ||
    toolName === "Write" ||
    toolName === "NotebookEdit" ||
    toolName === "exit_plan_mode" ||
    toolName === "ExitPlanMode";

  const canAllowForSession = !codex && isPending && !hideAllowForSession;
  const canAllowAllEdits = !codex && isPending && isEditTool;

  const approve = async () => {
    if (!isPending || loading || loadingAllEdits || loadingForSession) return;
    setLoading("allow");
    await run(
      () => props.api.approvePermission(props.sessionId, permission.id),
      "success"
    );
    setLoading(null);
  };

  const approveAllEdits = async () => {
    if (!isPending || loading || loadingAllEdits || loadingForSession) return;
    setLoadingAllEdits(true);
    await run(
      () =>
        props.api.approvePermission(
          props.sessionId,
          permission.id,
          "acceptEdits"
        ),
      "success"
    );
    setLoadingAllEdits(false);
  };

  const approveForSession = async () => {
    if (!canAllowForSession || loading || loadingAllEdits || loadingForSession)
      return;
    setLoadingForSession(true);
    const asked = permission.asked ?? props.tool.input;
    const command = COMMAND_TOOLS.includes(toolName)
      ? getInputStringAny(asked, ["command", "cmd"])
      : null;
    const toolIdentifier = command ? `${toolName}(${command})` : toolName;
    await run(
      () =>
        props.api.approvePermission(props.sessionId, permission.id, {
          allowTools: [toolIdentifier],
        }),
      "success"
    );
    setLoadingForSession(false);
  };

  const deny = async () => {
    if (!isPending || loading || loadingAllEdits || loadingForSession) return;
    setLoading("deny");
    if (props.onlyNo) cardAnswerSent(permission.id);
    await run(
      () =>
        props.onlyNo
          ? props.api.denyPermission(props.sessionId, permission.id, {
              decision: "denied",
            })
          : props.api.denyPermission(props.sessionId, permission.id),
      "success"
    );
    setLoading(null);
  };

  const codexApprove = async (
    decision: "approved" | "approved_for_session"
  ) => {
    if (!isPending || loading || loadingForSession) return;
    if (decision === "approved_for_session") {
      setLoadingForSession(true);
      await run(
        () =>
          props.api.approvePermission(props.sessionId, permission.id, {
            decision,
          }),
        "success"
      );
      setLoadingForSession(false);
      return;
    }
    setLoading("allow");
    await run(
      () =>
        props.api.approvePermission(props.sessionId, permission.id, {
          decision,
        }),
      "success"
    );
    setLoading(null);
  };

  const codexAbort = async () => {
    if (!isPending || loading || loadingForSession) return;
    setLoading("abort");
    await run(
      () =>
        props.api.denyPermission(props.sessionId, permission.id, {
          decision: "abort",
        }),
      "success"
    );
    setLoading(null);
  };

  if (!isPending) {
    if (props.onlyNo) return null;
    // Keep the thread minimal: approval is already reflected by tool state/icon.
    // Only surface a short message when the permission was denied/canceled and we have a reason.
    if (permission.status !== "denied" && permission.status !== "canceled")
      return null;
    if (!permission.reason) return null;

    return <div className="mt-2 text-xs text-red-600">{permission.reason}</div>;
  }

  const no = (
    <PermissionRowButton
      label="Deny"
      tone="deny"
      loading={loading === "deny"}
      disabled={
        props.disabled ||
        loading !== null ||
        loadingAllEdits ||
        loadingForSession
      }
      onClick={deny}
    />
  );

  // A press on this card is ignored while another card holds it (an MCP
  // elicitation card just answered or gone: the chat slides; #6606 round 9), or
  // when the card of a request that is asked again came or went (#7975).
  return (
    <div className="mt-2" {...heldPressProps(permission.id)}>
      {props.onlyNo ? null : (
        <div className="text-xs text-[var(--app-hint)]">{summary}</div>
      )}
      {whyAgain && !props.onlyNo ? (
        <div className="mt-1 break-words text-sm text-[var(--app-fg)]">
          Reason: {whyAgain}
        </div>
      ) : null}

      {error ? <div className="mt-2 text-xs text-red-600">{error}</div> : null}

      <div className="mt-2 flex flex-col gap-1">
        {props.onlyNo ? (
          no
        ) : codex ? (
          <>
            <PermissionRowButton
              label="Yes"
              tone="allow"
              loading={loading === "allow"}
              disabled={props.disabled || loading !== null || loadingForSession}
              onClick={() => codexApprove("approved")}
            />
            <PermissionRowButton
              label="Yes for session"
              tone="neutral"
              loading={loadingForSession}
              disabled={props.disabled || loading !== null || loadingForSession}
              onClick={() => codexApprove("approved_for_session")}
            />
            <PermissionRowButton
              label="Abort"
              tone="deny"
              loading={loading === "abort"}
              disabled={props.disabled || loading !== null || loadingForSession}
              onClick={codexAbort}
            />
          </>
        ) : (
          <>
            <PermissionRowButton
              label="Allow"
              tone="allow"
              loading={loading === "allow"}
              disabled={
                props.disabled ||
                loading !== null ||
                loadingAllEdits ||
                loadingForSession
              }
              onClick={approve}
            />
            {canAllowForSession ? (
              <PermissionRowButton
                label="Allow for session"
                tone="neutral"
                loading={loadingForSession}
                disabled={
                  props.disabled ||
                  loading !== null ||
                  loadingAllEdits ||
                  loadingForSession
                }
                onClick={approveForSession}
              />
            ) : null}
            {canAllowAllEdits ? (
              <PermissionRowButton
                label="Allow all edits"
                tone="neutral"
                loading={loadingAllEdits}
                disabled={
                  props.disabled ||
                  loading !== null ||
                  loadingAllEdits ||
                  loadingForSession
                }
                onClick={approveAllEdits}
              />
            ) : null}
            {no}
          </>
        )}
      </div>
    </div>
  );
}
