// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Account-keyed session restart delegate (issue #2080 — extracted from syncEngine.ts).
 *
 * Owns the two "validate account → kill active session → respawn" flows —
 * `switchAccount` (bind an ACTIVE session to a DIFFERENT account, with R4
 * rollback to the original on failure) and `tokenRefreshRestart` (restart a
 * bound session under the SAME account with a freshly-refreshed token, with a
 * mid-inference `deferred` guard and a single-retry rollback). Refs #1456/#1507/
 * #1517/#1532/#1551/#1555/#1570/#1633/#1248/#1425.
 *
 * These flows DIVERGE from the reconnect/branch metadata prelude
 * (`sessionRespawn.resolveRespawnContext`): they carry account-specific error
 * `code`s, require `session.active` (the inverse of reconnect), and gate on
 * `session.thinking`. Per the #2080 directive ("do NOT force-fit if the account
 * path diverges") the metadata extraction is kept verbatim here rather than reused.
 *
 * Behaviour-preserving move: bodies are byte-identical to the pre-extraction
 * `SyncEngine` methods, except `this.accountService` reads route through the
 * `getAccountService()` lazy getter (AccountService is injected post-construction).
 * `archiveSession` and `spawnSession` stay `SyncEngine` facade methods and are
 * injected here as lazy callbacks so test spies on `engine.archiveSession` /
 * `engine.rpcGateway.spawnSession` still apply.
 */

import { sessionBusyReason } from "@hapi/protocol/sessionBusy";
import { buildRespawnBase } from "./respawnBase";
import { gracefulTurnInterruptBeforeKill } from "./gracefulTurnInterrupt";
import {
  ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
  resolveSwitchTarget,
  waitForCapacityBeforeKill,
  type SwitchTargetDeps,
} from "./switchTarget";
import { isHubArchiveHeld } from "./archiveHold";
import {
  SessionSwitchGuard,
  sessionReconnectedError,
  switchInProgressError,
  switchSupersededError,
  type ChangeRun,
  type SwitchKind,
} from "./sessionSwitchGuard";
import type {
  AuthBinding,
  ClaudeAccountInfo,
  RedactedApiKey,
} from "@hapi/protocol/schemas";
import type { Session } from "@hapi/protocol/types";
import type { SpawnSessionOptions, AccountValidator } from "./syncEngine";
import type { SessionCache, SessionBindingSnapshot } from "./sessionCache";
import type { RpcGateway } from "./rpcGateway";
// Issue #2301 (Task 2/3): the shared bounded-retry helper + the short post-kill
// capacity-tail budget. Value imports (functions/const) — rpcGateway imports
// neither call-site module, so this edge stays acyclic.
import { spawnWithRetry, CAPACITY_TAIL_DEADLINE_MS } from "./rpcGateway";
import type { EventPublisher } from "./eventPublisher";
import type { TurnLifecycle } from "./turnLifecycle";
import type { ErrorLogger } from "../logging/errorLogger";
import type {
  ApiKeyRefusal,
  ResolvedApiKey,
} from "../services/sharedApiKeyService";
import {
  accountUnrefreshableNotification,
  type ProducerNotification,
  sessionRestartFailedNotification,
  waitingForSlotNotification,
} from "../notifications/producerNotifications";

type SpawnSessionResult =
  | { type: "success"; sessionId: string; resolvedName?: string }
  | { type: "error"; message: string; code?: string };

type SpawnSessionFn = (
  opts: SpawnSessionOptions
) => Promise<SpawnSessionResult>;

type ArchiveSessionFn = (
  sessionId: string,
  // #6771 (RES-1): `stillHolds` reaches sessionLifecycleOps through the
  // SyncEngine facade, which passes its options on unchanged.
  opts?: {
    reapRemoteWindow?: boolean;
    isRespawn?: boolean;
    stillHolds?: () => boolean;
  }
) => Promise<void>;

/**
 * Issue #6542: resolve a key reference that names another node (`<uuid>@<home>`,
 * #5127) to its non-secret identity — `SharedApiKeyService.resolve`, narrowed to
 * a function type so the switch can never reach `fetchSecret`. `sessionId` lets
 * the home audit the session the check is for.
 */
export type ApiKeyRefResolver = (
  ref: string,
  opts: { sessionId: string; requireShared?: boolean }
) => Promise<ResolvedApiKey | ApiKeyRefusal>;

// #6771 D11: the constant moved with the wait that reads it; its importers keep
// importing it from here.
export { ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS };

export interface AccountRestartDeps {
  sessionCache: SessionCache;
  rpcGateway: RpcGateway;
  eventPublisher: EventPublisher;
  errorLogger?: ErrorLogger | null;
  /** Lazy read — AccountService is injected into SyncEngine post-construction. */
  getAccountService: () => AccountValidator | null;
  /** The SyncEngine facade's archiveSession (clean kill, keeps the tmux window). */
  archiveSession: ArchiveSessionFn;
  /** The SyncEngine facade's spawnSession (universal spawn choke point). */
  spawnSession: SpawnSessionFn;
  /**
   * Lazy read — TurnLifecycle is injected into SyncEngine post-construction
   * (mirrors SessionRespawn's getTurnLifecycle). Issue #2002: switchAccount /
   * tokenRefreshRestart hard-kill a mid-turn session via killSession, which emits
   * NO turn:finalize — so the open turn row is closed here instead of lingering.
   * Null-tolerant: turn telemetry is best-effort and NEVER blocks a restart.
   */
  getTurnLifecycle: () => TurnLifecycle | null;
  /**
   * Issue #4823: read ONE node-vault entry by id, REDACTED (id / provider / label
   * / maskedKey — never the key). A payment-method switch validates a BARE key
   * id with it BEFORE the kill. Optional: absent ⇒ every bare id fails closed
   * with `api_key_not_found`, so an un-wired engine can never bind a key it
   * could not check.
   */
  getApiKeyById?: (id: string) => Promise<RedactedApiKey | null>;
  /**
   * Issue #6542: lazy read of the resolver for a key reference containing `@`
   * (#5127's shared keys). The service is built after the engine, so it is read
   * at call time. Absent or null ⇒ such a reference is refused with
   * `api_key_shared_unavailable` (fail closed); a bare id never uses it.
   */
  getApiKeyRefResolver?: () => ApiKeyRefResolver | null;
  /**
   * Issue #4914: raise a user notification (`SyncEngine.notifyUser`). Optional,
   * so a construction without it raises none; the legacy events still fire.
   */
  notifyUser?: (input: ProducerNotification) => void;
}

/**
 * Issue #4823: what a session is switched ONTO — a subscription account or an
 * Anthropic API key by reference, never key material (#5127, #6542): a bare
 * vault id for a key on this node, or `<uuid>@<home>` for a key another node
 * shares. `placedBy` (#6740): the node putting the key on this session, when
 * another node does. Set means two things at once: the key must be shared, and
 * a key on THIS node records the #5819 marker.
 */
export type PaymentMethodTarget =
  | { kind: "account"; accountUuid: string }
  | { kind: "api-key"; apiKeyId: string; placedBy?: string };

/** `httpStatus`: a shared-key refusal's own status (#6542), when it has one. */
export type SwitchError = {
  type: "error";
  message: string;
  code?: string;
  httpStatus?: number;
};

