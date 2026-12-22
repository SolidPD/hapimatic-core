// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7443: what the SDK launcher does when a launch fails because the
 * session's transcript is there but cannot be read. That is no crash of Claude:
 * the session stays, its waiting messages stay where they are, and the wait ends
 * when the file can be read again.
 *
 * The wait looks at the file itself instead of launching again, because the
 * launcher reads the account and key stores before each launch, outside its
 * error handling: on the disk that just failed, that could end the session. It
 * lives here, not in the launcher, which is at the 1,500-line limit.
 */
import { setTimeout as pause } from "node:timers/promises";
import { logger } from "@/ui/logger";
import type { MessageQueue2, QueuedMessage } from "@/utils/MessageQueue2";
import {
  claudeCheckSession,
  transcriptHasMessage,
  TranscriptUnreadableError,
} from "./claudeCheckSession";
import { resumeSessionIdFromArgs } from "./resumeArgs";

/** The pauses before each look at the file; the last one repeats. */
export const TRANSCRIPT_RETRY_PAUSES_MS: readonly number[] = [
  2_000, 4_000, 8_000, 16_000, 30_000, 60_000,
];
/** A message that arrives during a pause shows as waiting within this time. */
const STEP_MS = 1_000;
/** A wait that begins this soon after the last one goes on with its pauses. */
const SAME_TROUBLE_MS = 60_000;
/** The last look of a session's last wait, and when the file was back. */
const lastWaits = new WeakMap<object, { look: number; endedAt: number }>();

/** What {@link holdForTranscript} needs of the SDK launcher's session. */
export type TranscriptHoldSession = {
  queue: { size(): number };
  onThinkingChange(thinking: boolean): void;
  client: {
    readonly sessionId: string;
    sendSessionEvent(event: { type: "message"; message: string }): void;
  };
};

/**
 * The first launch of a new wrapper has no session id yet, only `--resume`, and
 * claudeRemote then makes no check: it would take a message, and Claude would end
 * on a transcript it cannot read. So look first; only a failed look matters here
 * (it throws {@link TranscriptUnreadableError}), any answer is left to Claude.
 *
 * The consumed ack is declared before the look, not with claudeRemote's options
 * after it: the hub gives the messages of a replaced wrapper to the next one only
 * if it had declared (#4194), and this one may be replaced while it waits.
 */
export function checkResume(
  session: {
    sessionId: string | null;
    path: string;
    claudeArgs?: string[];
    declareConsumedAck(): void;
  },
  configDir?: string
): void {
  if (session.sessionId) return;
  const id = resumeSessionIdFromArgs(session.claudeArgs);
  if (id === null) return;
  session.declareConsumedAck();
  claudeCheckSession(id, session.path, configDir);
}

/**
 * Waits until the transcript of a {@link TranscriptUnreadableError} can be read
 * again, or until `signal` (a stop, a switch, an exit) aborts. It takes no
 * message, counts no failure and says one chat line when the wait begins and
 * one when the file is back. While a message waits (in the queue, or `parked`
 * in the launcher) the session reads as working, never as idle. Returns false,
 * doing nothing, for any other error; on true the launcher's loop continues.
 */
export async function holdForTranscript(
  e: unknown,
  session: TranscriptHoldSession,
  signal: AbortSignal,
  parked: () => boolean = () => false
): Promise<boolean> {
  if (!(e instanceof TranscriptUnreadableError)) return false;
  if (signal.aborted) return true;
  const say = (message: string): void =>
    session.client.sendSessionEvent({ type: "message", message });

  logger.warn(`[remote]: ${e.message}; waiting for it, not a crash (#7443)`);
  logger.reportError({
    category: "session-transcript-unreadable",
    severity: "warn",
    sessionId: session.client.sessionId,
    message: e.message,
  });
  say(
    `This session's conversation file cannot be read right now (${e.code}: ${e.file}). ` +
      `Waiting messages are kept in order, and Hapimatic tries again by itself, ` +
      `at most a minute apart. Press Stop to try at once.`
  );

  let working = false;
  const showWork = (now: boolean): void => {
    if (now === working) return;
    working = now;
    session.onThinkingChange(now);
  };
  try {
    const last = lastWaits.get(session);
    lastWaits.delete(session);
    const goesOn =
      last && performance.now() - last.endedAt < SAME_TROUBLE_MS
        ? last.look + 1
        : 0;
    for (let look = goesOn; ; look++) {
      let left =
        TRANSCRIPT_RETRY_PAUSES_MS[look] ??
        TRANSCRIPT_RETRY_PAUSES_MS[TRANSCRIPT_RETRY_PAUSES_MS.length - 1];
      for (; left > 0; left -= STEP_MS) {
        showWork(parked() || session.queue.size() > 0);
        try {
          await pause(Math.min(left, STEP_MS), undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (signal.aborted) return true;
      }
      try {
        // Any answer means the file can be read; the launch makes its own check.
        transcriptHasMessage(e.file);
      } catch (error) {
        logger.debug(`[remote]: look ${look + 1} at the transcript`, error);
        continue;
      }
      logger.warn(`[remote]: the transcript can be read again: ${e.file}`);
      say("The conversation file can be read again. The session goes on.");
      lastWaits.set(session, { look, endedAt: performance.now() });
      return true;
    }
  } finally {
    showWork(false);
  }
}

/**
 * Puts a message the launcher had parked for its next launch back at the front
 * of the queue, with all it carried. Returns null, the new parked message. A
 * launcher that hands over to the next one passes `exceptReset`: a parked
 * context reset ends with its launcher (its actuator reports it failed).
 */
export function unpark<T>(
  queue: MessageQueue2<T>,
  parked: QueuedMessage<T> | null,
  options: { exceptReset?: boolean } = {}
): null {
  if (parked && !(options.exceptReset && parked.control === "reset")) {
    const { message, mode, isolate, control, identity } = parked;
    queue.unshift(message, mode, { isolate, control, identity });
  }
  return null;
}
