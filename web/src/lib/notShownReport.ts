// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What this page knows of cards that could not be shown (#8047): each is
 * reported once, and a waiting request that was not shown once stays without
 * an Allow as long as it waits, whatever a later drawing brings.
 */
import { errorReporter } from "@/lib/error-reporter";

/** Where a card or a message was lost. */
export type NotShownPlace =
  | "reading"
  | "building"
  | "handing over"
  | "card"
  | "part"
  | "nested step"
  | "row"
  | "pin"
  | "footer";

const reported = new Set<string>();

/** The kind of an error, such as TypeError; never a text that it carries. */
function kindOf(error: unknown): string {
  try {
    const { name } = error as Error;
    return /^[A-Z][A-Za-z]{2,39}$/.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

/** A line of code: `at name (place:1:2)`, in Safari `name@place:1:2`. */
const CODE_LINE = /^(\s+at .*|[^\s@]*@\S*):\d+:\d+\)?$/;

/** The code lines of an error, without its message, which can quote a card. */
function codeLines(error: unknown): string | null {
  try {
    const { message, stack } = error as Error;
    if (typeof stack !== "string") return null;
    const lines = (message ? stack.replaceAll(message, "") : stack)
      .split("\n")
      .filter(line => CODE_LINE.test(line));
    return lines.length > 0 ? lines.join("\n") : null;
  } catch {
    return null;
  }
}

/** The console's line for a lost card: the kind and the code, never the text. */
export function lineOf(error: unknown): string {
  const said = `A card could not be shown: ${kindOf(error)}`;
  return [said, codeLines(error)].filter(Boolean).join("\n");
}

/** Once for each session and card in a loaded page. Never throws. */
export function reportNotShown(lost: {
  sessionId: string | null;
  card: string;
  place: NotShownPlace;
  tool?: string | null;
  error: unknown;
}): void {
  const key = `${lost.sessionId ?? ""}|${lost.card}`;
  if (reported.has(key)) return;
  reported.add(key);
  const kind = kindOf(lost.error);
  try {
    errorReporter.report({
      message: `A card could not be shown (${lost.place}): ${kind}`,
      stack: codeLines(lost.error),
      category: "card-not-shown",
      severity: "error",
      sessionId: lost.sessionId,
      context: JSON.stringify({ place: lost.place, tool: lost.tool ?? null }),
    });
  } catch {
    // The report is the lesser thing: the chat goes on
  }
}

type Waiting = { id: string; createdAt?: number | null };

/** The times at which each request asked; null is a time nobody could read. */
const kept = new Map<string, Set<number | null>>();

const timeOf = (request: Waiting): number | null => request.createdAt ?? null;

/** A waiting request was not shown: no Allow for it on this page any more. */
export function keepFromAllow(sessionId: string, request: Waiting): void {
  const key = `${sessionId}|${request.id}`;
  const times = kept.get(key) ?? new Set();
  kept.set(key, times.add(timeOf(request)));
}

/** Whether a request that waits was not shown before. No word is compared. */
export function isKeptFromAllow(
  sessionId: string,
  request: (Waiting & { status: string }) | undefined
): boolean {
  if (request?.status !== "pending") return false;
  const times = kept.get(`${sessionId}|${request.id}`);
  if (!times) return false;
  const time = timeOf(request);
  return time === null || times.has(time) || times.has(null);
}

/** For tests: a page that was loaded anew. */
export function forgetNotShown(): void {
  reported.clear();
  kept.clear();
}
