// SPDX-License-Identifier: AGPL-3.0-only
import { readProtectedSeatQueueHold } from "@hapi/protocol";

/**
 * queueDrainToast — the composer's message after a manual Send queue (#6911).
 *
 * `POST /api/sessions/:id/queue/drain` answers `{sent, remaining, held?}`.
 * `sent: false` has three causes, and only an empty queue may read as one:
 *   - `held: true`: a pending context reset held the drain (#6559 R13);
 *     nothing was popped, and the queue drains after the hold;
 *   - `remaining > 0`, not held: a message hook denied the head (#3124);
 *   - `remaining` 0, not held: the queue was empty.
 * Only `held === true` counts, so an older peer or server that never sends
 * the field reads as not held. A valid `queueHold` (#7405 fix round 4: only
 * messages held on a protected seat are left, nothing was popped) shows its
 * reason, which says how to release them; an invalid one reads as absent.
 *
 * Kept React-free so each branch is unit-testable without the composer
 * harness (`queueDrainToast.test.ts`).
 */
export function queueDrainToast(result: {
  sent: boolean;
  remaining: number;
  held?: boolean;
  queueHold?: unknown;
}): string {
  const queueHold = readProtectedSeatQueueHold(result.queueHold);
  if (queueHold) return queueHold.reason;
  if (result.held === true) {
    return `Queue held while the context resets (${result.remaining} waiting)`;
  }
  if (result.sent) {
    return result.remaining > 0
      ? `Sending queue (${result.remaining} remaining)`
      : "Sending queued message";
  }
  if (result.remaining > 0) {
    return `Queued message not sent (${result.remaining} remaining)`;
  }
  return "Queue was empty";
}
