// SPDX-License-Identifier: AGPL-3.0-only
import type { SocketWithData } from "../../socketTypes";

/** The function a message brings along for its answer. */
export type Answer = (...answer: unknown[]) => void;

/**
 * Whether a message came with its answer function. One that lacks it is
 * answered with an error on its own line (#7923). A listener asks this first,
 * before it reads or writes anything, and returns when the answer is no.
 */
export function hasAnswer(
  socket: SocketWithData,
  event: string,
  answer: unknown
): answer is Answer {
  if (typeof answer === "function") return true;
  socket.emit("error", { message: `${event} needs an answer` });
  return false;
}
