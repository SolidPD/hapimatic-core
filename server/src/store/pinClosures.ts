// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import {
  countedClosure,
  isReservedPinKey,
  PIN_MAX_OPEN_PER_SESSION,
  type Pin,
  type PinAnswer,
  type PinClosure,
  type PinContent,
  type PinStatus,
} from "@hapi/protocol";

import {
  DEADLINE_ASSIGN,
  deadlineOf,
  deadlineParams,
  operatorChange,
  type DeadlineState,
} from "./pinDeadlineRules";
import type { PinDeadlineOutcome, PinRow } from "./pinStore";

// A pin settled elsewhere (issue #6456, epic #6446): the `session_pins` state
// beside a pin that says it was closed as superseded, what it repeats, whether
// the operator reopened it, and a Detected pin's codes and links. `PinStore`
// owns the upsert and calls the helpers here; `PinClosureStore` is the rest,
// kept out of pinStore.ts, which is near the 1,500-line lint limit.
//
// A superseded pin keeps status `withdrawn`, because a client drops a status it
// does not know (`web/src/lib/pins/ledger.ts`); `closure_json` tells it apart,
// and it is never an answer. `reopened_at` is set once, when the operator
// reopens such a pin, and nothing clears it (R8).

/**
 * #6994 round 7 (A1, W1): an open pin re-asking a closed one that an off on
 * the closed pin reached: whether this off changed it, and the running time it
 * replaced (null when none ran).
 */
export type PinReAskOff = {
  pin: Pin;
  changed: boolean;
  replacedAt: number | null;
};

/** The key prefix of a Detected pin (`DETECTED_PIN_PREFIX`, pinTurnCheck.ts). */
export const DETECTED_KEY_PREFIX = "detected:";

/** A pin linked to an open Detected pin, by the agent or by the server (R4). */
export type PinDetectedLink = {
  pinId: string;
  by: "agent" | "server";
  /** ISO-8601 UTC. */
  at: string;
};

/**
 * What a Detected pin keeps beside its content (`detected_json`): the
 * answer-key codes of its message (null when any ask of it was not an answer key
 * with codes), and the pins linked to it. Server-owned, never on the wire.
 */
export type PinDetectedState = {
  codes: string[] | null;
  links: PinDetectedLink[];
};

/** The most pins one Detected pin may be linked to. */
export const PIN_DETECTED_LINKS_MAX = 16;

/** An open Detected pin, with what the follow service decides on. */
export type OpenDetectedPin = {
  key: string;
  pinId: string | null;
  createdAt: number;
  starred: boolean;
  reopened: boolean;
  /** An answers entry the operator made: he wrote on the pin. */
  operatorAnswered: boolean;
  state: PinDetectedState;
};

/**
 * A stored closure, or null when there is none or it does not parse. Only this
 * module and `PinStore` write one, so a wrong shape means a newer binary wrote
 * one this build cannot read; it reads as none.
 */
export function parseClosure(
  json: string | null | undefined
): PinClosure | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as Record<string, unknown> | null;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.how === "string" &&
      typeof value.rule === "string" &&
      typeof value.by === "string" &&
      typeof value.at === "string"
    ) {
      return value as unknown as PinClosure;
    }
  } catch {
    // A row this build cannot read keeps no closure.
  }
  return null;
}

/** The row's closure while it counts (`countedClosure`), else null. */
export function rowClosure(
  row: Pick<PinRow, "status" | "closure_json" | "reopened_at">
): PinClosure | null {
  return countedClosure({
    status: row.status,
    closure: parseClosure(row.closure_json),
    reopenedAt: row.reopened_at
      ? new Date(row.reopened_at).toISOString()
      : null,
  });
}

/** A Detected pin's stored state; an unreadable one reads as empty. */
export function parseDetected(
  json: string | null | undefined
): PinDetectedState {
  const empty: PinDetectedState = { codes: null, links: [] };
  if (!json) return empty;
  try {
    const value = JSON.parse(json) as Partial<PinDetectedState> | null;
    if (!value || typeof value !== "object") return empty;
    const codes = Array.isArray(value.codes)
      ? value.codes.filter((c): c is string => typeof c === "string")
      : null;
    const links = Array.isArray(value.links)
      ? value.links.filter(
          (l): l is PinDetectedLink =>
            !!l &&
            typeof l === "object" &&
            typeof l.pinId === "string" &&
            (l.by === "agent" || l.by === "server") &&
            typeof l.at === "string"
        )
      : [];
    return { codes: codes && codes.length > 0 ? codes : null, links };
  } catch {
    return empty;
  }
}

