// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Issue #7735 (R7): one line to a session whose turn a restart for a new sign-in
 * did cut, so that it goes on instead of standing still.
 *
 * The last look before the end finds the session at rest, but a turn can begin
 * in the moment between that look and the end. So the look leaves a key on the
 * session's record: the newest turn of the hub's ledger, the process number and
 * the time. At the first sign of life of ANOTHER process the ledger says whether
 * a newer turn was cut, and the line goes out once, or the key goes.
 *
 * The key lives in the session's metadata, as the hub's archive mark does
 * (`archiveHold.ts`): the attach, both programs and a restart of the hub leave it
 * alone, and an older hub does not read it.
 */

import { randomUUID } from "node:crypto";
import { CONTEXT_RESET_MARKER } from "@hapi/protocol";
import type { Metadata, Session } from "@hapi/protocol/types";
import type { Server } from "socket.io";
import type { ErrorLogger } from "../logging/errorLogger";
import {
  consumedFloorSeq,
  getConsumedCursor,
} from "../socket/handlers/cli/consumedCursors";
import { isSqliteBusy } from "../socket/handlers/cli/messageWriteRetryQueue";
import type { Store } from "../store";
import { lastAgentRowAt, lastPendingUserMessageAt } from "../store/messages";
import { type MessageService, RecordVetoError } from "./messageService";
import { terminalHeld } from "./restartLook";
import type { SessionCache } from "./sessionCache";
import type { TurnLifecycle } from "./turnLifecycle";

export const SIGN_IN_CUT_KEY = "signInCut";

/** After this long nobody is helped by the line, and nothing waits for it. */
const KEY_LIVES_MS = 60 * 60_000;

/** Most prompt hooks are done by then: a turn that began before it failed. */
const TURN_BEGINS_MS = 60_000;

/**
 * A command that is no turn (`/compact`) can keep a message waiting for longer,
 * and a slow prompt hook can keep Claude silent for longer.
 */
const BEHIND_A_COMMAND_MS = 10 * 60_000;

/**
 * It opens with the one mark of Hapimatic's own that the approval hooks of
 * rp1-home know (`prompt_source.py`), so none of them reads it as a word of the
 * operator.
 */
export const SIGN_IN_CUT_LINE = `${CONTEXT_RESET_MARKER} Hapimatic wrote this line, no person did. No stage was reset: a restart for a new sign-in interrupted your last turn. Look at what is already done, then go on where you were. If you cannot see the message you were working on, say so, so that it can be sent again.`;

interface SignInCut {
  /** The newest turn in the ledger when the end went out. */
  turn: number;
  /** The process that was ended. */
  hostPid?: number;
  at: number;
  /** tmux, pty: the end of the chat when the old wrapper had ended. */
  place?: number;
  /** The turn that the line is about: it was sent, and nobody has read it yet. */
  sent?: number;
}

function readKey(metadata: Metadata | null | undefined): SignInCut | null {
  const key = (metadata as Record<string, unknown> | null | undefined)?.[
    SIGN_IN_CUT_KEY
  ] as SignInCut | undefined;
  return typeof key?.turn === "number" && typeof key.at === "number"
    ? key
    : null;
}

export interface CutTurnLineDeps {
  io: Pick<Server, "of">;
  store: Store;
  sessionCache: Pick<
    SessionCache,
    "getSession" | "setSignInRestartWait" | "updateSessionMetadataFields"
  >;
  messageService: Pick<MessageService, "sendMessage">;
  getTurnLifecycle: () => TurnLifecycle | null;
  isContextResetPending: (sessionId: string) => boolean;
  /** #7998: nobody holds the database now; asked without a wait. */
  databaseIsFree: () => boolean;
  /** When the session's newest program attached, by the hub's clock; 0: unknown. */
  attachedAt: (session: Session) => number;
  errorLogger?: Pick<ErrorLogger, "warn"> | null;
}

