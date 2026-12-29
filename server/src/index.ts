// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- The server composition root (init order + graceful
   shutdown); it was exactly at the 1500-line ceiling when #4913 wired the notify()
   service and its purge loop. The loop body lives in notifications/notificationPurge.ts
   to keep the growth to the wiring itself. Same #2077 convention as
   web/buildWebApp.ts; splitting the maintenance loops into a sibling module is the
   candidate follow-up. */
/**
 * HAPI Server - Main Entry Point
 *
 * Provides:
 * - Web app + HTTP API
 * - Socket.IO for CLI connections
 * - SSE updates for the web UI
 * - Optional Telegram bot for notifications and Mini App entrypoint
 */

import { hostname } from "node:os";
import { join } from "node:path";
import {
  createConfiguration,
  resolveDataPaths,
  type ConfigSource,
} from "./configuration";
import {
  acquireServerInstanceLock,
  instanceLockLine,
} from "./serverInstanceLock";
import { BootTimings } from "./bootTimings";
import { Store } from "./store";
import { TelemetryStore } from "./store/telemetryStore";
import { createTelemetryExecutorFromEnv } from "./telemetry/executor";
import { setCapabilityTelemetrySink } from "./capabilities/cataloged";
import { writeBootSelfKnowledge } from "./capabilities/selfKnowledgeBootWriter";
import { writeBootNodeDocs } from "./support/nodeDocs";
import { ScorecardStore } from "./store/scorecardStore";
import { TurnWriteService } from "./store/turns/turnWriteService";
import { TurnIdBySeqReader } from "./store/turns/turnIdBySeq";
import { TurnErrorMirrorService } from "./store/turns/turnErrorMirror";
import { startWorkflowLabelFill } from "./store/turns/workflowLabelEvents";
import {
  TurnLifecycle,
  type OrphanWatermarkUnresolved,
} from "./sync/turnLifecycle";
import {
  createParseStep,
  lastMessageTsMs,
} from "./sync/transcript/transcriptParser";
import { createPmReconcileStep } from "./sync/pmReconcileStep";
import { createBackgroundAgentSeedStep } from "./sync/backgroundAgentSeed";
import {
  createCliUsageStep,
  createEnrichStep,
  createOpenEnrichStep,
} from "./sync/turnEnrichment";
import { SyncEngine, type SyncEvent } from "./sync/syncEngine";
import { type BillableMode, resolveBillableMode } from "./billable/mode";
import {
  RUNNER_IDENTITY_ENFORCE_AVAILABLE,
  describeRunnerIdentityMode,
  pairWarning,
  resolveRunnerIdentityMode,
} from "./sync/runnerIdentityMode";
import { liveSessionInput, RunnerIdentity } from "./sync/runnerIdentity";
import { RunnerIdentityDaily } from "./store/runnerIdentityDaily";
import {
  CARRIED_FORWARD_ID_RULE,
  runBillableStartup,
} from "./store/billable/startup";
import { readClockSynced } from "./billable/clockSync";
import { MIRROR_BALANCE_RULE } from "./store/billable/intervalMirrorStore";
import {
  QueueDrainObserver,
  readFolderForDispatch,
  shouldHoldDispatch,
} from "./sync/queueDrainObserver";
import { OrphanGrantObserver } from "./sync/orphanGrantObserver";
import { SpendLimitNoticeObserver } from "./sync/spendLimitNoticeObserver";
import { ApiKeyCreditObserver } from "./sync/apiKeyCreditObserver";
import { SharedApiKeyService } from "./services/sharedApiKeyService";
import { createOrphanGrantStep } from "./sync/orphanGrantStep";
import { createCostStep } from "./sync/costStep";
import { NotificationHub } from "./notifications/notificationHub";
import { NotificationService } from "./notifications/notificationService";
import { resolveLocalNodeIdentity } from "./config/nodeLabel";
import { createNotificationPurgeLoop } from "./notifications/notificationPurge";
import {
  createSignInDeadlineAlertLoop,
  describeSignInEndingAlertSwitch,
  resolveSignInEndingAlertSwitch,
} from "./notifications/signInDeadlineAlertLoop";
import {
  buildApiKeyCreditAlertProducer,
  type ApiKeyCreditAlertProducer,
} from "./notifications/apiKeyCreditAlertLoop";
import { SignInDeadlineAlertService } from "./accounts/signInDeadlineAlertService";
import { SignInDeathAlertService } from "./accounts/signInDeathAlertService";
import {
  createSignInDeathAlertLoop,
  describeSignInDeathAlertSwitch,
} from "./notifications/signInDeathAlertLoop";
import {
  localDaemonAccountConfigsShared,
  localDaemonIsMachineRotator,
  readNodeAccountHealth,
  warnRoleUnknown,
} from "./services/accountHealth";
import { resolveAccountConfigsLayout } from "./services/accountConfigsLayout";
import { resolveInVmAccountConfigsDir } from "./services/accountLoginService";
import { readNativeSignInState } from "./services/nativeSignInState";
import {
  readFolderDeadline,
  readFolderSignInAt,
} from "./services/isolatedCredentialsSync";
import { parseAccessToken } from "./utils/accessToken";
import { NotifyPmNotifier } from "./notifications/notifier";
import { loadSessionFatalConfig } from "./config/sessionFatalConfig";
import { startWebServer } from "./web/server";
import {
  killLiveProbes,
  modelProbeParent,
  sweepDeadProbeFolders,
} from "./harness/modelSupportProbe";
import { readAutoSelectOptimalAccountPreference } from "./web/routes/preferences";
import { readDefaultSpawnPermissionModePreference } from "./web/routes/spawnPermissionPreference";
import { getOrCreateJwtSecret } from "./config/jwtSecret";
import { createSocketServer } from "./socket/server";
import { HeldMessages } from "./socket/handlers/cli/heldMessages";
import { MessageWriteRetryQueue } from "./socket/handlers/cli/messageWriteRetryQueue";
import { SSEManager } from "./sse/sseManager";
import { createWorktreePresenceTouch } from "./web/worktreePresence";
import { getOrCreateVapidKeys } from "./config/vapidKeys";
import { PushService } from "./push/pushService";
import {
  loadServerExtensions,
  type LoadedServerExtensions,
} from "./ext/loader";
import { scanFilesystemExtensions } from "./ext/fsLoader";
import { extensions as builtinServerExtensions } from "./extensions.generated";
import type { HeartbeatService } from "./extensions/heartbeat/heartbeatService";
import { SystemEventQueue } from "./heartbeat/systemEvents";
import {
  WorkflowReconcileService,
  createLinkReconcileTrigger,
} from "./workflow/workflowReconcileService";
import { loadWorkflowReconcileConfig } from "./config/workflowReconcileConfig";
import { InitiativeEventObserver } from "./sync/initiativeEventObserver";
import { createPinDeadlineLoop } from "./sync/pinDeadlines";
import { createWorkingFolderSweepLoop } from "./sync/workingFolderSweep";
import { createPinFollowLoop } from "./sync/pinFollow";
import { createApiKeyOrganizationPass } from "./services/apiKeyOrganizationPass";
import { resolvePinsEnabled } from "./config/pinsConfig";
import {
  enginePinByIdDeps,
  isPinLookupLocalOnly,
  lookupPinById,
} from "./sync/pinById";
import { resolvePinAnswersTimeZone } from "./sync/pinSubmission";
import { WebhookGapDetector } from "./workflow/webhookGapDetector";
import { loadGitHubWebhookConfig } from "./config/githubWebhookConfig";
// #1274: SchedulerService now lives in `builtin.scheduler` and is constructed by
// that extension. Core imports the TYPE only, to hand the heartbeat routes a
// resolver until #1275 moves them into `builtin.heartbeat` too.
import type { SchedulerService } from "./extensions/scheduler/scheduler/schedulerService";
import { AutoRecoveryService } from "./services/autoRecoveryService";
import { loadAutoRecoveryConfig } from "./config/autoRecoveryConfig";
import {
  AutoSwitchOnRateLimitService,
  composeEdgeObservers,
  type EdgeObserver,
} from "./services/autoSwitchOnRateLimit";
import { loadAutoSwitchConfig } from "./config/autoSwitchConfig";
import { ContextWatermarkService } from "./watermark/contextWatermarkService";
import { loadContextWatermarkConfig } from "./config/contextWatermarkConfig";
import { seedCompactAtOnce } from "./config/compactAtConfig";
import { DeferredApplyWatcher } from "./update/deferredApply";
import {
  launchUpdater,
  resolveLauncherConfig,
  watcherUpdateAvailable,
} from "./web/routes/update";
import { createSuccessorHandoffStep } from "./sync/successorHandoffStep";
import { ContextResetService, challengePendingOnDisk } from "./contextReset";
import { loadContextResetConfig } from "./config/contextResetConfig";
import { loadApprovalTokensConfig } from "./config/approvalTokensConfig";
import {
  activeClaimsOf,
  adaptEngineSend,
  contextResetTurnEvent,
  createContextResetStep,
  listUserRoleMessages,
} from "./sync/contextResetStep";
import { createCeilingGuardStep } from "./sync/ceilingGuardStep";
import { loadCeilingGuardConfig } from "./config/ceilingGuardConfig";
import { readHarnessSignalConfig } from "./sync/harnessSignals";
import { buildSuccessorHandoffDeps } from "./watermark/successorHandoffWiring";
import { readMaxConcurrency } from "./config/maxConcurrency";
import {
  UsageSampler,
  DEFAULT_SAMPLER_INTERVAL_MS,
  DEFAULT_HISTORY_PERSIST_MS,
} from "./accounts/usageHistory";
import {
  DEFAULT_PRESERVE_STALE_MS,
  DEFAULT_USAGE_STALE_AFTER_MS,
  UsageService,
} from "./accounts/usageService";
import { ProviderUsageService } from "./accounts/providerUsageService";
import { NicknameStore } from "./accounts/nicknameStore";
import { UsageAlertService } from "./accounts/usageAlertService";
import { AccountService } from "./services/accountService";
import { OutputStyleSyncService } from "./services/outputStyleSyncService";
import { SettingsSyncService } from "./services/settingsSyncService";
import { HarnessPollService } from "./harness/harnessPollService";
import { UpdateService } from "./selfUpdate/updateService";
import { setDaemonSpawnPaused } from "./utils/daemonControlClient";
import { harnessRegistry } from "./harness/registry";
import { ImpactService } from "./selfUpdate/impactService";
import { loadHarnessPollConfig } from "./config/harnessPollConfig";
import {
  loadFederationConfig,
  getFederationApiToken,
} from "./config/federationConfig";
import { NodeRegistry } from "./federation/nodeRegistry";
import { FileClaimSync } from "./federation/fileClaimSync";
import { FederationTerminalNodeHandler } from "./federation/federationTerminalNode";
import { DesktopProxyHandler } from "./web/desktopProxy";
import { RemoteTerminalProxy } from "./federation/remoteTerminalProxy";
import { PeerAnnouncer } from "./federation/peerAnnouncer";
import { HealthAggregator } from "./federation/healthAggregator";
import { AlertGenerator } from "./federation/alertGenerator";
import { AlertRingBuffer } from "./federation/alertRingBuffer";
import {
  createLocalOnlyHealthAggregator,
  resolveHealthAggregatorSettings,
} from "./federation/healthAggregatorSetup";
import {
  CPU_SAMPLER_INTERVAL_MS,
  gatherSystemHealth,
  recordCpuSample,
  SystemHealthMetricsSchema,
  type SystemHealthMetrics,
} from "./metrics/systemHealth";
import { parseEnvInt } from "./utils/rateLimitCounter";
import { JobRegistry, SupervisedLoop } from "@hapi/protocol";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import { getSettingsFile, readSettingsOrThrow } from "./config/settings";
import * as transcriptIndexer from "./services/transcriptIndexer";
import * as transcriptArchive from "./services/transcriptArchive/archiver";
import * as throughput from "./throughput";
import * as recordKeeper from "./recordKeeper";
import * as cacheKeepalive from "./cacheKeepalive";
import * as turnMirrorWiring from "./federation/turnMirrorWiring";
import {
  JOB_ALERTS_ENV,
  JOB_ALERT_CONFIRM_MS_ENV,
  JobAlertRouter,
  resolveConfirmFloorMs,
  resolveJobAlertGate,
} from "./systemJobs/jobAlertRouter";
import { readSelfUnit } from "./systemJobs/jobAlertMessage";
import {
  DaemonJobsReader,
  DaemonJobsMonitor,
} from "./systemJobs/daemonJobsReader";
import type { Server as BunServer } from "bun";
import { ErrorLogger } from "./logging/errorLogger";
import { createErrorLogCleanupLoop } from "./logging/errorLogCleanupLoop";
import { startSinkReconciler } from "./feedback/sinkForward";
import { resolveFeedbackSinkConfig } from "./config/serverSettings";
import { initSentry } from "./sentry";
import { VERSION } from "./version.generated"; // eslint-disable-line -- generated file
import {
  describeBillableSwitchGate,
  resolveBillableSwitchGate,
} from "./config/billableSwitchConfig";
import {
  detectCapabilities,
  setProcessBillableSwitchGate,
  setProcessBillingCategoriesState,
  setProcessClaudePath,
} from "./federation/capabilityDetector";
import {
  describeBillingCategoriesOwner,
  resolveBillingCategoriesOwner,
} from "./config/billingCategoriesConfig";
import { BillableSwitchService } from "./billableSwitch/billableSwitchService";
import {
  getServerInstanceKind,
  initServerInstanceKind,
} from "./services/serverInstanceKind";
import {
  describeBillableTrackingStartup,
  runBillableTrackingStartup,
  startTrackingReconcileRetry,
  trackingStartupGateFlag,
} from "./billableSwitch/trackingStartup";
import {
  initProtectedSeatGuard,
  logProtectedSeat,
  seatIsGuarded,
  setProtectedSeatNoticeSender,
} from "./sync/protectedSeat";
import { DisconnectCleanup } from "./sync/disconnectCleanup";
import {
  createProtectedSeatNoticeSender,
  setProtectedSeatNoticePush,
} from "./push/protectedSeatNotice";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyBunServer = BunServer<any>;

/**
 * Parse HAPI_USAGE_ALERT_THRESHOLDS (comma-separated, e.g. "80,90") into a sorted
 * unique number[] in (0,100]. Falls back to [80, 90] when unset/empty/invalid
 * (epic #1855, Sub H / #1863).
 */
function parseUsageAlertThresholds(raw: string | undefined): number[] {
  const fallback = [80, 90];
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Array.from(
    new Set(
      raw
        .split(",")
        .map(s => parseInt(s.trim(), 10))
        .filter(n => Number.isFinite(n) && n > 0 && n <= 100)
    )
  ).sort((a, b) => a - b);
  return parsed.length > 0 ? parsed : fallback;
}

/** Format config source for logging */
function formatSource(source: ConfigSource | "generated"): string {
  switch (source) {
    case "env":
      return "environment";
    case "file":
      return "settings.json";
    case "default":
      return "default";
    case "generated":
      return "generated";
  }
}

