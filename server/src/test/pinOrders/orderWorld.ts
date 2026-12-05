// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 9: the world the event-order harness runs in (orderHarness.ts):
 * the clock and timers, the tabs and their storage, the events and what a run
 * reports (claudedocs/issue-6994-invariants-v2.md is the contract).
 *
 * It drives the REAL node code (a `Store` and `PinService` over SQLite, the
 * pin routes the page calls, the deadline tick) and the REAL page guard core
 * (`createPinsWordsGuard` with `wordsGuard.ts` and `staging.ts`), one copy per
 * browser tab, over one shared localStorage. What it simulates is the world
 * around them: the clock and timers, the network between page and node, the
 * `pin-changed` frames, page sleep and the agent's posts. Each run replays one
 * event sequence from a fresh session and checks the invariants after every
 * step.
 *
 * Every product module is loaded from `root` by a computed path, so the same
 * harness runs against an export of an older commit (the regression sequences
 * must fail on the commit before their fix).
 */
import { setSystemTime } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { R5, R6 } from "./orderAtRest";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Any = any;

// ── The clock and timers ────────────────────────────────────────────────────

const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

export const T0 = Date.parse("2026-12-01T12:00:00.000Z");

export type FakeTimer = {
  id: number;
  at: number;
  every: number | null;
  fn: (...args: Any[]) => void;
  args: Any[];
  ctx: string;
  /** Set by the guard's `eventOff`: the off an event waits the 5 s window for. */
  eventOff: boolean;
};

class VirtualTime {
  now = T0;
  timers = new Map<number, FakeTimer>();
  nextId = 1;
  ctx = "node";
  activity = 0;
  set(ms: number): void {
    this.now = ms;
    setSystemTime(new Date(ms));
  }
  add(
    fn: (...args: Any[]) => void,
    ms: number,
    every: boolean,
    args: Any[]
  ): Any {
    const id = this.nextId++;
    const delay = Math.max(0, Number(ms) || 0);
    this.timers.set(id, {
      id,
      at: this.now + delay,
      every: every ? Math.max(1, delay) : null,
      fn,
      args,
      ctx: this.ctx,
      eventOff:
        this.ctx !== "node" &&
        !every &&
        /\beventOff\b/.test(new Error().stack ?? ""),
    });
    this.activity++;
    const handle = {
      id,
      unref() {
        return handle;
      },
      ref() {
        return handle;
      },
      hasRef() {
        return false;
      },
      refresh() {
        return handle;
      },
      [Symbol.toPrimitive]() {
        return id;
      },
    };
    return handle;
  }
  clear(handle: Any): void {
    const id = typeof handle === "number" ? handle : handle?.id;
    if (typeof id === "number") this.timers.delete(id);
  }
}

export const time = new VirtualTime();
let timersInstalled = false;

export function installFakeTimers(): void {
  if (timersInstalled) return;
  timersInstalled = true;
  const g = globalThis as Any;
  g.setTimeout = (fn: Any, ms?: number, ...args: Any[]) =>
    time.add(fn, ms ?? 0, false, args);
  g.setInterval = (fn: Any, ms?: number, ...args: Any[]) =>
    time.add(fn, ms ?? 0, true, args);
  g.clearTimeout = (h: Any) => time.clear(h);
  g.clearInterval = (h: Any) => time.clear(h);
  time.set(T0);
}

export function uninstallFakeTimers(): void {
  if (!timersInstalled) return;
  timersInstalled = false;
  const g = globalThis as Any;
  g.setTimeout = realSetTimeout;
  g.setInterval = realSetInterval;
  g.clearTimeout = realClearTimeout;
  g.clearInterval = realClearInterval;
  setSystemTime();
}

/** Let every queued microtask (and what it queues) run. */
export async function turn(): Promise<void> {
  await new Promise<void>(resolve => realSetImmediate(resolve));
}

// ── The page: one context per tab ────────────────────────────────────────────

export class FakeTarget {
  listeners = new Map<string, Set<(event: Any) => void>>();
  addEventListener(type: string, fn: (event: Any) => void): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }
  removeEventListener(type: string, fn: (event: Any) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event: Any): boolean {
    for (const fn of [...(this.listeners.get(event?.type) ?? [])]) {
      try {
        fn(event);
      } catch {
        // A listener's failure is the page's own; the harness goes on.
      }
    }
    return true;
  }
}

