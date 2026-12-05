// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 9: every armed path the reviews of rounds 2 to 8 found, as a
 * named event sequence (claudedocs/issue-6994-handover-pra-9.md section 2).
 * `before` is the commit the path is armed at; `fixedBy` the commit that
 * closed it. Each must fail at `before`, or carry `dead` saying why the
 * harness cannot express it.
 */
import type { PinEvent, Seed } from "./orderHarness";

export type Regression = {
  id: string;
  seed: Seed;
  events: PinEvent[];
  before: string;
  fixedBy: string;
  /** Open at the round 9 base: the search's own counterexample. */
  open?: boolean;
  /** Round 9: a named exclusion's shortest form, which the oracle must recognise as that exclusion. */
  excludedAs?: "E" | "G" | "H" | "I" | "K" | "QL1" | "LR";
  dead?: string;
  note?: string;
};

const type = (tab: string, key: string): PinEvent => ({ op: "type", tab, key });
const clear = (tab: string, key: string): PinEvent => ({
  op: "clear",
  tab,
  key,
});
const post = (key: string, pick = true, repeats: string[] = []): PinEvent => ({
  op: "post",
  key,
  pick,
  repeats,
});
/** Round 10: a dashboard (status live) post. */
const dash = (key: string, repeats: string[] = []): PinEvent => ({
  op: "post",
  key,
  pick: false,
  repeats,
  kind: "dashboard",
});
const net = (
  tab: string,
  mode: "ok" | "fail" | "hold" | "lose" | "unsupported"
): PinEvent => ({ op: "net", tab, mode });
const frames = (tab: string, mode: "ok" | "drop" | "hold"): PinEvent => ({
  op: "frames",
  tab,
  mode,
});
const wait = (s: number): PinEvent => ({ op: "wait", ms: s * 1000 });
/** Round 10 (F-a, F-b; F-b reverted at 1e2347628e): a post with a pick of length `after` (an ISO duration). */
const postAfter = (
  key: string,
  after: string,
  repeats: string[] = []
): PinEvent => ({ op: "post", key, pick: true, repeats, after });
/** Round 10 (F-a, F-b; F-b reverted at 1e2347628e): the deadline dialog sets a time `s` seconds ahead. */
const dialogOn = (tab: string, key: string, s: number): PinEvent => ({
  op: "dialog",
  tab,
  key,
  on: true,
  leadMs: s * 1000,
});
const withdraw = (key: string): PinEvent => ({ op: "withdraw", key });
const trim = (key: string): PinEvent => ({ op: "trim", key });
const reopen = (key: string): PinEvent => ({ op: "reopen", key });
const op = <T extends PinEvent["op"]>(o: T, tab: string): PinEvent =>
  ({ op: o, tab }) as PinEvent;

