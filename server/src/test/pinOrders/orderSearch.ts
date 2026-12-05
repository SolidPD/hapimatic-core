// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 9: the search over event orders (claudedocs/issue-6994-invariants-v1.md).
 *
 * Each alphabet is a set of events and the depth it is searched to. Every
 * sequence up to that depth is run from a fresh session (with the benign
 * closure appended), and a failing one is shrunk to its shortest form.
 */
import {
  label,
  type PinEvent,
  type PinOrderHarness,
  type RunResult,
  type Seed,
  type Violation,
} from "./orderHarness";
import { fireCause } from "./orderAtRest";

export type Alphabet = {
  name: string;
  seeds: Seed[];
  depth: number;
  tabs: string[];
  keys: string[];
  net: Array<"ok" | "fail" | "hold" | "lose">;
  frames: Array<"ok" | "drop">;
  waits: number[];
  agent: {
    pickless: boolean;
    repeats: boolean;
    withdraw: boolean;
    reopen: boolean;
    dismiss: boolean;
    /** The prompt-pin trim (#6455) on a closed pin (gap 2, board-26's ruling 4). */
    trim: boolean;
    /** Round 10: a dashboard post (status live), with the same `repeats` sets. */
    dashboard?: boolean;
    /** Round 10: a post naming two pins in `repeats`. */
    repeats2?: boolean;
    /** Round 10: the pick lengths a post may carry (`ifUnanswered.after`); PT1M when absent. */
    picks?: string[];
  };
  page: {
    sweep: boolean;
    sleep: boolean;
    /** Round 10: typing on a key before its pin is posted, and the round 10 post set. */
    typeBeforePost?: boolean;
    /** Round 10: the deadline dialog per tab: set a time this many ms ahead, or turn the pick off by hand. */
    dialog?: number[];
    /** Round 10: the operator's Submit per tab. */
    submit?: boolean;
  };
};

type State = ReturnType<PinOrderHarness["state"]>;

/** Every event this alphabet allows after a prefix, given the state it reached. */
export function enabled(
  a: Alphabet,
  st: State,
  prefix: PinEvent[]
): PinEvent[] {
  const out: PinEvent[] = [];
  const r10 = a.page.typeBeforePost === true;
  const posted = new Set<string>();
  for (const e of prefix) if (e.op === "post") posted.add(e.key);
  for (const k of st.keys.keys()) posted.add(k);
  // Keys are interchangeable: a new key is always the next unused one. Round
  // 10: a key is used once it is posted or holds words in any tab, and typing
  // is enabled on every used key and the next unused one (before its post).
  const used = new Set(posted);
  if (r10) for (const ws of st.words.values()) for (const k of ws) used.add(k);
  const firstUnused = a.keys.find(k => !used.has(k));
  const usable = r10
    ? a.keys.filter(k => used.has(k) || k === firstUnused)
    : a.keys.filter(
        (k, i) => posted.has(k) || i === 0 || posted.has(a.keys[i - 1]!)
      );
  for (const tab of a.tabs) {
    const worded = st.words.get(tab) ?? new Set<string>();
    // A hidden tab takes no operator action: words come and go only while it is awake.
    const awake = !st.tabs.find(x => x.name === tab)?.asleep;
    for (const k of awake ? (r10 ? usable : a.keys) : []) {
      if (!r10 && !posted.has(k)) continue;
      if (!worded.has(k)) out.push({ op: "type", tab, key: k });
      else out.push({ op: "clear", tab, key: k });
    }
    if (awake && a.page.submit && worded.size > 0)
      out.push({ op: "submit", tab });
    if (awake && a.page.dialog)
      for (const k of usable) {
        const row = st.keys.get(k);
        // The dialog is on an open pin with a pick (running or turned off).
        if (
          row?.status !== "open" ||
          (row.deadline_at == null && row.deadline_by !== "off")
        )
          continue;
        for (const leadMs of a.page.dialog)
          out.push({ op: "dialog", tab, key: k, on: true, leadMs });
        out.push({ op: "dialog", tab, key: k, on: false });
      }
    // Round 10 (C3 v): a tab's network, frame, sweep and sleep events no
    // longer wait for it to type (held times live in shared storage, so a tab
    // restores picks before it ever types).
    const t = st.tabs.find(x => x.name === tab)!;
    for (const mode of a.net)
      if (mode !== t.net) out.push({ op: "net", tab, mode });
    if (t.held.length > 0) out.push({ op: "release", tab });
    for (const mode of a.frames)
      if (mode !== t.frames) out.push({ op: "frames", tab, mode });
    if (a.page.sweep) out.push({ op: "sweep", tab });
    if (a.page.sleep)
      out.push(t.asleep ? { op: "wake", tab } : { op: "sleep", tab });
  }
  for (const k of usable) {
    const row = st.keys.get(k);
    if (r10) {
      // Round 10: each repeats set (none, one named pin, two named pins) with
      // a pick of each length, with no pick, and as a dashboard.
      const names = a.keys.filter(j => j !== k && posted.has(j));
      const sets: string[][] = [[]];
      if (a.agent.repeats) for (const j of names) sets.push([j]);
      if (a.agent.repeats2)
        for (let i = 0; i < names.length; i++)
          for (let j = i + 1; j < names.length; j++)
            sets.push([names[i]!, names[j]!]);
      for (const repeats of sets) {
        for (const after of a.agent.picks ?? ["PT1M"])
          out.push({
            op: "post",
            key: k,
            pick: true,
            repeats,
            ...(after !== "PT1M" ? { after } : {}),
          });
        if (a.agent.pickless)
          out.push({ op: "post", key: k, pick: false, repeats });
        if (a.agent.dashboard)
          out.push({
            op: "post",
            key: k,
            pick: false,
            repeats,
            kind: "dashboard",
          });
      }
    } else {
      out.push({ op: "post", key: k, pick: true, repeats: [] });
      if (a.agent.pickless)
        out.push({ op: "post", key: k, pick: false, repeats: [] });
      if (a.agent.repeats) {
        for (const j of a.keys) {
          if (j !== k && posted.has(j))
            out.push({ op: "post", key: k, pick: true, repeats: [j] });
        }
      }
    }
    const active = row?.status === "open" || (r10 && row?.status === "live");
    if (active) {
      if (a.agent.withdraw) out.push({ op: "withdraw", key: k });
      if (a.agent.dismiss) out.push({ op: "dismiss", key: k });
    }
    if (a.agent.reopen && row?.status === "withdrawn" && row.closure_json)
      out.push({ op: "reopen", key: k });
    if (a.agent.trim && row && row.status !== "open" && row.status !== "live")
      out.push({ op: "trim", key: k });
  }
  for (const ms of a.waits) out.push({ op: "wait", ms });
  return out;
}

