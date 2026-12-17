// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4193: what the thread says when a turn is interrupted, by who
 * interrupted it.
 *
 * The hub sends the same `abort` RPC for the user's Stop and for its own
 * interrupts; the RPC's `origin` (`@hapi/protocol` INTERRUPT_ORIGINS) tells
 * them apart. A user Stop keeps exactly "Aborted by user". A hub-initiated
 * interrupt names Hapimatic and why, in generic words with no account email
 * or nickname (the privacy default). The session-fatal auto-abort interrupts
 * a turn with no restart, so its text never says the session restarts.
 *
 * Every launcher that renders an interrupt (the SDK launcher, codex, and the
 * tmux and pty launchers) reads the origin with {@link readAbortOrigin} and
 * renders it with {@link formatAbortNotice}, so a skewed peer falls back the
 * same way everywhere: no origin, or one this CLI does not know, is `user`.
 */
import { INTERRUPT_ORIGINS, type InterruptOrigin } from "@hapi/protocol";
import type { TurnReporter } from "./turnReporter";

export type { InterruptOrigin };

/**
 * Who asked a launcher iteration to stop (the SDK launcher's #6617
 * `RequestedStop`): an abort RPC's origin, or the mode-switch stop.
 */
export type IterationStop = InterruptOrigin | "permission-mode-switch";

/** The thread text for a user Stop, unchanged since before #4193. */
export const USER_ABORT_NOTICE = "Aborted by user";

/** Why the hub interrupted the turn, for each hub-initiated origin. */
const HUB_INTERRUPT_REASONS: Record<
  Exclude<InterruptOrigin, "user">,
  string
> = {
  "account-switch": "switching account",
  "token-refresh": "refreshing credentials",
  relaunch: "relaunching",
  "session-fatal": "session fatal condition, turn stopped",
};

/**
 * Read the origin from the `abort` RPC params. Absent params, a params value
 * that is not an object, or a missing or unknown `origin` all give `user`,
 * so an older hub (which sends only the `reason` literal) keeps today's text.
 */
export function readAbortOrigin(params: unknown): InterruptOrigin {
  if (typeof params !== "object" || params === null) return "user";
  const origin = (params as { origin?: unknown }).origin;
  return typeof origin === "string" &&
    (INTERRUPT_ORIGINS as readonly string[]).includes(origin)
    ? (origin as InterruptOrigin)
    : "user";
}

/** The thread notice (a `message` session event) for an interrupted turn. */
export function formatAbortNotice(origin: InterruptOrigin): string {
  if (origin === "user") return USER_ABORT_NOTICE;
  return `Interrupted by Hapimatic: ${HUB_INTERRUPT_REASONS[origin]}`;
}

/**
 * The error text of the synthetic tool result for a tool call the interrupt
 * cut off. A user Stop keeps Claude Code's own wording; a hub origin names
 * Hapimatic with the same reason as {@link formatAbortNotice}.
 */
export function formatInterruptedToolNotice(origin: InterruptOrigin): string {
  if (origin === "user") return "[Request interrupted by user for tool use]";
  return `[Request interrupted by Hapimatic for tool use: ${HUB_INTERRUPT_REASONS[origin]}]`;
}

/**
 * The origin a stop reports to the user: an abort RPC's own origin, and `user`
 * for the mode-switch stop or no recorded stop (their wording is unchanged).
 */
export function stopOrigin(stop: IterationStop | null): InterruptOrigin {
  return stop === null || stop === "permission-mode-switch" ? "user" : stop;
}

/**
 * Finalize the open turn as interrupted. An abort RPC's interrupt carries its
 * origin on the telemetry finalize (#4193); the mode-switch stop's finalize is
 * the one-argument call it has always been.
 */
export function finalizeInterrupted(
  reporter: Pick<TurnReporter, "finalize"> | null | undefined,
  stop: IterationStop
): void {
  if (stop === "permission-mode-switch") reporter?.finalize("interrupted");
  else reporter?.finalize("interrupted", { interruptOrigin: stop });
}
