// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useRef, useEffect } from "react";
import { getStatusDotClass } from "@/components/RecoveryStatusBadge";
import { Button } from "@/components/ui/button";
import type { RecoveryStatus } from "@/types/api";
import type { StalenessStatus } from "@/hooks/useSessionStaleness";

/**
 * Issue #8134: a closed padlock of 10 by 12 px, as a mask. It is cut out of the
 * dot's own colored box, so the state's color and pulse need no second table.
 */
const PADLOCK_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 12'>" +
    "<path d='M2.6 5.4V3.4a2.4 2.4 0 0 1 4.8 0v2' fill='none' stroke='black' stroke-width='1.4'/>" +
    "<rect x='.6' y='5' width='8.8' height='6.6' rx='1.6'/></svg>"
)}") center / 100% 100% no-repeat`;

type StatusDotPopoverProps = {
  active: boolean;
  thinking: boolean;
  needsReview: boolean;
  recoveryStatus?: RecoveryStatus;
  isWaitingForUserQuestion?: boolean;
  staleness?: StalenessStatus;
  /** Issue #1647: session hit the 429 session limit (waiting for quota reset). */
  rateLimited?: boolean;
  /**
   * Issue #7083: the session's working folder is gone. The dot takes the error
   * class while the session is active, and its title names the folder.
   */
  workingFolderMissing?: { path: string } | null;
  /**
   * Issue #8134: the session is protected (#7405). Only `true` draws the
   * padlock; a flag that is false or unread leaves the dot as it is.
   */
  protectedSeat?: boolean | null;
  onToggle: (action: "read" | "unread") => void;
  /** Position popover above ("top", default) or below ("bottom") the dot */
  popoverPosition?: "top" | "bottom";
};

export function StatusDotPopover({
  active,
  thinking,
  needsReview,
  recoveryStatus,
  isWaitingForUserQuestion,
  staleness,
  rateLimited,
  workingFolderMissing,
  protectedSeat,
  onToggle,
  popoverPosition = "top",
}: StatusDotPopoverProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Can only toggle on active, non-thinking, non-recovery sessions
  const canToggle =
    active &&
    !thinking &&
    !recoveryStatus &&
    recoveryStatus !== "recovering" &&
    recoveryStatus !== "failed";

  const dotClass = getStatusDotClass(
    active,
    thinking,
    needsReview,
    recoveryStatus,
    isWaitingForUserQuestion,
    staleness,
    rateLimited,
    !!workingFolderMissing
  );

  const isProtected = protectedSeat === true;
  // The padlock stands over the same 8 by 8 px box, so nothing beside it moves.
  const dot = isProtected ? (
    <span
      className={`h-3 w-2.5 shrink-0 ${dotClass}`}
      style={{ mask: PADLOCK_MASK, WebkitMask: PADLOCK_MASK }}
    />
  ) : (
    <span className={`h-2 w-2 rounded-full ${dotClass}`} />
  );
  const sayProtected = (text: string | undefined): string | undefined =>
    isProtected ? ["Protected", text].filter(Boolean).join(". ") : text;

  // Issue #7083: the folder sentence wins the title on both the static dot and
  // the toggle button, so the path is one hover (or long-press) away.
  const folderTitle = workingFolderMissing
    ? `Working folder gone: ${workingFolderMissing.path}`
    : undefined;

  const stalenessTitle =
    staleness === "unresponsive"
      ? "Session unresponsive — likely crashed"
      : staleness === "stale"
        ? "Session may be unresponsive"
        : // Issue #1647: surface the rate-limited reason on hover too.
          rateLimited
          ? "Rate-limited — waiting for the quota window to reset"
          : undefined;

  // Close popover when clicking outside
  useEffect(() => {
    if (!isOpen) return;

    function handleClickOutside(event: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return;

    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    }

    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [isOpen]);

  // Non-toggleable: render static dot — use same h-2 w-2 as toggleable
  // button so container width stays constant across state transitions
  // (prevents text shift when session moves from thinking → idle)
  if (!canToggle) {
    const reason = sayProtected(folderTitle ?? stalenessTitle);
    return (
      <span
        className="flex h-2 w-2 items-center justify-center shrink-0"
        title={reason}
        role={isProtected ? "img" : undefined}
        aria-hidden={!reason}
        aria-label={reason}
      >
        {dot}
      </span>
    );
  }

  // Toggleable: render button with popover
  return (
    <div ref={containerRef} className="relative">
      <button /* design-tokens-allow: sub-24px (8×8px) status-dot toggle wrapping the live StatusDot — a <Button> box + focus-ring is inappropriate at this size; D2 sub-24px exception precedent (#3358) */
        type="button"
        onClick={e => {
          e.stopPropagation();
          setIsOpen(!isOpen);
        }}
        onMouseDown={e => e.stopPropagation()}
        onMouseUp={e => e.stopPropagation()}
        onTouchStart={e => e.stopPropagation()}
        onTouchEnd={e => e.stopPropagation()}
        className="flex h-2 w-2 items-center justify-center shrink-0 rounded transition-colors hover:bg-[var(--app-hover)]"
        title={sayProtected(
          folderTitle ?? (needsReview ? "Mark as read" : "Mark as unread")
        )}
        aria-label={sayProtected(
          needsReview ? "Mark session as read" : "Mark session as unread"
        )}
      >
        {dot}
      </button>

      {isOpen && (
        <div
          className={`absolute left-0 z-50 ${popoverPosition === "bottom" ? "top-full mt-1" : "bottom-full mb-1"}`}
        >
          <div className="rounded-lg shadow-lg border border-[var(--app-border)] overflow-hidden bg-[var(--app-bg)]">
            <Button
              type="button"
              variant="ghost"
              onClick={e => {
                e.stopPropagation();
                onToggle(needsReview ? "read" : "unread");
                setIsOpen(false);
              }}
              onMouseDown={e => e.stopPropagation()}
              onMouseUp={e => e.stopPropagation()}
              onTouchStart={e => e.stopPropagation()}
              onTouchEnd={e => e.stopPropagation()}
              className="h-auto justify-start whitespace-nowrap rounded-none px-3 py-2 text-sm font-normal text-[var(--app-fg)]"
            >
              {needsReview ? "Mark as read" : "Mark as unread"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
