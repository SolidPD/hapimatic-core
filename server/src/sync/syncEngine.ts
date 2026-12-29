// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- Grandfathered god-file (Epic 0, #2077); decomposition verdict tracked in claudedocs/architecture-hotspot-review.md. */
/**
 * Sync Engine for HAPI Telegram Bot (Direct Connect)
 *
 * In the direct-connect architecture:
 * - hapi-server is the server (Socket.IO + REST)
 * - hapi CLI connects directly to the server (no relay)
 * - No E2E encryption; data is stored as JSON in SQLite
 *
 * NOTE (#2080): decomposed into focused delegates under server/src/sync/
 * (timelogReset, mcpConfigStore, sessionRespawn, accountRestart,
 * sessionDeletion, sessionLifecycleOps). This class remains the facade +
 * barrel: all public methods and type re-exports are preserved.
 */

import { homedir, hostname } from "node:os";
import type { HarnessModelGate } from "../harness/modelSupportService";
import type {
  DecryptedMessage,
  BackgroundAgentsSnapshot,
  McpBatchSnapshot,
  McpStatusUpdate,
  McpToggleResponse,
  SetModelResponse,
  SetPermissionModeResponse,
  ModelMode,
  PermissionMode,
  Session,
  SessionRole,
  SyncEvent,
} from "@hapi/protocol/types";
import type {
  SessionMetadataFilterOptions,
  SessionMetadataQuery,
  SessionMetadataTurn,
  PmSpawnReconciliationStatus,
  PmSpawnRosterRecord,
  PmSpawnRosterUpsert,
  SessionTokenStatsResponse,
  SessionTokenTotals,
  SessionWorkflowBadge,
  SessionWorkflowStateResponse,
  StoredAccount,
  AnyStoredAccount,
  SessionView,
  UiCollapseState,
  CacheKeepaliveResponse,
  ClaudeModelsResponse,
  NotesWrite,
  PasteNoteClaim,
} from "@hapi/protocol";
import {
  JOB_KIND_IN_PROCESS_LOOP,
  HARNESS_MODEL_KEYS_PER_SESSION_MAX,
  HARNESS_MODEL_ID_PATTERN,
  formatModelMismatchNotice,
  formatReloginMessage,
  formatUnrecognizedModelNotice,
  type HarnessSignal,
  isEnvTokenAccount,
  isMaxClassSubscription,
  runsAtSmallWindow,
  isQualifiedApiKeyRef,
  generateSessionId,
  fieldMcpServerStatuses,
  type JobRegistry,
} from "@hapi/protocol";
import { closedAsWritten, type FileStep } from "@hapi/protocol/closedPlaces";
import { resolveSpawnPosture } from "@hapi/protocol/modes";
import type {
  ApplySessionConfig,
  AuthBinding,
  BackgroundAgentEntry,
  ClaudeAccountInfo,
  CeilingBreachAction,
  CeilingGuardConfig,
  CeilingGuardConfigPatch,
  RedactedApiKey,
} from "@hapi/protocol/schemas";
import type { PushService } from "../push/pushService";
import { buildSessionPushPayload } from "../push/sessionPushPayload";
import { getSessionName } from "../notifications/sessionInfo";
import { getCeilingGuardDefaults } from "../config/ceilingGuardConfig";
import {
  BILLABLE_SWITCH_GATE_DARK,
  type BillableSwitchGateState,
} from "../config/billableSwitchConfig";
import type { BillableSwitchService } from "../billableSwitch/billableSwitchService";
import {
  CEILING_RATE_WINDOW_MS,
  evaluateCeilings,
  resolveEffectiveCeilings,
  type CeilingBreach,
} from "./ceilingGuardEvaluator";
import type { TurnLifecycle } from "./turnLifecycle";
import type { ClaudeRemoteLauncherKind } from "@hapi/protocol/launcherResolver";
import type { EffortLevel } from "@hapi/protocol/effort";
import type {
  InterruptOrigin,
  ProtectedSeatPass,
  ProtectedSeatQueueHold,
} from "@hapi/protocol";
import { McpBatchCoordinator } from "./mcpBatchCoordinator";
import type { Server } from "socket.io";
import type {
  QueuedMessageEnqueueResult,
  Store,
  StoredQueuedMessage,
} from "../store";
import type { RpcRegistry } from "../socket/rpcRegistry";
import type { CapabilityMeta } from "../socket/handlers/cli/rpcHandlers";
import type { SSEManager } from "../sse/sseManager";
import { EventPublisher, type SyncEventListener } from "./eventPublisher";
import { MachineCache, type Machine } from "./machineCache";
import {
  MessageService,
  type FollowingMessage,
  type MessageRecordStep,
  type SendMessageResult,
} from "./messageService";
import { isNewUserFacingAssistantContent } from "./needsReviewContent";
import { PinService } from "./pinService";
import { PinFenceIngest } from "./pinFenceIngest";
import { PinFollow, type PinFollowLookup } from "./pinFollow";
import { PinPromptMirror } from "./pinPromptMirror";
import {
  managedPeerCheck,
  openPinInNamespace,
  PinTurnCheck,
  type ParentSessionState,
} from "./pinTurnCheck";
import { resolvePinsEnabled } from "../config/pinsConfig";
import type { MessageOrigin, SentFrom } from "./sentFrom";
import {
  APPROVAL_TOKEN_HOOK_ID,
  registerApprovalTokenGate,
} from "./approvalTokenHook";
import {
  checkOrphanGrant as runOrphanGrantCheck,
  OrphanGrantStore,
  readIssueGrantMintsFromDisk,
} from "./orphanGrantStep";
import { loadApprovalTokensConfig } from "../config/approvalTokensConfig";
import { loadApprovalHygieneConfig } from "../config/approvalHygieneConfig";
import { TimelogResetService } from "./timelogReset";
import { McpConfigStore } from "./mcpConfigStore";
import { McpStatusBoard } from "./mcpStatusBoard";
import { McpCatalogService } from "../services/mcpCatalogService";
import {
  nativeSignInRefusal,
  type NativeSignInVerdict,
} from "../services/nativeSignInState";
import { SessionRespawn } from "./sessionRespawn";
import {
  AccountRestart,
  type ApiKeyRefResolver,
  type PaymentMethodTarget,
  type PaymentMethodSwitchResult,
  type PaymentMethodStageResult,
} from "./accountRestart";
import { CutTurnLine, restartIsEnding } from "./cutTurnLine";
import type { RestartWaitWord } from "./restartLook";
import { configuration } from "../configuration";
import { readRedactedApiKeyById } from "../web/routes/apiKeys";
import { SessionDeletion } from "./sessionDeletion";
import { isHubArchiveHeld } from "./archiveHold";
import {
  SessionLifecycleOps,
  levelsForModelSwitch,
  parseEffortRefit,
  type ArchiveOutcome,
} from "./sessionLifecycleOps";
import type { SessionConfigApplyResult } from "./nativeSessionConfig";
import {
  SessionRelaunch,
  type RelaunchOverrides,
  type RelaunchResult,
} from "./sessionRelaunch";
import type { LoopCronLifecycleCoupler } from "./loopCronLifecycle";
import { RespawnMarks } from "./respawnMarks";
import type { QueuePlace } from "./queuePlace";
import {
  RpcGateway,
  type DirectoryEntry,
  type ListDirectoryResponse,
  type RpcCommandResponse,
  type RpcMutationResponse,
  type RpcPathExistsResponse,
  type RpcReadFileResponse,
  type RpcWriteFileResponse,
  type RecoverWorktreeRpcResult,
} from "./rpcGateway";
import type { SpawnSuccess } from "./spawnSuccess";
import {
  readPermissionDecline,
  type PermissionDeclined,
} from "./permissionDecline";
import { notifySessionEnded as notifyTranscriptSessionEnded } from "../services/transcriptIndexer";
import { resolveTranscriptPaths } from "./transcript/transcriptPath";
import {
  type AgentLaunchClass,
  type BoundedReadOptions,
  classifyAgentLaunch,
  classifyAgentLaunches,
  readAgentMeta,
} from "./transcript/transcriptParser";
import {
  NO_TURN_BINDING,
  readAgentFileUsage,
  readTurnBinding,
  seedExcludedBackgroundAgents,
  type ExcludedBackgroundAgent,
} from "./backgroundAgentSeed";
import type { TurnBillingBinding, TurnRow } from "../store/turns/types";
import { isValidAgentId } from "./agentId";
import { BillableIntervalTracker } from "../billable/intervalTracker";
import { IntervalWriteService } from "../billable/intervalWriteService";
import type { BillableMode } from "../billable/mode";
import {
  RunnerAttachRefusedError,
  type RunnerIdentity,
} from "./runnerIdentity";
import {
  nextReconcileDelayMs,
  runBillableReconcile,
  type ReconcileLive,
} from "../billable/reconcile";
import {
  SessionCache,
  type BillableSwitchStartHook,
  type OperatorFacingChange,
  type OperatorFacingWriteResult,
} from "./sessionCache";
import {
  filterClaimsToLiveSessions,
  liveSessionIdSet,
  reapOrphanedClaims,
} from "../store/fileClaimLifecycle";
import {
  mcpLiveToggleRefusal,
  type FileClaimSyncSnapshot,
  type McpSet,
} from "@hapi/protocol";
import type {
  IntervalFeedPage,
  BillableSwitchEventFeedPage,
  BillableSwitchHeader,
  BillableSwitchMode,
  BillableSwitchStartContext,
  TurnFeedDigest,
  TurnFeedPage,
  TurnMirrorOriginStatus,
} from "@hapi/protocol";
import type { ErrorLogger } from "../logging/errorLogger";
import { isSqliteBusy } from "../socket/handlers/cli/messageWriteRetryQueue";
import { messageHooksEnabled } from "./messageHooks";
import type { Notifier } from "../notifications/notifier";
import type { NotificationService } from "../notifications/notificationService";
import {
  compactionStormNotification,
  compactionStormText,
  loopsResumingNotification,
  modelMismatchNotification,
  unrecognizedModelNotification,
  type ProducerNotification,
} from "../notifications/producerNotifications";
import {
  CompactionStormTracker,
  DEFAULT_HARNESS_SIGNAL_CONFIG,
  type HarnessSignalConfig,
} from "./harnessSignals";
import {
  buildEscalationPayload,
  SESSION_FATAL_ESCALATION_CATEGORY,
  type SessionFatalReason,
} from "../notifications/sessionFatalEscalation";

import {
  isManagerStampEnabled,
  isManagerStampSuccessorEnabled,
} from "../configuration";
import type { ManagerStampWrite } from "../store/sessions";
import { deriveManagerStamp } from "./managerStamp";
import { createPmRoleHeadCheck } from "./pmRoleHead";
import {
  assertConfigRestartAtAct,
  assertMessageAllowedOnSeat,
  assertProtectedSeatAllows,
  assertQueuedEditAllowedOnSeat,
  assertQueuedMessageAllowedOnSeat,
  assertRestartAtAct,
  assertSeatFolderForRestart,
  configChangeRestarts,
  decideTokenRefreshOnSeat,
  guardEnabled,
  isProtectedSeatRefusal,
  logProtectedSeat,
  noteTokenRefreshOnSeat,
  queuedMessageHold,
  runConfigChange,
  runRestartScope,
  seatIsGuarded,
  tokenRefreshRefusedAtAct,
  type DaemonRenewalAnswer,
} from "./protectedSeat";
import type { KnownToHub, WindowAnswer } from "./disconnectCleanup";
import { InactiveCheck } from "./inactiveCheck";
import { askDatabase, DatabaseLook } from "./databaseLook";
import { isDaemonTokenRefreshPending } from "../utils/daemonControlClient";
import { inBackground } from "../utils/inBackground";
import { OWN_RESTART, resolveOwnPlace, type OwnPlace } from "./ownPlace";

/**
 * Issue #7405: the archive facade's named pass, keyed by a symbol this module
 * never exports, so no caller outside SyncEngine can set it. Given only by the
 * two respawn callbacks below (`"respawn"`) and the force-kill's dead branch
 * (`"dead-process"`); a source scan pins each to its one call site.
 */
const ARCHIVE_PASS: unique symbol = Symbol("protected-seat archive pass");
type ArchivePassOpts = { [ARCHIVE_PASS]?: "respawn" | "dead-process" };
import {
  isThisHostSession,
  probeWorkingFolder,
  sessionWorkingFolder,
} from "./workingFolder";

export type { Session, SyncEvent } from "@hapi/protocol/types";

/**
 * #6559 (Task 10): the context-reset service's lifecycle hooks the engine calls.
 * A narrow port (the engine does not import the service), wired at boot through
 * {@link SyncEngine.setContextResetHooks}.
 */
export interface ContextResetEngineHooks {
  /** An `armed` or `firing` request exists for the session (R13's hold). */
  isPending(sessionId: string): boolean;
  /** `abortSession`: drop a pending request with reason `aborted`. */
  abort(sessionId: string): boolean;
  /** A respawn end: keep the row, disallow the reset. Idempotent. */
  onSessionRespawn(sessionId: string): void;
  /** A terminal end, never a respawn. */
  onSessionEnd(sessionId: string): void;
}

/** #5254 R4: breach actions that count as "already fired" for the de-dupe. */
const CEILING_FIRED_ACTIONS = ["hard-stop", "notify"] as const;

/** #2700: derived from the shared `schedule-changed` union member — never hand-copied. */
export type ScheduleChangeKind = Extract<
  SyncEvent,
  { type: "schedule-changed" }
>["changeKind"];
export type { Machine } from "./machineCache";
export type { SyncEventListener } from "./eventPublisher";
export type {
  ListDirectoryResponse,
  RpcCommandResponse,
  RpcMutationResponse,
  RpcPathExistsResponse,
  RpcReadFileResponse,
  RpcWriteFileResponse,
} from "./rpcGateway";

/**
 * Issue #5819: the launch a placement re-check is asked about — the binding it
 * would spawn with, and the session record(s) it re-binds from.
 */
export interface ApiKeyPlacementInput {
  apiKeyId?: string;
  apiKeyPlacedBy?: string;
  /** The tag a same-session respawn re-uses (reconnect, relaunch, restart). */
  hapiSessionId?: string;
  /** The session a branch child or a watermark successor inherits from. */
  parentSessionId?: string;
  parentRelationship?: "branch" | "spawn";
}

/** Issue #5819: why a launch of a cross-node placement may not run on its key. */
export interface ApiKeyPlacementRefusal {
  code: "api_key_not_shared" | "api_key_not_found";
  message: string;
}

/** Options for spawning a new session via the daemon. */
export interface SpawnSessionOptions {
  machineId: string;
  directory: string;
  agent?: "claude" | "codex" | "gemini" | "opencode";
  yolo?: boolean;
  /** Issue #6218: the starting permission mode. When neither this nor `yolo` is
   *  set, `spawnSession` resolves both from the node's default spawn permission
   *  mode preference (never YOLO unless that preference is YOLO). Forwarded
   *  field-by-field daemon-ward (#1262), where it seeds `--hapi-permission-mode`. */
  permissionMode?: PermissionMode;
  /** Issue #1262: opt-in to spawn-time port claim from the 3010-3019 pool.
   *  Default-false. When omitted/false the worktree is created with
   *  `claimed_port: null` and the port is claimed later (typically at
   *  deploy-time via `scripts/hapi-worktree.sh claim`). */
  claimPort?: boolean;
  /** Issue #1555: when false, the daemon returns spawn success once the child
   *  process has STARTED (waitForAnyChild) rather than waiting for the full
   *  "I'm alive" webhook. switchAccount() passes false so a cold MCP load no
   *  longer exceeds the synchronous wait and triggers a spurious rollback — the
   *  MCP load finishes asynchronously. Default true = legacy full-boot gate. */
  awaitWebhook?: boolean;
  sessionType?: "simple" | "worktree";
  worktreeName?: string;
  /** hapimatic-private#4481: open the worktree on this existing branch. */
  existingBranch?: { name: string; remote: boolean };
  /** hapimatic-private#4370: cut a new worktree from exactly this branch. */
  sourceBranch?: string;
  resumeSessionId?: string;
  hapiSessionId?: string;
  name?: string;
  forkSession?: boolean;
  parentSessionId?: string;
  /** #2479: relationship to the parent — "branch" (forked) or "spawn" (managed peer) */
  parentRelationship?: "branch" | "spawn";
  /** Issue #6918: the request's caller header resolved to `parentSessionId`.
   *  Server-side only (never on the daemon wire, never from a client body). */
  spawnRequestedByParent?: boolean;
  /** Issue #6918: the request carried a caller header at all (R10). */
  spawnCallerHeaderPresent?: boolean;
  /** Issue #6918 (R9): set on a watermark successor spawn: its predecessor. */
  successorOf?: Session;
  /** Issue #6918 (R7): a pair the sending node derived and forwarded; the
   *  receiver stores it and never derives locally. */
  forwardedManagerStamp?: ManagerStampWrite;
  /** Issue #7225 (R4): mark the new session operator-facing. Server-side only:
   *  it never rides the daemon RPC (rpcGateway and the CLI's rpcTypes are
   *  unchanged; the daemon has no use for it). Only `true` is acted on. */
  operatorFacing?: boolean;
  originatingNodeId?: string;
  /** Multi-account (epic #1446, Sub-Issue J): bind the spawned process to this
   *  account by setting HAPI_ACCOUNT_UUID in its env (mirrors originatingNodeId).
   *  Absent → host-credential fallback. D's launcher injection reads the env
   *  var (cli/src/claude/accountTokenInjection.ts) to resolve the token. */
  accountUuid?: string;
  /** Issue #4568: bill this Claude session to the node-vault Anthropic API key
   *  with this id (NEVER key material). Mutually exclusive with `accountUuid`
   *  (`spawnSession` refuses both). The daemon resolves the key by id, binds no
   *  account / instance token, forces the SDK launcher, and delivers
   *  HAPI_API_KEY_ID to the wrapper. Every respawn re-threads it from
   *  `session.metadata.apiKeyId` (`buildRespawnBase`). */
  apiKeyId?: string;
  /** Issue #4568: the key's masked form recorded at the FIRST spawn
   *  (`session.metadata.apiKeyMasked`), carried on a respawn so the daemon refuses
   *  a vault entry whose key changed under the same id. Absent on a fresh spawn —
   *  the daemon then records the vault entry's current mask. */
  apiKeyMasked?: string;
  /** Issue #5819: set when another node placed this session on this node with
   *  one of this node's keys (`session.metadata.apiKeyPlacedBy`). Every respawn
   *  except a payment-method switch carries it, and `spawnSession` then refuses
   *  the launch once the key is no longer shared. A node id, never key material. */
  apiKeyPlacedBy?: string;
  scheduleId?: string;
  /** Absolute path to vanilla Claude CLI on this node (issue #933) */
  claudePath?: string;
  /** Issue #1633: launch the claude child with --safe-mode (CLAUDE.md, skills,
   *  hooks, MCP customizations disabled). Threaded daemon-ward as the
   *  `hapi claude --safe-mode` flag; Hapimatic's own injections (hapi MCP,
   *  hook settings, allowedTools, append-system-prompt) are suppressed by the
   *  launchers when the flag is present. */
  safeMode?: boolean;
  /** Issue #1660: per-session launcher override (sdk | tmux | pty). Threaded
   *  daemon-ward as a HAPI_CLAUDE_LAUNCHER env injection (the HAPI_ACCOUNT_UUID
   *  channel) so the existing env > settings > default resolver applies it
   *  per-session — no resolver change. On respawn, re-sourced from
   *  session.metadata.launcherKind (the resolved kind frozen at spawn by
   *  runClaude, #1613), mirroring how safeMode is re-read. */
  launcher?: ClaudeRemoteLauncherKind;
  /** Issue #1633: explicit model mode for the spawned session. Threaded
   *  daemon-ward as `--hapi-model-mode <mode>` so a model-switch respawn
   *  preserves the user's explicit selection (the launcher then appends the
   *  raw `--model` value via resolveSpawnClaudeArgs). */
  modelMode?: ModelMode;
  /** Issue #2456: reasoning-effort level. Forwarded daemon-ward as
   *  `--hapi-effort <level>` (#1262 enumeration — guarded by
   *  syncEngine.spawnEffort.test.ts). */
  effort?: EffortLevel;
  /** Issue #2456: a specific pinned raw Claude model id ("More models").
   *  Forwarded daemon-ward as `--hapi-raw-model <id>`; takes precedence over
   *  modelMode. (#1262 enumeration — guarded by syncEngine.spawnEffort.test.ts). */
  rawModel?: string;
  /** Issue #1733: free-form gateway model id ("provider/model") for an
   *  OpenRouter-routed Codex session, forwarded daemon-ward as --hapi-model.
   *  Distinct from modelMode (the Claude axis). (#1262 field enumeration.) */
  model?: string;
  /** Issue #3349 (D4(a)): native-vs-OpenRouter routing discriminator for an
   *  opencode spawn. `"native"` → the `model` above is a native `provider/model`
   *  (daemon resolves the provider's #1955 vault key); `"openrouter"`/absent →
   *  the OpenRouter gateway path. Forwarded daemon-ward field-by-field (#1262 —
   *  an un-forwarded field silently strips at the wire and a native opencode
   *  spawn misroutes to OpenRouter). Inline union mirrors modelMode's loose CLI
   *  typing (validated upstream by machines.ts / federation.ts ModelRoutingSchema). */
  modelRouting?: "native" | "openrouter";
  /** Issue #1953 (A6): clone-on-spawn repo ("owner/repo"). Forwarded daemon-ward;
   *  the daemon clones it into the working dir before launch (#1262 enumeration —
   *  guarded by syncEngine.spawnClone.test.ts). */
  cloneRepo?: string;
  /** Issue #2155: role-scoped `@`-include profile. Forwarded daemon-ward as
   *  --hapi-session-role so runClaude merges the role's claudeMdExcludes into
   *  the hook-settings file. On respawn, re-sourced from
   *  session.metadata.sessionRole (mirrors how safeMode/launcherKind are
   *  re-read) so the role survives model/account-switch restarts (OR-4).
   *  (#1262 enumeration — guarded by syncEngine.spawnRole.test.ts.) */
  sessionRole?: SessionRole;
  /** Issue #2626: per-session output style name (built-in: default |
   *  Explanatory | Learning, or a custom style). Forwarded daemon-ward as
   *  --hapi-output-style so runClaude injects it into the generated --settings
   *  file (the single choke point every launcher delivers). On respawn,
   *  re-sourced from session.metadata.outputStyle (mirrors sessionRole) so the
   *  style survives model/account-switch restarts. (#1262 enumeration —
   *  guarded by syncEngine.spawnOutputStyle.test.ts.) */
  outputStyle?: string;
  /** Issue #3348: bundled non-claude native model selection. `modelId` is the
   *  gemini model id (→ GEMINI_MODEL env) OR the codex ChatGPT-token model id
   *  (→ config.toml bake); `reasoningEffort` is codex's config.toml
   *  `model_reasoning_effort`. Interpreted by AGENT at the daemon. Forwarded
   *  daemon-ward field-by-field (#1262). Also stamped onto `metadata.nativeModel`
   *  post-success for in-session display (no CLI writer competes — no race). */
  nativeModelSelection?: {
    modelId?: string;
    reasoningEffort?: string;
  };
  /** Issue #6171: the MCP set the session starts with, already resolved by the
   *  spawn route or the peer receiver (a respawn carries the session's own via
   *  `inheritedSessionPins`). Absent = every server. Forwarded daemon-ward as
   *  `--hapi-mcp-set` (#1262 enumeration — guarded by
   *  syncEngine.spawnMcpSet.test.ts). */
  mcpSet?: McpSet;
  /** Issue #6171: server-stamped by `spawnSession` when `mcpSet` narrows — every
   *  server name known for the project, which the wrapper turns into the deny
   *  list. Callers leave it unset. */
  mcpKnown?: string[];
  /** Issue #1661: reconnect kill-vs-reattach intent for the REUSED tmux-window
   *  spawn path. Default true preserves switch/token-refresh/model-restart
   *  semantics (intentional process replacement). reconnectSession passes false
   *  ONLY when the daemon-authoritative isSessionAlive RPC was uncertain (null),
   *  so the daemon re-checks liveness before killing and re-attaches a live
   *  wrapper instead of SIGTERM-killing an in-flight turn. Threaded field-by-field
   *  through the spawn RPC (the #1262 trap). */
  killLivePane?: boolean;
  /** Issue #7463: asked right before the order leaves this hub; an answer ends
   *  the order. It stays in the hub and is no part of the message. */
  refuseSend?: () => { type: "error"; message: string; code: string } | null;
  /** Issue #3611: the resolved `autoSelectOptimalAccount` opt-in. Callers leave
   *  this unset — `spawnSession` stamps it from the server preference mirror (via
   *  the `setAutoSelectOptimalAccountReader`-injected reader) so EVERY spawn caller
   *  (create route, scheduler taskExecutor, controlServer) inherits the pick with
   *  no per-caller edit. Forwarded to the daemon on the spawn RPC (the #1262 trap);
   *  undefined/false ⇒ the daemon runs NO optimal-pick (#3023 unchanged, R3). */
  autoSelectOptimalAccount?: boolean;
  /** Issue #6028: the effort levels the pinned model supports, from this node's
   *  model catalog. Server-stamped by `spawnSession` on a claude spawn that names
   *  no effort (a fresh spawn, or since #6166 a resume) — never a client body
   *  field. The daemon clamps its own default (env / settings / xhigh) to it.
   *  Absent ⇒ the daemon uses its static fallback lookup (or no clamp). Forwarded
   *  field-by-field on the spawn RPC (the #1262 trap). */
  modelEffortLevels?: EffortLevel[];
  /** Issue #7444: this start brings back a session the hub itself just ended.
   *  Set only by the two restart builders (`buildRespawnBase` and the inline twin
   *  in `sessionConfigRestart`); a symbol, so no request body can hold it. */
  [OWN_RESTART]?: true;
  /** Issue #7444: why the daemon may not refuse this start for the session limit.
   *  Stamped by `spawnSession`; callers leave it unset (a value is dropped).
   *  Forwarded field-by-field on the spawn RPC (the #1262 trap; guarded by
   *  syncEngine.spawnOwnPlace.test.ts). */
  ownPlace?: OwnPlace;
  /**
   * Issue #6646: how this start came about, for the billable switch's start
   * value (the truth table of the plan's Task 1). REQUIRED, so the type checker
   * names every caller: the routes build it from the request (never from a
   * client body), the scheduler passes `schedule`, Hapimatic's own sessions
   * `system`, a branch, a successor and a respawn `inherit`. Server-only: never
   * forwarded to the daemon (rpcGateway's payload does not list it). Queued by
   * tag before the RPC, and applied when the child registers.
   */
  billableSwitchStart: BillableSwitchStartContext;
}

/**
 * #6646: what `RpcGateway.spawnSession` takes. The server-only `billableSwitchStart`
 * is left out by type, so it cannot reach the daemon payload.
 */
export type GatewaySpawnOptions = Omit<
  SpawnSessionOptions,
  "billableSwitchStart"
>;

/** Issue #6028: maps a spawn's model pin to the effort levels that model supports. */
/** Issue #6070: async so the spawn path can wait on an in-flight catalog fetch
 *  (`ClaudeModelCatalogService.modelsForSpawn`); a plain array still works.
 *  Issue #6166: `wait: false` asks for the cached catalog with no wait at all
 *  (`peekModels`) — a resume; absent or `true` may wait in the boot window. */
export type ModelEffortLevelsResolver = (
  pin: {
    rawModel?: string;
    modelMode?: string;
  },
  opts?: { wait: boolean }
) => EffortLevel[] | undefined | Promise<EffortLevel[] | undefined>;

/**
 * Minimal structural seam for target-account validation (issue #1456,
 * Sub-Issue J). Satisfied by `AccountService`
 * (server/src/services/accountService.ts); mockable in tests. Injected via
 * `setAccountService` post-construction because AccountService is built after
 * SyncEngine (web/server.ts).
 */
export interface AccountValidator {
  getRaw(accountUuid: string): StoredAccount | null;
  /** The node's default ("active") account (#3839: resume binds it). Optional
   *  so test doubles that only validate need not implement it. */
  getActiveAccount?(): { accountUuid: string } | null;
  /** #5354 (R3): any record, native included (`getRaw` rejects the native shape).
   *  Optional; a double without it falls back to `getRaw`. */
  getRawAny?(accountUuid: string): AnyStoredAccount | null;
  /** #5354 (R3, R17): a native record's folder sign-in has ended; null when the
   *  uuid is unknown or not native. Optional for doubles. */
  nativeSignInEnded?(accountUuid: string): boolean | null;
  /** #5354 R-1: one folder read's verdict (live, ended, unreadable); null when the uuid is
   *  unknown or not native. Optional for doubles; without it the gates read `nativeSignInEnded`. */
  nativeSignInVerdict?(accountUuid: string): NativeSignInVerdict | null;
}

/**
 * Issue #1509 (G1) — downgrade-detection predicate. Server mirror of
 * `isModelDowngraded()` in `web/src/lib/sessionHelpers.ts` — keep the two in sync.
 *
 * The reliable signal is a TWO-SOURCE mismatch: Hapimatic's own recorded
 * entitlement (`claudeAccount.subscriptionType === "max"`) vs. the model Claude
 * actually resolved. We trust Hapimatic's record — NOT Claude's own
 * subscriptionType, which the #1446 OAuth-token-injection path hardcodes to null,
 * causing Max sessions to silently fall back to Sonnet/200k (the root cause; see
 * #1506). A deliberate Sonnet selection (`modelMode === "sonnet"`) is NOT a
 * downgrade — the issue targets *silent* downgrades.
 */
export function isSessionModelDowngraded(session: {
  modelMode?: ModelMode;
  resolvedModel?: string;
  rawModel?: string;
  contextWindowTokens?: number;
  metadata?: { claudeAccount?: { subscriptionType?: string } } | null;
}): boolean {
  // #6095: "ultra" (the renamed Max 20x plan) carries the same entitlement.
  if (
    !isMaxClassSubscription(session.metadata?.claudeAccount?.subscriptionType)
  )
    return false;
  if (session.modelMode === "sonnet") return false;
  // Explicit Fable selection is likewise intentional (issue #1633) — mirror of
  // web/src/lib/sessionHelpers.ts `isModelDowngraded`. Keep the two in sync.
  if (session.modelMode === "fable") return false;
  // #6113: so is Haiku from the menu; Haiku 4.5 has 200,000 by itself.
  if (session.modelMode === "haiku") return false;
  const resolved = session.resolvedModel?.toLowerCase() ?? "";
  // #2882 iter AD — a PINNED model (rawModel) is a deliberate choice; evaluate it
  // only once the running model has SETTLED onto the pin (mirror of the web
  // predicate). Prevents a first-turn false-positive while a pre-turn model switch
  // is still in flight. Keep in sync with web/src/lib/sessionHelpers.ts.
  const raw = session.rawModel?.toLowerCase() ?? "";
  if (raw) {
    if (
      raw.includes("sonnet") ||
      raw.includes("fable") ||
      raw.includes("haiku")
    ) {
      return false;
    }
    const settled =
      resolved !== "" && (resolved.startsWith(raw) || raw.startsWith(resolved));
    if (!settled) return false;
    // #6113: a chosen model whose own window is 200,000 (Opus 4.6, 4.5) runs as asked.
    if (runsAtSmallWindow(session.rawModel)) return false;
  }
  const isSonnetFamily = resolved.includes("sonnet");
  const ctx = session.contextWindowTokens;
  const isBelowEntitlementWindow = ctx != null && ctx <= 200_000;
  return isSonnetFamily || isBelowEntitlementWindow;
}

/** What the look for a smaller model saw (#1509, #7998). */
type SeenModel = Pick<
  Session,
  "metadata" | "resolvedModel" | "contextWindowTokens" | "modelMode"
>;

/** #7998: what one session would write, kept while the database is held. */
type KeptWrites = {
  smallerModel?: SeenModel;
  lostApprovals: Array<Parameters<MessageService["persistGateNotice"]>[1]>;
  /**
   * Background agents whose use is to be recorded: one entry each, the last,
   * with the turn it ended in, because the session can begin a new
   * conversation in the wait, whose folder does not hold the agent's file.
   */
  agents: Map<string, { agent: BackgroundAgentEntry; turn: TurnRow | null }>;
  /** A queued message could not be taken out at the end of a turn. */
  queue?: true;
};

function keptInWords(kept: KeptWrites): string {
  const words: string[] = [];
  if (kept.smallerModel) {
    const model = kept.smallerModel.resolvedModel ?? "unknown";
    words.push(`the notice of a smaller model (${model})`);
  }
  for (const { params } of kept.lostApprovals) {
    const issue = params?.issueNumber;
    const what = issue === undefined ? "" : `#${issue}, `;
    words.push(`the notice of a lost approval (${what}given ${params?.at})`);
  }
  if (kept.agents.size > 0) {
    const ids = [...kept.agents.keys()].join(", ");
    words.push(`the use of the background agents ${ids}`);
  }
  return words.join("; ");
}

/**
 * Issue #1509 (G2) — halt-and-report notice injected ONCE into a downgraded
 * session on its first detected turn. Delivered as a user-role message via
 * MessageService (no system-role injection path exists). Contains no close-keyword
 * issue references.
 */
const MODEL_DOWNGRADE_NOTICE = [
  "⚠️ SYSTEM NOTICE — MODEL DOWNGRADE DETECTED (issue #1509)",
  "",
  "This session is bound to a Max-entitled account but resolved to a",
  "BELOW-ENTITLEMENT model (e.g. Sonnet / 200k instead of Opus / 1M). This is a",
  "known infrastructure bug in the account-token-injection path (#1446 -> #1506),",
  "NOT something you can diagnose or fix from inside this session.",
  "",
  "STOP any in-progress orchestration or high-stakes work NOW. Do NOT theorize",
  "about the cause or attempt infrastructure changes. Instead:",
  "1. Tell the user this session is running a downgraded model and its output may",
  "   be unreliable.",
  "2. Recommend respawning the session (the #1506 fix pins the entitled model at",
  "   spawn).",
  "",
  "Await the user's instruction before continuing.",
].join("\n");

/**
 * Issue #1883 (R12) — minimum interval between G3 escalations for the same
 * (session, reason), persisted in error_logs so it SURVIVES a server restart.
 * The in-memory `downgradeNotified` guard (R5) resets on restart, so a
 * crash-looping server would otherwise re-page on every boot; this cooldown is
 * the pager-spam guard.
 */
const SESSION_FATAL_ESCALATION_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes

/** #7735 (R5): the answer to the daemon's question after a sign-in renewal. */
type TokenRefreshAnswer =
  | { type: "success" }
  | { type: "deferred"; reason: string; wait?: RestartWaitWord }
  | { type: "error"; message: string; code?: string };