export const REGRESSIONS: Regression[] = [
  {
    id: "R2-a",
    seed: "k1nopick",
    events: [
      net("A", "hold"),
      type("A", "k1"),
      op("reach", "A"),
      post("k1"),
      op("land", "A"),
      net("A", "ok"),
    ],
    before: "29c0459aa5",
    fixedBy: "7a9d9b5fa5",
    note: "a read of k1 runs before the agent arms it and lands after",
  },
  {
    id: "R2-b",
    seed: "k1nopick",
    events: [],
    before: "29c0459aa5",
    fixedBy: "7a9d9b5fa5",
    dead: "the guard's page list cache: the harness's query client holds no cache, and no guard since e2b5c12fd985 reads one (usePinsWordsGuard.ts has no getQueryData)",
  },
  {
    id: "R3-1",
    seed: "k1armed",
    events: [
      { op: "dialog", tab: "A", key: "k1", on: false },
      type("A", "k1"),
      clear("A", "k1"),
      frames("A", "drop"),
      { op: "dialog", tab: "A", key: "k1", on: true },
      frames("A", "ok"),
      type("A", "k1"),
    ],
    before: "af58c6bf83",
    fixedBy: "e2b5c12fd985",
    note: "the page turns the pick on with no words and its frame is lost",
  },
  {
    id: "R3-2",
    seed: "k1nopick",
    events: [
      type("A", "k1"),
      frames("A", "drop"),
      post("k1"),
      frames("A", "ok"),
      net("A", "fail"),
      { op: "sleep", tab: "A" },
      { op: "wake", tab: "A" },
    ],
    before: "af58c6bf83",
    fixedBy: "e2b5c12fd985",
    note: "a pickless pin (a steps pin in the review; a decision with no pick here) re-posted with a pick, frame lost, a sweep whose read fails",
  },
  {
    id: "R3-3",
    seed: "k1nopick",
    events: [
      type("A", "k1"),
      { op: "evict", key: "k1" },
      net("A", "fail"),
      post("k1"),
    ],
    before: "af58c6bf83",
    fixedBy: "e2b5c12fd985",
    note: "the key leaves the store and comes back at revision 1 armed while reads fail",
  },
  {
    id: "R3-4",
    seed: "k1nopick",
    events: [
      type("A", "k1"),
      clear("A", "k1"),
      frames("A", "drop"),
      post("k1"),
      frames("A", "ok"),
      type("A", "k1"),
    ],
    before: "af58c6bf83",
    fixedBy: "e2b5c12fd985",
    note: "a re-arm whose frame is lost (the hub's bridge to a peer reconnects with no replay)",
  },
  {
    id: "R3-5",
    seed: "k1armed",
    events: [type("B", "k1"), type("A", "k1"), clear("B", "k1")],
    before: "af58c6bf83",
    fixedBy: "e2b5c12fd985",
    note: "a tab with no words restores a pick another tab's field words keep off",
  },
  {
    id: "R4-1",
    seed: "k1armed",
    events: [type("A", "k1"), post("k2", true, ["k1"])],
    before: "e2b5c12fd985",
    fixedBy: "3ab9992bee",
  },
  {
    id: "R4-2",
    seed: "k1armed",
    events: [
      type("B", "k1"),
      type("A", "k1"),
      clear("B", "k1"),
      net("A", "hold"),
      clear("A", "k1"),
      op("release", "A"),
      frames("B", "drop"),
      type("B", "k1"),
      op("release", "A"),
      frames("B", "ok"),
      net("A", "ok"),
    ],
    before: "e2b5c12fd985",
    fixedBy: "8104ef2daf",
    note: "D2R: a restore lands after another tab's words came back",
  },
  {
    id: "R5-1",
    seed: "k1armed",
    events: [net("A", "unsupported"), type("A", "k1"), net("A", "ok")],
    before: "6623a7ce1d",
    fixedBy: "9cd5cdc9fa",
    note: "a 501 quieted the off; the node's pick runs on (the harness's node never closes its gate, so this is the build-before-#6452 shape)",
  },
  {
    id: "R5-2a",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      post("k2", true, ["k1"]),
      net("A", "ok"),
    ],
    before: "6623a7ce1d",
    fixedBy: "bc5699f3eb",
  },
  {
    id: "R5-2b",
    seed: "k1armed",
    events: [type("A", "k1"), withdraw("k1"), post("k2", true, ["k1"])],
    before: "6623a7ce1d",
    fixedBy: "60ef825c73",
  },
  {
    id: "R6-1",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      withdraw("k1"),
      post("k2", true, ["k1"]),
      net("A", "ok"),
    ],
    before: "bc5699f3eb",
    fixedBy: "7f7cab2a13",
  },
  {
    id: "R6-2",
    seed: "k1armed",
    events: [
      net("A", "hold"),
      type("A", "k1"),
      withdraw("k1"),
      op("release", "A"),
      post("k2", true, ["k1"]),
      net("A", "ok"),
    ],
    before: "bc5699f3eb",
    fixedBy: "7f7cab2a13",
    note: "a slow first off reaches k1 after its withdraw (409)",
  },
  {
    id: "R6-3",
    seed: "k1armed",
    events: [post("k2", true, ["k1"]), reopen("k1"), type("A", "k1")],
    before: "bc5699f3eb",
    fixedBy: "4179b4234a",
    note: "found again as R7-1",
  },
  {
    id: "R6-4",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      post("k2", true, ["k1"]),
      net("A", "ok"),
      wait(30),
      post("k3", true, ["k1"]),
    ],
    before: "bc5699f3eb",
    fixedBy: "7f7cab2a13",
  },
  {
    id: "R6-5",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      net("A", "ok"),
      withdraw("k1"),
      frames("A", "drop"),
      post("k1"),
      post("k2", true, ["k1"]),
      frames("A", "ok"),
      op("sweep", "A"),
    ],
    before: "bc5699f3eb",
    fixedBy: "3fc977e749",
  },
  {
    id: "R6-6",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      withdraw("k1"),
      wait(5),
      { op: "fill", kind: "plain" },
      post("k2", true, ["k1"]),
    ],
    before: "bc5699f3eb",
    fixedBy: "6b97e030c3",
  },
  {
    id: "R7-1",
    seed: "k1armed",
    events: [post("k2", true, ["k1"]), reopen("k1"), type("A", "k1")],
    before: "c79da516d4",
    fixedBy: "4179b4234a",
  },
  {
    id: "R7-2",
    seed: "k1armed",
    events: [
      net("A", "hold"),
      type("A", "k1"),
      withdraw("k1"),
      post("k2", true, ["k1"]),
      post("k1"),
      op("release", "A"),
      net("A", "ok"),
    ],
    before: "c79da516d4",
    fixedBy: "4179b4234a",
    note: "the slow-first-off form (one failure then the eventOff's second is L-3's shape)",
  },
  {
    id: "R7-3",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      withdraw("k1"),
      wait(5),
      { op: "fill", kind: "plain" },
      post("k3"),
      post("k2", true, ["k1"]),
    ],
    before: "c79da516d4",
    fixedBy: "7158b10924",
  },
  {
    // Round 7's P-C once off-holders go last: the worded off-holder is the only pin the cap can evict.
    id: "R9-C1",
    seed: "cap-starred",
    events: [
      type("A", "k1"),
      withdraw("k1"),
      post("k3"),
      withdraw("k3"),
      post("k2", true, ["k1"]),
    ],
    before: "(the cap rule with off-holders last)",
    fixedBy: "round 9",
    open: true,
  },
  {
    id: "R8-1",
    seed: "cap-starred",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      withdraw("k1"),
      post("k2", true, ["k1"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  {
    id: "R8-2",
    seed: "k1nopick",
    events: [
      post("k2"),
      wait(29),
      wait(29),
      type("A", "k1"),
      post("k2", true, ["k1"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  {
    id: "R8-3",
    seed: "k1armed",
    events: [
      post("k2", true, ["k1"]),
      net("B", "fail"),
      type("B", "k1"),
      net("A", "hold"),
      type("A", "k1"),
      clear("A", "k1"),
      net("A", "ok"),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  {
    id: "R8-4",
    seed: "cap-offs",
    events: [post("k3")],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  // Round 9's search (claudedocs/.wk-6994/r9/report-r9-step2.md), group A: an agent update or re-raise naming a worded pin.
  {
    id: "R9-A1",
    seed: "k1armed",
    events: [type("A", "k1"), post("k2"), wait(30), post("k2", true, ["k1"])],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the update keeps the running pick (a silent fire)",
  },
  {
    id: "R9-A2",
    seed: "k1armed",
    events: [type("A", "k1"), post("k2", false), post("k2", true, ["k1"])],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the update arms a pick beside the words (armed at rest)",
  },
  {
    id: "R9-A3",
    seed: "k1armed",
    events: [
      post("k2", true, ["k1"]),
      type("A", "k2"),
      post("k1", true, ["k2"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the re-raise form: k1, superseded by k2, raised again naming worded k2",
  },
  // Found by round 9's own search after A's carry: an update links a pin that others already name.
  {
    id: "R9-A4",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      post("k2", false),
      post("k3", true, ["k2"]),
      post("k2", true, ["k1"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "k3 names k2 before k2's update names worded k1: the carry turns k2 off, and its walk must reach k3",
  },
  {
    id: "R9-A5",
    seed: "k1armed",
    events: [
      post("k2", true, ["k1"]),
      type("A", "k2"),
      post("k3", true, ["k1"]),
      post("k1", true, ["k2"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the re-raise form: k3 names k1 before k1, raised again, names worded k2",
  },
  // Group F: a later post leaves the name out.
  {
    id: "R9-F1",
    seed: "k1armed",
    events: [
      withdraw("k1"),
      post("k2", true, ["k1"]),
      post("k2"),
      type("A", "k1"),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  {
    id: "R9-F2",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      withdraw("k1"),
      post("k2", true, ["k1"]),
      post("k2"),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
  },
  // Group C's second form and group D: the cap.
  {
    id: "R9-C2",
    seed: "cap-starred",
    events: [type("A", "k1"), withdraw("k1"), post("k2")],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "one closed off-holder left at the cap: refused (capped total)",
  },
  {
    id: "R9-D1",
    seed: "cap-starred",
    events: [withdraw("k1"), post("k2", true, ["k1"]), type("A", "k1")],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the create evicts the pin its repeats names; the words go on its stale card",
  },
  {
    id: "R9-D2",
    seed: "cap-starred",
    events: [
      net("A", "hold"),
      type("A", "k1"),
      withdraw("k1"),
      post("k2", true, ["k1"]),
    ],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "R8-1 with the off held rather than failed",
  },
  {
    id: "R9-D3",
    seed: "cap-offs",
    events: [post("k2", true, ["k1"]), post("k3"), post("k1"), type("A", "k1")],
    before: "00b90d8849",
    fixedBy: "round 9",
    open: true,
    note: "the cap evicts k1, which k2 names, and the agent uses key k1 again: the off on the new k1 must reach k2",
  },
  // Gap 2 (board-26's ruling 4): the prompt-pin trim (#6455) left no eviction row.
  {
    id: "R9-T1",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      withdraw("k1"),
      trim("k1"),
      post("k2", true, ["k1"]),
    ],
    before: "73230d0174",
    fixedBy: "round 9 (gap 2)",
    note: "the trim deletes k1, which holds the off; a later re-ask naming it must start off",
  },
  {
    id: "R9-T2",
    seed: "k1armed",
    events: [
      withdraw("k1"),
      post("k2", true, ["k1"]),
      net("A", "fail"),
      type("A", "k1"),
      trim("k1"),
      net("A", "ok"),
    ],
    before: "73230d0174",
    fixedBy: "round 9 (gap 2)",
    note: "the trim deletes k1 before any off landed; the off for its key must still reach k2",
  },
  // FX1 (Matt's answer on pin-yky3jxr8nk, 2026-11-30T00:14:46Z): the final search's random counterexample at b042b96e87
  // (claudedocs/.wk-6994/r9d/new-cx-1-traces.md). The off for a gone k1 turned k2 off but never reached k3.
  {
    id: "R9-FX1-S",
    seed: "cap-plain",
    events: [
      post("k2", true, ["k1"]),
      post("k3", true, ["k2"]),
      post("k2"),
      trim("k1"),
      type("B", "k1"),
    ],
    before: "b042b96e87",
    fixedBy: "round 9 (FX1)",
    note: "the shortest form: k3 re-asks k2, k2 re-asks a trimmed k1; the off for k1 must reach k3",
  },
  {
    id: "R9-FX1-V1",
    seed: "cap-plain",
    events: [
      post("k2", true, ["k1"]),
      post("k3", true, ["k2"]),
      post("k2"),
      net("A", "fail"),
      type("A", "k1"),
      trim("k1"),
      net("A", "ok"),
    ],
    before: "b042b96e87",
    fixedBy: "round 9 (FX1)",
    note: "the words typed while k1 stood, one failed off, then the trim: the 30 s retry's off must reach k3",
  },
  {
    id: "R9-FX1-V2",
    seed: "cap-offs",
    events: [
      post("k2", true, ["k1"]),
      net("A", "fail"),
      type("A", "k1"),
      post("k3", true, ["k2"]),
      post("k2"),
      net("A", "ok"),
    ],
    before: "73230d0174",
    fixedBy: "round 9 (FX1)",
    note: "no trim: the cap evicts k1 holding the words; the retry's off must reach k3 (fires at 73230d0174 too)",
  },
  // Round 10: the three readers' named sequences (claudedocs/.wk-6994/r9g/review/), as regressions.
  {
    id: "C4-early",
    seed: "k1armed",
    events: [
      post("k4", false),
      type("A", "k4"),
      post("k2"),
      post("k3", true, ["k2"]),
      post("k1", true, ["k3"]),
      wait(30),
      wait(5),
      post("k2", true, ["k4"]),
      wait(30),
    ],
    before: "10f874549c41 (carryReAsks one hop; 9e168bb9b2 is behavior-equal)",
    fixedBy: "c784a67d57 (P1)",
    note: "reader 1: the re-raise of k2 carries k4's off to k2 and k3 only; k1 fired at 60 s beside tab A's words",
  },
  {
    id: "C4-tie",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      post("k2"),
      post("k3", true, ["k2"]),
      post("k4", true, ["k3"]),
      post("k3"),
      wait(30),
      wait(5),
      post("k2", true, ["k1"]),
      wait(30),
    ],
    before: "10f874549c41 (carryReAsks one hop; 9e168bb9b2 is behavior-equal)",
    fixedBy: "c784a67d57 (P1)",
    note: "reader 1: the open middle comes from a re-raise; k4 fired at 60.5 s",
  },
  {
    id: "D1",
    seed: "k1armed",
    events: [
      dash("k2", ["k1"]),
      post("k3", true, ["k2"]),
      type("A", "k1"),
      wait(30),
      wait(30),
    ],
    before:
      "c784a67d57 (the walk stops at a live pin; an off on it is refused)",
    fixedBy: "a50df616cb (P2)",
    note: "reader 1: k2 a dashboard naming k1, k3 re-asks k2; k3 fired at 60.5 s",
  },
  {
    id: "D2",
    seed: "k1armed",
    events: [
      post("k2", true, ["k1"]),
      dash("k2"),
      post("k3", true, ["k2"]),
      type("A", "k1"),
      wait(30),
      wait(30),
    ],
    before:
      "c784a67d57 (the walk stops at a live pin; an off on it is refused)",
    fixedBy: "a50df616cb (P2)",
    note: "reader 1: k2 a decision re-ask of k1, then re-posted as a dashboard",
  },
  {
    id: "F2",
    seed: "k1armed",
    events: [
      dash("k2", ["k1"]),
      post("k3", true, ["k2"]),
      type("A", "k2"),
      wait(30),
      wait(30),
    ],
    before: "c784a67d57 (an off on a live pin is refused not_open)",
    fixedBy: "a50df616cb (P2)",
    note: "reader 1's store probe F2 as the page sees it: words on the dashboard itself",
  },
  {
    id: "F2b",
    seed: "k1nopick",
    events: [
      dash("k2", ["k1"]),
      post("k3", true, ["k2"]),
      trim("k1"),
      type("A", "k1"),
      wait(30),
      wait(30),
    ],
    before: "c784a67d57 (the gone-key walk stops at a live pin)",
    fixedBy: "a50df616cb (P2)",
    note: "reader 1's store probe F2b as the page sees it: the off for the gone k1",
  },
  {
    id: "P-L3-DROP",
    seed: "cap-plain",
    events: [
      post("k2", true, ["k1"]),
      post("k3", true, ["k2"]),
      post("k2"),
      trim("k1"),
      type("B", "k1"),
      wait(55),
      wait(5),
      net("B", "fail"),
      wait(30),
      wait(30),
    ],
    before: "b042b96e87 (the product); 10f874549c41's check dropped it as L-3",
    fixedBy: "d34f6fae91 (FX1); the check: round 10 C2",
    note: "reader 2: R9-FX1-S's silent fire, then two failed offs in tab B",
  },
  {
    id: "X3-L3a",
    seed: "cap-plain",
    events: [
      post("k2", true, ["k1"]),
      post("k3", true, ["k2"]),
      post("k2"),
      trim("k1"),
      type("B", "k1"),
      wait(60),
      net("A", "fail"),
      type("A", "k1"),
      wait(30),
    ],
    before: "b042b96e87 (the product); 10f874549c41's check dropped it as L-3",
    fixedBy: "d34f6fae91 (FX1); the check: round 10 C2",
    note: "reader 3: the fire at 60 s beside tab B's words; tab A's two failed offs come after it",
  },
  // Found by round 9's search at round 9's tree; the board-26 PM ruled each a named exclusion (2026-11-29T05:3xZ).
  {
    id: "Q-L1",
    seed: "k1armed",
    events: [
      post("k2", true, ["k1"]),
      post("k1", true, ["k2"]),
      type("A", "k1"),
      type("A", "k2"),
      clear("A", "k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "QL1",
    note: "a cycle (k1 and k2 name each other): the guard skips a re-ask that is its words' own pin, so no link forms when the words move to k2",
  },
  {
    id: "Q-E2",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      net("A", "hold"),
      wait(30),
      wait(30),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "E",
    note: "one failed off, then the 30 s retry held past the due: the line shows the whole time (E as widened)",
  },
  {
    id: "Q-I2",
    seed: "k1nopick",
    events: [
      frames("A", "drop"),
      { op: "dismiss", key: "k1" },
      type("A", "k1"),
      post("k1"),
      frames("A", "ok"),
      post("k2", true, ["k1"]),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "I",
    note: "I's window: a re-ask created while its settled, re-asked pin is armed with lost frames is armed with it (I as widened)",
  },
  // The named exclusions (invariant page section 7): each shortest form, which the oracle must recognise.
  {
    id: "X-E",
    seed: "k1armed",
    events: [net("A", "fail"), wait(30), type("A", "k1")],
    before: "",
    fixedBy: "",
    excludedAs: "E",
  },
  {
    id: "X-G",
    seed: "k1armed",
    events: [
      net("A", "fail"),
      type("A", "k1"),
      post("k2", true, ["k1"]),
      type("B", "k2"),
      clear("B", "k2"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "G",
  },
  {
    id: "X-G2",
    seed: "k1armed",
    events: [
      type("A", "k1"),
      post("k2"),
      type("A", "k2"),
      post("k1", true, ["k2"]),
      clear("A", "k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "G",
    note: "G's one-tab (update) form",
  },
  {
    id: "X-H",
    seed: "k1armed",
    events: [
      net("A", "hold"),
      type("A", "k1"),
      clear("A", "k1"),
      op("release", "A"),
      type("A", "k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "H",
  },
  {
    id: "X-I",
    seed: "k1nopick",
    events: [
      type("A", "k1"),
      frames("A", "drop"),
      { op: "dismiss", key: "k1" },
      post("k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "I",
  },
  {
    id: "X-K",
    seed: "k1nopick",
    events: [
      type("A", "k1"),
      { op: "dismiss", key: "k1" },
      { op: "sleep", tab: "A" },
      wait(95),
      post("k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "K",
  },
  // FX1's second random seed (20261130), ruled a named exclusion by the board-26 PM (2026-11-30T01:32Z).
  {
    id: "X-LR",
    seed: "k1nopick",
    events: [
      post("k2", true, ["k1"]),
      post("k3", true, ["k2"]),
      net("A", "lose"),
      type("B", "k1"),
      type("A", "k2"),
      clear("B", "k1"),
    ],
    before: "",
    fixedBy: "",
    excludedAs: "LR",
    note: "a restore beside tab A's words whose off came back lost; A's 30 s retry turns k3 off again before any pick",
  },
  // Round 10 (board-26's ruling of 2026-12-02T06:18Z on coder 7's product
  // stop): the protecting set grows in the middle of a running countdown (a
  // re-post that names the worded pin keeps its time). With the worded pin a
  // dashboard, the off waited for the words' next 30 s repeat and the pick
  // fired first: must-fail controls, red at 365aca2bec, green with F-a alone,
  // F-b alone and both. With it a decision: regressions, green throughout.
  // F-b (12bd918145) was reverted at 1e2347628e on Matt's SHIP-SIMPLE answer
  // (2026-12-03); F-a alone keeps every row green.
  {
    id: "SG-P1",
    seed: "cap-plain",
    events: [
      dash("k1"),
      type("B", "k1"),
      post("k2"),
      dialogOn("A", "k2", 75),
      wait(30),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "the dialog's 75 s kept through the re-post naming dashboard k1 at 60.5 s: 15 s left, fired at 75.5 s",
  },
  {
    id: "SG-P2",
    seed: "cap-plain",
    events: [
      dash("k1"),
      type("B", "k1"),
      post("k2"),
      wait(14),
      dialogOn("A", "k2", 75),
      wait(16),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "29 s left at the re-post: fired at 89.5 s, one second before B's repeat",
  },
  {
    id: "SG-P3",
    seed: "cap-plain",
    events: [
      dash("k1"),
      type("B", "k1"),
      post("k2"),
      wait(18),
      dialogOn("A", "k2", 75),
      wait(12),
      wait(30),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "3 s left at the re-post: fired at 93.5 s",
  },
  {
    id: "SG-P4",
    seed: "cap-plain",
    events: [
      post("k1", false),
      type("B", "k1"),
      post("k2"),
      dialogOn("A", "k2", 75),
      wait(30),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P1 with k1 a decision: the re-post starts off at once",
  },
  {
    id: "SG-P5",
    seed: "cap-plain",
    events: [
      post("k1", false),
      type("B", "k1"),
      post("k2"),
      wait(14),
      dialogOn("A", "k2", 75),
      wait(16),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P2 with k1 a decision",
  },
  {
    id: "SG-P6",
    seed: "cap-plain",
    events: [
      post("k1", false),
      type("B", "k1"),
      post("k2"),
      wait(18),
      dialogOn("A", "k2", 75),
      wait(12),
      wait(30),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P3 with k1 a decision",
  },
  {
    id: "SG-P7",
    seed: "cap-plain",
    events: [
      post("k1"),
      type("B", "k1"),
      post("k2"),
      wait(18),
      dialogOn("A", "k2", 75),
      wait(12),
      wait(30),
      wait(30),
      postAfter("k2", "PT15M", ["k1"]),
      wait(30),
      dash("k3"),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P3 with k1 a decision with a pick",
  },
  {
    id: "SG-P8",
    seed: "empty",
    events: [
      dash("k1"),
      type("B", "k1"),
      wait(25),
      post("k2"),
      wait(5),
      wait(30),
      post("k2", true, ["k1"]),
      wait(30),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "the agent's own time, pick unchanged: 25 s left at the re-post, fired at 85.5 s",
  },
  {
    id: "SG-P9",
    seed: "empty",
    events: [
      dash("k1"),
      type("B", "k1"),
      wait(4),
      post("k2"),
      wait(26),
      wait(30),
      post("k2", true, ["k1"]),
      wait(30),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "the agent's own time: 4 s left at the re-post, fired at 64.5 s",
  },
  {
    id: "SG-P10",
    seed: "empty",
    events: [
      post("k1", false),
      type("B", "k1"),
      wait(4),
      post("k2"),
      wait(26),
      wait(30),
      post("k2", true, ["k1"]),
      wait(30),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P9 with k1 a decision",
  },
  {
    id: "SG-P11",
    seed: "empty",
    events: [
      dash("k1"),
      type("B", "k1"),
      dash("k3"),
      wait(5),
      post("k2", true, ["k3"]),
      wait(25),
      wait(30),
      dash("k3", ["k1"]),
      wait(30),
    ],
    before: "365aca2bec (no F-a, no F-b)",
    fixedBy:
      "918955e020 (F-a); 12bd918145 (F-b) also alone, reverted at 1e2347628e",
    note: "through a second dashboard: k3 re-posted to name worded k1 with k2 naming k3, 5 s left, fired at 65.5 s",
  },
  {
    id: "SG-P12",
    seed: "empty",
    events: [
      post("k1", false),
      type("B", "k1"),
      dash("k3"),
      wait(5),
      post("k2", true, ["k3"]),
      wait(25),
      wait(30),
      dash("k3", ["k1"]),
      wait(30),
    ],
    before: "365aca2bec (green there too)",
    fixedBy:
      "(never armed: a decision keeps the off, so the re-post starts off)",
    note: "SG-P11 with k1 a decision",
  },
];

/**
 * Board-26, 2026-11-30T19:29Z: the controls on R1 after its fix (i) (a state
 * ends when no tab holds words on the pin any more) and (ii) (a turn-off counts
 * when the node accepted it, from any tab then holding words on the pin).
 * "pass": every at-rest state passes R1 and nothing counts. "fail": R1 is red
 * on an at-rest state (R6 may then count it under a fault's cause, which the
 * test prints). Run with PIN_ORDER_CONTROLS=1.
 */
/**
 * Board-26 20:38Z, R1 per holder: the controls, each read against its
 * expectation. A run's verdict: `stop` (a span past 30 s, a fire outside R3,
 * a margin under 29 s), `fault` (no stop, and some holder's time beside an
 * armed pick under an R3 fault, counted in R6), or `clean`. `pass` means any
 * verdict but `stop`. The seven earlier controls stay: R1-A and R1-B clean;
 * the five that failed the state-level check now read `fault`, each with the
 * span that shows why (going `clean` is a must-fail going green). S1 to S3
 * are must-pass by name. W1 is the new must-fail: a test-only switch
 * withholds a fault-free tab's turn-off, and its span runs past 30 s.
 */
export type SpanExpect = {
  tab: string;
  key: string;
  how: string;
  fault?: string;
  minLen?: number;
  maxLen?: number;
};

export const R1_CONTROLS: Array<{
  id: string;
  sequence: string;
  expect: "clean" | "fault" | "stop" | "pass";
  /** The test-only switch: withhold this tab's turn-offs (W1 only). */
  withhold?: string;
  /** Round 10 (G): the test-only frame switch: the node's frames reach no tab. */
  withholdFrames?: boolean;
  /** H-1 control (b): the test-only switch: this tab's offs once its hold has ended are withheld. */
  withholdAfterHold?: string;
  /** Round 10: a check control's own `before` (the check it is red against) and `fixedBy`. */
  before?: string;
  fixedBy?: string;
  spans?: SpanExpect[];
  /** Tabs with time under a fault's cause (R6). */
  r6?: Array<{ tab: string; cause: string }>;
  note: string;
}> = [
  {
    id: "R1-A",
    sequence: "[cap-offs] framesA=drop typeA(k2) post(k2,pick) clearA(k2)",
    expect: "clean",
    spans: [{ tab: "A", key: "k2", how: "words gone", maxLen: 0 }],
    note: "seed 141421 (a): the only holder clears its words at once; the later fire has no words beside it",
  },
  {
    id: "R1-B",
    sequence:
      "[k1armed] framesA=drop typeA(k1) post(k1) dismiss(k1) post(k1,pick) typeB(k1)",
    expect: "clean",
    spans: [
      {
        tab: "A",
        key: "k1",
        how: "unarmed at the node: off",
        maxLen: 0,
      },
    ],
    note: "seed 141421 (b): tab B types and its off, accepted at the node, turns k1 off at once, which ends tab A's span",
  },
  {
    id: "R1-F1",
    sequence:
      "[cap-offs] post(k2,pick) typeA(k2) typeB(k1) wait95s framesB=drop post(k2,pick,repeats:k1) framesB=ok netB=fail clearA(k2) wait30s",
    expect: "fault",
    spans: [
      { tab: "B", key: "k2", how: "fault", fault: "failed", maxLen: 30_000 },
    ],
    r6: [{ tab: "B", cause: "failed" }],
    note: "G at rest with the holder's next off failed: its span ends at the failure, its time after counts under failed (B drops the re-post's frame, added for round 10's F-b, which turned k2 off at that frame before B's fault; F-b was reverted at 1e2347628e, and with the drop kept the control still reads as expected there; the Pins PM 2026-12-02)",
  },
  {
    id: "R1-F2",
    sequence:
      "[cap-offs] post(k2,pick) typeA(k2) typeB(k1) wait95s framesB=drop post(k2,pick,repeats:k1) framesB=ok clearA(k2) netB=hold wait30s",
    expect: "fault",
    spans: [
      { tab: "B", key: "k2", how: "fault", fault: "held", maxLen: 30_000 },
    ],
    r6: [{ tab: "B", cause: "held" }],
    note: "G at rest with the holder's next off held: its span ends when the off is held (B drops the re-post's frame, as R1-F1)",
  },
  {
    id: "R1-F3",
    sequence:
      "[cap-offs] post(k2,pick) typeA(k2) typeB(k1) wait95s framesB=drop post(k2,pick,repeats:k1) framesB=ok clearA(k2) sleepB wait55s",
    expect: "fault",
    spans: [
      { tab: "B", key: "k2", how: "fault", fault: "asleep", maxLen: 30_000 },
    ],
    r6: [{ tab: "B", cause: "asleep" }],
    note: "G at rest with the holder asleep 55 s: its span ends as it sleeps (B drops the re-post's frame, as R1-F1)",
  },
  {
    id: "R1-C1",
    sequence:
      "[empty] framesA=drop framesB=drop typeA(k1) typeB(k1) post(k1,pick) netB=fail clearA(k1) wait30s",
    expect: "fault",
    spans: [
      { tab: "A", key: "k1", how: "words gone", maxLen: 0 },
      {
        tab: "B",
        key: "k1",
        how: "fault",
        fault: "failed",
        minLen: 30_000,
        maxLen: 30_000,
      },
    ],
    r6: [{ tab: "B", cause: "failed" }],
    note: "tab A's clear ends A's span only: B's runs on to its failed off at 30 s",
  },
  {
    id: "R1-C2",
    sequence: "[empty] framesA=drop typeA(k1) post(k1,pick) netA=fail wait30s",
    expect: "fault",
    spans: [
      {
        tab: "A",
        key: "k1",
        how: "fault",
        fault: "failed",
        minLen: 30_000,
        maxLen: 30_000,
      },
    ],
    r6: [{ tab: "A", cause: "failed" }],
    note: "the holder's off at 30 s never reaches the node: its span ends by the fault, never as a turn-off",
  },
  {
    id: "S1",
    sequence:
      "[cap-offs] post(k2) framesA=drop wait95s typeA(k1) post(k1,pick,repeats:k2) typeB(k2)",
    expect: "pass",
    note: "depth 12 seed 271828: tab B's off turns k1 off at once; A's span ends with it",
  },
  {
    id: "S2",
    sequence:
      "[k1armed] typeA(k1) sleepA post(k2,pick) dismiss(k1) post(k1,pick,repeats:k2) wait55s typeB(k1)",
    expect: "pass",
    note: "depth 12 seed 6994: A is asleep beside the armed pick (R6), B's off turns it off at once",
  },
  {
    id: "S3",
    sequence:
      "[cap-starred] typeA(k1) dismiss(k1) sleepA post(k2) withdraw(k2) post(k1,pick) netA=fail typeB(k1)",
    expect: "pass",
    note: "depth 12 seed 6994: A is asleep, B's off turns k1 off at once",
  },
  {
    id: "W1",
    sequence: "[empty] typeA(k1) post(k1,pick) wait40s clearA(k1)",
    expect: "stop",
    withhold: "A",
    spans: [{ tab: "A", key: "k1", how: "words gone", minLen: 30_001 }],
    note: "the must-fail: tab A's turn-offs are withheld (no fault), its words stand 40 s beside the armed pick",
  },
  // Round 10, C1 (design section 3, readers 1 to 3): a fire beside a fault-free holder, judged at its instant, per tab.
  {
    id: "P-W2a",
    sequence: "[k1armed] typeA(k1) wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check)",
    fixedBy: "round 10 C1",
    note: "reader 2: W1 run to the fire, no fault at all",
  },
  {
    id: "P-W2b",
    sequence: "[k1armed] typeA(k1) sleepA wakeA wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted as holder asleep)",
    fixedBy: "round 10 C1",
    note: "reader 2: a zero-length sleep before the span is not a fault at the fire",
  },
  {
    id: "P-W2c",
    sequence:
      "[k1armed] netB=fail typeB(k1) netB=hold typeA(k1) wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted as holder failed, from tab B)",
    fixedBy: "round 10 C1",
    note: "reader 2: tab B faulted, tab A fault-free at the fire",
  },
  {
    id: "X3-W2a",
    sequence: "[empty] typeA(k1) typeB(k1) sleepB post(k1,pick) wait60s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted as holder asleep, from tab B)",
    fixedBy: "round 10 C1",
    note: "reader 3: B asleep beside A, fault-free with its offs withheld",
  },
  {
    id: "X3-W2b",
    sequence:
      "[empty] typeA(k1) typeB(k1) netB=fail post(k1,pick) netB=hold wait60s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted as holder failed, from tab B)",
    fixedBy: "round 10 C1",
    note: "reader 3: as X3-W2a, B's one off failed and its next held",
  },
  {
    id: "W1-fire",
    sequence: "[empty] typeA(k1) post(k1,pick) wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check stops it too)",
    fixedBy: "",
    note: "reader 1: the single fault-free holder to the fire",
  },
  {
    id: "W1-fire-B-faulted",
    sequence:
      "[empty] typeA(k1) typeB(k1) netB=fail post(k1,pick) netB=hold wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted from tab B)",
    fixedBy: "round 10 C1",
    note: "reader 1: tab B's failed then held offs never excuse fault-free A",
  },
  {
    id: "W1-fire-slept-0s",
    sequence: "[empty] typeA(k1) post(k1,pick) sleepA wakeA wait30s wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check: admitted as holder asleep)",
    fixedBy: "round 10 C1",
    note: "reader 1: a sleep that ended is not a current fault",
  },
  // Round 10, C2: L-3 in one tab beside a fault-free tab.
  {
    id: "W1-then-B-L3",
    sequence:
      "[empty] typeA(k1) post(k1,pick) wait40s clearA(k1) netB=fail typeB(k1) wait30s",
    expect: "stop",
    withhold: "A",
    before: "10f874549c41 (its check dropped the run at B's L-3)",
    fixedBy: "round 10 C2",
    note: "reader 1: A's span past 30 s is recorded before tab B's L-3 and is kept",
  },
  // Round 10, G (the Pins PM, 2026-12-01 18:18Z): every fault-free tab sees a turn-off within 30 s.
  {
    id: "G1",
    sequence: "[k1armed] typeA(k1) wait35s",
    expect: "stop",
    withholdFrames: true,
    before: "(no G before round 10)",
    fixedBy: "round 10 G",
    note: "the must-fail: tab A's off turns k1 off; the frame is withheld, so fault-free tab B never sees it",
  },
  {
    id: "G1-ok",
    sequence: "[k1armed] typeA(k1) wait35s",
    expect: "clean",
    note: "G1 with its frame: tab B sees the turn-off by the frame, tab A by its answer",
  },
  // H-1 (board-26, 2026-12-02; Q3, shape H): held = the tab's network holding at that instant
  // AND a turn-off for the protected pins pending, queued or in flight (orderAtRest.ts heldOn).
  {
    id: "H1-a",
    sequence:
      "[k1armed] netA=hold typeA(k1) clearA(k1) releaseA typeA(k1) wait30s wait30s",
    expect: "fault",
    spans: [{ tab: "A", key: "k1", how: "fault", fault: "held", maxLen: 0 }],
    r6: [{ tab: "A", cause: "held" }],
    before: "bec447c32f (R1's held, an off sent only: a 60 s span, a stop)",
    fixedBy: "H-1",
    note: "shape H: tab A's off waits in its guard behind its own read, held under the network's hold; held from then, not a span",
  },
  {
    id: "H1-b",
    sequence:
      "[k1armed] netA=hold typeA(k1) clearA(k1) releaseA typeA(k1) wait5s netA=ok wait30s wait5s clearA(k1)",
    expect: "stop",
    withholdAfterHold: "A",
    spans: [
      {
        tab: "A",
        key: "k1",
        how: "words gone",
        minLen: 30_001,
      },
    ],
    note: "control (b), the must-fail: the hold ends at 5.5 s and the queued turn-off's release is withheld, so the pick stays armed beside A's words 35 s after it: a stop, nothing borrowed from the ended hold",
  },
  {
    id: "H1-b-ok",
    sequence:
      "[k1armed] netA=hold typeA(k1) clearA(k1) releaseA typeA(k1) wait5s netA=ok wait30s wait5s clearA(k1)",
    expect: "fault",
    spans: [
      {
        tab: "A",
        key: "k1",
        how: "unarmed at the node: off",
        maxLen: 0,
      },
    ],
    r6: [{ tab: "A", cause: "held" }],
    note: "control (b) as built: the queued turn-off goes when the hold ends and turns k1 off at once",
  },
];