/** The device's one localStorage, seen through a per-tab view that raises `storage` in the others. */
export class DeviceStorage {
  map = new Map<string, string>();
  tabs: Tab[] = [];
  view(owner: Tab): Storage {
    const map = this.map;
    const tabs = (): Tab[] => this.tabs;
    const raise = (
      key: string | null,
      oldValue: string | null,
      newValue: string | null
    ) => {
      for (const tab of tabs()) {
        if (tab !== owner)
          tab.storageEvents.push({ type: "storage", key, oldValue, newValue });
      }
    };
    return {
      get length() {
        return map.size;
      },
      key(i: number) {
        return [...map.keys()][i] ?? null;
      },
      getItem(key: string) {
        return map.has(key) ? map.get(key)! : null;
      },
      setItem(key: string, value: string) {
        const old = map.has(key) ? map.get(key)! : null;
        const next = String(value);
        map.set(key, next);
        if (old !== next) raise(key, old, next);
      },
      removeItem(key: string) {
        if (!map.has(key)) return;
        const old = map.get(key)!;
        map.delete(key);
        raise(key, old, null);
      },
      clear() {
        map.clear();
        raise(null, null, null);
      },
    } as Storage;
  }
}

export type NetMode = "ok" | "fail" | "hold" | "lose" | "unsupported";
export type FrameMode = "ok" | "drop" | "hold";

export type Req = {
  id: number;
  tab: Tab;
  kind: "off" | "at" | "get" | "byid";
  key: string;
  method: string;
  path: string;
  body?: unknown;
  sentAt: number;
  /** Round 10 (G): when the node ran it (its answer carries the pin's state from then). */
  ranAt?: number;
  /**
   * H-1 (board-26, 2026-12-02): when this request began to wait under its
   * tab's network hold (sent during the hold, or out when the hold began).
   */
  holdFrom?: number;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

export type Frame = {
  sessionId: string;
  key: string;
  change: string;
  revision: number;
  status: string;
  /** Round 10 (G): when the node published it. */
  at?: number;
};

export class Tab {
  name: string;
  root: string;
  window: Any;
  document: Any;
  mods: Any = {};
  guard: { sweep: () => void; dispose: () => void } | null = null;
  net: NetMode = "ok";
  frames: FrameMode = "ok";
  asleep = false;
  asleepSince = 0;
  held: Req[] = [];
  /** Requests the node has run whose answers have not reached the page. */
  inflight: Array<{ req: Req; out: { status: number; text: string } }> = [];
  frameQueue: Frame[] = [];
  storageEvents: Any[] = [];
  /** Per pin: the last off this tab sent, whether it failed, for L-3. */
  lastOff = new Map<string, { at: number; failed: boolean }>();
  /**
   * Round 9 (E, widened): in order, each off of this tab that reached the node
   * (`landed`) and each one the page saw fail (`failed`); a lost answer is both.
   */
  offLog: Array<{ key: string; at: number; what: "landed" | "failed" }> = [];
  /**
   * Round 9 FX1 (LR): each off's outcome as the page saw it, in order: `ok`,
   * `failed` (it never reached the node) or `lost` (it reached the node and
   * its answer was lost).
   */
  offOutcomes: Array<{
    key: string;
    at: number;
    how: "ok" | "failed" | "lost";
    /** When the page sent it (board-26 18:15Z: held means it needed a fault). */
    sentAt?: number;
    /** H-1: when it began to wait under the tab's network hold, if it did. */
    heldFrom?: number;
  }> = [];
  /** Round 9 (G): re-ask key to the off keys whose answers named it to this tab. */
  learned = new Map<string, Set<string>>();
  /** Round 9 (I): per pin, the last time this tab lost a frame for it. */
  droppedAt = new Map<string, number>();
  /** Round 9 (K): this tab once slept past the tab marks' 90 s life. */
  sleptLong = false;
  /**
   * Round 10 (C2): L-3 per tab. When this tab had two failed offs on one pin
   * inside a minute (or an off held a minute), it is excused from that instant
   * on (a fault of its own, "L-3"); every other tab is still judged.
   */
  l3Since: number | null = null;
  /** H-1: when this tab's network last left a hold (the controls' after-hold switch reads it). */
  holdEndedAt: number | null = null;
  /**
   * H-1: whether this tab's guard owes an off on `key` by its words: its own
   * words on that pin, or a link from that pin to its own words (the guard's
   * `wordsOn`). Set by the harness.
   */
  owesOff: (key: string) => boolean = () => false;
  constructor(name: string, root: string, device: DeviceStorage) {
    this.name = name;
    this.root = root;
    const win = new FakeTarget() as Any;
    const doc = new FakeTarget() as Any;
    doc.visibilityState = "visible";
    win.localStorage = device.view(this);
    win.sessionStorage = win.localStorage;
    win.location = {
      port: "3010",
      hostname: "localhost",
      host: "localhost:3010",
      protocol: "http:",
      origin: "http://localhost:3010",
      href: "http://localhost:3010/",
      pathname: "/",
      search: "",
      hash: "",
    };
    win.navigator = { userAgent: "pin-order-harness", onLine: true };
    win.matchMedia = () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    });
    win.document = doc;
    this.window = win;
    this.document = doc;
  }
}