type AccountSwitchSuccess = {
  type: "success";
  paymentMethod: "account";
  newSessionId: string;
  accountEmail: string;
  accountUuid: string;
  claudeAccount: ClaudeAccountInfo;
  authBinding: AuthBinding;
};

type ApiKeySwitchSuccess = {
  type: "success";
  paymentMethod: "api-key";
  newSessionId: string;
  apiKeyId: string;
  /** The key's display name (vault label, else masked) — never key material. */
  apiKeyLabel: string;
  authBinding: AuthBinding;
};

export type PaymentMethodSwitchResult =
  | AccountSwitchSuccess
  | ApiKeySwitchSuccess
  | SwitchError;

export type PaymentMethodStageResult =
  | (AccountSwitchSuccess & { staged: true })
  | (ApiKeySwitchSuccess & { staged: true })
  | SwitchError;

/** A validated switch target, resolved before anything is killed or written. */
export type ResolvedTarget =
  | {
      kind: "account";
      accountUuid: string;
      accountEmail: string;
      claudeAccount: ClaudeAccountInfo;
    }
  | {
      kind: "api-key";
      apiKeyId: string;
      apiKeyMasked: string;
      displayIdentity: string;
      apiKeyPlacedBy?: string;
    };

/**
 * Issue #4823: the success result for a resolved target — ONE builder for the
 * live switch and the staged path, so both report the same binding.
 */
function switchSuccess(
  sessionId: string,
  resolved: ResolvedTarget
): AccountSwitchSuccess | ApiKeySwitchSuccess {
  return resolved.kind === "account"
    ? {
        type: "success",
        paymentMethod: "account",
        newSessionId: sessionId,
        accountEmail: resolved.accountEmail,
        accountUuid: resolved.accountUuid,
        claudeAccount: resolved.claudeAccount,
        authBinding: {
          kind: "subscription-account",
          displayIdentity: resolved.claudeAccount.email ?? "",
          providerId: "anthropic",
        },
      }
    : {
        type: "success",
        paymentMethod: "api-key",
        newSessionId: sessionId,
        apiKeyId: resolved.apiKeyId,
        apiKeyLabel: resolved.displayIdentity,
        authBinding: {
          kind: "api-key",
          displayIdentity: resolved.displayIdentity,
          providerId: "anthropic",
        },
      };
}

export class AccountRestart {
  private readonly sessionCache: SessionCache;
  private readonly rpcGateway: RpcGateway;
  private readonly eventPublisher: EventPublisher;
  private readonly errorLogger?: ErrorLogger | null;
  private readonly getAccountService: () => AccountValidator | null;
  private readonly archiveSession: ArchiveSessionFn;
  private readonly spawnSession: SpawnSessionFn;
  private readonly getTurnLifecycle: () => TurnLifecycle | null;
  private readonly getApiKeyById: (
    id: string
  ) => Promise<RedactedApiKey | null>;
  private readonly getApiKeyRefResolver: () => ApiKeyRefResolver | null;
  private readonly notifyUser: (input: ProducerNotification) => void;
  /** Issue #6771 (D3): one payment-method change per session at a time. */
  private readonly switchGuard = new SessionSwitchGuard();

  constructor(deps: AccountRestartDeps) {
    this.sessionCache = deps.sessionCache;
    this.rpcGateway = deps.rpcGateway;
    this.eventPublisher = deps.eventPublisher;
    this.errorLogger = deps.errorLogger ?? null;
    this.getAccountService = deps.getAccountService;
    this.archiveSession = deps.archiveSession;
    this.spawnSession = deps.spawnSession;
    this.getTurnLifecycle = deps.getTurnLifecycle;
    // Issue #4823: fail closed when no vault reader was wired.
    this.getApiKeyById = deps.getApiKeyById ?? (async () => null);
    this.getApiKeyRefResolver = deps.getApiKeyRefResolver ?? (() => null);
    this.notifyUser = deps.notifyUser ?? (() => {});
  }

  /**
   * #3087 (deferred OOS-1 from #2149): thin delegate to the SHARED
   * {@link gracefulTurnInterruptBeforeKill} free function — the #2002 rationale
   * (terminally close a mid-turn session's open telemetry turn around a hard-kill
   * restart, keyed off turn-lifecycle state, 1500 ms bounded race, swallow → hard
   * kill) now lives in `./gracefulTurnInterrupt`. Kept as a private wrapper; #4193:
   * each call site names its interrupt origin, sent on the abort RPC.
   */
  private async gracefulTurnInterruptBeforeKill(
    sessionId: string,
    origin: "account-switch" | "token-refresh"
  ): Promise<void> {
    return gracefulTurnInterruptBeforeKill(
      sessionId,
      {
        getTurnLifecycle: this.getTurnLifecycle,
        rpcGateway: this.rpcGateway,
        errorLogger: this.errorLogger,
      },
      origin
    );
  }

  /**
   * The fields switchTarget.ts reads (#6771 D11: its helpers read them through
   * `this` here). Built at each call, never once in the constructor, because
   * tests replace fields on the instance after construction (`getApiKeyById`,
   * `errorLogger`), and the call must read the field as it is then.
   */
  private switchTargetDeps(): SwitchTargetDeps {
    return {
      rpcGateway: this.rpcGateway,
      errorLogger: this.errorLogger,
      getAccountService: this.getAccountService,
      getApiKeyById: this.getApiKeyById,
      getApiKeyRefResolver: this.getApiKeyRefResolver,
    };
  }

  /**
   * Issue #6771 (D3, R1, R11): take the session's change hold, synchronously,
   * keyed on the resolved id (XR-13). Refused: `switch_in_progress`, logged. A
   * hold ended past the running ceiling is logged as an error naming the old
   * holder's kind and age.
   */
  private enterChange(
    session: Session,
    kind: SwitchKind,
    label: string
  ): ChangeRun | SwitchError {
    const entry = this.switchGuard.tryEnter(session.id, kind, session.active);
    const ctx = { category: "sync", sessionId: session.id };
    if (!entry.ok) {
      this.errorLogger?.warn(
        `${label} ${session.id}: a ${entry.kind} payment-method change is ${entry.reason}, so this one is refused (switch_in_progress, #6771)`,
        ctx
      );
      return switchInProgressError();
    }
    if (entry.tookOver) {
      // #6771 (RES-3): the hold is already taken and the caller's `try` has
      // not begun, so this line must not throw past it.
      try {
        this.errorLogger?.error(
          `${label} ${session.id}: took over a ${entry.tookOver.kind} payment-method change still running after ${entry.tookOver.ageMs} ms, past the ceiling; that change acts on nothing further (#6771 R11)`,
          ctx
        );
      } catch {
        // The take-over goes on without its log line.
      }
    }
    return { holder: entry.holder, label, respawnStarted: false, lost: false };
  }

  /** Issue #6771 (R11): null while the change holds its session, else its refusal (logged once). */
  private lostHold(
    sessionId: string,
    run: ChangeRun,
    step: string
  ): SwitchError | null {
    if (this.switchGuard.owns(run.holder)) return null;
    if (!run.lost) {
      run.lost = true;
      this.errorLogger?.error(
        `${run.label} ${sessionId}: lost its hold past the running ceiling, so it stopped before ${step} and acts on nothing further (switch_superseded, #6771 R11)`,
        { category: "sync", sessionId }
      );
    }
    return switchSupersededError();
  }

