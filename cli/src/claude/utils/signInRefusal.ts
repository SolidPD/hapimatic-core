// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #8037: how a refused sign-in is told, by a published field and never by a
 * text: `error` on Claude's own message in the standard launcher (Agent SDK,
 * `SDKAssistantMessage.error`), and on the `StopFailure` hook under tmux and pty.
 * A usage limit, an overloaded service and a sign-in that another process is just
 * renewing carry other values.
 */
import type { SDKMessage } from "@/claude/sdk/types";

export const SIGN_IN_REFUSED = "authentication_failed";

/** The line in the chat at a message that met it. The Lead PM's words. */
export const SIGN_IN_REFUSED_LINE =
  "The last message sent to Claude got no answer, because Claude's sign-in was refused. When the sign-in works again, send that one again if you still need it.";

/**
 * Standard launcher: true for a refused sign-in, false for a real answer, null for
 * what says nothing about the sign-in: another error, a record that Claude Code
 * wrote itself, and every frame of a helper (`agent_id` since Agent SDK 0.3.292).
 */
export function signInRefusal(frame: SDKMessage): boolean | null {
  if (frame.type !== "assistant") return null;
  if (frame.parent_tool_use_id != null || frame.agent_id != null) return null;
  if (frame.error === SIGN_IN_REFUSED) return true;
  const { model } = (frame.message ?? {}) as { model?: unknown };
  return frame.error == null && model !== "<synthetic>" ? false : null;
}
