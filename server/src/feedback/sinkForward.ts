// SPDX-License-Identifier: AGPL-3.0-only
import {
  type JobRegistry,
  SupervisedLoop,
  type TickOutcome,
} from "@hapi/protocol";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import {
  FEEDBACK_SINK_DESCRIPTION_MAX,
  FEEDBACK_SINK_FILENAME_MAX,
  FEEDBACK_SINK_MIME_TYPE_MAX,
  FeedbackSinkPayloadSchema,
  FeedbackSinkResponseSchema,
  truncateSinkMetadata,
  type FeedbackSinkAttachmentRef,
  type FeedbackSinkPayload,
} from "@hapi/protocol/feedbackSink";

import type { ErrorLogger } from "../logging/errorLogger";
import { isEnvFlagTruthy } from "../provisioner/capability";
import { clampText } from "./clampText";
import type { Store } from "../store";
import type {
  FeedbackForwardOutcome,
  StoredFeedback,
} from "../store/feedbackStore";

/**
 * Forward locally persisted feedback to the gateway's central sink (issue #2911,
 * epic #2909 Sub B).
 *
 * The local `feedback` row is written first and stays the durable buffer; this
 * module copies it to `POST /api/feedback-sink`, the fleet's store of record.
 * Two senders share {@link forwardRow}: a fire-and-forget kick right after
 * `POST /api/feedback` persists, and a reconciler loop that retries every row
 * still pending (and delivers the support-escalation rows, which get no kick).
 * The gateway insert is idempotent, so a kick and the reconciler racing on one
 * row is harmless.
 *
 * Sink config is its own seam, never a field of the email sender's config (the
 * #2667 rule). Nothing here throws, and no error string ever carries the token.
 */

/** Where and as whom this instance forwards (resolved by `resolveFeedbackSinkConfig`). */
export interface FeedbackSinkConfig {
  /** The full sink endpoint, e.g. `https://hapimatic.com/api/feedback-sink`. */
  url: string;
  /** Operator nodes: the shared operator bearer. Customer VMs: the relay token. */
  token: string;
  originKind: "operator" | "customer";
  /** The node's own id (operator nodes); null on a customer VM (the gateway derives it). */
  originInstanceId: string | null;
  originLabel: string | null;
  appVersion: string;
}

/** Federation identity used to name an operator node's origin. */
export interface FeedbackSinkOrigin {
  nodeId?: string | null;
  nodeLabel?: string | null;
}

/** The classified result of one POST to the sink. */
export type SinkForwardResult =
  | { kind: "forwarded"; centralId: string; duplicate: boolean }
  | {
      kind: "retryable";
      error: string;
      retryAfterMs?: number;
      /** The HTTP status when the sink answered (429 is `throttled`, #5795). */
      status?: number;
    }
  | { kind: "rejected"; error: string }
  | { kind: "config-error"; error: string };

/**
 * The ErrorLogger category of every sink report (issue #5800 D1, shared with the
 * reconciler's failing-pass entries of #5795).
 */
export const FEEDBACK_SINK_LOG_CATEGORY = "feedback-sink";

/**
 * A gateway error code kept in a rejected reason (issue #5800 D4): the gateway's
 * codes are fixed snake_case strings (`invalid_body`, `origin_required`, ...);
 * anything else in the body is dropped, never copied.
 */
const SINK_ERROR_CODE_RE = /^[a-z_]{1,40}$/;

/** Why a reconcile pass stopped (#5795 D7: a 429 is its own kind). */
export type SinkFailureKind =
  | "retryable"
  | "throttled"
  | "config-error"
  | "exception";

/** A failing reconcile loop is logged again after this long (#5795 D4). */
export const SINK_FAILING_RELOG_MS = 24 * 60 * 60 * 1000;

/** How long one POST to the sink may take. */
export const SINK_FORWARD_TIMEOUT_MS = 5000;
/** Rows the reconciler sends per pass. */
export const SINK_RECONCILE_BATCH = 10;
/** The reconciler's cadence while the sink is healthy. */
export const SINK_RECONCILE_INTERVAL_MS = 60_000;
/** The longest the reconciler backs off after failing passes. */
export const SINK_RECONCILE_MAX_BACKOFF_MS = 60 * 60 * 1000;