/**
 * tmux, pty: the place where the next program begins, while a restart for a new
 * sign-in is under way (its key stands). A pane says nothing of what it takes, and
 * in tmux Claude goes on after its wrapper. So what came before the wrapper's end
 * is the old Claude's, seen or not, and what came after it no Claude has seen.
 * Infinity: the attach goes on as without a restart. So it does in the default
 * launcher: the program's own report is the place, lowered by the stop before the
 * kill.
 */
export function goesOnFrom(store: Store, id: string): number {
  const metadata = store.sessions.getSession(id)?.metadata as Metadata | null;
  const key = readKey(metadata);
  if (!key || key.sent !== undefined) return Infinity;
  if (Date.now() - key.at > KEY_LIVES_MS) return Infinity;
  return isPane(metadata) ? (key.place ?? Infinity) : Infinity;
}

/**
 * #8037: a restart is ending this program. The last look has left its key, the
 * process is still the one that the key names, and the look is less than two
 * minutes old: after that its restart never happened (`onAlive`).
 */
export function restartIsEnding(session: Session, now: number): boolean {
  const key = readKey(session.metadata);
  if (!key || key.sent !== undefined) return false;
  const same = key.hostPid === session.metadata?.hostPid;
  return same && now - key.at < 2 * TURN_BEGINS_MS;
}

const isPane = (metadata: Metadata | null | undefined): boolean =>
  ["tmux", "pty"].includes(metadata?.launcherKind ?? "");

export class CutTurnLine {
  /** Sends under way: with message hooks on, a send waits before it is stored. */
  private readonly sending = new Set<string>();
  /** By session, the runner key that was the recorded one at the last look. */
  private readonly runners = new Map<string, string | null>();
  /** By session, when it was last stopped with a key: the write can be refused. */
  private readonly stops = new Map<string, number>();

  constructor(private readonly deps: CutTurnLineDeps) {}

  /**
   * Is the session's newest turn open? An older entry can stand open beside it
   * for good (a rate limit or a lost Stop gave it no end, and only the next
   * restart closes it), and would make a session at rest wait for ever. The rows
   * are written a moment after the ledger's own memory, or never when the
   * database is busy for long: so an open turn that the memory knows counts when
   * it is not older than the newest row.
   *
   * The default launcher says that it works only after its slowest prompt hook,
   * and a turn that failed leaves its entry open there. So an entry counts for a
   * minute, and so does a message that was taken when no turn has begun since
   * (a program that has not said what it takes: any message). An entry counts for
   * ten minutes while nothing but the user's rows has come into the chat since it
   * began: a turn that failed has left its error there, so this one's prompt hook
   * still runs.
   *
   * A pane (tmux, pty) says nothing of what it takes, and what is typed while a
   * turn runs begins its own a moment after that one's end. So a pane is at rest
   * when for a minute no turn has ended and no message has come; for ten minutes,
   * when no turn has begun since the newest message, because a command that is no
   * turn can stand before it. A rate limit ends a turn too; its entry stays open
   * when the program is from before #4684. Since then the hook `StopFailure` closes
   * a turn that dies on an API error, that one included.
   */
  newestTurnIsOpen(sessionId: string): boolean {
    const { store, sessionCache, getTurnLifecycle } = this.deps;
    const newest = store.turns.getLatestTurnForSession(sessionId);
    const known = getTurnLifecycle()?.getOpenTurnSeq(sessionId) ?? 0;
    const open = known > 0 && known >= (newest?.seq ?? 0);
    const session = sessionCache.getSession(sessionId);
    const launcher = session?.metadata?.launcherKind;
    const came = (): number =>
      lastPendingUserMessageAt(store.getRawDb(), sessionId);
    if (launcher === "tmux" || launcher === "pty") {
      const limited = session?.rateLimited?.since ?? 0;
      const message = came();
      const last = Math.max(newest?.endedAtMs ?? 0, limited, message);
      const begun = (newest?.startedAtMs ?? 0) >= message;
      const quiet = begun ? TURN_BEGINS_MS : BEHIND_A_COMMAND_MS;
      return (open && !limited) || Date.now() - last < quiet;
    }
    // The row of an open turn can come late, or never: the ledger knows its begin.
    const began =
      (open && getTurnLifecycle()?.getOpenTurnStartedAtMs(sessionId)) ||
      (newest?.startedAtMs ?? 0);
    const floor = consumedFloorSeq(store, sessionId);
    const taken =
      floor === null
        ? came()
        : (getConsumedCursor(store, sessionId)?.takenAt ?? 0);
    // Taken since the newest turn began (a background task's own): it waits for
    // that turn's end first.
    const waits = Math.max(taken, newest?.endedAtMs ?? 0);
    const last = taken > began ? waits : open ? began : 0;
    const silent =
      open &&
      floor !== null &&
      lastAgentRowAt(store.getRawDb(), sessionId) <= began;
    return Date.now() - last < (silent ? BEHIND_A_COMMAND_MS : TURN_BEGINS_MS);
  }

