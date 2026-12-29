// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { classify } from "../../../billable/intervalWriteService";
import type { ErrorLogger } from "../../../logging/errorLogger";
import { extractMessageEventType } from "../../../notifications/eventParsing";
import {
  HELD_BACK,
  type DeferredMessageWrite,
  sqliteErrorContext,
} from "./messageWriteRetryQueue";

/** What a page is told while messages of its session wait. */
export type MessagesNotSaved = { since: number; diskFull: boolean };

/** The engine's part: the field that a page reads, and a lasting chat line. */
export type HeldMessagesEngine = {
  setMessagesNotSaved(sid: string, value: MessagesNotSaved | null): boolean;
  persistNoticeOnce(sid: string, localId: string, message: string): void;
};

export type HeldMessagesOptions = {
  maxMessages?: number;
  maxBytes?: number;
  getNow?: () => number;
  /** Counts the waits; a wall clock can jump. */
  getElapsed?: () => number;
};

export const ROUND_MS = 5_000;
/** Each try against a lock can hold the whole hub for five seconds. */
export const LOCK_WAIT_MS = 30_000;
export const SHOW_AFTER_MS = 30_000;
export const LINE_EVERY_MS = 3_600_000;
const FLUSH_BUDGET_MS = 10_000;
export const LOST_LINE =
  "Some of what was written before this line could not be saved.";

/** `since` is wall time, for the text; `refusedAt` is the hub's running time. */
type Missing = { since: number; refusedAt: number };
type Queued = DeferredMessageWrite & { enqueuedAt: number };
type Held = Missing & { op: DeferredMessageWrite; bytes: number };
type Trouble = {
  waiting: Held[];
  /** Lost, and no lasting line tells it yet; `line` is that line's own id. */
  lost: (Missing & { line: string }) | null;
  /** When the last lasting line was written. */
  lineAt: number | null;
  /** Whether the newest failed try met a full disk. */
  diskFull: boolean;
  shown: boolean;
  landed: number;
  lostCount: number;
};

/** The sign that a turn ended: it holds no words, so it never counts as missing. */
const isReady = (message: DeferredMessageWrite): boolean =>
  extractMessageEventType({ type: "message-received", message } as never) ===
  "ready";

const isFull = (error: unknown): boolean =>
  (Object(error) as { code?: unknown }).code === "SQLITE_FULL";

/**
 * Where a session's message waits when the database takes nothing (#8019): the
 * disk is full or takes no writing, or a lock outlasted the retry queue. It
 * stays in the hub's memory and is stored and shown when that is possible; the
 * session sent it once and has no copy that it would send again. After 30
 * seconds the open chat says that something is missing, and what was really
 * lost leaves one lasting line in it.
 *
 * Each new message still has its own try first, so nothing that can be stored
 * waits behind one that cannot. A late one finds its place by `generatedAt`
 * (#952). One write for each turn of the event loop, one session after the
 * other: no session holds up another, and none the hub.
 *
 * What waits is gone when the hub ends.
 */
export class HeldMessages {
  private readonly troubles = new Map<string, Trouble>();
  private count = 0;
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The sessions still to serve in the round that is going. */
  private turn: string[] | null = null;
  private triesAt = 0;
  private toldAt = 0;
  private flushing = false;
  private stopped = false;
  /** What the retry queue still tries is missing in its chat as well. */
  private queued: () => Iterable<Queued> = () => [];
  private readonly maxMessages: number;
  private readonly maxBytes: number;
  private readonly getNow: () => number;
  private readonly getElapsed: () => number;

  constructor(
    private readonly errorLogger: ErrorLogger | null,
    /** Asked at each use: the room is built before the engine. */
    private readonly engine: () => HeldMessagesEngine | null,
    options: HeldMessagesOptions = {}
  ) {
    this.maxMessages = options.maxMessages ?? 10_000;
    this.maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    this.getNow = options.getNow ?? Date.now;
    this.getElapsed = options.getElapsed ?? (() => performance.now());
  }

  /** The queue calls it once; its messages stay with it and keep their tries. */
  lookAt(queued: () => Iterable<Queued>): void {
    this.queued = () => [...queued()].filter(op => !isReady(op));
  }

  /** Something came into the queue: the page is told of it in time. */
  watch(): void {
    if (!this.stopped) this.timer ??= setTimeout(this.tick, ROUND_MS);
  }