  /**
   * Issue #6771 (R9): the session left during the change's waits: gone, not
   * active, or carrying the hub archive mark (a UI archive writes it before its
   * own kill and stays active until that kill returns).
   */
  private leftDuringWaits(sessionId: string): boolean {
    const fresh = this.sessionCache.getSession(sessionId);
    return !fresh || !fresh.active || isHubArchiveHeld(fresh.metadata);
  }

  /**
   * Switch the Anthropic account bound to an ACTIVE session (issue #1456,
   * Sub-Issue J). Mechanism: validate the target account -> disconnect the
   * current claude process (archiveSession, which keeps the tmux window) ->
   * respawn with --resume AND the new accountUuid threaded through
   * spawnSession, so the daemon sets HAPI_ACCOUNT_UUID and D's launcher
   * injection (cli/src/claude/accountTokenInjection.ts) resolves the new
   * account's token.
   *
   * Conversation history is preserved via the same --resume + spawn-fresh
   * fallback chain reconnectSession uses (#293/#370/#494/#1396) — the
   * claudeSessionId recovery + stale-id guard below are copied from it; do NOT
   * fail-hard when conversation-file validation is uncertain.
   *
   * On respawn failure, rolls back to the original account (R4). This is the
   * single authoritative validation + orchestration point: both the client
   * route (POST /sessions/:id/account) and the federation receiver
   * (POST /federation/sessions/:id/account) funnel through here.
   */
  async switchAccount(
    sessionId: string,
    accountUuid: string,
    // Issue #2299 (Task 4): the route's abort signal (`c.req.raw.signal`), threaded
    // through SessionService → SyncEngine so a client disconnect cancels the
    // bounded pre-kill wait. Optional + only the LOCAL path threads it (a proxied
    // federated switch passes none: the owner's receiver runs it to the end).
    signal?: AbortSignal
  ): Promise<AccountSwitchSuccess | SwitchError> {
    // Issue #4823: the account-only entry point, kept for every existing caller.
    const result = await this.switchPaymentMethod(
      sessionId,
      { kind: "account", accountUuid },
      signal
    );
    if (result.type === "success" && result.paymentMethod !== "account") {
      // Unreachable: an account target only ever produces an account success.
      return {
        type: "error",
        message: "Unexpected switch result",
        code: "unknown",
      };
    }
    return result;
  }

  /**
   * Issue #4823: switch an ACTIVE session's payment method — onto a subscription
   * account (the #1456 account switch) or onto a node-vault Anthropic API key —
   * through ONE validate → capacity gate → interrupt → archive → persist the new
   * binding → respawn `--resume` → R4 rollback body. The new binding is written to
   * the record BEFORE the respawn (R4 of #4823): the turns ledger stamps a turn's
   * identity from the record when the turn opens, so a write after the respawn
   * would leave the first post-switch turn attributed to the old binding.
   */
  async switchPaymentMethod(
    sessionId: string,
    target: PaymentMethodTarget,
    signal?: AbortSignal
  ): Promise<PaymentMethodSwitchResult> {
    const session = this.sessionCache.getSession(sessionId);
    if (!session) {
      return {
        type: "error",
        message: "Session not found",
        code: "session_not_found",
      };
    }
    // Issue #6771 (D3): one change per session at a time, held before the first
    // await. Every return after this line is inside the `try`, so every exit
    // releases the hold; a refusal another ticket adds (#7405) sits before
    // `enterChange` or inside the `try`.
    const run = this.enterChange(session, "switch", "switchPaymentMethod");
    if ("type" in run) return run;
    try {
      return await this.runSwitch(sessionId, session, target, run, signal);
    } finally {
      this.switchGuard.leave(run.holder, {
        respawnStarted: run.respawnStarted,
      });
    }
  }

