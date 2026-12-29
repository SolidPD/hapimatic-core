// SPDX-License-Identifier: AGPL-3.0-only
// guardedDragSensors — the always-armed drag sensors shared by the session list
// (#3114) and the Account Usage page (#3537). Extracted verbatim from
// SessionListContainer so both surfaces arm a press-and-hold drag with the SAME
// activation constant and the SAME interactive-target veto — a behaviour-preserving
// move, not a change to the shipped #3114 physics.
//
// The whole row / card is the drag surface (no reorder mode). A drag only STARTS
// after the press-and-hold threshold elapses on a NON-interactive area: the guarded
// sensors veto drag activation when the press begins on an interactive child. Because
// the drag listeners live on the whole row/card, dnd-kit's sensors would otherwise
// fire on a press that begins on a button/link/input; `isInteractiveTarget` (the SAME
// selector the row/card tap guards use — SortableListEntry) is the shared exclusion,
// belt-and-suspenders with the children's own stopPropagation. A press in a dialog,
// a picker or a menu that the row opened reaches these handlers through React and
// arms nothing either (`isInOwnBox`, #7551).
import {
  PointerSensor,
  TouchSensor,
  type PointerSensorOptions,
  type TouchSensorOptions,
} from "@dnd-kit/core";
import type {
  PointerEvent as ReactPointerEvent,
  TouchEvent as ReactTouchEvent,
} from "react";
import { isInOwnBox } from "@/lib/ownBox";
import { isInteractiveTarget } from "./SortableListEntry";

// A single shared activation constant so on-device tuning of the press-and-hold
// threshold is a one-line change; delay-based on BOTH sensors so desktop
// click-and-hold and mobile tap-and-hold behave identically (~300ms).
export const DRAG_ACTIVATION = { delay: 300, tolerance: 8 } as const;

/**
 * How close to the top or bottom of the list a lifted row must be carried before
 * the list scrolls by itself: the nearest tenth of its height, instead of dnd-kit's
 * default fifth. With a fifth, a row picked up in the top or bottom 140px of a
 * phone screen scrolled the list on the first movement toward that edge, which
 * read as the page moving instead of the row. `x` keeps the library default: the
 * list never scrolls sideways.
 */
export const DRAG_EDGE_AUTO_SCROLL = { threshold: { x: 0.2, y: 0.1 } } as const;

/**
 * PointerSensor that refuses to arm a drag when the press begins on an interactive
 * child, and leaves a FINGER to the touch sensor.
 *
 * A finger fires `pointerdown` before `touchstart`, and the first sensor to claim a
 * press owns the drag, so without the `pointerType` check this sensor took every
 * finger drag. A page cannot stop the browser's own scrolling from a pointer event
 * (only `touch-action` can, and the rows must stay scrollable), so once the row
 * lifted, moving the finger scrolled the list and the browser cancelled the pointer:
 * the row dropped back and the page moved instead. `GuardedTouchSensor` listens to
 * `touchmove`, which it cancels while a drag is active, so the list holds still
 * under a lifted row. Mouse and pen stay here, and so does a finger in a browser
 * that sends no touch events (`sendsTouchEvents`), because there the touch sensor
 * would never hear the press and nothing could be dragged at all.
 */
/**
 * Whether the window an event came from gets touch events at all. Desktop
 * Firefox with touch events switched off still reports a finger as a pointer
 * of type "touch", with no `touchstart` after it.
 *
 * The test is the `TouchEvent` interface, never `"ontouchstart" in window`:
 * since Chrome 70, desktop Chrome and Edge leave the `ontouch*` attributes off
 * `window` while a touchscreen's touch events still arrive, so the attribute
 * reads false on a touchscreen laptop and would hand the finger back to this
 * sensor, with the scrolling it cannot stop.
 */
export function sendsTouchEvents(view: object | null | undefined): boolean {
  return view != null && "TouchEvent" in view;
}

export class GuardedPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (
        press: ReactPointerEvent,
        { onActivation }: PointerSensorOptions
      ): boolean => {
        if (!isInOwnBox(press)) return false;
        const { nativeEvent: event } = press;
        if (!event.isPrimary || event.button !== 0) return false;
        if (event.pointerType === "touch" && sendsTouchEvents(event.view))
          return false;
        if (isInteractiveTarget(event.target)) return false;
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

/** TouchSensor that refuses to arm a drag when the touch begins on an interactive child. */
export class GuardedTouchSensor extends TouchSensor {
  static activators = [
    {
      eventName: "onTouchStart" as const,
      handler: (
        press: ReactTouchEvent,
        { onActivation }: TouchSensorOptions
      ): boolean => {
        if (!isInOwnBox(press)) return false;
        const { nativeEvent: event } = press;
        if (event.touches.length > 1) return false;
        const target = event.touches[0]?.target ?? event.target;
        if (isInteractiveTarget(target)) return false;
        onActivation?.({ event });
        return true;
      },
    },
  ];
}
