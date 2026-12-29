// SPDX-License-Identifier: AGPL-3.0-only
import type { SyntheticEvent } from "react";
import { LAYER } from "./tapThroughGuard";

/**
 * True when the event happened inside the DOM box of the element that handles
 * it (#7544).
 *
 * A dialog, a menu or a tooltip bubble is drawn through a portal into `<body>`,
 * but React passes its events up its OWN component tree. So a clickable card or
 * row that holds a dialog also gets every click made in that dialog, and must
 * drop it: its box does not hold the target.
 *
 * - This is not `target === currentTarget`: a tap on the card's text must act.
 * - A layer drawn WITHOUT a portal (the emoji picker, "Session IDs") lies inside
 *   the box and is not the card's either (#7551). It is found by the marks of
 *   `tapThroughGuard.ts`; one that has none of them is not known here.
 * - A drawer that is a dialog itself, and a card that stands in a dialog, are
 *   still their own box.
 *
 * A handler for a hold, a swipe or a pull asks this at the beginning of the
 * press, and leaves the end alone: what began outside must still be ended.
 */
export function isInOwnBox(
  event: Pick<SyntheticEvent<Element>, "target" | "currentTarget">
): boolean {
  const { target, currentTarget } = event;
  if (!(target instanceof Node) || !currentTarget.contains(target))
    return false;
  const layer = target instanceof Element ? target.closest(LAYER) : null;
  return !layer || layer === currentTarget || !currentTarget.contains(layer);
}
