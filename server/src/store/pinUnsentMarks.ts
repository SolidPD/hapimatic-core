// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";
import { PIN_UNSENT_MARK_TTL_MS } from "@hapi/protocol";

/**
 * #6994 (PR-C, R16, ER4, SR11, N1, SR16): each tab's count-only mark that it
 * holds words on an open pin, kept in `session_pins.unsent_marks_json` as
 * `{[pinsTab]: {pinsClient, chars, unstaged, until}}`. Built on the store's own
 * `Database`, as `pinClosures.ts` is, because `pinStore.ts` is at its line cap.
 * A write changes neither the revision, nor `updated_at`, nor any event: a
 * renewal at least every 30 seconds per tab must not make every Pins page
 * refetch.
 */
export type UnsentMark = {
  pinsClient: string;
  pinsTab: string;
  chars: number;
  unstaged: boolean;
  /** When it expires, epoch ms: 15 minutes after its last renewal. */
  until: number;
};

export type SetUnsentMarkInput = {
  pinsClient: string;
  pinsTab: string;
  chars: number;
  unstaged: boolean;
  now: number;
};

export type SetUnsentMarkResult =
  | { ok: true }
  | { ok: false; reason: "not_open" };

/** At most this many tabs' marks per pin; the soonest to expire goes first. */
export const PIN_UNSENT_MARK_MAX_TABS = 8;

type StoredMark = Omit<UnsentMark, "pinsTab">;

function parseMarks(raw: string | null): Record<string, StoredMark> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StoredMark> = {};
    for (const [tab, value] of Object.entries(parsed)) {
      const m = (value ?? {}) as Partial<StoredMark>;
      if (
        typeof m.pinsClient === "string" &&
        typeof m.chars === "number" &&
        typeof m.unstaged === "boolean" &&
        typeof m.until === "number"
      ) {
        out[tab] = {
          pinsClient: m.pinsClient,
          chars: m.chars,
          unstaged: m.unstaged,
          until: m.until,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export class PinUnsentMarks {
  constructor(private readonly db: Database) {}

  private row(
    sessionId: string,
    key: string
  ): { status: string; unsent_marks_json: string | null } | null {
    return this.db
      .prepare(
        "SELECT status, unsent_marks_json FROM session_pins WHERE session_id = ? AND key = ?"
      )
      .get(sessionId, key) as {
      status: string;
      unsent_marks_json: string | null;
    } | null;
  }

  /**
   * Set or renew one tab's mark on an open pin, or (with `chars: 0`) clear it.
   * A clear is taken whatever the pin's status (step4 F4), so a clear that
   * lands after the pin closed leaves no stale mark for a pin asked again; a
   * missing pin still refuses.
   */
  setUnsentMark(
    sessionId: string,
    key: string,
    input: SetUnsentMarkInput
  ): SetUnsentMarkResult {
    const row = this.row(sessionId, key);
    const clear = !(input.chars > 0);
    if (row === null || (row.status !== "open" && !clear)) {
      return { ok: false, reason: "not_open" };
    }
    const marks = parseMarks(row.unsent_marks_json);
    // Expired marks go at every write.
    for (const [tab, mark] of Object.entries(marks)) {
      if (mark.until <= input.now) delete marks[tab];
    }
    delete marks[input.pinsTab];
    if (input.chars > 0) {
      marks[input.pinsTab] = {
        pinsClient: input.pinsClient,
        chars: input.chars,
        unstaged: input.unstaged,
        until: input.now + PIN_UNSENT_MARK_TTL_MS,
      };
    }
    const tabs = Object.entries(marks).sort(
      ([, a], [, b]) => b.until - a.until
    );
    const kept = Object.fromEntries(tabs.slice(0, PIN_UNSENT_MARK_MAX_TABS));
    this.db
      .prepare(
        clear
          ? "UPDATE session_pins SET unsent_marks_json = ? WHERE session_id = ? AND key = ?"
          : "UPDATE session_pins SET unsent_marks_json = ? WHERE session_id = ? AND key = ? AND status = 'open'"
      )
      .run(
        Object.keys(kept).length > 0 ? JSON.stringify(kept) : null,
        sessionId,
        key
      );
    return { ok: true };
  }

  /**
   * The live marks on an open pin, other than `exceptTab`'s; a closed pin's
   * marks are ignored. The hold rule (Task 19) decides which of them hold.
   */
  liveUnsentMarks(
    sessionId: string,
    key: string,
    now: number,
    options: { exceptTab?: string } = {}
  ): UnsentMark[] {
    const row = this.row(sessionId, key);
    if (row === null || row.status !== "open") return [];
    return Object.entries(parseMarks(row.unsent_marks_json))
      .filter(([tab, mark]) => mark.until > now && tab !== options.exceptTab)
      .map(([pinsTab, mark]) => ({ pinsTab, ...mark }));
  }
}
