// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Pin, PinMutationResponse } from "@hapi/protocol";
import { ApiError, isMissingPin, type ApiClient } from "@/api/client";
import { useToast } from "@/components/Toast";
import { subscribeAllPinChanges } from "@/lib/pinEvents";
import {
  getStagedPins,
  hasOwnWords,
  sessionsWithOwnWords,
  subscribeAllStaging,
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
  mayRestorePick,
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
  subscribeWordsGuard,
  unlinkWords,
  type PickOffWords,
} from "@/lib/pins/wordsGuard";
import { queryKeys } from "@/lib/query-keys";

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
 * Why a pin is checked. `typed`: its staging or a field changed, which sends
 * the off only when the words are new. `again`: an event, a sweep, Retry, or
 * the 30 s repeat, which sends it whenever words stay.
 */
type Reason = "typed" | "again";

const pinId = (sessionId: string, key: string) => `${sessionId}\u0000${key}`;

function isPinFor(value: unknown, key: string): value is Pin {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { key?: unknown }).key === key &&
    typeof (value as { status?: unknown }).status === "string"
  );
}

/**
 * Round 6 (ilv-F3): the pin ID of the newer pin that superseded this one, while
 * the closure counts (`countedClosure`, copied: the guard stays Zod-free).
 */
function supersededBy(pin: Pin): string | undefined {
  const closure = pin.closure;
  return pin.status === "withdrawn" &&
    !pin.reopenedAt &&
    closure?.how === "superseded" &&
    typeof closure.ref === "string"
    ? closure.ref
    : undefined;
}

function refusedFor(error: unknown, code: string): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.code === code
  );
}

/** The answered pin's status, when the node's answer names one. */
function answerStatus(res: PinMutationResponse): string | undefined {
  const status = (res as { pin?: { status?: unknown } } | undefined)?.pin
    ?.status;
  return typeof status === "string" ? status : undefined;
}

/**
 * Round 7 (A1, W1): the open pins re-asking a pin that its off reached
 * (`reAsks`; closed pins in round 7, any pin since round 8), with the running
 * time each had, read loosely: the guard stays Zod-free, and a node without
 * round 7 names none.
 */
function reAsksOf(
  res: PinMutationResponse
): Array<{ key: string; at?: number; revision?: number }> {
  const list = (res as { reAsks?: unknown } | undefined)?.reAsks;
  if (!Array.isArray(list)) return [];
  const out: Array<{ key: string; at?: number; revision?: number }> = [];
  for (const item of list as Array<Record<string, unknown> | null>) {
    if (typeof item?.key !== "string") continue;
    const at =
      typeof item.replacedDeadlineAt === "string"
        ? Date.parse(item.replacedDeadlineAt)
        : NaN;
    const revision = item.revision;
    out.push({
      key: item.key,
      ...(Number.isFinite(at) ? { at } : {}),
      ...(typeof revision === "number" && Number.isFinite(revision)
        ? { revision }
        : {}),
    });
  }
  return out;
}

/** The pin's revision in a node's answer, when it names one. */
function answerRevision(res: PinMutationResponse): number | undefined {
  const revision = (res as { pin?: { revision?: unknown } } | undefined)?.pin
    ?.revision;
  return typeof revision === "number" && Number.isFinite(revision)
    ? revision
    : undefined;
}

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
    return Date.now() - seen.at < WORDS_OFF_REPEAT_MS ? "stopped" : "unknown";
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
      pickSeen.set(id, { running: false, at: Date.now() });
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
    pickSeen.set(id, { running: hasRunningPick(pin), at: Date.now() });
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
      pickSeen.set(id, { running: true, at: Date.now() });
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

  /** Every pin this tab holds words on. */
  const wordedPins = () => {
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
    const now = Date.now();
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
        last.at = Date.now();
        schedule(sessionId, [key], "again");
      },
      last.at + EVENT_OFF_WINDOW_MS - now
    );
  };

  const unsubscribe = [
    subscribeAllStaging((sessionId, keys) =>
      schedule(sessionId, keys, "typed")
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
  const onVisible = () => {
    if (document.visibilityState === "visible") sweep();
  };
  /** The page is going away: this tab's words leave the shared marks. */
  const onHide = () => dropTabWords();
  window.addEventListener("hapi:sseConnected", sweep);
  window.addEventListener("pageshow", sweep);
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
      for (const off of unsubscribe) off();
      window.removeEventListener("hapi:sseConnected", sweep);
      window.removeEventListener("pageshow", sweep);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisible);
      dropTabWords();
    },
  };
}
