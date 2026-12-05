// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 round 10: the harness's judgments, moved out of orderHarness.ts
 * unchanged (the repo's max-lines rule): what the page shows, each holder
 * tab's own fault at a fire (C1), BH1, why a pin is unarmed at the node
 * (C3 iv), and the checks at rest, at a restore, at a fire and of LR at the
 * run's end. Each takes the harness `H` it judges.
 */
import { faultCarried } from "./orderAtRest";
import type { PinOrderHarness, WordsEpisode } from "./orderHarness";
import { time, type Any, type Tab, type Violation } from "./orderWorld";

export const ARMED_ROWS =
  "SELECT key, pin_id, deadline_at FROM session_pins WHERE session_id = ? AND status = 'open' AND deadline_at IS NOT NULL AND (deadline_by IS NULL OR deadline_by != 'off') AND json_extract(content_json, '$.ifUnanswered') IS NOT NULL AND key NOT LIKE 'f%'";

/** What the page shows: a failed-off line on any of these pins, in any tab. */
export function screenShown(H: PinOrderHarness, keys: string[]): string {
  const lines: string[] = [];
  for (const tab of H.tabs) {
    for (const k of new Set(keys)) {
      if (tab.mods.words.pickOffFailure?.(H.session.id, k))
        lines.push(`${k} in tab ${tab.name}`);
    }
  }
  return lines.length
    ? `the failed-off line shows on ${lines.join(", ")}`
    : "nothing on screen";
}

/** Round 10 (C1, E per tab): the failed-off line on any of these pins, as this tab shows it. */
export function screenIn(
  H: PinOrderHarness,
  tab: Tab,
  keys: string[]
): boolean {
  return [...new Set(keys)].some(
    k => !!tab.mods.words.pickOffFailure?.(H.session.id, k)
  );
}

/** Round 10 (BH1, Matt's words): the agent asked again, while `tab` slept, a pin that had closed. */
export function bh1(H: PinOrderHarness, tab: Tab, pinId: string): boolean {
  const at = H.armedAt.get(pinId);
  return (
    tab.asleep &&
    H.armedBy.get(pinId) === "node" &&
    H.armedAfresh.has(pinId) &&
    at !== undefined &&
    at >= tab.asleepSince
  );
}

/**
 * Round 10 (C1): the fault of its own tab `name` carries at this instant
 * beside `key`'s pick, as a label, or null: R1's `faultCarried` (asleep,
 * L-3, held by H-1's one definition (`heldOn`), its last off on them since
 * its words lost or failed), else its own ER3 window (each of its offs for
 * these words sent and not answered) or its own E window (the line shows
 * in it and its last failed off on these pins has no later one landed).
 * Never another tab's fault, never one that has cleared.
 */
export function ownFault(
  H: PinOrderHarness,
  name: string,
  key: string,
  pinId: string,
  worded: string[]
): string | null {
  const t = H.tab(name);
  const eps = worded
    .map(w => H.words.get(name)!.get(w))
    .filter((x): x is WordsEpisode => !!x);
  if (!eps.length) return null;
  const since = Math.min(...eps.map(x => x.since));
  const concerns = [key, ...worded];
  const c = faultCarried(t, concerns, since, time.now, null);
  const log = t.offLog.filter(o => concerns.includes(o.key) && o.at >= since);
  let fail = -1;
  log.forEach((o, n) => {
    if (o.what === "failed") fail = n;
  });
  const e =
    fail >= 0 &&
    !log.slice(fail + 1).some(o => o.what === "landed") &&
    screenIn(H, t, concerns);
  // The label, in round 9's order (its windows before a holder's fault); any one admits.
  if (c?.cause === "asleep" && bh1(H, t, pinId)) return "accepted: BH1";
  if (eps.every(x => x.sent && !x.answered)) return "accepted: ER3";
  if (e) return "E";
  return c ? `holder ${c.cause}` : null;
}

/** Round 10 (C3 iv): why a pin is no longer armed at the node. */
export function unarmedCause(H: PinOrderHarness, pinId: string): string {
  const r = H.world.store.db
    .query(
      "SELECT status, deadline_at, deadline_by, content_json, closure_json FROM session_pins WHERE session_id = ? AND pin_id = ?"
    )
    .get(H.session.id, pinId) as Any;
  if (!r) return "gone (trimmed or evicted)";
  const json = (x: unknown): Any => {
    try {
      return typeof x === "string" ? JSON.parse(x) : null;
    } catch {
      return null;
    }
  };
  switch (r.status) {
    case "open":
      if (r.deadline_by === "off") return "off";
      if (json(r.content_json)?.ifUnanswered === undefined)
        return "pick removed";
      return r.deadline_at == null ? "deadline cleared" : "still armed";
    case "withdrawn":
      return json(r.closure_json)?.how === "superseded"
        ? "supersede"
        : "withdraw";
    case "answered":
      return "answer";
    case "auto-answered":
      return "automatic pick";
    case "dismissed":
      return "dismiss";
    case "live":
      return "made a dashboard";
    default:
      return `status ${r.status}`;
  }
}

/**
 * At rest: a pick armed beside standing words, with nothing on screen and no
 * off on its way, is a fire waiting for its time (the incident's state).
 */
export function checkAtRest(H: PinOrderHarness): void {
  const rows = H.world.store.db.query(ARMED_ROWS).all(H.session.id) as Array<{
    key: string;
    pin_id: string;
  }>;
  for (const { key, pin_id } of rows) {
    const worded = H.protectingWords(key, pin_id);
    if (worded.length === 0) continue;
    const holders: Array<{ tab: Tab; ep: WordsEpisode }> = [];
    for (const w of worded)
      for (const t of H.wordsOn(w))
        holders.push({ tab: H.tab(t), ep: H.words.get(t)!.get(w)! });
    if (holders.every(h => h.ep.sent && !h.ep.answered)) continue; // ER3
    const pending = H.tabs.some(t =>
      [...t.held, ...t.inflight.map(i => i.req)].some(
        r => r.kind === "off" && (r.key === key || worded.includes(r.key))
      )
    );
    if (pending) continue;
    // An event's off waits at most the guard's 5 s window (EVENT_OFF_WINDOW_MS): a
    // holder tab's one-shot timer inside it is that off on its way.
    const soon = [...time.timers.values()].some(
      t =>
        t.eventOff &&
        holders.some(h => h.tab.name === t.ctx) &&
        t.at - time.now <= 5_000
    );
    if (soon) continue;
    const screen = screenShown(H, [key, ...worded]);
    if (screen !== "nothing on screen") continue;
    const armedAt = H.armedAt.get(pin_id);
    const asleep = holders.every(h => h.tab.asleep);
    const concerns = (k: string) => k === key || worded.includes(k);
    // H: a holder tab's read or turn-on of the pin is out, and its off waits behind it.
    const h = holders.some(x =>
      [...x.tab.held, ...x.tab.inflight.map(i => i.req)].some(
        r => (r.kind === "get" || r.kind === "at") && concerns(r.key)
      )
    );
    // I (widened, the board-26 PM 2026-11-29): every holder tab lost a frame
    // for the pin, or for the pin it re-asks, after that pin was armed.
    const lostAfterArm = (tab: Tab, k: string, ids: string[]) =>
      ids.some(id => {
        const at = H.armedAt.get(id);
        return at !== undefined && (tab.droppedAt.get(k) ?? -1) >= at;
      });
    const i = holders.every(
      x =>
        lostAfterArm(x.tab, key, [pin_id]) ||
        worded.some(
          w => w !== key && lostAfterArm(x.tab, w, H.pinIds.get(w) ?? [])
        )
    );
    // Q-L1 (the board-26 PM 2026-11-29): a holder tab's own restore armed the
    // re-ask, and an off answer told every holder tab it re-asks the words'
    // pin, yet none holds a link from it.
    const ql1 =
      !worded.includes(key) &&
      holders.some(x => H.armedBy.get(pin_id) === x.tab.name) &&
      holders.every(x => toldUnlinked(H, x.tab, key, worded));
    const sig = `${key}|${worded.join("+")}`;
    if (H.atRestSeen.has(sig)) continue;
    H.atRestSeen.add(sig);
    const family = faultsAt(H, worded, key);
    const v: Violation = {
      kind: "armed-beside-words",
      at: time.now,
      step: H.step,
      key,
      family,
      detail: `${key}'s pick is armed at rest while words stand on ${worded.join("+")} (tab ${holders.map(h => h.tab.name).join("+")}), no off on its way, nothing on screen`,
      rel: worded.includes(key) ? "self" : "re-ask",
      ...(h
        ? { excluded: "H" as const }
        : i
          ? { excluded: "I" as const }
          : ql1
            ? { excluded: "QL1" as const }
            : {}),
      ...(asleep && holders.every(h => bh1(H, h.tab, pin_id))
        ? { accepted: "BH1 (armed while the app slept)" }
        : asleep
          ? { accepted: "holder asleep (no tab can act)" }
          : {}),
    };
    H.result.violations.push(v);
    H.rec.label(v, H.armedBy.get(pin_id), pin_id, armedAt);
  }
}

export function checkRestore(H: PinOrderHarness, tab: Tab, key: string): void {
  const pinId = H.row(key)?.pin_id;
  const worded = H.protectingWords(key, pinId);
  if (worded.length === 0) return;
  const holders = worded.flatMap(w => H.wordsOn(w));
  const asleep = holders.every(h => H.tab(h).asleep);
  const sid = H.session.id;
  const rel = worded.includes(key) ? "self" : "re-ask";
  // K: this tab cannot see the words, because each holder slept past its marks' life and woke.
  const k =
    worded.every(w => !tab.mods.words.pinHasWords(sid, w)) &&
    holders.every(h => H.tab(h).sleptLong && !H.tab(h).asleep);
  // G: no off answer told this tab the pin re-asks the worded one, and it holds no link to it.
  const g =
    rel === "re-ask" &&
    worded.every(
      w =>
        tab.mods.words.linkedWords?.(sid, key) !== w &&
        !tab.learned.get(key)?.has(w)
    );
  // Q-L1: this tab holds every one of these words itself, an off answer told it
  // the pin re-asks them, and it holds no link from the pin to them.
  const ql1 =
    rel === "re-ask" &&
    worded.every(w => H.words.get(tab.name)!.has(w)) &&
    toldUnlinked(H, tab, key, worded);
  const v: Violation = {
    kind: "restore-beside-words",
    at: time.now,
    step: H.step,
    key,
    family: faultsAt(H, worded, key),
    detail: `tab ${tab.name} turned ${key}'s pick back on while words stand on ${worded.join("+")} in tab ${holders.join("+")}`,
    rel,
    ...(k
      ? { excluded: "K" as const }
      : g
        ? { excluded: "G" as const }
        : ql1
          ? { excluded: "QL1" as const }
          : {}),
    ...(asleep
      ? { accepted: "holder-asleep (listed: needs a design call)" }
      : {}),
  };
  H.result.violations.push(v);
  if (pinId) H.rec.restore(pinId, tab.name, time.now, v.excluded === "G");
  // LR (round 9 FX1; the board-26 PM, 2026-11-30T01:32Z): a re-ask restore by
  // a tab holding none of the words, while every tab holding them last saw
  // its off on them, or on this pin, come back lost (it reached the node, its
  // answer did not). Decided at the end of the run (`settleLR`).
  const concerns = [key, ...worded];
  if (
    !v.excluded &&
    !v.accepted &&
    rel === "re-ask" &&
    !holders.includes(tab.name) &&
    holders.every(h => {
      const since = Math.max(
        ...worded
          .map(w => H.words.get(h)!.get(w)?.since)
          .filter((x): x is number => x !== undefined)
      );
      const last = H.tab(h)
        .offOutcomes.filter(o => concerns.includes(o.key) && o.at >= since)
        .at(-1);
      return last?.how === "lost";
    })
  ) {
    H.lrPending.push({ v, holders: [...new Set(holders)], concerns });
  }
}

/**
 * LR's repair: each holder tab's off on the words, or on the pin, went
 * through (answered ok) after the restore and within the shortest pick time
 * (one minute), and the pin never fired beside words in the run. Only then
 * is the restore excluded as LR; otherwise it stays counted.
 */
export function settleLR(H: PinOrderHarness): void {
  for (const { v, holders, concerns } of H.lrPending) {
    const repaired = holders.every(h =>
      H.tab(h).offOutcomes.some(
        o =>
          concerns.includes(o.key) &&
          o.how === "ok" &&
          o.at > v.at &&
          o.at <= v.at + 60_000
      )
    );
    const fired = H.result.violations.some(
      x => x.kind === "fire-beside-words" && x.key === v.key && x.step >= v.step
    );
    if (repaired && !fired) v.excluded = "LR";
  }
}

/**
 * The faults the holder tabs of the words on `worded` carry at this instant
 * on those pins or on `key`, by R1's one definition (`faultCarried`, round
 * 10 C3 i): a label on an at-rest state or a restore, never an admission.
 */
export function faultsAt(
  H: PinOrderHarness,
  worded: string[],
  key: string
): string[] {
  const out = new Set<string>();
  for (const name of new Set(worded.flatMap(w => H.wordsOn(w)))) {
    const since = Math.min(
      ...worded
        .map(w => H.words.get(name)!.get(w)?.since)
        .filter((x): x is number => x !== undefined)
    );
    const c = faultCarried(
      H.tab(name),
      [key, ...worded],
      since,
      time.now,
      null
    );
    if (c) out.add(c.cause);
  }
  return [...out];
}

/**
 * Q-L1: an off answer told `tab` that `key` re-asks each of the words' pins
 * this tab holds words on, and the tab holds no link from `key` to any of them.
 */
export function toldUnlinked(
  H: PinOrderHarness,
  tab: Tab,
  key: string,
  worded: string[]
): boolean {
  const mine = worded.filter(w => H.words.get(tab.name)!.has(w));
  return (
    mine.length > 0 &&
    mine.every(
      w =>
        !!tab.learned.get(key)?.has(w) &&
        tab.mods.words.linkedWords?.(H.session.id, key) !== w
    )
  );
}

/**
 * Round 10 (C1): a fire is judged at its instant, per tab. Every tab holding
 * words on a pin the firing pick protects is listed with the fault of its
 * own it carries now (`ownFault`); one fault-free holder makes it a stop.
 */
export function checkFire(
  H: PinOrderHarness,
  key: string,
  pinId: string
): void {
  const worded = H.protectingWords(key, pinId);
  if (worded.length === 0) return;
  const holders = [...new Set(worded.flatMap(w => H.wordsOn(w)))].map(tab => ({
    tab,
    fault: ownFault(H, tab, key, pinId, worded),
  }));
  const faults = holders.map(h => h.fault);
  const all = faults.every(f => f !== null);
  const free = holders.filter(h => h.fault === null).map(h => h.tab);
  H.result.violations.push({
    kind: "fire-beside-words",
    at: time.now,
    step: H.step,
    key,
    holders,
    family: faults.filter((f): f is string => f !== null),
    detail: `${key}'s pick fired while words stand on ${worded.join("+")} (tab ${holders.map(h => h.tab).join("+")}); ${screenShown(H, [key, ...worded])}${free.length ? `; fault-free at the fire: tab ${free.join("+")}` : ""}`,
    rel: worded.includes(key) ? "self" : "re-ask",
    screen: screenShown(H, [key, ...worded]),
    ...(all && faults.every(f => f === "E") ? { excluded: "E" as const } : {}),
    ...(all && faults.every(f => f!.startsWith("accepted: "))
      ? { accepted: faults[0]!.slice("accepted: ".length) }
      : {}),
  });
}