  /** Issue #6771: the live switch's body, run while its change holds the session. */
  private async runSwitch(
    sessionId: string,
    session: Session,
    target: PaymentMethodTarget,
    run: ChangeRun,
    signal?: AbortSignal
  ): Promise<PaymentMethodSwitchResult> {
    if (!session.active) {
      return {
        type: "error",
        message: "Session is not active; use reconnect instead",
        code: "not_active",
      };
    }

    const resolved = await resolveSwitchTarget(
      this.switchTargetDeps(),
      session,
      target,
      {
        liveSwitch: true,
        sessionId,
      }
    );
    if ("type" in resolved) {
      return resolved;
    }
    if (this.isCurrentBinding(session, resolved)) {
      return {
        type: "error",
        message:
          resolved.kind === "account"
            ? "Session is already bound to this account"
            : "Session is already billed to this API key",
        code: "no_change",
      };
    }
    // The label the switch logs/messages use — an email or a key label, never a key.
    const targetLabel =
      resolved.kind === "account"
        ? resolved.accountEmail
        : `API key "${resolved.displayIdentity}"`;

    // Metadata extraction (mirrors reconnectSession).
    const cwd = session.metadata?.path;
    if (!cwd) {
      return {
        type: "error",
        message: "Session does not have a working directory",
        code: "unknown",
      };
    }
    const machineId = session.metadata?.machineId;
    if (!machineId) {
      return {
        type: "error",
        message: "Session does not have a machine ID",
        code: "unknown",
      };
    }
    const agent = session.metadata?.flavor ?? "claude";
    if (
      agent !== "claude" &&
      agent !== "codex" &&
      agent !== "gemini" &&
      agent !== "opencode"
    ) {
      return {
        type: "error",
        message: `Unsupported agent type: ${agent}`,
        code: "unknown",
      };
    }
    const sessionTag = this.sessionCache.getSessionTag(sessionId);
    if (!sessionTag) {
      return {
        type: "error",
        message: "Session does not have a tag - cannot reuse",
        code: "unknown",
      };
    }
    // claudeSessionId recovery + stale-id guard — copied from reconnectSession
    // (#370/#494/#1396 null-tolerance). Captured BEFORE archive while the
    // session is still active.
    let claudeSessionId = session.metadata?.claudeSessionId;
    if (!claudeSessionId) {
      const recovered = await this.rpcGateway.getSessionClaudeId(
        machineId,
        sessionTag
      );
      if (recovered) {
        claudeSessionId = recovered;
      }
    }
    if (claudeSessionId) {
      const exists = await this.rpcGateway.hasClaudeConversation(
        machineId,
        cwd,
        claudeSessionId
      );
      // exists === false: stale id -> clear so respawn starts fresh (history
      // may be lost but the session stays alive on the new account).
      // exists === null: uncertain -> proceed with --resume unchanged (#1396).
      if (exists === false) {
        claudeSessionId = undefined;
      }
    }

    // #2002 (R2): capture the rate-limited state BEFORE the archive clears it
    // (sessionCache.handleSessionEnd nulls session.rateLimited on the kill). If a
    // 429 was active as we switch, we re-surface it after a successful respawn so
    // the switch does not present as a silent stall.
    const preSwitchRateLimited = session.rateLimited ?? null;

    // Issue #2299 (Task 4 — E's pre-check, R1/R6): verify the daemon would admit
    // this session's OWN reused-window respawn BEFORE killing it. A currently-
    // counted session is self-creditable (KD-3), so this returns "admit" on the
    // first probe in the common switch-at-capacity case; only a genuinely
    // un-creditable slot triggers the bounded wait, and a deadline/abort there
    // returns at_capacity WITHOUT killing — the session stays running and
    // connected (the no-worse guarantee). This is the fail-safe atop the
    // daemon-side own-slot credit (Tasks 1-2). The graceful-interrupt, archive,
    // respawn, and R4 rollback below are untouched (Fallback Preservation Rule).
    const capacityGate = await waitForCapacityBeforeKill(
      this.switchTargetDeps(),
      machineId,
      sessionTag,
      signal,
      // #2301 (Task 5, R4): emit the shared "waiting for a slot…" status keyed by
      // the session UUID (waitForCapacityBeforeKill only holds the tag).
      () => {
        // TODO(#4912): legacy waiting-for-slot SyncEvent, kept for one release
        // so a pre-#4915 web client still toasts. Remove its SSE/web delivery
        // once Sub C (#4915) has shipped for a release.
        this.eventPublisher.emit({
          type: "waiting-for-slot",
          sessionId,
          context: "account-switch",
          deadlineMs: ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
        });
        this.notifyUser({
          ...waitingForSlotNotification({
            sessionId,
            context: "account-switch",
            deadlineMs: ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
          }),
          namespace: session.namespace,
        });
      }
    );
    if (capacityGate === "at_capacity") {
      this.errorLogger?.warn(
        `switchAccount ${sessionId}: instance at capacity and this session's slot is not creditable within the wait deadline; switch not attempted, session left running`,
        { category: "sync", sessionId }
      );
      return {
        type: "error",
        message:
          "Instance is at capacity and this session's slot cannot be credited; the switch was not attempted and the session is still running.",
        code: "at_capacity",
      };
    }

    // #2002 (R1a-opt): bounded graceful turn interrupt before the hard kill, so a
    // mid-turn Claude can close its turn (clean transcript boundary + `interrupted`
    // telemetry) rather than being killed mid-record. Falls through on timeout.
    // #4193: account and API-key switches both send account-switch.
    // #6771 (R11): a change that lost its hold acts on nothing further.
    let lost = this.lostHold(sessionId, run, "the turn interrupt");
    if (lost) return lost;
    await this.gracefulTurnInterruptBeforeKill(sessionId, "account-switch");

    // #6771 (R11, R9): no await between these checks and the kill, so a session
    // that left during the waits above (ended, or a hub archive in progress)
    // stays as it is; the graceful interrupt above is harmless there.
    lost = this.lostHold(sessionId, run, "the kill");
    if (lost) return lost;
    if (this.leftDuringWaits(sessionId)) {
      return {
        type: "error",
        message: "Session is not active; use reconnect instead",
        code: "not_active",
      };
    }
    // Disconnect the current process (keeps the tmux window) — the clean kill.
    // #2453 (Task 7): a respawn — do NOT auto-pause the session's loops (same
    // uuid respawns immediately; reconnectSession is never reached).
    // #6771 (RES-1): an archive that wakes after this change lost its hold
    // sends no kill and writes nothing.
    await this.archiveSession(sessionId, {
      isRespawn: true,
      stillHolds: () => this.switchGuard.owns(run.holder),
    });
    // #6771 (R11): the kill may have waited past the ceiling; a change that lost
    // its hold meanwhile touches nothing more, its turn clean-up included.
    lost = this.lostHold(sessionId, run, "the turn clean-up after the kill");
    if (lost) return lost;

    // #2002 (R1a): killSession emits no turn:finalize — terminally orphan any turn
    // still tracked open for this session (backstop for the interrupt above;
    // idempotent — a completed interrupt already untracked it). Best-effort telemetry.
    this.getTurnLifecycle()?.orphanTrackedTurnsForSession(sessionId);

    // Issue #4823 (R5): the ORIGINAL credential binding — restored verbatim if
    // the switch fails. Captured before any write; an absent field was absent.
    const originalBinding: SessionBindingSnapshot = {
      accountUuid: session.metadata?.accountUuid,
      claudeAccount: session.metadata?.claudeAccount,
      authBinding: session.metadata?.authBinding,
      apiKeyId: session.metadata?.apiKeyId,
      apiKeyMasked: session.metadata?.apiKeyMasked,
      apiKeyPlacedBy: session.metadata?.apiKeyPlacedBy,
    };

    // #3087: build the shared respawn base ONCE (post-archive; handleSessionEnd
    // never mutates session.metadata). buildRespawnBase is the tested preserved-
    // field superset; it ALSO restores outputStyle / effort / rawModel, which the
    // old hand-rolled payload dropped (R3). Overrides over the base: agent (the
    // base hard-codes "claude"; keep the session validated flavor, R4) and the
    // credential binding (the base reads the ORIGINAL binding; the switch targets
    // the new one). sessionType:"simple" (from the base) is MANDATORY
    // (#1248/#1425): a reconnect-style respawn must NEVER create a worktree.
    // Issue #4823: built BEFORE the binding write below, so the bare base keeps the
    // ORIGINAL single credential for the R4 rollback respawn.
    const respawnBase = buildRespawnBase(session, {
      machineId,
      directory: cwd,
      sessionTag,
      claudeSessionId,
    });

    // Issue #4823 (R4): persist the NEW binding before the respawn, so the child's
    // first turn is stamped with it (the turns ledger reads the record at turn
    // open). The reconnect-by-tag path discards the respawned CLI's own metadata,
    // so this record write is what persists the switch (#1517). Each writer drops
    // the other kind's fields: a record holding an account AND a key makes every
    // later respawn refuse (`api_key_with_account`).
    // #6771 (R11): no await since the check after the kill and none in the
    // writer, so no case can fail this check; an await added there needs one.
    lost = this.lostHold(sessionId, run, "the record write");
    if (lost) return lost;
    const persisted = await this.persistBinding(sessionId, resolved);
    if (!persisted) {
      // The write did not land, so the record still names the ORIGINAL binding —
      // the session was already interrupted and archived, so respawn it under
      // that binding (the bare base) rather than leave it down.
      this.errorLogger?.warn(
        `switchAccount ${sessionId}: the new binding (${targetLabel}) did not persist within the retry budget; respawning under the original binding`,
        { category: "sync", sessionId }
      );
      return this.respawnUnderOriginal(
        sessionId,
        respawnBase,
        agent,
        "the new binding could not be saved on the session",
        run
      );
    }

    // #2301 (Task 3, R1/R6, KD-3): the spawnWithRetry wrapper (transient-RPC + a
    // SHORT capacity TAIL) is preserved verbatim; only the inner payload is routed
    // through buildRespawnBase (#3087). The primary capacity wait is #2299's
    // PRE-kill waitForCapacityBeforeKill (session still running); this POST-kill
    // respawn just absorbs transient RPC faults and the residual slot-steal race,
    // so a long wait here can't widen the disconnected window (R6). The two-tier
    // --resume/spawn-fresh fallback and the R4 rollback below are preserved.
    const spawnResult = await spawnWithRetry(
      async (): Promise<SpawnSessionResult | SwitchError> => {
        // #6771 (R11, R4): every attempt checks the hold (a refusal is
        // deterministic, so no retry follows); a sent spawn leaves the settle
        // window behind, whatever it answers.
        const lostAtSpawn = this.lostHold(sessionId, run, "the respawn");
        if (lostAtSpawn) return lostAtSpawn;
        run.respawnStarted = true;
        return this.spawnSession({
          ...respawnBase,
          agent,
          // Issue #4568/#4823: the switch TARGET replaces the binding the base
          // re-threads from metadata. All three fields are set explicitly on every
          // switch spawn so the respawn carries exactly ONE credential.
          accountUuid:
            resolved.kind === "account" ? resolved.accountUuid : undefined,
          apiKeyId: resolved.kind === "api-key" ? resolved.apiKeyId : undefined,
          apiKeyMasked:
            resolved.kind === "api-key" ? resolved.apiKeyMasked : undefined,
          // Issue #5819/#6740: the marker the record now holds — set when another
          // node put one of this node's keys here, else none (a key chosen on the
          // session's own node, or a foreign ref, whose home re-checks sharing).
          apiKeyPlacedBy:
            resolved.kind === "api-key" ? resolved.apiKeyPlacedBy : undefined,
        });
      },
      {
        capacityMode: "tail",
        signal,
        onWaitingForSlot: info => {
          // TODO(#4912): legacy waiting-for-slot SyncEvent, kept for one
          // release so a pre-#4915 web client still toasts. Remove its SSE/web
          // delivery once Sub C (#4915) has shipped for a release.
          this.eventPublisher.emit({
            type: "waiting-for-slot",
            sessionId,
            context: "account-switch",
            deadlineMs: CAPACITY_TAIL_DEADLINE_MS,
          });
          this.notifyUser({
            ...waitingForSlotNotification({
              sessionId,
              context: "account-switch",
              deadlineMs: CAPACITY_TAIL_DEADLINE_MS,
              elapsedMs: info.elapsedMs,
              cause: info.cause,
            }),
            namespace: session.namespace,
          });
        },
      }
    );

    if (spawnResult.type === "success") {
      // R5: announce the live account switch (H's modal dismisses its overlay).
      // Issue #4823 (ruling R1): a key target emits NO `account-switched` — its
      // schema requires an account, and the binding writer's `session-updated`
      // already refreshes every client.
      if (resolved.kind === "account") {
        this.eventPublisher.emit({
          type: "account-switched",
          sessionId,
          accountUuid: resolved.accountUuid,
          accountEmail: resolved.accountEmail,
        });
      }
      // #2002 (R2): if a 429 was active as we switched, tell the client so the
      // now-cleared rate-limit doesn't present as a silent stall. One-time
      // informational — NOT a persisted chip (this switch may target a different,
      // non-limited account).
      if (preSwitchRateLimited) {
        this.eventPublisher.emit({
          type: "rate-limited-during-switch",
          sessionId,
          resetText: preSwitchRateLimited.resetText,
          resetAt: preSwitchRateLimited.resetAt,
        });
      }
      // Reconnect-style respawn returns the SAME session id (tag reused).
      // accountUuid + claudeAccount are returned so the federation receiver
      // (POST /federation/sessions/:id/account) and SessionService can update
      // the hub's NodeRegistry cache for a peer-owned session (R6).
      return switchSuccess(sessionId, resolved);
    }
    // #6771 (R11): a respawn refused for a lost hold is not a failed respawn.
    if (spawnResult.code === "switch_superseded") return spawnResult;

    // R4: respawn under the new binding failed — roll back to the original so the
    // session stays alive. Issue #4823 (R5): restore the ORIGINAL binding on the
    // record FIRST. If that write fails, do NOT respawn: the child would run the
    // original credential under a record naming the target — the record/process
    // mismatch a switch must never leave behind.
    this.errorLogger?.warn(
      `switchAccount ${sessionId}: respawn under ${targetLabel} failed (${spawnResult.message}); rolling back to the original binding`,
      { category: "sync", sessionId }
    );
    lost = this.lostHold(sessionId, run, "the rollback record write");
    if (lost) return lost;
    const restored = await this.sessionCache.restoreSessionBinding(
      sessionId,
      originalBinding
    );
    if (!restored) {
      this.errorLogger?.error(
        `switchAccount ${sessionId}: rollback could not restore the original binding on the session record; NOT respawning (session left disconnected, reconnectable)`,
        { category: "sync", sessionId }
      );
      return {
        type: "error",
        message: `Switch failed (${spawnResult.message}) and the original binding could not be restored; the session is disconnected but can be reconnected.`,
        code: "switch_failed_rollback_failed",
      };
    }
    return this.respawnUnderOriginal(
      sessionId,
      respawnBase,
      agent,
      spawnResult.message,
      run
    );
  }

