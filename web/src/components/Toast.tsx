// SPDX-License-Identifier: AGPL-3.0-only
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

// ── Types ──────────────────────────────────────────────────────────────

type ToastType = "success" | "error" | "warning" | "info";

interface ToastOptions {
  type?: ToastType;
  duration?: number;
  // Issue #3516: an optional inline action button (e.g. a back-link to the
  // session a failed delete rolled back). Clicking it runs onClick then dismisses.
  // It leads to another page, and an open dialog closes under it (#7671).
  action?: { label: string; onClick: () => void };
  // Issue #4921: an optional first line in a stronger weight — the session a
  // notification is about. No title renders exactly as before.
  title?: string;
  // Issue #6681: a keyed toast replaces the live toast with the same key in
  // place (its text and type, and restarts its timer), never stacking or
  // deduped: one progress note.
  key?: string;
}

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
  duration: number;
  exiting: boolean;
  swipeY: number;
  swiping: boolean;
  action?: { label: string; onClick: () => void };
  title?: string;
  key?: string;
}

interface ToastContextValue {
  showToast: (message: string, options?: ToastOptions) => void;
  /** Issue #6681: take down the live toast shown with this key, if any. */
  clearToast: (key: string) => void;
}

// ── Constants ──────────────────────────────────────────────────────────

const MAX_VISIBLE = 3;
const DEDUP_WINDOW_MS = 2000;
const SWIPE_DISMISS_THRESHOLD = 50;
const EXIT_ANIMATION_MS = 250;

const DEFAULT_DURATIONS: Record<ToastType, number> = {
  success: 3000,
  error: 5000,
  warning: 4000,
  info: 4000,
};

const TYPE_ICONS: Record<ToastType, string> = {
  success: "✓",
  error: "✕",
  warning: "!",
  info: "i",
};

// ── Context ────────────────────────────────────────────────────────────

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    return { showToast: () => {}, clearToast: () => {} };
  }
  return ctx;
}

// ── Single Toast Component ─────────────────────────────────────────────

/**
 * #7671: a press on a toast ends at the toast. Outside it, an open dialog, editor or menu
 * takes the press as one beside itself and closes, with what was typed in it. `click` ends
 * here too: after a finger dragged on the dark area, a dialog still waits for the next one.
 */
const endAtToast = (event: SyntheticEvent): void => event.stopPropagation();

/**
 * The toast's buttons do not take the focus: an open dialog would hand it back with the
 * whole field marked, and the next key would replace what was typed.
 */
const endAtToastKeepingFocus = (event: MouseEvent): void => {
  event.stopPropagation();
  if ((event.target as Element).closest("button")) event.preventDefault();
};

/**
 * The toast's own button (`action`) leads to another page. A dialog of the page it leaves
 * would stand over the next session and act on that one, so the button closes what lies open
 * as a press beside it does. Not left to the finger's own press: a browser may take that one
 * on the toast's ground and still give the click to the button.
 */
const pressBeside = (): void => {
  for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
    document.body.dispatchEvent(
      new window.MouseEvent(type, { bubbles: true, cancelable: true })
    );
  }
};

interface SingleToastProps {
  toast: ToastItem;
  index: number;
  onDismiss: (id: number) => void;
}