/** #7735 (B8): the page's word goes when nobody asked for this long; the daemon asks every 30 s. */
const SIGN_IN_WAIT_STANDS_MS = 2 * 60 * 1000;

/** #2503 (B1): told after a successful non-null link write; see `setLinkedIssueListener`. */
export type LinkedIssueListener = (
  issue: { repo: string; number: number },
  sessionId: string,
  previous: { repo: string; number: number } | null
) => void;

/**
 * The manual drain's answer (Send now). `held`: a pending context reset held
 * it (#6911); `queueHold`: only held messages are left on a protected seat
 * (#7405 fix round 4), with the first one's mark.
 */
export type QueueDrainAnswer = {
  sent: boolean;
  remaining: number;
  held?: true;
  queueHold?: ProtectedSeatQueueHold;
};

export class SyncEngine {
  private readonly store: Store;
  /** Issue #6918 (R5): the project-manager check, positive answers cached. */
  private readonly isProjectManagerSession = createPmRoleHeadCheck({
    getMessagesAfter: (sessionId, afterSeq, limit) =>
      this.store.messages.getMessagesAfter(sessionId, afterSeq, limit),
  });
  private readonly eventPublisher: EventPublisher;
  private readonly sessionCache: SessionCache;
  /** Whether a session's home folder is the one on this disk (issue #8045). */
  private readonly thisMachine = { home: homedir(), host: hostname() };
  /** #7629: the questions of the five-minute check. */
  private readonly inactiveCheck = new InactiveCheck({
    getSession: sessionId => this.sessionCache.getSession(sessionId),
    getSessionTag: sessionId => this.sessionCache.getSessionTag(sessionId),
    readSessionWindow: sessionId => this.readSessionWindow(sessionId),
    getErrorLogger: () => this.errorLogger,
  });
  private readonly machineCache: MachineCache;
  private readonly messageService: MessageService;
  /** #6447: the one writer of pins, so that every change publishes. */
  readonly pins: PinService;
  /**
   * #6448: reads `hapi_pin` fences in assistant messages into pins. #6455/#6456
   * call its `ingestText` with a turn's assembled text.
   */
  readonly pinFences: PinFenceIngest;
  /** #6455: mirrors each prompt a session is blocked on as a `prompt:` pin. */
  readonly pinPrompts: PinPromptMirror;
  /**
   * #6456: closes a pin settled elsewhere: a copy whose original closed, and a
   * Detected pin whose linked pins are all settled. Its loop starts in index.ts.
   */
  readonly pinFollow: PinFollow;
  /** #6455: the Stop-hook turn check and Detected pins; Sub-Issue J (#6456) will reuse `detect`. */
  readonly pinTurns: PinTurnCheck;
  /** #3563: in-memory USER-APPROVAL mint records for orphaned-grant detection. */
  private readonly orphanGrantStore = new OrphanGrantStore();
  /** #6559: the context-reset service's hooks; null until wired at boot. */
  private contextResetHooks: ContextResetEngineHooks | null = null;
  private readonly rpcGateway: RpcGateway;
  private inactivityTimer: NodeJS.Timeout | null = null;
  private midnightResetTimer: NodeJS.Timeout | null = null;
  // #1968: periodic orphan-file-claim reaper (60s). See reapOrphanedFileClaims().
  private fileClaimReaperTimer: NodeJS.Timeout | null = null;
  /** #7997: ends a hub that can keep nothing any more. */
  private readonly databaseLook = new DatabaseLook(() =>
    askDatabase(this.store.getRawDb())
  );
  // #6586: the daily billable check, a setTimeout chain (armed unless off).
  private billableReconcileTimer: NodeJS.Timeout | null = null;
  private billableReconcileStopped = false;
  /** #7611: the reported MCP server lists, one set for each namespace. */
  private readonly mcpStatusBoard = new McpStatusBoard();
  /**
   * Issue #2080: timelog + midnight-reset delegate. Owns the tzCache, the
   * per-session timelog baselines, and the reset/flush logic. SyncEngine keeps
   * the three interval handles (see the constructor) and delegates their
   * callbacks here.
   */
  private readonly timelogReset: TimelogResetService;
  private readonly mcpConfigStore: McpConfigStore;
  private readonly sessionRespawn: SessionRespawn;
  private readonly cutTurnLine: CutTurnLine;
  /** #4569: when he last pressed Stop; `running` by the clock the hub runs on (#8191). */
  readonly stoppedAt = new Map<string, { wall: number; running: number }>();
  /** #7735 (R5): when the page's word goes by itself, for each session. */
  private readonly signInWaitTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly accountRestart: AccountRestart;
  private readonly sessionDeletion: SessionDeletion;
  private readonly sessionLifecycleOps: SessionLifecycleOps;
  private readonly sessionRelaunch: SessionRelaunch;
  private readonly mcpBatchCoordinator: McpBatchCoordinator;
  private readonly mcpCatalog: McpCatalogService;

  /**
   * Issue #1456 (Sub-Issue J): target-account validator for switchAccount().
   * Injected post-construction via setAccountService() — AccountService is
   * built after SyncEngine in web/server.ts. Null until wired; switchAccount
   * fail-closes when absent.
   */
  private accountService: AccountValidator | null = null;

  /**
   * Issue #6542: resolves a key reference that names another node for the
   * payment-method switch. Injected post-construction via
   * setApiKeyRefResolver() — the shared-key service is built in buildWebApp.ts,
   * after SyncEngine. Null until wired; the switch then refuses such a ref.
   */
  private apiKeyRefResolver: ApiKeyRefResolver | null = null;

  /**
   * Issue #2453 (Task 7): loop-cron ↔ session lifecycle coupler. Injected
   * post-construction via setLoopCronCoupler() — the SystemJobsService it wraps
   * is built in web/server.ts, after SyncEngine. Null → no loop-cron coupling
   * (the hooks below no-op).
   */
  private loopCronCoupler: LoopCronLifecycleCoupler | null = null;

  /**
   * Issue #3478: pre-kill marks set by respawn archives, so the dying CLI's own
   * unflagged `session-end` is treated as part of the respawn in
   * `handleSessionEnd` (consumed once, 60 s TTL — see respawnMarks.ts).
   */
  private readonly respawnMarks = new RespawnMarks();
  /** #3726: ended sessions whose file claims stand yet, with the time of the end. */
  private readonly claimsOwed = new Map<string, number>();
  /**
   * #7998: what a held database keeps from being written behind a session's
   * sign of life or its end. The look that found it is done; only what it has
   * to write waits (`keepFor`), and is written once (`settleKept`).
   */
  private readonly kept = new Map<string, KeptWrites>();

  /**
   * Issue #1664 (epic #1662, Sub B): turn-lifecycle orchestrator, used here for
   * the orphan sweep (R5). Injected post-construction via setTurnLifecycle() —
   * TurnLifecycle is built after SyncEngine in index.ts (it needs the resolved
   * federation nodeId + Sub A's fail-open write service). Null until wired; the
   * sweep no-ops when absent (Fallback Preservation Rule).
   */
  private turnLifecycle: TurnLifecycle | null = null;

  // Issue #2080: per-session timelog baselines moved to TimelogResetService.

  /**
   * Issue #1509 (G1/G2): per-session de-dupe so the model-downgrade error_logs
   * entry AND the halt-and-report notice each fire exactly ONCE per session.
   * In-memory (resets on server restart — a still-downgraded session re-surfaces
   * once after a restart, which is acceptable). The ErrorLogger per-category
   * rate-limit (#1141) is a backstop.
   */
  private readonly downgradeNotified = new Set<string>();
  /** #6550: harness-signal config (the server's env, set from index.ts). */
  private harnessSignalConfig: HarnessSignalConfig =
    DEFAULT_HARNESS_SIGNAL_CONFIG;
  private readonly compactionStormTracker = new CompactionStormTracker(
    () => this.harnessSignalConfig
  );
  /** #6550: per session, the model dedupe keys already noticed (R3). */
  private readonly harnessModelNotified = new Map<string, Set<string>>();
  /** #6550: per session, the distinct model keys seen, for the R12 cap. */
  private readonly harnessModelKeys = new Map<string, Set<string>>();

  /**
   * Issue #1883 (G3) — the out-of-band escalation surface. Injected via
   * `setNotifier` post-construction (no construction-order dependency, keeps the
   * constructor + all call sites untouched). Null → G3 no-ops silently and the
   * session-fatal path degrades to G1 (error_logs) + G2 (in-session notice)
   * (Fallback Preservation Rule).
   */
  private notifier: Notifier | null = null;

  /**
   * Issue #4914 — the user-notification service (`notify()`, epic #4912), and
   * this node's identity for the `account-unrefreshable` "Log in" action.
   * Injected via `setNotificationService` from `index.ts` (the `setNotifier`
   * convention). Unset ⇒ `notifyUser` no-ops; the legacy SyncEvents still fire.
   */
  private notificationService: Pick<NotificationService, "notify"> | null =
    null;
  private getLocalNodeIdentity:
    | (() => {
        nodeId: string;
        nodeLabel: string;
      })
    | null = null;

  /**
   * Issue #3611 — the server-side `autoSelectOptimalAccount` preference reader,
   * injected via `setAutoSelectOptimalAccountReader` post-construction from
   * `index.ts` (no construction-order dependency; keeps the constructor + every
   * `new SyncEngine` call site untouched — the #3618 precedent). `spawnSession`
   * stamps the resolved boolean onto `opts` so every spawn caller inherits the
   * pick. Null / a throwing reader ⇒ the daemon runs NO optimal-pick (fail-closed).
   */
  private readAutoSelectOptimalAccount: (() => Promise<boolean>) | null = null;

  /**
   * Issue #6218 — the node's default spawn permission mode reader, injected via
   * `setDefaultSpawnPermissionModeReader` from `index.ts` (the #3611 pattern).
   * `spawnSession` uses it to resolve a request that names no posture. Null or a
   * throwing reader ⇒ the shared non-YOLO default applies.
   */
  private readDefaultSpawnPermissionMode:
    | (() => Promise<PermissionMode>)
    | null = null;

  /**
   * Issue #6028 — resolves the effort levels a spawn's pinned model supports,
   * from the node's model catalog. Injected from `buildWebApp.ts` (which owns the
   * catalog) via `setModelEffortLevelsResolver`. Null / a throw / `undefined` ⇒
   * `spawnSession` stamps nothing and the daemon uses its static-catalog lookup.
   */
  private resolveModelEffortLevels: ModelEffortLevelsResolver | null = null;

  /**
   * Issue #6546: whether the Claude Code on this node recognizes a model id.
   * Injected from `buildWebApp.ts` via `setHarnessModelGate`. Null: nothing is
   * known. Nothing here refuses a start or a switch yet (pull request 2 of #6546).
   */
  private harnessModelGate: HarnessModelGate | null = null;

  /**
   * Issue #1883 (Phase 2, R9) — per-session auto-abort dedupe. Marked BEFORE the
   * abort RPC so a throw cannot re-abort. Pruned on delete alongside
   * `downgradeNotified` (facade delegators).
   */
  private readonly abortedSessions = new Set<string>();

  /**
   * Issue #1883 (Phase 2, R7) — the settings.json auto-abort flag (DEFAULT OFF).
   * Set via `setSessionFatalConfig`. Auto-abort ALSO requires the env switch
   * `HAPI_SESSION_FATAL_ABORT_ENABLED=1` — a dual gate whose fail-safe is "no
   * abort".
   */
  private sessionFatalAutoAbortEnabled = false;

  /**
   * Issue #5254 R3: sessions whose `roleOverrides` profile this process has
   * already written into `metadata.ceilingOverride` — one write attempt per
   * session per process. The breach de-dupe itself is NOT in memory any more:
   * the #1905 `ceilingBreached` Set emptied on restart and re-fired the stop
   * on a session the operator had already sanctioned (2026-10-15), so breaches
   * now live in the persisted `ceiling_breaches` ledger (R4).
   */
  private readonly roleOverrideSeeded = new Set<string>();

  /**
   * Issue #1905: the effective ceiling-guard config, cached in memory because the
   * turn-finalize check is SYNCHRONOUS while the config loader is async (1905-3).
   * Seeded to the generous defaults; set at startup and refreshed on every
   * `PUT /preferences/ceiling-guard` via {@link setCeilingGuardConfig}. Read with
   * zero disk I/O on the hot path.
   */
  private ceilingGuardConfig: CeilingGuardConfig = getCeilingGuardDefaults();

  /**
   * Issue #1905: the G2 in-app surfacing dep for a ceiling breach — a web push to
   * the session's namespace (the StallWatchdog precedent). Injected
   * post-construction via {@link setCeilingGuardDeps} to keep the ctor signature
   * stable. The G3 out-of-band operator page routes through the shared #1883
   * `Notifier` ({@link setNotifier}), not a second notify-pm surface.
   */
  private ceilingGuardPushService: Pick<PushService, "sendToNamespace"> | null =
    null;

  // #1963: register-only job-registry wiring (no watchdog — ratified scope).
  private readonly jobRegistry: JobRegistry | null;
  private readonly jobNode: string;
  /**
   * #6586: the billable mode this boot runs in (`off` when the caller ran no
   * start-up step, or the step failed), and the queue and tracker the session
   * cache drives. Built in every mode; in `off` the tracker is inert. The feed
   * page, the daily check and the read API all read this one effective mode.
   */
  private readonly billableEffectiveMode: BillableMode;
  /** Issue #6647: the runner identity registry (null: no identity step). */
  private readonly runnerIdentity: RunnerIdentity | null;
  /**
   * #7405 Task 15: asks this node's daemon whether a protected seat's
   * token-refresh restart is its own sign-in renewal. A test replaces it.
   */
  private daemonTokenRefreshPending: (
    sessionId: string,
    accountUuid: string
  ) => Promise<DaemonRenewalAnswer> = isDaemonTokenRefreshPending;
  private readonly billableWrites: IntervalWriteService;
  private readonly billableTracker: BillableIntervalTracker;

  /**
   * #1969 (File Conflict Monitor Sub D): monotonic version stamped onto every
   * `file-claim-delta` snapshot this node publishes. Peers merge per-node LWW on
   * it (accept iff strictly newer). Bumped via `Math.max(Date.now(), v + 1)` —
   * wall-clock-max is LOAD-BEARING (H1): a plain 0-based counter resets on
   * restart, and because static federation nodes are never evicted, peers'
   * monotonic guard would then reject ALL of this node's post-restart snapshots
   * on BOTH sync channels indefinitely. Wall-clock-max stays strictly increasing
   * within a boot AND across restarts, so a restarted node's snapshots are always
   * accepted. Starts at 0; the first `buildFileClaimSnapshot()` lifts it to
   * `Date.now()`.
   */
  private fileClaimVersion = 0;

