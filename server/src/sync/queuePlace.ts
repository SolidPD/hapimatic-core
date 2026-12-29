// SPDX-License-Identifier: AGPL-3.0-only
import {
  QUEUED_MESSAGE_SENT_CODE,
  QUEUED_MESSAGE_SENT_TEXT,
} from "@hapi/protocol";
import type { SyncEngine } from "./syncEngine";

/**
 * Issue #8229: which waiting message an X means.
 *
 * With an id it is the message with that id, wherever it stands now. Its place
 * goes along for a machine of an older release that owns the session: that one
 * reads nothing else. A number alone comes from a page or a hub of an older
 * release, and means whatever stands at that place.
 */
export type QueuePlace = number | { position: number; id: string };

/**
 * Read from an address (`/queue/:position?id=`); null when the position is no
 * position. An empty id stays an id: it matches no message, where taking it for
 * "no id" would remove by the place.
 */
export function readQueuePlace(
  position: string,
  id: string | undefined
): QueuePlace | null {
  const place = Number.parseInt(position, 10);
  if (!Number.isInteger(place) || place < 0) return null;
  return id === undefined ? place : { position: place, id };
}

/** The address of the message on the machine that owns the session. */
export function queuePath(place: QueuePlace): string {
  return typeof place === "number"
    ? `/queue/${place}`
    : `/queue/${place.position}?id=${encodeURIComponent(place.id)}`;
}

/**
 * The body of the 404 for an X that found nothing. A message that went out
 * stands in the chat under the id it had in the queue; only then does the
 * answer say so, and every other X that finds nothing keeps the old words.
 */
export function missingRowBody(
  engine: Pick<SyncEngine, "hasMessageLocalId">,
  sessionId: string,
  place: QueuePlace
): { error: string; code?: string } {
  return typeof place !== "number" &&
    engine.hasMessageLocalId(sessionId, place.id)
    ? { error: QUEUED_MESSAGE_SENT_TEXT, code: QUEUED_MESSAGE_SENT_CODE }
    : { error: "Queued message not found" };
}

/** The one code of another machine's answer that the hub hands to the page. */
export function sentCode(code: string | undefined): { code?: string } {
  return code === QUEUED_MESSAGE_SENT_CODE ? { code } : {};
}