/**
 * Build the sink payload from the PERSISTED (already scrubbed) row — never from
 * request data — and validate it with the canonical schema. A row that fails
 * validation is reported, never sent.
 *
 * The route scrubs secrets AFTER the request's 5000-character cap, and the
 * redaction marker can lengthen the text ("Bearer abc" becomes
 * "Bearer [REDACTED]"), so the text fields are clamped to the sink's caps here
 * rather than letting the row be rejected for good. Clamping only removes
 * characters from already-scrubbed text, so it never re-exposes a secret.
 */
export function buildSinkPayload(
  row: StoredFeedback,
  config: FeedbackSinkConfig
): { ok: true; payload: FeedbackSinkPayload } | { ok: false; error: string } {
  let metadata: unknown;
  let attachments: unknown;
  try {
    metadata = JSON.parse(row.metadataJson);
    attachments =
      row.attachmentsJson === null
        ? undefined
        : JSON.parse(row.attachmentsJson);
  } catch {
    return { ok: false, error: "stored row holds invalid JSON" };
  }
  const refs = Array.isArray(attachments)
    ? attachments.map((ref: Partial<FeedbackSinkAttachmentRef>): unknown => ({
        filename: clampText(ref?.filename, FEEDBACK_SINK_FILENAME_MAX),
        mimeType: clampText(ref?.mimeType, FEEDBACK_SINK_MIME_TYPE_MAX),
        size: ref?.size,
      }))
    : attachments;
  const candidate = {
    localRowId: row.id,
    createdAt: row.createdAt,
    originInstanceId: config.originInstanceId,
    originLabel: config.originLabel,
    appVersion: config.appVersion,
    category: row.category,
    description: clampText(row.description, FEEDBACK_SINK_DESCRIPTION_MAX),
    submitterEmail: row.submitterEmail,
    metadata:
      metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata)
        ? truncateSinkMetadata(metadata as Record<string, unknown>)
        : metadata,
    ...(refs === undefined ? {} : { attachments: refs }),
  };
  const parsed = FeedbackSinkPayloadSchema.safeParse(candidate);
  if (!parsed.success) {
    const fields = [
      ...new Set(
        parsed.error.issues.map(issue => issue.path.join(".") || "(root)")
      ),
    ];
    return { ok: false, error: `invalid sink payload: ${fields.join(", ")}` };
  }
  return { ok: true, payload: parsed.data };
}

/** An error's class name for a log line; never its message, which may echo a URL or header. */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "error";
}

/** Parse a `Retry-After` header given in seconds. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/**
 * POST one payload to the sink and classify the answer. Never throws; the error
 * strings name a status or an error class, never a header or the token.
 */
