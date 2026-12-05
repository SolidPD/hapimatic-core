// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 9: the event-order harness for the words guard and the node's
 * automatic picks (claudedocs/issue-6994-invariants-v2.md is its contract).
 *
 * It drives the REAL node code (a `Store` and `PinService` over SQLite, the
 * pin routes the page calls, the deadline tick) and the REAL page guard core
 * (`createPinsWordsGuard` with `wordsGuard.ts` and `staging.ts`), one copy per
 * browser tab, over one shared localStorage. What it simulates is the world
 * around them (orderWorld.ts): the clock and timers, the network between page
 * and node, the `pin-changed` frames, page sleep and the agent's posts. Each
 * run replays one event sequence from a fresh session and checks the
 * invariants after every step.
 *
 * Every product module is loaded from `root` by a computed path, so the same
 * harness runs against an export of an older commit (the regression sequences
 * must fail on the commit before their fix).
 */
import { rmSync } from "node:fs";
import {
  DeviceStorage,
  T0,
  Tab,
  copyPageSource,
  enter,
  installFakeTimers,
  label,
  time,
  turn,
  uninstallFakeTimers,
  type Any,
  type FakeTimer,
  type Frame,
  type PinEvent,
  type Req,
  type RunResult,
  type Seed,
  type Violation,
} from "./orderWorld";

export {
  installFakeTimers,
  label,
  T0,
  Tab,
  time,
  uninstallFakeTimers,
} from "./orderWorld";
export type { Frame, PinEvent, RunResult, Seed, Violation } from "./orderWorld";

import {
  AtRestRecorder,
  heldOn,
  productBoundsAt,
  type R4,
} from "./orderAtRest";
import {
  ARMED_ROWS,
  checkAtRest,
  checkFire,
  checkRestore,
  settleLR,
  unarmedCause,
} from "./orderJudge";

export type WordsEpisode = {
  since: number;
  landed: boolean;
  answered: boolean;
  sent: boolean;
};

export class PinOrderHarness {
  root: string;
  tabBRoot = "";
  device = new DeviceStorage();
  tabs: Tab[] = [];
  world: Any;
  app: Any;
  M: Any = {};
  seq = 0;
  reqId = 0;
  // Per run:
  session: Any = null;
  deadlineState: Any = null;
  words = new Map<string, Map<string, WordsEpisode>>();
  pinIds = new Map<string, string[]>();
  repeatsOf = new Map<string, Set<string>>();
  armedAt = new Map<string, number>();
  /** Round 9 (Q-L1): who last armed each pin, by pin ID: a tab's restore, or the node. */
  armedBy = new Map<string, string>();
  /** Round 10 (C3 iii, BH1): pins whose last arming was the agent asking again a pin that had closed. */
  armedAfresh = new Set<string>();
  fieldTokens = new Map<string, object>();
  result: RunResult = {
    violations: [],
    pruned: null,
    fires: [],
    steps: 0,
    trace: [],
  };
  tracing = false;
  dialogCall = false;
  atRestSeen = new Set<string>();
  step = 0;
  startedAt = 0;
  eventsSeen = 0;
  nodeEventsSeen = 0;
  usedB = false;
  /**
   * Round 9 FX1 (LR): restores that may be LR, decided once the run ends,
   * because the class is defined by the retry that repairs it.
   */
  lrPending: Array<{
    v: Violation;
    holders: string[];
    concerns: string[];
  }> = [];
  /** Board-26 R1 to R5 (orderAtRest.ts): this run's records, and the product's bounds. */
  rec = new AtRestRecorder();
  r4: R4 | null = null;
  /** R1's must-fail switch (board-26 20:38Z): withhold this tab's offs, no fault; `run`'s controls-only option. */
  private withhold: string | null = null;
  /** G's must-fail switch (round 10): the node's frames reach no tab, and no tab counts a dropped frame. */
  private framesWithheld = false;
  /** H-1 control (b)'s switch: this tab's offs sent once its network has left a hold are withheld, no fault. */
  private withholdAfterHold: string | null = null;

  constructor(root: string) {
    this.root = root;
  }

  async init(): Promise<void> {
    installFakeTimers();
    const S = `${this.root}/server/src`;
    const [world, pins, byId, deadlines, hono] = await Promise.all([
      import(`${S}/test/pinWorld.ts`),
      import(`${S}/web/routes/pins.ts`),
      import(`${S}/web/routes/pinById.ts`),
      import(`${S}/sync/pinDeadlines.ts`),
      import("hono"),
    ]);
    this.M = { world, pins, byId, deadlines };
    this.world = world.makePinWorld();
    world.attachSendMessage(this.world);
    const app = new hono.Hono();
    app.use("*", async (c: Any, next: Any) => {
      c.set("namespace", "alice");
      await next();
    });
    app.route(
      "/api",
      pins.createPinsRoutes(() => this.world.engine, {
        pinsEnabled: true,
        getSessionService: () => null,
        getNodeRegistry: () => null,
        getPreferenceTimeZone: async () => null,
        now: () => time.now,
      })
    );
    if (byId.createPinByIdRoutes) {
      app.route(
        "/api",
        byId.createPinByIdRoutes(() => this.world.engine, {
          pinsEnabled: true,
          localNode: () => ({ nodeId: "n1", nodeLabel: "ms1" }),
          getPreferenceTimeZone: async () => null,
          localOnly: true,
        })
      );
    }
    this.app = app;
    this.tabBRoot = copyPageSource(this.root);
    this.tabs = [
      new Tab("A", `${this.root}/web/src`, this.device),
      new Tab("B", `${this.tabBRoot}/web/src`, this.device),
    ];
    this.device.tabs = this.tabs;
    for (const tab of this.tabs) tab.owesOff = key => this.owesOff(tab, key);
    for (const tab of this.tabs) {
      enter(tab);
      const r = tab.root;
      tab.mods.guard = await import(
        `${r}/components/pins/usePinsWordsGuard.ts`
      );
      tab.mods.words = await import(`${r}/lib/pins/wordsGuard.ts`);
      tab.mods.staging = await import(`${r}/lib/pins/staging.ts`);
      tab.mods.events = await import(`${r}/lib/pinEvents.ts`);
      tab.mods.client = await import(`${r}/api/client.ts`);
      try {
        await import(`${r}/hooks/queries/usePins.ts`);
      } catch {
        // The cache writer is optional: the guard swallows its failure.
      }
      await turn();
    }
    enter(null);
    this.r4 = await productBoundsAt(this.tabs[0]!, this.root);
  }

