// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The permanent element behind the frame, or at the end of the page's box (#8129).
 * Tailwind's `space-*` rules end in `:not(:last-child)`. When an element becomes
 * the last one of its box, or stops being it, WebKit works out the style of
 * everything inside it anew: 5 s each time in a chat with 650 messages, and a
 * tap on the gear did it twice. While this empty one is there, neither the frame
 * nor the page is ever the last, whatever comes and goes beside them. Do not
 * remove it. `index.html` has the same one behind `#root`.
 */
export function TreeEnd() {
  return <div hidden data-tree-end="" />;
}
