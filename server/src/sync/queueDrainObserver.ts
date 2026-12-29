// SPDX-License-Identifier: AGPL-3.0-only
import type { Session, SyncEvent } from "@hapi/protocol/types";
import type { ErrorLogger } from "../logging/errorLogger";
import { restartIsEnding } from "./cutTurnLine";
import { terminalHeld } from "./restartLook";
import type { SyncEngine } from "./syncEngine";

/**
 * The sources the server's dispatch hold reads. Each may be null while the
 * service it names is not built yet (index.ts builds the observer before them).
 */
export type DispatchHoldSources = {
  /** Issue #2158: a successor handoff in flight. */
  watermark: { isHeld(sessionId: string): boolean } | null;
  /** Issue #6559 (R13, one hold): a context reset pending or firing. */
  contextReset: { isPending(sessionId: string): boolean } | null;
  /** Issue #7083 (R3a): the session's cached `workingFolderMissing` field. */
  engine: Pick<SyncEngine, "getSession"> | null;
};

export type QueueWaitReason =
  | "restart"
  | "sign-in"
  | "usage-limit"
  | "no-answer";

const MINUTE_MS = 60_000;

/**
 * #8037: why the queue waits although the session is at rest, by what the
 * session's own record says, or null. Every reason since then stands here, and the
 * end of the hold wakes the queue, whatever the reason was.
 *
 * - `restart`: a restart for a new sign-in is ending the program (#7735). It holds
 *   a press as well (`SyncEngine.isThere`), until the next program's first sign of
 *   life, until it is given up, or for two minutes.
 * - `sign-in`: Claude's last word is a refused sign-in. A press is a try.
 * - `usage-limit` (#4569): until its reset, and then behind the nudge that takes
 *   up the cut work, or, where none waits, a minute of the session's own between
 *   the first and the fifth. Without a time, or when he has stopped the session,
 *   until Claude answers. A press is a try.
 * - `no-answer` (#8219, #8233): Claude could not answer. Until it answers,
 *   or until the time of the word's trial, where it has one, and never while
 *   somebody works at the terminal. A press is a try.
 */
export function whyQueueWaits(
  session: Session,
  now: number,
  nudgeWaits = false
): QueueWaitReason | null {
  if (restartIsEnding(session, now)) return "restart";
  if (session.signInRefused) return "sign-in";
  if (limitHolds(session, now, nudgeWaits)) return "usage-limit";
  if (!session.noAnswer) return null;
  const { trialAt } = session.noAnswer;
  const tries = trialAt !== null && now >= trialAt;
  return tries && !terminalHeld(session, now) ? null : "no-answer";
}

function limitHolds(
  session: Session,
  now: number,
  nudgeWaits: boolean
): boolean {
  if (!session.rateLimited) return false;
  const { resetAt } = session.rateLimited;
  const share = (parseInt(session.id.slice(-4), 16) || 0) / 0xffff;
  const own = MINUTE_MS + share * 4 * MINUTE_MS;
  const asleep = nudgeWaits || session.limitWaitsForPress;
  return resetAt === null || !!asleep || now < resetAt + own;
}

/**
 * The dispatch HOLD predicate the server passes to {@link QueueDrainObserver}
 * (index.ts). True while a successor handoff is in flight (#2158), while a
 * context reset is pending or firing (#6559), while {@link whyQueueWaits} names a
 * reason (#8037), or while the session's working folder is gone (#7083, ruling D7: read from the CACHED field, because this
 * predicate is synchronous and reads no disk; held rows stay queued and the
 * sweep wakes the drain when the folder returns). Exported so the queue-hold
 * tests run this line rather than a copy of it (#7083, ruling T14-R).
 */
export function shouldHoldDispatch(
  sessionId: string,
  sources: DispatchHoldSources
): boolean {
  const session = sources.engine?.getSession(sessionId);
  return (
    (sources.watermark?.isHeld(sessionId) ?? false) ||
    (sources.contextReset?.isPending(sessionId) ?? false) ||
    session?.workingFolderMissing != null ||
    (!!session && whyQueueWaits(session, Date.now()) !== null)
  );
}

/**
 * The folder read the server passes to {@link QueueDrainObserver} (#7083,
 * ruling D7-A1): the check a send takes. Exported so the drain tests run this
 * line rather than a copy of it (the T14-R pattern). No engine yet: delivers,
 * as an unknown read does.
 */
export function readFolderForDispatch(
  sessionId: string,
  engine: Pick<SyncEngine, "checkWorkingFolderForSend"> | null
): Promise<{ missing: boolean }> {
  return (
    engine?.checkWorkingFolderForSend(sessionId) ??
    Promise.resolve({ missing: false })
  );
}

