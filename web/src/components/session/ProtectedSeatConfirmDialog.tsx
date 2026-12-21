// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The protected-seat confirm (#7405, R8): one centered dialog that names the
 * session and what the change will do to it. PR-2 (N18): the title asks the
 * question, the body opens with the session's name, and the verb is on the
 * confirm button (`protectedSeatDialogText`). It reuses the shared
 * `ConfirmDialog` primitive (the archive confirm's), so it stays inside the
 * content column on every width. Protecting a session also shows the guard
 * sentence word for word (R15): this dialog is the text of the Protect control.
 *
 * `ProtectedSeatConfirmHost` is mounted once at the app root: it shows the
 * prompt store's open prompt and registers the store as the API client's
 * `onProtectedSeatRefused`, so a refused change on any call site asks here.
 */
import { useEffect, type ReactElement } from "react";
import { PROTECTED_SEAT_GUARD_SENTENCE } from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  cancelProtectedSeatPrompts,
  PROTECTED_ONE_CHANGE,
  protectedSeatDialogText,
  requestProtectedSeatConfirm,
  settleProtectedSeatPrompt,
  useProtectedSeatPrompt,
  type ProtectedSeatConfirmPrompt,
} from "@/hooks/useProtectedSeatGuard";

type ProtectedSeatConfirmDialogProps = {
  prompt: ProtectedSeatConfirmPrompt;
  onConfirm: () => void;
  onCancel: () => void;
};

/** One prompt's dialog: Confirm calls `onConfirm`, any close `onCancel`. */
export function ProtectedSeatConfirmDialog({
  prompt,
  onConfirm,
  onCancel,
}: ProtectedSeatConfirmDialogProps): ReactElement {
  const text = protectedSeatDialogText(prompt);
  return (
    <ConfirmDialog
      isOpen
      onClose={onCancel}
      title={text.title}
      description={text.body}
      confirmLabel={text.button}
      confirmingLabel={`${text.button}...`}
      onConfirm={async () => onConfirm()}
      isPending={false}
      destructive={
        prompt.action !== "set-flag" && prompt.action !== PROTECTED_ONE_CHANGE
      }
      body={
        // R15 (the Lead PM's ruling at the build): the guard sentence is the
        // text of the Protect control, read here before the tap that counts.
        prompt.action === "set-flag" && prompt.value === true ? (
          <p data-testid="protected-seat-guard-sentence">
            {PROTECTED_SEAT_GUARD_SENTENCE}
          </p>
        ) : undefined
      }
    />
  );
}

/**
 * The app's one confirm host: renders the open prompt (keyed, so the next one
 * opens fresh) and owns the API client's refusal handler while mounted.
 */
export function ProtectedSeatConfirmHost({
  api,
}: {
  api: ApiClient;
}): ReactElement | null {
  const open = useProtectedSeatPrompt();

  useEffect(() => {
    api.onProtectedSeatRefused = requestProtectedSeatConfirm;
    return () => {
      if (api.onProtectedSeatRefused === requestProtectedSeatConfirm) {
        api.onProtectedSeatRefused = undefined;
      }
    };
  }, [api]);

  // Nothing else can answer a waiting prompt once the host is gone.
  useEffect(() => () => cancelProtectedSeatPrompts(), []);

  if (!open) return null;
  const { id, prompt } = open;
  return (
    <ProtectedSeatConfirmDialog
      key={id}
      prompt={prompt}
      onConfirm={() => settleProtectedSeatPrompt(id, true)}
      onCancel={() => settleProtectedSeatPrompt(id, false)}
    />
  );
}
