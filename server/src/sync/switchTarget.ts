// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The payment-method switch's target checks and its pre-kill capacity wait
 * (issue #6771, Lead PM ruling D11): moved unchanged out of accountRestart.ts,
 * which stood at 1,496 of the 1,500 lines the #2077 limit allows. Each body
 * reads AccountRestart's injected fields from one `deps` argument instead of
 * `this`; AccountRestart passes them at each call. accountRestart.ts re-exports
 * ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS, so its importers are unchanged. Value
 * imports run one way only: accountRestart.ts imports from this file.
 */

import {
  accountProviderOf,
  claudeAccountInfoFromStored,
  isNativeAnthropicAccount,
  isQualifiedApiKeyRef,
  parseApiKeyRef,
  type StoredAccount,
} from "@hapi/protocol";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import { nativeSwitchRefusal } from "../services/nativeSignInState";
import type { RedactedApiKey } from "@hapi/protocol/schemas";
import type { Session } from "@hapi/protocol/types";
import type { AccountValidator } from "./syncEngine";
import type { RpcGateway } from "./rpcGateway";
import type { ErrorLogger } from "../logging/errorLogger";
import type {
  ApiKeyRefusal,
  ResolvedApiKey,
} from "../services/sharedApiKeyService";
// A fixed, non-secret label for a thrown error (never its message).
import { errorClass } from "../web/routes/apiKeys";
import type {
  ApiKeyRefResolver,
  PaymentMethodTarget,
  ResolvedTarget,
  SwitchError,
} from "./accountRestart";

/**
 * Issue #2299 (Task 4): the bound on switchAccount's PRE-KILL wait-for-slot loop.
 * The switch keeps the session RUNNING while it polls the daemon capacity probe;
 * if no slot frees (and the session's own slot is not creditable) within this
 * window it returns `at_capacity` WITHOUT killing. Shared with #2301's post-kill
 * bounded retry so both halves of the switch-resilience chain use one deadline
 * (import this constant there rather than redeclaring it). Env-overridable for the
 * live capacity test + operator tuning; 30–60s per the 2026-08-17 expert ruling.
 */
export const ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS = (() => {
  const raw = parseInt(
    process.env.HAPI_ACCOUNT_SWITCH_SLOT_WAIT_MS || "45000",
    10
  );
  // Clamp to the expert-ruled 30–60s band; a bad env value degrades to 45s.
  if (!Number.isFinite(raw)) return 45_000;
  return Math.max(30_000, Math.min(60_000, raw));
})();

/** The AccountRestart fields the moved bodies read (they read `this.<field>` there). */
export interface SwitchTargetDeps {
  rpcGateway: RpcGateway;
  errorLogger?: ErrorLogger | null;
  getAccountService: () => AccountValidator | null;
  getApiKeyById: (id: string) => Promise<RedactedApiKey | null>;
  getApiKeyRefResolver: () => ApiKeyRefResolver | null;
}

/**
 * Issue #2299 (Task 4 — E's pre-check, R1/R6): a bounded PRE-KILL wait-for-slot
 * loop. Polls the owning daemon's read-only capacity probe (the SAME credited
 * count the spawn gate uses) until it reports the session's own reused-window
 * respawn WOULD be admitted, the deadline expires, or the request aborts — with
 * the session still RUNNING throughout (nothing is killed here, so the no-worse
 * guarantee holds by construction).
 *
 * Returns:
 *   "admit"       — proceed to the kill + respawn (immediately, or after a slot
 *                   freed mid-wait).
 *   "at_capacity" — deadline expired or the request aborted with wouldAdmit
 *                   still false → the caller returns `at_capacity` WITHOUT killing.
 *
 * A `null` probe is UNCERTAIN (RPC error / daemon offline / malformed) and
 * returns "admit" — an unverifiable capacity must NEVER strand a live session
 * behind an at_capacity it cannot confirm (Fallback Preservation Rule; the
 * existing kill+respawn + R4 rollback still guard a genuine failure, and the
 * daemon-side own-slot credit already makes a credited session's own respawn
 * admissible). A session the daemon runs in tmux is credited (KD-3), and over the
 * limit the hub's mark lets its restart pass (#7444), so its switch returns "admit"
 * on the first probe and never waits. A session outside tmux is recorded without
 * its tag and is not credited: at the limit its switch waits here, and is refused
 * when no slot frees.
 */
export async function waitForCapacityBeforeKill(
  deps: SwitchTargetDeps,
  machineId: string,
  creditHapiSessionId: string,
  signal?: AbortSignal,
  // Issue #2301 (Task 5, R4): invoked ONCE when the pre-kill wait actually
  // begins, so switchAccount can surface the shared "waiting for a slot…" status
  // (this is the PRIMARY capacity wait for a switch — session still running).
  onWaitingForSlot?: () => void
): Promise<"admit" | "at_capacity"> {
  const deadline = Date.now() + ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS;
  let waited = false;
  for (;;) {
    if (signal?.aborted) return "at_capacity";
    const probe = await deps.rpcGateway.probeCapacity(
      machineId,
      creditHapiSessionId
    );
    if (probe === null || probe.wouldAdmit) {
      if (waited) {
        deps.errorLogger?.warn(
          `switchAccount ${creditHapiSessionId}: capacity freed after a pre-kill wait (${probe === null ? "probe uncertain — proceeding" : "wouldAdmit"}); proceeding with the switch`,
          { category: "sync" }
        );
      }
      return "admit";
    }
    if (Date.now() >= deadline) return "at_capacity";
    if (!waited) {
      waited = true;
      // #2301 (Task 5, R4): surface the client-facing "waiting for a slot…"
      // status (the shared #1531 SSE toast) in addition to the server log, so a
      // capacity-throttled switch reads as in-progress rather than a silent stall.
      onWaitingForSlot?.();
      deps.errorLogger?.info(
        `switchAccount ${creditHapiSessionId}: at capacity and own slot not creditable — waiting up to ${ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS}ms for a slot before killing (session stays running)`,
        { category: "sync" }
      );
    }
    // Poll every ~2.5–4s (jitter), clamped so we never sleep past the deadline.
    const remaining = deadline - Date.now();
    const waitMs = Math.max(
      0,
      Math.min(2_500 + Math.floor(Math.random() * 1_500), remaining)
    );
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Issue #4823: validate a switch target WITHOUT touching the session — shared
 * by the live switch and the staged (disconnected) path so both refuse the
 * same targets. An account target keeps #1456's checks. A key target must be a
 * Claude session on the SDK launcher (a missing `launcherKind` is refused: the
 * respawn would run on the node's default launcher, which may be PTY/tmux and
 * would strip the key — D-4568-2 A) and not in local mode (live switch only —
 * the terminal owns a local-mode session's process). Then, by reference form
 * (#6542, ruling D1): a bare id must be an `anthropic` entry in this node's
 * vault; a reference containing `@` is resolved through #5127's shared-key
 * service. Returns the redacted values the binding writer needs; never key
 * material.
 */
export async function resolveSwitchTarget(
  deps: SwitchTargetDeps,
  session: {
    metadata?: Session["metadata"];
    agentState?: Session["agentState"];
  },
  target: PaymentMethodTarget,
  opts: { liveSwitch: boolean; sessionId: string }
): Promise<ResolvedTarget | SwitchError> {
  if (target.kind === "account") {
    // R1: validate the target account BEFORE killing anything. Fail-closed if
    // the validator was never injected (production wires it in web/server.ts).
    const accountService = deps.getAccountService();
    if (!accountService) {
      return {
        type: "error",
        message: "Account service unavailable",
        code: "unknown",
      };
    }
    const raw = accountService.getRawAny
      ? accountService.getRawAny(target.accountUuid)
      : accountService.getRaw(target.accountUuid);
    if (!raw || accountProviderOf(raw) !== "anthropic") {
      return {
        type: "error",
        message: "Account not found",
        code: "account_not_found",
      };
    }
    // #5354 (R3): a native (in-VM) account, on a tenant VM only and only while its
    // sign-in lasts; refused before anything is killed. Binds CLAUDE_CONFIG_DIR only.
    // R-1: a sign-in that could not be read is refused too, with a line that
    // claims no end.
    if (isNativeAnthropicAccount(raw)) {
      const refusal = nativeSwitchRefusal(
        raw.emailAddress,
        accountService.nativeSignInVerdict?.(raw.accountUuid) ??
          (accountService.nativeSignInEnded?.(raw.accountUuid) === true
            ? "ended"
            : "live"),
        isTenantVm()
      );
      if (refusal) return { type: "error", ...refusal };
      return {
        kind: "account",
        accountUuid: target.accountUuid,
        accountEmail: raw.emailAddress,
        claudeAccount: claudeAccountInfoFromStored(raw),
      };
    }
    const account = raw as StoredAccount;
    if (account.unrefreshable) {
      return {
        type: "error",
        message: `Account ${account.emailAddress} is unrefreshable — user must re-login before it can be used`,
        code: "account_unrefreshable",
      };
    }
    return {
      kind: "account",
      accountUuid: target.accountUuid,
      accountEmail: account.emailAddress,
      claudeAccount: claudeAccountInfoFromStored(account),
    };
  }

  if ((session.metadata?.flavor ?? "claude") !== "claude") {
    return {
      type: "error",
      message: "API-key billing is available for Claude Code sessions only",
      code: "api_key_agent_unsupported",
    };
  }
  const launcherKind = session.metadata?.launcherKind;
  if (launcherKind !== "sdk") {
    return {
      type: "error",
      message: `API-key sessions run on the SDK launcher (this session: ${launcherKind ?? "unrecorded"}) — start a new session on an API key`,
      code: "api_key_launcher_unsupported",
    };
  }
  if (opts.liveSwitch && session.agentState?.controlledByUser === true) {
    return {
      type: "error",
      message:
        "This session is in local mode — return it to remote mode to switch to an API key",
      code: "api_key_local_mode_unsupported",
    };
  }
  // #6542 (ruling D1): split by reference form, as the daemon and the
  // placement re-check do. A bare id keeps this node's vault read, unchanged.
  // #6740: a key another node places here goes there in every form.
  if (
    target.placedBy !== undefined ||
    parseApiKeyRef(target.apiKeyId)?.homeNodeId !== null
  ) {
    return resolveSharedKeyTarget(deps, target, opts.sessionId);
  }
  const key = await deps.getApiKeyById(target.apiKeyId);
  if (!key || key.provider !== "anthropic") {
    return {
      type: "error",
      message:
        "No Anthropic API key with that id is stored on this node. To use a key stored on another node, pick it in Session Configuration or send its bindingRef from GET /api/api-keys/available.",
      code: "api_key_not_found",
    };
  }
  return {
    kind: "api-key",
    apiKeyId: key.id,
    apiKeyMasked: key.maskedKey,
    // The daemon's spawn-time label rule (resolveApiKeyDisplayLabelById).
    displayIdentity: key.label?.trim() || key.maskedKey,
  };
}

/**
 * Issue #6542: resolve a key reference containing `@` through the shared-key
 * service (#5127) — the same check a new session on that key gets, so the
 * switch, the spawn and the reconnect refuse the same keys with the same
 * messages. Fails closed: no resolver, a refusal or a throw changes nothing.
 * The binding is the CANONICAL ref (a ref homed on this node comes back bare),
 * the exact string the secret route later compares (`cliApiKeys.ts`).
 * #6740: with `placedBy` the key must be shared, its own node's keys included.
 */
export async function resolveSharedKeyTarget(
  deps: SwitchTargetDeps,
  { apiKeyId: ref, placedBy }: { apiKeyId: string; placedBy?: string },
  sessionId: string
): Promise<ResolvedTarget | SwitchError> {
  const resolver = deps.getApiKeyRefResolver();
  if (!resolver) {
    return {
      type: "error",
      message: "This node cannot use API keys stored on other nodes",
      code: "api_key_shared_unavailable",
      httpStatus: 503,
    };
  }
  let outcome: ResolvedApiKey | ApiKeyRefusal;
  try {
    outcome = await resolver(ref, {
      sessionId,
      ...(placedBy !== undefined ? { requireShared: true } : {}),
    });
  } catch (error) {
    // The class only: a thrown error's message can carry what it was handling.
    deps.errorLogger?.error(
      `switchPaymentMethod ${sessionId}: the API-key check threw (${errorClass(error)})`,
      { category: "sync", sessionId }
    );
    return {
      type: "error",
      message:
        "The API key could not be checked, so nothing was changed. Try again.",
      code: "api_key_vault_unreadable",
      httpStatus: 503,
    };
  }
  if (!outcome.ok) {
    return {
      type: "error",
      message: outcome.message,
      code: outcome.code,
      httpStatus: outcome.httpStatus,
    };
  }
  const name = outcome.label?.trim() || outcome.maskedKey;
  return {
    kind: "api-key",
    apiKeyId: outcome.canonicalRef,
    apiKeyMasked: outcome.maskedKey,
    // The daemon's label for a new session on the same key (sessionSpawner.ts).
    displayIdentity: isQualifiedApiKeyRef(outcome.canonicalRef)
      ? `${name} (${outcome.homeNodeLabel})`
      : name,
    // #5819: only a key on this node needs the marker; a foreign key's home
    // re-checks sharing on every call.
    ...(placedBy !== undefined && !isQualifiedApiKeyRef(outcome.canonicalRef)
      ? { apiKeyPlacedBy: placedBy || "peer" }
      : {}),
  };
}
