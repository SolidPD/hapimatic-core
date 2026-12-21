// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #3962 PR-1: a living Codex session's native (ChatGPT-sign-in) model and
 * reasoning effort, changed in place.
 *
 * Codex's app-server takes `model` and `effort` on `turn/start` "for this turn
 * and subsequent turns", so the change needs no restart: the hub forwards the
 * two fields through the runner's `set-session-config`, and the runner applies
 * them from the next turn. This module is the hub's half, kept out of
 * `sessionLifecycleOps.ts` (at its line cap) and away from the Claude restart
 * path (the "Model restart is Claude-only" gate):
 *
 * - which session may take the change is read from its harness manifest
 *   (`takesLiveCodexNativeChange`, R2), and the model and effort pair is checked
 *   against the static catalog (R14; an id outside it offers every effort);
 * - a change counts as applied only when the runner's reply names each native
 *   field it was sent (R13). A runner started before #3962 replies with the
 *   permission mode alone, so it is answered `runner_too_old` and the session's
 *   record is left as it was;
 * - a disconnected session stages the pair into its record, and the next start
 *   seeds the runner from it (R5);
 * - a proxied change is checked the same way on the hub (R6): a 2xx whose
 *   `applied` lacks a field, or an owning node too old to know the fields, is
 *   `native_config_unsupported`, never a silent success.
 *
 * The named refusals are `NativeConfigError`s carrying a `code`, which the
 * session mutation result and the routes pass on as a field; the message is
 * plain words and never parsed.
 */
import {
  codexEffortAllowedForModel,
  codexEffortsForModel,
  isCodexReasoningEffort,
  refitCodexEffort,
  takesLiveCodexNativeChange,
  tryResolveHarnessManifest,
} from "@hapi/protocol";
import {
  NativeSessionConfigAppliedSchema,
  type ApplySessionConfig,
  type Metadata,
  type NativeSessionConfigApplied,
} from "@hapi/protocol/schemas";
import type { SessionCache } from "./sessionCache";
import type { RpcGateway } from "./rpcGateway";
import { isProtectedSeatRefusal } from "./protectedSeat";

export const RUNNER_TOO_OLD = "runner_too_old";
export const NATIVE_CONFIG_UNSUPPORTED = "native_config_unsupported";

const RUNNER_TOO_OLD_MESSAGE =
  "This Codex session started before its model could change in place: " +
  "reconnect the session once, then change its model here";
const NATIVE_CONFIG_UNSUPPORTED_MESSAGE =
  "The node that owns this session cannot change a Codex model in place " +
  "yet; update that node, or start a new session";

/** Issue #3962: a named refusal of a native change; `code` goes on the wire. */
export class NativeConfigError extends Error {
  readonly code: typeof RUNNER_TOO_OLD | typeof NATIVE_CONFIG_UNSUPPORTED;
  constructor(
    message: string,
    code: typeof RUNNER_TOO_OLD | typeof NATIVE_CONFIG_UNSUPPORTED
  ) {
    super(message);
    this.name = "NativeConfigError";
    this.code = code;
  }
}

/**
 * The session mutation result for an apply-config error on the owning node:
 * status 409, and the code of a `NativeConfigError`; a protected-seat refusal
 * keeps its own status and code (#7405 R13).
 */
export function sessionConfigErrorResult(err: unknown): {
  type: "error";
  message: string;
  status: number;
  code?: string;
} {
  if (isProtectedSeatRefusal(err)) {
    return {
      type: "error",
      message: err.message,
      status: err.status,
      code: err.code,
    };
  }
  return {
    type: "error",
    message: err instanceof Error ? err.message : String(err),
    status: 409,
    ...(err instanceof NativeConfigError ? { code: err.code } : {}),
  };
}

/** The two native fields of a session config change. */
export type NativeConfigFields = Pick<
  ApplySessionConfig,
  "nativeModel" | "nativeReasoningEffort"
>;

/**
 * What applying a config change answers at each hop (#3962 L10): the
 * live-apply method, and the native set the runner or the staging path
 * applied, with any effort re-fit.
 */
export type SessionConfigApplyResult = {
  method: "sdk" | "config";
  nativeApplied?: NativeSessionConfigApplied;
};

/** The native fields of `config`, or null when it names neither. */
export function pickNativeConfig(
  config: Partial<NativeConfigFields>
): NativeConfigFields | null {
  const { nativeModel, nativeReasoningEffort } = config;
  if (nativeModel === undefined && nativeReasoningEffort === undefined) {
    return null;
  }
  return {
    ...(nativeModel !== undefined ? { nativeModel } : {}),
    ...(nativeReasoningEffort !== undefined ? { nativeReasoningEffort } : {}),
  };
}

