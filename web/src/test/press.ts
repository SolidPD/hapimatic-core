// SPDX-License-Identifier: AGPL-3.0-only
import { fireEvent } from "@testing-library/react";

/**
 * One press as a browser sends it, for tests that depend on the order, the
 * place and the time of its events (#7562).
 *
 * - Every event carries what a real one does and `fireEvent` alone leaves out:
 *   `isPrimary`, `button`, `detail`, the coordinates and the `timeStamp`.
 *   Without them a test passes for the wrong reason: a pointer event that is
 *   not primary and a click with `detail` 0 are ignored by the code under test.
 * - The touch events go to the element that lay there at `touchstart`, also
 *   when it has left the page since, as in a browser. `window` then does not
 *   hear them. (An engine may choose it at `pointerdown` already; to ask again
 *   is the harder case for a listener.) All other events go to what lies there
 *   at their own time.
 * - A browser that is told not to go on (`touchend` cancelled) sends no mouse
 *   events. This helper still sends them, so a test sees what each one meets.
 */

/** Browsers send a finger's pointer events first; a test tool may not. */
const ORDER = {
  mouse: ["pointerdown", "mousedown", "pointerup", "mouseup", "click"],
  finger: [
    "pointerdown",
    "touchstart",
    "pointerup",
    "touchend",
    "mousedown",
    "mouseup",
    "click",
  ],
  "finger, touch events first": [
    "touchstart",
    "touchend",
    "pointerdown",
    "mousedown",
    "pointerup",
    "mouseup",
    "click",
  ],
} as const;

export type Hand = keyof typeof ORDER;
export const HANDS = Object.keys(ORDER) as Hand[];

/** The events one press of this hand is made of, in their order. */
export const eventsOf = (hand: Hand): readonly string[] => ORDER[hand];

interface At {
  x?: number;
  y?: number;
  /** The event's `timeStamp`, in ms. */
  at: number;
  hand?: Hand;
  /** Anything a case needs otherwise: `button`, `detail`, `isPrimary`, `touches`. */
  more?: Record<string, unknown>;
}

/** jsdom has no `PointerEvent`. This one can be made from another, as a real one. */
class MadeUpPointerEvent extends MouseEvent {
  readonly isPrimary: boolean;
  constructor(type: string, init: PointerEventInit) {
    super(type, init);
    this.isPrimary = init.isPrimary ?? false;
  }
}

/** Sends one event of a press to `target` and returns it. */
export function pressEvent(
  type: string,
  target: Element,
  { x = 200, y = 400, at, hand = "mouse", more = {} }: At
): Event {
  const Kind = type.startsWith("pointer") ? MadeUpPointerEvent : MouseEvent;
  const event = new Kind(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 0,
    detail: 1,
    clientX: x,
    clientY: y,
  });
  const touch = { identifier: 0, target, clientX: x, clientY: y };
  const fields: Record<string, unknown> = {
    timeStamp: at,
    ...(type.startsWith("pointer") && {
      isPrimary: true,
      pointerId: 1,
      pointerType: hand === "mouse" ? "mouse" : "touch",
    }),
    ...(type.startsWith("touch") && {
      touches: type === "touchend" ? [] : [touch],
      changedTouches: [touch],
    }),
    ...more,
  };
  for (const [name, value] of Object.entries(fields))
    Object.defineProperty(event, name, { configurable: true, value });
  fireEvent(target, event);
  return event;
}

interface Press extends At {
  /** How long the finger or the button stays down, in ms. */
  lasts?: number;
  /** Runs while it is down: a server's answer that closes a dialog. */
  meanwhile?: () => void;
}

/**
 * Sends a whole press that begins at `at`. `target` is asked again before each
 * event, as a browser looks up what lies at the place.
 */
export function press(
  target: () => Element,
  { at, hand = "mouse", lasts = 30, meanwhile, ...rest }: Press
): Event[] {
  let touched: Element | null = null;
  let down = true;
  return ORDER[hand].map(type => {
    if (down && /(up|end)$/.test(type)) {
      down = false;
      meanwhile?.();
    }
    if (type === "touchstart") touched = target();
    const to = type.startsWith("touch") && touched ? touched : target();
    return pressEvent(type, to, {
      ...rest,
      hand,
      at: down ? at : at + lasts,
    });
  });
}
