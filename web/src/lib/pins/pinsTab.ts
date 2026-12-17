// SPDX-License-Identifier: AGPL-3.0-only

/** #6994 (PR-C, SR11): this tab's Pins id; see {@link pinsTabId}. */
export const PINS_TAB_KEY = "hapi:pinsTab:v1";
const PINS_TAB_ID = /^[A-Za-z0-9_-]{8,80}$/;
let pinsTab: string | null = null;

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * #6994 (PR-C, R16, SR11, N1): one random id per tab, kept in sessionStorage,
 * which is per tab and goes with it, so a new tab, or an app relaunched after
 * iOS closed it, gets a new id. It is never `pinsClientId()` (one per origin
 * store, shared by every tab on the address): the owning node tells a tab's
 * own unsent-words mark from another tab's by it. Made with `getRandomValues`
 * (a plain-HTTP tailnet address has no `randomUUID`), and kept in memory when
 * storage refuses it.
 */
export function pinsTabId(): string {
  if (pinsTab) return pinsTab;
  const store = sessionStore();
  try {
    const stored = store?.getItem(PINS_TAB_KEY);
    if (stored && PINS_TAB_ID.test(stored)) return (pinsTab = stored);
  } catch {
    // Storage disabled: an id for this page only.
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const id = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  try {
    store?.setItem(PINS_TAB_KEY, id);
  } catch {
    // Full or disabled storage: the id lives for this page.
  }
  return (pinsTab = id);
}

/** Tests only: forget the cached id, as a new page would. */
export function resetPinsTabForTest(): void {
  pinsTab = null;
}