/**
 * Why `metadata`'s session cannot take this native change, or null. R2: the
 * session's manifest must be live on the codex-native catalog and the session
 * must not run on an OpenRouter binding. R14: the effort must be one the chosen
 * model (the new one, else the recorded one) offers. A native change travels
 * alone: a Claude field beside it is refused.
 */
export function nativeConfigProblem(
  // The fields it reads: a local session's Metadata or a remote view's summary.
  metadata:
    | {
        flavor?: string | null;
        authBinding?: { kind?: string } | null;
        nativeModel?: string | null;
        gatewayModel?: string | null;
      }
    | null
    | undefined,
  config: ApplySessionConfig
): string | null {
  const flavor = metadata?.flavor ?? "claude";
  if (
    !takesLiveCodexNativeChange(
      tryResolveHarnessManifest(flavor)?.modelSelection,
      metadata?.authBinding?.kind
    )
  ) {
    return "This session's model and effort cannot change in place";
  }
  // Round 2 (A4): an OpenRouter runner bound to an OpenAI account carries that
  // account's binding (#3808), so the record's gateway model decides.
  if (metadata?.gatewayModel) {
    return `This Codex session runs on the OpenRouter model ${metadata.gatewayModel}; its model and effort cannot change in place`;
  }
  if (
    config.modelMode !== undefined ||
    config.effort !== undefined ||
    config.rawModel !== undefined
  ) {
    return "A Codex model change takes nativeModel and nativeReasoningEffort only";
  }
  const model = config.nativeModel ?? metadata?.nativeModel ?? undefined;
  const effort = config.nativeReasoningEffort;
  if (effort !== undefined && !codexEffortAllowedForModel(model, effort)) {
    return (
      `${model} does not offer the reasoning effort ${effort}; it offers ` +
      `${codexEffortsForModel(model).join(", ") || "none"}`
    );
  }
  return null;
}

/**
 * Apply a native change on the node that owns the session. A connected
 * session's runner applies it from the next turn; a disconnected one stages it
 * into the record (a model-only change re-fits an effort the model does not
 * offer, as the runner does). Throws on a refusal; `runner_too_old` when the
 * runner's reply does not name every field it was sent.
 */
export async function applyNativeSessionConfig(
  deps: { sessionCache: SessionCache; rpcGateway: RpcGateway },
  sessionId: string,
  config: ApplySessionConfig
): Promise<{ method: "config"; nativeApplied?: NativeSessionConfigApplied }> {
  const target = deps.sessionCache.getSession(sessionId);
  const problem = nativeConfigProblem(target?.metadata, config);
  if (problem) throw new Error(problem);
  const fields = pickNativeConfig(config) ?? {};

  if (target && !target.active) {
    type Refit = NonNullable<NativeSessionConfigApplied["nativeEffortRefit"]>;
    let refit = undefined as Refit | undefined;
    const ok = await deps.sessionCache.updateSessionMetadataFields(
      sessionId,
      current => {
        const next = stageNativeFields(current, fields);
        const from = current.nativeReasoningEffort;
        // R14: a model-only change that re-fitted the recorded effort says so.
        // Only a Codex effort is named (as runCodex.ts reads the record), or
        // the applied set would not parse at the hub (delta review F1).
        refit =
          fields.nativeReasoningEffort === undefined &&
          isCodexReasoningEffort(from) &&
          next.nativeReasoningEffort !== from
            ? {
                from,
                to: (next.nativeReasoningEffort ?? null) as Refit["to"],
              }
            : undefined;
        return next;
      }
    );
    if (!ok) {
      throw new Error(
        "Failed to save the configuration for the disconnected session"
      );
    }
    // The staged fields are the ones sent, written as sent (a re-fit touches
    // only an effort that was not sent), so they are what this node applied.
    // A hub proxying to this node reads `applied` (R13): without it a staged
    // change on another node would read as an old peer's refusal.
    return {
      method: "config",
      nativeApplied: {
        ...fields,
        ...(refit ? { nativeEffortRefit: refit } : {}),
      },
    };
  }

  const result = await deps.rpcGateway.requestSessionConfig(
    sessionId,
    config.permissionMode !== undefined
      ? { ...fields, permissionMode: config.permissionMode }
      : fields
  );
  const envelope = (result ?? {}) as { type?: unknown; errorMessage?: unknown };
  if (envelope.type === "error" && typeof envelope.errorMessage === "string") {
    throw new Error(envelope.errorMessage);
  }
  const applied = readAppliedNativeFields(result);
  if (!appliedNamesEveryField(applied, fields)) {
    throw new NativeConfigError(RUNNER_TOO_OLD_MESSAGE, RUNNER_TOO_OLD);
  }
  return { method: "config", nativeApplied: applied };
}

