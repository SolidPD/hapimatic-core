// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Codex native (ChatGPT-token) model catalog + reasoning-effort vocabulary
 * (issue #3348, epic #3345 model-axis parity).
 *
 * The CHATGPT-AUTH codex path (NOT the OpenRouter gateway path — that stays the
 * `openrouter` catalog). When a codex session authenticates with a ChatGPT
 * subscription (no OpenRouter key), the selected model + reasoning effort are
 * baked into `CODEX_HOME/config.toml` at spawn (`model = "..."` /
 * `model_reasoning_effort = "..."`) on BOTH spawn paths (direct + tmux).
 *
 * A CURATED STATIC catalog by design (like {@link ./geminiModelCatalog.ts}, unlike
 * the live Claude catalog). The values below were read from the INSTALLED codex
 * binary's own model cache — `$CODEX_HOME/models_cache.json` (the bound OpenAI
 * account's folder), codex-cli 0.167.0, fetched 2026-12-28 — the authoritative
 * source, NOT guessed. A ChatGPT Plus and a ChatGPT Team account listed the same
 * models, and each id below answered a one-word turn on both (#7283).
 *
 * ⚠️ VERSION DRIFT (the directive's #3216-class caveat, CONFIRMED): the codex
 * reasoning-effort set is VERSION-DEPENDENT. The web-sourced 2026-08 note claimed
 * `minimal|low|medium|high|xhigh` with a `minimal → low` coercion; the installed
 * 0.147.0 binary's cache instead reports `low|medium|high|xhigh|max` (+ `ultra`
 * for the top models) and NO `minimal`. This file follows the INSTALLED BINARY
 * (the directive's own instruction: "verify the exact accepted set against the
 * installed codex binary"). Re-verify against `$CODEX_HOME/models_cache.json` when
 * OpenAI ships or retires a model (the list comes from the account, so it changes
 * without a codex upgrade) and update {@link CODEX_CATALOG_VERIFIED_AGAINST}.
 */
import { z } from "zod";

/**
 * Codex reasoning-effort levels — the UNION across the visible models below
 * (Astra, Sol and Terra support up to `ultra`; Luna up to `max`). This is
 * codex's OWN vocabulary and is intentionally distinct
 * from the Claude `EffortLevel` set (`shared/src/effort.ts`): codex adds `ultra`
 * and (in this binary) has no `minimal`. The per-model narrowing lives in the
 * catalog entries' `effortLevels`; this superset is the schema-validation set.
 */
export const CODEX_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

/** Zod enum over {@link CODEX_REASONING_EFFORTS} — the single wire + manifest source. */
export const CodexReasoningEffortSchema = z.enum(CODEX_REASONING_EFFORTS);

/**
 * A single ChatGPT-auth codex model as surfaced to the picker. `effortLevels` is
 * the subset of {@link CODEX_REASONING_EFFORTS} this model supports (per-model,
 * from the binary's cache) — mirrors the Claude catalog's per-model `effortLevels`,
 * so the picker disables an unsupported level for the selected model.
 */
export const CodexModelInfoSchema = z.object({
  /** Raw model id / config.toml `model` value, e.g. "gpt-6.3-astra". */
  id: z.string().min(1),
  /** Human-friendly name, e.g. "GPT-6.3 Astra". */
  displayName: z.string().min(1),
  /** Reasoning-effort levels this model supports (canonical order); [] = none. */
  effortLevels: z.array(CodexReasoningEffortSchema),
});
export type CodexModelInfo = z.infer<typeof CodexModelInfoSchema>;

/** The `verifiedAgainst` version stamp (source + binary version + date). */
export const CODEX_CATALOG_VERIFIED_AGAINST =
  "codex ChatGPT-auth models + effort set read from $CODEX_HOME/models_cache.json, codex-cli 0.167.0, fetched 2026-12-28";

/** Empty string = "Default" (codex's own default model — omit the config bake). */
export const CODEX_DEFAULT_MODEL_ID = "";
/** Display label for the Default (omit-bake) option. */
export const CODEX_DEFAULT_LABEL = "Default (ChatGPT)";

/**
 * Curated static catalog — the VISIBLE (`visibility: "list"`) ChatGPT-auth models
 * from the installed binary's cache, in the cache's own order (Codex's priority).
 * Hidden models are intentionally omitted: `gpt-reserve`, `codex-auto-review`, and
 * `gpt-5.6-sol` / `gpt-5.6-terra`, which Codex now hides in favor of
 * `gpt-6.2-sol` / `gpt-6.1-terra`. `gpt-5.5` left the cache, and Codex refuses it
 * on a ChatGPT account.
 */
export const CODEX_MODEL_CATALOG: CodexModelInfo[] = [
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6 Sol",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6 Luna",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
];

/** Title-case labels for the effort dropdown. */
export const CODEX_REASONING_EFFORT_LABELS: Record<
  CodexReasoningEffort,
  string
> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

/** The set of catalog ids (for spawn-schema membership checks). */
export const CODEX_MODEL_IDS: readonly string[] = CODEX_MODEL_CATALOG.map(
  m => m.id
);

/** True when `id` is a known codex catalog id (empty string = Default is NOT a member). */
export function isKnownCodexModelId(id: string): boolean {
  return CODEX_MODEL_IDS.includes(id);
}

/** True when `value` is one of the codex effort vocabulary's words. */
export function isCodexReasoningEffort(
  value: unknown
): value is CodexReasoningEffort {
  return (
    typeof value === "string" &&
    (CODEX_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

/**
 * Issue #3962 (R14): the efforts a codex model offers. A model the catalog does
 * not list, and no model at all (Codex picks its own), offer every catalog
 * effort, because model ids stay free strings (#7281 E13: the catalog is a
 * static, dated list, and a newer model must stay selectable).
 */
export function codexEffortsForModel(
  modelId: string | undefined
): readonly CodexReasoningEffort[] {
  const known = modelId
    ? CODEX_MODEL_CATALOG.find(m => m.id === modelId)
    : undefined;
  return known ? known.effortLevels : CODEX_REASONING_EFFORTS;
}

/**
 * Issue #3962 (R14): whether `modelId` offers `effort`. Codex does not check
 * the pair on `turn/start` (openai_models.rs, rust-v0.167.0), so the modal, the
 * hub and the runner do.
 */
export function codexEffortAllowedForModel(
  modelId: string | undefined,
  effort: string
): boolean {
  return (codexEffortsForModel(modelId) as readonly string[]).includes(effort);
}

/**
 * Issue #3962 (R14): fit `effort` to `modelId` for a model-only change. Returns
 * `effort` itself when the model offers it, else the nearest LOWER effort the
 * model offers, else the model's lowest effort, else undefined (a model with
 * no effort levels). The #6070 re-fit, for the codex vocabulary.
 */
export function refitCodexEffort(
  modelId: string | undefined,
  effort: CodexReasoningEffort
): CodexReasoningEffort | undefined {
  const offered = codexEffortsForModel(modelId);
  if (offered.includes(effort)) return effort;
  const rank = CODEX_REASONING_EFFORTS.indexOf(effort);
  const lower = offered.filter(e => CODEX_REASONING_EFFORTS.indexOf(e) < rank);
  if (lower.length > 0) return lower[lower.length - 1];
  return offered[0];
}

/** The slice of a harness manifest's `modelSelection` the rule below reads. */
export type LiveModelSelectionView = {
  switchSemantics: string;
  catalogSources: readonly { source: string; catalogId: string }[];
};

/**
 * Issue #3962 (R2): whether a session takes a live change of the codex-native
 * model and effort, read from its harness manifest (`switchSemantics: "live"`
 * on the `codex-native` catalog), never from a flavor literal, and from its
 * binding: an OpenRouter session (`gateway-key`) runs another provider, which
 * is fixed per thread (#3962 PR-3 owns OpenRouter-to-OpenRouter). Pass
 * `tryResolveHarnessManifest(flavor)?.modelSelection`.
 */
export function takesLiveCodexNativeChange(
  modelSelection: LiveModelSelectionView | undefined,
  authBindingKind: string | undefined
): boolean {
  return (
    modelSelection?.switchSemantics === "live" &&
    modelSelection.catalogSources.some(
      s => s.source === "native-catalog" && s.catalogId === "codex-native"
    ) &&
    authBindingKind !== "gateway-key"
  );
}