export type Found = {
  kind: Violation["kind"];
  signature: string;
  seed: Seed;
  events: PinEvent[];
  detail: string;
  count: number;
};

/**
 * The violations that count, by the board-26 PM's rules (orderAtRest.ts),
 * never past L-3: a fire outside R3 (no holder's turn-off lost, failed, held
 * or asleep before it, and none of the windows round 9 ruled: ER3, BH1, E),
 * and a span past 30 s (R1 per holder, 2026-11-30T20:38Z). An armed-at-rest
 * state and a restore beside words are labels in R2's table, never counted by
 * themselves; a refused create (the cap) and a harness error count as before.
 * The named exclusions stay labels (`excludedBy`).
 */
export function counted(r: RunResult): Violation[] {
  // Round 10 (C2): no run is dropped for L-3; an L-3 tab is excused in the check itself.
  return r.violations.filter(v =>
    v.kind === "fire-beside-words"
      ? admittedAs(v) === null
      : v.kind !== "restore-beside-words" && v.kind !== "armed-beside-words"
  );
}

/** The exclusions a run's only uncounted violations carry: what removed this sequence. */
export function excludedBy(r: RunResult): string[] {
  if (r.pruned || counted(r).length > 0) return [];
  return [
    ...new Set(
      r.violations.filter(v => !v.accepted && v.excluded).map(v => v.excluded!)
    ),
  ].sort();
}

/** Group violations by what happened, with the keys left in (the keys are the shape). */
export function signature(v: Violation, events: PinEvent[] = []): string {
  const shape = [...new Set(events.map(e => label(e).replace(/k\d/g, "k")))]
    .sort()
    .join(" ");
  const screen = v.screen
    ? v.screen === "nothing on screen"
      ? "silent"
      : "line shown"
    : "";
  return `${v.kind}|${v.rel ?? ""}|${screen}|${shape}`;
}

/** After shrinking: the kind and the shortest sequence, keys kept. */
export function shrunkSignature(
  v: Violation,
  seed: string,
  events: PinEvent[]
): string {
  const screen = v.screen
    ? v.screen === "nothing on screen"
      ? "silent"
      : "line shown"
    : "";
  return `${v.kind}|${v.rel ?? ""}|${screen}|[${seed}] ${events.map(label).join(" ")}`;
}