export async function forwardToSink(
  payload: FeedbackSinkPayload,
  config: FeedbackSinkConfig,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = SINK_FORWARD_TIMEOUT_MS
): Promise<SinkForwardResult> {
  let res: Response;
  try {
    res = await fetchImpl(config.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = errorName(err);
    return {
      kind: "retryable",
      error:
        name === "TimeoutError" || name === "AbortError"
          ? "sink request timed out"
          : `sink unreachable (${name})`,
    };
  }
  const status = res.status;
  if (status === 200) {
    const body = await res.json().catch(() => null);
    const parsed = FeedbackSinkResponseSchema.safeParse(body);
    if (!parsed.success) {
      return { kind: "retryable", error: "sink answered 200 without an id" };
    }
    return {
      kind: "forwarded",
      centralId: parsed.data.id,
      duplicate: parsed.data.duplicate,
    };
  }
  if (status === 400 || status === 413) {
    // Issue #5800 D4: keep the gateway's code, so a schema drift (`invalid_body`)
    // reads apart from a misconfigured node (`origin_required`).
    const body: unknown = await res.json().catch(() => null);
    const code =
      body !== null && typeof body === "object" && "error" in body
        ? body.error
        : undefined;
    const kept =
      typeof code === "string" && SINK_ERROR_CODE_RE.test(code)
        ? ` ${code}`
        : "";
    return {
      kind: "rejected",
      error: `sink rejected the row (HTTP ${status}${kept})`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: "config-error",
      error: `sink refused the credential (HTTP ${status})`,
    };
  }
  if (status === 404) {
    // An older gateway without the route: keep the rows pending until it ships.
    return { kind: "config-error", error: "sink route not found (HTTP 404)" };
  }
  return {
    kind: "retryable",
    error: `sink answered HTTP ${status}`,
    retryAfterMs: retryAfterMs(res),
    status,
  };
}

function toOutcome(result: SinkForwardResult): FeedbackForwardOutcome {
  return result.kind === "forwarded"
    ? { kind: "forwarded" }
    : { kind: result.kind, error: result.error };
}

/**
 * Report one rejected row (issue #5800 R1): an `error` under
 * {@link FEEDBACK_SINK_LOG_CATEGORY} naming the row id and the reason, never the
 * description, the submitter, the metadata or the token. Never throws.
 */
function reportRejectedRow(
  errorLogger: ErrorLogger | null | undefined,
  row: StoredFeedback,
  reason: string
): void {
  if (!errorLogger) {
    console.error(`[feedback-sink] rejected ${row.id}: ${reason}`);
    return;
  }
  try {
    errorLogger.error(`feedback sink rejected a row: ${reason}`, {
      category: FEEDBACK_SINK_LOG_CATEGORY,
      namespace: row.namespace,
      context: { feedbackId: row.id, reason },
    });
  } catch (err) {
    console.error(
      `[feedback-sink] ErrorLogger failed to report the rejected row ${row.id}: ${errorName(err)}`
    );
  }
}

/**
 * Forward one stored row and record the outcome on it. Never throws. A rejected
 * row is reported once, by the sender whose outcome changed the row (#5800 R5).
 */
export async function forwardRow(
  store: Store,
  config: FeedbackSinkConfig,
  row: StoredFeedback,
  fetchImpl: typeof fetch = fetch,
  errorLogger?: ErrorLogger | null
): Promise<SinkForwardResult> {
  let result: SinkForwardResult;
  const built = buildSinkPayload(row, config);
  if (!built.ok) {
    result = { kind: "rejected", error: built.error };
  } else {
    result = await forwardToSink(built.payload, config, fetchImpl);
  }
  let changed = false;
  try {
    changed = store.feedback.markForwarded(row.id, toOutcome(result));
  } catch (err) {
    console.error(
      `[feedback-sink] could not record the forward outcome for ${row.id}: ${errorName(err)}`
    );
  }
  if (result.kind === "rejected" && changed) {
    reportRejectedRow(errorLogger, row, result.error);
  }
  return result;
}

/**
 * The POST kick: forward one freshly persisted row once. A no-op without sink
 * config; its promise never rejects, so the caller can `void` it.
 */
export function createSinkForwardKick(
  store: Store,
  config: FeedbackSinkConfig | null,
  fetchImpl?: typeof fetch,
  errorLogger?: ErrorLogger | null
): (localRowId: string) => Promise<void> {
  return async localRowId => {
    if (config === null) return;
    try {
      const row = store.feedback.getEntry(localRowId);
      if (row === null || row.forwardState !== "pending") return;
      // The global fetch is read per kick, not when the route is built.
      await forwardRow(store, config, row, fetchImpl ?? fetch, errorLogger);
    } catch (err) {
      console.error(
        `[feedback-sink] forward kick failed for ${localRowId}: ${errorName(err)}`
      );
    }
  };
}

/** Next reconcile delay after a pass: 60 s × 2^failures, capped, honouring Retry-After. */
export function nextReconcileDelayMs(
  consecutiveFailures: number,
  retryAfter?: number
): number {
  const backoff =
    consecutiveFailures === 0
      ? SINK_RECONCILE_INTERVAL_MS
      : Math.min(
          SINK_RECONCILE_INTERVAL_MS * 2 ** consecutiveFailures,
          SINK_RECONCILE_MAX_BACKOFF_MS
        );
  return Math.min(
    Math.max(backoff, retryAfter ?? 0),
    SINK_RECONCILE_MAX_BACKOFF_MS
  );
}

/**
 * One reconcile pass: send up to {@link SINK_RECONCILE_BATCH} pending rows in
 * order, stopping at the first retryable or credential failure (the rest wait for
 * the next pass). A rejected row is recorded and does not block the next one.
 * Never throws — a gateway outage is data, not a loop fault.
 */
export async function reconcileSinkOnce(
  store: Store,
  config: FeedbackSinkConfig,
  fetchImpl: typeof fetch = fetch,
  errorLogger?: ErrorLogger | null
): Promise<{
  ok: boolean;
  sent: number;
  retryAfterMs?: number;
  /** Why the pass stopped, whenever `ok` is false (#5795). */
  failure?: { kind: SinkFailureKind; error: string };
}> {
  let sent = 0;
  try {
    for (const row of store.feedback.getUnforwarded(SINK_RECONCILE_BATCH)) {
      const result = await forwardRow(
        store,
        config,
        row,
        fetchImpl,
        errorLogger
      );
      if (result.kind === "forwarded") sent += 1;
      if (result.kind === "retryable" || result.kind === "config-error") {
        console.warn(`[feedback-sink] reconcile paused: ${result.error}`);
        return {
          ok: false,
          sent,
          retryAfterMs:
            result.kind === "retryable" ? result.retryAfterMs : undefined,
          failure: {
            kind:
              result.kind === "config-error"
                ? "config-error"
                : result.status === 429
                  ? "throttled"
                  : "retryable",
            error: result.error,
          },
        };
      }
    }
    return { ok: true, sent };
  } catch (err) {
    const error = `reconcile pass failed (${errorName(err)})`;
    console.error(`[feedback-sink] ${error}`);
    return { ok: false, sent, failure: { kind: "exception", error } };
  }
}

/**
 * One error-level entry for a failing reconcile loop (#5795 R3). Returns whether
 * it was written: false when the limiter dropped it or the logger threw. Never
 * throws.
 */
function reportSinkFailing(
  errorLogger: ErrorLogger | null | undefined,
  failure: { kind: SinkFailureKind; error: string },
  consecutiveFailures: number
): boolean {
  const message = `feedback sink reconcile failing: ${failure.error}`;
  if (!errorLogger) {
    console.error(`[feedback-sink] ${message}`);
    return true;
  }
  try {
    return errorLogger.log("error", message, {
      category: FEEDBACK_SINK_LOG_CATEGORY,
      context: {
        kind: failure.kind,
        consecutiveFailures,
        error: failure.error,
      },
    });
  } catch (err) {
    console.error(
      `[feedback-sink] ErrorLogger failed to report the failing reconcile: ${errorName(err)}`
    );
    return false;
  }
}

/**
 * One info line when a failing reconcile loop passes healthy again (#5795 R3).
 * Returns whether it was written: false when the limiter dropped it or the
 * logger threw. Never throws.
 */
function reportSinkRecovered(
  errorLogger: ErrorLogger | null | undefined,
  failingPasses: number
): boolean {
  const message = `feedback sink reconcile recovered after ${failingPasses} failing pass(es)`;
  if (!errorLogger) {
    console.log(`[feedback-sink] ${message}`);
    return true;
  }
  try {
    return errorLogger.log("info", message, {
      category: FEEDBACK_SINK_LOG_CATEGORY,
    });
  } catch (err) {
    console.error(
      `[feedback-sink] ErrorLogger failed to report the recovery: ${errorName(err)}`
    );
    return false;
  }
}

/**
 * Start-of-life wiring for the reconciler: `null` (no loop, no query) without
 * sink config. With `HAPI_FEEDBACK_SINK_BACKFILL` truthy it first requeues the
 * legacy rows (the operator's one-shot backfill of history); with
 * `HAPI_FEEDBACK_SINK_REQUEUE_REJECTED` truthy it first returns every rejected row
 * to pending (the operator's one-shot retry after a fix, issue #5800). Set either
 * for one restart, then remove it.
 */
export function startSinkReconciler(opts: {
  store: Store;
  sinkConfig: FeedbackSinkConfig | null;
  node: string;
  registry: JobRegistry;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /**
   * Issues #5800, #5795: where rejected rows and failing passes are reported (a
   * console line without one).
   */
  errorLogger?: ErrorLogger | null;
  /** Injectable clock for the 24 h re-log (#5795); defaults to `Date.now`. */
  now?: () => number;
  /**
   * Is this instance a customer's VM (#5795 R9, the operator's answer)? There a
   * failing pass is logged but the row stays OK: the tick reports no degraded
   * outcome. Read on each failing pass; defaults to `isTenantVm`.
   */
  tenantVm?: () => boolean;
}): SupervisedLoop | null {
  const config = opts.sinkConfig;
  if (config === null) return null;
  const env = opts.env ?? process.env;
  if (isEnvFlagTruthy(env.HAPI_FEEDBACK_SINK_BACKFILL)) {
    try {
      const requeued = opts.store.feedback.requeueLegacyRows();
      console.log(
        `[feedback-sink] HAPI_FEEDBACK_SINK_BACKFILL: requeued ${requeued} legacy row(s)`
      );
    } catch (err) {
      console.error(
        `[feedback-sink] backfill requeue failed: ${errorName(err)}`
      );
    }
  }
  if (isEnvFlagTruthy(env.HAPI_FEEDBACK_SINK_REQUEUE_REJECTED)) {
    try {
      const requeued = opts.store.feedback.requeueRejectedRows();
      console.log(
        `[feedback-sink] HAPI_FEEDBACK_SINK_REQUEUE_REJECTED: requeued ${requeued} rejected row(s)`
      );
    } catch (err) {
      console.error(
        `[feedback-sink] rejected-row requeue failed: ${errorName(err)}`
      );
    }
  }
  let failures = 0;
  let delay = SINK_RECONCILE_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const tenantVm = opts.tenantVm ?? isTenantVm;
  // #5795: the failure kind last logged (null = not logged as failing), when,
  // and how many failing passes this outage has had.
  let failingKind: SinkFailureKind | null = null;
  let failingPasses = 0;
  let lastLoggedAt = 0;
  return new SupervisedLoop({
    name: "feedback-sink-reconcile",
    node: opts.node,
    intervalMs: SINK_RECONCILE_INTERVAL_MS,
    getIntervalMs: () => delay,
    registry: opts.registry,
    tick: async (): Promise<TickOutcome | undefined> => {
      const pass = await reconcileSinkOnce(
        opts.store,
        config,
        opts.fetchImpl,
        opts.errorLogger
      );
      failures = pass.ok ? 0 : failures + 1;
      delay = nextReconcileDelayMs(failures, pass.retryAfterMs);
      // #5795 D3: a failing pass forwarded nothing and stopped on a failure; a
      // partial, all-rejected or empty pass is healthy for the loop.
      const failure = !pass.ok && pass.sent === 0 ? pass.failure : undefined;
      if (failure === undefined) {
        // One recovery line per logged failure: a line the limiter dropped
        // stays pending, so the next healthy pass writes it.
        if (
          failingKind === null ||
          reportSinkRecovered(opts.errorLogger, failingPasses)
        ) {
          failingKind = null;
          failingPasses = 0;
        }
        return undefined;
      }
      failingPasses += 1;
      const at = now();
      if (
        failingKind === null ||
        failure.kind !== failingKind ||
        at - lastLoggedAt >= SINK_FAILING_RELOG_MS
      ) {
        // Recorded only when written, so an entry the limiter dropped is
        // written on the next failing pass.
        if (reportSinkFailing(opts.errorLogger, failure, failures)) {
          failingKind = failure.kind;
          lastLoggedAt = at;
        }
      }
      // #5795 R9: the one decision point. On a customer's VM the row stays OK
      // with no cause; the failure is in that VM's error log only.
      return tenantVm() ? undefined : { degraded: failure.error };
    },
  });
}
