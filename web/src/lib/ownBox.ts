// SPDX-License-Identifier: AGPL-3.0-only
import type { SyntheticEvent } from "react";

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
 * - An overlay drawn WITHOUT a portal is inside the box, so this check does not
 *   cover it; such an overlay has to hold its clicks back itself.
 */
export function isInOwnBox(
  event: Pick<SyntheticEvent<Element>, "target" | "currentTarget">
): boolean {
  return (
    event.target instanceof Node && event.currentTarget.contains(event.target)
  );
}
