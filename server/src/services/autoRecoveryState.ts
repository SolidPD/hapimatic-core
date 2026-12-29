// SPDX-License-Identifier: AGPL-3.0-only
// What `autoRecoveryService.ts` works with: the words of its log, and the state
// it keeps for one session. They stand here for the length of that file alone.
import type { HardLockWindow } from "@hapi/protocol";

import {
  takenInAt,
  type Waited,
} from "../socket/handlers/cli/messageWriteRetryQueue";
import type { SyncEvent } from "../sync/syncEngine";

/**
 * #2485 (Sub-Issue B): the durable `auto-recovery-*` category family for the
 * error_logs accounting rows emitted at each recovery-lifecycle decision point.
 * Each lifecycle point gets a DISTINCT category so the per-category ErrorLogger
 * rate-limit (#1141, default 10/60s) bounds a storm per-point and keeps the
 * points independently queryable via `GET /api/error-logs?category=...` and
 * `hapi api error-logs --category ...`.
 *
 * `auto-recovery-dispatch-failed` (dispatch error) is retained UNCHANGED at its
 * call site — it is already queried/known and MUST NOT be renamed.
 *
 * #2487 (Sub-Issue D) reconciliation of B's skip vocabulary under catch-all:
 *   - `auto-recovery-skip-nonoverload` (B's R5 allow-list skip) is RETIRED — D
 *     removes the `overloaded_error`-only allow-list, so that call site is gone.
 *     Its single skip cause is REPLACED by two class-granular causes below:
 *       · `auto-recovery-skip-class-optout` — the class was explicitly opted out
 *         (an absolute veto, even over a per-session `autoRecoverFromApiError`).
 *       · `auto-recovery-notify-only` — a notify-only-by-default class (auth /
 *         invalid-request / billing) that was NOT force-enabled: resolved but
 *         NOT dispatched (the notification is the existing exhausted-event toast).
 *   - `auto-recovery-skip-disabled` (B's two-cause `{globalEnabled,
 *     sessionOverride}` row) is PRESERVED VERBATIM — the master/session gate is
 *     unchanged; D's class opt-out is a distinct third cause.
 * The full set (this map + `auto-recovery-dispatch-failed`) is the durable
 * accounting deliverable published verbatim in the closing summary.
 *
 * #4936 adds `auto-recovery-terminal`: a TERMINAL class (`spend_limit_error` —
 * an API spend cap or a user-set spend limit) was received. Nothing is ever
 * scheduled for it, whatever the preferences say, and any outstanding recovery
 * for the session is abandoned. The durable stop notice is written by
 * `SpendLimitNoticeObserver`, not here.
 */
export const RECOVERY_LOG = {
  trigger: "auto-recovery-trigger",
  scheduled: "auto-recovery-scheduled",
  dispatched: "auto-recovery-dispatched",
  recovered: "auto-recovery-outcome-recovered",
  again: "auto-recovery-outcome-again",
  giveup: "auto-recovery-giveup",
  readFailed: "auto-recovery-read-failed",
  skipDisabled: "auto-recovery-skip-disabled",
  skipClassOptOut: "auto-recovery-skip-class-optout",
  notifyOnly: "auto-recovery-notify-only",
  terminal: "auto-recovery-terminal",
  skipRemote: "auto-recovery-skip-remote",
  skipNoSession: "auto-recovery-skip-no-session",
  skipUserActivity: "auto-recovery-skip-user-activity",
  // #6065 (D7): the user drives a local-mode session from its terminal; any
  // message would switch it to remote and abort that terminal session.
  skipLocalMode: "auto-recovery-skip-local-mode",
  // #3612: the usage-window reset nudge. Skips that share a cause with the
  // ladder (remote owner, no session, preference, class opt-out) reuse the
  // ladder's categories with `context.trigger: "usage-window"`.
  usageWindowScheduled: "auto-recovery-usage-window-scheduled",
  usageWindowRescheduled: "auto-recovery-usage-window-rescheduled",
  usageWindowDispatched: "auto-recovery-usage-window-dispatched",
  usageWindowSkip: "auto-recovery-usage-window-skip",
  usageWindowEnded: "auto-recovery-usage-window-ended",
  usageWindowFallback: "auto-recovery-usage-window-fallback",
  ladderSuppressed: "auto-recovery-ladder-suppressed-usage-window",
  ladderReplayed: "auto-recovery-ladder-replayed-usage-window",
} as const;

