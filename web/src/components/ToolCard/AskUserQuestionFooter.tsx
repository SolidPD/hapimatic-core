// SPDX-License-Identifier: AGPL-3.0-only
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "@/api/client";
import type { ChatToolCall } from "@/chat/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  isAskUserQuestionToolName,
  parseAskUserQuestionInput,
  type AskUserQuestionQuestion,
} from "@/components/ToolCard/askUserQuestion";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/hooks/usePlatform";
import { Spinner } from "@/components/Spinner";
import { keepTyped, readTyped } from "@/lib/typedDrafts";

function SelectionMark(props: { checked: boolean; mode: "single" | "multi" }) {
  // U+FE0E asks for the text form of the tick. Without it, a phone or a desktop
  // with an emoji font draws a coloured emoji, which ignores the text colour.
  // WebKit heeds it only when the font list names no emoji font, and the app's
  // list does, so the mark has a list of its own.
  const mark =
    props.mode === "multi"
      ? props.checked
        ? "☑\uFE0E"
        : "☐"
      : props.checked
        ? "●"
        : "○";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-0.5 w-4 shrink-0 text-center font-[family-name:ui-sans-serif,system-ui,sans-serif]",
        props.checked
          ? "text-[var(--palette-accent-fg)]"
          : "text-[var(--app-hint)]"
      )}
    >
      {mark}
    </span>
  );
}

function OptionRow(props: {
  checked: boolean;
  mode: "single" | "multi";
  disabled: boolean;
  title: string;
  description?: string | null;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      // A single answer cannot be pressed off again, so it is a radio. Tab moves
      // between the answers, as in the Settings radio rows.
      role={props.mode === "multi" ? "checkbox" : "radio"}
      aria-checked={props.checked}
      variant="ghost"
      className={cn(
        // Full-width row: ghost + convert-with-overrides norm. h-auto/font-normal/
        // whitespace-normal cancel the base control-height/font-medium/nowrap;
        // items-start + justify-start keep the original top-aligned left layout;
        // the row owns its rest, hover and checked backgrounds.
        "flex h-auto w-full items-start justify-start gap-2 whitespace-normal rounded-md px-2 py-2 text-left text-sm font-normal",
        // A checked row has the accent fill, so that it differs from a hovered
        // one. It undoes three shared Button defaults (#7432): the ghost
        // hover would cover the fill, the 50% disabled fade would make the
        // answer hard to read while it is sent, and the focus ring has the
        // fill's own colour, so it is drawn 2px away from it.
        props.checked
          ? "bg-[var(--app-link)] hover:bg-[var(--app-link)] hover:opacity-90 disabled:opacity-100 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--app-bg)]"
          : "hover:bg-[var(--app-subtle-bg)]"
      )}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <SelectionMark checked={props.checked} mode={props.mode} />
      <span className="min-w-0 flex-1">
        <div
          className={cn(
            "font-medium break-words",
            props.checked
              ? "text-[var(--palette-accent-fg)]"
              : "text-[var(--app-fg)]"
          )}
        >
          {props.title}
        </div>
        {props.description ? (
          <div
            className={cn(
              "mt-0.5 text-xs break-words",
              props.checked
                ? "text-[var(--palette-accent-fg)]"
                : "text-[var(--app-hint)]"
            )}
          >
            {props.description}
          </div>
        ) : null}
      </span>
    </Button>
  );
}

function computeAnswersForQuestion(
  question: AskUserQuestionQuestion,
  selectedOptionIndices: number[],
  otherSelected: boolean,
  otherText: string
): string[] {
  const answers: string[] = [];

  for (const idx of selectedOptionIndices) {
    const opt = question.options[idx];
    if (!opt) continue;
    const label = opt.label.trim();
    if (label.length > 0) answers.push(label);
  }

  const other = otherText.trim();
  if (otherSelected && other.length > 0) {
    answers.push(other);
  }

  return answers;
}

/** Each question has a card of its own, so nothing of one comes into another. */
export function AskUserQuestionFooter(
  props: Parameters<typeof QuestionCard>[0]
) {
  return (
    <QuestionCard key={`${props.sessionId}:${props.tool.id}`} {...props} />
  );
}

