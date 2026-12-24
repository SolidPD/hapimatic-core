// SPDX-License-Identifier: AGPL-3.0-only
import type { SyncEngine } from "../sync/syncEngine";
import { isOwnerNamespace } from "../web/routes/guards";
import type { SystemJobsService } from "./service";

/** What somebody who is not the hub's owner reads at the machine's own jobs. */
export const JOBS_SENTENCE =
  "Only the owner of this hub can change system jobs.";
/** What they read at a loop that belongs to no session of their own. */
export const LOOP_SENTENCE =
  "Only the owner of this hub, or the person whose session it belongs to, can change this loop.";

type Sessions = Pick<SyncEngine, "getSessionsByNamespace"> | null;

/**
 * #7690: which sessions of this machine a caller owns. The hub's owner is
 * answered for every one (`isOwnerNamespace`), so his lists are not narrowed.
 * Anybody else owns the sessions of their own namespace, running or ended. A
 * loop is asked by its session's id and never by the tag, which is unique
 * within one namespace only.
 */
export function ownsSession(
  namespace: string | undefined,
  sessions: Sessions
): (sessionId: string | null) => boolean {
  if (isOwnerNamespace(namespace)) return () => true;
  if (!sessions || namespace === undefined) return () => false;
  const own = new Set(
    sessions.getSessionsByNamespace(namespace).map(session => session.id)
  );
  return sessionId => sessionId !== null && own.has(sessionId);
}

/**
 * #7690: whether a caller may change, run or delete one loop of this machine. A
 * loop that does not exist answers like one that is not theirs; the owner's
 * request goes on to the controller, which knows every loop.
 */
export function mayChangeLoop(
  service: Pick<SystemJobsService, "loops">,
  loopId: string,
  namespace: string | undefined,
  sessions: Sessions
): boolean {
  if (isOwnerNamespace(namespace)) return true;
  const owns = ownsSession(namespace, sessions);
  return service
    .loops()
    .some(loop => loop.id === loopId && owns(loop.sessionUuid));
}
