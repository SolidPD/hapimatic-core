// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Are the standing orders of a heartbeat job a path or text (#7511)?
 *
 * The page lets the owner choose "Inline text" or "File path" and stores both in
 * one field; nothing stored says which it was. The hub needs the answer to tell
 * the session what to do, and the edit form needs it to show the job as the hub
 * will send it, so both ask here.
 */

/**
 * The path, without blanks at both ends, or `null` for text.
 *
 * A path is one line without a blank that begins with `/`, `~/` or `~name/` and
 * goes on behind it. So a sentence that begins with a slash or a tilde is text,
 * and so is a path with a blank in it.
 */
export function standingOrdersPath(value: string): string | null {
  const trimmed = value.trim();
  return /^(?:\/|~[^\s/]*\/)\S+$/.test(trimmed) ? trimmed : null;
}