  /** Issue #4823: does the session record already hold this resolved binding? */
  private isCurrentBinding(
    session: { metadata?: Session["metadata"] },
    resolved: ResolvedTarget
  ): boolean {
    return resolved.kind === "account"
      ? session.metadata?.accountUuid === resolved.accountUuid
      : session.metadata?.apiKeyId === resolved.apiKeyId &&
          // #6740: the owner's own choice of a key a peer placed is a change (it
          // drops the marker); a peer's choice of a key already held is not.
          (resolved.apiKeyPlacedBy !== undefined ||
            !session.metadata.apiKeyPlacedBy);
  }

  /**
   * Issue #4823: write a resolved binding to the session record through its
   * kind's version-checked writer. Each writer drops the other kind's fields, so
   * the record never holds both an account and a key.
   */
  private persistBinding(
    sessionId: string,
    resolved: ResolvedTarget
  ): Promise<boolean> {
    return resolved.kind === "account"
      ? this.sessionCache.updateSessionAccount(
          sessionId,
          resolved.accountUuid,
          resolved.claudeAccount
        )
      : this.sessionCache.updateSessionApiKeyBinding(sessionId, {
          apiKeyId: resolved.apiKeyId,
          apiKeyMasked: resolved.apiKeyMasked,
          displayIdentity: resolved.displayIdentity,
          apiKeyPlacedBy: resolved.apiKeyPlacedBy,
        });
  }

  /**
   * #3087/#4823: the R4 rollback respawn — the BARE respawn base, which carries
   * the session's ORIGINAL single credential (it was built before any binding
   * write). #2301's transient-only retry wrapper (capacityMode none: a rollback
   * must FAIL FAST on capacity and is NOT abortable) is preserved verbatim.
   */
  private async respawnUnderOriginal(
    sessionId: string,
    respawnBase: ReturnType<typeof buildRespawnBase>,
    agent: SpawnSessionOptions["agent"],
    reason: string,
    run: ChangeRun
  ): Promise<SwitchError> {
    const rollback = await spawnWithRetry(
      async (): Promise<SpawnSessionResult | SwitchError> => {
        // #6771 (R11, R4): as the switch's own respawn.
        const lostAtSpawn = this.lostHold(
          sessionId,
          run,
          "the rollback respawn"
        );
        if (lostAtSpawn) return lostAtSpawn;
        run.respawnStarted = true;
        return this.spawnSession({ ...respawnBase, agent });
      },
      {
        capacityMode: "none",
      }
    );
    if (rollback.type === "success") {
      return {
        type: "error",
        message: `Switch failed (${reason}); rolled back to the original account or key.`,
        code: "switch_failed_rolled_back",
      };
    }
    if (rollback.code === "switch_superseded") return rollback;
    // R4 edge: rollback respawn ALSO failed. Session is disconnected but
    // reconnectable (not data-loss) — surface a loud error.
    this.errorLogger?.error(
      `switchAccount ${sessionId}: rollback respawn ALSO failed (${rollback.message}); session left disconnected (reconnectable)`,
      { category: "sync", sessionId }
    );
    return {
      type: "error",
      message: `Switch failed and rollback failed (${rollback.message}); the session is disconnected but can be reconnected.`,
      code: "switch_failed_rollback_failed",
    };
  }