export function enter(tab: Tab | null): void {
  const g = globalThis as Any;
  time.ctx = tab ? tab.name : "node";
  if (tab) {
    g.window = tab.window;
    g.document = tab.document;
    g.localStorage = tab.window.localStorage;
    g.navigator = tab.window.navigator;
    g.location = tab.window.location;
  }
}

/** Tab B's copy of the page source, so it gets module state of its own, as a second tab does. */
export function copyPageSource(root: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pin-order-tab-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  cpSync(join(root, "web", "src"), join(dir, "web", "src"), {
    recursive: true,
    filter: src => !/\.test\.tsx?$/.test(src),
  });
  cpSync(join(root, "web", "tsconfig.json"), join(dir, "web", "tsconfig.json"));
  cpSync(join(root, "tsconfig.base.json"), join(dir, "tsconfig.base.json"));
  symlinkSync(
    join(root, "web", "node_modules"),
    join(dir, "web", "node_modules")
  );
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  return dir;
}

// ── The harness ──────────────────────────────────────────────────────────────

export type PinEvent =
  | { op: "type"; tab: string; key: string }
  | { op: "clear"; tab: string; key: string }
  | {
      op: "post";
      key: string;
      pick: boolean;
      repeats: string[];
      /** Round 10: a dashboard (status live) instead of a decision. */
      kind?: "dashboard";
      /** Round 10: the pick's length (`ifUnanswered.after`); PT1M when absent. */
      after?: string;
    }
  | { op: "withdraw"; key: string }
  | { op: "reopen"; key: string }
  | { op: "dismiss"; key: string }
  | { op: "net"; tab: string; mode: NetMode }
  | { op: "release"; tab: string }
  | { op: "reach"; tab: string }
  | { op: "land"; tab: string }
  | { op: "fill"; kind: "plain" | "offs" | "starred" }
  /** The deadline dialog: set a time `leadMs` ahead (61 s when absent), or turn the pick off by hand. */
  | { op: "dialog"; tab: string; key: string; on: boolean; leadMs?: number }
  /** Round 10: the operator's Submit in one tab: it answers each open pin the tab holds words on. */
  | { op: "submit"; tab: string }
  | { op: "evict"; key: string }
  /** The prompt-pin trim (#6455), as `PinService.trimClosedByPrefix` runs it, on one closed pin. */
  | { op: "trim"; key: string }
  | { op: "frames"; tab: string; mode: FrameMode }
  | { op: "sweep"; tab: string }
  | { op: "sleep"; tab: string }
  | { op: "wake"; tab: string }
  | { op: "wait"; ms: number };