/** The content's `repeats` as its column, or null for none. */
export function repeatsJson(content: PinContent): string | null {
  return content.repeats && content.repeats.length > 0
    ? JSON.stringify(content.repeats)
    : null;
}

/** A stored list of pin IDs; an unreadable one reads as empty. */
function parseIds(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * #6994 round 9 (A, F): a pin's kept links, every pin ID its posts have ever
 * named: the stored links, the stored `repeats` (a row a build before round 9
 * wrote), and `content.repeats` when given. They only grow, because a post
 * that leaves a name out is not a statement that the question changed (the
 * board-26 PM, 2026-11-29).
 */
export function pinLinks(
  row: Pick<PinRow, "off_links_json" | "repeats_json"> | null,
  content?: PinContent
): string[] {
  const all = [
    ...parseIds(row?.off_links_json),
    ...parseIds(row?.repeats_json),
    ...(content?.repeats ?? []),
  ];
  return [...new Set(all)];
}

/** {@link pinLinks} as its column, or null for none. */
export function pinLinksJson(
  row: Pick<PinRow, "off_links_json" | "repeats_json"> | null,
  content?: PinContent
): string | null {
  const links = pinLinks(row, content);
  return links.length > 0 ? JSON.stringify(links) : null;
}

/** The most evicted pins one session keeps in `session_pin_evictions`. */
export const PIN_EVICTIONS_MAX_PER_SESSION = 500;

/** A pin the 500-pin cap evicted, as `session_pin_evictions` keeps it. */
type EvictedPinRow = { pin_id: string; key: string; off: number };

/**
 * The `detected_json` to write for `key` (a Detected key only, else null):
 * `codes` replaces the stored codes when given (undefined keeps them), and the
 * stored links are always kept, so an update keeps its links.
 */
export function detectedJsonFor(
  key: string,
  codes: string[] | null | undefined,
  prev: string | null | undefined
): string | null {
  if (!key.startsWith(DETECTED_KEY_PREFIX)) return null;
  const kept = parseDetected(prev);
  const next: PinDetectedState = {
    codes:
      codes === undefined
        ? kept.codes
        : codes && codes.length > 0
          ? [...codes]
          : null,
    links: kept.links,
  };
  if (next.codes === null && next.links.length === 0) return null;
  return JSON.stringify(next);
}

/** What `PinClosureStore` reads through `PinStore`. */
export type PinClosureHost = {
  getRow(sessionId: string, key: string): PinRow | null;
  toPin(row: PinRow): Pin;
  countOpen(sessionId: string): number;
};

/**
 * The closure writes and the follow service's reads (#6456). Every write is one
 * statement or one `.immediate()` transaction, so a deferred read-then-write
 * never meets SQLITE_BUSY without waiting (#3631).
 */
export class PinClosureStore {
  constructor(
    private readonly db: Database,
    private readonly host: PinClosureHost
  ) {}

  /**
   * R1: close an open pin because its ask was settled elsewhere. ONE statement
   * sets the status, the closure, `updated_at` and the deadline clear, so a crash
   * can never leave a `withdrawn` pin with no reason. No answer is recorded.
   * Refused (no change) once the operator has reopened the pin (R8), and on
   * anything but an `open` pin. Null for an absent key.
   */
  supersede(
    sessionId: string,
    key: string,
    closure: PinClosure,
    now: number = Date.now()
  ): { pin: Pin; changed: boolean } | null {
    if (!this.host.getRow(sessionId, key)) return null;
    const changed = this.supersedeRow(sessionId, key, closure, now);
    return {
      pin: this.host.toPin(this.host.getRow(sessionId, key) as PinRow),
      changed,
    };
  }

  /** `supersede`'s statement; true when a row changed. */
  private supersedeRow(
    sessionId: string,
    key: string,
    closure: PinClosure,
    now: number
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE session_pins
         SET status = 'withdrawn', closure_json = ?, updated_at = ?, deadline_at = NULL
         WHERE session_id = ? AND key = ? AND status = 'open' AND reopened_at IS NULL`
      )
      .run(JSON.stringify(closure), now, sessionId, key);
    return result.changes > 0;
  }

  /** The open pins `replace` supersedes for `content` (R9), in `repeats` order. */
  private replaceable(sessionId: string, content: PinContent): PinRow[] {
    const rows: PinRow[] = [];
    for (const pinId of content.repeats ?? []) {
      const row = this.db
        .prepare(
          `SELECT * FROM session_pins
           WHERE pin_id = ? AND session_id = ? AND status = 'open'
             AND reopened_at IS NULL`
        )
        .get(pinId, sessionId) as PinRow | null;
      if (!row || row.key === content.key || isReservedPinKey(row.key)) {
        continue;
      }
      rows.push(row);
    }
    return rows;
  }

  /**
   * #6994 (round 5, D1R; round 6, ilv-F3): whether a pin of this session that
   * `content.repeats` names holds the operator's off, whatever its status, so
   * the new pin starts off (`createDeadline`). An open one is the pin `replace`
   * supersedes; a closed one keeps its off (`closeRow` and the answer leave
   * `deadline_by`), so a re-ask after the agent withdrew the old pin keeps it
   * too. Its own query: `replaceable` supersedes open pins only. `PinStore.upsert`
   * asks inside the write's own transaction, before the insert or update.
   * Round 9: `pinIds` is a create's `repeats` or an update's kept links (A, F),
   * and a pin the cap evicted holding the off counts as well (D).
   */
  replacesOperatorOff(sessionId: string, pinIds: readonly string[]): boolean {
    const named = this.db.prepare(
      `SELECT 1 FROM session_pins
       WHERE pin_id = ? AND session_id = ? AND deadline_by = 'off'`
    );
    const evicted = this.db.prepare(
      `SELECT 1 FROM session_pin_evictions
       WHERE pin_id = ? AND session_id = ? AND off = 1`
    );
    return pinIds.some(
      pinId =>
        named.get(pinId, sessionId) !== null ||
        evicted.get(pinId, sessionId) !== null
    );
  }

  /**
   * #6994 round 7 (A1; the board-26 PM's reading of Matt's BH1,
   * 2026-11-28T20:30Z): the operator's off on a closed pin, which the words
   * guard sends while the operator's words stand on it. It is recorded on the
   * pin with no pick (its pending report, if any, kept), so a re-raise keeps it
   * (`reconcileDeadline`) and a re-ask naming the pin starts off
   * ({@link replacesOperatorOff}). Every open pin of the session whose
   * `repeats` names it gets the operator's off too ({@link operatorChange}), as
   * if sent to that pin, because the words that keep it off stand on the closed
   * one; a closed pin naming it keeps the off the same way, and the open pins
   * naming that one are reached in turn ({@link offReAsks}). A move stays
   * refused. Round 10 (P2): an off on a live pin (a dashboard) is no longer
   * refused: it answers with the same walk, so the page's hop by hop follow
   * goes on past it. Round 10 (F-a, board-26's ruling of 2026-12-02T06:18Z):
   * the dashboard keeps the off exactly as a closed pin does. It is inert
   * there (a dashboard holds no pick, so it gains no pick and no time, and the
   * page shows a pick only on an open pin), but an agent write that later names
   * the dashboard finds it ({@link replacesOperatorOff}) and starts off, and a
   * dashboard re-posted to name it carries the off down its own chain
   * ({@link carryReAsks}), because the words on it stand. Without it, a pin
   * re-posted to name the dashboard kept its running time until the words'
   * next 30 s repeat, and fired first when less time than that was left.
   * `PinStore.setDeadline` calls this inside its own transaction.
   */
  offClosed(
    row: PinRow,
    request: { at: number } | { off: true },
    now: number,
    newId: () => string
  ): PinDeadlineOutcome {
    if (!("off" in request)) return { refused: "not_open" };
    const changed = this.keepOff(row);
    const reAsks = this.offReAsks(row, request, now, newId);
    return {
      pin: this.host.toPin(this.host.getRow(row.session_id, row.key) as PinRow),
      changed,
      replacedAt: null,
      ...(reAsks.length > 0 ? { reAsks } : {}),
    };
  }

  /**
   * The operator's off on `row` reaches every pin of its session whose
   * `repeats` names it, whatever `row`'s status: an open one gets the off, as
   * if sent to it; a closed one keeps it, and the pins naming that one are
   * reached in turn. Each open one is returned, changed or not, with the
   * running time this off replaced, so the words guard links it to the words
   * on `row` and holds that time (W1). #6994 round 8 (P-A, P-B; Matt's R8
   * answer, 2026-11-28T23:41:34Z): `PinStore.setDeadline` calls it for an off
   * on an open pin too, so a re-ask of a reopened or re-raised pin is reached.
   * A move reaches none. Inside the caller's transaction.
   */
  offReAsks(
    row: PinRow,
    request: { at: number } | { off: true },
    now: number,
    newId: () => string
  ): PinReAskOff[] {
    if (!("off" in request)) return [];
    // Round 9 (D): the words on a key stand for every pin it has had, so the
    // pins the cap evicted under it are walked from as well.
    const gone = this.offEvictedIds(row.session_id, row.key);
    return this.walk(
      row.session_id,
      row.key,
      [row.pin_id, ...gone],
      request,
      now,
      newId
    );
  }

  /**
   * The off's walk from `start` (pin IDs): every pin naming one of them in its
   * kept links. The Pins PM's extension of round 7's reading (2026-11-28, its
   * standing order rule 1): the off passes through closed re-asks too, so a
   * re-ask of a re-ask is reached. Round 9 (D): it passes through evicted pins
   * as well, each keeping the off in its eviction row. Round 9 (FX1; Matt's
   * answer, 2026-11-30T00:14:46Z): with `onward`, an open re-ask it turns off
   * is walked on from too. Only {@link offEvicted} asks for it: its 404 answer
   * names no re-ask, so the page cannot carry the off on hop by hop as it does
   * for a pin that still exists. Round 10 (P1): the carry ({@link carryReAsks})
   * asks for it too. Round 10 (P3-1, board-26's ruling of 2026-12-01T18:18Z):
   * the onward step follows links, not keys: from the re-ask's own ID only,
   * never the older pins evicted under its key, which may never have named the
   * worded pin; an evicted pin whose own kept links name the chain is still
   * reached, through {@link namingEvicted}. Each pin once, so a loop of links
   * ends.
   */
  private walk(
    sessionId: string,
    fromKey: string,
    start: Array<string | null | undefined>,
    request: { off: true },
    now: number,
    newId: () => string,
    onward = false
  ): PinReAskOff[] {
    const reAsks: PinReAskOff[] = [];
    const seen = new Set<string>([fromKey]);
    const seenEvicted = new Set<string>();
    const queue = [...start];
    for (let i = 0; i < queue.length; i++) {
      for (const next of this.naming(sessionId, queue[i])) {
        if (seen.has(next.key)) continue;
        seen.add(next.key);
        if (next.status !== "open") {
          // Round 10 (P2): a dashboard is passed through as a closed pin is;
          // F-a: and keeps the off as one does (inert: it holds no pick).
          this.keepOff(next);
          queue.push(next.pin_id);
          continue;
        }
        reAsks.push(this.reAskOff(next, request, now, newId));
        if (!onward) continue;
        // FX1: on down the chain; P3-1: by its own ID, never by its key.
        queue.push(next.pin_id);
      }
      for (const gone of this.namingEvicted(sessionId, queue[i])) {
        if (seenEvicted.has(gone.pin_id)) continue;
        seenEvicted.add(gone.pin_id);
        if (!gone.off) this.markEvictedOff(sessionId, gone.pin_id);
        queue.push(gone.pin_id);
      }
    }
    return reAsks;
  }

  /**
   * #6994 round 9 (D): the operator's off for `key` when no pin of the session
   * has it: each pin the cap evicted under that key keeps the off in its
   * eviction row, and the off walks the pins naming them, as an off on a closed
   * pin does. Round 9 (FX1): it walks on from each open re-ask it turns off as
   * well, so a re-ask of that re-ask is reached at once (the page learns none
   * of them). Null when none was evicted under it (the route answers 404 Pin
   * not found either way). Inside `PinStore.setDeadline`'s transaction.
   */
  offEvicted(
    sessionId: string,
    key: string,
    request: { at: number } | { off: true },
    now: number,
    newId: () => string
  ): PinReAskOff[] | null {
    if (!("off" in request)) return null;
    const gone = this.offEvictedIds(sessionId, key);
    if (gone.length === 0) return null;
    return this.walk(sessionId, key, gone, request, now, newId, true);
  }

  /**
   * #6994 round 9 (A): an agent write the carry turned off walks on to the
   * pins already naming it, as the operator's off does, because unlike a new
   * pin an updated one may already be named. From its own ID only: the carry is
   * not words on its key. Round 10 (P1): it walks on from each open re-ask it
   * turns off, as {@link offEvicted} does since FX1, because no page learns the
   * re-asks an agent's write reached and so none carries the off on hop by hop;
   * `PinService.upsert` publishes a frame for each one it changed.
   */
  carryReAsks(row: PinRow, now: number, newId: () => string): PinReAskOff[] {
    return this.walk(
      row.session_id,
      row.key,
      [row.pin_id],
      { off: true },
      now,
      newId,
      true
    );
  }

  /** The IDs of the pins the cap evicted under `key`, each now keeping the off (D). */
  private offEvictedIds(sessionId: string, key: string): string[] {
    const gone = this.db
      .prepare(
        "SELECT pin_id FROM session_pin_evictions WHERE session_id = ? AND key = ?"
      )
      .all(sessionId, key) as Array<{ pin_id: string }>;
    for (const { pin_id } of gone) this.markEvictedOff(sessionId, pin_id);
    return gone.map(g => g.pin_id);
  }

  /**
   * #6994 round 9 (C, D; Matt's R9): at the total cap, evict one closed,
   * unstarred pin, in this order: a server-raised one holding no off; the
   * oldest holding no off that `named` (the new pin's `repeats`) does not name;
   * the oldest holding the off that it does not name; the oldest it names. An
   * open, live or starred pin is never evicted, so a create is refused only at
   * the session's real limit. The evicted pin leaves its eviction row
   * ({@link recordEviction}), so its off outlives it. False when nothing can go.
   */
  makeRoom(
    sessionId: string,
    named: readonly string[],
    now: number,
    reservedKeys: string
  ): boolean {
    const off = "deadline_by = 'off'";
    const noOff = "(deadline_by IS NULL OR deadline_by != 'off')";
    const unnamed =
      "(pin_id IS NULL OR pin_id NOT IN (SELECT value FROM json_each(?)))";
    const isNamed = "pin_id IN (SELECT value FROM json_each(?))";
    const order: Array<[string, boolean]> = [
      [`${reservedKeys} AND ${noOff}`, false],
      [`${noOff} AND ${unnamed}`, true],
      [`${off} AND ${unnamed}`, true],
      [isNamed, true],
    ];
    const names = JSON.stringify(named);
    for (const [clause, withNames] of order) {
      const row = this.db
        .prepare(
          `SELECT rowid AS rid, * FROM session_pins
           WHERE session_id = ? AND status NOT IN ('open', 'live') AND starred = 0
             AND ${clause}
           ORDER BY updated_at ASC, key ASC LIMIT 1`
        )
        .get(...(withNames ? [sessionId, names] : [sessionId])) as
        | (PinRow & { rid: number })
        | null;
      if (!row) continue;
      this.recordEviction(row, now);
      this.db.prepare("DELETE FROM session_pins WHERE rowid = ?").run(row.rid);
      return true;
    }
    return false;
  }

  /**
   * The eviction row for `row` (D): its ID, key, kept links and whether it held
   * the off. Written for a pin the cap evicts ({@link makeRoom}) and for one the
   * prompt-pin trim deletes (`PinStore.trimClosedByPrefix`). The session keeps
   * at most {@link PIN_EVICTIONS_MAX_PER_SESSION}; past that the oldest row
   * holding no off goes first, and an off-holding row only when every row holds
   * one (the board-26 PM's condition 2, 2026-11-29). A pin with no ID is never
   * named, so it leaves none.
   */
  recordEviction(row: PinRow, now: number): void {
    if (!row.pin_id) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_pin_evictions
           (session_id, pin_id, key, links_json, off, evicted_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.session_id,
        row.pin_id,
        row.key,
        pinLinksJson(row),
        row.deadline_by === "off" ? 1 : 0,
        now
      );
    this.db
      .prepare(
        `DELETE FROM session_pin_evictions WHERE rowid IN (
           SELECT rowid FROM session_pin_evictions WHERE session_id = ?
           ORDER BY off ASC, evicted_at ASC, rowid ASC
           LIMIT max(0, (SELECT COUNT(*) FROM session_pin_evictions
                         WHERE session_id = ?) - ?)
         )`
      )
      .run(row.session_id, row.session_id, PIN_EVICTIONS_MAX_PER_SESSION);
  }

  private markEvictedOff(sessionId: string, pinId: string): void {
    this.db
      .prepare(
        "UPDATE session_pin_evictions SET off = 1 WHERE session_id = ? AND pin_id = ?"
      )
      .run(sessionId, pinId);
  }

  /** The pins the cap evicted from `sessionId` whose kept links name `pinId` (D). */
  private namingEvicted(
    sessionId: string,
    pinId: string | null | undefined
  ): EvictedPinRow[] {
    if (!pinId) return [];
    return this.db
      .prepare(
        `SELECT pin_id, key, off FROM session_pin_evictions
         WHERE session_id = ? AND links_json IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM json_each(session_pin_evictions.links_json)
             WHERE json_each.value = ?
           )
         ORDER BY pin_id`
      )
      .all(sessionId, pinId) as EvictedPinRow[];
  }

  /** A closed pin or a dashboard keeps the operator's off with no pick; true when it changed. */
  private keepOff(row: PinRow): boolean {
    const prev = deadlineOf(row);
    if (prev.by === "off") return false;
    this.writeDeadline(row, {
      ...prev,
      at: null,
      by: "off",
      revision: row.revision,
    });
    return true;
  }

  /** The operator's off on an open re-ask, as if sent to it (A1). */
  private reAskOff(
    open: PinRow,
    request: { off: true },
    now: number,
    newId: () => string
  ): PinReAskOff {
    const before = deadlineOf(open);
    const change = operatorChange(
      before,
      JSON.parse(open.content_json) as PinContent,
      request,
      open.revision,
      now,
      newId
    );
    // An off always applies (`operatorChange` answers "no_pick" to a move only).
    const next = change === "no_pick" ? before : change.next;
    const moved = before.at !== next.at || before.by !== next.by;
    if (moved) this.writeDeadline(open, next);
    return {
      pin: this.host.toPin(
        this.host.getRow(open.session_id, open.key) as PinRow
      ),
      changed: moved,
      replacedAt: change === "no_pick" ? null : (change.replacedAt ?? null),
    };
  }

  /**
   * The pins of `sessionId`, any status, whose kept links name `pinId` (A1;
   * round 9, F: `off_links_json`, or `repeats_json` for a row a build without
   * it wrote).
   */
  private naming(
    sessionId: string,
    pinId: string | null | undefined
  ): PinRow[] {
    if (!pinId) return [];
    return this.db
      .prepare(
        `SELECT * FROM session_pins
         WHERE session_id = ?
           AND (off_links_json IS NOT NULL OR repeats_json IS NOT NULL)
           AND (EXISTS (
                  SELECT 1 FROM json_each(COALESCE(session_pins.off_links_json, '[]'))
                  WHERE json_each.value = ?)
                OR EXISTS (
                  SELECT 1 FROM json_each(COALESCE(session_pins.repeats_json, '[]'))
                  WHERE json_each.value = ?))
         ORDER BY key`
      )
      .all(sessionId, pinId, pinId) as PinRow[];
  }

  private writeDeadline(row: PinRow, state: DeadlineState): void {
    this.db
      .prepare(
        `UPDATE session_pins SET ${DEADLINE_ASSIGN} WHERE session_id = ? AND key = ?`
      )
      .run(...deadlineParams(state), row.session_id, row.key);
  }

  /**
   * R9: supersede each open, non-reserved pin of `sessionId` whose pin ID
   * `content.repeats` names, as replaced by `newPinId`. Only an exact pin ID: no
   * title or option match ever closes a pin. A Detected pin it names is linked by
   * the service instead, and another session's pin is followed, never closed here.
   * `PinStore.upsert` calls this inside the create's own transaction.
   */
  replace(
    sessionId: string,
    content: PinContent,
    newPinId: string,
    now: number
  ): Pin[] {
    const replaced: Pin[] = [];
    for (const row of this.replaceable(sessionId, content)) {
      const closure: PinClosure = {
        how: "superseded",
        by: "agent",
        rule: "replaced",
        at: new Date(now).toISOString(),
        bySession: sessionId,
        ref: newPinId,
      };
      if (this.supersedeRow(sessionId, row.key, closure, now)) {
        replaced.push(
          this.host.toPin(this.host.getRow(sessionId, row.key) as PinRow)
        );
      }
    }
    return replaced;
  }

  /**
   * R8: the operator reopens a superseded pin. Only a pin whose closure still
   * counts; it is open again, `reopened_at` is set and never cleared (so no later
   * supersede, retire, ruling or Detected cap closes it), and the closure stays
   * for its history. The open cap holds. An automatic pick is not re-armed: the
   * supersede cleared it, and only the operator or a re-raise by the agent sets
   * one again.
   */
  reopen(
    sessionId: string,
    key: string,
    now: number = Date.now()
  ):
    | { pin: Pin; changed: true }
    | { capped: "open" }
    | { refused: "not_superseded" }
    | null {
    const run = this.db.transaction(() => {
      const row = this.host.getRow(sessionId, key);
      if (!row) return null;
      if (!rowClosure(row)) return { refused: "not_superseded" as const };
      if (this.host.countOpen(sessionId) >= PIN_MAX_OPEN_PER_SESSION) {
        return { capped: "open" as const };
      }
      this.db
        .prepare(
          `UPDATE session_pins SET status = 'open', reopened_at = ?, updated_at = ?
           WHERE session_id = ? AND key = ? AND status = 'withdrawn'
             AND reopened_at IS NULL`
        )
        .run(now, now, sessionId, key);
      return {
        pin: this.host.toPin(this.host.getRow(sessionId, key) as PinRow),
        changed: true as const,
      };
    });
    return run.immediate();
  }

  /** A Detected pin's stored codes and links; null for an absent key. */
  getDetectedState(sessionId: string, key: string): PinDetectedState | null {
    const row = this.db
      .prepare(
        "SELECT detected_json FROM session_pins WHERE session_id = ? AND key = ?"
      )
      .get(sessionId, key) as { detected_json: string | null } | null;
    return row ? parseDetected(row.detected_json) : null;
  }

  /**
   * R4: record links on an open Detected pin. A pin ID already linked keeps its
   * first link; at most {@link PIN_DETECTED_LINKS_MAX}. Leaves the pin open and
   * its revision, content and `updated_at` alone: a link changes nothing the
   * operator sees. True when it recorded a new link.
   */
  addDetectedLinks(
    sessionId: string,
    key: string,
    links: readonly PinDetectedLink[]
  ): boolean {
    if (!key.startsWith(DETECTED_KEY_PREFIX) || links.length === 0) {
      return false;
    }
    const run = this.db.transaction((): boolean => {
      const row = this.db
        .prepare(
          `SELECT status, detected_json FROM session_pins
           WHERE session_id = ? AND key = ?`
        )
        .get(sessionId, key) as {
        status: PinStatus;
        detected_json: string | null;
      } | null;
      if (!row || row.status !== "open") return false;
      const state = parseDetected(row.detected_json);
      const known = new Set(state.links.map(link => link.pinId));
      let added = false;
      for (const link of links) {
        if (known.has(link.pinId)) continue;
        if (state.links.length >= PIN_DETECTED_LINKS_MAX) break;
        state.links.push({ pinId: link.pinId, by: link.by, at: link.at });
        known.add(link.pinId);
        added = true;
      }
      if (!added) return false;
      this.db
        .prepare(
          `UPDATE session_pins SET detected_json = ?
           WHERE session_id = ? AND key = ? AND status = 'open'`
        )
        .run(JSON.stringify(state), sessionId, key);
      return true;
    });
    return run.immediate();
  }

  /**
   * A session's open Detected pins that hold codes or links, with what the
   * follow service decides on. Served by `idx_session_pins_detected`.
   */
  listOpenDetected(sessionId: string): OpenDetectedPin[] {
    const rows = this.db
      .prepare(
        `SELECT key, pin_id, created_at, starred, reopened_at, answers_json,
                detected_json
         FROM session_pins
         WHERE session_id = ? AND status = 'open' AND detected_json IS NOT NULL`
      )
      .all(sessionId) as Array<
      Pick<
        PinRow,
        | "key"
        | "pin_id"
        | "created_at"
        | "starred"
        | "reopened_at"
        | "answers_json"
        | "detected_json"
      >
    >;
    return rows
      .filter(row => row.key.startsWith(DETECTED_KEY_PREFIX))
      .map(row => ({
        key: row.key,
        pinId: row.pin_id ?? null,
        createdAt: row.created_at,
        starred: row.starred === 1,
        reopened: row.reopened_at !== null && row.reopened_at !== undefined,
        operatorAnswered: (JSON.parse(row.answers_json) as PinAnswer[]).some(
          answer => answer.by === "operator"
        ),
        state: parseDetected(row.detected_json),
      }));
  }

  /**
   * R5: open pins of sessions other than `excludeSessionId` whose `repeats` names
   * one of `pinIds`, the copies a closed original closes. Served by
   * `idx_session_pins_repeats`; the caller checks each copy's namespace.
   */
  listOpenCopiesNaming(
    pinIds: readonly string[],
    excludeSessionId: string
  ): Array<{ sessionId: string; key: string }> {
    if (pinIds.length === 0) return [];
    const marks = pinIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT session_id, key FROM session_pins
         WHERE status = 'open' AND repeats_json IS NOT NULL AND session_id != ?
           AND EXISTS (
             SELECT 1 FROM json_each(session_pins.repeats_json)
             WHERE json_each.value IN (${marks})
           )
         ORDER BY session_id, key`
      )
      .all(excludeSessionId, ...pinIds) as Array<{
      session_id: string;
      key: string;
    }>;
    return rows.map(row => ({ sessionId: row.session_id, key: row.key }));
  }

  /**
   * R9: the pin IDs of a session's pins that `pinId` replaced: closed as
   * superseded, rule `replaced`, naming it. Never one the operator reopened.
   */
  listReplacedBy(sessionId: string, pinId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT pin_id FROM session_pins
         WHERE session_id = ? AND status = 'withdrawn' AND reopened_at IS NULL
           AND closure_json IS NOT NULL
           AND json_extract(closure_json, '$.rule') = 'replaced'
           AND json_extract(closure_json, '$.ref') = ?`
      )
      .all(sessionId, pinId) as Array<{ pin_id: string | null }>;
    return rows
      .map(row => row.pin_id)
      .filter((id): id is string => typeof id === "string");
  }

  /**
   * A page of open pins that carry `repeats`, after `after` in (session, key)
   * order, for the follow loop. Served by `idx_session_pins_repeats`.
   */
  listOpenWithRepeats(
    after: { sessionId: string; key: string } | null,
    limit: number
  ): Array<{ sessionId: string; key: string }> {
    const rows = (
      after
        ? this.db
            .prepare(
              `SELECT session_id, key FROM session_pins
               WHERE status = 'open' AND repeats_json IS NOT NULL
                 AND (session_id > ? OR (session_id = ? AND key > ?))
               ORDER BY session_id, key LIMIT ?`
            )
            .all(after.sessionId, after.sessionId, after.key, limit)
        : this.db
            .prepare(
              `SELECT session_id, key FROM session_pins
               WHERE status = 'open' AND repeats_json IS NOT NULL
               ORDER BY session_id, key LIMIT ?`
            )
            .all(limit)
    ) as Array<{ session_id: string; key: string }>;
    return rows.map(row => ({ sessionId: row.session_id, key: row.key }));
  }

  /** The sessions with an open Detected pin that holds codes or links. */
  listSessionsWithOpenDetected(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT session_id FROM session_pins
         WHERE status = 'open' AND detected_json IS NOT NULL`
      )
      .all() as Array<{ session_id: string }>;
    return rows.map(row => row.session_id);
  }
}
