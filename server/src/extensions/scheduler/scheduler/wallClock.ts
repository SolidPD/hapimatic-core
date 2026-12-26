// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Counting by the clock on the wall (#7488): a day later it shows the same time,
 * also when the clocks were changed in between and only 23 hours have passed.
 */

const formats = new Map<string, Intl.DateTimeFormat>();
/** What was read, by zone and quarter of an hour: since 2023 no clocks change within one. */
const offsets = new Map<string, number>();

/** How far the clocks of a zone are ahead of UTC; one that does not exist is UTC. */
export function offsetAt(at: number, timeZone: string): number {
  const quarter = `${timeZone} ${Math.floor(at / (15 * 60_000))}`;
  const seen = offsets.get(quarter);
  if (seen !== undefined) return seen;
  let format = formats.get(timeZone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      return 0;
    }
    formats.set(timeZone, format);
  }
  const part: Record<string, number> = {};
  for (const { type, value } of format.formatToParts(at)) {
    part[type] = Number(value);
  }
  const { year, month, day, hour, minute, second } = part;
  const shown = Date.UTC(year, month - 1, day, hour, minute, second);
  if (offsets.size > 50_000) offsets.clear();
  offsets.set(quarter, shown - Math.floor(at / 1000) * 1000);
  return offsets.get(quarter)!;
}

/** What the wall of a zone shows, as a date whose UTC parts say it. */
export function onTheWall(at: number, timeZone: string): Date {
  return new Date(at + offsetAt(at, timeZone));
}

/**
 * `ms` later by the clock on the wall, or the change of the clocks when one lies
 * before that: from there the wall has to be read anew.
 */
export function turnOfTheClock(
  from: number,
  ms: number,
  timeZone: string
): number {
  const offset = offsetAt(from, timeZone);
  // In whole ms: a wait after errors can bring a part of one.
  let [before, after] = [Math.floor(from), Math.ceil(from + ms)];
  if (offsetAt(after, timeZone) === offset) return after;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (offsetAt(middle, timeZone) === offset) before = middle;
    else after = middle;
  }
  return after;
}

/**
 * When the clocks of a zone show `ms` more than they do at `start`. A time that
 * they skip comes an hour later; of one that they show twice, one is taken.
 */
export function laterByTheClock(
  start: number,
  ms: number,
  { timezone }: { timezone: string }
): number {
  const shown = start + offsetAt(start, timezone) + ms;
  const near = shown - offsetAt(start + ms, timezone);
  const at = shown - offsetAt(near, timezone);
  return offsetAt(at, timezone) === offsetAt(near, timezone)
    ? at
    : Math.max(at, near);
}