  dispose(): void {
    for (const tab of this.tabs) {
      enter(tab);
      tab.guard?.dispose();
    }
    enter(null);
    uninstallFakeTimers();
    if (this.tabBRoot) rmSync(this.tabBRoot, { recursive: true, force: true });
  }

  tab(name: string): Tab {
    return this.tabs.find(t => t.name === name)!;
  }

  // ── A run ──

  private queryClient = new Proxy(
    {},
    {
      get: (_t, p) =>
        p === "then" ? undefined : () => Promise.resolve(undefined),
    }
  );

  private apiFor(tab: Tab): Any {
    const send = (
      kind: Req["kind"],
      key: string,
      method: string,
      path: string,
      body?: unknown
    ) =>
      new Promise((resolve, reject) => {
        const req: Req = {
          id: ++this.reqId,
          tab,
          kind,
          key,
          method,
          path,
          body,
          sentAt: time.now,
          resolve,
          reject,
        };
        time.activity++;
        if (kind === "off" && this.withhold === tab.name) {
          this.note(
            `${tab.name} off ${key} WITHHELD (the controls' test switch)`
          );
          return;
        }
        if (
          kind === "off" &&
          this.withholdAfterHold === tab.name &&
          tab.net !== "hold" &&
          tab.holdEndedAt !== null
        ) {
          this.note(
            `${tab.name} off ${key} WITHHELD after its hold ended (H-1 control (b)'s switch)`
          );
          return;
        }
        if (kind === "off") this.offSent(tab, key);
        if (kind === "at" && !this.dialogCall) checkRestore(this, tab, key);
        if (tab.net === "hold") req.holdFrom = time.now;
        tab.held.push(req);
      });
    const sid = () => this.session.id;
    return {
      setSessionPinDeadline: (sessionId: string, key: string, body: Any) =>
        send(
          body?.off ? "off" : "at",
          key,
          "PUT",
          `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/deadline`,
          body
        ),
      getSessionPin: (sessionId: string, key: string) =>
        send(
          "get",
          key,
          "GET",
          `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}`
        ),
      getPinById: (pinId: string) =>
        send(
          "byid",
          pinId,
          "GET",
          `/api/pins/by-id/${encodeURIComponent(pinId)}`
        ),
      // Older guards read the session's list; serve it from the node too.
      getSessionPins: () =>
        send(
          "get",
          "*",
          "GET",
          `/api/sessions/${encodeURIComponent(sid())}/pins`
        ),
    };
  }

  async reset(seed: Seed): Promise<void> {
    for (const tab of this.tabs) {
      enter(tab);
      tab.guard?.dispose();
      tab.guard = null;
    }
    enter(null);
    if (this.session) {
      this.world.store.db.run("DELETE FROM session_pins WHERE session_id = ?", [
        this.session.id,
      ]);
    }
    time.timers.clear();
    this.device.map.clear();
    for (const tab of this.tabs) {
      tab.net = "ok";
      tab.frames = "ok";
      tab.asleep = false;
      tab.asleepSince = 0;
      tab.l3Since = null;
      tab.holdEndedAt = null;
      tab.held = [];
      tab.inflight = [];
      tab.frameQueue = [];
      tab.storageEvents = [];
      tab.lastOff.clear();
      tab.learned.clear();
      tab.droppedAt.clear();
      tab.offLog = [];
      tab.offOutcomes = [];
      tab.sleptLong = false;
      tab.window.listeners.clear();
      tab.document.listeners.clear();
      enter(tab);
      tab.mods.words.__resetWordsGuard?.();
      tab.mods.staging.__resetStaging?.();
    }
    enter(null);
    this.seq++;
    // The test world finds sessions by a linear scan, so a long search renews it.
    if (this.seq % 500 === 0) {
      try {
        this.world.store.db.close();
      } catch {
        // Closing is housekeeping only.
      }
      this.world = this.M.world.makePinWorld();
      this.M.world.attachSendMessage(this.world);
      this.session = null;
    }
    time.set(T0 + this.seq * 86_400_000);
    this.startedAt = time.now;
    this.session = this.M.world.activate(
      this.world.addSession(`order-${this.seq}`, "alice")
    );
    this.deadlineState = this.M.deadlines.createPinDeadlineState();
    this.deadlineState.armed = true;
    this.words = new Map(this.tabs.map(t => [t.name, new Map()]));
    this.pinIds = new Map();
    this.repeatsOf = new Map();
    this.armedAt = new Map();
    this.armedBy = new Map();
    this.armedAfresh = new Set();
    this.fieldTokens = new Map();
    this.result = {
      violations: [],
      pruned: null,
      fires: [],
      steps: 0,
      trace: [],
      l3: {},
    };
    this.step = 0;
    this.atRestSeen = new Set();
    this.usedB = false;
    this.lrPending = [];
    this.rec = new AtRestRecorder(
      {
        armed: () =>
          (
            this.world.store.db.query(ARMED_ROWS).all(this.session.id) as Any[]
          ).map(r => ({
            key: r.key,
            pinId: r.pin_id,
            fireAt: Number(r.deadline_at),
            armedAt: this.armedAt.get(r.pin_id),
          })),
        protecting: (key, pinId) => this.protectingWords(key, pinId),
        wordsSince: (tab, w) => this.words.get(tab)?.get(w)?.since,
        tabs: () => this.tabs,
        tab: n => this.tab(n),
        report: v => this.result.violations.push({ ...v, step: this.step }),
        unarmedCause: pinId => unarmedCause(this, pinId),
        fireJudged: (tab, key, at) =>
          this.result.violations.some(
            v =>
              v.kind === "fire-beside-words" &&
              v.key === key &&
              v.at === at &&
              !!v.holders?.some(h => h.tab === tab)
          ),
      },
      this.r4!.repeatMs,
      this.startedAt
    );
    this.nodeEventsSeen = this.world.events.length;
    await this.seed(seed);
    // The tabs mount half a second in, so their 30 s repeats never tie with a whole-second pick.
    time.set(time.now + 500);
    for (const tab of this.tabs) {
      enter(tab);
      tab.guard = tab.mods.guard.createPinsWordsGuard({
        api: this.apiFor(tab),
        queryClient: this.queryClient,
      });
    }
    enter(null);
    await this.settle();
  }

