// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Pin, PinMutationResponse } from "@hapi/protocol";
import { ApiError, isMissingPin, type ApiClient } from "@/api/client";
import { useToast } from "@/components/Toast";
import { nodeUnavailableInfo } from "@/lib/nodeAvailability";
import { subscribeAllPinChanges } from "@/lib/pinEvents";
import { flushNoteDrafts } from "@/lib/pins/noteDrafts";
import { pinsTabId } from "@/lib/pins/pinsTab";
import {
  flushStaging,
  getStagedPins,
  hasOwnWords,
  pinsClientId,
  sessionsWithOwnWords,
  stagingUnsaved,
  subscribeAllStaging,
  subscribeStagingSaved,
} from "@/lib/pins/staging";
import {
  clearPickOffFailure,
  dropTabWords,
  hasRunningPick,
  heldPick,
  heldPickKeys,
  holdPick,
  linkedPins,
  linkedWords,
  linkWords,
  markTabWords,
  markWordsUnsupported,
  mayRestorePick,
  pinFieldHoldsWords,
  pinHasOwnWords,
  pinHasWords,
  pinsWithFieldWords,
  releaseHeldPick,
  releaseHeldPickClosedAt,
  renewTabWords,
  restoredPickAt,
  sessionsWithHeldPicks,
  setPickOffFailure,
  settlePickOffRetry,
  stagedWordChars,
  subscribeWordsGuard,
  unlinkWords,
  UNSENT_MARK_RENEW_MS,
  wordsMarkUnsupportedAt,
  type PickOffWords,
} from "@/lib/pins/wordsGuard";
import { queryKeys } from "@/lib/query-keys";
import {
  answerRevision,
  answerStatus,
  isPinFor,
  reAsksOf,
  refusedFor,
  supersededBy,
} from "@/components/pins/pinsWordsGuardAnswers";

/**
 * #6994 (R14; ER2, RM1, SR1, SR2), round 4 under Matt's BH1 ("The app turns
 * the pick off as soon as you type, and the server keeps it off"): the one
 * words guard for the whole app, mounted once beside `useSSE` in `App.tsx`
 * while the Pins gate is open, never per Pins surface.
 *
 * While a pin holds the operator's words in this tab (staged, or in a field not
 * yet staged), the guard sends its node the off call with no read deciding it,
 * whether or not a pick runs: the node records an off even on a pin with no
 * pick yet and keeps it over the agent's re-posts, so a pick the agent adds
 * later stays off (`pinStore.setDeadline`), and a new pin whose `repeats`
 * names it starts off, open or closed (`createDeadline`, round 5's D1R and
 * round 6's ilv-F3). The off goes out
 * when the words first appear, on a pin's `pin-changed` events (at most once
 * per {@link EVENT_OFF_WINDOW_MS}, the last always sent), on every sweep (boot,
 * an SSE reconnect, a page shown or made visible), on Retry, and every 30 s
 * while the words stay, which reaches a pin re-opened, or re-created at the
 * same key, before its pick can fire (the shortest pick is a minute). Typing
 * on sends nothing more. A 501 (a node whose Pins gate is closed, or one that
 * cannot change picks) is a failed off like any other, with the line, Retry
 * and the repeat, because a closed gate's pick fires once it reopens (round 6,
 * F1). The held time comes from
 * the off answer (`replacedDeadlineAt`, the running time it turned off), never
 * from a copy of the pin, and so do a failed off's words: what the node last
 * told this guard about the pick (round 5's sfh-F3).
 *
 * A pin that closes while it holds this tab's words keeps its failed-off line
 * while they stand. On its closed frame, or its 409, the guard reads it once,
 * and when a newer pin of the session superseded it (a `repeats` re-ask), that
 * pin gets the off for the same words, and its held time names the old pin so
 * no restore runs while they stand, in any tab (round 6, ilv-F3).
 *
 * When the words go it restores that time, unless the words left in a
 * delivered Submit (`settleHeldPicks`), another tab still holds words on the
 * pin (`mayRestorePick`), or a staged dismissal keeps it off. A restore is the
 * one place the guard reads the pin: it turns a pick on, so it first checks the
 * pick is still off and still there, and releases only the hold it acted on.
 * Once it lands, words any tab marked meanwhile send the off again at once
 * (round 5's D2R), and this tab keeps sending it for those words until an off
 * lands or the words go (round 6, sfh-F2).
 *
 * #6994 PR-C (R16, ER4, SR1, N1, N3): it also tells each pin's owning node that
 * this tab holds words on it, a count and never the words
 * (`setSessionPinUnsentWords`: `pinsClient`, `pinsTab`, `chars`, `unstaged`),
 * so a Submit from another device or tab, the automatic pick and a Project
 * Manager's ruling wait for them. A pin's mark goes when its words appear and
 * whenever its count or its unstaged flag changes, again on every sweep, every
 * frame that may show a new row, and once per {@link UNSENT_MARK_BOUND_MS}
 * while the page is visible, and as `chars: 0` when the words go.
 *
 * Round 13 (E1), the invariant: while this tab holds words on an open pin and
 * the page is visible, the node holds this tab's current mark within
 * {@link UNSENT_MARK_BOUND_MS} of any change or failure; once its words go, it
 * holds none within the same bound. So a mark the node has not answered is
 * unknown, never sent: the next check sends the current one, a set or a clear,
 * and a failed one goes again after {@link UNSENT_MARK_RETRY_FIRST_MS}, doubling
 * to {@link UNSENT_MARK_RETRY_MAX_MS}, never before the node's retry hint (for
 * the whole session) and not while the page is hidden.
 *
 * Round 17 (the Lead PM, 2026-12-10), the rule, a level and not an edge: while
 * the page is visible, every slot that holds words is told to the node at
 * least once per {@link UNSENT_MARK_BOUND_MS} on the one tick, whatever the tab
 * believes (landed, closed, gone or unknown). Correctness rests on the periodic
 * send alone; raises and sweeps are for speed only. Round 18 (point A, the
 * Lead PM): the tick reads the level from the words themselves, every pin that
 * holds words in staging or a field, whether or not it has a slot; the marks
 * map is a belief like the others, and the show's sweep is for speed only.
 * So a frame lost on any
 * path, a mark the node dropped without an answer (another tab's mark crowding
 * it out, a hub brought back with its marks gone, a mark that ran out) or a pin
 * reopened or re-created unseen is mended within the bound and a tick. What the
 * tab believes decides only what is shown, and what the faster sends skip: a
 * present 409 (a set on a closed pin) or 404 Pin not found (the pin gone, its
 * marks with it) keeps the pin closed or gone with no line, and the sends made
 * on a change, a sweep or a frame skip it (typing on it sends nothing); a 501
 * `pin_words_mark_unsupported` (a node before PR-C) holds the session's marks
 * with no line (the Pins PM's ruling); a landing ends the line. Anything the
 * node said, a landing or a refusal, is trusted for the bound from the request
 * it answered, then the pin's state is unknown, so when the next send cannot
 * go or does not land the line follows by the predicate.
 *
 * Round 15, the generation, for speed: each pin's slot counts the frames that
 * may show a new row (an open frame, a `created` frame, a lower revision than
 * the last one seen), and round 16 counts every sweep as one for every pin.
 * Each raises the generation, drops what the node said of the pin (the state
 * is unknown and the mark goes at once), and every request carries the slot
 * and the generation it went in: an answer counts only for the slot it was
 * sent from, in that generation (round 17: a slot deleted or made again makes
 * every answer of the old one stale), and a stale answer changes nothing,
 * whatever it says.
 *
 * Round 18 (the Lead PM, 2026-12-11), RULE T: every interval the marks keep
 * (the send, the trust's end, the line, the backoff, the waits, the 501 time)
 * is measured on the page's monotonic clock ({@link clock}), which a step of
 * the device's wall clock cannot move; the wall clock is read only for the
 * pick's held deadlines. And the rule's other half: a slot whose words went is
 * told "none" once per bound on the same tick until a clear of it lands with
 * no request of it out, because the hub applies requests in arrival order and
 * a set still out may arrive after the clear; then the slot goes. A clear
 * counts only when no other request of the slot was out as it went, and a 404
 * Pin not found to such a request also says the node holds none (the row and
 * its marks are gone). A 501 never does: with no raise it may be older than
 * what the node holds, so it leaves the slot to the tick. The hide's keepalive
 * clear is for speed only.
 *
 * Its named limit (the Lead PM, 2026-12-10): while this device cannot tell the
 * hub about words typed on a pin, the sign of it is on that pin's row only;
 * for a pin whose row is drawn on no open view, nothing shows it. The mark
 * keeps being tried while the page is visible, and the sign is there as soon
 * as the row is drawn again. RULE T's named limit (round 18): the page's
 * monotonic clock is trusted, and where a browser pauses it while the page is
 * hidden, the first send comes within a bound of the page being visible again.
 *
 * Round 14, how it is kept: each pin has one state ({@link MarkSlot}: landed,
 * pending, unknown, closed or gone) carrying `since`, the time of the first
 * change the node has not confirmed. No pin has a timer of its own: one tick
 * every {@link UNSENT_MARK_TICK_MS} ends the waits, sends the retries and the
 * round 17 sends that are due, and checks the line's predicate (words on a pin
 * the node has not refused as closed or gone, the page visible, the current
 * mark not held, `since` at least the bound ago), as every answer, check and
 * show does. While it holds,
 * the pin's row shows its line ({@link useUnsentMarkLag}), so a node that
 * refuses or cannot be reached for longer than the bound is shown at most one
 * tick past it. A clear that keeps failing shows nothing, and its mark lapses
 * on the node within `PIN_UNSENT_MARK_TTL_MS`.
 * On page hide it stages every open field and writes staging first, then sends
 * each marked pin's mark again with its staged count, `unstaged: false`, in a
 * `keepalive` request that outlives the page.
 *
 * The calls are the ones `useSetPinDeadline` makes, `api.setSessionPinDeadline`
 * then `writePinsToCaches`, because one hook at the app root serves every
 * session. `usePins` is loaded when first needed: it carries the Pins chunk's
 * schemas, which the main bundle leaves out.
 */
