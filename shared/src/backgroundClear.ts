// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

// Issue #7774: "Clear finished" in the Background Agents window. The list belongs
// to the session's own program, so the hub asks that program over this RPC method,
// on another machine through the node that owns the session. Only what has ended
// leaves; the program never drops an entry that runs.

/** The RPC method of the session's program. */
export const CLEAR_FINISHED_BACKGROUND_METHOD = "clear-finished-background";

/** What the program answers: how many ended entries left the list. */
export const BackgroundClearedSchema = z.object({
  ok: z.literal(true),
  cleared: z.object({ agents: z.number(), shells: z.number() }),
});
export type BackgroundCleared = z.infer<typeof BackgroundClearedSchema>;

/**
 * Why nothing was cleared:
 * - `session_not_found`: no such session for this caller.
 * - `unsupported`: the session's program, or its node, is older than the button.
 * - `not_connected`: the session's program is not connected to its node.
 * - `transport_failed`: the call failed on its way, or its answer cannot be read.
 */
export const BACKGROUND_CLEAR_CODES = [
  "session_not_found",
  "unsupported",
  "not_connected",
  "transport_failed",
] as const;
export type BackgroundClearCode = (typeof BACKGROUND_CLEAR_CODES)[number];

export type BackgroundClearRefusal = {
  ok: false;
  error: string;
  code: BackgroundClearCode;
};
export type BackgroundClearResult = BackgroundCleared | BackgroundClearRefusal;

export function isBackgroundClearCode(
  value: unknown
): value is BackgroundClearCode {
  return (BACKGROUND_CLEAR_CODES as readonly unknown[]).includes(value);
}
