// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- Grandfathered god-file (Epic 0, #2077); decomposition verdict tracked in claudedocs/architecture-hotspot-review.md. */
import type { GitHubConnectionStatus } from "@hapi/protocol/githubConnection";
import type { GitHubRepo } from "@hapi/protocol/githubRepo";
import type {
  ExistingBranch,
  GitBranchListing,
} from "@hapi/protocol/gitBranches";
import { errorReporter } from "@/lib/error-reporter";
import { pinsTabId } from "@/lib/pins/pinsTab";
import {
  isNodeUnavailableCode,
  NetworkError,
  REQUEST_CANCELLED_MESSAGE,
  REQUEST_TIMED_OUT_MESSAGE,
} from "@/lib/nodeAvailability";
import type {
  AddApiKeyRequest,
  AvailableApiKeysResponse,
  PatchApiKeyRequest,
  AutoRecoverPreference,
  AutoSelectOptimalAccountPreference,
  AutoSwitchOnRateLimitPreference,
  ChatSectionsPreference,
  DefaultOutputStylePreference,
  DefaultSpawnPermissionModePreference,
  FederationSettingPatch,
  FederationSettingsView,
  OpenRouterFavorites,
  OpenRouterModel,
  CreateSessionDefaults,
  CreateSessionPreferences,
  RedactedApiKey,
  RelaunchRequest,
  AgentTranscriptPage,
  SearchFilterPreferences,
  TranscriptFilterOptions,
  TranscriptListQuery,
  TranscriptListResponse,
  TranscriptMessagesResponse,
  TranscriptResumeResponse,
  DaemonCapSource,
  OnboardingState,
  OnboardingStatePatch,
  BackupPromptPreference,
  NativeSessionConfigApplied,
} from "@hapi/protocol/schemas";
import {
  feedbackInboxFiltersToQuery,
  FeedbackCountsSchema,
  FeedbackInboxItemSchema,
  FeedbackInboxListSchema,
  FeedbackPatchSavedSchema,
  type FeedbackCounts,
  type FeedbackInboxFilters,
  type FeedbackInboxItem,
  type FeedbackInboxList,
  type FeedbackPatch,
  type FeedbackPatchSaved,
} from "@hapi/protocol/feedbackSink";
// #6449: types only. The pin schemas validate in the code-split Pins chunk
// (hooks/queries/usePins.ts), so they stay out of the main bundle, whose size
// `maximumFileSizeToCacheInBytes` in vite.config.ts caps for the PWA precache.
import type {
  Pin,
  PinDashboardsResponse,
  PinDeadlineRequest,
  PinUnsentWordsRequest,
  PinGetResponse,
  PinListResponse,
  PinMutationResponse,
  PinSaveResponse,
  PinSubmissionRequest,
  PinSubmissionResponse,
} from "@hapi/protocol";
import type {
  FeedbackConvertResponse,
  McpCatalogRouteResponse,
} from "@/types/api";
import type {
  BillableConfirm,
  BillableSwitchStartBody,
  McpSet,
  TrackingBillingStatus,
  TrackingRecord,
  TrackingSettingsInput,
} from "@hapi/protocol";
import type {
  DrainQueueResponse,
  QueuedMessage,
  SessionView,
} from "@hapi/protocol/types";
import type { ClaudeRemoteLauncherKind } from "@hapi/protocol/launcherResolver";
import type {
  BulkSessionActionResponse,
  BulkSessionResult,
} from "@hapi/protocol/bulkSessionResult";
import type {
  AboutInfo,
  FeedbackRequest,
  FeedbackResponse,
  ClaudeModelsResponse,
  EffortLevel,
  FederationHealthAggregate,
  FederationNodeHealthDetail,
  FederationAlertsResponse,
  FederationHealthNodesResponse,
  FederationPollResult,
  FederationTurnAggregate,
  SessionMetadataFilterOptions,
  SessionMetadataQuery,
  SessionTokenStatsResponse,
  SessionWorkflowStateResponse,
  FileClaimHistoryResponse,
  FileClaimListResponse,
  WatermarkState,
  NotesContent,
  BookmarkListResponse,
  BookmarkUpsertRequest,
  BookmarkUpsertResponse,
} from "@hapi/protocol";
import {
  normalizeUsageRow,
  parseGetContextUsageResult,
  serializeNotes,
  type ParsedContextUsageDetail,
} from "@hapi/protocol";
import {
  isBackgroundClearCode,
  PINS_TAB_HEADER,
  type BackgroundClearResult,
} from "@hapi/protocol";
import {
  BillingCategoryHistorySchema,
  BillingCategoryListSchema,
  type BillingCategoryAddBody,
  type BillingCategoryHistory,
  type BillingCategoryList,
  type BillingCategoryOrderBody,
  type BillingCategorySettingsBody,
  type BillingCategoryUpdateBody,
} from "@hapi/protocol";
import type {
  CapabilityCatalogResponse,
  CapabilityAuditResponse,
} from "@/types/capabilities";
import type {
  AccountMonogram,
  CompactAtPreferencePatch,
  CompactAtPreferenceResponse,
  GateDenialOutcome,
} from "@hapi/protocol";
import type {
  AccountsResponse,
  AccountUsageHistoryResponse,
  AccountUsageResponse,
  ProviderAuthStateResponse,
  AccountHealthResponse,
  SessionMetadataTurnsResponse,
  AccountLoginStartResponse,
  InVmCodeSubmitResponse,
  TailscaleJoinResponse,
  TailscaleStatus,
  InVmLoginCancelResponse,
  InVmLoginCompleteResponse,
  InVmLoginStartResponse,
  AccountLoginCompleteResponse,
  OpenAiLoginStartResponse,
  OpenAiLoginStatusResponse,
  AuthResponse,
  CreateScheduledTaskRequest,
  DecryptedMessage,
  DirectoryEntry,
  ErrorLogFiltersParam,
  ErrorLogListResponse,
  ErrorLogStatsResponse,
  ExecutionHistoryResponse,
  ExecutionResponse,
  FeedbackListResponse,
  SupportChannelInfo,
  SupportEscalationPreview,
  SupportEscalationSendResponse,
  SupportSessionResponse,
  FederationAllSessionsResponse,
  FederationNodesResponse,
  FileMutationResponse,
  FileReadResponse,
  FileSearchResponse,
  FileWriteResponse,
  SessionDirectoryResponse,
  GitCommandResponse,
  HeartbeatConfig,
  HeartbeatConfigResponse,
  HeartbeatHistoryResponse,
  HeartbeatInstructionsResponse,
  HeartbeatRunResult,
  HeartbeatStatus,
  ListDirectoryResponse,
  CreateDirectoryResponse,
  MachinePathsExistsResponse,
  MachinesResponse,
  McpBatchStateResponse,
  McpSetDesiredResponse,
  McpStatusResponse,
  McpToggleResponse,
  MessagesResponse,
  ModelMode,
  NodeActiveAccountResponse,
  PermissionMode,
  PushSubscriptionPayload,
  PushUnsubscribePayload,
  PushVapidPublicKeyResponse,
  ScheduleResponse,
  SchedulesResponse,
  SlashCommandsResponse,
  SpawnResponse,
  SessionResponse,
  SessionsResponse,
  SetSessionAccountResponse,
  SetSessionPaymentMethodRequest,
  TimeLogDailySummary,
  TimeLogFilters,
  TimeLogListResponse,
  TimeLogProjectGroupedSummary,
  TimeLogProjectsResponse,
  TimeLogWeeklySummary,
  TimelogAdjustmentRequest,
  TimelogAdjustmentResponse,
  TimelogAdjustmentsResponse,
  DerivedTimeLogResponse,
  TelemetryAnomaly,
  TelemetryDurationStats,
  TelemetryFilesResponse,
  TelemetryOutcomeRate,
  TelemetryPeriodComparison,
  TelemetrySessionAggregate,
  TelemetrySummary,
  TelemetryTimeseries,
  TelemetryTokenEstimate,
  DigestDetail,
  DigestList,
  ThroughputBreakdown,
  ThroughputBreakdownDim,
  ThroughputSummary,
  ThroughputTestsPage,
  UpdateScheduledTaskRequest,
  NotificationListResponse,
  NotificationUnreadCountResponse,
  StoredNotification,
} from "@/types/api";
import type {
  PorterRecipientResponse,
  InstalledConfigResponse,
  PorterContentResponse,
  ImportPlanSummary,
  ImportResult,
  PorterImportPlanOptions,
  SecretOverlay,
  PorterTokenResponse,
  PorterTokenStatus,
} from "@/types/porter";
import type { PorterStatusResponse } from "@hapi/protocol/porter";
import type {
  VoiceModelId,
  VoiceSettingsUpdate,
  VoiceStatusResponse,
  VoiceTranscribeResponse,
} from "@hapi/protocol/voice";
import type {
  BackupIdentityStatus,
  BackupIdentityRevealResponse,
} from "@/types/backupIdentity";
import type {
  SystemJobsAllResponse,
  SystemJobMutateResult,
  SessionLoopSummaryResponse,
  SessionLoopSummaryAllResponse,
  LoopCronMutationResult,
  LoopCronRunResult,
  LoopCronRescheduleResult,
  LoopCronUpdateActionResult,
} from "@/types/systemJobs";
import type {
  HarnessStatusResponse,
  HarnessAnalysisResponse,
  TriggerAnalysisResponse,
  HarnessApplyResponse,
  ChangelogSpan,
  HarnessPollConfigResponse,
  HarnessCheckResponse,
} from "@/types/harnessUpdates";

/**
 * #7405 (R8): `PROTECTED_SEAT_CONFIRM_HEADER` and `PROTECTED_SEAT_REFUSED` from
 * `@hapi/protocol`, copied because this module is in the main bundle, which
 * leaves the Zod modules out; client.test.ts keeps them equal.
 */
export const PROTECTED_CONFIRM_HEADER = "X-Hapi-Protected-Confirm";
export const PROTECTED_SEAT_REFUSED_CODE = "protected_seat_refused";
const OWNER_ONLY_CODE = "owner_only";
/**
 * #7566: whether an answer is the hub's refusal of anybody but its owner: a 403 with
 * that code. A designed answer that the page shows, so the client files no error
 * report for it; any other status with the code is a fault and stays one.
 */
export function isOwnerOnlyAnswer(status: number, code: unknown): boolean {
  return status === 403 && code === OWNER_ONLY_CODE;
}

/**
 * #7405: the protected-seat answers the client does not file as error reports:
 * every designed answer code of the ticket (the 500 write failure stays one).
 */
export const PROTECTED_SEAT_ANSWER_CODES: ReadonlySet<string> = new Set([
  PROTECTED_SEAT_REFUSED_CODE,
  "protected_seat_busy",
  "protected_seat_unsupported",
  "protected_seat_folder_gone",
  "protected_seat_queue_clear",
  "protected_seat_queue_held",
]);

/**
 * #7405 (R8): what a 403 `protected_seat_refused` answer names: the session,
 * the change (a `ProtectedSeatAction` as the server sends it) and its text.
 */
export type ProtectedSeatRefusalInfo = {
  sessionId: string;
  sessionName: string;
  action: string;
  error: string;
};

/** Asks the operator to confirm a refused change; true sends it once more. */
export type ProtectedSeatRefusalHandler = (
  refusal: ProtectedSeatRefusalInfo
) => Promise<boolean>;

type ApiClientOptions = {
  baseUrl?: string;
  getToken?: () => string | null;
  onUnauthorized?: () => Promise<string | null>;
  onProtectedSeatRefused?: ProtectedSeatRefusalHandler;
};

/** A refusal body read from an answer, or null for any other answer. */
function readProtectedSeatRefusal(
  bodyText: string
): ProtectedSeatRefusalInfo | null {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const body = parsed as Record<string, unknown>;
    if (body.code !== PROTECTED_SEAT_REFUSED_CODE) return null;
    if (typeof body.sessionId !== "string" || !body.sessionId) return null;
    const text = (value: unknown): string =>
      typeof value === "string" ? value : "";
    return {
      sessionId: body.sessionId,
      sessionName: text(body.sessionName),
      action: text(body.action),
      error: text(body.error),
    };
  } catch {
    return null;
  }
}

/** #7405 (R3): the confirm header of a change the operator already confirmed. */
function protectedConfirmInit(protectedConfirm: string | undefined): {
  headers?: Record<string, string>;
} {
  return protectedConfirm === undefined
    ? {}
    : { headers: { [PROTECTED_CONFIRM_HEADER]: protectedConfirm } };
}

type ErrorPayload = {
  error?: unknown;
  // Issue #2300 (Task 6): the server's typed error classifier. parseErrorCode
  // prefers this over `error` so ApiError.code carries the code LITERAL.
  code?: unknown;
};

/**
 * Per-call error-reporting policy for `ApiClient.request` (issue #2362).
 *
 * The transport boundary reports EVERY non-2xx response to the error reporter
 * before throwing. That is right by default, but wrong for an endpoint whose
 * non-2xx status is a *designed steady state* rather than a fault: a caller
 * that catches and handles such a response cannot un-send the report, because
 * the report was already emitted one layer below it.
 *
 * `expectedStatuses` lets a caller declare that intent at the call site. It is
 * deliberately opt-in and status-scoped — a method must name both the endpoint
 * (by opting in at all) and the exact status — so the blast radius is exactly
 * the calls that ask for it, and no genuine failure is masked elsewhere.
 */
type RequestReportOptions = {
  /** Statuses that are designed responses for this endpoint — not reported. */
  expectedStatuses?: readonly number[];
  /**
   * #7405 PR-2 (Task 19): false = a protected seat's refusal throws back to
   * the caller and never opens the per-seat confirm (the bulk sites name it).
   */
  protectedPrompt?: boolean;
};

/**
 * Issue #2362: the four `/api/federation/health/*` + `/api/federation/alerts`
 * routes return 503 from exactly ONE guard — `if (!agg)` in
 * `server/src/web/routes/federation/health.ts`. From #6217 every node builds a
 * HealthAggregator (a local-only one on a standalone node or a spoke,
 * `server/src/index.ts`), so a 503 now comes only from a server built before
 * #6217, where a standalone or spoke deployment had no aggregator by design.
 * There is no fault path that produces it, so suppressing the report loses no
 * genuine diagnostic signal.
 *
 * 404 is deliberately NOT listed: on `/federation/health/:nodeId` it means the
 * caller asked about a node that is not registered, which is a real caller
 * error and is not emitted at poll volume (`useNodeHealth` sets `retry: false`
 * and stops polling once it sees 503).
 */
const FEDERATION_HEALTH_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [503],
};

/**
 * #7000: the hub's designed refusals of the heartbeat's settings and actions: a
 * setting it does not take, somebody who is not its owner, a stored file it does
 * not use. The page shows the hub's sentence.
 */
const HEARTBEAT_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [400, 403, 409],
};

/**
 * Issue #6516 IR-2: the nine Analytics reads under `/api/telemetry/*` answer
 * `503` with `telemetry_unavailable`, `telemetry_busy` or `telemetry_timeout`
 * by design (the query worker is unusable, its queue is full, or a job ran past
 * its bound), and the Analytics page names the cause. Reporting each one would
 * spend the 10/60 s report budget: in degraded mode the five scans plus one
 * retry each send about 10 a minute, which drops every other report from the
 * tab and uses up the server's identical limit. A 500 is still reported.
 */
const TELEMETRY_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [503],
};

/**
 * Issue #6646: the billable routes answer a bare 404 while billable sessions are
 * off, 409 while they are closed or the owning node lacks them, and 503 while
 * the owning node has not been reached; each is a designed answer the hooks map.
 */
const BILLABLE_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [404, 409, 503],
};

/**
 * Issue #6779: every billing category answer below 500 is designed (a refused
 * field, an agent, the gate off, a stale token, the list kept on another node,
 * an owner that cannot be read), so none is reported to `/api/error-reports`,
 * whose report would carry the whole body. The hook maps each by `code`.
 */
const BILLING_CATEGORY_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [400, 403, 404, 409, 503],
};

/**
 * Issue #6778 (7.1-7.3): every tracking answer below 500 is designed (the gate
 * off, a refused field, an agent, a stale token, a waiting copy, an owner that
 * cannot serve the record), so none is reported; the caller reads its `code`.
 */
const TRACKING_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [400, 403, 404, 409, 503],
};

/**
 * Issue #7694: a change of the hub's own things by somebody who is not its owner.
 * The refusal is a designed answer that the page shows, so it is not reported.
 */
const OWNER_ONLY_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [403],
};

/**
 * Issue #7694: every 409 of a start on another machine is a designed refusal (no
 * machine of the caller's name online there, an account at its limit, a machine
 * too old for a choice, an MCP server or a shared key that is off), so none is an
 * error report. A fault is a 5xx and still reported.
 */
const REMOTE_START_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [409],
};

/**
 * Issue #6780: a tracked start's designed answers (a missing note, a target
 * that cannot take it, a category that left the list) are the page's to show,
 * so they are not error reports; an untracked spawn reports as before. The
 * option works by status, so a tracked spawn's unrelated faults of those
 * statuses are not reported either (Key Decision 8, accepted: an untracked
 * retry reports them).
 */
function trackedStartReportOpts(
  parent: SpawnParentOptions | undefined
): RequestReportOptions | undefined {
  const start = parent?.billableSwitchStart;
  return start && "tracking" in start ? TRACKING_REPORT_OPTS : undefined;
}

/**
 * Parse a billing category answer with its shared (stripping) schema. A body
 * that fails it throws an error whose text names no value from the body.
 */
function parseBillingCategoryAnswer<T>(
  schema: { safeParse: (raw: unknown) => { success: boolean; data?: T } },
  raw: unknown
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success || parsed.data === undefined) {
    throw new Error("The billing category answer could not be read.");
  }
  return parsed.data;
}

/**
 * Issue #6367: the five throughput reads under `/api/telemetry/throughput/*`
 * answer 503 from exactly one place, the `unavailable` helper in
 * `server/src/web/routes/throughput.ts`, when the throughput service is null:
 * `HAPI_THROUGHPUT_DISABLED=1`, `settings.throughput.disabled`, or the
 * subsystem did not start. That is a designed answer, so it is not reported;
 * a 500 or the digest detail's 404 still is. Only the report is suppressed:
 * the ApiError is still thrown, so the Throughput tab keeps saying
 * "Throughput telemetry is not available on this node". Kept apart from
 * {@link TELEMETRY_REPORT_OPTS}, whose 503s come from the #6516 executor.
 */
const THROUGHPUT_REPORT_OPTS: RequestReportOptions = {
  expectedStatuses: [503],
};

/**
 * Issue #6516 A-2: how long an Analytics read may take before the client gives
 * up. The server answers every telemetry request within its executor's bounds
 * (`server/src/telemetry/executor.ts`): a job waits at most 600 s in the queue
 * (then `telemetry_busy`) and runs at most 300 s (then `telemetry_timeout`).
 * The duration-stats, outcome-rates and anomalies routes run two jobs (today's
 * refresh, then the read), so the longest answer comes within 2 × 900 s, and
 * the server no longer resets such a request (A-1). The 30 s default threw a
 * cold `summary` away: it took 63.9 s on a prod-sized copy, and the slowest
 * cold request 69.7 s. One more minute lets the server's own 503 arrive first.
 */
export const TELEMETRY_TIMEOUT_MS = 2 * (600_000 + 300_000) + 60_000;

/**
 * Issue #6553: how long the page waits for the end of a harness update or a way
 * back. The hub answers when the install command has ended (at most 6 min) and
 * the version was read again (`server/src/selfUpdate/updateOrchestrator.ts`);
 * after 15 min another press may take over the lock of an update (both at the
 * hub's default limit). With the 30 s default the page showed an error while
 * the install went on.
 */
export const HARNESS_APPLY_TIMEOUT_MS = 15 * 60_000;

/**
 * The POST init for a notification read / dismiss (#4916). With a `nodeId` the
 * body routes the call straight to the node that holds the row; without one the
 * request has no body, exactly as before.
 */
function notificationMutationInit(nodeId?: string): RequestInit {
  return nodeId
    ? { method: "POST", body: JSON.stringify({ nodeId }) }
    : { method: "POST" };
}

