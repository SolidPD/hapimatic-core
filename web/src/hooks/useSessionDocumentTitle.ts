// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiClient } from "@/api/client";
import type { PaneView } from "@/components/SplitPaneContentView";
import { useSession } from "@/hooks/queries/useSession";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { getSessionTitle, type SessionTitleSource } from "@/lib/sessionHelpers";

/**
 * A session's browser-tab title: "(3) 🔧 Name - Hapimatic". The number is the
 * session's open pins, first, so it stays readable in a narrow tab (as Gmail
 * shows unread mail). Nothing is shown at zero or while the count is unknown
 * (Pins off, or an older node).
 */
export function sessionDocumentTitle(
  session: (SessionTitleSource & { emoji?: string | null }) | null,
  openPinCount: number | undefined
): string {
  if (!session) return "Hapimatic";
  const count = openPinCount ? `(${openPinCount}) ` : "";
  const emoji = session.emoji ? `${session.emoji} ` : "";
  return `${count}${emoji}${getSessionTitle(session)} - Hapimatic`;
}

/**
 * Names the browser tab after the session and its open pins, both from
 * `useSession`. Every session tab's page calls it (Chat, Pins, Terminal,
 * Files, ...), so the count does not vanish on leaving Chat. The count follows
 * live pin events, in a background tab too.
 */
export function useSessionDocumentTitle(
  session: (SessionTitleSource & { emoji?: string | null }) | null,
  openPinCount: number | undefined
): void {
  useDocumentTitle(sessionDocumentTitle(session, openPinCount));
}

/**
 * Names the browser tab on the session list: "Sessions - Hapimatic", or in split
 * view the one session open beside the list, as on that session's own page. With
 * a session in both panes neither is the tab's, so the list's name stays. The
 * pane itself loads the session and keeps it fresh; this only reads it.
 */
export function useSessionListDocumentTitle(
  api: ApiClient | null,
  panes: PaneView[]
): void {
  const open = panes.flatMap(p => (p.type === "session" ? [p.sessionId] : []));
  const sessionId = open.length === 1 ? open[0] : null;
  const { session, openPinCount } = useSession(api, sessionId, false, {
    enabled: false,
  });
  useDocumentTitle(
    session
      ? sessionDocumentTitle(session, openPinCount)
      : "Sessions - Hapimatic"
  );
}