  constructor(
    store: Store,
    io: Server,
    rpcRegistry: RpcRegistry,
    sseManager: SSEManager,
    private readonly errorLogger?: ErrorLogger | null,
    jobOpts?: {
      node?: string;
      jobRegistry?: JobRegistry | null;
      /** #6586: absent means `off` (no start-up step ran for this engine). */
      billableMode?: BillableMode;
      /** #6647: the one runner identity registry; absent means no identity step. */
      runnerIdentity?: RunnerIdentity | null;
    }
  ) {
    this.store = store;
    this.jobRegistry = jobOpts?.jobRegistry ?? null;
    this.jobNode = jobOpts?.node ?? "standalone";
    this.billableEffectiveMode = jobOpts?.billableMode ?? "off";
    this.runnerIdentity = jobOpts?.runnerIdentity ?? null;
    // The landing closure reads `this.sessionCache` when it runs, on a later
    // setTimeout tick of the write service, after the cache below is built.
    this.billableWrites = new IntervalWriteService(
      store.billableIntervals,
      errorLogger ?? null,
      {
        onCloseLanded: report =>
          this.sessionCache.applyBillableCloseLanded(report),
      }
    );
    this.billableTracker = new BillableIntervalTracker(
      this.billableWrites,
      this.jobNode,
      this.billableEffectiveMode,
      errorLogger,
      {
        // #4684: terminal launchers alone; Codex says `errored` as well.
        turnFailed: ({ id, metadata }) =>
          ["tmux", "pty"].includes(metadata?.launcherKind ?? "") &&
          this.turnLifecycle?.failedTurns.has(id) === true,
      }
    );
    this.eventPublisher = new EventPublisher(sseManager, event =>
      this.resolveNamespace(event)
    );
    this.pins = new PinService(
      store.pins,
      this.eventPublisher,
      sessionId => store.messages.getMaxSeq(sessionId),
      store.pinUnsentMarks
    );
    // The registry's own record first: it knows an attach whose row waits.
    const attachedAt = ({ id, namespace }: Session): number =>
      (
        this.runnerIdentity?.recordOf(id, namespace) ??
        store.sessions.getRunnerRecord(id, namespace)
      )?.attachedAt ?? 0;
    this.sessionCache = new SessionCache(store, this.eventPublisher, {
      attachedAt,
      // Escalate to process cleanup when a session has been inactive
      // for >5 minutes. Archives the session, which triggers killSession
      // RPC and process tree cleanup. (Issue #849)
      onForceKill: (sessionId: string) => {
        // #7629: no doubt ends a session. A session can read as inactive while
        // it works (a loaded node, a long silent turn, a lost connection), and
        // an archive here would end its turn. So its own machine is asked first
        // (`inactiveCheck`, #7582's question), and the archive goes ahead only
        // when that machine PROVED the end, or when the hub itself had given the
        // session up: cut off by its identity (#6647), or archived (#6121).
        // Any other answer, and none, ends nothing and is asked again. The way
        // back (Fallback Preservation Rule) is a Reconnect, not an end here.
        //
        // #6264: snapshot `activeAt` BEFORE the first await. The question can
        // take up to the 30 s RPC timeout (a daemon reconnecting after a server
        // stall), and a respawn under the same id may come up meanwhile.
        const armedActiveAt =
          this.sessionCache.getSession(sessionId)?.activeAt ?? null;
        // #7405 R6: a protected seat archives only when its machine says
        // "ended", by the pass `dead-process`. A hub-archived seat whose wrapper
        // is still connected gets #6121's kill re-send and returns before this
        // check. A seat in doubt, a cut-off one, or a hub-archived one with no
        // socket is skipped, logged once per inactive episode.
        const seat = this.sessionCache.getSession(sessionId);
        const guardedSeat = seatIsGuarded(seat);
        void (async () => {
          const answer = await this.inactiveCheck.ask(sessionId);
          if (answer === null) return;
          const read = answer.askable ? answer.read : null;
          const ended = read?.state === "ended";
          let runs = read?.state === "running";
          let cutOff = false;
          let hubHeld = false;
          try {
            const connected = this.rpcGateway.hasConnectedCli(sessionId);
            // #7629: found by its process alone and without a connection it is
            // not marked active: it would flicker every five minutes.
            if (read?.by === "process" && !connected) runs = false;
            // The two marks count on every answer, so that a session the hub
            // gave up is closed also when its machine is unsure. But not while a
            // start of it is under way: they speak of the process before it.
            if (read?.state !== "starting") {
              // #6647 (Task 12a, R15): a wrapper the identity layer cut off is
              // alive with no socket and never comes back; it falls through to
              // the re-check and the terminal archive below, and Reconnect then
              // respawns it.
              cutOff = !connected && this.wasCutOffByIdentity(sessionId);
              // #6121 (R4): the hub archived this session (its stored metadata
              // carries the hub's archive mark), so its live wrapper is one the
              // archive meant to stop: never re-mark it active. Connected, ask
              // for a kill re-send and return. Socketless, skip only the
              // re-mark: the re-check and the archive below run as before.
              const fresh = this.sessionCache.getSession(sessionId);
              hubHeld = !cutOff && isHubArchiveHeld(fresh?.metadata);
              if (hubHeld && connected) {
                this.errorLogger?.warn(
                  `Force-kill watchdog: session ${sessionId} is alive but archived by the hub; not re-marking it active, re-sending the kill (issue #6121)`,
                  { category: "sync", sessionId }
                );
                this.sessionLifecycleOps?.resendHeldArchiveKill(sessionId);
                return;
              }
            }
          } catch (error) {
            // Reads as no connection and no mark, so it ends nothing by itself.
            if (read?.by === "process") runs = false;
            this.errorLogger?.warn(
              `Force-kill watchdog: reading the hub archive mark of ${sessionId} threw (${error instanceof Error ? error.message : String(error)}); treating it as unmarked (issue #6121)`,
              { category: "sync", sessionId }
            );
          }
          const gaveUp = cutOff || hubHeld;
          if (gaveUp && read?.state === "running") {
            this.errorLogger?.warn(
              cutOff
                ? `Force-kill watchdog: session ${sessionId} is alive but was cut off by runner identity and has no socket — not re-marking it active (issue #6647)`
                : `Force-kill watchdog: session ${sessionId} is alive but archived by the hub; not re-marking it active (issue #6121)`,
              { category: "sync", sessionId }
            );
          }
          if (runs && !gaveUp) {
            this.errorLogger?.warn(
              `Force-kill watchdog: session ${sessionId} flagged inactive >5min but the daemon reports it ALIVE — skipping archive, refreshing activeAt (issue #1661)`,
              { category: "sync", sessionId }
            );
            this.sessionCache.reactivate(sessionId);
            // #3478: like the reconnect re-attach path, a session found
            // alive gets back any loops the coupler paused for it
            // (ledger-driven; a no-op when none were). reactivate() is not
            // a heartbeat, so the rising-edge resume never sees it.
            void this.loopCronCoupler?.onReconnect(sessionId);
            return;
          }
          // #6264: re-check at fire time. Re-read the session (`seat` above can
          // be a stale object — refreshSession replaces map entries). At
          // fire time it was inactive by construction, so `active` now, a newer
          // `activeAt`, or a connected CLI all mean it came back — skip the kill.
          // If the re-check throws, a proven end is archived all the same.
          const cameBack = (): { reactivated: boolean; connected: boolean } => {
            try {
              const fresh = this.sessionCache.getSession(sessionId);
              const reactivated =
                fresh !== undefined &&
                (fresh.active === true ||
                  (armedActiveAt !== null && fresh.activeAt > armedActiveAt));
              const connected = this.rpcGateway.hasConnectedCli(sessionId);
              return { reactivated, connected };
            } catch (error) {
              this.errorLogger?.warn(
                `Force-kill watchdog: re-check for ${sessionId} threw (${error instanceof Error ? error.message : String(error)}) (issue #6264)`,
                { category: "sync", sessionId }
              );
              return { reactivated: false, connected: false };
            }
          };
          const { reactivated, connected } = cameBack();
          if (reactivated || connected) {
            this.errorLogger?.warn(
              `Force-kill watchdog: session ${sessionId} came back while its machine was asked — skipping archive (issue #6264)`,
              {
                category: "sync",
                sessionId,
                context: { reactivated, connected },
              }
            );
            return;
          }
          const inDoubt = !ended && !gaveUp;
          if (inDoubt) this.inactiveCheck.hold(sessionId, answer);
          if (guardedSeat && seat && !ended) {
            logProtectedSeat(
              this.errorLogger,
              seat,
              "force-kill",
              "warn",
              undefined,
              armedActiveAt ?? 0
            );
            return;
          }
          if (inDoubt) return;
          // #1603: watchdog force-kill is a TERMINAL archive (no respawn
          // follows) — reap the launcher's hapimatic-remote window so window B's
          // claude does not orphan when the session is never deleted. #7629: read
          // once more right before the kill, or it would hit the process of a
          // Reconnect that was pressed meanwhile.
          void this.archiveSession(sessionId, {
            reapRemoteWindow: true,
            stillHolds: () => {
              const now = cameBack();
              const back = now.reactivated || now.connected;
              return !back && this.inactiveCheck.stillHolds(sessionId);
            },
            ...(guardedSeat ? { [ARCHIVE_PASS]: "dead-process" as const } : {}),
          }).catch(err =>
            this.errorLogger?.warn(
              `Force-kill watchdog: archiveSession failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
              { category: "sync", sessionId }
            )
          );
        })().catch(error =>
          // #6264: Bun ends the hub on an unhandled rejection.
          this.errorLogger?.warn(
            `Force-kill watchdog: the check of ${sessionId} failed, nothing was ended: ${error instanceof Error ? error.message : String(error)}`,
            { category: "sync", sessionId }
          )
        );
      },
      // #6121 (R3): a heartbeat the cache held because the hub archived the
      // session; re-send the kill (rate-limited). The lifecycle ops object is
      // built later in this constructor, hence the optional call.
      onHeldArchivedHeartbeat: sid =>
        this.sessionLifecycleOps?.resendHeldArchiveKill(sid),
      // #6264: the 5 s inactivity tick was itself blocked (a server stall), so
      // the stall time was taken out of the force-kill clocks.
      onStallReset: (gapMs, inactiveSessions) => {
        this.errorLogger?.warn(
          `Inactivity watchdog: ${gapMs} ms since the previous tick — the server was blocked; took the stall out of ${inactiveSessions} force-kill clock(s) (issue #6264)`,
          { category: "sync", context: { gapMs, inactiveSessions } }
        );
      },
      billableTracker: this.billableTracker,
      billableWrites: this.billableWrites,
      errorLogger: errorLogger ?? null,
    });
    this.machineCache = new MachineCache(store, this.eventPublisher);
    this.messageService = new MessageService(store, io, this.eventPublisher, {
      // #3124: resolve a session's metadata for the message-hook stage
      // (`flavor` → harness manifest; `hookCoverage` → R5 dedup records).
      getSessionMetadata: sid =>
        this.sessionCache.getSession(sid)?.metadata ?? undefined,
      log: (message, context) => this.errorLogger?.info(message, context),
      // #4914: a gate denial also raises a prompt-blocked notification.
      notifyUser: input => this.notifyUser(input),
    });
    // #6448: the fence path writes through `pins` like the routes, so it reads
    // the Pins gate itself, once, as the NodeRegistry does.
    this.pinFences = new PinFenceIngest({
      pins: this.pins,
      notify: (sid, text) =>
        this.messageService.persistPinFenceNotice(sid, text),
      pinsEnabled: resolvePinsEnabled(),
      errorLogger: this.errorLogger,
    });
    // #6455: two more writers that bypass the routes. The mirror reads the gate
    // once, like the fence reader; the turn check is reached only through the
    // gated CLI route. The mirror's listener does no database work (it queues),
    // and its own guard keeps a fault away from every other listener.
    this.pinPrompts = new PinPromptMirror({
      pins: this.pins,
      getSession: sid => this.sessionCache.getSession(sid),
      listSessions: () => this.sessionCache.getSessions(),
      findMessageId: (sid, needle) =>
        store.messages.findRecentMessageIdContaining(sid, needle),
      pinsEnabled: resolvePinsEnabled(),
      errorLogger: this.errorLogger,
    });
    this.pinTurns = new PinTurnCheck({
      pins: this.pins,
      getRecentMessages: (sid, options) =>
        store.messages.getRecentMessagesBounded(sid, options),
      // #6527 (ruling Q3-A): another session's open pin, named by ID, covers an
      // ask when that session is in the caller's namespace on this node.
      resolveOpenPinNamespace: openPinInNamespace({
        getByPinId: pinId => this.pins.getByPinId(pinId),
        getSessionByNamespace: (sid, namespace) =>
          this.getSessionByNamespace(sid, namespace),
      }),
      // #6738 (R12): a PM-managed peer's turns are never nudged or pinned. The
      // parent is read from this node's cache, then the registry's (late-bound).
      // #7225: the operator-facing mark rides the cached session; the turn's
      // opener is read with a bounded walk only for a managed session.
      isManagedPeer: managedPeerCheck({
        getSession: sid => this.sessionCache.getSession(sid),
        getParent: pid => this.pinParentState(pid),
        getTurnOpener: (sid, options) =>
          store.messages.getTurnOpener(sid, options),
      }),
      // #6739: a Detected pin's body cut or refused build is logged here.
      errorLogger: this.errorLogger,
    });
    this.eventPublisher.subscribe(event => {
      try {
        this.pinPrompts.onEvent(event);
      } catch (error) {
        this.errorLogger?.debug("pin prompt mirror: listener failed", {
          category: "pin-prompt",
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
          persist: false,
        });
      }
    });
    // #6456: a third writer that bypasses the routes, so it reads the Pins gate
    // once, like the mirror. It listens to `pin-changed`, which every close
    // publishes after its commit (the Submit and the automatic pick included);
    // its listener only queues, and its own guard keeps a fault away from the
    // other listeners.
    this.pinFollow = new PinFollow({
      pins: this.pins,
      getSessionNamespace: sid =>
        this.sessionCache.getSession(sid)?.namespace ?? null,
      isFolderMissing: sid =>
        this.sessionCache.getSession(sid)?.workingFolderMissing != null,
      pinsEnabled: resolvePinsEnabled(),
      errorLogger: this.errorLogger,
    });
    this.eventPublisher.subscribe(event => {
      try {
        this.pinFollow.onEvent(event);
      } catch (error) {
        this.errorLogger?.debug("pin follow: listener failed", {
          category: "pin-follow",
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
          persist: false,
        });
      }
    });
    // #3331 (Task 9): register the USER-APPROVAL token-verify gate on the
    // #3124 message-hook stage. This is the FIRST production registration of a
    // message hook — nothing registered before. The gate resolves each session's
    // repo path via the SAME getSessionMetadata closure the MessageService uses.
    // Registration is idempotent by hook id; it takes effect only when
    // HAPI_MESSAGE_HOOKS is enabled on the instance (default OFF), so with the
    // flag off delivery is byte-identical to pre-#3331.
    registerApprovalTokenGate({
      getSessionMetadata: sid =>
        this.sessionCache.getSession(sid)?.metadata ?? undefined,
      // #6715 (R8): the gated session's record, for its tag (self-send check).
      getSession: sid => this.sessionCache.getSession(sid),
      config: loadApprovalTokensConfig(),
      hygieneTtlDays: loadApprovalHygieneConfig().hygieneTtlDays,
      log: (message, context) => this.errorLogger?.info(message, context),
      // #3563 (R1): record each fresh mint keyed on the gated session id so a later
      // terminal signal can detect an orphaned grant and post a proactive notice.
      recordMint: (sid, rec) => this.orphanGrantStore.record(sid, rec),
    });
    this.rpcGateway = new RpcGateway(io, rpcRegistry, errorLogger);
    // Issue #2080: MCP config disk-store delegate (~/.claude.json disabled
    // servers). Referenced lazily by the batch-coordinator closures below.
    this.mcpConfigStore = new McpConfigStore({
      sessionCache: this.sessionCache,
      getMcpStatus: (projectDir, namespace) =>
        this.mcpStatusBoard.get(projectDir, namespace, true),
    });
    // Issue #6171: the MCP picker's list and the names a session's deny list uses.
    this.mcpCatalog = new McpCatalogService({
      getMcpStatus: projectDir => this.getMcpStatus(projectDir),
      defaults: store.mcpProjectDefaults,
      stats: store.mcpServerStats,
    });
    this.mcpBatchCoordinator = new McpBatchCoordinator({
      getCurrentState: sessionId =>
        this.mcpConfigStore.computeCurrentMcpStateForSession(sessionId),
      toggle: async (sid, name, enabled) => {
        // Primary path: RPC to the session's daemon-side launcher, which
        // updates both the SDK in-memory MCP state and ~/.claude.json.
        //
        // Note: rpcGateway.mcpToggle THROWS (rather than returning a shaped
        // response) when the RPC handler isn't registered or the socket
        // disconnects — see rpcCall in rpcGateway.ts. We catch and inspect
        // the error message so the fallback below can fire on those exact
        // shapes; other errors are mapped to `transport_failed` to keep
        // the McpToggleResponse contract.
        let result: McpToggleResponse;
        try {
          result = await this.rpcGateway.mcpToggle(sid, name, enabled);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          result = {
            ok: false,
            error: message,
            code: "transport_failed",
          };
        }
        if (result.ok) return result;
        // Fallback: when the RPC handler isn't registered or its socket
        // disconnected (daemon offline, session restored without an
        // attached launcher), write the durable layer (~/.claude.json)
        // directly from the server. Claude re-reads this on every spawn
        // so the toggle takes effect on the next user message — same end
        // state as the launcher's no-active-query branch in
        // applyDisabledServerToggle. Without this fallback, every toggle
        // attempt against a session whose launcher hasn't (re)connected
        // silently fails with `transport_failed` even though the durable
        // write would have succeeded.
        if (
          result.code === "transport_failed" &&
          /RPC (handler not registered|socket disconnected)/i.test(result.error)
        ) {
          const session = this.sessionCache.getSession(sid);
          const projectDir = session?.metadata?.path;
          if (projectDir) {
            const fallback = this.mcpConfigStore.writeDisabledServersToConfig(
              projectDir,
              name,
              enabled
            );
            if (fallback.ok) {
              return { ok: true, method: "config" };
            }
            return fallback;
          }
        }
        return result;
      },
      publish: snapshot => {
        this.eventPublisher.emit({
          type: "mcp-batch-progress" as const,
          sessionId: snapshot.sessionId,
          data: snapshot,
        });
      },
    });
    // Issue #2080: timelog + midnight-reset delegate. Constructed after the
    // store/session/event collaborators it needs; SyncEngine still owns the
    // three interval handles below and delegates their callbacks here.
    this.timelogReset = new TimelogResetService({
      store,
      sessionCache: this.sessionCache,
      eventPublisher: this.eventPublisher,
      errorLogger,
    });
    // Issue #2080: session-respawn delegate (reconnect + branch). spawnSession
    // stays the facade choke point (routed via callback so the #1698 gate and
    // any test spy on rpcGateway.spawnSession still apply); turnLifecycle is
    // read lazily since it is injected post-construction.
    this.sessionRespawn = new SessionRespawn({
      sessionCache: this.sessionCache,
      rpcGateway: this.rpcGateway,
      eventPublisher: this.eventPublisher,
      errorLogger,
      getTurnLifecycle: () => this.turnLifecycle,
      spawnSession: opts => this.spawnSession(opts),
      // #2453 (Task 7): auto-resume this session's ledgered loops on reconnect.
      getLoopCronCoupler: () => this.loopCronCoupler,
      // #4914: waiting-for-slot / account-unrefreshable notifications.
      notifyUser: input => this.notifyUser(input),
      // #6647 (Task 12a, R15): Reconnect respawns a cut-off live wrapper.
      wasCutOffByIdentity: sessionId => this.wasCutOffByIdentity(sessionId),
      // #6656: a Reconnect whose session was deleted while it started.
      discardSession: async (sid, hasWindow, stillUnwanted) => {
        if (this.getSession(sid)?.active) {
          // Without a window nothing but the stop ends the program. It says
          // "alive" some seconds before it can take one: until then nothing is
          // touched, because an archive can hold the row down for good.
          if (!hasWindow && !this.rpcGateway.canTakeStop(sid)) return false;
          const { stop } = await this.archiveSession(sid, {
            reapRemoteWindow: true,
          });
          if (!hasWindow && stop === "failed") {
            throw new Error(`its program did not take the stop (${stop})`);
          }
          // Its line was gone.
          if (!hasWindow && stop !== "acked") return false;
        }
        // He may have pressed Reconnect on it meanwhile: his latest order wins.
        if (!stillUnwanted()) return true;
        await this.deleteSession(sid, { detachCleanup: true });
        return true;
      },
    });
    // Issue #2080: account-keyed restart delegate (switchAccount +
    // tokenRefreshRestart). archiveSession + spawnSession stay facade methods
    // (routed via lazy callbacks so test spies on engine.archiveSession /
    // rpcGateway.spawnSession still apply); accountService is read lazily since
    // it is injected post-construction.
    this.cutTurnLine = new CutTurnLine({
      io,
      store,
      sessionCache: this.sessionCache,
      messageService: this.messageService,
      getTurnLifecycle: () => this.turnLifecycle,
      isContextResetPending: sid => this.isContextResetPending(sid),
      databaseIsFree: () => this.lock() === "free",
      attachedAt,
      errorLogger,
    });
    this.accountRestart = new AccountRestart({
      cutTurnLine: this.cutTurnLine,
      sessionCache: this.sessionCache,
      rpcGateway: this.rpcGateway,
      eventPublisher: this.eventPublisher,
      errorLogger,
      getAccountService: () => this.accountService,
      archiveSession: async (sid, opts) => {
        // #7405 Task 16: a protected seat whose folder is gone is refused here,
        // before its archive (that branch never reaches markRespawning).
        await assertSeatFolderForRestart(
          this.sessionCache.getSession(sid),
          "payment-switch",
          this.errorLogger
        );
        // #7405: the respawn inside an authorized restart passes by name; the
        // options (#6771's stillHolds included) reach the lifecycle op whole.
        return this.archiveSession(sid, { ...opts, [ARCHIVE_PASS]: "respawn" });
      },
      spawnSession: opts => this.spawnSession(opts),
      // Issue #2002: close the mid-turn session's open telemetry turn around the
      // hard kill (killSession emits no turn:finalize). Lazy getter — turnLifecycle
      // is assigned post-construction (mirrors SessionRespawn above).
      getTurnLifecycle: () => this.turnLifecycle,
      // Issue #4823: the payment-method switch checks a key target against this
      // node's vault BEFORE killing the session (redacted record only). Read
      // lazily on each call from the configuration singleton — the same settings
      // file the /api/api-keys routes mount with (buildWebApp.ts). The singleton
      // throws when read before createConfiguration(); that reads as "no such
      // key" (fail closed — the switch is refused, nothing is killed), logged.
      // #5819: the same reader serves the placement re-check (readApiKeyById).
      getApiKeyById: id => this.readApiKeyById(id),
      // Issue #6542: a key reference containing `@` resolves through #5127's
      // shared-key service. Lazy — the service is injected post-construction.
      getApiKeyRefResolver: () => this.apiKeyRefResolver,
      // #4914: waiting-for-slot / account-unrefreshable / session-restart-failed.
      notifyUser: input => this.notifyUser(input),
    });
    // Issue #2080: session-deletion delegate (single + bulk). All
    // collaborators are the same facade objects (test spies on
    // engine.rpcGateway.cleanupTmuxSession / mcpBatchCoordinator.clear apply).
    this.sessionDeletion = new SessionDeletion({
      sessionCache: this.sessionCache,
      rpcGateway: this.rpcGateway,
      store,
      mcpBatchCoordinator: this.mcpBatchCoordinator,
      errorLogger,
      // #2453 (Task 7): purge this session's bound loops on delete (D1).
      getLoopCronCoupler: () => this.loopCronCoupler,
      // #1905 (1905-4): drop the session's persisted ceiling breaches (#5254)
      // on delete so a recreated id re-arms — and, an in-path fix, the sibling
      // `downgradeNotified` Set, which leaked one entry per session (it was
      // never pruned anywhere). Best-effort.
      onSessionDeleted: sid => {
        this.roleOverrideSeeded.delete(sid);
        this.downgradeNotified.delete(sid);
        this.stoppedAt.delete(sid);
        // #7083 (ruling P8-1, P-F3): the send-time folder warning's limit map.
        this.workingFolderUnknownWarnedAt.delete(sid);
        // #6550: drop the session's harness-signal dedupe and storm state.
        this.harnessModelNotified.delete(sid);
        this.harnessModelKeys.delete(sid);
        this.compactionStormTracker.forget(sid);
        // Issue #6647 (F2, N2): right after the row delete, before any awaited
        // cleanup, so no timer tick retries a write for a row that is gone.
        this.forgetRunner(sid);
        try {
          this.store.turns.deleteCeilingBreaches(sid);
        } catch (err) {
          this.errorLogger?.warn(
            `Ceiling guard: could not drop breach records for ${sid}: ${err instanceof Error ? err.message : String(err)}`,
            { category: "ceiling-breach", sessionId: sid }
          );
        }
      },
    });
    // Issue #2080: session lifecycle-ops delegate (archive / config-apply /
    // model-mode restart). handleSessionEnd + spawnSession stay facade methods
    // (routed via lazy callbacks); archiveSession remains a public facade
    // delegator because many external sites call it.
    this.sessionLifecycleOps = new SessionLifecycleOps({
      sessionCache: this.sessionCache,
      rpcGateway: this.rpcGateway,
      errorLogger,
      handleSessionEnd: payload => this.handleSessionEnd(payload),
      spawnSession: opts => this.spawnSession(opts),
      // #7405 A1: a respawn inside the seat's own config change asks the
      // guard here, right before the kill, after the delegate's awaits.
      markRespawning: sid => {
        assertConfigRestartAtAct(this.sessionCache.getSession(sid), sid);
        // #7405 Task 16 (N13): a relaunch, switch or token refresh begun
        // before the seat was protected is asked again here, at its kill.
        assertRestartAtAct(this.sessionCache.getSession(sid), sid);
        this.respawnMarks.mark(sid);
      },
      // Issue #6070: read late — buildWebApp injects the resolver after this.
      getModelEffortLevelsResolver: () => this.resolveModelEffortLevels,
      // #7405 Task 16 (N4): the model restart's one check before its teardown
      // also refuses a protected seat whose folder is gone.
      apiKeyPlacementRefusal: async session => {
        await assertSeatFolderForRestart(
          session,
          "config-restart",
          this.errorLogger
        );
        return this.apiKeyPlacementRefusal(session);
      },
    });
    // Issue #2149: session-relaunch delegate (launcher / safeMode teardown +
    // respawn). archiveSession + spawnSession stay facade callbacks (test spies on
    // engine.archiveSession / rpcGateway.spawnSession still apply); turnLifecycle
    // is read lazily since it is injected post-construction (mirrors AccountRestart).
    this.sessionRelaunch = new SessionRelaunch({
      sessionCache: this.sessionCache,
      rpcGateway: this.rpcGateway,
      errorLogger,
      archiveSession: async (sid, opts) => {
        // #7405 Task 16: as the AccountRestart callback, a gone folder first.
        await assertSeatFolderForRestart(
          this.sessionCache.getSession(sid),
          "relaunch",
          this.errorLogger
        );
        // #7405: the respawn inside an authorized restart passes by name; the
        // options (#6771's stillHolds included) reach the lifecycle op whole.
        await this.archiveSession(sid, { ...opts, [ARCHIVE_PASS]: "respawn" });
      },
      spawnSession: opts => this.spawnSession(opts),
      getTurnLifecycle: () => this.turnLifecycle,
      apiKeyPlacementRefusal: session => this.apiKeyPlacementRefusal(session),
      getMcpCatalog: () => this.mcpCatalog,
    });
    this.reloadAll();
    // #6455: after the reload, so the sweep sees every session (the cache starts
    // empty); it settles prompt pins a restart left open. Queued, never inline.
    this.pinPrompts.start();
    this.inactivityTimer = setInterval(() => {
      this.runInactivityTick();
    }, 5_000);

    // Issue #1119: Fire any catch-up resets for midnight boundaries crossed
    // while the server was offline. Runs once on startup, asynchronously —
    // the timer below begins ticking immediately and will pick up any
    // namespaces the catch-up missed (e.g. namespaces seen for the first
    // time after startup).
    void this.timelogReset.catchUpMissedResets();

    // Midnight reset: check every 60s if any active namespace's local
    // date has changed (replaces the single-global lastResetDate from
    // before #1119). Per-namespace state is persisted in midnight_reset_state.
    this.midnightResetTimer = setInterval(() => {
      this.jobRegistry?.update("sync-midnight-reset", {
        lastTickAt: Date.now(),
      });
      void this.timelogReset.checkMidnightReset();
    }, 60_000);

    // #1968 (R5): periodic orphan-claim reaper. Releases file claims owned by
    // sessions no longer live (crashed sessions that never fired
    // handleSessionEnd). 60s bounded interval.
    this.fileClaimReaperTimer = setInterval(() => {
      this.jobRegistry?.update("sync-file-claim-reaper", {
        lastTickAt: Date.now(),
      });
      this.reapOrphanedFileClaims();
      this.databaseLook.look();
    }, 60_000);
    this.databaseLook.start();

    // #1963: register-only — these 3 SyncEngine timers are visible in the
    // runtime job registry (Sub-D #1964) but, per ratified scope, carry NO
    // boot-start watchdog (core-orchestrator timers, not self-healing
    // pollers). lastTickAt is updated in each callback above.
    for (const [name, intervalMs] of [
      ["sync-inactivity-expiry", 5_000],
      ["sync-midnight-reset", 60_000],
      ["sync-file-claim-reaper", 60_000],
    ] as const) {
      this.jobRegistry?.register({
        name,
        node: this.jobNode,
        kind: JOB_KIND_IN_PROCESS_LOOP,
        intervalMs,
        lastTickAt: null,
        status: "ok",
        lastError: null,
      });
    }

    this.armBillableReconcile();
  }

  /**
   * #6586: arm the daily billable check — 5 minutes after boot when there is no
   * run row or the last is 24 h old, else when the last run turns 24 h old, so a
   * restart never adds a second run inside 24 h. Scheduled from the engine and
   * never from the midnight tick, which runs per namespace, replays missed days
   * and is fire-and-forget. Nothing is armed in `off`.
   */
  private armBillableReconcile(): void {
    if (this.billableEffectiveMode === "off") return;
    let lastRunAtMs: number | null = null;
    try {
      const row = this.store
        .getRawDb()
        .prepare(
          "SELECT MAX(run_at_ms) AS last FROM billable_reconcile WHERE row_type = 'run'"
        )
        .get() as { last: number | null } | null;
      lastRunAtMs = row?.last ?? null;
    } catch (error) {
      // A failed read counts as no run: the check then runs 5 minutes after boot.
      console.error("[billable-intervals] last reconcile run not read", error);
    }
    this.billableReconcileTimer = setTimeout(
      () => {
        void this.billableReconcileTick();
      },
      nextReconcileDelayMs({ lastRunAtMs, nowMs: Date.now() })
    );
  }

  /** #6586: one daily check, then the next one 24 h later (unless stopped). */
  private async billableReconcileTick(): Promise<void> {
    try {
      const mode = this.billableEffectiveMode;
      if (mode === "off") return;
      await runBillableReconcile({
        db: this.store.getRawDb(),
        mode,
        nowMs: Date.now(),
        live: this.buildBillableReconcileLive(),
        errorLogger: this.errorLogger ?? null,
      });
    } catch (error) {
      this.errorLogger?.error(
        `Billable reconcile tick failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          category: "billable-intervals",
          persist: false,
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
        }
      );
    } finally {
      if (!this.billableReconcileStopped) {
        this.billableReconcileTimer = setTimeout(() => {
          void this.billableReconcileTick();
        }, 86_400_000);
      }
    }
  }

  /** #6586: what only the running server knows, for the daily check. */
  private buildBillableReconcileLive(): ReconcileLive {
    const tracker = this.billableTracker;
    const writes = this.billableWrites;
    // #6670 (R5): one snapshot of the old clock's running stretch per session,
    // taken in the same synchronous slice as the comparison. `getSessions()`, not
    // `getSession()`: the latter falls back to `refreshSession`, which emits events
    // and can tell the tracker a session was removed. In `shadow` the cached
    // `thinkingStartedAt` is the old clock's start, which is the stretch key.
    const oldClockStart = new Map(
      this.sessionCache
        .getSessions()
        .map(session => [session.id, session.thinkingStartedAt ?? null])
    );
    return {
      trackedOpenStartMs: sessionId => tracker.openStartMs(sessionId),
      hasQueuedOp: sessionId => writes.hasQueuedOp(sessionId),
      oldestQueuedOpAgeMs: () => writes.getCounters().oldestOpAgeMs,
      cachedSessions: () =>
        this.sessionCache.getSessions().map(session => ({
          id: session.id,
          namespace: session.namespace,
          serverAccumulatedMs: session.serverAccumulatedMs ?? 0,
        })),
      counters: () => writes.getCounters(),
      liveAttachCount: () => tracker.liveAttachCount(),
      oldClockStretchStartMs: sessionId => oldClockStart.get(sessionId) ?? null,
    };
  }

  stop(): void {
    this.billableReconcileStopped = true;
    if (this.billableReconcileTimer) {
      clearTimeout(this.billableReconcileTimer);
      this.billableReconcileTimer = null;
    }
    if (this.inactivityTimer) {
      clearInterval(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    this.inactiveCheck.stop();
    for (const timer of this.signInWaitTimers.values()) clearTimeout(timer);
    this.signInWaitTimers.clear();
    if (this.midnightResetTimer) {
      clearInterval(this.midnightResetTimer);
      this.midnightResetTimer = null;
    }
    if (this.fileClaimReaperTimer) {
      clearInterval(this.fileClaimReaperTimer);
      this.fileClaimReaperTimer = null;
    }
    this.databaseLook.stop();
    // #6586: close every open billable interval at its last observed keepAlive
    // (`hub_shutdown`) and flush the queue. Both are synchronous on purpose: the
    // shutdown path reaches process.exit(0) with no await in between, so no
    // keepAlive runs between these closes and the exit. A crash skips this; the
    // next boot's start-up step repairs the rows at their last-seen time.
    try {
      this.billableTracker.shutdown();
    } catch (error) {
      console.error("[billable-intervals] shutdown close failed", error);
    }
    try {
      this.billableWrites.stop();
    } catch (error) {
      console.error("[billable-intervals] write service stop failed", error);
    }
    // #3726: no later tick comes. Last, as the flush above can wait out the lock.
    this.sessionCache.storeOwed(true);
    this.settleOwedClaims();
    this.settleKept(true);
    for (const name of [
      "sync-inactivity-expiry",
      "sync-midnight-reset",
      "sync-timelog-flush",
      "sync-file-claim-reaper",
    ]) {
      this.jobRegistry?.update(name, { status: "stopped" });
    }
  }

  /**
   * The 5 s inactivity tick. #6586: one bad session must not exit the server
   * (a throw from a setInterval callback is uncaught at the process level), so
   * the expiry runs inside a try/catch. Logged with `persist: false`, because a
   * failed sweep can sit inside a held SQLite lock (#3631).
   */
  private runInactivityTick(): void {
    this.jobRegistry?.update("sync-inactivity-expiry", {
      lastTickAt: Date.now(),
    });
    try {
      this.expireInactive();
    } catch (error) {
      this.errorLogger?.error(
        `Inactivity tick failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          category: "sync",
          persist: false,
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
        }
      );
    }
  }

  subscribe(listener: SyncEventListener): () => void {
    return this.eventPublisher.subscribe(listener);
  }

  private resolveNamespace(event: SyncEvent): string | undefined {
    if (event.namespace) {
      return event.namespace;
    }
    if ("sessionId" in event) {
      return this.sessionCache.getSession(event.sessionId)?.namespace;
    }
    if ("machineId" in event) {
      return this.machineCache.getMachine(event.machineId)?.namespace;
    }
    return undefined;
  }

  getSessions(): Session[] {
    return this.sessionCache.getSessions();
  }

  getSessionsByNamespace(namespace: string): Session[] {
    return this.sessionCache.getSessionsByNamespace(namespace);
  }

  getMessageCountForSession(sessionId: string): number {
    return this.sessionCache.getMessageCountForSession(sessionId);
  }

  getMessageCountsByNamespace(namespace: string): Map<string, number> {
    return this.sessionCache.getMessageCountsByNamespace(namespace);
  }

  /** Without a namespace: all sessions of this node (the federation session list). */
  getChildBranchCounts(namespace?: string): Map<string, number> {
    return this.sessionCache.getChildBranchCounts(namespace);
  }

  /** #6447: one grouped query, because the federation poll reads this per node. */
  getOpenPinCounts(): Map<string, number> {
    return this.pins.countOpenBySession();
  }

  getOpenPinCount(sessionId: string): number {
    return this.pins.countOpen(sessionId);
  }

  /**
   * #6738 (R12): what a hub or peer node's registry knows of a remote session,
   * set by index.ts after the federation block. Null on a `node` role and until
   * it is set: the turn check then reads only this node's cache.
   */
  private remoteParentState:
    | ((sessionId: string) => ParentSessionState | null)
    | null = null;

  setRemoteParentState(
    read: ((sessionId: string) => ParentSessionState | null) | null
  ): void {
    this.remoteParentState = read;
  }

  /** #6456: a session's newest stored messages (the retire route's typed-message proof). */
  getRecentMessagesBounded(
    sessionId: string,
    options: { limit: number; sinceMs: number; maxChars: number }
  ): Array<{ id: string; createdAt: number; content: unknown }> {
    return this.store.messages.getRecentMessagesBounded(sessionId, options);
  }

  /**
   * #6456: how the follow service reads an original on another node by its ID.
   * Set from index.ts after the federation block; null reads this node only.
   */
  setPinFollowLookup(lookup: PinFollowLookup | null): void {
    this.pinFollow.setLookup(lookup);
  }

  /** What this node knows of a parent session, in memory only; null when it finds none. */
  private pinParentState(sessionId: string): ParentSessionState | null {
    const local = this.sessionCache.getSession(sessionId);
    if (local) {
      return {
        active: local.active,
        lifecycleState: local.metadata?.lifecycleState ?? null,
      };
    }
    return this.remoteParentState?.(sessionId) ?? null;
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessionCache.getSession(sessionId);
  }

  /**
   * Resolve a local session's Claude sub-agent transcript directory (issue
   * #4386). Reads `cc_session_id` + `transcript_path` from the session's latest
   * turn row (both set at turn open), falling back to
   * `metadata.claudeSessionId` for the id only. Returns `null` when no stored
   * `transcriptPath` exists — the agent-peek route then answers 404
   * `transcript not yet available`, because the `workingDirectory`
   * reconstruction is account-blind under #1573 and the server does not know
   * the account's config dir. #4385/#4387 import this by name.
   */
  getAgentTranscriptPaths(
    sessionId: string,
    ofTurn: TurnRow | null = null
  ): { subagentsDir: string; ccSessionId: string } | null {
    const turn = ofTurn ?? this.store.turns.getLatestTurnForSession(sessionId);
    const transcriptPath = turn?.transcriptPath ?? undefined;
    const ccSessionId =
      turn?.ccSessionId ??
      this.sessionCache.getSession(sessionId)?.metadata?.claudeSessionId ??
      undefined;
    if (!ccSessionId || !transcriptPath) return null;
    try {
      const { subagentsDir } = resolveTranscriptPaths({
        ccSessionId,
        transcriptPath,
      });
      return { subagentsDir, ccSessionId };
    } catch {
      return null; // #7854: an id that is no name has no transcript
    }
  }

  /**
   * Enumerate a session's live RPC capabilities (issue #2418 read path).
   * Delegates to the RpcGateway, which resolves the session's `/cli` socket via
   * room membership and reads the RpcRegistry. Returns `{ name, meta? }[]`
   * (possibly empty) for a live socket, or `null` when the session has no live
   * `/cli` socket. The route layer maps `null` → 404 and performs the
   * session-existence / namespace guard (this method is registry-only).
   */
  getSessionCapabilities(
    sessionId: string
  ): { name: string; meta?: CapabilityMeta }[] | null {
    return this.rpcGateway.getSessionCapabilities(sessionId);
  }

  /**
   * Read the registered CapabilityMeta for a session+method (issue #2419 invoke
   * gate). Delegates to the RpcGateway, which derives the wire key shared with
   * dispatch ([1B-16]). `null` (name-only / registry miss) is treated as NOT
   * invocable by the fail-closed gate.
   */
  getCapabilityMeta(sessionId: string, method: string): CapabilityMeta | null {
    return this.rpcGateway.getCapabilityMeta(sessionId, method);
  }

  /** Issue #6169: the method is registered with meta on the session's CLI. */
  hasSessionMethod(sessionId: string, method: string): boolean {
    return this.rpcGateway.hasSessionMethod(sessionId, method);
  }

  /**
   * Dispatch a capability over the session RPC path (issue #2419, R1). Policy
   * enforcement is the route's responsibility (`capabilityPolicy`); this MUST
   * only be reached after the fail-closed gate has passed.
   */
  async invokeCapability(
    sessionId: string,
    method: string,
    params: unknown
  ): Promise<unknown> {
    return await this.rpcGateway.invokeCapability(sessionId, method, params);
  }

  getSessionByNamespace(
    sessionId: string,
    namespace: string
  ): Session | undefined {
    return this.sessionCache.getSessionByNamespace(sessionId, namespace);
  }

  /**
   * Look up a session by its tag (e.g., "hapi-1234567890-abc123") within a namespace.
   * Used by CLI routes where the caller may pass a tag instead of UUID.
   */
  getSessionByTagAndNamespace(
    tag: string,
    namespace: string
  ): Session | undefined {
    return this.sessionCache.getSessionByTagAndNamespace(tag, namespace);
  }

  getActiveSessions(): Session[] {
    return this.sessionCache.getActiveSessions();
  }

  /** Issue #6647 (Task 9): the runner identity registry, for its status route. */
  getRunnerIdentity(): RunnerIdentity | null {
    return this.runnerIdentity;
  }

  /**
   * #6647 (Task 12a, R15): the runner identity cut-off mark, read with the
   * session's namespace so a mark stored before a server restart is found.
   * False with no identity layer or on any fault.
   */
  private wasCutOffByIdentity(sessionId: string): boolean {
    try {
      const identity = this.runnerIdentity;
      if (identity === null) return false;
      const namespace = this.sessionCache.getSession(sessionId)?.namespace;
      return identity.wasCutOff(sessionId, namespace);
    } catch {
      return false;
    }
  }

  /**
   * #7754: whether this session's program keeps a message that waits in it, as
   * it said itself when it connected (`allKeepWaitingMessages`). False with no
   * program connected, with no identity layer or in its `off`, and on any fault,
   * because a wrong "yes" can lose what the operator typed.
   */
  keepsWaitingMessages(sessionId: string): boolean {
    try {
      return this.runnerIdentity?.keepsWaitingMessages(sessionId) ?? false;
    } catch {
      return false;
    }
  }

  /** #6586's count of live attaches, for the identity route's V9 read (#6647). */
  billableLiveAttachCount(): number {
    return this.billableTracker.liveAttachCount();
  }

  /**
   * Issue #2627 (Sub-Issue E, R5): scrub a deleted custom output-style name from
   * every persisted session so a respawn never carries a now-missing style.
   * Returns the number of sessions scrubbed. Delegates to the cache (all state
   * changes go through the SyncEngine surface).
   */
  clearOutputStyleFromSessions(styleName: string): number {
    return this.sessionCache.clearOutputStyleFromSessions(styleName);
  }

  /**
   * #1969 (File Conflict Monitor Sub D): build THIS node's live-claim snapshot
   * for federation sync. Bumps the monotonic (wall-clock-max) version, then
   * returns `{ nodeId, version, claims }` where `claims` = this node's live store
   * claims filtered to LIVE sessions (the same #1968 filter the `GET /file-claims`
   * route applies — so a crashed session's claims are never published to peers).
   *
   * The SINGLE snapshot builder used by BOTH consumers: `emitFileClaimDelta()`
   * (the SSE-bridge fast path) AND the `GET /api/federation/claims` anti-entropy
   * route. Stamping the version at build time keeps the poll response and the
   * emitted delta self-consistent even if a future mutation site forgets an emit.
   */
  buildFileClaimSnapshot(): FileClaimSyncSnapshot {
    this.fileClaimVersion = Math.max(Date.now(), this.fileClaimVersion + 1);
    const claims = filterClaimsToLiveSessions(
      this.store.fileClaims.getLiveClaims(),
      liveSessionIdSet(this.getActiveSessions())
    );
    return { nodeId: this.jobNode, version: this.fileClaimVersion, claims };
  }

  /**
   * #1969 (R1): publish this node's live-claim snapshot as a `file-claim-delta`
   * `SyncEvent`. The federation SSE event bridge forwards it to every peer
   * (non-session events are forwarded unconditionally), where each peer merges it
   * into its `FileClaimSync` replica. Called from BOTH release sites below
   * (`handleSessionEnd`, the orphan reaper) and from the #1967 route + session-
   * deletion callbacks (fail-soft: a null engine at startup simply skips it — the
   * 15 s anti-entropy poll is the backstop, so a dropped emit self-heals).
   */
  emitFileClaimDelta(): void {
    this.eventPublisher.emit({
      type: "file-claim-delta" as const,
      snapshot: this.buildFileClaimSnapshot(),
    });
  }

  /**
   * #3018: publish a host-global, payload-free `chat-sections-changed` invalidation
   * through the EventPublisher. `emit()` notifies `SyncEngine.subscribe()` listeners
   * (including `/api/federation/events`) BEFORE the local SSE broadcast, so this is
   * the MANDATORY path for a GLOBAL chat-sections write: it reaches both federation
   * peers and local browsers. A node-local (`inherit:false`) override must NOT use
   * this method — the route calls `SSEManager.broadcast()` directly so the override
   * refreshes only that node's browsers and never enters federation.
   */
  emitChatSectionsChanged(): void {
    this.eventPublisher.emit({
      type: "chat-sections-changed" as const,
    });
  }

  /**
   * #2700: publish a namespace-scoped `schedule-changed` invalidation for a
   * scheduled task's lifecycle (create / delete / execute). The scheduler
   * extension holds only this SyncEngine, so this is its sole emit seam; routing
   * through the EventPublisher reaches federation subscribers before the local
   * SSE broadcast. `namespace` is REQUIRED here: the event has no
   * sessionId/machineId, so `resolveNamespace` cannot derive one and
   * `SSEManager.shouldSend()` would drop a namespace-less event for every browser.
   */
  emitScheduleChanged(args: {
    namespace: string;
    scheduleId: string;
    changeKind: ScheduleChangeKind;
  }): void {
    this.eventPublisher.emit({
      type: "schedule-changed" as const,
      namespace: args.namespace,
      scheduleId: args.scheduleId,
      changeKind: args.changeKind,
    });
  }

  getMachines(): Machine[] {
    return this.machineCache.getMachines();
  }

  getMachinesByNamespace(namespace: string): Machine[] {
    return this.machineCache.getMachinesByNamespace(namespace);
  }

  getMachine(machineId: string): Machine | undefined {
    return this.machineCache.getMachine(machineId);
  }

  getMachineByNamespace(
    machineId: string,
    namespace: string
  ): Machine | undefined {
    return this.machineCache.getMachineByNamespace(machineId, namespace);
  }

  getOnlineMachines(): Machine[] {
    return this.machineCache.getOnlineMachines();
  }

  getOnlineMachinesByNamespace(namespace: string): Machine[] {
    return this.machineCache.getOnlineMachinesByNamespace(namespace);
  }

  /** The list `namespace` reads (default: the owner's); order: `McpStatusBoard`. */
  getMcpStatus(
    projectDir?: string,
    namespace?: string
  ): McpStatusUpdate | null {
    return this.mcpStatusBoard.get(projectDir, namespace);
  }

  /** Issue #6171: the MCP picker's data source for this node. */
  getMcpCatalog(): McpCatalogService {
    return this.mcpCatalog;
  }

  /**
   * Issue #6646: this node's effective billable-sessions gate, resolved ONCE per
   * process in `server/src/index.ts` right after `new Store` and set here right
   * after construction (never through the constructor, which #6586 extends).
   * Dark until set, so a test or a bare build reads `off`.
   */
  private billableSwitchGate: BillableSwitchGateState =
    BILLABLE_SWITCH_GATE_DARK;

  setBillableSwitchGate(state: BillableSwitchGateState): void {
    this.billableSwitchGate = state;
  }

  getBillableSwitchGateState(): BillableSwitchGateState {
    return this.billableSwitchGate;
  }

  /** The in-process reader for #6484, #6204 and the routes: `off`, `on` or `closed`. */
  getBillableSwitchMode(): BillableSwitchMode {
    return this.billableSwitchGate.mode;
  }

  /**
   * Issue #6646: the billable switch's service, constructed in index.ts after
   * this engine exists (never inside the constructor call) and attached here so
   * every route and receiver reaches the same instance. Null until attached.
   */
  private billableSwitchService: BillableSwitchService | null = null;

  setBillableSwitchService(service: BillableSwitchService | null): void {
    this.billableSwitchService = service;
  }

  getBillableSwitchService(): BillableSwitchService | null {
    return this.billableSwitchService;
  }

  /** Issue #6646: re-read one session after a switch write (emits session-updated). */
  refreshBillableSwitchSession(sessionId: string): void {
    this.sessionCache.refreshSession(sessionId);
  }

  /** Issue #6646: install the start hook (index.ts, only while the gate is on). */
  setBillableSwitchStartHook(hook: BillableSwitchStartHook | null): void {
    this.sessionCache.setBillableSwitchStartHook(hook);
  }

  /** Issue #6646: the 30-minute sweep of both tag-keyed spawn queues (a timer calls it). */
  sweepPendingSpawnQueues(): void {
    this.sessionCache.sweepPendingByTag();
  }

  /** Issue #6646: this node's header defaults, all namespaces (the poll report). */
  listBillableSwitchHeaders(): BillableSwitchHeader[] {
    return this.store.billableSwitch.listHeaders();
  }

  /**
   * Keeps a list for the namespace that reported it, or, with `manual`, as the
   * server's own refresh, which every reader gets (#7611).
   */
  updateMcpStatus(
    status: McpStatusUpdate,
    opts?: { namespace?: string; manual?: boolean }
  ): void {
    // Issue #5545: a poster on an older build sends raw server URLs, and one
    // can carry a key. #7011 (Matt's M-RX1): each row is rebuilt from separate
    // fields before caching and broadcasting, so neither `GET /api/mcp-status`
    // nor the `mcp-status-updated` event carries a raw URL, command or status.
    const redacted: McpStatusUpdate = {
      ...status,
      servers: fieldMcpServerStatuses(status.servers),
    };
    const ownerReadsIt = this.mcpStatusBoard.put(redacted, opts);
    // Issue #6171: the names outlive this memory-only cache.
    try {
      this.store.mcpServerStats.touchNames(redacted.servers.map(s => s.name));
    } catch {
      // Best-effort: the live cache above still answers until a restart.
    }
    // The event's data is what the owner's pages read (#7611). On an event without it
    // a page asks again for the whole machine's list and the picker's, and for one
    // folder's within five minutes (`useMcpStatus`).
    this.eventPublisher.emit({
      type: "mcp-status-updated" as const,
      ...(ownerReadsIt && { data: redacted }),
    });
    // Round 11 (epic #3285): a reconnected session's MCP state is now known —
    // apply anything saved for it while it was disconnected.
    this.replayStagedMcpDesired(redacted.projectDir);
  }

  getMessagesPage(
    sessionId: string,
    options: { limit: number; beforeSeq: number | null }
  ): {
    messages: DecryptedMessage[];
    page: {
      limit: number;
      beforeSeq: number | null;
      nextBeforeSeq: number | null;
      hasMore: boolean;
    };
  } {
    return this.messageService.getMessagesPage(sessionId, options);
  }

  getMessagesAfter(
    sessionId: string,
    options: { afterSeq: number; limit: number }
  ): DecryptedMessage[] {
    return this.messageService.getMessagesAfter(sessionId, options);
  }

  /**
   * Highest message `seq` for a session (0 when none). Thin passthrough to the
   * store — sibling of `getMessagesAfter`. Added for #1234 so AutoRecoveryService
   * can capture the R3 seq watermark at exhausted-event time without needing a
   * direct `store` dependency in its constructor.
   */
  getMaxSeq(sessionId: string): number {
    return this.store.messages.getMaxSeq(sessionId);
  }

  handleRealtimeEvent(event: SyncEvent): void {
    if (event.type === "session-updated" && event.sessionId) {
      this.sessionCache.refreshSession(event.sessionId);
      return;
    }

    if (event.type === "machine-updated" && event.machineId) {
      this.machineCache.refreshMachine(event.machineId);
      return;
    }

    if (event.type === "message-received" && event.sessionId) {
      if (!this.sessionCache.getSession(event.sessionId)) {
        this.sessionCache.refreshSession(event.sessionId);
      }
      // #2026: clear a stale manual "read" override ONLY when genuinely new
      // user-facing assistant content arrives — NOT on thinking edges. This is
      // the central choke point every CLI-persisted message flows through
      // (bound at index.ts onWebappEvent → handleRealtimeEvent).
      if (isNewUserFacingAssistantContent(event.message?.content)) {
        this.sessionCache.clearNeedsReviewOverrideOnNewContent(event.sessionId);
      }
    }

    this.eventPublisher.emit(event);

    // #6448: read `hapi_pin` fences only AFTER the message's own event is out, and
    // in a guard of their own, so a fault here can never drop or delay that
    // event. The scan does no database work; the writes run deferred.
    if (event.type === "message-received" && event.sessionId && event.message) {
      try {
        const session = this.sessionCache.getSession(event.sessionId);
        this.pinFences.onMessage(
          event.sessionId,
          session?.namespace,
          event.message,
          session?.metadata?.flavor
        );
      } catch (error) {
        this.errorLogger?.debug("hapi_pin: fence ingestion failed", {
          category: "pin-fence",
          sessionId: event.sessionId,
          context: {
            error: error instanceof Error ? error.message : String(error),
          },
          persist: false,
        });
      }
    }
  }

  handleSessionAlive(payload: {
    sid: string;
    time: number;
    thinking?: boolean;
    mode?: "local" | "remote";
    permissionMode?: PermissionMode;
    modelMode?: ModelMode;
    effort?: string;
    // Issue #6166: applied effort read back from Claude (`null` = none).
    appliedEffort?: string | null;
    appliedModel?: string;
    appliedForEffort?: string | null;
    // Issue #6169: CLI-reported prompt-cache state (validated in sessionCache).
    promptCache?: unknown;
    // Composer-chip pin integrity: pinned raw model id; `null` = pin cleared.
    rawModel?: string | null;
    resolvedModel?: string;
    contextWindowTokens?: number;
    contextUsedTokens?: number;
    contextPercentage?: number;
    // Issue #7428: the window is an assumption of Claude Code's (sessionCache).
    contextWindowGuessed?: boolean;
    compactsAtSetting?: boolean;
    // Issue #1653: blocked-on-TUI-prompt state riding the keepAlive runtime.
    blockedOnTuiPrompt?: { message: string; since: number } | null;
    signInRefused?: { since: number } | null; // #8037: rides the runtime as well
    noAnswer?: { since: number; trialAt: number | null } | null; // #8219
    // Issue #1647: rate-limited (429 session-limit) state riding the runtime.
    rateLimited?: {
      resetText: string;
      resetAt: number | null;
      since: number;
    } | null;
    // Issue #4383: background-agents snapshot forwarded whole to the cache (K11).
    backgroundAgents?: BackgroundAgentsSnapshot | null;
  }): void {
    // #5655: a heartbeat from a session this hub archived while its folder was
    // gone comes from a process the archive meant to stop; it must not set the
    // record active again (the hold also re-sends the kill). A throw falls
    // through to today's handling, because this listener is synchronous.
    try {
      if (this.sessionLifecycleOps.holdCwdGoneArchivedHeartbeat(payload.sid)) {
        return;
      }
    } catch (error) {
      this.errorLogger?.warn(
        `#5655 heartbeat hold check threw for ${payload.sid} (${error instanceof Error ? error.message : String(error)}); handling the heartbeat as before`,
        { category: "sync-archive-session", sessionId: payload.sid }
      );
    }
    const aliveResult = this.sessionCache.handleSessionAlive(payload);
    // #3478: the session came back active, by any driver (reconnect, a daemon
    // reconnect-respawn, RecoveryService, a revival through an account switch).
    // Resume ONLY the loops the coupler paused for it — ledger-driven, so a
    // no-op when nothing was auto-paused. Fire-and-forget. A respawn mark still
    // standing now is stale (the respawned process is alive, so the kill's own
    // end has come and gone, or the old CLI was already gone): drop it, so the
    // new process's genuine death pauses as usual.
    if (aliveResult.activatedRisingEdge) {
      this.respawnMarks.consume(payload.sid);
      void this.loopCronCoupler?.onReconnect(payload.sid);
    }
    this.checkModelDowngrade(payload.sid);
    // #7735 (R7): did the last restart for a new sign-in cut a turn?
    this.cutTurnLine.onAlive(payload.sid);
    // #3563: on the `rateLimited` rising edge (a genuinely new session-limit 429),
    // check for a grant minted in the aborting turn and post a proactive notice.
    if (aliveResult.rateLimitedRisingEdge) this.checkOrphanGrant(payload.sid);
    // #4385: record each just-completed background agent's full usage. The read
    // is SYNCHRONOUS (readTranscript), so it is deferred out of this socket
    // callback and bounded to the agents that changed on this tick — never a
    // per-tick scan of every agent.
    const completed = aliveResult.completedBackgroundAgents;
    if (completed.length > 0) this.recordAgentsSoon(payload.sid, completed);
  }

  /**
   * #4385: off the socket's callback, because the read is synchronous. #7998:
   * while the database is held, the agents wait.
   */
  private recordAgentsSoon(
    sessionId: string,
    agents: readonly BackgroundAgentEntry[]
  ): void {
    const kept = this.keepFor(sessionId);
    if (kept) {
      const now = this.latestTurn(sessionId);
      for (const agent of agents) {
        const turn = kept.agents.get(agent.id)?.turn ?? now;
        kept.agents.set(agent.id, { agent, turn });
      }
      return;
    }
    setImmediate(() => {
      this.recordBackgroundAgentUsage(sessionId, agents);
    });
  }

  /**
   * Issue #4385 (epic #4382 Sub C, Task 3): record each completed background
   * agent's FULL usage in `background_agent_usage`, on the node that owns the
   * session (the CLI connects to its own node's hub, so the agent file is local).
   *
   * The recorder records exactly the agents the finalize rollup excludes (T10):
   * a meta `requestShape === "background"` records; otherwise the launching
   * `Agent` tool_use in the main transcript decides (Task 1's flag and
   * `async_launched` arms, #4622 S2); anything else is a sync agent, already
   * counted in its spawning turn, and is skipped. The row is a full-file recompute that REPLACES
   * the previous one, so a resumed agent that notifies twice is counted once.
   * `description` / `agentType` come from the SCRUBBED cache entry (T11), never
   * the raw meta. The agent is priced with its OWN model at its first assistant
   * timestamp. Fail-open: any throw is logged and never reaches the caller.
   */
  recordBackgroundAgentUsage(
    sessionId: string,
    agents: readonly BackgroundAgentEntry[],
    /** #7998: the turn the agents ended in, when that was not just now. */
    endedIn: TurnRow | null = null
  ): void {
    try {
      const session = this.getSession(sessionId);
      if (!session) return;
      const paths = this.getAgentTranscriptPaths(sessionId, endedIn);
      if (!paths) {
        // No turn row with a transcript path yet. The `workingDirectory`
        // reconstruction is never used: it resolves to host ~/.claude on an
        // account-isolated session (#1573) and would silently record nothing.
        // #4622 S5: this drops the whole batch, so warn (never debug-only).
        this.errorLogger?.warn(
          "background agent usage: no transcript path — batch not recorded",
          {
            category: "turns-lifecycle",
            sessionId,
            context: { agentIds: agents.map(a => a.id) },
          }
        );
        console.warn(
          `[bg-agent-usage #4385] ${sessionId}: no transcript path yet — skipped ${agents.length} agent(s): ${agents.map(a => a.id).join(", ")}`
        );
        return;
      }
      const latestTurn =
        endedIn ?? this.store.turns.getLatestTurnForSession(sessionId);
      const mainPath = latestTurn?.transcriptPath ?? null;
      // #4824: the binding comes from the turn LEDGER, never `session.metadata`.
      // On a switch (#4823) `archiveSession` → `handleSessionEnd` defers this
      // write with `setImmediate`, and the switch persists the NEW binding to
      // the session record before that callback runs — the latest ledger row is
      // still the last pre-switch turn. The upsert keeps a binding the agent was
      // already recorded under (normally the finalize seed's).
      const binding: TurnBillingBinding = latestTurn
        ? {
            authBindingKind: latestTurn.authBindingKind,
            apiKeyId: latestTurn.apiKeyId,
          }
        : NO_TURN_BINDING;
      const launchClasses = this.classifyBatchLaunches(
        sessionId,
        agents,
        paths.subagentsDir,
        mainPath
      );
      for (const agent of agents) {
        // #4385 fix round 1: isolate each agent — one that throws (a rate card,
        // a DB write) must not drop the rest of the batch.
        try {
          this.recordOneBackgroundAgent(
            session.id,
            session.namespace ?? null,
            agent,
            paths.subagentsDir,
            mainPath,
            binding,
            launchClasses
          );
        } catch (error) {
          this.errorLogger?.warn("background agent usage record failed", {
            category: "turns-lifecycle",
            sessionId,
            context: {
              agentId: agent.id,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    } catch (error) {
      this.errorLogger?.warn("background agent usage record failed", {
        category: "turns-lifecycle",
        sessionId,
        context: {
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /**
   * #6264: classify, with ONE bounded read of the main transcript, every agent in
   * the batch whose meta is not `background` (#4622 S2) — each used to cost a whole-file
   * parse, all inside one callback on the event loop. Fail-open: `null` makes
   * `recordOneBackgroundAgent` classify per agent (each read is bounded too).
   */
  private classifyBatchLaunches(
    sessionId: string,
    agents: readonly BackgroundAgentEntry[],
    subagentsDir: string,
    mainPath: string | null
  ): ReadonlyMap<string, AgentLaunchClass> | null {
    if (mainPath === null) return null;
    try {
      const ids: string[] = [];
      for (const agent of agents) {
        if (!isValidAgentId(agent.id)) continue;
        const meta = readAgentMeta(subagentsDir, agent.id);
        const toolUseId = agent.toolUseId ?? meta?.toolUseId ?? null;
        if (meta?.requestShape !== "background" && toolUseId !== null) {
          ids.push(toolUseId);
        }
      }
      if (ids.length === 0) return null;
      return classifyAgentLaunches(
        mainPath,
        ids,
        this.launchClassifyOptions(sessionId)
      );
    } catch (error) {
      // The per-agent fallback still classifies each launch (with logging).
      this.errorLogger?.warn(
        `background agent launch: batch classification failed: ${error instanceof Error ? error.message : String(error)}`,
        { category: "turns-lifecycle", sessionId }
      );
      return null;
    }
  }

  /** #6264: report a cap hit or a failed read, so a launch classified
   *  "unknown" for that reason is not read as "launch not found". */
  private launchClassifyOptions(sessionId: string): BoundedReadOptions {
    return {
      onCapHit: hit =>
        this.errorLogger?.warn(
          "background agent launch: transcript scan cap reached",
          { category: "turns-lifecycle", sessionId, context: { ...hit } }
        ),
      onReadError: error =>
        this.errorLogger?.warn(
          `background agent launch: transcript read failed: ${error instanceof Error ? error.message : String(error)}`,
          { category: "turns-lifecycle", sessionId }
        ),
    };
  }

  private recordOneBackgroundAgent(
    hapiSessionId: string,
    namespace: string | null,
    agent: BackgroundAgentEntry,
    subagentsDir: string,
    mainPath: string | null,
    binding: TurnBillingBinding,
    launchClasses: ReadonlyMap<string, AgentLaunchClass> | null = null
  ): void {
    // #4657: the id is CLI-supplied and becomes a file name below — check it
    // with the same bounded rule the seed path and the peek route use.
    if (!isValidAgentId(agent.id)) {
      this.errorLogger?.warn("background agent id rejected", {
        category: "turns-lifecycle",
        sessionId: hapiSessionId,
        context: { agentId: String(agent.id).slice(0, 80) },
      });
      return;
    }
    const meta = readAgentMeta(subagentsDir, agent.id);
    const toolUseId = agent.toolUseId ?? meta?.toolUseId ?? null;
    let background = meta?.requestShape === "background";
    // #4622 S2: the parser excludes a launch when ANY arm says background, so
    // a meta "foreground" must not veto a flagged or `async_launched` launch.
    if (!background) {
      if (toolUseId !== null && mainPath !== null) {
        const launch =
          launchClasses?.get(toolUseId) ??
          classifyAgentLaunch(
            mainPath,
            toolUseId,
            this.launchClassifyOptions(hapiSessionId)
          );
        background = launch === "background";
        if (launch === "unknown" && meta?.requestShape === undefined) {
          // #6264: the launch was not found (beyond the bounded scan, or an
          // unreadable transcript), so this agent's usage goes unrecorded.
          this.errorLogger?.warn(
            "background agent launch not found in the transcript — usage not recorded",
            {
              category: "turns-lifecycle",
              sessionId: hapiSessionId,
              context: { agentId: agent.id, toolUseId },
            }
          );
        }
      }
    }
    if (!background) {
      console.debug(
        `[bg-agent-usage #4385] ${hapiSessionId}: agent ${agent.id} is not a background launch — counted in its spawning turn, not recorded`
      );
      return;
    }
    const usage = readAgentFileUsage(
      this.store.getRawDb(),
      subagentsDir,
      agent.id,
      agent.startedAt
    );
    if (!usage) {
      // Task 1 already excluded this agent from the rollup, so a silent skip
      // would lose its usage entirely — always warn (T10). A missing or
      // unreadable file writes nothing: the stored row, if any, stays.
      this.errorLogger?.warn("background agent file missing or unreadable", {
        category: "turns-lifecycle",
        sessionId: hapiSessionId,
        context: { agentId: agent.id, subagentsDir },
      });
      console.warn(
        `[bg-agent-usage #4385] ${hapiSessionId}: agent ${agent.id} has no readable file in ${subagentsDir} — row left as is`
      );
      return;
    }
    this.store.backgroundAgentUsage.upsert({
      hapiSessionId,
      agentId: agent.id,
      toolUseId,
      agentType: agent.agentType || null,
      description: agent.description || null,
      ...usage,
      endedAtMs: agent.endedAt ?? Date.now(),
      status: agent.status,
      nodeId: this.jobNode,
      namespace,
      authBindingKind: binding.authBindingKind,
      apiKeyId: binding.apiKeyId,
    });
  }

  /**
   * Issue #4385 fix round 1: the finalize seed. Writes a row from the agent file
   * as it is now for each background launch the parse excluded and that has no
   * row yet (`backgroundAgentSeed.ts`), so an agent whose completion the hub
   * never sees is still counted — with what the pre-#4385 rollup counted.
   * Fail-open: any throw is logged and never reaches the finalize.
   *
   * #4824: `seq` is the finalizing turn — the one that launched `agents` — and
   * the rows take ITS recorded binding. Without it (a direct caller), the
   * session's latest turn stands in.
   */
  seedBackgroundAgentUsage(
    hapiSessionId: string,
    transcriptPath: string | undefined,
    ccSessionId: string | undefined,
    agents: ExcludedBackgroundAgent[],
    seq?: number
  ): void {
    try {
      if (!transcriptPath || !ccSessionId) {
        this.errorLogger?.warn("background agent seed: no transcript path", {
          category: "turns-lifecycle",
          sessionId: hapiSessionId,
          context: { agents: agents.map(a => a.agentId) },
        });
        return;
      }
      const { subagentsDir } = resolveTranscriptPaths({
        ccSessionId,
        transcriptPath,
      });
      const db = this.store.getRawDb();
      const latestSeq =
        seq ?? this.store.turns.getLatestTurnForSession(hapiSessionId)?.seq;
      seedExcludedBackgroundAgents({
        db,
        store: this.store.backgroundAgentUsage,
        hapiSessionId,
        namespace: this.getSession(hapiSessionId)?.namespace ?? null,
        nodeId: this.jobNode,
        subagentsDir,
        agents,
        binding:
          latestSeq === undefined
            ? NO_TURN_BINDING
            : readTurnBinding(db, hapiSessionId, latestSeq),
        onMissing: agentId =>
          this.errorLogger?.warn(
            "background agent file missing or unreadable at finalize",
            {
              category: "turns-lifecycle",
              sessionId: hapiSessionId,
              context: { agentId, subagentsDir },
            }
          ),
        onError: (agentId, error) =>
          this.errorLogger?.warn("background agent seed failed", {
            category: "turns-lifecycle",
            sessionId: hapiSessionId,
            context: {
              agentId,
              error: error instanceof Error ? error.message : String(error),
            },
          }),
      });
    } catch (error) {
      this.errorLogger?.warn("background agent seed failed", {
        category: "turns-lifecycle",
        sessionId: hapiSessionId,
        context: {
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /** The running background agents in a session's last snapshot (#4385). */
  private runningBackgroundAgents(sessionId: string): BackgroundAgentEntry[] {
    return (
      this.sessionCache.getSession(sessionId)?.backgroundAgents?.agents ?? []
    ).filter(a => a.status === "running");
  }

  /**
   * Issue #4385 fix round 1: a session that ends (or expires) while agents run
   * drops its snapshot with no completion tick. Record those agents from their
   * files as they are now; a later completion write still REPLACES the row.
   */
  private recordAgentsOfEndedSession(
    sessionId: string,
    agents: BackgroundAgentEntry[]
  ): void {
    if (agents.length === 0) return;
    if (this.sessionCache.getSession(sessionId)?.backgroundAgents) return;
    this.recordAgentsSoon(sessionId, agents);
  }

  /**
   * #4936: persist the durable in-thread STOP notice for an API spend cap / a
   * user-set spend limit (written by `SpendLimitNoticeObserver`). A
   * `role:"agent"` event record — never enqueued to Claude.
   */
  persistSpendLimitNotice(
    sessionId: string,
    opts: Parameters<MessageService["persistSpendLimitNotice"]>[1]
  ): void {
    this.messageService.persistSpendLimitNotice(sessionId, opts);
  }

  /**
   * #3563: THE single session-keyed orphaned-grant check, called from every
   * terminal signal (the `rateLimited` rising edge above, the `api-error`
   * observer, `orphanTrackedTurnsForSession`, session close, and the
   * `orphanGrantStep` FinalizeStep on abort). For each recorded mint it re-checks
   * the grant file BY NONCE and, on a live match, persists a `grant-orphaned`
   * NOTICE through #3579's `persistGateNotice` surface — then DROPS the record
   * (the dedup invariant that makes the overlapping triggers post exactly once).
   * Synchronous + fail-open. Posts NO agent-directed message and never
   * mints/consumes a grant (R5) — the notice is a `role:"agent"` event record,
   * NOT a `role:"user"` message `apiSession` would enqueue. #7998: a held
   * database keeps the notice alone, never the look: a later look could answer
   * otherwise (the grant is used by then, or a clean end dropped its record).
   */
  checkOrphanGrant(sessionId: string): void {
    runOrphanGrantCheck(sessionId, {
      readMintRecords: sid => this.orphanGrantStore.read(sid),
      dropRecord: (sid, nonce) => this.orphanGrantStore.dropByNonce(sid, nonce),
      persistNotice: (sid, params) => {
        const notice = {
          hookId: APPROVAL_TOKEN_HOOK_ID,
          code: "grant-orphaned",
          params,
          at: new Date().toISOString(),
        };
        // Also with nothing owed: refused after 5 s, it would be dropped for good.
        if (this.keepFor(sid)) {
          this.keepMore(sid).lostApprovals.push(notice);
        } else this.messageService.persistGateNotice(sid, notice);
      },
      log: (message, context) => this.errorLogger?.info(message, context),
    });
  }

  /**
   * #3563 (R3 bind-first): on a CLEAN turn end, drop any mint record the finalized
   * turn opened AT OR AFTER (a token queued into a PRE-EXISTING turn is kept — the
   * token-bearing turn has not opened yet). Called by the `orphanGrantStep`
   * FinalizeStep with the finalized turn's resolved `started_at_ms`.
   */
  dropOrphanRecordsForCleanTurn(
    sessionId: string,
    startedAtMs: number | null
  ): void {
    if (startedAtMs != null)
      this.orphanGrantStore.dropOpenedAtOrAfter(sessionId, startedAtMs);
  }

  /** #3563: cheap probe for the FinalizeStep's common-case early-out. */
  hasOrphanRecords(sessionId: string): boolean {
    return this.orphanGrantStore.has(sessionId);
  }

  /** #3563: drop all mint records for a removed session (store hygiene). */
  forgetOrphanRecords(sessionId: string): void {
    this.orphanGrantStore.dropSession(sessionId);
  }

  /**
   * Issue #1509 (G1 + G2): detect a session silently running a downgraded /
   * below-entitlement model and, ONCE per session, (G1) record the anomaly in
   * error_logs and (G2) inject a halt-and-report notice the session sees on its
   * next turn. Fired from handleSessionAlive because resolvedModel /
   * contextWindowTokens are unknown until the first assistant turn.
   *
   * Detection + surfacing only: remediation (pinning the entitled model at
   * spawn) is owned by #1506.
   */
  private checkModelDowngrade(sessionId: string): void {
    if (this.downgradeNotified.has(sessionId)) return;
    const session = this.sessionCache.getSession(sessionId);
    if (!session || !isSessionModelDowngraded(session)) return;
    // #6113: right after a menu switch the record still names the old model.
    if (this.sessionCache.isModelSwitchUnsettled(sessionId)) return;

    // Mark BEFORE side effects so a throw below cannot cause a re-notify loop.
    this.downgradeNotified.add(sessionId);

    // #7998: what was seen now is what the notice says, also when it waits.
    const { metadata, resolvedModel, contextWindowTokens, modelMode } = session;
    const seen = { metadata, resolvedModel, contextWindowTokens, modelMode };
    const kept = this.keepFor(sessionId);
    if (kept) kept.smallerModel = seen;
    else this.announceModelDowngrade(sessionId, seen);
  }

  /** The three notices (G1 to G3) of the smaller model that was `seen`. */
  private announceModelDowngrade(sessionId: string, seen: SeenModel): void {
    const account = seen.metadata?.claudeAccount;
    // G1 — record the anomaly once in error_logs (category "model-downgrade").
    this.errorLogger?.warn(
      `Model downgrade: session ${sessionId} bound to ${account?.planLabel ?? "a Max account"} resolved to ${seen.resolvedModel ?? "an unknown model"} (contextWindowTokens=${seen.contextWindowTokens ?? "n/a"}) — below entitlement. See issue #1509 / #1506.`,
      {
        category: "model-downgrade",
        sessionId,
        context: {
          resolvedModel: seen.resolvedModel ?? null,
          contextWindowTokens: seen.contextWindowTokens ?? null,
          modelMode: seen.modelMode ?? null,
          subscriptionType: account?.subscriptionType ?? null,
          planLabel: account?.planLabel ?? null,
        },
      }
    );

    // G2 — inject a halt-and-report notice (delivered on the session's next turn).
    // #3124: stamp a programmatic origin so this server-injected notice bypasses
    // UserPromptSubmit-class message hooks (was defaulting to "webapp").
    void this.messageService
      .sendMessage(sessionId, {
        text: MODEL_DOWNGRADE_NOTICE,
        sentFrom: "system-notice",
      })
      .catch((err: unknown) => {
        this.errorLogger?.warn(
          `Failed to inject downgrade notice into session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          { category: "model-downgrade", sessionId }
        );
      });

    // G3 — out-of-band escalation (issue #1883). Fires under the same
    // `downgradeNotified` dedupe (marked above), so exactly once per session per
    // process; R12's restart-survivable cooldown guards re-escalation across
    // restarts. Additive — G1 + G2 above are unchanged (R3, Fallback Preservation).
    this.escalateSessionFatalCondition(sessionId, seen, "model-downgrade");
    // Phase 2 (issue #1883) — config-gated auto-abort, DEFAULT OFF (R7). No-op
    // unless BOTH the env switch and the settings flag are on.
    this.maybeAutoAbortOnSessionFatal(sessionId, "model-downgrade");
  }

  /**
   * Issue #1883 (G3, R1/R5/R6/R10) — escalate a session-fatal condition to the
   * user OUT-OF-BAND, independent of the impaired session's own message relay.
   * No-ops silently when no notifier is wired (G1+G2 already cover — Fallback
   * Preservation Rule). Never throws into the sync loop (R4 fail-open).
   */
  private escalateSessionFatalCondition(
    sessionId: string,
    seen: SeenModel,
    reason: SessionFatalReason
  ): void {
    if (!this.notifier) return; // G3 not wired → G1+G2 cover.
    const session = this.sessionCache.getSession(sessionId);
    if (!session) return;
    // R12 — suppress if we escalated this (session, reason) within the cooldown
    // window (persisted in error_logs, survives restart).
    if (this.sessionFatalEscalationOnCooldown(sessionId, reason)) return;

    const then = { ...session, ...seen };
    const { subject, body } = buildEscalationPayload(then, reason);
    void this.notifier
      .notify(subject, body)
      .then(result => {
        // R12 anchor + audit: persist regardless of delivery so a repeated
        // failure on a crash loop still cools down (pager-spam guard).
        this.recordSessionFatalEscalation(sessionId, reason, result.delivered);
        if (!result.delivered) {
          // R4 — all notify-pm tiers failed / script absent → error_logs, continue.
          this.errorLogger?.warn(
            `G3 session-fatal escalation not delivered for session ${sessionId} (${reason}) — notify-pm reported no delivered tier.`,
            {
              category: SESSION_FATAL_ESCALATION_CATEGORY,
              sessionId,
              context: { reason, delivered: false },
            }
          );
        }
      })
      .catch((err: unknown) => {
        // R4 — a notify failure must NEVER throw into the sync loop.
        this.errorLogger?.warn(
          `G3 session-fatal escalation threw for session ${sessionId} (${reason}): ${err instanceof Error ? err.message : String(err)}`,
          {
            category: SESSION_FATAL_ESCALATION_CATEGORY,
            sessionId,
            context: { reason, delivered: false },
          }
        );
      });
  }

  /**
   * Issue #1883 (R12) — has this (session, reason) been escalated within the
   * cooldown window? Reads the persisted anchors from error_logs, so it survives
   * a server restart. Fail-open toward escalating: a store hiccup must never
   * swallow a session-fatal (returns false → escalate).
   */
  private sessionFatalEscalationOnCooldown(
    sessionId: string,
    reason: SessionFatalReason
  ): boolean {
    try {
      const since = Date.now() - SESSION_FATAL_ESCALATION_COOLDOWN_MS;
      const rows = this.store.errorLogs.getEntries({
        category: SESSION_FATAL_ESCALATION_CATEGORY,
        sessionId,
        startTime: since,
        limit: 10,
      });
      return rows.some(row => {
        if (!row.context) return false;
        try {
          return (
            (JSON.parse(row.context) as { reason?: string }).reason === reason
          );
        } catch {
          return false;
        }
      });
    } catch {
      return false; // fail-open: never block an escalation on a store error.
    }
  }

  /**
   * Issue #1883 (R12) — persist the cooldown anchor + audit row. Best-effort;
   * runs in the notify `.then()` (off the synchronous socket path). Never throws.
   */
  private recordSessionFatalEscalation(
    sessionId: string,
    reason: SessionFatalReason,
    delivered: boolean
  ): void {
    try {
      this.store.errorLogs.createEntry({
        severity: "info",
        category: SESSION_FATAL_ESCALATION_CATEGORY,
        source: "server",
        message: `G3 session-fatal escalation for session ${sessionId} (${reason}) — delivered=${delivered}.`,
        sessionId,
        context: JSON.stringify({ reason, delivered, event: "escalation" }),
      });
    } catch {
      // Best-effort cooldown anchor + audit; never throw into the sync loop.
    }
  }

  /**
   * Issue #1883 (Phase 2, R7/R8/R9) — config-gated auto-abort with four
   * structural guards; fail-safe is NO abort. DEFAULT OFF: the Phase-1 escalation
   * notifies the user, who decides whether to pause/abort.
   */
  private maybeAutoAbortOnSessionFatal(
    sessionId: string,
    reason: SessionFatalReason
  ): void {
    // Guard 1 — dual gate, default OFF. The env switch is `=== "1"` (NOT `!== "0"`),
    // inverted to default-OFF; the settings flag must ALSO be on (R7/R8).
    if (process.env.HAPI_SESSION_FATAL_ABORT_ENABLED !== "1") return;
    if (!this.sessionFatalAutoAbortEnabled) return;
    // Guard 4 (dedupe, cheap check) — already aborted? skip. The mark itself
    // happens BELOW, right before the abort RPC.
    if (this.abortedSessions.has(sessionId)) return;
    // Guard 2 (same-session binding) — only the exact sessionId the detector
    // fired; never iterate sessions. Guard 3 (abort-time predicate re-check,
    // load-bearing) — a session that recovered between detection and abort is
    // NOT aborted. Only "model-downgrade" is wired; the predicate is the exported
    // pure `isSessionModelDowngraded`.
    const session = this.sessionCache.getSession(sessionId);
    if (
      reason === "model-downgrade" &&
      (!session || !isSessionModelDowngraded(session))
    ) {
      return;
    }
    // #7405 R6: the session-fatal auto-abort skips a protected seat.
    if (seatIsGuarded(session)) {
      logProtectedSeat(
        this.errorLogger,
        session!,
        "session-fatal-abort",
        "warn"
      );
      return;
    }
    // Mark BEFORE the abort RPC (mirror checkModelDowngrade's "mark before side
    // effects" order) so a throw cannot re-abort.
    this.abortedSessions.add(sessionId);
    // `abortSession` is a turn-interrupt (rpcGateway "abort" RPC), NOT a kill —
    // "stop the burning turn". It throws when no socket is registered, hence the
    // mandatory `.catch()` (fail-open; R9 tolerates a throwing abort RPC).
    // #4193: the `session-fatal` origin, so the thread does not blame the user.
    void this.abortSession(sessionId, "session-fatal").catch((err: unknown) => {
      this.errorLogger?.warn(
        `Phase 2 auto-abort failed for session ${sessionId} (${reason}): ${err instanceof Error ? err.message : String(err)}`,
        {
          category: SESSION_FATAL_ESCALATION_CATEGORY,
          sessionId,
          context: { reason, phase: "auto-abort" },
        }
      );
    });
  }

  /**
   * #6550: set the harness-signal config read from the server's env
   * (`readHarnessSignalConfig`). Until this is called every detector reads as
   * on with the default thresholds. Each warning is logged once here.
   */
  setHarnessSignalConfig(
    config: HarnessSignalConfig & { warnings?: readonly string[] }
  ): void {
    const { warnings, ...rest } = config;
    this.harnessSignalConfig = rest;
    for (const warning of warnings ?? []) {
      console.warn(`[harness-signals] ${warning}`);
      this.errorLogger?.warn(`Harness signals: ${warning}`, {
        category: "harness-signal-config",
      });
    }
  }

  /**
   * #6550: the one authority for a launcher's harness signal (`POST
   * /cli/sessions/:id/harness-signals`). Dedupes, counts the compaction storm,
   * writes the typed chat notice (never a `role:"user"` record, R8), raises one
   * user notification per condition and writes the error-log row under the
   * condition's own category. Fail-open: a fault logs one warn and never throws.
   */
  handleHarnessSignal(
    sessionId: string,
    namespace: string,
    signal: HarnessSignal
  ): { accepted: boolean; reason?: string } {
    try {
      if (signal.kind === "compaction") {
        return this.handleCompactionSignal(sessionId, namespace, signal);
      }
      return this.handleModelSignal(sessionId, namespace, signal);
    } catch (err) {
      console.warn(
        `[harness-signals] ${signal.kind} for session ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return { accepted: false, reason: "error" };
    }
  }

  private handleModelSignal(
    sessionId: string,
    namespace: string,
    signal: Extract<
      HarnessSignal,
      { kind: "unrecognized-model" | "model-mismatch" }
    >
  ): { accepted: boolean; reason?: string } {
    const config = this.harnessSignalConfig;
    const on =
      signal.kind === "unrecognized-model"
        ? config.unrecognizedModel
        : config.modelMismatch;
    // 1. The condition's kill switch.
    if (!on) return { accepted: false, reason: "disabled" };
    // 2. Charset (the route's schema checks it too) and the per-session cap (R12).
    const models =
      signal.kind === "unrecognized-model"
        ? [signal.model]
        : [signal.launchedModel, signal.reportedModel];
    if (!models.every(m => HARNESS_MODEL_ID_PATTERN.test(m))) {
      return { accepted: false, reason: "invalid-model" };
    }
    const dedupeKey =
      signal.kind === "unrecognized-model"
        ? `unrecognized-model:${signal.model}`
        : `model-mismatch:${signal.launchedModel}->${signal.reportedModel}`;
    let keys = this.harnessModelKeys.get(sessionId);
    if (!keys) {
      keys = new Set();
      this.harnessModelKeys.set(sessionId, keys);
    }
    if (!keys.has(dedupeKey)) {
      if (keys.size >= HARNESS_MODEL_KEYS_PER_SESSION_MAX) {
        return { accepted: false, reason: "model-key-cap" };
      }
      keys.add(dedupeKey);
    }
    // 3. In-memory dedupe; not marked until the notice is shown (step 6).
    const notified = this.harnessModelNotified.get(sessionId);
    if (notified?.has(dedupeKey))
      return { accepted: false, reason: "duplicate" };
    // 4. Restart dedupe through the error log (fail-open toward the notice).
    const category = signal.kind;
    if (this.harnessModelRowExists(sessionId, category, dedupeKey)) {
      this.markHarnessModelNotified(sessionId, dedupeKey);
      return { accepted: false, reason: "duplicate" };
    }
    // 5. The notice, then the bell row. A throw here marks nothing, so a later
    //    signal retries.
    let text: string;
    let notification: ProducerNotification;
    if (signal.kind === "unrecognized-model") {
      text = formatUnrecognizedModelNotice(signal.model);
      const querySource =
        signal.querySource && signal.querySource !== "repl_main_thread"
          ? signal.querySource
          : undefined;
      if (querySource) text = `${text} (query source: ${querySource})`;
      this.messageService.persistHarnessNotice(sessionId, {
        variant: "unrecognized-model",
        text,
        model: signal.model,
        ...(signal.querySource !== undefined
          ? { querySource: signal.querySource }
          : {}),
      });
      notification = unrecognizedModelNotification({
        sessionId,
        text,
        model: signal.model,
        querySource: signal.querySource,
        launcher: signal.launcher,
      });
    } else {
      text = formatModelMismatchNotice(
        signal.launchedModel,
        signal.reportedModel
      );
      this.messageService.persistHarnessNotice(sessionId, {
        variant: "model-mismatch",
        text,
        launchedModel: signal.launchedModel,
        reportedModel: signal.reportedModel,
      });
      notification = modelMismatchNotification({
        sessionId,
        text,
        launchedModel: signal.launchedModel,
        reportedModel: signal.reportedModel,
        launcher: signal.launcher,
      });
    }
    this.notifyUser({ ...notification, namespace });
    // 6. Only now: mark, then write the row (D6: warn). A repeat is the right
    //    side to fail on, never a lost notice (remediation item 8).
    this.markHarnessModelNotified(sessionId, dedupeKey);
    const written = this.errorLogger?.log("warn", text, {
      category,
      sessionId,
      namespace,
      context: {
        dedupeKey,
        ...(signal.kind === "unrecognized-model"
          ? { model: signal.model, querySource: signal.querySource ?? null }
          : {
              launchedModel: signal.launchedModel,
              reportedModel: signal.reportedModel,
            }),
        launcher: signal.launcher ?? null,
      },
    });
    if (written === false) {
      console.debug(
        `[harness-signals] ${category} row for ${sessionId} was rate-limited; a repeat after a restart is possible (named limit L10)`
      );
    }
    return { accepted: true };
  }

  private markHarnessModelNotified(sessionId: string, dedupeKey: string): void {
    let notified = this.harnessModelNotified.get(sessionId);
    if (!notified) {
      notified = new Set();
      this.harnessModelNotified.set(sessionId, notified);
    }
    notified.add(dedupeKey);
  }

  private harnessModelRowExists(
    sessionId: string,
    category: string,
    dedupeKey: string
  ): boolean {
    try {
      const rows = this.store.errorLogs.getEntries({
        category,
        sessionId,
        source: "server",
        limit: 200,
      });
      return rows.some(row => {
        if (!row.context) return false;
        try {
          return (
            (JSON.parse(row.context) as { dedupeKey?: unknown }).dedupeKey ===
            dedupeKey
          );
        } catch {
          return false;
        }
      });
    } catch {
      return false; // fail-open toward showing the notice.
    }
  }

  private handleCompactionSignal(
    sessionId: string,
    namespace: string,
    signal: Extract<HarnessSignal, { kind: "compaction" }>
  ): { accepted: boolean; reason?: string } {
    const config = this.harnessSignalConfig;
    if (!config.compactionStorm) return { accepted: false, reason: "disabled" };
    const result = this.compactionStormTracker.record(
      sessionId,
      signal.compactions,
      Date.now()
    );
    if (!result.fire) return { accepted: true };
    const compactions = result.compactions.map(c => ({
      at: c.at,
      preTokens: c.preTokens ?? null,
      postTokens: c.postTokens ?? null,
    }));
    const text = compactionStormText({
      compactions,
      windowMs: config.windowMs,
    });
    this.messageService.persistHarnessNotice(sessionId, {
      variant: "compaction-storm",
      text,
      compactions,
      windowMs: config.windowMs,
    });
    // D2 option 1: one user notification per episode, no operator page.
    this.notifyUser({
      ...compactionStormNotification({
        sessionId,
        compactions,
        windowMs: config.windowMs,
      }),
      namespace,
    });
    // FR-1 (F2): open the episode only now, as the model path marks its key
    // only after the notice; a throw above leaves it closed, so the CLI's
    // retry of the 503 fires the storm again instead of losing it.
    this.compactionStormTracker.openEpisode(sessionId);
    this.errorLogger?.warn(text, {
      category: "compaction-storm",
      sessionId,
      namespace,
      context: {
        count: compactions.length,
        windowMs: config.windowMs,
        compactions,
        launcher: signal.launcher ?? null,
      },
    });
    return { accepted: true };
  }

  /** Issue #1905: refresh the in-memory ceiling-guard config (startup + each
   *  `PUT /preferences/ceiling-guard`). Read synchronously by the turn-finalize
   *  check, so it must never require disk I/O on the hot path. */
  setCeilingGuardConfig(config: CeilingGuardConfig): void {
    this.ceilingGuardConfig = config;
  }

  /** Issue #1905: inject the G2 in-app surfacing dep (the web push service) for a
   *  ceiling breach. Called once post-construction (built alongside the engine in
   *  index.ts). An absent key leaves the current dep unchanged. The G3 out-of-band
   *  notice uses the shared #1883 `Notifier` ({@link setNotifier}). */
  setCeilingGuardDeps(deps: {
    pushService?: Pick<PushService, "sendToNamespace"> | null;
  }): void {
    if (deps.pushService !== undefined) {
      this.ceilingGuardPushService = deps.pushService;
    }
  }

  /**
   * #2503 (design B, B1): called after every successful non-null link write,
   * with the new `{repo, number}`, the session id and the previous link (read
   * before the write). Every local link write converges on
   * {@link updateSessionLinkedIssue} (the `/api` local branch, the owning
   * node's federation receiver, the `/cli` PUT), so this one seam covers them
   * all. Wired in index.ts to the workflow reconcile trigger. Null removes it.
   */
  private linkedIssueListener: LinkedIssueListener | null = null;

  setLinkedIssueListener(listener: LinkedIssueListener | null): void {
    this.linkedIssueListener = listener;
  }

  /**
   * Issue #1905 / #5254: the runaway-session ceiling guard — the direct sibling
   * of {@link checkModelDowngrade}. Fired at the turn-finalize seam via the
   * `ceilingGuardStep` FinalizeStep (PUBLIC because the step invokes it from
   * outside the class). A thin gather → evaluate → de-dupe → act orchestrator;
   * the decision is the pure `ceilingGuardEvaluator`.
   *
   *   - Gather: cumulative totals (`v_session_totals`), trailing-60-minute turns
   *     and uncached tokens (`turns.started_at_ms`, R1), and the denormalized
   *     `sessions.last_operator_message_at` (R2 — never a `messages` scan, R7).
   *   - Ceilings: global config < `roleOverrides[metadata.sessionRole]` <
   *     `metadata.ceilingOverride`. A role profile is also written durably into
   *     the session's override on first sight (R3) so `GET /api/sessions/:id`
   *     shows it.
   *   - Gate (R2): with an operator message inside the window a breach is
   *     recorded as `suppressed-operator-active` — no stop, no page.
   *   - De-dupe (R4): persisted in `ceiling_breaches`, so a hub restart cannot
   *     re-fire. A cumulative dimension fires once per (session, dimension,
   *     ceiling value) — raising the ceiling, or reconnecting a stopped session,
   *     is sanction; a rate dimension fires once per window.
   *   - Act: G1 log, G2/G3 surfacing, hard stop — exactly as #1905.
   *
   * FULLY FAIL-OPEN (R9 of #1905): the whole body is wrapped so a config/query/
   * escalation/kill fault can NEVER block, stall, or crash a session (the step
   * wraps it too). Lag semantics (K4 / 1905-9): the check runs before
   * `enqueueFinalizeTurn`, so token figures reflect turns through N−1;
   * `turn_count` and the rolling turn count have NO lag (the row is inserted at
   * turn:open).
   */
  checkSessionCeilings(sessionId: string): void {
    try {
      const config = this.ceilingGuardConfig;
      if (!config.enabled) return;

      const session = this.sessionCache.getSession(sessionId);
      const role = session?.metadata?.sessionRole;
      const roleOverride = role ? config.roleOverrides[role] : undefined;
      const sessionOverride = session?.metadata?.ceilingOverride;
      if (roleOverride && sessionOverride === undefined) {
        this.seedRoleCeilingOverride(sessionId, roleOverride);
      }

      const totals = this.store.turns.getSessionTotals(sessionId);
      if (!totals) return; // no turns yet → nothing to meter

      const now = Date.now();
      const windowStart = now - CEILING_RATE_WINDOW_MS;
      const effective = resolveEffectiveCeilings(
        config,
        roleOverride,
        sessionOverride
      );
      // #1905 R1: uncached = non-cache input + output ONLY; cache reads/writes
      // are not spend-equivalent and are excluded (no false positive, R5).
      const uncached = (totals.totalTokIn ?? 0) + (totals.totalTokOut ?? 0);
      const rolling = this.store.turns.getRollingUsage(sessionId, windowStart);
      const lastOperatorAt =
        this.store.sessions.getLastOperatorMessageAt(sessionId);

      const { breaches, operatorActive } = evaluateCeilings({
        now,
        effective,
        totals: {
          uncached,
          turnCount: totals.turnCount,
          totalCost: totals.totalCost,
        },
        rolling,
        lastOperatorAt,
      });
      if (breaches.length === 0) return;

      // R4: the first breached dimension (fixed order) not already acted on.
      const dedupeKey = (b: CeilingBreach) =>
        b.kind === "cumulative"
          ? { ceiling: b.ceiling }
          : { sinceMs: windowStart };
      const breach = breaches.find(
        b =>
          !this.store.turns.findCeilingBreach(sessionId, b.dimension, {
            ...dedupeKey(b),
            actions: CEILING_FIRED_ACTIONS,
          })
      );
      if (!breach) return;

      const { dimension, value, ceiling } = breach;
      const context = {
        dimension,
        kind: breach.kind,
        uncached,
        iterations: totals.turnCount,
        cost: totals.totalCost,
        turnsLastHour: rolling.turns,
        uncachedTokensLastHour: rolling.uncached,
        lastOperatorAt,
        ceilTok: effective.uncachedTokenCeiling,
        ceilIter: effective.iterationCeiling,
        ceilCost: effective.costUsdCeiling,
        ceilTurnsPerHour: effective.turnsPerHourCeiling,
        ceilUncachedPerHour: effective.uncachedTokensPerHourCeiling,
        hardStop: effective.hardStop,
      };
      const record = (
        action: CeilingBreachAction,
        b: CeilingBreach = breach
      ): void => {
        this.store.turns.recordCeilingBreach({
          hapiSessionId: sessionId,
          kind: b.kind,
          dimension: b.dimension,
          value: b.value,
          ceiling: b.ceiling,
          action,
          occurredAtMs: now,
        });
      };

      // R2: an operator message inside the window sanctions the session —
      // record it once (same de-dupe keys) and do nothing else.
      if (operatorActive) {
        const alreadySuppressed = this.store.turns.findCeilingBreach(
          sessionId,
          dimension,
          { ...dedupeKey(breach), actions: ["suppressed-operator-active"] }
        );
        if (alreadySuppressed) return;
        record("suppressed-operator-active");
        this.errorLogger?.info(
          `Ceiling guard: session ${sessionId} crossed its ${dimension} ceiling ` +
            `(${value}/${ceiling}) with an operator active in the last hour — ` +
            `not stopping (issue #5254).`,
          {
            category: "ceiling-breach",
            sessionId,
            context: { ...context, operatorActive: true },
          }
        );
        return;
      }

      // Record BEFORE side effects (the #1905 "mark first" rule) so a throwing
      // side effect below cannot cause a re-notify / re-archive loop. A failed
      // write throws into the catch — fail-open, the next turn retries.
      const hardStop = effective.hardStop;
      const fired: CeilingBreachAction = hardStop ? "hard-stop" : "notify";
      record(fired);
      // #5254 AC3: one stop sanctions EVERY dimension breached at that moment.
      // Recording only the first would let a session past two ceilings be
      // stopped again on the second one after the operator reconnects it and
      // goes idle for an hour.
      for (const other of breaches) {
        if (other === breach) continue;
        const alreadyFired = this.store.turns.findCeilingBreach(
          sessionId,
          other.dimension,
          { ...dedupeKey(other), actions: CEILING_FIRED_ACTIONS }
        );
        if (!alreadyFired) record(fired, other);
      }

      // G1 — record the anomaly once in error_logs (category "ceiling-breach").
      this.errorLogger?.warn(
        `Ceiling guard: session ${sessionId} crossed its ${dimension} ceiling ` +
          `(${value}/${ceiling}) — ${hardStop ? "hard-stopping" : "notifying (hardStop off)"} ` +
          `(issue #1905).`,
        {
          category: "ceiling-breach",
          sessionId,
          context: { ...context, operatorActive: false },
        }
      );

      // G2 — out-of-band surfacing (Path B; #1883 not yet landed). Independent of
      // the impaired session (R3). TODO(#1883): re-wire to
      // escalateSessionFatalCondition (a `reason` discriminator) when it lands.
      this.surfaceCeilingBreach(
        session ?? null,
        sessionId,
        dimension,
        value,
        ceiling,
        hardStop
      );

      // G3 — terminal hard-stop (K3, 1905-1): reap window B so the tmux-launcher
      // `claude` in `hapimatic-remote` stops burning tokens. `preserveForReconnect`
      // is DELIBERATELY OMITTED so a ceiling-stopped session is NOT resurrectable
      // via the zombie-reconnect path (X-4) — this mirrors the watchdog terminal
      // force-kill (syncEngine ~:441), NOT the manual UI archive (which passes
      // both flags). Fail-open `.catch()` (archiveSession async-throws on no-socket).
      // #7405 R6: on a protected seat the hard-stop logs instead of archiving.
      const ceilingSeat = this.sessionCache.getSession(sessionId);
      if (hardStop && seatIsGuarded(ceilingSeat)) {
        logProtectedSeat(
          this.errorLogger,
          ceilingSeat!,
          "ceiling-hard-stop",
          "warn"
        );
      } else if (hardStop) {
        void this.archiveSession(sessionId, { reapRemoteWindow: true }).catch(
          err =>
            this.errorLogger?.warn(
              `Ceiling guard: archiveSession failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
              { category: "ceiling-breach", sessionId }
            )
        );
      }
    } catch (err) {
      // R9 fail-open: a guard fault must never disturb the session path.
      this.errorLogger?.warn(
        `Ceiling guard check failed for ${sessionId} (degraded): ${err instanceof Error ? err.message : String(err)}`,
        { category: "ceiling-breach", sessionId }
      );
    }
  }

  /**
   * Issue #5254 R3: write a role's ceiling profile into the session's own
   * `metadata.ceilingOverride` (the same version-checked writer as the PUT
   * route) so the override is durable and visible on `GET /api/sessions/:id`.
   * One attempt per session per process while it succeeds; a failed write
   * (a throw, or the writer returning `false`) is logged and un-marked so the
   * next check retries, and the in-memory overlay still applies meanwhile.
   */
  private seedRoleCeilingOverride(
    sessionId: string,
    profile: CeilingGuardConfigPatch
  ): void {
    if (this.roleOverrideSeeded.has(sessionId)) return;
    this.roleOverrideSeeded.add(sessionId);
    const failed = (why: string): void => {
      // Un-mark so the next check retries the write.
      this.roleOverrideSeeded.delete(sessionId);
      this.errorLogger?.warn(
        `Ceiling guard: could not write the role ceiling override for ${sessionId}: ${why}`,
        { category: "ceiling-breach", sessionId }
      );
    };
    void this.updateSessionCeilingOverride(sessionId, { ...profile })
      .then(ok => {
        if (!ok)
          failed("metadata write refused (session gone or version conflict)");
      })
      .catch(err => failed(err instanceof Error ? err.message : String(err)));
  }

  /**
   * Issue #1905: surface a ceiling breach — G2 a web push to the session's
   * namespace (the StallWatchdog precedent) PLUS G3 an out-of-band operator page
   * through the shared #1883 `Notifier` (the notify-pm cascade). Both fail-open.
   */
  private surfaceCeilingBreach(
    session: Session | null,
    sessionId: string,
    dimension: string,
    value: number | null,
    ceiling: number | null,
    hardStop: boolean
  ): void {
    const name = session?.metadata?.name ?? sessionId.slice(0, 8);
    const ns = session?.namespace ?? "default";
    // #5254: word the notice by the action — a notify-only breach (hardStop
    // off) leaves the session running, so it must not claim a stop.
    const title = hardStop
      ? "Runaway guard: session hard-stopped"
      : "Runaway guard: session over its ceiling (still running)";
    const body = hardStop
      ? `${name} crossed its ${dimension} ceiling (${value}/${ceiling}) and was ` +
        `hard-stopped by the runaway guard.`
      : `${name} crossed its ${dimension} ceiling (${value}/${ceiling}). hardStop ` +
        `is off, so the runaway guard did not stop it.`;

    // #4921: the push is titled by the session; the breach is the body.
    void this.ceilingGuardPushService
      ?.sendToNamespace(
        ns,
        buildSessionPushPayload({
          kind: "ceiling-breach",
          type: "ceiling-breach",
          sessionId,
          sessionTitle: session ? getSessionName(session) : null,
          sessionEmoji: session?.emoji,
          body: `${title}: ${dimension} ${value}/${ceiling}`,
        })
      )
      .catch(err =>
        this.errorLogger?.warn(
          `Ceiling guard: push surfacing failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          { category: "ceiling-breach", sessionId }
        )
      );

    // G3 — the out-of-band operator page routes through the shared #1883
    // `Notifier` (setNotifier), so the ceiling guard adds NO second notify-pm
    // surface. The Notifier is fail-open (never rejects — R4) and no-ops when
    // unset (G1+G2 still cover); the `.catch` is belt-and-braces.
    void this.notifier
      ?.notify(title, body)
      .catch(err =>
        this.errorLogger?.warn(
          `Ceiling guard: notifier escalation failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          { category: "ceiling-breach", sessionId }
        )
      );
  }

  handleSessionEnd(payload: {
    sid: string;
    time: number;
    archived?: boolean;
    /**
     * Issue #2453 (Task 7): true when this end is the respawn archive's own end
     * (switchAccount / tokenRefreshRestart / config or model-mode restart /
     * relaunchSession / heartbeat rotation). Terminal ends (default, incl. an
     * unexpected death that reaches here WITHOUT archiveSession) auto-pause the
     * session's loops; respawns must not.
     *
     * #3478: a respawn produces a SECOND end — the dying CLI's own
     * `session-end`, which carries no flag and usually arrives first. The
     * respawn archive marks the session before its kill, and the first
     * unflagged, non-archive end consumes that mark and is treated as part of
     * the respawn (the respawned process's first heartbeat drops a mark no end
     * consumed). A respawn that never comes back — and heartbeat rotation, whose
     * old id never returns — is paused by the archive after a lost connection,
     * once its window was found ended (#7582), else by the 5-min watchdog's;
     * any loop paused anyway (a driver that sets no mark) is resumed by the
     * inactive→active edge in `handleSessionAlive`.
     */
    respawn?: boolean;
  }): void {
    // #3478: resolve the respawn decision once, for every consumer below. An
    // archive end never consumes a mark — only the dying CLI's own end does.
    const respawn =
      payload.respawn === true ||
      (!payload.archived && this.respawnMarks.consume(payload.sid));
    const endingAgents = this.runningBackgroundAgents(payload.sid);
    this.sessionCache.handleSessionEnd(payload);
    // #6559 (Task 10 item 8): a respawn keeps a pending context reset (the lane
    // still owes its next stage); only a terminal end goes to onSessionEnd. Reads
    // the `respawn` resolved above and never consumes the mark again. Both
    // respawn ends call it; onSessionRespawn is idempotent.
    try {
      if (respawn) this.contextResetHooks?.onSessionRespawn(payload.sid);
      else this.contextResetHooks?.onSessionEnd(payload.sid);
    } catch (err) {
      this.warnContextReset("session-end hook failed", payload.sid, err);
    }
    this.recordAgentsOfEndedSession(payload.sid, endingAgents);
    // #1968 (R2): auto-release this session's file claims. Covers end + archive
    // (archiveSession funnels through handleSessionEnd). Idempotent.
    // #2088: best-effort — a DB error releasing advisory claims must never break
    // core session teardown. A held database is waited for 250 ms, once: while a
    // release is owed no further end waits (#3726), and the 5 s tick settles it.
    let releasedClaims = 0;
    const waitMs = this.claimsOwed.size === 0 ? 250 : 0;
    this.claimsOwed.set(payload.sid, Date.now());
    try {
      releasedClaims = this.releaseOwedClaims(waitMs);
    } catch (err) {
      this.errorLogger?.warn(
        `Failed to release file claims on session end for ${payload.sid}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        {
          category: "sync",
          sessionId: payload.sid,
          // The row would wait for the same lock.
          persist: !isSqliteBusy(err),
        }
      );
    }
    // #1969 (R1): ONLY when this end actually released claims does the live
    // snapshot change → publish a delta so peers converge (release-wins). The
    // common no-claims session end changes nothing, so it emits nothing (avoids
    // a needless snapshot on every teardown). Best-effort (#2088) — an emit
    // failure must never break session teardown; the 15 s poll is the backstop.
    if (releasedClaims > 0) {
      try {
        this.emitFileClaimDelta();
      } catch (err) {
        this.errorLogger?.warn(
          `Failed to emit file-claim delta on session end for ${payload.sid}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { category: "sync", sessionId: payload.sid }
        );
      }
    }
    // #2453 (Task 7): auto-pause this session's bound loops on a TERMINAL end.
    // Fire-and-forget best-effort — the coupler absorbs its own failures and a
    // slow loop-cron.sh pause must never block session teardown.
    void this.loopCronCoupler?.onSessionEnd(payload.sid, respawn);
    // #3839: re-index this session's transcript for the transcript browser.
    // Fire-and-forget; a no-op until the indexer has started.
    notifyTranscriptSessionEnded(
      this.getSession(payload.sid)?.metadata?.claudeSessionId
    );
  }

  /**
   * Issue #3839: the node's default ("active") account, or null when unset or
   * the account service is not wired. A transcript resumed as a NEW session
   * binds this account explicitly — resume spawns are exempt from the daemon's
   * un-pinned account resolution (#3023), so without it they would silently
   * fall through to the host credential. Mirrors the create-session form,
   * which pre-selects the node default.
   */
  getNodeActiveAccountUuid(): string | null {
    return this.accountService?.getActiveAccount?.()?.accountUuid ?? null;
  }

  /**
   * Issue #3839 (D28): restore a soft-deleted worktree on `machineId` to its
   * original recorded path (the `recover-worktree` machine RPC). Thin facade —
   * the route layer holds a SyncEngine, not the private RpcGateway.
   */
  recoverWorktree(
    machineId: string,
    originalPath: string
  ): Promise<RecoverWorktreeRpcResult> {
    return this.rpcGateway.recoverWorktree(machineId, originalPath);
  }

  /**
   * Issue #4450: the guarded `cleanup-idle-worktree` machine RPC behind the
   * operator `remove_worktree` route. Thin facade, like `recoverWorktree`.
   */
  cleanupIdleWorktree(
    machineId: string,
    info: Parameters<RpcGateway["cleanupIdleWorktree"]>[1]
  ): ReturnType<RpcGateway["cleanupIdleWorktree"]> {
    return this.rpcGateway.cleanupIdleWorktree(machineId, info);
  }

  /**
   * #1443: expose orphan state so route-layer delete gates can bypass the
   * active-check. Routes hold a SyncEngine (not a SessionCache) and the
   * orphan flag lives only in SessionCache.orphanedSessions (not on the wire
   * Session object), so a thin delegator is the minimal exposure.
   */
  isSessionOrphaned(sessionId: string): boolean {
    return this.sessionCache.isOrphaned(sessionId);
  }

  handleMachineAlive(payload: { machineId: string; time: number }): void {
    this.machineCache.handleMachineAlive(payload);
  }

  private expireInactive(): void {
    const running = new Map<string, BackgroundAgentEntry[]>();
    for (const session of this.sessionCache.getSessions()) {
      const agents = this.runningBackgroundAgents(session.id);
      if (agents.length > 0) running.set(session.id, agents);
    }
    this.sessionCache.expireInactive();
    for (const [sessionId, agents] of running) {
      this.recordAgentsOfEndedSession(sessionId, agents);
    }
    this.machineCache.expireInactive();
    this.settleOwedClaims();
    this.settleKept();
  }

  /**
   * #7998: where to keep what this session would write now, or null: write it.
   * Once something is kept, what follows joins it, so that nothing older is
   * written after something newer.
   */
  private keepFor(sessionId: string): KeptWrites | null {
    const kept = this.kept.get(sessionId);
    if (kept) return kept;
    // With nothing owed as well: the end of an idle session with an agent.
    const held = this.sessionCache.isHeldBack(sessionId);
    if (!held && this.lock() !== "held") return null;
    return this.keepMore(sessionId);
  }

  private keepMore(sessionId: string): KeptWrites {
    const kept: KeptWrites = this.kept.get(sessionId) ?? {
      lostApprovals: [],
      agents: new Map(),
    };
    this.kept.set(sessionId, kept);
    return kept;
  }

  /** A read, which no lock holds up; a failure costs the caller nothing. */
  private latestTurn(sessionId: string): TurnRow | null {
    try {
      return this.store.turns.getLatestTurnForSession(sessionId);
    } catch {
      return null;
    }
  }

  /**
   * #7998: writes what was kept, at the tick and at the hub's stop (`atStop`),
   * once the lock is seen to be free. While it is held nothing waits: the next
   * tick asks again, and at the stop a line names what is left.
   */
  private settleKept(atStop = false): void {
    let free = true;
    for (const [sid, kept] of [...this.kept]) {
      // Asked anew for each session: one that writes long gives the lock time
      // to be taken again.
      free = free && this.lock() === "free";
      const words = keptInWords(kept);
      let lost = "";
      if (!free) {
        if (atStop) lost = "the hub stops, the database is held";
      } else {
        this.kept.delete(sid);
        if (!this.sessionCache.getSession(sid)) {
          lost = "the session is removed";
        } else {
          this.writeKept(sid, kept);
          // The message hooks answer later, and by then the process is gone.
          if (atStop && kept.smallerModel && messageHooksEnabled()) {
            lost = "the hub stops, and its message may not reach the chat";
          }
        }
      }
      if (lost && words) {
        console.error(`[SyncEngine] session ${sid}: ${lost}: ${words}`);
      }
    }
  }

  /** The write lock as it is now, without a wait. */
  private lock(): "free" | "held" | "failed" {
    try {
      return this.store.turns.tryWriteLock(0) ? "free" : "held";
    } catch {
      return "failed";
    }
  }

  private writeKept(sessionId: string, kept: KeptWrites): void {
    if (kept.smallerModel) {
      this.announceModelDowngrade(sessionId, kept.smallerModel);
    }
    for (const notice of kept.lostApprovals) {
      try {
        this.messageService.persistGateNotice(sessionId, notice);
      } catch (error) {
        // The lock is taken again: the next tick.
        if (isSqliteBusy(error)) {
          this.keepMore(sessionId).lostApprovals.push(notice);
        }
        this.errorLogger?.warn(
          `The notice of a lost approval of session ${sessionId} could not be written: ${error instanceof Error ? error.message : String(error)}`,
          {
            category: "orphan-grant",
            sessionId,
            persist: !isSqliteBusy(error),
          }
        );
      }
    }
    for (const { agent, turn } of kept.agents.values()) {
      this.recordBackgroundAgentUsage(sessionId, [agent], turn);
    }
    if (kept.queue) {
      const { namespace } = this.sessionCache.getSession(sessionId) ?? {};
      if (!namespace) return;
      // `enqueue` is the one reason that lets an idle session's queue go on.
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId,
        namespace,
        reason: "enqueue",
      });
    }
  }

  /**
   * #3726: releases what ended sessions still claim; one that is back keeps
   * what it claimed since. Throws while the database is held: all stays owed.
   */
  private releaseOwedClaims(waitMs: number): number {
    return this.store.turns.withBusyTimeout(waitMs, () => {
      const claims = this.store.fileClaims;
      let released = 0;
      for (const [sid, claimedUntil] of this.claimsOwed) {
        released += claims.releaseClaimsBySession(
          sid,
          Date.now(),
          claimedUntil
        );
        this.claimsOwed.delete(sid);
      }
      return released;
    });
  }

  /** #3726: the same at the tick and at the hub's stop, without waiting. */
  private settleOwedClaims(): void {
    if (this.claimsOwed.size === 0) return;
    try {
      if (this.releaseOwedClaims(0) > 0) this.emitFileClaimDelta();
    } catch {
      // Still held: the next tick asks again.
    }
  }

  /**
   * #1968 (R5): release file claims owned by sessions no longer live. The
   * live-set uses BOTH id and tag because a claim's sessionId is client-supplied
   * and may be either. Crashed sessions are flipped inactive by expireInactive
   * (5s tick) → excluded from getActiveSessions() → their claims reaped here.
   */
  private reapOrphanedFileClaims(): void {
    // #2088: a transient bun:sqlite throw here (SQLITE_BUSY / I/O) would
    // otherwise propagate uncaught out of the 60s reaper setInterval — the
    // server process installs no uncaughtException handler, so it would crash
    // with no error_logs trail. Catch, log, and surface via the job registry
    // so a transient DB error leaves the interval (and the server) alive; stale
    // claims in an advisory monitor are cosmetic. Mirrors the try/catch-and-log
    // pattern of the sibling SyncEngine timers (e.g. checkMidnightReset).
    try {
      // #7998: never waits for the lock: what stays is found again a minute later.
      const released = this.store.turns.withBusyTimeout(0, () =>
        reapOrphanedClaims(
          this.store.fileClaims,
          liveSessionIdSet(this.getActiveSessions())
        )
      );
      // #1969 (R1/R6): the reaper released a crashed session's orphan claims →
      // the live snapshot changed, so publish a delta to drop the phantom on
      // peers. Gated on `released > 0` so a no-op 60 s tick emits nothing (the
      // anti-entropy poll already re-reconciles idle state).
      if (released > 0) this.emitFileClaimDelta();
    } catch (err) {
      if (isSqliteBusy(err)) {
        // #7998: no row, it would wait for the same lock; and not `stalled`,
        // because nothing here takes that mark off again.
        this.errorLogger?.warn(
          "The database is held: file claims of ended sessions are released at a later look",
          { category: "sync", persist: false }
        );
        try {
          // The lock can come between two sessions: tell of the first one's.
          this.emitFileClaimDelta();
        } catch {
          // The 15 s poll is the backstop.
        }
        return;
      }
      this.errorLogger?.error(`Orphan file-claim reaper tick failed`, {
        category: "sync",
        context: { error: err instanceof Error ? err.message : String(err) },
      });
      this.jobRegistry?.update("sync-file-claim-reaper", {
        status: "stalled",
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private reloadAll(): void {
    this.sessionCache.reloadAll();
    // Force all machines inactive on startup — they become active only
    // when a fresh machine-alive heartbeat arrives from the daemon.
    this.machineCache.reloadAll(true);
  }

  /**
   * Issue #6647 (Tasks 5 and 12): a runner's attach. With `runner` given and
   * identity not `off`, the attach is decided before the cache attaches and
   * recorded only after it succeeded, with no `await` between the steps (plan
   * §7). An `enforce` refusal throws `RunnerAttachRefusedError` here, before
   * the cache attach and the #6586 attach hook (R3); without `runner` nothing
   * changes.
   */
  getOrCreateSession(
    tag: string,
    metadata: unknown,
    agentState: unknown,
    namespace: string,
    runner?: { id?: string; pid?: number; startedBy?: string | null }
  ): Session {
    const identity = this.runnerIdentity;
    if (runner === undefined || identity === null || identity.mode === "off") {
      return this.sessionCache.getOrCreateSession(
        tag,
        metadata,
        agentState,
        namespace
      );
    }
    const plan = identity.attach({
      tag,
      namespace,
      runnerId: runner.id ?? null,
      pid: runner.pid ?? null,
      startedBy: runner.startedBy ?? null,
    });
    if (!plan.proceed && plan.existingSessionId !== null) {
      // The name comes from the stored row (a cache read could refresh it);
      // a failed read keeps the refusal and names the session by its id.
      let name: string | null = null;
      try {
        const meta = this.store.sessions.getSession(plan.existingSessionId)
          ?.metadata as { name?: unknown } | null | undefined;
        name = typeof meta?.name === "string" ? meta.name : null;
      } catch {
        name = null;
      }
      throw new RunnerAttachRefusedError(
        plan.refusal ?? "session-exists",
        plan.existingSessionId,
        name
      );
    }
    const session = this.sessionCache.getOrCreateSession(
      tag,
      metadata,
      agentState,
      namespace
    );
    identity.commitAttach(plan, session.id);
    return session;
  }

  getOrCreateMachine(
    id: string,
    metadata: unknown,
    daemonState: unknown,
    namespace: string
  ): Machine {
    return this.machineCache.getOrCreateMachine(
      id,
      metadata,
      daemonState,
      namespace
    );
  }

  async sendMessage(
    sessionId: string,
    payload: {
      text: string;
      localId?: string | null;
      // Programmatic-sender signal (#1234) using the canonical sentFrom
      // taxonomy (#2205, `./sentFrom`) so the AutoRecoveryService R3 predicate
      // can distinguish ALL programmatic senders (auto-recovery / watchdog /
      // heartbeat) from real user input.
      sentFrom?: SentFrom;
      // #3331: origin-class provenance (R2, ruling D6(a)) — passed straight
      // through to MessageService.sendMessage, which stamps it into
      // content.meta.origin and forwards it to the message-hook stage.
      origin?: MessageOrigin;
      // #6715 (R7): the server-only Pins answers mark, passed through.
      kind?: "pin-answers";
      // #6715 (R11): a drained message's queue record (`meta.queuedOrigin`);
      // never passed to the hook stage.
      queuedOrigin?: MessageOrigin;
      // #7669: when a drained message's words were queued or last edited (ms),
      // written as `meta.queuedAt`; see MessageService.sendMessage.
      queuedAt?: number;
      // #6452: an in-transaction record step (pins answers commit with their
      // message); see MessageService.sendMessage.
      record?: MessageRecordStep;
      // #6559: `content.meta.contextReset` — passed only by the context-reset
      // service; see MessageService.sendMessage.
      contextReset?: { armId: string };
      // #7908: which parts of the text were pasted; see
      // MessageService.sendMessage.
      pasteNote?: PasteNoteClaim;
      followedBy?: FollowingMessage;
    }
  ): Promise<SendMessageResult> {
    // #7405 Task 26 (LP-5): every send path reaches this entry; an exact
    // `/clear` to a protected seat needs the web app's confirm.
    assertMessageAllowedOnSeat(
      this.sessionCache.getSession(sessionId),
      payload.text
    );
    // #3124: forward the delivery result (a gate-class message hook can deny —
    // typed result, never a throw). Void-style callers ignore the return; the
    // web route + queue-drain paths inspect `delivered` to surface/handle a deny.
    return this.messageService.sendMessage(sessionId, payload);
  }

  /** Issue #7083: set or clear a session's folder-gone field (sweep writer). */
  setWorkingFolderMissing(
    sessionId: string,
    value: { path: string; since: number } | null,
    opts: { silent?: boolean } = {}
  ): boolean {
    return this.sessionCache.setWorkingFolderMissing(sessionId, value, opts);
  }

  /** Issue #8019: whether messages of a session wait, for the open chat. */
  setMessagesNotSaved(
    sessionId: string,
    value: { since: number; diskFull: boolean } | null
  ): boolean {
    return this.sessionCache.setMessagesNotSaved(sessionId, value);
  }

  /** #7083 R1a: last `unknown`-read warning per session (5-minute limit). */
  private readonly workingFolderUnknownWarnedAt = new Map<string, number>();

  /**
   * #7083 (ruling P8-1, C-F6): called when a send-time check clears the field,
   * so rows held under it drain even when the prompt is then gate-denied and no
   * turn follows (index.ts wires the queue drain's wake, as for the sweep).
   */
  private onWorkingFolderRestored: ((sessionId: string) => void) | null = null;

  setOnWorkingFolderRestored(fn: ((sessionId: string) => void) | null): void {
    this.onWorkingFolderRestored = fn;
  }

  /**
   * Issue #7083: read a session's working folder at send time. Only this host's
   * sessions with a folder are read. `missing` sets the field (keeping `since`)
   * and answers `{ missing: true, path }`; `present` clears it; `unknown` answers
   * `{ missing: false }` (deliver as today) and logs a warning, at most one per
   * session per 5 minutes. Never throws.
   */
  async checkWorkingFolderForSend(
    sessionId: string,
    opts: { wakeDrain?: boolean } = {}
  ): Promise<{ missing: false } | { missing: true; path: string }> {
    try {
      const session = this.sessionCache.getSession(sessionId);
      if (!session || !isThisHostSession(session)) return { missing: false };
      const path = sessionWorkingFolder(session.metadata);
      if (!path) return { missing: false };
      const read = await probeWorkingFolder(path);
      if (read.state === "missing") {
        this.sessionCache.setWorkingFolderMissing(sessionId, {
          path,
          since: Date.now(),
        });
        return { missing: true, path };
      }
      if (read.state === "present") {
        // #7083 (P8-1, C-F6): a clear wakes the drain; drainQueueHead, which
        // pops its own head, passes wakeDrain false.
        if (
          this.sessionCache.setWorkingFolderMissing(sessionId, null) &&
          opts.wakeDrain !== false
        ) {
          this.onWorkingFolderRestored?.(sessionId);
        }
        return { missing: false };
      }
      const now = Date.now();
      const last = this.workingFolderUnknownWarnedAt.get(sessionId) ?? 0;
      if (now - last >= 5 * 60_000) {
        this.workingFolderUnknownWarnedAt.set(sessionId, now);
        this.warnWorkingFolder(
          `[sync] working folder unreadable at send (${read.cause}); delivering as before: ${path}`,
          sessionId
        );
      }
      return { missing: false };
    } catch (err) {
      this.warnWorkingFolder(
        `[sync] working folder check failed; delivering as before: ${err instanceof Error ? err.message : String(err)}`,
        sessionId
      );
      return { missing: false };
    }
  }

  private warnWorkingFolder(message: string, sessionId: string): void {
    if (this.errorLogger) {
      this.errorLogger.warn(message, { category: "sync", sessionId });
    } else {
      console.warn(message);
    }
  }

  // ── Issue #1325: server-backed message queue ──────────────────────
  // Queue methods live directly on SyncEngine (not SessionCache) because
  // the queue is a peer collection to sessions — it has its own store
  // and doesn't touch in-memory Session objects. Each mutator emits a
  // `queue-changed` SyncEvent so all connected clients refetch.

  enqueueQueuedMessage(args: {
    sessionId: string;
    namespace: string;
    body: string;
    clientGeneratedId?: string | null;
    /** #6715 (R11): who queued the message (a record only). */
    origin?: MessageOrigin;
    // #7669 (R3): the times of a message that is put back after a failed send.
    // Only the two put-backs pass them; no route does.
    createdAt?: number;
    updatedAt?: number;
    /** #8229: the row a failed send took out; the two put-backs alone pass it. */
    putBack?: { id: string; position: number };
    // Issue #3235: distinguishes a genuine user enqueue (default) from the
    // #1362 send-failure re-enqueue. QueueDrainObserver level-triggers a drain
    // ONLY on reason "enqueue" — a "requeue" MUST NOT re-drain, else a failing
    // send would spin (drain → fail → requeue → drain → …).
    reason?: "enqueue" | "requeue";
  }): QueuedMessageEnqueueResult {
    // #7405 Task 26: a queued `/clear` to a protected seat is refused here,
    // when it is queued, never silently at its later delivery. Fix round 4
    // (pin-z46jxcn9th): a send-failure requeue is never refused, because the
    // message was already queued and a refusal must never remove it; on a
    // guarded seat it comes back held and no drain sends it.
    if (args.reason !== "requeue") {
      assertQueuedMessageAllowedOnSeat(
        this.sessionCache.getSession(args.sessionId),
        args.body
      );
    }
    const result = this.store.queuedMessages.enqueue(args);
    this.eventPublisher.emit({
      type: "queue-changed",
      sessionId: args.sessionId,
      namespace: args.namespace,
      reason: args.reason ?? "enqueue",
    });
    return result;
  }

  /**
   * The queued work to deliver, in order. Fix round 4 (pin-z46jxcn9th): a held
   * message (a command on a guarded seat) is not work to deliver, so it is left
   * out here; every reader that asks whether there is work or whether the seat
   * is busy reads this (the state waiter, the keep-alive, the queue depth, the
   * bulk counts). What shows, edits or removes the queue reads
   * {@link listQueueView}, so a position means the same in both.
   */
  listQueuedMessages(
    sessionId: string,
    namespace: string
  ): StoredQueuedMessage[] {
    const rows = this.store.queuedMessages.list(sessionId, namespace);
    const session = this.sessionCache.getSession(sessionId);
    if (!session || !seatIsGuarded(session)) return rows;
    return rows.filter(row => !queuedMessageHold(session, row.body));
  }

  /**
   * The whole queue as the operator sees it, in order. Fix round 4: on a
   * guarded seat each held message carries `held` (code, action, reason),
   * derived from the message and the seat at this read and never stored.
   */
  listQueueView(
    sessionId: string,
    namespace: string
  ): Array<StoredQueuedMessage & { held?: ProtectedSeatQueueHold }> {
    const rows = this.store.queuedMessages.list(sessionId, namespace);
    const session = this.sessionCache.getSession(sessionId);
    if (!session || !seatIsGuarded(session)) return rows;
    return rows.map(row => {
      const held = queuedMessageHold(session, row.body);
      return held ? { ...row, held } : row;
    });
  }

  updateQueuedMessageAt(
    sessionId: string,
    namespace: string,
    position: number,
    body: string,
    origin?: MessageOrigin
  ): StoredQueuedMessage | null {
    // Fix round 4 (pin-z46jxcn9th): an edit cannot make a queued message a
    // command on a guarded seat; an edit into plain words releases a held one.
    const session = this.sessionCache.getSession(sessionId);
    assertQueuedEditAllowedOnSeat(session, body);
    const before = this.store.queuedMessages
      .list(sessionId, namespace)
      .find(r => r.position === position);
    const released = Boolean(before && queuedMessageHold(session, before.body));
    const row = this.store.queuedMessages.updateAt(
      sessionId,
      namespace,
      position,
      body,
      origin
    );
    if (row) {
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId,
        namespace,
        // Issue #3235: an edit MUST NOT trigger a drain. Fix round 4: an edit
        // that releases a held message adds work to deliver, as an enqueue
        // does, so it wakes the drain of an idle seat.
        reason: released ? "enqueue" : "edit",
      });
    }
    return row;
  }

  removeQueuedMessageAt(
    sessionId: string,
    namespace: string,
    place: QueuePlace
  ): boolean {
    const queue = this.store.queuedMessages;
    const removed =
      typeof place === "number"
        ? queue.removeAt(sessionId, namespace, place)
        : queue.removeById(sessionId, namespace, place.id);
    if (removed) {
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId,
        namespace,
        reason: "remove", // Issue #3235: a removal MUST NOT trigger a drain.
      });
    }
    return removed;
  }

  clearQueuedMessages(sessionId: string, namespace: string): number {
    const count = this.store.queuedMessages.clear(sessionId, namespace);
    if (count > 0) {
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId,
        namespace,
        reason: "remove", // Issue #3235: a bulk clear is a removal — no drain.
      });
    }
    return count;
  }

  /**
   * #7526: whether a process is there to take a message. Without one it would go
   * into the chat with nobody to read it, and a pty or tmux process that starts
   * later begins behind it. Only the connection is asked: a session whose
   * heartbeats are late counts as inactive and still takes messages. A session
   * this hub does not hold, and a connection it cannot read, count as there.
   *
   * #8037: a program that a restart for a new sign-in is ending is not there any
   * more: what it took now would be gone. Both drains ask here, the press too.
   */
  private isThere(sessionId: string): boolean {
    const session = this.sessionCache.getSession(sessionId);
    if (!session) return true;
    if (restartIsEnding(session, Date.now())) return false;
    try {
      return this.rpcGateway.hasConnectedCli(sessionId);
    } catch {
      return true;
    }
  }

  /**
   * Drain primitive used by QueueDrainObserver (Task 7). Atomically removes
   * the head of the queue and returns it. Namespace is not needed — popHead
   * is keyed by session only (the observer doesn't have a namespace context;
   * the row carries its own namespace for downstream namespace-aware writes).
   *
   * Emits `queue-changed` after a successful pop so clients see the queue
   * shrink even though the dispatch happens server-side.
   *
   * #7526: takes nothing while no process is there. The first heartbeat of the
   * next one wakes the queue ({@link QueueDrainObserver.connected}).
   */
  popHeadQueuedMessage(sessionId: string): StoredQueuedMessage | null {
    try {
      const taken = this.takeHeadQueuedMessage(sessionId);
      // One went out after all: its own turn's end brings the next one.
      if (taken) delete this.kept.get(sessionId)?.queue;
      return taken;
    } catch (error) {
      // #7998: the pop reads before it writes, so a held lock is an error at
      // once (#3631). No edge may come to ask again: the 5 s look does.
      if (isSqliteBusy(error)) this.keepMore(sessionId).queue = true;
      throw error;
    }
  }

  private takeHeadQueuedMessage(sessionId: string): StoredQueuedMessage | null {
    if (!this.isThere(sessionId)) return null;
    // Fix round 4 (pin-z46jxcn9th): both drains pop here. On a guarded seat
    // the pop takes the first message that is not held, in order; a held one
    // keeps its place, so the drain neither stalls on it nor sends it. The
    // list and the removal run in one synchronous block, with no await
    // between, so nothing changes the queue in between.
    const session = this.sessionCache.getSession(sessionId);
    let row: StoredQueuedMessage | null;
    if (session && seatIsGuarded(session)) {
      const rows = this.store.queuedMessages.list(sessionId, session.namespace);
      const next = rows.find(r => !queuedMessageHold(session, r.body));
      // The head itself is deliverable: today's pop. A row behind a held one
      // is taken by its id with no renumbering, so a position the operator
      // read before this pop still names the same row, or none.
      row = !next
        ? null
        : next.id === rows[0]?.id
          ? this.store.queuedMessages.popHead(sessionId)
          : this.store.queuedMessages.takeById(sessionId, next.id);
    } else {
      row = this.store.queuedMessages.popHead(sessionId);
    }
    if (row) {
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId,
        namespace: row.namespace,
        // Issue #3235: the pop-echo MUST NOT re-drain. The observer's own
        // drainOnce pops the head, and level-triggering on that echo would
        // double-dispatch; reason "pop" (≠ "enqueue") suppresses it.
        reason: "pop",
      });
    }
    return row;
  }

  /**
   * Manual drain primitive (Task 17 — Send Queue button).
   *
   * Atomically pops the head of the queue and dispatches it via
   * `messageService.sendMessage` with `localId = row.id` for idempotency
   * (R3 — MessageStore dedups on `(session_id, local_id)`). Matches the
   * QueueDrainObserver's drainOnce path exactly, just user-initiated
   * rather than transition-driven.
   *
   * Returns `{sent: boolean, remaining: number, held?: true, queueHold?}`.
   * `sent=false` in five cases: the queue was empty at pop time (`remaining`
   * 0); a pending context reset held the drain (`held: true`, nothing
   * popped); no process is there (#7526, nothing popped); only held messages
   * are left on a protected seat (fix round 4,
   * `queueHold`: the first one's mark, nothing popped, never "data lost"); or
   * a message hook denied the head, which is dropped (#3124).
   */
  async drainQueueHead(
    sessionId: string,
    namespace: string
  ): Promise<QueueDrainAnswer> {
    // #6559 (R13, one hold): a manual "send now" must not put a message into a
    // session whose context reset is pending or firing. Nothing is popped; the
    // queue drains after the request ends.
    if (this.isContextResetPending(sessionId)) {
      return {
        sent: false,
        remaining: this.store.queuedMessages.list(sessionId, namespace).length,
        held: true,
      };
    }
    // #7083 (R3a, ruling D7): nor into a session whose working folder is gone
    // (read now, as a prompt is). Nothing is popped; the rows stay queued and
    // drain when the folder comes back. The reset hold is read again after the
    // awaited folder read, because a reset can arm during it (adjacent A3).
    const folder = await this.checkWorkingFolderForSend(sessionId, {
      wakeDrain: false,
    });
    if (folder.missing || this.isContextResetPending(sessionId)) {
      return {
        sent: false,
        remaining: this.store.queuedMessages.list(sessionId, namespace).length,
        held: true,
      };
    }
    const row = this.popHeadQueuedMessage(sessionId);
    if (!row) {
      // Fix round 4 (pin-z46jxcn9th): nothing deliverable. An empty queue
      // answers as before; held messages stay where they are, and the answer
      // says why, with the first one's mark.
      const left = this.store.queuedMessages.list(sessionId, namespace);
      if (left.length === 0) return { sent: false, remaining: 0 };
      const session = this.sessionCache.getSession(sessionId);
      // #7526: words that only wait for a connection are not held.
      const holds = left.map(r => queuedMessageHold(session, r.body));
      const queueHold = holds.includes(null) ? null : holds[0];
      return {
        sent: false,
        remaining: left.length,
        ...(queueHold ? { queueHold } : {}),
      };
    }
    try {
      // #3331 (Task 12b): a queued send carries NO origin (the route-side origin
      // derivation is bypassed), so a queued USER-APPROVAL token is denied
      // `provenance-rejected` by the token gate and DROPPED below — never a
      // silent grant with an empty identity; the user re-approves live. Both
      // drain sites (here + queueDrainObserver.drainOnce) behave identically.
      //
      // #6715 (R11): the queue row's origin is written as a RECORD
      // (`meta.queuedOrigin`); no `origin` is passed, so the mint rule is as before.
      const result = await this.sendMessage(sessionId, {
        text: row.body,
        localId: row.id,
        sentFrom: "webapp",
        ...(row.origin ? { queuedOrigin: row.origin } : {}),
        // #7669: `updatedAt` is the time of queuing, moved by an edit alone.
        queuedAt: row.updatedAt,
      });
      // #3124: a gate-class message hook DENIED this queued message. A denial is
      // NOT a send failure — the row was already popped, so DROP it (do NOT
      // re-enqueue: re-enqueue → drain → deny would loop forever) and do NOT
      // throw (a throw hits the #1362 catch below and re-enqueues). The user-
      // visible prompt-blocked toast already fired from MessageService.
      if (result.delivered === false) {
        const remaining = this.store.queuedMessages.list(
          sessionId,
          namespace
        ).length;
        return { sent: false, remaining };
      }
    } catch (err) {
      // Issue #1362: preserve the message body on send failure. popHead
      // already DELETEd the original row, so re-enqueue with the original
      // clientGeneratedId is safe (the partial unique-index slot was
      // freed) and preserves end-to-end client idempotency.
      try {
        this.enqueueQueuedMessage({
          sessionId,
          namespace: row.namespace,
          body: row.body,
          ...(row.origin ? { origin: row.origin } : {}),
          clientGeneratedId: row.clientGeneratedId,
          // #7669 (R3): a failed send does not make the words younger.
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          putBack: row, // #8229: an X on it still finds it.
          reason: "requeue", // Issue #3235: a re-enqueue MUST NOT re-drain.
        });
        const origMsg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Send failed — message preserved at end of queue: ${origMsg}`
        );
      } catch (reEnqErr) {
        // Distinguish the inner Error we just constructed (preservation
        // succeeded) from a genuine enqueue failure (data lost).
        if (
          reEnqErr instanceof Error &&
          reEnqErr.message.startsWith(
            "Send failed — message preserved at end of queue:"
          )
        ) {
          throw reEnqErr;
        }
        const origMsg = err instanceof Error ? err.message : String(err);
        const reEnqMsg =
          reEnqErr instanceof Error ? reEnqErr.message : String(reEnqErr);
        throw new Error(
          `Send failed AND re-enqueue failed (data lost) — original: ${origMsg}; re-enqueue: ${reEnqMsg}`
        );
      }
    }
    // Compute remaining after the pop. popHead already emitted a
    // queue-changed event, so clients will refetch — this count is
    // returned for the immediate caller's UX (e.g. toast message).
    const remaining = this.store.queuedMessages.list(
      sessionId,
      namespace
    ).length;
    return { sent: true, remaining };
  }

  async approvePermission(
    sessionId: string,
    requestId: string,
    mode?: PermissionMode,
    allowTools?: string[],
    decision?: "approved" | "approved_for_session" | "denied" | "abort",
    answers?: Record<string, string[]>,
    /**
     * "session" when a session answered: the entry hub's route sets it from
     * `X-Hapi-Session-Id`, never from the caller's body; a peer takes it from
     * the entry hub's federation forward (#6606 R18).
     */
    answeredBy?: "session",
    /**
     * The `createdAt` of the request that was read, as the session stored it,
     * so that the session drops an answer to an earlier request with the same
     * id (#7975). Telegram sends it; the page does not.
     */
    askedAt?: number
  ): Promise<PermissionDeclined | null> {
    // #6606 round 9 (F4): the CLI's decline of the answer, or null.
    return readPermissionDecline(
      await this.rpcGateway.approvePermission(
        sessionId,
        requestId,
        mode,
        allowTools,
        decision,
        answers,
        answeredBy,
        askedAt
      )
    );
  }

  async denyPermission(
    sessionId: string,
    requestId: string,
    decision?: "approved" | "approved_for_session" | "denied" | "abort",
    askedAt?: number
  ): Promise<PermissionDeclined | null> {
    return readPermissionDecline(
      await this.rpcGateway.denyPermission(
        sessionId,
        requestId,
        decision,
        askedAt
      )
    );
  }

  /**
   * Interrupt a session's running turn. #4193: `origin` says who asked; the
   * routes (the Stop button, the bulk Stop, a federated abort) leave it at
   * `user`, and the Phase-2 auto-abort passes `session-fatal`.
   */
  async abortSession(
    sessionId: string,
    origin: InterruptOrigin = "user"
  ): Promise<void> {
    assertProtectedSeatAllows(this.sessionCache.getSession(sessionId), "abort"); // #7405 R3
    // #6559 (R6): an abort drops a pending context reset (`dropped:aborted`)
    // before the stop goes out, so the reason is the abort, not the interrupt
    // finalize that follows it.
    try {
      this.contextResetHooks?.abort(sessionId);
    } catch (err) {
      this.warnContextReset("abort hook failed", sessionId, err);
    }
    if (origin === "user") {
      this.cutTurnLine.onStop(sessionId); // #7735 (R7 c)
      const running = performance.now();
      this.stoppedAt.set(sessionId, { wall: Date.now(), running });
      this.setLimitWaitsForPress(sessionId, true); // #4569
    }
    await this.rpcGateway.abortSession(sessionId, origin);
  }

  /**
   * #6559 (Task 10): wire the context-reset service's lifecycle hooks. Set once
   * at boot from `server/src/index.ts`; until then every hook is a no-op.
   */
  setContextResetHooks(hooks: ContextResetEngineHooks | null): void {
    this.contextResetHooks = hooks;
  }

  /** #6559 (R13): true while the session has an `armed` or `firing` reset. */
  isContextResetPending(sessionId: string): boolean {
    try {
      return this.contextResetHooks?.isPending(sessionId) ?? false;
    } catch (err) {
      this.warnContextReset("isPending hook failed", sessionId, err);
      return false;
    }
  }

  /**
   * #6559 (R12, Task 10 item 9): zero and persist the session's context figures
   * after a `delivered_reset`, because the alive handler keeps the old figure
   * whenever a tick omits the field.
   */
  zeroContextUsage(sessionId: string): void {
    this.sessionCache.zeroContextUsage(sessionId);
  }

  /**
   * #6559 (Task 10 item 9): after a reset, re-record each unconsumed issue grant
   * found in the session's working tree, so the orphaned-grant check still sees a
   * grant minted before the reset (its clean-end drop ran when the arming turn
   * ended). Global scope grants carry no session and are left alone.
   */
  rerecordGrantMintsFromDisk(sessionId: string): number {
    const repoPath = this.getSession(sessionId)?.metadata?.path;
    if (typeof repoPath !== "string" || repoPath === "") return 0;
    // ROUND RV10 item 8: each skipped grant file is one warning line.
    const records = readIssueGrantMintsFromDisk(repoPath, (path, why) =>
      this.warnContextReset(`skipped grant file ${path}`, sessionId, why)
    );
    for (const rec of records) this.orphanGrantStore.record(sessionId, rec);
    return records.length;
  }

  private warnContextReset(
    message: string,
    sessionId: string,
    err: unknown
  ): void {
    this.errorLogger?.warn(
      `context-reset ${message} for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      { category: "context-reset", sessionId }
    );
  }

  /** #7582: a live `/cli` socket of the session, now. */
  hasConnectedCli(sessionId: string): boolean {
    return this.rpcGateway.hasConnectedCli(sessionId);
  }

  /**
   * #7582: asks the session's own machine what runs in the session's window. It
   * is the one place that builds `known` from the record (#7629).
   */
  async readSessionWindow(sessionId: string): Promise<WindowAnswer> {
    const metadata = this.sessionCache.getSession(sessionId)?.metadata;
    const tag = this.sessionCache.getSessionTag(sessionId);
    if (!metadata?.machineId || !tag) return { askable: false };
    const { machineId, startedBy, hostPid } = metadata;
    const known: KnownToHub = {
      ...(startedBy === "daemon" ? { begunBy: "daemon" } : {}),
      ...(startedBy === "terminal" ? { begunBy: "hand" } : {}),
      ...(hostPid === undefined ? {} : { pid: hostPid }),
    };
    const read = await this.rpcGateway.readSessionWindow(machineId, tag, known);
    return { askable: true, read };
  }

  /**
   * Archive a session: clean kill (disconnect the Claude process, keep the
   * tmux window for reconnect). Issue #2080: delegated to SessionLifecycleOps.
   */
  async archiveSession(
    sessionId: string,
    opts?: {
      reapRemoteWindow?: boolean;
      isRespawn?: boolean;
      /** #2683: deliberate archive-for-reconnect of a LIVE session — tag window A. */
      preserveForReconnect?: boolean;
      /** #6771, #7582: read right before the kill. False: nothing is ended. */
      stillHolds?: () => boolean;
    } & ArchivePassOpts
  ): Promise<ArchiveOutcome> {
    // #7405 (R3): a protected session is archived only inside a confirmed
    // change or by a named pass; `isRespawn` no longer authorizes anything.
    assertProtectedSeatAllows(
      this.sessionCache.getSession(sessionId),
      "archive",
      {
        pass: opts?.[ARCHIVE_PASS],
        errorLogger: this.errorLogger,
      }
    );
    // #7735: archived on purpose. What it cut, no line may set going again. With
    // `stillHolds` alone the hub closes a session that had ended: that is no Stop.
    if (!opts?.isRespawn && !opts?.stillHolds) {
      this.cutTurnLine.onStop(sessionId);
    }
    // #5655: what the archive did (folder gone, how its kill ended), for the
    // archive answers. Callers that need nothing ignore it.
    return this.sessionLifecycleOps.archiveSession(sessionId, opts);
  }

  async switchSession(
    sessionId: string,
    to: "remote" | "local"
  ): Promise<void> {
    assertProtectedSeatAllows(
      this.sessionCache.getSession(sessionId),
      "switch-mode"
    ); // #7405 R3
    await this.rpcGateway.switchSession(sessionId, to);
  }

  async mcpToggle(
    sessionId: string,
    serverName: string,
    enabled: boolean
  ): Promise<McpToggleResponse> {
    // Issue #6171: refused here, before the RPC, because the CLI handler writes
    // the project's config before its SDK call. One check for the route and the
    // federation receiver, which both reach this method.
    const refusal = mcpLiveToggleRefusal(
      this.sessionCache.getSession(sessionId)?.metadata?.mcpSet,
      { [serverName]: enabled }
    );
    if (refusal) {
      return { ok: false, error: refusal.message, code: refusal.code };
    }
    return await this.rpcGateway.mcpToggle(sessionId, serverName, enabled);
  }

  /** Issue #6169: prompt-cache keep-alive; never throws (see the gateway). */
  async cacheKeepalive(
    sessionId: string,
    request: { deadlineAt: number }
  ): Promise<CacheKeepaliveResponse> {
    return await this.rpcGateway.cacheKeepalive(sessionId, request);
  }

  // Issue #2256: delegate set-model to the rpcGateway (mirrors mcpToggle). The
  // gateway RPCs the landed #2421 runClaude "set-model" handler with {modelMode}.
  async setModel(
    sessionId: string,
    modelMode: string
  ): Promise<SetModelResponse> {
    // Issue #6070: the new model's levels for the CLI's re-fit of a defaulted
    // effort (same helper as applySessionConfig), and the re-fit mirrored onto
    // the live record. An unknown modelMode string resolves to no levels; the CLI
    // still validates it and rejects an invalid one.
    const session = this.sessionCache.getSession(sessionId);
    const modelEffortLevels = await levelsForModelSwitch(
      session?.metadata,
      { modelMode: modelMode as ModelMode },
      this.resolveModelEffortLevels
    );
    const result = await this.rpcGateway.setModel(
      sessionId,
      modelMode,
      modelEffortLevels
    );
    const effortRefit = parseEffortRefit(
      (result as { effortRefit?: unknown } | null)?.effortRefit
    );
    if (effortRefit !== undefined) {
      this.sessionCache.applySessionConfig(sessionId, { effort: effortRefit });
    }
    return result;
  }

  // Issue #2346: delegate set-permission-mode to the rpcGateway (mirrors mcpToggle).
  async setPermissionMode(
    sessionId: string,
    mode: string
  ): Promise<SetPermissionModeResponse> {
    return await this.rpcGateway.setPermissionMode(sessionId, mode);
  }

  /**
   * Read the per-project `disabledMcpServers` list from ~/.claude.json
   * (keyed by the canonical git root, #6171; the exact path before, #1180).
   * Thin delegator to McpConfigStore, retained on the facade for the #1180
   * contract test and any private-method consumer. Behavior lives in
   * `mcpConfigStore.ts` (issue #2080).
   */
  private readDisabledServersFromConfig(projectDir: string): string[] {
    return this.mcpConfigStore.readDisabledServersFromConfig(projectDir);
  }

  /**
   * Server-side batch entry point (issue #989 follow-up). Replaces the
   * client-side for-loop which paused when iOS suspended the PWA tab.
   * Merges `partialDesired` into the per-session desired state and
   * (re)starts the worker if there is now work to do.
   */
  setMcpDesired(
    sessionId: string,
    partialDesired: Record<string, boolean>
  ): McpBatchSnapshot {
    // Round 11 (epic #3285, 2026-09-07): a DISCONNECTED session STAGES the
    // desired map on metadata.stagedMcpDesired instead of handing it to the
    // coordinator (whose worker needs a live CLI and a known MCP state).
    // updateMcpStatus replays the stage the moment the reconnected session's
    // MCP state is reported. The returned snapshot is an idle one — nothing is
    // pending until the session is back.
    const session = this.sessionCache.getSession(sessionId);
    if (session && !session.active) {
      const merged = {
        ...(session.metadata?.stagedMcpDesired ?? {}),
        ...partialDesired,
      };
      inBackground(
        `keeping the tool choice of session ${sessionId}`,
        this.sessionCache.updateSessionMetadataFields(sessionId, m => ({
          ...m,
          stagedMcpDesired: {
            ...(m.stagedMcpDesired ?? {}),
            ...partialDesired,
          },
        }))
      );
      return {
        sessionId,
        desired: merged,
        done: {},
        pending: [],
        processing: null,
        total: 0,
        remaining: 0,
        startedAt: Date.now(),
        isActive: false,
      };
    }
    return this.mcpBatchCoordinator.setDesired(sessionId, partialDesired);
  }

  /**
   * Round 11 (epic #3285): replay MCP changes SAVED while a session was
   * disconnected. Fired from updateMcpStatus — the first point after a
   * reconnect where the coordinator can compute desired-vs-current for the
   * session's project (its worker skips names whose current state is
   * unknown, so an earlier kick would silently do nothing). Consumes the
   * stage first; a clobbered clear (the CLI's own metadata stamps rebuild the
   * blob from its cached copy) only re-applies an idempotent desired map on a
   * later reconnect — the coordinator toggles nothing that already matches.
   */
  private replayStagedMcpDesired(projectDir: string | undefined): void {
    for (const session of this.sessionCache.getActiveSessions()) {
      const staged = session.metadata?.stagedMcpDesired;
      if (!staged || Object.keys(staged).length === 0) continue;
      if (projectDir !== undefined && session.metadata?.path !== projectDir) {
        continue;
      }
      inBackground(
        `clearing the kept tool choice of session ${session.id}`,
        this.sessionCache.updateSessionMetadataFields(session.id, m => {
          const next = { ...m };
          delete next.stagedMcpDesired;
          return next;
        })
      );
      try {
        this.mcpBatchCoordinator.setDesired(session.id, staged);
      } catch (err) {
        this.errorLogger?.warn(
          `Failed to replay the staged MCP configuration for session ${session.id}: ${err instanceof Error ? err.message : String(err)}`,
          { category: "sync", sessionId: session.id }
        );
      }
    }
  }

  /** Returns the current batch snapshot for a session, or null if no batch ever started. */
  getMcpBatchState(sessionId: string): McpBatchSnapshot | null {
    return this.mcpBatchCoordinator.getSnapshot(sessionId);
  }

  /**
   * Session token stats — issue #1671 (epic #1662, Sub I). Returns the
   * server-authoritative `v_session_totals` aggregate plus the per-turn token
   * breakdown for the session, keyed by the session's TAG (== hapi_session_id,
   * the operational key the turn write service uses). Read-only SELECT over a
   * view; never on the prompt/reply path. An unknown session, or one with no
   * tag/turns yet, yields `{ totals: null, turns: [] }`.
   */
  getSessionTokenStats(sessionId: string): SessionTokenStatsResponse {
    const session = this.getSession(sessionId);
    if (!session) {
      return { totals: null, turns: [] };
    }
    // The turn write service keys turns by `event.sid` — the session's canonical
    // `id` (turnLifecycle.openTurn → hapiSessionId: event.sid), NOT its `tag`.
    // (Verified live: a finalized turn's hapi_session_id == session.id.)
    const key = session.id;
    // #4385: the background-agent breakout comes from the SAME rows the view
    // folds into `totals`, so the "+Y from N" figure and the total never
    // disagree. Absent (not null) when the session has none — an older client
    // and the federation proxy see the pre-#4385 shape unchanged.
    // Fail-open: the block is optional, so a read error degrades to its absence
    // rather than failing the whole token-stats response.
    let backgroundAgentUsage: ReturnType<
      typeof this.store.backgroundAgentUsage.getSessionBreakdown
    > = null;
    try {
      backgroundAgentUsage =
        this.store.backgroundAgentUsage.getSessionBreakdown(key);
    } catch {
      backgroundAgentUsage = null;
    }
    return {
      totals: this.store.turns.getSessionTotals(key),
      turns: this.store.turns.getTurnBreakdown(key),
      ...(backgroundAgentUsage ? { backgroundAgentUsage } : {}),
    };
  }

  /**
   * Whether a session holds a message with this `localId` (#6454): where an
   * earlier attempt of a pin Submit was delivered. A store error is thrown, and
   * the route answers it like any other store failure.
   */
  hasMessageLocalId(sessionId: string, localId: string): boolean {
    return this.store.messages.hasLocalId(sessionId, localId);
  }

  /** Issue #4569: see `limitWaitsForPress` in the session's schema. */
  setLimitWaitsForPress(sessionId: string, value: boolean, said = true): void {
    this.sessionCache.setLimitWaitsForPress(sessionId, value, said);
  }

  /** Issue #4569: the note of a usage limit over a restart, the owed one first. */
  limitNote(session: Session): ReturnType<SessionCache["limitNote"]> {
    return this.sessionCache.limitNote(session);
  }

  /** Issue #4569: how the ledger's newest turn stands; undefined: unreadable. */
  newestTurnStatus(sessionId: string): string | undefined {
    try {
      return this.store.turns.getLatestTurnForSession(sessionId)?.status;
    } catch {
      return undefined;
    }
  }

  /** #7623: one chat line for each `localId`; see `MessageService.persistNoticeOnce`. */
  persistNoticeOnce(sessionId: string, localId: string, message: string): void {
    this.messageService.persistNoticeOnce(sessionId, localId, message);
  }

  /** #7998: the same at a sign of life: a held database refuses it at once. */
  tryNoticeOnce(sessionId: string, localId: string, message: string): void {
    try {
      this.store.turns.withBusyTimeout(0, () =>
        this.persistNoticeOnce(sessionId, localId, message)
      );
    } catch (error) {
      if (!isSqliteBusy(error)) throw error; // else the next one tries again
    }
  }

  /**
   * The text of the message with this `localId`, or undefined when there is none
   * (#7440): whether an older hub or node folded the operator's words into the
   * answers message of a pin Submit. A store error is thrown, as above.
   */
  messageTextByLocalId(sessionId: string, localId: string): string | undefined {
    return this.store.messages.textByLocalId(sessionId, localId);
  }

  /**
   * A session's turn totals alone (#6454): the Project Manager dashboards read
   * one per lane session, so this skips the per-turn breakdown that
   * `getSessionTokenStats` also reads. Keyed by `session.id`, like it.
   * Fail-open: null on any read error.
   */
  getSessionTotals(sessionId: string): SessionTokenTotals | null {
    try {
      const session = this.getSession(sessionId);
      return session ? this.store.turns.getSessionTotals(session.id) : null;
    } catch {
      return null;
    }
  }

  /**
   * Session workflow-state — issue #1672 (epic #1662, Sub J). Returns the net
   * checkpoint badge for the session's linked issue (from `v_workflow_state`)
   * plus the per-turn resolved label events for the per-turn chip. Keyed by the
   * session's canonical `id` (same key as token-stats — the turn write service's
   * `hapi_session_id`). Best-effort / fail-open (R7): an unknown session, one
   * with no linked issue, or any read error yields `{ badge: null, turns: [] }`.
   */
  getSessionWorkflowState(sessionId: string): SessionWorkflowStateResponse {
    try {
      const session = this.getSession(sessionId);
      if (!session) {
        return { badge: null, turns: [] };
      }
      const key = session.id;
      const issueNumber = session.linkedIssue?.number ?? null;
      return {
        badge:
          issueNumber !== null
            ? this.store.turns.getWorkflowBadge(key, issueNumber)
            : null,
        turns: this.store.turns.getTurnWorkflowBreakdown(key),
      };
    } catch {
      return { badge: null, turns: [] };
    }
  }

  /**
   * Issue #1804: badge-only slice of getSessionWorkflowState — the resolved
   * `v_workflow_state` badge for a session's linked issue, WITHOUT the per-turn
   * breakdown (the session-summary projection needs only the badge, so we skip
   * the extra getTurnWorkflowBreakdown read). Consumed by the `/api/sessions`
   * list projection AND the federation all-sessions projection so the Row-1
   * state badge (#1804 A2) rides the SessionSummary through the existing list /
   * SSE / federation flow. Returns null when the session has no linked issue or
   * no workflow-state row yet. Read-only; fail-soft to null.
   */
  getSessionWorkflowBadge(sessionId: string): SessionWorkflowBadge | null {
    try {
      const session = this.getSession(sessionId);
      if (!session) return null;
      const issueNumber = session.linkedIssue?.number ?? null;
      return issueNumber !== null
        ? this.store.turns.getWorkflowBadge(session.id, issueNumber)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Node-global session-totals aggregate for the federation read path (issue
   * #1674, epic #1662 Sub L). Thin wrapper over the turnStore reader — read-only
   * SELECT over `v_session_totals`, never on the prompt/reply path. The
   * federation telemetry routes (local read + peer receiver) call this.
   */
  getSessionTotalsAggregate(opts?: {
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): SessionTokenTotals[] {
    return this.store.turns.getAllSessionTotals(opts);
  }

  /**
   * Assemble a turn-ledger mirror feed page for the #4614 receiver — this node's
   * FINALIZED turns + adjustments changed since the caller's cursors, plus the
   * ledger incarnation and high-water marks (the puller's lag + rewind-resync
   * inputs). Thin read-only wrapper over the TurnStore readers; never on the
   * prompt/reply path. `nextCursor` is the last returned row's change_seq (rows
   * are change_seq-ASC), so the puller resumes at `change_seq > nextCursor`.
   */
  getTurnFeedPage(opts: {
    cursor?: number;
    adjCursor?: number;
    limit?: number;
  }): TurnFeedPage {
    const cursor = opts.cursor ?? 0;
    const adjCursor = opts.adjCursor ?? 0;
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1000);
    const turns = this.store.turns.getTurnFeedPage(cursor, limit);
    const adjustments = this.store.turns.getAdjustmentsFeedPage(
      adjCursor,
      limit
    );
    return {
      incarnation: this.store.turns.getLedgerIncarnation(),
      maxChangeSeq: this.store.turns.getMaxFinalizedChangeSeq(),
      adjMaxChangeSeq: this.store.turns.getMaxAdjustmentChangeSeq(),
      turns,
      adjustments,
      nextCursor:
        turns.length > 0 ? turns[turns.length - 1]!.changeSeq : cursor,
      adjNextCursor:
        adjustments.length > 0
          ? adjustments[adjustments.length - 1]!.changeSeq
          : adjCursor,
    };
  }

  /**
   * #6586: one page of this node's CLOSED billable intervals for the federation
   * interval feed. Only closed rows, ordered by `change_seq`; `maxChangeSeq` is
   * the mark over closed rows, so it never falls in steady state. One ledger
   * identity per database serves both feeds. Served in every billable mode: in
   * `off` it serves the rows closed before the switch.
   */
  getIntervalFeedPage(opts: {
    cursor?: number;
    limit?: number;
  }): IntervalFeedPage {
    const cursor = opts.cursor ?? 0;
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1000);
    const intervals = this.store.intervalMirror.getFeedPage(cursor, limit);
    return {
      incarnation: this.store.turns.getLedgerIncarnation(),
      mode: this.billableEffectiveMode,
      maxChangeSeq: this.store.intervalMirror.getMaxClosedChangeSeq(),
      intervals,
      nextCursor:
        intervals.length > 0
          ? intervals[intervals.length - 1]!.changeSeq
          : cursor,
    };
  }

  /** #6586: the billable mode this boot runs in (`off` after a failed step). */
  getBillableEffectiveMode(): BillableMode {
    return this.billableEffectiveMode;
  }

  /**
   * Issue #6646 (Task 7b): one page of this node's billable switch record for a
   * puller, the rows after `cursor`, whole. `limit` is clamped to 1..1000 (500
   * by default). The incarnation is the turn ledger's (one per database).
   * #6778 PR-B (6.3): only a puller that asks with `schema` 2 gets the
   * `tracking` rows, the four new fields and `cursorAt`; any other gets the
   * page a build before PR-B served.
   */
  getBillableSwitchEventFeedPage(opts: {
    cursor?: number;
    limit?: number;
    schema?: number;
  }): BillableSwitchEventFeedPage {
    const cursor = Math.max(0, Math.floor(opts.cursor ?? 0));
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 500), 1), 1000);
    // 2 is `BILLABLE_SWITCH_FEED_SCHEMA` (shared); written out so this method
    // stays the only place in this file that #6778 PR-B changes.
    const page = this.store.billableSwitch.getEventFeedPage(cursor, limit, {
      includeTracking: opts.schema === 2,
    });
    return {
      incarnation: this.store.turns.getLedgerIncarnation(),
      maxEventId: this.store.billableSwitch.getMaxEventId(),
      events: page.events,
      nextCursor: page.nextCursor,
      ...(page.cursorAt !== undefined ? { cursorAt: page.cursorAt } : {}),
    };
  }

  /** Per-day digest of this node's finalized turns for the #4614 drift check (R10). */
  getTurnFeedDigest(): TurnFeedDigest {
    return {
      incarnation: this.store.turns.getLedgerIncarnation(),
      days: this.store.turns.getTurnDigest(),
    };
  }

  /** Per-origin turn-mirror sync status for the #4614 status read (R6). */
  getTurnMirrorStatus(): TurnMirrorOriginStatus[] {
    return this.store.turnMirror.getStatus();
  }

  /**
   * Node-local per-turn query for the admin session-metadata surface (issue
   * #1675, epic #1662 Sub M). Thin read-only wrapper over the turnStore reader —
   * SELECT over `turns` (+`turn_events` EXISTS for event-kind), never on the
   * prompt/reply path. The `/api/session-metadata/turns` route calls this.
   */
  querySessionMetadataTurns(
    opts?: SessionMetadataQuery
  ): SessionMetadataTurn[] {
    return this.store.turns.queryTurns(opts);
  }

  /**
   * Distinct filter values for the admin session-metadata filter dropdowns
   * (issue #1675). Thin read-only wrapper over the turnStore reader.
   */
  getSessionMetadataFilterOptions(): SessionMetadataFilterOptions {
    return this.store.turns.getTurnFilterOptions();
  }

  // ── PM spawn-roster (issue #1936) ──────────────────────────────────────────
  // Thin read/write wrappers over PmRosterStore for the /api/session-metadata/
  // spawn-roster routes + the federation aggregate receiver. No SSE/Socket
  // broadcast and no NodeRegistry.updateCachedSession* call: the roster is
  // queryable operational metadata, NOT a session-summary field that clients
  // render live (so the "Federation Development Rules" cache-update contract
  // (docs/internal/architecture/federation.md),
  // which covers name/emoji/linkedIssue, does not apply here). Low-volume, off
  // the prompt/reply path.

  /** Register a spawn; idempotent on completion_token (R1). Returns the row. */
  upsertPmSpawn(input: PmSpawnRosterUpsert): PmSpawnRosterRecord {
    return this.store.pmRoster.upsertSpawn(input);
  }

  /** Enrich cc/hapi session ids on a roster row (R2). Returns rows updated
   *  (0 ⟺ unknown completion_token) so the route can return 404 (issue #1941). */
  enrichPmSpawn(input: {
    completionToken: string;
    ccSessionId?: string;
    hapiSessionId?: string;
  }): number {
    return this.store.pmRoster.enrich(input);
  }

  /** Transition a roster row's reconciliation status (R3). Returns rows updated
   *  (0 ⟺ unknown completion_token) so the route can return 404 (issue #1941). */
  setPmSpawnStatus(input: {
    completionToken: string;
    status: PmSpawnReconciliationStatus;
  }): number {
    return this.store.pmRoster.setStatus(input);
  }

  /** Node-local roster filtered by PM (+ optional status) (R4; receiver source R5). */
  queryPmSpawnRoster(
    pmSessionId: string,
    status?: PmSpawnReconciliationStatus
  ): PmSpawnRosterRecord[] {
    return this.store.pmRoster.queryByPm(pmSessionId, status);
  }

  async renameSession(
    sessionId: string,
    name: string,
    options?: { skipTmuxSync?: boolean }
  ): Promise<void> {
    // First, rename in the session cache (database)
    await this.sessionCache.renameSession(sessionId, name);

    // Then, sync the rename to the tmux window (best-effort, doesn't fail the rename)
    // This is Phase 1.3: Hapimatic → Tmux one-way sync
    // Skip tmux sync if the rename originated from tmux (to prevent infinite loops)
    if (options?.skipTmuxSync) {
      this.errorLogger?.info(
        `Skipping tmux sync for session ${sessionId} (rename came from tmux)`,
        { category: "sync", sessionId }
      );
      return;
    }

    const session = this.sessionCache.getSession(sessionId);
    const machineId = session?.metadata?.machineId;
    const sessionTag = this.sessionCache.getSessionTag(sessionId);

    if (machineId && sessionTag) {
      const result = await this.rpcGateway.renameTmuxWindow(
        machineId,
        sessionTag,
        name
      );
      this.errorLogger?.info(
        `Tmux window rename for session ${sessionId}: ${result.success ? "success" : (result.message ?? "failed")}`,
        { category: "sync", sessionId }
      );
    }
  }

  /**
   * Delete a single session: DB/cache removal, file-claim release, MCP
   * batch-state teardown, then tmux + worktree cleanup (issue #2080: delegated
   * to SessionDeletion; #6656: a refused delete has cleaned nothing).
   */
  async deleteSession(
    sessionId: string,
    // #6210: `detachCleanup` answers once the record is gone (sessionDeletion.ts).
    opts?: { detachCleanup?: boolean }
  ): Promise<void> {
    // #7405 R3: the inactive record too (a deleted record can never reconnect).
    assertProtectedSeatAllows(
      this.sessionCache.getSession(sessionId),
      "delete"
    );
    this.settleKept(); // #7998: what was kept needs the session's record
    await this.sessionDeletion.deleteSession(sessionId, opts);
    // Issue #1883 (in-path leak fix) — prune the model-downgrade + auto-abort
    // dedupe sets. `downgradeNotified` leaked one entry per downgraded session
    // for the process lifetime; #2080 moved deletion into sessionDeletion.ts
    // where these private Sets are unreachable, so they are pruned here at the
    // facade delegator (SessionDeletion's only caller).
    this.downgradeNotified.delete(sessionId);
    this.abortedSessions.delete(sessionId);
  }

  /**
   * Bulk-delete sessions in a namespace (PARALLEL sibling of deleteSession —
   * the #1364 within-batch sibling check differs). Issue #2080: delegated to
   * SessionDeletion.
   */
  async deleteSessions(
    sessionIds: string[],
    namespace: string,
    // #6210: `detachCleanup` answers once the records are gone.
    opts?: { detachCleanup?: boolean }
  ): Promise<{ deleted: string[]; skipped: string[] }> {
    // #7405 R3: a backstop; the bulk route filters protected ids per item first.
    for (const id of sessionIds) {
      assertProtectedSeatAllows(this.sessionCache.getSession(id), "delete");
    }
    this.settleKept(); // #7998
    const result = await this.sessionDeletion.deleteSessions(
      sessionIds,
      namespace,
      opts
    );
    // Issue #1883 (in-path leak fix) — prune dedupe state for ACTUALLY-deleted
    // sessions ONLY. `skipped` sessions are still live and MUST keep their
    // dedupe state (mirror the #1102 rationale in sessionDeletion.ts).
    for (const id of result.deleted) {
      this.downgradeNotified.delete(id);
      this.abortedSessions.delete(id);
    }
    return result;
  }

  /**
   * Issue #6647 (F2, N2, plan section 7): a deleted session leaves the runner
   * identity registry, so a pending record write for it is no longer retried.
   * Called from the `onSessionDeleted` hook, which SessionDeletion runs right
   * after the row delete on the single and the bulk path.
   */
  private forgetRunner(sessionId: string): void {
    try {
      this.runnerIdentity?.forget(sessionId);
    } catch {
      // Fail open (R11): a delete never fails because of the registry.
    }
  }

  async updateSessionNotes(
    sessionId: string,
    write: NotesWrite
  ): Promise<"saved" | "refused"> {
    return this.sessionCache.updateSessionNotes(sessionId, write);
  }

  async updateSessionView(
    sessionId: string,
    view: SessionView | null
  ): Promise<void> {
    await this.sessionCache.updateSessionView(sessionId, view);
  }

  async updateSessionPromptDraft(
    sessionId: string,
    promptDraft: string | null
  ): Promise<void> {
    await this.sessionCache.updateSessionPromptDraft(sessionId, promptDraft);
  }

  async updateSessionEmoji(
    sessionId: string,
    emoji: string | null
  ): Promise<void> {
    await this.sessionCache.updateSessionEmoji(sessionId, emoji);
  }

  async updateSessionSource(
    sessionId: string,
    source: "scheduler" | "heartbeat",
    scheduleKind?: "at" | "cron" | "every",
    scheduleId?: string
  ): Promise<void> {
    await this.sessionCache.updateSessionSource(
      sessionId,
      source,
      scheduleKind,
      scheduleId
    );
  }

  async updateSessionLinkedIssue(
    sessionId: string,
    linkedIssue: {
      number: number;
      title: string;
      repo: string;
      state?: "open" | "closed";
    } | null
  ): Promise<void> {
    const before = this.sessionCache.getSession(sessionId)?.linkedIssue;
    const previous =
      before &&
      typeof before.repo === "string" &&
      typeof before.number === "number"
        ? { repo: before.repo, number: before.number }
        : null;
    // An unknown session or a failed write throws here, before the listener.
    await this.sessionCache.updateSessionLinkedIssue(sessionId, linkedIssue);
    if (linkedIssue && this.linkedIssueListener) {
      try {
        this.linkedIssueListener(
          { repo: linkedIssue.repo, number: linkedIssue.number },
          sessionId,
          previous
        );
      } catch {
        // fail-open (#2503): a listener never fails the link write
      }
    }
  }

  /**
   * Issue #2862 (Fix 1): retroactively stamp a session's managed-peer parent
   * link, mirroring {@link updateSessionLinkedIssue}. Public wrapper over the
   * cache-level write (which already existed, called only from the spawn
   * choke point) so the `PUT /sessions/:id/parent` mutation descriptor's
   * `applyLocal` can heal an orphan whose spawn timed out after success.
   */
  async updateSessionParentRelationship(
    sessionId: string,
    parentSessionId: string,
    parentRelationship: "branch" | "spawn"
  ): Promise<void> {
    this.sessionCache.updateSessionParentRelationship(
      sessionId,
      parentSessionId,
      parentRelationship
    );
  }

  async updateSessionNeedsReviewOverride(
    sessionId: string,
    needsReviewOverride: "read" | "unread" | null
  ): Promise<void> {
    await this.sessionCache.updateSessionNeedsReviewOverride(
      sessionId,
      needsReviewOverride
    );
  }

  async updateSessionAutoRecoverFromApiError(
    sessionId: string,
    autoRecover: boolean | null
  ): Promise<void> {
    await this.sessionCache.updateSessionAutoRecoverFromApiError(
      sessionId,
      autoRecover
    );
  }

  /**
   * Issue #7225 (R6, R7): set or clear a running session's operator-facing mark
   * on this (the owning) node, the `applyLocal` of `OPERATOR_FACING_MUTATION`
   * and the target of the `/cli` route and the federation receiver. The caller
   * check (who may clear) is the route's; this writes and logs. Never throws.
   */
  updateSessionOperatorFacing(
    sessionId: string,
    value: boolean | null,
    change: OperatorFacingChange
  ): OperatorFacingWriteResult {
    return this.sessionCache.updateSessionOperatorFacing(
      sessionId,
      value,
      change
    );
  }

  /** Issue #7405 (R2): set or clear the protected-seat flag on this (the owning) node. Never throws. */
  updateSessionProtectedSeat(
    sessionId: string,
    value: boolean,
    route: string
  ): { status: "applied" | "unchanged" | "not_found" | "failed" } {
    const session = this.sessionCache.getSession(sessionId);
    if (!session) return { status: "not_found" };
    const old = session.protectedSeat ?? null;
    if ((old === true) === value) return { status: "unchanged" };
    if (
      !this.store.sessions.updateSessionProtectedSeat(
        session.id,
        value,
        session.namespace
      )
    ) {
      return { status: "failed" };
    }
    session.protectedSeat = value;
    logProtectedSeat(
      this.errorLogger,
      session,
      "set-flag",
      "info",
      `protected-seat flag ${String(old)} -> ${String(value)} (${route})`
    );
    this.eventPublisher.emit({
      type: "session-updated",
      sessionId: session.id,
      data: session,
    });
    // Fix round 4 (pin-z46jxcn9th): the flag decides which queued messages are
    // held, so the clients read the queue's marks again; a clear makes held
    // messages deliverable, so it wakes the drain of an idle seat ("enqueue").
    // With the guard switched off nothing is held, and nothing is sent (R10).
    if (
      guardEnabled() &&
      this.store.queuedMessages.list(session.id, session.namespace).length
    ) {
      this.eventPublisher.emit({
        type: "queue-changed",
        sessionId: session.id,
        namespace: session.namespace,
        reason: value ? "edit" : "enqueue",
      });
    }
    return { status: "applied" };
  }

  /**
   * Issue #1905: set or clear a session's per-session ceiling override — the
   * `applyLocal` of `CEILING_OVERRIDE_MUTATION`. Writes a partial
   * {@link CeilingGuardConfigPatch} onto `session.metadata.ceilingOverride`
   * (`null` clears it) via the version-checked metadata-fields writer; the
   * `.passthrough()` metadata blob round-trips it through the CLI. Read by
   * {@link checkSessionCeilings} (R7).
   */
  async updateSessionCeilingOverride(
    sessionId: string,
    value: CeilingGuardConfigPatch | null
  ): Promise<boolean> {
    // #5254 SF-2: return the writer's result — it reports a gone session or an
    // exhausted version-conflict retry as `false`, never as a throw.
    return this.sessionCache.updateSessionMetadataFields(sessionId, m => ({
      ...m,
      ceilingOverride: value ?? undefined,
    }));
  }

  async updateSessionUiCollapseState(
    sessionId: string,
    uiCollapseState: UiCollapseState | null
  ): Promise<void> {
    await this.sessionCache.updateSessionUiCollapseState(
      sessionId,
      uiCollapseState
    );
  }

  /**
   * Apply a session's permission/model config via RPC, restarting on a
   * tmux/pty model-mode change (#1633). Issue #2080: delegated to
   * SessionLifecycleOps (modelModeRestart moved with it).
   */
  async applySessionConfig(
    sessionId: string,
    config: {
      permissionMode?: PermissionMode;
      modelMode?: ModelMode;
      effort?: EffortLevel;
      rawModel?: string;
      // Issue #3962 (L10): a Codex session's native pair, named at this hop.
      nativeModel?: ApplySessionConfig["nativeModel"];
      nativeReasoningEffort?: ApplySessionConfig["nativeReasoningEffort"];
    }
    // Issue #3769 (Task 1d): additively return the live-apply method the CLI
    // reported ("sdk" | "config"), threaded from sessionLifecycleOps; #3962
    // (L1, L10): and the native set the runner or the staging path applied.
  ): Promise<SessionConfigApplyResult> {
    // #7405 R3/R5: only a change that restarts the session is guarded; A1:
    // the delegate runs in the change's scope, so the restart's kill asks again.
    const seat = this.sessionCache.getSession(sessionId);
    if (seat && configChangeRestarts(seat, config)) {
      assertProtectedSeatAllows(seat, "config-restart");
    }
    return runConfigChange(sessionId, () =>
      this.sessionLifecycleOps.applySessionConfig(sessionId, config)
    );
  }

  /**
   * Issue #2149: relaunch an active session with new spawn-frozen params
   * (launcher / safeMode) via teardown + `--resume` respawn through the
   * `spawnSession` choke point. Delegated to SessionRelaunch.
   */
  async relaunchSession(
    sessionId: string,
    overrides: RelaunchOverrides
  ): Promise<RelaunchResult> {
    // #7405 R3/R5: a live restart only; a persistOnly change or an inactive
    // session only records.
    const seat = this.sessionCache.getSession(sessionId);
    if (seat?.active && !overrides.persistOnly) {
      assertProtectedSeatAllows(seat, "relaunch");
    }
    // Task 16: the respawn's kill asks again (a seat protected meanwhile).
    return runRestartScope({ sessionId, action: "relaunch" }, () =>
      this.sessionRelaunch.relaunchSession(sessionId, overrides)
    );
  }

  /**
   * Issue #4823 / #5819: one vault entry, redacted (never the key). Serves the
   * payment-method switch and the placement re-check. The configuration
   * singleton throws when read before createConfiguration(); a read that throws
   * is logged, and an unreadable settings file reads as "no such key" without
   * an error. Either way both callers refuse (fail closed).
   */
  private async readApiKeyById(id: string): Promise<RedactedApiKey | null> {
    try {
      return await readRedactedApiKeyById(configuration.settingsFile, id);
    } catch (error) {
      this.errorLogger?.error(
        `API-key lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        { category: "sync" }
      );
      return null;
    }
  }

  /**
   * Issue #5819: the placement re-check every launch on a key runs. A session
   * another node placed here with one of this node's keys carries
   * `apiKeyPlacedBy`; once the key's owner unticks "Make available to all
   * nodes", no launch of it may run on that key. The marker is read fail-safe:
   * from the input, else from the record the launch re-binds (the same tag,
   * else the parent of a branch or a successor), so a respawn builder that
   * forgot to thread the field is still checked. That fallback can only add a
   * refusal. A managed peer (`parentRelationship: "spawn"`) is a new session
   * whose key its spawner chose, so it does not inherit its parent's marker.
   * A qualified ref needs no check: its home re-checks sharing on every call.
   * Returns the effective marker and the refusal, if any.
   */
  async checkApiKeyPlacement(input: ApiKeyPlacementInput): Promise<{
    placedBy?: string;
    refusal: ApiKeyPlacementRefusal | null;
  }> {
    if (!input.apiKeyId || isQualifiedApiKeyRef(input.apiKeyId)) {
      return { refusal: null };
    }
    const placedBy =
      input.apiKeyPlacedBy ?? this.recordedApiKeyPlacement(input);
    if (!placedBy) return { refusal: null };
    const entry = await this.readApiKeyById(input.apiKeyId);
    if (!entry || entry.provider !== "anthropic") {
      return {
        placedBy,
        refusal: {
          code: "api_key_not_found",
          message:
            "The Anthropic API key this session is bound to is no longer in this node's key vault — start a new session with a stored key",
        },
      };
    }
    if (entry.shareAcrossNodes !== true) {
      const label = entry.label?.trim();
      const name = label ? `"${label}"` : entry.maskedKey;
      return {
        placedBy,
        refusal: {
          code: "api_key_not_shared",
          message: `The API key ${name} is no longer shared with other nodes. This session was put on that key from another node, so it cannot restart on it — switch it to an account, or start a new session on this node with the key.`,
        },
      };
    }
    return { placedBy, refusal: null };
  }

  /**
   * Issue #5819: the session-shaped form of {@link checkApiKeyPlacement}, for a
   * caller about to tear a session down before it respawns it (relaunch, config
   * restart) or answering a peer's reconnect synchronously.
   */
  async apiKeyPlacementRefusal(
    session: Session
  ): Promise<ApiKeyPlacementRefusal | null> {
    const md = session.metadata;
    const { refusal } = await this.checkApiKeyPlacement({
      apiKeyId: md?.apiKeyId,
      apiKeyPlacedBy: md?.apiKeyPlacedBy,
    });
    return refusal;
  }

  private recordedApiKeyPlacement(
    input: ApiKeyPlacementInput
  ): string | undefined {
    const own = input.hapiSessionId
      ? this.sessionCache.getSessionByTag(input.hapiSessionId)
      : undefined;
    if (own) return own.metadata?.apiKeyPlacedBy;
    if (!input.parentSessionId || input.parentRelationship === "spawn") {
      return undefined;
    }
    return this.sessionCache.getSession(input.parentSessionId)?.metadata
      ?.apiKeyPlacedBy;
  }

  async spawnSession(opts: SpawnSessionOptions): Promise<
    // Issue #5614: SpawnSuccess carries the daemon's sessionTypeDowngrade.
    SpawnSuccess | { type: "error"; message: string; code?: string }
  > {
    // Issue #1698 (G1, linchpin): server-side pre-spawn account-health gate.
    // spawnSession is the universal spawn choke point — create (machines.ts),
    // reconnect start-fresh, restart/switch respawns, branch, scheduler, and
    // federation peer-incoming all funnel through here. Rejecting a dead-account
    // spawn BEFORE invoking the daemon surfaces the existing account_unrefreshable
    // code (→ HTTP 409 at the route) instead of an opaque daemon timeout, AND
    // leaves no zombie "offline" record (the daemon is never invoked, so no tmux
    // window / session record is created — closes G3-a for already-flagged
    // accounts). Reuses the switchAccount/restart validation pattern.
    // Fail-OPEN when the validator is unwired (no accountService) or the spawn is
    // host-credential (no accountUuid) — the inverse of switchAccount's
    // fail-closed, because a missing validator must never block host-credential
    // or test spawns.
    // Issue #4568: an API-key session carries exactly ONE credential. Every spawn
    // path funnels through here, so a payload naming BOTH a key and an account —
    // whichever caller built it — is refused before the daemon could deliver two
    // credentials (an account switch clears `apiKeyId` itself, so it never trips
    // this; the route answers the same case with a 400).
    if (opts.apiKeyId && opts.accountUuid) {
      return {
        type: "error",
        message:
          "An API-key session binds no subscription account — the spawn named both a key and an account",
        code: "api_key_with_account",
      };
    }
    // Issue #5819: a session another node placed here on one of this node's keys
    // may not launch on that key once its owner unshares it. Refused before the
    // daemon, so nothing is created. The effective marker (from the options, else
    // the record) rides the daemon payload so the daemon and the wrapper re-check
    // too, even when a respawn builder dropped the field.
    const placement = await this.checkApiKeyPlacement(opts);
    if (placement.refusal) {
      return { type: "error", ...placement.refusal };
    }
    if (placement.placedBy) {
      opts.apiKeyPlacedBy = placement.placedBy;
    }
    if (opts.accountUuid && this.accountService) {
      const acct = this.accountService.getRaw(opts.accountUuid);
      if (acct?.unrefreshable) {
        return {
          type: "error",
          message: `Account ${acct.emailAddress} is unrefreshable — user must re-login before it can be used`,
          code: "account_unrefreshable",
        };
      }
      // Issue #5354 (R17, A4): `getRaw` rejects a native record, so an ended
      // native sign-in is refused here from its folder, before the daemon starts
      // any claude process, with the same code and the in-app renewal. R-1: one
      // that could not be read is refused too, with a line that claims no end.
      const verdict: NativeSignInVerdict | null =
        this.accountService.nativeSignInVerdict?.(opts.accountUuid) ??
        (this.accountService.nativeSignInEnded?.(opts.accountUuid) === true
          ? "ended"
          : null);
      if (verdict === "ended" || verdict === "unreadable") {
        const email = this.accountService.getRawAny?.(
          opts.accountUuid
        )?.emailAddress;
        const refusal = nativeSignInRefusal(
          typeof email === "string" ? email : undefined,
          verdict
        );
        if (refusal) return { type: "error", ...refusal };
      }
      // Issue #2457: an account whose stored token is clock-EXPIRED with no path
      // to refresh (no refresh token) will deterministically throw in the CLI
      // injection path (resolveAccountTokenForSession → "token expired and
      // on-demand refresh failed"), spawning a prompt-less husk record with no
      // HTTP surface (symptom 1). Refuse it here, pre-daemon, so no husk is
      // created AND the create route surfaces a coded 409 (R2/R3). Behavior-based,
      // NOT a `status != ok` blacklist:
      //  - env-token accounts are EXEMPT (their synthesized `expiresAt: 0` reads
      //    as expired, but they carry a long-lived token injected directly — see
      //    isEnvTokenAccount / accountTokenInjection.ts #2268);
      //  - a refreshable account (still carries a refresh token) is LET THROUGH so
      //    the injection path's near-expiry safety-net refresh can run — refusing
      //    it would reintroduce the false "Re-login required" that #2281 fixes
      //    (IF-2). post-#2281 `refreshing` and post-#2608 `rate_limited` accounts
      //    are likewise never refused here (neither is unrefreshable nor
      //    expired-with-no-refresh-token).
      if (
        acct &&
        !isEnvTokenAccount(acct) &&
        typeof acct.expiresAt === "number" &&
        acct.expiresAt <= Date.now() &&
        !(acct.refreshToken && acct.refreshToken.length > 0)
      ) {
        return {
          type: "error",
          message: `Account ${acct.emailAddress} token is expired with no refresh path — user must re-login before it can be used`,
          code: "account_token_expired",
        };
      }
    }

    // Issue #2862 (Fix 2): pre-stamp the managed-peer parent link keyed by the
    // session TAG BEFORE the daemon RPC. The post-success stamp below keys on the
    // awaited `result.sessionId`, which is never delivered when
    // `rpcGateway.spawnSession` times out (SPAWN_RPC_TIMEOUT_MS) AFTER the daemon
    // has committed the spawn — leaving the session created but unstamped (the
    // "timeout after success" bug). The tag is the only id known pre-registration
    // (the store uuid is minted at first registration), so we generate one if the
    // caller did not (the daemon honours a provided hapiSessionId) and queue by
    // tag; `sessionCache.getOrCreateSession` applies it when the child registers.
    // The post-success write below does NOT skip an existing parent: the store
    // UPDATE is unconditional, so it rewrites the same link (harmless, same
    // value). Only the TAG apply skips a row whose parent is already set (#6918).
    // Issue #6918: the manager stamp is derived ONCE, here, and the same value
    // rides the tag queue and the post-success write below.
    const managerStamp = this.deriveSpawnManagerStamp(opts);
    if (opts.parentRelationship === "spawn" && opts.parentSessionId) {
      if (!opts.hapiSessionId) {
        opts.hapiSessionId = generateSessionId();
      }
      this.sessionCache.queuePendingParentByTag(
        opts.hapiSessionId,
        opts.parentSessionId,
        "spawn",
        managerStamp
      );
    } else if (managerStamp) {
      // A watermark successor (R9, behind its own switch): a stamp with no
      // parent link.
      if (!opts.hapiSessionId) {
        opts.hapiSessionId = generateSessionId();
      }
      this.sessionCache.queuePendingManagerStampByTag(
        opts.hapiSessionId,
        managerStamp
      );
    }
    // Issue #7225 (R4): queue the operator-facing mark by TAG into the tag's ONE
    // entry, with or without a resolved parent link and beside any stamp, so a
    // timeout after the daemon succeeds keeps it (the #2862 reason the queue
    // exists) and a later orphan heal through `PUT /parent` cannot make the
    // session managed without it. Skipped for a resume, as the stamp is.
    const markOperatorFacing =
      opts.operatorFacing === true && !opts.resumeSessionId;
    if (markOperatorFacing) {
      if (!opts.hapiSessionId) {
        opts.hapiSessionId = generateSessionId();
      }
      this.sessionCache.queuePendingOperatorFacingByTag(opts.hapiSessionId);
    }

    // Issue #3611: stamp the resolved `autoSelectOptimalAccount` opt-in onto `opts`
    // so it rides the spawn RPC to the daemon (rpcGateway forwards
    // `opts.autoSelectOptimalAccount`). Done HERE at the universal choke point so
    // EVERY spawn caller — create route, scheduler taskExecutor, controlServer —
    // inherits the pick with no per-caller edit (R5). Fail-CLOSED: an unset or
    // throwing reader resolves `false`, so the daemon runs no optimal-pick and
    // #3023's decision is byte-identical to today (R3). A respawn still carries the
    // flag, but the daemon's R7 fresh-spawn whitelist gates the actual pick out.
    if (this.readAutoSelectOptimalAccount) {
      try {
        opts.autoSelectOptimalAccount =
          await this.readAutoSelectOptimalAccount();
      } catch {
        opts.autoSelectOptimalAccount = false;
      }
    }

    // Issue #6218: a spawn that names no posture (no `yolo`, no `permissionMode`
    // — a transcript resume, a federation-peer spawn from a hub that sent none, a
    // future caller) starts in this node's default spawn permission mode, stamped
    // explicitly here at the universal choke point so the daemon never has to
    // guess. A request that sets either field passes through untouched: every
    // respawn derives its own `yolo`, and the REST route resolves its posture
    // before its agent-escalation floor. A missing or throwing reader falls back
    // to the shared default, which is never YOLO.
    if (opts.yolo === undefined && opts.permissionMode === undefined) {
      const posture = resolveSpawnPosture({
        flavor: opts.agent ?? "claude",
        fallbackMode: await this.getNodeDefaultSpawnPermissionMode(),
      });
      if (posture.ok) {
        opts.yolo = posture.yolo;
        opts.permissionMode = posture.permissionMode;
      }
    }

    // Issue #6028: stamp the pinned model's supported effort levels so the daemon
    // can fit its spawn default (env / settings / xhigh, resolved daemon-side) to
    // the model. A claude spawn that names no effort resolves a default: a fresh
    // spawn, or since #6166 a resume (a resume that re-threads its recorded level
    // carries a body effort and is skipped). Fail-open: no resolver, a throw, or
    // an unknown model stamps nothing; the daemon then looks the pin up in its
    // static catalog (exact id, or a dated pin's undated id since #6070).
    // Issue #6070: only when there is a default to fit to a pinned model — an
    // explicit body effort is never clamped (nodeSpawnDefaults.ts) and the Default
    // model resolves to no levels — so the resolver's boot-window wait
    // (modelsForSpawn) is never spent on a spawn that cannot use the answer.
    // Issue #6166: a resume never waits on the catalog. Account-switch,
    // token-refresh, model-switch and relaunch respawns kill the old process
    // first and spawn under the rpcGateway deadline, so a boot-window wait would
    // lengthen the outage; a resume reads the cache (or the fallback) instead.
    const pinsModel =
      Boolean(opts.rawModel) ||
      (Boolean(opts.modelMode) && opts.modelMode !== "default");
    if (
      this.resolveModelEffortLevels &&
      (opts.agent ?? "claude") === "claude" &&
      !opts.effort &&
      pinsModel
    ) {
      try {
        const levels = await this.resolveModelEffortLevels(
          {
            rawModel: opts.rawModel,
            modelMode: opts.modelMode,
          },
          { wait: !opts.resumeSessionId }
        );
        if (levels) opts.modelEffortLevels = levels;
      } catch {
        // Fail-open — the daemon falls back to its static-catalog lookup.
      }
    }

    // Issue #6171: stamp the names a narrowing MCP set must deny, fresh for every
    // spawn and respawn. Here at the choke point so no path forwards a stale list.
    if (opts.mcpSet?.mode === "only") {
      try {
        opts.mcpKnown = this.mcpCatalog.knownNames(opts.directory);
      } catch {
        // The wrapper still denies the names it reads from the config itself.
        opts.mcpKnown = [];
      }
    }

    // Issue #7463: the last word before the order leaves. No `await` may stand
    // between this and the send, or the record can change in it.
    const refusal = opts.refuseSend?.();
    if (refusal) return refusal;

    // [perf] issue #2147: universal spawn choke-point timing. Every spawn path
    // (create, reconnect start-fresh, branch, scheduler, federation peer-incoming)
    // funnels through here, so this one stamp gives the local baseline for free
    // and the remote raw-RPC total. Additive log only; grep `[perf][spawn]`.
    // Issue #6646: queue the start context by TAG before the daemon RPC, only
    // while the gate is on (the start rule runs only then). A tag is generated
    // when the caller gave none, widening #2862's tag generation from managed
    // peers to every spawn that can create a row (the daemon uses a provided
    // tag on every path). Kept across an uncoded error: the RPC can time out
    // after the daemon started the session, and the late registration finds it.
    if (this.billableSwitchGate.mode === "on") {
      if (!opts.hapiSessionId) {
        opts.hapiSessionId = generateSessionId();
      }
      this.sessionCache.queuePendingBillableSwitchStartByTag(
        opts.hapiSessionId,
        opts.billableSwitchStart
      );
    }

    // Issue #6647 (Task 5, §4.2): note the spawn this hub asked for, by tag, once,
    // after every tag mint above (#2862, #6646); a later takeover then reads as
    // requested. A label only: it never fails or changes a spawn.
    if (opts.hapiSessionId) {
      try {
        this.runnerIdentity?.noteSpawnRequested(opts.hapiSessionId);
      } catch {
        // The registry fails open itself; this guards the spawn path regardless.
      }
    }

    // Issue #7444: say why the daemon may not refuse this start for the session
    // limit. Resolved here, last, from the hub's own record of the tag and its own
    // word only, so a value a caller put on the options never passes and any other
    // request stays as it was.
    const ownPlace = resolveOwnPlace(
      opts,
      opts.hapiSessionId
        ? this.sessionCache.getSessionByTag(opts.hapiSessionId)
        : undefined
    );
    if (ownPlace) opts.ownPlace = ownPlace;
    else delete opts.ownPlace;

    if (opts.hapiSessionId) this.inactiveCheck.startOrdered(opts.hapiSessionId);
    const perfSpawnT0 = Date.now();
    const result = await this.rpcGateway.spawnSession(opts);
    // Issue #6646: a CODED refusal (for example `at_capacity`) proves no child
    // exists, so both tag-keyed entries go at once. An uncoded error (the 75 s
    // timeout among them) keeps them for a late registration; the 30-minute
    // sweep ends any that never register.
    if (result.type === "error" && result.code && opts.hapiSessionId) {
      this.sessionCache.deletePendingBillableSwitchStartByTag(
        opts.hapiSessionId
      );
      this.sessionCache.deletePendingParentByTag(opts.hapiSessionId);
    }
    this.errorLogger?.info(
      `[perf][spawn] stage=syncEngine-spawnSession key=${opts.hapiSessionId ?? (result.type === "success" ? result.sessionId : "")} dir=${opts.directory} node=${opts.originatingNodeId ?? "local"} result=${result.type} ms=${Date.now() - perfSpawnT0}`,
      { category: "perf" }
    );

    // Issue #1698 (G2-edge, R2): classify a spawn-failure cause. The gate above
    // catches accounts ALREADY flagged unrefreshable. But the flag is set lazily
    // (tokenRefreshService marks it on invalid_grant), so an account can pass the
    // gate, fail to initialize, and only get flagged DURING the spawn attempt.
    // When the daemon returns a generic error and the bound account has since
    // become unrefreshable, re-tag the error as account_unrefreshable so the route
    // surfaces the actionable re-login state instead of a bare timeout.
    if (result.type === "error" && opts.accountUuid && this.accountService) {
      const acct = this.accountService.getRaw(opts.accountUuid);
      if (acct?.unrefreshable) {
        return {
          type: "error",
          message: `Account ${acct.emailAddress} became unrefreshable during spawn — user must re-login`,
          code: "account_unrefreshable",
        };
      }
    }

    // Issue #2434: surface the spawn-time pin on the session record immediately
    // so the header badge reads the pinned model instead of flashing "default"
    // until the first keepAlive arrives.
    //
    // 🔴 The DURABLE `metadata.modelMode` write deliberately does NOT happen
    // here. `updateMetadata` on the CLI side rebuilds the blob from that
    // process's LOCALLY CACHED metadata, so a server-side write racing the
    // CLI's own post-spawn stamps (claudeSessionId, launcherKind) is silently
    // clobbered — measured: `metadata.launcherKind` landed while
    // `metadata.modelMode` came back null. The pin is therefore stamped
    // CLI-side in `runClaude`, atomically in the SAME `updateMetadata` call as
    // `launcherKind`, exactly like safeMode / launcherKind / sessionRole.
    if (
      result.type === "success" &&
      (opts.modelMode !== undefined ||
        opts.effort !== undefined ||
        opts.rawModel !== undefined)
    ) {
      // Issue #2456: mirror the effort + raw-model spawn pins onto the record
      // immediately (same rationale as modelMode) so the header badge/effort tag
      // read them before the first keepAlive arrives.
      this.sessionCache.applySessionConfig(result.sessionId, {
        ...(opts.modelMode !== undefined ? { modelMode: opts.modelMode } : {}),
        ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
        ...(opts.rawModel !== undefined ? { rawModel: opts.rawModel } : {}),
      });
    }

    // Issue #3348: the non-claude native model is stamped CLI-side into
    // `metadata.nativeModel` (buildSessionMetadata reads HAPI_NATIVE_MODEL), NOT
    // server-side here — the SAME reason the durable modelMode pin above is
    // CLI-stamped: the CLI's updateMetadata rebuilds the blob from its local
    // cache, so a server-side write racing the CLI's post-spawn stamps is
    // silently clobbered. The daemon sets HAPI_NATIVE_MODEL in the gemini/codex
    // spawn env (sessionSpawner); the child reports it in its initial metadata.

    // Issue #2479: persist the spawn-originated parent link for a PM-spawned
    // managed peer. This is the ONLY spawn-path write of parent_session_id —
    // parentSessionId otherwise dead-ends at sessionSpawner.ts (destructured,
    // never used) and the session INSERT omits it. Fires ONLY for "spawn": a
    // branch persists via branchSession → updateSessionBranchInfo (which stamps
    // 'branch'), so skipping "branch"/undefined here dedupes the two writers.
    // The cache method resolves result.sessionId → the store uuid before the
    // UPDATE — result.sessionId is a tag on reattach paths, but a fresh managed-
    // peer spawn returns the uuid (expert-review 2026-08-02, R-1).
    if (
      result.type === "success" &&
      opts.parentSessionId &&
      opts.parentRelationship === "spawn"
    ) {
      this.sessionCache.updateSessionParentRelationship(
        result.sessionId,
        opts.parentSessionId,
        "spawn",
        managerStamp
      );
    } else if (result.type === "success" && managerStamp) {
      this.sessionCache.updateSessionManagerStamp(
        result.sessionId,
        managerStamp
      );
    }
    // Issue #7225 (R4): the post-success write of the mark, independent of both
    // arms above so neither can skip it. It queues by uuid when the child has not
    // registered yet; when the tag queue already applied it, it is a no-op (and
    // not logged twice).
    if (result.type === "success" && markOperatorFacing) {
      this.sessionCache.updateSessionOperatorFacing(
        result.sessionId,
        true,
        {
          route: "spawn",
          caller: { id: opts.parentSessionId ?? null, name: "spawner" },
        },
        { queueIfMissing: true }
      );
    }

    return result;
  }

  /**
   * Issue #6918 (R7): the hub's own pair for a cross-node spawn, derived from
   * the resolved LOCAL parent and the caller facts, then forwarded to the
   * receiving node (which never derives one itself).
   */
  deriveManagerStampForSpawn(
    opts: Pick<
      SpawnSessionOptions,
      | "parentSessionId"
      | "parentRelationship"
      | "spawnRequestedByParent"
      | "spawnCallerHeaderPresent"
    >
  ): ManagerStampWrite | undefined {
    return this.deriveSpawnManagerStamp({
      machineId: "",
      directory: "",
      ...opts,
    } as SpawnSessionOptions);
  }

  /**
   * Issue #6918: the spawn's manager stamp (see `managerStamp.ts` for the
   * order), or undefined for no decision. Skipped for a resume and for a tag
   * that already names a row (a reattach is not a new session).
   */
  private deriveSpawnManagerStamp(
    opts: SpawnSessionOptions
  ): ManagerStampWrite | undefined {
    if (!isManagerStampEnabled()) return undefined;
    if (opts.resumeSessionId) return undefined;
    const parent = opts.parentSessionId
      ? (this.sessionCache.getSession(opts.parentSessionId) ?? null)
      : null;
    const namespace = parent?.namespace ?? opts.successorOf?.namespace;
    if (opts.hapiSessionId && namespace) {
      try {
        if (
          this.store.sessions.findSessionIdByTag(
            opts.hapiSessionId,
            namespace
          ) !== null
        ) {
          return undefined;
        }
      } catch {
        return undefined;
      }
    }
    return deriveManagerStamp({
      enabled: true,
      successorEnabled: isManagerStampSuccessorEnabled(),
      successorOf: opts.successorOf ?? null,
      relationship: opts.parentRelationship,
      parentSessionId: opts.parentSessionId,
      parent,
      requestedByParent: opts.spawnRequestedByParent,
      callerHeaderPresent: opts.spawnCallerHeaderPresent,
      forwarded: opts.forwardedManagerStamp,
      isManager: candidate => {
        const session = this.sessionCache.getSession(candidate.id);
        return session ? this.isProjectManagerSession(session) : false;
      },
      parentHasOperatorMessage: candidate => {
        try {
          return (
            this.store.sessions.getLastOperatorMessageAt(candidate.id) !== null
          );
        } catch {
          // Unreadable: treat as messaged, so nothing is inherited (kept).
          return true;
        }
      },
    });
  }

  /**
   * #1778: Thin passthrough so the federated node-to-node reconnect endpoint
   * (web/routes/federation/sessionLifecycle.ts) can mark a session orphaned
   * when it detects the cwd is gone in its synchronous pre-check — BEFORE the
   * fire-and-forget reconnectSession kickoff that would otherwise swallow the
   * terminal error. Mirrors the markOrphaned call inside reconnectSession /
   * archiveSession (#1364). No new state — delegates to sessionCache.
   */
  markSessionOrphaned(sessionId: string, reason: string): void {
    this.sessionCache.markOrphaned(sessionId, reason);
  }

  /**
   * #3172: dissolve a scheduler-spawned session's link to its (deleted)
   * schedule — the schedule analogue of #2480's `dissolveChildSessions`. Nulls
   * `metadata.scheduleId` (keeping `source` as provenance) through the
   * version-checked patch, so the session becomes an independent top-level
   * session instead of pointing at a schedule that no longer exists.
   */
  async clearSessionScheduleLink(sessionId: string): Promise<boolean> {
    return this.sessionCache.updateSessionMetadataFields(sessionId, current => {
      const { scheduleId: _dropped, ...rest } = current;
      return rest;
    });
  }
  /**
   * Reconnect to an existing (disconnected) session by spawning a new
   * process with the --resume flag (issue #2080: delegated to SessionRespawn).
   */
  async reconnectSession(
    sessionId: string,
    // Issue #2301 (Task 4): forward the route abort signal to the bounded
    // wait-for-slot poll (a client disconnect cancels the wait).
    signal?: AbortSignal
  ): Promise<
    | { type: "success"; newSessionId: string }
    | { type: "error"; message: string; code?: string }
  > {
    return this.sessionRespawn.reconnectSession(sessionId, signal);
  }

  /**
   * Inject the target-account validator (issue #1456, Sub-Issue J). Wired in
   * web/server.ts after AccountService is constructed (AccountService
   * post-dates SyncEngine construction, so it cannot be a constructor arg).
   */
  setAccountService(svc: AccountValidator): void {
    this.accountService = svc;
  }

  /**
   * Inject the resolver for a key reference that names another node (issue
   * #6542). Wired in buildWebApp.ts beside setAccountService, with the one
   * SharedApiKeyService that also serves the spawn, launcher and picker.
   */
  setApiKeyRefResolver(fn: ApiKeyRefResolver): void {
    this.apiKeyRefResolver = fn;
  }

  /**
   * Inject the loop-cron lifecycle coupler (issue #2453, Task 7). Wired in
   * web/server.ts after the SystemJobsService exists. The hooks (session end →
   * auto-pause, reconnect → auto-resume, delete → purge) are all best-effort.
   */
  setLoopCronCoupler(coupler: LoopCronLifecycleCoupler): void {
    this.loopCronCoupler = coupler;
  }

  /**
   * Emit the R6 "loops resuming" SSE event (issue #2453, Task 14). Fired by the
   * lifecycle coupler after a reconnect auto-resumes the loops it auto-paused —
   * the web bridges it to the standard bottom-center toast.
   */
  emitLoopsResuming(signal: {
    sessionId: string;
    count: number;
    pausedAtMs: number;
  }): void {
    // TODO(#4912): legacy loops-resuming SyncEvent, kept for one release so a
    // pre-#4915 web client still toasts. Remove its SSE/web delivery once Sub C
    // (#4915) has shipped for a release.
    this.eventPublisher.emit({
      type: "loops-resuming",
      sessionId: signal.sessionId,
      count: signal.count,
      pausedAtMs: signal.pausedAtMs,
    });
    this.notifyUser(loopsResumingNotification(signal));
  }

  /**
   * Issue #1664 (epic #1662, Sub B): wire the turn-lifecycle orchestrator and
   * run the one-time BOOT orphan sweep (R5). A fresh server process tracks no
   * open turns in memory, so every persisted `status='open'` row is from a dead
   * prior generation and is orphaned here. Migrations have already run (Store
   * construction predates SyncEngine). The per-session resume sweep runs in
   * reconnectSession(). Off any session path; sweepOrphans is fail-open.
   */
  setTurnLifecycle(turnLifecycle: TurnLifecycle): void {
    this.turnLifecycle = turnLifecycle;
    const orphaned = turnLifecycle.sweepOrphans();
    if (orphaned > 0) {
      this.errorLogger?.info(
        `Turn boot sweep: marked ${orphaned} stale-open turn(s) orphaned (issue #1664)`,
        { category: "sync" }
      );
    }
  }

  /**
   * Issue #1883 (G3) — wire the out-of-band escalation surface post-construction
   * (mirror the `setTurnLifecycle` / `setAccountService` convention). No
   * construction-order dependency; keeps the constructor + all `new SyncEngine`
   * call sites untouched. Unset → session-fatal escalation degrades to G1+G2.
   */
  setNotifier(notifier: Notifier): void {
    this.notifier = notifier;
  }

  /**
   * Issue #4914 — wire the user-notification service post-construction (the
   * `setNotifier` convention). `getLocalNode` names this node on an
   * `account-unrefreshable` row, the value `GET /api/events` stamps on the legacy
   * event (#4461), so the web keeps its "Log in" action.
   */
  setNotificationService(
    service: Pick<NotificationService, "notify">,
    options?: { getLocalNode?: () => { nodeId: string; nodeLabel: string } }
  ): void {
    this.notificationService = service;
    this.getLocalNodeIdentity = options?.getLocalNode ?? null;
  }

  /**
   * Issue #4914 — raise a user notification for a server producer. Resolves the
   * namespace from the session when the producer does not pass one, and skips
   * when it cannot (there is no owner to scope the row to). Never throws: a
   * notification must never break the flow that raised it.
   */
  notifyUser(input: ProducerNotification): void {
    const service = this.notificationService;
    if (!service) return;
    try {
      const namespace =
        input.namespace ??
        (input.sessionId
          ? this.sessionCache.getSession(input.sessionId)?.namespace
          : undefined);
      if (!namespace) {
        // No owner to scope the row to: skip, but leave a trace naming it.
        console.warn(
          `[SyncEngine] notifyUser skipped ${input.kind}: no namespace for session ${input.sessionId ?? "(none)"}`
        );
        return;
      }
      let context = input.context;
      let title = input.title;
      if (input.kind === "account-unrefreshable") {
        if (this.getLocalNodeIdentity && context?.nodeId === undefined) {
          const node = this.getLocalNodeIdentity();
          context = {
            ...context,
            nodeId: node.nodeId,
            nodeLabel: node.nodeLabel,
          };
        }
        // The title must be the text the node-stamped HTTP 409 and SSE event
        // show (web `buildReloginToast`), or the toast layer's exact-text dedup
        // splits one refusal into two toasts. Same rule as the web: a node with
        // both an id and a label gets the node-named text; otherwise the
        // builder's unnamed message stays.
        const nodeId = context?.nodeId;
        const nodeLabel = context?.nodeLabel;
        if (
          typeof nodeId === "string" &&
          nodeId.length > 0 &&
          typeof nodeLabel === "string" &&
          nodeLabel.length > 0
        ) {
          title = formatReloginMessage({ nodeLabel });
        }
      }
      service.notify({ ...input, namespace, context, title });
    } catch (err) {
      console.error(
        `[SyncEngine] notifyUser failed for ${input.kind} (session ${input.sessionId ?? "(none)"}):`,
        err instanceof Error ? (err.stack ?? err.message) : String(err)
      );
    }
  }

  /**
   * Issue #3611 — inject the server-side `autoSelectOptimalAccount` preference
   * reader (wired from `index.ts` over the node's `settingsFile`). Unset ⇒
   * `spawnSession` stamps `false` and the daemon runs no optimal-pick (fail-closed,
   * so behavior is byte-identical to #3023 until the operator opts in — R3).
   */
  setAutoSelectOptimalAccountReader(reader: () => Promise<boolean>): void {
    this.readAutoSelectOptimalAccount = reader;
  }

  /**
   * Issue #6218 — inject the node's default spawn permission mode reader (wired
   * from `index.ts` over the node's `settingsFile`). Unset ⇒ a spawn that names
   * no posture gets the shared one-step-below-YOLO default.
   */
  setDefaultSpawnPermissionModeReader(
    reader: () => Promise<PermissionMode>
  ): void {
    this.readDefaultSpawnPermissionMode = reader;
  }

  /**
   * Issue #6218 — this node's default spawn permission mode, or `undefined` when
   * no reader is wired or it throws (callers then apply the shared non-YOLO
   * default through `resolveSpawnPosture`). The ONE read both `spawnSession`'s
   * stamp and the REST spawn route use, so the route's agent-escalation floor
   * judges exactly the posture the spawn will run with.
   */
  async getNodeDefaultSpawnPermissionMode(): Promise<
    PermissionMode | undefined
  > {
    try {
      return (await this.readDefaultSpawnPermissionMode?.()) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Issue #6028 — inject the model-effort resolver (wired from `buildWebApp.ts`,
   * which owns the model catalog). Unset ⇒ `spawnSession` stamps no
   * `modelEffortLevels` and the daemon uses its static-catalog lookup.
   */
  setModelEffortLevelsResolver(resolver: ModelEffortLevelsResolver): void {
    this.resolveModelEffortLevels = resolver;
  }

  /** Issue #6546: inject the model gate (wired from `buildWebApp.ts`). */
  setHarnessModelGate(gate: HarnessModelGate): void {
    this.harnessModelGate = gate;
  }

  /**
   * Issue #6546: the model gate, for `peekVerdict` (its contract is in
   * `docs/internal/architecture/harness-model-support.md`).
   */
  getHarnessModelGate(): HarnessModelGate | null {
    return this.harnessModelGate;
  }

  /**
   * Issue #7428 (D-4): inject the read of the node's model list (wired from
   * `buildWebApp.ts`). The session cache calls it with the model of a window
   * Claude Code only assumed, on every keep-alive that reports one, so it must
   * answer from memory. Unset: such a window is shown as unknown.
   */
  setModelCatalogReader(read: (model: string) => ClaudeModelsResponse): void {
    this.sessionCache.setModelCatalogReader(read);
  }

  /**
   * Issue #1883 (Phase 2, R7) — set the auto-abort config flag (default OFF).
   * Loaded from settings.json in `index.ts` and injected here.
   */
  setSessionFatalConfig(config: { autoAbortEnabled: boolean }): void {
    this.sessionFatalAutoAbortEnabled = config.autoAbortEnabled;
  }
  /**
   * Switch the Anthropic account bound to an ACTIVE session (issue #1456,
   * Sub-Issue J) — validate -> archive -> respawn under the new account, with
   * R4 rollback (issue #2080: delegated to AccountRestart).
   *
   * Issue #3633: a DISCONNECTED session STAGES the account pair instead — see
   * `AccountRestart.stageAccount`. The `!active` decision lives HERE in the
   * engine op (the round-11 `applySessionConfig` idiom), so the `/account` route
   * and the federation receiver carry no `!active` guard and inherit staging for
   * free. `AccountRestart.switchAccount` stays byte-stable and keeps `not_active`
   * as a defensive backstop for direct active-only callers. A null session falls
   * through to the delegate, which returns `session_not_found` as before.
   */
  async switchAccount(
    sessionId: string,
    accountUuid: string,
    // Issue #2299 (Task 4): thread the route abort signal to AccountRestart's
    // bounded pre-kill wait.
    signal?: AbortSignal
  ): Promise<
    | {
        type: "success";
        newSessionId: string;
        accountEmail: string;
        accountUuid: string;
        claudeAccount: ClaudeAccountInfo;
        /** Issue #4823: the binding now on the record — the federation receiver
         *  returns it so the hub's cache stops naming an API key. */
        authBinding: AuthBinding;
        staged?: boolean;
      }
    | { type: "error"; message: string; code?: string }
  > {
    const session = this.sessionCache.getSession(sessionId);
    // #7405 R3: before any AccountRestart code (so before #6771's hold).
    assertProtectedSeatAllows(
      session,
      session?.active ? "payment-switch" : "payment-stage"
    );
    if (session && !session.active) {
      // #3633: stageAccount validates + persists the pair with NO kill/respawn,
      // so it takes no abort signal (nothing to cancel). The #2299 pre-kill wait
      // only applies to the live active-session switch below.
      return this.accountRestart.stageAccount(sessionId, accountUuid);
    }
    // #7405 Task 16: the respawn's kill asks again (a seat protected meanwhile).
    return this.sayUndoneChange(
      sessionId,
      await runRestartScope({ sessionId, action: "payment-switch" }, () =>
        this.accountRestart.switchAccount(sessionId, accountUuid, signal)
      )
    );
  }

  /**
   * Issue #4823: switch (or, for a DISCONNECTED session, stage) a session's
   * payment method — a subscription account or a node-vault Anthropic API key.
   * Same `!active` routing as {@link switchAccount}; both target kinds share
   * `AccountRestart`'s one validation, persistence and rollback body.
   */
  async switchPaymentMethod(
    sessionId: string,
    target: PaymentMethodTarget,
    signal?: AbortSignal
  ): Promise<PaymentMethodSwitchResult | PaymentMethodStageResult> {
    const session = this.sessionCache.getSession(sessionId);
    assertProtectedSeatAllows(
      session,
      session?.active ? "payment-switch" : "payment-stage"
    ); // #7405 R3
    if (session && !session.active) {
      return this.accountRestart.stagePaymentMethod(sessionId, target);
    }
    // #7405 Task 16: as the account switch, asked again at the kill.
    return this.sayUndoneChange(
      sessionId,
      await runRestartScope({ sessionId, action: "payment-switch" }, () =>
        this.accountRestart.switchPaymentMethod(sessionId, target, signal)
      )
    );
  }

  /** #8010: a change that did not happen is said in the chat while the session is
   *  billed to an API key, because the page that asked may be closed. */
  private sayUndoneChange<T extends { type: string; code?: string }>(
    sessionId: string,
    result: T
  ): T {
    const set = this.sessionCache.getSession(sessionId)?.metadata;
    const undone = /^(at_capacity$|not_active$|switch_failed_)/.test(
      result.code ?? ""
    );
    if (!undone || !set?.apiKeyId) return result;
    const key = set.authBinding?.displayIdentity ?? set.apiKeyMasked;
    const line = `The change of this session's payment did not go through. It is still set to the API key "${key}", and its messages are billed to that key. Open Session Configuration to change it again.`;
    try {
      this.messageService.persistPinFenceNotice(sessionId, line);
    } catch (error) {
      const message = `#8010: the chat line was not written (${String(error)})`;
      this.errorLogger?.warn(message, { category: "sync", sessionId });
    }
    return result;
  }

  /**
   * Issue #1507: restart a bound session with a freshly refreshed token
   * (same-account; mid-inference sessions defer). Issue #2080: delegated to
   * AccountRestart.
   */
  async tokenRefreshRestart(
    sessionId: string,
    accountUuid: string,
    opts?: { force?: boolean }
  ): Promise<TokenRefreshAnswer> {
    const hostPid = (): number | undefined =>
      this.sessionCache.getSession(sessionId)?.metadata?.hostPid;
    this.signInWaitTimers.get(sessionId)?.refresh();
    const asked = hostPid();
    let answer: TokenRefreshAnswer | null = null;
    try {
      answer = await this.answerTokenRefresh(sessionId, accountUuid, opts);
      return answer;
    } finally {
      // Another number stands there by now, most often a new process that took the
      // new sign-in at its start. The daemon looks whether its own is gone; when it
      // still lives, the next question brings the word back.
      this.noteSignInWait(sessionId, hostPid() === asked ? answer : null);
    }
  }

  /**
   * #7735 (R5): the one writer of the page's word, for every answer to the
   * daemon's question. "Not now" sets it (`other` when the answer brings no word
   * of the look, as a protected seat's early one); anything else takes it back.
   * When the daemon stops asking no answer comes, so the word also goes by
   * itself (B8); each question starts that time anew.
   */
  private noteSignInWait(
    sessionId: string,
    answer: TokenRefreshAnswer | null
  ): void {
    clearTimeout(this.signInWaitTimers.get(sessionId));
    this.signInWaitTimers.delete(sessionId);
    const waits = answer?.type === "deferred";
    this.sessionCache.setSignInRestartWait(
      sessionId,
      waits ? { reason: answer.wait ?? "other", since: Date.now() } : null
    );
    if (!waits) return;
    const timer = setTimeout(
      () => this.noteSignInWait(sessionId, null),
      SIGN_IN_WAIT_STANDS_MS
    );
    timer.unref?.();
    this.signInWaitTimers.set(sessionId, timer);
  }

  private async answerTokenRefresh(
    sessionId: string,
    accountUuid: string,
    opts?: { force?: boolean }
  ): Promise<TokenRefreshAnswer> {
    // #7405 R6 (OD2: allowed), narrowed by Task 15: the restart of a guarded
    // seat passes by its named reason only when this node's daemon says it is
    // restarting the seat for a sign-in renewal of that account now; it comes
    // before #6771's hold and meets it like any session. OP-7 (the operator's
    // answer): a guarded seat is never forced mid-task; it waits until idle.
    // An unguarded session never asks the daemon (R10).
    const seat = this.sessionCache.getSession(sessionId);
    let episode: number | null = null;
    let verified: ProtectedSeatPass | undefined;
    if (seat && seatIsGuarded(seat)) {
      const decision = decideTokenRefreshOnSeat(
        seat,
        accountUuid,
        await this.daemonTokenRefreshPending(sessionId, accountUuid),
        { force: opts?.force, errorLogger: this.errorLogger }
      );
      if (decision.kind === "answer") return decision.result;
      episode = decision.episode;
      const passed = {
        pass: "token-refresh",
        errorLogger: this.errorLogger,
        note: `account ${accountUuid}`,
        episode,
      } as const;
      assertProtectedSeatAllows(seat, "token-refresh", passed);
      verified = passed.pass;
    }
    // Task 16: the respawn's kill asks again; only the pass verified above
    // carries over to it. A refusal there is answered, not thrown.
    let result: Awaited<ReturnType<AccountRestart["tokenRefreshRestart"]>>;
    try {
      result = await runRestartScope(
        {
          sessionId,
          action: "token-refresh",
          ...(verified ? { pass: verified } : {}),
        },
        () =>
          this.accountRestart.tokenRefreshRestart(
            sessionId,
            accountUuid,
            episode === null ? opts : { ...opts, force: false }
          )
      );
    } catch (err) {
      const now = this.sessionCache.getSession(sessionId);
      if (!isProtectedSeatRefusal(err) || !now) throw err;
      return tokenRefreshRefusedAtAct(now, err, this.errorLogger);
    }
    if (seat && episode !== null) {
      noteTokenRefreshOnSeat(
        seat,
        accountUuid,
        episode,
        result,
        opts?.force === true
      );
    }
    return result;
  }
  /**
   * Branch a session via Claude's --fork-session flag: create a NEW HAPI
   * session that inherits the parent's conversation history (issue #2080:
   * delegated to SessionRespawn).
   */
  async branchSession(
    sessionId: string,
    branchLabel?: string,
    claim?: Parameters<SessionRespawn["branchSession"]>[2]
  ): Promise<
    | { type: "success"; newSessionId: string }
    | { type: "error"; message: string; code?: string }
  > {
    return this.sessionRespawn.branchSession(sessionId, branchLabel, claim);
  }

  async checkPathsExist(
    machineId: string,
    paths: string[]
  ): Promise<Record<string, boolean>> {
    return await this.rpcGateway.checkPathsExist(machineId, paths);
  }

  async listDirectory(
    machineId: string,
    path: string
  ): Promise<DirectoryEntry[]> {
    return await this.rpcGateway.listDirectory(machineId, path);
  }

  // issue #3498: create a directory on the machine (New Session form's "New
  // folder"). Machine-scoped, mirroring listDirectory above — distinct from the
  // session-cwd-scoped createSessionDirectory (#2715). The daemon runs the
  // authoritative create-target UNION guard + realpath.
  async createDirectory(
    machineId: string,
    path: string,
    recursive: boolean
  ): Promise<DirectoryEntry> {
    return await this.rpcGateway.createDirectory(machineId, path, recursive);
  }

  getRecentPaths(machineId: string, namespace: string): string[] {
    return this.store.recentPaths.getRecentPaths(machineId, namespace);
  }

  addRecentPath(machineId: string, namespace: string, path: string): void {
    this.store.recentPaths.addRecentPath(machineId, namespace, path);
  }

  removeRecentPath(
    machineId: string,
    namespace: string,
    path: string
  ): boolean {
    return this.store.recentPaths.removeRecentPath(machineId, namespace, path);
  }

  async getGitStatus(
    sessionId: string,
    cwd?: string
  ): Promise<RpcCommandResponse> {
    return await this.rpcGateway.getGitStatus(sessionId, cwd);
  }

  async getGitDiffNumstat(
    sessionId: string,
    options: { cwd?: string; staged?: boolean; base?: string }
  ): Promise<RpcCommandResponse> {
    return await this.rpcGateway.getGitDiffNumstat(sessionId, options);
  }

  /**
   * issue #8045: the answer to a step that, as its path is written, meets one of the
   * places with Hapimatic's own data or the sign-ins on the session's machine. The session
   * asks too, on the disk; this comes first, so that it holds for one that was started
   * before it could ask. The home folder and the data folder are those of the session's
   * record. Without them nothing is known here, and the step goes on to the session.
   */
  private closedTo(
    sessionId: string,
    ...asked: {
      path: string;
      step: FileStep;
      cwd?: string;
      holding?: boolean;
    }[]
  ): { success: false; error: string } | undefined {
    const metadata = this.sessionCache.getSession(sessionId)?.metadata;
    if (!metadata?.path || !metadata.homeDir || !metadata.happyHomeDir) {
      return undefined;
    }
    const { home, host } = this.thisMachine;
    // Another machine can have a home folder of the same name.
    const onThisDisk = metadata.homeDir === home && metadata.host === host;
    const places = {
      home: metadata.homeDir,
      dataDir: metadata.happyHomeDir,
      configHome: onThisDisk ? process.env.XDG_CONFIG_HOME?.trim() : undefined,
      platform: metadata.os ?? process.platform,
      onThisDisk,
    };
    for (const question of asked) {
      const closed = closedAsWritten(
        { ...question, cwd: question.cwd ?? metadata.path },
        places
      );
      if (closed) return { success: false, error: closed.file };
    }
    return undefined;
  }

  async getGitDiffFile(
    sessionId: string,
    options: { cwd?: string; filePath: string; staged?: boolean; base?: string }
  ): Promise<RpcCommandResponse> {
    const { cwd, filePath: path } = options;
    const asked = { path, cwd, step: "read", holding: true } as const;
    const closed = this.closedTo(sessionId, asked);
    if (closed) return closed;
    return await this.rpcGateway.getGitDiffFile(sessionId, options);
  }

  async getGitRemoteUrl(
    sessionId: string,
    cwd?: string
  ): Promise<RpcCommandResponse> {
    return await this.rpcGateway.getGitRemoteUrl(sessionId, cwd);
  }

  async readSessionFile(
    sessionId: string,
    path: string
  ): Promise<RpcReadFileResponse> {
    const closed = this.closedTo(sessionId, { path, step: "read" });
    if (closed) return closed;
    return await this.rpcGateway.readSessionFile(sessionId, path);
  }

  async writeSessionFile(
    sessionId: string,
    options: { path: string; content: string; expectedHash?: string | null }
  ): Promise<RpcWriteFileResponse> {
    const { path } = options;
    const closed = this.closedTo(sessionId, { path, step: "change" });
    if (closed) return closed;
    return await this.rpcGateway.writeSessionFile(sessionId, options);
  }

  async listSessionDirectory(
    sessionId: string,
    path: string
  ): Promise<ListDirectoryResponse> {
    return await this.rpcGateway.listSessionDirectory(sessionId, path);
  }

  // issue #2715: the V2 mutating file ops delegate to the gateway, which routes
  // to the CLI handler where the authoritative path guard runs.
  async createSessionDirectory(
    sessionId: string,
    path: string
  ): Promise<RpcMutationResponse> {
    const closed = this.closedTo(sessionId, { path, step: "change" });
    if (closed) return closed;
    return await this.rpcGateway.createSessionDirectory(sessionId, path);
  }

  async renameSessionPath(
    sessionId: string,
    options: { path: string; newPath: string }
  ): Promise<RpcMutationResponse> {
    const closed = this.closedTo(
      sessionId,
      { path: options.path, step: "remove" },
      { path: options.newPath, step: "change" }
    );
    if (closed) return closed;
    return await this.rpcGateway.renameSessionPath(sessionId, options);
  }

  async deleteSessionPath(
    sessionId: string,
    options: { path: string; recursive?: boolean }
  ): Promise<RpcMutationResponse> {
    const { path } = options;
    const closed = this.closedTo(sessionId, { path, step: "remove" });
    if (closed) return closed;
    return await this.rpcGateway.deleteSessionPath(sessionId, options);
  }

  async runRipgrep(
    sessionId: string,
    args: string[],
    cwd?: string
  ): Promise<RpcCommandResponse> {
    return await this.rpcGateway.runRipgrep(sessionId, args, cwd);
  }

  async listSlashCommands(
    sessionId: string,
    agent: string
  ): Promise<{
    success: boolean;
    commands?: Array<{
      name: string;
      description?: string;
      source: "builtin" | "user";
    }>;
    error?: string;
  }> {
    return await this.rpcGateway.listSlashCommands(sessionId, agent);
  }
}
