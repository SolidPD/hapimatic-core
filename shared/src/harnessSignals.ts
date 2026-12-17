// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

// Harness signals (issue #6550, epic #6545 Sub E). The wire contract a CLI
// launcher posts to its own node's server at `POST /cli/sessions/:id/harness-signals`:
// Claude Code says it does not recognize the session's model, Claude Code started
// on a model other than the one asked for, or the session compacted. The server
// (SyncEngine.handleHarnessSignal) is the one authority that dedupes, counts the
// compaction storm, writes the error-log row, the chat notice and the notification.
//
// The schema is `.strict()` because it is our own wire format: an unknown key is a
// sender bug, not a forward-compatible field.

/** The stderr marker Claude Code writes for a model it does not recognize. */
export const UNRECOGNIZED_MODEL_MARKER = "[claude-code:unrecognized_model]";

/** Storm defaults. Keep equal to loop-cron's COMPACTION_STORM_COUNT / _WINDOW_S. */
export const COMPACTION_STORM_DEFAULT_COUNT = 2;
export const COMPACTION_STORM_DEFAULT_WINDOW_MS = 600_000;
/** The most recent auto compactions a launcher re-sends with every signal. */
export const COMPACTION_SIGNAL_MAX_RECENT = 5;
/** At most this many distinct model keys per session raise a model notice (R12). */
export const HARNESS_MODEL_KEYS_PER_SESSION_MAX = 5;

/** Server env names: two thresholds and three kill switches (R6). */
export const HARNESS_ENV_COMPACTION_STORM_COUNT = "HAPI_COMPACTION_STORM_COUNT";
export const HARNESS_ENV_COMPACTION_STORM_WINDOW_MS =
  "HAPI_COMPACTION_STORM_WINDOW_MS";
export const HARNESS_ENV_UNRECOGNIZED_MODEL_ALERT =
  "HAPI_UNRECOGNIZED_MODEL_ALERT";
export const HARNESS_ENV_MODEL_MISMATCH_ALERT = "HAPI_MODEL_MISMATCH_ALERT";
export const HARNESS_ENV_COMPACTION_STORM_ALERT = "HAPI_COMPACTION_STORM_ALERT";

/** A plain model id: no spaces, no markup (R12). */
export const HARNESS_MODEL_ID_PATTERN = /^[A-Za-z0-9._:/[\]-]{1,200}$/;

const ModelIdSchema = z.string().regex(HARNESS_MODEL_ID_PATTERN);
const LauncherSchema = z.enum(["sdk", "pty", "tmux"]);

export const HarnessCompactionSchema = z
  .object({
    uuid: z.string().max(64).optional(),
    at: z.number().int(),
    trigger: z.enum(["auto", "manual"]),
    preTokens: z.number().int().min(0).optional(),
    postTokens: z.number().int().min(0).optional(),
  })
  .strict();
export type HarnessCompaction = z.infer<typeof HarnessCompactionSchema>;

export const HarnessSignalSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("unrecognized-model"),
      model: ModelIdSchema,
      querySource: z.string().max(64).optional(),
      launcher: LauncherSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("model-mismatch"),
      launchedModel: ModelIdSchema,
      reportedModel: ModelIdSchema,
      launcher: LauncherSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("compaction"),
      compactions: z
        .array(HarnessCompactionSchema)
        .min(1)
        .max(COMPACTION_SIGNAL_MAX_RECENT),
      launcher: LauncherSchema.optional(),
    })
    .strict(),
]);
export type HarnessSignal = z.infer<typeof HarnessSignalSchema>;
export type HarnessSignalKind = HarnessSignal["kind"];

/** The one place the unrecognized-model wording lives (D4). */
export const UNRECOGNIZED_MODEL_NOTICE_TEMPLATE =
  "Claude Code on this node does not recognize model <id>; its context meter and window limits for this model may be wrong; update the CLI harness.";

/** The one place the model-mismatch wording lives. */
export const MODEL_MISMATCH_NOTICE_TEMPLATE =
  "Claude Code started this session on <reported> although <launched> was asked for; check the session's model setting.";

export function formatUnrecognizedModelNotice(model: string): string {
  return UNRECOGNIZED_MODEL_NOTICE_TEMPLATE.replace("<id>", model);
}

export function formatModelMismatchNotice(
  launched: string,
  reported: string
): string {
  return MODEL_MISMATCH_NOTICE_TEMPLATE.replace("<reported>", reported).replace(
    "<launched>",
    launched
  );
}