export type ApiErrorEvent = Extract<SyncEvent, { type: "api-error" }>;
export type MessageReceivedEvent = Extract<
  SyncEvent,
  { type: "message-received" }
>;
type SessionUpdatedEvent = Extract<SyncEvent, { type: "session-updated" }>;

/** One recovery attempt within a session's rolling-hour window. */
export interface RecoveryAttempt {
  /** Timestamp the recovery prompt was dispatched (Date.now()). */
  at: number;
  /**
   * "pending"          — prompt dispatched, awaiting the success window
   * "recovered"        — success window elapsed with no new exhausted event
   * "api-error-again"  — a new exhausted event latched while this was pending
   */
  result: "pending" | "recovered" | "api-error-again";
}

/** Per-session in-memory recovery state. Lost on restart (acceptable per epic). */
export interface SessionRecoveryState {
  attempts: RecoveryAttempt[];
  /**
   * Message store `seq` watermark captured at the LATEST exhausted-event time.
   * R3 aborts recovery if any message with `seq > errorSeq` is real user input.
   * This is a small per-session monotonic int — NEVER a Date.now() value.
   */
  errorSeq: number | null;
  /** When `errorSeq` was read, by the clock that the hub runs on (#8191). */
  lastExhaustionAt: number | null;
  /** Set while a recovery prompt is outstanding (drives latch-first R9). */
  lastRecoveryPromptAt: number | null;
  /** Cooldown timer awaiting dispatch. */
  pendingTimer: ReturnType<typeof setTimeout> | null;
  /** R9 success-window timer awaiting the "recovered" verdict. */
  successTimer: ReturnType<typeof setTimeout> | null;
  /**
   * #3612: the usage-window reset nudge. Its own field, never `pendingTimer`:
   * the ladder clears `pendingTimer` before it schedules, so sharing it would
   * let each path cancel the other. Cleared by `clearTimers`, not by
   * `clearPending`. While it is set, the ladder is suppressed for the session.
   */
  usageWindowTimer: ReturnType<typeof setTimeout> | null;
  /** #3612: the reset time the armed nudge is for (dedup key with the session). */
  usageWindowResetAt: number | null;
  /** #3612: the account the armed nudge's session is bound to (stagger index). */
  usageWindowAccount: string | null;
  /**
   * #4569: the queue waits for the nudge until then: a minute behind its due time,
   * and then a minute behind its words, because Claude says late that it works.
   */
  usageWindowUntil: number | null;
  /** #4569: when this hub last heard that the limit began. */
  limitHeardAt: number;
  /** #8254: in the same turn of the event loop; see `LimitsHere.asks`. */
  limitJustHeard?: boolean;
  /** #3612 R5: the nudge already moved once to a later reset; it will not again. */
  usageWindowRescheduled: boolean;
  /**
   * #3612 W13: the exhausted event the ladder skipped because a nudge was armed,
   * with the seq watermark of the FIRST skip. Suppression is a deferral, never a
   * drop: if the nudge ends without sending its prompt (cancelled, skipped,
   * session gone), this replays into the ladder so it runs exactly as it would
   * have without the nudge — later. Dropped when the nudge sends its prompt.
   * Not cleared by `clearUsageWindow` (re-arming must keep it).
   */
  deferredLadder: {
    errorType: string;
    errorSeq: number;
    /** As `lastExhaustionAt`. */
    exhaustedAt: number;
    namespace: string | undefined;
  } | null;
}

/** #3612: where a usage-window reset time came from. */
export interface ResolvedReset {
  resetAt: number;
  source: "account" | "session";
  window: HardLockWindow | "session";
}

type Message = MessageReceivedEvent["message"] & Waited;

/** His words that the hub remembers; the oldest goes first. */
const WORDS_KEPT = 5_000;

/**
 * #8191: when the hub took in each word of his, by the clock that it runs on.
 * What orders a word and an error, or a word and his Stop, is that, and never the
 * time on a message: a machine's clock can go back between the two. Nothing of it
 * is stored: a hub that begins anew has no recovery that waits and no held word.
 */
