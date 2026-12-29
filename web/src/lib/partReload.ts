// SPDX-License-Identifier: AGPL-3.0-only
import { pinsAnswersAtRisk, reloadWhenPinsSaved } from "./sw-update";

/**
 * One reload for a missing part and no more (#8060).
 *
 * A part of the app whose file is gone (an update took it) makes the app load
 * itself anew (main.tsx, `vite:preloadError`). A page that starts well does not
 * mean that the part is back, so each build gets one such reload in a tab. When
 * the part fails again, the page stays and its own sign offers the reload.
 */
export const PART_RELOAD_KEY = "hapi:chunk-reload-once";

/** The page's main script: its name changes with every build. */
function currentBuild(): string {
  return (
    document.querySelector<HTMLScriptElement>('script[type="module"][src]')
      ?.src ?? ""
  );
}

/** Uses up this build's one reload; false when it was used before. */
function takePartReload(): boolean {
  const build = currentBuild();
  try {
    if (sessionStorage.getItem(PART_RELOAD_KEY) === build) return false;
    sessionStorage.setItem(PART_RELOAD_KEY, build);
    return true;
  } catch {
    // no store to keep it in: a page that a reload opened does not ask again
    const [entry] = performance.getEntriesByType("navigation");
    return (
      (entry as PerformanceNavigationTiming | undefined)?.type !== "reload"
    );
  }
}

/**
 * A part is missing. The hold for Pins answers comes before the early exit
 * (#7310 F1): while answers stand only in this page's memory, the page says so
 * and its reload waits for them, also when the one reload is used up.
 */
export function reloadForMissingPart(): void {
  if (!takePartReload() && !pinsAnswersAtRisk()) return;
  reloadWhenPinsSaved("chunk-load");
}