  /**
   * A message that the store refused. True: it waits here. False: it is lost,
   * and the caller writes its line in the log. Never throws, writes nothing.
   * `waitedMs` is how long ago the store first refused it.
   */
  take(op: DeferredMessageWrite, error: unknown, waitedMs = 0): boolean {
    if (this.stopped) return false;
    // Hours later it would send a push and end the wait of another turn.
    if (isReady(op)) return false;

    const since = Math.min(
      op.generatedAt ?? Infinity,
      this.getNow() - waitedMs
    );
    const refusedAt = this.getElapsed() - waitedMs;
    const trouble = this.troubleOf(op.sid);
    const bytes = JSON.stringify(op.content ?? null).length;
    const waits = classify(error) !== "own" && bytes <= this.maxBytes;
    if (waits) {
      if (trouble.waiting.length === 0)
        this.log(
          "warn",
          op.sid,
          "messages wait in memory: the database takes none",
          sqliteErrorContext(error)
        );
      trouble.waiting.push({ op, since, refusedAt, bytes });
      trouble.diskFull = isFull(error);
      this.count += 1;
      this.bytes += bytes;
      this.keepWithinLimits();
    } else this.lose(trouble, { since, refusedAt });
    // A long round that is going serves it too.
    if (this.turn && !this.turn.includes(op.sid)) this.turn.push(op.sid);
    this.watch();
    return waits;
  }

  /** At the hub's stop: a last try each, ten seconds in all, none behind a lock. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = this.turn = null;
    this.flushing = true;
    const until = this.getElapsed() + FLUSH_BUDGET_MS;
    const turn = [...this.troubles.keys()];
    let refused = 0;
    for (let sid = turn.shift(); sid !== undefined; sid = turn.shift()) {
      if (this.getElapsed() >= until) break;
      const next = this.tryOne(sid);
      if (next === "locked") break;
      const trouble = this.troubles.get(sid);
      // It had its try; a smaller one behind it can still pass.
      if (next === "refused" && trouble && this.shift(trouble)) {
        refused += 1;
        turn.push(sid);
      }
      if (next === "again") turn.push(sid);
    }
    this.flushing = false;
    if (refused + this.count > 0)
      this.log(
        "error",
        null,
        `${refused + this.count} waiting messages lost at the stop`
      );
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private troubleOf(sid: string): Trouble {
    let trouble = this.troubles.get(sid);
    if (!trouble) {
      trouble = {
        waiting: [],
        lost: null,
        lineAt: null,
        diskFull: false,
        shown: false,
        landed: 0,
        lostCount: 0,
      };
      this.troubles.set(sid, trouble);
    }
    return trouble;
  }

  private lose(trouble: Trouble, { since, refusedAt }: Missing): void {
    trouble.lostCount += 1;
    trouble.lost = {
      line: trouble.lost?.line ?? `not-saved-${randomUUID()}`,
      since: Math.min(trouble.lost?.since ?? since, since),
      refusedAt: Math.min(trouble.lost?.refusedAt ?? refusedAt, refusedAt),
    };
  }

  private shift(trouble: Trouble, at = 0): Held | undefined {
    const [held] = trouble.waiting.splice(at, 1);
    if (held) {
      this.count -= 1;
      this.bytes -= held.bytes;
    }
    return held;
  }

  /** Whoever holds most loses its oldest. */
  private keepWithinLimits(): void {
    while (this.count > this.maxMessages || this.bytes > this.maxBytes) {
      const byBytes = this.bytes > this.maxBytes;
      const size = ({ waiting }: Trouble): number =>
        byBytes
          ? waiting.reduce((sum, held) => sum + held.bytes, 0)
          : waiting.length;
      let most: Trouble | null = null;
      for (const trouble of this.troubles.values())
        if (!most || size(trouble) > size(most)) most = trouble;
      const gone = most && this.shift(most);
      if (!most || !gone) return;
      this.lose(most, gone);
    }
  }

  /**
   * On a nearly full disk a small word passes where a large one does not: the
   * smallest that waits. Not one of the same millisecond as the one before it,
   * whose place it would take.
   */
  private smallest({ waiting }: Trouble): number {
    let best = 0;
    waiting.forEach(({ op, bytes }, i) => {
      const before = waiting[i - 1]?.op.generatedAt;
      if (bytes < (waiting[best]?.bytes ?? 0) && op.generatedAt !== before)
        best = i;
    });
    return best;
  }

  /** At most one lasting line an hour: a later loss waits, but not for a stop. */
  private owesLine({ lost, lineAt }: Trouble): boolean {
    return lost !== null && (this.flushing || this.hourOver(lineAt));
  }

  private hourOver(lineAt: number | null): boolean {
    return lineAt === null || this.getElapsed() - lineAt >= LINE_EVERY_MS;
  }

  /** The page is told apart from the tries, which wait longer behind a lock. */
  private readonly tick = (): void => {
    this.timer = null;
    this.tellAll();
    if (this.getElapsed() >= this.triesAt) {
      this.turn = [...this.troubles.keys()];
      this.step();
    } else this.next();
  };

  private tellAll(): void {
    this.toldAt = this.getElapsed();
    for (const { sid } of this.queued()) this.troubleOf(sid);
    for (const [sid, trouble] of this.troubles) this.tell(sid, trouble);
  }

  private next(): void {
    for (const _ of this.queued()) return this.watch();
    for (const { waiting, lost, shown } of this.troubles.values())
      if (waiting.length > 0 || lost || shown) return this.watch();
  }

