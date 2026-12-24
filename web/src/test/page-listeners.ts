// SPDX-License-Identifier: AGPL-3.0-only
import { onlineManager } from "@tanstack/react-query";
import { vi } from "vitest";

/**
 * What a page listens to goes with it. In a test the next page runs in the same
 * window: a notes keeper that is still owed something (#3636) would hear the
 * page hide and the reconnect of the next page, and put its words on the device
 * they share. Call it before the page is drawn, and what it returns at the end.
 */
export function trackListeners(): () => void {
  const targets = [window, document];
  const spies = targets.map(target => vi.spyOn(target, "addEventListener"));
  const online = vi.spyOn(onlineManager, "subscribe");
  return () => {
    spies.forEach((spy, i) => {
      for (const [type, listener] of spy.mock.calls)
        // React listens for this one once per document, for every page after it.
        if (type !== "selectionchange")
          targets[i].removeEventListener(type, listener as EventListener);
      spy.mockRestore();
    });
    for (const { value } of online.mock.results)
      if (typeof value === "function") value();
    online.mockRestore();
  };
}
