// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7442: the one place that puts a user's message into the wrapper's
 * queue. It lives here, not in runClaude, so the rule for a typed `/compact`
 * and `/clear` can be tested against the real queue.
 */
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/ui/logger";
import type { MessageIdentity, MessageQueue2 } from "@/utils/MessageQueue2";
import type { EnhancedMode } from "../loop";

export interface EnqueueUserTextOptions {
  queue: MessageQueue2<EnhancedMode>;
  /** The message as the user sent it. */
  text: string;
  /** The mode, model and effort the message was sent with. */
  mode: EnhancedMode;
  /** Issue #4194: the stored message the text came from, when it has one. */
  identity?: MessageIdentity;
  /** Posts one line in the chat. */
  postLine: (line: string) => void;
}

/** Posted when a `/clear` arrives while messages wait (#7442, R2). */
const CLEAR_WAITS_LINE =
  "The messages sent before this /clear are answered first. Then the conversation is cleared.";

/**
 * Queues one user message. A typed `/compact` or `/clear` runs alone, and no
 * waiting message is ever dropped for it (issue #7442):
 * - `/compact` keeps the conversation, so it goes ahead of what waits;
 * - `/clear` ends the conversation, so it waits its turn: what was sent before
 *   it is answered in the conversation it was written for.
 */
export function enqueueUserText(opts: EnqueueUserTextOptions): void {
  const { queue, text, mode, identity } = opts;
  const command = parseSpecialCommand(text);

  if (command.type === "compact") {
    logger.debug("[start] Detected /compact command");
    queue.pushIsolate(command.originalMessage || text, mode, {
      identity,
      ahead: true,
    });
    return;
  }

  if (command.type === "clear") {
    logger.debug("[start] Detected /clear command");
    if (queue.size() > 0) opts.postLine(CLEAR_WAITS_LINE);
    queue.pushIsolate(text, mode, { identity });
    return;
  }

  // Issue #4194 (Task 1): the stored message's identity rides the item.
  queue.push(text, mode, { identity });
}
