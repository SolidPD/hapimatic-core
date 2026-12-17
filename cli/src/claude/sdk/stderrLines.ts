// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The SDK child's stderr helpers and the set_model target tracker, moved out of
 * `query.ts` to keep it under the #2077 line cap (#6550): the bounded stderr
 * ring, the chunk decoder and line splitter (S6, RS6), the unrecognized-model
 * marker hook (R1) and the targets a later `system.init` may report (R7).
 */
import { StringDecoder } from "node:string_decoder";
import { logger } from "@/ui/logger";
import { parseUnrecognizedModelLine } from "@/claude/utils/harnessSignals";

/**
 * Issue #1239 PR D: maximum bytes of child stderr to retain in the
 * post-mortem diagnostic ring buffer. Sized so the captured tail fits
 * comfortably in the SQLite `error_logs.context` field (TEXT column) and
 * the `~/.claude/logs/session-exits.jsonl` per-line entries stay well under
 * 16 KB even with full diagnostic enrichment. 8 KB is enough for a typical
 * Node/Bun stack trace (≤200 frames at ≤40 chars/frame).
 */
export const STDERR_TAIL_MAX_BYTES = 8192;

/**
 * Issue #1239 PR D: append `chunk` to a stderr ring-buffer string capped at
 * `maxLen` characters; older content is sliced off the front when the cap
 * is exceeded. Returns the new ring value (callers reassign).
 *
 * Pure function — extracted from the `child.stderr.on("data", ...)` handler
 * so the truncation invariant is testable without spawning a subprocess.
 * The cap counts characters, not bytes; stderr is decoded as UTF-8 strings
 * before reaching the ring so multi-byte sequences are preserved intact.
 */
export function appendToStderrRing(
  ring: string,
  chunk: string,
  maxLen: number = STDERR_TAIL_MAX_BYTES
): string {
  const combined = ring + chunk;
  return combined.length > maxLen
    ? combined.slice(combined.length - maxLen)
    : combined;
}

/**
 * Issue #6550: split buffered stderr text plus a new chunk into whole lines and
 * the trailing partial line, which stays buffered for the next chunk.
 */
export function splitStderrLines(
  buffer: string,
  chunk: string
): { lines: string[]; rest: string } {
  const lines = (buffer + chunk).split("\n");
  const rest = lines.pop() ?? "";
  return { lines, rest };
}

/**
 * Issue #6550 (S6, RS6): decodes the child's stderr across chunks, so a
 * multibyte character split between two chunks is not mangled, and splits it
 * into whole lines. `end()` flushes the decoder and returns the partial tail.
 */
export class StderrLineReader {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  write(data: Buffer): { chunk: string; lines: string[] } {
    const chunk = this.decoder.write(data);
    const split = splitStderrLines(this.buffer, chunk);
    this.buffer = split.rest;
    return { chunk, lines: split.lines };
  }

  end(): { chunk: string; rest: string } {
    const chunk = this.decoder.end();
    const rest = this.buffer + chunk;
    this.buffer = "";
    return { chunk, rest };
  }
}

/**
 * Issue #6550: call the unrecognized-model callback for a stderr line that
 * carries the marker. Never throws into the stderr loop.
 */
export function reportUnrecognizedModelLine(
  line: string,
  callback: ((model: string, querySource: string | null) => void) | undefined
): void {
  if (!callback) return;
  try {
    const parsed = parseUnrecognizedModelLine(line);
    if (parsed) callback(parsed.model, parsed.querySource);
  } catch (err) {
    logger.debug(
      `[harness-signals] unrecognized-model callback failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Issue #6550 (R7): the last `set_model` target that succeeded and one still in
 * flight; a later `system.init` may legitimately report either.
 */
export class SetModelTracker {
  last: string | null = null;
  inflight: string | null = null;

  async track(model: string, send: () => Promise<unknown>): Promise<void> {
    this.inflight = model;
    try {
      await send();
      this.last = model;
    } finally {
      if (this.inflight === model) this.inflight = null;
    }
  }
}