export type SearchStats = {
  alphabet: string;
  depth: number;
  runs: number;
  /** Round 10 (C2): always 0 (no run is dropped); `l3Runs` counts runs with an L-3 tab. */
  pruned: number;
  l3Runs: number;
  errors: number;
  ms: number;
  /** Round 9: how many sequences each named exclusion removed (none counted beside it). */
  excluded: Record<string, number>;
  /** The first sequence each exclusion removed. */
  excludedFirst: Record<string, string>;
  /** Board-26's rule (orderAtRest.ts), per state: R2's table and the stops. */
  rules: RuleStats;
};

export type RuleStats = {
  /** Fires beside words, any exclusion or acceptance (step (2) wants zero). */
  firesAll: number;
  /** Admitted fires by cause (R3), at-rest states by cause (R2, labels), restores by label. */
  fires: Record<string, number>;
  atRest: Record<string, number>;
  restores: Record<string, number>;
  /** R1 per holder: spans by how they ended. */
  spans: Record<string, number>;
  /** R6 per tab and per cause: time beside an armed pick under an R3 fault, its segments, and the most in one run. */
  r6: Record<
    string,
    Record<string, { ms: number; n: number; maxPerRunMs: number }>
  >;
  /** Round 10 (G): each tab's view of every node turn-off, by result. */
  turnOffs: Record<string, number>;
  /** The stops: a fire outside R3, a span past 30 s, a margin under 29 s, a turn-off unseen (G). */
  stops: Record<string, number>;
  stopFirst: Record<string, string>;
  /** R5 over the run set, with the sequence that set each. */
  r5: {
    longestSpanMs: number;
    longestSpanSeq: string;
    minRestoreGapMs: number | null;
    minRestoreGapSeq: string;
    minMarginMs: number | null;
    minMarginSeq: string;
    minMarginAnyMs: number | null;
    minMarginAnySeq: string;
  };
};

export function emptyRules(): RuleStats {
  return {
    firesAll: 0,
    fires: {},
    atRest: {},
    restores: {},
    spans: {},
    r6: {},
    turnOffs: {},
    stops: {},
    stopFirst: {},
    r5: {
      longestSpanMs: 0,
      longestSpanSeq: "",
      minRestoreGapMs: null,
      minRestoreGapSeq: "",
      minMarginMs: null,
      minMarginSeq: "",
      minMarginAnyMs: null,
      minMarginAnySeq: "",
    },
  };
}

/** A restore beside words is a label only: no rule admits or stops it. */
export function restoreLabel(v: Violation): string {
  if (v.excluded) return `${v.excluded} restore`;
  if (v.family?.length) return `holder ${v.family[0]}`;
  if (v.accepted) return `accepted: ${v.accepted.split(" (")[0]}`;
  return "restore, no cause named";
}

/**
 * Board-26's rules: the cause a violation is admitted under, or null when it
 * is outside its rule (a stop). A fire: R3 only. An armed-at-rest state: its
 * cause, a label (R2; R1 judges the holders' spans, not the state). A
 * restore: a label, never a stop. A span past 30 s: never admitted.
 */
export function admittedAs(v: Violation): string | null {
  if (v.kind === "fire-beside-words") return fireCause(v);
  if (v.kind === "armed-beside-words") return v.cause ?? "unnamed";
  if (v.kind === "restore-beside-words") return restoreLabel(v);
  return null;
}

