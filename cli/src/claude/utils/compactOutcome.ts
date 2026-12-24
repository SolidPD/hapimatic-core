// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7442 (R4, R5): what became of a typed `/compact`.
 *
 * Claude Code runs `/compact` itself, and the run ends with a `success` result
 * whether the compaction worked or not (https://code.claude.com/docs/en/agent-sdk/skills,
 * "Compact history with /compact"). Two frames before it tell them apart:
 *   - `system/compact_boundary` with the trigger `manual`: it worked. The same
 *     page says that it comes only then, and that the result's text carries the
 *     reason when nothing could be compacted;
 *   - `system/status` with `compact_result`: `success`, or `failed` with a
 *     `compact_error`. The Agent SDK reference names both fields
 *     (https://code.claude.com/docs/en/agent-sdk/typescript, `SDKStatusMessage`)
 *     and does not say when they come. Not seen by us on a live stream.
 * A failure can come with neither, so success needs a sign of success and
 * everything else is a failure.
 *
 * Pure state: `claudeRemote` feeds it the stream and posts the line it gives.
 */
import { normalizeCompactBoundary } from "./harnessSignals";

export const COMPACTION_STARTED_LINE = "Compaction started";
export const COMPACTION_COMPLETED_LINE = "Compaction completed";
/** The process ended before the compaction had an outcome (R5). */
export const COMPACTION_UNFINISHED_LINE = "Compaction did not finish";
const COMPACTION_FAILED_LINE = "Compaction failed";

/** The longest reason shown after "Compaction failed: ". */
export const COMPACTION_REASON_MAX = 300;

function oneLine(text: unknown): string {
  if (typeof text !== "string") return "";
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > COMPACTION_REASON_MAX
    ? `${chars.slice(0, COMPACTION_REASON_MAX - 3).join("")}...`
    : chars.join("");
}

/** Reads the outcome of ONE `/compact` from the messages of its query. */
export class CompactOutcomeReader {
  private boundary = false;
  private reported: { ok: boolean; error?: unknown } | null = null;
  private settled = false;

  /** True until {@link settle} has given the compaction's line. */
  get open(): boolean {
    return !this.settled;
  }

  /** Call with every message of the query's stream; never throws. */
  observe(message: unknown): void {
    if (this.settled || !message || typeof message !== "object") return;
    if (normalizeCompactBoundary(message, 0)?.trigger === "manual") {
      this.boundary = true;
      return;
    }
    const frame = message as Record<string, unknown>;
    if (frame.type !== "system" || frame.subtype !== "status") return;
    // The last report counts: a first attempt can fail and a second one work.
    if (frame.compact_result === "success") {
      this.reported = { ok: true };
    } else if (frame.compact_result === "failed") {
      this.reported = { ok: false, error: frame.compact_error };
    }
  }

  /**
   * Call at every result of the query. Returns the line for the chat when the
   * result is the compaction's own, once. A result of another turn (a
   * background notification answered first) returns null; what was seen so far
   * belonged to that turn, an automatic compaction in it included.
   */
  settle(result: { num_turns?: number; result?: string }): string | null {
    if (this.settled) return null;
    if (!this.boundary && result.num_turns !== 0) {
      this.reported = null;
      return null;
    }
    this.settled = true;
    if (this.boundary || this.reported?.ok) return COMPACTION_COMPLETED_LINE;
    const reason = oneLine(this.reported?.error) || oneLine(result.result);
    return reason
      ? `${COMPACTION_FAILED_LINE}: ${reason}`
      : COMPACTION_FAILED_LINE;
  }
}
