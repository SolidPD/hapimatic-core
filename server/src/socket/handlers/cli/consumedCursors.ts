// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../../../store";

/**
 * #4194 (Task 3): what a session's running wrapper has consumed, for the
 * backlog count (`pendingDelivery`, Task 5) and the respawn floor (Task 6).
 *
 * - `capable`: the process declared the consumed ack (only the SDK launcher
 *   does, OD1-A); until then the field is omitted and the floor is MAX(seq).
 * - `lastConsumedMessageId`: the wrapper's watermark, a message id (the #952
 *   renumber moves seqs, never ids); `null` = nothing consumed yet.
 * - `attachFloor`: the id of the row at the floor this process was attached at
 *   (`messageId: null` = an empty session, seq 0), resolved to its current seq
 *   at each read, with the seq the attach answered (`seqAtAttach`, the #952
 *   drift rule of Task 6); `null` = not known in this hub process (a cursor
 *   first built by a report after a hub restart).
 * - `runnerKey`: the runner key recorded at the attach (or, for a cursor built
 *   by a report, that socket's key); a report is accepted only from a socket
 *   with this same key, in every runner-identity mode.
 * - `recorded`: set when this process was the session's recorded runner at its
 *   attach (#7531), left out otherwise. Only such a process keeps its place
 *   when it ends before its first report (`silentPlaceSeq`).
 * - `takenAt`: when the running program last took a message (#7735).
 *
 * Keyed by the `Store` instance like `cliConnectFloors.ts`, so the socket
 * handler and the routes share one table and each test gets its own. Never on
 * the `Session` record: a store write would drop it and every list poll would
 * carry it. Memory only: a hub restart empties it, and the keepalive that comes
 * with the wrapper's reconnect restores it (named limit L2).
 */
export type ConsumedCursor = {
  capable: boolean;
  lastConsumedMessageId: string | null;
  attachFloor: { messageId: string | null; seqAtAttach: number } | null;
  runnerKey: string | null;
  recorded?: true;
  takenAt?: number;
};

export type ConsumedReportOutcome =
  | "applied"
  | "ignored-runner"
  | "ignored-id"
  | "ignored-error";

const cursorsByStore = new WeakMap<Store, Map<string, ConsumedCursor>>();

function table(store: Store): Map<string, ConsumedCursor> {
  let cursors = cursorsByStore.get(store);
  if (!cursors) {
    cursors = new Map<string, ConsumedCursor>();
    cursorsByStore.set(store, cursors);
  }
  return cursors;
}

/** The session's cursor, or `undefined` when none is known in this process. */
export function getConsumedCursor(
  store: Store,
  sessionId: string
): ConsumedCursor | undefined {
  return cursorsByStore.get(store)?.get(sessionId);
}

/**
 * Task 6: at `POST /cli/sessions`, hand back the previous process's cursor and
 * start the new process's one: not capable until it declares, its attach floor
 * the row the route returned, its runner key this attach's, and whether that
 * key is the session's recorded one (#7531).
 */
export function resetCursorAtAttach(
  store: Store,
  sessionId: string,
  floorMessageId: string | null,
  runnerKey: string | null,
  seqAtAttach = 0,
  recorded = false
): ConsumedCursor | undefined {
  const cursors = table(store);
  const previous = cursors.get(sessionId);
  cursors.set(sessionId, {
    capable: false,
    lastConsumedMessageId: null,
    attachFloor: { messageId: floorMessageId, seqAtAttach },
    runnerKey,
    ...(recorded ? { recorded } : {}),
  });
  return previous;
}

/**
 * What a report needs to BUILD a cursor no attach made (after a hub restart):
 * the reporting socket's own session and the session's recorded runner key.
 */
export type CursorAdoption = {
  socketSessionId: string | null | undefined;
  recordKey: () => string | null;
};

/**
 * Task 3: one `message-consumed` ack or keepalive value from a socket. Taken
 * only from a socket whose runner key equals the cursor's (R-b: a socket with
 * no key, as under identity `off`, is never taken) and only for an id that
 * belongs to the session. With no cursor yet, the report builds one only when
 * it comes from the session's own socket carrying the session's recorded
 * runner key (in `observe` the gate also passes a superseded runner, which must
 * not take the cursor). Never throws (#3631: a socket listener); writes memory
 * only.
 */
export function applyConsumedReport(
  store: Store,
  sessionId: string,
  socketRunnerKey: string | undefined,
  id: string | null,
  _source: "ack" | "keepalive",
  adopt?: CursorAdoption
): ConsumedReportOutcome {
  try {
    if (!socketRunnerKey) return "ignored-runner";
    const cursors = table(store);
    const known = cursors.get(sessionId);
    if (known && known.runnerKey !== socketRunnerKey) return "ignored-runner";
    if (
      !known &&
      (!adopt ||
        adopt.socketSessionId !== sessionId ||
        adopt.recordKey() !== socketRunnerKey)
    ) {
      return "ignored-runner";
    }
    if (id !== null && store.messages.seqOfMessage(sessionId, id) === null) {
      return "ignored-id";
    }
    const cursor: ConsumedCursor = known ?? {
      capable: false,
      lastConsumedMessageId: null,
      attachFloor: null,
      runnerKey: socketRunnerKey,
    };
    if (id !== null) {
      if (known && id !== known.lastConsumedMessageId)
        known.takenAt = Date.now();
      cursor.capable = true;
      cursor.lastConsumedMessageId = id;
    } else if (cursor.attachFloor !== null) {
      cursor.capable = true;
      cursor.lastConsumedMessageId = null;
    }
    cursors.set(sessionId, cursor);
    return "applied";
  } catch {
    return "ignored-error";
  }
}