export function noteRules(
  q: RuleStats,
  r: RunResult,
  seed: Seed,
  events: PinEvent[]
): void {
  const seq = () => render(seed, events);
  const stop = (k: string) => {
    q.stops[k] = (q.stops[k] ?? 0) + 1;
    q.stopFirst[k] ??= seq();
  };
  for (const v of r.violations) {
    const as = admittedAs(v);
    if (v.kind === "fire-beside-words") {
      q.firesAll++;
      if (as) q.fires[as] = (q.fires[as] ?? 0) + 1;
      else stop("fire outside R3");
    } else if (v.kind === "armed-beside-words") {
      q.atRest[as!] = (q.atRest[as!] ?? 0) + 1;
    } else if (v.kind === "restore-beside-words") {
      q.restores[as!] = (q.restores[as!] ?? 0) + 1;
    } else if (v.kind === "span-past-30s") {
      stop("span past 30 s");
    } else if (v.kind === "turn-off-unseen") {
      stop("turn-off unseen (G)");
    } else if (v.kind === "fire-unjudged") {
      stop("a span ended by an unjudged fire");
    }
  }
  if (r.withheld) stop("the controls' withhold switch was on");
  if (r.framesWithheld) stop("the controls' frame switch was on");
  if (r.withheldAfterHold) stop("the controls' after-hold switch was on");
  for (const [k, n] of Object.entries(r.turnOffs ?? {}))
    q.turnOffs[k] = (q.turnOffs[k] ?? 0) + n;
  for (const [how, n] of Object.entries(r.spans ?? {}))
    q.spans[how] = (q.spans[how] ?? 0) + n;
  for (const [tab, byCause] of Object.entries(r.r6 ?? {}))
    for (const [cause, y] of Object.entries(byCause)) {
      const z = ((q.r6[tab] ??= {})[cause] ??= {
        ms: 0,
        n: 0,
        maxPerRunMs: 0,
      });
      z.ms += y.ms;
      z.n += y.n;
      z.maxPerRunMs = Math.max(z.maxPerRunMs, y.ms);
    }
  const x = r.r5;
  if (!x) return;
  if (x.minMarginMs !== null && x.minMarginMs < 29_000)
    stop("margin under 29 s");
  if (x.longestSpanMs > q.r5.longestSpanMs) {
    q.r5.longestSpanMs = x.longestSpanMs;
    q.r5.longestSpanSeq = seq();
  }
  if (
    x.minRestoreGapMs !== null &&
    (q.r5.minRestoreGapMs === null || x.minRestoreGapMs < q.r5.minRestoreGapMs)
  ) {
    q.r5.minRestoreGapMs = x.minRestoreGapMs;
    q.r5.minRestoreGapSeq = seq();
  }
  if (
    x.minMarginMs !== null &&
    (q.r5.minMarginMs === null || x.minMarginMs < q.r5.minMarginMs)
  ) {
    q.r5.minMarginMs = x.minMarginMs;
    q.r5.minMarginSeq = seq();
  }
  if (
    x.minMarginAnyMs !== null &&
    (q.r5.minMarginAnyMs === null || x.minMarginAnyMs < q.r5.minMarginAnyMs)
  ) {
    q.r5.minMarginAnyMs = x.minMarginAnyMs;
    q.r5.minMarginAnySeq = seq();
  }
}

function noteExcluded(
  stats: SearchStats,
  r: RunResult,
  seed: Seed,
  events: PinEvent[]
): void {
  for (const x of excludedBy(r)) {
    stats.excluded[x] = (stats.excluded[x] ?? 0) + 1;
    stats.excludedFirst[x] ??= render(seed, events);
  }
}

export async function search(
  h: PinOrderHarness,
  a: Alphabet,
  opts: {
    limitRuns?: number;
    onProgress?: (s: SearchStats) => void;
    /** Every run as it ends (the FX1 restore walk collects its states here). */
    onRun?: (seed: Seed, events: PinEvent[], r: RunResult) => void;
  } = {}
): Promise<{ found: Map<string, Found>; stats: SearchStats }> {
  const found = new Map<string, Found>();
  const stats: SearchStats = {
    alphabet: a.name,
    depth: a.depth,
    runs: 0,
    pruned: 0,
    l3Runs: 0,
    errors: 0,
    ms: 0,
    excluded: {},
    excludedFirst: {},
    rules: emptyRules(),
  };
  const started = performance.now();
  for (const seed of a.seeds) {
    const stack: PinEvent[][] = [[]];
    while (stack.length) {
      const prefix = stack.pop()!;
      let children: PinEvent[] = [];
      const r = await h.runWith(seed, prefix, st => {
        if (prefix.length < a.depth) children = enabled(a, st, prefix);
      });
      stats.runs++;
      opts.onRun?.(seed, prefix, r);
      if (r.pruned) stats.pruned++;
      if (Object.keys(r.l3 ?? {}).length) stats.l3Runs++;
      for (const v of r.violations) {
        if (v.kind === "harness-error") stats.errors++;
      }
      noteExcluded(stats, r, seed, prefix);
      noteRules(stats.rules, r, seed, prefix);
      for (const v of counted(r)) {
        const sig = signature(v, prefix);
        const prev = found.get(sig);
        if (!prev || prefix.length < prev.events.length) {
          found.set(sig, {
            kind: v.kind,
            signature: sig,
            seed,
            events: prefix,
            detail: v.detail,
            count: (prev?.count ?? 0) + 1,
          });
        } else prev.count++;
      }
      if (r.pruned) continue;
      for (let i = children.length - 1; i >= 0; i--)
        stack.push([...prefix, children[i]!]);
      if (opts.onProgress && stats.runs % 2000 === 0) {
        stats.ms = performance.now() - started;
        opts.onProgress(stats);
      }
      if (opts.limitRuns && stats.runs >= opts.limitRuns) break;
    }
  }
  stats.ms = performance.now() - started;
  return { found, stats };
}

function sameClass(v: Violation, f: Found): boolean {
  const [kind, rel, screen] = f.signature.split("|");
  const vs = v.screen
    ? v.screen === "nothing on screen"
      ? "silent"
      : "line shown"
    : "";
  return v.kind === kind && (v.rel ?? "") === rel && vs === screen;
}

