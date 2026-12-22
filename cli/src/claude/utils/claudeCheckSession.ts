// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { logger } from "@/ui/logger";
import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { getProjectPath } from "./path";

/** How much of a transcript one read takes; the first good line is usually in it. */
const PIECE_BYTES = 256 * 1024;
/** A longer line is skipped, so memory stays bounded whatever the file holds. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** There is no such file, and no failed look: the last one cannot even be one. */
const NO_SUCH_FILE = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

/**
 * Issue #7443: the transcript is there, or may be, but the look at it failed
 * (ENOMEM, EIO, EACCES, EMFILE, a stale network file). Never read it as "no such
 * conversation": that would start a new, empty one in its place.
 */
export class TranscriptUnreadableError extends Error {
  readonly file: string;
  readonly code: string;

  constructor(file: string, cause: unknown) {
    const code =
      (cause as NodeJS.ErrnoException | null)?.code ?? "unknown error";
    super(`The conversation file cannot be read (${code}): ${file}`, { cause });
    this.name = "TranscriptUnreadableError";
    this.file = file;
    this.code = code;
  }
}

/** The file calls of {@link transcriptHasMessage}; tests pass their own. */
export type TranscriptIo = Pick<
  typeof import("node:fs"),
  "openSync" | "readSync" | "closeSync"
>;

/** Whether one line of a transcript is a message: JSON with a `uuid`. */
function isMessageLine(line: Buffer): boolean {
  const text = line.toString("utf-8"); // no memory for it is a failed look
  try {
    return typeof JSON.parse(text).uuid === "string";
  } catch {
    return false;
  }
}

/**
 * Issue #7443: whether the transcript `file` holds a message. It reads pieces
 * and stops at the first message, because a transcript can be larger than one
 * string (or one read) may be. Throws {@link TranscriptUnreadableError} for
 * every failed look, a missing file included.
 */
export function transcriptHasMessage(
  file: string,
  io: TranscriptIo = { openSync, readSync, closeSync }
): boolean {
  let fd: number | null = null;
  try {
    fd = io.openSync(file, "r");
    const piece = Buffer.allocUnsafe(PIECE_BYTES);
    let position = 0;
    let cut: Buffer[] = []; // the line so far, when earlier pieces ended inside it
    let cutBytes = 0;
    let skipping = false; // inside a line over MAX_LINE_BYTES
    while (true) {
      const bytes = io.readSync(fd, piece, 0, piece.length, position);
      if (bytes === 0) {
        return cutBytes > 0 && isMessageLine(Buffer.concat(cut));
      }
      position += bytes;
      const read = piece.subarray(0, bytes);
      let start = 0;
      let end = read.indexOf(0x0a);
      while (end !== -1) {
        const part = read.subarray(start, end);
        const line = cutBytes > 0 ? Buffer.concat([...cut, part]) : part;
        if (!skipping && isMessageLine(line)) return true;
        cut = [];
        cutBytes = 0;
        skipping = false;
        start = end + 1;
        end = read.indexOf(0x0a, start);
      }
      const rest = read.subarray(start);
      if (skipping || rest.length === 0) continue;
      if (cutBytes + rest.length > MAX_LINE_BYTES) {
        cut = [];
        cutBytes = 0;
        skipping = true;
      } else {
        cut.push(Buffer.from(rest)); // a copy: the next read reuses the piece
        cutBytes += rest.length;
      }
    }
  } catch (error) {
    throw new TranscriptUnreadableError(file, error);
  } finally {
    if (fd !== null) {
      try {
        io.closeSync(fd);
      } catch {
        // The answer stands.
      }
    }
  }
}

/**
 * Whether `sessionId` has a usable transcript for `path`. `configDir` is the Claude
 * config folder to look in; without one it is the default lookup (#6980). False only
 * when there is no such file, or no message in it; a transcript that cannot be read
 * throws {@link TranscriptUnreadableError} (#7443).
 */
export function claudeCheckSession(
  sessionId: string,
  path: string,
  configDir?: string
): boolean {
  const projectDir = getProjectPath(path, configDir);
  const sessionFile = join(projectDir, `${sessionId}.jsonl`);
  try {
    return transcriptHasMessage(sessionFile);
  } catch (error) {
    // No look before the read: a file that goes away in between is missing too.
    if (
      error instanceof TranscriptUnreadableError &&
      NO_SUCH_FILE.includes(error.code)
    ) {
      logger.debug(`[claudeCheckSession] Path ${sessionFile} does not exist`);
      return false;
    }
    throw error;
  }
}