  private readonly step = (): void => {
    this.timer = null;
    const sid = this.turn?.shift();
    if (sid === undefined) {
      this.turn = null;
      this.next();
      return;
    }
    const outcome = this.tryOne(sid);
    if (outcome === "again") this.turn?.push(sid);
    if (outcome === "locked") {
      this.triesAt = this.getElapsed() + LOCK_WAIT_MS;
      this.turn = null;
      // The newest failed try, and it was one for all.
      for (const trouble of this.troubles.values()) trouble.diskFull = false;
    }
    if (this.getElapsed() - this.toldAt >= ROUND_MS) this.tellAll();
    this.timer = setTimeout(this.step, 0);
  };

  /** One write for this session: its oldest message, or the line it owes. */
  private tryOne(sid: string, at = 0): "again" | "done" | "locked" | "refused" {
    const trouble = this.troubles.get(sid);
    if (!trouble) return "done";
    const head = trouble.waiting[at];
    try {
      if (head) {
        const stored = head.op.write();
        this.shift(trouble, at);
        trouble.landed += 1;
        this.publish(head.op, stored);
      } else if (this.owesLine(trouble)) {
        const engine = this.engine();
        if (!engine) return "done";
        if (trouble.lost)
          engine.persistNoticeOnce(sid, trouble.lost.line, LOST_LINE);
        trouble.lost = null;
        trouble.lineAt = this.getElapsed();
      }
    } catch (error) {
      trouble.diskFull = isFull(error);
      const kind = classify(error);
      if (kind === "busy" && !trouble.diskFull) return "locked";
      if (kind !== "own") {
        // The other sessions go on, this one later.
        const small = this.flushing || at > 0 ? 0 : this.smallest(trouble);
        return trouble.diskFull && small > 0
          ? this.tryOne(sid, small)
          : "refused";
      }
      if (head) this.lose(trouble, this.shift(trouble, at) ?? head);
      // The line itself is refused, as all is for a deleted session: the end.
      else trouble.lost = null;
    }
    if (trouble.waiting.length > 0 || this.owesLine(trouble)) return "again";
    this.end(sid, trouble);
    return "done";
  }

  private publish(
    op: DeferredMessageWrite,
    stored: ReturnType<DeferredMessageWrite["write"]>
  ): void {
    try {
      op.publish(stored, HELD_BACK);
    } catch (error) {
      // It is stored: a page finds it at its next read.
      this.log(
        "warn",
        op.sid,
        "a waiting message was stored, but no page was told",
        sqliteErrorContext(error)
      );
    }
  }

  /** Nothing waits any more, and no line can be written now. */
  private end(sid: string, trouble: Trouble): void {
    this.tell(sid, trouble);
    const { landed, lostCount, lost, lineAt } = trouble;
    if (landed + lostCount > 0)
      this.log(
        lostCount > 0 ? "error" : "warn",
        sid,
        `messages that waited: ${landed} stored, ${lostCount} lost`,
        {},
        true
      );
    trouble.landed = trouble.lostCount = 0;
    if (!lost && !trouble.shown && this.hourOver(lineAt))
      this.troubles.delete(sid);
  }

  /** The setter does nothing when nothing changed. */
  private tell(sid: string, trouble: Trouble): void {
    let since = Infinity;
    let refusedAt = Infinity;
    const missing: Missing[] = trouble.waiting;
    for (const one of missing) {
      since = Math.min(since, one.since);
      refusedAt = Math.min(refusedAt, one.refusedAt);
    }
    for (const op of this.queued())
      if (op.sid === sid) {
        since = Math.min(since, op.generatedAt ?? Infinity, op.enqueuedAt);
        const waitedMs = Math.max(0, this.getNow() - op.enqueuedAt);
        refusedAt = Math.min(refusedAt, this.getElapsed() - waitedMs);
      }
    if (trouble.lost && this.owesLine(trouble)) {
      since = Math.min(since, trouble.lost.since);
      refusedAt = Math.min(refusedAt, trouble.lost.refusedAt);
    }
    // Once it is shown it stands until nothing waits: it shall not flicker.
    trouble.shown =
      since !== Infinity &&
      (trouble.shown || this.getElapsed() - refusedAt >= SHOW_AFTER_MS);
    // "It comes when there is room" is true only while nothing is lost.
    const diskFull = trouble.diskFull && trouble.lost === null;
    this.engine()?.setMessagesNotSaved(
      sid,
      trouble.shown ? { since, diskFull } : null
    );
  }

  private log(
    severity: "error" | "warn",
    sessionId: string | null,
    message: string,
    context: Record<string, unknown> = {},
    persist = false
  ): void {
    try {
      this.errorLogger?.[severity](message, {
        category: "messages-held",
        sessionId,
        context,
        persist,
      });
    } catch {
      // A line in the log never costs a message.
    }
  }
}