/** Shrink a failing sequence: drop events while a violation of the same kind, relation and screen still fails. */
export async function shrink(
  h: PinOrderHarness,
  f: Found
): Promise<PinEvent[]> {
  let events = [...f.events];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = events.length - 1; i >= 0; i--) {
      const trial = [...events.slice(0, i), ...events.slice(i + 1)];
      const r = await h.run(f.seed, trial);
      if (
        counted(r).some(
          v =>
            v.kind === f.kind &&
            v.detail.split(";")[0] !== undefined &&
            sameClass(v, f)
        )
      ) {
        events = trial;
        changed = true;
      }
    }
  }
  return events;
}

export function render(seed: Seed, events: PinEvent[]): string {
  return `[${seed}] ${events.map(label).join(" ")}`;
}

export const ALPHABETS: Record<string, Alphabet> = {
  // One tab, the agent's posts and the off's network: depth 4.
  "one-tab": {
    name: "one-tab",
    seeds: ["empty", "k1armed", "k1nopick"],
    depth: 4,
    tabs: ["A"],
    keys: ["k1", "k2", "k3"],
    net: ["ok", "fail", "hold", "lose"],
    frames: ["ok", "drop"],
    waits: [5_000, 30_000, 55_000],
    agent: {
      pickless: true,
      repeats: true,
      withdraw: true,
      reopen: true,
      dismiss: true,
      trim: true,
    },
    page: { sweep: true, sleep: false },
  },
  // Two tabs over two keys.
  "two-tab": {
    name: "two-tab",
    seeds: ["k1armed"],
    depth: 5,
    tabs: ["A", "B"],
    keys: ["k1", "k2"],
    net: ["ok", "fail", "hold"],
    frames: ["ok"],
    waits: [5_000, 30_000],
    agent: {
      pickless: false,
      repeats: true,
      withdraw: true,
      reopen: false,
      dismiss: false,
      trim: true,
    },
    page: { sweep: false, sleep: false },
  },
  // The 500-pin cap.
  cap: {
    name: "cap",
    seeds: ["cap-starred", "cap-offs", "cap-plain"],
    depth: 4,
    tabs: ["A"],
    keys: ["k1", "k2", "k3"],
    net: ["ok", "fail", "hold"],
    frames: ["ok"],
    waits: [30_000],
    agent: {
      pickless: false,
      repeats: true,
      withdraw: true,
      reopen: false,
      dismiss: false,
      trim: true,
    },
    page: { sweep: false, sleep: false },
  },
  // Sleep and wake.
  sleep: {
    name: "sleep",
    seeds: ["k1armed", "k1nopick"],
    depth: 4,
    tabs: ["A"],
    keys: ["k1", "k2"],
    net: ["ok", "fail"],
    frames: ["ok"],
    waits: [30_000, 95_000],
    agent: {
      pickless: true,
      repeats: true,
      withdraw: true,
      reopen: false,
      dismiss: true,
      trim: true,
    },
    page: { sweep: false, sleep: true },
  },
};

/**
 * Round 10 (design-r10-v2.md section 4): the new reach. Actions: tabs type and
 * clear on k1 to k4, also before a key's pin is posted; Submit; the deadline
 * dialog on an open pin with a pick (set 75 s ahead, or off by hand); the
 * agent posts and re-posts each key as a decision with a pick of 60 s (PT1M)
 * or 15 minutes (PT15M), with no pick, or as a dashboard, each naming no pin,
 * one posted pin or two in `repeats`; withdraw and dismiss on an open or live
 * pin; the prompt-pin trim on a closed one; per tab the network ok, fail,
 * hold, lose and release, frames ok and drop, sleep and wake; waits 5, 30, 55
 * and 95 s. Reductions: keys are interchangeable (a new key is always the
 * next unused one, "used" meaning posted or worded in a tab); an event is
 * enabled only where it can act (withdraw and dismiss on an open or live pin,
 * trim on a closed one, release with a held request, the dialog on an open
 * pin with a pick, Submit with words, a mode change to a different mode);
 * a sleeping tab takes no operator action; dismiss and Submit reach the node
 * at once (not through the tab's network); 75 s is set only by the dialog
 * (an agent's duration is whole minutes). Not in the exhaustive alphabets:
 * the sweep and the agent's reopen (in the random union only).
 */