  /**
   * Issue #3633: stage the account PAIR on a DISCONNECTED session WITHOUT
   * relaunching it. The disconnected Session Configuration "Save changes" sends
   * model / rawModel / effort / permissionMode / MCP first (all already staged
   * by #3285 round 11) and the account LAST; that trailing account call used to
   * hit switchAccount's `!active` guard (`not_active` -> 409). This method is the
   * staged counterpart: it runs switchAccount's up-front validation MINUS the
   * `!active` guard, then persists the `{accountUuid, claudeAccount}` pair via
   * `sessionCache.updateSessionAccount` — no archive, no spawn.
   *
   * The PAIR is written together (never uuid alone): every account surface reads
   * `claudeAccount.email` (`useSessionAccountEmail`) and nothing on the reconnect
   * path repairs a stale `claudeAccount`, so writing only `accountUuid` would
   * leave the OLD email showing after Save and after reconnect.
   *
   * `reconnectSession` threads `metadata.accountUuid` into the spawn
   * (`HAPI_ACCOUNT_UUID`, `sessionRespawn.ts`), so the session comes back bound to
   * the staged account. Same-account is an idempotent success (D1-A), NOT the live
   * switch's `no_change` 409 — a disconnected re-Save is benign.
   *
   * Reached only via the `!active` branch in the `SyncEngine.switchAccount`
   * facade (the round-11 `applySessionConfig` idiom: `!active` is decided in the
   * ENGINE op, so the route/receiver carry no `!active` guard). `switchAccount`
   * itself stays byte-stable and keeps `not_active` as a defensive backstop.
   */
  async stageAccount(
    sessionId: string,
    accountUuid: string
  ): Promise<(AccountSwitchSuccess & { staged: true }) | SwitchError> {
    // Issue #4823: the account-only entry point, kept for every existing caller.
    const result = await this.stagePaymentMethod(sessionId, {
      kind: "account",
      accountUuid,
    });
    if (result.type === "success" && result.paymentMethod !== "account") {
      // Unreachable: an account target only ever produces an account success.
      return {
        type: "error",
        message: "Unexpected stage result",
        code: "unknown",
      };
    }
    return result;
  }

  /**
   * Issue #4823 (R7): stage a payment-method target — an account (#3633) or a
   * node-vault Anthropic API key — on a DISCONNECTED session without relaunching
   * it. Same validation as the live switch (minus local mode: a stopped session
   * has no controlling terminal), then the same binding writer, so the next
   * reconnect (`sessionRespawn.ts` threads `accountUuid` / `apiKeyId` +
   * `apiKeyMasked` from the record) starts on the staged binding. Re-staging the
   * binding the session already holds is an idempotent success (D1-A).
   */
  async stagePaymentMethod(
    sessionId: string,
    target: PaymentMethodTarget
  ): Promise<PaymentMethodStageResult> {
    const session = this.sessionCache.getSession(sessionId);
    if (!session) {
      return {
        type: "error",
        message: "Session not found",
        code: "session_not_found",
      };
    }
    // No `!active` guard here — staging IS the disconnected path (#3633). The
    // live switchAccount keeps the `not_active` backstop for active-only callers.
    // Issue #6771 (D3): the same hold as the live switch; every return after
    // this line is inside the `try` (#7405: refuse before `enterChange` or inside).
    const run = this.enterChange(session, "stage", "stagePaymentMethod");
    if ("type" in run) return run;
    try {
      return await this.runStage(sessionId, session, target, run);
    } finally {
      this.switchGuard.leave(run.holder, { respawnStarted: false });
    }
  }

  /** Issue #6771: the stage's body, run while its change holds the session. */
  private async runStage(
    sessionId: string,
    session: Session,
    target: PaymentMethodTarget,
    run: ChangeRun
  ): Promise<PaymentMethodStageResult> {
    // Validate the target BEFORE writing anything (mirrors the live switch, so a
    // deleted/unrefreshable account or a missing key fails at Save time, not late
    // inside the launcher at reconnect).
    const resolved = await resolveSwitchTarget(
      this.switchTargetDeps(),
      session,
      target,
      {
        liveSwitch: false,
        sessionId,
      }
    );
    if ("type" in resolved) {
      return resolved;
    }
    // Issue #6771 (ER-8, R5): the check above awaits; re-read the session. One
    // that reconnected meanwhile runs its old credential, so write nothing.
    const fresh = this.sessionCache.getSession(sessionId);
    if (!fresh) {
      return {
        type: "error",
        message: "Session not found",
        code: "session_not_found",
      };
    }
    if (fresh.active) return sessionReconnectedError();

    const success: PaymentMethodStageResult = {
      ...switchSuccess(sessionId, resolved),
      staged: true,
    };

    // Idempotent success (D1-A): staging the binding the session already holds is
    // a no-op success, NOT the live switch's no_change 409.
    if (this.isCurrentBinding(fresh, resolved)) {
      return success;
    }

    // Persist via the same targeted, version-checked writers the live switch
    // uses. They emit `session-updated`, so the Account Chip / header badge
    // refresh after Save without waiting for the next poll (R5). Neither touches
    // `active`. The account PAIR is written together (never uuid alone — every
    // account surface reads `claudeAccount.email`); each writer drops the other
    // kind's fields so the record never holds both an account and a key.
    const lost = this.lostHold(sessionId, run, "the record write");
    if (lost) return lost;
    const persisted = await this.persistBinding(sessionId, resolved);
    if (!persisted) {
      return {
        type: "error",
        message:
          resolved.kind === "account"
            ? "Account staging did not persist within the retry budget"
            : "API-key staging did not persist within the retry budget",
        code: "stage_failed",
      };
    }
    return success;
  }

