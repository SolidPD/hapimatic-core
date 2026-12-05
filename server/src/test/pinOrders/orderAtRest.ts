// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 9 FX1: the board-26 PM's rules for every pick armed beside
 * standing words and every fire beside them.
 *
 * R1, PER HOLDER (board-26, 2026-11-30T20:38Z, the last change to the check):
 * a SPAN is one tab holding words on a pin that an armed pick protects (the
 * protecting set recomputed at each instant, as detection does), while that
 * tab carries no R3 fault. It begins at the later of the pick's arming and
 * that tab's words (and of the end of the tab's last fault). It ends when the
 * node has the pick off, when that tab's words go, when that tab takes an R3
 * fault, or when the pick fires. Every span that ends any way but a fire is at
 * most 30 s long; a span past 30 s is a stop. A span that ends in a fire is
 * not judged here: the fire goes to R3 as before, so this check can neither
 * hide a fire nor excuse one.
 * R2, causes are labels: an armed-at-rest state is counted under its cause.
 * R3, an at-rest cause never excuses a fire: a fire is admitted only when a
 * holder's turn-off was lost, failed, held or asleep before it, or under the
 * windows round 9 ruled (ER3, BH1, E).
 * R4, the bound rests on the product's numbers, read from the loaded product.
 * R5, each run prints its longest span, smallest restore-to-fire gap and
 * smallest margin between a span's end by turn-off and that pick's fire time
 * (under 29 s: a stop).
 * R6, per tab: the time a tab holds words beside an armed pick while it
 * carries an R3 fault is counted under that fault's cause, and printed.
 *
 * Round 10 (claudedocs/.wk-6994/r10/design-r10-v2.md section 3, and the Pins
 * PM's addition of 2026-12-01 18:18Z):
 * C1, a fire is judged at its instant, per tab: every tab holding words on a
 * pin the firing pick protects must carry, at that instant, a fault of its own
 * (`faultCarried`: asleep, L-3, held by H-1's one definition, its last off
 * on them lost or failed; or its own ER3, E or BH1 window), or the
 * fire is a stop. A span ended by a fire is judged by that rule (`close`
 * checks the fire's own verdict named its tab). Nothing is borrowed from
 * another tab or from a fault that has cleared.
 * C2, L-3 per tab: it excuses only the tab that had two failed offs on one pin
 * inside a minute (or was held a minute, by H-1), from that instant on, as a fault
 * of its own ("L-3"); nothing recorded before it is dropped.
 * C3, one "held" for R1 and R3 (H-1 below); R4 takes the shortest pick of
 * the dialog, the agent's duration rule and the restore floor; BH1 is Matt's
 * words (a pin that had closed and that the agent asks again while the app
 * sleeps arms afresh); "node off" is "unarmed at the node: <cause>"; R5's
 * margins are taken on the cause "off" only.
 * G, a checked property beside the invariant: whenever the node turns a pick
 * off (an armed pick's deadline set off), every tab without a fault of its own
 * in the next 30 s (asleep, its frames or network not ok, a frame for that pin
 * dropped, L-3) shows it off within 30 s: a frame for that pin, or an answer
 * carrying that pin, that the node made after the turn-off, reaches the tab.
 * A turn-off unseen past 30 s is a stop.
 * H-1 (board-26, 2026-12-02; Q3, shape H): "held" is judged per tab at the
 * instant of the event: that tab's network is holding at that instant AND
 * that tab has a turn-off for the protected pins pending, queued or in flight
 * (`heldOn`). One definition for R1, C1 and L-3's held minute. Nothing is
 * borrowed from another tab or from a hold that has ended.
 */
import { readFileSync } from "node:fs";
import type { Req, Tab, Violation } from "./orderWorld";

/** A restore beside words: whether it was G (no off answer told the tab the link). */
export type RestoreRecord = {
  pinId: string;
  tab: string;
  at: number;
  g: boolean;
};

/** R3's faults, the only ones that end a span (round 10, C2: L-3 per tab is one). */
export type FaultCause = "lost" | "failed" | "held" | "asleep" | "L-3";

/** How a span ended: the four endings of R1, or still open when the run ended. */
export type SpanEnd =
  /** Round 10 (C3 iv): the pick no longer armed at the node, by its cause (off, withdraw, supersede, answer, ...). */
  | `unarmed at the node: ${string}`
  | "words gone"
  | "fault"
  | "fire"
  | "open at the run's end";

/**
 * How a span began: at the pick's arming beside the words, at the tab's words
 * beside the armed pick, at the end of the tab's fault, or when the
 * protecting set grew to take the tab's words in.
 */
export type SpanStart = "arming" | "words" | "fault cleared" | "set grew";

/** One holder tab's span beside one armed pick (R1 per holder). */
export type Span = {
  tab: string;
  key: string;
  pinId: string;
  begin: number;
  beganAt: SpanStart;
  end: number | null;
  how: SpanEnd | null;
  fault?: FaultCause;
  /** The pick's fire time, as last seen while it was armed. */
  fireAt: number;
  /** The pick's key and the keys whose words protect it, as last seen. */
  concerns: string[];
  /** Index into the tab's off outcomes when the span opened: later ones can end it. */
  outIdx: number;
};

/** A holder tab's time beside an armed pick while it carries an R3 fault (R6). */
type FaultSegment = {
  tab: string;
  key: string;
  pinId: string;
  from: number;
  cause: FaultCause;
};

/** R5, per run. */
export type R5 = {
  /** The longest span judged by R1 (every ending but a fire). */
  longestSpanMs: number;
  longestSpanKey: string;
  minRestoreGapMs: number | null;
  /**
   * The smallest margin between a span's end by turn-off ("unarmed at the
   * node: off") and that pick's fire time, over spans that began at the arming
   * or when the protecting set grew (the cases R4's bound covers); a stop
   * under 29 s.
   */
  minMarginMs: number | null;
  /** The same margin over every span that ended by turn-off (printed, never a stop). */
  minMarginAnyMs: number | null;
};

/** R6 per tab: milliseconds and segments under each fault's cause. */
export type R6 = Record<string, Record<string, { ms: number; n: number }>>;

/** R4: the product's numbers the bound rests on, read from the modules each tab loaded. */
export type R4 = {
  repeatMs: number;
  /** Round 10 (C3 ii): the shortest of the three paths that set a pick time. */
  shortestPickMs: number;
  /** The deadline dialog's minimum lead (`PIN_DEADLINE_MIN_LEAD_MS`). */
  dialogMinMs: number;
  /** The shortest `ifUnanswered.after` the agent's duration rule admits (`isPlausibleDeadline`). */
  agentMinMs: number;
  restoreFloorMs: number;
  lines: string[];
};

function lineOf(path: string, name: string, form = "export const"): string {
  const n = readFileSync(path, "utf8")
    .split("\n")
    .findIndex(l => l.includes(`${form} ${name}`));
  return `${path.replace(/^.*?\/(web|shared)\//, "$1/")}:${n + 1}`;
}

/**
 * Round 10 (C3 ii): the shortest pick the agent's duration rule admits, read
 * by asking the loaded schema itself for the smallest whole-minute duration
 * it accepts (its regex admits days, hours and minutes only).
 */
function agentMinPickMs(shared: Record<string, unknown>): number {
  const schema = shared.PinIfUnansweredSchema as
    | { safeParse: (x: unknown) => { success: boolean } }
    | undefined;
  const ms = shared.pinDeadlineAfterMs as ((a: string) => number) | undefined;
  if (!schema || !ms)
    throw new Error("R4: the product has no PinIfUnansweredSchema");
  for (let m = 0; m <= 60; m++) {
    const after = `PT${m}M`;
    if (schema.safeParse({ option: "B", after }).success) return ms(after);
  }
  throw new Error("R4: no duration up to PT60M is admitted");
}

/**
 * R4. Fails loudly when the product's numbers let a pick fire sooner after
 * arming than the repeat arrives: the shortest pick and the restore floor must
 * each be later than the repeat, and the page's and the node's minimum lead equal.
 */
export function productBounds(
  guard: Record<string, unknown>,
  words: Record<string, unknown>,
  shared: Record<string, unknown>,
  paths: { guard: string; words: string; shared: string }
): R4 {
  const num = (m: Record<string, unknown>, n: string) => {
    const x = m[n];
    if (typeof x !== "number") throw new Error(`R4: the product has no ${n}`);
    return x;
  };
  const repeatMs = num(guard, "WORDS_OFF_REPEAT_MS");
  const pageLead = num(words, "PICK_MIN_LEAD_MS");
  const nodeLead = num(shared, "PIN_DEADLINE_MIN_LEAD_MS");
  const margin = num(words, "UNDO_RESTORE_MARGIN_MS");
  const late = num(words, "PICK_LATE_NOTICE_MS");
  const restoreFloorMs = Math.min(pageLead + margin, late);
  const agentMinMs = agentMinPickMs(shared);
  const shortestPickMs = Math.min(nodeLead, agentMinMs, restoreFloorMs);
  const lines = [
    `WORDS_OFF_REPEAT_MS ${repeatMs} (${lineOf(paths.guard, "WORDS_OFF_REPEAT_MS")})`,
    `PIN_DEADLINE_MIN_LEAD_MS ${nodeLead} (${lineOf(paths.shared, "PIN_DEADLINE_MIN_LEAD_MS")})`,
    `PICK_MIN_LEAD_MS ${pageLead} (${lineOf(paths.words, "PICK_MIN_LEAD_MS")})`,
    `restore floor min(${pageLead} + UNDO_RESTORE_MARGIN_MS ${margin} (${lineOf(paths.words, "UNDO_RESTORE_MARGIN_MS")}), PICK_LATE_NOTICE_MS ${late} (${lineOf(paths.words, "PICK_LATE_NOTICE_MS")})) = ${restoreFloorMs}`,
    `agent's shortest pick ${agentMinMs} (isPlausibleDeadline, ${lineOf(paths.shared, "isPlausibleDeadline", "function")})`,
    `shortest pick min(dialog ${nodeLead}, agent ${agentMinMs}, restore floor ${restoreFloorMs}) = ${shortestPickMs}`,
  ];
  if (pageLead !== nodeLead)
    throw new Error(
      `R4: the page's lead ${pageLead} is not the node's ${nodeLead}`
    );
  if (!(shortestPickMs > repeatMs))
    throw new Error(
      `R4: a pick can fire before the repeat arrives: ${lines.join("; ")}`
    );
  return {
    repeatMs,
    shortestPickMs,
    dialogMinMs: nodeLead,
    agentMinMs,
    restoreFloorMs,
    lines,
  };
}

/** R2: an at-rest state's cause, as a label. */
export function atRestCause(
  v: Violation,
  by: string | undefined,
  restores: RestoreRecord[],
  pinId: string,
  armedAt: number | undefined
): string {
  if (v.accepted) return `accepted: ${v.accepted.split(" (")[0]}`;
  if (v.family?.length) return `holder ${v.family[0]}`;
  if (v.excluded === "QL1") return "Q-L1 at rest";
  if (v.excluded === "I") return "lost frame";
  if (v.excluded === "H") return "held read";
  if (v.excluded === "K") return "woken mark";
  if (!by || by === "node" || armedAt === undefined)
    return "armed by the agent";
  const r = restores
    .filter(x => x.pinId === pinId && x.tab === by && x.at <= armedAt)
    .at(-1);
  return r?.g ? "G at rest" : "restore by a told tab";
}

/**
 * R3 as round 10 judges it (C1): a fire is admitted only when every tab
 * holding words beside it carried a fault of its own at the fire's instant;
 * the label names each distinct one. A fire with no holder list (an older
 * record) is outside.
 */
export function fireCause(v: Violation): string | null {
  const hs = v.holders;
  if (!hs?.length || hs.some(h => h.fault === null)) return null;
  return [...new Set(hs.map(h => h.fault!))].sort().join(" + ");
}

/**
 * H-1 (board-26, 2026-12-02): `t` is HELD on these pins at `now` when its
 * network is holding at this instant AND it has a turn-off for them pending,
 * queued or in flight. Pending or in flight: an off on them sent and not yet
 * answered. Queued: a read or turn-on of one of them is out and the tab's
 * guard owes an off on that pin by its words (`owesOff`); the guard runs one
 * check per pin, so that off waits behind the request (the at-rest label H's
 * shape, and coder 6's shape H). Counted from when the first such request
 * began to wait under this hold (`holdFrom`). `concerns` null: any pin (L-3's
 * held minute). Nothing from another tab, nothing from a hold that has ended
 * (the network not holding now is never held).
 */
export function heldOn(
  t: Tab,
  concerns: string[] | null,
  now: number,
  req: Req | null
): { from: number } | null {
  if (t.net !== "hold") return null;
  const out = [
    ...t.held,
    ...t.inflight.map(i => i.req),
    ...(req && req.tab === t ? [req] : []),
  ].filter(
    r =>
      r.sentAt < now &&
      r.holdFrom !== undefined &&
      r.holdFrom <= now &&
      (concerns === null || concerns.includes(r.key)) &&
      (r.kind === "off" ||
        ((r.kind === "get" || r.kind === "at") && t.owesOff(r.key)))
  );
  if (!out.length) return null;
  return { from: Math.min(...out.map(r => r.holdFrom!)) };
}

/**
 * The R3 fault `t` carries now on these keys, if any: asleep; L-3; held
 * (H-1, `heldOn`); or its last off on them since its words came answered lost
 * or failed (it carries that until an off on them is answered ok).
 */
export function faultCarried(
  t: Tab,
  concerns: string[],
  since: number,
  now: number,
  req: Req | null
): { from: number; cause: FaultCause } | null {
  if (t.asleep) return { from: t.asleepSince, cause: "asleep" };
  if (t.l3Since !== null && t.l3Since <= now)
    return { from: t.l3Since, cause: "L-3" };
  const held = heldOn(t, concerns, now, req);
  if (held) return { from: held.from, cause: "held" };
  const last = t.offOutcomes
    .filter(o => concerns.includes(o.key) && o.at >= since && o.at <= now)
    .at(-1);
  if (last && last.how !== "ok") return { from: last.at, cause: last.how };
  return null;
}

/**
 * The first R3 fault `t` took on these keys at or after `from`, up to `now`:
 * asleep; held now (H-1, `heldOn`: from when its wait under this hold began);
 * an off on them that waited under a network hold before its answer (from
 * that wait's start); or an off on them answered lost or failed (from its
 * answer). Off outcomes before `outIdx` were seen when the span opened and
 * never end it.
 */
export function faultTaken(
  t: Tab,
  concerns: string[],
  from: number,
  outIdx: number,
  now: number,
  req: Req | null
): { at: number; cause: FaultCause } | null {
  const hits: Array<{ at: number; cause: FaultCause }> = [];
  if (t.asleep) hits.push({ at: t.asleepSince, cause: "asleep" });
  if (t.l3Since !== null && t.l3Since <= now)
    hits.push({ at: t.l3Since, cause: "L-3" });
  const held = heldOn(t, concerns, now, req);
  if (held) hits.push({ at: held.from, cause: "held" });
  for (const o of t.offOutcomes.slice(outIdx)) {
    if (!concerns.includes(o.key) || o.at > now) continue;
    if (o.heldFrom !== undefined && o.heldFrom < o.at)
      hits.push({ at: o.heldFrom, cause: "held" });
    if (o.how !== "ok") hits.push({ at: o.at, cause: o.how });
  }
  if (!hits.length) return null;
  const first = hits.reduce((a, b) => (b.at < a.at ? b : a));
  return { at: Math.max(first.at, from), cause: first.cause };
}

/** What the harness shows the span check at each instant. */
export type HolderView = {
  /** The armed picks now: key, pin, fire time, and when the harness saw it armed. */
  armed: () => Array<{
    key: string;
    pinId: string;
    fireAt: number;
    armedAt: number | undefined;
  }>;
  /** The worded keys whose words protect this pick (`protectingWords`). */
  protecting: (key: string, pinId: string) => string[];
  /** Since when `tab` holds words on `worded`, or undefined. */
  wordsSince: (tab: string, worded: string) => number | undefined;
  tabs: () => Tab[];
  tab: (name: string) => Tab;
  /** A span past 30 s: the harness records it as a counted violation. */
  report: (v: Omit<Violation, "step">) => void;
  /** Round 10 (C3 iv): why this pin is no longer armed at the node. */
  unarmedCause: (pinId: string) => string;
  /** Round 10 (C1): whether the fire of `key` at `at` was judged with `tab` among its holders. */
  fireJudged: (tab: string, key: string, at: number) => boolean;
};

/**
 * Round 10 (the chain check's attribution by path, board-26's ruling of
 * 2026-12-02T09:43:03Z): what made a node change. `event` is a sequence event
 * applied at the node itself (an agent post, withdraw, trim, ...), before any
 * request it leads to is delivered; `step` is its 1-based place in the run.
 * `request` is one delivered request of a tab. `tick` is the deadline tick.
 */
export type OffCause =
  | { by: "event"; what: string; step: number }
  | { by: "request"; tab: string; kind: string; key: string }
  | { by: "tick" };

/** Round 10 (G): one node turn-off of an armed pick, and each tab's view of it. */
export type TurnOff = {
  key: string;
  pinId: string;
  at: number;
  /** What changed the pin at the node (the harness sets it before each node change is noted). */
  cause: OffCause | null;
  /** Per tab: when it saw the off, the fault of its own in the 30 s, or how it ended. */
  tabs: Record<
    string,
    { seenAt: number | null; fault: string | null; result: string | null }
  >;
};

/** R4 from a tab's loaded product modules (web) and the node's shared module. */
export async function productBoundsAt(tab: Tab, root: string): Promise<R4> {
  const sh = `${root}/shared/src/pins.ts`;
  return productBounds(tab.mods.guard, tab.mods.words, await import(sh), {
    guard: `${tab.root}/components/pins/usePinsWordsGuard.ts`,
    words: `${tab.root}/lib/pins/wordsGuard.ts`,
    shared: sh,
  });
}

/** One run's R1 to R6 records: the harness makes a fresh one at each reset. */
export class AtRestRecorder {
  constructor(
    private view?: HolderView,
    private repeatMs = 30_000,
    private startedAt = 0
  ) {}

  restores: RestoreRecord[] = [];
  /** Round 10 (G): every node turn-off of an armed pick this run. */
  turnOffs: TurnOff[] = [];
  /** The node change being noted now: set by the harness before each one (event, request or tick). */
  cause: OffCause | null = null;
  /** Round 10 (G): the picks armed at the last observation, pin ID to key. */
  private armedBefore = new Map<string, string>();
  /** R1: the open span of each holder tab beside each armed pick, by `tab|pinId`. */
  open = new Map<string, Span>();
  /** R6: each holder tab's open time under a fault beside each armed pick, by `tab|pinId`. */
  faulted = new Map<string, FaultSegment>();
  /** Every span this run, closed. */
  spans: Span[] = [];
  r6: R6 = {};
  r5: R5 = {
    longestSpanMs: 0,
    longestSpanKey: "",
    minRestoreGapMs: null,
    minMarginMs: null,
    minMarginAnyMs: null,
  };

  /** A restore beside words, and whether it was G. */
  restore(pinId: string, tab: string, at: number, g: boolean): void {
    this.restores.push({ pinId, tab, at, g });
  }

  /** R2: an armed-at-rest state's cause, as a label. */
  label(
    v: Violation,
    by: string | undefined,
    pinId: string,
    armedAt: number | undefined
  ): void {
    v.cause = atRestCause(v, by, this.restores, pinId, armedAt);
  }

  /** R5: a restore that landed and armed the pick, with its fire time. */
  restoreLanded(fireAt: number, now: number): void {
    const gap = fireAt - now;
    if (this.r5.minRestoreGapMs === null || gap < this.r5.minRestoreGapMs)
      this.r5.minRestoreGapMs = gap;
  }

  /**
   * R1: close a span; R5's numbers. A span a fire ended is judged by C1 at
   * the fire (`checkFire`): this tab was fault-free there, so the fire's own
   * verdict names it fault-free and counts the fire; a fire whose verdict
   * does not name this tab is a harness defect and is counted here.
   */
  private close(s: Span, end: number, how: SpanEnd, fault?: FaultCause) {
    s.end = end;
    s.how = how;
    if (fault) s.fault = fault;
    this.open.delete(`${s.tab}|${s.pinId}`);
    this.spans.push(s);
    if (how === "fire") {
      if (this.view && !this.view.fireJudged(s.tab, s.key, end))
        this.view.report({
          kind: "fire-unjudged",
          at: end,
          key: s.key,
          detail: `tab ${s.tab}'s span beside ${s.key} ended in a fire the fire check did not judge for that tab`,
        });
      return;
    }
    const len = end - s.begin;
    if (len > this.r5.longestSpanMs) {
      this.r5.longestSpanMs = len;
      this.r5.longestSpanKey = s.key;
    }
    if (how === "unarmed at the node: off") {
      const margin = s.fireAt - end;
      if (this.r5.minMarginAnyMs === null || margin < this.r5.minMarginAnyMs)
        this.r5.minMarginAnyMs = margin;
      if (
        (s.beganAt === "arming" || s.beganAt === "set grew") &&
        (this.r5.minMarginMs === null || margin < this.r5.minMarginMs)
      )
        this.r5.minMarginMs = margin;
    }
    if (len > this.repeatMs) {
      const t = (x: number) => `${(x - this.startedAt) / 1000}s`;
      this.view?.report({
        kind: "span-past-30s",
        at: end,
        key: s.key,
        detail: `tab ${s.tab} held words on ${s.concerns.slice(1).join("+")} beside ${s.key}'s armed pick with no R3 fault for ${len / 1000}s (from ${t(s.begin)}, ${s.beganAt}, to ${t(end)}, ${how}${fault ? `: ${fault}` : ""})`,
        span: {
          tab: s.tab,
          begin: s.begin - this.startedAt,
          end: end - this.startedAt,
          beganAt: s.beganAt,
          how,
          ...(fault ? { fault } : {}),
        },
      });
    }
  }

  /** R6: close a holder's time under a fault, counted under its cause. */
  private closeFault(g: FaultSegment, end: number): void {
    this.faulted.delete(`${g.tab}|${g.pinId}`);
    const byCause = (this.r6[g.tab] ??= {});
    const x = (byCause[g.cause] ??= { ms: 0, n: 0 });
    x.ms += end - g.from;
    x.n++;
  }

  private openSpan(
    tab: Tab,
    p: { key: string; pinId: string; fireAt: number },
    concerns: string[],
    now: number,
    beganAt: SpanStart
  ): void {
    this.open.set(`${tab.name}|${p.pinId}`, {
      tab: tab.name,
      key: p.key,
      pinId: p.pinId,
      begin: now,
      beganAt,
      end: null,
      how: null,
      fireAt: p.fireAt,
      concerns,
      outIdx: tab.offOutcomes.length,
    });
  }

  /**
   * R1 and R6 at one instant (every delivered request, with `req`, and every
   * settle): open a span for every fault-free holder tab beside every armed
   * pick, and end each open span at the first of its four endings.
   */
  observe(
    fires: Array<{ key: string; at: number }>,
    req: Req | null,
    now: number
  ): void {
    const v = this.view;
    if (!v) return;
    type Here = {
      tab: Tab;
      key: string;
      pinId: string;
      fireAt: number;
      armedAt: number | undefined;
      since: number;
      concerns: string[];
    };
    const here = new Map<string, Here>();
    const armed = v.armed();
    const armedIds = new Set(armed.map(p => p.pinId));
    this.noteTurnOffs(armed, now);
    for (const p of armed) {
      const worded = v.protecting(p.key, p.pinId);
      if (!worded.length) continue;
      const concerns = [p.key, ...worded];
      for (const tab of v.tabs()) {
        const ss = worded
          .map(w => v.wordsSince(tab.name, w))
          .filter((x): x is number => x !== undefined);
        if (!ss.length) continue;
        here.set(`${tab.name}|${p.pinId}`, {
          tab,
          ...p,
          since: Math.min(...ss),
          concerns,
        });
      }
    }
    // 1. Each open span: does one of its four endings come by now?
    for (const [id, s] of [...this.open]) {
      const h = here.get(id);
      const tab = v.tab(s.tab);
      if (h) {
        s.fireAt = h.fireAt;
        s.concerns = h.concerns;
      }
      const f = faultTaken(tab, s.concerns, s.begin, s.outIdx, now, req);
      const other: SpanEnd | null = h
        ? null
        : !armedIds.has(s.pinId)
          ? fires.some(x => x.key === s.key && x.at === now)
            ? "fire"
            : `unarmed at the node: ${v.unarmedCause(s.pinId)}`
          : "words gone";
      // A fault ends it when it came first, or at the instant of a fire (judged, never hidden).
      if (f && (other === null || f.at < now || other === "fire")) {
        this.close(s, f.at, "fault", f.cause);
        this.faulted.set(id, {
          tab: s.tab,
          key: s.key,
          pinId: s.pinId,
          from: f.at,
          cause: f.cause,
        });
      } else if (other) this.close(s, now, other);
    }
    // 2. Each holder's time under a fault: it ends with the holding, or when the fault clears.
    for (const [id, g] of [...this.faulted]) {
      const h = here.get(id);
      if (!h) {
        this.closeFault(g, now);
        continue;
      }
      if (!faultCarried(h.tab, h.concerns, h.since, now, req)) {
        this.closeFault(g, now);
        this.openSpan(h.tab, h, h.concerns, now, "fault cleared");
      }
    }
    // 3. A holder beside an armed pick with neither a span nor a fault open: one begins now.
    for (const [id, h] of here) {
      if (this.open.has(id) || this.faulted.has(id)) continue;
      const c = faultCarried(h.tab, h.concerns, h.since, now, req);
      if (c) {
        this.faulted.set(id, {
          tab: h.tab.name,
          key: h.key,
          pinId: h.pinId,
          from: now,
          cause: c.cause,
        });
        continue;
      }
      this.openSpan(
        h.tab,
        h,
        h.concerns,
        now,
        h.armedAt === now ? "arming" : h.since === now ? "words" : "set grew"
      );
    }
  }

  /** The run's end: an open span is judged as still open; an open fault time is counted; G as at any instant. */
  settle(now: number): void {
    for (const s of [...this.open.values()])
      this.close(s, now, "open at the run's end");
    for (const g of [...this.faulted.values()]) this.closeFault(g, now);
    this.judgeTurnOffs(now, true);
  }

  /** G: the instant just past the 30 s of every turn-off some tab is still unjudged on, or null. */
  pendingUntil(): number | null {
    let t: number | null = null;
    for (const o of this.turnOffs)
      if (Object.values(o.tabs).some(x => !x.result))
        t = Math.max(t ?? 0, o.at + this.repeatMs + 1);
    return t;
  }

  /**
   * G: the node just changed (before its frames or answers reach any tab):
   * note each armed pick it turned off at this instant.
   */
  node(now: number): void {
    if (this.view) this.noteTurnOffs(this.view.armed(), now);
  }

  /**
   * G: a frame for `key` or an answer carrying it, made by the node at `madeAt`,
   * reached `tab` now: every turn-off of that key it postdates is seen there.
   */
  seen(tab: string, key: string, madeAt: number, now: number): void {
    for (const t of this.turnOffs) {
      const x = t.tabs[tab];
      if (t.key !== key || !x || x.result || madeAt < t.at) continue;
      x.seenAt ??= now;
    }
  }

  /** G: picks armed at the last observation and now unarmed by an off are turn-offs. */
  private noteTurnOffs(
    armed: Array<{ key: string; pinId: string }>,
    now: number
  ): void {
    const v = this.view!;
    const nowIds = new Map(armed.map(p => [p.pinId, p.key]));
    for (const [pinId, key] of this.armedBefore) {
      if (nowIds.has(pinId) || v.unarmedCause(pinId) !== "off") continue;
      const tabs: TurnOff["tabs"] = {};
      for (const t of v.tabs())
        tabs[t.name] = { seenAt: null, fault: null, result: null };
      this.turnOffs.push({ key, pinId, at: now, tabs, cause: this.cause });
    }
    this.armedBefore = nowIds;
    this.judgeTurnOffs(now, false);
  }

  /**
   * G at one instant: each tab not yet judged on each turn-off. Inside the
   * 30 s, a fault of its own is noted (asleep, frames or network not ok, a
   * frame for the pin dropped, L-3). Seen within 30 s: shown. A pin no longer
   * off (armed again, closed or gone) before the tab saw it: moot. Past 30 s
   * unseen, or seen late: excused under the fault noted, else a stop.
   */
  private judgeTurnOffs(now: number, end: boolean): void {
    const v = this.view;
    if (!v) return;
    for (const t of this.turnOffs) {
      if (Object.values(t.tabs).every(x => x.result)) continue;
      const still = v.unarmedCause(t.pinId) === "off";
      for (const tab of v.tabs()) {
        const x = t.tabs[tab.name];
        if (!x || x.result) continue;
        if (now <= t.at + this.repeatMs && !x.fault) {
          const dropped = (tab.droppedAt.get(t.key) ?? -1) >= t.at;
          x.fault = tab.asleep
            ? "asleep"
            : tab.l3Since !== null
              ? "L-3"
              : dropped
                ? "dropped frame"
                : tab.frames !== "ok"
                  ? `frames ${tab.frames}`
                  : tab.net !== "ok"
                    ? `network ${tab.net}`
                    : null;
        }
        if (x.seenAt !== null && x.seenAt <= t.at + this.repeatMs)
          x.result = "shown";
        else if (x.seenAt === null && !still) x.result = "moot";
        else if (x.seenAt !== null || now > t.at + this.repeatMs) {
          x.result = x.fault ? `excused: ${x.fault}` : "unseen";
          if (!x.fault) {
            const s = (y: number) => `${(y - this.startedAt) / 1000}s`;
            v.report({
              kind: "turn-off-unseen",
              at: now,
              key: t.key,
              detail: `the node turned ${t.key}'s pick off at ${s(t.at)} and tab ${tab.name}, with no fault of its own, ${x.seenAt === null ? `had not seen it at ${s(now)}` : `saw it only at ${s(x.seenAt)}`}`,
            });
          }
        } else if (end) x.result = "open at the run's end";
      }
    }
  }
}
