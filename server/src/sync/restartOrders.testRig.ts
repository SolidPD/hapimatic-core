// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7735: the orders in which messages, their turns and a restart for a new
 * sign-in can meet, for `restartOrders.test.ts` and `restartAsV1110.test.ts`.
 *
 * The orders come from a small model of each program (`Program`): what it can do
 * next, and nothing that it cannot. The last look and the end are put at every
 * place in them. An earlier look can only say "wait" sooner, so the last one is
 * enough. Engine, store, ledger, look, key and attach are the real ones; no real
 * account. The end is played by one of two sides: ours, or v1.11.0's own code.
 *
 * What the model leaves out:
 * - what the hub is never told: in the default launcher a turn that begins once the
 *   program's connection is closed, and two clocks that differ. In a pane it makes
 *   no difference: what was typed before the end counts as begun;
 * - a program that has not said yet what it takes;
 * - a stop that is not answered in time (1.5 seconds);
 * - a third message, a second command and a second background task;
 * - the pages, the daemon's own waits, and Claude Code itself: that a command
 *   such as /compact opens no turn is what the model says, not what it measures.
 */
import { afterAll, expect, spyOn } from "bun:test";
import type { Server } from "socket.io";
import type { StoredAccount } from "@hapi/protocol";
import { ErrorLogger } from "../logging/errorLogger";
import {
  applyConsumedReport,
  consumedFloorSeq,
  forgetConsumedCursor,
  resetCursorAtAttach,
  silentPlaceSeq,
} from "../socket/handlers/cli/consumedCursors";
import type { RpcRegistry } from "../socket/rpcRegistry";
import type { SSEManager } from "../sse/sseManager";
import { Store } from "../store";
import { TurnIdBySeqReader } from "../store/turns/turnIdBySeq";
import type { TurnWriteService } from "../store/turns/turnWriteService";
import { attachAnswer } from "../web/routes/cliMessageDelivery";
import { SIGN_IN_CUT_LINE } from "./cutTurnLine";
import * as v1110 from "./restartEndV1110.testRig";
import { runnerKeyOf } from "./runnerIdentityRules";
import { SyncEngine } from "./syncEngine";
import { TurnLifecycle } from "./turnLifecycle";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
export type Launcher = "sdk" | "pty" | "tmux";

let now = 1_800_000_000_000;
const clock = spyOn(Date, "now").mockImplementation(() => now);
/** Made by the first row that plays: one store takes seconds on a busy machine. */
let hub: ReturnType<typeof makeHub> | undefined;
afterAll(() => {
  hub?.engine.stop();
  clock.mockRestore();
});

