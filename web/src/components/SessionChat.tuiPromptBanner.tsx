// SPDX-License-Identifier: AGPL-3.0-only
import type { Session } from "@/types/api";
import { Button } from "@/components/ui/button";
import { TerminalIcon } from "@/components/icons";

/**
 * Issue #1653: under the tmux/pty launchers a permission (or other
 * TUI-blocking) prompt renders ONLY in the terminal — invisible
 * here, so a blocked session looks frozen on "thinking" (the
 * frozen-session signature). This banner explains it and links to
 * the existing terminal route where the prompt can be answered; it
 * deliberately WINS over the subtle thinking dot in the composer
 * below. Gated on session.active so a dead/expired session never
 * shows a stale banner (pairs with the server-side dead-session
 * clear). Clears reactively when blockedOnTuiPrompt nulls (SSE
 * session-updated → session refetch).
 *
 * Moved out of SessionChat.tsx unchanged (#3962 PR-1, board-26 ruling on
 * HALT 02), so that file stays under the 1,500-line rule.
 */
export function SessionChatTuiPromptBanner(props: {
  session: Session;
  onOpenTerminal: () => void;
}) {
  return props.session.active && props.session.blockedOnTuiPrompt ? (
    <div className="px-3 pb-1">
      <Button
        type="button"
        variant="ghost"
        onClick={props.onOpenTerminal}
        title="Claude is blocked on a prompt in the terminal — open the terminal view to answer it"
        className="mx-auto flex h-auto w-full max-w-content items-center justify-start gap-2.5 whitespace-normal rounded-md border border-[var(--app-badge-warning-border)] bg-[var(--app-badge-warning-bg)] p-3 text-left text-sm font-normal text-[var(--app-badge-warning-text)] transition-opacity hover:bg-[var(--app-badge-warning-bg)] hover:text-[var(--app-badge-warning-text)] hover:opacity-90 active:opacity-90"
      >
        <TerminalIcon className="h-5 w-5 flex-shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">
            Waiting on a terminal prompt
          </span>
          <span className="block truncate opacity-90">
            {props.session.blockedOnTuiPrompt.message
              ? `${props.session.blockedOnTuiPrompt.message} — tap to open the terminal`
              : "Tap to open the terminal and answer"}
          </span>
        </span>
      </Button>
    </div>
  ) : null;
}
