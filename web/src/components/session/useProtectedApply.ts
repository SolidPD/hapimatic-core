// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Session Configuration modal's Apply on a protected session (#7405 PR-2,
 * R8, R9; the Lead PM's ruling DX-A). The modal stands at its line limit, so
 * the rule and its text live here and in the confirm dialog, never in the
 * modal's fields (which stay enabled):
 *
 * - An unprotected session applies exactly as before (R10).
 * - ONE restarting change goes to a protected seat per Apply. A draft with
 *   more than one (model, effort or raw model on a tmux or pty launcher, and a
 *   billing switch of a running seat) opens the dialog's one-change text and
 *   sends nothing; the operator keeps one and applies again. A second
 *   restarting change in one Apply would only meet 409 `protected_seat_busy`.
 * - Otherwise the dialog asks once, naming the restarting change (else the
 *   first guarded one), and the Apply runs inside that confirm: every call it
 *   makes for this session carries the header (`activeProtectedConfirm`) while
 *   the "protected-change" mark is held.
 * - A draft with no guarded change (permission mode, MCP) applies with no
 *   confirm.
 */
import { useCallback } from "react";
import type { ProtectedSeatAction } from "@hapi/protocol";
import {
  configChangeEffect,
  PROTECTED_ONE_CHANGE,
  requestProtectedSeatConfirm,
  useProtectedSeatGuard,
} from "@/hooks/useProtectedSeatGuard";
import { getSessionTitle } from "@/lib/sessionHelpers";

/** The session as the Apply reads it. */
export type ProtectedApplySession = {
  id: string;
  protectedSeat?: boolean | null;
  active?: boolean;
  metadata?: {
    name?: string;
    path?: string;
    summary?: { text: string };
    launcherKind?: string;
  } | null;
};

type GuardedChange = { action: ProtectedSeatAction; restarting: boolean };

/** The fields whose change the server takes as a config restart. */
const CONFIG_FIELDS = ["modelMode", "effort", "rawModel"] as const;

/** The guarded changes in a draft, in the order the Apply sends them. */
export function protectedApplyChanges(
  session: ProtectedApplySession,
  changed: ReadonlySet<string>
): GuardedChange[] {
  const running = session.active !== false;
  const launcher = session.metadata?.launcherKind;
  const restartsOnConfig =
    running && (launcher === "tmux" || launcher === "pty");
  const changes: GuardedChange[] = CONFIG_FIELDS.filter(field =>
    changed.has(field)
  ).map(() => ({ action: "config-restart", restarting: restartsOnConfig }));
  if (changed.has("account")) {
    changes.push({
      action: running ? "payment-switch" : "payment-stage",
      restarting: running,
    });
  }
  return changes;
}

/**
 * The Apply's guard: `apply(handler)` runs the modal's Apply through the rule
 * above; `blocked(...)` is the Apply button's busy reading, the modal's own
 * pending mutations and any change to this seat in flight from another view.
 */
export function useProtectedApply(
  session: ProtectedApplySession,
  changed: ReadonlySet<string>,
  uncertain: boolean
): {
  busy: boolean;
  blocked: (...mutations: ReadonlyArray<{ isPending: boolean }>) => boolean;
  apply: (handler: () => Promise<void>) => Promise<void>;
} {
  const sessionName = getSessionTitle(session);
  const guard = useProtectedSeatGuard(session, { sessionName });
  const { busy, isProtected, run } = guard;

  const apply = useCallback(
    async (handler: () => Promise<void>): Promise<void> => {
      const changes = isProtected
        ? protectedApplyChanges(session, changed)
        : [];
      if (changes.length === 0) return handler();
      const restarting = changes.filter(change => change.restarting);
      if (restarting.length > 1) {
        await requestProtectedSeatConfirm({
          sessionId: session.id,
          sessionName,
          action: PROTECTED_ONE_CHANGE,
        });
        return;
      }
      const named = restarting[0] ?? changes[0];
      // Fix round 2 (A-1): a model or effort change that does not restart
      // says so: in place on the SDK launcher, at the next start of a stopped
      // seat. A seat of another node keeps the either-way line (N5).
      const effect =
        named.action === "config-restart" && !named.restarting && !uncertain
          ? configChangeEffect({
              active: session.active,
              launcherKind: session.metadata?.launcherKind,
            })
          : undefined;
      await run(named.action, () => handler(), {
        ...(uncertain ? { uncertain: true } : {}),
        ...(effect ? { effect } : {}),
      });
    },
    [changed, isProtected, run, session, sessionName, uncertain]
  );

  const blocked = useCallback(
    (...mutations: ReadonlyArray<{ isPending: boolean }>): boolean =>
      busy || mutations.some(mutation => mutation.isPending),
    [busy]
  );

  return { busy, blocked, apply };
}