export class HisWords {
  private readonly takenIn = new Map<string, number>();
  private readonly newest = new Map<string, number>();

  /**
   * The first time counts: a page that sends its word again brings the same row.
   * `his` is false for a row whose event does not show what is in it.
   */
  hear(sessionId: string, message: Message, his: boolean): number {
    const row = `${sessionId} ${message.id}`;
    const at = this.takenIn.get(row) ?? takenInAt(message);
    this.takenIn.set(row, at);
    for (const oldest of this.takenIn.keys()) {
      if (this.takenIn.size <= WORDS_KEPT) break;
      this.takenIn.delete(oldest);
    }
    if (his && !message.localId)
      this.newest.set(
        sessionId,
        Math.max(this.newest.get(sessionId) ?? at, at)
      );
    return at;
  }

  /** Whether this word, taken in at `at`, came after the error that is pending. */
  isNew(message: Message, at: number, error: SessionRecoveryState): boolean {
    const above = (message.seq ?? 0) > (error.errorSeq ?? 0);
    return at >= (error.lastExhaustionAt ?? 0) && (above || !message.localId);
  }

  /**
   * Whether he has spoken since the error; `above` are his rows with a number above
   * its own. The store puts a row that brings its own time in at that time, so the
   * number of one from the session's program says nothing, and when it was taken in
   * decides. A page's row brings none and comes in at the end: its number decides.
   */
  spokeAfter(
    sessionId: string,
    error: number,
    above: readonly { id: string }[]
  ): boolean {
    return (
      (this.newest.get(sessionId) ?? 0) > error ||
      above.some(
        ({ id }) =>
          (this.takenIn.get(`${sessionId} ${id}`) ?? Infinity) >= error
      )
    );
  }
}

/**
 * #8191: a row that comes in below the number of the error moves every later one
 * up by one (#952), so that number goes with them. A page's row (`localId`) is
 * never a new one down there. The same for a ladder that was put off.
 */
export function moveErrorSeq(
  state: SessionRecoveryState,
  { seq, localId }: Message
): void {
  if (seq === null || localId) return;
  if (state.errorSeq !== null && seq <= state.errorSeq) state.errorSeq += 1;
  const deferred = state.deferredLadder;
  if (deferred && seq <= deferred.errorSeq) deferred.errorSeq += 1;
}

/**
 * #8191: whether a limit is from before this hub began, when nobody here knows of a
 * Stop (#4569). One that a heartbeat names after one without it is of this life of
 * the hub, whatever its own time says: the clock can go back soon after the start.
 * Of one that stands at the first heartbeat only its time speaks.
 */
export class LimitsHere {
  /** The limit in the newest heartbeat of a session; null: it named none. */
  private readonly newest = new Map<string, number | null>();
  private readonly metHere = new Map<string, number>();
  /** Sessions that a person or another session has written to since (#4569). */
  readonly spokenTo = new Set<string>();

  /** A silence, an end and a look at the session say `active`: no heartbeat. */
  hear({ sessionId, data }: SessionUpdatedEvent): void {
    const said = (data ?? {}) as { rateLimited?: { since: number } | null };
    if (said.rateLimited === undefined || "active" in said) return;
    const since = said.rateLimited?.since ?? null;
    const before = this.newest.get(sessionId);
    this.newest.set(sessionId, since);
    if (since !== null && before !== undefined && before !== since)
      this.metHere.set(sessionId, since);
  }

  /**
   * #8254: the nudge is asked for now. The event that the asking itself makes, when
   * it writes the note, is no news: behind a clock that went back it would ask again
   * for as long as that went back. No time can tell, so the turn of the loop does.
   */
  asks(state: SessionRecoveryState, at: number): void {
    state.limitHeardAt = at;
    state.limitJustHeard = true;
    setImmediate(() => (state.limitJustHeard = false));
  }

  inDoubt(sessionId: string, since: number, hubBegan: number): boolean {
    const here = this.metHere.get(sessionId) === since;
    return since < hubBegan && !here && !this.spokenTo.has(sessionId);
  }
}