  /**
   * Default launcher: is the program asked to stop before the kill? When v1.11.0
   * did, with any turn open in the ledger's memory. It then takes nothing more
   * (`preRestartLatch.ts`), gives back what Claude has not begun, and lowers its
   * report below that. A pane has nothing to give back.
   */
  asksFirst(sessionId: string): boolean {
    const metadata = this.deps.sessionCache.getSession(sessionId)?.metadata;
    const ledger = this.deps.getTurnLifecycle();
    return !isPane(metadata) && !!ledger?.hasOpenTurnForSession(sessionId);
  }

  /**
   * The last look lets the end go out. Written right behind it, without a wait. The
   * page's word goes with it: the restart runs from here on.
   */
  mark(sessionId: string): void {
    this.deps.sessionCache.setSignInRestartWait(sessionId, null);
    const session = this.deps.sessionCache.getSession(sessionId);
    const { sessions, turns } = this.deps.store;
    const runner = sessions.getRunnerRecord(
      sessionId,
      session?.namespace ?? ""
    );
    this.runners.set(sessionId, runner?.runnerKey ?? null);
    this.write(sessionId, {
      turn: turns.getMaxSeq(sessionId),
      hostPid: session?.metadata?.hostPid,
      at: Date.now(),
    });
  }

  /**
   * A pane's old wrapper has answered the end: what comes now is the next one's. Its
   * connection stays open for a while, so its sockets change rooms and are sent
   * nothing more; a newer program that has connected meanwhile goes on hearing. They
   * join before they leave: the runner registry, which reads both rooms, finds one
   * that hangs at every moment, and cuts it.
   */
  ended(sessionId: string): void {
    const metadata = this.deps.sessionCache.getSession(sessionId)?.metadata;
    const key = readKey(metadata);
    const place = this.deps.store.messages.getMaxSeq(sessionId);
    if (!key || !isPane(metadata)) return;
    this.write(sessionId, { ...key, place }); // it is told of that, too
    const runner = this.runners.get(sessionId);
    const { adapter, sockets } = this.deps.io.of("/cli");
    for (const id of [...(adapter.rooms.get(`session:${sessionId}`) ?? [])]) {
      const socket = sockets.get(id);
      if (!socket || (runner && socket.data.runnerKey !== runner)) continue;
      void socket.join(`ended:${sessionId}`);
      void socket.leave(`session:${sessionId}`);
    }
  }

  /** #8037: the restart ended nothing, and the old program lives on. */
  givenUp(sessionId: string): void {
    const session = this.deps.sessionCache.getSession(sessionId);
    if (session?.active && restartIsEnding(session, Date.now())) {
      this.write(sessionId, null);
    }
  }

  /** The line was sent, and no turn has begun since: nobody has read it yet. */
  waitsToBeRead(sessionId: string): boolean {
    const session = this.deps.sessionCache.getSession(sessionId);
    const key = readKey(session?.metadata);
    return (
      key?.sent !== undefined &&
      !this.stopped(sessionId, key) &&
      Date.now() - key.at <= KEY_LIVES_MS &&
      this.deps.store.turns.getMaxSeq(sessionId) <= key.sent
    );
  }

