// SPDX-License-Identifier: AGPL-3.0-only
import { countedClosure } from "@hapi/protocol";

import type { PinSessionRef, PinWriteResult } from "../../sync/pinService";
import type { SyncEngine } from "../../sync/syncEngine";

/** An open pin of another session that repeats a withdrawn one (#7198, R6). */
export type PinRepeatedBy = {
  pinId: string;
  sessionId: string;
  sessionName: string | null;
  running: boolean;
};

/** The most copies a withdraw's answer names; `repeatedByMore` counts the rest. */
export const PIN_REPEATED_BY_MAX = 5;

/**
 * #7198 (R6): what a withdraw answers. A withdrawal decides nothing, so another
 * session's open pin that repeats the pin stays open, and the agent hears which:
 * `repeatedBy`, and `repeatedByMore` past the first few; never a copy that closes
 * with the withdraw, because the folder of its session is gone. Only the copies on
 * this node; one on another node stays open too, and this answer does not name it.
 * Called right after the write, with no await between, so what it lists is what
 * stayed open. The one implementation behind the CLI route and its federation
 * receiver, beside `pinRouteHelpers.ts`, which is near the 1,500-line lint limit.
 *
 * The result is unchanged for a pin that was not withdrawn (an answer beat the
 * withdraw), one closed as superseded, and one with no copy. Copies that cannot be
 * read never fail a withdraw that landed: they stay open, and the answer names none.
 */
export function withRepeatedBy(
  engine: Pick<SyncEngine, "pinFollow" | "getSession"> | null,
  session: PinSessionRef,
  result: PinWriteResult | null
):
  | (PinWriteResult & { repeatedBy?: PinRepeatedBy[]; repeatedByMore?: number })
  | null {
  if (!engine || !result) return result;
  const { pin } = result;
  if (pin.status !== "withdrawn" || countedClosure(pin)) return result;
  try {
    const copies = engine.pinFollow.copiesLeftOpenBy(session, pin);
    if (copies.length === 0) return result;
    const more = copies.length - PIN_REPEATED_BY_MAX;
    return {
      ...result,
      repeatedBy: copies
        .slice(0, PIN_REPEATED_BY_MAX)
        .map(({ session: owner, copy }) => {
          const record = engine.getSession(owner.id);
          return {
            pinId: copy.pinId ?? copy.key,
            sessionId: owner.id,
            sessionName: record?.metadata?.name ?? null,
            running: record?.active === true,
          };
        }),
      ...(more > 0 ? { repeatedByMore: more } : {}),
    };
  } catch {
    return result;
  }
}
