// SPDX-License-Identifier: AGPL-3.0-only
import type React from "react";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/api/client";
import type { ScrollState } from "@/components/AssistantChat/HappyThread";
import { LockIcon, RotateCcwIcon } from "@/components/icons";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import { useQueuedMessages } from "@/hooks/queries/useQueuedMessages";
import { queryKeys } from "@/lib/query-keys";
import type { Session, SessionSummary } from "@/types/api";

/*
 * Issue #7735 (R5): a session's restart for its account's new sign-in waits
 * while somebody holds the session or while it works, and the page says so: a
 * notice in the chat and a chip on the session's row. The hub sets the field
 * and takes it back; nothing here decides whether a restart waits.
 *
 * Issue #8037: the same place says why the messages in the queue wait while
 * Claude's sign-in is refused. One notice, never two. Nothing of it is said while
 * somebody works at the session's terminal. Issue #8219: and while Claude could
 * not answer.
 */

const WHAT = "This session restarts by itself for its account's new sign-in.";
const UNTIL_THEN =
  "Until then a request can fail, because the session may still run on the old sign-in.";
const WHY_OTHER = "It waits and is tried again every 30 seconds.";
/** By the hub's word (`RestartWaitWord`); a word that is not here reads as `other`. */
const WHY = new Map([
  ["terminal", "It waits because the session is open at a terminal."],
  ["turn", "It waits until the running turn has ended."],
  ["helpers", "It waits until the helpers in the background are done."],
  [
    "commands",
    "It waits until a command in the background has ended. To restart now, press Disconnect, then Reconnect; that ends the command.",
  ],
  ["folder", "It waits because its working folder cannot be read."],
  [
    "unknown",
    "It waits because Hapimatic cannot tell whether the session is working.",
  ],
]);

const REFUSED = [
  "Claude's sign-in was refused, so your messages wait in the queue.",
  "Sign in again, or press Send Queue to try now.",
];
/** #8010: a session on an API key has no sign-in to renew. */
const KEY_REFUSED = [
  "The API key was refused, so your messages wait in the queue.",
  "Choose an account or another key in Session Configuration, or press Send Queue to try now.",
];
const NO_ANSWER = [
  "Claude could not answer, so your messages wait in the queue until Claude answers again.",
  "To try now, press Send Queue.",
];
const QUEUE_AFTER_IT = "Your messages in the queue go out after it.";
const REFUSED_ROW =
  "Claude's sign-in was refused. Messages in its queue wait until it works again.";

type Waiting = Pick<
  SessionSummary,
  "active" | "signInRestartWait" | "signInRefused"
>;

/**
 * Issue #8219: whether messages wait because Claude could not answer and nothing
 * else speaks for them. A usage limit does until its reset (`UsageLimitNotice`,
 * which asks this too: one notice, never two; none while the hub is out of reach).
 */
export function noAnswerSpeaks(session: Session, queued: number): boolean {
  const mute = session.signInRefused || session.agentState?.controlledByUser;
  if (!session.noAnswer || !queued || mute) return false;
  const { resetAt } = session.rateLimited ?? { resetAt: 0 };
  return resetAt !== null && resetAt <= Date.now();
}

/**
 * What the page says, or null for nothing. An ended session has nothing.
 * `held`: why the messages in its queue wait, null when none does.
 */
function sentences(
  session: Waiting,
  held: string[] | null = null
): string[] | null {
  if (!session.active) return null;
  const wait = session.signInRestartWait;
  if (!wait) return held;
  const why = WHY.get(wait.reason);
  const last = held ? [QUEUE_AFTER_IT] : why ? [UNTIL_THEN] : [];
  return [WHAT, why ?? WHY_OTHER, ...last];
}

/**
 * True while the chat's own query fails, from its second failed read in a row:
 * the page keeps the session's last record then, and nobody can say that its
 * restart is still asked for. The query itself says "error" only after its last
 * try, for a machine that went away about two minutes later (`queryRetry`).
 * Reads the query cache without fetching (as `useSessionOpenPinCount` does).
 */
