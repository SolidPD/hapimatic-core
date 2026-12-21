// SPDX-License-Identifier: AGPL-3.0-only
import type { PreRestartOrigin } from "@hapi/protocol";
import type { TurnLifecycle } from "./turnLifecycle";
import type { RpcGateway } from "./rpcGateway";
import type { ErrorLogger } from "../logging/errorLogger";

/**
 * #4193: the interrupt origins that are followed by a hard-kill restart, the
 * only ones this helper sends (the user's Stop and the session-fatal
 * auto-abort interrupt a turn without a restart). #4194 (Task 7): derived from
 * the one list, `PRE_RESTART_ORIGINS` in `shared/src/interruptOrigin.ts`.
 */
export type PreRestartInterruptOrigin = PreRestartOrigin;

/** Dependencies for {@link gracefulTurnInterruptBeforeKill}. */
export interface GracefulTurnInterruptDeps {
  /** Lazy read — TurnLifecycle is injected into SyncEngine post-construction. */
  getTurnLifecycle: () => TurnLifecycle | null;
  rpcGateway: Pick<RpcGateway, "abortSession">;
  /**
   * `Pick`, not the class: ErrorLogger has private members (errorLogger.ts:41-46),
   * so a hand-rolled `{ warn }` test fake is not assignable to it without an
   * `as unknown as ErrorLogger` cast. Passing `this.errorLogger` still type-checks.
   */
  errorLogger?: Pick<ErrorLogger, "warn"> | null;
}

/**
 * Issue #3087 (deferred OOS-1 from #2149): the SHARED "bounded graceful turn
 * interrupt before a hard-kill restart", extracted from the byte-identical
 * private copies in AccountRestart and SessionRelaunch.
 *
 * #2002 (R1a-opt): the killSession restart path emits NO turn:finalize, so a
 * turn open at kill time would linger status='open'. BEFORE the caller's
 * archiveSession: if the session has a tracked open turn, send the "abort" RPC
 * (interrupt the turn + fire the CLI's turnReporter.finalize → clean tail + a
 * clean `interrupted` telemetry finalize), hard-bounded by a short deadline. The
 * open-turn gate is keyed off turn-lifecycle state — NOT session.thinking, which
 * setRateLimited stales to false the instant a 429 lands, BEFORE finalize.
 *
 * Runs BEFORE archiveSession; the caller runs the backstop
 * orphanTrackedTurnsForSession AFTER archiveSession. Fallback Preservation Rule:
 * any failure here is swallowed and the caller proceeds to the hard kill.
 *
 * @param origin #4193: who is interrupting the turn, sent on the abort RPC so
 *   the thread does not read "Aborted by user", and the tag of the warn message.
 *   It replaced the "restart" | "relaunch" log label, which could not tell an
 *   account switch from a token-refresh restart.
 */
export async function gracefulTurnInterruptBeforeKill(
  sessionId: string,
  deps: GracefulTurnInterruptDeps,
  origin: PreRestartInterruptOrigin
): Promise<void> {
  const HARD_DEADLINE_MS = 1500;
  try {
    const turnLifecycle = deps.getTurnLifecycle();
    if (!turnLifecycle?.hasOpenTurnForSession(sessionId)) return;
    // Race the abort RPC against a short deadline. abortSession → the launcher's
    // "abort" handler interrupts the turn AND calls turnReporter.finalize.
    await Promise.race([
      deps.rpcGateway.abortSession(sessionId, origin).catch(() => undefined),
      new Promise<void>(resolve => setTimeout(resolve, HARD_DEADLINE_MS)),
    ]);
  } catch (error) {
    deps.errorLogger?.warn(
      `${origin} ${sessionId}: graceful pre-kill turn interrupt failed (proceeding to hard kill): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { category: "sync", sessionId }
    );
  }
}