let syncEngine: SyncEngine | null = null;
let queueDrainObserver: QueueDrainObserver | null = null;
let orphanGrantObserver: OrphanGrantObserver | null = null;
let spendNoticeObserver: SpendLimitNoticeObserver | null = null;
let apiKeyCreditObserver: ApiKeyCreditObserver | null = null;
// Issue #6978: the requesting side the observer reports a foreign key's
// out-of-credit refusal through. Set once federation has loaded; the observer,
// built earlier, reads it late.
let apiKeyCreditReporter: SharedApiKeyService | null = null;
let initiativeEventObserver: InitiativeEventObserver | null = null;
let webhookGapDetector: WebhookGapDetector | null = null;
let turnWriteService: TurnWriteService | null = null;
let messageWriteRetryQueue: MessageWriteRetryQueue | null = null;
let turnLifecycle: TurnLifecycle | null = null;
let webServer: AnyBunServer | null = null;
let sseManager: SSEManager | null = null;
let notificationHub: NotificationHub | null = null;
let loadedExtensions: LoadedServerExtensions | null = null;
let workflowReconcileService: WorkflowReconcileService | null = null;
let autoRecoveryService: AutoRecoveryService | null = null;
let autoSwitchService: AutoSwitchOnRateLimitService | null = null;
let contextWatermarkService: ContextWatermarkService | null = null;
// #6559: the context-reset service. Constructed after the turn lifecycle (below)
// and referenced earlier by late-bound closures (socket, queue drain, finalize).
let contextResetService: ContextResetService | null = null;
let deferredApplyWatcher: DeferredApplyWatcher | null = null;
let usageSampler: UsageSampler | null = null;
// Issue #3809: constructed alongside usageService (below), but referenced earlier
// by the createSocketServer onProviderUsageSnapshot closure — a `let` + lazy
// closure, mirroring turnLifecycle. Non-null by the time any codex session runs.
let providerUsageService: ProviderUsageService | null = null;
let nodeRegistry: NodeRegistry | null = null;
// #1969 (File Conflict Monitor Sub D): the federation claim-sync replica. Built
// unconditionally (even standalone — the /file-claims union route reads it), and
// passed to NodeRegistry (merge/drop) when federation is enabled.
let fileClaimSync: FileClaimSync | null = null;
let peerAnnouncer: PeerAnnouncer | null = null;
// #2627 (Sub-Issue E): custom output-style store + cross-node replicator.
let outputStyleSyncService: OutputStyleSyncService | null = null;
// #2624 (Sub-Issue B): federation-global settings store + cross-node replicator.
let settingsSyncService: SettingsSyncService | null = null;
// #1770 (epic #1769): server-side daily harness self-update detection poll.
let harnessPollService: HarnessPollService | null = null;
// #1772 (Sub C, epic #1769): on-demand impact-analysis orchestrator + coordinator.
let impactService: ImpactService | null = null;
// #1774 (Sub E, epic #1769): the privileged update/rollback orchestrator facade.
let updateService: UpdateService | null = null;
let healthAggregator: HealthAggregator | null = null;
let remoteTerminalProxy: RemoteTerminalProxy | null = null;
// #1963: index.ts maintenance loops are supervised (self-heal + registry rows).
let cleanupLoop: SupervisedLoop | null = null;
let walCheckpointLoop: SupervisedLoop | null = null;
let cpuSamplerLoop: SupervisedLoop | null = null; // #6156
let pinDeadlineLoop: SupervisedLoop | null = null; // #6452
let workingFolderSweepLoop: SupervisedLoop | null = null; // #7083
let pinFollowLoop: SupervisedLoop | null = null; // #6456
let apiKeyOrganizationPass: SupervisedLoop | null = null; // #6790
let workflowLabelFill: { stop(): void } | null = null; // #7485
let notificationPurgeLoop: SupervisedLoop | null = null; // #4913
let signInDeadlineAlertLoop: SupervisedLoop | null = null; // #6161
let signInDeathAlertLoop: SupervisedLoop | null = null; // #6162
let apiKeyCreditAlertLoop: ApiKeyCreditAlertProducer | null = null; // #6978
let feedbackSinkLoop: SupervisedLoop | null = null; // #2911
let notificationService: NotificationService | null = null;

