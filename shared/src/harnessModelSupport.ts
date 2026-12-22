// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { stripModelTierSuffix } from "./modes";

/**
 * Harness model support (issue #6546, epic #6545): the verdict a node gives on
 * "does the Claude Code installed here know this model id", the refusal built
 * from it, and the rule for which ids are judged at all.
 *
 * The verdicts are produced only by the server
 * (`server/src/harness/modelSupportService.ts`); this file holds the shapes the
 * pickers (#6548), the session notice (#6550) and the federation surface (#6552)
 * read. Design: `docs/internal/architecture/harness-model-support.md`.
 */

/** The structured codes of a refused start or switch. */
export const HARNESS_MODEL_REFUSAL_CODES = [
  "harness_model_unsupported",
  "harness_model_unverified",
] as const;
export type HarnessModelRefusalCode =
  (typeof HARNESS_MODEL_REFUSAL_CODES)[number];

export function isHarnessModelRefusalCode(
  code: unknown
): code is HarnessModelRefusalCode {
  return (HARNESS_MODEL_REFUSAL_CODES as readonly unknown[]).includes(code);
}

/**
 * Why a verdict is not `supported`. `not_recognized` belongs to `unsupported`;
 * every other reason belongs to `unverified`:
 *   - `window_mismatch`: the recognition check does not work on this Claude
 *     Code, and the window it reports differs from the live catalog's;
 *   - `recognition_unavailable`: neither check can decide (a control was judged
 *     wrongly, or the catalog has no window to compare with);
 *   - `harness_not_found`: this node has no Claude Code binary to ask;
 *   - `probe_failed`, `probe_timeout`: the probe ran into an error or its limit
 *     (in a list, `probe_timeout` also marks an id whose probe is still going);
 *   - `option_rejected`: this Claude Code refused one of the probe's options;
 *   - `gate_off`: a list entry with nothing cached while the gate is off, when
 *     no probe runs.
 */
export const HarnessModelVerdictReasonSchema = z.enum([
  "not_recognized",
  "window_mismatch",
  "recognition_unavailable",
  "harness_not_found",
  "probe_failed",
  "probe_timeout",
  "option_rejected",
  "gate_off",
]);
export type HarnessModelVerdictReason = z.infer<
  typeof HarnessModelVerdictReasonSchema
>;

export const HarnessModelVerdictSchema = z.object({
  /** The base id that was judged: lowercase, with any `[1m]` suffix removed. */
  model: z.string(),
  verdict: z.enum(["supported", "unsupported", "unverified"]),
  /** Present on `unsupported` and `unverified`. */
  reason: HarnessModelVerdictReasonSchema.optional(),
  /** The window the harness reports for the base id, on `supported`; a pin with
   *  `[1m]` may run with a larger one. Absent when the reply held no number. */
  contextWindow: z.number().int().positive().optional(),
  /** The Claude Code version that was asked; null when it could not be read. */
  installedVersion: z.string().nullable(),
  /** Epoch ms of the probe, or of the later version read that confirmed the
   *  same Claude Code is still installed. For a list entry nothing was asked for
   *  (`gate_off`, `harness_not_found`, a probe still going) it is the time of the
   *  answer, and `installedVersion` is null. */
  checkedAt: z.number(),
});
export type HarnessModelVerdict = z.infer<typeof HarnessModelVerdictSchema>;

/** What a refusal carries beside its code and its message. */
export const HarnessModelRefusalDetailSchema = z.object({
  harnessId: z.literal("claude-code"),
  installedVersion: z.string().nullable(),
  model: z.string(),
  verdict: z.enum(["unsupported", "unverified"]),
  reason: HarnessModelVerdictReasonSchema,
  checkedAt: z.number(),
});
export type HarnessModelRefusalDetail = z.infer<
  typeof HarnessModelRefusalDetailSchema
>;

/** `GET /api/harness/model-support`: this node's verdicts for the live catalog. */
export const HarnessModelSupportResponseSchema = z.object({
  harnessId: z.literal("claude-code"),
  /** The Claude Code a start on this node runs; null when unread or not found. */
  installedVersion: z.string().nullable(),
  gate: z.object({
    enabled: z.boolean(),
    source: z.enum(["env", "settings", "default"]),
  }),
  /**
   * How verdicts are reached for the installed Claude Code: `recognition` (its
   * own warning lines), `window-parity` (those lines no longer appear, so its
   * window is compared with the catalog's), or `unavailable` (neither works, or
   * nothing was asked yet: `checkedAt` is then null).
   */
  mechanism: z.enum(["recognition", "window-parity", "unavailable"]),
  /** Epoch ms of the newest verdict in `models`; null when none is cached. */
  checkedAt: z.number().nullable(),
  models: z.array(HarnessModelVerdictSchema),
});
export type HarnessModelSupportResponse = z.infer<
  typeof HarnessModelSupportResponseSchema
>;

/** The made-up id every Claude Code must flag (measured on 2.1.312 and 2.1.321). */
export const HARNESS_MODEL_PROBE_CANARY_ID = "claude-hapimatic-canary-0-0";

/** The family name no Claude Code may flag (measured on the same two versions). */
export const HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID = "fable";

const GATED_ID = /^claude-[a-z0-9][a-z0-9.-]{0,190}$/;

/**
 * The base id to judge, or null when the value is never judged: the Default
 * model, an alias or family name (`opus`, `fable[1m]`, `opusplan`), a gateway or
 * provider spelling (`glm-4.6`, `us.anthropic.claude-...`,
 * `claude-sonnet-4-5@20250929`), an empty value, or an id longer than the
 * pattern allows.
 *
 * The context-tier suffix is removed because it hides Claude Code's warning:
 * 2.1.312 flags `claude-fable-5-2` and says nothing about `claude-fable-5-2[1m]`.
 */
export function normalizeGatedClaudeModelId(
  raw: string | null | undefined
): string | null {
  if (!raw) return null;
  const base = stripModelTierSuffix(raw.trim().toLowerCase());
  return GATED_ID.test(base) ? base : null;
}