  /**
   * The operator pressed Stop, or the session was archived: it is to stand still,
   * also when the write is refused (#7998: the look then takes the key away).
   */
  onStop(sessionId: string): void {
    const session = this.deps.sessionCache.getSession(sessionId);
    if (!readKey(session?.metadata)) return;
    this.stops.set(sessionId, Date.now());
    this.write(sessionId, null);
  }

  private stopped(sessionId: string, key: SignInCut): boolean {
    return (this.stops.get(sessionId) ?? 0) >= key.at;
  }

  /**
   * At every sign of life; without a key it reads one field and is done. #7998:
   * while the database is held, the next sign of life looks. The ledger's rows are
   * late then, so a key that went now could take the line with it.
   */
  onAlive(sessionId: string): void {
    const session = this.deps.sessionCache.getSession(sessionId);
    const key = readKey(session?.metadata);
    if (!session || !key || this.sending.has(sessionId)) return;
    if (this.deps.databaseIsFree()) this.noWait(() => this.look(session, key));
  }

  /** What a sign of life writes: refused at once when the lock is taken meanwhile. */
  private noWait(write: () => void): void {
    this.deps.store.turns.withBusyTimeout(0, write);
  }

  private look(session: Session, key: SignInCut): void {
    const sessionId = session.id;
    if (Date.now() - key.at > KEY_LIVES_MS) {
      this.write(sessionId, null);
      return;
    }
    if (key.sent !== undefined) {
      if (!this.waitsToBeRead(sessionId)) this.write(sessionId, null);
      return;
    }
    const attachedAt = this.deps.attachedAt(session);
    const since = attachedAt >= key.at ? attachedAt : Infinity;
    // The old program's last words decide nothing. When it still speaks after two
    // minutes, its restart never happened, and it hears again what is sent. Has
    // another one attached, that one speaks: only its number is late (#7998).
    const late = Date.now() - key.at > 2 * TURN_BEGINS_MS;
    const sameNumber = session.metadata?.hostPid === key.hostPid;
    if (sameNumber && !(late && since < Infinity)) {
      if (late) {
        const old = this.deps.io.of("/cli").in(`ended:${sessionId}`);
        old.socketsJoin(`session:${sessionId}`);
        old.socketsLeave(`ended:${sessionId}`);
        this.write(sessionId, null);
      }
      return;
    }

    const last = this.deps.store.turns.getLatestTurnForSession(sessionId);
    // A turn that the old program reported only after it had answered the end is
    // still open, and would hold every later restart. What began after the new
    // program's attach is its own (#7998: the look can come late): it stays open,
    // and the session has something newer to go on with.
    const ledger = this.deps.getTurnLifecycle();
    ledger?.orphanTrackedTurnsForSession(sessionId, since);
    const own =
      ledger?.hasOpenTurnForSession(sessionId) ||
      (last?.startedAtMs ?? 0) > since;
    // An older entry can stand open for good (a turn that failed in the default
    // launcher), so only a newer one counts. Any other end was its own.
    const seq = last?.seq ?? 0;
    // The stop before the kill closes a turn as interrupted, as he does.
    const wasCut =
      seq > key.turn &&
      (last?.status === "open" ||
        last?.status === "orphaned" ||
        ledger?.stoppedForSignIn.get(sessionId) === seq);
    // Typed into a pane after the last look, and no turn has been seen since.
    const db = this.deps.store.getRawDb();
    const came = lastPendingUserMessageAt(db, sessionId);
    const unseen =
      key.place !== undefined &&
      !session.metadata?.safeMode && // no hooks: no turn is ever seen
      // What came after that place, the new program was handed.
      this.deps.store.messages.countPendingUserMessages(
        sessionId,
        key.place
      ) === 0 &&
      came >= key.at &&
      came > (last?.startedAtMs ?? 0);
    if (own || (!wasCut && !unseen)) {
      this.write(sessionId, null);
      return;
    }
    const localId = `sign-in-cut-${seq}`;
    // The hub ended between the row and its note on the key: it is stored, and
    // the program was handed it or finds it at its attach. Asked first, because
    // the line itself would count as a message that waits.
    if (this.deps.store.messages.hasLocalId(sessionId, localId)) {
      this.write(sessionId, { ...key, sent: seq });
    } else if (this.goesOnAnyway(sessionId)) {
      this.write(sessionId, null);
    } else {
      this.send(sessionId, { ...key, sent: seq }, localId);
    }
  }

