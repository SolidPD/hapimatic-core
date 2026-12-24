// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7444: which starts the daemon may not refuse for the session limit.
 *
 * The daemon refuses a start when the node is full. Two starts must not be:
 *
 * - `seat`: a protected session's own return (#7405). It went down, another
 *   session took its place, and it must be able to come back all the same.
 * - `restart`: a running session's own restart. The hub ends the session and
 *   starts it again, and between the two another session can take the place. The
 *   daemon's count cannot tell (it is read before the kill and again after it),
 *   so the hub, which did the kill, says so in the start request.
 *
 * Only the hub's own code can say either. A seat is read from the hub's own
 * record, never from the request. {@link OWN_RESTART} is a symbol, which no
 * request body can hold, while an object spread keeps it, so a rollback that
 * spreads the same base carries it too. `SyncEngine.spawnSession` turns both into
 * the wire field `ownPlace` and drops whatever a caller put there.
 */
import { seatIsGuarded } from "./protectedSeat";

/** Why a start may pass the session limit. */
export type OwnPlace = "seat" | "restart";

/**
 * Set on a start that brings back a session the hub itself just ended. Set it
 * only where a kill comes first: it lets the start pass a full node.
 */
export const OWN_RESTART: unique symbol = Symbol("own restart");

/**
 * The mark for this start, or undefined for a start the limit applies to.
 * `session` is the hub's own record for the start's tag. `seatIsGuarded`, so with
 * the guard of #7405 switched off a protected session is an ordinary one here too.
 */
export function resolveOwnPlace(
  opts: { hapiSessionId?: string; [OWN_RESTART]?: true },
  session: { protectedSeat?: boolean | null } | undefined
): OwnPlace | undefined {
  if (!opts.hapiSessionId) return undefined;
  if (seatIsGuarded(session)) return "seat";
  return opts[OWN_RESTART] === true ? "restart" : undefined;
}
