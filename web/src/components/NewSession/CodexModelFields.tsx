// SPDX-License-Identifier: AGPL-3.0-only
import { FormField } from "./FormField";
import { UiSelect } from "./controls";
import {
  CODEX_MODEL_CATALOG,
  CODEX_DEFAULT_LABEL,
  CODEX_REASONING_EFFORTS,
  CODEX_REASONING_EFFORT_LABELS,
} from "@hapi/protocol/codexModelCatalog";

/**
 * Issue #3348 — the Create-Session codex ChatGPT-token model + reasoning-effort
 * row. The NON-OpenRouter codex path: the selected model + effort are baked into
 * `CODEX_HOME/config.toml` at spawn (`model` / `model_reasoning_effort`) on BOTH
 * spawn paths (direct + tmux). A curated STATIC catalog read from the installed
 * codex binary's own model cache (see `codexModelCatalog.ts`).
 *
 * Rendered by {@link ProviderModelFields} ONLY when `fields.codexModel.visible`
 * — i.e. the `codex-native` catalog binds (codex on a node WITHOUT OpenRouter
 * gateway auth; the gateway picker wins when auth is present — dual-source mutual
 * exclusion in deriveFormState). Mirrors {@link ModelEffortRow}: effort levels the
 * SELECTED model doesn't support render disabled.
 */
export function CodexModelFields(props: {
  model: string;
  effort: string;
  isDisabled: boolean;
  effortVisible: boolean;
  onModelChange: (value: string) => void;
  onEffortChange: (value: string) => void;
  /** #3962: the Session Configuration rows' own tooltips (they apply live). */
  modelTooltip?: string;
  effortTooltip?: string;
  /** #3962: a recorded model id outside the static catalog stays selectable
   *  and shown (#7281 E13: model ids are free strings). */
  extraModelId?: string;
  /** #3962: leave out "Default" (a living thread cannot go back to it). */
  hideDefaultModel?: boolean;
  /** #3962: the `ultra` option says Codex may start sub-agents. */
  ultraNote?: boolean;
  /** #3962 (A2): shown as each select's only option while the session's
   *  recorded pair is unknown, so no value is shown that it does not hold. */
  placeholder?: string;
}) {
  const selected = CODEX_MODEL_CATALOG.find(m => m.id === props.model);
  const extra =
    props.extraModelId &&
    !CODEX_MODEL_CATALOG.some(m => m.id === props.extraModelId)
      ? props.extraModelId
      : undefined;
  return (
    <div className="flex gap-2">
      <div className="min-w-0 flex-[2]">
        <FormField
          label="Model"
          tooltip={
            props.modelTooltip ??
            "The model this Codex (ChatGPT-login) session starts on. Baked into the session's Codex config at spawn; changing it recreates the session."
          }
        >
          <UiSelect
            value={props.model}
            onChange={e => props.onModelChange(e.target.value)}
            disabled={props.isDisabled}
            data-testid="codex-model-select"
          >
            {props.placeholder !== undefined ? (
              <option value="">{props.placeholder}</option>
            ) : (
              <>
                {!props.hideDefaultModel && (
                  <option value="">{CODEX_DEFAULT_LABEL}</option>
                )}
                {extra && <option value={extra}>{extra}</option>}
                {CODEX_MODEL_CATALOG.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </>
            )}
          </UiSelect>
        </FormField>
      </div>
      {props.effortVisible && (
        <div className="min-w-0 flex-1">
          <FormField
            label="Effort"
            tooltip={
              props.effortTooltip ??
              "Reasoning-effort budget (Codex model_reasoning_effort). Levels the selected model doesn't support are disabled."
            }
          >
            <UiSelect
              value={props.effort}
              onChange={e => props.onEffortChange(e.target.value)}
              disabled={props.isDisabled}
              data-testid="codex-effort-select"
            >
              <option value="">{props.placeholder ?? "Default"}</option>
              {props.placeholder === undefined &&
                CODEX_REASONING_EFFORTS.map(level => {
                  // Permissive when no specific model is chosen; otherwise gate by
                  // the selected model's supported levels (mirrors ModelEffortRow).
                  const supported =
                    !selected || selected.effortLevels.includes(level);
                  return (
                    <option key={level} value={level} disabled={!supported}>
                      {CODEX_REASONING_EFFORT_LABELS[level]}
                      {props.ultraNote && level === "ultra"
                        ? " (Codex may start sub-agents)"
                        : ""}
                    </option>
                  );
                })}
            </UiSelect>
          </FormField>
        </div>
      )}
    </div>
  );
}