export function usePinsWordsGuard(opts: {
  api: ApiClient | null;
  enabled: boolean;
}): void {
  const queryClient = useQueryClient();
  const { api, enabled } = opts;
  useEffect(() => {
    if (!enabled || !api) return;
    return createPinsWordsGuard({ api, queryClient }).dispose;
  }, [api, enabled, queryClient]);
}

export const PICK_RESTORE_FAILED_EVENT = "hapi:pinsPickRestoreFailed";
/** Round 1 (errors-F4): the toast for a pick the guard could not turn back on,
 * mounted inside `ToastProvider` (the guard's own mount in `App` is outside it). */
export function PickRestoreFailedToast(): null {
  const { showToast } = useToast();
  useEffect(() => {
    const told = (event: Event) => {
      const title = (event as CustomEvent<{ title?: string }>).detail?.title;
      const text = `${title ? `"${title}": its` : "An"} automatic pick could not be turned back on, so it stays off for now. Hapimatic tries again later`;
      showToast(text, { type: "warning" });
    };
    window.addEventListener(PICK_RESTORE_FAILED_EVENT, told);
    return () => window.removeEventListener(PICK_RESTORE_FAILED_EVENT, told);
  }, [showToast]);
  return null;
}

/** BH1: how often the off goes out again while a pin's words stay. */
export const WORDS_OFF_REPEAT_MS = 30_000;
/**
 * #6994 (PR-A2, step4-F1): the guard's restores go in the hub's words-guard
 * bucket, so its sweeps never refuse the operator's star, seen, dismiss,
 * reopen or the deadline dialog's Save.
 */
const GUARD_RESTORE = { wordsGuard: "restore" } as const;
/**
 * #6994 (PR-A3, step4-F2): the guard's off is marked as an off, which the hub
 * lets through uncounted, so no limit can keep a pick on beside the words.
 */
const GUARD_OFF = { wordsGuard: "off" } as const;
/**
 * Round 5 (sfh-F2): a pin's `pin-changed` events send at most one off per this
 * window; one that comes inside it waits for the window's end, so the last
 * event always gets its off, well before the shortest pick (a minute).
 */
export const EVENT_OFF_WINDOW_MS = 5_000;

/**
 * #6994 PR-C round 13 (E1): the bound of the module's mark invariant. The
 * off's own repeat (a failed off waits this long too), the client's request
 * timeout (a hung mark is past it when the request gives up), half the
 * shortest automatic pick, and a thirtieth of a mark's life on the node.
 */
export const UNSENT_MARK_BOUND_MS = 30_000;
/** Round 13: the first retry of a failed mark, doubling to the cap. */
export const UNSENT_MARK_RETRY_FIRST_MS = 2_000;
/** Round 13: the backoff's cap, half the bound, so a node that answers again gets the mark inside it. */
export const UNSENT_MARK_RETRY_MAX_MS = 15_000;
/**
 * Round 14: the one tick that ends the sessions' waits, sends the retries
 * that are due, and checks the line's predicate; the line stands at most the
 * bound plus this after the first change the node has not confirmed.
 */
export const UNSENT_MARK_TICK_MS = 1_000;
/** `PIN_UNSENT_MARK_TTL_MS`, copied (Zod-free): a held mark lapses on the node this long after the request that set it. */
export const UNSENT_MARK_TTL_MS = 15 * 60_000;

/**
 * Round 18 (RULE T): the page's monotonic clock, for every interval this guard
 * keeps; a step of the device's wall clock cannot move it (as
 * `elicitationPressHold.ts`). Only the pick's held deadlines read `Date`.
 */
const clock = () => performance.now();

