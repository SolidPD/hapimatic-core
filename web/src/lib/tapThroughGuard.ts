// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The second tap of a double tap does nothing to what lay below a dialog that
 * the first tap closed (#7562).
 *
 * A dialog leaves the page in the same turn as the tap that closes it. The
 * second tap is then a real tap on the card, the row or the button that now
 * lies under the finger. No handler inside the dialog can hear it, so this
 * listens at the window, before React and before the dialog library:
 *
 * - **The second tap.** A press is taken away whole when the last one began in
 *   a dialog or menu that has left the page since, was released at most
 *   `TAP_HOLD_MS` ago, and lay at most `TAP_HOLD_PX` away.
 * - **The end of a press that began in a dialog.** When the dialog leaves while
 *   the finger is down (a server's answer closes it, a menu has faded out), the
 *   rest of that press is taken away too: it was never meant for what lies
 *   below now. Code that heard it begin and waits at the document for its end
 *   (a drag library's own sensor) is told `pointercancel` in its place, or it
 *   would wait on and lift the row. The page's own drag sensors do not hear
 *   such a press begin (`ownBox.ts`).
 *
 * Both are comparisons made when an event comes. There is no timer and no layer
 * that stays, so nothing can be left standing when the page changes. What must
 * not be lost:
 *
 * - Typed words: a text field and the terminal always take the press.
 * - The keyboard: a key ends the hold, and a click made by a key or by code
 *   (`detail` 0) always passes.
 * - A scroll: a press that becomes one is never cancelled, only kept from the
 *   page's own touch code, which did not hear it begin.
 * - A click that no press came before (a screen reader, voice control, an
 *   extension): an event is taken away only while the press it can belong to is
 *   down, or at most `TAP_HOLD_MS` after its release.
 *
 * A layer is found by its role. One drawn by hand that has none carries
 * `data-tap-layer`. The onboarding guide (`aria-modal="false"`) is no layer
 * here: it is drawn anew for each step, and quick taps on "Next" are wanted.
 */

/**
 * How long after its release a tap still counts as the first of two, in ms. The
 * longest gap tried by a tester was 400 ms, and 500 ms is the usual double-click
 * time of a desktop.
 */
export const TAP_HOLD_MS = 500;

/**
 * How far from the first tap the second one may lie, in CSS px. Just less than
 * the distance between the middles of two neighbouring icon buttons (34 px), so
 * that a quick tap elsewhere is not lost.
 */
export const TAP_HOLD_PX = 32;

/** Every dialog, menu and hand-drawn layer. `ownBox.ts` finds them by it too. */
export const LAYER =
  '[role="dialog"]:not([aria-modal="false"]), [role="menu"], [data-tap-layer]';

const TYPED_IN =
  '.xterm, textarea, [contenteditable]:not([contenteditable="false"]), ' +
  'input:not([type="button"], [type="checkbox"], [type="color"], ' +
  '[type="file"], [type="image"], [type="radio"], [type="range"], ' +
  '[type="reset"], [type="submit"])';

/**
 * What else a taken event is stopped from doing: `mousedown` moves the focus,
 * `click` follows a link, and iOS opens a select from `touchend`. The beginning
 * of a finger's press is left out, because a scroll may start with it.
 */
const CANCELLED = new Set([
  "touchend",
  "mousedown",
  "mouseup",
  "contextmenu",
  "click",
]);

interface Press {
  /** The dialog or menu it began in. */
  layer: Element | null;
  x: number;
  y: number;
  /** When it was released; until then, when it began. */
  at: number;
  down: boolean;
  /** It is the second tap: taken away from its beginning on. */
  second: boolean;
  /** Its `pointerdown` has come. */
  pointed: boolean;
  /** The browser made a scroll of it. */
  scrolls: boolean;
}

const closest = (event: Event, selector: string): Element | null =>
  event.target instanceof Element ? event.target.closest(selector) : null;

/** React may keep the element for what it draws next: then it is no layer now. */
const hasLeft = (press: Press): boolean =>
  press.layer !== null &&
  !(press.layer.isConnected && press.layer.matches(LAYER));

/** Starts the guard and returns its removal. `main.tsx` calls it once. */
export function installTapThroughGuard(): () => void {
  /** What the next press is compared with: the last one that was no second. */
  let last: Press | null = null;
  /** The newest press, second or not. */
  let press: Press | null = null;
  /** Its finger. A further one is let through, down and up alike. */
  let finger: number | null = null;

  /** Judges a press, once, at whichever of its two beginnings comes first. */
  const begin = (
    event: Event,
    { clientX, clientY }: { clientX: number; clientY: number },
    pointed: boolean
  ): void => {
    const x = clientX;
    // With an iPhone's keyboard up, the same spot of the glass has another
    // clientY before and after a dialog with a text field closes.
    const y = clientY - (window.visualViewport?.offsetTop ?? 0);
    const at = event.timeStamp;
    const second =
      last !== null &&
      hasLeft(last) &&
      at >= last.at &&
      at - last.at <= TAP_HOLD_MS &&
      Math.hypot(x - last.x, y - last.y) <= TAP_HOLD_PX &&
      !closest(event, TYPED_IN);
    const layer = closest(event, LAYER);
    const next = { layer, x, y, at, second, pointed };
    press = { ...next, down: true, scrolls: false };
    // `last` stays through a second tap: a third is held too, in the same time.
    if (second) event.stopImmediatePropagation();
    else last = press;
  };

  /**
   * An event is a part of the newest press while that is down, and for a short
   * time after its release, because a finger's mouse events come then. Never by
   * the age of the first tap: a held press may outlast that. One older than the
   * release is no stranger either: when a page stood still, the mouse events of
   * an earlier tap come after the newest one, with their own time.
   */
  const isPart = (event: Event): boolean =>
    press !== null && (press.down || event.timeStamp - press.at <= TAP_HOLD_MS);

  /** Every event of a press after the one it was judged at. */
  const goOn = (event: Event): void => {
    if (!press || !isPart(event)) return;
    // The browser makes no mouse event of a scroll, so this one is another's.
    if (press.scrolls && !event.type.startsWith("touch")) return;
    if (!press.second && !hasLeft(press)) return;
    if (closest(event, TYPED_IN)) return;
    event.stopImmediatePropagation();
    if (CANCELLED.has(event.type) && event.cancelable && !press.scrolls)
      event.preventDefault();
  };

  const release = (event: Event): void => {
    // A `touchend` of its finger is its own, however late a slow page hears it.
    if (press && (event.type === "touchend" || isPart(event))) {
      press.at = event.timeStamp;
      press.down = false;
    }
    goOn(event);
  };

  /**
   * The end of a press whose beginning the page heard: when it is taken away,
   * the document is told that the press was cancelled, as a browser tells it.
   * What lies below hears nothing. Of a second tap the page heard nothing, so
   * there is nothing to cancel.
   */
  const pointerUp = (event: PointerEvent): void => {
    const heard = press !== null && isPart(event) && !press.second;
    release(event);
    if (!heard || !press || !hasLeft(press) || closest(event, TYPED_IN)) return;
    const Kind = event.constructor as typeof PointerEvent;
    document.dispatchEvent(new Kind("pointercancel", event));
  };

  const pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      last = press = null;
    } else if (press && !press.pointed && isPart(event)) {
      // Its touch events came first (a test tool's order).
      press.pointed = true;
      goOn(event);
    } else {
      begin(event, event, true);
    }
  };

  const touchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) return;
    finger = event.touches[0].identifier;
    if (press?.pointed && press.down) goOn(event);
    else begin(event, event.touches[0], false);
  };

  /** The browser scrolls with this finger: it was no tap, so none follows it. */
  const scroll = (event: PointerEvent): void => {
    if (event.target === document) return; // `pointerUp` sent this one
    last = null;
    if (press) press.scrolls = true;
  };

  const click = (event: MouseEvent): void => {
    if (event.detail === 0) return;
    goOn(event);
    // It comes after the release of its press, also when that went to a dialog
    // that had left and was not heard here. On a busy page it can be the first
    // tap's, while the second one is under way: older than that press, it does
    // not end it.
    if (press?.down && event.timeStamp >= press.at) {
      press.at = event.timeStamp;
      press.down = false;
    }
  };

  const first = (handle: (event: PointerEvent) => void) => (e: PointerEvent) =>
    e.isPrimary ? handle(e) : undefined;
  const ofFinger = (handle: (event: Event) => void) => (e: TouchEvent) =>
    Array.from(e.changedTouches).some(touch => touch.identifier === finger)
      ? handle(e)
      : undefined;

  const removal = new AbortController();
  const on = <K extends keyof WindowEventMap>(
    type: K,
    handle: (event: WindowEventMap[K]) => void,
    passive = false
  ): void =>
    window.addEventListener(type, handle, {
      capture: true,
      passive,
      signal: removal.signal,
    });

  on("pointerdown", first(pointerDown));
  on("touchstart", touchStart, true);
  // hooks/usePreventRubberBand would judge the move by an older touchstart, and
  // could cancel the scroll.
  on("touchmove", ofFinger(goOn), true);
  on("pointerup", first(pointerUp));
  on("touchend", ofFinger(release));
  on("mousedown", goOn);
  on("mouseup", goOn);
  on("contextmenu", goOn);
  on("click", click);
  on("pointercancel", first(scroll));
  on("touchcancel", () => (last = press = null));
  on("keydown", () => (last = null));

  return () => removal.abort();
}