function makeHub() {
  const store = new Store(":memory:");
  const namespace = {
    sockets: new Map(),
    adapter: { rooms: new Map() },
    on: () => namespace,
    to: () => namespace,
    in: () => namespace,
    socketsJoin: () => {},
    socketsLeave: () => {},
    emit: () => true,
  };
  const engine = new SyncEngine(
    store,
    { of: () => namespace, on: () => {} } as unknown as Server,
    {
      getSocketIdForMethod: () => undefined,
      register: () => {},
      unregister: () => {},
      getRegisteredMethods: () => [],
    } as unknown as RpcRegistry,
    {
      subscribe: () => () => {},
      broadcast: () => {},
      close: () => {},
      getConnectionCount: () => 0,
    } as unknown as SSEManager
  );
  // The ledger's writes, held until the event that writes them.
  const held: { sid: string; open: boolean; write: () => void }[] = [];
  const write = (sid: string, keepOpen: boolean): void => {
    for (const op of held.splice(0)) {
      if (op.sid !== sid || (op.open && !keepOpen)) continue;
      try {
        op.write();
      } catch {
        // The end of a turn whose row was dropped finds nothing to write.
      }
    }
  };
  const ledger = new TurnLifecycle(
    store.turns,
    {
      enqueueOpenTurn: input =>
        held.push({
          sid: input.hapiSessionId,
          open: true,
          write: () => store.turns.insertOpenTurn(input),
        }),
      enqueueFinalizeTurn: input => {
        held.push({
          sid: input.hapiSessionId,
          open: false,
          write: () => store.turns.finalizeTurn(input),
        });
        if (!held.some(op => op.open)) write(input.hapiSessionId, true);
      },
      enqueueAppendEvents: () => {},
    } as Partial<TurnWriteService> as TurnWriteService,
    "node-a",
    new ErrorLogger(store.errorLogs),
    new TurnIdBySeqReader(store.getRawDb())
  );
  engine.setTurnLifecycle(ledger);
  engine.setAccountService({
    getRaw: (accountUuid: string) =>
      ({ accountUuid, emailAddress: "bound@example.com" }) as StoredAccount,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = engine as any;
  const h = {
    store,
    engine,
    e,
    ledger,
    write,
    atStop: (_origin: string): void => {},
    atEnd: (): Promise<void> | undefined => undefined,
  };
  Object.assign(e.rpcGateway, {
    getSessionClaudeId: async () => null,
    hasClaudeConversation: async () => null,
    probeCapacity: async () => ({ wouldAdmit: true }),
    abortSession: async (_id: string, origin: string) => h.atStop(origin),
    killSession: async () => h.atEnd(),
    spawnSession: async () => ({ type: "success", sessionId: "new" }),
  });
  return h;
}

/**
 * Messages 1 and 2, "s": a skill's command, which opens a turn as they do, "c": a
 * `/compact`, which opens none, "x": a `/clear`, which no Claude is ever given,
 * "b": a background task.
 */
export type Name = "1" | "2" | "s" | "c" | "x" | "b";
const TEXT: Record<string, string> = {
  c: "/compact",
  s: "/deploy staging",
  x: "/clear",
};
export type Event =
  | "send"
  | "take"
  | "note"
  | "hook"
  | "init"
  | "answer"
  | "failed"
  | "refused"
  | "stopped"
  | "done"
  | "minute"
  | "hours"
  | "read"
  | "empty"
  | "terminal";

export interface Story {
  sends: Name[];
  /** A background task ends, and Claude begins a turn of its own for it. */
  note?: true;
  /** Once, nothing is heard for over a minute, or for over ten. */
  minute?: true | "ten";
  /** Claude's first word comes a moment after our own prompt hook. */
  lateInit?: true;
  /** The first message of a Claude that starts for it: "works" from its start. */
  fresh?: true;
  fails?: true;
  /** Another prompt hook refuses the message: with a result behind it, or none. */
  refuses?: "a result" | "no result";
  /** The hub reads "taken" only after the turn began: its clock is ahead then. */
  lateReport?: true;
  /** When the ledger's rows are written: the database can be busy. */
  rows?: "late" | "never";
  /**
   * A turn that failed half an hour before left its entry in the ledger: it is the
   * newest one, a finished turn stands above it, or a hub that started again since
   * has closed it.
   */
  old?: "newest" | "below" | "orphaned";
  /** Its program has just been restarted: ten seconds the hub hears no sign of it. */
  justRestarted?: true;
  /** He stops what was taken, before its hook has run or behind it. */
  stops?: true;
  /** Once, with nothing in hand, hours pass. */
  hours?: true;
  /** Claude reads a message in the middle of a background task's turn. */
  reads?: true;
  /** A result without a word: no answer, and the turn's entry stays open. */
  empties?: true;
  /** He takes the terminal, and stops his turn there with Esc: no end is told. */
  terminal?: true;
}

/** What the old program holds, and what became of it. */
interface Program {
  toSend: Name[];
  /** Sent, not taken (the default launcher), and its fetch for the next one. */
  waiting: Name[];
  fetching: boolean;
  /** What Claude was handed and has not begun, each entry one turn. */
  queue: Name[][];
  turn: Name[] | null;
  works: boolean;
  notes: number;
  minutes: number;
  hours: number;
  terminals: number;
  began: Name[];
  answered: Name[];
  refused: boolean;
  /** In the order of their rows. */
  sent: Name[];
  took: Name[];
  /** Taken since the last answer: what v1.11.0's interrupt gives back. */
  pushed: Name[];
  /** What it says that it took, as the place in `sent`; -1: nothing yet. */
  told: number;
}

const programOf = (story: Story): Program => ({
  toSend: [...story.sends],
  waiting: [],
  fetching: true,
  queue: [],
  turn: null,
  works: false,
  notes: story.note ? 1 : 0,
  minutes: story.minute ? 1 : 0,
  hours: story.hours ? 1 : 0,
  terminals: story.terminal ? 1 : 0,
  began: [],
  answered: [],
  refused: false,
  sent: [],
  took: [],
  pushed: [],
  told: -1,
});

/**
 * The newest place that it can name as taken: below the oldest message that still
 * waits. A `/compact` that went in front of it is told of later (#7442).
 */
function reached(p: Program, waits: Name[], took: Name[]): number {
  const at = (name: Name): number => p.sent.indexOf(name);
  const oldest = Math.min(...waits.map(at));
  return Math.max(-1, ...took.map(at).filter(place => place < oldest));
}

/** What can happen next. */
function nextEvents(
  p: Program,
  launcher: Launcher,
  story: Story,
  order: Event[]
): Event[] {
  const next: Event[] = [];
  if (p.toSend.length) next.push("send");
  if (launcher === "sdk" && p.fetching && p.waiting.length) next.push("take");
  // The notice comes first, but for one message without a minute: at any time.
  if (p.notes && (!order.length || (story.sends.length < 2 && !story.minute))) {
    next.push("note");
  }
  if (!p.turn && p.queue.length) {
    next.push(p.queue[0][0] === "c" ? "done" : "hook");
  }
  if (p.turn && !p.works) next.push("init");
  if (p.turn && !p.works && story.refuses) next.push("refused");
  if (p.turn && p.works) next.push("answer");
  if (p.turn && p.works && story.fails) next.push("failed");
  if (story.stops && (p.turn || p.queue.length)) next.push("stopped");
  const idle = !p.turn && !p.queue.length && !p.waiting.length;
  if (p.hours && idle && p.answered.length) next.push("hours");
  if (p.terminals && idle && p.answered.length) next.push("terminal");
  if (p.turn && p.works && story.empties) next.push("empty");
  if (p.works && p.turn?.[0] === "b" && p.queue.length && story.reads) {
    next.push("read");
  }
  // With nothing in hand a minute changes nothing: the first look has it behind it.
  // With three messages the silence is the /compact's own.
  const inHand =
    story.sends.length > 2
      ? p.queue[0]?.[0] === "c"
      : p.turn || p.queue.length || p.refused;
  if (p.minutes && inHand) {
    next.push("minute");
  }
  return next;
}

/** One event: changes `p`, and returns what it is about. */
function happens(
  p: Program,
  event: Event,
  launcher: Launcher,
  story: Story
): Name[] {
  switch (event) {
    case "send": {
      const one = [p.toSend.shift()!];
      p.sent.push(...one);
      if (launcher !== "sdk") p.queue.push(one);
      else if (one[0] === "c") p.waiting.unshift("c");
      else p.waiting.push(...one);
      return one;
    }
    case "take": {
      // One message at a time; a `/compact` was put in front of what waits.
      const one = [p.waiting.shift()!];
      p.took.push(...one);
      p.told = Math.max(p.told, reached(p, p.waiting, p.took));
      if (one[0] === "x") {
        // The program empties the conversation itself, and takes the next one.
        p.began.push("x");
        p.answered.push("x");
        return one;
      }
      if (one[0] !== "c") p.pushed.push(...one);
      p.fetching = false;
      p.queue.push(one);
      return one;
    }
    case "note":
      p.notes -= 1;
      p.queue.push(["b"]);
      return ["b"];
    case "hook":
      p.turn = p.queue.shift()!;
      p.works = !story.lateInit;
      if (p.works) p.began.push(...p.turn);
      return p.turn;
    case "init":
      p.works = true;
      p.began.push(...p.turn!);
      return p.turn!;
    case "refused": {
      // Nobody waits for more: the page shows him the hook's word.
      const piece = p.turn!;
      p.answered.push(...piece);
      p.turn = null;
      p.refused = true;
      p.fetching = story.refuses === "a result";
      return piece;
    }
    case "stopped": {
      // His word: it counts as dealt with, begun or not.
      const piece = [...(p.turn ?? []), ...p.queue.flat()];
      p.began.push(...piece.filter(name => !p.began.includes(name)));
      p.answered.push(...piece);
      p.pushed = [];
      p.queue = [];
      p.turn = null;
      p.works = false;
      p.fetching = true;
      return piece;
    }
    case "done":
    case "answer":
    case "failed": {
      const piece = event === "done" ? p.queue.shift()! : p.turn!;
      if (event === "done") p.began.push(...piece);
      else p.pushed = [];
      p.answered.push(...piece);
      p.turn = null;
      p.works = false;
      p.fetching = true; // at every result, a background task's own too
      return piece;
    }
    case "minute":
      p.minutes -= 1;
      return [];
    case "hours":
      p.hours -= 1;
      return [];
    case "terminal":
      p.terminals -= 1;
      return [];
    case "read": {
      const piece = p.queue.shift()!;
      p.turn!.push(...piece);
      p.began.push(...piece);
      return piece;
    }
    case "empty": {
      const piece = p.turn!;
      p.turn = null;
      p.works = false;
      p.fetching = true;
      return piece;
    }
  }
}

/**
 * The stop before the kill (`claudeRemote.ts`): the default launcher's program takes
 * nothing more. It gives back what it took since the last answer, unless Claude is in
 * a turn, and lowers its report below that.
 */
function isStopped(p: Program): void {
  const back = p.works ? [] : p.pushed;
  if (back.length) {
    const kept = p.took.filter(name => !back.includes(name));
    p.told = reached(p, [...p.waiting, ...back], kept);
  }
  p.pushed = [];
  p.queue = [];
  p.turn = null;
  p.works = false;
  p.fetching = false;
}

/** Every order that the program can go through, each once, the shortest first. */
export function ordersOf(launcher: Launcher, story: Story): Event[][] {
  const orders: Event[][] = [];
  const from: { p: Program; order: Event[] }[] = [
    { p: programOf(story), order: [] },
  ];
  for (const { p, order } of from) {
    orders.push(order);
    // What follows the first answer, the stories without a notice play.
    if (story.note && p.answered.includes("1")) continue;
    for (const event of nextEvents(p, launcher, story, order)) {
      const after = structuredClone(p);
      happens(after, event, launcher, story);
      from.push({ p: after, order: [...order, event] });
    }
  }
  return orders;
}

/**
 * What follows the end, or comes in its place:
 * - "a message": one is sent before the next program attaches;
 * - "the hub": it restarts before that, and forgets what programs took;
 * - "the hub, too soon": it dies as the end goes out, and never hears that the
 *   program has ended;
 * - "left over": the hub dies before the end goes out, and the old program goes
 *   on. The rest of the order follows at once, or after more than two minutes,
 *   and then somebody relaunches or reconnects the session, or it crashes.
 */
export type After =
  | "nothing"
  | "a message"
  | "the hub"
  | "the hub, too soon"
  | "left over, at once"
  | "left over, later";

/**
 * Where v1.11.0 lets the next program begin: `attachFloorSeq` as it stands at that
 * tag, without what it writes for the program after.
 */
function floorOfV1110(store: Store, sessionId: string): number {
  const maxSeq = store.messages.getMaxSeq(sessionId);
  const recorded = true;
  const afterSdk = launcherOf(store, sessionId) === "sdk";
  const kept = recorded && afterSdk ? silentPlaceSeq(store, sessionId) : null;
  const place = consumedFloorSeq(store, sessionId) ?? kept;
  return place === null ? maxSeq : Math.min(maxSeq, place);
}

const launcherOf = (store: Store, id: string): string | undefined =>
  (store.sessions.getSession(id)?.metadata as { launcherKind?: string })
    ?.launcherKind;

type Fate =
  | "twice"
  | "answered"
  | "handed on"
  | "a line"
  | "a line only"
  | "cut, and something newer goes on"
  | "nothing";

/** What a hub does of its own: it hears the reports, ends the session, and gives the next program its place. */
interface Side {
  resetCursorAtAttach: typeof resetCursorAtAttach;
  applyConsumedReport: typeof applyConsumedReport;
  forgetConsumedCursor: typeof forgetConsumedCursor;
  attach: (hub: Hub, sid: string, runner: string) => number;
  end: (hub: Hub, sid: string) => Promise<{ type: string; wait?: string }>;
}
type Hub = ReturnType<typeof makeHub>;

export const OURS: Side = {
  resetCursorAtAttach,
  applyConsumedReport,
  forgetConsumedCursor,
  attach: ({ engine, store }, sid, runner) =>
    attachAnswer(engine, engine.getSession(sid)!, store, {
      data: { runner: { id: runner } },
    }).deliveryFloorSeq,
  end: ({ engine }, sid) => engine.tokenRefreshRestart(sid, ACCOUNT),
};

/** v1.11.0's own code from the stop on (`restartEndV1110.testRig.ts`). */
export const V1110: Side = {
  resetCursorAtAttach: v1110.resetCursorAtAttach,
  applyConsumedReport: v1110.applyConsumedReport,
  forgetConsumedCursor: v1110.forgetConsumedCursor,
  attach: ({ engine, store }, sid, runner) =>
    v1110.attachFloorSeq(store, sid, engine.getMaxSeq(sid), {
      runnerKey: runnerKeyOf(runner),
      recorded: true,
      afterSdk: launcherOf(store, sid) === "sdk",
    }),
  end: async ({ engine, e, ledger }, sid) => {
    await v1110.endOfV1110(sid, {
      getTurnLifecycle: () => ledger,
      rpcGateway: e.rpcGateway,
      archiveSession: (id, opts) => engine.archiveSession(id, opts),
    });
    return { type: "success" };
  },
};

interface Played {
  /** By name; "0" is a message of before, "late" one sent after the end. */
  fates: Record<string, Fate>;
  /** What the next program is given. */
  given: string[];
  floor: number;
  /** Where v1.11.0 lets the next program begin after a restart that never came. */
  floorInOld: number;
}

let runs = 0;

/**
 * The last look comes before the event `look` of `order`, the end after the last one.
 * A stop before the end arrives behind `arrives` events.
 */
export async function play(
  launcher: Launcher,
  story: Story,
  order: Event[],
  look: number,
  after: After,
  side: Side = OURS,
  arrives = order.length
): Promise<{ held: boolean; stops: number; played: null | Played }> {
  const run = ++runs;
  if (run % 500 === 0) {
    // A store that holds thousands of sessions is slow.
    hub?.engine.stop();
    hub = undefined;
  }
  const own = (hub ??= makeHub());
  const { store, engine, e, ledger, write } = own;
  const sid = store.sessions.getOrCreateSession(
    `order-${run}`,
    {
      host: "h",
      path: import.meta.dir,
      machineId: "m",
      flavor: "claude",
      accountUuid: ACCOUNT,
      launcherKind: launcher,
      hostPid: 2 * run,
      lifecycleState: "running",
    },
    { controlledByUser: false },
    "default"
  ).id;
  const sent: Record<string, { id: string; seq: number }> = {};
  const say = (name: string): void => {
    sent[name] = store.messages.addMessage(sid, {
      role: "user",
      content: {
        type: "text",
        text: TEXT[name] ?? `message ${name}`,
      },
      meta: { sentFrom: "webapp" },
    });
  };
  const attaches = (runner: string): number => {
    store.sessions.setRunnerRecord(sid, "default", {
      runnerKey: runnerKeyOf(runner),
      startedBy: null,
      pid: null,
      attachedAt: now,
      supersededKeys: [],
      refusedKeys: [],
      cutAt: null,
    });
    return side.attach(own, sid, runner);
  };
  e.sessionCache.refreshSession(sid);
  // A message of an earlier program, which answered it an hour ago.
  say("0");
  const old = `old-${run}`;
  attaches(old);
  side.resetCursorAtAttach(
    store,
    sid,
    sent["0"].id,
    runnerKeyOf(old),
    sent["0"].seq,
    true
  );
  now += 3_600_000;
  const alive = (thinking: boolean): void =>
    engine.handleSessionAlive({ sid, time: now, thinking });
  if (story.old) {
    const left = (name: string, startedAtMs: number): string => {
      ledger.openTurn({ sid, turnLocalId: `${name}-${run}`, startedAtMs });
      write(sid, true);
      return `${name}-${run}`;
    };
    left("failed", now - 1_800_000);
    if (story.old === "orphaned") ledger.orphanTrackedTurnsForSession(sid);
    if (story.old === "below") {
      ledger.finalizeTurn({
        sid,
        turnLocalId: left("finished", now - 1_700_000),
        outcome: "completed",
        endedAtMs: now - 1_600_000,
        durationMs: 100_000,
      });
    }
  }
  if (story.justRestarted) {
    alive(false);
    own.atEnd = () => undefined;
    const before = await side.end(own, sid);
    expect(before.type).toBe("success");
    attaches(old);
    await e.sessionCache.updateSessionMetadataFields(sid, (m: object) => ({
      ...m,
      hostPid: 1_000_000 + run,
    }));
  }
  const p = programOf(story);
  // Only the default launcher says what it takes (#4194).
  const reports = (source: "ack" | "keepalive"): void => {
    if (launcher !== "sdk") return;
    const taken = p.told < 0 ? null : sent[p.sent[p.told]].id;
    side.applyConsumedReport(store, sid, runnerKeyOf(old), taken, source, {
      socketSessionId: sid,
      recordKey: () => runnerKeyOf(old),
    });
  };
  reports("keepalive");

  let turns = 0;
  const answers = (text: string): void => {
    store.messages.addMessage(sid, {
      role: "agent",
      content: { type: "text", text },
    });
    alive(false);
  };
  const step = (event: Event): void => {
    now += 10;
    const hadTurn = p.turn !== null;
    const about = happens(p, event, launcher, story);
    switch (event) {
      case "send":
        return say(about[0]);
      case "take":
        if (!story.lateReport) reports("ack");
        if (about[0] === "x") return answers("the conversation was emptied");
        if (about[0] === "c" || (story.fresh && p.took.length === 1)) {
          alive(true);
        }
        return;
      case "hook": {
        const startedAtMs = now;
        if (story.lateReport) {
          now += 500;
          reports("ack");
        }
        const turnLocalId = `t-${run}-${++turns}`;
        ledger.openTurn({ sid, turnLocalId, startedAtMs });
        if (!story.rows) write(sid, true);
        if (p.works) alive(true);
        return;
      }
      case "answer":
        ledger.finalizeTurn({
          sid,
          turnLocalId: `t-${run}-${turns}`,
          outcome: "completed",
          endedAtMs: now,
          durationMs: 1,
        });
      // falls through
      case "failed":
      case "done":
        return answers("an answer, or an error");
      case "stopped":
        if (hadTurn) {
          ledger.finalizeTurn({
            sid,
            turnLocalId: `t-${run}-${turns}`,
            outcome: "interrupted",
            endedAtMs: now,
            durationMs: 1,
          });
        }
        return answers("Aborted by user");
      case "init":
        return alive(true);
      case "minute":
        now += story.minute === "ten" ? 601_000 : 61_000;
        return alive(p.works || !!story.fresh);
      case "hours":
        now += 8 * 3_600_000;
        return alive(false);
      case "terminal":
        now += 1_000;
        ledger.openTurn({
          sid,
          turnLocalId: `terminal-${run}`,
          startedAtMs: now,
        });
        write(sid, true);
        return;
      case "empty":
        return alive(false);
      case "refused":
      case "note":
      case "read":
    }
  };

  alive(false);
  order.slice(0, look).forEach(step);
  /** Claude is in a turn while the hub looks. */
  const held = p.works;
  let stops = 0;
  let rest = order.slice(look);
  own.atStop = origin => {
    stops += 1;
    rest.splice(0, arrives - look).forEach(step);
    now += 10;
    if (p.turn) {
      ledger.finalizeTurn({
        sid,
        turnLocalId: `t-${run}-${turns}`,
        outcome: "interrupted",
        interruptOrigin: origin,
        endedAtMs: now,
        durationMs: 1,
      });
    }
    isStopped(p);
    reports("ack");
    answers("the sign-in is renewed");
    rest = rest.filter(event => event === "send");
  };
  const leftOver = after.startsWith("left over");
  const hubDies = leftOver || after === "the hub, too soon";
  const ended = new Promise<"ended">(resolve => {
    own.atEnd = () => {
      if (!leftOver) rest.forEach(step);
      resolve("ended");
      // A hub that dies here never hears of the end.
      return hubDies ? new Promise<void>(() => {}) : undefined;
    };
  });
  const restart = side.end(own, sid);
  const answer = await (hubDies ? Promise.race([restart, ended]) : restart);
  if (answer !== "ended" && answer.type !== "success") {
    // In the first ten seconds the hub does not take it for a living one yet.
    if (story.justRestarted) expect(answer.type).toMatch(/^(deferred|error)$/);
    else expect(answer).toMatchObject({ type: "deferred", wait: "turn" });
    return { held, stops, played: null };
  }
  // What the program had sent is read before the next one attaches.
  if (story.lateReport) reports("ack");
  if (leftOver) {
    // What a hub forgets that starts again; then the old program is back.
    side.forgetConsumedCursor(store, sid);
    ledger.orphanTrackedTurnsForSession(sid);
    e.sessionCache.recentlyArchivedAt.clear();
    if (after === "left over, later") now += 121_000;
    reports("keepalive");
    alive(false);
    order.slice(look).forEach(step);
  }
  write(sid, story.rows !== "never");
  ledger.orphanTrackedTurnsForSession(sid);
  now += 10;
  if (after.startsWith("the hub")) side.forgetConsumedCursor(store, sid);
  if (after === "a message" || after === "the hub, too soon") say("late");

  const floorInOld = floorOfV1110(store, sid);

  // The next program. The first start can fail before it has said a word.
  const first = attaches(`failed-${run}`);
  const floor = attaches(`new-${run}`);
  expect(floor).toBe(first);
  await e.sessionCache.updateSessionMetadataFields(sid, (m: object) => ({
    ...m,
    hostPid: 2 * run + 1,
  }));
  e.sessionCache.recentlyArchivedAt.clear();
  alive(false);
  await new Promise(resolve => setTimeout(resolve, 0));
  const lineSent = store.messages
    .getMessagesAfter(sid, 0, 50)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .some((m: any) => m.content?.content?.text === SIGN_IN_CUT_LINE);

  const names = Object.keys(sent);
  // What was typed into a pane before the end is the old Claude's, seen or not: in
  // tmux it goes on after its wrapper, and nobody hears of the turns that it begins.
  const began = (name: string): boolean =>
    name === "0" ||
    p.began.includes(name as Name) ||
    (launcher !== "sdk" && !p.toSend.includes(name as Name) && name !== "late");
  const answered = (name: string): boolean =>
    name === "0" || p.answered.includes(name as Name);
  const given = (name: string, from: number): boolean => sent[name].seq > from;
  const fate = (name: string): Fate => {
    if (began(name) && given(name, floor)) return "twice";
    if (answered(name)) return "answered";
    if (given(name, floor)) return "handed on";
    if (!began(name)) return lineSent ? "a line only" : "nothing";
    if (lineSent) return "a line";
    return names.some(other => given(other, floor))
      ? "cut, and something newer goes on"
      : "nothing";
  };
  return {
    held,
    stops,
    played: {
      fates: Object.fromEntries(names.map(name => [name, fate(name)])),
      given: names.filter(name => given(name, floor)),
      floor,
      floorInOld,
    },
  };
}
