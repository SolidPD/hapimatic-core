// SPDX-License-Identifier: AGPL-3.0-only
import { Checkbox } from "@/components/ui/Checkbox";
import {
  setSubmitWithPrompt,
  useSubmitWithPrompt,
} from "@/lib/pins/promptAttach";

/** What the box says on hover, and what a screen reader reads for it. */
export const WITH_PROMPT_HINT =
  "On: Submit adds your answers to the prompt field, so they go in one message with what you type there. Off: Submit sends them as a message of their own";

/**
 * The "With prompt" box beside a Submit button (`@/lib/pins/promptAttach`):
 * this device's choice of what Submit does, on unless turned off. Zod-free,
 * so the chat's Pins line can show it from the main bundle.
 */
export function WithPromptToggle() {
  const on = useSubmitWithPrompt();
  return (
    <label
      title={WITH_PROMPT_HINT}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-[length:var(--text-body-dense)] text-[var(--app-hint)]"
    >
      <Checkbox
        checked={on}
        onChange={event => setSubmitWithPrompt(event.target.checked)}
        aria-label="Submit adds your answers to the prompt field"
        className="h-3.5 w-3.5"
      />
      With prompt
    </label>
  );
}
