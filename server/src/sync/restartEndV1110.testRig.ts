// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7735: how v1.11.0 ended a session for a new sign-in, and where it let the
 * next program begin. `restartAsV1110.test.ts` runs it beside ours.
 *
 * Copied from the tag, commit 3aac24a4cced0fbb52feadc10323203378f3940e, because
 * GitHub's runner has no tags. Never changed with our code: it is the measure.
 * - `server/src/socket/handlers/cli/consumedCursors.ts`: the cursors;
 * - `server/src/web/routes/cliMessageDelivery.ts`: the place at an attach;
 * - `server/src/sync/gracefulTurnInterrupt.ts`: the stop before the kill;
 * - `server/src/sync/accountRestart.ts`: from the stop to the kill, `endOfV1110`.
 */
import type { Store } from "../store";
import type { RpcGateway } from "./rpcGateway";
import type { TurnLifecycle } from "./turnLifecycle";

type ConsumedCursor = {
  capable: boolean;
  lastConsumedMessageId: string | null;
  attachFloor: { messageId: string | null; seqAtAttach: number } | null;
  runnerKey: string | null;
  recorded?: true;
};

type ConsumedReportOutcome =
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

function getConsumedCursor(
  store: Store,
  sessionId: string
): ConsumedCursor | undefined {
  return cursorsByStore.get(store)?.get(sessionId);
}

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

type CursorAdoption = {
  socketSessionId: string | null | undefined;
  recordKey: () => string | null;
};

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

export function forgetConsumedCursor(store: Store, sessionId: string): void {
  cursorsByStore.get(store)?.delete(sessionId);
}

function consumedFloorSeq(store: Store, sessionId: string): number | null {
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

function silentPlaceSeq(store: Store, sessionId: string): number | null {
  try {
    const cursor = getConsumedCursor(store, sessionId);
    if (!cursor || cursor.capable || !cursor.recorded) return null;
    return attachPlaceSeq(store, sessionId, cursor);
  } catch {
    return null;
  }
}

type AttachFacts = {
  runnerKey: string | null;
  /** #7531: this process is the session's recorded runner (#6647). */
  recorded?: boolean;
  /** #7531: the process before it ran the SDK launcher, which reports. */
  afterSdk?: boolean;
};

export function attachFloorSeq(
  store: Store,
  sessionId: string,
  maxSeq: number,
  { runnerKey, recorded = false, afterSdk = false }: AttachFacts
): number {
  try {
    const previous = getConsumedCursor(store, sessionId);
    const kept = recorded && afterSdk ? silentPlaceSeq(store, sessionId) : null;
    const place = consumedFloorSeq(store, sessionId) ?? kept;
    const floor = place === null ? maxSeq : Math.min(maxSeq, place);
    let floorMessageId: string | null = null;
    if (floor > 0) {
      const row = store.messages.getMessagesAfter(sessionId, floor - 1, 1)[0];
      if (!row || row.seq !== floor) {
        forgetAttach(store, sessionId);
        return maxSeq;
      }
      floorMessageId = row.id;
    }
    // Fix round 1 (F2): the floor row counts as taken only when the previous
    // process declared and an ack named that row: its own watermark, or the
    // row its attach recorded as taken. A kept place (#7531) keeps that too.
    const taken =
      floorMessageId !== null &&
      (previous?.capable === true || kept !== null) &&
      (previous?.lastConsumedMessageId === floorMessageId ||
        takenFloorIds(store).get(sessionId) === floorMessageId);
    resetCursorAtAttach(
      store,
      sessionId,
      floorMessageId,
      runnerKey,
      floor,
      recorded
    );
    if (taken) takenFloorIds(store).set(sessionId, floorMessageId as string);
    else takenFloorIds(store).delete(sessionId);
    return floor;
  } catch {
    forgetAttach(store, sessionId);
    return maxSeq;
  }
}

const takenFloorsByStore = new WeakMap<Store, Map<string, string>>();

function takenFloorIds(store: Store): Map<string, string> {
  let taken = takenFloorsByStore.get(store);
  if (!taken) {
    taken = new Map<string, string>();
    takenFloorsByStore.set(store, taken);
  }
  return taken;
}

function forgetAttach(store: Store, sessionId: string): void {
  forgetConsumedCursor(store, sessionId);
  takenFloorsByStore.get(store)?.delete(sessionId);
}

export interface EndDeps {
  getTurnLifecycle: () => TurnLifecycle | null;
  rpcGateway: Pick<RpcGateway, "abortSession">;
  archiveSession: (id: string, opts: { isRespawn: true }) => Promise<unknown>;
}

async function gracefulTurnInterruptBeforeKill(
  sessionId: string,
  deps: EndDeps,
  origin: "token-refresh"
): Promise<void> {
  const HARD_DEADLINE_MS = 1500;
  try {
    const turnLifecycle = deps.getTurnLifecycle();
    if (!turnLifecycle?.hasOpenTurnForSession(sessionId)) return;
    // Race the abort RPC against a short deadline. abortSession → the launcher's
    // "abort" handler interrupts the turn AND calls turnReporter.finalize.
    await Promise.race([
      deps.rpcGateway.abortSession(sessionId, origin).catch(() => undefined),
      new Promise<void>(resolve => setTimeout(resolve, HARD_DEADLINE_MS)),
    ]);
  } catch {
    // Its warning line is left out here.
  }
}

/**
 * `runTokenRefresh` from the stop on. Its two checks in between (the hold, and
 * whether the session left) are always met here.
 */
export async function endOfV1110(
  sessionId: string,
  deps: EndDeps
): Promise<void> {
  await gracefulTurnInterruptBeforeKill(sessionId, deps, "token-refresh");
  await deps.archiveSession(sessionId, { isRespawn: true });
  deps.getTurnLifecycle()?.orphanTrackedTurnsForSession(sessionId);
}