function useOutOfReach(sessionId: string): boolean {
  const queryClient = useQueryClient();
  const key = queryKeys.session(sessionId);
  const hash = hashKey(key);
  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe(event => {
        if (event.query.queryHash === hash) onChange();
      }),
    [queryClient, hash]
  );
  const read = () => {
    const state = queryClient.getQueryState(key);
    return state?.status === "error" || (state?.fetchFailureCount ?? 0) > 1;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** The chat's notice, above the composer. */
export function RestartNotice(props: {
  api: ApiClient | null;
  session: Session;
  /** What the thread above the composer reports; null before its first report. */
  scrollState: ScrollState | null;
}) {
  const { scrollState } = props;
  const outOfReach = useOutOfReach(props.session.id);
  const { length } = useQueuedMessages(props.api, props.session.id);
  const queued = props.session.agentState?.controlledByUser ? 0 : length;
  const refused = props.session.metadata?.apiKeyId ? KEY_REFUSED : REFUSED;
  const unanswered = noAnswerSpeaks(props.session, queued) ? NO_ANSWER : null;
  const held = queued && props.session.signInRefused ? refused : unanswered;
  const lines = outOfReach ? null : sentences(props.session, held);
  const text = lines?.join(" ");

  // The notice takes its height from the thread, and the thread follows its own
  // content only: the newest line would slip under the notice. So a thread that
  // follows is sent to its end, by its own writer (`chat-thread-scroll.md`). A
  // reader who has scrolled up is never moved.
  const box = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const now = box.current?.offsetHeight ?? 0;
    const grew = now - height.current;
    height.current = now;
    if (grew > 0 && scrollState && !scrollState.showJumpButton) {
      scrollState.scrollToBottom();
    }
  }, [text, scrollState]);

  if (!lines) return null;
  const [what, ...rest] = lines;
  return (
    <div ref={box} className="px-3 pb-1">
      {/* One flowing text on a phone, where a sentence is longer than a line. */}
      <p
        role="status"
        data-testid="sign-in-restart-wait"
        className="mx-auto w-full max-w-content rounded-md border border-[var(--app-badge-warning-border)] bg-[var(--app-badge-warning-bg)] px-3 py-1.5 text-left text-xs text-[var(--app-badge-warning-text)]"
      >
        <span className="font-semibold sm:block">{what}</span>
        {rest.map(line => (
          <span key={line} className="sm:block">
            {` ${line}`}
          </span>
        ))}
      </p>
    </div>
  );
}

/** Keep a tap on the chip from reaching the clickable row around it. */
function stop(event: React.SyntheticEvent) {
  event.stopPropagation();
}

/**
 * The chip on row 1 of the session's list row, beside "folder gone": the row's
 * own line, never a new one. The reason is in its tooltip (hover or focus; on a
 * phone the tap opens it and never reaches the row) and in its accessible name.
 * On a phone it is the symbol alone, so that the session's name can be read; the
 * words stand from the width on at which one half of the split view has room.
 * Where a row still has no room for both, the name gives way first
 * (`shrink-999` in `SessionItem`), then this chip shortens itself: it must not
 * run into the badges beside the name's column.
 */
export function RestartChip({ session }: { session: Waiting }) {
  const restart = sentences(session)?.join(" ");
  const refused = session.active && session.signInRefused ? REFUSED_ROW : null;
  const text = restart ?? refused;
  if (!text) return null;
  const label = restart ? "restart waits" : "sign-in refused"; // #8037
  const Icon = restart ? RotateCcwIcon : LockIcon;
  return (
    <HoverTooltipButton
      type="button"
      data-testid="sign-in-restart-wait-chip"
      content={text}
      aria-label={`${label}: ${text}`}
      onPointerDown={stop}
      onMouseDown={stop}
      onTouchStart={stop}
      onTouchEnd={stop}
      onClick={stop}
      className="inline-flex min-w-0 items-center rounded-full border border-[var(--app-badge-warning-border)] bg-[var(--app-badge-warning-bg)] px-1.5 py-0.5 text-[length:var(--text-caption-xs)] font-medium leading-none text-[var(--app-badge-warning-text)]"
    >
      <Icon className="h-2.5 w-2.5 shrink-0 lg:hidden" />
      <span className="hidden overflow-hidden whitespace-nowrap lg:inline">
        {label}
      </span>
    </HoverTooltipButton>
  );
}
