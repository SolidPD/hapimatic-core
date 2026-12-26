// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The words that say the operator cannot see an HTML page in a pin (issue #7726),
 * until #6457 can show one.
 *
 * The hub stores a page as posted. A hub that took it out would read two posts that
 * differ only in their page as the same post, and would lose an ask: `reopen` on an
 * answered pin would change nothing. So nothing here reaches the store. A file that
 * is not HTML opens in the file viewer, so nothing is said of it (`isHtmlPage`).
 *
 * The words ride in the answer's `pin.status`, the one text of the hub that every
 * shipped `pin_post` and `pin_update` prints; a field of their own would be dropped
 * without a word by every session begun before the update. They stand ONLY in a
 * route's answer to a write, never in the store, an event or a read, because the
 * turn check (`pinTurnCheck.ts`) and the clients compare the plain status.
 *
 * The way out: while a node can show a page (#6457's switch), `pagesOf` returns none
 * for the kinds it shows. When every kind can, delete this file, its test, and its
 * three callers: `pinUpsertResponse`, the PUT to another node in `cliPins.ts`, and
 * the notice in `pinFenceIngest.ts`; then `PageEvidence`'s plain line, the page
 * folders in `PinFilesLine`, and `isHtmlPage`. A hub on this release that sends a pin
 * to a node that can show pages still says "cannot see": the owner answers the bare
 * status, which is also what an older owner answers.
 */
import {
  isHtmlPage,
  neutralizeApprovalTokens,
  type Pin,
  type PinEvidence,
} from "@hapi/protocol";

/** The most pages a text names; the rest are counted, because a pin may hold twenty. */
const NAMED_PAGES_MAX = 3;

/** The path of each HTML page in a pin's evidence, as posted, each once. */
export function pagesOf(content: {
  evidence?: readonly PinEvidence[];
}): string[] {
  const pages = (content.evidence ?? []).filter(isHtmlPage);
  return [...new Set(pages.map(item => item.path))];
}

/** "a", "a and b", "a, b, and c", then "a, b, c, and 2 more". */
function listed(pages: readonly string[]): string {
  const names = pages.slice(0, NAMED_PAGES_MAX);
  const more = pages.length - names.length;
  if (more > 0) names.push(`${more} more`);
  const last = names.pop() ?? "";
  if (names.length === 0) return last;
  return names.length === 1
    ? `${names[0]} and ${last}`
    : `${names.join(", ")}, and ${last}`;
}

/**
 * What the agent is told after the pin's status, and what to do instead. A second
 * post makes the operator choose again, so it is asked for "now" only right after a
 * change, before he has begun; and a live pin (a dashboard) is never answered, so
 * nothing holds its next post back.
 */
export function pagesNotShownWords(
  pages: readonly string[],
  pin: { live?: boolean; changed?: boolean } = {}
): string {
  const one = pages.length === 1;
  const { live = false, changed = true } = pin;
  const postIt = live
    ? "Post it again"
    : `If the pin can be answered without ${one ? "it" : "them"}, leave the pin as it is, because a change makes the operator choose again. ` +
      `If not, post it again${changed ? " now" : ""}`;
  return (
    `Saved, but the operator cannot see ${listed(pages)}: ` +
    `a pin cannot show ${one ? "an HTML page" : "HTML pages"} yet, only ${one ? "its name" : "their names"}. ` +
    `${postIt} with pictures of the ${one ? "page" : "pages"} (evidence of type image), ` +
    `with ${one ? "its" : "their"} text in the context, or with an address the operator can open without a sign-in.`
  );
}

/**
 * The chat line for a `hapi_pin` block, which has no tool answer: the operator reads
 * it. A path may hold an approval token, which is taken out; a key cannot
 * (`PinKeySchema`). No more is cleaned, because the block itself stands in the chat,
 * and the secret scrub would hide ordinary names such as `task-7726-...` (#4512).
 */
export function pagesNotShownNotice(
  key: string,
  pages: readonly string[]
): string {
  const one = pages.length === 1;
  return (
    `📌 The pin "${key}" was saved, but it cannot show ${listed(pages.map(neutralizeApprovalTokens))}: ` +
    `a pin cannot show ${one ? "an HTML page" : "HTML pages"} yet. ` +
    `Ask the agent for pictures of ${one ? "it" : "them"}, for ${one ? "its" : "their"} text in the pin, ` +
    `or for an address you can open without a sign-in.`
  );
}

/**
 * A write's answer with the words after the status of an open or live pin that holds
 * a page. Any other answer is returned as it is: a closed pin's plain status is how
 * the tool knows to report the answer on record, and a status another node worded is
 * not the bare word, so nothing is said twice. The pin given is never changed.
 */
export function sayPagesNotShown<T extends { pin: Pin; changed: boolean }>(
  answer: T,
  pages: readonly string[]
): T {
  const { status } = answer.pin;
  if (pages.length === 0 || (status !== "open" && status !== "live")) {
    return answer;
  }
  const words = pagesNotShownWords(pages, {
    live: status === "live",
    changed: answer.changed,
  });
  const said = `${status}. ${words}`;
  // The one cast: readers take any string here (`PinSchema.status`).
  return { ...answer, pin: { ...answer.pin, status: said as Pin["status"] } };
}