  /**
   * Issue #1507: restart a bound session with a freshly refreshed token.
   *
   * Called by the daemon's TokenRefreshService.onSuccessfulRefresh callback
   * (via POST /cli/sessions/:id/token-refresh) after a proactive or reactive
   * refresh succeeds for the session's bound account. Unlike switchAccount():
   *  - it is SAME-account, so it skips the "no_change" guard;
   *  - it does NOT persist the account (updateSessionAccount, #1517) because the
   *    account is unchanged — the persisted accountUuid is already correct;
   *  - it skips the up-front AccountService validation switchAccount does for a
   *    user-chosen target, but still re-checks `unrefreshable` (R3) before
   *    killing the process, so a revoked account surfaces a re-login state
   *    rather than spawn-failing opaquely.
   *
   * R6: a busy session is NOT interrupted — returns {type:"deferred"} so the
   * daemon retries. Issue #4679: "busy" is the shared `sessionBusyReason`
   * predicate (`@hapi/protocol/sessionBusy`) — mid-inference, OR background
   * agents running, OR background shells running — the same predicate the
   * daemon's rotation defer uses, so the two never disagree. The daemon retries
   * a deferred restart until the session is idle (no longer abandoned after
   * 90s) and, past its ceiling, sends `force` — which skips ONLY this busy
   * guard; every other guard below (API-key refusal, unrefreshable re-check,
   * capacity probe, graceful turn interrupt) still applies.
   * R4 (no restart storms) is enforced at the daemon layer via the per-account
   * in-flight guard in restartBoundSessions().
   */
  async tokenRefreshRestart(
    sessionId: string,
    accountUuid: string,
    opts?: { force?: boolean }
  ): Promise<
    | { type: "success" }
    | { type: "deferred"; reason: string }
    | { type: "error"; message: string; code?: string; httpStatus?: number }
  > {
    const session = this.sessionCache.getSession(sessionId);
    if (!session) {
      return {
        type: "error",
        message: "Session not found",
        code: "session_not_found",
      };
    }
    if (!session.active) {
      return {
        type: "error",
        message: "Session not active",
        code: "not_active",
      };
    }
    // Issue #4823 (R8): a session billed to an API key has no account token to
    // refresh. This arises when a refresh restart queued for the session's OLD
    // account lands after a switch onto a key: respawning would carry the key
    // (re-threaded by the respawn base) AND the account, which `spawnSession`
    // refuses (`api_key_with_account`) — after the kill. Refuse BEFORE anything
    // is killed; the key session keeps running untouched.
    if (
      session.metadata?.apiKeyId ||
      session.metadata?.authBinding?.kind === "api-key"
    ) {
      return {
        type: "error",
        message:
          "Session bills an API key — no account token to refresh; restart skipped",
        code: "api_key_session",
      };
    }
    // Issue #6771 (R10): a restart for an account the session has left (a
    // refresh deferred during a switch, retried after it) is refused; the
    // daemon reads this as failed and ends its retry chain.
    if (session.metadata?.accountUuid !== accountUuid) {
      return {
        type: "error",
        message:
          "The session is no longer bound to this account, so it was not restarted.",
        code: "account_changed",
      };
    }
    // Issue #6771 (D3, R3): the same hold as a switch. Refused while another
    // change holds the session: deferred, forced or not (the daemon retries
    // every deferral). Every return after this line is inside the `try`.
    const run = this.enterChange(
      session,
      "token-refresh",
      "tokenRefreshRestart"
    );
    if ("type" in run) {
      return {
        type: "deferred",
        reason: "a payment-method change for this session is still running",
      };
    }
    try {
      return await this.runTokenRefresh(
        sessionId,
        session,
        accountUuid,
        run,
        opts
      );
    } finally {
      this.switchGuard.leave(run.holder, {
        respawnStarted: run.respawnStarted,
      });
    }
  }