const R10_AGENT: Alphabet["agent"] = {
  pickless: true,
  repeats: true,
  repeats2: true,
  withdraw: true,
  reopen: false,
  dismiss: true,
  trim: true,
  dashboard: true,
  picks: ["PT1M", "PT15M"],
};
const R10_PAGE: Alphabet["page"] = {
  sweep: false,
  sleep: true,
  typeBeforePost: true,
  dialog: [75_000],
  submit: true,
};
export const R10_ALPHABETS: Record<string, Alphabet> = {
  "r10-one": {
    name: "r10-one",
    seeds: ["empty", "k1armed", "k1nopick"],
    depth: 4,
    tabs: ["A"],
    keys: ["k1", "k2", "k3", "k4"],
    net: ["ok", "fail", "hold", "lose"],
    frames: ["ok", "drop"],
    waits: [5_000, 30_000, 55_000, 95_000],
    agent: R10_AGENT,
    page: R10_PAGE,
  },
  "r10-two": {
    name: "r10-two",
    seeds: ["empty", "k1armed", "k1nopick"],
    depth: 4,
    tabs: ["A", "B"],
    keys: ["k1", "k2", "k3", "k4"],
    net: ["ok", "fail", "hold", "lose"],
    frames: ["ok", "drop"],
    waits: [5_000, 30_000, 55_000, 95_000],
    agent: R10_AGENT,
    page: R10_PAGE,
  },
  // The cap's eviction: 499 closed pins (starred, holding the off, or plain) beside the seed, with its own smaller set.
  "r10-cap": {
    name: "r10-cap",
    seeds: ["cap-starred", "cap-offs", "cap-plain"],
    depth: 4,
    tabs: ["A"],
    keys: ["k1", "k2", "k3", "k4"],
    net: ["ok", "fail", "hold"],
    frames: ["ok"],
    waits: [30_000],
    agent: R10_AGENT,
    page: { ...R10_PAGE, sleep: false },
  },
};

/** Round 10: the random walks' union: every r10 action, both tabs, every seed, plus the sweep and the reopen. */
export const R10_UNION: Alphabet = {
  name: "r10-random",
  seeds: [
    "empty",
    "k1armed",
    "k1nopick",
    "cap-starred",
    "cap-offs",
    "cap-plain",
  ],
  depth: 12,
  tabs: ["A", "B"],
  keys: ["k1", "k2", "k3", "k4"],
  net: ["ok", "fail", "hold", "lose"],
  frames: ["ok", "drop"],
  waits: [5_000, 30_000, 55_000, 95_000],
  agent: { ...R10_AGENT, reopen: true },
  page: { ...R10_PAGE, sweep: true },
};

/** The union of every alphabet: the random walk's, and the FX1 restore walk's continuations. */
export const UNION: Alphabet = {
  name: "random",
  seeds: [
    "empty",
    "k1armed",
    "k1nopick",
    "cap-starred",
    "cap-offs",
    "cap-plain",
  ],
  depth: 10,
  tabs: ["A", "B"],
  keys: ["k1", "k2", "k3"],
  net: ["ok", "fail", "hold", "lose"],
  frames: ["ok", "drop"],
  waits: [5_000, 30_000, 55_000, 95_000],
  agent: {
    pickless: true,
    repeats: true,
    withdraw: true,
    reopen: true,
    dismiss: true,
    trim: true,
  },
  page: { sweep: true, sleep: true },
};

/**
 * Board-26 step (2), the guarantee: the same alphabet with every network
 * fault and every sleep switched out (the network and frames only "ok", no
 * sleep or wake; no hold, so no release).
 */
export function noFaults(a: Alphabet): Alphabet {
  return {
    ...a,
    net: ["ok"],
    frames: ["ok"],
    page: { ...a.page, sleep: false },
  };
}

/**
 * Round 10, R-B (board-26's choice of reach, 2026-12-02; the count mode's S2):
 * the same alphabet at depth 4 with keys k1 to k3, one agent pick length (60 s;
 * 75 s stays through the dialog) and `repeats` naming one pin only. The count
 * mode and the search (PIN_ORDER_REACH=r-b) both read this one definition.
 */
export function reachRB(a: Alphabet): Alphabet {
  return {
    ...a,
    depth: 4,
    keys: ["k1", "k2", "k3"],
    agent: { ...a.agent, repeats2: false, picks: ["PT1M"] },
  };
}

/**
 * Board-26 step (2b): a restore late in a pick's life. k2's pick is due at
 * 60.5 s; tab A holds words on k2, so k2 is off; at 55.5 s the agent re-asks
 * k1 with k2, and A clears its words: A, never told the link, turns k2 back on
 * 5 s before its old time while B's words stand on k1. The restore's time is
 * `restoredPickAt` (web/src/lib/pins/wordsGuard.ts): the held time when at
 * least 70 s ahead, else now plus 15 minutes.
 */
