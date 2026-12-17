// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from "react";
import type { ApiClient } from "@/api/client";
import { CodexModelFields } from "@/components/NewSession/CodexModelFields";
import {
  CODEX_REASONING_EFFORT_LABELS,
  codexEffortAllowedForModel,
  isCodexReasoningEffort,
  refitCodexEffort,
} from "@hapi/protocol/codexModelCatalog";

/** Issue #3962: what the Codex rows stage in the modal ("" = no pick). */
export type CodexNativeDraft = {
  model: string;
  effort: string;
  /** The effort a model change re-fitted, shown under the rows (R14). */
  refit?: { from: string; to: string };
};

/** Issue #3962 (A2): whether the rows hold the session's recorded pair. */
export type CodexRecordStatus = "ready" | "reading" | "unread";

/**
 * Issue #3962 (A2): the pair the session records. A session-list row passes a
 * SessionSummary, which carries no native pair, so a live Codex session with
 * neither field reads them from the session's detail; until it arrives (or
 * when it cannot be read) the rows show no value and take no change.
 */
export function useRecordedCodexNative(
  api: ApiClient | null,
  session: {
    id: string;
    metadata?: { nativeModel?: string; nativeReasoningEffort?: string } | null;
  },
  liveCodex: boolean
): { draft: CodexNativeDraft; status: CodexRecordStatus } {
  const namesPair =
    session.metadata?.nativeModel !== undefined ||
    session.metadata?.nativeReasoningEffort !== undefined;
  const reads = liveCodex && !namesPair;
  const [detail, setDetail] = useState<CodexNativeDraft | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!api || !reads) return;
    let current = true;
    api.getSession(session.id).then(
      ({ session: s }) => {
        if (!current) return;
        setDetail({
          model: s.metadata?.nativeModel ?? "",
          effort: s.metadata?.nativeReasoningEffort ?? "",
        });
      },
      () => {
        if (current) setFailed(true);
      }
    );
    return () => {
      current = false;
    };
  }, [api, reads, session.id]);
  const draft = detail ?? {
    model: session.metadata?.nativeModel ?? "",
    effort: session.metadata?.nativeReasoningEffort ?? "",
  };
  const status: CodexRecordStatus =
    !reads || detail ? "ready" : !api || failed ? "unread" : "reading";
  return { draft, status };
}

/**
 * Issue #3962 PR-1: Session Configuration's Model and Effort rows for a Codex
 * session whose manifest is live on the codex-native catalog. They reuse the
 * New Session form's `CodexModelFields` (one catalog) and stage the pick in the
 * modal's draft; Apply changes them in place, from the next turn. A model change
 * re-fits an effort the new model does not offer and says so; "Default" sends
 * no effort; a recorded model outside the static list stays selectable. Kept out
 * of `EditSessionParamsModal.tsx`, which sits near the 1500-line cap.
 */
export function CodexLiveModelRows(props: {
  recordedModel?: string;
  draft: CodexNativeDraft;
  disabled: boolean;
  /** A2: absent reads as "ready". */
  status?: CodexRecordStatus;
  onChange: (next: CodexNativeDraft) => void;
}) {
  const status = props.status ?? "ready";
  const { draft } = props;
  const onModelChange = (model: string) => {
    const effort = draft.effort;
    if (
      model &&
      isCodexReasoningEffort(effort) &&
      !codexEffortAllowedForModel(model, effort)
    ) {
      const fitted = refitCodexEffort(model, effort) ?? "";
      props.onChange({
        model,
        effort: fitted,
        refit: { from: effort, to: fitted },
      });
      return;
    }
    props.onChange({ model, effort });
  };
  // The modal is about 400px wide at every viewport, so Model and Effort side
  // by side (CodexModelFields' 2:1 row) clipped "Extra High" and the Ultra
  // option's text. Here only, the first child (CodexModelFields' row) stacks
  // them, each select at full width; the New Session form keeps its row.
  return (
    <div
      className="flex flex-col gap-1 [&>div:first-child]:flex-col [&>div:first-child>div]:flex-none"
      data-testid="config-codex-live-model"
    >
      <CodexModelFields
        model={draft.model}
        effort={draft.effort}
        isDisabled={props.disabled || status !== "ready"}
        placeholder={
          status === "reading"
            ? "Reading…"
            : status === "unread"
              ? "Not read"
              : undefined
        }
        effortVisible
        onModelChange={onModelChange}
        onEffortChange={effort =>
          props.onChange({ model: draft.model, effort })
        }
        modelTooltip="The model this Codex session runs on. A change applies from the next turn, in the same conversation."
        effortTooltip="Reasoning effort for the next turns. Levels the selected model does not offer are disabled; Default leaves the effort as it is."
        extraModelId={props.recordedModel}
        hideDefaultModel={Boolean(props.recordedModel)}
        ultraNote
      />
      {draft.refit && (
        <p
          className="text-xs text-[var(--app-hint)]"
          data-testid="config-codex-effort-refit"
        >
          Effort set to{" "}
          {draft.refit.to
            ? CODEX_REASONING_EFFORT_LABELS[
                draft.refit.to as keyof typeof CODEX_REASONING_EFFORT_LABELS
              ]
            : "Default"}
          : {draft.model} does not offer{" "}
          {
            CODEX_REASONING_EFFORT_LABELS[
              draft.refit.from as keyof typeof CODEX_REASONING_EFFORT_LABELS
            ]
          }
          .
        </p>
      )}
      <p
        className="text-xs text-[var(--app-hint)]"
        data-testid="config-codex-live-note"
      >
        {status === "unread"
          ? "Could not read this session's model and effort; close and reopen this dialog to change them."
          : "Applies from the next turn. A change to another model family makes Codex summarize the earlier conversation first; on an older Codex the thread restarts with its history."}
      </p>
    </div>
  );
}
