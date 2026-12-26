// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one check of `--started-by`, for the five commands that read it (#5348 F4, #7541).
 * No imports here: `hapi gemini`'s command module loads on every CLI start.
 *
 * `at` is the index of the flag itself, so a loop calls these with `i++`. With `++i` the
 * word after the word would be read, and `--started-by daemon` refused.
 */

/** The two words Hapimatic itself writes after `--started-by`. */
export type StartedBy = "daemon" | "terminal";

export const STARTED_BY_REFUSAL = "--started-by needs daemon or terminal.";

/**
 * The word after the `--started-by` at `args[at]`, or null when it is missing or any
 * other word. A flag there is another word, so it is never taken as the value.
 */
export function readStartedBy(
  args: readonly string[],
  at: number
): StartedBy | null {
  const word = args[at + 1];
  return word === "daemon" || word === "terminal" ? word : null;
}

/** The same, for a command whose own `catch` prints the error and exits 1. */
export function requireStartedBy(
  args: readonly string[],
  at: number
): StartedBy {
  const word = readStartedBy(args, at);
  if (word === null) throw new Error(STARTED_BY_REFUSAL);
  return word;
}
