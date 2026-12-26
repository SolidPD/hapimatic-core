// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/Spinner";

/**
 * Handlers for a button that removes something (#7763). A question can open with
 * that button right under the finger that asked for it, so in the first half
 * second after the question is on the screen the button takes no press.
 *
 * - A press counts by its beginning: one that ends later does nothing either.
 * - A held Enter presses the button again at each repeat, and those never count.
 *   Space presses it once, when it is let go, so its repeats change nothing.
 * - The time runs from 50 ms after `isShown`, when the question has been drawn, or
 *   from the end of the work that kept a busy page from drawing it. Not from a
 *   frame: WebKit can hold the next one back until the next touch. The page's own
 *   renders do not set it back; a question that comes up again counts anew.
 * - The time of a press is the event's own, because a busy page hears a tap
 *   late. It is believed for two seconds at most, so that a browser with a wrong
 *   event clock cannot lock the button.
 */
export function useEarlyPressGuard(isShown: boolean) {
  const shownAt = useRef(Infinity);
  const isEarly = useRef(false);

  useEffect(() => {
    shownAt.current = Infinity;
    if (!isShown) return;
    const timer = setTimeout(() => {
      shownAt.current = performance.now();
    }, 50);
    return () => clearTimeout(timer);
  }, [isShown]);

  const judge = (
    event: React.SyntheticEvent & { key?: string; repeat?: boolean }
  ) => {
    if (event.repeat && event.key === " ") return;
    const now = performance.now();
    const at = Math.min(now, Math.max(now - 2000, event.timeStamp));
    isEarly.current = !!event.repeat || at - shownAt.current < 500;
  };

  return {
    onPointerDown: judge,
    onKeyDown: judge,
    // Stopped here, the click never reaches the button's own `onClick`.
    onClickCapture: (event: React.SyntheticEvent) => {
      if (!isEarly.current) judge(event);
      if (isEarly.current) event.stopPropagation();
      isEarly.current = false;
    },
  };
}

type ConfirmDialogProps = {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  confirmingLabel: string;
  onConfirm: () => Promise<void>;
  isPending: boolean;
  destructive?: boolean;
  /**
   * Opt-in non-blocking mode (issue #1902). When true, confirming closes the
   * dialog IMMEDIATELY and runs `onConfirm()` in the background — failures are
   * routed to `onError` (typically a Toast) instead of holding the dialog open
   * with an inline error. Defaults to false, so the ~20 other ConfirmDialog
   * consumers keep their blocking + inline-error semantics unchanged.
   */
  nonBlocking?: boolean;
  /** Background-failure handler used only when `nonBlocking` is true. */
  onError?: (err: unknown) => void;
  /**
   * Opt-in (#7763): the confirming button takes no press in the first half
   * second (`useEarlyPressGuard`), for a question that removes something and can
   * open under the finger. Absent, a press confirms at once.
   */
  guardEarlyPress?: boolean;
  /** Label for the dismiss button (default "Cancel"; issue #1006 uses "Later"). */
  cancelLabel?: string;
  /**
   * Optional content under the description (#6646): further lines the person
   * reads before confirming (the billable switch's figure, its record). Absent
   * renders nothing, so every other consumer is unchanged.
   */
  body?: ReactNode;
};

export function ConfirmDialog(props: ConfirmDialogProps) {
  const {
    isOpen,
    onClose,
    title,
    description,
    confirmLabel,
    confirmingLabel,
    onConfirm,
    isPending,
    destructive = false,
    nonBlocking = false,
    onError,
    guardEarlyPress = false,
    cancelLabel = "Cancel",
    body,
  } = props;

  const [error, setError] = useState<string | null>(null);
  const guard = useEarlyPressGuard(isOpen && guardEarlyPress);

  // Clear error when dialog opens/closes
  useEffect(() => {
    if (isOpen) {
      setError(null);
    }
  }, [isOpen]);

  const handleConfirm = async () => {
    setError(null);

    if (nonBlocking) {
      // Issue #1902: return control to the user immediately — close first, run
      // the mutation in the background, and route any rejection to onError
      // (Toast) rather than holding the modal open. The confirming spinner is
      // never shown because the dialog is already closing.
      onClose();
      void Promise.resolve()
        .then(onConfirm)
        .catch(err => onError?.(err));
      return;
    }

    try {
      await onConfirm();
      onClose();
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Operation failed. Please try again.";
      setError(message);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="mt-2">{description}</DialogDescription>
        </DialogHeader>

        {body ? (
          <div
            data-confirm-body=""
            className="mt-2 space-y-1.5 text-sm text-[var(--app-hint)]"
          >
            {body}
          </div>
        ) : null}

        {error ? (
          <div className="mt-3 rounded-md bg-red-900/20 p-3 text-sm text-red-400">
            {error}
          </div>
        ) : null}

        <div className="mt-4 flex gap-2 justify-end">
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={isPending}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className={
              isPending && destructive
                ? "disabled:opacity-100 text-red-500"
                : isPending
                  ? "disabled:opacity-100"
                  : destructive
                    ? "text-red-500"
                    : ""
            }
            onClick={handleConfirm}
            {...(guardEarlyPress && guard)}
            disabled={isPending}
          >
            {isPending ? (
              <span className="inline-flex items-center gap-1.5">
                <Spinner size="sm" label={null} className="!text-inherit" />
                {confirmingLabel}
              </span>
            ) : (
              confirmLabel
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