function QuestionCard(props: {
  api: ApiClient;
  sessionId: string;
  tool: ChatToolCall;
  disabled: boolean;
  onDone: () => void;
}) {
  const { haptic } = usePlatform();
  const permission = props.tool.permission;
  const parsed = useMemo(
    () => parseAskUserQuestionInput(props.tool.input),
    [props.tool.input]
  );
  const questions = parsed.questions;

  // What he chose and typed outlives the card (#8234).
  const [kept] = useState(() => readTyped(props.sessionId, props.tool.id));
  const [step, setStep] = useState(kept?.step ?? 0);
  const [selectedByQuestion, setSelectedByQuestion] = useState(
    kept?.selected ?? []
  );
  const [otherSelectedByQuestion, setOtherSelectedByQuestion] = useState(
    kept?.other ?? []
  );
  const [otherTextByQuestion, setOtherTextByQuestion] = useState(
    kept?.text ?? []
  );
  const [fallbackText, setFallbackText] = useState(kept?.free ?? "");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The first drawing shows what was kept. Every later change is his.
  const drawn = useRef(false);
  const had = useRef(kept !== undefined);
  useLayoutEffect(() => {
    if (drawn.current) {
      const data = {
        step,
        selected: selectedByQuestion,
        other: otherSelectedByQuestion,
        text: otherTextByQuestion,
        free: fallbackText,
      };
      had.current = keepTyped(
        props.sessionId,
        props.tool.id,
        data,
        had.current
      );
    }
    drawn.current = true;
  }, [
    props.sessionId,
    props.tool.id,
    step,
    selectedByQuestion,
    otherSelectedByQuestion,
    otherTextByQuestion,
    fallbackText,
  ]);

  if (!permission || permission.status !== "pending") return null;
  if (!isAskUserQuestionToolName(props.tool.name)) return null;

  const run = async (
    action: () => Promise<void>,
    hapticType: "success" | "error"
  ) => {
    if (props.disabled) return;
    setError(null);
    try {
      await action();
      haptic.notification(hapticType);
      props.onDone();
    } catch (e) {
      haptic.notification("error");
      setError(e instanceof Error ? e.message : "Request failed");
    }
  };

  const total = Math.max(1, questions.length);
  const clampedStep = Math.min(Math.max(step, 0), total - 1);

  const mode: "single" | "multi" = questions[clampedStep]?.multiSelect
    ? "multi"
    : "single";

  const validateQuestion = (idx: number): string[] | null => {
    if (questions.length === 0) {
      const text = fallbackText.trim();
      return text.length > 0 ? [text] : null;
    }

    const question = questions[idx];
    if (!question) return null;
    const answers = computeAnswersForQuestion(
      question,
      selectedByQuestion[idx] ?? [],
      otherSelectedByQuestion[idx] ?? false,
      otherTextByQuestion[idx] ?? ""
    );
    return answers.length > 0 ? answers : null;
  };

  const submit = async () => {
    if (loading) return;

    const answers: Record<string, string[]> = {};
    if (questions.length === 0) {
      const a0 = validateQuestion(0);
      if (!a0) {
        setError("Please type an answer.");
        return;
      }
      answers["0"] = a0;
    } else {
      for (let i = 0; i < questions.length; i += 1) {
        const a = validateQuestion(i);
        if (!a) {
          setError(`Please answer question ${i + 1} before submitting.`);
          setStep(i);
          return;
        }
        answers[String(i)] = a;
      }
    }

    setLoading(true);
    await run(
      () =>
        props.api.approvePermission(props.sessionId, permission.id, {
          answers,
        }),
      "success"
    );
    setLoading(false);
  };

  const next = () => {
    if (questions.length === 0) return;
    const a = validateQuestion(clampedStep);
    if (!a) {
      setError("Please select at least one option or type an answer.");
      return;
    }
    setError(null);
    setStep(s => Math.min(s + 1, questions.length - 1));
  };

  const prev = () => {
    setError(null);
    setStep(s => Math.max(s - 1, 0));
  };

  const toggleOption = (qIdx: number, optIdx: number) => {
    const q = questions[qIdx];
    if (!q) return;
    haptic.selection();

    setSelectedByQuestion(prevSelected => {
      const nextSelected = prevSelected.slice();
      const cur = new Set(nextSelected[qIdx] ?? []);
      if (q.multiSelect) {
        if (cur.has(optIdx)) cur.delete(optIdx);
        else cur.add(optIdx);
        nextSelected[qIdx] = Array.from(cur).sort((a, b) => a - b);
        return nextSelected;
      }

      nextSelected[qIdx] = [optIdx];
      return nextSelected;
    });

    if (!q.multiSelect) {
      setOtherSelectedByQuestion(prevOther => {
        const nextOther = prevOther.slice();
        nextOther[qIdx] = false;
        return nextOther;
      });
    }
  };

  const toggleOther = (qIdx: number) => {
    const q = questions[qIdx];
    if (!q) return;
    haptic.selection();

    if (!q.multiSelect) {
      setSelectedByQuestion(prevSelected => {
        const nextSelected = prevSelected.slice();
        nextSelected[qIdx] = [];
        return nextSelected;
      });
      setOtherSelectedByQuestion(prevOther => {
        const nextOther = prevOther.slice();
        nextOther[qIdx] = true;
        return nextOther;
      });
      return;
    }

    setOtherSelectedByQuestion(prevOther => {
      const nextOther = prevOther.slice();
      nextOther[qIdx] = !nextOther[qIdx];
      return nextOther;
    });
  };

  const updateOtherText = (qIdx: number, value: string) => {
    setOtherTextByQuestion(prevText => {
      const nextText = prevText.slice();
      nextText[qIdx] = value;
      return nextText;
    });
    if (value.trim().length > 0) {
      setOtherSelectedByQuestion(prevOther => {
        const nextOther = prevOther.slice();
        nextOther[qIdx] = true;
        return nextOther;
      });
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Badge variant="default">Question</Badge>
            <span className="font-mono text-xs text-[var(--app-hint)]">
              [{clampedStep + 1}/{total}]
            </span>
          </div>
        </div>
      </div>

      {error ? <div className="mt-2 text-xs text-red-600">{error}</div> : null}

      {questions.length === 0 ? (
        <div className="mt-3">
          <div className="text-sm text-[var(--app-hint)]">
            AskUserQuestion payload is not in the expected format. Type your
            answer:
          </div>
          <textarea
            autoCapitalize="none"
            value={fallbackText}
            onChange={e => setFallbackText(e.target.value)}
            disabled={props.disabled || loading}
            placeholder="Type your answer…"
            className={
              /* design-tokens-allow: textarea min-height; no named size token */ "mt-2 w-full min-h-[88px] resize-y rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
            }
          />
        </div>
      ) : (
        <div className="mt-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              {questions[clampedStep]?.header ? (
                <div className="flex items-center gap-2">
                  <Badge variant="default">
                    {questions[clampedStep].header}
                  </Badge>
                </div>
              ) : null}
              {questions[clampedStep]?.question ? (
                <div
                  className={cn(
                    "text-sm text-[var(--app-fg)] break-words",
                    questions[clampedStep]?.header ? "mt-2" : ""
                  )}
                >
                  {questions[clampedStep].question}
                </div>
              ) : null}
            </div>
          </div>

          <div
            // Each question gets rows of its own: a radio must not turn into a
            // checkbox in place, nor a fill fade over from another question.
            key={clampedStep}
            role={mode === "multi" ? "group" : "radiogroup"}
            aria-label={
              questions[clampedStep].question ||
              questions[clampedStep].header ||
              undefined
            }
            className="mt-3 flex flex-col gap-1"
          >
            {questions[clampedStep].options.map((opt, optIdx) => {
              const selected = (selectedByQuestion[clampedStep] ?? []).includes(
                optIdx
              );
              return (
                <OptionRow
                  key={optIdx}
                  checked={selected}
                  mode={mode}
                  disabled={props.disabled || loading}
                  title={opt.label}
                  description={opt.description}
                  onClick={() => toggleOption(clampedStep, optIdx)}
                />
              );
            })}

            <OptionRow
              checked={otherSelectedByQuestion[clampedStep] ?? false}
              mode={mode}
              disabled={props.disabled || loading}
              title="Other"
              description="Type your own answer"
              onClick={() => toggleOther(clampedStep)}
            />

            {(otherSelectedByQuestion[clampedStep] ?? false) ? (
              <textarea
                autoCapitalize="none"
                aria-label="Your own answer"
                value={otherTextByQuestion[clampedStep] ?? ""}
                onChange={e => updateOtherText(clampedStep, e.target.value)}
                disabled={props.disabled || loading}
                placeholder="Or type your own answer…"
                className={
                  /* design-tokens-allow: textarea min-height; no named size token */ "mt-2 w-full min-h-[88px] resize-y rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                }
              />
            ) : null}
          </div>
        </div>
      )}

      <div className="mt-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {questions.length > 1 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={props.disabled || loading || clampedStep === 0}
              onClick={prev}
            >
              ← Prev
            </Button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {questions.length > 1 && clampedStep < questions.length - 1 ? (
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={props.disabled || loading}
              onClick={next}
            >
              Next →
            </Button>
          ) : (
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={props.disabled || loading}
              onClick={submit}
              aria-busy={loading}
              className="gap-2"
            >
              {loading ? (
                <>
                  <Spinner
                    size="sm"
                    label={null}
                    className="text-[var(--app-button-text)]"
                  />
                  Submitting…
                </>
              ) : (
                "Submit"
              )}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