  private content(
    key: string,
    pick: boolean,
    repeats: string[],
    kind?: "dashboard",
    after = "PT1M"
  ): Any {
    const repeatIds = repeats
      .map(k => this.pinIds.get(k)?.at(-1))
      .filter((x): x is string => !!x);
    // Round 10: a dashboard (status live) holds no options and no pick.
    if (kind === "dashboard")
      return this.M.world.pinContent(key, {
        kind: "dashboard",
        title: `D ${key}`,
        plainText: `Status of ${key}.`,
        options: undefined,
        ...(repeatIds.length ? { repeats: repeatIds } : {}),
      });
    return this.M.world.pinContent(key, {
      title: `Q ${key}`,
      plainText: `Q ${key}? A yes, B no.`,
      options: [
        { id: "A", label: "Yes" },
        { id: "B", label: "No" },
      ],
      ...(pick ? { ifUnanswered: { option: "B", after } } : {}),
      ...(repeatIds.length ? { repeats: repeatIds } : {}),
    });
  }

  row(key: string): Any {
    return this.world.store.db
      .query("SELECT * FROM session_pins WHERE session_id = ? AND key = ?")
      .get(this.session.id, key);
  }

  /** Armed: open, a deadline not turned off, and content that still carries a pick (a stale row never fires). */
  private armed(row: Any): boolean {
    if (
      !row ||
      row.status !== "open" ||
      row.deadline_at == null ||
      row.deadline_by === "off"
    )
      return false;
    try {
      return JSON.parse(row.content_json)?.ifUnanswered !== undefined;
    } catch {
      return false;
    }
  }

  private notePinId(key: string): void {
    const pinId = this.row(key)?.pin_id;
    if (typeof pinId !== "string") return;
    const ids = this.pinIds.get(key) ?? [];
    if (ids.at(-1) !== pinId) ids.push(pinId);
    this.pinIds.set(key, ids);
  }

  private async seed(seed: Seed): Promise<void> {
    const at = time.now;
    if (seed.startsWith("cap-"))
      this.fill(
        seed.slice(4) as "plain" | "offs" | "starred",
        at - 10_000,
        499
      );
    if (seed === "k1armed" || seed.startsWith("cap-")) {
      await this.agentPost("k1", true, []);
    } else if (seed === "k1nopick") {
      await this.agentPost("k1", false, []);
    }
  }