/** Round 14: the pins whose unsent-words line stands now (the predicate), by `pinId`. */
let laggingIds: ReadonlySet<string> = new Set();
const lagListeners = new Set<() => void>();
function setLagging(next: Set<string>): void {
  if (
    next.size === laggingIds.size &&
    [...next].every(id => laggingIds.has(id))
  ) {
    return;
  }
  laggingIds = next;
  for (const listener of [...lagListeners]) listener();
}
export function subscribeUnsentMarkLag(listener: () => void): () => void {
  lagListeners.add(listener);
  return () => {
    lagListeners.delete(listener);
  };
}
/** Round 14: the line's predicate holds for the pin now. */
export function unsentMarkLagging(sessionId: string, key: string): boolean {
  return laggingIds.has(pinId(sessionId, key));
}
/** How many pins' lines stand now. */
export function unsentMarkLagCount(): number {
  return laggingIds.size;
}
/** Tests: stand the lines of exactly these pins, as the guard's predicate would. */
export function __setUnsentMarkLag(pins: Array<[string, string]>): void {
  setLagging(new Set(pins.map(([sessionId, key]) => pinId(sessionId, key))));
}
/** Round 14: the pin's unsent-words line and row dot stand while this is true. */
export function useUnsentMarkLag(sessionId: string, key: string): boolean {
  return useSyncExternalStore(
    subscribeUnsentMarkLag,
    () => unsentMarkLagging(sessionId, key),
    () => false
  );
}

/**
 * Round 13: the node's retry hint, in ms: the answer's `Retry-After`, else a
 * hub's `retryAfterSeconds` for a node that is offline or not answering.
 * Capped at {@link UNSENT_MARK_RENEW_MS} (five minutes), so a broken hint
 * cannot stop marking for longer; meanwhile the line stands by the bound
 * (R13-b), and the tick's send waits for the hint as every send does.
 */
function retryHintMs(error: unknown): number | undefined {
  const seconds = nodeUnavailableInfo(error).retryAfterSeconds;
  const hint =
    error instanceof ApiError && error.retryAfterMs !== undefined
      ? error.retryAfterMs
      : seconds === null
        ? undefined
        : seconds * 1000;
  return hint === undefined ? undefined : Math.min(hint, UNSENT_MARK_RENEW_MS);
}

/**
 * Why a pin is checked. `typed`: its staging or a field changed, which sends
 * the off only when the words are new. `again`: an event, a sweep, Retry, or
 * the 30 s repeat, which sends it whenever words stay.
 */
type Reason = "typed" | "again";

/** #6994 PR-C: a pin's unsent-words mark, as this tab sends it (never the words). */
type MarkState = { chars: number; unstaged: boolean };

const sameMark = (a: MarkState, b: MarkState) =>
  a.chars === b.chars && a.unstaged === b.unstaged;

/**
 * Round 14: one pin's mark state. `phase` is the latest request's: `landed`
 * (the node answered it), `pending` (it is out), `unknown` (it failed or its
 * answer was lost: it goes again at `retryAt`), `closed` (409 pin_not_open: the
 * faster sends skip its sets, a clear still goes) or `gone` (404 Pin not found:
 * they skip both). `held` is the mark the node surely holds, and `since` the
 * first change it has not confirmed (unlanded since). Round 17: what the node
 * said (`held`, closed, gone) is trusted for {@link UNSENT_MARK_BOUND_MS} from
 * the request it answered, then the state is unknown; the tick tells the node
 * once per bound whatever the phase. Round 18: a slot goes only once the node
 * surely holds none of it, none is wanted and no request of it is out.
 */
type MarkSlot = {
  phase: "landed" | "pending" | "unknown" | "closed" | "gone";
  /** The latest request's mark. */
  sent: MarkState;
  /**
   * Null once a different mark went (until it answers) or its trust ended.
   * Round 18: a clear or a 404 says none only when no other request of the
   * slot was out as it went (one may arrive after it); a 501 never does.
   */
  held: MarkState | null;
  /** When the request the node's latest answer (a landing, 409 or 404) came from went: its trust counts from then. */
  answeredAt: number;
  /** Round 17: when the latest request went; the tick sends again a bound later. */
  sentAt: number;
  /** The latest send: only its answer changes the slot. */
  token: object;
  /** Failed sends in a row, the backoff's step. */
  failures: number;
  /** When an unknown mark goes again (the tick sends it). */
  retryAt: number | null;
  since: number | null;
  /** While a request is out: when the current mark first differed from it. */
  driftSince: number | null;
  /**
   * Round 15: raised by every frame that may show a new row, and round 16 by
   * every sweep; a request's answer counts only in the generation it went in.
   */
  gen: number;
  /** Round 15: the latest frame's revision, -1 before one comes. */
  rev: number;
  /** Round 18: the slot's requests out (a hide's keepalive goes past one in flight). */
  out: number;
};

/** No mark: what the node holds for a pin this tab never marked. */
const NO_MARK: MarkState = { chars: 0, unstaged: false };
const newSlot = (): MarkSlot => ({
  phase: "landed",
  sent: NO_MARK,
  held: NO_MARK,
  answeredAt: -Infinity,
  sentAt: -Infinity,
  token: {},
  failures: 0,
  retryAt: null,
  since: null,
  driftSince: null,
  gen: 0,
  rev: -1,
  out: 0,
});
/** Round 18: the node surely holds none of the slot, none is wanted, and no request of it is out. */
const forgettable = (slot: MarkSlot, want: MarkState) =>
  want.chars === 0 && slot.held?.chars === 0 && slot.out === 0;

const pinId = (sessionId: string, key: string) => `${sessionId}\u0000${key}`;