export const LATE_LIFE =
  "[cap-offs] post(k2,pick) typeA(k2) typeB(k1) wait55s post(k2,pick,repeats:k1) clearA(k2)";

/** A seeded random walk over the union of every alphabet, for depths past the exhaustive ones. */
export async function randomSearch(
  h: PinOrderHarness,
  runs: number,
  maxLen: number,
  seedValue: number,
  onProgress?: (s: SearchStats) => void,
  onRun?: (seed: Seed, events: PinEvent[], r: RunResult) => void,
  alphabet: Alphabet = UNION
): Promise<{ found: Map<string, Found>; stats: SearchStats }> {
  let x = seedValue >>> 0 || 1;
  const rand = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
  const union: Alphabet = { ...alphabet, depth: maxLen };
  const found = new Map<string, Found>();
  const stats: SearchStats = {
    alphabet: "random",
    depth: maxLen,
    runs: 0,
    pruned: 0,
    l3Runs: 0,
    errors: 0,
    ms: 0,
    excluded: {},
    excludedFirst: {},
    rules: emptyRules(),
  };
  const started = performance.now();
  for (let i = 0; i < runs; i++) {
    const seed = union.seeds[Math.floor(rand() * union.seeds.length)]!;
    const len = 1 + Math.floor(rand() * maxLen);
    const events: PinEvent[] = [];
    const r = await h.run(seed, events, {
      choose: st => {
        if (events.length >= len) return null;
        const next = enabled(union, st, events);
        return next.length ? next[Math.floor(rand() * next.length)]! : null;
      },
    });
    stats.runs++;
    onRun?.(seed, events, r);
    if (r.pruned) stats.pruned++;
    if (Object.keys(r.l3 ?? {}).length) stats.l3Runs++;
    for (const v of r.violations)
      if (v.kind === "harness-error") stats.errors++;
    noteExcluded(stats, r, seed, events);
    noteRules(stats.rules, r, seed, events);
    for (const v of counted(r)) {
      const sig = signature(v, events);
      const prev = found.get(sig);
      if (!prev || events.length < prev.events.length) {
        found.set(sig, {
          kind: v.kind,
          signature: sig,
          seed,
          events: [...events],
          detail: v.detail,
          count: (prev?.count ?? 0) + 1,
        });
      } else prev.count++;
    }
    if (onProgress && stats.runs % 500 === 0) {
      stats.ms = performance.now() - started;
      onProgress(stats);
    }
  }
  stats.ms = performance.now() - started;
  return { found, stats };
}

/**
 * Round 9 FX1, step (a) (the board-26 PM, 2026-11-30T01:32Z): a state the
 * oracle marked as a restore beside words, as the events through the one whose
 * step made the restore.
 */
export type RestoreState = {
  seed: Seed;
  prefix: PinEvent[];
  key: string;
  detail: string;
  /** What the oracle already says of the restore: its exclusion, "accepted", or "counted". */
  mark: string;
};

/**
 * The restore states of one run. A restore during the benign closure (step
 * past the events) has one continuation, the closure itself, so its outcome is
 * read from the run (`closureOutcomes`), never walked.
 */
export function restoreStates(
  seed: Seed,
  events: PinEvent[],
  r: RunResult
): { states: RestoreState[]; closureOutcomes: string[] } {
  const states: RestoreState[] = [];
  const closureOutcomes: string[] = [];
  for (const v of r.violations) {
    if (v.kind !== "restore-beside-words") continue;
    if (v.step > events.length) {
      closureOutcomes.push(fireOutcome(r, v.step));
      continue;
    }
    states.push({
      seed,
      prefix: events.slice(0, v.step),
      key: v.key,
      detail: v.detail,
      mark: v.excluded ?? (v.accepted ? "accepted" : "counted"),
    });
  }
  return { states, closureOutcomes };
}

/**
 * How a run went from step `fromStep` on: "L-3" when it left the search (the
 * retry failed too, or an off held a minute), else "no fire", "E" when every
 * fire beside words is E as widened, "accepted: <why>" when the rest are
 * accepted, "other" for any fire the oracle counts, and "harness-error".
 */
export function fireOutcome(r: RunResult, fromStep: number): string {
  if (r.violations.some(v => v.kind === "harness-error"))
    return "harness-error";
  if (r.pruned) return "L-3";
  const fires = r.violations.filter(
    v => v.kind === "fire-beside-words" && v.step >= fromStep
  );
  if (fires.length === 0) return "no fire";
  if (fires.some(v => !v.excluded && !v.accepted)) return "other";
  if (fires.every(v => v.excluded === "E")) return "E";
  return `accepted: ${fires.find(v => v.accepted && v.excluded !== "E")?.accepted}`;
}