  /**
   * Closed filler pins (plain, holding the operator's off, or starred): one
   * real pin, then SQL copies of its row, until the session holds `total`
   * pins, every one newer than the pins before it.
   */
  private fill(
    kind: "plain" | "offs" | "starred",
    at: number,
    count?: number
  ): void {
    const s = this.session;
    const db = this.world.store.db;
    const { n } = db
      .query("SELECT COUNT(*) AS n FROM session_pins WHERE session_id = ?")
      .get(s.id) as { n: number };
    const want = count ?? 500 - n;
    if (want <= 0) return;
    const tag = `f${this.step}x`;
    this.world.pins.upsert(s, this.content(`${tag}0`, false, []), { now: at });
    if (kind === "offs")
      this.world.pins.setDeadline(s, `${tag}0`, { off: true }, at);
    this.world.pins.withdraw(s, `${tag}0`, at);
    if (kind === "starred") this.world.pins.setStarred(s, `${tag}0`, true);
    if (want > 1) {
      const cols = (
        db.query("PRAGMA table_info(session_pins)").all() as Array<{
          name: string;
        }>
      ).map(c => c.name);
      const pick = cols.map(c =>
        c === "key"
          ? `'${tag}' || n.i`
          : c === "pin_id"
            ? `printf('pin-${tag}%0${10 - tag.length}d', n.i)`
            : c === "updated_at" || c === "created_at"
              ? `${c} + n.i`
              : c
      );
      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${want - 1})
         INSERT INTO session_pins (${cols.join(", ")})
         SELECT ${pick.join(", ")} FROM session_pins, n WHERE session_id = ? AND key = '${tag}0'`,
        [s.id]
      );
    }
    this.nodeEventsSeen = this.world.events.length;
  }

  // ── Words, the guard's inputs ──

  private fieldToken(tab: string, key: string): object {
    const id = `${tab}:${key}`;
    let token = this.fieldTokens.get(id);
    if (!token) this.fieldTokens.set(id, (token = {}));
    return token;
  }

  wordsOn(key: string): string[] {
    return this.tabs
      .filter(t => this.words.get(t.name)!.has(key))
      .map(t => t.name);
  }

  /** Every pin ID a pin's posts named, transitively. */
  private replaced(pinId: string): Set<string> {
    const out = new Set<string>();
    const stack = [pinId];
    while (stack.length) {
      const id = stack.pop()!;
      for (const next of this.repeatsOf.get(id) ?? []) {
        if (!out.has(next)) {
          out.add(next);
          stack.push(next);
        }
      }
    }
    return out;
  }

  /** The worded keys whose words protect `key`'s pin (its own, or a pin it replaces). */
  protectingWords(key: string, pinId: string | undefined): string[] {
    const hits: string[] = [];
    const replaced = pinId ? this.replaced(pinId) : new Set<string>();
    for (const tab of this.tabs) {
      for (const worded of this.words.get(tab.name)!.keys()) {
        if (
          worded === key ||
          (this.pinIds.get(worded) ?? []).some(id => replaced.has(id))
        ) {
          if (!hits.includes(worded)) hits.push(worded);
        }
      }
    }
    return hits;
  }

  /** Round 10 (C2): L-3 excuses this tab, from now on. */
  private l3(tab: Tab, why: string): void {
    if (tab.l3Since !== null) return;
    tab.l3Since = time.now;
    (this.result.l3 ??= {})[tab.name] = {
      at: time.now - this.startedAt,
      why,
    };
    this.note(`L-3 for tab ${tab.name}: ${why}`);
  }

  /**
   * H-1: a tab's network mode. A new hold stamps every request still out with
   * the instant its wait under this hold began; leaving a hold is noted for
   * control (b)'s switch.
   */
  private setNet(tab: Tab, mode: Tab["net"]): void {
    if (mode === "hold" && tab.net !== "hold")
      for (const r of [...tab.held, ...tab.inflight.map(i => i.req)])
        r.holdFrom = time.now;
    if (mode !== "hold" && tab.net === "hold") tab.holdEndedAt = time.now;
    tab.net = mode;
  }

  /** H-1: the guard's `wordsOn`: its own words on `key`, or a link from `key` to its own words. */
  private owesOff(tab: Tab, key: string): boolean {
    const mine = this.words.get(tab.name);
    if (!mine) return false;
    if (mine.has(key)) return true;
    const link = this.session
      ? tab.mods.words.linkedWords?.(this.session.id, key)
      : undefined;
    return typeof link === "string" && mine.has(link);
  }

  // ── The node's side ──

  private captureFrames(): void {
    // G: a turn-off is noted the instant the node makes it, before its frames go out.
    this.rec.node(time.now);
    const events = this.world.events as Any[];
    for (; this.nodeEventsSeen < events.length; this.nodeEventsSeen++) {
      const e = events[this.nodeEventsSeen];
      if (e?.type !== "pin-changed" || e.sessionId !== this.session.id)
        continue;
      const frame: Frame = {
        sessionId: e.sessionId,
        key: e.key,
        change: e.change,
        revision: e.revision,
        status: e.status,
        at: time.now,
      };
      if (!this.framesWithheld)
        for (const tab of this.tabs) tab.frameQueue.push(frame);
      this.note(
        `frame ${e.key} ${e.change} r${e.revision} ${e.status}${this.framesWithheld ? " WITHHELD (the controls' frame switch)" : ""}`
      );
      time.activity++;
    }
  }

  private noteArm(key: string, before: Any): void {
    const after = this.row(key);
    if (!this.armed(before) && this.armed(after)) {
      this.armedAt.set(after.pin_id, time.now);
      this.armedBy.set(after.pin_id, "node");
      // BH1 (Matt's words): the agent asks again a pin that had closed.
      if (
        before?.pin_id === after.pin_id &&
        before.status !== "open" &&
        before.status !== "live"
      )
        this.armedAfresh.add(after.pin_id);
      else this.armedAfresh.delete(after.pin_id);
    }
  }

  async agentPost(
    key: string,
    pick: boolean,
    repeats: string[],
    kind?: "dashboard",
    after?: string
  ): Promise<void> {
    const before = this.row(key);
    const content = this.content(key, pick, repeats, kind, after);
    const out = this.world.pins.upsert(this.session, content, {
      now: time.now,
      reopen: true,
    });
    if (out && "capped" in out && out.capped === "total") this.checkCapped(key);
    this.notePinId(key);
    const pinId = this.row(key)?.pin_id;
    if (pinId) {
      // What a pin replaces: every pin ID its posts have named (round 9, F: a
      // post that leaves a name out keeps it).
      const ever = new Set<string>(
        before?.pin_id === pinId ? (this.repeatsOf.get(pinId) ?? []) : []
      );
      for (const id of content.repeats ?? []) ever.add(id);
      this.repeatsOf.set(pinId, ever);
    }
    this.noteArm(key, before);
    // A create's supersede can close another pin; the agent's post arms nothing else.
    this.captureFrames();
  }

  private checkCapped(key: string): void {
    const closed = this.world.store.db
      .query(
        "SELECT COUNT(*) AS n, SUM(CASE WHEN deadline_by = 'off' THEN 1 ELSE 0 END) AS offs FROM session_pins WHERE session_id = ? AND status NOT IN ('open', 'live') AND starred = 0"
      )
      .get(this.session.id) as { n: number; offs: number | null };
    if (closed.n > 0) {
      this.result.violations.push({
        kind: "capped-by-offs",
        at: time.now,
        step: this.step,
        key,
        detail: `the create of ${key} was refused (capped total) with ${closed.n} closed unstarred pins, ${closed.offs ?? 0} holding the off`,
      });
    }
  }

  private async nodeTick(): Promise<void> {
    const due = this.world.store.db
      .query(
        "SELECT key, pin_id FROM session_pins WHERE session_id = ? AND status = 'open' AND deadline_at IS NOT NULL AND deadline_at <= ? AND (deadline_by IS NULL OR deadline_by != 'off')"
      )
      .all(this.session.id, time.now) as Array<{ key: string; pin_id: string }>;
    if (due.length === 0) return;
    enter(null);
    await this.M.deadlines.runPinDeadlineTick({
      engine: this.world.engine,
      state: this.deadlineState,
      now: () => time.now,
      getTimeZone: async () => "UTC",
      random: () => 0.5,
    });
    for (const { key, pin_id } of due) {
      const row = this.row(key);
      if (row && row.status !== "open") {
        this.note(`FIRE ${key}`);
        this.result.fires.push({ key, at: time.now });
        checkFire(this, key, pin_id);
      }
    }
    const was = this.rec.cause;
    this.rec.cause = { by: "tick" };
    this.captureFrames();
    this.rec.cause = was;
  }

  // ── The network and frames ──

  private async deliver(req: Req): Promise<{ status: number; text: string }> {
    enter(null);
    const res = await this.app.request(req.path, {
      method: req.method,
      headers: { "content-type": "application/json" },
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
    });
    const text = await res.text();
    req.ranAt = time.now;
    // The chain check's attribution by path: what this request changed is its own.
    const was = this.rec.cause;
    this.rec.cause = {
      by: "request",
      tab: req.tab.name,
      kind: req.kind,
      key: req.key,
    };
    this.captureFrames();
    this.rec.observe(this.result.fires, req, time.now);
    this.rec.cause = was;
    if (req.kind === "off")
      req.tab.offLog.push({ key: req.key, at: time.now, what: "landed" });
    if (req.kind === "at" && res.status < 300) {
      // A restore that landed armed the pick.
      const row = this.row(req.key);
      if (this.armed(row)) {
        this.armedAt.set(row.pin_id, time.now);
        this.armedBy.set(row.pin_id, req.tab.name);
        this.rec.restoreLanded(Number(row.deadline_at), time.now);
      }
    }
    return { status: res.status, text };
  }

  private note(line: string): void {
    if (this.tracing)
      this.result.trace.push(
        `${((time.now - this.startedAt) / 1000).toFixed(1)}s ${line}`
      );
  }

  private async answer(
    req: Req,
    out: { status: number; text: string } | null,
    failWith?: number
  ): Promise<void> {
    const tab = req.tab;
    this.note(
      `${tab.name} ${req.method} ${req.kind} ${req.key}${req.kind === "at" ? JSON.stringify(req.body) : ""} -> ${out ? `${out.status} ${out.text.slice(0, 160)}` : `failed ${failWith}`}`
    );
    enter(tab);
    const ApiError = tab.mods.client.ApiError;
    if (req.kind === "off")
      this.offAnswered(tab, req.key, !!out && out.status < 300);
    if (req.kind === "off" && out && out.status < 300) {
      try {
        for (const r of (JSON.parse(out.text)?.reAsks ?? []) as Array<{
          key: string;
        }>) {
          const offs = tab.learned.get(r.key) ?? new Set<string>();
          offs.add(req.key);
          tab.learned.set(r.key, offs);
        }
      } catch {
        // An answer with no body names no re-ask.
      }
    }
    if (out && out.status < 300) {
      // G: an answer the node made after a turn-off carries that pin's state.
      if (req.ranAt !== undefined && req.kind !== "byid" && req.key !== "*") {
        this.rec.seen(tab.name, req.key, req.ranAt, time.now);
        try {
          for (const r of (JSON.parse(out.text)?.reAsks ?? []) as Array<{
            pin?: { key?: string };
            key?: string;
          }>) {
            const k = r.pin?.key ?? r.key;
            if (k) this.rec.seen(tab.name, k, req.ranAt, time.now);
          }
        } catch {
          // An answer with no body names no re-ask.
        }
      }
      req.resolve(JSON.parse(out.text));
    } else if (out) {
      let code: string | undefined;
      try {
        code = JSON.parse(out.text)?.code;
      } catch {
        code = undefined;
      }
      req.reject(
        new ApiError(
          `HTTP ${out.status}: ${out.text}`,
          out.status,
          typeof code === "string" ? code : undefined,
          out.text || undefined
        )
      );
    } else {
      const status = failWith ?? 503;
      req.reject(
        new ApiError(
          `HTTP ${status}: unavailable`,
          status,
          undefined,
          '{"error":"unavailable"}'
        )
      );
    }
    time.activity++;
    await this.drainTab(tab);
  }

  /** An off for these words left the page: ER3's window is open until its answer. */
  private offSent(tab: Tab, key: string): void {
    const mark = (ep: WordsEpisode | undefined) => {
      if (ep) ep.sent = true;
    };
    mark(this.words.get(tab.name)!.get(key));
    const link = tab.mods.words.linkedWords?.(this.session.id, key);
    if (typeof link === "string") mark(this.words.get(tab.name)!.get(link));
  }

  /**
   * An off for these words got its answer: ER3's window ("before the first off
   * call lands") is over, whatever the answer said (a failure shows the line).
   */
  private offAnswered(tab: Tab, key: string, landed: boolean): void {
    const mark = (ep: WordsEpisode | undefined) => {
      if (!ep) return;
      ep.answered = true;
      if (landed) ep.landed = true;
    };
    mark(this.words.get(tab.name)!.get(key));
    // A re-ask's off counts for the words it was linked to.
    const link = tab.mods.words.linkedWords?.(this.session.id, key);
    if (typeof link === "string") mark(this.words.get(tab.name)!.get(link));
  }

  /** L-3: two failed offs in a row for one pin from one tab inside a minute are outside the search. */
  private noteOffOutcome(req: Req, failed: boolean, lost = false): void {
    if (req.kind !== "off") return;
    req.tab.offOutcomes.push({
      key: req.key,
      at: time.now,
      how: lost ? "lost" : failed ? "failed" : "ok",
      sentAt: req.sentAt,
      ...(req.holdFrom !== undefined ? { heldFrom: req.holdFrom } : {}),
    });
    const last = req.tab.lastOff.get(req.key);
    // Round 10 (C2): L-3 excuses this tab only, from now on. A lost answer
    // counts as a failed off here, as before (kept unchanged, a note).
    if (failed && last?.failed && req.sentAt - last.at < 60_000)
      this.l3(req.tab, `two failed offs in a row on ${req.key}`);
    req.tab.lastOff.set(req.key, { at: req.sentAt, failed });
    if (failed)
      req.tab.offLog.push({ key: req.key, at: time.now, what: "failed" });
  }

  private async drainTab(tab: Tab): Promise<void> {
    enter(tab);
    for (let i = 0; i < 50; i++) {
      const before = time.activity;
      await turn();
      await turn();
      if (time.activity === before) break;
    }
  }

  /** Move held requests, frames and storage events along per each tab's modes, until nothing moves. */
  async settle(): Promise<void> {
    for (let round = 0; round < 200; round++) {
      let moved = false;
      for (const tab of this.tabs) {
        if (!tab.asleep && tab.storageEvents.length) {
          const events = tab.storageEvents.splice(0);
          enter(tab);
          for (const e of events) tab.window.dispatchEvent(e);
          await this.drainTab(tab);
          moved = true;
        }
        if (!tab.asleep && tab.net !== "hold" && tab.held.length) {
          const req = tab.held.shift()!;
          moved = true;
          if (tab.net === "ok") {
            const out = await this.deliver(req);
            this.noteOffOutcome(req, false);
            await this.answer(req, out);
          } else if (tab.net === "fail") {
            this.noteOffOutcome(req, true);
            await this.answer(req, null, 503);
          } else if (tab.net === "unsupported") {
            this.noteOffOutcome(req, true);
            await this.answer(req, {
              status: 501,
              text: '{"error":"The session\'s node cannot change automatic picks yet","code":"pin_deadline_unsupported"}',
            });
          } else if (tab.net === "lose") {
            await this.deliver(req);
            this.noteOffOutcome(req, true, true);
            await this.answer(req, null, 502);
          }
        }
        if (tab.frameQueue.length && (tab.asleep || tab.frames === "drop")) {
          for (const f of tab.frameQueue) tab.droppedAt.set(f.key, time.now);
          tab.frameQueue = [];
        } else if (tab.frameQueue.length && tab.frames === "ok") {
          const frames = tab.frameQueue.splice(0);
          enter(tab);
          for (const f of frames) {
            this.rec.seen(tab.name, f.key, f.at ?? time.now, time.now);
            tab.mods.events.publishPinChange(f);
          }
          await this.drainTab(tab);
          moved = true;
        }
      }
      if (!moved) break;
    }
    this.rec.observe(this.result.fires, null, time.now);
    enter(null);
  }

  // ── Time ──

  private nextDue(): number | null {
    const r = this.world.store.db
      .query(
        "SELECT MIN(deadline_at) AS at FROM session_pins WHERE session_id = ? AND status = 'open' AND deadline_at IS NOT NULL AND (deadline_by IS NULL OR deadline_by != 'off') AND json_extract(content_json, '$.ifUnanswered') IS NOT NULL"
      )
      .get(this.session.id) as { at: number | null };
    return r?.at ?? null;
  }

  private nextTimer(limit: number): FakeTimer | null {
    let best: FakeTimer | null = null;
    for (const t of time.timers.values()) {
      if (t.at > limit) continue;
      const tab = t.ctx === "node" ? null : this.tab(t.ctx);
      if (tab?.asleep) continue;
      if (!best || t.at < best.at || (t.at === best.at && t.id < best.id))
        best = t;
    }
    return best;
  }

  private async fire(t: FakeTimer): Promise<void> {
    if (t.every) t.at += t.every;
    else time.timers.delete(t.id);
    const tab = t.ctx === "node" ? null : this.tab(t.ctx);
    enter(tab);
    try {
      t.fn(...t.args);
    } catch {
      // The page's own failure.
    }
    if (tab) await this.drainTab(tab);
    await this.settle();
  }

  async advance(ms: number): Promise<void> {
    const target = time.now + ms;
    for (let i = 0; i < 10_000; i++) {
      const due = this.nextDue();
      const timer = this.nextTimer(target);
      const at = Math.min(due ?? Infinity, timer?.at ?? Infinity);
      if (at > target) break;
      if (at > time.now) time.set(at);
      if (due !== null && due <= time.now && (!timer || due <= timer.at)) {
        await this.nodeTick();
        await this.settle();
        if (this.nextDue() === due) {
          // Waiting (backoff): move on past it.
          time.set(time.now + 1);
        }
        continue;
      }
      if (timer) await this.fire(timer);
    }
    if (time.now < target) time.set(target);
    await this.settle();
  }

  // ── Events ──

  async apply(e: PinEvent): Promise<void> {
    this.step++;
    this.note(`== ${label(e)}`);
    // What the event itself changes at the node, before any request it leads to is delivered.
    this.rec.cause = { by: "event", what: label(e), step: this.step };
    const sid = this.session.id;
    const s = this.session;
    switch (e.op) {
      case "type": {
        const tab = this.tab(e.tab);
        if (e.tab === "B") this.usedB = true;
        if (!this.words.get(e.tab)!.has(e.key)) {
          this.words.get(e.tab)!.set(e.key, {
            since: time.now,
            landed: false,
            answered: false,
            sent: false,
          });
        }
        enter(tab);
        tab.mods.words.noteFieldWords(
          sid,
          e.key,
          this.fieldToken(e.tab, e.key),
          true
        );
        await this.drainTab(tab);
        break;
      }
      case "clear": {
        const tab = this.tab(e.tab);
        this.words.get(e.tab)!.delete(e.key);
        enter(tab);
        tab.mods.words.noteFieldWords(
          sid,
          e.key,
          this.fieldToken(e.tab, e.key),
          false
        );
        await this.drainTab(tab);
        break;
      }
      case "post":
        enter(null);
        await this.agentPost(e.key, e.pick, e.repeats, e.kind, e.after);
        break;
      case "submit": {
        // Round 10: the operator's Submit answers each open pin this tab holds
        // words on (at the node at once) and clears those words.
        const tab = this.tab(e.tab);
        for (const k of [...this.words.get(e.tab)!.keys()]) {
          if (this.row(k)?.status !== "open") continue;
          enter(null);
          this.world.pins.answer(s, k, {
            option: "A",
            by: "operator",
            via: "pins",
          });
          this.captureFrames();
          this.words.get(e.tab)!.delete(k);
          enter(tab);
          tab.mods.words.noteFieldWords(
            sid,
            k,
            this.fieldToken(e.tab, k),
            false
          );
        }
        await this.drainTab(tab);
        break;
      }
      case "withdraw":
        enter(null);
        this.world.pins.withdraw(s, e.key, time.now);
        this.captureFrames();
        break;
      case "reopen": {
        enter(null);
        const before = this.row(e.key);
        this.world.pins.reopen(s, e.key, time.now);
        this.noteArm(e.key, before);
        this.captureFrames();
        break;
      }
      case "dismiss":
        enter(null);
        this.world.pins.dismiss(s, e.key, time.now);
        this.captureFrames();
        break;
      case "net":
        this.setNet(this.tab(e.tab), e.mode);
        break;
      case "release": {
        const tab = this.tab(e.tab);
        const req = tab.held.shift();
        if (req) {
          const out = await this.deliver(req);
          this.noteOffOutcome(req, false);
          // The frames a released request raised reach the page before its answer.
          if (tab.frames === "ok" && !tab.asleep) {
            const frames = tab.frameQueue.splice(0);
            enter(tab);
            for (const f of frames) {
              this.rec.seen(tab.name, f.key, f.at ?? time.now, time.now);
              tab.mods.events.publishPinChange(f);
            }
            await this.drainTab(tab);
          }
          await this.answer(req, out);
        }
        break;
      }
      case "reach": {
        const tab = this.tab(e.tab);
        const req = tab.held.shift();
        if (req) tab.inflight.push({ req, out: await this.deliver(req) });
        break;
      }
      case "land": {
        const tab = this.tab(e.tab);
        const next = tab.inflight.shift();
        if (next) {
          this.noteOffOutcome(next.req, false);
          await this.answer(next.req, next.out);
        }
        break;
      }
      case "fill":
        this.fill(e.kind, time.now);
        break;
      case "dialog": {
        // The deadline dialog's own call, outside the guard (its gate is the caller's).
        const tab = this.tab(e.tab);
        enter(tab);
        const api = this.apiFor(tab);
        this.dialogCall = true;
        void api
          .setSessionPinDeadline(
            sid,
            e.key,
            e.on
              ? { at: new Date(time.now + (e.leadMs ?? 61_000)).toISOString() }
              : { off: true }
          )
          .catch(() => undefined);
        this.dialogCall = false;
        await this.drainTab(tab);
        break;
      }
      case "trim":
        // The prompt-pin trim (#6455) through the service, so its frames go out.
        enter(null);
        this.world.pins.trimClosedByPrefix(s, e.key, 0);
        this.captureFrames();
        break;
      case "evict":
        // A row gone with no event, as an eviction at the cap leaves it.
        this.world.store.db.run(
          "DELETE FROM session_pins WHERE session_id = ? AND key = ?",
          [sid, e.key]
        );
        break;
      case "frames":
        this.tab(e.tab).frames = e.mode;
        break;
      case "sweep": {
        const tab = this.tab(e.tab);
        enter(tab);
        tab.window.dispatchEvent({ type: "hapi:sseConnected" });
        await this.drainTab(tab);
        break;
      }
      case "sleep": {
        const tab = this.tab(e.tab);
        tab.asleep = true;
        tab.asleepSince = time.now;
        tab.document.visibilityState = "hidden";
        break;
      }
      case "wake": {
        const tab = this.tab(e.tab);
        if (time.now - tab.asleepSince >= 90_000) tab.sleptLong = true;
        tab.asleep = false;
        tab.document.visibilityState = "visible";
        // Overdue timers run once on resume; an interval keeps its period from now.
        for (const t of time.timers.values()) {
          if (t.ctx === tab.name && t.at < time.now) t.at = time.now;
        }
        enter(tab);
        tab.window.dispatchEvent({ type: "pageshow" });
        tab.document.dispatchEvent({ type: "visibilitychange" });
        await this.drainTab(tab);
        break;
      }
      case "wait":
        await this.advance(e.ms);
        break;
    }
    await this.settle();
    checkAtRest(this);
    // Holds longer than a minute are L-3's shape (an off that does not land),
    // by H-1's one definition of held (`heldOn`, any pin).
    for (const tab of this.tabs) {
      const held = heldOn(tab, null, time.now, null);
      if (held && !tab.asleep && time.now - held.from >= 60_000)
        this.l3(tab, "held a minute (its network holding, a turn-off out)");
    }
  }

  /**
   * The benign future: every tab awake, the network and frames working, the
   * words standing, time running to past every armed pick.
   */
  async closure(): Promise<void> {
    this.rec.cause = { by: "event", what: "closure", step: this.step };
    for (const tab of this.tabs) {
      if (tab.asleep) await this.apply({ op: "wake", tab: tab.name });
      this.setNet(tab, "ok");
      tab.frames = "ok";
    }
    await this.settle();
    // Long enough for a restored pick (15 minutes, `restoredPickAt`) to fire.
    for (let i = 0; i < 40; i++) {
      await this.advance(30_000);
      if (this.nextDue() === null) break;
    }
    // G (round 10): on past every turn-off's 30 s, so each tab is judged on it.
    for (let i = 0; i < 10; i++) {
      const until = this.rec.pendingUntil();
      if (until === null) break;
      if (until > time.now) await this.advance(until - time.now);
      else await this.settle();
    }
  }

  /** `run`, telling `before` the state the events reached before the closure runs. */
  async runWith(
    seed: Seed,
    events: PinEvent[],
    before: (st: ReturnType<PinOrderHarness["state"]>) => void
  ): Promise<RunResult> {
    return this.run(seed, events, { before });
  }

  async run(
    seed: Seed,
    events: PinEvent[],
    opts: {
      closure?: boolean;
      trace?: boolean;
      before?: (st: ReturnType<PinOrderHarness["state"]>) => void;
      /** A walk: after the events, ask for one more until it answers null (it may grow `events`). */
      choose?: (st: ReturnType<PinOrderHarness["state"]>) => PinEvent | null;
      /** The R1 must-fail's test-only switch: withhold this tab's turn-offs (controls test only). */
      withhold?: string;
      /** G's must-fail switch (round 10): the node's frames reach no tab (controls test only). */
      withholdFrames?: boolean;
      /** H-1 control (b)'s switch: this tab's offs once its hold has ended are withheld (controls test only). */
      withholdAfterHold?: string;
    } = {}
  ): Promise<RunResult> {
    this.tracing = opts.trace === true;
    if (
      (opts.withhold || opts.withholdFrames || opts.withholdAfterHold) &&
      process.env.PIN_ORDER_CONTROLS !== "1"
    )
      throw new Error("the withhold switches are for the controls test only");
    try {
      // Round 10 (C2): L-3 no longer ends a run; it excuses one tab (`l3`).
      this.framesWithheld = opts.withholdFrames === true;
      await this.reset(seed);
      this.withhold = opts.withhold ?? null;
      if (this.withhold) this.result.withheld = this.withhold;
      this.withholdAfterHold = opts.withholdAfterHold ?? null;
      if (this.withholdAfterHold)
        this.result.withheldAfterHold = this.withholdAfterHold;
      if (this.framesWithheld) this.result.framesWithheld = true;
      for (const e of events) await this.apply(e);
      while (opts.choose) {
        const next = opts.choose(this.state());
        if (!next) break;
        events.push(next);
        await this.apply(next);
      }
      if (opts.before) opts.before(this.state());
      if (opts.closure !== false) {
        this.note("== closure");
        await this.closure();
      }
      settleLR(this);
      this.rec.settle(time.now);
      this.result.r5 = this.rec.r5;
      this.result.r6 = this.rec.r6;
      const spans: Record<string, number> = {};
      for (const x of this.rec.spans) spans[x.how!] = (spans[x.how!] ?? 0) + 1;
      this.result.spans = spans;
      const offs: Record<string, number> = {};
      for (const t of this.rec.turnOffs)
        for (const [tab, x] of Object.entries(t.tabs)) {
          const k = `${tab}: ${x.result ?? "unjudged"}`;
          offs[k] = (offs[k] ?? 0) + 1;
        }
      this.result.turnOffs = offs;
    } catch (error) {
      this.result.violations.push({
        kind: "harness-error",
        at: time.now,
        step: this.step,
        key: "",
        detail: String((error as Error)?.stack ?? error).slice(0, 600),
      });
    }
    this.withhold = null;
    this.framesWithheld = false;
    this.withholdAfterHold = null;
    this.result.steps = this.step;
    enter(null);
    return this.result;
  }

  // ── What the search may do next ──

  state(): {
    keys: Map<string, Any>;
    words: Map<string, Set<string>>;
    usedB: boolean;
    tabs: Tab[];
  } {
    const keys = new Map<string, Any>();
    for (const r of this.world.store.db
      .query(
        "SELECT key, status, deadline_at, deadline_by, closure_json, repeats_json FROM session_pins WHERE session_id = ? AND key NOT LIKE 'f%'"
      )
      .all(this.session.id) as Any[]) {
      keys.set(r.key, r);
    }
    const words = new Map<string, Set<string>>();
    for (const [tab, m] of this.words) words.set(tab, new Set(m.keys()));
    return { keys, words, usedB: this.usedB, tabs: this.tabs };
  }
}
