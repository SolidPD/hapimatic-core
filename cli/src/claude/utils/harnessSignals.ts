// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Harness signals, the thin CLI half (issue #6550, epic #6545 Sub E).
 *
 * The launchers detect three raw signals and post them to their own node's
 * server (`POST /cli/sessions/:id/harness-signals`), which is the one authority
 * that dedupes, counts the compaction storm and raises the notice:
 *   - Claude Code's stderr marker for a model it does not recognize (SDK only);
 *   - a `system.init` model other than the one the session was launched with
 *     (SDK only);
 *   - a `compact_boundary` record (all three launchers).
 *
 * Everything here is pure or injected, and the reporter never throws and never
 * awaits on the caller's path, so a failure to post never disturbs the session
 * (R10).
 */
import {
  COMPACTION_SIGNAL_MAX_RECENT,
  COMPACTION_STORM_DEFAULT_WINDOW_MS,
  HARNESS_MODEL_ID_PATTERN,
  UNRECOGNIZED_MODEL_MARKER,
  type HarnessCompaction,
  type HarnessSignal,
} from "@hapi/protocol";

/**
 * Finds Claude Code's unrecognized-model marker anywhere in a line (a bare
 * stderr line, or a debug-log line that starts with a time and a level) and
 * reads `model` and `query_source` from the JSON after it.
 */
