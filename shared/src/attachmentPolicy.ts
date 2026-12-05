// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Attachment policy shared by the server and the web client (issue #6497).
 *
 * Chat and federation uploads accept a file of ANY type (operator decision U1a,
 * 2026-11-07): safety lives in how a file is stored and served, not in which
 * extensions are allowed. Two things stay narrow, and both are defined once here
 * so the server route and the web client can never drift apart:
 *
 * - the per-file size limit for chat uploads (U2a: unchanged at 200 MB);
 * - the feedback attachment list. Feedback attachments are emailed to another
 *   person, so they keep today's 48-extension list, and the extension alone
 *   decides: a client-declared MIME type never admits a file, and the emailed
 *   attachment's type is derived from the extension, never taken from the client.
 */

/**
 * Maximum size of one chat upload: 200 MB (raised from 25 MB for video uploads,
 * issue #2030). The transport-layer body limit is 220 MB
 * (server/src/socket/server.ts maxHttpBufferSize) and MUST stay strictly greater
 * than this value, so the friendly application 400 ("Maximum size is 200MB")
 * fires before the bare transport 413. The web client checks the same value
 * before it uploads (issue #6497).
 */
export const UPLOAD_MAX_FILE_BYTES = 200 * 1024 * 1024;

/**
 * The feedback attachment list: exactly the 48 extensions the chat allowlist
 * held before issue #6497 (operator decision D2: keep today's list).
 */
export const FEEDBACK_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  // Images
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  // Documents
  ".pdf",
  ".txt",
  ".md",
  ".markdown",
  // Code
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".json",
  ".html",
  ".css",
  ".xml",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".sql",
  ".graphql",
  ".vue",
  ".svelte",
  // Data / logs
  ".csv",
  ".log",
  // Video (issue #2030)
  ".mov",
  ".mp4",
  ".m4v",
  ".webm",
]);

/**
 * The lowercased suffix from the last dot, or "" when the name has no dot
 * (`Makefile`). `.env` yields ".env".
 */
export function attachmentExtension(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot === -1) return "";
  return filename.slice(lastDot).toLowerCase();
}

/**
 * True only when the file's extension is on the feedback list. There is no MIME
 * argument on purpose: a client-declared type must never admit a file (#4796).
 */
export function isFeedbackAttachmentAllowed(filename: string): boolean {
  return FEEDBACK_ATTACHMENT_EXTENSIONS.has(attachmentExtension(filename));
}

const FEEDBACK_BINARY_MIME_TYPES: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
};

/**
 * The MIME type a feedback attachment is stored and emailed with, derived from
 * its extension. Images, PDF and video get their own type; every other admitted
 * extension is a text format and gets `text/plain; charset=utf-8`; a name the
 * feedback list does not admit gets `application/octet-stream`.
 */
export function feedbackAttachmentMimeType(filename: string): string {
  const ext = attachmentExtension(filename);
  if (!FEEDBACK_ATTACHMENT_EXTENSIONS.has(ext)) {
    return "application/octet-stream";
  }
  return FEEDBACK_BINARY_MIME_TYPES[ext] ?? "text/plain; charset=utf-8";
}
