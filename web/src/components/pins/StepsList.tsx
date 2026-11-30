// SPDX-License-Identifier: AGPL-3.0-only
import type { PinStep, PinStepPart } from "@hapi/protocol";
import { Checkbox } from "@/components/ui/Checkbox";
import { HoverTooltip } from "@/components/ui/tooltip";
import { CopyValueChip } from "@/components/pins/CopyValueChip";

// ── Rendering ───────────────────────────────────────────────────────────────

export function linkHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The host is shown unless the label IS the host or the URL: a label that
 * merely contains a host ("github.com/evil.co" for https://evil.co) must not
 * hide where the link goes.
 */
export function labelNamesDestination(
  label: string,
  url: string,
  host: string
) {
  const normalized = label.trim().toLowerCase();
  return normalized === host.toLowerCase() || normalized === url.toLowerCase();
}

/** #6927: a link's tooltip, shared with the Text view's links. */
export function linkTooltip(url: string): string {
  return `${url}. Opens in a new tab; in the iPhone app press and hold to open in Safari`;
}

export function StepPart(props: { part: PinStepPart }) {
  const { part } = props;
  if ("text" in part) return <span>{part.text}</span>;
  if ("link" in part) {
    const host = linkHost(part.link);
    return (
      <HoverTooltip content={linkTooltip(part.link)}>
        <a
          href={part.link}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-dotted underline-offset-2"
          style={{ color: "var(--view-accent-terminal)" }}
        >
          {part.label}
          {labelNamesDestination(part.label, part.link, host) ? null : (
            <span className="ml-1 text-[var(--app-hint)] no-underline">
              ({host})
            </span>
          )}
        </a>
      </HoverTooltip>
    );
  }
  return <CopyValueChip value={part.copy} label={part.label} />;
}

/**
 * #6449: a steps pin's checklist (mockup v6 :730-733): "n of N done", then each
 * step with its native checkbox, number, place, and parts. A link shows its
 * host beside its label and a copy value shows itself, so a label cannot hide
 * where a tap goes or what is copied. Read-only without `onToggle`.
 *
 * #6927: `variant="list"` is the same steps as a numbered read-only list, with
 * no checkbox and no "n of N done", for a pin of another kind that carries
 * steps: they take no ticks there.
 */
export function StepsList(props: {
  steps: readonly PinStep[];
  checked: ReadonlySet<string>;
  onToggle?: (stepId: string) => void;
  variant?: "checklist" | "list";
}) {
  const { steps, checked, onToggle } = props;
  if (props.variant === "list") return <StepsReadOnlyList steps={steps} />;
  const done = steps.filter(step => checked.has(step.id)).length;
  return (
    <div className="mt-1">
      <div className="text-[length:var(--text-caption)] text-[var(--app-hint)]">
        {done} of {steps.length} done
      </div>
      <ol className="mt-1 border-t border-[var(--app-divider)]">
        {steps.map((step, index) => (
          <li
            key={step.id}
            className="grid items-start gap-x-1.5 border-b border-[var(--app-divider)] py-1.5"
            style={{ gridTemplateColumns: "18px 16px minmax(0, 1fr)" }}
          >
            {/* The label widens the tap target to the number; the parts stay
                outside it, because a label may not contain a button. */}
            <label
              className="col-span-2 grid items-start gap-x-1.5"
              style={{ gridTemplateColumns: "18px 16px" }}
            >
              <span className="flex justify-center pt-0.5">
                <Checkbox
                  checked={checked.has(step.id)}
                  disabled={!onToggle}
                  disabledDim={false}
                  aria-label={`Step ${index + 1}: done`}
                  onChange={() => onToggle?.(step.id)}
                />
              </span>
              <span className="pt-px text-[length:var(--text-body-dense)] font-bold text-[var(--app-hint)]">
                {index + 1}
              </span>
            </label>
            <StepContent step={step} />
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A step's place and its parts, beside its number. */
function StepContent(props: { step: PinStep }) {
  const { step } = props;
  return (
    <span className="min-w-0">
      <span
        className="block font-bold uppercase tracking-wide text-[var(--app-hint)]"
        style={{ fontSize: "10px" }}
      >
        {step.where}
      </span>
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[length:var(--text-body)] text-[var(--app-fg)]">
        {step.parts.map((part, partIndex) => (
          <StepPart key={partIndex} part={part} />
        ))}
      </span>
    </span>
  );
}

/** #6927: `StepsList`'s `variant="list"`, numbered, with nothing to tick. */
function StepsReadOnlyList(props: { steps: readonly PinStep[] }) {
  return (
    <ol
      data-steps-list="read-only"
      className="mt-1.5 border-t border-[var(--app-divider)]"
    >
      {props.steps.map((step, index) => (
        <li
          key={step.id}
          className="grid items-start gap-x-1.5 border-b border-[var(--app-divider)] py-1.5"
          style={{ gridTemplateColumns: "16px minmax(0, 1fr)" }}
        >
          <span className="pt-px text-[length:var(--text-body-dense)] font-bold text-[var(--app-hint)]">
            {index + 1}
          </span>
          <StepContent step={step} />
        </li>
      ))}
    </ol>
  );
}