/**
 * Issue #1325: server-driven queue drain.
 *
 * Subscribes to the SyncEngine's event stream and watches for session-state
 * transitions that should trigger dispatch of the next queued message:
 *
 *   - `thinking: true → false`  (Claude finished a turn — R1)
 *   - `active: false → true`    (session reconnected — R2)
 *   - a hold of {@link whyQueueWaits} ended (#8037)
 *
 * Maintains its own per-session delta map. On a qualifying transition,
 * pops the head of the queue via `engine.popHeadQueuedMessage` and
 * dispatches it via `engine.sendMessage` with `localId = row.id` for
 * idempotency (R3 — MessageStore.addMessage dedups on `(session_id, local_id)`).
 *
 * Design notes:
 *   - One head per transition. After dispatch, the CLI re-enters
 *     `thinking: true`; the next idle transition picks up the next entry.
 *     Matches existing client UX (one queued message per idle cycle).
 *   - The observer is a single per-process subscriber that handles all
 *     sessions on that process. Federation: each peer runs its own
 *     observer and drains its own queue locally (R4).
 *   - drainOnce is fire-and-forget (returns void). Errors are caught and
 *     routed to the error logger so a sendMessage failure doesn't stall
 *     the event listener.
 */
export class QueueDrainObserver {
  private readonly prevState = new Map<
    string,
    { active: boolean; thinking: boolean; held: QueueWaitReason | null }
  >();
  // Issue #3235: per-session guard against a concurrent drain. Set in drainOnce
  // BEFORE popHead, released in its finally. Both the level-triggered
  // (queue-changed) and edge-triggered (session-updated) branches skip a
  // session whose drain is already in flight — the synchronous pop-echo
  // re-enters handle() DURING drainOnce, and an enqueue can race an edge drain.
  private readonly inFlight = new Set<string>();
  // Issue #3235: per-session one-per-idle-cycle latch. Set ONLY after a
  // delivered:true dispatch; cleared on null-pop / deny-drop / send-failure and
  // (in the session-updated branch) when the CLI takes a turn (thinking rises)
  // or reconnects. This preserves "at most one queued message dispatched per
  // idle cycle" (R4) across the CLI round-trip window where a level-triggered
  // dispatch has not yet produced a thinking:true→false edge.
  private readonly dispatchedSinceIdle = new Set<string>();
  /** #7526: the process that connected last, per session (its runner key). */
  private readonly runners = new Map<string, string>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly engine: SyncEngine,
    private readonly errorLogger: ErrorLogger | null = null,
    /**
     * Issue #2158: an optional dispatch HOLD predicate. While it returns true for
     * a session (its context-watermark handoff pipeline is in flight,
     * `handoffState === "handing_off"`), the drain SKIPS that session — because
     * `drainOnce` POPS the queued row from the store BEFORE sending it, so
     * dispatching mid-handoff to a predecessor that is about to be reaped would
     * silently lose the message. Absent → no hold (byte-identical to pre-#2158).
     */
    private readonly isDispatchHeld:
      | ((sessionId: string) => boolean)
      | null = null,
    /**
     * Issue #7083 (ruling D7-A1): the send-time folder read
     * (`SyncEngine.checkWorkingFolderForSend`), taken in `drainOnce` before the
     * pop, because the cached hold above can still read present for up to one
     * sweep after the folder went, and the wrapper checks the folder only when a
     * Claude process starts. Missing: the row stays queued (the read sets the
     * field). Absent: no read (byte-identical to before D7-A1).
     */
    private readonly readFolderBeforeDispatch:
      | ((sessionId: string) => Promise<{ missing: boolean }>)
      | null = null,
    /** Issue #4569: whether the nudge at the reset still goes first. */
    private readonly nudgeWaits: ((sessionId: string) => boolean) | null = null
  ) {}

  /**
   * #4569: at the terminal a queued message ends the Claude he works with, so a
   * usage limit's hold goes on there, whatever the time says.
   */
  private why(session: Session): QueueWaitReason | null {
    const nudge = this.nudgeWaits?.(session.id) ?? false;
    const reason = whyQueueWaits(session, Date.now(), nudge);
    if (reason || !terminalHeld(session)) return reason;
    const stood = this.prevState.get(session.id)?.held === "usage-limit";
    return stood || session.rateLimited ? "usage-limit" : null;
  }

  private isHeld(sessionId: string): boolean {
    const session = this.engine.getSession(sessionId);
    const reason = session ? this.why(session) : null;
    if (reason === null) return this.isDispatchHeld?.(sessionId) ?? false;
    // #8285: a hold can begin and end between two events of the session. It is
    // noted where it stops a message, so that the event behind its end wakes the
    // queue. What an event has noted stays.
    const noted = this.prevState.get(sessionId);
    if (noted) noted.held ??= reason;
    return true;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.engine.subscribe(event => this.handle(event));
  }

  stop(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.prevState.clear();
    this.inFlight.clear();
    this.dispatchedSinceIdle.clear();
    this.runners.clear();
  }

  /**
   * Prune the per-session delta map when a session is deleted (R10).
   * Called by SyncEngine.deleteSession as part of Task 8 wiring.
   *
   * Also runs automatically when a session-removed SyncEvent arrives, as
   * defense-in-depth — but the explicit call from the deletion path is
   * the load-bearing one (deterministic; doesn't depend on event order).
   */
  onSessionDeleted(sessionId: string): void {
    this.prevState.delete(sessionId);
    // Issue #3235: prune the drain-guard state alongside prevState.
    this.inFlight.delete(sessionId);
    this.dispatchedSinceIdle.delete(sessionId);
    this.runners.delete(sessionId);
  }

  private handle(event: SyncEvent): void {
    if (event.type === "session-removed") {
      this.onSessionDeleted(event.sessionId);
      return;
    }

    // Issue #3235 (the wedge fix): level-triggered drain on a genuine ENQUEUE.
    // Delivery re-arm used to be purely edge-triggered (session-updated only),
    // so a session that settled idle after a 1-turn / 0-token session-limit
    // refusal — leaving no future thinking:true→false edge — accumulated an
    // undrained queue until a manual `abort` forced state churn. Draining on the
    // enqueue itself makes delivery LEVEL-triggered (R1/R2).
    if (event.type === "queue-changed") {
      // Only a genuine user enqueue re-arms. pop / requeue / edit / remove ALSO
      // emit queue-changed (the pop-echo from drainOnce's own popHead, the #1362
      // send-failure re-enqueue, and edit/remove/clear mutations) but MUST NOT
      // trigger a drain — the pop-echo would double-dispatch and a failing send
      // would spin on its requeue echo. An absent reason (a pre-#3235 emitter)
      // is treated as "not an enqueue".
      if (event.reason !== "enqueue") return;
      // A drain for this session is already in flight (its synchronous pop-echo
      // re-enters here mid-drainOnce) — ignore.
      if (this.inFlight.has(event.sessionId)) return;
      this.drainIfIdle(event.sessionId);
      // Issue #3235: a queue-changed carries no session-state edge — do NOT
      // touch prevState (that map tracks session-state transitions only).
      return;
    }

    if (event.type !== "session-updated") return;

    // Resolve the current session state by lookup, not from event.data —
    // some session-updated emissions carry only a partial `data` payload
    // (e.g., the {active:false, thinking:false} archive events).
    const current = this.engine.getSession(event.sessionId);
    if (!current) return;

    const prev = this.prevState.get(event.sessionId);
    const held = this.why(current);
    const next = { active: current.active, thinking: current.thinking, held };
    this.prevState.set(event.sessionId, next);

    // Issue #3235 (R4): the CLI started a turn (thinking rose) — reset the
    // one-per-idle-cycle latch so the NEXT idle cycle can dispatch a fresh head.
    // Runs even on first sighting (a no-op on an empty set).
    if (next.thinking === true) {
      this.dispatchedSinceIdle.delete(event.sessionId);
    }

    // First sighting — record state but don't try to compute a transition.
    if (!prev) return;

    const thinkingFell = prev.thinking === true && next.thinking === false;
    const activeRose = prev.active === false && next.active === true;

    // Issue #3235 (R4): a reconnect also resets the dispatch cycle.
    if (activeRose) {
      this.dispatchedSinceIdle.delete(event.sessionId);
    }

    // Only drain when the session is CURRENTLY idle AND active. If active
    // is false right now, the session is offline; dispatching a message
    // would either fail or queue at a lower layer that we don't want
    // touching this. Wait for the active=true transition.
    if ((thinkingFell || activeRose) && !next.thinking && next.active) {
      // Issue #2158: hold dispatch while a successor handoff is in flight for
      // this session — `drainOnce` pops-before-send, so a mid-handoff dispatch to
      // a soon-to-be-reaped predecessor would lose the message.
      if (this.isHeld(event.sessionId)) return;
      // Issue #3235: skip if a level-triggered drain is already in flight for
      // this session (the edge-vs-level race).
      if (this.inFlight.has(event.sessionId)) return;
      void this.drainOnce(event.sessionId).catch(err =>
        this.logDrainError(event.sessionId, err)
      );
    } else if (prev.held && !next.held) {
      // #8037: in a pane the session comes to rest before the hold ends, and no
      // edge follows. A living session gives an event at least every ten seconds,
      // so a hold that ends by the clock needs no timer.
      this.wake(event.sessionId);
    }
  }

  /**
   * #6559 ROUND RV10 item 2: a dispatch hold ended with no new turn (a context
   * reset that was dropped, expired or unconfirmed), so no idle edge will come
   * to drain what was queued under it. Drain once now, under the same gate as an
   * enqueue. Never throws.
   */
  wake(sessionId: string): void {
    if (this.inFlight.has(sessionId)) return;
    this.drainIfIdle(sessionId);
  }

  /**
   * #7526: a process of the session connected. Nothing leaves the queue without
   * a connection (`SyncEngine.popHeadQueuedMessage`), and no edge may follow this
   * one, so the caller runs the answer at the first heartbeat on it, and that
   * wakes the drain. Not sooner: until then the hub only remembers whether the
   * session works, and after a hub restart it does not even do that. False: the
   * hub took no notice of that heartbeat (it was old), so the next one counts. A new
   * process also begins a new cycle, because what went out before may have died
   * with the old one; the same one coming back does not.
   */
  connected(sessionId: string, runnerKey?: string): () => boolean {
    if (!runnerKey || this.runners.get(sessionId) !== runnerKey) {
      this.dispatchedSinceIdle.delete(sessionId);
    }
    if (runnerKey) this.runners.set(sessionId, runnerKey);
    return () => {
      if (!this.engine.getSession(sessionId)?.active) return false;
      this.wake(sessionId);
      return true;
    };
  }

  /**
   * The level-triggered drain (#3235): one head, only when no head went out this
   * idle cycle and the session is CURRENTLY idle AND active (same gate as the
   * edge branch). An offline session waits for its active-rose edge; a thinking
   * session waits for its thinking-fall edge.
   */
  private drainIfIdle(sessionId: string): void {
    // A head was already dispatched this idle cycle and the CLI has not yet
    // gone thinking:true→false — suppress a second level dispatch (R4).
    if (this.dispatchedSinceIdle.has(sessionId)) return;
    const current = this.engine.getSession(sessionId);
    if (!current || current.thinking || !current.active) return;
    // Issue #2158: honor the dispatch hold (successor handoff in flight).
    if (this.isHeld(sessionId)) return;
    void this.drainOnce(sessionId).catch(err =>
      this.logDrainError(sessionId, err)
    );
  }

  private async drainOnce(sessionId: string): Promise<void> {
    // Issue #3235: mark in-flight BEFORE popHead so the synchronous pop-echo
    // (popHeadQueuedMessage emits queue-changed) and any racing edge/enqueue do
    // not start a second concurrent drain for this session. Released in finally.
    this.inFlight.add(sessionId);
    try {
      // Issue #7083 (ruling D7-A1): read the folder inside this single-flight
      // section, before the pop. A trigger arriving during the read sees
      // inFlight and skips, as during the send below.
      if (this.readFolderBeforeDispatch) {
        const folder = await this.readFolderBeforeDispatch(sessionId);
        // The trigger's gates (idle, active, the hold) are read again, so they
        // still hold at the pop with no await between, as before the read.
        const current = this.engine.getSession(sessionId);
        if (
          folder.missing ||
          !current ||
          current.thinking ||
          !current.active ||
          this.isHeld(sessionId)
        ) {
          // Not a dispatch: the row stays queued. A missing folder's field
          // holds it until the sweep or a send-time read clears the field and
          // wakes the drain; thinking and inactive end on their own edge; a hold
          // of {@link whyQueueWaits} is noted by `isHeld` and wakes it at its end
          // (#8285); a context reset that ends with no turn wakes the drain
          // (#6559), but a successor handoff that fails wakes nothing, so its row
          // waits for the next enqueue or edge.
          this.dispatchedSinceIdle.delete(sessionId);
          return;
        }
      }
      const row = this.engine.popHeadQueuedMessage(sessionId);
      if (!row) {
        // Issue #3235: nothing dispatched — clear the one-per-cycle latch so a
        // later enqueue can try again.
        this.dispatchedSinceIdle.delete(sessionId);
        return;
      }
      try {
        // #3331 (Task 12b): a queued send carries NO origin (the route-side origin
        // derivation is bypassed), so a queued USER-APPROVAL token is denied
        // `provenance-rejected` by the token gate and DROPPED below — never a
        // silent grant with an empty identity; the user re-approves live. Both
        // drain sites (here + syncEngine.drainQueueHead) behave identically.
        //
        // #6715 (R11): the queue row's origin is a RECORD (`meta.queuedOrigin`);
        // no `origin` is passed, so the mint rule is as before.
        const result = await this.engine.sendMessage(sessionId, {
          text: row.body,
          localId: row.id,
          sentFrom: "webapp",
          ...(row.origin ? { queuedOrigin: row.origin } : {}),
          // #7669: `updatedAt` is the time of queuing, moved by an edit alone.
          queuedAt: row.updatedAt,
        });
        // Issue #3124: a gate-class message hook DENIED this queued message. A
        // denial is NOT a send failure — DROP it (the row was already popped) and
        // do NOT re-enqueue: re-enqueue → next idle → drain → deny would loop
        // forever on this red-blast-radius path. The user-visible prompt-blocked
        // toast already fired from MessageService; record the drop for the audit.
        if (result.delivered === false) {
          // Issue #3235: a denial is not a dispatch — clear the latch.
          this.dispatchedSinceIdle.delete(sessionId);
          this.logDrainDenied(sessionId, result.hookId, result.reason);
          return;
        }
        // Issue #3235: a head WAS dispatched this idle cycle — suppress a second
        // level-triggered dispatch until the CLI takes a turn (thinking rises)
        // or reconnects (R4).
        this.dispatchedSinceIdle.add(sessionId);
      } catch (err) {
        // Issue #3235: a send failure is not a dispatch — clear the latch. The
        // #1362 re-enqueue below emits reason "requeue", which the level-trigger
        // ignores, so a failing send cannot spin.
        this.dispatchedSinceIdle.delete(sessionId);
        // Issue #1362: preserve the message body on send failure by
        // re-enqueueing at the back of the queue. popHead already DELETEd
        // the original row, freeing the (session_id, client_generated_id)
        // partial unique-index slot, so we can safely re-use
        // row.clientGeneratedId to preserve end-to-end idempotency.
        //
        // We log here (with the disposition) and DO NOT re-throw — the
        // outer .catch handler in handle() exists as a safety net for
        // unexpected errors (e.g. popHead throwing); for send failures
        // the disposition log below is the canonical record. Re-throwing
        // would cause that outer handler to log a duplicate entry with
        // no disposition.
        try {
          this.engine.enqueueQueuedMessage({
            sessionId,
            namespace: row.namespace,
            body: row.body,
            ...(row.origin ? { origin: row.origin } : {}),
            clientGeneratedId: row.clientGeneratedId,
            // #7669 (R3): a failed send does not make the words younger.
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            putBack: row, // #8229: an X on it still finds it.
            reason: "requeue",
          });
          this.logDrainError(sessionId, err, { reEnqueued: true });
        } catch (reEnqErr) {
          this.logDrainError(sessionId, err, {
            reEnqueued: false,
            reEnqueueError: reEnqErr,
          });
        }
      }
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  private logDrainError(
    sessionId: string,
    err: unknown,
    disposition?: { reEnqueued: boolean; reEnqueueError?: unknown }
  ): void {
    const msg = "[QueueDrainObserver] drainOnce failed";
    if (this.errorLogger) {
      const context: Record<string, unknown> = {
        category: "queue-drain",
        stack: err instanceof Error ? err.stack : null,
        sessionId,
        reEnqueued: disposition?.reEnqueued ?? false,
      };
      if (disposition && !disposition.reEnqueued) {
        const reEnqErr = disposition.reEnqueueError;
        context.reEnqueueError =
          reEnqErr instanceof Error
            ? { message: reEnqErr.message, stack: reEnqErr.stack }
            : String(reEnqErr);
      }
      this.errorLogger.warn(msg, context);
    } else {
      console.error(msg, err);
    }
  }

  /**
   * Issue #3124: record that a queued message was DROPPED by a gate-class
   * message hook (never re-enqueued). Distinct from logDrainError (a send
   * FAILURE that IS re-enqueued) — this is an intentional, policy-driven drop,
   * so it logs at info level.
   */
  private logDrainDenied(
    sessionId: string,
    hookId: string,
    reason: string
  ): void {
    const msg = "[QueueDrainObserver] queued message denied by hook (dropped)";
    if (this.errorLogger) {
      this.errorLogger.info(msg, {
        category: "queue-drain",
        sessionId,
        context: { hookId, reason, reEnqueued: false },
      });
    } else {
      console.info(msg, { sessionId, hookId, reason });
    }
  }
}