export function label(e: PinEvent): string {
  switch (e.op) {
    case "type":
    case "clear":
      return `${e.op}${e.tab}(${e.key})`;
    case "post":
      return `post(${e.key}${e.kind === "dashboard" ? ",dash" : e.pick ? `,pick${e.after && e.after !== "PT1M" ? e.after.slice(2).toLowerCase() : ""}` : ""}${e.repeats.length ? `,repeats:${e.repeats.join("+")}` : ""})`;
    case "withdraw":
    case "reopen":
    case "dismiss":
      return `${e.op}(${e.key})`;
    case "net":
      return `net${e.tab}=${e.mode}`;
    case "frames":
      return `frames${e.tab}=${e.mode}`;
    case "fill":
      return `fill(${e.kind})`;
    case "dialog":
      return `dialog${e.tab}(${e.key},${e.on ? `on${e.leadMs ? Math.round(e.leadMs / 1000) : ""}` : "off"})`;
    case "submit":
      return `submit${e.tab}`;
    case "evict":
    case "trim":
      return `${e.op}(${e.key})`;
    case "release":
    case "reach":
    case "land":
    case "sweep":
    case "sleep":
    case "wake":
      return `${e.op}${e.tab}`;
    case "wait":
      return `wait${Math.round(e.ms / 1000)}s`;
  }
}

export type Violation = {
  kind:
    | "fire-beside-words"
    | "restore-beside-words"
    | "armed-beside-words"
    | "capped-by-offs"
    | "span-past-30s"
    /** Round 10 (C1): a span ended by a fire that the fire's own check did not judge (a harness defect). */
    | "fire-unjudged"
    /** Round 10 (G): the node turned a pick off and a tab with no fault of its own did not see it within 30 s. */
    | "turn-off-unseen"
    | "harness-error";
  at: number;
  step: number;
  key: string;
  detail: string;
  accepted?: string;
  /** The pin it is about: the worded pin itself, or one that replaces it. */
  rel?: "self" | "re-ask";
  screen?: string;
  /** Round 9: the named exclusion whose mechanism this is (invariant page section 7). */
  excluded?: "E" | "G" | "H" | "I" | "K" | "QL1" | "LR";
  /**
   * Round 9 FX1, board-26 step (1): the faults a holder tab of the standing
   * words had at the event, since its words came: its off on them or on the pin
   * lost, failed or held (H-1, `heldOn`), or the tab asleep (`faultsAt`).
   */
  family?: string[];
  /**
   * Round 10 (C1): every tab holding words on a pin the firing pick protects,
   * with the fault of its own it carried at the fire's instant (null: none).
   * The fire is admitted only when every one carries one.
   */
  holders?: Array<{ tab: string; fault: string | null }>;
  /** R2 and R3: the cause label of an at-rest state, a fire or a restore (null on a fire: outside R3). */
  cause?: string | null;
  /**
   * Board-26 R1 per holder (2026-11-30T20:38Z, orderAtRest.ts): a span past
   * 30 s, in ms from the run's start.
   */
  span?: {
    tab: string;
    begin: number;
    end: number;
    beganAt: string;
    how: string;
    fault?: string;
  };
};

export type RunResult = {
  violations: Violation[];
  /**
   * Round 10 (C2): never set. L-3 no longer drops a run; it excuses one tab
   * from its instant on (`l3`). Kept so older readers of the field see null.
   */
  pruned: string | null;
  /** Round 10 (C2): each tab's L-3, when it came and why. */
  l3?: Record<string, { at: number; why: string }>;
  fires: Array<{ key: string; at: number }>;
  steps: number;
  trace: string[];
  /** Board-26 R5: the run's longest span, smallest restore gap and turn-off margins (orderAtRest.ts). */
  r5?: R5;
  /** Board-26 R6 per tab: time beside an armed pick under each R3 fault's cause. */
  r6?: R6;
  /** R1 per holder: the run's spans counted by how they ended. */
  spans?: Record<string, number>;
  /** The controls' test-only switch, when it was on (a search run never sets it). */
  withheld?: string;
  /** Round 10 (G): the controls' frame switch, when it was on (a search run never sets it). */
  framesWithheld?: boolean;
  /** H-1 control (b): the tab whose offs after its hold ended were withheld (a search run never sets it). */
  withheldAfterHold?: string;
  /** Round 10 (G): the node's turn-offs of armed picks and how each tab saw them. */
  turnOffs?: Record<string, number>;
};

export type Seed =
  | "empty"
  | "k1armed"
  | "k1nopick"
  | "cap-starred"
  | "cap-offs"
  | "cap-plain";
