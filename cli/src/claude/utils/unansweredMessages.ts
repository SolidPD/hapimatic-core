// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7449: the messages one Claude child was given and has not answered.
 *
 * An empty result has `duration_api_ms` 0 and no text. The Agent SDK reference
 * lists that field (`SDKResultMessage`) and does not say what 0 means. Observed
 * in #635 (March 2026, Claude Code version not recorded): such results came at
 * once, at no cost, ten times and more in a row, and the message got no answer.
 * After three in a row the conversation is given up (`claudeRemote`), and every
 * message without an answer goes to the new one.
 *
 * Handing back needs a bound: when nothing answers, putting every message back
 * each time never ends. So a message is handed back once. When it then gets an
 * empty result again, one chat line names it at that result and it is dropped
 * here; named only at the third one, a message with one or two empty results
 * would vanish without a word.
 *
 * Pure state: `claudeRemote` tells it what was pushed and what came back, posts
 * the lines and puts the messages back in the queue.
 */

/** The longest part of a message shown in the chat line that names it. */
export const UNANSWERED_TEXT_MAX = 200;

/** What {@link UnansweredMessages} reads of a message. */
export interface HandBackMessage {
  message: string;
  /** It was handed back before (`QueuedMessage.handedBack` in MessageQueue2). */
  handedBack?: true;
}

function notSentAgainLine(message: string): string {
  const chars = [...message.replace(/\s+/g, " ").trim()];
  const text =
    chars.length > UNANSWERED_TEXT_MAX
      ? `${chars.slice(0, UNANSWERED_TEXT_MAX - 3).join("")}...`
      : chars.join("");
  return `Claude gave no answer to this message, in a new conversation either. It is not sent again: ${text}`;
}

/** The messages of ONE Claude child that have no answer yet, oldest first. */
export class UnansweredMessages<T extends HandBackMessage> {
  private waiting: T[] = [];

  /** Call after each push of a message that may be sent again. */
  pushed(message: T): void {
    this.waiting.push(message);
  }

  /** Call at a result that is not empty: nothing pushed so far goes back. */
  answered(): void {
    this.waiting = [];
  }

  /**
   * Call at an empty result. Returns one chat line for each message that was
   * handed back before and still has no answer; those are not kept any longer.
   */
  empty(): string[] {
    const given = this.waiting.filter(m => m.handedBack);
    this.waiting = this.waiting.filter(m => !m.handedBack);
    return given.map(m => notSentAgainLine(m.message));
  }

  /**
   * The messages to hand back when the conversation is given up. Whoever takes
   * the list lowers the consumed report before it waits for the child: a wrapper
   * killed in that wait would otherwise lose every one of them without a word.
   */
  takeAll(): T[] {
    const all = this.waiting;
    this.waiting = [];
    return all;
  }
}