export function parseUnrecognizedModelLine(
  line: string
): { model: string; querySource: string | null } | null {
  const index = line.indexOf(UNRECOGNIZED_MODEL_MARKER);
  if (index < 0) return null;
  const rest = line.slice(index + UNRECOGNIZED_MODEL_MARKER.length);
  const start = rest.indexOf("{");
  const end = rest.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rest.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const model = record.model;
  if (typeof model !== "string" || !HARNESS_MODEL_ID_PATTERN.test(model)) {
    return null;
  }
  const source = record.query_source;
  return {
    model,
    querySource:
      typeof source === "string" && source.length > 0 && source.length <= 64
        ? source
        : null,
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Reads a `compact_boundary` record in either shape, or returns null:
 *   - SDK: `{type:"system", subtype:"compact_boundary", uuid,
 *     compact_metadata:{trigger, pre_tokens, post_tokens?}}`, no timestamp, so
 *     `at` is the receipt time;
 *   - transcript: `{..., timestamp, compactMetadata:{trigger, preTokens, postTokens}}`.
 * A sidechain record (`isSidechain`) and an SDK frame with a non-empty
 * `parent_tool_use_id` are not the session's own compaction (R5).
 */
export function normalizeCompactBoundary(
  msg: unknown,
  receivedAt: number
): HarnessCompaction | null {
  if (!msg || typeof msg !== "object") return null;
  const record = msg as Record<string, unknown>;
  if (record.type !== "system" || record.subtype !== "compact_boundary") {
    return null;
  }
  if (record.isSidechain === true) return null;
  if (
    typeof record.parent_tool_use_id === "string" &&
    record.parent_tool_use_id.length > 0
  ) {
    return null;
  }
  const sdkMeta = record.compact_metadata;
  const transcriptMeta = record.compactMetadata;
  let trigger: unknown;
  let preTokens: number | undefined;
  let postTokens: number | undefined;
  let at = receivedAt;
  if (sdkMeta && typeof sdkMeta === "object") {
    const meta = sdkMeta as Record<string, unknown>;
    trigger = meta.trigger;
    preTokens = nonNegativeInt(meta.pre_tokens);
    postTokens = nonNegativeInt(meta.post_tokens);
  } else if (transcriptMeta && typeof transcriptMeta === "object") {
    const meta = transcriptMeta as Record<string, unknown>;
    trigger = meta.trigger;
    preTokens = nonNegativeInt(meta.preTokens);
    postTokens = nonNegativeInt(meta.postTokens);
    const stamped =
      typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (Number.isFinite(stamped)) at = stamped;
  } else {
    return null;
  }
  if (trigger !== "auto" && trigger !== "manual") return null;
  const out: HarnessCompaction = { at: Math.trunc(at), trigger };
  if (
    typeof record.uuid === "string" &&
    record.uuid.length > 0 &&
    record.uuid.length <= 64
  ) {
    out.uuid = record.uuid;
  }
  if (preTokens !== undefined) out.preTokens = preTokens;
  if (postTokens !== undefined) out.postTokens = postTokens;
  return out;
}

function stripOneM(model: string | null | undefined): string | null {
  if (typeof model !== "string") return null;
  const bare = model.replace(/\[1m\]/gi, "").trim();
  return bare.length > 0 ? bare : null;
}

/**
 * The R7 rule for an SDK `system.init`: a mismatch only when the session was
 * launched on an explicit `claude-` id and the init's model (bare, `[1m]`
 * stripped) equals none of the launch model, the last model a `set_model`
 * succeeded with and a `set_model` target still in flight, and is not the
 * configured fallback model. An alias or Default launch never fires. An alias
 * `set_model` target matches by family word; one with none is not judged (F3).
 */
export function classifyInitModelMismatch(
  launchModel: string | null | undefined,
  lastSetModel: string | null | undefined,
  inflightModel: string | null | undefined,
  initModel: string | null | undefined,
  fallbackModel: string | null | undefined,
  logDebug?: (message: string) => void
): { launched: string; reported: string } | null {
  const launched = stripOneM(launchModel);
  const reported = stripOneM(initModel);
  if (!launched || !reported || !launched.startsWith("claude-")) return null;
  if (
    !HARNESS_MODEL_ID_PATTERN.test(launched) ||
    !HARNESS_MODEL_ID_PATTERN.test(reported)
  ) {
    return null;
  }
  const accepted = [
    launched,
    stripOneM(lastSetModel),
    stripOneM(inflightModel),
  ];
  if (accepted.includes(reported)) return null;
  if (stripOneM(fallbackModel) === reported) return null;
  const reportedWords = reported.toLowerCase().split("-");
  for (const target of [lastSetModel, inflightModel]) {
    if (typeof target !== "string" || target.startsWith("claude-")) continue;
    const family = aliasFamily(target);
    if (family === null) {
      logDebug?.(
        `[harness-signals] model-mismatch check skipped: the alias ${target} carries no family word`
      );
      return null;
    }
    if (reportedWords.includes(family)) return null;
  }
  return { launched, reported };
}

/** An alias's family word, its `[...]` window suffix set aside (AD-1, F3). */
function aliasFamily(alias: string): string | null {
  const bare = alias.toLowerCase().replace(/\[[^[\]]*\]$/, "");
  return ["opus", "sonnet", "haiku", "fable"].includes(bare) ? bare : null;
}

export type HarnessSignalPostResult = { status: number; code?: string };

/** Retry delays for a post that failed with status 0 or a 5xx (R10). */
export const HARNESS_SIGNAL_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

/** FR-1: the error-log category of a signal the reporter gave up on. */
export const HARNESS_SIGNAL_LOST_CATEGORY = "harness-signal-lost";

export type HarnessSignalReporterOptions = {
  post: (body: HarnessSignal) => Promise<HarnessSignalPostResult>;
  launcher: "sdk" | "pty" | "tmux";
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => void;
  logDebug?: (message: string) => void;
  /**
   * FR-1: one loud line, naming the lost notice, when the last retry fails
   * (the launchers send it to the session log and the error log). Defaults to
   * `logDebug` with an `[ERROR]` prefix, never to nothing.
   */
  reportLost?: (message: string, severity: "error" | "warn") => void;
};

/** FR-1: what a lost signal would have shown, in one line. */
export function describeLostSignal(
  body: HarnessSignal,
  tries: number,
  status: number
): string {
  const what =
    body.kind === "unrecognized-model"
      ? `the unrecognized-model notice for model ${body.model}${body.querySource ? ` (query source: ${body.querySource})` : ""}`
      : body.kind === "model-mismatch"
        ? `the model-mismatch notice (launched ${body.launchedModel}, reported ${body.reportedModel})`
        : `a compaction signal (${body.compactions.length} recent automatic compactions)`;
  return `[harness-signals] LOST: ${what} was not delivered after ${tries} tries (last status ${status}); the session shows no notice for it`;
}

/**
 * One reporter per launcher instance (outside the per-launch detector reset, so
 * once-per-session survives a crash-restart). Dedupes identical model bodies
 * per process (a model body counts as sent only on 202), keeps the last few
 * auto compactions and re-sends them with every compaction signal, retries a
 * status 0 or 5xx three times, and stops posting for the process only on a
 * 404 that does not carry `code: "session_not_found"` (the route is missing).
 */
export class HarnessSignalReporter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => void;
  private readonly logDebug: (message: string) => void;
  private readonly reportLost: (
    message: string,
    severity: "error" | "warn"
  ) => void;
  private readonly sentModelBodies = new Set<string>();
  private readonly pendingModelBodies = new Set<string>();
  private recent: HarnessCompaction[] = [];
  private stopped = false;

  constructor(private readonly options: HarnessSignalReporterOptions) {
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref?.();
      });
    this.logDebug = options.logDebug ?? (() => {});
    this.reportLost =
      options.reportLost ?? (message => this.logDebug(`[ERROR] ${message}`));
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** The SDK stream tap: a raw `system` frame may be a compact_boundary. */
  observeSdkMessage(message: { type?: unknown }): void {
    this.safely(() => {
      if (message.type !== "system") return;
      this.reportCompaction(normalizeCompactBoundary(message, this.now()));
    });
  }

  /** The two `claudeRemote` callbacks: the stderr marker and the mismatch. */
  queryCallbacks(): {
    onUnrecognizedModel: (model: string, querySource: string | null) => void;
    onModelMismatch: (launched: string, reported: string) => void;
  } {
    return {
      onUnrecognizedModel: (model, querySource) =>
        this.reportUnrecognizedModel(model, querySource),
      onModelMismatch: (launched, reported) =>
        this.reportModelMismatch(launched, reported),
    };
  }

  reportUnrecognizedModel(model: string, querySource: string | null): void {
    this.safely(() => {
      const body: HarnessSignal = {
        kind: "unrecognized-model",
        model,
        ...(querySource ? { querySource } : {}),
        launcher: this.options.launcher,
      };
      this.sendModelBody(body);
    });
  }

  reportModelMismatch(launched: string, reported: string): void {
    this.safely(() => {
      this.sendModelBody({
        kind: "model-mismatch",
        launchedModel: launched,
        reportedModel: reported,
        launcher: this.options.launcher,
      });
    });
  }

  reportCompaction(compaction: HarnessCompaction | null): void {
    this.safely(() => {
      if (!compaction || compaction.trigger !== "auto") return;
      const now = this.now();
      const floor = now - COMPACTION_STORM_DEFAULT_WINDOW_MS;
      // A --fork-session copy or a re-read from byte 0 replays old history.
      if (compaction.at < floor) return;
      this.recent = this.recent.filter(c => c.at >= floor);
      const duplicate = this.recent.some(c =>
        compaction.uuid !== undefined
          ? c.uuid === compaction.uuid
          : c.uuid === undefined && c.at === compaction.at
      );
      if (duplicate) return;
      this.recent.push(compaction);
      this.recent.sort((a, b) => a.at - b.at);
      if (this.recent.length > COMPACTION_SIGNAL_MAX_RECENT) {
        this.recent = this.recent.slice(-COMPACTION_SIGNAL_MAX_RECENT);
      }
      this.send(
        {
          kind: "compaction",
          compactions: [...this.recent],
          launcher: this.options.launcher,
        },
        0,
        null
      );
    });
  }

  private sendModelBody(body: HarnessSignal): void {
    const key = JSON.stringify(body);
    if (this.sentModelBodies.has(key) || this.pendingModelBodies.has(key)) {
      return;
    }
    this.pendingModelBodies.add(key);
    this.send(body, 0, key);
  }

  private send(body: HarnessSignal, attempt: number, modelKey: string | null) {
    if (this.stopped) {
      if (modelKey) this.pendingModelBodies.delete(modelKey);
      return;
    }
    let promise: Promise<HarnessSignalPostResult>;
    try {
      promise = this.options.post(body);
    } catch {
      promise = Promise.resolve({ status: 0 });
    }
    void promise
      .catch(() => ({ status: 0 }) as HarnessSignalPostResult)
      .then(result => this.onResult(body, attempt, modelKey, result))
      .catch(() => {});
  }

  private onResult(
    body: HarnessSignal,
    attempt: number,
    modelKey: string | null,
    result: HarnessSignalPostResult
  ): void {
    const { status } = result;
    if (status === 202 || (status >= 200 && status < 300)) {
      if (modelKey) {
        this.pendingModelBodies.delete(modelKey);
        if (status === 202) this.sentModelBodies.add(modelKey);
      }
      return;
    }
    if (status === 404) {
      if (modelKey) this.pendingModelBodies.delete(modelKey);
      if (result.code === "session_not_found") return;
      if (!this.stopped) {
        this.stopped = true;
        this.logDebug(
          "[harness-signals] the server has no harness-signals route (404); posting stops for this process"
        );
      }
      return;
    }
    if (status === 0 || status >= 500) {
      const delay = HARNESS_SIGNAL_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) {
        this.setTimer(() => this.send(body, attempt + 1, modelKey), delay);
        return;
      }
      // FR-1: never silent; a lost model notice is an error, a compaction a warn.
      this.reportLost(
        describeLostSignal(body, attempt + 1, status),
        body.kind === "compaction" ? "warn" : "error"
      );
    }
    if (modelKey) this.pendingModelBodies.delete(modelKey);
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.logDebug(
        `[harness-signals] reporter error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