function parseErrorCode(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as ErrorPayload;
    // Issue #2300 (Task 6): prefer the body's typed `code` classifier so
    // ApiError.code carries the code LITERAL (e.g. "at_capacity", "cwd_missing",
    // "last_account") for `err.code === "..."` comparisons — resurrecting the
    // shipped-but-wire-dead #1778 cwd_missing + #2131 last_account mappings.
    // Fall back to `error` for routes whose `error` field IS the code literal
    // (Convention-A, e.g. auth's `{error:"not_bound"}`), preserving those.
    if (typeof parsed.code === "string") return parsed.code;
    return typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Issue #4462: the request's own timeout fired (no answer at all). Same message
 * as before, so every existing caller that reads `.message` is unaffected; a
 * caller that must tell "no answer" from any other failure checks the class.
 */
export class RequestTimeoutError extends Error {
  constructor() {
    super(REQUEST_TIMED_OUT_MESSAGE);
    this.name = "RequestTimeoutError";
  }
}

// #5409: defined in the leaf module to avoid an import cycle; re-exported so
// consumers import it from here like the other error classes.
export { NetworkError };

/** Designed degraded answers of the feedback inbox reads (#2912). */
const FEEDBACK_INBOX_READ_EXPECTED = [404, 502, 503, 504] as const;
/** …and of its writes: a 409 is another operator acting first. */
const FEEDBACK_INBOX_WRITE_EXPECTED = [409, 502, 503, 504] as const;
/** …and of Convert: 422 is the feedback label missing in the target repo. */
const FEEDBACK_INBOX_CONVERT_EXPECTED = [409, 422, 502, 503, 504] as const;

/** #6574: `GET /api/pins/by-id/:pinId`'s 200 body, as the server sends it. */
export type PinByIdResponse = {
  pin: Pin;
  openPinCount: number;
  timeZone: string | null;
  session: {
    id: string;
    name: string | null;
    nodeId: string | null;
    nodeLabel: string | null;
  };
};

/** Issue #3962: what the modal shows for a `runner_too_old` refusal. */
export const CODEX_RUNNER_TOO_OLD_HINT =
  "Reconnect this session once to change its model here: it started before a Codex model could change in place.";

export class ApiError extends Error {
  status: number;
  code?: string;
  body?: string;
  /**
   * #6994 PR-C round 13 (E1): the answer's `Retry-After`, in ms, when it sent
   * one (a rate limiter's 429 does). Set only then, so an error built without
   * it compares equal to one built before the field existed.
   */
  retryAfterMs?: number;

  constructor(
    message: string,
    status: number,
    code?: string,
    body?: string,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A `Retry-After` value in ms: delay-seconds, or an HTTP date from `now`.
 * Undefined when absent, unreadable, or not in the future.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * A pin read answered that the pin's node holds no such pin (`getSessionPin`).
 * Any other 404 says nothing about the pin: the hub found no node for its
 * session, the session's own node no longer has it ("Session not found"), or
 * the Pins gate is closed.
 */
export function isMissingPin(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 404 &&
    (error.body ?? "").includes("Pin not found")
  );
}

/**
 * #6994 (PR-A2, step4-F1): `PIN_DEADLINE_WRITER_PARAM=PIN_DEADLINE_WORDS_GUARD_WRITER`
 * from `@hapi/protocol`, copied because this module is in the main bundle,
 * which leaves the Zod modules out; client.test.ts keeps them equal.
 */
export const PIN_DEADLINE_WORDS_GUARD_QUERY = "writer=words-guard";
/**
 * #6994 (PR-A3, step4-F2): `PIN_DEADLINE_WRITER_PARAM=PIN_DEADLINE_WORDS_GUARD_OFF_WRITER`,
 * copied the same way; client.test.ts keeps them equal.
 */
export const PIN_DEADLINE_WORDS_GUARD_OFF_QUERY = "writer=words-guard-off";

/**
 * Issue #6170: the context breakdown read, as `getSessionContextBreakdown`
 * returns it. `code` is the server's or the CLI's machine code (see the method).
 */
export type SessionContextBreakdownResult =
  | { kind: "ok"; detail: ParsedContextUsageDetail }
  | { kind: "error"; code: string; message: string };

/**
 * Context-watermark admin status (#2587). GET /api/watermark's server-authoritative
 * shape: the enable flag, the effective watermark percent + eligible roles (the R1
 * status block), and every per-session {@link WatermarkState}. `WatermarkState` is
 * reused from `@hapi/protocol` rather than redeclared so the wire shape stays single-
 * sourced; only this small wrapper is local (per #2587 directive — no new cross-package
 * schema for the enable feature).
 */
/**
 * `POST /api/sessions/bulk-delete` (#3815 Task 1b). The numeric fields keep
 * their meaning for older readers: `deleted` = sessions removed, `skipped` =
 * every requested session that was not removed. `results` is per session.
 */
export interface BulkDeleteSessionsResponse {
  ok: true;
  deleted: number;
  skipped: number;
  remoteErrors?: string[];
  results: BulkSessionResult;
}

export interface WatermarkStatus {
  enabled: boolean;
  /** #6570 R11: "env" when HAPI_CONTEXT_WATERMARK_ENABLED decides `enabled`
   *  (the switch is then disabled). Absent from a server before #6570. */
  enabledSource?: "env" | "settings";
  watermarkPercent: number;
  roles: string[];
  states: WatermarkState[];
}

/**
 * A message hook DENY, surfaced from `POST /sessions/:id/messages` (#3124). The
 * server returns HTTP 200 `{ok:false, denied}` — the denial is data, not an error.
 */
export interface SendMessageDenial {
  hookId: string;
  reason: string;
  // #3579: the copy-template params the hook attached (e.g. {issueNumber}).
  params?: Record<string, string | number>;
  // #3579: the server-resolved, ready-to-render outcome (the web never
  // re-resolves — resolution is server-side, Key Decision). Present on every
  // denial the current server emits; both peers deploy in lockstep (federation
  // deploy-all invariant), so a denial always carries it.
  outcome: GateDenialOutcome;
}

/**
 * #3818 Slice 2 (epic #4406 T26): the parent link + cut point of a spawned peer,
 * passed to `spawnSession` and (#4497, remote peers) `spawnOnNode` as ONE
 * trailing object so these fields never become further positionals.
 */
export type SpawnParentOptions = {
  parentSessionId?: string;
  parentRelationship?: "branch" | "spawn";
  /** #4370: cut the worktree from exactly this branch (absent → repo target). */
  sourceBranch?: string;
  /** Issue #5879: spawn on `accountUuid` even when it is at its usage cap (the
   *  server otherwise answers 409 `account_exhausted`). Absent → not forced. */
  forceAccount?: boolean;
  /** Issue #6218: the session's starting permission mode. Absent → the target
   *  node's default spawn permission mode (or the explicit `yolo`). */
  permissionMode?: PermissionMode;
  /** Issue #6171: the MCP servers the session starts with. Absent → the
   *  target project's default, else every server (the body has no field). */
  mcpSet?: McpSet;
  /** Issue #6646 (ruling T-1): the Create form's billable start. #6778 (4.1):
   *  `{ choice }` or a person's `{ tracking }` settings, exactly one key.
   *  Absent → the body has no field. */
  billableSwitchStart?: BillableSwitchStartBody;
};

/**
 * The parsed result of a message send (#3333, ruling 3333-1). `ok:false` carries a
 * `denied` reason so a caller (e.g. an approval-card tap) can distinguish a
 * server-side denial from a success — previously the body was discarded and a
 * denial looked identical to a delivered send.
 */
export interface SendMessageResult {
  ok: boolean;
  denied?: SendMessageDenial;
  /**
   * #7749: what the hub has to say beside an `ok`, for example that a code met an
   * overlap and nothing was approved. An older hub sends none.
   */
  notice?: { code: string; outcome: GateDenialOutcome };
}

/**
 * #3172: what a schedule delete does with the sessions the schedule spawned.
 * Structural mirror of the server `ScheduleChildDisposition`
 * (`server/src/extensions/scheduler/scheduler/schedulerService.ts`).
 */
export type ScheduleChildDisposition = "cascade" | "orphan";

/**
 * #3559 (R6): the approval-gate state read surface response. Structural mirror of
 * the server `ApprovalStateResult` (`server/src/services/approvalTokens.ts`).
 * `state` drives the server-driven approval card; `none` = "no gate artifact"
 * (the card holds its last meaningful state instead of snapping to Pending).
 */
export interface ApprovalStateResponse {
  state:
    | "pending"
    | "consumed"
    | "used"
    | "invalidated"
    | "awaiting-overlap-decision"
    | "none";
  nonce?: string;
  action?: string;
  scope?: string;
  approved_by?: string;
  origin?: string;
  /** Present on `consumed` — the grant mint instant (ISO). */
  minted_at?: string;
  /** Present on `used` — the acceptance-ledger consumption instant (ISO). */
  consumed_at?: string;
  /** Present on `invalidated` / `awaiting-overlap-decision` — the drift/overlap reason. */
  reason?: string;
}

/**
 * PUT /api/watermark/config result (#2587). Returns the EFFECTIVE config after the
 * write — the UI reconciles to these values, never the request. `enabled` may differ
 * from a requested value when the `HAPI_CONTEXT_WATERMARK_ENABLED` kill-switch forces
 * it (`forcedByEnv` is then true).
 */
export interface WatermarkConfigUpdateResult {
  enabled: boolean;
  /** #6570 R11 (see {@link WatermarkStatus}). */
  enabledSource?: "env" | "settings";
  watermarkPercent: number;
  roles: string[];
  forcedByEnv: boolean;
}

/**
 * Issue #2626 (D): one entry in the output-style catalog (`GET /api/output-styles`).
 * Structural mirror of the server shape (`server/src/web/routes/outputStyles.ts`).
 */
export interface OutputStyleInfo {
  /** The style name — the value threaded through the spawn wire as `outputStyle`. */
  name: string;
  /** One-line description shown beside the option in the dropdown. */
  description: string;
  /** True for the three compiled-in built-ins; false for `~/.claude/output-styles/*.md`. */
  builtin: boolean;
  /** Custom styles only: the full `.md` content (the "view definition" modal). */
  content?: string;
  /** #2627 (E): true for uploaded customs — the manager renders a delete
   * affordance. Absent/false for the three built-ins. */
  deletable?: boolean;
}
export interface OutputStyleCatalog {
  styles: OutputStyleInfo[];
}

// ─── Issue #6646: the billable switch (the routes of the server's Task 7) ───

/** The answer of a switch or a confirm (`BillableSwitchSetResponseSchema`). */
export type BillableSwitchSetResult = {
  ok: true;
  changed: boolean;
  billable: boolean;
  billableConfirm: "pending" | null;
  timerMs: number;
  unloggedMs: number;
  loggedKnown: boolean;
};

/** One session's result of Keep all. */
export type BillableKeepAllResult = {
  id: string;
  outcome:
    | "ok"
    | "not_pending"
    | "not_found"
    | "forbidden"
    | "node_offline"
    | "unsupported"
    | "timeout"
    | "failed";
};

/** One node's billable project headers, as the headers read lists them. */
export type BillableSwitchHeadersNode = {
  nodeId: string;
  nodeLabel: string;
  /** `local` for this server; else the registry's status or `not-tracked`. */
  status: string;
  isLocal: boolean;
  /** The node's gate is on (`billable:switch`). */
  on: boolean;
  /** The node's gate is closed (`billable:switch-closed`). */
  closed: boolean;
  /** When the node's last report arrived; null when it never reported. */
  reportedAt: number | null;
  headers: Array<{
    projectKey: string;
    keyKind: "repo" | "path";
    billable: boolean;
    updatedAt: number;
  }>;
};

export type BillableSwitchHeadersResponse = {
  nodes: BillableSwitchHeadersNode[];
};

export type BillableSwitchHistoryEvent = {
  id: number;
  at: number;
  kind: string;
  reason: string | null;
  billableBefore: boolean | null;
  billableAfter: boolean | null;
  confirmBefore: "pending" | null;
  confirmAfter: "pending" | null;
  startKind?: string;
  actor: { kind: string; sessionId?: string };
  via: string;
  entryNodeId: string | null;
  timerMs: number | null;
  unloggedMs: number | null;
  loggedKnown: boolean;
  /** #6646 (Task 14): a start's cause nodes; absent from an older node. */
  causeNodes?: Array<{ nodeLabel: string; reportedAt: number | null }>;
};

export type BillableSwitchHistory = {
  sessionId: string;
  source: "local" | "origin" | "mirror";
  originNodeId: string | null;
  mirrorSyncedAt: number | null;
  events: BillableSwitchHistoryEvent[];
};

/**
 * Issue #6778 (7.1): `GET /api/sessions/:id/tracking`. `record` leaves out the
 * rate, the default rate and the note for an agent's request (the keys are
 * absent: the server deletes them, it does not set them to null).
 * `tracked` is null only for an older node's summary that cannot say.
 * `earlierMs` (rulings PRC-R1, PRC-R7) is the session's untracked earlier time,
 * present for a live session of a PR-C node, with a record or without one; the
 * old switch dialog shows it for a session with no record (`oldSwitchAmount`),
 * and without it the timer, as before PR-C.
 */
export type SessionTrackingResponse = {
  sessionId: string;
  tracked: boolean | null;
  record: TrackingRecord | null;
  confirm: BillableConfirm;
  timeStatus: TrackingBillingStatus | null;
  /** The write token: the session's highest history id (0 when none). */
  token: number;
  source: "local" | "deleted" | "origin" | "mirror" | "summary";
  nodeId: string | null;
  reconcilePending: boolean;
  earlierMs?: number;
};

/** Issue #6778 (7.1): the three forms of `PUT /api/sessions/:id/tracking`. */
export type SessionTrackingPutBody =
  | { token: number; tracked: false }
  | { token: number; tracked: true; billingStatus: TrackingBillingStatus }
  | {
      token: number;
      tracked: true;
      settings: TrackingSettingsInput;
      includeEarlier?: boolean;
      origin?: "session-controls";
    };

export type SessionTrackingPutResponse = {
  ok: true;
  changed: boolean;
  record: TrackingRecord | null;
  token: number;
};

/** Issue #6778 (7.1): one row of every kind, with both snapshots (3.2). */
export type SessionTrackingHistoryEvent = BillableSwitchHistoryEvent & {
  settingsBefore: Record<string, unknown> | null;
  settingsAfter: Record<string, unknown> | null;
  origin: string | null;
  trackFrom: number | null;
};

export type SessionTrackingHistory = {
  sessionId: string;
  source: "local" | "deleted" | "origin" | "mirror";
  originNodeId: string | null;
  mirrorSyncedAt: number | null;
  events: SessionTrackingHistoryEvent[];
};

/**
 * #7310 Task 6 (FX-17): the largest encoded body sent with `keepalive`. A
 * browser refuses keepalive bodies past 64 KiB in flight per page, a budget
 * shared with the Pins marks sent at the same page hide (#6994), so a larger
 * body is sent without `keepalive` even when asked. Known limit: a 401 on a
 * keepalive PUT sent at unload cannot run its sign-in refresh retry.
 */
export const KEEPALIVE_MAX_BODY_BYTES = 32 * 1024;

function keepaliveInit(
  body: string,
  keepalive: boolean | undefined
): { keepalive?: true } {
  if (!keepalive) return {};
  return new TextEncoder().encode(body).length <= KEEPALIVE_MAX_BODY_BYTES
    ? { keepalive: true }
    : {};
}

export class ApiClient {
  private token: string;
  private readonly baseUrl: string | null;
  private readonly getToken: (() => string | null) | null;
  private readonly onUnauthorized: (() => Promise<string | null>) | null;
  /**
   * #7405 (R8): the operator's confirm for a change a protected session's node
   * refused. The app's one confirm host sets it and clears it on unmount; with
   * none set, the refusal throws as it always did.
   */
  onProtectedSeatRefused?: ProtectedSeatRefusalHandler;

  constructor(token: string, options?: ApiClientOptions) {
    this.token = token;
    this.baseUrl = options?.baseUrl ?? null;
    this.getToken = options?.getToken ?? null;
    this.onUnauthorized = options?.onUnauthorized ?? null;
    this.onProtectedSeatRefused = options?.onProtectedSeatRefused;
  }

  /** The handler's answer; a missing or failing handler is a Cancel. */
  private async confirmProtectedSeat(
    refusal: ProtectedSeatRefusalInfo
  ): Promise<boolean> {
    const handler = this.onProtectedSeatRefused;
    if (!handler) return false;
    try {
      return (await handler(refusal)) === true;
    } catch {
      return false;
    }
  }

  private buildUrl(path: string): string {
    if (!this.baseUrl) {
      return path;
    }
    try {
      return new URL(path, this.baseUrl).toString();
    } catch {
      return path;
    }
  }

  private static readonly DEFAULT_TIMEOUT_MS = 30_000;

  // Spawning a session can take far longer than a normal request: a cold
  // Claude session on a Pi 5 (large CLAUDE.md + MCP servers + plugins +
  // SessionStart hooks) may take >60s to boot and phone home. The server-RPC
  // ack (75s, rpcGateway.ts) sits below this, and the daemon webhook wait (60s,
  // run.ts) below that — so this outermost layer must be the largest to avoid
  // pre-empting a slow-but-valid spawn. Only the spawn calls opt into it.
  private static readonly SPAWN_TIMEOUT_MS = 90_000;

  // #3815: a bulk route answers every session within its 25 s per-session
  // deadline (server/src/web/routes/bulkSessionActions.ts), and Bun's
  // `idleTimeout` (≥ 30 s) bounds it from above — so the client waits longer
  // than the deadline and never reports a finished batch as failed.
  private static readonly BULK_TIMEOUT_MS = 45_000;

  // #4462: a node-targeted Anthropic login `complete` waits up to 35 s on the hub
  // for the peer's token exchange; the browser waits longer so the hub's own
  // `login_outcome_unknown` answer reaches the wizard (and stays below the hub's
  // 50 s idle limit).
  private static readonly LOGIN_COMPLETE_TIMEOUT_MS = 45_000;

  private async request<T>(
    path: string,
    init?: RequestInit,
    attempt: number = 0,
    overrideToken?: string | null,
    timeoutMs: number = ApiClient.DEFAULT_TIMEOUT_MS,
    opts?: RequestReportOptions
  ): Promise<T> {
    const headers = new Headers(init?.headers);
    const liveToken = this.getToken ? this.getToken() : null;
    const authToken =
      overrideToken !== undefined
        ? (overrideToken ?? liveToken ?? this.token)
        : (liveToken ?? this.token);
    if (authToken) {
      headers.set("authorization", `Bearer ${authToken}`);
    }
    if (init?.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;

    let res: Response;
    try {
      res = await fetch(this.buildUrl(path), {
        ...init,
        headers,
        signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        throw new RequestTimeoutError();
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(REQUEST_CANCELLED_MESSAGE);
      }
      // #5409: fetch rejects with a TypeError when the request got no answer
      // (offline, DNS, connection refused). Tag it so a TypeError thrown
      // elsewhere by a code bug (e.g. `new URL("")`) is not mistaken for a
      // network blip.
      if (err instanceof TypeError) throw new NetworkError(err);
      throw err;
    }

    if (res.status === 401) {
      if (attempt === 0 && this.onUnauthorized) {
        const refreshed = await this.onUnauthorized();
        if (refreshed) {
          this.token = refreshed;
          // Issue #2362: `opts` MUST be forwarded here. Without it, a request
          // that opted out of error-reporting for a designed status silently
          // regains reporting the moment a token refresh happens mid-flight.
          return await this.request<T>(
            path,
            init,
            attempt + 1,
            refreshed,
            timeoutMs,
            opts
          );
        }
      }
      throw new Error("Session expired. Please sign in again.");
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // #5409: `new URL("")` throws a TypeError, which used to replace this
      // ApiError (and its status) with an endless "Reconnecting…".
      let requestPath = path.split("?")[0] ?? path;
      try {
        if (res.url) requestPath = new URL(res.url).pathname;
      } catch {
        // keep the requested path
      }
      // Issue #2362: a caller may declare that a given non-2xx status is a
      // DESIGNED response for its endpoint rather than a fault. Reporting it
      // would be a category error — and on a standalone node the federation
      // health endpoints emit 503 on every poll, which saturated both the
      // client's 10/60s report budget and the server's identical limit,
      // starving genuine errors of reporting capacity.
      //
      // Only the REPORT is suppressed; the ApiError below is still thrown
      // unchanged, so caller-side taxonomies (useNodeHealth's 404/503 split,
      // useHealthStatus's disabled/outage split) keep working.
      const isExpectedStatus =
        opts?.expectedStatuses?.includes(res.status) ?? false;
      // #5375: a node_offline / node_unreachable answer means the session's
      // federation node is briefly restarting. The queries retry it quietly, so
      // reporting each attempt would exhaust the same 10/60 s budget #2362
      // protects; the hub already logs the outage itself. The ApiError is still
      // thrown unchanged.
      const isTransientNodeError = isNodeUnavailableCode(parseErrorCode(body));
      // #7405: a protected seat's refusal (and its "one change at a time") is
      // the designed answer before the operator's confirm, not an error; a
      // report each would spend the same 10/60 s budget. Still thrown below.
      const isProtectedSeatAnswer = PROTECTED_SEAT_ANSWER_CODES.has(
        parseErrorCode(body) ?? ""
      );
      if (
        !isExpectedStatus &&
        !isTransientNodeError &&
        !isProtectedSeatAnswer &&
        !isOwnerOnlyAnswer(res.status, parseErrorCode(body))
      ) {
        errorReporter.report({
          message: `HTTP ${res.status} ${res.statusText}: ${body}`.slice(
            0,
            2000
          ),
          category: "api-error",
          severity: "warn",
          requestPath,
          requestMethod: init?.method ?? "GET",
          statusCode: res.status,
        });
      }
      // Issue #1720: throw ApiError (extends Error) so structured callers can
      // read .status/.code/.body, while the .message text stays byte-for-byte
      // identical — `toggleMcpServer`/`setMcpDesired`/`AccountSelectorModal`
      // regex-parse the body out of .message and MUST keep working (R3).
      // #6994 PR-C round 13: the retry hint, read defensively (a test's stub
      // answer may carry no headers).
      let retryAfter: string | null = null;
      try {
        retryAfter = res.headers.get("retry-after");
      } catch {
        // no headers to read
      }
      const apiError = new ApiError(
        `HTTP ${res.status} ${res.statusText}: ${body}`,
        res.status,
        parseErrorCode(body),
        body || undefined,
        parseRetryAfterMs(retryAfter)
      );
      // #7405 (R8): the ONE client-level confirm. A protected session's node
      // refused a change that carried no confirm: ask the operator, and on
      // Confirm send the same request once more with the confirm naming the
      // session. A request that already carried it never asks (no loop);
      // Cancel, or no handler, throws the refusal exactly as before.
      const refusal =
        res.status === 403 &&
        !headers.has(PROTECTED_CONFIRM_HEADER) &&
        opts?.protectedPrompt !== false
          ? readProtectedSeatRefusal(body)
          : null;
      if (refusal && (await this.confirmProtectedSeat(refusal))) {
        const confirmed = new Headers(init?.headers);
        confirmed.set(PROTECTED_CONFIRM_HEADER, refusal.sessionId);
        return await this.request<T>(
          path,
          { ...init, headers: confirmed },
          attempt,
          overrideToken,
          timeoutMs,
          opts
        );
      }
      throw apiError;
    }

    // Issue #1225: signal "transport works again" so any persisted error
    // reports drain on the back of a successful unrelated request. This
    // covers the navigator.onLine blind spot — a healthy network with an
    // expired-then-refreshed JWT won't fire 'online' but will produce 2xx.
    errorReporter.maybeReplay();

    try {
      return (await res.json()) as T;
    } catch (err) {
      // #5409: the connection dropped (or the request's timeout / caller's
      // signal fired) while the body was downloading — also a request that
      // got no complete answer, mapped like the fetch() catch above. A bad
      // body is a SyntaxError and is rethrown as is.
      if (err instanceof DOMException && err.name === "TimeoutError") {
        throw new RequestTimeoutError();
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(REQUEST_CANCELLED_MESSAGE);
      }
      if (err instanceof TypeError) throw new NetworkError(err);
      throw err;
    }
  }

  /**
   * Generic authenticated request for EXTENSION-OWNED routes (issue #1284).
   *
   * Every method on this class is a core endpoint, and `request` is private —
   * so before this escape hatch existed, an extension contributing brand-new
   * server routes had exactly two options, both bad:
   *
   *   1. Add `getNotes`/`createNote`/… to `ApiClient` — which makes CORE aware
   *      of the extension, inverting the ownership boundary the extension
   *      system exists to establish.
   *   2. Call `fetch` directly — re-implementing auth-header injection, the
   *      401-refresh-and-retry, the timeout, `ApiError` shaping, and the
   *      error-reporter hooks, and drifting from them on every future change.
   *
   * This method is the third option: ONE generic, extension-agnostic seam that
   * delegates to the same private `request`, so extensions inherit all of that
   * behavior for free and core never learns any extension's route names.
   *
   * `path` must be the full server path (e.g. `/api/session-notes/abc`).
   * Callers own their own response typing — the server contract for an
   * extension route is owned by that extension, not by this class.
   *
   * `opts.expectedStatuses` declares a designed non-2xx answer so it is not
   * filed as a client error report (issue #5571; same contract as
   * `getFeedbackPreflight`).
   */
  async extensionRequest<T>(
    path: string,
    init?: RequestInit,
    opts?: RequestReportOptions
  ): Promise<T> {
    return await this.request<T>(
      path,
      init,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      opts
    );
  }

  async authenticate(
    auth: { initData: string } | { accessToken: string }
  ): Promise<AuthResponse> {
    const res = await fetch(this.buildUrl("/api/auth"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(auth),
      signal: AbortSignal.timeout(ApiClient.DEFAULT_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const code = parseErrorCode(body);
      const detail = body ? `: ${body}` : "";
      throw new ApiError(
        `Auth failed: HTTP ${res.status} ${res.statusText}${detail}`,
        res.status,
        code,
        body || undefined
      );
    }

    return (await res.json()) as AuthResponse;
  }

  async bind(auth: {
    initData: string;
    accessToken: string;
  }): Promise<AuthResponse> {
    const res = await fetch(this.buildUrl("/api/bind"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(auth),
      signal: AbortSignal.timeout(ApiClient.DEFAULT_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const code = parseErrorCode(body);
      const detail = body ? `: ${body}` : "";
      throw new ApiError(
        `Bind failed: HTTP ${res.status} ${res.statusText}${detail}`,
        res.status,
        code,
        body || undefined
      );
    }

    return (await res.json()) as AuthResponse;
  }

  async getSessions(): Promise<SessionsResponse> {
    return await this.request<SessionsResponse>("/api/sessions");
  }

  async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
    return await this.request<PushVapidPublicKeyResponse>(
      "/api/push/vapid-public-key"
    );
  }

  async subscribePushNotifications(
    payload: PushSubscriptionPayload
  ): Promise<void> {
    await this.request("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async unsubscribePushNotifications(
    payload: PushUnsubscribePayload
  ): Promise<void> {
    await this.request("/api/push/subscribe", {
      method: "DELETE",
      body: JSON.stringify(payload),
    });
  }

  // Notification inbox (issue #4915; routes from #4913). A row from the hub's
  // list carries `nodeId` for a peer row, and read / dismiss forward it so the
  // hub goes straight to that node (#4916). A row bridged by a SyncEvent carries
  // none (the event bridge forwards a peer's `notification` event as-is); the
  // hub then asks every peer. A 404 (row gone) and a 502 (a peer did not answer)
  // are designed answers, so they are not error-reported (#2362).
  async getNotifications(
    options: { unread?: boolean; limit?: number; offset?: number } = {}
  ): Promise<NotificationListResponse> {
    const params = new URLSearchParams();
    if (options.unread) params.set("unread", "1");
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.offset !== undefined)
      params.set("offset", String(options.offset));
    const qs = params.toString();
    return await this.request<NotificationListResponse>(
      `/api/notifications${qs ? `?${qs}` : ""}`
    );
  }

  async getNotificationUnreadCount(): Promise<NotificationUnreadCountResponse> {
    return await this.request<NotificationUnreadCountResponse>(
      "/api/notifications/unread-count"
    );
  }

  async markNotificationRead(
    id: string,
    nodeId?: string
  ): Promise<{ notification: StoredNotification }> {
    return await this.request<{ notification: StoredNotification }>(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      notificationMutationInit(nodeId),
      0,
      undefined,
      undefined,
      { expectedStatuses: [404, 502] }
    );
  }

  async dismissNotification(
    id: string,
    nodeId?: string
  ): Promise<{ notification: StoredNotification }> {
    return await this.request<{ notification: StoredNotification }>(
      `/api/notifications/${encodeURIComponent(id)}/dismiss`,
      notificationMutationInit(nodeId),
      0,
      undefined,
      undefined,
      { expectedStatuses: [404, 502] }
    );
  }

  async dismissAllNotifications(): Promise<{ dismissed: number }> {
    return await this.request<{ dismissed: number }>(
      "/api/notifications/dismiss-all",
      { method: "POST" },
      0,
      undefined,
      undefined,
      { expectedStatuses: [502] }
    );
  }

  /** `live`: never the service worker's older copy, so it may fail (#7742). */
  async getSession(
    sessionId: string,
    { live = false } = {}
  ): Promise<SessionResponse> {
    return await this.request<SessionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}${live ? "?live=1" : ""}`
    );
  }

  async getMessages(
    sessionId: string,
    options: { beforeSeq?: number | null; limit?: number }
  ): Promise<MessagesResponse> {
    const params = new URLSearchParams();
    if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
      params.set("beforeSeq", `${options.beforeSeq}`);
    }
    if (options.limit !== undefined && options.limit !== null) {
      params.set("limit", `${options.limit}`);
    }

    const qs = params.toString();
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ""}`;
    return await this.request<MessagesResponse>(url);
  }

  async getMessagesAfter(
    sessionId: string,
    afterSeq: number,
    limit: number = 200
  ): Promise<{ messages: DecryptedMessage[] }> {
    const params = new URLSearchParams();
    params.set("afterSeq", `${afterSeq}`);
    params.set("limit", `${limit}`);
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`;
    return await this.request<{ messages: DecryptedMessage[] }>(url);
  }

  /**
   * #3559 (R6): read an issue's approval-gate state. `challengeId` is the ISSUE
   * NUMBER (issue-scoped gates); `nonce` (the card's `spec.token`) lets the server
   * report `used` from the acceptance ledger after the gate completes. The routes
   * 400 on a non-integer challengeId — `useApprovalState` only enables the query
   * for an integer id, so this method is never called with one.
   */
  async getApprovalState(
    sessionId: string,
    challengeId: string,
    nonce?: string
  ): Promise<ApprovalStateResponse> {
    const params = new URLSearchParams();
    if (nonce) params.set("nonce", nonce);
    const qs = params.toString();
    return await this.request<ApprovalStateResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval-state/${encodeURIComponent(
        challengeId
      )}${qs ? `?${qs}` : ""}`
    );
  }

  async getGitStatus(sessionId: string): Promise<GitCommandResponse> {
    return await this.request<GitCommandResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git-status`
    );
  }

  async getGitRemoteUrl(sessionId: string): Promise<GitCommandResponse> {
    return await this.request<GitCommandResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git-remote-url`
    );
  }

  /**
   * #4469: `base` (a branch name) measures the diff against that branch — the
   * response's `mergeBase` / `baseSource` say which commit was used; no
   * `mergeBase` means the plain uncommitted diff.
   */
  async getGitDiffNumstat(
    sessionId: string,
    staged: boolean,
    base?: string
  ): Promise<GitCommandResponse> {
    const params = new URLSearchParams();
    params.set("staged", staged ? "true" : "false");
    if (base) params.set("base", base);
    return await this.request<GitCommandResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git-diff-numstat?${params.toString()}`
    );
  }

  async getGitDiffFile(
    sessionId: string,
    path: string,
    staged?: boolean,
    base?: string
  ): Promise<GitCommandResponse> {
    const params = new URLSearchParams();
    params.set("path", path);
    if (staged !== undefined) {
      params.set("staged", staged ? "true" : "false");
    }
    if (base) params.set("base", base); // #4469
    return await this.request<GitCommandResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/git-diff-file?${params.toString()}`
    );
  }

  async searchSessionFiles(
    sessionId: string,
    query: string,
    limit?: number,
    options?: { hidden?: boolean }
  ): Promise<FileSearchResponse> {
    const params = new URLSearchParams();
    if (query) {
      params.set("query", query);
    }
    if (limit !== undefined) {
      params.set("limit", `${limit}`);
    }
    // #6224: include hidden (non-ignored) files; an older node ignores it.
    if (options?.hidden) {
      params.set("hidden", "true");
    }
    const qs = params.toString();
    return await this.request<FileSearchResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/files${qs ? `?${qs}` : ""}`
    );
  }

  async readSessionFile(
    sessionId: string,
    path: string
  ): Promise<FileReadResponse> {
    const params = new URLSearchParams();
    params.set("path", path);
    return await this.request<FileReadResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`
    );
  }

  // issue #2518: write a text file back to the session working directory.
  // A 409 conflict (stale expectedHash) is a DESIGNED optimistic-concurrency
  // outcome, not a transport fault: unwrap the ApiError body into the structured
  // response so callers branch on `.conflict` instead of catching, and mark 409
  // as an expected status so it does not spam the error reporter (#2362).
  async writeSessionFile(
    sessionId: string,
    path: string,
    content: string,
    expectedHash?: string | null
  ): Promise<FileWriteResponse> {
    try {
      return await this.request<FileWriteResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/file`,
        {
          method: "PUT",
          body: JSON.stringify({
            path,
            content,
            expectedHash: expectedHash ?? null,
          }),
        },
        0,
        undefined,
        undefined,
        { expectedStatuses: [409] }
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.body) {
        try {
          return JSON.parse(err.body) as FileWriteResponse;
        } catch {
          return {
            success: false,
            conflict: true,
            error: "File changed on disk since it was opened.",
          };
        }
      }
      throw err;
    }
  }

  // issue #2518: session-scoped directory listing (name/type/size/mtime) rooted
  // at the session working directory. Path errors (400/403) throw ApiError.
  async listSessionDirectory(
    sessionId: string,
    path: string
  ): Promise<SessionDirectoryResponse> {
    const params = new URLSearchParams();
    params.set("path", path);
    return await this.request<SessionDirectoryResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/directory?${params.toString()}`
    );
  }

  // issue #2715: create a folder in the session working directory. Path errors
  // (400/403 — containment, root) throw ApiError; an RPC-level failure (e.g.
  // already exists, restricted path) resolves with { success: false, error }.
  async createSessionDirectory(
    sessionId: string,
    path: string
  ): Promise<FileMutationResponse> {
    return await this.request<FileMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/directory`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      }
    );
  }

  // issue #2715: rename a file/folder within the session working directory. The
  // server route + CLI handler guard BOTH legs (containment, root, deny-list).
  async renameSessionPath(
    sessionId: string,
    path: string,
    newPath: string
  ): Promise<FileMutationResponse> {
    return await this.request<FileMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rename`,
      {
        method: "POST",
        body: JSON.stringify({ path, newPath }),
      }
    );
  }

  // issue #2715: delete a file/folder. `recursive` is set by the UI ONLY after
  // an explicit, entry-count-bearing confirmation (sweep finding 2715-5); the
  // default omits it and the CLI handler refuses a non-empty directory.
  async deleteSessionPath(
    sessionId: string,
    path: string,
    recursive?: boolean
  ): Promise<FileMutationResponse> {
    return await this.request<FileMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/delete`,
      {
        method: "POST",
        body: JSON.stringify({ path, recursive: recursive ?? false }),
      }
    );
  }

  async sendMessage(
    sessionId: string,
    text: string,
    localId?: string | null
  ): Promise<SendMessageResult> {
    const result = await this.request<SendMessageResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ text, localId: localId ?? undefined }),
      }
    );
    // #3333 (3333-1): a hook-denied send answers HTTP 200 `{ok:false, denied}`.
    // Surface it instead of discarding the body, so an approval tap can never
    // present a denial as success. Tolerate a legacy / unexpectedly-shaped body
    // defensively (default to {ok:true}) — never throw on the shape.
    if (
      result &&
      typeof result === "object" &&
      typeof result.ok === "boolean"
    ) {
      return {
        ok: result.ok,
        denied: result.denied,
        ...(result.notice ? { notice: result.notice } : {}),
      };
    }
    return { ok: true };
  }

  // #7405 (R3): each change a protected session's node refuses without the
  // operator's confirm takes an optional trailing `protectedConfirm` (the
  // session's id), sent as the confirm header; absent, the request is as before.
  async abortSession(
    sessionId: string,
    protectedConfirm?: string
  ): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      body: JSON.stringify({}),
      ...protectedConfirmInit(protectedConfirm),
    });
  }

  async archiveSession(
    sessionId: string,
    protectedConfirm?: string,
    // #7405 PR-2 (Task 19): the bulk loops pass `protectedPrompt: false`.
    options?: { protectedPrompt?: boolean }
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
      {
        method: "POST",
        body: JSON.stringify({}),
        ...protectedConfirmInit(protectedConfirm),
      },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      options?.protectedPrompt === false
        ? { protectedPrompt: false }
        : undefined
    );
  }

  async reconnectSession(sessionId: string): Promise<{ newSessionId: string }> {
    const response = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/reconnect`,
      {
        method: "POST",
        body: JSON.stringify({}),
      }
    );
    return response as { newSessionId: string };
  }

  async branchSession(
    sessionId: string,
    branchLabel?: string
  ): Promise<{ newSessionId: string }> {
    const response = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/branch`,
      {
        method: "POST",
        body: JSON.stringify({ branchLabel }),
      }
    );
    return response as { newSessionId: string };
  }

  async switchSession(
    sessionId: string,
    protectedConfirm?: string
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/switch`,
      {
        method: "POST",
        body: JSON.stringify({}),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  async setPermissionMode(
    sessionId: string,
    mode: PermissionMode
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      }
    );
  }

  async setModelMode(
    sessionId: string,
    model: ModelMode,
    protectedConfirm?: string
  ): Promise<void> {
    // Issue #3769 (R6, ruling D6): one diagnostic line per Apply at the single
    // client choke point (NOT useSessionActions.ts — kept out of #3704's footprint).
    console.debug(
      `[client #3769] setModelMode session=${sessionId} model=${model}`
    );
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: "POST",
      body: JSON.stringify({ model }),
      ...protectedConfirmInit(protectedConfirm),
    });
  }

  /** Issue #2456: set the session's reasoning-effort level in-session. */
  async setSessionEffort(
    sessionId: string,
    effort: EffortLevel,
    protectedConfirm?: string
  ): Promise<void> {
    // Issue #3769 (R6, ruling D6): one diagnostic line per Apply (see setModelMode).
    console.debug(
      `[client #3769] setSessionEffort session=${sessionId} effort=${effort}`
    );
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/effort`,
      {
        method: "POST",
        body: JSON.stringify({ effort }),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  /**
   * Issue #3962: change a living Codex session's native model and reasoning
   * effort in place (the hub's `/effort` route takes the Codex body for a
   * session whose manifest is live on the codex-native catalog). The change
   * applies from the next turn. A runner started before #3962 answers
   * `runner_too_old`, shown as the reconnect hint. Resolves to the applied
   * set the hub passes on (parsed there), with any effort re-fit (L1, R14).
   */
  async setCodexNativeSelection(
    sessionId: string,
    selection: { nativeModel?: string; nativeReasoningEffort?: string }
  ): Promise<NativeSessionConfigApplied | undefined> {
    console.debug(
      `[client #3962] setCodexNativeSelection session=${sessionId} model=${selection.nativeModel ?? "-"} effort=${selection.nativeReasoningEffort ?? "-"}`
    );
    try {
      const reply = await this.request<{ applied?: unknown }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/effort`,
        { method: "POST", body: JSON.stringify(selection) }
      );
      const applied = reply?.applied;
      return applied && typeof applied === "object"
        ? (applied as NativeSessionConfigApplied)
        : undefined;
    } catch (e) {
      if (e instanceof ApiError && e.code === "runner_too_old") {
        const hint = CODEX_RUNNER_TOO_OLD_HINT;
        throw new ApiError(
          hint,
          e.status,
          e.code,
          JSON.stringify({ error: hint, code: e.code })
        );
      }
      throw e;
    }
  }

  /** Issue #2456: pin a specific raw Claude model id in-session ("More models"). */
  async setSessionRawModel(
    sessionId: string,
    rawModel: string,
    protectedConfirm?: string
  ): Promise<void> {
    // Issue #3769 (R6, ruling D6): one diagnostic line per Apply (see setModelMode).
    console.debug(
      `[client #3769] setSessionRawModel session=${sessionId} rawModel=${rawModel}`
    );
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw-model`,
      {
        method: "POST",
        body: JSON.stringify({ rawModel }),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  /**
   * Issue #2149: relaunch a session with new spawn-frozen params (launcher /
   * safeMode) via a teardown + `--resume` respawn through the single
   * `spawnSession` choke point. The live-plane params (model / permission mode /
   * MCP / effort / rawModel) apply in place via their own routes, NOT this one.
   * Federation-proxied server-side: a remote session's relaunch forwards to the
   * owning node and refreshes the hub cache.
   */
  async relaunchSession(
    sessionId: string,
    overrides: RelaunchRequest,
    protectedConfirm?: string
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/relaunch`,
      {
        method: "POST",
        body: JSON.stringify(overrides),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  async approvePermission(
    sessionId: string,
    requestId: string,
    modeOrOptions?:
      | "default"
      | "acceptEdits"
      | "bypassPermissions"
      | "plan"
      | {
          mode?: "default" | "acceptEdits" | "bypassPermissions" | "plan";
          allowTools?: string[];
          decision?: "approved" | "approved_for_session" | "denied" | "abort";
          answers?: Record<string, string[]>;
        }
  ): Promise<void> {
    const body =
      typeof modeOrOptions === "string" || modeOrOptions === undefined
        ? { mode: modeOrOptions }
        : modeOrOptions;
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/approve`,
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    );
  }

  async denyPermission(
    sessionId: string,
    requestId: string,
    options?: {
      decision?: "approved" | "approved_for_session" | "denied" | "abort";
    }
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/deny`,
      {
        method: "POST",
        body: JSON.stringify(options ?? {}),
      }
    );
  }

  async getMachines(): Promise<MachinesResponse> {
    return await this.request<MachinesResponse>("/api/machines");
  }

  // ── Account management (epic #1446 — multi-account OAuth switcher) ──────────
  // E (#1451) ships GET/DELETE /api/accounts. The session/node selection
  // endpoints below are owned by J (#1456) and F (#1452) respectively and 404
  // until those sub-issues ship; the UI is built against the pinned contract.
  async getAccounts(): Promise<AccountsResponse> {
    return await this.request<AccountsResponse>("/api/accounts");
  }

  // Per-account usage history (epic #1855, Sub I — #1864). Returns per-window
  // snapshot series + a projected-exhaustion estimate for the sparkline.
  async getAccountUsageHistory(
    accountUuid: string
  ): Promise<AccountUsageHistoryResponse> {
    return await this.request<AccountUsageHistoryResponse>(
      `/api/accounts/usage/history?uuid=${encodeURIComponent(accountUuid)}`
    );
  }

  // Federation-wide per-account usage (epic #1855, Sub C / #1858, wired by Sub J
  // / #1865). The aggregator fetches THIS node's usage locally + fans out to
  // every peer node, dedups by accountUuid, and UNIONS each account's `machines`
  // node-label list — which is what lets a single account appear on >1 node so
  // the inline per-node switch (#1865) can disambiguate. On a standalone node
  // (no peers) it degrades to local-only. Same `{ usage: AccountUsage[] }` shape
  // as the local route, so the hook + tests stay endpoint-agnostic.
  async getAccountUsage(opts?: {
    force?: boolean;
  }): Promise<AccountUsageResponse> {
    // #1909: `?force=1` makes the aggregator do a real upstream refresh of the
    // local node (manual refresh button); the default read serves the cache.
    const query = opts?.force ? "?force=1" : "";
    const data = await this.request<AccountUsageResponse>(
      `/api/federation/accounts/usage${query}`
    );
    // #6095: the server already serves a missing 5-hour window as 0 %; normalize
    // again here (idempotent) so every web view reads the same rule even from a
    // node that predates it. The one seam both the poll and force refresh use.
    return Array.isArray(data?.usage)
      ? { ...data, usage: data.usage.map(normalizeUsageRow) }
      : data;
  }

  // Federation-wide non-Anthropic provider auth state (issue #3806, epic #3345).
  // The aggregator serves THIS node's Codex/Gemini state + fans out to every peer,
  // one row per node — DERIVED fields only, never a token/key. Same envelope shape
  // as the local /api/accounts/provider-auth-state route, so the hook stays
  // endpoint-agnostic. On a standalone node it degrades to a single local row.
  async getProviderAuthState(): Promise<ProviderAuthStateResponse> {
    return await this.request<ProviderAuthStateResponse>(
      "/api/federation/provider-auth-state"
    );
  }

  /**
   * Per-node account health across the federation (issue #4461): every account
   * record each node holds, with `needsRelogin` / `since` derived server-side,
   * and every known peer present (`ok` / `offline` / `unreachable` /
   * `unsupported`). Never carries a token.
   */
  async getAccountHealth(): Promise<AccountHealthResponse> {
    return await this.request<AccountHealthResponse>(
      "/api/federation/account-health"
    );
  }

  // Issue #1675 (Sub M): admin session-metadata query surface.

  /** Node-local per-turn query (all six filters incl. event-kind). */
  async getSessionMetadataTurns(
    filters: SessionMetadataQuery
  ): Promise<SessionMetadataTurnsResponse> {
    const params = new URLSearchParams();
    if (filters.sessionId) params.set("sessionId", filters.sessionId);
    if (filters.fromMs !== undefined) params.set("from", `${filters.fromMs}`);
    if (filters.toMs !== undefined) params.set("to", `${filters.toMs}`);
    if (filters.repo) params.set("repo", filters.repo);
    if (filters.modelId) params.set("model", filters.modelId);
    if (filters.accountId) params.set("account", filters.accountId);
    if (filters.eventKind) params.set("eventKind", filters.eventKind);
    if (filters.limit !== undefined) params.set("limit", `${filters.limit}`);
    if (filters.offset !== undefined) params.set("offset", `${filters.offset}`);
    const qs = params.toString();
    return await this.request<SessionMetadataTurnsResponse>(
      `/api/session-metadata/turns${qs ? `?${qs}` : ""}`
    );
  }

  // Issue #3839: transcript browser (the Claude Code transcripts
  // on the node, namespace-scoped).

  /** List + full-text search the transcripts on the node. */
  async getTranscripts(
    query: Partial<TranscriptListQuery>
  ): Promise<TranscriptListResponse> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.fromMs !== undefined) params.set("from", `${query.fromMs}`);
    if (query.toMs !== undefined) params.set("to", `${query.toMs}`);
    if (query.harness) params.set("harness", query.harness);
    if (query.account) params.set("account", query.account);
    if (query.repo) params.set("repo", query.repo);
    if (query.linkedIssue !== undefined) {
      params.set("linkedIssue", `${query.linkedIssue}`);
    }
    if (query.sort) params.set("sort", query.sort);
    if (query.limit !== undefined) params.set("limit", `${query.limit}`);
    if (query.offset !== undefined) params.set("offset", `${query.offset}`);
    const qs = params.toString();
    return await this.request<TranscriptListResponse>(
      `/api/transcripts${qs ? `?${qs}` : ""}`
    );
  }

  async getTranscriptFilterOptions(): Promise<TranscriptFilterOptions> {
    return await this.request<TranscriptFilterOptions>(
      "/api/transcripts/filter-options"
    );
  }

  /**
   * One PAGE of a transcript as renderer-ready (scrubbed) messages (#4053).
   * `cursor` is the previous page's `nextCursor`; `full` (with `limit: 1`)
   * returns one entry with its tool results untruncated.
   */
  async getTranscriptMessages(
    ccSessionId: string,
    page: { cursor?: string; limit?: number; full?: boolean } = {}
  ): Promise<TranscriptMessagesResponse> {
    const params = new URLSearchParams();
    if (page.cursor) params.set("cursor", page.cursor);
    if (page.limit !== undefined) params.set("limit", String(page.limit));
    if (page.full) params.set("full", "1");
    const qs = params.toString();
    return await this.request<TranscriptMessagesResponse>(
      `/api/transcripts/${encodeURIComponent(ccSessionId)}/messages${qs ? `?${qs}` : ""}`
    );
  }

  /** One background agent's sub-transcript page, newest-first (#4386). */
  async getAgentTranscriptPage(
    sessionId: string,
    agentId: string,
    page: {
      limit?: number;
      before?: string;
      after?: string;
      full?: boolean;
    } = {}
  ): Promise<AgentTranscriptPage> {
    const params = new URLSearchParams();
    if (page.limit !== undefined) params.set("limit", String(page.limit));
    if (page.before) params.set("before", page.before);
    if (page.after) params.set("after", page.after);
    if (page.full) params.set("full", "1");
    const qs = params.toString();
    return await this.request<AgentTranscriptPage>(
      `/api/sessions/${encodeURIComponent(sessionId)}/background-agents/${encodeURIComponent(agentId)}/transcript${qs ? `?${qs}` : ""}`
    );
  }

  /** Resume a transcript; `directory` is the D28 picker's choice. */
  async resumeTranscript(
    ccSessionId: string,
    directory?: string
  ): Promise<TranscriptResumeResponse> {
    return await this.request<TranscriptResumeResponse>(
      `/api/transcripts/${encodeURIComponent(ccSessionId)}/resume`,
      {
        method: "POST",
        body: JSON.stringify(directory ? { directory } : {}),
      }
    );
  }

  /** Distinct filter-dropdown values (node-local). */
  async getSessionMetadataFilterOptions(): Promise<SessionMetadataFilterOptions> {
    return await this.request<SessionMetadataFilterOptions>(
      "/api/session-metadata/filter-options"
    );
  }

  /** Cross-node session-totals aggregate (Sub L's federation read path). */
  async getFederationTurnAggregate(opts?: {
    fromMs?: number;
    toMs?: number;
    limit?: number;
  }): Promise<FederationTurnAggregate> {
    const params = new URLSearchParams();
    if (opts?.fromMs !== undefined) params.set("from", `${opts.fromMs}`);
    if (opts?.toMs !== undefined) params.set("to", `${opts.toMs}`);
    if (opts?.limit !== undefined) params.set("limit", `${opts.limit}`);
    const qs = params.toString();
    return await this.request<FederationTurnAggregate>(
      `/api/federation/telemetry/aggregate${qs ? `?${qs}` : ""}`
    );
  }

  async deleteAccount(accountUuid: string): Promise<void> {
    await this.request(`/api/accounts/${encodeURIComponent(accountUuid)}`, {
      method: "DELETE",
    });
  }

  /**
   * Remove an account's stored credentials from a SPECIFIC node (issue #2054).
   * Federation-aware: the server proxies to the owning node when `nodeId` is not
   * local (only `accountUuid` crosses the boundary — never a token). A non-2xx
   * response rejects with an `ApiError` whose `.code` carries the server code
   * (e.g. `last_account`), so the multi-node mutation can branch per node.
   */
  async removeAccountOnNode(
    nodeId: string,
    accountUuid: string
  ): Promise<void> {
    await this.request(
      `/api/nodes/${encodeURIComponent(nodeId)}/accounts/${encodeURIComponent(
        accountUuid
      )}`,
      { method: "DELETE" }
    );
  }

  async setAccountNickname(
    accountUuid: string,
    nickname: string
  ): Promise<void> {
    await this.request(
      `/api/accounts/${encodeURIComponent(accountUuid)}/nickname`,
      { method: "PATCH", body: JSON.stringify({ nickname }) }
    );
  }

  /**
   * Set (or clear, with an empty `{}`) an account's monogram override — the
   * chip's displayed letter + color (issue #3621). PATCHes the sidecar-backed
   * `/api/accounts/:uuid/monogram`; the body is the monogram object itself
   * (`{ letter?, color? }`).
   */
  async setAccountMonogram(
    accountUuid: string,
    monogram: AccountMonogram
  ): Promise<void> {
    await this.request(
      `/api/accounts/${encodeURIComponent(accountUuid)}/monogram`,
      { method: "PATCH", body: JSON.stringify(monogram) }
    );
  }

  async setSessionAccount(
    sessionId: string,
    accountUuid: string,
    protectedConfirm?: string
  ): Promise<SetSessionAccountResponse> {
    return await this.setSessionPaymentMethod(
      sessionId,
      { accountUuid },
      protectedConfirm
    );
  }

  /**
   * Issue #4823: switch (or, for a disconnected session, stage) a session's
   * payment method — a subscription account or an Anthropic API key by
   * reference, never the key itself (#6542: a bare vault id, or the bindingRef
   * of a key another node shares). Same route as the account switch; the server
   * restarts the session with `--resume`.
   */
  async setSessionPaymentMethod(
    sessionId: string,
    target: SetSessionPaymentMethodRequest,
    protectedConfirm?: string
  ): Promise<SetSessionAccountResponse> {
    return await this.request<SetSessionAccountResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/account`,
      {
        method: "POST",
        body: JSON.stringify(target),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  /**
   * #7405 (R2): set or clear a session's protected-seat flag. The route refuses
   * every request without the operator's confirm, so the caller asks first and
   * passes the session's id as `protectedConfirm`.
   */
  async setProtectedSeat(
    sessionId: string,
    protectedSeat: boolean,
    protectedConfirm: string
  ): Promise<{ ok: boolean; protectedSeat: boolean }> {
    return await this.request<{ ok: boolean; protectedSeat: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/protected-seat`,
      {
        method: "PUT",
        body: JSON.stringify({ protectedSeat }),
        ...protectedConfirmInit(protectedConfirm),
      }
    );
  }

  // #3808 Task 4b: an optional `provider` reads/sets the PER-PROVIDER node
  // default (absent ⇒ the Anthropic pointer).
  async getNodeActiveAccount(
    nodeId: string,
    provider?: string
  ): Promise<NodeActiveAccountResponse> {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    return await this.request<NodeActiveAccountResponse>(
      `/api/nodes/${encodeURIComponent(nodeId)}/active-account${query}`
    );
  }

  async setNodeActiveAccount(
    nodeId: string,
    accountUuid: string,
    provider?: string
  ): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>(
      `/api/nodes/${encodeURIComponent(nodeId)}/active-account`,
      {
        method: "POST",
        body: JSON.stringify({
          accountUuid,
          ...(provider ? { provider } : {}),
        }),
      }
    );
  }

  /**
   * #3456: force an immediate federation poll of all nodes, bypassing per-node
   * backoff, and return the status diff (newly-online / still-offline). Backs
   * the Create-page "Refresh federation" button.
   */
  async pollFederation(): Promise<FederationPollResult> {
    return await this.request<FederationPollResult>("/api/nodes/poll", {
      method: "POST",
    });
  }

  // ── Session capacity / max-concurrency (issue #1805) ──

  /** Local machine's spawn capacity. `{null, …}` when the daemon is down.
   *  #4417 adds `recommendedConcurrent` (warn-at count) + `capSource` (which resolver
   *  layer set the cap); both null when unknown/older daemon. */
  async getDaemonCapacity(): Promise<{
    effectiveCount: number | null;
    maxConcurrent: number | null;
    recommendedConcurrent: number | null;
    capSource: DaemonCapSource | null;
    /** #6028: the daemon's resolved spawn default effort; absent for an older daemon. */
    spawnDefaults?: { effort: EffortLevel };
  }> {
    return await this.request<{
      effectiveCount: number | null;
      maxConcurrent: number | null;
      recommendedConcurrent: number | null;
      capSource: DaemonCapSource | null;
      spawnDefaults?: { effort: EffortLevel };
    }>("/api/daemon/capacity");
  }

  /**
   * About-page host info + harness enumeration (issue #1983 B2 ← #1984 B3).
   * Authed `this.request` (NOT a raw fetch) because `/api/about` mounts AFTER
   * the JWT gate (B3 KD-2). `?nodeId=` proxies to a federated peer; omit it for
   * the local node.
   */
  /** Submit user feedback (issue #2664, epic #2663). POST /api/feedback. */
  async submitFeedback(payload: FeedbackRequest): Promise<FeedbackResponse> {
    return await this.request<FeedbackResponse>("/api/feedback", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  // In-app self-help support (issue #4371).
  async getSupportChannel(): Promise<SupportChannelInfo> {
    return await this.request<SupportChannelInfo>("/api/support/channel");
  }

  async openSupportSession(
    agent?: "claude" | "codex" | "gemini" | "opencode"
  ): Promise<SupportSessionResponse> {
    return await this.request<SupportSessionResponse>("/api/support/session", {
      method: "POST",
      body: JSON.stringify(agent ? { agent } : {}),
    });
  }

  async previewSupportEscalation(
    sessionId: string
  ): Promise<SupportEscalationPreview> {
    return await this.request<SupportEscalationPreview>(
      "/api/support/escalation/preview",
      { method: "POST", body: JSON.stringify({ sessionId }) }
    );
  }

  async sendSupportEscalation(
    sessionId: string,
    hash: string,
    submitterEmail: string | null
  ): Promise<SupportEscalationSendResponse> {
    return await this.request<SupportEscalationSendResponse>(
      "/api/support/escalation/send",
      {
        method: "POST",
        body: JSON.stringify({ sessionId, hash, submitterEmail }),
      }
    );
  }

  async getAbout(nodeId?: string): Promise<AboutInfo> {
    const url = nodeId
      ? `/api/about?nodeId=${encodeURIComponent(nodeId)}`
      : "/api/about";
    return await this.request<AboutInfo>(url);
  }

  /** A node's current cap: persisted `value`, daemon-enforced `effective`, its
   *  `recommended` warn-at count, and the resolver `source`. #4417 widens `source`
   *  with the daemon's `tier`/`derived` layers (`DaemonCapSource`) plus the server's
   *  own `remote`/`unknown`, and adds `recommended`. */
  async getNodeMaxConcurrency(nodeId: string): Promise<{
    value: number | null;
    effective: number | null;
    recommended: number | null;
    source: DaemonCapSource | "unknown" | "remote";
  }> {
    return await this.request<{
      value: number | null;
      effective: number | null;
      recommended: number | null;
      source: DaemonCapSource | "unknown" | "remote";
    }>(`/api/nodes/${encodeURIComponent(nodeId)}/max-concurrency`);
  }

  /** Set a node's cap (validated floor/ceiling server-side), or clear it to
   *  automatic with `value: null` (#4417). */
  async setNodeMaxConcurrency(
    nodeId: string,
    value: number | null
  ): Promise<{ ok: boolean; value: number | null }> {
    return await this.request<{ ok: boolean; value: number | null }>(
      `/api/nodes/${encodeURIComponent(nodeId)}/max-concurrency`,
      { method: "POST", body: JSON.stringify({ value }) }
    );
  }

  // Web-initiated OAuth login (issue #1263). Two-step PKCE: start → user
  // authenticates in a browser and copies the code → complete.
  // #4462: `nodeId` stores the login on that federation node (the body stays
  // exactly `{}` without it).
  async startAccountLogin(nodeId?: string): Promise<AccountLoginStartResponse> {
    return await this.request<AccountLoginStartResponse>(
      "/api/accounts/login/start",
      {
        method: "POST",
        body: JSON.stringify(nodeId === undefined ? {} : { nodeId }),
      }
    );
  }

  // Issue #1720: non-2xx responses (400 expired_state/csrf, 502 upstream
  // failure, 500) make request<T>() throw ApiError before returning, so this
  // only ever resolves with the success member. Narrowing to it lets the
  // calling hook destructure `account` without a (runtime-dead) `!ok` guard.
  async completeAccountLogin(
    loginToken: string,
    code: string
  ): Promise<Extract<AccountLoginCompleteResponse, { ok: true }>> {
    // #4462: no `nodeId` — a node-targeted login's token alone routes the call,
    // so a picker that changes its selection mid-flow cannot cause a mismatch.
    try {
      return await this.request<
        Extract<AccountLoginCompleteResponse, { ok: true }>
      >(
        "/api/accounts/login/complete",
        { method: "POST", body: JSON.stringify({ loginToken, code }) },
        0,
        undefined,
        ApiClient.LOGIN_COMPLETE_TIMEOUT_MS
      );
    } catch (err) {
      // The browser gave up before the server answered: the login may still have
      // completed, so report it with the same code as the hub's own timeout.
      if (err instanceof RequestTimeoutError) {
        throw new ApiError(
          "No answer from the server. The login may have completed; check the node's accounts before starting over.",
          504,
          "login_outcome_unknown"
        );
      }
      throw err;
    }
  }

  // Issue #4349: in-VM sign-in on a tenant VM. `start` creates an empty per-account config dir
  // and returns the sign-in page of Claude Code running there; the user signs in on that page
  // and pastes its code (M-SIGNIN: no user is sent to a terminal; the answer's command is for
  // operators and support). `complete` registers the account from the identity the binary
  // writes, `not_signed_in` (HTTP 202) until it appears. No token is ever sent or returned.
  // #5354: with an `accountUuid` it signs that native account in again, in its own folder
  // (404 when it is not one here).
  async startInVmAccountLogin(
    opts: { accountUuid?: string } = {}
  ): Promise<InVmLoginStartResponse> {
    return await this.request<InVmLoginStartResponse>(
      "/api/accounts/native-login/start",
      {
        method: "POST",
        body: JSON.stringify(
          opts.accountUuid ? { accountUuid: opts.accountUuid } : {}
        ),
      }
    );
  }

  async completeInVmAccountLogin(
    loginToken: string
  ): Promise<InVmLoginCompleteResponse> {
    return await this.request<InVmLoginCompleteResponse>(
      "/api/accounts/native-login/complete",
      { method: "POST", body: JSON.stringify({ loginToken }) }
    );
  }

  // #6211: the auth key goes in the POST body only. The refusals are designed
  // answers, so none is reported, and the join can take the server's full minute.
  async getTailscaleStatus(): Promise<TailscaleStatus> {
    return await this.request<TailscaleStatus>("/api/network/tailscale");
  }

  async joinTailscale(authKey: string): Promise<TailscaleJoinResponse> {
    return await this.request<TailscaleJoinResponse>(
      "/api/network/tailscale/join",
      { method: "POST", body: JSON.stringify({ authKey }) },
      0,
      undefined,
      70_000,
      { expectedStatuses: [400, 403, 409, 502] }
    );
  }

  // #6211: a pasted code goes in the POST body only (the request logger prints
  // URLs). A 400, 409 or 422 is a designed answer, so those are not reported.
  async submitInVmAccountCode(
    loginToken: string,
    code: string
  ): Promise<InVmCodeSubmitResponse> {
    return await this.request<InVmCodeSubmitResponse>(
      "/api/accounts/native-login/code",
      { method: "POST", body: JSON.stringify({ loginToken, code }) },
      0,
      undefined,
      ApiClient.LOGIN_COMPLETE_TIMEOUT_MS,
      { expectedStatuses: [400, 409, 422] }
    );
  }

  async cancelInVmAccountLogin(
    loginToken: string
  ): Promise<InVmLoginCancelResponse> {
    return await this.request<InVmLoginCancelResponse>(
      "/api/accounts/native-login/cancel",
      {
        method: "POST",
        body: JSON.stringify({ loginToken }),
      }
    );
  }

  // Codex (OpenAI) in-app login (issue #3807, epic #3345). `start` runs the
  // API-key path synchronously or begins the device-auth flow; `status`/`cancel`
  // poll/abort the device-auth child. `nodeId` targets a federation node (the
  // LOCAL_NODE_ID sentinel = this node). The raw key is sent once in the start
  // body and never echoed back; no response ever carries a key/token.
  async startOpenAiLogin(body: {
    nodeId: string;
    kind: "api-key" | "device-auth";
    label?: string;
    key?: string;
  }): Promise<OpenAiLoginStartResponse> {
    return await this.request<OpenAiLoginStartResponse>(
      "/api/accounts/openai/login/start",
      { method: "POST", body: JSON.stringify(body) },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  async openAiLoginStatus(
    nodeId: string,
    loginToken: string
  ): Promise<OpenAiLoginStatusResponse> {
    return await this.request<OpenAiLoginStatusResponse>(
      "/api/accounts/openai/login/status",
      { method: "POST", body: JSON.stringify({ nodeId, loginToken }) }
    );
  }

  async cancelOpenAiLogin(
    nodeId: string,
    loginToken: string
  ): Promise<{ cancelled: boolean }> {
    return await this.request<{ cancelled: boolean }>(
      "/api/accounts/openai/login/cancel",
      { method: "POST", body: JSON.stringify({ nodeId, loginToken }) }
    );
  }

  async checkMachinePathsExists(
    machineId: string,
    paths: string[]
  ): Promise<MachinePathsExistsResponse> {
    return await this.request<MachinePathsExistsResponse>(
      `/api/machines/${encodeURIComponent(machineId)}/paths/exists`,
      {
        method: "POST",
        body: JSON.stringify({ paths }),
      }
    );
  }

  async listMachineDirectory(
    machineId: string,
    path: string
  ): Promise<DirectoryEntry[]> {
    const response = await this.request<ListDirectoryResponse>(
      `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      }
    );
    return response.entries;
  }

  // issue #3498: create a directory on a machine. `recursive:false` for the
  // inline "New folder" row (an existing folder → 409 EEXIST, surfaced inline);
  // `recursive:true` for the typed-path "Create & select" (mkdir -p). request<T>
  // throws ApiError on 403/409/400, which the DirectoryBrowser humanizes.
  async createMachineDirectory(
    machineId: string,
    path: string,
    recursive: boolean
  ): Promise<DirectoryEntry> {
    const response = await this.request<CreateDirectoryResponse>(
      `/api/machines/${encodeURIComponent(machineId)}/create-directory`,
      {
        method: "POST",
        body: JSON.stringify({ path, recursive }),
      }
    );
    return response.entry;
  }

  async getRecentPaths(machineId: string): Promise<string[]> {
    const response = await this.request<{ paths: string[] }>(
      `/api/machines/${encodeURIComponent(machineId)}/recent-paths`
    );
    return response.paths;
  }

  async addRecentPath(machineId: string, path: string): Promise<void> {
    await this.request(
      `/api/machines/${encodeURIComponent(machineId)}/recent-paths`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      }
    );
  }

  async removeRecentPath(machineId: string, path: string): Promise<void> {
    await this.request(
      `/api/machines/${encodeURIComponent(machineId)}/recent-paths`,
      {
        method: "DELETE",
        body: JSON.stringify({ path }),
      }
    );
  }

  async spawnSession(
    machineId: string,
    directory: string,
    agent?: "claude" | "codex" | "gemini" | "opencode",
    yolo?: boolean,
    sessionType?: "simple" | "worktree",
    worktreeName?: string,
    name?: string,
    // Issue #1262: opt-in to spawn-time port claim. Default-undefined =
    // server's default-false. The web UI's session-create flow passes
    // `true` explicitly so user-initiated worktree spawns still get a port.
    claimPort?: boolean,
    // Issue #1455: bind the new session to a selected account. Omitted →
    // host/node-default credential (preserves prior single-account behavior).
    accountUuid?: string,
    // Issue #1633: launch with Claude Code's --safe-mode (CLAUDE.md, skills,
    // hooks, MCP customizations disabled) — for Fable testing. Spawn-only.
    safeMode?: boolean,
    // Issue #1660: per-session launcher override (sdk | tmux | pty). Omitted by
    // the caller when the selection equals the resolved global default.
    launcher?: ClaudeRemoteLauncherKind,
    // Issue #1733: OpenRouter model id ("provider/model") for a Codex session.
    model?: string,
    // Issue #3349 (D4(a)): native-vs-OpenRouter routing discriminator for an
    // opencode spawn. "native" → `model` above is a native `provider/model`.
    modelRouting?: "native" | "openrouter",
    // Issue #1953 (A6): clone-on-spawn repo ("owner/repo"). Forwarded daemon-ward
    // so the daemon clones it into the working dir before launch.
    cloneRepo?: string,
    // Issue #2434: Claude model-mode pin ("sonnet"|"opus"|"fable"|"default") so
    // the session starts on the intended model atomically. DISTINCT from
    // `model` above (the #1733 OpenRouter gateway axis).
    modelMode?: ModelMode,
    // Issue #2456: reasoning-effort level + specific pinned raw Claude model id.
    effort?: EffortLevel,
    rawModel?: string,
    // Issue #2626 (D): per-session output style name ("default" | "Explanatory"
    // | "Learning" or a custom style). Forwarded to the spawn route as
    // `outputStyle`; the daemon threads it to the child as --hapi-output-style.
    outputStyle?: string,
    // Issue #3348: bundled non-claude native model selection (gemini id → env,
    // codex id + effort → config.toml bake). Interpreted by AGENT at the daemon.
    nativeModelSelection?: { modelId?: string; reasoningEffort?: string },
    // Issue #3515: opt in to the early-ack optimistic-spawn path. When true the
    // server mints the id, registers a `spawning` placeholder, and answers
    // `{type:"accepted", sessionId}` before the daemon spawn RPC resolves — so
    // the web can navigate to a live placeholder screen immediately. Omitted =
    // the legacy synchronous `{success|error}` path (byte-identical to pre-#3515).
    earlyReturn?: boolean,
    // hapimatic-private#4481: open the worktree on this EXISTING branch.
    // Omitted for every other spawn (byte-identical payload).
    existingBranch?: ExistingBranch,
    // Issue #4568: bill the session to the node-vault Anthropic API key with this
    // id (never the key). LOCAL spawns only — `spawnOnNode` has no such field,
    // because a node's keys never cross the federation. Omitted otherwise.
    apiKeyId?: string,
    // #3818: parent link + cut point (one trailing object, never positionals).
    parent?: SpawnParentOptions
  ): Promise<SpawnResponse> {
    return await this.request<SpawnResponse>(
      `/api/machines/${encodeURIComponent(machineId)}/spawn`,
      {
        method: "POST",
        body: JSON.stringify({
          directory,
          agent,
          yolo,
          claimPort,
          sessionType,
          worktreeName,
          name,
          accountUuid,
          apiKeyId,
          safeMode,
          launcher,
          model,
          modelRouting,
          cloneRepo,
          modelMode,
          effort,
          rawModel,
          outputStyle,
          nativeModelSelection,
          earlyReturn,
          existingBranch,
          parentSessionId: parent?.parentSessionId,
          parentRelationship: parent?.parentRelationship,
          sourceBranch: parent?.sourceBranch,
          forceAccount: parent?.forceAccount,
          permissionMode: parent?.permissionMode,
          mcpSet: parent?.mcpSet,
          billableSwitchStart: parent?.billableSwitchStart,
        }),
      },
      0,
      undefined,
      ApiClient.SPAWN_TIMEOUT_MS,
      trackedStartReportOpts(parent)
    );
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async spawnOnNode(
    nodeId: string,
    directory: string,
    agent?: "claude" | "codex" | "gemini" | "opencode",
    yolo?: boolean,
    sessionType?: "simple" | "worktree",
    worktreeName?: string,
    name?: string,
    emoji?: string,
    spawnCorrelationId?: string,
    // Issue #1262: opt-in to spawn-time port claim on the federated node.
    claimPort?: boolean,
    // Issue #1455: forwarded for forward-compat; the federation receiver
    // threads it once #1486 ships. Harmless (ignored) on older nodes.
    accountUuid?: string,
    // Issue #1633: --safe-mode launch on the federated node. Harmless
    // (schema-dropped) on older nodes.
    safeMode?: boolean,
    // Issue #1660: per-session launcher override on the federated node. Harmless
    // (schema-dropped) on older nodes.
    launcher?: ClaudeRemoteLauncherKind,
    // Issue #1733: OpenRouter model id for a Codex session on the federated
    // node. Harmless (schema-dropped) on older nodes.
    model?: string,
    // Issue #3349 (D4(a)): native-vs-OpenRouter routing discriminator on the
    // federated node. Harmless (schema-dropped) on older nodes.
    modelRouting?: "native" | "openrouter",
    // Issue #1953 (A6): clone-on-spawn repo on the federated node. Harmless
    // (schema-dropped) on older nodes.
    cloneRepo?: string,
    // Issue #2434: Claude model-mode pin on the federated node. Harmless
    // (schema-dropped) on older nodes.
    modelMode?: ModelMode,
    // Issue #2456: reasoning-effort + specific raw-model pin on the federated
    // node. Harmless (schema-dropped) on older nodes.
    effort?: EffortLevel,
    rawModel?: string,
    // Issue #2626 (D): per-session output style on the federated node. Harmless
    // (schema-dropped) on older nodes.
    outputStyle?: string,
    // Issue #3348: bundled non-claude native model selection on the federated
    // node (gemini id / codex id + effort). Harmless (schema-dropped) on older nodes.
    nativeModelSelection?: { modelId?: string; reasoningEffort?: string },
    // hapimatic-private#4481: existing-branch worktree on the federated node.
    // Only sent after that node answered the branch listing (same release).
    existingBranch?: ExistingBranch,
    // #4497: parent link + cut point of a remote fan-out peer (one trailing
    // object, never positionals). The hub resolves the parent and forwards it
    // only when it resolves (#2822); an older node strips the fields.
    // #5127: `apiKeyId` rides the same trailing object — the qualified ref of a
    // key shared from another node, which the target fetches itself.
    parent?: SpawnParentOptions & { apiKeyId?: string }
  ): Promise<SpawnResponse> {
    return await this.request<SpawnResponse>(
      `/api/federation/nodes/${encodeURIComponent(nodeId)}/spawn`,
      {
        method: "POST",
        body: JSON.stringify({
          directory,
          agent,
          yolo,
          claimPort,
          sessionType,
          worktreeName,
          name,
          emoji,
          spawnCorrelationId,
          accountUuid,
          safeMode,
          launcher,
          model,
          modelRouting,
          cloneRepo,
          modelMode,
          effort,
          rawModel,
          outputStyle,
          nativeModelSelection,
          existingBranch,
          parentSessionId: parent?.parentSessionId,
          parentRelationship: parent?.parentRelationship,
          sourceBranch: parent?.sourceBranch,
          apiKeyId: parent?.apiKeyId,
          forceAccount: parent?.forceAccount,
          permissionMode: parent?.permissionMode,
          mcpSet: parent?.mcpSet,
          billableSwitchStart: parent?.billableSwitchStart,
        }),
      },
      0,
      undefined,
      ApiClient.SPAWN_TIMEOUT_MS,
      trackedStartReportOpts(parent) ?? REMOTE_START_REPORT_OPTS
    );
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async listNodeDirectory(
    nodeId: string,
    path: string
  ): Promise<DirectoryEntry[]> {
    const response = await this.request<{
      type: "success";
      entries: DirectoryEntry[];
    }>(`/api/federation/nodes/${encodeURIComponent(nodeId)}/list-directory`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
    return response.entries;
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  // issue #3498: create a directory on a remote federation node.
  async createNodeDirectory(
    nodeId: string,
    path: string,
    recursive: boolean
  ): Promise<DirectoryEntry> {
    const response = await this.request<{
      type: "success";
      entry: DirectoryEntry;
    }>(`/api/federation/nodes/${encodeURIComponent(nodeId)}/create-directory`, {
      method: "POST",
      body: JSON.stringify({ path, recursive }),
    });
    return response.entry;
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async checkNodePathsExists(
    nodeId: string,
    paths: string[]
  ): Promise<MachinePathsExistsResponse> {
    return await this.request<MachinePathsExistsResponse>(
      `/api/federation/nodes/${encodeURIComponent(nodeId)}/paths/exists`,
      {
        method: "POST",
        body: JSON.stringify({ paths }),
      }
    );
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async getNodeRecentPaths(nodeId: string): Promise<string[]> {
    const response = await this.request<{ type: "success"; paths: string[] }>(
      `/api/federation/nodes/${encodeURIComponent(nodeId)}/recent-paths`,
      { method: "POST" }
    );
    return response.paths;
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async addNodeRecentPath(nodeId: string, path: string): Promise<void> {
    await this.request(
      `/api/federation/nodes/${encodeURIComponent(nodeId)}/recent-paths/add`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      }
    );
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async removeNodeRecentPath(nodeId: string, path: string): Promise<void> {
    await this.request(
      `/api/federation/nodes/${encodeURIComponent(nodeId)}/recent-paths/remove`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      }
    );
  }

  async getSlashCommands(sessionId: string): Promise<SlashCommandsResponse> {
    return await this.request<SlashCommandsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`
    );
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    });
  }

  async updateSessionNotes(
    sessionId: string,
    notes: NotesContent | string | null,
    opts: { keepalive?: boolean; seen?: string[] } = {}
  ): Promise<void> {
    // Issue #1075: a NotesContent object is serialized to the JSON envelope wire
    // string; a legacy plain string / null passes through unchanged (preserves
    // the pre-#1075 code path). The server treats the value as opaque.
    const serialized =
      notes !== null && typeof notes === "object"
        ? serializeNotes(notes)
        : notes;
    // #3636: `seen` names the stored versions the page has seen (`notesStamp`).
    const body = JSON.stringify({ notes: serialized, seen: opts.seen });
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/notes`,
      {
        method: "PUT",
        body,
        // #7310 Task 6: the save sent at page hide outlives the page (R6).
        ...keepaliveInit(body, opts.keepalive),
      },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      // #3636: 409 is the hub's refusal to remove newer notes, not a fault.
      { expectedStatuses: [409] }
    );
  }

  async updateSessionView(
    sessionId: string,
    view: SessionView | null
  ): Promise<void> {
    // Issue #3286 (View Picker): persist the selected view. The server
    // enum-validates via SessionViewSchema; a plain string rides the wire.
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/view`, {
      method: "PUT",
      body: JSON.stringify({ view }),
    });
  }

  /**
   * #6449: a session's pins. The caller passes the limit (`usePins` asks for
   * the maximum, 500, because the server sorts open and live pins first, then
   * by creation time, oldest first, so its default of 200 would drop the
   * most recently created closed pins) and validates
   * the response. A closed pins gate answers a plain 404 by design, so it is
   * an expected status (never reported). `signal` lets TanStack abort a
   * superseded list download rather than leave it running to the timeout.
   */
  async listSessionPins(
    sessionId: string,
    opts: { limit: number; signal?: AbortSignal }
  ): Promise<PinListResponse> {
    return await this.request<PinListResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins?limit=${opts.limit}`,
      opts.signal ? { signal: opts.signal } : undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404] }
    );
  }

  /**
   * #6449: one pin, for a `pin-changed` event (A's guidance: fetch the changed
   * pin, not the list). A 404 is expected: a missing pin answers JSON
   * `{"error":"Pin not found"}`, a closed gate plain text.
   */
  async getSessionPin(sessionId: string, key: string): Promise<PinGetResponse> {
    // 501: a peer with no pin routes. #6450's chat cards read pins one by one,
    // so a session on an older node would otherwise report one error per card.
    return await this.request<PinGetResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}`,
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404, 501] }
    );
  }

  /** #6449: star or unstar a pin (publishes `pin-changed`, so devices follow). */
  async setSessionPinStarred(
    sessionId: string,
    key: string,
    starred: boolean
  ): Promise<PinMutationResponse> {
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/star`,
      { method: "PUT", body: JSON.stringify({ starred }) }
    );
  }

  /**
   * #6455: dismiss a pin for the operator (publishes `pin-changed`). The server
   * refuses an open prompt pin whose request is still waiting with 409
   * `pin_reserved_key` (one whose request is gone closes withdrawn, #6458 Task
   * 11k), so the caller treats that as an expected outcome.
   */
  async dismissSessionPin(
    sessionId: string,
    key: string
  ): Promise<PinMutationResponse> {
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/dismiss`,
      { method: "POST" },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [409] }
    );
  }

  /**
   * #6456 (R8): put a pin closed as superseded back in Action Items. The server
   * refuses a pin that is not superseded and the open cap with 409, and a node
   * built before #6456 with 501; the caller shows the refusal.
   */
  async reopenSessionPin(
    sessionId: string,
    key: string
  ): Promise<PinMutationResponse> {
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/reopen`,
      { method: "POST" },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [409, 501] }
    );
  }

  /**
   * #6452: move, stop, or restart a pin's automatic pick. Its refusals carry
   * the server's `code` and message in the `ApiError` body: 400 a time under a
   * minute or over a year away, 403 an agent caller, 409 a closed pin or one
   * with no pick, 501 a node built before #6452.
   *
   * #6994 (PR-A2, step4-F1; PR-A3, step4-F2): `wordsGuard` marks the words
   * guard's own writes: its restore ({@link PIN_DEADLINE_WORDS_GUARD_QUERY}),
   * which the hub counts in their own bucket, and its off
   * ({@link PIN_DEADLINE_WORDS_GUARD_OFF_QUERY}), which it lets through
   * uncounted and refuses unless the body is `{ off: true }`. Every other
   * caller (the deadline dialog, a dismissal's Undo, the Submit dialog) leaves
   * it off and stays in the shared pin-write bucket.
   */
  async setSessionPinDeadline(
    sessionId: string,
    key: string,
    body: PinDeadlineRequest,
    opts: { wordsGuard?: "off" | "restore" } = {}
  ): Promise<PinMutationResponse> {
    const query =
      opts.wordsGuard === "off"
        ? `?${PIN_DEADLINE_WORDS_GUARD_OFF_QUERY}`
        : opts.wordsGuard === "restore"
          ? `?${PIN_DEADLINE_WORDS_GUARD_QUERY}`
          : "";
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/deadline${query}`,
      { method: "PUT", body: JSON.stringify(body) },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      // Refusals the dialog explains, never API faults to report.
      { expectedStatuses: [400, 409, 501] }
    );
  }

  /**
   * #6994 (PR-C, Task 18, R16): this tab's count-only mark of unsent words on a
   * pin, never the words. `keepalive` lets the mark sent at page hide outlive
   * the page (N3). A 501 `pin_words_mark_unsupported` is a node without marks.
   */
  async setSessionPinUnsentWords(
    sessionId: string,
    key: string,
    body: PinUnsentWordsRequest,
    opts: { keepalive?: boolean } = {}
  ): Promise<PinMutationResponse> {
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/unsent-words`,
      {
        method: "PUT",
        body: JSON.stringify(body),
        ...(opts.keepalive ? { keepalive: true } : {}),
      },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      // A closed pin, a gone pin, or a node without marks: the guard stops, quietly.
      { expectedStatuses: [404, 409, 501] }
    );
  }

  /**
   * #6450: send the operator's staged answers to a session as one user message
   * and record them on its pins. The caller validates the response. Its refusals
   * are expected outcomes the Submit dialog explains (400 nothing to send, 409
   * session not running, 413 too large, 501 an older node), never API faults; the
   * `ApiError` carries their `code` and body.
   */
  async submitPinAnswers(
    sessionId: string,
    request: PinSubmissionRequest
  ): Promise<PinSubmissionResponse> {
    return await this.request<PinSubmissionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pin-answers`,
      {
        method: "POST",
        body: JSON.stringify(request),
        // #6994 (PR-C, R16): the sending tab on every send, a frozen
        // replay's included; a header, because the request schema is strict.
        headers: { [PINS_TAB_HEADER]: pinsTabId() },
      },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      // #6994 (R13): 426 is the hub refusing a request without `pinsClient`
      // (a pending Submit an older copy saved), never an API fault.
      { expectedStatuses: [400, 409, 413, 426, 501] }
    );
  }

  /**
   * #6454: every Project Manager dashboard in the caller's namespace, across
   * nodes, with the facts of the sessions their lanes name. Raw JSON: it is
   * parsed in the Pins chunk (hooks/queries/usePinDashboards.ts). A 404 (a
   * closed gate, or an older node) is expected: the section is hidden.
   */
  async getPinDashboards(opts?: {
    signal?: AbortSignal;
  }): Promise<PinDashboardsResponse> {
    return await this.request<PinDashboardsResponse>(
      "/api/pins/dashboards",
      opts?.signal ? { signal: opts.signal } : undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404] }
    );
  }

  /**
   * #6574: read any pin in the caller's namespace by its ID, across nodes. Raw
   * JSON, parsed in the Pins chunk (`usePinByIdLookup`). Its refusals are expected
   * outcomes the search line explains: 404 no such pin (naming offline nodes in
   * `notAsked`), 409 two nodes hold it, 429 too many lookups, 503 some nodes could
   * not be asked; the `ApiError` carries the body.
   */
  async getPinById(
    pinId: string,
    opts?: { signal?: AbortSignal }
  ): Promise<PinByIdResponse> {
    return await this.request<PinByIdResponse>(
      `/api/pins/by-id/${encodeURIComponent(pinId)}`,
      opts?.signal ? { signal: opts.signal } : undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404, 409, 429, 503] }
    );
  }

  /**
   * #6453: copy a pin's files into `GeneratedFiles/pins/<folder>/` in the
   * session's folder and record the save. The caller validates the response.
   * Its refusals are expected outcomes the Save button explains (409 nothing to
   * save or an unsafe folder, 413 over the caps, 501 an older node); the
   * `ApiError` carries their `code` and body.
   */
  async savePinFiles(sessionId: string, key: string): Promise<PinSaveResponse> {
    return await this.request<PinSaveResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/save`,
      { method: "POST" },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [409, 413, 501] }
    );
  }

  /** #6449: mark a pin's current revision seen (publishes no event). */
  async markSessionPinSeen(
    sessionId: string,
    key: string
  ): Promise<PinMutationResponse> {
    return await this.request<PinMutationResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/pins/${encodeURIComponent(key)}/seen`,
      { method: "PUT" }
    );
  }

  /**
   * Delete uploaded attachment files from a session's UserFileUploads directory
   * (issue #1075). Idempotent — absent files are a no-op success. `filenames`
   * are the server-assigned stored filenames (an attachment's `storedName`).
   * Best-effort: used by the notes trashcan; a failure never blocks clearing.
   */
  async removeUploadedFiles(
    sessionId: string,
    filenames: string[]
  ): Promise<void> {
    if (filenames.length === 0) return;
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/uploads/delete`,
      {
        method: "POST",
        body: JSON.stringify({ filenames }),
      }
    );
  }

  async updateSessionPromptDraft(
    sessionId: string,
    promptDraft: string | null,
    opts: { keepalive?: boolean } = {}
  ): Promise<void> {
    const body = JSON.stringify({ promptDraft });
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/prompt-draft`,
      {
        method: "PUT",
        body,
        // #7310 Task 6: the save sent at page hide outlives the page (R6).
        ...keepaliveInit(body, opts.keepalive),
      }
    );
  }

  async updateSessionEmoji(
    sessionId: string,
    emoji: string | null
  ): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/emoji`, {
      method: "PUT",
      body: JSON.stringify({ emoji }),
    });
  }

  // ── Issue #3115: server-side chat bookmarks (node-local, session-scoped) ────
  async getBookmarks(sessionId: string): Promise<BookmarkListResponse> {
    return await this.request<BookmarkListResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/bookmarks`
    );
  }

  async putBookmark(
    sessionId: string,
    bookmark: BookmarkUpsertRequest
  ): Promise<BookmarkUpsertResponse> {
    return await this.request<BookmarkUpsertResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
      {
        method: "PUT",
        body: JSON.stringify(bookmark),
      }
    );
  }

  async deleteBookmark(sessionId: string, bookmarkId: string): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
      { method: "DELETE" }
    );
  }

  async clearBookmarks(sessionId: string): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
      { method: "DELETE" }
    );
  }

  // ── Issue #1325: server-backed message queue ────────────────────
  async getQueue(sessionId: string): Promise<{ messages: QueuedMessage[] }> {
    return await this.request<{ messages: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue`
    );
  }

  async enqueueQueuedMessage(
    sessionId: string,
    body: string,
    clientGeneratedId?: string | null
  ): Promise<{
    ok: true;
    result: "inserted" | "deduplicated";
    row: QueuedMessage;
  }> {
    return await this.request<{
      ok: true;
      result: "inserted" | "deduplicated";
      row: QueuedMessage;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/queue/enqueue`, {
      method: "POST",
      body: JSON.stringify({ body, clientGeneratedId }),
    });
  }

  async updateQueuedMessage(
    sessionId: string,
    position: number,
    body: string
  ): Promise<{ ok: true; row: QueuedMessage }> {
    return await this.request<{ ok: true; row: QueuedMessage }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/${position}`,
      { method: "PATCH", body: JSON.stringify({ body }) }
    );
  }

  /**
   * #8229: names the message by its id. The place goes along for a machine of an
   * older release, which knows nothing else. A 404 is an answer here (the
   * message is not there any more), so it is thrown and not reported.
   */
  async removeQueuedMessage(
    sessionId: string,
    { id, position }: Pick<QueuedMessage, "id" | "position">
  ): Promise<{ ok: true; removed: true }> {
    return await this.request<{ ok: true; removed: true }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/${position}?id=${encodeURIComponent(id)}`,
      { method: "DELETE" },
      0,
      undefined,
      undefined,
      { expectedStatuses: [404] }
    );
  }

  async clearQueue(sessionId: string): Promise<{ ok: true; count: number }> {
    return await this.request<{ ok: true; count: number }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue`,
      { method: "DELETE" }
    );
  }

  // #6911: `held: true` only when a pending context reset held the drain.
  async drainQueueHead(sessionId: string): Promise<DrainQueueResponse> {
    return await this.request<DrainQueueResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/queue/drain`,
      { method: "POST" }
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
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/linked-issue`,
      {
        method: "PUT",
        body: JSON.stringify(linkedIssue),
      }
    );
  }

  /**
   * #4497: retroactively link a session to its managed-peer parent (the heal
   * for a remote fan-out peer whose spawn-body link did not land). The hub
   * resolves `parentSessionId` uuid-then-tag and forwards the call to the
   * session's owning node; `sessionId` must be a uuid the hub already holds
   * (404 until its cache has the session).
   */
  async setSessionParent(
    sessionId: string,
    parentSessionId: string
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/parent`,
      {
        method: "PUT",
        body: JSON.stringify({ parentSessionId, parentRelationship: "spawn" }),
      }
    );
  }

  async updateSessionNeedsReviewOverride(
    sessionId: string,
    override: "read" | "unread" | null
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/needs-review-override`,
      {
        method: "PUT",
        body: JSON.stringify(override),
      }
    );
  }

  async updateSessionAutoRecoverFromApiError(
    sessionId: string,
    autoRecover: boolean | null
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/auto-recover`,
      {
        method: "PUT",
        body: JSON.stringify(autoRecover),
      }
    );
  }

  // ─── Issue #6646: the billable switch ─────────────────────────────────────
  // Each route answers a bare 404 while the server's billable sessions are off,
  // and 409 `billable_feature_closed` / `billable_feature_unsupported` naming the
  // node; the hooks in `useBillableSwitch.ts` map both.

  /** Switch one session billable or not (`PUT /api/sessions/:id/billable`). */
  async setSessionBillable(
    sessionId: string,
    billable: boolean
  ): Promise<BillableSwitchSetResult> {
    return await this.request<BillableSwitchSetResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/billable`,
      { method: "PUT", body: JSON.stringify({ billable }) },
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  /** Keep or Reverse a waiting session (`POST .../billable/confirm`). */
  async confirmSessionBillable(
    sessionId: string,
    decision: "keep" | "reverse"
  ): Promise<BillableSwitchSetResult> {
    return await this.request<BillableSwitchSetResult>(
      `/api/sessions/${encodeURIComponent(sessionId)}/billable/confirm`,
      { method: "POST", body: JSON.stringify({ decision }) },
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  /** Keep all: confirm several waiting sessions, on any node, in one request. */
  async keepAllBillable(
    ids: string[]
  ): Promise<{ ok: true; results: BillableKeepAllResult[] }> {
    return await this.request<{ ok: true; results: BillableKeepAllResult[] }>(
      "/api/sessions/bulk-billable-keep",
      { method: "POST", body: JSON.stringify({ ids }) },
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  /** Every node's billable project headers in the caller's namespace. */
  async getBillableSwitchHeaders(): Promise<BillableSwitchHeadersResponse> {
    return await this.request<BillableSwitchHeadersResponse>(
      "/api/billable-switch/headers",
      undefined,
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  // ─── Issue #6778: a session's tracking record (7.1) ───────────────────────
  // Behind the same gate as the switch: a bare 404 while it is off.

  /** The session's tracking record (`GET /api/sessions/:id/tracking`). */
  async getSessionTracking(
    sessionId: string
  ): Promise<SessionTrackingResponse> {
    return await this.request<SessionTrackingResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tracking`,
      undefined,
      0,
      undefined,
      undefined,
      TRACKING_REPORT_OPTS
    );
  }

  /** Change it (`PUT /api/sessions/:id/tracking`); 409 `stale_token` carries only the new token. */
  async setSessionTracking(
    sessionId: string,
    body: SessionTrackingPutBody
  ): Promise<SessionTrackingPutResponse> {
    return await this.request<SessionTrackingPutResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tracking`,
      { method: "PUT", body: JSON.stringify(body) },
      0,
      undefined,
      undefined,
      TRACKING_REPORT_OPTS
    );
  }

  /** Every history row of the session, every kind, with both snapshots. */
  async getSessionTrackingHistory(
    sessionId: string
  ): Promise<SessionTrackingHistory> {
    return await this.request<SessionTrackingHistory>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tracking/history`,
      undefined,
      0,
      undefined,
      undefined,
      TRACKING_REPORT_OPTS
    );
  }

  /** One session's switch history, oldest first (also after its deletion). */
  async getSessionBillableHistory(
    sessionId: string
  ): Promise<BillableSwitchHistory> {
    return await this.request<BillableSwitchHistory>(
      `/api/sessions/${encodeURIComponent(sessionId)}/billable/history`,
      undefined,
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  /**
   * #6779: the billing category list, retired ones included when asked. Read
   * through the owner on any other node. The answer is parsed with the shared
   * schema, which strips keys a newer owner adds.
   */
  async getBillingCategories(
    opts: { retired?: boolean } = {}
  ): Promise<BillingCategoryList> {
    const raw = await this.request<unknown>(
      `/api/billing-categories${opts.retired ? "?retired=1" : ""}`,
      undefined,
      0,
      undefined,
      undefined,
      BILLING_CATEGORY_REPORT_OPTS
    );
    return parseBillingCategoryAnswer(BillingCategoryListSchema, raw);
  }

  /** #6779: add a category (owner only). Answers the new list. */
  async addBillingCategory(
    body: BillingCategoryAddBody
  ): Promise<BillingCategoryList> {
    return await this.writeBillingCategories(
      "/api/billing-categories",
      "POST",
      body
    );
  }

  /** #6779: rename, re-rate, retire or restore one category (owner only). */
  async updateBillingCategory(
    id: string,
    body: BillingCategoryUpdateBody
  ): Promise<BillingCategoryList> {
    return await this.writeBillingCategories(
      `/api/billing-categories/${encodeURIComponent(id)}`,
      "PATCH",
      body
    );
  }

  /** #6779: write the order of the offered categories (owner only). */
  async reorderBillingCategories(
    body: BillingCategoryOrderBody
  ): Promise<BillingCategoryList> {
    return await this.writeBillingCategories(
      "/api/billing-categories/order",
      "PUT",
      body
    );
  }

  /** #6779: the default category and the currency for a new rate (owner only). */
  async setBillingCategorySettings(
    body: BillingCategorySettingsBody
  ): Promise<BillingCategoryList> {
    return await this.writeBillingCategories(
      "/api/billing-categories/settings",
      "PUT",
      body
    );
  }

  /** #6779: the list's history, newest first (owner only). */
  async getBillingCategoryHistory(
    opts: { limit?: number; before?: number } = {}
  ): Promise<BillingCategoryHistory> {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.before !== undefined) params.set("before", String(opts.before));
    const qs = params.toString();
    const raw = await this.request<unknown>(
      `/api/billing-categories/history${qs ? `?${qs}` : ""}`,
      undefined,
      0,
      undefined,
      undefined,
      BILLING_CATEGORY_REPORT_OPTS
    );
    return parseBillingCategoryAnswer(BillingCategoryHistorySchema, raw);
  }

  private async writeBillingCategories(
    path: string,
    method: "POST" | "PATCH" | "PUT",
    body: unknown
  ): Promise<BillingCategoryList> {
    const raw = await this.request<unknown>(
      path,
      { method, body: JSON.stringify(body) },
      0,
      undefined,
      undefined,
      BILLING_CATEGORY_REPORT_OPTS
    );
    return parseBillingCategoryAnswer(BillingCategoryListSchema, raw);
  }

  /** Switch events across sessions and nodes (`GET /api/billable-switch/events`). */
  async listBillableSwitchEvents(
    opts: { after?: string; kinds?: string[] } = {}
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts.after) params.set("after", opts.after);
    if (opts.kinds?.length) params.set("kinds", opts.kinds.join(","));
    const qs = params.toString();
    return await this.request<unknown>(
      `/api/billable-switch/events${qs ? `?${qs}` : ""}`,
      undefined,
      0,
      undefined,
      undefined,
      BILLABLE_REPORT_OPTS
    );
  }

  async updateSessionUiCollapseState(
    sessionId: string,
    uiCollapseState: {
      promptCollapsed?: boolean;
      notesCollapsed?: boolean;
      tokenUsageCollapsed?: boolean;
      detailsCollapsed?: boolean;
      backgroundAgentsCollapsed?: boolean;
    } | null
  ): Promise<void> {
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/ui-collapse-state`,
      {
        method: "PUT",
        body: JSON.stringify(uiCollapseState),
      }
    );
  }

  async deleteSession(
    sessionId: string,
    protectedConfirm?: string
  ): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      ...protectedConfirmInit(protectedConfirm),
    });
  }

  /**
   * Delete up to 100 sessions. #3815: `deleted` / `skipped` are COUNTS (the
   * server never sent arrays — the former `string[]` type was wrong); the
   * per-session outcome is `results`.
   */
  async bulkDeleteSessions(ids: string[]): Promise<BulkDeleteSessionsResponse> {
    return await this.request<BulkDeleteSessionsResponse>(
      "/api/sessions/bulk-delete",
      {
        method: "POST",
        body: JSON.stringify({ ids }),
      },
      0,
      undefined,
      ApiClient.BULK_TIMEOUT_MS
    );
  }

  /** #3815: Stop turn on up to 100 sessions — one result per session. */
  async bulkAbortSessions(ids: string[]): Promise<BulkSessionActionResponse> {
    return await this.request<BulkSessionActionResponse>(
      "/api/sessions/bulk-abort",
      {
        method: "POST",
        body: JSON.stringify({ ids }),
      },
      0,
      undefined,
      ApiClient.BULK_TIMEOUT_MS
    );
  }

  /** #3815: Disconnect up to 100 sessions — one result per session. */
  async bulkArchiveSessions(ids: string[]): Promise<BulkSessionActionResponse> {
    return await this.request<BulkSessionActionResponse>(
      "/api/sessions/bulk-archive",
      {
        method: "POST",
        body: JSON.stringify({ ids }),
      },
      0,
      undefined,
      ApiClient.BULK_TIMEOUT_MS
    );
  }

  async getGitHubIssue(
    owner: string,
    repo: string,
    number: number
  ): Promise<{
    success: boolean;
    issue?: {
      number: number;
      title: string;
      state: "open" | "closed";
      labels: Array<{ name: string; color: string }>;
      body: string;
    };
    error?: string;
  }> {
    return await this.request(
      `/api/github/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`
    );
  }

  /**
   * List open GitHub issues for the repo detected from a directory's git remote.
   */
  async listRepoIssues(
    directory: string,
    nodeId?: string | null
  ): Promise<{
    success: boolean;
    repo: string | null;
    issues: Array<{
      number: number;
      title: string;
      labels: string[];
      state: "open" | "closed";
    }>;
    /** Issue #2270 (F25): true git-ness of `directory` (tri-state; undefined = unknown). */
    directoryIsGitRepo?: boolean;
    error?: string;
  }> {
    let url = `/api/github/repo-issues?dir=${encodeURIComponent(directory)}`;
    if (nodeId) {
      url += `&nodeId=${encodeURIComponent(nodeId)}`;
    }
    return await this.request(url);
  }

  /**
   * Issue #6171: the MCP servers known for a project on the local node, or on
   * `nodeId` (proxied to the peer), with each server's project state and cost
   * and the project's default set. `success:false` = unavailable (an older peer,
   * a lookup failure); the form then hides the picker.
   */
  async getMcpCatalog(
    directory: string,
    nodeId?: string | null
  ): Promise<McpCatalogRouteResponse> {
    const params = new URLSearchParams();
    if (directory) params.set("directory", directory);
    if (nodeId) params.set("nodeId", nodeId);
    const query = params.toString();
    return await this.request(
      `/api/mcp-catalog${query ? `?${query}` : ""}`,
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  /** Issue #6171: store (or, with `null`, clear) a project's default MCP set. */
  async setMcpProjectDefault(
    directory: string,
    set: McpSet | null,
    nodeId?: string | null
  ): Promise<void> {
    await this.request(
      "/api/mcp-project-default",
      {
        method: "PUT",
        body: JSON.stringify({
          directory,
          set,
          ...(nodeId ? { nodeId } : {}),
        }),
      },
      0,
      undefined,
      undefined,
      // Only the full token's own namespace saves one (#7611): a DESIGNED answer.
      { expectedStatuses: [403] }
    );
  }

  /**
   * hapimatic-private#4481: the Create-page Branch control listing for a
   * directory on the local server's node, or on `nodeId` (proxied to the peer).
   * `success:false` = lookup unavailable (the page falls back to today's UI).
   */
  async listGitBranches(
    directory: string,
    nodeId?: string | null
  ): Promise<
    | { success: true; listing: GitBranchListing }
    | { success: false; error: string }
  > {
    let url = `/api/git/branches?dir=${encodeURIComponent(directory)}`;
    if (nodeId) url += `&nodeId=${encodeURIComponent(nodeId)}`;
    return await this.request(url);
  }

  /**
   * List open GitHub issues by owner/repo name (no directory resolution needed).
   */
  async listRepoIssuesByName(repoName: string): Promise<{
    success: boolean;
    repo: string | null;
    issues: Array<{
      number: number;
      title: string;
      labels: string[];
      state: "open" | "closed";
    }>;
    error?: string;
  }> {
    return await this.request(
      `/api/github/repo-issues?repo=${encodeURIComponent(repoName)}`
    );
  }

  /**
   * Issue #1953 (A6): list the host `gh` CLI identity(ies) for the
   * GitHub-account selector. Federation-aware via optional nodeId. The response
   * NEVER carries a gh token.
   */
  async getGitHubAccounts(nodeId?: string | null): Promise<{
    success: boolean;
    /**
     * #4793: a broker-served account also carries the linking user's email, whether it is their
     * default, and its connection status; a `gh` / REST account has only login and name.
     * #6085: `statusUnchecked: true` when GitHub did not confirm that status in time.
     */
    accounts: Array<{
      login: string;
      name: string | null;
      email?: string;
      isDefault?: boolean;
      status?: GitHubConnectionStatus;
      statusUnchecked?: boolean;
      /** #5973: the installation account logins hapimatic.com last read; absent when unknown. */
      installedOn?: string[];
    }>;
    error?: string;
    /** #2327: machine-readable failure cause when `success` is false. */
    reason?: string;
    /** #2327 / #4793: which transport served a successful result ("gh" | "rest" | "broker"). */
    source?: string;
  }> {
    let url = `/api/github/accounts`;
    if (nodeId) {
      url += `?nodeId=${encodeURIComponent(nodeId)}`;
    }
    return await this.request(url);
  }

  /**
   * Issue #1953 (A6): list repositories accessible to a host `gh` account.
   * Federation-aware via optional nodeId. Graceful empty result on failure.
   */
  async getGitHubRepos(
    account: string,
    nodeId?: string | null
  ): Promise<{
    success: boolean;
    account: string | null;
    /** The shared repository type (#6326); fields a host does not report are absent. */
    repos: GitHubRepo[];
    error?: string;
    /** #2327: machine-readable failure cause when `success` is false. */
    reason?: string;
    /** #2327: which transport served a successful result ("gh" | "rest"). */
    source?: string;
    /** #6326: the list stopped at the server's cap with more repositories available. */
    truncated?: boolean;
  }> {
    let url = `/api/github/repos?account=${encodeURIComponent(account)}`;
    if (nodeId) {
      url += `&nodeId=${encodeURIComponent(nodeId)}`;
    }
    return await this.request(url);
  }

  /**
   * Get system health metrics from the host machine
   */
  async getSystemHealth(): Promise<{
    // null = no 1-60 s CPU sample window yet (#6156); swap/disk null = the
    // collector failed (#1519). All three mirror server/src/metrics/systemHealth.ts.
    cpu: { usagePercent: number | null; temperatureF: number | null };
    memory: { total: number; used: number; usagePercent: number };
    swap: { total: number; used: number; usagePercent: number | null };
    disk: {
      total: number;
      used: number;
      usagePercent: number | null;
      mountPoint: string;
    };
    hostname: string;
    timestamp: number;
    uptime: number;
  }> {
    return await this.request("/api/system-health");
  }

  /**
   * Get the federation-wide aggregate health (worst-case severity across all
   * nodes/dimensions). Issue #1445; consumed by useSystemHealthDisplayTarget
   * (#1040) and the Federation Health Dashboard (#1037). A server built before
   * #6217 runs no HealthAggregator on a standalone or spoke deployment, so this
   * endpoint returns 503 there — callers MUST tolerate the rejection (the icon
   * falls back to local health).
   *
   * Issue #2362: that 503 is also suppressed at the error-report boundary (see
   * FEDERATION_HEALTH_REPORT_OPTS) — it is a designed response, not a fault.
   */
  async getFederationHealthAggregate(): Promise<FederationHealthAggregate> {
    return await this.request(
      "/api/federation/health/aggregate",
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      FEDERATION_HEALTH_REPORT_OPTS
    );
  }

  /**
   * Get a single federation node's health detail (metrics + time-series).
   * Issue #1445.
   *
   * Issue #2362: a 503 here (a server built before #6217 with no health
   * aggregator) is suppressed at the error-report boundary. A 404 (unknown
   * node) is NOT — that is a genuine caller error.
   */
  async getFederationNodeHealth(
    nodeId: string
  ): Promise<FederationNodeHealthDetail> {
    return await this.request(
      "/api/federation/health/" + encodeURIComponent(nodeId),
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      FEDERATION_HEALTH_REPORT_OPTS
    );
  }

  /**
   * Batch per-node health for the Federation Health Dashboard's Tier-2 cards
   * (issue #1632; consumed by #1037). One request → one entry per node, offline
   * nodes preserved (NO aggregation collapse). Returns 503 from a server built
   * before #6217 on a standalone or spoke deployment (no HealthAggregator) —
   * callers MUST tolerate the rejection.
   *
   * Issue #2362: that 503 is also suppressed at the error-report boundary (see
   * FEDERATION_HEALTH_REPORT_OPTS) — it is a designed response, not a fault.
   */
  async getFederationHealthNodes(): Promise<FederationHealthNodesResponse> {
    return await this.request(
      "/api/federation/health/nodes",
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      FEDERATION_HEALTH_REPORT_OPTS
    );
  }

  /**
   * Get the federation alerts feed (issue #1445; consumed by #1037's Tier-1
   * incidents feed). Newest-first; cursor-based pagination via the returned
   * `nextCursor`. Returns 503 from a server built before #6217 on a standalone
   * or spoke deployment — callers MUST tolerate the rejection.
   *
   * Issue #2362: that 503 is also suppressed at the error-report boundary (see
   * FEDERATION_HEALTH_REPORT_OPTS) — it is a designed response, not a fault.
   */
  async getFederationAlerts(opts?: {
    cursor?: string;
    limit?: number;
    nodeId?: string;
  }): Promise<FederationAlertsResponse> {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set("cursor", opts.cursor);
    if (opts?.limit !== undefined) params.set("limit", `${opts.limit}`);
    if (opts?.nodeId) params.set("nodeId", opts.nodeId);
    const qs = params.toString();
    return await this.request(
      `/api/federation/alerts${qs ? `?${qs}` : ""}`,
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      FEDERATION_HEALTH_REPORT_OPTS
    );
  }

  // ---------------------------------------------------------------------------
  // Voice input (issue #4707) — `builtin.voice-input` server extension.
  // A 404 from /voice/status means the extension is disabled (mic hidden), so it
  // is an expected status, not a fault to report.
  // ---------------------------------------------------------------------------

  async getVoiceStatus(): Promise<VoiceStatusResponse> {
    return await this.request<VoiceStatusResponse>(
      "/api/voice/status",
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404] }
    );
  }

  async warmVoice(): Promise<void> {
    await this.request<{ ok: true }>(
      "/api/voice/warm",
      { method: "POST", body: "{}" },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404] }
    );
  }

  /** Transcribe a 16 kHz mono PCM16 WAV. Long recordings can take ~40 s on a Pi 5. */
  async transcribeVoice(wav: Blob): Promise<VoiceTranscribeResponse> {
    return await this.request<VoiceTranscribeResponse>(
      "/api/voice/transcribe",
      {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: wav,
      },
      0,
      undefined,
      180_000,
      { expectedStatuses: [400, 413, 429, 503] }
    );
  }

  async installVoiceEngine(model?: VoiceModelId): Promise<void> {
    await this.request<{ ok: true }>(
      "/api/voice/engine/install",
      { method: "POST", body: JSON.stringify(model ? { model } : {}) },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  async removeVoiceEngine(): Promise<void> {
    await this.request<{ ok: true }>(
      "/api/voice/engine",
      { method: "DELETE" },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  async updateVoiceSettings(
    update: VoiceSettingsUpdate
  ): Promise<VoiceStatusResponse> {
    return await this.request<VoiceStatusResponse>(
      "/api/voice/settings",
      { method: "PUT", body: JSON.stringify(update) },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  /**
   * Upload a file to the session's UserFileUploads directory
   */
  async uploadFile(
    sessionId: string,
    file: File
  ): Promise<{
    success: boolean;
    file?: {
      name: string;
      storedName: string;
      path: string;
      size: number;
      type: string;
    };
    error?: string;
  }> {
    const formData = new FormData();
    formData.append("file", file);

    const liveToken = this.getToken ? this.getToken() : null;
    const authToken = liveToken ?? this.token;

    const res = await fetch(
      this.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/upload`),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          // Note: Don't set Content-Type for FormData - browser sets it with boundary
        },
        body: formData,
      }
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      try {
        const parsed = JSON.parse(body);
        return {
          success: false,
          error: parsed.error || `Upload failed: HTTP ${res.status}`,
        };
      } catch {
        // Provide user-friendly messages for common HTTP status codes
        if (res.status === 413) {
          return {
            success: false,
            error: "File too large for server. Try a smaller file.",
          };
        }
        if (res.status === 401 || res.status === 403) {
          return { success: false, error: "Not authorized to upload files" };
        }
        if (res.status === 404) {
          return { success: false, error: "Session not found" };
        }
        return { success: false, error: `Upload failed: HTTP ${res.status}` };
      }
    }

    // #5408: an OK response whose body is empty, null, not an object or not
    // JSON is a failed upload — never `null`, which callers would dereference.
    const parsed: unknown = await res.json().catch(() => null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        success: false,
        error: "Upload failed: empty response from server",
      };
    }
    return parsed as Awaited<ReturnType<ApiClient["uploadFile"]>>;
  }

  /**
   * Build a URL for serving an uploaded file, with JWT token as query param.
   * Used for <img src> tags which can't set Authorization headers.
   */
  getUploadFileUrl(sessionId: string, filename: string): string {
    const liveToken = this.getToken ? this.getToken() : null;
    const authToken = liveToken ?? this.token;
    const path = `/api/sessions/${encodeURIComponent(sessionId)}/upload/${encodeURIComponent(filename)}`;
    const url = this.buildUrl(path);
    return `${url}?token=${encodeURIComponent(authToken)}`;
  }

  // ==================== Time Log API ====================

  /**
   * Get time log entries with optional filters
   */
  async getTimeLogs(filters?: TimeLogFilters): Promise<TimeLogListResponse> {
    const params = new URLSearchParams();
    if (filters?.startDate) {
      params.set("startDate", filters.startDate);
    }
    if (filters?.endDate) {
      params.set("endDate", filters.endDate);
    }
    if (filters?.sessionId) {
      params.set("sessionId", filters.sessionId);
    }
    if (filters?.projectDirectory) {
      params.set("projectDirectory", filters.projectDirectory);
    }
    if (filters?.limit !== undefined) {
      params.set("limit", `${filters.limit}`);
    }

    const qs = params.toString();
    return await this.request<TimeLogListResponse>(
      `/api/timelogs${qs ? `?${qs}` : ""}`
    );
  }

  /**
   * Get daily summary for a specific date
   * @param date - ISO date (YYYY-MM-DD), defaults to today in Eastern Time
   */
  async getTimeLogDailySummary(date?: string): Promise<TimeLogDailySummary> {
    const params = new URLSearchParams();
    if (date) {
      params.set("date", date);
    }
    const qs = params.toString();
    return await this.request<TimeLogDailySummary>(
      `/api/timelogs/summary/daily${qs ? `?${qs}` : ""}`
    );
  }

  /**
   * Get weekly summary starting from a specific date
   * @param startDate - Start of week in ISO format (YYYY-MM-DD)
   */
  async getTimeLogWeeklySummary(
    startDate: string
  ): Promise<TimeLogWeeklySummary> {
    const params = new URLSearchParams();
    params.set("startDate", startDate);
    return await this.request<TimeLogWeeklySummary>(
      `/api/timelogs/summary/weekly?${params.toString()}`
    );
  }

  /**
   * Get list of distinct project directories in time logs
   */
  async getTimeLogProjects(): Promise<TimeLogProjectsResponse> {
    return await this.request<TimeLogProjectsResponse>(
      "/api/timelogs/projects"
    );
  }

  /**
   * Get project-grouped summary for a date range
   */
  async getTimeLogProjectGrouped(
    startDate: string,
    endDate: string
  ): Promise<TimeLogProjectGroupedSummary> {
    const params = new URLSearchParams();
    params.set("startDate", startDate);
    params.set("endDate", endDate);
    return await this.request<TimeLogProjectGroupedSummary>(
      `/api/timelogs/summary/project-grouped?${params.toString()}`
    );
  }

  // ── Issue #1670 (Sub H1, PR-2): six-control ledger + derived read + gate ──

  /** Append one of the six clock controls to the manual ledger (R3/R4). */
  async postTimelogAdjustment(
    req: TimelogAdjustmentRequest
  ): Promise<TimelogAdjustmentResponse> {
    return await this.request<TimelogAdjustmentResponse>(
      "/api/timelogs/adjustments",
      { method: "POST", body: JSON.stringify(req) }
    );
  }

  /** Read the namespace's adjustment ledger back (Undo target selection). */
  async getTimelogAdjustments(
    startMs?: number,
    endMs?: number
  ): Promise<TimelogAdjustmentsResponse> {
    const params = new URLSearchParams();
    if (startMs !== undefined) params.set("startMs", `${startMs}`);
    if (endMs !== undefined) params.set("endMs", `${endMs}`);
    const qs = params.toString();
    return await this.request<TimelogAdjustmentsResponse>(
      `/api/timelogs/adjustments${qs ? `?${qs}` : ""}`
    );
  }

  /** TS-derived daily buckets for a date range (the gated read path). */
  async getDerivedTimeLog(
    startDate?: string,
    endDate?: string
  ): Promise<DerivedTimeLogResponse> {
    const params = new URLSearchParams();
    if (startDate) params.set("startDate", startDate);
    if (endDate) params.set("endDate", endDate);
    const qs = params.toString();
    return await this.request<DerivedTimeLogResponse>(
      `/api/timelogs/derived${qs ? `?${qs}` : ""}`
    );
  }

  // ==================== Schedules API ====================

  async getSchedules(): Promise<SchedulesResponse> {
    return await this.request<SchedulesResponse>("/api/schedules");
  }

  async getSchedule(id: string): Promise<ScheduleResponse> {
    return await this.request<ScheduleResponse>(
      `/api/schedules/${encodeURIComponent(id)}`
    );
  }

  async createSchedule(
    input: CreateScheduledTaskRequest
  ): Promise<ScheduleResponse> {
    return await this.request<ScheduleResponse>("/api/schedules", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async updateSchedule(
    id: string,
    input: UpdateScheduledTaskRequest
  ): Promise<ScheduleResponse> {
    return await this.request<ScheduleResponse>(
      `/api/schedules/${encodeURIComponent(id)}`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      }
    );
  }

  /**
   * #3172: `children` decides what happens to the sessions the schedule spawned
   * — "orphan" (server default) keeps them as top-level sessions, "cascade"
   * archives and deletes them.
   */
  async deleteSchedule(
    id: string,
    children?: ScheduleChildDisposition
  ): Promise<void> {
    const query = children ? `?children=${children}` : "";
    await this.request(`/api/schedules/${encodeURIComponent(id)}${query}`, {
      method: "DELETE",
    });
  }

  async toggleSchedule(id: string): Promise<ScheduleResponse> {
    return await this.request<ScheduleResponse>(
      `/api/schedules/${encodeURIComponent(id)}/toggle`,
      { method: "POST" }
    );
  }

  async runScheduleNow(
    id: string
  ): Promise<ExecutionResponse & { error?: string }> {
    return await this.request(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    });
  }

  async getScheduleHistory(
    id: string,
    limit?: number,
    offset?: number
  ): Promise<ExecutionHistoryResponse> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set("limit", `${limit}`);
    if (offset !== undefined) params.set("offset", `${offset}`);
    const qs = params.toString();
    return await this.request<ExecutionHistoryResponse>(
      `/api/schedules/${encodeURIComponent(id)}/history${qs ? `?${qs}` : ""}`
    );
  }

  // ==================== Harness self-update API ====================
  // Epic #1769 Sub-Issue D (#1773) — the admin harness-update panel. All four
  // routes are JWT-gated under /api/harness (server: harness.ts /
  // harnessChangelog.ts / harnessAnalysis.ts). request<T>() throws ApiError on
  // non-2xx; the query hooks catch ApiError.status 404/503 and resolve an
  // "unavailable" sentinel so a boot-window miss never spams the Error Log (R8).

  /** GET /api/harness/status (#1770) — this node's harness detection state:
   *  the redacted descriptor + persisted state for every registry entry. */
  async getHarnessStatus(): Promise<HarnessStatusResponse> {
    return await this.request<HarnessStatusResponse>("/api/harness/status");
  }

  /** GET /api/harness/:harnessId/changelog (#1771) — the parsed verbatim
   *  changelog span for the installed→latest range. No range param: the server
   *  computes the span from #1770's detection state. */
  async getHarnessChangelog(harnessId: string): Promise<ChangelogSpan> {
    return await this.request<ChangelogSpan>(
      `/api/harness/${encodeURIComponent(harnessId)}/changelog`
    );
  }

  /** GET /api/harness/:harnessId/analysis?range=<from>..<to> (#1772) — the
   *  discriminated analysis-status envelope. `range` is `"<from>..<to>"`. */
  async getHarnessAnalysis(
    harnessId: string,
    range: string
  ): Promise<HarnessAnalysisResponse> {
    return await this.request<HarnessAnalysisResponse>(
      `/api/harness/${encodeURIComponent(harnessId)}/analysis?range=${encodeURIComponent(range)}`
    );
  }

  /** POST /api/harness/:harnessId/analyze (#1772) — trigger the impact analysis
   *  for this harness's PENDING update (the server builds the installed→latest
   *  span from detection state, so no range is sent). A duplicate in-flight
   *  trigger returns the existing session_id under status "analyzing". */
  async triggerHarnessAnalysis(
    harnessId: string
  ): Promise<TriggerAnalysisResponse> {
    return await this.request<TriggerAnalysisResponse>(
      `/api/harness/${encodeURIComponent(harnessId)}/analyze`,
      { method: "POST" }
    );
  }

  /** POST /api/harness/:harnessId/update (#1774) — apply the pending update to
   *  `version` (which MUST equal the detected latest; the server rejects a
   *  mismatch with 409 version_mismatch). PRIVILEGED: the command is resolved
   *  server-side from the code-defined registry and NEVER returned (R11). On
   *  non-2xx, request() throws ApiError carrying the server's { code } (e.g.
   *  update_in_flight / version_mismatch / exec_failed / not_supported_remote). */
  async updateHarness(
    harnessId: string,
    version: string
  ): Promise<HarnessApplyResponse> {
    return await this.request<HarnessApplyResponse>(
      `/api/harness/${encodeURIComponent(harnessId)}/update`,
      { method: "POST", body: JSON.stringify({ version }) },
      0,
      undefined,
      HARNESS_APPLY_TIMEOUT_MS
    );
  }

  /** POST /api/harness/:harnessId/rollback (#1774) — go back to the version the
   *  server's audit rows name. `version` is what the pressed button said: the
   *  server only compares it, and answers 409 way_back_changed when its rows
   *  name another one (#6553). 409 no_prior_version when they name none. */
  async rollbackHarness(
    harnessId: string,
    version: string
  ): Promise<HarnessApplyResponse> {
    return await this.request<HarnessApplyResponse>(
      `/api/harness/${encodeURIComponent(harnessId)}/rollback`,
      { method: "POST", body: JSON.stringify({ version }) },
      0,
      undefined,
      HARNESS_APPLY_TIMEOUT_MS
    );
  }

  // ==================== System Jobs API ====================
  // Bound to the #1537 node-scoped surface (epic #1534 ruling D1). The flat
  // /api/system-jobs/* client routes from #1536 are SUPERSEDED. request<T>()
  // throws ApiError on non-2xx (the mutate routes return a mapped non-2xx +
  // {ok:false,error,code} on failure); callers surface err.message.

  /**
   * Capability catalog (#3752, R5). NO `?sessionId=` — the server's scope filter is
   * unconditional + session-independent (#3749), so a Settings page (which has no
   * session) still gets a hard-filtered, `user`-scoped catalog. READ-ONLY.
   */
  async getCapabilityCatalog(): Promise<CapabilityCatalogResponse> {
    return await this.request<CapabilityCatalogResponse>(
      "/api/capabilities/catalog"
    );
  }

  /**
   * Capability audit (#3752, R5). `?format=full` — the drift ARRAYS
   * (forward/reverse/schemaErrors) live in the full shape; `summary` carries only
   * counts. READ-ONLY.
   */
  async getCapabilityAudit(): Promise<CapabilityAuditResponse> {
    return await this.request<CapabilityAuditResponse>(
      "/api/capabilities/audit?format=full"
    );
  }

  async getSystemJobsAll(): Promise<SystemJobsAllResponse> {
    return await this.request<SystemJobsAllResponse>("/api/system-jobs/all");
  }

  /**
   * A change on the System Jobs page. The machine's jobs are the hub owner's and
   * a loop is also its session's person's, so a 403 is a designed answer (#7690).
   */
  private async changeSystemJob<T>(
    path: string,
    init: RequestInit
  ): Promise<T> {
    return await this.request<T>(path, init, 0, undefined, undefined, {
      expectedStatuses: [403],
    });
  }

  async enableSystemJob(
    nodeId: string,
    name: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}/enable`,
      { method: "POST" }
    );
  }

  async disableSystemJob(
    nodeId: string,
    name: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}/disable`,
      { method: "POST" }
    );
  }

  async deleteSystemJob(
    nodeId: string,
    name: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}`,
      { method: "DELETE" }
    );
  }

  async rescheduleSystemJob(
    nodeId: string,
    name: string,
    schedule: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}/reschedule`,
      { method: "POST", body: JSON.stringify({ schedule }) }
    );
  }

  async renameSystemJob(
    nodeId: string,
    name: string,
    newName: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}/rename`,
      { method: "POST", body: JSON.stringify({ newName }) }
    );
  }

  async editSystemJobDescription(
    nodeId: string,
    name: string,
    description: string
  ): Promise<SystemJobMutateResult> {
    return await this.changeSystemJob<SystemJobMutateResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/${encodeURIComponent(name)}/description`,
      { method: "POST", body: JSON.stringify({ description }) }
    );
  }

  // ── loop-cron (issue #2453) ──────────────────────────────────────────
  // Node-scoped per the #1537 convention. Loop-cron routes are keyed on the
  // arm-time `<id>` (not a systemd unit name); `run` returns a tick verdict.
  // Mutations return 200 { ok, action, result } on success; request<T>() throws
  // on the mapped non-2xx failure, which the useLoopCronActions hook surfaces.

  /** The header badge's own-instance summary for a node. Pass LOCAL_NODE_ID for this node. */
  async getSessionLoopSummaries(
    nodeId: string
  ): Promise<SessionLoopSummaryResponse> {
    return await this.request<SessionLoopSummaryResponse>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/session-loop-summary`
    );
  }

  /** The cross-node aggregate session-loop summary (own-instance loops only). */
  async getSessionLoopSummariesAll(): Promise<SessionLoopSummaryAllResponse> {
    return await this.request<SessionLoopSummaryAllResponse>(
      "/api/system-jobs/session-loop-summary/all"
    );
  }

  async loopCronPause(
    nodeId: string,
    id: string
  ): Promise<LoopCronMutationResult> {
    return await this.changeSystemJob<LoopCronMutationResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}/pause`,
      { method: "POST" }
    );
  }

  async loopCronResume(
    nodeId: string,
    id: string
  ): Promise<LoopCronMutationResult> {
    return await this.changeSystemJob<LoopCronMutationResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}/resume`,
      { method: "POST" }
    );
  }

  /** Delete = purge (D1): removes the crontab line AND the state dir. */
  async loopCronDelete(
    nodeId: string,
    id: string
  ): Promise<LoopCronMutationResult> {
    return await this.changeSystemJob<LoopCronMutationResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    );
  }

  /** Run a real tick now; returns the verdict (R4). */
  async loopCronRunNow(nodeId: string, id: string): Promise<LoopCronRunResult> {
    return await this.changeSystemJob<LoopCronRunResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}/run`,
      { method: "POST" }
    );
  }

  async loopCronReschedule(
    nodeId: string,
    id: string,
    interval: string
  ): Promise<LoopCronRescheduleResult> {
    return await this.changeSystemJob<LoopCronRescheduleResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}/reschedule`,
      { method: "POST", body: JSON.stringify({ interval }) }
    );
  }

  /** Edit a loop-cron's action/prompt text (#3293). */
  async loopCronUpdateAction(
    nodeId: string,
    id: string,
    actionText: string
  ): Promise<LoopCronUpdateActionResult> {
    return await this.changeSystemJob<LoopCronUpdateActionResult>(
      `/api/nodes/${encodeURIComponent(nodeId)}/system-jobs/loop-cron/${encodeURIComponent(id)}/action`,
      { method: "POST", body: JSON.stringify({ actionText }) }
    );
  }

  // ==================== Heartbeat API ====================

  async getHeartbeatConfig(): Promise<HeartbeatConfigResponse> {
    return await this.request<HeartbeatConfigResponse>("/api/heartbeat/config");
  }

  async updateHeartbeatConfig(
    updates: Partial<HeartbeatConfig>
  ): Promise<HeartbeatConfigResponse> {
    return await this.request<HeartbeatConfigResponse>(
      "/api/heartbeat/config",
      {
        method: "PUT",
        body: JSON.stringify(updates),
      },
      0,
      undefined,
      undefined,
      HEARTBEAT_REPORT_OPTS
    );
  }

  async deleteHeartbeatConfig(): Promise<{ success: boolean }> {
    return await this.request<{ success: boolean }>(
      "/api/heartbeat/config",
      { method: "DELETE" },
      0,
      undefined,
      undefined,
      HEARTBEAT_REPORT_OPTS
    );
  }

  async getHeartbeatStatus(): Promise<HeartbeatStatus> {
    return await this.request<HeartbeatStatus>("/api/heartbeat/status");
  }

  async getHeartbeatHistory(): Promise<HeartbeatHistoryResponse> {
    return await this.request<HeartbeatHistoryResponse>(
      "/api/heartbeat/history"
    );
  }

  async getHeartbeatInstructions(): Promise<HeartbeatInstructionsResponse> {
    return await this.request<HeartbeatInstructionsResponse>(
      "/api/heartbeat/instructions",
      undefined,
      0,
      undefined,
      undefined,
      HEARTBEAT_REPORT_OPTS
    );
  }

  async triggerHeartbeat(): Promise<HeartbeatRunResult> {
    return await this.request<HeartbeatRunResult>(
      "/api/heartbeat/trigger",
      { method: "POST" },
      0,
      undefined,
      undefined,
      HEARTBEAT_REPORT_OPTS
    );
  }

  async updateHeartbeatInstructions(
    content: string
  ): Promise<{ success: boolean }> {
    return await this.request<{ success: boolean }>(
      "/api/heartbeat/instructions",
      {
        method: "PUT",
        body: JSON.stringify({ content }),
      },
      0,
      undefined,
      undefined,
      HEARTBEAT_REPORT_OPTS
    );
  }

  // ==================== Harness self-update (#1775, epic #1769) ====================

  /** Read the current poll cadence (R5). */
  async getHarnessPollConfig(): Promise<HarnessPollConfigResponse> {
    return await this.request<HarnessPollConfigResponse>(
      "/api/harness/poll-config"
    );
  }

  /** Persist a new poll cadence (R3). The server clamps to the 1h minimum and
   *  applies the change on the next poll cycle (no restart). */
  async setHarnessPollConfig(
    pollIntervalMs: number
  ): Promise<HarnessPollConfigResponse> {
    return await this.request<HarnessPollConfigResponse>(
      "/api/harness/poll-config",
      {
        method: "PUT",
        body: JSON.stringify({ pollIntervalMs }),
      }
    );
  }

  /** Trigger an immediate harness detection ("Check now", R4) — reuses #1770's
   *  endpoint (KD-4) and returns the refreshed status plus the `coalesced` flag
   *  (true when the check joined an in-flight detection rather than running a
   *  fresh one). */
  async triggerHarnessCheck(): Promise<HarnessCheckResponse> {
    return await this.request<HarnessCheckResponse>("/api/harness/check", {
      method: "POST",
    });
  }

  // ==================== Federation API ====================

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async getFederationNodes(): Promise<FederationNodesResponse> {
    return await this.request<FederationNodesResponse>("/api/federation/nodes");
  }

  // TODO(#978): Migrate to /api/sessions/federation/nodes when route consolidation is complete
  async getFederationAllSessions(): Promise<FederationAllSessionsResponse> {
    return await this.request<FederationAllSessionsResponse>(
      "/api/federation/all-sessions"
    );
  }

  /**
   * File Conflict Monitor (#1971): live file-claims for one repo, JWT-gated.
   * Pass ONLY `repo` — the route silently ignores `sessionId` when `repo` is
   * truthy (fileClaims.ts), and per-repo fan-out is the intended query shape.
   */
  async getFileClaims(repo: string): Promise<FileClaimListResponse> {
    const params = new URLSearchParams({ repo });
    return await this.request<FileClaimListResponse>(
      `/api/file-claims?${params.toString()}`
    );
  }

  /**
   * File Conflict Monitor follow-up (#2815): historical overlapping-window
   * conflict pairs, JWT-gated. The server REJECTS out-of-range values with
   * 400 (`days` 1-90, `limit` 1-500 — validation, not clamping); omit params
   * for the defaults (7 days / 100 pairs). Local-node history only —
   * replicas carry live claims, not released history.
   */
  async getFileClaimHistory(opts?: {
    days?: number;
    limit?: number;
    repo?: string;
  }): Promise<FileClaimHistoryResponse> {
    const params = new URLSearchParams();
    if (opts?.days !== undefined) params.set("days", String(opts.days));
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.repo) params.set("repo", opts.repo);
    const qs = params.toString();
    return await this.request<FileClaimHistoryResponse>(
      `/api/file-claims/history${qs ? `?${qs}` : ""}`
    );
  }

  // ==================== Error Logs API ====================
  // The error log is for the full token's own namespace (#7611): a 403 is a DESIGNED
  // answer, so none of its three calls reports it (#2362).

  async getErrorLogs(
    filters?: ErrorLogFiltersParam
  ): Promise<ErrorLogListResponse> {
    const params = new URLSearchParams();
    if (filters?.severity) params.set("severity", filters.severity);
    if (filters?.category) params.set("category", filters.category);
    if (filters?.source) params.set("source", filters.source);
    if (filters?.sessionId) params.set("sessionId", filters.sessionId);
    if (filters?.startTime !== undefined)
      params.set("startTime", `${filters.startTime}`);
    if (filters?.endTime !== undefined)
      params.set("endTime", `${filters.endTime}`);
    if (filters?.limit !== undefined) params.set("limit", `${filters.limit}`);
    if (filters?.offset !== undefined)
      params.set("offset", `${filters.offset}`);
    const qs = params.toString();
    return await this.request<ErrorLogListResponse>(
      `/api/error-logs${qs ? `?${qs}` : ""}`,
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  async getErrorLogStats(): Promise<ErrorLogStatsResponse> {
    return await this.request<ErrorLogStatsResponse>(
      "/api/error-logs/stats",
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  /**
   * Operator-instance gate for the feedback inbox (issue #2910, epic #2909 Sub
   * A). `GET /api/feedback/preflight` answers `{ enabled: true }` on an operator
   * instance and 404 everywhere else. The 404 is a designed steady state, so it
   * is declared in `expectedStatuses`: it still rejects with an `ApiError` (which
   * `useFeedbackPreflight` turns into a cached `{ enabled: false }`, #5571) but is
   * never filed as a client error report — once #2913 mounts this on every page,
   * an unreported 404 matters.
   */
  async getFeedbackPreflight(): Promise<{ enabled: boolean }> {
    return await this.request<{ enabled: boolean }>(
      "/api/feedback/preflight",
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: [404] }
    );
  }

  /**
   * Admin Feedback viewer list (issue #2666, epic #2663 Sub C). `GET
   * /api/feedback` mounts behind the JWT gate, so this MUST go through the authed
   * `request` (JWT-bearing) — a raw `fetch` would 401 permanently (the same
   * mount-position caveat as `getAbout`/`getErrorLogs`). Returns persisted
   * feedback rows newest-first plus the pagination `total`.
   */
  async getFeedbackList(opts?: {
    limit?: number;
    offset?: number;
  }): Promise<FeedbackListResponse> {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set("limit", `${opts.limit}`);
    if (opts?.offset !== undefined) params.set("offset", `${opts.offset}`);
    const qs = params.toString();
    return await this.request<FeedbackListResponse>(
      `/api/feedback${qs ? `?${qs}` : ""}`
    );
  }

  /**
   * The operators' shared feedback inbox (issue #2912). This instance proxies
   * to the gateway's central store; the browser never calls the gateway. 404
   * (the flag is set but this node holds no gateway credential) and 502–504
   * (gateway unreachable) are designed degraded states the page renders, so
   * they are declared and never filed as client error reports. Every response
   * is runtime-parsed: a drifted payload errors the query instead of rendering.
   */
  async getFeedbackInbox(
    filters: Partial<FeedbackInboxFilters>
  ): Promise<FeedbackInboxList> {
    const qs = feedbackInboxFiltersToQuery(filters).toString();
    const raw = await this.request<unknown>(
      `/api/feedback/inbox${qs ? `?${qs}` : ""}`,
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: FEEDBACK_INBOX_READ_EXPECTED }
    );
    return FeedbackInboxListSchema.parse(raw);
  }

  /** Per-status totals and the origins list; #2913's badge reads this too. */
  async getFeedbackInboxCounts(): Promise<FeedbackCounts> {
    const raw = await this.request<unknown>(
      "/api/feedback/inbox/counts",
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: FEEDBACK_INBOX_READ_EXPECTED }
    );
    return FeedbackCountsSchema.parse(raw);
  }

  async getFeedbackInboxItem(id: string): Promise<FeedbackInboxItem> {
    const raw = await this.request<unknown>(
      `/api/feedback/inbox/${encodeURIComponent(id)}`,
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: FEEDBACK_INBOX_READ_EXPECTED }
    );
    return FeedbackInboxItemSchema.parse(raw);
  }

  /**
   * Move a row through the lifecycle. The acting operator is recorded by the
   * server; nothing here names one. A 409 means another operator moved the row
   * first (its `body` carries the row as it is now). `{ saved: true }` (#5858 R3)
   * means the gateway stored the change but this instance cannot read the
   * returned row (the gateway is newer) — still a success.
   */
  async patchFeedbackInboxItem(
    id: string,
    body: FeedbackPatch
  ): Promise<FeedbackInboxItem | FeedbackPatchSaved> {
    const raw = await this.request<unknown>(
      `/api/feedback/inbox/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) },
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      { expectedStatuses: FEEDBACK_INBOX_WRITE_EXPECTED }
    );
    return FeedbackInboxItemSchema.or(FeedbackPatchSavedSchema).parse(raw);
  }

  /** File the row as a GitHub issue (server-chosen repo) and mark it actioned. */
  async convertFeedbackInboxItem(id: string): Promise<FeedbackConvertResponse> {
    return await this.request<FeedbackConvertResponse>(
      `/api/feedback/inbox/${encodeURIComponent(id)}/convert`,
      { method: "POST", body: "{}" },
      0,
      undefined,
      // `gh` may take a while: one list and one create, each bounded at 30 s.
      75_000,
      { expectedStatuses: FEEDBACK_INBOX_CONVERT_EXPECTED }
    );
  }

  /**
   * Server-authoritative session token totals (`v_session_totals`) + per-turn
   * breakdown (issue #1671, epic #1662 Sub I). `request<T>()` throws on non-2xx;
   * callers (the `useSessionTokenStats` hook) treat any failure as "endpoint
   * unavailable" and fall back to the client-side aggregate (R7).
   */
  async getSessionTokenStats(
    sessionId: string
  ): Promise<SessionTokenStatsResponse> {
    return await this.request<SessionTokenStatsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/token-stats`
    );
  }

  /**
   * Issue #6170: Claude Code's full context breakdown for a session, through
   * the readonly `get-context-usage` capability with `{ detail: "full" }`.
   * Every designed failure comes back as `{ kind: "error", code }` rather than a
   * throw: 403 `tier_not_invocable` (the session's launcher does not register
   * the method), 400 `invalid_input` (the session runs a CLI from before
   * #6170), 404 `session_not_found`, 409 `transport_failed`, the CLI's own
   * `no_active_query` / `context_usage_error`, and `unexpected_reply` for a
   * shape this client cannot read. Network failures still throw.
   */
  async getSessionContextBreakdown(
    sessionId: string
  ): Promise<SessionContextBreakdownResult> {
    let envelope: unknown;
    try {
      envelope = await this.request<unknown>(
        `/api/sessions/${encodeURIComponent(sessionId)}/capabilities/get-context-usage`,
        { method: "POST", body: JSON.stringify({ detail: "full" }) },
        0,
        undefined,
        undefined,
        { expectedStatuses: [400, 403, 404, 409] }
      );
    } catch (err) {
      if (err instanceof ApiError && err.body) {
        try {
          const parsed = JSON.parse(err.body) as {
            code?: unknown;
            error?: unknown;
          };
          return {
            kind: "error",
            code: typeof parsed.code === "string" ? parsed.code : "unknown",
            message:
              typeof parsed.error === "string" ? parsed.error : err.message,
          };
        } catch {
          // Not a structured envelope — fall through to the rethrow.
        }
      }
      throw err;
    }
    const data =
      typeof envelope === "object" && envelope !== null
        ? (envelope as { data?: unknown }).data
        : undefined;
    const result = parseGetContextUsageResult(data);
    if (!result) {
      return {
        kind: "error",
        code: "unexpected_reply",
        message: "The session sent a context reply this page cannot read.",
      };
    }
    if (!result.ok) {
      return { kind: "error", code: result.code, message: result.error };
    }
    return { kind: "ok", detail: result.usage };
  }

  /**
   * Server-authoritative session workflow-state — the `v_workflow_state` badge for
   * the linked issue + per-turn label events (issue #1672, epic #1662 Sub J).
   * `request<T>()` throws on non-2xx; the `useSessionWorkflowState` hook treats any
   * failure as "endpoint unavailable" and renders nothing (R7).
   */
  async getSessionWorkflowState(
    sessionId: string
  ): Promise<SessionWorkflowStateResponse> {
    return await this.request<SessionWorkflowStateResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workflow-state`
    );
  }

  async deleteErrorLog(id: string): Promise<void> {
    await this.request(
      `/api/error-logs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  // ── Search/Filter preferences ────────────────────────────────────────

  async getSearchFilterPreferences(): Promise<SearchFilterPreferences> {
    return await this.request<SearchFilterPreferences>(
      "/api/preferences/search-filter"
    );
  }

  async setSearchFilterPreferences(
    prefs: SearchFilterPreferences
  ): Promise<SearchFilterPreferences> {
    return await this.request<SearchFilterPreferences>(
      "/api/preferences/search-filter",
      { method: "PUT", body: JSON.stringify(prefs) }
    );
  }

  // ── Compact at (issue #6570) ─────────────────────────────────────────

  /** GET this node's compact-at percentage and the token point where a session compacts. */
  async getCompactAtPreference(): Promise<CompactAtPreferenceResponse> {
    return await this.request<CompactAtPreferenceResponse>(
      "/api/preferences/compact-at"
    );
  }

  /** PUT `{ enabled?, percent? }`; returns the same shape as the GET. */
  async setCompactAtPreference(
    patch: CompactAtPreferencePatch
  ): Promise<CompactAtPreferenceResponse> {
    return await this.request<CompactAtPreferenceResponse>(
      "/api/preferences/compact-at",
      { method: "PUT", body: JSON.stringify(patch) }
    );
  }

  // ── Auto-recover preference (epic #1231 sub-issue E) ─────────────────

  async getAutoRecoverPreference(): Promise<AutoRecoverPreference> {
    return await this.request<AutoRecoverPreference>(
      "/api/preferences/auto-recover"
    );
  }

  async setAutoRecoverPreference(
    pref: AutoRecoverPreference
  ): Promise<AutoRecoverPreference> {
    return await this.request<AutoRecoverPreference>(
      "/api/preferences/auto-recover",
      { method: "PUT", body: JSON.stringify(pref) }
    );
  }

  // ── Auto-switch account on rate limit preference (#3618) ─────────────

  async getAutoSwitchOnRateLimitPreference(): Promise<AutoSwitchOnRateLimitPreference> {
    return await this.request<AutoSwitchOnRateLimitPreference>(
      "/api/preferences/auto-switch-on-rate-limit"
    );
  }

  async setAutoSwitchOnRateLimitPreference(
    pref: AutoSwitchOnRateLimitPreference
  ): Promise<AutoSwitchOnRateLimitPreference> {
    return await this.request<AutoSwitchOnRateLimitPreference>(
      "/api/preferences/auto-switch-on-rate-limit",
      { method: "PUT", body: JSON.stringify(pref) }
    );
  }

  // ── Auto-select optimal account preference (#3611) ─────────────

  async getAutoSelectOptimalAccountPreference(): Promise<AutoSelectOptimalAccountPreference> {
    return await this.request<AutoSelectOptimalAccountPreference>(
      "/api/preferences/auto-select-optimal-account"
    );
  }

  async setAutoSelectOptimalAccountPreference(
    pref: AutoSelectOptimalAccountPreference
  ): Promise<AutoSelectOptimalAccountPreference> {
    return await this.request<AutoSelectOptimalAccountPreference>(
      "/api/preferences/auto-select-optimal-account",
      { method: "PUT", body: JSON.stringify(pref) }
    );
  }
  // Issue #6218: the node's default spawn permission mode (server-authoritative).
  async getDefaultSpawnPermissionModePreference(): Promise<DefaultSpawnPermissionModePreference> {
    return await this.request<DefaultSpawnPermissionModePreference>(
      "/api/preferences/default-spawn-permission-mode"
    );
  }
  async setDefaultSpawnPermissionModePreference(
    pref: DefaultSpawnPermissionModePreference
  ): Promise<DefaultSpawnPermissionModePreference> {
    return await this.request<DefaultSpawnPermissionModePreference>(
      "/api/preferences/default-spawn-permission-mode",
      { method: "PUT", body: JSON.stringify(pref) }
    );
  }

  // ── Chat sections matrix (#2988, epic #2987 Sub-Issue S1) ──────────────

  async getChatSectionPrefs(): Promise<ChatSectionsPreference> {
    return await this.request<ChatSectionsPreference>(
      "/api/preferences/chat-sections"
    );
  }

  async setChatSectionPrefs(
    prefs: ChatSectionsPreference
  ): Promise<ChatSectionsPreference> {
    return await this.request<ChatSectionsPreference>(
      "/api/preferences/chat-sections",
      { method: "PUT", body: JSON.stringify(prefs) }
    );
  }

  async getDefaultOutputStyle(): Promise<DefaultOutputStylePreference> {
    return await this.request<DefaultOutputStylePreference>(
      "/api/preferences/default-output-style"
    );
  }

  async setDefaultOutputStyle(
    pref: DefaultOutputStylePreference
  ): Promise<DefaultOutputStylePreference> {
    return await this.request<DefaultOutputStylePreference>(
      "/api/preferences/default-output-style",
      { method: "PUT", body: JSON.stringify(pref) }
    );
  }

  // ── Federation-global settings 🌐 (#2624, epic #2622 B) ────────────────

  /** Per-key effective value + 🌐 inherit state + provenance — the view the
   *  Preferences 🌐 toggles hydrate from. */
  async getFederationSettings(): Promise<FederationSettingsView> {
    return await this.request<FederationSettingsView>(
      "/api/preferences/federation-settings"
    );
  }

  /** Patch one registered setting: `{inherit}` flips 🌐 (the ONLY path that
   *  does), `{value}` writes global-or-override per the current flag, and
   *  `{merge}` (#6526) applies an RFC 7396 merge patch to the stored value for
   *  a key with a merge schema. Responds with the fresh view (re-adopted values
   *  included) once the value is stored locally. */
  async putFederationSetting(
    key: string,
    patch: FederationSettingPatch
  ): Promise<FederationSettingsView> {
    return await this.request<FederationSettingsView>(
      `/api/preferences/federation-settings/${encodeURIComponent(key)}`,
      { method: "PUT", body: JSON.stringify(patch) }
    );
  }

  /** Issue #2626 (D): the output-style catalog (built-in styles + hub-local
   *  customs) for the Create-page selector. The server route is a thin catalog
   *  read (built-ins always present; a missing customs dir yields just built-ins). */
  async getOutputStyles(): Promise<OutputStyleCatalog> {
    return await this.request<OutputStyleCatalog>("/api/output-styles");
  }

  /**
   * #2627 (E, Task 2): upload a custom output-style `.md`. Raw `fetch` (NOT
   * `request`) because a FormData body must let the browser set the
   * `multipart/form-data` boundary — `request` would force
   * `content-type: application/json` and strip it (same reasoning as
   * {@link uploadFile}). Returns a discriminated result so the manager can
   * surface the server's `{ error, details }` inline.
   */
  async uploadOutputStyle(
    file: File
  ): Promise<
    | { success: true; name: string; description: string }
    | { success: false; error: string; details?: string }
  > {
    const formData = new FormData();
    formData.append("file", file);
    const liveToken = this.getToken ? this.getToken() : null;
    const authToken = liveToken ?? this.token;
    const res = await fetch(this.buildUrl("/api/output-styles/upload"), {
      method: "POST",
      headers: { authorization: `Bearer ${authToken}` },
      body: formData,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      try {
        const parsed = JSON.parse(body) as { error?: string; details?: string };
        return {
          success: false,
          error: parsed.error ?? `Upload failed: HTTP ${res.status}`,
          details: parsed.details,
        };
      } catch {
        return { success: false, error: `Upload failed: HTTP ${res.status}` };
      }
    }
    const parsed = (await res.json()) as {
      name: string;
      description?: string;
    };
    return {
      success: true,
      name: parsed.name,
      description: parsed.description ?? "",
    };
  }

  /**
   * #2627 (E, Task 5): delete a custom output-style. The server unlinks it,
   * propagates a tombstone to peers, and degrades the default preference +
   * scrubs persisted sessions if it was selected.
   */
  async deleteOutputStyle(
    name: string
  ): Promise<{ defaultReset: boolean; sessionsScrubbed: number }> {
    return await this.request<{
      ok: boolean;
      name: string;
      defaultReset: boolean;
      sessionsScrubbed: number;
    }>(`/api/output-styles/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
  }

  // ── Context-watermark admin (#2587) ───────────────────────────────────

  /** GET the server-authoritative watermark status (enable + config + states). */
  async getWatermarkState(): Promise<WatermarkStatus> {
    return await this.request<WatermarkStatus>("/api/watermark");
  }

  /** Enable/disable the feature; server persists to settings.json + reloads the
   *  running service. Returns the effective config (env-kill-switch-aware). */
  async setWatermarkEnabled(body: {
    enabled: boolean;
  }): Promise<WatermarkConfigUpdateResult> {
    return await this.request<WatermarkConfigUpdateResult>(
      "/api/watermark/config",
      { method: "PUT", body: JSON.stringify(body) },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  /** Set the watermark percent (0 < pct ≤ 100); server persists + reloads the
   *  running service so the next poll arms at the new threshold. */
  async setWatermarkPercent(body: {
    watermarkPercent: number;
  }): Promise<WatermarkConfigUpdateResult> {
    return await this.request<WatermarkConfigUpdateResult>(
      "/api/watermark/config",
      { method: "PUT", body: JSON.stringify(body) },
      0,
      undefined,
      undefined,
      OWNER_ONLY_REPORT_OPTS
    );
  }

  /** Manual override: disarm one session (persisted suppression + hysteresis). */
  async disarmWatermark(sessionId: string): Promise<{ state: WatermarkState }> {
    return await this.request<{ state: WatermarkState }>(
      `/api/watermark/${encodeURIComponent(sessionId)}/disarm`,
      { method: "POST" }
    );
  }

  // ── Create-Session page UI preferences (server-persisted) ─────────────

  async getCreateSessionPreferences(): Promise<CreateSessionPreferences> {
    return await this.request<CreateSessionPreferences>(
      "/api/preferences/create-session"
    );
  }

  async setCreateSessionPreferences(
    prefs: CreateSessionPreferences
  ): Promise<CreateSessionPreferences> {
    return await this.request<CreateSessionPreferences>(
      "/api/preferences/create-session",
      { method: "PUT", body: JSON.stringify(prefs) }
    );
  }

  /** #3865: this instance's in-app onboarding-tour state (node-local). */
  async getOnboardingState(): Promise<OnboardingState> {
    return await this.request<OnboardingState>("/api/preferences/onboarding");
  }

  /** #3865: merge a patch into the onboarding-tour state; returns the result. */
  async setOnboardingState(
    patch: OnboardingStatePatch
  ): Promise<OnboardingState> {
    return await this.request<OnboardingState>("/api/preferences/onboarding", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
  }

  /** Bookmarked per-field Create-Session defaults (sibling settings key). */
  async getCreateSessionDefaults(): Promise<CreateSessionDefaults> {
    return await this.request<CreateSessionDefaults>(
      "/api/preferences/create-defaults"
    );
  }

  async setCreateSessionDefaults(
    prefs: CreateSessionDefaults
  ): Promise<CreateSessionDefaults> {
    return await this.request<CreateSessionDefaults>(
      "/api/preferences/create-defaults",
      { method: "PUT", body: JSON.stringify(prefs) }
    );
  }

  // ── OpenRouter catalog + favorites (#1975) ────────────────────

  /** The trimmed, server-cached OpenRouter model catalog (hundreds of models). */
  async listOpenRouterModels(): Promise<OpenRouterModel[]> {
    return await this.request<OpenRouterModel[]>("/api/openrouter/models");
  }

  /** Issue #2456: the LIVE Claude model catalog (from Anthropic's /v1/models,
   *  server-cached with graceful fallback). Backs the "More models" pickers. */
  async listClaudeModels(): Promise<ClaudeModelsResponse> {
    return await this.request<ClaudeModelsResponse>("/api/claude/models");
  }

  /** The node's favorited OpenRouter model ids (pinned to the top of the picker). */
  async getOpenRouterFavorites(): Promise<OpenRouterFavorites> {
    return await this.request<OpenRouterFavorites>(
      "/api/preferences/openrouter-favorites"
    );
  }

  async setOpenRouterFavorites(
    favorites: OpenRouterFavorites
  ): Promise<OpenRouterFavorites> {
    return await this.request<OpenRouterFavorites>(
      "/api/preferences/openrouter-favorites",
      { method: "PUT", body: JSON.stringify(favorites) }
    );
  }

  // ── API Keys (issue #1955, epic #1954 — secrets vault) ────────────────
  // Data layer for the admin API Keys page. Responses are RedactedApiKey
  // (masked) only — the raw secret is sent to the server exactly once (addApiKey)
  // and never returned thereafter.

  async listApiKeys(): Promise<RedactedApiKey[]> {
    return await this.request<RedactedApiKey[]>("/api/api-keys");
  }

  /**
   * #5127: the Anthropic keys a Claude session on `targetNodeId` (null = this
   * node) can bill — this node's own keys and the keys other nodes share — each
   * with the `bindingRef` the spawn sends, plus the nodes whose shared keys
   * could not be listed. Redacted view only.
   */
  async listAvailableApiKeys(
    targetNodeId: string | null
  ): Promise<AvailableApiKeysResponse> {
    const query = targetNodeId
      ? `?targetNodeId=${encodeURIComponent(targetNodeId)}`
      : "";
    return await this.request<AvailableApiKeysResponse>(
      `/api/api-keys/available${query}`
    );
  }

  /**
   * #4463: with `validate: true` the server probes first and stores only an
   * accepted key. Its three designed refusals — 409 `duplicate_key`, 422
   * `key_rejected` (with `upstreamStatus`) and 424 `key_unverified` — are
   * expected answers, not faults, so they are not error-reported; the thrown
   * `ApiError` carries `code` and the JSON `body`.
   */
  async addApiKey(input: AddApiKeyRequest): Promise<RedactedApiKey> {
    return await this.request<RedactedApiKey>(
      "/api/api-keys",
      { method: "POST", body: JSON.stringify(input) },
      0,
      undefined,
      undefined,
      { expectedStatuses: [409, 422, 424] }
    );
  }

  /** #4463 R6: set a stored key's name and monogram in one write. */
  async updateApiKey(
    id: string,
    body: PatchApiKeyRequest
  ): Promise<RedactedApiKey> {
    return await this.request<RedactedApiKey>(
      `/api/api-keys/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) }
    );
  }

  async removeApiKey(id: string): Promise<RedactedApiKey[]> {
    return await this.request<RedactedApiKey[]>(
      `/api/api-keys/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    );
  }

  // POST /api/api-keys/:id/validate — probe the stored key and update its status
  // (B3 #1956). Returns the redacted view with the refreshed status — never the key.
  // #4463 R5: `force` bypasses the server's 60 s validation cache (a re-Test).
  async validateApiKey(
    id: string,
    opts?: { force?: boolean }
  ): Promise<RedactedApiKey> {
    const query = opts?.force ? "?force=1" : "";
    return await this.request<RedactedApiKey>(
      `/api/api-keys/${encodeURIComponent(id)}/validate${query}`,
      { method: "POST" }
    );
  }

  // ── MCP server status ────────────────────────────────────────────────
  // The list answers the full token's own namespace, and any other one only about
  // a folder of its own sessions (#7534): a 403 is a DESIGNED answer, so none of
  // the list's three calls reports it (#2362).

  async getMcpStatus(projectDir?: string): Promise<McpStatusResponse> {
    const params = projectDir
      ? `?projectDir=${encodeURIComponent(projectDir)}`
      : "";
    return await this.request<McpStatusResponse>(
      `/api/mcp-status${params}`,
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  async refreshMcpStatus(projectDir?: string): Promise<McpStatusResponse> {
    const params = projectDir
      ? `?projectDir=${encodeURIComponent(projectDir)}`
      : "";
    return await this.request<McpStatusResponse>(
      `/api/mcp-status/refresh${params}`,
      { method: "POST", signal: AbortSignal.timeout(90_000) },
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  /**
   * Issue #7774: "Clear finished". The session's own program drops what has ended
   * from its background list. A refusal with a code comes back as a result; a 409
   * is an answer here, not a fault. Anything else throws.
   */
  async clearFinishedBackground(
    sessionId: string
  ): Promise<BackgroundClearResult> {
    try {
      return await this.request<BackgroundClearResult>(
        `/api/sessions/${encodeURIComponent(sessionId)}/background/clear-finished`,
        { method: "POST" },
        0,
        undefined,
        undefined,
        { expectedStatuses: [409] }
      );
    } catch (err) {
      if (err instanceof ApiError && isBackgroundClearCode(err.code)) {
        return { ok: false, error: err.message, code: err.code };
      }
      throw err;
    }
  }

  /**
   * Toggle an MCP server on a remote-mode session (issue #989, backend from #1077).
   * Returns the structured McpToggleResponse for both success (`ok: true`) and
   * server-side failure (`ok: false` with a `code` such as `"local_mode_not_supported"`,
   * `"server_not_found"`, `"transport_failed"`, etc.).
   *
   * `request<T>()` throws on non-2xx, so we catch and recover the structured body
   * from the error message — non-2xx responses for this endpoint always carry the
   * McpToggleResponse failure shape.
   */
  async toggleMcpServer(
    sessionId: string,
    serverName: string,
    enabled: boolean
  ): Promise<McpToggleResponse> {
    try {
      return await this.request<McpToggleResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/mcp-toggle`,
        {
          method: "POST",
          body: JSON.stringify({ serverName, enabled }),
        }
      );
    } catch (err) {
      if (err instanceof Error) {
        const match = err.message.match(/^HTTP \d+ [^:]+: (.*)$/s);
        if (match) {
          try {
            const parsed: unknown = JSON.parse(match[1]);
            if (
              parsed &&
              typeof parsed === "object" &&
              "ok" in parsed &&
              typeof (parsed as { ok: unknown }).ok === "boolean"
            ) {
              return parsed as McpToggleResponse;
            }
          } catch {
            // Fall through to re-throw if body wasn't structured
          }
        }
      }
      throw err;
    }
  }

  /**
   * Configuration Porter data surfaces (issue #2344, epic #2339 Sub E) for the
   * Admin → Configuration page. All routes mount under `/api` AFTER the global
   * JWT gate — the mount position IS the auth mechanism — so every call below
   * carries the Bearer header (via `request`, or the explicit header on the
   * multipart raw-fetch path).
   */
  async getPorterRecipient(): Promise<PorterRecipientResponse> {
    return await this.request<PorterRecipientResponse>("/api/porter/recipient");
  }

  /**
   * Configuration Porter exposure probe (issues #4533 and #5165).
   * `GET /api/porter/status` answers 200 `{ exposed: true }` when Porter is
   * exposed (the default); an instance withheld by `HAPI_PORTER_EXPOSED=0`
   * answers 404 `porter_withheld`, a DESIGNED steady state — so 404 is an
   * expected status and is never reported (#2362).
   */
  async getPorterStatus(): Promise<PorterStatusResponse> {
    return await this.request<PorterStatusResponse>(
      "/api/porter/status",
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [404] }
    );
  }

  /**
   * The installed configuration's lists (#2343). The view answers only the full
   * token's own namespace (#7510): a 403 for any other one is a DESIGNED answer,
   * so it is never reported (#2362).
   */
  async getPorterInstalled(): Promise<InstalledConfigResponse> {
    return await this.request<InstalledConfigResponse>(
      "/api/porter/installed",
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  /**
   * Read one installed config file's text + its absolute host path (issue #3116).
   * `expectedStatuses: [403, 404]` — a not-found MCP row (a CLI-reported server
   * absent from `~/.claude.json`) 404s, and a denylisted / OAuth-store target
   * (including a symlink pointing to one) returns a bare `403 forbidden`; a safe
   * operator symlink is followed and returns its content (200, #3145). Both 403 and
   * 404 are DESIGNED responses the pane renders as friendly states, not faults to
   * spam the error reporter with (#2362).
   */
  async getPorterContent(
    dimension: string,
    name: string
  ): Promise<PorterContentResponse> {
    const params = new URLSearchParams({ dimension, name });
    return await this.request<PorterContentResponse>(
      `/api/porter/content?${params.toString()}`,
      undefined,
      0,
      undefined,
      undefined,
      { expectedStatuses: [403, 404] }
    );
  }

  /**
   * POST the archive to the plan endpoint (multipart). Raw `fetch` — NOT
   * `request` — because `request` force-sets `content-type: application/json`
   * when a body is present, which strips the `multipart/form-data` boundary the
   * browser must set for a FormData body (identical reasoning to `uploadFile`).
   * On a non-2xx the server returns `{ error, kind }`; surface `error` as the
   * thrown message so the import panel can render it.
   */
  async planPorterImport(
    file: File,
    opts?: PorterImportPlanOptions
  ): Promise<ImportPlanSummary> {
    const formData = new FormData();
    formData.append("file", file);
    // #3299: append the per-request isolated destination only when set — no field
    // ⇒ byte-identical request to the pre-#3299 default (live ~/.claude).
    if (opts?.isolatedDest) formData.append("isolatedDest", opts.isolatedDest);
    const liveToken = this.getToken ? this.getToken() : null;
    const authToken = liveToken ?? this.token;
    const res = await fetch(this.buildUrl("/api/porter/import/plan"), {
      method: "POST",
      headers: authToken ? { authorization: `Bearer ${authToken}` } : {},
      body: formData,
      signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      let message = `Import plan failed: HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(body) as { error?: string };
        if (parsed?.error) message = parsed.error;
      } catch {
        // non-JSON body — keep the generic message
      }
      throw new Error(message);
    }
    return (await res.json()) as ImportPlanSummary;
  }

  /**
   * Commit a previously-planned import (JSON body → `request` is fine here).
   * `overwrite` carries the dest paths / MCP server names the user chose to
   * REPLACE; everything else defaults to skip (non-destructive, directive R4).
   * #3247: `excluded` carries the keys the operator DESELECTED in the pre-import
   * selection screen (file/hook destPaths, MCP names); default [] = write all.
   */
  async commitPorterImport(
    stagingHandle: string,
    overwrite: string[],
    excluded: string[] = [],
    secretOverlay?: SecretOverlay,
    acknowledgeMissingHooks?: string[],
    keepModes?: string[],
    acknowledgeSymlinkedSettings?: string
  ): Promise<ImportResult> {
    // #3546: an undefined `secretOverlay` is dropped by JSON.stringify, so the
    // no-overlay commit body is byte-identical to the pre-#3546 request.
    // #3590 (K4/D9): `acknowledgeMissingHooks` names the registry-missing hooks
    // the operator accepted — undefined is likewise dropped (byte-identical).
    // #4129: `keepModes` names the File-modes rows whose current mode is kept.
    // #4277: `acknowledgeSymlinkedSettings` is the link target a previous 409
    // echoed, sent back unchanged — undefined is dropped (byte-identical).
    // Every 409 on this route goes unreported (#2362): today those are registry
    // drift (#3590) and a symlinked settings.json (#4146), designed,
    // re-submittable refusals that the server already logs. A new 409 on this
    // route must also be one. The ApiError and its `.body` still reach the
    // caller.
    return await this.request<ImportResult>(
      "/api/porter/import/commit",
      {
        method: "POST",
        body: JSON.stringify({
          stagingHandle,
          overwrite,
          excluded,
          secretOverlay,
          acknowledgeMissingHooks,
          keepModes,
          acknowledgeSymlinkedSettings,
        }),
      },
      0,
      undefined,
      undefined,
      { expectedStatuses: [409] }
    );
  }

  /**
   * #3446 (Sub A): mint a porter one-liner token → `POST /api/porter/token`.
   * JWT-gated (mount position); the response carries the copyable `fetchUrl` /
   * `uploadUrl`. No body — `request` handles a bodyless POST.
   */
  async mintPorterToken(): Promise<PorterTokenResponse> {
    return await this.request<PorterTokenResponse>("/api/porter/token", {
      method: "POST",
    });
  }

  /**
   * #3446 (Sub A): poll a token's status → `GET /api/porter/token/:token/status`.
   * The plan summary flows to the browser HERE (not over the curl channel), so a
   * `received` status carries `plan`. The SSE `porter-token-received` event is
   * the wake-up; this poll is the fallback. base64url tokens are URL-safe, but
   * encode defensively.
   */
  async getPorterTokenStatus(token: string): Promise<PorterTokenStatus> {
    return await this.request<PorterTokenStatus>(
      `/api/porter/token/${encodeURIComponent(token)}/status`
    );
  }

  /**
   * Per-VM backup age identity surfaces (issue #2507, epic #2493) for the
   * Admin → Backup Key page. All three routes need a sign-in; the two POSTs
   * answer the hub's owner (#7666), so a 403 is a designed answer of both.
   */
  async getBackupIdentityStatus(): Promise<BackupIdentityStatus> {
    return await this.request<BackupIdentityStatus>(
      "/api/backup/identity/status"
    );
  }

  /**
   * Reveal the secret identity ONCE (while pending). A 404 (`none`) and a 410
   * (`gone` — already acknowledged) are DESIGNED responses here, not faults, so
   * they are declared as expected statuses to suppress error-reporting noise;
   * the thrown {@link ApiError} still carries `.status` for the caller to branch on.
   */
  async revealBackupIdentity(): Promise<BackupIdentityRevealResponse> {
    return await this.request<BackupIdentityRevealResponse>(
      "/api/backup/identity/reveal",
      { method: "POST" },
      0,
      undefined,
      undefined,
      { expectedStatuses: [403, 404, 410] }
    );
  }

  /** Acknowledge the reveal → the VM shreds the identity + records the marker. */
  async acknowledgeBackupIdentity(): Promise<{ ok: boolean }> {
    return await this.request<{ ok: boolean }>(
      "/api/backup/identity/acknowledge",
      { method: "POST" },
      0,
      undefined,
      undefined,
      { expectedStatuses: [403] }
    );
  }

  /** #4791: whether the user skipped the first-run backup-key step (node-local). */
  async getBackupPromptPreference(): Promise<BackupPromptPreference> {
    return await this.request<BackupPromptPreference>(
      "/api/preferences/backup-prompt"
    );
  }

  /** #4791: record a skip of the first-run backup-key step. Never acknowledges. */
  async setBackupPromptPreference(
    preference: BackupPromptPreference
  ): Promise<BackupPromptPreference> {
    return await this.request<BackupPromptPreference>(
      "/api/preferences/backup-prompt",
      { method: "PUT", body: JSON.stringify(preference) }
    );
  }

  /**
   * Submit a partial desired-state for the session's MCP servers
   * (issue #989 follow-up). The server-side worker reconciles desired vs
   * current and toggles only the names that differ. The web client just
   * fires once and listens for `mcp-batch-progress` SSE events to render
   * progress — no client-side iteration loop, so iOS PWA tab suspension
   * no longer pauses the batch.
   */
  async setMcpDesired(
    sessionId: string,
    desired: Record<string, boolean>
  ): Promise<McpSetDesiredResponse> {
    try {
      return await this.request<McpSetDesiredResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/mcp-set-desired`,
        {
          method: "POST",
          body: JSON.stringify({ desired }),
        }
      );
    } catch (err) {
      if (err instanceof Error) {
        const match = err.message.match(/^HTTP \d+ [^:]+: (.*)$/s);
        if (match) {
          try {
            const parsed: unknown = JSON.parse(match[1]);
            if (
              parsed &&
              typeof parsed === "object" &&
              "ok" in parsed &&
              typeof (parsed as { ok: unknown }).ok === "boolean"
            ) {
              return parsed as McpSetDesiredResponse;
            }
          } catch {
            // Fall through
          }
        }
      }
      throw err;
    }
  }

  /**
   * Read the current MCP batch snapshot for a session. Useful when the
   * client connects mid-batch (e.g. after refresh or app cold-start).
   */
  async getMcpBatchState(sessionId: string): Promise<McpBatchStateResponse> {
    return await this.request<McpBatchStateResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/mcp-batch-state`
    );
  }

  // ── Telemetry ────────────────────────────────────────────────────────

  /**
   * One Analytics read (#6516): it waits {@link TELEMETRY_TIMEOUT_MS}, and its
   * designed 503s are not reported ({@link TELEMETRY_REPORT_OPTS}). `signal` is
   * the query's own: TanStack Query aborts it when the query is dropped (a new
   * range or filter, or the page closes), and the server then drops the queued
   * job. Without it an abandoned read would stay queued for up to
   * {@link TELEMETRY_TIMEOUT_MS} and could fill the executor's queue.
   */
  private async telemetryRequest<T>(
    path: string,
    signal?: AbortSignal
  ): Promise<T> {
    return await this.request<T>(
      path,
      signal ? { signal } : undefined,
      0,
      undefined,
      TELEMETRY_TIMEOUT_MS,
      TELEMETRY_REPORT_OPTS
    );
  }

  /**
   * One throughput read (#6367): its designed 503 is not reported
   * ({@link THROUGHPUT_REPORT_OPTS}), and it keeps the 30 s default timeout,
   * because the throughput routes read node-local rollups on the request path
   * rather than going through the #6516 query executor. Every throughput
   * getter goes through here, so a new one cannot miss the option.
   */
  private async throughputRequest<T>(path: string): Promise<T> {
    return await this.request<T>(
      path,
      undefined,
      0,
      undefined,
      ApiClient.DEFAULT_TIMEOUT_MS,
      THROUGHPUT_REPORT_OPTS
    );
  }

  async getTelemetrySummary(
    filters?: {
      fileType?: string;
      startTime?: number;
      endTime?: number;
    },
    signal?: AbortSignal
  ): Promise<TelemetrySummary> {
    const params = new URLSearchParams();
    if (filters?.fileType) params.set("fileType", filters.fileType);
    if (filters?.startTime) params.set("startTime", String(filters.startTime));
    if (filters?.endTime) params.set("endTime", String(filters.endTime));
    const qs = params.toString();
    return await this.telemetryRequest<TelemetrySummary>(
      `/api/telemetry/summary${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  async getTelemetryTimeseries(
    params: {
      filePath?: string;
      interval: string;
      startTime?: number;
      endTime?: number;
    },
    signal?: AbortSignal
  ): Promise<TelemetryTimeseries> {
    const qs = new URLSearchParams();
    qs.set("interval", params.interval);
    if (params.filePath) qs.set("filePath", params.filePath);
    if (params.startTime) qs.set("startTime", String(params.startTime));
    if (params.endTime) qs.set("endTime", String(params.endTime));
    return await this.telemetryRequest<TelemetryTimeseries>(
      `/api/telemetry/timeseries?${qs.toString()}`,
      signal
    );
  }

  async getTelemetryFiles(
    filters?: {
      fileType?: string;
    },
    signal?: AbortSignal
  ): Promise<TelemetryFilesResponse> {
    const qs = filters?.fileType ? `?fileType=${filters.fileType}` : "";
    return await this.telemetryRequest<TelemetryFilesResponse>(
      `/api/telemetry/files${qs}`,
      signal
    );
  }

  async getTelemetryDurationStats(
    filters?: {
      fileType?: string;
      startDate?: string;
      endDate?: string;
    },
    signal?: AbortSignal
  ): Promise<{ stats: TelemetryDurationStats[] }> {
    const params = new URLSearchParams();
    if (filters?.fileType) params.set("fileType", filters.fileType);
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    const qs = params.toString();
    return await this.telemetryRequest(
      `/api/telemetry/duration-stats${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  async getTelemetryOutcomeRates(
    filters?: {
      fileType?: string;
      startDate?: string;
      endDate?: string;
    },
    signal?: AbortSignal
  ): Promise<{ rates: TelemetryOutcomeRate[] }> {
    const params = new URLSearchParams();
    if (filters?.fileType) params.set("fileType", filters.fileType);
    if (filters?.startDate) params.set("startDate", filters.startDate);
    if (filters?.endDate) params.set("endDate", filters.endDate);
    const qs = params.toString();
    return await this.telemetryRequest(
      `/api/telemetry/outcome-rates${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  async getTelemetryAnomalies(
    options?: {
      window?: number;
      threshold?: number;
    },
    signal?: AbortSignal
  ): Promise<{ anomalies: TelemetryAnomaly[] }> {
    const params = new URLSearchParams();
    if (options?.window) params.set("window", String(options.window));
    if (options?.threshold) params.set("threshold", String(options.threshold));
    const qs = params.toString();
    return await this.telemetryRequest(
      `/api/telemetry/anomalies${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  async getTelemetryComparison(
    periods: {
      period1Start: number;
      period1End: number;
      period2Start: number;
      period2End: number;
    },
    signal?: AbortSignal
  ): Promise<{ comparison: TelemetryPeriodComparison[] }> {
    const params = new URLSearchParams();
    params.set("period1Start", String(periods.period1Start));
    params.set("period1End", String(periods.period1End));
    params.set("period2Start", String(periods.period2Start));
    params.set("period2End", String(periods.period2End));
    return await this.telemetryRequest(
      `/api/telemetry/comparison?${params.toString()}`,
      signal
    );
  }

  async getTelemetryTokenEstimates(
    filters?: {
      fileType?: string;
      startTime?: number;
    },
    signal?: AbortSignal
  ): Promise<{ estimates: TelemetryTokenEstimate[] }> {
    const params = new URLSearchParams();
    if (filters?.fileType) params.set("fileType", filters.fileType);
    if (filters?.startTime) params.set("startTime", String(filters.startTime));
    const qs = params.toString();
    return await this.telemetryRequest(
      `/api/telemetry/token-estimates${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  async getTelemetrySessionAggregates(
    filters?: {
      startTime?: number;
      endTime?: number;
      limit?: number;
    },
    signal?: AbortSignal
  ): Promise<{ sessions: TelemetrySessionAggregate[] }> {
    const params = new URLSearchParams();
    if (filters?.startTime) params.set("startTime", String(filters.startTime));
    if (filters?.endTime) params.set("endTime", String(filters.endTime));
    if (filters?.limit) params.set("limit", String(filters.limit));
    const qs = params.toString();
    return await this.telemetryRequest(
      `/api/telemetry/session-aggregates${qs ? `?${qs}` : ""}`,
      signal
    );
  }

  // ── Throughput telemetry (issue #6164) ──────────────────────────

  /** The aggregate throughput summary for a window (the server snaps it to UTC days). */
  async getThroughputSummary(range: {
    from: number;
    to: number;
  }): Promise<ThroughputSummary> {
    const params = new URLSearchParams({
      from: String(range.from),
      to: String(range.to),
    });
    return await this.throughputRequest<ThroughputSummary>(
      `/api/telemetry/throughput/summary?${params.toString()}`
    );
  }

  /** Cost per account, session or issue (paged by `cursor`). */
  async getThroughputBreakdown(
    dim: ThroughputBreakdownDim,
    range: { from: number; to: number },
    cursor?: string
  ): Promise<ThroughputBreakdown> {
    const params = new URLSearchParams({
      dim,
      from: String(range.from),
      to: String(range.to),
    });
    if (cursor) params.set("cursor", cursor);
    return await this.throughputRequest<ThroughputBreakdown>(
      `/api/telemetry/throughput/breakdown?${params.toString()}`
    );
  }

  /** Failing test units from CI and agents' runs (first page). */
  async getThroughputTests(range: {
    from: number;
    to: number;
  }): Promise<ThroughputTestsPage> {
    const params = new URLSearchParams({
      from: String(range.from),
      to: String(range.to),
    });
    return await this.throughputRequest<ThroughputTestsPage>(
      `/api/telemetry/throughput/tests?${params.toString()}`
    );
  }

  /** The stored weekly digests, newest first. */
  async getThroughputDigests(): Promise<DigestList> {
    return await this.throughputRequest<DigestList>(
      "/api/telemetry/throughput/digests"
    );
  }

  /** One stored weekly digest. */
  async getThroughputDigest(id: string): Promise<DigestDetail> {
    return await this.throughputRequest<DigestDetail>(
      `/api/telemetry/throughput/digests/${encodeURIComponent(id)}`
    );
  }
}