async function main() {
  console.log("HAPI Server starting...");
  // Issue #4213: names every step of the start; `boot.line()` is logged once the
  // port is open. A mark ends the step that began at the mark before it.
  const boot = new BootTimings();

  // The server instance lock (issue #6651, Task G), before anything opens the
  // database or writes settings: a second server process on the same database
  // waits up to 90 s for the holder, then exits with code 75, having opened no
  // database and written no settings (at most the lock file, when it did not
  // exist). Never delete `<database>.server.lock` while a server runs.
  const instanceLock = await acquireServerInstanceLock({
    dbPath: resolveDataPaths().dbPath,
    version: VERSION,
    onWaiting: line => console.log(line),
  });
  boot.mark("instanceLock");
  console.log(instanceLockLine(instanceLock));
  if (instanceLock.kind === "refused") process.exit(75);

  // Load configuration (async - loads from env/file with persistence)
  const config = await createConfiguration();
  initProtectedSeatGuard(); // #7405 R11: read once at start, boot line when off
  // Issue #6756 (R13): the instance kind is read before any account consumer starts (the
  // usage sampler below runs long before buildWebApp), so a test instance's inherited
  // store is hidden from the very first read. buildWebApp re-reads it and logs it.
  initServerInstanceKind({
    dataDir: config.dataDir,
    serverPort: config.webappPort,
  });

  // Display CLI API token information
  if (config.cliApiTokenIsNew) {
    console.log("");
    console.log("=".repeat(70));
    console.log("  NEW CLI_API_TOKEN GENERATED");
    console.log("=".repeat(70));
    console.log("");
    console.log(`  Token: ${config.cliApiToken}`);
    console.log("");
    console.log(`  Saved to: ${config.settingsFile}`);
    console.log("");
    console.log("=".repeat(70));
    console.log("");
  } else {
    console.log(
      `[Server] CLI_API_TOKEN: loaded from ${formatSource(config.sources.cliApiToken)}`
    );
  }

  // Display other configuration sources
  console.log(
    `[Server] WEBAPP_PORT: ${config.webappPort} (${formatSource(config.sources.webappPort)})`
  );
  console.log(
    `[Server] WEBAPP_URL: ${config.miniAppUrl} (${formatSource(config.sources.webappUrl)})`
  );

  if (!config.telegramEnabled) {
    console.log("[Server] Telegram: disabled (no TELEGRAM_BOT_TOKEN)");
  } else {
    const tokenSource = formatSource(config.sources.telegramBotToken);
    console.log(`[Server] Telegram: enabled (${tokenSource})`);
  }

  boot.mark("configuration");
  const store = new Store(config.dbPath);
  boot.mark("store");
  // Issue #6778 PR-A (plan 3.4 step 4): the rows billable tracking writes at
  // start-up, once, before the gate is resolved (the Store's migrations write
  // no row). The step catches its own failure; this `try` only keeps a throw
  // from ever stopping the boot.
  let trackingStartup: ReturnType<typeof runBillableTrackingStartup> | null =
    null;
  try {
    trackingStartup = runBillableTrackingStartup(store);
    console.log(describeBillableTrackingStartup(trackingStartup));
    // #6778 PR-B (3.4 step 6): a session the reconcile could not settle is
    // retried every five minutes (and before each write to it).
    startTrackingReconcileRetry(store);
  } catch (error) {
    console.error(
      "[Server] Billable tracking start-up step threw:",
      error instanceof Error ? error.message : error
    );
  }
  // Issue #6646: the billable-sessions gate, resolved ONCE for this process
  // (the store's readiness check has run by now). A node whose event table
  // holds any row never runs dark: with the variable unset or not on it runs
  // `closed`. Every reader takes this one value.
  const billableSwitchGateState = resolveBillableSwitchGate({
    storageReady: store.billableSwitchStorageReady,
    hasEvents: () => store.billableSwitch.hasAnyEvent(),
    startup: trackingStartupGateFlag(trackingStartup),
  });
  console.log(describeBillableSwitchGate(billableSwitchGateState));
  setProcessBillableSwitchGate(billableSwitchGateState);
  boot.mark("billableTracking");
  const telemetryStore = new TelemetryStore(
    join(config.dataDir, "telemetry.db"),
    () => boot.mark("telemetryOpen")
  );
  boot.mark("telemetryPrune");
  // Issue #3742: wire the cataloged() middleware's capability-invocation tap to
  // the TelemetryStore. Registered here (NOT web/server.ts, which is at its
  // max-lines ceiling — KD-6). With no sink the tap is a silent no-op, so a
  // capability event is only persisted once this line runs at boot.
  setCapabilityTelemetrySink(event => {
    telemetryStore.insertEvent({
      filePath: event.filePath,
      fileType: event.fileType,
      eventType: event.eventType,
      sessionId: event.sessionId,
    });
  });
  // Backfill any missing daily aggregates on startup (in-thread; #4213 owns this boot job).
  try {
    const days = telemetryStore.aggregateMissing();
    if (days > 0)
      console.log(`[TelemetryStore] Backfilled ${days} day(s) of aggregates`);
  } catch (err) {
    console.error("[TelemetryStore] Aggregation backfill failed:", err);
  }
  boot.mark("telemetryBackfill");
  // Issue #3128: the Harness Scorecard store (its own scorecard.db, mirroring the
  // telemetry wiring). Rebuild the rollup snapshot from any events persisted
  // across the last restart.
  const scorecardStore = new ScorecardStore(
    join(config.dataDir, "scorecard.db")
  );
  try {
    const cells = scorecardStore.aggregateMissing();
    if (cells > 0)
      console.log(`[ScorecardStore] Rebuilt ${cells} rollup row(s)`);
  } catch (err) {
    console.error("[ScorecardStore] Rollup rebuild failed:", err);
  }
  boot.mark("scorecard");
  const errorLogger = new ErrorLogger(store.errorLogs);
  // Issue #6516: the Analytics reads run in a query worker so a scan of
  // telemetry.db never blocks this thread. Built after `store` (its migrations
  // must finish before the worker opens hapi.db read-only).
  const telemetryExecutor = createTelemetryExecutorFromEnv({
    telemetryPath: join(config.dataDir, "telemetry.db"),
    hapiPath: config.dbPath,
    telemetryStore,
    getTurnAnalytics: () => store.turnAnalytics,
    errorLogger,
  });
  const jwtSecret = await getOrCreateJwtSecret();
  const vapidKeys = await getOrCreateVapidKeys(config.dataDir);
  const vapidSubject = process.env.VAPID_SUBJECT ?? "mailto:admin@hapi.run";
  const pushService = new PushService(
    vapidKeys,
    vapidSubject,
    store,
    errorLogger
  );
  errorLogger.setPushService(pushService);
  // #3631: deferred re-attempt queue for a SQLITE_BUSY `socket.on("message")`
  // write (ruling D1) — constructed before the socket server so the CLI handlers
  // can hand busy writes to it; flushed at shutdown next to turnWriteService.
  // #8019: what it would drop waits in the room, whose engine comes later.
  messageWriteRetryQueue = new MessageWriteRetryQueue(errorLogger, {
    room: new HeldMessages(errorLogger, () => syncEngine),
  });

  // #1963: one runtime job registry per process. The node-local services
  // below are constructed before federationConfig loads, so resolve the
  // federation nodeId early for correct per-node grouping in the System Jobs
  // portal (Sub-D #1964). Re-resolved (cheap file read) by the federation
  // block further down.
  const jobRegistry = new JobRegistry();
  const jobNodeId =
    loadFederationConfig(
      await readSettingsOrThrow(getSettingsFile(config.dataDir))
    )?.nodeId ?? "standalone";
  // #1963 R6: every stall and death is written to ErrorLogger. One sink for
  // all loops. #1964 (Sub-D) + #6245: the job alert router then decides whether
  // anyone is paged. A stall pages only after it outlasts its confirmation
  // window, a death at once, and only for a job whose policy row allows it, on
  // an instance whose gate is on (not a test or dev instance, not a tenant VM).
  const jobAlertGate = resolveJobAlertGate(process.env, {
    instanceKind: getServerInstanceKind(),
    listenPort: config.webappPort,
    tenantVm: isTenantVm(),
  });
  console.log(
    `[JobAlerts] paging ${jobAlertGate.enabled ? "on" : "off"} (source: ${jobAlertGate.source})`
  );
  if (jobAlertGate.ignored !== undefined) {
    console.warn(
      `[JobAlerts] ignoring ${JOB_ALERTS_ENV}=${JSON.stringify(jobAlertGate.ignored)} (use 1/true/yes/on or 0/false/no/off)`
    );
  }
  const jobAlertConfirmFloor = resolveConfirmFloorMs(process.env);
  if (jobAlertConfirmFloor.ignored !== undefined) {
    console.warn(
      `[JobAlerts] ignoring ${JOB_ALERT_CONFIRM_MS_ENV}=${JSON.stringify(jobAlertConfirmFloor.ignored)} (use a positive whole number of milliseconds)`
    );
  }
  const jobAlertRouter = new JobAlertRouter({
    pushService,
    errorLogger,
    enabled: jobAlertGate.enabled,
    minConfirmMs: jobAlertConfirmFloor.ms,
    self: readSelfUnit(),
    // The current row of one job: the server's own registry, or the daemon
    // monitor's cached snapshot (assigned below, before any loop starts).
    getJob: (name, jobProcess) =>
      jobProcess === "daemon"
        ? daemonJobsMonitor.getCached().find(row => row.name === name)
        : jobRegistry.get(name),
    // The server's registry is always readable; the daemon's rows are only
    // as good as the last poll, and a failed poll leaves none.
    canReadJobs: jobProcess =>
      jobProcess === "server" || daemonJobsMonitor.hasSnapshot(),
  });
  jobRegistry.setEventSink(event => {
    // A recovery (`ok`) is recorded by the router, with the stall's length.
    if (event.status === "stalled" || event.status === "dead") {
      errorLogger.warn(
        `Supervised loop ${event.name} ${event.status}: ${event.error ?? "no detail"}`,
        {
          category: "supervised-loop",
          context: {
            job: event.name,
            node: event.node,
            status: event.status,
            lastError: event.error,
          },
        }
      );
    }
    jobAlertRouter.route(event, "server");
  });

  // #1964 (Sub-D): pull the daemon process's job registry (a co-located separate
  // process) so the System Jobs portal shows daemon loops, and drive their stall
  // alerts server-side (the daemon has no push channel). Best-effort — a down
  // daemon never breaks the portal.
  const daemonJobsReader = new DaemonJobsReader({
    dataDir: config.dataDir,
    getLocalNodeId: () => jobNodeId,
    errorLogger,
  });
  const daemonJobsMonitor = new DaemonJobsMonitor(daemonJobsReader, event => {
    if (event.status === "stalled" || event.status === "dead") {
      errorLogger.warn(
        `Daemon loop ${event.name} ${event.status}: ${event.error ?? "no detail"}`,
        {
          category: "supervised-loop",
          context: {
            job: event.name,
            node: event.node,
            status: event.status,
            lastError: event.error,
          },
        }
      );
    }
    jobAlertRouter.route(event, "daemon");
  });
  const daemonJobsPollLoop = new SupervisedLoop({
    name: "daemon-jobs-poll",
    node: jobNodeId,
    intervalMs: 15_000,
    registry: jobRegistry,
    tick: () => daemonJobsMonitor.tick(),
  });
  daemonJobsPollLoop.start();

  sseManager = new SSEManager(30_000, errorLogger, {
    node: jobNodeId,
    jobRegistry,
  });
  // #3202: on a worktree instance, record browser presence (SSE) into a
  // per-instance sidecar so the TTL idle-reaper spares web-UI-only instances
  // with a browser attached. Returns null (no-op) on prod/dev.
  sseManager.setPresenceHook(createWorktreePresenceTouch(config));

  // Issue #6647 (Task 3, R9): the runner identity mode, read once here; no
  // other module reads HAPI_RUNNER_IDENTITY. Logged beside the billable line.
  const runnerIdentityResolved = resolveRunnerIdentityMode(
    process.env.HAPI_RUNNER_IDENTITY,
    { enforceAvailable: RUNNER_IDENTITY_ENFORCE_AVAILABLE }
  );
  // Issue #6647 (Task 4): the one runner identity registry, built before the
  // socket server and handed to it and to the engine. Its build and hand-over
  // time is the start-up timing line's `runnerIdentity` figure.
  const runnerIdentityStartedAt = performance.now();
  const runnerIdentity = new RunnerIdentity({
    store: store.sessions,
    mode: runnerIdentityResolved.mode,
    logger: errorLogger,
    resolution: runnerIdentityResolved,
  });
  let runnerIdentityMs = performance.now() - runnerIdentityStartedAt;

  // #7582: what follows a connection that stayed lost for 30 s.
  const disconnectCleanup = new DisconnectCleanup({
    getSession: sessionId => syncEngine?.getSession(sessionId),
    hasConnectedCli: sessionId =>
      syncEngine?.hasConnectedCli(sessionId) ?? false,
    readSessionWindow: async sessionId =>
      (await syncEngine?.readSessionWindow(sessionId)) ?? {
        ...{ askable: true, read: null },
      },
    errorLogger,
  });

  const socketServer = createSocketServer({
    store,
    runnerIdentity,
    jwtSecret,
    errorLogger,
    messageWriteRetryQueue,
    getSession: sessionId =>
      syncEngine?.getSession(sessionId) ?? store.sessions.getSession(sessionId),
    onWebappEvent: (event: SyncEvent) => syncEngine?.handleRealtimeEvent(event),
    onSessionAlive: payload => syncEngine?.handleSessionAlive(payload),
    onSessionEnd: payload => syncEngine?.handleSessionEnd(payload),
    // #7526: nothing leaves the queue without a connection; this wakes it.
    onSessionConnected: (sid, key) => queueDrainObserver?.connected(sid, key),
    onMachineAlive: payload => syncEngine?.handleMachineAlive(payload),
    // Epic #1662, Sub B (#1664): per-turn telemetry boundaries. Lazy closures
    // (mirrors onSessionAlive) — turnLifecycle is constructed after the
    // federation nodeId is resolved, well before the HTTP server accepts
    // connections, so it is non-null by the time any turn event arrives.
    onTurnOpen: event => turnLifecycle?.openTurn(event),
    onTurnFinalize: event => turnLifecycle?.finalizeTurn(event),
    // Issue #3809: a codex pacing snapshot → ProviderUsageService (lazy closure
    // over the `let` above, mirroring the turn handlers; the service is
    // constructed alongside usageService before the HTTP server accepts codex
    // sessions). NEVER reaches turnLifecycle — provider usage stays out of turns.
    onProviderUsageSnapshot: event =>
      providerUsageService?.recordCodexSnapshot(
        event.accountUuid,
        event.windows
      ),
    // Archive session after CLI disconnect grace timeout (Issue #849)
    onArchiveSession: sessionId => {
      // #7405 R6: skip a protected seat; the force-kill watchdog decides later
      // from the liveness probe. #7582 checks it again at every question.
      const graceSeat = syncEngine?.getSession(sessionId);
      if (seatIsGuarded(graceSeat)) {
        logProtectedSeat(errorLogger, graceSeat!, "disconnect-grace", "warn");
        return;
      }
      // #1603: CLI-disconnect-grace archive is a TERMINAL archive (no respawn
      // follows) — reap the launcher's hapimatic-remote window B. #7582: only
      // once its machine has found the session's OWN window (A) dead or empty.
      // A rejection is caught there (#6264).
      disconnectCleanup.graceExpired(sessionId, stillHolds =>
        syncEngine?.archiveSession(sessionId, {
          reapRemoteWindow: true,
          stillHolds,
        })
      );
    },
    // Federation: late-bound getters for terminal proxy (hub only)
    getRemoteTerminalProxy: () => remoteTerminalProxy,
    findNodeForSession: sessionId =>
      nodeRegistry?.findNodeForSession(sessionId) ?? null,
    // #6559: the CLI socket's context-reset arm/disarm/result (late-bound).
    getContextReset: () => contextResetService,
  });
  // Issue #6647 (Task 4): the registry reads a session's sockets from the /cli
  // rooms each time; it keeps no socket map of its own. #7735: a pane's program
  // that has answered its end stands in `ended:<id>` until its socket closes.
  const runnerIdentityBindStartedAt = performance.now();
  const cliNamespace = socketServer.io.of("/cli");
  runnerIdentity.bindLiveSockets(sessionId => {
    const { rooms } = cliNamespace.adapter;
    const sockets = [];
    for (const room of ["session", "ended"]) {
      for (const id of rooms.get(`${room}:${sessionId}`) ?? []) {
        const socket = cliNamespace.sockets.get(id);
        if (socket) sockets.push({ id: socket.id, data: socket.data });
      }
    }
    return sockets;
  });
  runnerIdentityMs += performance.now() - runnerIdentityBindStartedAt;

  // Issue #6647 (Task 9a, ruling GATE): the daily snapshot, written now (part
  // of the runnerIdentity figure), every five minutes on an unref'd timer, and
  // at a graceful shutdown; nothing in off. No socket is connected yet, so this
  // first write's node-wide count is 0; later writes read the engine.
  const runnerIdentityDailyStartedAt = performance.now();
  runnerIdentity.setDaily(new RunnerIdentityDaily(store.getRawDb(), jobNodeId));
  const writeRunnerIdentityDaily = (boot: boolean): boolean =>
    runnerIdentity.writeDailySnapshot({
      boot,
      unidentifiedLive: () =>
        runnerIdentity.listUnidentifiedLive(
          (syncEngine?.getSessions() ?? []).map(liveSessionInput)
        ).length,
    });
  writeRunnerIdentityDaily(true);
  runnerIdentity.startSnapshotTimer(() => writeRunnerIdentityDaily(false));
  runnerIdentityMs += performance.now() - runnerIdentityDailyStartedAt;

  boot.mark("services");

  // Issue #5819 (D5 = B): stamp the cross-node placement marker on sessions
  // another node placed here before the fix. Runs once per database, after this
  // node's own federation id is known (jobNodeId) and BEFORE the SyncEngine
  // loads its session cache, so their relaunches re-check the key is shared.
  store.backfillApiKeyPlacement(jobNodeId === "standalone" ? null : jobNodeId);

  // Issue #6586: billable intervals. The mode is read here once (and nowhere
  // else), and the start-up step runs in every mode BEFORE the SyncEngine loads
  // every session's stored timer into memory (a running hub never re-reads it)
  // and before the web server listens (the step treats every open row as left
  // by a previous process, which holds only until the first CLI reconnects).
  // A failed step runs this boot as `off`, so exactly one writer owns the
  // timer and intervals recorded without a completed step are never
  // subtracted from what the next good boot carries forward.
  const billableResolved = resolveBillableMode();
  let billableEffectiveMode: BillableMode = billableResolved.mode;
  let billableStartupCounts = "";
  let legacyCarriedForwardRows = 0;
  // Issue #6651 (the cap's record): read once per boot, bounded to one second,
  // outside the step's transaction; a record, never a gate.
  const clockSynced = readClockSynced();
  try {
    const startupStartedAt = performance.now();
    const result = runBillableStartup(store.getRawDb(), {
      nodeId: jobNodeId,
      mode: billableResolved.mode,
      nowMs: Date.now(),
      clockSynced,
    });
    const startupMs = Math.round(performance.now() - startupStartedAt);
    legacyCarriedForwardRows = result.legacyCarriedForwardRows;
    // Issue #6651: the excess the step found, the rows written before the id
    // rule, the step's time and the two rule constants.
    billableStartupCounts =
      ` openingBalanceRows=${result.openingBalanceRows}` +
      ` carriedForwardRows=${result.carriedForwardRows}` +
      ` repairedRows=${result.repairedRows}` +
      ` timersChanged=${result.timersChanged}` +
      ` excessSessions=${result.excessSessions}` +
      ` excessMs=${result.excessMs}` +
      ` legacyCarriedForwardRows=${result.legacyCarriedForwardRows}` +
      ` startupMs=${startupMs}` +
      ` carriedForwardIdRule="${CARRIED_FORWARD_ID_RULE}"` +
      ` mirrorBalanceRule="${MIRROR_BALANCE_RULE}"`;
  } catch (error) {
    billableEffectiveMode = "off";
    errorLogger.error(
      `billable intervals start-up step failed; this boot runs as off: ${
        error instanceof Error ? error.message : String(error)
      }`,
      {
        category: "billable-intervals",
        context: {
          error: error instanceof Error ? error.message : String(error),
          resolvedMode: billableResolved.mode,
        },
      }
    );
  }
  console.log(
    `[Server] billable intervals mode=${billableEffectiveMode}` +
      ` resolved=${billableResolved.mode} source=${billableResolved.source}` +
      (billableResolved.rejectedValue !== undefined
        ? ` rejected=${billableResolved.rejectedValue}`
        : "") +
      billableStartupCounts
  );
  console.log(describeRunnerIdentityMode(runnerIdentityResolved));
  // Issue #6647 (Task 9): the status route reports the billable mode in force.
  runnerIdentity.setBillableMode(billableEffectiveMode);
  // Issue #6647 (Task 3, M4): billable time `on` without identity `enforce` is
  // a persisted warning at every start, so a typo or a removed drop-in shows.
  const runnerIdentityPairWarning = pairWarning(
    billableEffectiveMode,
    runnerIdentityResolved.mode
  );
  if (runnerIdentityPairWarning !== null) {
    errorLogger.warn(runnerIdentityPairWarning, {
      category: "runner-identity-mode",
      context: {
        billableMode: billableEffectiveMode,
        runnerIdentityMode: runnerIdentityResolved.mode,
      },
    });
  }
  // Issue #6651: outside the try above, whose catch turns the boot `off`.
  if (legacyCarriedForwardRows > 0) {
    errorLogger.warn(
      `${legacyCarriedForwardRows} carried_forward row(s) were written before the id rule of #6651: a restore from a backup taken before them makes them again under a new id, and a peer then counts them twice`,
      {
        category: "billable-intervals",
        context: { legacyCarriedForwardRows },
      }
    );
  }
  boot.mark("billableIntervals");

  // Issue #6647 (Task 0, R16): the silent step runs from the
  // `[Server] billable intervals` line to the `[ext:loader] Loaded` line, and
  // includes extension scanning and loading. `syncEngine` times only the
  // constructor's synchronous work; async work it starts lands in silentStep.
  const silentStepStartedAt = performance.now();

  const syncEngineStartedAt = performance.now();
  syncEngine = new SyncEngine(
    store,
    socketServer.io,
    socketServer.rpcRegistry,
    sseManager,
    errorLogger,
    {
      node: jobNodeId,
      jobRegistry,
      billableMode: billableEffectiveMode,
      runnerIdentity,
    }
  );
  const syncEngineMs = performance.now() - syncEngineStartedAt;
  boot.mark("syncEngine");
  // Issue #6646: never inside the constructor call (#6586 extends it).
  syncEngine.setBillableSwitchGate(billableSwitchGateState);

  // Issue #1883: out-of-band session-fatal escalation (G3). The notifier shells
  // out to notify-pm.sh and no-ops (fail-open) if the script is absent. Wired via
  // setter (no construction-order dependency). Per-node (R32): detection +
  // escalation run on the node hosting the session (handleSessionAlive), so each
  // node escalates its own sessions and there is no hub double-notify.
  syncEngine.setNotifier(new NotifyPmNotifier({ errorLogger }));
  syncEngine.setSessionFatalConfig(
    await loadSessionFatalConfig(config.dataDir)
  );

  // #1969 (File Conflict Monitor Sub D): the federation claim-sync replica. The
  // own node id (`jobNodeId`, same one the SyncEngine reuses as `this.jobNode`)
  // feeds the self-merge defense in FileClaimSync.
  fileClaimSync = new FileClaimSync(jobNodeId, errorLogger);

  // Issue #1325: server-driven queue drain. Subscribes to syncEngine's event
  // stream and dispatches the next queued message when a session becomes idle
  // (thinking false-after-true) or reconnects (active false-after-true).
  // Runs once per process; federation peers each run their own observer.
  queueDrainObserver = new QueueDrainObserver(
    syncEngine,
    errorLogger,
    // Issue #2158: pause dispatch while a session's successor-handoff pipeline is
    // in flight (`handoffState === "handing_off"`) so drainOnce cannot pop-and-lose
    // a message to a soon-to-be-reaped predecessor. Late-bound — the watermark
    // service is constructed further down; the predicate reads it at drain time.
    // #6559 (R13, one hold): also hold while a context reset is pending or firing.
    // #7083 (R3a, ruling D7): and while the session's working folder is gone.
    // The predicate is `shouldHoldDispatch` (queueDrainObserver.ts), so the
    // queue-hold tests run this line (#7083, ruling T14-R); the arrow reads the
    // three module-level services at call time, keeping the late binding.
    sid =>
      shouldHoldDispatch(sid, {
        watermark: contextWatermarkService,
        contextReset: contextResetService,
        engine: syncEngine,
      }),
    // #7083 (ruling D7-A1): the drain reads the folder itself before the pop,
    // by the check a send takes (late-bound, as the hold above). The function
    // is `readFolderForDispatch` (queueDrainObserver.ts), so the drain tests
    // run this line.
    sid => readFolderForDispatch(sid, syncEngine),
    // #4569: late-bound as well.
    sid => autoRecoveryService?.nudgeWaits(sid) ?? false
  );
  queueDrainObserver.start();

  // Issue #3563: orphaned-grant `api-error` observer. Fires the orphaned-grant
  // check on the `api-error phase:"exhausted"` SyncEvent — the ONLY detector for a
  // non-429 terminal exhaustion and for local-mode sessions (no RateLimitDetector).
  // Remote-owned sessions are skipped (late-bound registry read; the empty-mint-store
  // guard already makes them a no-op). Each federation peer runs its own observer.
  orphanGrantObserver = new OrphanGrantObserver(
    syncEngine,
    errorLogger,
    sid => nodeRegistry?.findNodeForSession(sid) != null
  );
  orphanGrantObserver.start();
  spendNoticeObserver = new SpendLimitNoticeObserver(syncEngine, errorLogger);
  spendNoticeObserver.start();
  // API key budgets: a session's "credit balance is too low" stamps its vault
  // key, so the key's card says "Out of credit" for certain. Issue #6978: a key
  // stored on another node is reported to that node. The observer is built
  // before federation loads, so it reads the reporter late.
  apiKeyCreditObserver = new ApiKeyCreditObserver(
    syncEngine,
    config.settingsFile,
    errorLogger,
    Date.now,
    () => apiKeyCreditReporter,
    // #6978 (R12): a local stamp kicks the low-credit producer, read late
    // because the producer is built after the web server starts.
    () => apiKeyCreditAlertLoop?.kick()
  );
  apiKeyCreditObserver.start();

  // Skill-revamp 3.2 (#2157): the peer-session event observer — the push half of
  // the event-driven PM queue (R4). DEFAULT DISABLED (R7): start() no-ops unless
  // HAPI_GITHUB_WEBHOOK_ENABLED=true, so with the feature off it never subscribes
  // and behavior is byte-identical to poll-only. Each federation peer runs its
  // own observer (a webhook lands on exactly one node).
  const githubWebhookConfig = loadGitHubWebhookConfig();
  initiativeEventObserver = new InitiativeEventObserver(
    syncEngine,
    store,
    githubWebhookConfig,
    errorLogger
  );
  initiativeEventObserver.start();

  // Epic #1662, Sub A (#1663): fail-open per-turn telemetry write service — the
  // published daemon-side write API (enqueueOpenTurn / enqueueFinalizeTurn /
  // enqueueAppendEvents) that Sub B/C/D/E call. A telemetry write failure never
  // blocks or crashes a session (R6). Constructed-but-idle here; Sub B wires the
  // turn-lifecycle callers (UserPromptSubmit open / Stop finalize). flush() drains
  // on graceful shutdown.
  turnWriteService = new TurnWriteService(store.turns, errorLogger);

  // Epic #1662, Sub K (#1673): mirror error_logs writes into turn_events
  // (kind=error/api_error) attributed to the session's open turn. Fail-open;
  // opt-in via the late-bound setter (ErrorLogStore is constructed before the
  // write service exists). Complements Sub C #1665's transcript-sourced
  // error/api_error events with Hapimatic operational errors (never in the
  // transcript). The analytics re-point half is #1889.
  store.errorLogs.setTurnErrorMirror(
    new TurnErrorMirrorService(store.turns, turnWriteService)
  );

  // Load enabled extensions (issue #1270, Sub-Issue F). loadServerExtensions
  // builds ONE ServerExtensionHost per extension internally (locked §5e) and
  // returns the aggregate. Runs AFTER Store is constructed (the enable check
  // reads extension_prefs) and BEFORE NotificationHub so extension channels join
  // the built-in channels. Core accessors are late-bound getters — resolved when
  // extensions' onStartup callbacks run post-boot, so a getter for a not-yet-
  // constructed service (heartbeat/nodeRegistry/federation token) is fine.
  // #1275: SystemEventQueue is core-owned shared infrastructure — HeartbeatService
  // (in builtin.heartbeat) drains it to build prompts, and the scheduler drains it
  // too. Core creates it BEFORE the extension load so getSystemEventQueue() resolves
  // a LIVE queue regardless of extension load order — append-only extensions.config.ts
  // means heartbeat loads after scheduler, which snapshots the queue at its onStartup.
  const systemEventQueue = new SystemEventQueue();

  // #1289: opt-in runtime filesystem extensions (ships gated OFF). When
  // HAPI_FS_EXTENSIONS is truthy, scan `${HAPI_HOME}/extensions/*/manifest.json`
  // and concatenate the discovered entries AFTER the build-time builtins (R6:
  // builtins in config order first, filesystem sorted by id second). Default OFF
  // → fsServerEntries is [] and this call is byte-identical to before (R3).
  // NOTE: filesystem loading is arbitrary host-privilege code execution until
  // #1291 (sandboxing) lands — hence the opt-in flag.
  const fsExtensionsEnabled = ["true", "1", "yes"].includes(
    process.env.HAPI_FS_EXTENSIONS?.toLowerCase() || ""
  );
  const builtinServerIds = new Set(
    builtinServerExtensions.map(e => e.manifest.id)
  );
  const fsServerEntries = fsExtensionsEnabled
    ? await scanFilesystemExtensions(
        join(config.dataDir, "extensions"),
        builtinServerIds
      )
    : [];

  loadedExtensions = await loadServerExtensions(
    {
      getStore: () => store,
      getErrorLogger: () => errorLogger,
      getExtensionPrefs: () => store.extensionPrefs,
      getSyncEngine: () => syncEngine,
      getPushService: () => pushService,
      getNotificationHub: () => notificationHub,
      getSystemEventQueue: () => systemEventQueue,
      getRpcRegistry: () => socketServer.rpcRegistry,
      getNodeRegistry: () => nodeRegistry,
      getFederationApiToken: () => federationApiToken,
      // #1274: the scheduler extension owns a SupervisedLoop and must register it
      // with the SAME process-wide registry core's loops use, or it disappears
      // from the System Jobs portal (#1963).
      getJobRegistry: () => jobRegistry,
      getJobNodeId: () => jobNodeId,
      getRawDb: () => store.getRawDb(),
      // #1271 contract amendment: CORE config for extensions that need server
      // settings (telegram's bot token, push's miniAppUrl). Distinct from
      // `host.config.get()`, which reads the extension's own extension_prefs row.
      getCoreConfig: () => config,
    },
    [...builtinServerExtensions, ...fsServerEntries]
  );

  boot.mark("extensions");

  // Issue #6647 (Task 0, R16): one line per start that splits the silent step's
  // time. runnerIdentity is the runner identity registry's build and hand-over
  // (Task 4), outside the silent step; syncEngine lies inside it.
  const silentStepMs = performance.now() - silentStepStartedAt;
  console.log(
    `[Server] start-up timing: syncEngine=${Math.round(syncEngineMs)}ms` +
      ` runnerIdentity=${Math.round(runnerIdentityMs)}ms` +
      ` silentStep=${Math.round(silentStepMs)}ms`
  );

  // #1271: boot-time observability for the extension system. Without this the
  // only loader output is an error path, so a silently-skipped extension is
  // indistinguishable from a healthy load. Mirrors the `[Federation] …` boot
  // lines and is the primary signal for the remaining epic #1264 migrations.
  console.log(
    `[ext:loader] Loaded ${loadedExtensions.channels.length} notification channel(s), ` +
      `${loadedExtensions.routeFactories.length} route factory(ies), ` +
      `${loadedExtensions.onStartup.length} startup hook(s), ` +
      `${loadedExtensions.onShutdown.length} shutdown hook(s)`
  );
  // #1289: filesystem-extension boot signal (mirrors the aggregate log above).
  console.log(
    fsExtensionsEnabled
      ? `[ext:loader] Filesystem extensions: ${fsServerEntries.length} discovered under ${join(config.dataDir, "extensions")} (HAPI_FS_EXTENSIONS on)`
      : `[ext:loader] Filesystem extensions: disabled (HAPI_FS_EXTENSIONS off)`
  );

  // #1271 (Sub-Issue G): ALL notification channels now arrive from the loader —
  // push via `builtin.notifications-push` (requiredAtBuild, always on) and
  // telegram via `builtin.notifications-telegram` (opt-in through
  // extension_prefs, seeded enabled by #1269 when a bot token is configured).
  // The hub's construction + options shape are unchanged, and it still exists
  // BEFORE HeartbeatService/SchedulerService, which take it as a constructor arg.
  notificationHub = new NotificationHub(
    syncEngine,
    [...loadedExtensions.channels],
    { errorLogger }
  );

  // #4913 (epic #4912): the single notify() service. Producers migrate in #4914.
  notificationService = new NotificationService({
    store: store.notifications,
    getSyncEngine: () => syncEngine,
    getPushService: () => pushService,
    errorLogger,
  });
  // #4921: every push carries the sending node's unread count. Since N1
  // (2026-10-29) the service worker badges 1 and ignores it.
  const unreadCountSource = notificationService;
  pushService.setUnreadCountProvider(ns => unreadCountSource.countUnread(ns));

  // #1275: HeartbeatService is constructed and started by the
  // `builtin.heartbeat` extension's onStartup hook (drained further down), not
  // here — mirroring #1274's scheduler migration. Its SystemEventQueue is the
  // core-owned `systemEventQueue` above, injected via host.getSystemEventQueue().

  // #1274: SchedulerService is constructed and started by the
  // `builtin.scheduler` extension's onStartup hook (drained further down), not
  // here. The heartbeat hand-off that used to follow this block moved with it —
  // it reads scheduler state, so it must run after the scheduler exists.

  // Initialize the context-watermark successor-handoff monitor (issue #2158,
  // epic rp1-home#1319). DEFAULT DISABLED (R5): start() no-ops unless explicitly
  // enabled — this feature autonomously kills sessions. Constructed BEFORE
  // TurnLifecycle so its finalize step can be wired into the chain below.
  const cwEngine = syncEngine;
  // Issue #6570 (R3, R4): seed the node's compact-at preference once, and turn a
  // stored Session Handoff "on" off once, BEFORE the watermark config is read, so
  // the service reads the switched-off value at this boot, not the next one. It
  // never throws (an unreadable settings.json is logged and left alone).
  await seedCompactAtOnce(getSettingsFile(config.dataDir), msg =>
    console.log(msg)
  );
  const contextWatermarkConfig = await loadContextWatermarkConfig(
    config.dataDir
  );
  // The capacity pre-check is cooperative with the daemon's real clamp (which is
  // the actual OOM boundary) — an approximate cap read once at boot is fine.
  const contextWatermarkMaxConcurrent =
    (await readMaxConcurrency(getSettingsFile(config.dataDir))) ??
    (Number(process.env.HAPI_MAX_CONCURRENT_SESSIONS) || 10);
  contextWatermarkService = new ContextWatermarkService({
    getSessions: () => cwEngine.getSessions(),
    watermarkStore: store.watermark,
    config: contextWatermarkConfig,
    errorLogger,
    node: jobNodeId,
    jobRegistry,
  });
  contextWatermarkService.start();

  // Initialize federation (if enabled)
  const settingsFile = getSettingsFile(config.dataDir);
  const settings = await readSettingsOrThrow(settingsFile);

  // Issue #3611: inject the un-pinned optimal-account opt-in reader into the
  // SyncEngine so `spawnSession` can stamp the resolved boolean onto the spawn RPC
  // (the daemon then runs the pick). Wired here (NOT web/server.ts) over the
  // node's settingsFile — the #3618 no-post-construction-injection-from-web/server
  // precedent. Fail-closed to `false` (the reader never throws), so behavior is
  // byte-identical to #3023 until the operator opts in (R3).
  syncEngine.setAutoSelectOptimalAccountReader(() =>
    readAutoSelectOptimalAccountPreference(settingsFile)
  );
  // Issue #6218: inject the node's default spawn permission mode so
  // `spawnSession` resolves a request that names no posture (no `yolo`, no
  // `permissionMode`) to it. Same wiring site and rationale as #3611 above; the
  // reader fails closed to the shared non-YOLO default and never throws.
  syncEngine.setDefaultSpawnPermissionModeReader(() =>
    readDefaultSpawnPermissionModePreference(settingsFile)
  );
  const federationConfig = loadFederationConfig(settings);
  const federationApiToken = getFederationApiToken(settings);
  // Issue #5216: claude detection tries this node's configured `claudePath`
  // first, because peer spawns hand it to the session. Set before the
  // announcer and the health aggregator call detectCapabilities().
  setProcessClaudePath(federationConfig?.claudePath);
  // Issue #6779 (P-3): which node keeps the billing-category list, resolved
  // ONCE here, from this config's role and the settings' override, before the
  // federation block starts the announcer (which advertises the owner tag).
  const billingCategoriesOwnerState = resolveBillingCategoriesOwner({
    federationRole: federationConfig?.role ?? null,
    ownerSetting: (
      settings.billingCategories as { owner?: unknown } | undefined
    )?.owner,
  });
  console.log(
    describeBillingCategoriesOwner(
      billingCategoriesOwnerState,
      billableSwitchGateState.mode
    )
  );
  setProcessBillingCategoriesState({
    ownerState: billingCategoriesOwnerState,
    owner: billingCategoriesOwnerState.owner,
    storageReady: store.billingCategoriesReady,
    mode: billableSwitchGateState.mode,
  });

  // #4914 (epic #4912): server producers raise user notifications through
  // syncEngine.notifyUser. Wired here, after federationConfig, so an
  // account-unrefreshable row names this node (the #4461 egress-stamp value).
  // Before this line producers raise no notification; their legacy SyncEvents
  // still fire.
  if (notificationService) {
    syncEngine.setNotificationService(notificationService, {
      getLocalNode: () => resolveLocalNodeIdentity(federationConfig),
    });
  }

  // Server-authoritative fresh-usage substrate (#1909). ONE shared UsageService
  // (push-to-cache): the sampler is its sole scheduled upstream caller via
  // refresh(); the HTTP routes read getLatest(). Constructed here — AFTER
  // federationConfig — so nodeLabel is the real per-row `machines` label, then
  // passed to BOTH the sampler and startWebServer (no duplicate cache). The
  // nickname store is file-backed (read fresh per get), so it stays coherent
  // with server.ts's own NicknameStore used by the nickname route.
  const usageNicknameStore = new NicknameStore(
    join(config.dataDir, "account-nicknames.json")
  );
  // #3618: hoist the AccountService into a local so the auto-switch service can
  // reuse the SAME instance (its getRaw is a fresh file read, so sharing it is
  // staleness-safe) via `getAccountService: () => usageAccountService` — no
  // post-construction injection from web/server.ts.
  // #5354 (R10): an ended native sign-in reads unrefreshable, from its own folder
  // under the same in-VM base the login service writes to.
  const inVmAccountConfigsDir = resolveInVmAccountConfigsDir({
    dataDir: config.dataDir,
  });
  const usageAccountService = new AccountService(config.dataDir, {
    readNativeSignInState: record =>
      readNativeSignInState(record, inVmAccountConfigsDir),
  });
  // Issue #7251 (R8): the account-configs layout this node's sessions read (its
  // own daemon's report, else this process's env), for the usage reader and the
  // account-health folder readers; each resolves it once per pass.
  const accountConfigsShared = () =>
    resolveAccountConfigsLayout({
      readDaemonLayout: () =>
        localDaemonAccountConfigsShared(store.machines.getMachines(), {
          dataDir: config.dataDir,
          host: hostname(),
        }),
      env: process.env,
    }).shared;
  const usageService = new UsageService({
    accountService: usageAccountService,
    dataDir: config.dataDir,
    accountConfigsShared,
    nodeLabel: federationConfig?.nodeLabel ?? null,
    nicknameLookup: uuid => usageNicknameStore.get(uuid),
    // #1962: re-arm a refresh on read when the cached snapshot is stale (default
    // 6 min = 3× the sampler interval), so a silently-stalled UsageSampler loop
    // self-corrects instead of serving a frozen value forever.
    staleAfterMs: parseEnvInt(
      process.env.HAPI_USAGE_STALE_AFTER_MS,
      DEFAULT_USAGE_STALE_AFTER_MS
    ),
    // Preserve an account's last-good usage across a transient upstream 429/5xx/
    // timeout for up to this window instead of blanking the row to an error
    // (Fallback Preservation Rule). Bounded so a genuinely-stuck account still
    // surfaces its error once the last-good data ages out.
    preserveStaleMs: parseEnvInt(
      process.env.HAPI_USAGE_PRESERVE_STALE_MS,
      DEFAULT_PRESERVE_STALE_MS
    ),
  });
  // Issue #3809 (epic #3345, D5 = C): the SIBLING non-Anthropic provider usage
  // service. Passive (no upstream fetch, no sampler) — it receives OpenAI codex
  // snapshots pushed by the socket receiver above and aggregates the Google spend
  // counter from `store.turns` on read. Reuses the hoisted usageAccountService +
  // nickname store so identity/nickname resolution matches the Anthropic path.
  providerUsageService = new ProviderUsageService({
    accountService: usageAccountService,
    turnsDb: store.getRawDb(),
    nodeLabel: federationConfig?.nodeLabel ?? null,
    nicknameLookup: uuid => usageNicknameStore.get(uuid),
  });
  // Usage history sampler (epic #1855, Sub I / #1864; #1909 push-to-cache). Each
  // tick calls usageService.refresh() (the single upstream fetch), runs threshold
  // alerts, and persists history rows on a gated (slower) cadence. Samples
  // immediately on start(). Env kill-switch: HAPI_USAGE_SAMPLER_ENABLED=0.
  // Epic #1855, Sub H (#1863): usage-threshold push alerts ride the same fetch.
  //   HAPI_USAGE_ALERT_ENABLED=0        → disable alerting only (history continues)
  //   HAPI_USAGE_ALERT_THRESHOLDS=80,90 → crossing thresholds (default 80,90)
  //   HAPI_USAGE_SAMPLER_INTERVAL_MS    → refresh + alert cadence (default 2 min)
  //   HAPI_USAGE_HISTORY_PERSIST_MS     → history persist cadence (default 10 min)
  const usageAlertService = new UsageAlertService({
    store: store.usageAlertState,
    pushService,
    thresholds: parseUsageAlertThresholds(
      process.env.HAPI_USAGE_ALERT_THRESHOLDS
    ),
    enabled: process.env.HAPI_USAGE_ALERT_ENABLED !== "0",
    errorLogger,
  });
  usageSampler = new UsageSampler({
    usageService,
    store: store.usageHistory,
    enabled: process.env.HAPI_USAGE_SAMPLER_ENABLED !== "0",
    intervalMs: parseEnvInt(
      process.env.HAPI_USAGE_SAMPLER_INTERVAL_MS,
      DEFAULT_SAMPLER_INTERVAL_MS
    ),
    historyPersistMs: parseEnvInt(
      process.env.HAPI_USAGE_HISTORY_PERSIST_MS,
      DEFAULT_HISTORY_PERSIST_MS
    ),
    errorLogger,
    alertService: usageAlertService,
    node: jobNodeId,
    jobRegistry,
  });
  usageSampler.start();
  boot.mark("usage");

  // Epic #1662, Sub B (#1664): construct the turn-lifecycle orchestrator now
  // that the federation nodeId is resolved (turns are stamped with node_id for
  // cross-node aggregation). It consumes Sub A's fail-open write service. The
  // SyncEngine owns the orphan sweep (boot sweep runs inside setTurnLifecycle;
  // reconnect sweep at reconnectSession). This is before the HTTP server starts
  // accepting connections, so the socket-handler closures resolve a non-null ref.
  if (turnWriteService && syncEngine) {
    // Capture the narrowed non-null engine so the deferred openEnrichStep closure
    // (invoked later at turn-open) is not re-widened to `SyncEngine | null`.
    const engine = syncEngine;
    turnLifecycle = new TurnLifecycle(
      store.turns,
      turnWriteService,
      federationConfig?.nodeId ?? "standalone",
      errorLogger,
      new TurnIdBySeqReader(store.getRawDb()),
      {
        // Sub C (#1665): real transcript parse at finalize.
        parseStep: createParseStep(),
        // Issue #3352: map a non-claude runner's CLI-supplied usage block into
        // the token/model columns. Runs right after parseStep in the seam so
        // claude stays byte-identical (the block is absent on claude) and a
        // non-claude turn's empty parse is filled from the event.
        cliUsageStep: createCliUsageStep(),
        // Issue #2010: PM spawn-roster reconciliation at finalize (after parse).
        // Token-scan over this node's non-complete roster rows; fail-open.
        pmReconcileStep: createPmReconcileStep(store.pmRoster, errorLogger),
        // Issue #4385 fix round 1: write a row from the agent file as it is now
        // for each background agent the parse excluded and that has no row yet,
        // so an agent whose completion the hub never sees is still counted.
        // #4824: the args end with the finalizing turn's seq (its binding).
        backgroundAgentSeedStep: createBackgroundAgentSeedStep((...args) =>
          engine.seedBackgroundAgentUsage(...args)
        ),
        // Issue #2158: context-watermark successor handoff. SYNCHRONOUS evaluate +
        // detached async pipeline; contributes no enrichment. No-op when the
        // service is unavailable (it is always constructed above, but keep the
        // guard for narrowing). Everything no-ops when the feature is disabled.
        successorHandoffStep: contextWatermarkService
          ? createSuccessorHandoffStep(
              buildSuccessorHandoffDeps({
                syncEngine: engine,
                store,
                service: contextWatermarkService,
                getMaxConcurrent: () => contextWatermarkMaxConcurrent,
                errorLogger,
              })
            )
          : undefined,
        // Issue #6559 (Task 10 item 1): the context-reset step — the RAW outcome
        // and the turn's parsed label events to the service; returns {}.
        contextResetStep: createContextResetStep(() => contextResetService),
        // Issue #6559 (binding 4): the turns this process tracked as opened.
        onTurnOpened: (sid, seq) => contextResetService?.onTurnOpen(sid, seq),
        // Issue #6559: a finalize the boot sweep orphaned still reaches the
        // service RAW, so an operator's stop of that turn drops the request.
        onUnresolvedFinalize: event =>
          contextResetService?.onUnresolvedFinalize(event.sid, event.outcome),
        // Sub D (#1666): OPEN-time identity/account/repo enrichment from
        // session.metadata, plus finalize git passthrough (CLI-wire).
        openEnrichStep: createOpenEnrichStep(sid => engine.getSession(sid)),
        enrichStep: createEnrichStep(),
        // Sub E — LIVE per-turn cost snapshot (issue #3353, S-4). Wires the
        // previously-unplugged `costStep` seam so `turns.cost_total` is written at
        // finalize (was NULL-until-backfill). Runs AFTER parseStep/cliUsageStep,
        // so the token/model/provider columns it prices are in the accumulator;
        // fail-open like its siblings. The offline `backfill-costs` script is
        // preserved as the historical-repair path.
        costStep: createCostStep(store.getRawDb()),
        // Issue #2248: close orphaned turns at the transcript's last-message
        // timestamp (a strict lower-bound duration) instead of NULL. Fail-open —
        // no watermark (missing file, no timestamp) → the sweep floors.
        // #6264: on a large transcript the read is bounded. A read that could not
        // reach the watermark (a cap hit) or could not read the file is
        // "unresolved", not "no watermark": the sweep leaves the duration NULL
        // for the exact backfill instead of a permanent floor, and it is logged
        // with session + seq.
        orphanWatermarkResolver: ctx => {
          let unresolved: OrphanWatermarkUnresolved | null = null;
          const wm = lastMessageTsMs({
            ...ctx,
            onCapHit: hit => {
              unresolved = { unresolved: hit.reason };
              errorLogger?.warn(
                "orphan watermark: transcript tail cap reached — duration left for the backfill",
                {
                  category: "turns-lifecycle",
                  sessionId: ctx.hapiSessionId ?? null,
                  context: { seq: ctx.seq ?? null, ...hit },
                }
              );
            },
            onReadError: error => {
              unresolved = { unresolved: "read-error" };
              errorLogger?.warn(
                "orphan watermark: transcript read failed — duration left for the backfill",
                {
                  category: "turns-lifecycle",
                  sessionId: ctx.hapiSessionId ?? null,
                  context: {
                    seq: ctx.seq ?? null,
                    error:
                      error instanceof Error ? error.message : String(error),
                  },
                }
              );
            },
          });
          return wm === null && unresolved !== null ? unresolved : wm;
        },
        // Issue #3563: orphaned-grant detection at finalize (the `interrupted` /
        // raw-`errored` abort leg + the R3 clean-end drop). Reads the RAW
        // `event.outcome`; delegates post/drop to the engine (which owns the mint
        // store + MessageService). Gated on `hasOrphanRecords` so the common case
        // (no mint) is a single Map lookup.
        orphanGrantStep: createOrphanGrantStep({
          hasRecords: sid => engine.hasOrphanRecords(sid),
          checkOrphanGrant: sid => engine.checkOrphanGrant(sid),
          dropOnCleanTurnEnd: (sid, startedAtMs) =>
            engine.dropOrphanRecordsForCleanTurn(sid, startedAtMs),
          getOpenTurnStartedAtMs: (sid, seq) =>
            store.turns
              .getOpenTurns()
              .find(t => t.hapiSessionId === sid && t.seq === seq)
              ?.startedAtMs ?? null,
          log: (message, context) => errorLogger?.info(message, context),
        }),
        // Issue #3563: the account-switch / kill backstop (no `turn:finalize`)
        // sweeps the orphaned-grant check after orphaning the tracked turns.
        onSessionOrphaned: sid => engine.checkOrphanGrant(sid),
        // Issue #1905: runaway-session ceiling guard — a SYNCHRONOUS finalize
        // step that invokes the engine's public `checkSessionCeilings` (the
        // engine owns the metering + dedupe + hard-stop). Fail-open (1905-3).
        ceilingGuardStep: createCeilingGuardStep({
          check: sid => engine.checkSessionCeilings(sid),
          errorLogger,
        }),
      }
    );
    engine.setTurnLifecycle(turnLifecycle);
    boot.mark("turnSweep");

    // Issue #1905: seed the engine's cached ceiling-guard config (read
    // synchronously by the finalize step; refreshed at runtime by
    // PUT /preferences/ceiling-guard) and inject the G2 web-push dep. The G3
    // out-of-band page uses the shared #1883 Notifier (setNotifier, above).
    engine.setCeilingGuardConfig(await loadCeilingGuardConfig(settingsFile));
    engine.setCeilingGuardDeps({ pushService });
    setProtectedSeatNoticePush(pushService); // #7405 R14: the C3 push notice
    // #7405 Task 17: every protected-seat notice goes through one sender that
    // pushes here and posts to every online peer with the notice tag, with the
    // NodeRegistry's own federation token (read once above, never logged).
    setProtectedSeatNoticeSender(
      createProtectedSeatNoticeSender({
        ownerNodeId: () => federationConfig?.nodeId ?? "standalone",
        getPeers: () => nodeRegistry?.getNodeStates() ?? [],
        federationToken: federationApiToken,
        errorLogger,
      })
    );
    // Issue #6550: the harness-signal thresholds and kill switches, read once
    // from the server's env (no forward into tmux workers).
    engine.setHarnessSignalConfig(readHarnessSignalConfig(process.env));
  }

  // Issue #6559 (Task 10): the context-reset service — a lane's same-session
  // fresh conversation at a stage boundary. Every port is wired here; the
  // switch (`HAPI_CONTEXT_RESET`, then `contextReset.enabled` in settings.json)
  // is read fresh at every arm and evaluation, so it ships dark. The backstop
  // loop runs with the switch off, because a request armed before the switch
  // went off still owes its lane a delivery.
  if (syncEngine) {
    const engine = syncEngine;
    const approvalStateDir = loadApprovalTokensConfig().globalStateDir ?? null;
    contextResetService = new ContextResetService({
      requests: store.contextReset,
      engine: {
        getSession: id => engine.getSession(id),
        subscribe: listener => engine.subscribe(listener),
        // syncEngine.sendMessage → messageService.sendMessage: never the queue.
        sendMessage: adaptEngineSend((sid, payload) =>
          engine.sendMessage(sid, payload)
        ),
      },
      loadConfig: () => loadContextResetConfig(config.dataDir),
      getOpenTurnSeq: sid => turnLifecycle?.getOpenTurnSeq(sid) ?? null,
      isHandoffHeld: sid => contextWatermarkService?.isHeld(sid) ?? false,
      challengePending: session =>
        challengePendingOnDisk(session, approvalStateDir),
      listSessionMessages: sid =>
        listUserRoleMessages(
          (s, afterSeq, limit) =>
            store.messages.getMessagesAfter(s, afterSeq, limit),
          sid
        ),
      listActiveClaims: sid =>
        activeClaimsOf(
          store.fileClaims.getClaimsBySession(sid, { includeReleased: false })
        ),
      zeroContextUsage: sid => engine.zeroContextUsage(sid),
      // ROUND RV10 item 2: a hold that ends with no new turn wakes the drain.
      wakeQueueDrain: sid => queueDrainObserver?.wake(sid),
      rerecordGrantMint: sid => {
        engine.rerecordGrantMintsFromDisk(sid);
      },
      // Task 12's sink: each arm and terminal outcome becomes a
      // `context_reset` event on the arming turn's row.
      recordEvent: event => {
        const written =
          event.turnSeq !== null &&
          (turnLifecycle?.appendTurnEvents(event.sessionId, event.turnSeq, [
            contextResetTurnEvent(event, Date.now()),
          ]) ??
            false);
        if (!written) {
          errorLogger.warn(
            `context-reset event ${event.outcome} for ${event.armId} found no turn row`,
            {
              category: "context-reset",
              sessionId: event.sessionId,
              context: {
                turnSeq: event.turnSeq,
                outcome: event.outcome,
                reason: event.reason,
              },
            }
          );
        }
      },
      nodeId: jobNodeId,
      jobRegistry,
      errorLogger,
    });
    engine.setContextResetHooks({
      isPending: sid => contextResetService?.isPending(sid) ?? false,
      abort: sid => contextResetService?.abort(sid) ?? false,
      onSessionRespawn: sid => contextResetService?.onSessionRespawn(sid),
      onSessionEnd: sid => contextResetService?.onSessionEnd(sid),
    });
    contextResetService.start();
  }

  // Epic #1662, Sub J (#1672): workflow-state reconcile poller. Node-local
  // (syncEngine.getSessions() = this node's sessions); DEFAULT DISABLED (KD3) so
  // the read-path badge/chips ship independently. Constructed after federation
  // config so node_id matches the turn write service's stamping.
  if (syncEngine) {
    const reconcileEngine = syncEngine;
    workflowReconcileService = new WorkflowReconcileService({
      getSessions: () => reconcileEngine.getSessions(),
      turnStore: store.turns,
      nodeId: federationConfig?.nodeId ?? "standalone",
      config: loadWorkflowReconcileConfig(),
      errorLogger,
      jobRegistry,
    });
    workflowReconcileService.start();
    // #2503 (B2, design B): the link trigger. Every local link write reaches
    // SyncEngine.updateSessionLinkedIssue, which calls this listener; the
    // trigger defers its work, stays silent while reconcile is disabled, and
    // republishes only the linked session (createLinkReconcileTrigger).
    reconcileEngine.setLinkedIssueListener(
      createLinkReconcileTrigger({
        service: workflowReconcileService,
        getBadge: id => reconcileEngine.getSessionWorkflowBadge(id),
        republish: id => reconcileEngine.refreshBillableSwitchSession(id),
      })
    );
  }

  // Skill-revamp 3.2 (#2157): the webhook gap detector — arbitrates push vs
  // poll-fallback for the drain endpoint's queue-health verdict (R6) and, on a
  // GENUINE gap, fire-and-forgets the EXISTING reconcile poller (reconcileNow)
  // rather than a second poller. Constructed AFTER the reconcile service so its
  // reconcile closure can reach it; both no-op when their flags are off (R7 /
  // HAPI_WORKFLOW_RECONCILE_ENABLED). Injected into the initiatives route via
  // startWebServer.
  webhookGapDetector = new WebhookGapDetector({
    config: githubWebhookConfig,
    getStore: () => store,
    reconcile: async repo => {
      await workflowReconcileService?.reconcileNow(repo);
    },
    errorLogger,
  });

  // Initialize Sentry error tracking (after federation config so node tags are available)
  initSentry({
    dsn: process.env.SENTRY_DSN,
    nodeId: federationConfig?.nodeId ?? "standalone",
    nodeLabel: federationConfig?.nodeLabel ?? "Local",
    environment: process.env.NODE_ENV ?? "production",
    release: VERSION,
  });

  // Federation terminal node handler — accepts incoming WS connections
  // from the hub (runs on all federation-enabled nodes, including the hub)
  let federationTerminalHandler: FederationTerminalNodeHandler | null = null;
  // Web-desktop raw-WS proxy (issue #2693). Constructed unconditionally — it is
  // inert on non-cloud instances (the tier gate 403s without a ~/.config/hapimatic/vm-tier
  // marker), so no federation/cloud guard is needed here.
  const desktopProxyHandler = new DesktopProxyHandler();

  if (federationConfig) {
    console.log(
      `[Federation] Enabled — role: ${federationConfig.role}, nodeId: ${federationConfig.nodeId}`
    );

    // Create the node-side terminal handler (all nodes accept terminal WS)
    federationTerminalHandler = new FederationTerminalNodeHandler({
      io: socketServer.io,
      terminalRegistry: socketServer.terminalRegistry,
      getSession: sessionId =>
        syncEngine?.getSession(sessionId) ??
        store.sessions.getSession(sessionId),
    });

    // NodeRegistry + RemoteTerminalProxy run on hub and peer roles.
    // "node" role remains headless (spoke-only, no registry/proxy).
    if (federationConfig.role !== "node") {
      nodeRegistry = new NodeRegistry({
        config: federationConfig,
        apiToken: federationApiToken,
        getLocalSessionCount: () => syncEngine?.getSessions().length ?? 0,
        peerStore: store.peers,
        // #1969 (R4/R6): merge bridged + polled peer claim snapshots; drop a
        // peer's register on eviction / the offline transition.
        fileClaimSync,
      });
      nodeRegistry.start();

      // Start event bridge: persistent SSE connections to remote nodes
      // that re-broadcast their events through the local SSEManager.
      if (sseManager) {
        nodeRegistry.startEventBridge(sseManager);
      }

      // Terminal proxy for outgoing WS to remote nodes
      remoteTerminalProxy = new RemoteTerminalProxy(federationApiToken);

      // Peer announcer for dynamic peer discovery (P2P mesh)
      peerAnnouncer = new PeerAnnouncer({
        config: federationConfig,
        apiToken: federationApiToken,
        peerStore: store.peers,
        jobRegistry,
      });
      peerAnnouncer.start();

      // Federation health aggregator (#1445): a SEPARATE poll loop that only
      // READS nodeRegistry.getNodeStates() — it never touches pollNode() (the
      // session-sync hot path). Samples the local node in-process and polls
      // each remote peer's /api/federation/node-metrics with the fed token.
      const healthSettings = resolveHealthAggregatorSettings();
      const healthFedToken = federationApiToken;
      const alertGenerator = new AlertGenerator(
        new AlertRingBuffer(healthSettings.alertCapacity)
      );
      healthAggregator = new HealthAggregator({
        getNodeStates: () => nodeRegistry?.getNodeStates() ?? [],
        gatherLocalMetrics: gatherSystemHealth,
        fetchPeerMetrics: async (url: string): Promise<SystemHealthMetrics> => {
          const headers: Record<string, string> = {};
          if (healthFedToken) {
            headers["Authorization"] = `Bearer ${healthFedToken}`;
          }
          const res = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(healthSettings.fetchTimeoutMs),
          });
          if (!res.ok) {
            throw new Error(`node-metrics HTTP ${res.status}`);
          }
          // Validate the peer payload instead of blind-casting it (#1519). A
          // malformed payload throws here, routing the node through the same
          // catch → health=null → commitStale path as `!res.ok` above
          // (→ offline → critical), rather than being read as "healthy".
          const parsed = SystemHealthMetricsSchema.safeParse(await res.json());
          if (!parsed.success) {
            throw new Error(
              `node-metrics malformed payload: ${parsed.error.message}`
            );
          }
          return parsed.data;
        },
        localNodeId: federationConfig.nodeId,
        localNodeLabel: federationConfig.nodeLabel,
        alertGenerator,
        alertSource: alertGenerator,
        config: healthSettings.config,
        jobRegistry,
        // #5216: the `harness` alert reads this node's own agent:* tags.
        getLocalCapabilities: () => detectCapabilities(),
      });
      healthAggregator.start();

      console.log(
        `[Federation] NodeRegistry + terminal proxy + peer announcer initialized (${federationConfig.role})`
      );
    }
  }

  // Issue #6978: the out-of-credit observer's requesting side. Its getters are
  // late-bound, and `config.settingsFile` is the same memoized file the web
  // app's own SharedApiKeyService reads, so a second instance is safe. With no
  // registry (a `node` role or federation off) a foreign key's report is
  // refused as `api_key_home_unknown` and logged once a minute.
  apiKeyCreditReporter = new SharedApiKeyService({
    getSettingsFile: () => config.settingsFile,
    getFederationConfig: () => federationConfig,
    getNodeRegistry: () => nodeRegistry,
    errorLogger,
  });

  // #6217: every node shows its own health. A standalone install (federation
  // off — every customer VM) and a spoke (role "node") build no aggregator
  // above, so run a local-only one: it samples this node in-process, keeps its
  // time series and alerts, and never polls a peer.
  if (!healthAggregator) {
    const localIdentity = resolveLocalNodeIdentity(federationConfig);
    console.log(
      `[Health] Local-only health aggregator for ${localIdentity.nodeId} (no federation peers)`
    );
    healthAggregator = createLocalOnlyHealthAggregator({
      gatherLocalMetrics: gatherSystemHealth,
      localNodeId: localIdentity.nodeId,
      localNodeLabel: localIdentity.nodeLabel,
      jobNode: jobNodeId,
      settings: resolveHealthAggregatorSettings(),
      jobRegistry,
      getLocalCapabilities: () => detectCapabilities(),
    });
    healthAggregator.start();
  }

  // Issue #6738 (R12): the Pins turn check reads a managed peer's parent from
  // this node's cache, then, on a hub or peer node, from the registry's cache of
  // remote sessions (in memory; no node is asked). Set after the federation
  // block, because the registry exists only from there and only off a `node` role.
  syncEngine.setRemoteParentState(sessionId => {
    const hit = nodeRegistry?.locateSession(sessionId);
    return hit
      ? {
          active: hit.session.active,
          lifecycleState: hit.session.lifecycleState ?? null,
        }
      : null;
  });
  // Issue #6456: the follow service reads an original on another node by its
  // ID, through the same lookup as the by-ID routes, in the copy's namespace.
  // Set here for the same reason as the line above.
  const followEngine = syncEngine;
  syncEngine.setPinFollowLookup((pinId, namespace) =>
    lookupPinById(
      enginePinByIdDeps(followEngine, {
        registry: nodeRegistry,
        localNode: resolveLocalNodeIdentity(federationConfig),
        localOnly: isPinLookupLocalOnly(federationConfig),
      }),
      namespace,
      pinId
    )
  );

  boot.mark("federation");

  // Issue #6646 (Task 5): the billable switch's service, constructed after the
  // engine exists (never inside the `new SyncEngine(` call) and after the
  // federation block, so its late-bound registry is the one the hub polls with.
  // Attached to the engine so every route and receiver reaches this instance.
  const billableLocalIdentity = resolveLocalNodeIdentity(federationConfig);
  const billableSwitchService = new BillableSwitchService({
    store,
    getRegistry: () => nodeRegistry,
    getLocalNodeId: () => billableLocalIdentity.nodeId,
    getLocalNodeLabel: () => billableLocalIdentity.nodeLabel,
    getMode: () => billableSwitchGateState.mode,
    getSession: id => syncEngine?.getSession(id),
    refreshSession: id => syncEngine?.refreshBillableSwitchSession(id),
    getRole: () => (federationConfig ? federationConfig.role : "node"),
    sweepPendingByTag: () => syncEngine?.sweepPendingSpawnQueues(),
    // #6778 PR-C (moved item 3): a lost start's inbox notice.
    notify: input => syncEngine?.notifyUser(input),
  });
  syncEngine.setBillableSwitchService(billableSwitchService);

  if (billableSwitchGateState.mode === "on") {
    // The start rule runs only while the gate is on; without a hook the insert
    // writes the same row as before (not billable, no event), now inside one
    // IMMEDIATE transaction (getOrCreateSessionWithFlag) on every node.
    syncEngine.setBillableSwitchStartHook(input =>
      billableSwitchService.resolveStartForInsert(input)
    );
  }
  nodeRegistry?.setBillableSwitchHooks({
    getMode: () => billableSwitchGateState.mode,
    // Returns whether the stored report changed: the store is the service's.
    onBillableSwitchHeaders: (nodeId, nodeLabel, headers, reportedAt) =>
      billableSwitchService.recordPeerReport(
        nodeId,
        nodeLabel,
        headers,
        reportedAt
      ),
    onNodeRemoved: nodeId => billableSwitchService.onNodeRemoved(nodeId),
    // Raised once per poll round in which a report changed; the 5-minute
    // repeat is the service's own timer.
    onBillableSwitchReportsChanged: () =>
      billableSwitchService.onReportsChanged(),
  });
  // The other nodes never run evictNode: a received tombstone is where they
  // drop the evicted node's report.
  peerAnnouncer?.setOnNodeRemoved(nodeId => {
    if (nodeRegistry) nodeRegistry.notifyBillableSwitchNodeRemoved(nodeId);
    else billableSwitchService.onNodeRemoved(nodeId);
  });
  if (store.billableSwitchStorageReady) {
    const pruned = billableSwitchService.pruneOnStart();
    if (pruned.length > 0) {
      console.log(
        `[Server] Billable sessions: dropped the stored header reports of ${pruned.length} node(s) no longer in the mesh`
      );
    }
  }
  billableSwitchService.start();

  // Auto-recovery service (#1234, Epic #1231 Sub-Issue C). Constructed AFTER
  // both SyncEngine AND the federation NodeRegistry so the owning-node check
  // (R8) is wired; nodeRegistry is null for the headless "node" role (single-
  // node semantics — the R8 check is skipped). The global toggle is read FRESH
  // per recovery decision via settingsFile (R6/LC-3) — NO startup caching, so
  // an admin toggle takes effect at the next decision without a restart.
  if (syncEngine) {
    const autoRecoveryConfig = await loadAutoRecoveryConfig(config.dataDir);
    autoRecoveryService = new AutoRecoveryService(
      syncEngine,
      nodeRegistry,
      autoRecoveryConfig,
      errorLogger,
      settingsFile,
      undefined,
      // #3612: the usage-window nudge reads the account's reset time from the
      // same shared usage cache (`getLatest` only, never a refresh).
      { usageService }
    );
    autoRecoveryService.start();

    // Auto-switch-on-rate-limit service (#3618). Same subscribe-based pattern as
    // AutoRecoveryService, constructed in the SAME `if (syncEngine)` guard so the
    // owning-node R4 check shares the wired nodeRegistry. The global toggle is
    // read FRESH per switch decision (an instant kill-switch) and defaults OFF —
    // so with the preference off this is byte-identical to before. Reuses the ONE
    // shared UsageService cache (getLatest only, never a hot-path refresh) and the
    // hoisted AccountService (getRaw, fresh file read) — no second cache, no
    // web/server.ts injection.
    //
    // #3612 (ruling D3): the rising/cleared edge seam has several consumers, so
    // each edge gets ONE list here and every consumer pushes onto it — never
    // assign `onRisingEdge` / `onCleared` directly. #3612's reset-time nudge is
    // armed on the rising edge and cancelled on the cleared edge (a recovery,
    // a successful account switch, or the session ending).
    const risingEdgeObservers: EdgeObserver[] = [];
    const clearedEdgeObservers: EdgeObserver[] = [];
    const recovery = autoRecoveryService;
    risingEdgeObservers.push((id, session) =>
      recovery.onUsageWindowRisingEdge(id, session)
    );
    clearedEdgeObservers.push(id => recovery.cancelUsageWindowNudge(id));
    const autoSwitchConfig = await loadAutoSwitchConfig(config.dataDir);
    autoSwitchService = new AutoSwitchOnRateLimitService(
      syncEngine,
      nodeRegistry,
      autoSwitchConfig,
      errorLogger,
      settingsFile,
      {
        usageService,
        getAccountService: () => usageAccountService,
        onRisingEdge: composeEdgeObservers(risingEdgeObservers),
        onCleared: composeEdgeObservers(clearedEdgeObservers),
      }
    );
    autoSwitchService.start();
  }

  // #2627 (Sub-Issue E): custom output-style store + federation replicator.
  // Constructed unconditionally so its constructor ensures `~/.claude/output-styles/`
  // exists (R6 — the account-config-dir symlink) and local uploads persist even
  // standalone. The reconcile pull loop (Task 3b) starts only when federation is
  // enabled — it has peers to pull from then.
  outputStyleSyncService = new OutputStyleSyncService({
    resolvePeers: () => [
      ...(federationConfig?.nodes ?? []).map(n => ({ id: n.id, url: n.url })),
      ...(peerAnnouncer?.getKnownPeers() ?? []).map(p => ({
        id: p.id,
        url: p.url,
      })),
    ],
    localNodeId: federationConfig?.nodeId ?? null,
    apiToken: federationApiToken,
  });
  if (federationConfig) {
    outputStyleSyncService.start();
  }

  boot.mark("billableSwitch");

  // #3873: self-heal the on-node self-knowledge doc at boot. Every binary update
  // restarts the server, so (re)generating ~/.claude/agent-self-knowledge.md here
  // — from the compiled catalog + embedded preamble + running VERSION — keeps it
  // fresh BY CONSTRUCTION (the build-time reconcile push never re-runs on an
  // auto-update). Unconditional (NOT federation-gated): user VMs have no
  // federation but their doc must refresh too — the scope resolver handles
  // user-vs-operator. Fail-soft by construction (never throws), and `await`-ed so
  // the single small write completes before `listen`, off the request hot path.
  await writeBootSelfKnowledge({ errorLogger });
  boot.mark("selfKnowledge");

  // #6219: write the docs of the running version to <HAPI_HOME>/docs/, so every
  // session on this node can read them from disk (the cli names the folder in
  // each session's instructions). Same model as the self-knowledge write above:
  // unconditional, fresh after every update by construction, fail-soft (a docs
  // defect logs and never stops boot), and before `listen`.
  writeBootNodeDocs({ dataDir: config.dataDir, version: VERSION, errorLogger });

  // #2624 (Sub-Issue B): federation-global settings store + replicator.
  // Constructed unconditionally (mirrors E) so reads work standalone; the
  // reconcile pull loop starts only when federation is enabled (it has peers then).
  settingsSyncService = new SettingsSyncService({
    settingsFile: getSettingsFile(config.dataDir),
    resolvePeers: () => [
      ...(federationConfig?.nodes ?? []).map(n => ({ id: n.id, url: n.url })),
      ...(peerAnnouncer?.getKnownPeers() ?? []).map(p => ({
        id: p.id,
        url: p.url,
      })),
    ],
    localNodeId: federationConfig?.nodeId ?? null,
    apiToken: federationApiToken,
  });
  if (federationConfig) {
    settingsSyncService.start();
  }

  // #1770 (epic #1769): the harness self-update poll. Constructed AFTER
  // federationConfig — KD-10 needs `nodeId`, KD-5 needs `claudePath`. Started
  // UNCONDITIONALLY (KD-9): with `enabled:false` the SupervisedLoop registers a
  // visible "stopped" job row and never ticks, but the service is still
  // constructed and detectNow() still powers "check now" (R7) — so this is NOT
  // gated on `if (federationConfig)`. Passes the same `{ node, jobRegistry }`
  // jobOpts every supervised service uses (System Jobs portal + stall/death alerts).
  const harnessPollConfig = await loadHarnessPollConfig(config.dataDir);
  harnessPollService = new HarnessPollService(
    {
      store,
      registry: harnessRegistry,
      config: harnessPollConfig,
      // #1775: the data dir whose settings.json holds `harnessPoll`, so the
      // service's updateConfig()/setPollConfig() can re-read + persist the
      // user-configurable cadence at runtime (GET/PUT /api/harness/poll-config).
      dataDir: config.dataDir,
      nodeId: federationConfig?.nodeId ?? "standalone",
      claudePath: federationConfig?.claudePath,
      errorLogger,
    },
    { node: jobNodeId, jobRegistry }
  );
  harnessPollService.start();

  // #1772: the impact-analysis service — orchestrates the peer session + is the
  // submit endpoint's ImpactAnalysisCoordinator. nodeId matches the harness
  // poll's literal (R4) so (node_id, harness_id, version_range) lookups align.
  if (syncEngine) {
    impactService = new ImpactService({
      engine: syncEngine,
      store,
      nodeId: federationConfig?.nodeId ?? "standalone",
      // The directory the analysis peer spawns into. It should be a
      // hapimatic-private checkout so the peer can grep code for `file:line`
      // evidence. The server's own cwd is the systemd WorkingDirectory
      // (`/home/matt`, NOT a source checkout), so HAPI_IMPACT_ANALYSIS_REPO_ROOT
      // lets the operator point it at the right tree; process.cwd() is the
      // fallback (issue-based evidence via `gh` still works from anywhere).
      repoRoot: process.env.HAPI_IMPACT_ANALYSIS_REPO_ROOT ?? process.cwd(),
    });

    // #1774 (Sub E, epic #1769): the privileged update/rollback facade. Same
    // nodeId + registry as the poll (R4/R11); `detectNow` is the poll's
    // detection core, re-run after a successful apply. Spawn-quiesce (Task 10)
    // is wired to the daemon control endpoint so the symlink-flip spawn race is
    // narrowed during the exec.
    updateService = new UpdateService({
      engine: syncEngine,
      store,
      registry: harnessRegistry,
      nodeId: federationConfig?.nodeId ?? "standalone",
      // #1775: adapt to UpdateService's `() => Promise<void>` contract — discard
      // the coalesce flag detectNow now returns. The post-apply re-detection (R4)
      // only needs the pass to run, not whether it coalesced.
      detectNow: async harnessId => {
        await harnessPollService!.detectNow(harnessId);
      },
      pauseSpawning: async () => {
        const r = await setDaemonSpawnPaused(true);
        if ("error" in r) {
          errorLogger?.warn(
            `[harness-update] spawn-quiesce pause skipped: ${r.error}`,
            { category: "harness-update" }
          );
        }
      },
      resumeSpawning: async () => {
        const r = await setDaemonSpawnPaused(false);
        if ("error" in r) {
          errorLogger?.warn(
            `[harness-update] spawn-quiesce resume failed: ${r.error}`,
            { category: "harness-update" }
          );
        }
      },
    });
  }

  // Issue #6546: what a server that died in the middle of a model probe left.
  void sweepDeadProbeFolders(modelProbeParent(config.dataDir));

  boot.mark("backgroundServices");

  // Start HTTP server for Telegram Mini App
  webServer = await startWebServer({
    // #1294: filesystem runtime-web-extension serving (mirrors the server-side
    // fs-loader gate above). extensionsDir = ${HAPI_HOME}/extensions.
    extensionsDir: join(config.dataDir, "extensions"),
    fsExtensionsEnabled,
    getSyncEngine: () => syncEngine,
    getSseManager: () => sseManager,
    getHeartbeatService: () =>
      loadedExtensions?.getService<HeartbeatService>("heartbeat") ?? null,
    // #1274: resolved from the extension's cross-extension service registry
    // (locked §3d) rather than a core-owned binding. Lazy — `builtin.scheduler`
    // publishes the handle from its onStartup hook, which drains after the web
    // server is constructed. Returns null until then, and the heartbeat routes
    // already treat a null scheduler as "no DB heartbeat task".
    getSchedulerService: () =>
      loadedExtensions?.getService<SchedulerService>("scheduler") ?? null,
    getContextWatermarkService: () => contextWatermarkService,
    // #6559 (Task 11): the context-reset read and cancel routes.
    getContextResetService: () => contextResetService,
    getNodeRegistry: () => nodeRegistry,
    getNotificationService: () => notificationService,
    // #6978 (R12): a stamp the out-of-credit receiver writes kicks the
    // low-credit producer (read late; the producer is built below).
    onApiKeyStamped: () => apiKeyCreditAlertLoop?.kick(),
    getHealthAggregator: () => healthAggregator,
    getPeerAnnouncer: () => peerAnnouncer,
    // #1969 (R5): the /file-claims cross-node union reads this replica.
    getFileClaimSync: () => fileClaimSync,
    // #2627 (Sub-Issue E): the custom output-style store, for the upload route +
    // the federation output-style-sync receiver/digest.
    getOutputStyleSyncService: () => outputStyleSyncService,
    // #2624 (Sub-Issue B): the federation-global settings store, for the
    // preference PUT fan-out + the settings-sync receiver/digest.
    getSettingsSyncService: () => settingsSyncService,
    // #1770: the harness poll service, for GET /api/harness/status +
    // POST /api/harness/check.
    getHarnessPollService: () => harnessPollService,
    getImpactService: () => impactService,
    // #1774: the privileged update/rollback facade, for the JWT-gated per-node
    // POST /api/harness/:id/update + /rollback routes.
    getUpdateService: () => updateService,
    getJobRegistry: () => jobRegistry,
    getDaemonJobs: () => daemonJobsMonitor.getCached(),
    // #3743 (Sub-Issue C): the per-session RPC registry, for the live capability
    // catalog's RPC section (mirrors the extension-host getter above).
    getRpcRegistry: () => socketServer.rpcRegistry,
    usageService,
    // Issue #3809: the sibling providerUsage[] service (constructed above).
    providerUsageService,
    federationConfig,
    federationApiToken,
    jwtSecret,
    store,
    // Extension-contributed route factories (issue #1270, locked §5f) — mounted
    // under /api AFTER the auth middleware inside createWebApp.
    extensionRouteFactories: loadedExtensions?.routeFactories ?? [],
    // Extension-contributed capability-catalog entries (#3752) — merged into the
    // live catalog (owner + trusted already stamped by the loader drain).
    extensionCatalogEntries: loadedExtensions?.catalogEntries ?? [],
    vapidPublicKey: vapidKeys.publicKey,
    socketEngine: socketServer.engine,
    federationTerminalHandler,
    desktopProxyHandler,
    errorLogger,
    getTelemetryStore: () => telemetryStore,
    telemetryExecutor,
    getScorecardStore: () => scorecardStore,
    getWebhookGapDetector: () => webhookGapDetector,
  });
  boot.mark("webServer");

  // #1271: the Telegram bot's start() moved into the extension's
  // `host.lifecycle.onStartup` hook, drained by the loader below.

  // Error log cleanup loop — every 24 hours, delete entries older than 30 days
  cleanupLoop = createErrorLogCleanupLoop({
    store,
    errorLogger,
    node: jobNodeId,
    registry: jobRegistry,
  });
  cleanupLoop.start();

  // #2911: retry feedback rows not yet in the gateway's central sink. Resolved
  // from the same federation identity buildWebApp's POST kick uses.
  feedbackSinkLoop = startSinkReconciler({
    store,
    sinkConfig: resolveFeedbackSinkConfig({
      nodeId: federationConfig?.nodeId ?? null,
      nodeLabel: federationConfig?.nodeLabel ?? null,
    }),
    node: jobNodeId,
    registry: jobRegistry,
    // #5800: rejected rows (and #5795's failing passes) reach the error log.
    errorLogger,
  });
  feedbackSinkLoop?.start();

  // #4913: hourly 48-hour notification purge (see notificationPurge.ts).
  notificationPurgeLoop = createNotificationPurgeLoop({
    service: notificationService,
    node: jobNodeId,
    registry: jobRegistry,
    errorLogger,
  });
  notificationPurgeLoop.start();

  // #6161 (R14, DEC-2): the sign-in deadline producer — one notification per
  // login per node when its sign-in enters the warning window, on one instance
  // per node (off by default on the worktree ports and the dev port). Reads
  // THIS node's accounts only, with the folder's live deadline and marker time.
  {
    const alertSwitch = resolveSignInEndingAlertSwitch(process.env, {
      listenPort: config.webappPort,
    });
    console.log(describeSignInEndingAlertSwitch(alertSwitch));
    // #6162 (R7, M-3): the login-death notifier runs on the same switch.
    console.log(describeSignInDeathAlertSwitch(alertSwitch));
    const notifier = notificationService;
    const namespace =
      parseAccessToken(config.cliApiToken)?.namespace ?? "default";
    const readLocalEntries = () => {
      const local = resolveLocalNodeIdentity(federationConfig);
      // #7251 (R8): one layout read per health pass, for both folder readers.
      const folderOpts = {
        dataDir: config.dataDir,
        accountConfigsShared: accountConfigsShared(),
      };
      return readNodeAccountHealth({
        accountService: usageAccountService,
        nicknameStore: usageNicknameStore,
        usageService,
        now: Date.now,
        readFolderDeadline: uuid => readFolderDeadline(uuid, folderOpts),
        readFolderSignInAt: uuid => readFolderSignInAt(uuid, folderOpts),
        // #5354 (R9): a native entry's folder deadline feeds the #6161 producer.
        readNativeSignInState: record =>
          readNativeSignInState(record, inVmAccountConfigsDir),
        // #6162 (PR 2, DR-6162-PR2c): this node's own daemon's role, so the
        // backstop's hold reaches an entry only on the machine rotator (M-1).
        isMachineRotator: () => {
          const machines = store.machines.getMachines();
          const local = { dataDir: config.dataDir, host: hostname() };
          // #7206 (R9): one error_logs row per process when the role is unknown.
          return localDaemonIsMachineRotator(machines, local, why =>
            warnRoleUnknown(errorLogger, why, local, machines.length)
          );
        },
      }).accounts.map(entry => ({
        entry,
        nodeId: local.nodeId,
        nodeLabel: local.nodeLabel,
      }));
    };
    const alertService = new SignInDeadlineAlertService({
      store: store.signInDeadlineAlerts,
      notify: input => notifier.notify(input),
      push: (ns, payload) => pushService.sendToNamespace(ns, payload),
      namespace,
    });
    signInDeadlineAlertLoop = createSignInDeadlineAlertLoop({
      service: alertService,
      readEntries: readLocalEntries,
      node: jobNodeId,
      registry: jobRegistry,
      enabled: alertSwitch.enabled,
    });
    signInDeadlineAlertLoop.start();
    const deathService = new SignInDeathAlertService({
      store: store.signInDeathAlerts,
      notify: input => notifier.notify(input),
      push: (ns, payload) => pushService.sendToNamespace(ns, payload),
      namespace,
    });
    signInDeathAlertLoop = createSignInDeathAlertLoop({
      service: deathService,
      readEntries: readLocalEntries,
      node: jobNodeId,
      registry: jobRegistry,
      enabled: alertSwitch.enabled,
    });
    signInDeathAlertLoop.start();
  }

  // #6978 (R7 to R12): the API key low-credit producer, on the keys' home.
  // One notice per level per period for each vault key (30 % and 10 % of the
  // period's start balance, and out of credit), every 5 minutes and at once
  // after a stamp, on one instance per node (off by default on the worktree
  // ports and the dev port; HAPI_API_KEY_CREDIT_ALERT_ENABLED overrides).
  const creditNotifier = notificationService;
  apiKeyCreditAlertLoop = buildApiKeyCreditAlertProducer({
    settingsFile: config.settingsFile,
    store,
    notify: input => creditNotifier.notify(input),
    // The push service itself, never its bare method (review B-1).
    push: pushService,
    namespace: parseAccessToken(config.cliApiToken)?.namespace ?? "default",
    identity: resolveLocalNodeIdentity(federationConfig),
    node: jobNodeId,
    registry: jobRegistry,
    listenPort: config.webappPort,
    warn: (message, o) => errorLogger.warn(message, o),
  });
  apiKeyCreditAlertLoop.loop.start();

  // WAL checkpoint loop — weekly passive checkpoint
  const WAL_CHECKPOINT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
  walCheckpointLoop = new SupervisedLoop({
    name: "wal-checkpoint",
    node: jobNodeId,
    intervalMs: WAL_CHECKPOINT_INTERVAL_MS,
    immediate: false,
    registry: jobRegistry,
    tick: () => {
      try {
        store.walCheckpoint();
        // #2447 (D7): refresh planner stats on the same weekly tick; fail-soft
        // so an optimize hiccup never kills the checkpoint loop.
        try {
          store.optimize();
        } catch (err) {
          console.warn("[walCheckpointLoop] PRAGMA optimize failed:", err);
        }
        telemetryStore.walCheckpoint();
        // In-thread through TelemetryStore, not the query worker: #4213 owns this periodic job.
        const aggregated = telemetryStore.aggregateMissing();
        if (aggregated > 0) {
          console.log(
            `[TelemetryStore] Aggregated ${aggregated} missing day(s)`
          );
        }
        // Issue #3128: refresh the scorecard rollup snapshot on the same tick.
        scorecardStore.walCheckpoint();
        scorecardStore.aggregateMissing();
        console.log("[Store] WAL checkpoint (passive) completed");
      } catch (err) {
        console.error("[Store] WAL checkpoint failed:", err);
        throw err;
      }
    },
  });
  walCheckpointLoop.start();

  // #6156: keep a recent CPU sample so every health poller gets a 1-60 s window
  // (calculateCpuUsage returns null without one, never a fake 0).
  cpuSamplerLoop = new SupervisedLoop({
    name: "cpu-sampler",
    node: jobNodeId,
    intervalMs: CPU_SAMPLER_INTERVAL_MS,
    immediate: true,
    registry: jobRegistry,
    tick: () => recordCpuSample(),
  });
  cpuSamplerLoop.start();

  // #6452: fire each due automatic pick once. Started after listen so a pick
  // that fell due while the server was down is handled on the first tick
  // (fired, or rescheduled 15 minutes out when over an hour late); inert (a
  // "stopped" row) while Pins is off.
  pinDeadlineLoop = createPinDeadlineLoop({
    engine: syncEngine,
    getTimeZone: () => resolvePinAnswersTimeZone(config.dataDir),
    node: jobNodeId,
    registry: jobRegistry,
    log: (message, context) => console.log(message, context ?? ""),
  });
  pinDeadlineLoop.start();
  // #7083: read this host's session folders at start (silently) and every 60 s,
  // so the list and the header show a folder-gone session. Started here, after
  // the engine's reloadAll, so the first sweep runs at start.
  workingFolderSweepLoop = createWorkingFolderSweepLoop({
    engine: syncEngine,
    node: jobNodeId,
    registry: jobRegistry,
    logger: errorLogger,
    // #7083 (R3a): a folder that comes back ends the queue hold with no new
    // turn, so drain what was queued under it now (the #6559 re-drain).
    onFolderRestored: sid => queueDrainObserver?.wake(sid),
  });
  // #7083 (ruling P8-1, C-F6): a send-time clear wakes the same drain.
  syncEngine.setOnWorkingFolderRestored(sid => queueDrainObserver?.wake(sid));
  workingFolderSweepLoop.start();
  // #6456: close a pin settled elsewhere that no event delivered (a crash between
  // a commit and its drain, an original on another node). Once at boot, then
  // every five minutes; inert while Pins is off.
  pinFollowLoop = createPinFollowLoop({
    follow: syncEngine.pinFollow,
    node: jobNodeId,
    registry: jobRegistry,
    enabled: resolvePinsEnabled(),
  });
  pinFollowLoop.start();
  // #6790: once per start, record the organization of Anthropic keys that have
  // none (first probe ~60 s after listen; stops itself when done).
  apiKeyOrganizationPass = createApiKeyOrganizationPass({
    settingsFile,
    node: jobNodeId,
    registry: jobRegistry,
    log: errorLogger,
  });
  apiKeyOrganizationPass.start();
  transcriptIndexer.start({ config, jobNodeId, jobRegistry, syncEngine });
  // #7485: a large database finishes its one-time copy of the older label events
  // here, in slices of 25 ms beside the running hub, and a start that met a locked
  // database is done again. No SupervisedLoop: it ends by itself.
  if (store.turns.workflowLabels.state() !== "ready") {
    workflowLabelFill = startWorkflowLabelFill(store.turns.workflowLabels, {
      log: console,
    });
  }
  // Issue #7056: the transcript archive, switched on only by HAPI_TRANSCRIPT_ARCHIVE=1.
  transcriptArchive.start({
    config,
    jobNodeId,
    jobRegistry,
    syncEngine,
    errorLogger,
  });
  // Issue #6164 (A1): throughput telemetry loops + the routes' summary service.
  throughput.start({
    config,
    settings,
    federationConfig,
    jobNodeId,
    jobRegistry,
    store,
    usageService,
    getNodeRegistry: () => nodeRegistry,
    errorLogger,
  });

  // Issue #5975: the live record keeper (off unless enabled on this node).
  recordKeeper.start({
    config,
    settings,
    settingsFile,
    jobNodeId,
    jobRegistry,
    syncEngine,
    getNodeRegistry: () => nodeRegistry,
  });

  // Issue #6169 (C2): prompt-cache keep-alive for sessions idle on a person.
  cacheKeepalive.start({
    settingsFile,
    bootSettings: settings,
    jobNodeId,
    jobRegistry,
    syncEngine,
    store,
    errorLogger,
    // #6559 (R13, one hold): the keep-alive also holds while a reset is pending.
    isHandoffHeld: sid =>
      (contextWatermarkService?.isHeld(sid) ?? false) ||
      (contextResetService?.isPending(sid) ?? false),
  });

  turnMirrorWiring.startTurnMirrorPull({
    federationConfig,
    jobNodeId,
    jobRegistry,
    getNodeRegistry: () => nodeRegistry,
    turnMirror: store.turnMirror,
    intervalMirror: store.intervalMirror, // issue #6586
    // Issue #6646 (Task 7b): the copy of the other nodes' billable switch records.
    billableSwitch: store.billableSwitch,
  });

  // Invoke extension startup callbacks (issue #1270, locked §3b) — AFTER all
  // core services are constructed. Long-running extension services start here,
  // never inside register(). Fail-soft: one bad callback does not abort boot.
  if (loadedExtensions) {
    for (const onStartup of loadedExtensions.onStartup) {
      try {
        await onStartup();
      } catch (err) {
        console.error("[ext:loader] onStartup callback failed:", err);
      }
    }
  }

  // Transition: disable the legacy HeartbeatService when a DB heartbeat task
  // exists. #1274 relocated this from immediately after the old inline
  // `schedulerService.start()` — it reads scheduler state, so it has to run
  // after `builtin.scheduler`'s onStartup hook has constructed and started the
  // service. A null scheduler (extension disabled) leaves the legacy service
  // running, exactly as it did before the migration.
  const migratedScheduler =
    loadedExtensions?.getService<SchedulerService>("scheduler") ?? null;
  const migratedHeartbeat =
    loadedExtensions?.getService<HeartbeatService>("heartbeat") ?? null;
  if (migratedScheduler && migratedHeartbeat) {
    const heartbeatTaskExists = migratedScheduler
      .getEnabledTasks()
      .some(t => t.heartbeatMode);
    if (heartbeatTaskExists) {
      migratedHeartbeat.stop();
      console.log(
        "[Heartbeat] Disabled old service — DB heartbeat task is active"
      );
    }
  }

  // Issue #2589 (epic #2586 Sub-Issue G): session-aware deferred update apply.
  // "Update when idle" writes a server-side marker; this watcher fires the SAME
  // apply the "Update now" path uses (launchUpdater) once no session is thinking
  // — surviving tab close AND this restart (it resumes from the on-disk marker).
  // R4: after N hours of a never-idle deferral it nudges the operator via the
  // scheduler (D4). Every leg is best-effort — a read/spawn error leaves the
  // deferral pending and never force-applies.
  const updaterLauncherConfig = resolveLauncherConfig({
    errorLogger,
    dataDir: config.dataDir,
  });
  deferredApplyWatcher = new DeferredApplyWatcher({
    dataDir: updaterLauncherConfig.dataDir,
    // #3735: gate on the ACTIVE (#1477 history-deflated) set — the same source the
    // badge's computeSessionImpact uses — so the gate count and the displayed
    // blocking count cannot diverge, and a stale/duplicate inactive record cannot
    // wedge the apply. The isBlockingThinking predicate excludes the tui-blocked /
    // rate-limited "perpetual thinking" classes on top of this.
    getActiveSessions: () => syncEngine?.getActiveSessions() ?? [],
    // #6215 R12: throws on a torn/unreadable marker, so the watcher keeps a
    // pending deferral and skips that tick; an absent marker still clears it.
    isUpdateAvailable: () =>
      watcherUpdateAvailable(updaterLauncherConfig.dataDir),
    // #3057: the deferral is only created once the update is staged+ready, so the
    // idle-fire is an `--apply-only` (re-verify staged bytes → swap → restart),
    // NOT the combined fetch-and-apply. The watcher owns completion via the durable
    // job state, not this launch's acceptance.
    applyUpdate: () => launchUpdater(updaterLauncherConfig, "apply"),
    machineName: federationConfig?.nodeLabel,
    onNudge: async ctx => {
      // #3735: notify-only. The nudge previously spawned a check-back Claude session
      // via SchedulerService — but a spawned session is itself a node-local, thinking
      // session while it runs, momentarily ADDING to the very gate count the apply is
      // blocked on; and its prompt pointed the operator at a "force it now" control
      // that did not exist. A push is lighter and side-effect-free, and now references
      // the real "Apply anyway" control the pending dialog exposes. A throw here is
      // caught + logged by maybeNudge, which persists nudgedAt regardless (fires once).
      const hours = Math.round(ctx.ageMs / (60 * 60 * 1000));
      await pushService.sendToNamespace(ctx.namespace ?? "default", {
        title: "⏳ Update still pending",
        body:
          `The Hapimatic update for ${ctx.machineName ?? "this instance"} was ` +
          `deferred ~${hours}h ago and is still waiting for every Claude Code session ` +
          `to finish responding. Force it now with "Apply anyway" on the update badge, ` +
          `or cancel it there.`,
        tag: "deferred-update-pending",
        data: { type: "deferred-update-pending", url: "/" },
      });
    },
    errorLogger,
    jobRegistry,
    node: jobNodeId,
  });
  deferredApplyWatcher.start();

  boot.mark("afterListen");
  console.log(boot.line());
  console.log("\nHAPI Server is ready!");

  // Handle shutdown
  const shutdown = async () => {
    console.log("\nShutting down...");
    cleanupLoop?.stop();
    feedbackSinkLoop?.stop();
    notificationPurgeLoop?.stop();
    signInDeadlineAlertLoop?.stop();
    signInDeathAlertLoop?.stop();
    apiKeyCreditAlertLoop?.loop.stop();
    walCheckpointLoop?.stop();
    cpuSamplerLoop?.stop();
    daemonJobsPollLoop.stop(); // #6245: was never stopped
    jobAlertRouter.stop(); // #6245: cancel pending confirmation timers
    pinDeadlineLoop?.stop();
    workingFolderSweepLoop?.stop(); // #7083
    pinFollowLoop?.stop();
    apiKeyOrganizationPass?.stop();
    transcriptIndexer.stop();
    workflowLabelFill?.stop(); // #7485: the next start begins the copy again
    const archiveStopped = transcriptArchive.stop(); // issue #7056
    throughput.stop(); // issue #6164
    recordKeeper.stop(); // issue #5975
    telemetryExecutor.stop(); // issue #6516: never waits for the worker's close
    cacheKeepalive.stop(); // issue #6169
    killLiveProbes({ refuseNew: true }); // issue #6546
    turnMirrorWiring.stopTurnMirrorPull(); // issue #4614
    // #1271: the Telegram bot's stop() moved into the extension's
    // `host.lifecycle.onShutdown` hook, drained further down this handler.
    remoteTerminalProxy?.stop();
    peerAnnouncer?.stop();
    outputStyleSyncService?.stop();
    settingsSyncService?.stop();
    harnessPollService?.stop();
    healthAggregator?.stop();
    nodeRegistry?.stop();
    usageSampler?.stop();
    autoRecoveryService?.stop();
    autoSwitchService?.stop();
    contextWatermarkService?.stop();
    contextResetService?.stop();
    deferredApplyWatcher?.stop();
    // #1274: the scheduler's stop() moved into `builtin.scheduler`'s
    // `host.lifecycle.onShutdown` hook, drained further down this handler —
    // still before `syncEngine?.stop()`, preserving the required ordering.
    workflowReconcileService?.stop();
    // #1275: heartbeatService.stop() moved into builtin.heartbeat's onShutdown
    // hook, drained further down this handler (safe after notificationHub.stop —
    // unregisterManagedSession is a plain Set.delete).
    notificationHub?.stop();
    // Invoke extension shutdown callbacks (issue #1270, locked §3b). Fail-soft.
    if (loadedExtensions) {
      for (const onShutdown of loadedExtensions.onShutdown) {
        try {
          await onShutdown();
        } catch (err) {
          console.error("[ext:loader] onShutdown callback failed:", err);
        }
      }
    }
    // #3631: land any deferred message writes while the socket server is alive.
    messageWriteRetryQueue?.flush();
    messageWriteRetryQueue?.stop();
    turnWriteService?.flush();
    turnWriteService?.stop();
    // Issue #6647 (Task 9a, F8): retry pending record writes, then the last
    // daily snapshot, before the engine stops.
    runnerIdentity.shutdown(() => writeRunnerIdentityDaily(false));
    queueDrainObserver?.stop();
    orphanGrantObserver?.stop();
    spendNoticeObserver?.stop();
    apiKeyCreditObserver?.stop();
    initiativeEventObserver?.stop();
    disconnectCleanup.stop(); // #7582: it asks and archives by the engine
    syncEngine?.stop();
    sseManager?.stop();
    webServer?.stop();
    // #2447: refresh SQLite planner stats before exit — no Store.close() exists,
    // so this is the "before close" point. Fail-soft so a hiccup can't block
    // shutdown; ANALYZE writes land in the WAL and checkpoint on the next open.
    try {
      store.optimize();
    } catch (err) {
      console.warn("[shutdown] PRAGMA optimize failed:", err);
    }
    await archiveStopped; // #7056: the archive root's lock, 2 s at most
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep process running
  await new Promise(() => {});
}

main().catch(error => {
  console.error("Fatal error:", error);
  process.exit(1);
});