function SingleToast({ toast, index, onDismiss }: SingleToastProps) {
  const touchStartY = useRef(0);
  const swipeRef = useRef({ y: 0, swiping: false });
  const elRef = useRef<HTMLDivElement>(null);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartY.current = e.touches[0].clientY;
    swipeRef.current.swiping = true;
    if (elRef.current) {
      elRef.current.style.transition = "none";
    }
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!swipeRef.current.swiping) return;
    const deltaY = e.touches[0].clientY - touchStartY.current;
    // Only track downward swipes (positive delta) for bottom-positioned toasts
    if (deltaY > 0) {
      swipeRef.current.y = deltaY;
      if (elRef.current) {
        elRef.current.style.transform = `translateY(${deltaY}px)`;
        elRef.current.style.opacity = String(Math.max(0, 1 - deltaY / 100));
      }
    }
  }, []);

  const handleTouchEnd = useCallback(() => {
    swipeRef.current.swiping = false;
    if (swipeRef.current.y > SWIPE_DISMISS_THRESHOLD) {
      onDismiss(toast.id);
    } else if (elRef.current) {
      // Snap back with spring animation
      elRef.current.style.transition =
        "transform 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.3s ease";
      elRef.current.style.transform = "";
      elRef.current.style.opacity = "";
    }
    swipeRef.current.y = 0;
  }, [onDismiss, toast.id]);

  const borderColor = {
    success: "border-l-[var(--brand-accent)]",
    error: "border-l-[var(--toast-error)]",
    warning: "border-l-[var(--toast-warning)]",
    info: "border-l-[var(--app-hint)]",
  }[toast.type];

  const iconBg = {
    success: "bg-[var(--brand-accent)] text-[var(--app-bg)]",
    error: "bg-[var(--toast-error)] text-white",
    warning: "bg-[var(--toast-warning)] text-[var(--app-bg)]",
    info: "bg-[var(--app-hint)] text-white",
  }[toast.type];

  return (
    <div
      ref={elRef}
      role="alert"
      className={`toast-item ${toast.exiting ? "toast-exit" : "toast-enter"}`}
      style={{
        marginBottom: index > 0 ? "8px" : undefined,
        touchAction: "none",
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      <div
        className={
          /* design-tokens-allow: 3px status-accent left border, no border-width token (L8 #3410) */ `flex items-start gap-3 rounded-xl border-l-[3px] ${borderColor} bg-[var(--app-secondary-bg)] px-3 py-3 shadow-2xl`
        }
      >
        {/* Type icon */}
        <div
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-bold ${iconBg}`}
        >
          {TYPE_ICONS[toast.type]}
        </div>

        {/* Message + optional inline action (issue #3516) */}
        <div className="min-w-0 flex-1">
          {toast.title && (
            <p className="break-words text-sm font-semibold text-[var(--app-fg)]">
              {toast.title}
            </p>
          )}
          <p className="break-words text-sm text-[var(--app-fg)]">
            {toast.message}
          </p>
          {toast.action && (
            <Button
              variant="ghostStatic"
              onClick={() => {
                pressBeside();
                toast.action?.onClick();
                onDismiss(toast.id);
              }}
              className="mt-1 h-auto p-0 text-sm font-medium text-[var(--app-link)] underline underline-offset-2 hover:opacity-80 active:opacity-60"
            >
              {toast.action.label}
            </Button>
          )}
        </div>

        {/* Dismiss button */}
        <Button
          variant="ghostStatic"
          onClick={() => onDismiss(toast.id)}
          className="h-auto shrink-0 p-0.5 text-[var(--app-hint)] hover:text-[var(--app-fg)] active:text-[var(--app-fg)]"
          aria-label="Dismiss"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </Button>
      </div>
    </div>
  );
}

// ── Toast Provider ─────────────────────────────────────────────────────

interface ToastProviderProps {
  children: ReactNode;
}

export function ToastProvider({ children }: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(0);
  const lastMessage = useRef<{
    text: string;
    title: string | undefined;
    time: number;
  }>({
    text: "",
    title: undefined,
    time: 0,
  });
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  // The timers that end a slide-out, and whether the provider is gone: none of
  // them outlives it, nor is armed by a call that comes late (issue #4069).
  const exitTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const goneRef = useRef(false);
  // Synchronous mirror of `toasts` so showToast/dismissToast can compute the
  // next array (and clear dropped toasts' timers) OUTSIDE the setState updater,
  // keeping the updater pure. Updated alongside every setToasts call below
  // (issue #1612).
  const toastsRef = useRef<ToastItem[]>([]);

  const dismissToast = useCallback((id: number) => {
    if (goneRef.current) return;
    // Start exit animation. Compute from the synchronous mirror so the
    // setToasts updater stays pure (issue #1612).
    const marked = toastsRef.current.map(t =>
      t.id === id ? { ...t, exiting: true } : t
    );
    toastsRef.current = marked;
    setToasts(marked);
    // Remove after the exit animation completes.
    const exitTimer = setTimeout(() => {
      exitTimersRef.current.delete(exitTimer);
      const filtered = toastsRef.current.filter(t => t.id !== id);
      toastsRef.current = filtered;
      setToasts(filtered);
    }, EXIT_ANIMATION_MS);
    exitTimersRef.current.add(exitTimer);
    // Clear auto-dismiss timer
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const showToast = useCallback(
    (message: string, options?: ToastOptions) => {
      const type = options?.type ?? "info";
      const duration = options?.duration ?? DEFAULT_DURATIONS[type];
      const key = options?.key;
      const live =
        key === undefined
          ? undefined
          : toastsRef.current.find(t => t.key === key && !t.exiting);
      if (live) {
        const next = toastsRef.current.map(t =>
          t.id === live.id ? { ...t, message, type } : t
        );
        toastsRef.current = next;
        setToasts(next);
        clearTimeout(timersRef.current.get(live.id));
        timersRef.current.set(
          live.id,
          setTimeout(() => dismissToast(live.id), duration)
        );
        return;
      }

      // Deduplication: suppress same message within window. Issue #4921: two
      // toasts with different titles (two sessions, same text) both show, but
      // an untitled toast still collapses with a titled twin of the same text
      // (e.g. the re-login 409 toast and its notification row, #4914).
      const now = Date.now();
      const title = options?.title || undefined;
      const last = lastMessage.current;
      if (
        key === undefined &&
        last.text === message &&
        now - last.time < DEDUP_WINDOW_MS &&
        (last.title === title || !last.title || !title)
      ) {
        return;
      }
      if (key === undefined) {
        lastMessage.current = { text: message, title, time: now };
      }

      const id = nextId.current++;
      const newToast: ToastItem = {
        id,
        message,
        type,
        duration,
        exiting: false,
        swipeY: 0,
        swiping: false,
        action: options?.action,
        title,
        key,
      };

      // Compute the next visible set synchronously from the ref mirror (NOT
      // inside the setToasts updater). Overflow beyond MAX_VISIBLE is dropped
      // synchronously and its auto-dismiss timer cleared here — this replaces
      // the old setTimeout(dismissToast) scheduled FROM INSIDE the updater,
      // whose eviction + timer cascade produced the setState storm that tripped
      // React #185 on a burst (issue #1612). Dropped toasts forgo the exit
      // animation — acceptable for a rapid-supersession burst.
      const appended = [...toastsRef.current, newToast];
      const dropped =
        appended.length > MAX_VISIBLE
          ? appended.slice(0, appended.length - MAX_VISIBLE)
          : [];
      const next = appended.slice(-MAX_VISIBLE);

      for (const d of dropped) {
        const droppedTimer = timersRef.current.get(d.id);
        if (droppedTimer) {
          clearTimeout(droppedTimer);
          timersRef.current.delete(d.id);
        }
      }

      toastsRef.current = next;
      setToasts(next);

      // Auto-dismiss timer
      const timer = setTimeout(() => dismissToast(id), duration);
      timersRef.current.set(id, timer);
    },
    [dismissToast]
  );

  const clearToast = useCallback(
    (key: string) => {
      const live = toastsRef.current.find(t => t.key === key && !t.exiting);
      if (live) dismissToast(live.id);
    },
    [dismissToast]
  );

  // Cleanup timers on unmount
  useEffect(() => {
    goneRef.current = false;
    const timers = timersRef.current;
    const exitTimers = exitTimersRef.current;
    return () => {
      goneRef.current = true;
      timers.forEach(timer => clearTimeout(timer));
      exitTimers.forEach(timer => clearTimeout(timer));
    };
  }, []);

  // #8129: one object for good, because every message row reads it.
  const context = useMemo(
    () => ({ showToast, clearToast }),
    [showToast, clearToast]
  );

  return (
    <ToastContext.Provider value={context}>
      {children}
      {toasts.length > 0 &&
        createPortal(
          <div
            className="fixed bottom-0 inset-x-[var(--content-gutter)] z-[9999] flex flex-col-reverse items-center pointer-events-none"
            style={{
              paddingBottom: "calc(24px + env(safe-area-inset-bottom, 0px))",
            }}
          >
            <div className="w-full max-w-sm px-4 pointer-events-auto">
              {toasts.map((toast, i) => (
                // The size of the toast and still: a toast that slides out takes no
                // press (.toast-exit), and a second tap on it has to end here too.
                <div
                  key={toast.id}
                  onPointerDown={endAtToast}
                  onMouseDown={endAtToastKeepingFocus}
                  onClick={endAtToast}
                >
                  <SingleToast
                    toast={toast}
                    index={i}
                    onDismiss={dismissToast}
                  />
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}
    </ToastContext.Provider>
  );
}
