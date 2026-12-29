// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import type { Store } from "../../store";
import type { SyncEngine } from "../../sync/syncEngine";
import { getCliConnectFloor } from "../../socket/handlers/cli/cliConnectFloors";
import { goesOnFrom } from "../../sync/cutTurnLine";
import { runnerKeyOf } from "../../sync/runnerIdentityRules";
import {
  consumedFloorSeq,
  forgetConsumedCursor,
  getConsumedCursor,
  resetCursorAtAttach,
  silentPlaceSeq,
} from "../../socket/handlers/cli/consumedCursors";

/**
 * #4682: how a session wrapper takes delivery of its user messages. The
 * contract is documented in docs/internal/architecture/sync.md, section
 * "Reconnect Message Backfill".
 */

/** Query of `GET /cli/sessions/:id/messages`, the wrapper's backfill read. */
export const getMessagesQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  // #4682 (R15): sent by a wrapper that keeps its own delivery floor, so the
  // server serves `afterSeq` exactly instead of applying the first-connect
  // floor below.
  exactCursor: z.coerce.number().int().min(0).max(1).optional(),
});

/** What the attach knows about the new process and the one before it. */
type AttachFacts = {
  runnerKey: string | null;
  /** #7531: this process is the session's recorded runner (#6647). */
  recorded?: boolean;
  /** #7531: the process before it ran the SDK launcher, which reports. */
  afterSdk?: boolean;
};

/**
 * The `POST /cli/sessions` body: the session plus the wrapper's delivery
 * floor. Every web or server send stored after this call gets a higher seq
 * (they append at `MAX(seq)+1`). Only a late CLI write (#952) is inserted
 * mid-stream: it can land at or below the floor, which is harmless because it
 * is wrapper-authored, or push a pre-attach row above it (residual KR1).
 * `getMaxSeq` is one index seek, read as its own statement and never inside a
 * transaction with `getOrCreateSession` (the deferred read-then-write #3631
 * pattern).
 */
export function sessionCreateResponse<S extends { id: string }>(
  engine: Pick<SyncEngine, "getMaxSeq">,
  session: S,
  attach?: AttachFacts & { store?: Store }
): { session: S; deliveryFloorSeq: number } {
  const maxSeq = engine.getMaxSeq(session.id);
  if (!attach?.store) return { session, deliveryFloorSeq: maxSeq };
  return {
    session,
    deliveryFloorSeq: attachFloorSeq(attach.store, session.id, maxSeq, attach),
  };
}

/**
 * #4682 and #4194 (Task 6): the `POST /cli/sessions` answer for one attach;
 * with a store, the floor sits at the previous process's consumed cursor when
 * it declared the ack. Kept here so `cli.ts` stays under its length limit.
 * The stored launcher kind is still the previous process's: a new one writes
 * its own after the attach (cli/src/claude/runClaude.ts).
 */
export function attachAnswer<S extends AttachedSession>(
  engine: AttachEngine,
  session: S,
  store: Store | undefined,
  parsed: { data: { runner?: { id: string } } }
): { session: S; deliveryFloorSeq: number } {
  const runner = parsed.data.runner;
  const runnerKey = runner ? runnerKeyOf(runner.id) : null;
  return sessionCreateResponse(engine, session, {
    store,
    runnerKey,
    recorded: isRecordedRunner(engine, session, store, runnerKey),
    afterSdk: session.metadata?.launcherKind === "sdk",
  });
}

type AttachEngine = Pick<SyncEngine, "getMaxSeq"> &
  Partial<Pick<SyncEngine, "getRunnerIdentity">>;

type AttachedSession = {
  id: string;
  namespace?: string;
  metadata?: { launcherKind?: string } | null;
};

/**
 * #7531: whether this attach's process is the session's recorded runner. The
 * identity registry is asked first, because a record that could not be written
 * stands only there. What cannot be read counts as not recorded, and the floor
 * is then as before.
 */
