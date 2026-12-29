// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7428: the API refused the 1M option Hapimatic asked for. It is an
 * entitlement check on the account, so the same account and model start without
 * the option from then on, and their meter keeps Claude Code's own 200,000. It
 * counts only while the installed Claude Code is one the option is sent to
 * (`assumesSmallWindow`); after an update nothing here holds a session back.
 */
import { splitModelPin, undatedModelId } from "@hapi/protocol";
import type { Metadata } from "@/api/types";
import { logger } from "@/ui/logger";
import { readBoundAccountUuid } from "./accountTokenInjection";
import { extractAssistantText } from "./utils/apiLimitSignal";

export interface WindowRefusal {
  accountUuid: string | null;
  /** Without `[1m]`. */
  model: string;
}

export interface WindowRefusals {
  read(): WindowRefusal | null;
  record(refusal: WindowRefusal): void;
}

const REFUSED_KIND = "long_context_credits_required";
const REFUSED_TEXT = "API Error: Usage credits required for 1M context";

/** The chat line of a session that starts its Claude process again by itself. */
export const REFUSED_SDK_LINE =
  "This account cannot use the 1M context option for this model (it needs usage credits). The session goes on without the option from the next message.";
/** The chat line of a terminal session, which only a reconnect starts again. */
export const REFUSED_TERMINAL_LINE =
  "This account cannot use the 1M context option for this model (it needs usage credits). Reconnect this session to go on without the option.";

/** The refusal this process works with: one wrapper is one session. */
let latest: WindowRefusal | null = null;

/** Takes over a refusal known from before, or none. */
export function adoptWindowRefusal(
  refusal: WindowRefusal | null | undefined
): void {
  latest = refusal ?? null;
}

/** The memory of this process alone (an editor session has no other). */
export const processWindowRefusals: WindowRefusals = {
  read: () => latest,
  record: refusal => {
    latest = refusal;
    logger.debug(
      `[model-window] the API refused the 1M option for ${refusal.model} on account ${refusal.accountUuid ?? "none"}; the next start goes without it`
    );
  },
};

/** The same memory, kept in the session's record for the next wrapper too. */
export function sessionWindowRefusals(client: {
  updateMetadata(handler: (metadata: Metadata) => Metadata): void;
}): WindowRefusals {
  return {
    read: processWindowRefusals.read,
    record: refusal => {
      processWindowRefusals.record(refusal);
      client.updateMetadata(metadata => ({
        ...metadata,
        windowRefusal: refusal,
      }));
    },
  };
}

/** Whether a refusal is about this process's account and this model. */
export function refusalCovers(
  refusal: WindowRefusal | null,
  model: string | null | undefined
): boolean {
  const pin = splitModelPin(model);
  return (
    refusal !== null &&
    pin !== undefined &&
    refusal.accountUuid === readBoundAccountUuid() &&
    undatedModelId(refusal.model) === undatedModelId(pin.id)
  );
}

/**
 * Whether a message is the API's refusal of the 1M option: an assistant record
 * Claude Code itself marked as an API error. The sdk stream and the transcript
 * spell the marks differently. Read the RAW sdk message: `sdkToLogConverter`
 * drops its mark on purpose (#4936).
 */
export function isWindowRefusal(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  if (m.type !== "assistant") return false;
  if (m.is_api_error_message !== true && m.isApiErrorMessage !== true) {
    return false;
  }
  const kind = m.api_error ?? m.apiError;
  if (kind !== undefined && kind !== null) return kind === REFUSED_KIND;
  return extractAssistantText(m.message).trimStart().startsWith(REFUSED_TEXT);
}

/**
 * tmux and pty: watches the transcript for the refusal of a suffix that came
 * from us (`suffixedModel`). `true`: the message was that refusal, so the caller
 * keeps it from the detectors that report to auto-recovery. The first one is
 * recorded and answered with one chat line; no Stop hook ends such a turn, and
 * `StopFailure` (#4684) may come later, so `thinking` is cleared here.
 */
export function createTerminalRefusalWatch(session: {
  client: {
    updateMetadata(handler: (metadata: Metadata) => Metadata): void;
    sendSessionEvent(event: { type: "message"; message: string }): void;
  };
  onThinkingChange(thinking: boolean): void;
}): (message: unknown, suffixedModel: string | null) => boolean {
  let told = false;
  return (message, suffixedModel) => {
    if (suffixedModel === null || !isWindowRefusal(message)) return false;
    session.onThinkingChange(false);
    if (!told) {
      told = true;
      sessionWindowRefusals(session.client).record({
        accountUuid: readBoundAccountUuid(),
        model: suffixedModel,
      });
      session.client.sendSessionEvent({
        type: "message",
        message: REFUSED_TERMINAL_LINE,
      });
    }
    return true;
  };
}
