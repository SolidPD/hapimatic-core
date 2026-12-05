// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 10: the chain-shape enumeration on the page harness
 * (claudedocs/.wk-6994/r10/design-r10-v2.md section 4 and condition 3; the
 * Pins PM's v2 addition, condition (a)). Not random and not bounded by depth:
 * every chain of 2, 3 and 4 pins (k1 re-asked by k2, k2 by k3, ...) over the
 * link states, times the link that holds the words (tab A), times the path that
 * sends the off, times a reused key beside the chain. Each buildable case must
 * show every pick the words protect turned off within 30 s and never fired,
 * with nothing counted (no fire outside C1, no span past 30 s, no turn-off
 * unseen by a fault-free tab).
 *
 * Link states: `pick` (open with a 60 s pick), `nopick` (open, no pick),
 * `closed` (superseded by its re-asker, or withdrawn when none re-asks it),
 * `evicted` (closed, then the prompt-pin trim), `dash` (a dashboard, live).
 * Off paths: `hop` (the words on a pin that stands: the page's off and its
 * hop-by-hop follow), `carry` (the words' off lands first, then the agent
 * re-posts the link above them naming them: the carry), `gone` (the words on
 * an evicted pin's key: the 404 walk). Reused key (condition a), on the key of
 * the link just above the words (k(w+1)), with an older pin under it that was
 * evicted before that link was posted: `reach` (the older pin named the
 * words' link, and k5 re-asks it: k5 must be turned off) or `stay` (the older
 * pin named nothing, and k5 re-asks it: the gone-key walk and the carry must
 * leave k5 armed; the page path's own one-hop reach under a key is a named
 * limit, so on `hop` k5 is not judged, but G still applies to it).
 *
 * A `stay` turn-off is attributed by its path, not its time (board-26's
 * ruling of 2026-12-02T09:43:03Z): the harness records what changed each
 * turned-off pin at the node (an event applied there, or a tab's delivered
 * request). On `carry`, a turn-off of k5 by a tab's off on the reused key is
 * the page's one-hop reach (the named limit, allowed and judged by G); any
 * other path fails, the carry's re-post itself (`carryStep`) included. On
 * `gone`, any turn-off of k5 fails, as the page learns no re-ask from a 404.
 *
 * Buildable (the others are counted and listed as not buildable, never run):
 * `hop` needs the words' link to stand (not evicted); `gone` needs it evicted;
 * `carry` needs a link above the words, open or a dashboard (a re-post opens
 * it); a reused key needs a link above the words.
 */
import type { PinEvent, Seed } from "./orderWorld";

export type LinkState = "pick" | "nopick" | "closed" | "evicted" | "dash";
export const LINK_STATES: LinkState[] = [
  "pick",
  "nopick",
  "closed",
  "evicted",
  "dash",
];
export type OffPath = "hop" | "carry" | "gone";
export const OFF_PATHS: OffPath[] = ["hop", "carry", "gone"];
export type Reuse = "none" | "reach" | "stay";
export const REUSES: Reuse[] = ["none", "reach", "stay"];

export type ChainCase = {
  id: string;
  n: number;
  states: LinkState[];
  /** The link holding the words, 1-based. */
  words: number;
  path: OffPath;
  reuse: Reuse;
  buildable: boolean;
  why?: string;
  seed: Seed;
  events: PinEvent[];
  /** Keys whose picks the words protect: each must go off within 30 s and never fire. */
  protectedKeys: string[];
  /** Keys the gone-key walk or the carry must leave armed (condition a, `stay`). */
  stayKeys: string[];
  /** The reused key k(w+1), with an older pin evicted under it (`reach` or `stay`); else null. */
  reusedKey: string | null;
  /** The run step (1-based, the harness's `step`) of the carry's re-post on `carry`; else null. */
  carryStep: number | null;
};

const ACTIVE = new Set<LinkState>(["pick", "nopick", "dash"]);

function linkPost(key: string, st: LinkState, repeats: string[]): PinEvent {
  if (st === "dash")
    return { op: "post", key, pick: false, repeats, kind: "dashboard" };
  return { op: "post", key, pick: st !== "nopick", repeats };
}

function build(
  n: number,
  states: LinkState[],
  w: number,
  path: OffPath,
  reuse: Reuse
): ChainCase {
  const id = `n${n}-${states.join(".")}-w${w}-${path}-${reuse}`;
  const key = (i: number) => `k${i}`;
  const base = {
    id,
    n,
    states,
    words: w,
    path,
    reuse,
    seed: "empty" as Seed,
    events: [] as PinEvent[],
    protectedKeys: [] as string[],
    stayKeys: [] as string[],
    reusedKey: null as string | null,
    carryStep: null as number | null,
  };
  const sw = states[w - 1]!;
  const above = w < n ? states[w]! : null;
  const why =
    path === "hop" && sw === "evicted"
      ? "the hop needs the words' pin to stand"
      : path === "gone" && sw !== "evicted"
        ? "the gone-key path needs the words' pin evicted"
        : path === "carry" && (above === null || !ACTIVE.has(above))
          ? "the carry needs an open or dashboard link above the words (a re-post opens it)"
          : reuse !== "none" && above === null
            ? "a reused key needs a link above the words"
            : null;
  if (why) return { ...base, buildable: false, why };
  const ev: PinEvent[] = [];
  const R = (i: number): string[] =>
    i > 1 && !(path === "carry" && i === w + 1) ? [key(i - 1)] : [];
  // 1. The links, in order, each naming the one below (a create naming an open pin supersedes it).
  for (let i = 1; i <= n; i++) {
    if (reuse !== "none" && i === w + 1) {
      // Condition (a): an older pin under this key, evicted before the link is posted.
      ev.push({
        op: "post",
        key: key(i),
        pick: false,
        repeats: reuse === "reach" ? [key(w)] : [],
      });
      ev.push({ op: "post", key: "k5", pick: true, repeats: [key(i)] });
      ev.push({ op: "trim", key: key(i) });
    }
    ev.push(linkPost(key(i), states[i - 1]!, R(i)));
  }
  // 2. Each open or dashboard link re-posted (a re-raise) to its state, its links kept.
  for (let i = 1; i <= n; i++)
    if (ACTIVE.has(states[i - 1]!))
      ev.push(linkPost(key(i), states[i - 1]!, R(i)));
  // 3. Each closed or evicted link withdrawn (no change if already superseded), then trimmed if evicted.
  for (let i = 1; i <= n; i++)
    if (states[i - 1] === "closed" || states[i - 1] === "evicted")
      ev.push({ op: "withdraw", key: key(i) });
  for (let i = 1; i <= n; i++)
    if (states[i - 1] === "evicted") ev.push({ op: "trim", key: key(i) });
  // 4. The words, then the carry's re-post, then two repeats' worth of time.
  ev.push({ op: "wait", ms: 1_000 });
  ev.push({ op: "type", tab: "A", key: key(w) });
  let carryStep: number | null = null;
  if (path === "carry") {
    ev.push({ op: "wait", ms: 5_000 });
    ev.push(linkPost(key(w + 1), states[w]!, [key(w)]));
    carryStep = ev.length;
  }
  ev.push({ op: "wait", ms: 30_000 }, { op: "wait", ms: 30_000 });
  const protectedKeys: string[] = [];
  for (let i = w; i <= n; i++)
    if (states[i - 1] === "pick") protectedKeys.push(key(i));
  if (reuse === "reach") protectedKeys.push("k5");
  return {
    ...base,
    buildable: true,
    events: ev,
    protectedKeys,
    stayKeys: reuse === "stay" && path !== "hop" ? ["k5"] : [],
    reusedKey: reuse === "none" ? null : key(w + 1),
    carryStep,
  };
}

/** Every case, buildable or not, in a fixed order (n, states, words, path, reuse). */
export function chainCases(): ChainCase[] {
  const out: ChainCase[] = [];
  for (const n of [2, 3, 4]) {
    const total = LINK_STATES.length ** n;
    for (let c = 0; c < total; c++) {
      const states: LinkState[] = [];
      for (let i = 0, x = c; i < n; i++, x = Math.floor(x / 5))
        states.push(LINK_STATES[x % 5]!);
      for (let w = 1; w <= n; w++)
        for (const path of OFF_PATHS)
          for (const reuse of REUSES)
            out.push(build(n, states, w, path, reuse));
    }
  }
  return out;
}

/** A deterministic, evenly spread sample of `limit` buildable cases. */
export function chainSample(cases: ChainCase[], limit: number): ChainCase[] {
  const ok = cases.filter(c => c.buildable);
  if (ok.length <= limit) return ok;
  const step = ok.length / limit;
  return Array.from({ length: limit }, (_, i) => ok[Math.floor(i * step)]!);
}
