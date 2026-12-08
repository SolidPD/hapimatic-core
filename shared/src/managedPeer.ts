// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The managed-peer line (issue #7225, epic #6446): which sessions the Pins turn
 * check leaves to their PM. One pure function, so the server's turn check
 * (`managedPeerCheck`, server/src/sync/pinTurnCheck.ts) and the web's display
 * (#6751) draw the same line.
 *
 * A session is a PM-managed peer when it carries the spawn parent stamp
 * (`parentRelationship: "spawn"` with a `parentSessionId`, #2479), is not
 * marked operator-facing, and its node does not know the parent to be gone or
 * inactive (#6738, ruling Q2-1 as refined by RV-3). The operator-facing mark is
 * read before the parent, so a marked session whose parent its node cannot find
 * is not managed either. A mark of `false` or `null` never decides on its own:
 * an unmarked session whose parent is known inactive or archived is still not
 * managed (today's rule).
 *
 * The turn check adds two per-turn triggers on top of this session-level rule
 * (a turn the operator opened by typing in the web app, and a turn whose judged
 * message carries an answer key); they live in the server, because they read
 * the turn, not the session.
 */

/** Node capability: this binary stores the operator-facing mark on a spawn and serves its later-mark routes. */
export const OPERATOR_FACING_CAPABILITY = "session:operator-facing";

/** The 409 code a hub answers when a marked spawn or a later mark targets a node that cannot store the mark. */
export const OPERATOR_FACING_NODE_UNSUPPORTED =
  "operator_facing_node_unsupported";

/** What a node knows of a parent session: whether it runs, and its lifecycle state. */
export type ManagedPeerParentState = {
  active: boolean;
  lifecycleState?: string | null;
};

export type ManagedPeerSessionInput = {
  parentRelationship?: string | null;
  parentSessionId?: string | null;
  operatorFacing?: boolean | null;
  /** What the node knows of the parent; `null` when it finds the parent nowhere. */
  parent: ManagedPeerParentState | null;
};

/**
 * True when the session's parent state decides whether it is managed: it
 * carries the spawn stamp and is not marked operator-facing. A caller that
 * reads the parent from a cache (`managedPeerCheck`) asks this first, so a
 * session this answers false for costs no parent read.
 */
export function managedPeerParentDecides(
  input: Omit<ManagedPeerSessionInput, "parent">
): boolean {
  if (input.parentRelationship !== "spawn") return false;
  const parentId = input.parentSessionId;
  if (typeof parentId !== "string" || parentId === "") return false;
  return input.operatorFacing !== true;
}

/**
 * True when the session is a PM-managed peer (no nudge, no Detected pin from
 * the session rule alone). In order: no spawn stamp → false; marked
 * operator-facing → false; parent found nowhere → true; else true only while
 * the parent is active and not archived.
 */
export function isManagedPeerSession(input: ManagedPeerSessionInput): boolean {
  if (!managedPeerParentDecides(input)) return false;
  const parent = input.parent;
  if (!parent) return true;
  return parent.active === true && parent.lifecycleState !== "archived";
}
