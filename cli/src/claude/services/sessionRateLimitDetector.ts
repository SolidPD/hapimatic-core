// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The RateLimitDetector wiring shared by every launcher (#6065, #4569). Like the
 * #1101 `mcpToggleService` factories, one factory is the symmetry contract: every
 * launcher reports a usage-window cap the same way, and the wiring is unit-tested
 * here once instead of per launcher. The transcript launchers (pty, tmux, local)
 * feed it their records; the standard launcher feeds it Claude's raw frames
 * (`limitFrames`), and tmux and pty their `StopFailure` hook (`runClaude.ts`).
 * The same two say whether Claude could answer (#8219, #8233).
 */

import {
  classifyApiLimitSignal,
  isCreditBalanceLowText,
} from "@hapi/protocol/apiErrorClasses";
import type { SDKMessage } from "../sdk/types";
import type { RawJSONLines } from "../types";
import { extractActivityEpochMs } from "../utils/activityEpoch";
import {
  RATE_LIMIT_STATUS,
  RateLimitDetector,
  matchSessionLimit429,
} from "../utils/rateLimitDetector";
import { extractAssistantText } from "../utils/apiLimitSignal";
import { signInRefusal } from "../utils/signInRefusal";
import { isWindowRefusal } from "../windowRefusal";

type RateLimited = {
  resetText: string;
  resetAt: number | null;
  since: number;
  unansweredAt?: number;
};

/** The session surface the detector drives (AgentSessionBase satisfies it). */
export interface RateLimitSessionSink {
  setRateLimited(state: RateLimited | null): void;
  rateLimited?: RateLimited | null;
  /** #4569: the session's one detector, whichever launcher runs. */
  limits?: RateLimitDetector | null;
  onThinkingChange(thinking: boolean): void;
  promptUnanswered?: boolean;
  signInRefused?: { since: number } | null;
  setSignInRefused?(refused: boolean): void;
  noAnswer?: { since: number } | null;
  setNoAnswer?(why: "trial" | "no-trial" | null, early?: boolean): void;
  mode?: "local" | "remote";
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

/** The session's detector: the one it has, or a new one that it then keeps. */
export function createSessionRateLimitDetector(
  session: RateLimitSessionSink,
  opts: {
    /** Test seam: the clock that stamps `since`. Defaults to Date.now. */
    now?: () => number;
  } = {}
): RateLimitDetector {
  if (session.limits) return session.limits;
  const now = opts.now ?? Date.now;
  let recorded: RateLimitSessionSink["signInRefused"];
  let recordedFailure: RateLimitSessionSink["noAnswer"];
  session.limits = new RateLimitDetector(
    // Issue #1647: the rising edge flips the session into the rate-limited
    // state, which also clears `thinking`: a rate-limited turn fires no Stop
    // hook under the transcript launchers, so the #1611 latch would stick.
    // Issue #4569: a later refusal brings its own time and keeps `since`. A time
    // that is past counts as none, and so does "1:10am" heard at 1:12am, which
    // reads as tomorrow's: a five-hour limit resets within five hours.
    (_sessionId, { resetText, resetAt, fiveHour }, unanswered) => {
      const at = now();
      const ahead = (resetAt ?? at) - at;
      const known = ahead > 0 && !(fiveHour && ahead > FIVE_HOURS_MS);
      const { since = at, unansweredAt } = session.rateLimited ?? {};
      const met = unanswered ? at : unansweredAt;
      session.setRateLimited({
        resetText,
        resetAt: known ? resetAt : null,
        since,
        ...(met === undefined ? {} : { unansweredAt: met }),
      });
    },
    // Issue #3235: clear the chip on the FALLING edge (genuine forward
    // progress). onThinkingChange does not clear `rateLimited`.
    () => session.setRateLimited(null),
    // Issue #4936: an API spend cap / user-set spend limit never latches the
    // chip (it is not a usage window), so clear `thinking` at that turn
    // boundary: TurnEndDetector skips synthetic records and no Stop hook fires
    // on an API-error turn under the transcript launchers.
    // Issue #8219: this record can be read before the hook comes, so the word goes
    // first here too. At the terminal, where sdk reads it as well, the hook alone.
    () => {
      if (session.mode === "remote") session.setNoAnswer?.("no-trial");
      recordedFailure = session.noAnswer; // #8191: this is its own record
      session.onThinkingChange(false);
    },
    // Issue #8037: the one reader of every such record under tmux and pty. A turn
    // that he stops has no Stop hook, so the answer itself takes the word back. It
    // is read up to three seconds late: one from before the refusal says nothing.
    answer => {
      session.promptUnanswered = false;
      // #8191: behind the refusal's own record in Claude's file each one is new.
      const refused = session.signInRefused;
      const stamp = extractActivityEpochMs(answer) ?? 0;
      if (refused && (refused === recorded || stamp > refused.since))
        session.setSignInRefused?.(false);
      const failed = session.noAnswer; // #8219: the same
      if (failed && (failed === recordedFailure || stamp > failed.since))
        session.setNoAnswer?.(null);
    },
    () => {
      recorded = session.signInRefused;
      recordedFailure = session.noAnswer;
    }
  );
  return session.limits;
}

/**
 * Issue #4569: a refusal that a frame or a hook tells, in the shape of the
 * transcript's own record, when it is a usage limit's; null for every other one.
 */
export function usageLimitRecord(
  error: unknown,
  message: unknown,
  more: object = {}
): RawJSONLines | null {
  if (error !== "rate_limit") return null;
  const marks = { isApiErrorMessage: true, apiErrorStatus: RATE_LIMIT_STATUS };
  const record = { type: "assistant", message, ...marks, ...more };
  const said = record as unknown as RawJSONLines;
  return matchSessionLimit429(said) === null ? null : said;
}

/**
 * Issue #8219: whether a failed turn says that Claude could not answer. "trial": it
 * passes by itself. "no-trial": somebody has to mend it. Null: Claude has answered,
 * or another hold has it. The text goes first: Claude files no credit and a spend
 * limit under other words too. The hook names no HTTP status, so both are asked.
 */
export function noAnswerCause(
  hook: Record<string, unknown>,
  usageLimit: boolean
): "trial" | "no-trial" | null {
  if (usageLimit) return null;
  const { error, last_assistant_message: words } = hook;
  const text = typeof words === "string" ? words : "";
  const spent = [400, 429].some(
    status => classifyApiLimitSignal({ status, text }).kind === "spend-limit"
  );
  if (spent || isCreditBalanceLowText(text)) return "no-trial";
  if (TO_MEND.includes(String(error))) return "no-trial";
  return PASSING.includes(String(error)) ? "trial" : null;
}

// "overloaded" comes in a raw frame alone (#8233), never from the hook.
const PASSING = ["server_error", "unknown", "rate_limit", "overloaded"];
const TO_MEND = [
  "billing_error",
  "account_on_hold",
  "oauth_org_not_allowed",
  "cloud_credential_error",
  "model_not_found",
];

/**
 * Issue #4569: the standard launcher's reader, for `claudeRemote`'s options. It
 * reads the raw frame, because the hub has to hear of the limit no later than that
 * the session is at rest. Issue #8233: and whether Claude could answer, in #8219's
 * words. True for a usage limit's refusal and for an outage: its message is not
 * handed back. Every other `rate_limit` answers false, as before; a helper's too.
 */
export function limitFrames(session: RateLimitSessionSink): {
  onAssistantFrame: (frame: SDKMessage, unanswered: boolean) => boolean;
} {
  const limits = createSessionRateLimitDetector(session);
  return {
    onAssistantFrame: (frame, unanswered) => {
      const { error, message, api_error_code: apiErrorCode } = frame;
      const helper = frame.parent_tool_use_id != null || frame.agent_id != null;
      const refusal = helper
        ? null
        : usageLimitRecord(error, message, { apiErrorCode });
      const answer = { type: "assistant", message } as unknown as RawJSONLines;
      const said = refusal ?? (signInRefusal(frame) === false ? answer : null);
      if (said) limits.processMessage(said, null, unanswered);
      const answered = signInRefusal(frame) === false;
      if (helper || isWindowRefusal(frame) || (!answered && error == null))
        return refusal !== null;
      const words = extractAssistantText(message);
      const hook = { error, last_assistant_message: words };
      const cause = answered ? null : noAnswerCause(hook, refusal !== null);
      session.setNoAnswer?.(cause, true); // here the first trial comes early
      return refusal !== null || (cause !== null && error !== "rate_limit");
    },
  };
}