  /** Somebody drives the session, or it has something newer to go on with. */
  private goesOnAnyway(sessionId: string): boolean {
    const { store, sessionCache, isContextResetPending } = this.deps;
    const session = sessionCache.getSession(sessionId);
    const key = readKey(session?.metadata);
    if (!session || !key || this.stopped(sessionId, key)) return true;
    if (terminalHeld(session) || isContextResetPending(sessionId)) return true;
    if (store.queuedMessages.list(sessionId, session.namespace).length > 0) {
      return true;
    }
    // What stands above the place where the new program began is what it will be
    // handed. After a restart of the hub that place is not known: nothing counts.
    const place = getConsumedCursor(store, sessionId)?.attachFloor;
    if (!place) return false;
    const seq =
      place.messageId === null
        ? 0
        : store.messages.seqOfMessage(sessionId, place.messageId);
    return (
      seq !== null &&
      store.messages.countPendingUserMessages(sessionId, seq) > 0
    );
  }

  /** `sentKey`: the key as it stands once the line is stored. */
  private send(sessionId: string, sentKey: SignInCut, localId: string): void {
    this.sending.add(sessionId);
    this.deps.messageService
      .sendMessage(sessionId, {
        text: SIGN_IN_CUT_LINE,
        sentFrom: "system-notice",
        localId,
        // Asked again in the write's own transaction.
        record: () => !this.goesOnAnyway(sessionId),
      })
      .then(
        sent => {
          const key = sent.delivered ? sentKey : null;
          this.noWait(() => this.write(sessionId, key));
        },
        (error: unknown) => {
          // The key stands, and the next look sends it. No line in the log: its
          // row would wait for the lock.
          if (isSqliteBusy(error)) return;
          this.noWait(() => this.write(sessionId, null));
          if (error instanceof RecordVetoError) return;
          this.deps.errorLogger?.warn(
            `the line about a turn that a restart for a new sign-in cut was not sent to session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
            { category: "sync", sessionId }
          );
        }
      )
      .finally(() => this.sending.delete(sessionId));
  }

  /**
   * Writes or, with null, takes the key away, without a wait. That raises the
   * version of the record, so the program is told of it at once: else its closing
   * write meets a newer one and is tried again, and it ends later than in v1.11.0.
   */
  private write(sessionId: string, key: SignInCut | null): void {
    const record = () => this.deps.sessionCache.getSession(sessionId);
    const before = record()?.metadataVersion;
    void this.deps.sessionCache
      .updateSessionMetadataFields(sessionId, current => {
        const { [SIGN_IN_CUT_KEY]: _old, ...rest } = current as Metadata &
          Record<string, unknown>;
        return (key ? { ...rest, [SIGN_IN_CUT_KEY]: key } : rest) as Metadata;
      })
      .then(stored => {
        // A key that is to go, or whose line was sent, is written again at the next
        // sign of life. That a restart begins, and where its end stood, is not.
        if (stored || !key || key.sent !== undefined) return;
        this.deps.errorLogger?.warn(
          `the note about a restart for a new sign-in could not be written for session ${sessionId}: a turn that it cuts gets no line`,
          // A row is a store write: it would wait for the same lock.
          { category: "sync", sessionId, persist: false }
        );
      })
      .catch((error: unknown) => {
        this.deps.errorLogger?.warn(
          `the note about a cut turn could not be written for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
          { category: "sync", sessionId }
        );
      });
    const after = record();
    if (!after || after.metadataVersion === before) return;
    this.deps.io
      .of("/cli")
      .to(`session:${sessionId}`)
      .emit("update", {
        id: randomUUID(),
        seq: Date.now(),
        createdAt: Date.now(),
        body: {
          t: "update-session",
          sid: sessionId,
          metadata: { version: after.metadataVersion, value: after.metadata },
          agentState: null,
        },
      });
  }
}