/**
 * Every continuation of a restore state up to `depth` events over the union
 * alphabet, its waits adding up to at most `windowMs` (the shortest pick time),
 * each run with the benign closure as every search run is. `tally` gets each
 * outcome (`fireOutcome` from the restore's step); the answer counts the runs
 * and says whether the bare state still made its restore.
 */
export async function walkContinuations(
  h: PinOrderHarness,
  state: RestoreState,
  depth: number,
  windowMs: number,
  tally: (outcome: string, seed: Seed, events: PinEvent[]) => void,
  alphabet: Alphabet = UNION
): Promise<{ runs: number; reproduced: boolean }> {
  const at = state.prefix.length;
  let runs = 0;
  let reproduced = false;
  const stack: Array<{ c: PinEvent[]; waited: number }> = [
    { c: [], waited: 0 },
  ];
  while (stack.length) {
    const { c, waited } = stack.pop()!;
    const events = [...state.prefix, ...c];
    let children: PinEvent[] = [];
    const r = await h.runWith(state.seed, events, st => {
      if (c.length < depth) children = enabled(alphabet, st, events);
    });
    runs++;
    if (c.length === 0)
      reproduced = r.violations.some(
        v =>
          v.kind === "restore-beside-words" &&
          v.step === at &&
          v.key === state.key
      );
    tally(fireOutcome(r, at), state.seed, events);
    if (r.pruned) continue;
    for (let i = children.length - 1; i >= 0; i--) {
      const e = children[i]!;
      const w = e.op === "wait" ? waited + e.ms : waited;
      if (w <= windowMs) stack.push({ c: [...c, e], waited: w });
    }
  }
  return { runs, reproduced };
}

/** Board-26 step (1), under the 18:34Z rule: the cause a violation is admitted under, or null (outside). */
export function familyMember(v: Violation): string | null {
  return admittedAs(v);
}

/** Read a rendered sequence (`render`) back into its seed and events. */
export function parseRendered(text: string): {
  seed: Seed;
  events: PinEvent[];
} {
  const m = /^\[([a-z0-9-]+)\] ?(.*)$/.exec(text.trim());
  if (!m) throw new Error(`not a rendered sequence: ${text}`);
  const events: PinEvent[] = [];
  for (const tok of (m[2] ?? "").split(/\s+/).filter(Boolean)) {
    let x: RegExpExecArray | null;
    if ((x = /^(type|clear)([AB])\((k\d)\)$/.exec(tok)))
      events.push({ op: x[1] as "type", tab: x[2]!, key: x[3]! });
    else if (
      (x = /^post\((k\d)(?:,(dash|pick(\w*)))?(?:,repeats:([k\d+]+))?\)$/.exec(
        tok
      ))
    )
      events.push({
        op: "post",
        key: x[1]!,
        pick: !!x[2] && x[2] !== "dash",
        repeats: x[4] ? x[4].split("+") : [],
        ...(x[2] === "dash" ? { kind: "dashboard" as const } : {}),
        ...(x[3] ? { after: `PT${x[3].toUpperCase()}` } : {}),
      });
    else if ((x = /^dialog([AB])\((k\d),(?:on(\d*)|(off))\)$/.exec(tok)))
      events.push({
        op: "dialog",
        tab: x[1]!,
        key: x[2]!,
        on: !x[4],
        ...(x[3] ? { leadMs: Number(x[3]) * 1000 } : {}),
      });
    else if ((x = /^submit([AB])$/.exec(tok)))
      events.push({ op: "submit", tab: x[1]! });
    else if ((x = /^(withdraw|reopen|dismiss|evict|trim)\((k\d)\)$/.exec(tok)))
      events.push({ op: x[1] as "withdraw", key: x[2]! });
    else if ((x = /^net([AB])=(\w+)$/.exec(tok)))
      events.push({ op: "net", tab: x[1]!, mode: x[2] as "ok" });
    else if ((x = /^frames([AB])=(\w+)$/.exec(tok)))
      events.push({ op: "frames", tab: x[1]!, mode: x[2] as "ok" });
    else if ((x = /^(release|reach|land|sweep|sleep|wake)([AB])$/.exec(tok)))
      events.push({ op: x[1] as "sweep", tab: x[2]! });
    else if ((x = /^wait(\d+)s$/.exec(tok)))
      events.push({ op: "wait", ms: Number(x[1]) * 1000 });
    else if ((x = /^fill\((\w+)\)$/.exec(tok)))
      events.push({ op: "fill", kind: x[1] as "plain" });
    else throw new Error(`unknown event ${tok}`);
  }
  return { seed: m[1] as Seed, events };
}
