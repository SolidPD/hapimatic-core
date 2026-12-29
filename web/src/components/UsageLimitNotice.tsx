// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from "@/api/client";
import { noAnswerSpeaks } from "@/components/SignInRestartWait";
import { useQueuedMessages } from "@/hooks/queries/useQueuedMessages";
import { formatPickTime, resolvePinZone } from "@/lib/pins/zoneTime";
import type { Session } from "@/types/api";

/** "resets at 1:10 AM", "resets Mon 1:10 AM", "reset Dec 25, 1:10 AM". */
function resets(at: number, now: number): string {
  const time = formatPickTime(at, now, resolvePinZone());
  const day = /^\d/.test(time) ? "at " : "";
  return `${at > now ? "resets" : "reset"} ${day}${time}`;
}

/**
 * Issue #1647: the account's usage limit, above the composer: a limit ends the
 * turn, and without this box the session would only look idle. It goes when
 * Claude answers again; an ended session never shows a stale one.
 *
 * Issue #4569: while messages wait it says what they do. Without a time, or when
 * nothing wakes the session by itself (`limitWaitsForPress`), that is his press.
 * A refused sign-in's own notice speaks for the queue (`RestartNotice`), and at
 * the terminal nobody does.
 *
 * Issue #8165: with that mark and no message waiting it says that the session
 * sleeps. Not without the mark: a limit without a time can still be tried again by
 * the hub, which the page cannot see. Nor while a helper or a shell of the session
 * runs: its end makes Claude go on.
 */
export function UsageLimitNotice(props: {
  api: ApiClient | null;
  session: Session;
}) {
  const { session } = props;
  const { length } = useQueuedMessages(props.api, session.id);
  const limit = session.rateLimited;
  if (!session.active || !limit) return null;
  if (noAnswerSpeaks(session, length)) return null; // #8219
  const when = limit.resetAt && resets(limit.resetAt, Date.now());
  const said = limit.resetText && `resets ${limit.resetText}`;
  const mute = session.signInRefused || session.agentState?.controlledByUser;
  // #8219: without a trial (null) none goes behind the reset by itself either.
  const tried = session.noAnswer?.trialAt !== null;
  const timed = when && !session.limitWaitsForPress && tried;
  const { running = 0, shells } = session.backgroundAgents ?? {};
  const works = running > 0 || (shells?.running ?? 0) > 0;
  let what = "Rate-limited";
  let then = `Session limit reached — ${when || said || "waiting for the quota window to reset"}`;
  let title =
    "This session hit the Anthropic subscription session limit and is waiting for the quota window to reset";
  if (length > 0 && !mute) {
    what = timed ? `Usage limit reached. It ${when}.` : "Usage limit reached";
    then = timed
      ? "Your messages in the queue go out after that."
      : "Your messages wait. Press Send Queue to try now.";
  } else if (session.limitWaitsForPress && !mute && !works) {
    const known = when || said;
    what = known ? `Usage limit reached. It ${known}.` : "Usage limit reached";
    then = "This session won't go on by itself. Send a message to wake it.";
    title = then;
  }
  return (
    <div className="px-3 pb-1">
      <div
        className="mx-auto flex w-full max-w-content items-center gap-2.5 rounded-md border border-[var(--app-badge-warning-border)] bg-[var(--app-badge-warning-bg)] p-3 text-left text-sm text-[var(--app-badge-warning-text)]"
        title={title}
      >
        <span className="text-base leading-none" aria-hidden="true">
          ⏳
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{what}</span>
          <span className="block opacity-90">{then}</span>
        </span>
      </div>
    </div>
  );
}