/** The guard itself, apart from React so a test can drive it. */
export function createPinsWordsGuard(opts: {
  api: ApiClient;
  queryClient: QueryClient;
}): { sweep: () => void; dispose: () => void } {
  const { api, queryClient } = opts;
  let disposed = false;
  /**
   * Pins this tab has seen holding its words, so the off goes out when words
   * first appear and not on every keystroke. A memory of the operator's words,
   * never of the node's pin: nothing here decides whether an off is sent once
   * the words are there.
   */
  const worded = new Set<string>();
  /** Pins whose off a 409 pin_not_open answered: their caches are refreshed once, not every 30 s. */
  const closedSeen = new Set<string>();
  /**
   * Round 6 (sfh-F2): pins this tab's restore turned on beside another tab's
   * words whose off has not landed since. This tab sends the off for those
   * words, as for its own, until one lands or the words go, so its line
   * clears at either, and a suspended tab holding them leaves nothing armed.
   */
  const restoredOver = new Set<string>();
  // Round 6 (ilv-F3): a pin that re-asks one holding this tab's words is
  // linked to the pin those words are on (`linkWords`, kept in wordsGuard.ts
  // so the deadline dialog sees it, round 7's W1). It is checked as if the
  // words were its own, so it gets the off, its held time names that pin
  // (`HeldPick.words`), and it waits for those words to go before any restore.
  /** Round 6 (ilv-F3): closed pins with words already read for a replacement. */
  const followed = new Set<string>();
  /** Round 5 (sfh-F2): each pin's last event off, and the one waiting for the window's end. */
  const eventOffs = new Map<
    string,
    { at: number; waiting: ReturnType<typeof setTimeout> | null }
  >();
  /**
   * Round 5 (sfh-F3): what the node last told this guard about each pin's pick,
   * from its own calls, for the words of a failed off. Forgotten on a sweep, a
   * refusal and a restore whose answer was lost (round 6, ilv-F2); "none
   * running" is also forgotten on any event of the pin and goes stale after
   * 30 s, since a re-ask no frame reported may have added one. "Running" stays
   * through an event, the node's own frame for a landed restore among them,
   * which errs toward the alarm (round 6, cr-F2).
   */
  const pickSeen = new Map<string, { running: boolean; at: number }>();
  const pickWords = (id: string): PickOffWords => {
    const seen = pickSeen.get(id);
    if (!seen) return "unknown";
    if (seen.running) return "running";
    return clock() - seen.at < WORDS_OFF_REPEAT_MS ? "stopped" : "unknown";
  };
  /** A check runs per pin at a time; one asked for meanwhile runs after it, with the stronger reason. */
  const running = new Map<string, { next: Reason | null; force: boolean }>();
  let queued: Map<
    string,
    Map<string, { reason: Reason; force: boolean }>
  > | null = null;

  /** Take the node's answer into every cache that holds the pin. */
  const accept = (sessionId: string, res: PinMutationResponse) => {
    const pin = (res as { pin?: unknown } | undefined)?.pin;
    if (!pin || typeof (pin as Pin).key !== "string") return;
    const read = pin as Pin;
    const count =
      typeof res.openPinCount === "number" ? res.openPinCount : undefined;
    void import("@/hooks/queries/usePins").then(
      ({ writePinsToCaches }) =>
        writePinsToCaches(queryClient, sessionId, [read], count),
      () => undefined
    );
  };

  /** The pin holding this tab's words for `key`: itself, or the one it replaced (ilv-F3). */
  const wordsOn = (sessionId: string, key: string): string | undefined => {
    if (pinHasOwnWords(sessionId, key)) return key;
    const linked = linkedWords(sessionId, key);
    return linked !== undefined && pinHasOwnWords(sessionId, linked)
      ? linked
      : undefined;
  };

  const turnOff = async (sessionId: string, key: string) => {
    const id = pinId(sessionId, key);
    // Round 5 (cr-F3): a refusal releases only the hold that stood when this
    // call went out, never a newer one another answer or tab set meanwhile.
    const before = heldPick(sessionId, key);
    const release = () => {
      if (before) releaseHeldPick(sessionId, key, before.id);
    };
    try {
      const res = await api.setSessionPinDeadline(
        sessionId,
        key,
        { off: true },
        GUARD_OFF
      );
      accept(sessionId, res);
      closedSeen.delete(id);
      restoredOver.delete(id);
      pickSeen.set(id, { running: false, at: clock() });
      // The time it turned off, from the node itself. Null when none ran (it
      // was off already, or the pin has no pick): whatever is held stands.
      const replaced = (res as { replacedDeadlineAt?: unknown })
        .replacedDeadlineAt;
      const at = typeof replaced === "string" ? Date.parse(replaced) : NaN;
      if (Number.isFinite(at)) {
        holdPick(
          sessionId,
          key,
          at,
          answerRevision(res),
          linkedWords(sessionId, key)
        );
      }
      clearPickOffFailure(sessionId, key);
      // Round 8 (P-A, P-B): the node names the re-asks it reached, open pin
      // or closed.
      linkReAsks(sessionId, key, res);
      if (answerStatus(res) !== "open") {
        // Round 7 (A1): nothing is left to restore on the closed pin itself,
        // and a pin that superseded it is followed too (a chain of re-asks).
        release();
        if (wordsOn(sessionId, key) !== undefined) void follow(sessionId, key);
      }
    } catch (error) {
      if (disposed) return;
      if (refusedFor(error, "pin_not_open")) {
        pickSeen.delete(id);
        restoredOver.delete(id);
        // Closed: nothing to restore; its words show on the completed pin (R8).
        // While they stand, its line stays and a pin that replaced it gets
        // the off (round 6, ilv-F3).
        release();
        if (wordsOn(sessionId, key) === undefined) {
          clearPickOffFailure(sessionId, key);
        } else void follow(sessionId, key);
        if (!closedSeen.has(id)) {
          closedSeen.add(id);
          void queryClient.invalidateQueries({
            queryKey: queryKeys.pin(sessionId, key),
            exact: true,
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.pins(sessionId),
            exact: true,
          });
        }
        return;
      }
      // Gone, or a node built before BH1 that refuses an off on a pin with no
      // pick: nothing to hold, and nothing armed beside the words.
      if (refusedFor(error, "pin_no_automatic_pick") || isMissingPin(error)) {
        pickSeen.delete(id);
        restoredOver.delete(id);
        release();
        clearPickOffFailure(sessionId, key);
        return;
      }
      setPickOffFailure(sessionId, key, error, pickWords(id));
    }
  };

  /**
   * Round 7 (A1, W1); round 8 (P-A, P-B): the node turned off each open pin of
   * the session re-asking this one, naming them in `reAsks`, whatever this
   * pin's status. While the words stand, each is linked to them and holds the
   * time the off replaced, as a re-ask the guard found itself (the deadline
   * dialog and a restore wait for the words), and a newly linked one is
   * checked at once, which marks it for other tabs. Round 8 (W3): when the
   * words went while the off was out, each still holds that time and is
   * checked, so its pick comes back; round 9 (B) names this pin in the hold, so
   * words another tab still holds on it keep the re-ask off until they go.
   */
  const linkReAsks = (
    sessionId: string,
    key: string,
    res: PinMutationResponse
  ) => {
    const words = wordsOn(sessionId, key);
    const fresh: string[] = [];
    for (const reAsk of reAsksOf(res)) {
      if (reAsk.key === key || reAsk.key === words) continue;
      if (words === undefined) {
        if (reAsk.at === undefined) continue;
        // Any other words it waits for keep their link. With none, it waits
        // for words on the pin the off went to, which another tab may hold
        // (round 9, B: R8-3), so its pick comes back only once no tab has any.
        const other = linkedWords(sessionId, reAsk.key) ?? key;
        holdPick(sessionId, reAsk.key, reAsk.at, reAsk.revision, other);
        fresh.push(reAsk.key);
        continue;
      }
      if (linkedWords(sessionId, reAsk.key) === undefined)
        fresh.push(reAsk.key);
      linkWords(sessionId, reAsk.key, words);
      if (reAsk.at !== undefined) {
        holdPick(sessionId, reAsk.key, reAsk.at, reAsk.revision, words);
      }
    }
    if (fresh.length > 0) schedule(sessionId, fresh, "typed");
  };

  /**
   * Round 6 (ilv-F3): a closed pin holding this tab's words. Read it once; when
   * a newer pin of the session superseded it, that pin gets the off for the
   * words and waits for them before any restore. A failed read tries again at
   * the next 409 or closed frame.
   */
  const follow = async (sessionId: string, key: string) => {
    const id = pinId(sessionId, key);
    const words = wordsOn(sessionId, key);
    if (words === undefined || followed.has(id)) return;
    followed.add(id);
    let next: string | undefined;
    try {
      const pin = (await api.getSessionPin(sessionId, key))?.pin;
      const ref = isPinFor(pin, key) ? supersededBy(pin) : undefined;
      if (ref === undefined) return;
      const found = await api.getPinById(ref);
      const nextKey = (found as { pin?: { key?: unknown } } | undefined)?.pin
        ?.key;
      if (
        found?.session?.id === sessionId &&
        typeof nextKey === "string" &&
        nextKey !== key
      ) {
        next = nextKey;
      }
    } catch {
      followed.delete(id);
      return;
    }
    if (disposed || next === undefined) return;
    if (wordsOn(sessionId, key) === undefined) return;
    linkWords(sessionId, next, words);
    schedule(sessionId, [next], "again");
  };

  /** The words went: turn the held time back on, if the pick is still off and still there. */
  const restore = async (sessionId: string, key: string) => {
    const id = pinId(sessionId, key);
    const held = heldPick(sessionId, key);
    // A staged dismissal keeps the pick off until its Submit or Undo (#6539).
    const holding = () =>
      getStagedPins(sessionId)[key]?.dismiss === true ||
      !mayRestorePick(sessionId, key);
    if (!held || holding()) return;
    let pin: unknown;
    try {
      pin = (await api.getSessionPin(sessionId, key))?.pin;
    } catch (error) {
      if (!disposed && isMissingPin(error)) {
        releaseHeldPick(sessionId, key, held.id);
      }
      // Anything else keeps the time: the pick stays off, the safe side, and
      // the next check tries again.
      return;
    }
    if (disposed || !isPinFor(pin, key)) return;
    pickSeen.set(id, { running: hasRunningPick(pin), at: clock() });
    if (holding()) return;
    // Running again (an agent re-asked a closed pin), closed, or no pick left
    // to restore: release this hold only, never a newer one.
    if (
      pin.status !== "open" ||
      hasRunningPick(pin) ||
      pin.deadlineBy !== "off" ||
      !pin.ifUnanswered
    ) {
      releaseHeldPick(sessionId, key, held.id);
      return;
    }
    const at = new Date(restoredPickAt(held.at, Date.now())).toISOString();
    try {
      const res = await api.setSessionPinDeadline(
        sessionId,
        key,
        { at },
        GUARD_RESTORE
      );
      accept(sessionId, res);
      pickSeen.set(id, { running: true, at: clock() });
      // Round 5 (D2R): words another tab marked while this restore was out
      // keep the pick off. The off goes out again at once, and its answer
      // holds the restored time under a new hold, which the release leaves.
      if (!disposed && pinHasWords(sessionId, key)) {
        restoredOver.add(id);
        await turnOff(sessionId, key);
      }
      releaseHeldPick(sessionId, key, held.id);
    } catch (error) {
      // Round 6 (ilv-F2): the PUT may have landed with its answer lost, so the
      // read's "none running" no longer holds.
      pickSeen.delete(id);
      if (
        refusedFor(error, "pin_not_open") ||
        refusedFor(error, "pin_no_automatic_pick") ||
        isMissingPin(error)
      ) {
        releaseHeldPick(sessionId, key, held.id);
        return;
      }
      if (disposed) return;
      window.dispatchEvent(
        new CustomEvent(PICK_RESTORE_FAILED_EVENT, {
          detail: { title: pin.title },
        })
      );
    }
  };

  // ── #6994 PR-C (R16, ER4): this tab's unsent-words marks ──────────────────
  /**
   * Round 14: each pin's one mark state ({@link MarkSlot}). A slot is made at
   * the pin's first words and forgotten once the node surely holds none and
   * none is wanted.
   */
  const marks = new Map<string, MarkSlot>();
  /**
   * One mark request per pin at a time; `again` checks once more when it
   * settles (after a raise meanwhile its answer is stale and the slot unknown,
   * so the mark goes at once).
   */
  const marking = new Map<string, { again: boolean }>();
  /**
   * The page hid: its fields were staged (N3), so no mark counts text not yet
   * staged until it shows again, and every mark is a `keepalive` request.
   */
  let hidden = false;
  /** Round 17: when the page last showed; a trust that ended while it hid ends here for the line's clock. */
  let shownAt = clock();
  /** Round 18 (A2): when the page last hid before that show. */
  let hiddenAt = shownAt;
  /** Round 13: sessions whose node asked for a wait (a retry hint), until when; the tick ends it. */
  const markWaits = new Map<string, number>();
  const visible = () => !hidden && document.visibilityState !== "hidden";
  const splitId = (id: string): [string, string] => {
    const at = id.indexOf("\u0000");
    return [id.slice(0, at), id.slice(at + 1)];
  };
  const waiting = (sessionId: string, now: number) =>
    (markWaits.get(sessionId) ?? 0) > now;
  /**
   * Round 17 (the Pins PM's ruling): a session's 501 holds its marks and lines
   * until a bound after its request, or the show when that bound ended while
   * the page hid (round 18, A2: never a hold that ended while it showed).
   */
  const held501 = (sessionId: string) => {
    const at = wordsMarkUnsupportedAt(sessionId);
    if (at === undefined) return 0;
    const end = at + UNSENT_MARK_BOUND_MS;
    return end > hiddenAt ? Math.max(end, shownAt) : end;
  };

  /**
   * The pin's mark now: its own words' count, at least 1, or 0 when none.
   * Round 23 (B): its words count unstaged until this address's storage holds
   * them (field text, or staged words whose save is still pending), since
   * another tab of this browser takes in only what storage holds.
   */
  const markOf = (sessionId: string, key: string): MarkState => {
    const entry = getStagedPins(sessionId)[key];
    const unstaged =
      !hidden &&
      (pinFieldHoldsWords(sessionId, key) ||
        (stagingUnsaved(sessionId, key) && hasOwnWords(entry)));
    const chars =
      hasOwnWords(entry) || unstaged ? Math.max(1, stagedWordChars(entry)) : 0;
    return { chars, unstaged };
  };

  /**
   * Round 14: keep `since` at the first change the node has not confirmed:
   * null while it surely holds `want`, never moved later while it does not.
   * Round 17: while the page shows, what the node said is trusted for the
   * bound from the request it answered; then a held mark is no longer held,
   * and a pin refused as closed or gone is unknown, `since` counting from the
   * trust's end (or the show, when it ended while the page hid; the refusal
   * hid the line until then), however late the check or the answer came.
   */
  const note = (slot: MarkSlot, want: MarkState, now: number) => {
    if (visible() && now - slot.answeredAt >= UNSENT_MARK_BOUND_MS) {
      const ended = Math.max(slot.answeredAt + UNSENT_MARK_BOUND_MS, shownAt);
      if (slot.held && slot.held.chars > 0) {
        slot.held = null;
        slot.since ??= ended;
      }
      if (slot.phase === "closed" || slot.phase === "gone") {
        slot.phase = "unknown";
        slot.since = ended;
      }
    }
    if (slot.held ? sameMark(slot.held, want) : want.chars === 0) {
      slot.since = null;
      slot.driftSince = null;
      return;
    }
    slot.since ??= now;
    if (slot.phase === "pending" && !sameMark(slot.sent, want)) {
      slot.driftSince ??= now;
    }
  };

  /**
   * Round 14: the line's predicate, for every pin at once: words on a pin the
   * node has not refused as closed or gone, the page visible, the current mark
   * not held, and `since` at least the bound ago. Checked on the tick, at every
   * answer and check, and at every show.
   */
  const publish = (now = clock()) => {
    if (disposed) return;
    const next = new Set<string>();
    const shows = visible();
    for (const [id, slot] of marks) {
      const [sessionId, key] = splitId(id);
      const want = markOf(sessionId, key);
      note(slot, want, now);
      if (
        shows &&
        want.chars > 0 &&
        slot.phase !== "closed" &&
        slot.phase !== "gone" &&
        slot.since !== null &&
        now - Math.max(slot.since, held501(sessionId)) >= UNSENT_MARK_BOUND_MS
      ) {
        next.add(id);
      }
    }
    setLagging(next);
  };

  /**
   * Round 15 (W8), round 16, for speed (round 17): a frame that may show a new
   * row, or a sweep. The generation goes up, so an answer still out changes
   * nothing; what the node said of the pin is dropped (unknown, nothing held,
   * no retry waiting) and the caller sends the mark at once. The backoff's
   * count stays: a new row's frame restarts it, a sweep does not (T18).
   */
  const raise = (slot: MarkSlot) => {
    slot.gen++;
    slot.phase = "unknown";
    slot.held = null;
    slot.retryAt = null;
  };

  /** Round 13: the node asked this session to wait; its marks go when the tick ends the wait. */
  const waitSession = (sessionId: string, ms: number) => {
    const until = clock() + ms;
    if ((markWaits.get(sessionId) ?? 0) < until)
      markWaits.set(sessionId, until);
  };

  /**
   * Send a mark. Only its answer of the present generation, to the slot it
   * was sent from (round 17), changes that slot: a landing, a 409 (closed), a
   * 404 Pin not found (gone), a 501 (the session's, for the bound) or a failure
   * (the backoff). Any other answer is stale and changes nothing.
   */
  const sendMark = async (
    sessionId: string,
    key: string,
    mark: MarkState,
    keepalive: boolean
  ): Promise<void> => {
    const id = pinId(sessionId, key);
    const token = {};
    const startedAt = clock();
    let slot = marks.get(id);
    if (!slot) {
      slot = newSlot();
      marks.set(id, slot);
    }
    const sentIn = slot;
    const gen = slot.gen;
    /** Round 18: no other request of the slot was out as this one went, so none can arrive after it. */
    const alone = sentIn.out === 0;
    sentIn.out++;
    let out = true;
    /** Round 18: this request is no longer out (counted once). */
    const settle = () => {
      if (out) {
        out = false;
        sentIn.out--;
      }
    };
    /** Rounds 15 and 17: a raise came while it was out, or its slot was deleted or made again. */
    const stale = () => marks.get(id) !== sentIn || sentIn.gen !== gen;
    // Until it answers the node holds the old mark or this one.
    if (slot.held && !sameMark(slot.held, mark)) slot.held = null;
    slot.phase = "pending";
    slot.sent = mark;
    slot.sentAt = startedAt;
    slot.token = token;
    slot.retryAt = null;
    slot.driftSince = null;
    note(slot, mark, startedAt);
    /** This slot, while this send is its latest. */
    const latest = () =>
      sentIn.token === token && !stale() ? sentIn : undefined;
    try {
      await api.setSessionPinUnsentWords(
        sessionId,
        key,
        { pinsClient: pinsClientId(), pinsTab: pinsTabId(), ...mark },
        keepalive ? { keepalive: true } : {}
      );
      settle();
      // Only a landing of the present generation, to its own slot, counts: a
      // stale one may be about a row or slot the node no longer holds.
      const now = latest();
      if (now) {
        now.phase = "landed";
        // Round 18: a clear that went with another request out may be
        // overtaken by it at the node (the hub applies in arrival order).
        now.held = mark.chars > 0 || alone ? mark : null;
        now.answeredAt = startedAt;
        now.failures = 0;
        if (sameMark(mark, markOf(sessionId, key))) {
          now.since = null;
          now.driftSince = null;
          if (forgettable(now, mark)) marks.delete(id);
        } else {
          // R13-c: the first change made while it was out.
          now.since = now.driftSince ?? clock();
          now.driftSince = null;
        }
      }
      publish();
    } catch (error) {
      settle();
      if (disposed) return;
      // Round 15: a stale answer (a 404, a 409, a 501, a failure) may be about
      // a row or a slot that is gone; it changes nothing (R13-e, IR3, YES-2).
      if (stale()) {
        publish();
        return;
      }
      const now = latest();
      if (
        error instanceof ApiError &&
        error.status === 501 &&
        error.code === "pin_words_mark_unsupported"
      ) {
        // A node before PR-C holds no marks: the session waits (round 17).
        markWordsUnsupported(sessionId, startedAt);
        if (now) {
          // Round 18: unknown, never none. With no raise a 501 may be older
          // than what the node holds now, so it never ends a slot: after the
          // hold the tick tells a slot whose words went "none" until a clear
          // of it lands.
          now.phase = "unknown";
          now.held = null;
        }
      } else if (now && isMissingPin(error)) {
        // The pin is gone, and its marks with it.
        now.phase = "gone";
        now.held = alone ? NO_MARK : null;
        now.answeredAt = startedAt;
      } else if (now && refusedFor(error, "pin_not_open")) {
        // A set on a closed pin: the node keeps what it held, so the clear
        // still goes when the words do.
        now.phase = "closed";
        now.answeredAt = startedAt;
      } else if (now) {
        // Anything else, any other 404 among them (R13-d): unknown, and sent
        // again after the backoff, never before the node's own hint, and not
        // while the page is hidden.
        now.phase = "unknown";
        now.failures++;
        const hint = retryHintMs(error);
        if (hint !== undefined) waitSession(sessionId, hint);
        const backoff = Math.min(
          UNSENT_MARK_RETRY_FIRST_MS * 2 ** (now.failures - 1),
          UNSENT_MARK_RETRY_MAX_MS
        );
        now.retryAt = clock() + Math.max(backoff, hint ?? 0);
      }
      publish();
    }
  };

  /**
   * Send a pin's mark unless it waits for the session's wait or a request of
   * the pin is out. A change, a sweep or a frame (speed) sends only what the
   * node may lack: not a mark it holds or that is on its way, not an unknown
   * one before its retry, and no set to a pin it refused as closed or gone.
   * The `tick` send (round 17, the rule) skips none of those.
   */
  const markPin = (sessionId: string, key: string, tick = false): void => {
    const id = pinId(sessionId, key);
    if (disposed) return;
    const want = markOf(sessionId, key);
    const now = clock();
    let slot = marks.get(id);
    if (!slot) {
      if (want.chars === 0) return;
      slot = newSlot();
      marks.set(id, slot);
    }
    // R13-b: the change is noted even when the session's wait holds the send.
    note(slot, want, now);
    try {
      const busy = marking.get(id);
      if (busy) {
        busy.again = true;
        return;
      }
      // The node surely holds none, none is wanted and no request is out (a
      // clear landed, or the pin is gone): forgotten (round 18).
      if (forgettable(slot, want)) {
        marks.delete(id);
        return;
      }
      if (!tick) {
        if (
          slot.phase === "gone" ||
          (want.chars > 0 && slot.phase === "closed")
        ) {
          return;
        }
        // Held, or on its way (a failure sends it again).
        if (slot.held && sameMark(slot.held, want)) return;
        if (slot.phase === "pending" && sameMark(slot.sent, want)) return;
        // Unknown and unchanged: its retry (the tick) or the show sends it.
        if (
          slot.phase === "unknown" &&
          slot.retryAt !== null &&
          sameMark(slot.sent, want) &&
          (slot.retryAt > now || !visible())
        ) {
          return;
        }
      }
      // The session's wait, or its 501's (round 17), sends it when it ends.
      if (waiting(sessionId, now) || now < held501(sessionId)) return;
      const state = { again: false };
      marking.set(id, state);
      void sendMark(sessionId, key, want, hidden).then(() => {
        marking.delete(id);
        if (state.again) markPin(sessionId, key);
      });
    } finally {
      publish(now);
    }
  };

  /** Every pin this tab marks or holds its own words on (one session's, when named), each checked. */
  const markAll = (only?: string) => {
    const ids = new Set(marks.keys());
    for (const [sessionId, keys] of wordedPins(true)) {
      for (const key of keys) ids.add(pinId(sessionId, key));
    }
    for (const id of ids) {
      const [sessionId, key] = splitId(id);
      if (only === undefined || sessionId === only) markPin(sessionId, key);
    }
  };

  /**
   * Round 14: the one tick. It ends the sessions' waits that are over and
   * checks the line's predicate, so the line stands at most one tick past the
   * bound. While the page shows it sends each mark whose retry is due, and
   * (round 17, the rule) every slot whose latest request went a bound ago or
   * more, whatever the tab believes of it: one that holds words, or (round 18)
   * one whose words went, owed its "none" until a clear lands with none out.
   */
  const tick = () => {
    if (disposed) return;
    const now = clock();
    for (const [sessionId, until] of [...markWaits]) {
      if (until > now) continue;
      markWaits.delete(sessionId);
      if (visible()) markAll(sessionId);
    }
    if (visible()) {
      for (const [id, slot] of [...marks]) {
        const [sessionId, key] = splitId(id);
        if (
          (slot.retryAt !== null && slot.retryAt <= now) ||
          now - slot.sentAt >= UNSENT_MARK_BOUND_MS
        ) {
          markPin(sessionId, key, true);
        }
      }
      // Round 18 (point A): a pin that holds words and has no slot (its clear
      // landed while hidden, or no event made one) is told on this tick.
      for (const [sessionId, keys] of wordedPins(true)) {
        for (const key of keys) {
          if (!marks.has(pinId(sessionId, key))) markPin(sessionId, key, true);
        }
      }
    }
    publish(now);
  };
  const ticker = setInterval(tick, UNSENT_MARK_TICK_MS);

  /**
   * N3: the page hides. Every open field stages and staging is written, then
   * each marked pin's mark goes again with its staged count and `unstaged:
   * false` (`chars: 0` when no words remain), as a `keepalive` request, past
   * any mark still in flight. A second hide in a row sends only what changed
   * or what the node has not answered. A failed one goes at the show (round 13).
   */
  const markHidden = () => {
    const first = !hidden;
    hidden = true;
    if (first) hiddenAt = clock();
    try {
      flushNoteDrafts();
    } catch {
      // A field that threw: every other field's words staged, and its own
      // stay in it.
    }
    flushStaging();
    for (const [id, last] of [...marks]) {
      const [sessionId, key] = splitId(id);
      if (clock() < held501(sessionId)) continue;
      const want = markOf(sessionId, key);
      if (last.phase === "gone") continue;
      if (want.chars > 0 && last.phase === "closed") continue;
      if (want.chars === 0 && last.held?.chars === 0) continue;
      if (
        !first &&
        (last.phase === "landed" || last.phase === "pending") &&
        sameMark(last.sent, want)
      ) {
        continue;
      }
      void sendMark(sessionId, key, want, true);
    }
    publish();
  };

  /** One check of a pin. */
  const check = async (sessionId: string, key: string, reason: Reason) => {
    const id = pinId(sessionId, key);
    const mine = wordsOn(sessionId, key) !== undefined;
    if (mine || (restoredOver.has(id) && pinHasWords(sessionId, key))) {
      // Only this tab's own words are marked for other tabs, a replacing pin's
      // with them (ilv-F3).
      if (mine) markTabWords(sessionId, key, true);
      const fresh = !worded.has(id);
      worded.add(id);
      // A failed off waits for an event, a sweep, Retry, or the repeat, so
      // typing on while the node is unreachable sends no call per keystroke.
      if (fresh || reason === "again") await turnOff(sessionId, key);
      return;
    }
    worded.delete(id);
    restoredOver.delete(id);
    unlinkWords(sessionId, key);
    followed.delete(id);
    markTabWords(sessionId, key, false);
    clearPickOffFailure(sessionId, key);
    // Pins that replaced this one wait for its words: they may restore now.
    const waiting = linkedPins()
      .filter(link => link.sessionId === sessionId && link.words === key)
      .map(link => link.key);
    if (waiting.length > 0) schedule(sessionId, waiting, "typed");
    await restore(sessionId, key);
  };

  const run = async (
    sessionId: string,
    key: string,
    reason: Reason,
    force: boolean
  ) => {
    const id = pinId(sessionId, key);
    const busy = running.get(id);
    if (busy) {
      busy.next =
        busy.next === "again" || reason === "again" ? "again" : "typed";
      busy.force ||= force;
      return;
    }
    const state: { next: Reason | null; force: boolean } = {
      next: null,
      force: false,
    };
    running.set(id, state);
    try {
      await check(sessionId, key, reason);
    } catch {
      // A check that throws leaves things as they were; the next one retries.
    } finally {
      running.delete(id);
      if (force) settlePickOffRetry(sessionId, key);
      if (state.next && !disposed) {
        void run(sessionId, key, state.next, state.force);
      }
    }
  };

  /** Batch a burst (a keystroke's staging change and its field) into one check per pin. */
  const schedule = (
    sessionId: string,
    keys: Iterable<string>,
    reason: Reason,
    force = false
  ) => {
    if (disposed) return;
    if (!queued) {
      queued = new Map();
      queueMicrotask(() => {
        const batch = queued;
        queued = null;
        if (!batch || disposed) return;
        for (const [session, entries] of batch) {
          for (const [key, entry] of entries) {
            // A mark goes apart from the off, so an off in flight never
            // delays it; it sends only what changed.
            markPin(session, key);
            void run(session, key, entry.reason, entry.force);
          }
        }
      });
    }
    let entries = queued.get(sessionId);
    if (!entries) queued.set(sessionId, (entries = new Map()));
    for (const key of keys) {
      const prev = entries.get(key);
      entries.set(key, {
        reason: prev?.reason === "again" ? "again" : reason,
        force: (prev?.force ?? false) || force,
      });
    }
  };

  /**
   * Every pin this tab holds words on; with `own`, only its own words (staged,
   * or in a field), which are what a mark counts.
   */
  const wordedPins = (own = false) => {
    const targets = new Map<string, Set<string>>();
    const add = (sessionId: string, key: string) => {
      let keys = targets.get(sessionId);
      if (!keys) targets.set(sessionId, (keys = new Set()));
      keys.add(key);
    };
    for (const sessionId of sessionsWithOwnWords()) {
      for (const [key, entry] of Object.entries(getStagedPins(sessionId))) {
        if (hasOwnWords(entry)) add(sessionId, key);
      }
    }
    for (const { sessionId, key } of pinsWithFieldWords()) add(sessionId, key);
    if (own) return targets;
    for (const id of restoredOver) {
      const at = id.indexOf("\u0000");
      add(id.slice(0, at), id.slice(at + 1));
    }
    for (const link of linkedPins()) add(link.sessionId, link.key);
    return targets;
  };

  /** Every pin holding words (the off again) or a held time (a restore). */
  const sweep = () => {
    // A reconnect or a return may follow missed frames: what the node said
    // goes, and a closed pin read before is read again (round 7, A2).
    pickSeen.clear();
    followed.clear();
    // #6994 PR-C round 16 (the Lead PM, 2026-12-10): a sweep runs because
    // frames may have been lost, so for every pin it is a frame that may show
    // a new row: the generation goes up (an answer still out is of an older
    // one), and every mark goes again at once, a closed or gone pin's too
    // (speed: round 17's tick sends each within the bound anyway). ADJ17: a
    // slot the node surely holds none for, with no words, is forgotten.
    for (const [id, slot] of marks) {
      if (slot.held?.chars !== 0 || markOf(...splitId(id)).chars > 0) {
        raise(slot);
      }
    }
    markAll();
    const targets = wordedPins();
    for (const sessionId of sessionsWithHeldPicks()) {
      let keys = targets.get(sessionId);
      if (!keys) targets.set(sessionId, (keys = new Set()));
      for (const key of heldPickKeys(sessionId)) {
        keys.add(key);
        // A reload forgets the links: a held time names its words' pin.
        const words = heldPick(sessionId, key)?.words;
        if (words !== undefined && linkedWords(sessionId, key) === undefined) {
          linkWords(sessionId, key, words);
        }
      }
    }
    for (const [sessionId, keys] of targets) schedule(sessionId, keys, "again");
  };

  /** BH1's repeat: the off again on every pin whose words stay, and this tab's mark renewed. */
  const repeat = setInterval(() => {
    if (disposed) return;
    renewTabWords();
    for (const [sessionId, keys] of wordedPins()) {
      schedule(sessionId, keys, "again");
    }
  }, WORDS_OFF_REPEAT_MS);

  /**
   * A `pin-changed` event's off (round 5, sfh-F2): at once when none went out
   * for this pin inside the window, else once at the window's end, which
   * covers every event that came meanwhile.
   */
  const eventOff = (sessionId: string, key: string) => {
    const id = pinId(sessionId, key);
    const now = clock();
    const last = eventOffs.get(id);
    if (!last || now - last.at >= EVENT_OFF_WINDOW_MS) {
      eventOffs.set(id, { at: now, waiting: null });
      schedule(sessionId, [key], "again");
      return;
    }
    if (last.waiting) return;
    last.waiting = setTimeout(
      () => {
        last.waiting = null;
        last.at = clock();
        schedule(sessionId, [key], "again");
      },
      last.at + EVENT_OFF_WINDOW_MS - now
    );
  };

  const unsubscribe = [
    subscribeAllStaging((sessionId, keys) =>
      schedule(sessionId, keys, "typed")
    ),
    // Round 23 (B): a flush wrote the session, so each of its marks that
    // said its words were not yet in storage goes again (`markOf`), after
    // the write; a mark that said so of none has nothing to tell.
    subscribeStagingSaved(sessionId =>
      queueMicrotask(() => {
        for (const [id, slot] of [...marks]) {
          const [session, key] = splitId(id);
          if (session !== sessionId) continue;
          if (slot.sent.unstaged || slot.held?.unstaged) markPin(session, key);
        }
      })
    ),
    subscribeWordsGuard(event =>
      schedule(
        event.sessionId,
        [event.key],
        event.force ? "again" : "typed",
        event.force
      )
    ),
    subscribeAllPinChanges(change => {
      // Anything may have added a pick: the next failed off cannot say none
      // runs. A pick known to run stays known, the alarm's side (cr-F2).
      const id = pinId(change.sessionId, change.key);
      if (pickSeen.get(id)?.running === false) pickSeen.delete(id);
      // Round 15: a frame that may show a new row (an open frame, a created
      // frame, a lower revision) raises the pin's generation: what the node
      // said of the old row is dropped, so the mark goes at once (IR2, IR3;
      // speed, round 17).
      const slot = marks.get(id);
      if (slot) {
        const newRow =
          change.status === "open" ||
          change.change === "created" ||
          change.revision < slot.rev;
        slot.rev = change.revision;
        if (newRow) {
          raise(slot);
          slot.failures = 0;
          markPin(change.sessionId, change.key);
        }
      }
      if (change.status !== "open") {
        // Closed: nothing to restore and no pick runs; its words show on the
        // completed pin. A late frame of an older revision leaves a newer
        // hold (cr-F3).
        pickSeen.delete(id);
        restoredOver.delete(id);
        releaseHeldPickClosedAt(change.sessionId, change.key, change.revision);
        // While its words stand, the line stays and a replacement gets the
        // off (round 6, ilv-F3).
        if (wordsOn(change.sessionId, change.key) === undefined) {
          clearPickOffFailure(change.sessionId, change.key);
        } else void follow(change.sessionId, change.key);
        return;
      }
      closedSeen.delete(id);
      followed.delete(id);
      if (
        wordsOn(change.sessionId, change.key) !== undefined ||
        restoredOver.has(id) ||
        heldPick(change.sessionId, change.key) !== undefined
      ) {
        eventOff(change.sessionId, change.key);
      }
    }),
  ];
  /**
   * Shown again: fields may hold unstaged text once more, every mark goes
   * again, and the line's predicate is checked (round 14).
   */
  const onShow = () => {
    hidden = false;
    shownAt = clock();
    sweep();
    publish();
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") onShow();
    else if (document.visibilityState === "hidden") markHidden();
  };
  /** The page is going away: its marks go with its staged count, and this tab's words leave the shared tab marks. */
  const onHide = () => {
    markHidden();
    dropTabWords();
  };
  window.addEventListener("hapi:sseConnected", sweep);
  window.addEventListener("pageshow", onShow);
  window.addEventListener("pagehide", onHide);
  document.addEventListener("visibilitychange", onVisible);
  sweep();

  return {
    sweep,
    dispose: () => {
      disposed = true;
      clearInterval(repeat);
      for (const { waiting } of eventOffs.values()) {
        if (waiting) clearTimeout(waiting);
      }
      // Round 14: the tick stops, and no line outlives the guard.
      clearInterval(ticker);
      markWaits.clear();
      setLagging(new Set());
      for (const off of unsubscribe) off();
      window.removeEventListener("hapi:sseConnected", sweep);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisible);
      dropTabWords();
    },
  };
}