/** The runner's (or the owning node's) applied native fields, parsed. */
export function readAppliedNativeFields(
  result: unknown
): NativeSessionConfigApplied | undefined {
  if (!result || typeof result !== "object") return undefined;
  const raw =
    (result as { applied?: unknown }).applied ??
    (result as { nativeApplied?: unknown }).nativeApplied;
  const parsed = NativeSessionConfigAppliedSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A config change's success for the routes (#3962 L1, R14): the live-apply
 * method, and the applied native set with any effort re-fit when it names a
 * native field. `out` is the engine's result (`nativeApplied`) or a proxied
 * owner's reply (`applied`); an old peer's method is "config".
 */
export function sessionConfigSuccess(out: unknown): {
  type: "success";
  method: "sdk" | "config";
  applied?: NativeSessionConfigApplied;
} {
  const method =
    (out as { method?: unknown } | undefined)?.method === "sdk"
      ? "sdk"
      : "config";
  const applied = readAppliedNativeFields(out);
  const native =
    applied &&
    (applied.nativeModel !== undefined ||
      applied.nativeReasoningEffort !== undefined);
  return { type: "success", method, ...(native ? { applied } : {}) };
}

function appliedNamesEveryField(
  applied: NativeSessionConfigApplied | undefined,
  fields: NativeConfigFields
): boolean {
  if (!applied) return false;
  if (fields.nativeModel !== undefined && applied.nativeModel === undefined) {
    return false;
  }
  if (
    fields.nativeReasoningEffort !== undefined &&
    applied.nativeReasoningEffort === undefined
  ) {
    return false;
  }
  return true;
}

function stageNativeFields(
  current: Metadata,
  fields: NativeConfigFields
): Metadata {
  const next: Metadata = { ...current };
  const model = fields.nativeModel ?? current.nativeModel;
  if (fields.nativeModel !== undefined) next.nativeModel = fields.nativeModel;
  if (fields.nativeReasoningEffort !== undefined) {
    next.nativeReasoningEffort = fields.nativeReasoningEffort;
  } else if (fields.nativeModel !== undefined) {
    const from = current.nativeReasoningEffort;
    if (!isCodexReasoningEffort(from)) {
      // Round 2 (A1): the runner seeds no effort from a value outside the
      // Codex list and a model-only change leaves it out; staging drops it too.
      delete next.nativeReasoningEffort;
    } else if (!codexEffortAllowedForModel(model, from)) {
      const fitted = refitCodexEffort(model, from);
      if (fitted) next.nativeReasoningEffort = fitted;
      else delete next.nativeReasoningEffort;
    }
  }
  return next;
}

/**
 * The hub's check of a proxied native change (R6, R13): a 2xx whose `applied`
 * does not name every native field, or an owning node whose build drops the
 * fields (its schema strips them, so it answers "Invalid body"), is
 * `native_config_unsupported`; a named refusal from the owning node keeps its
 * code. Null when `config` names no native field or the proxy result needs no
 * rewrite.
 */
export function nativeProxyRefusal(
  config: ApplySessionConfig,
  result:
    | { type: "success"; data: Record<string, unknown> }
    | { type: "not-found" }
    | { type: "error"; message: string; status: number; code?: string }
): { type: "error"; message: string; status: number; code: string } | null {
  const fields = pickNativeConfig(config);
  if (!fields) return null;
  const unsupported = (status: number) => ({
    type: "error" as const,
    message: NATIVE_CONFIG_UNSUPPORTED_MESSAGE,
    status,
    code: NATIVE_CONFIG_UNSUPPORTED,
  });
  if (result.type === "success") {
    return appliedNamesEveryField(readAppliedNativeFields(result.data), fields)
      ? null
      : unsupported(409);
  }
  if (result.type !== "error") return null;
  if (
    result.code === RUNNER_TOO_OLD ||
    result.code === NATIVE_CONFIG_UNSUPPORTED
  ) {
    return { ...result, code: result.code };
  }
  if (
    result.status === 400 &&
    result.code === "invalid_request" &&
    result.message === "Invalid body"
  ) {
    return unsupported(400);
  }
  return null;
}
