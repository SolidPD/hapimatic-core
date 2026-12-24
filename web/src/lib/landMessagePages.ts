// SPDX-License-Identifier: AGPL-3.0-only
import { replaceEqualDeep, type InfiniteData } from "@tanstack/react-query";
import { mergeMessages } from "@/lib/messages";
import type { MessagesResponse } from "@/types/api";

type MessagePages = InfiniteData<MessagesResponse>;

/**
 * #7581: the pages of a chat when a fetch lands. The query library puts the
 * fetched pages in the place of the cached ones, so a message that arrived live
 * while the fetch was under way would leave the screen. This keeps it, in the
 * first page.
 *
 * Which cached messages are kept: those that are not in the fetched pages
 * although they lie inside the span these cover (at or above the oldest fetched
 * number). The hub reads a page in one go and never removes a single message, so
 * the fetched pages lack such a message only because it was stored after its
 * page was read, or because a late message pushed it over the border between two
 * page reads. For "Load older" the pages loaded before are the cache's own copy
 * from the start of the fetch.
 *
 * A cached number can only be too low, never too high, because a late message
 * moves the later numbers up (#952). What lies below the span is trimmed, and
 * "Load older" brings it back.
 *
 * The library calls this for `setQueryData` as well: a writer that takes ONE
 * message out of this cache would be undone here and needs a way of its own.
 */
export function landMessagePages(
  current: MessagePages | undefined,
  landed: MessagePages
): MessagePages {
  const first = landed.pages[0];
  if (!current || !first) return replaceEqualDeep(current, landed);

  const landedIds = new Set<string>();
  let oldestSeq = Infinity;
  for (const page of landed.pages) {
    for (const message of page.messages) {
      landedIds.add(message.id);
      if (typeof message.seq === "number" && message.seq < oldestSeq) {
        oldestSeq = message.seq;
      }
    }
  }
  const arrived = current.pages
    .flatMap(page => page.messages)
    .filter(
      message =>
        !landedIds.has(message.id) &&
        (landedIds.size === 0 ||
          typeof message.seq !== "number" ||
          message.seq >= oldestSeq)
    );
  if (arrived.length === 0) return replaceEqualDeep(current, landed);
  return replaceEqualDeep(current, {
    ...landed,
    pages: [
      { ...first, messages: mergeMessages(first.messages, arrived) },
      ...landed.pages.slice(1),
    ],
  });
}