function isRecordedRunner(
  engine: AttachEngine,
  session: AttachedSession,
  store: Store | undefined,
  runnerKey: string | null
): boolean {
  const { id, namespace } = session;
  if (!store || runnerKey === null || namespace === undefined) return false;
  try {
    const record =
      engine.getRunnerIdentity?.()?.recordOf(id, namespace) ??
      store.sessions.getRunnerRecord(id, namespace);
    return record?.runnerKey === runnerKey;
  } catch {
    return false;
  }
}

/**
 * #4194 (Task 6): the floor of a new process. When the previous process had
 * declared the consumed ack, the floor is lowered to its consumed cursor, so
 * the first-connect backfill hands the new process every message the old one
 * never took, once each in seq order; otherwise it is MAX(seq) exactly as
 * before (an old CLI, a tmux or pty process, an unknown session). The cursor
 * is read BEFORE it is reset for the new process, which starts not capable,
 * its floor row and runner key recorded. Any failure keeps MAX(seq) and
 * records nothing (the Fallback Preservation Rule).
 *
 * #7531 (R9): when the previous process ran the SDK launcher and ended before
 * its first report, its own place is handed on unchanged, as often as that
 * happens, so what waited is not lost with it. Both processes must be the
 * session's recorded runner (R10). What this can hand out twice: the message a
 * process took whose report never arrived, and everything since the attach of a
 * wrapper older than v1.8.0, which takes messages and never reports (L11).
 */
function attachFloorSeq(
  store: Store,
  sessionId: string,
  maxSeq: number,
  { runnerKey, recorded = false, afterSdk = false }: AttachFacts
): number {
  try {
    const previous = getConsumedCursor(store, sessionId);
    const kept = recorded && afterSdk ? silentPlaceSeq(store, sessionId) : null;
    const place = consumedFloorSeq(store, sessionId) ?? kept;
    const goOn = goesOnFrom(store, sessionId); // #7735
    const floor = Math.min(maxSeq, place ?? maxSeq, goOn);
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

/**
 * #4194 fix round 1 (F2): per session, the attach floor row the hub knows a
 * process took, recorded only when the process before the new one declared.
 * Only then does the #952 drift rule skip that row; after a process that did
 * not declare (tmux, pty, an old CLI) the first read is served exactly as
 * before #4194, a second delivery included.
 */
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

/**
 * The seq a backfill read starts after. A wrapper that started before #4682
 * has no cursor until it receives a live message, and after a server restart
 * it asks for `afterSeq=0`, which would replay the session's whole user
 * history as new input. Such a request (no `exactCursor=1`; a current wrapper
 * that got no floor from an older server omits it too) is served from the
 * floor recorded at the session's first `/cli` connection or re-attach in this
 * server process. A non-zero cursor is always served as asked, so a
 * reconnecting wrapper still receives what it missed.
 */
export function backfillAfterSeq(
  store: Store | undefined,
  sessionId: string,
  query: z.infer<typeof getMessagesQuerySchema>
): number {
  // #4194 (Task 6, #952 drift): a read that starts at the floor this attach
  // answered is served from that row's CURRENT seq, so a late CLI insert
  // between the attach and the read cannot re-serve the floor's row; only when
  // an ack named that row (fix round 1, F2: a session that never reports reads
  // as before).
  if (store && query.exactCursor === 1) {
    const drifted = currentAttachFloorSeq(store, sessionId, query.afterSeq);
    if (drifted !== null) return drifted;
  }
  if (query.afterSeq !== 0 || query.exactCursor === 1 || !store) {
    return query.afterSeq;
  }
  return getCliConnectFloor(store, sessionId) ?? 0;
}

/** #4194: the attach floor row's current seq, when `afterSeq` is that floor. */
function currentAttachFloorSeq(
  store: Store,
  sessionId: string,
  afterSeq: number
): number | null {
  try {
    const floor = getConsumedCursor(store, sessionId)?.attachFloor;
    if (!floor?.messageId || floor.seqAtAttach !== afterSeq) return null;
    if (takenFloorsByStore.get(store)?.get(sessionId) !== floor.messageId) {
      return null;
    }
    const current = store.messages.seqOfMessage(sessionId, floor.messageId);
    return current !== null && current > afterSeq ? current : null;
  } catch {
    return null;
  }
}