  /** Issue #6771: the token-refresh restart's body, run while it holds the session. */
  private async runTokenRefresh(
    sessionId: string,
    session: Session,
    accountUuid: string,
    run: ChangeRun,
    opts?: { force?: boolean }
  ): Promise<
    | { type: "success" }
    | { type: "deferred"; reason: string }
    | { type: "error"; message: string; code?: string; httpStatus?: number }
  > {
    // R6 (+ #4679): never interrupt a busy session unless the daemon forces it
    // (its token is already rotated, so the turn cannot complete). The daemon
    // retries a deferral until the session is idle.
    const busy = sessionBusyReason(session);
    if (busy !== null && !opts?.force) {
      return { type: "deferred", reason: `session is ${busy}` };
    }

    // R3: re-check the account is still refreshable before killing the process.
    // AccountService.getRaw() is synchronous (plain file read). If the account
    // was revoked between the daemon's refresh and this restart, emit a
    // session-scoped account-unrefreshable event so the UI shows "re-login
    // required" rather than letting the respawn fail opaquely.
    const acc = this.getAccountService()?.getRaw(accountUuid);
    if (acc?.unrefreshable) {
      // TODO(#4912): legacy account-unrefreshable SyncEvent, kept for one
      // release so a pre-#4915 web client still toasts. Remove its SSE/web
      // delivery once Sub C (#4915) has shipped for a release. Server
      // consumers: InitiativeEventObserver — keep the internal event or migrate
      // it first.
      this.eventPublisher.emit({
        type: "account-unrefreshable",
        sessionId,
        accountUuid,
      });
      this.notifyUser({
        ...accountUnrefreshableNotification({
          sessionId,
          accountUuid,
          source: "token-refresh",
        }),
        namespace: session.namespace,
      });
      return {
        type: "error",
        message: "Account became unrefreshable before restart",
        code: "account_unrefreshable",
      };
    }

    // Extract spawn parameters (mirrors switchAccount's reconnect-style respawn).
    const cwd = session.metadata?.path;
    const machineId = session.metadata?.machineId;
    const agent = session.metadata?.flavor ?? "claude";
    const sessionTag = this.sessionCache.getSessionTag(sessionId);
    if (!cwd || !machineId || !sessionTag) {
      return {
        type: "error",
        message: "Session missing required metadata",
        code: "unknown",
      };
    }
    if (
      agent !== "claude" &&
      agent !== "codex" &&
      agent !== "gemini" &&
      agent !== "opencode"
    ) {
      return {
        type: "error",
        message: `Unsupported agent type: ${agent}`,
        code: "unknown",
      };
    }

    // claudeSessionId recovery + stale-id guard (copied from switchAccount).
    let claudeSessionId = session.metadata?.claudeSessionId;
    if (!claudeSessionId) {
      const recovered = await this.rpcGateway.getSessionClaudeId(
        machineId,
        sessionTag
      );
      if (recovered) {
        claudeSessionId = recovered;
      }
    }
    if (claudeSessionId) {
      const exists = await this.rpcGateway.hasClaudeConversation(
        machineId,
        cwd,
        claudeSessionId
      );
      if (exists === false) {
        claudeSessionId = undefined;
      }
    }

    // #2002 (R2): capture rate-limited state before the archive clears it. The R6
    // thinking-guard above does NOT catch a rate-limited turn — setRateLimited stales
    // thinking to false the instant the 429 lands (#2002 Finding B) — so a 429 during a
    // token-refresh restart reaches this hard kill and would otherwise stall silently.
    const preRestartRateLimited = session.rateLimited ?? null;

    // #3641: pre-kill capacity pre-check — the THIRD kill-site. #2299 wired this
    // gate into switchAccount; tokenRefreshRestart (automatic, no user in the loop)
    // was the uncovered third site (directive OR-4). Probe ONCE for the respawn's
    // OWN slot — credited by `hapiSessionId: sessionTag`, the same id threaded to
    // spawnSession below — so the probe measures exactly the reused-window slot the
    // respawn will credit, not an under-count that would defer spuriously.
    //
    // The fail-safe is probe-once -> DEFER, NOT switchAccount's bounded wait: this
    // path is automatic and already returns {type:"deferred"} for a mid-inference
    // session (above), and the daemon's TokenRefreshService retries a deferred
    // until the restart succeeds (#4679). So if the respawn is not admittable, do
    // NOT kill — return deferred and let the daemon retry; never block on a slot loop.
    //
    // probe === null (RPC error / daemon offline / uncertain) OR wouldAdmit ⇒ proceed
    // exactly as today (R3, no regression on the normal-load path) — mirrors
    // waitForCapacityBeforeKill's `probe === null || probe.wouldAdmit` admit test.
    // Ordered AFTER the mid-inference guard (a thinking session defers for THAT
    // reason) and BEFORE gracefulTurnInterruptBeforeKill so a deferral leaves the
    // session fully untouched — no turn interrupt, no kill.
    const capacityProbe = await this.rpcGateway.probeCapacity(
      machineId,
      sessionTag
    );
    if (capacityProbe !== null && !capacityProbe.wouldAdmit) {
      this.errorLogger?.info(
        `tokenRefreshRestart ${sessionTag}: instance at capacity and own slot not creditable — deferring the refresh restart (session left running); the daemon retries until the restart succeeds (#4679)`,
        { category: "sync" }
      );
      return {
        type: "deferred",
        reason: "instance at capacity — token-refresh restart deferred",
      };
    }

    // #2002 (R1a-opt): bounded graceful turn interrupt before the hard kill.
    // #6771 (R11): a change that lost its hold acts on nothing further.
    let lost = this.lostHold(sessionId, run, "the turn interrupt");
    if (lost) return lost;
    await this.gracefulTurnInterruptBeforeKill(sessionId, "token-refresh");
    // #6771 (R11, R9): as the switch, no await between these checks and the kill.
    lost = this.lostHold(sessionId, run, "the kill");
    if (lost) return lost;
    if (this.leftDuringWaits(sessionId)) {
      return {
        type: "error",
        message: "Session not active",
        code: "not_active",
      };
    }

    // Clean kill, then respawn with --resume + the SAME account. sessionType
    // "simple" is MANDATORY (#1248/#1425): a reconnect-style respawn must NEVER
    // create a worktree. accountUuid -> HAPI_ACCOUNT_UUID -> D's token injection
    // picks up the freshly-refreshed stored token.
    // #2453 (Task 7): a respawn — do NOT auto-pause the session's loops.
    // #6771 (RES-1): as the switch, a late archive after a lost hold kills nothing.
    await this.archiveSession(sessionId, {
      isRespawn: true,
      stillHolds: () => this.switchGuard.owns(run.holder),
    });
    // #6771 (R11): as the switch, nothing more after a hold lost during the kill.
    lost = this.lostHold(sessionId, run, "the turn clean-up after the kill");
    if (lost) return lost;

    // #2002 (R1a): backstop — orphan any turn still tracked open after the kill
    // (killSession emits no turn:finalize). Best-effort telemetry.
    this.getTurnLifecycle()?.orphanTrackedTurnsForSession(sessionId);

    // #3087: shared respawn base (post-archive; the kill does not mutate
    // session.metadata). Restores outputStyle / effort / rawModel dropped by the
    // old hand-rolled payload (R3). Overrides: agent (the session validated flavor,
    // not the base "claude", R4) and accountUuid (same bound account; explicit for
    // parity with switchAccount and independence from metadata-mutation timing).
    const respawnBase = buildRespawnBase(session, {
      machineId,
      directory: cwd,
      sessionTag,
      claudeSessionId,
    });

    // #6771 (R11, R4): checked before each spawn; a sent spawn settles. No
    // await since the check after the kill, so no case can fail this check; an
    // await added above needs one.
    lost = this.lostHold(sessionId, run, "the respawn");
    if (lost) return lost;
    run.respawnStarted = true;
    const result = await this.spawnSession({
      ...respawnBase,
      agent,
      accountUuid,
    });

    if (result.type === "success") {
      // Announce the live restart so clients refetch fresh session state.
      // Reuses the account-switched event (same-account); accountEmail is the
      // real bound email when available.
      this.eventPublisher.emit({
        type: "account-switched",
        sessionId,
        accountUuid,
        accountEmail: acc?.emailAddress ?? "",
      });
      // #2002 (R2): re-surface a rate-limit that was active as the token-refresh
      // restart killed the session, so it does not present as a silent stall.
      if (preRestartRateLimited) {
        this.eventPublisher.emit({
          type: "rate-limited-during-switch",
          sessionId,
          resetText: preRestartRateLimited.resetText,
          resetAt: preRestartRateLimited.resetAt,
        });
      }
      return { type: "success" };
    }

    // #1532 (Fallback Preservation Rule): the respawn failed. Mirror
    // switchAccount's R4 rollback — but with two deliberate differences:
    //   (1) the rollback respawns under the SAME account, because the refresh
    //       succeeded so the stored token is valid and the failure was likely
    //       transient (tmux/port/daemon hiccup) — making this a single retry;
    //   (2) a successful retry returns success (the goal — session alive with
    //       the fresh token — was met), unlike switchAccount whose rollback runs
    //       on the ORIGINAL account and therefore returns an error.
    // No second archiveSession: the first spawn returned non-success (no live
    // process), so the rollback respawns over the already-archived session.
    this.errorLogger?.warn(
      `tokenRefreshRestart ${sessionId}: respawn under ${accountUuid} failed (${result.message}); retrying once (rollback)`,
      { category: "sync", sessionId, context: { accountUuid } }
    );
    // #1532 retry: bare base + overrides, SAME account, single retry over the
    // already-archived session (Fallback Preservation Rule).
    lost = this.lostHold(sessionId, run, "the respawn retry");
    if (lost) return lost;
    const rollback = await this.spawnSession({
      ...respawnBase,
      agent,
      accountUuid,
    });
    if (rollback.type === "success") {
      this.eventPublisher.emit({
        type: "account-switched",
        sessionId,
        accountUuid,
        accountEmail: acc?.emailAddress ?? "",
      });
      return { type: "success" };
    }

    // R4 edge: both the respawn and the rollback failed. The session is
    // disconnected but reconnectable (the tmux window + session record survive)
    // — NOT data loss. The daemon's TokenRefreshService callback invoked us
    // fire-and-forget, so there is no synchronous channel back to the client;
    // emit a session-scoped session-restart-failed event so the UI can show a
    // "reconnect required" state instead of a silently-dead session. (Distinct
    // from account-unrefreshable / #1531, which means "re-login required" — here
    // the account is healthy; the session just needs a reconnect.)
    this.errorLogger?.error(
      `tokenRefreshRestart ${sessionId}: rollback respawn ALSO failed (${rollback.message}); session left disconnected (reconnectable)`,
      { category: "sync", sessionId, context: { accountUuid } }
    );
    // TODO(#4912): legacy session-restart-failed SyncEvent, kept for one
    // release so a pre-#4915 web client still toasts. Remove its SSE/web
    // delivery once Sub C (#4915) has shipped for a release. Server consumers:
    // InitiativeEventObserver + sessionStateWaiter — keep the internal event or
    // migrate them first.
    this.eventPublisher.emit({
      type: "session-restart-failed",
      sessionId,
      accountUuid,
      error: rollback.message,
    });
    // The session captured at the top of the flow: the respawn above can await
    // for a long time, and the cache entry may be gone by now.
    this.notifyUser({
      ...sessionRestartFailedNotification({
        sessionId,
        accountUuid,
        error: rollback.message,
      }),
      namespace: session.namespace,
    });
    return {
      type: "error",
      message: rollback.message,
      code: "spawn_failed_rollback_failed",
    };
  }
}
