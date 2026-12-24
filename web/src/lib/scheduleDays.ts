// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The days of a schedule: from the page's buttons to the hub's numbers and back.
 *
 * The page keeps the chosen days as seven yes or no values in the order of its
 * buttons, Monday first, and so do a person's saved defaults. The hub stores the
 * numbers of the chosen days and counts from Sunday, 0, to Saturday, 6
 * (`OperatingScheduleSchema` in `@hapi/protocol`). A button's position is never
 * a day number, so convert here wherever a list is sent or read (#7503).
 */

/** The hub's number of each button, M T W T F S S. */
const HUB_DAY_OF_BUTTON: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** The hub's numbers of the chosen days, in ascending order. */
export function buttonsToHubDays(chosen: readonly boolean[]): number[] {
  return HUB_DAY_OF_BUTTON.filter((_, button) => chosen[button]).sort(
    (a, b) => a - b
  );
}

/** Which buttons are lit for a stored list of the hub's numbers. */
export function hubDaysToButtons(hubDays: readonly number[]): boolean[] {
  return HUB_DAY_OF_BUTTON.map(day => hubDays.includes(day));
}