/**
 * Task 6: an attach whose floor could not be read forgets the session's
 * cursor, so neither the old process's watermark nor its runner key outlives
 * it: the next respawn floors at MAX(seq), as before #4194.
 */
export function forgetConsumedCursor(store: Store, sessionId: string): void {
  cursorsByStore.get(store)?.delete(sessionId);
}

/** Fix round 2 (F-A): the count's warn line is written once per process. */
let pendingCountWarned = false;

/** Tests only: let the count's warn line be written again. */
export function resetPendingCountWarnForTests(): void {
  pendingCountWarned = false;
}

/** #7448: a count this slow or slower writes a line; it blocks the whole hub. */
export const SLOW_COUNT_WARN_MS = 1000;

/** The message is stored by now: a line that cannot be written must not turn
 *  the send's answer into an error (#7448). */
function warnLine(...parts: string[]): void {
  try {
    console.warn(...parts);
  } catch {
    // Nowhere left to say it.
  }
}

/**
 * Task 5: the `pendingDelivery` field of a send answer: the user messages
 * stored for the session and not yet consumed, the message just sent included
 * (a snapshot, L4). Empty (the key omitted, never 0) when the running process
 * has not declared the ack, or on any read failure. #7448: a count of
 * `SLOW_COUNT_WARN_MS` or more, failed or not, names itself in one line per
 * call: the session id and the milliseconds, never message text.
 */
export function pendingDeliveryField(
  store: Store | null | undefined,
  sessionId: string
): { pendingDelivery?: number } {
  if (!store) return {};
  const startedAt = performance.now();
  try {
    const floor = consumedFloorSeq(store, sessionId);
    if (floor === null) return {};
    return {
      pendingDelivery: store.messages.countPendingUserMessages(
        sessionId,
        floor
      ),
    };
  } catch (error) {
    // Fix round 2 (F-A): a count that cannot run must never break a send, but
    // it must not be silent either (a bare catch hid the missing role index on
    // older hubs). One line per process, the error's own text only: no message
    // content and no session id.
    if (!pendingCountWarned) {
      pendingCountWarned = true;
      warnLine(
        "[cli] #4194 could not count the pending backlog; the send answer omits pendingDelivery:",
        error instanceof Error ? error.message : String(error)
      );
    }
    return {};
  } finally {
    const ms = Math.round(performance.now() - startedAt);
    if (ms >= SLOW_COUNT_WARN_MS) {
      warnLine(
        `[cli] #7448 counting the waiting messages took ${ms} ms for session ${sessionId}`
      );
    }
  }
}

/**
 * Tasks 5 and 6: the seq the backlog counts from, or `null` when the process
 * is not capable or the seq cannot be read (the caller keeps today's answer).
 */
export function consumedFloorSeq(
  store: Store,
  sessionId: string
): number | null {
  try {
    const cursor = getConsumedCursor(store, sessionId);
    if (!cursor?.capable) return null;
    if (cursor.lastConsumedMessageId !== null) {
      return store.messages.seqOfMessage(
        sessionId,
        cursor.lastConsumedMessageId
      );
    }
    return attachPlaceSeq(store, sessionId, cursor);
  } catch {
    return null;
  }
}

/** The current seq of the row a process was attached at; `null`: not known. */
function attachPlaceSeq(
  store: Store,
  sessionId: string,
  cursor: ConsumedCursor
): number | null {
  if (cursor.attachFloor === null) return null;
  const { messageId } = cursor.attachFloor;
  return messageId === null
    ? 0
    : store.messages.seqOfMessage(sessionId, messageId);
}

/**
 * #7531 (R9): the place of a process that has not reported yet. It never said
 * what it took, so nothing counts as taken and its own attach place stands,
 * output in the chat or not (a session in local mode writes output and reports
 * nothing). `null` when it has reported (`consumedFloorSeq` answers then), when
 * it was not the session's recorded runner (R10: a `hapi` typed beside the
 * living process, which goes on taking messages), or when the place is not
 * known. Whether the process reports at all is the caller's question: a tmux or
 * pty process looks the same here.
 */
export function silentPlaceSeq(store: Store, sessionId: string): number | null {
  try {
    const cursor = getConsumedCursor(store, sessionId);
    if (!cursor || cursor.capable || !cursor.recorded) return null;
    return attachPlaceSeq(store, sessionId, cursor);
  } catch {
    return null;
  }
}
