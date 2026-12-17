// SPDX-License-Identifier: AGPL-3.0-only
import type React from "react";
import { HoverTooltipButton } from "@/components/ui/tooltip";

type WorkingFolderMissingChipProps = {
  /** The session's `workingFolderMissing` field; null or absent renders nothing. */
  workingFolderMissing?: { path: string } | null;
};

/** Keep a tap on the chip from reaching the clickable row or header around it. */
function stop(event: React.SyntheticEvent) {
  event.stopPropagation();
}

/**
 * Issue #7083 (R2): a compact "folder gone" chip for a session whose working
 * folder no longer exists, mounted on row 1 of the session list row and of the
 * session header. The path is in the chip's accessible name and in its tooltip,
 * which opens on hover or focus and, on a touch device, on tap (the opening tap
 * is consumed by `HoverTooltipButton`, and the row never sees it). The field is
 * set by the owning node's server; nothing here reads the disk.
 */
export function WorkingFolderMissingChip({
  workingFolderMissing,
}: WorkingFolderMissingChipProps) {
  if (!workingFolderMissing) return null;
  const sentence = `Working folder gone: ${workingFolderMissing.path}`;
  return (
    <HoverTooltipButton
      type="button"
      data-testid="working-folder-missing-chip"
      content={sentence}
      aria-label={sentence}
      onPointerDown={stop}
      onMouseDown={stop}
      onTouchStart={stop}
      onTouchEnd={stop}
      onClick={stop}
      className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] px-1.5 py-0.5 text-[length:var(--text-caption-xs)] font-medium leading-none text-[var(--app-badge-error-text)]"
    >
      folder gone
    </HoverTooltipButton>
  );
}
