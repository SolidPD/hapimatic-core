// SPDX-License-Identifier: AGPL-3.0-only
import {
  useEffect,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useParams } from "@tanstack/react-router";
import { useAppContext } from "@/lib/app-context";
import { useSession } from "@/hooks/queries/useSession";
import { useSessionDocumentTitle } from "@/hooks/useSessionDocumentTitle";
import type { DesktopView as Viewer } from "@/components/DesktopView";
import { Button } from "@/components/ui/button";
import { StatePanel } from "@/components/ui/StatePanel";
import { LoadingState } from "@/components/LoadingState";
import { ViewPicker } from "@/components/session/ViewPicker";
import { SessionOfflineBar } from "@/components/session/SessionOfflineBar";
import { lazyWithPreload } from "@/lib/lazyWithPreload";
import { PINS_HOLD_TEXT } from "@/components/UpdateAvailableBadge";
import {
  isReloadHeldForPins,
  reloadWhenPinsSaved,
  subscribeReloadHeldForPins,
} from "@/lib/sw-update";

const VIEWER_CLASS = "rounded-md border border-[var(--app-border)] bg-black";

/**
 * The viewer, and noVNC with it, in a file of its own that this page does not
 * wait for (#8057). Every session view loads it in advance, together with this
 * page (DesktopViewer in routes/lazyPages.tsx), and this page asks for it when it
 * starts; whoever is here before the viewer sees the sign until it has come.
 */
export const DesktopView = lazyWithPreload<ComponentProps<typeof Viewer>>(
  () =>
    import("@/components/DesktopView").then(m => ({ default: m.DesktopView })),
  {
    fallback: (
      <ViewerFrame>
        <StatePanel variant="loading" title="Loading the desktop…" />
      </ViewerFrame>
    ),
    onLoadError: ViewerLoadError,
  }
);

function ViewerFrame({ children }: { children: ReactNode }) {
  return (
    <div className={`flex h-full items-center justify-center ${VIEWER_CLASS}`}>
      {children}
    </div>
  );
}

/**
 * The viewer's file did not come: the server was away, or an update replaced it
 * before this page had it. main.tsx has then already asked for one reload, which
 * waits while Pins answers are unsaved; the button asks for the same.
 */
function ViewerLoadError() {
  const held = useSyncExternalStore(
    subscribeReloadHeldForPins,
    isReloadHeldForPins,
    isReloadHeldForPins
  );
  return (
    <ViewerFrame>
      <StatePanel
        variant="error"
        title="The desktop could not be loaded"
        description={held ? PINS_HOLD_TEXT : undefined}
        action={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => reloadWhenPinsSaved("desktop-viewer")}
          >
            Reload
          </Button>
        }
      />
    </ViewerFrame>
  );
}

// The persistent Hapimatic ⇄ Desktop toggle (issue #2693, R3): this route IS the
// desktop half. Epic #3285 correction pass 1: the View Picker's Chat tab (S1,
// #3286) is the way back to the Hapimatic session UI — the old Back / "Desktop" /
// path header is gone, and the tab row is the top of the view. The View Picker
// greys this tab on an instance that cannot serve a desktop (server-reported
// `desktopEligible`), so this page is normally reached only where it can work.
export default function DesktopPage() {
  const { sessionId } = useParams({ from: "/sessions/$sessionId/desktop" });
  const { api, token } = useAppContext();
  const { session, openPinCount } = useSession(api, sessionId, true); // active-session polling
  useSessionDocumentTitle(session, openPinCount);

  // Opened by its address, the page would otherwise ask for the viewer only once
  // the session has come. A failure shows where the viewer would stand.
  useEffect(() => {
    DesktopView.preload().catch(() => {});
  }, []);

  if (!session) {
    return (
      <div className="flex h-full items-center justify-center">
        <LoadingState label="Loading session…" className="text-sm" />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <ViewPicker session={session} api={api} activeView="desktop" />

      {session.active ? null : (
        <SessionOfflineBar message="Session is offline. The desktop is unavailable." />
      )}

      <div className="relative flex-1 overflow-hidden bg-[var(--app-bg)]">
        <div className="mx-auto h-full w-full max-w-content p-3">
          {session.active ? (
            <DesktopView
              sessionId={sessionId}
              token={token}
              className={VIEWER_CLASS}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
