// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #5825: a second program takes no session over.
 *
 * A `hapi` that begins inside a session inherits that session's tag
 * (`HAPI_SESSION_ID`). The tag is honest only when the daemon gave it, and the
 * daemon says so with `--started-by daemon`, an argument that no child inherits.
 * A start with an inherited tag and without that argument ends here, before it
 * has asked anybody anything.
 */
import { readSettings } from "@/persistence";

/** The end number of such a start. No other program of ours ends with it. */
export const INSIDE_SESSION_EXIT = 78;

/** How the terminal's sentence begins: the daemon looks for it in a window. */
const FIRST_WORDS = "This shell belongs to a Hapimatic session (";

/**
 * The daemon's answer when the program of its own start was refused by mistake.
 * The code brings the text to a waiting Reconnect's notice, and keeps a schedule
 * from starting a fresh session beside this one.
 */
export const REFUSED_START = {
  type: "error",
  code: "window_unclear",
  errorMessage:
    'This session did not start: its program could not tell that Hapimatic had begun it, and ended at once. Your conversation is kept. If this comes again at the next Reconnect, set "insideSessionGuard" to "observe" in this machine\'s Hapimatic settings.json and press Reconnect once more.',
} as const;

/** The inherited tag, or null when there is none or the daemon gave it. */
export function insideSessionTag(
  startedBy: string | undefined,
  env = process.env
): string | null {
  return startedBy === "daemon" ? null : env.HAPI_SESSION_ID || null;
}

/**
 * Ends this program when it began inside a session and the daemon did not start
 * it. `insideSessionGuard: "observe"` in settings.json lets it go on, as before
 * this rule; it is read at each such start, so it needs no restart.
 */
export async function endInsideSession(startedBy?: string): Promise<void> {
  const tag = insideSessionTag(startedBy);
  if (tag === null) return;
  // Whatever stands in the file, not only the two values the type names.
  const guard: unknown = (await readSettings()).insideSessionGuard;
  if (guard === "observe") return;
  const lines = [
    `${FIRST_WORDS}${tag}), so nothing was started here: a second program would take that session over.`,
    "To see your sessions: hapi api sessions list",
    "To start another session: hapi api sessions spawn, or use the app",
    'To write to one: hapi api sessions send <id> "<text>"',
    "To start one on purpose, also for another Hapimatic instance: use a shell in which HAPI_SESSION_ID is not set, with that instance's own HAPI_HOME, HAPI_SERVER_URL and CLI_API_TOKEN.",
  ];
  if (guard !== undefined && guard !== "refuse") {
    lines.push(
      `"insideSessionGuard" in settings.json is "${String(guard)}", which is not accepted (refuse or observe), so the start was refused.`
    );
  }
  console.error(lines.join("\n"));
  process.exit(INSIDE_SESSION_EXIT);
}

/**
 * Whether a window shows the sentence: a line that begins with its first words.
 * A narrow window breaks the line anywhere and drops a blank at the break, so
 * the lines are joined and compared without blanks.
 */
export function showsInsideSessionRefusal(windowText: string): boolean {
  const words = FIRST_WORDS.replace(/\s/g, "");
  const lines = windowText.split("\n").map(line => line.replace(/\s/g, ""));
  return lines.some((_, i) => lines.slice(i).join("").startsWith(words));
}
