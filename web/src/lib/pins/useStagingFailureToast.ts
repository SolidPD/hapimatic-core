// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect } from "react";
import { useToast } from "@/components/Toast";
import {
  markStagingFailureReported,
  subscribeStagingFailure,
  useStagingFailure,
} from "@/lib/pins/staging";

/**
 * #6450: say once, through the toast channel, that this device could not save
 * staged answers (full or disabled storage). They keep working until the page
 * closes. Mounted by both Submit bars; the first to see the failure reports it.
 */
export function useStagingFailureToast(): void {
  const failed = useStagingFailure();
  const { showToast } = useToast();
  useEffect(() => {
    if (!failed) return;
    markStagingFailureReported();
    showToast(
      "This device could not save your staged answers. They are kept until you close the page, so Submit before then",
      { type: "warning" }
    );
  }, [failed, showToast]);
}

/**
 * #7310 (F1): the Submit path's code: the Submit dialog (the chat strip loads
 * it lazily) and the Pins page. Loaded at staging's first refusal, while the
 * server still has these chunks, so a page held past an update with answers
 * only in memory can still open them and Submit.
 */
export function loadPinsSubmitCode() {
  return Promise.all([
    import("@/components/pins/PinsSubmitDialog"),
    import("@/routes/sessions/pins"),
  ]);
}

let preloadRan = false;
let preloadOff: (() => void) | null = null;

/**
 * #7310 (F1): run the preload once per page when staging first fails to save,
 * from staging's own failure, so it never waits for a Submit bar to mount. A
 * failed load is dropped: the chunk is gone already, and a later import of it
 * takes main.tsx's chunk-load path, which waits while the answers are unsaved.
 */
export function installPinsPreloadOnStagingFailure(
  load: () => Promise<unknown> = loadPinsSubmitCode
): void {
  if (preloadOff !== null) return;
  preloadOff = subscribeStagingFailure(() => {
    if (preloadRan) return;
    preloadRan = true;
    void load().catch(() => {});
  });
}

/** Test-only: drop the listener and the once flag. */
export function __resetPinsPreloadForTests(): void {
  preloadOff?.();
  preloadOff = null;
  preloadRan = false;
}

// The chat strip (main bundle) imports this module, so this runs at boot.
installPinsPreloadOnStagingFailure();
