// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7281: the one rule set for a spawn's native model selection
 * (`nativeModelSelection`), its OpenRouter `model`, its `modelRouting` and its
 * Claude `modelMode`. Every route that accepts a spawn body calls
 * `nativeSelectionProblem` and answers 400 with the field it names, so the local
 * spawn route, the hub's federation route and the peer receiver refuse the same
 * bodies (ruling D2 of 2026-12-10).
 *
 * The rules read the flavor's harness manifest through
 * `resolveModelSelectionForFlavor`, never a `flavor === "x"` test, except
 * `modelRouting`, which only the opencode spawn path reads.
 */
import {
  type ModelMode,
  isModelModeAllowedForFlavor,
  resolveModelSelectionForFlavor,
} from "./modes";
import type { ModelRouting, NativeModelSelection } from "./schemas";
import {
  modelArgValueProblem,
  reasoningEffortArgValueProblem,
} from "./spawnArgValues";

/**
 * Node capability: this node's daemon conveys a Codex native model and reasoning
 * effort to the session on every spawn branch (#7281). A hub refuses a Codex
 * selection for a peer that does not advertise it, because an older peer drops it.
 */
export const NATIVE_SELECTION_CAPABILITY = "spawn:native-model-selection";

/**
 * The native catalog ids whose flavor takes `nativeModelSelection`: the ids the web
 * pickers bind. "Has a native catalog" is not the test: every flavor's manifest
 * declares one (claude `claude-modes`, opencode `opencode-native`).
 */
export const NATIVE_SELECTION_CATALOG_IDS: readonly string[] = [
  "codex-native",
  "gemini-native",
];

/** The native catalog whose flavor takes a reasoning effort in the selection. */
const NATIVE_EFFORT_CATALOG_ID = "codex-native";

/** The flavors whose spawn path reads `modelRouting`. */
const MODEL_ROUTING_FLAVORS: readonly string[] = ["opencode"];

export type NativeSelectionInput = {
  /** The spawn's agent flavor; absent means claude. */
  agent?: string | null;
  /** The OpenRouter (gateway) model; for codex it is always the gateway model. */
  model?: unknown;
  modelRouting?: ModelRouting | null;
  nativeModelSelection?: NativeModelSelection | null;
  modelMode?: ModelMode | null;
};

export type NativeSelectionProblem = {
  /** The request field the problem is about, e.g. `nativeModelSelection.modelId`. */
  field: string;
  error: string;
};

function trimmedOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function echo(value: string): string {
  return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
}

/** True when a selection holds a non-empty model id or effort once trimmed. */
export function nativeSelectionPresent(
  selection: NativeModelSelection | null | undefined
): boolean {
  if (!selection) return false;
  return (
    trimmedOrEmpty(selection.modelId) !== "" ||
    trimmedOrEmpty(selection.reasoningEffort) !== ""
  );
}

/** True when the flavor's native catalog is one that takes `nativeModelSelection`. */
export function flavorTakesNativeSelection(agent?: string | null): boolean {
  const catalogId = resolveModelSelectionForFlavor(
    agent ?? "claude"
  ).nativeCatalogId;
  return (
    catalogId !== undefined && NATIVE_SELECTION_CATALOG_IDS.includes(catalogId)
  );
}

/**
 * The first problem with a spawn body's model fields, or null. An empty selection
 * (no model id and no effort after the trim) is never judged.
 */
export function nativeSelectionProblem(
  input: NativeSelectionInput
): NativeSelectionProblem | null {
  const flavor = input.agent ?? "claude";

  if (
    input.modelMode != null &&
    !isModelModeAllowedForFlavor(input.modelMode, flavor)
  ) {
    return {
      field: "modelMode",
      error: `Model mode "${input.modelMode}" is not supported for a "${flavor}" session (Claude only)`,
    };
  }

  if (input.modelRouting != null && !MODEL_ROUTING_FLAVORS.includes(flavor)) {
    return {
      field: "modelRouting",
      error: `modelRouting is for an OpenCode session only, not a "${flavor}" session`,
    };
  }

  const selection = input.nativeModelSelection;
  if (!nativeSelectionPresent(selection)) return null;

  const facts = resolveModelSelectionForFlavor(flavor);
  if (!flavorTakesNativeSelection(flavor)) {
    return {
      field: "nativeModelSelection",
      error: `nativeModelSelection is for a Codex or Gemini session only, not a "${flavor}" session`,
    };
  }

  const modelId = trimmedOrEmpty(selection?.modelId);
  if (modelId) {
    const problem = modelArgValueProblem(modelId);
    if (problem) {
      return {
        field: "nativeModelSelection.modelId",
        error: `nativeModelSelection.modelId ${problem} (got ${echo(modelId)})`,
      };
    }
  }

  const effort = trimmedOrEmpty(selection?.reasoningEffort);
  if (effort) {
    const problem = reasoningEffortArgValueProblem(effort);
    if (problem) {
      return {
        field: "nativeModelSelection.reasoningEffort",
        error: `nativeModelSelection.reasoningEffort ${problem} (got ${echo(effort)})`,
      };
    }
    if (facts.nativeCatalogId !== NATIVE_EFFORT_CATALOG_ID) {
      return {
        field: "nativeModelSelection.reasoningEffort",
        error: `nativeModelSelection.reasoningEffort is for a Codex session only: a "${flavor}" session has no reasoning-effort setting`,
      };
    }
    const values = facts.reasoningEffortValues ?? [];
    if (!values.includes(effort)) {
      return {
        field: "nativeModelSelection.reasoningEffort",
        error: `nativeModelSelection.reasoningEffort ${echo(effort)} is not a Codex reasoning effort (use one of: ${values.join(", ")})`,
      };
    }
  }

  // A flavor that also routes through the OpenRouter gateway (codex) reads `model`
  // as the gateway model, and the gateway fixes the provider for the whole thread.
  if (facts.hasOpenRouterSource && trimmedOrEmpty(input.model) !== "") {
    return {
      field: "nativeModelSelection",
      error:
        "A Codex session takes either model (an OpenRouter gateway model) or nativeModelSelection (a ChatGPT-sign-in model and effort), not both",
    };
  }

  return null;
}
