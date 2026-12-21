// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4193: who interrupted a running turn.
 *
 * The hub sends the same `abort` RPC for the user's Stop and for its own
 * interrupts (the graceful pre-restart interrupt of an account switch, a
 * token-refresh restart and a relaunch, and the #1883 Phase-2 session-fatal
 * auto-abort). The origin rides the RPC params beside the legacy `reason`
 * literal, so the CLI can say who interrupted the turn instead of always
 * blaming the operator ("Aborted by user").
 *
 * - `user`: the Stop button or any client abort request. Also the fallback for
 *   an absent or unknown origin (an older hub, or a value this CLI does not
 *   know), which keeps today's "Aborted by user".
 * - `account-switch`: the pre-restart interrupt of an account switch, or of a
 *   payment-method switch onto an API key (both run `switchPaymentMethod`).
 * - `token-refresh`: the pre-restart interrupt of a token-refresh restart.
 * - `relaunch`: the pre-restart interrupt of a session relaunch.
 * - `session-fatal`: the #1883 Phase-2 auto-abort. A turn interrupt with NO
 *   restart, so its notice must not say the session is restarting.
 *
 * Only `account-switch`, `token-refresh` and `relaunch` are followed by a
 * restart (#4194 latches on that subset; `session-fatal` is excluded).
 *
 * Forward note: when #3962's Phase 2 adds the graceful interrupt to
 * `sessionConfigRestart`, it needs a `config-restart` origin appended here.
 *
 * K3 contract string (consumed verbatim by #4194):
 * INTERRUPT_ORIGINS = ["user","account-switch","token-refresh","relaunch","session-fatal"] as const
 */
export const INTERRUPT_ORIGINS = [
  "user",
  "account-switch",
  "token-refresh",
  "relaunch",
  "session-fatal",
] as const;
export type InterruptOrigin = (typeof INTERRUPT_ORIGINS)[number];

/**
 * Issue #4194 (Task 7, KD4): the origins followed by a hard-kill restart, the
 * subset the comment above names, held once. The hub's pre-kill interrupt
 * sends only these (`server/src/sync/gracefulTurnInterrupt.ts`), and the SDK
 * launcher latches on them so the doomed process takes no queued message.
 */
export const PRE_RESTART_ORIGINS = [
  "account-switch",
  "token-refresh",
  "relaunch",
] as const satisfies readonly InterruptOrigin[];
export type PreRestartOrigin = (typeof PRE_RESTART_ORIGINS)[number];

/** #4194: whether an interrupt is followed by a restart. */
export function isPreRestartOrigin(origin: string): origin is PreRestartOrigin {
  return (PRE_RESTART_ORIGINS as readonly string[]).includes(origin);
}
