// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { join } from "node:path";
import { lstat, readFile, stat, unlink } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import type { SyncEngine } from "../../sync/syncEngine";
import type { NodeRegistry } from "../../federation/nodeRegistry";
import type { ErrorLogger } from "../../logging/errorLogger";
import { federationHeadersSignal } from "../../federation/proxyFetchSignal";
import { proxyTransportFailure, readProxyBodyOr502 } from "./routeErrorHelper";
import type { WebAppEnv } from "../middleware/auth";
import { defineCapability } from "@hapi/protocol";
import { UPLOAD_MAX_FILE_BYTES } from "@hapi/protocol/attachmentPolicy";
import {
  inOwnFolder,
  NotOwnPlaceError,
  openOwnFileHandle,
  type OwnFolder,
} from "@hapi/protocol/ownFolder";
import { requireSessionFromParam, requireSyncEngine } from "./guards";
import { cataloged } from "../../capabilities/cataloged";

// Maximum file size: 200MB (issue #2030), defined once in
// `@hapi/protocol/attachmentPolicy` so the web client checks the same value
// before it uploads (issue #6497). The transport-layer body limit is 220MB
// (socket/server.ts maxHttpBufferSize) and MUST stay strictly greater than this
// value, so the friendly application 400 ("Maximum size is 200MB") fires before
// the bare transport 413. Exported so the federation upload route shares one
// source of truth (no drift).
export const MAX_FILE_SIZE = UPLOAD_MAX_FILE_BYTES;

// Issue #6497 (operator decision U1a): chat and federation uploads accept a file
// of ANY type. There is no allowlist here any more: safety lives in the stored
// filename (`generateStoredFilename`), the filename check on every serve and
// delete (`isSafeUploadFilename`), and the serving rule (`uploadServeHeaders`).
// Nothing on the server unpacks an upload. Feedback attachments keep their own
// narrow list in `@hapi/protocol/attachmentPolicy`.

/**
 * Sanitize filename to be safe for filesystem
 */
export function sanitizeFilename(filename: string): string {
  // Remove path separators and null bytes
  const base = filename.replace(/[/\\:\x00]/g, "_");
  // Replace spaces and special chars with underscores
  const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  // Collapse multiple underscores
  return sanitized.replace(/_+/g, "_");
}

/**
 * Get file extension from filename
 */
export function getExtension(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  if (lastDot === -1) return "";
  return filename.slice(lastDot).toLowerCase();
}

// A suffix is kept as the stored file's extension only in this shape; anything
// else (a "/", a space, a backtick, an over-long suffix) makes the whole name
// the base, which is then sanitized (issue #6497, R4).
const STORED_EXTENSION_PATTERN = /^\.[a-z0-9_-]{1,24}$/;
const STORED_BASE_MAX_CHARS = 120;

/**
 * Strip leading and trailing "." and "_" in linear time. The regex form
 * `[._]+$` rescans from every position of a run, so a client name like
 * "a" + "_." x 32000 + "a" blocked the server for seconds (#6497).
 */
function trimDotsAndUnderscores(name: string): string {
  let start = 0;
  let end = name.length;
  while (start < end && (name[start] === "." || name[start] === "_")) start++;
  while (end > start && (name[end - 1] === "." || name[end - 1] === "_")) end--;
  return name.slice(start, end);
}

/**
 * Generate a unique filename with date prefix and hash suffix.
 *
 * Issue #6497 (R4): for ANY client-supplied name the result holds only
 * `[A-Za-z0-9._-]`, never `..`, and stays under 200 characters. Before #6497 the
 * chat type check was the only thing that kept a "/", a space or a backtick out
 * of the kept extension.
 */
export function generateStoredFilename(
  originalName: string,
  buffer: Buffer
): string {
  const date = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
  let ext = getExtension(originalName);
  let baseName: string;
  if (STORED_EXTENSION_PATTERN.test(ext)) {
    baseName = originalName.slice(0, originalName.length - ext.length);
  } else {
    ext = "";
    baseName = originalName;
  }
  const sanitizedBase = trimDotsAndUnderscores(
    sanitizeFilename(baseName).replace(/\.{2,}/g, ".")
  ).slice(0, STORED_BASE_MAX_CHARS);

  // Generate 6-char hash from file content
  const hash = createHash("md5").update(buffer).digest("hex").slice(0, 6);

  return `${date}_${sanitizedBase}_${hash}${ext}`;
}

/**
 * True when `name` may name a file inside a session's `UserFileUploads/`
 * folder: not empty, not ".", and free of "/", "\\", ".." and NUL. One check for
 * every serve and delete route, local, federation receiver and hub proxy
 * (issue #6497). "." is refused because it names the uploads folder itself.
 */
export function isSafeUploadFilename(name: string): boolean {
  return (
    name !== "" &&
    name !== "." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    !name.includes("\0")
  );
}

// Security: only images and PDFs may render inline (thumbnails and the PDF
// viewer need it), each with its exact type.
const INLINE_UPLOAD_TYPES: ReadonlyMap<string, string> = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".pdf", "application/pdf"],
]);

/**
 * The response headers for serving an uploaded file, decided by its filename
 * alone (issue #6497, R3). Images and PDF are served inline with their exact
 * type; every other file is forced to download as `application/octet-stream`
 * with `Content-Disposition: attachment` and a sandbox CSP, so an uploaded HTML
 * or SVG file can never run script on the app origin. Used by the local route,
 * the federation receiver AND the hub's proxy, which never copies a peer's
 * `Content-Type` or `Content-Disposition`.
 */
export function uploadServeHeaders(
  filename: string,
  byteLength: number | null
): Record<string, string> {
  const inlineType = INLINE_UPLOAD_TYPES.get(getExtension(filename));
  const headers: Record<string, string> = {
    "Content-Type": inlineType ?? "application/octet-stream",
  };
  if (byteLength !== null) {
    headers["Content-Length"] = String(byteLength);
  }
  headers["Cache-Control"] = "private, max-age=3600, immutable";
  headers["X-Content-Type-Options"] = "nosniff";
  if (inlineType === undefined) {
    headers["Content-Disposition"] =
      `attachment; filename="${encodeURIComponent(filename)}"`;
    headers["Content-Security-Policy"] = "sandbox; default-src 'none'";
  }
  return headers;
}

export type UploadedFile = {
  name: string;
  storedName: string;
  path: string;
  size: number;
  type: string;
};

export type UploadResponse = {
  success: boolean;
  file?: UploadedFile;
  error?: string;
};

/**
 * Verify that a just-written file is durably persisted at the expected size.
 * Issue #1442: post-write verification closes the silent-data-loss gap where
 * `await writeFile()` resolved but the bytes never reached disk. Returns true
 * iff stat() succeeds AND the on-disk size matches `expectedSize`; false on any
 * stat() throw (ENOENT etc.) or size mismatch.
 */
export async function verifyWrittenFile(
  filePath: string,
  expectedSize: number
): Promise<boolean> {
  try {
    const s = await stat(filePath);
    return s.size === expectedSize;
  } catch {
    return false;
  }
}

/** The folder of a project that takes what people attach to its sessions. */
export const UPLOADS_FOLDER = "UserFileUploads";

export type StoredUpload = {
  /** The file is on the disk with its whole size. */
  persisted: boolean;
  /** Something stood at its name before. */
  existed: boolean;
};

/**
 * Put an upload into the project's upload folder and check what is there afterwards
 * (#1442: a write that resolves without its bytes must never read as success). A file is
 * only ever made new: one with the right size is kept, a cut-off earlier one is removed
 * by its name and made again. A link its owner made at the folder is followed; a link, a
 * folder or a pipe at the file's name is left alone with one line, and the upload fails
 * (#7627).
 */
export async function storeUpload(
  cwd: string,
  storedName: string,
  buffer: Buffer
): Promise<StoredUpload> {
  try {
    return await inOwnFolder(
      join(cwd, UPLOADS_FOLDER),
      [],
      folder =>
        inUploadTurn(uploadKey(folder, storedName), () =>
          storeIn(folder, storedName, buffer)
        ),
      0o777
    );
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (!(error instanceof NotOwnPlaceError) && code !== "EEXIST") throw error;
    console.warn(`[Upload] ${message}`);
    return { persisted: false, existed: true };
  }
}

async function storeIn(
  folder: OwnFolder,
  name: string,
  buffer: Buffer
): Promise<StoredUpload> {
  const size = await uploadSize(folder, name);
  const existed = size !== null;
  if (size === buffer.length) return { persisted: true, existed };
  if (existed) await unlink(folder.at(name));
  const { O_WRONLY, O_CREAT, O_EXCL } = constants;
  const flags = O_WRONLY | O_CREAT | O_EXCL;
  const file = await openOwnFileHandle(folder, name, flags, 0o666);
  try {
    await file.writeFile(buffer);
  } finally {
    await file.close();
  }
  const persisted = await verifyWrittenFile(folder.at(name), buffer.length);
  // A later upload of the same file must not take the rest for the whole.
  if (!persisted) await unlink(folder.at(name)).catch(() => undefined);
  return { persisted, existed };
}

/** The size of the plain file `name`; null when nothing is there. */
async function uploadSize(
  folder: OwnFolder,
  name: string
): Promise<number | null> {
  try {
    const file = await openOwnFileHandle(folder, name, constants.O_RDONLY);
    try {
      return (await file.stat()).size;
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The writes that go on, by the file they write. */
const uploadTurns = new Map<string, Promise<unknown>>();

/** One key for one file, however the path to its project is spelled. */
export function uploadKey(folder: OwnFolder, storedName: string): string {
  return `${folder.info.dev}:${folder.info.ino}/${storedName}`;
}

/**
 * Let writes of the same file wait for each other: the second would take the half-written
 * first one for a cut-off one. Only the write to the disk is waited for, never a request
 * that is still coming in; one that fails frees the next, and other files go on (#7627).
 */
export async function inUploadTurn<T>(
  key: string,
  act: () => Promise<T>
): Promise<T> {
  const before = uploadTurns.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(act);
  uploadTurns.set(key, mine);
  try {
    return await mine;
  } finally {
    if (uploadTurns.get(key) === mine) uploadTurns.delete(key);
  }
}

/**
 * Remove one upload by its name; what a link at that name leads to stays (#7627). A
 * missing file or folder is fine, so a delete can come twice. A folder at the name is no
 * upload: it is left alone with one line.
 */
export async function removeUpload(
  cwd: string,
  storedName: string
): Promise<void> {
  const uploads = join(cwd, UPLOADS_FOLDER);
  try {
    // Asked for off this thread first, because the open below is not: a network drive
    // that is away must not hold the hub. Only where something else stands at the folder
    // does it go on to the open, which says so.
    await lstat(join(uploads, storedName)).catch(error => {
      if (!["ENOTDIR", "ELOOP"].includes(error.code)) throw error;
    });
    await inOwnFolder(uploads, [], folder => unlink(folder.at(storedName)));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return;
    if (!(error instanceof NotOwnPlaceError) && code !== "EISDIR") throw error;
    console.warn(`[Upload] not removed: ${message}`);
  }
}

/** Structured audit record for one upload attempt (issue #1442 R4). */
export type UploadAuditRecord = {
  sessionId: string | null;
  cwd: string;
  originalName: string;
  storedName: string;
  dedupSkip: boolean;
  bytesIn: number;
  postStatOk: boolean;
  site: "local" | "federation";
};

/**
 * Emit a durable structured audit record for one upload attempt.
 * Issue #1442 (R4): the prior `console.log` rotated out of the journal within
 * ~1 hr, which is why the original silent-loss bug could not be converged. This
 * writes to the `error_logs` SQLite table (survives rotation) so a future
 * occurrence is diagnosable without a live repro. A failed persist is logged at
 * `error` severity (→ Sentry); a healthy persist at `info`. Routing through
 * ErrorLogger reuses its non-throwing console + SQLite persistence path.
 */
export function logUploadAudit(
  errorLogger: ErrorLogger | null | undefined,
  record: UploadAuditRecord
): void {
  if (!errorLogger) {
    return;
  }
  const summary =
    `${record.originalName} -> ${record.storedName} ` +
    `(${record.bytesIn} bytes, dedupSkip=${record.dedupSkip}, site=${record.site})`;
  const message = record.postStatOk
    ? `[upload-audit] persisted ${summary}`
    : `[upload-audit] VERIFICATION FAILED — bytes not durably persisted: ${summary}`;
  errorLogger.log(record.postStatOk ? "info" : "error", message, {
    // Distinct buckets so a flood of success audits cannot rate-limit out the
    // rare verification-failure record. ErrorLogger rate-limits per category
    // (#1141) at 10/window; a large multi-image send is N sequential uploads in
    // one window, so a failure on the 11th+ upload would otherwise be throttled
    // by the preceding successes — exactly the R4 record we must never drop.
    category: record.postStatOk ? "upload-audit" : "upload-audit-failure",
    source: "server",
    sessionId: record.sessionId,
    context: {
      cwd: record.cwd,
      originalName: record.originalName,
      storedName: record.storedName,
      dedupSkip: record.dedupSkip,
      bytesIn: record.bytesIn,
      postStatOk: record.postStatOk,
      site: record.site,
    },
  });
}

export function createUploadRoutes(
  getSyncEngine: () => SyncEngine | null,
  options?: {
    getNodeRegistry?: () => NodeRegistry | null;
    federationApiToken?: string | null;
    errorLogger?: ErrorLogger | null;
  }
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  /**
   * GET /sessions/:id/upload/:filename
   * Serve an uploaded file from the session's UserFileUploads directory.
   * Auth via ?token= query param (img tags can't set headers).
   */
  app.get(
    "/sessions/:id/upload/:filename",
    cataloged(
      defineCapability({
        id: "files-git.serve-upload",
        domain: "files-git",
        surface: "rest",
        description:
          "Serve an uploaded file from a session's upload directory as a binary response (authenticated via bearer or ?token= query param).",
        whenToUse:
          "When displaying or downloading a file previously uploaded to a session.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/sessions/:id/upload/:filename",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    async (c): Promise<Response> => {
      const engine = requireSyncEngine(c, getSyncEngine);
      if (engine instanceof Response) {
        return engine;
      }

      const sessionResult = requireSessionFromParam(c, engine);
      if (sessionResult instanceof Response) {
        // Federation fallback: proxy file serving to the remote node
        const registry = options?.getNodeRegistry?.();
        if (registry) {
          const sessionId = c.req.param("id");
          const node = registry.findNodeForSession(sessionId);
          if (node) {
            const filename = c.req.param("filename");
            // #6497: the hub refuses an unsafe name itself, before any fetch.
            if (!isSafeUploadFilename(filename)) {
              return c.json({ error: "Invalid filename" }, 400);
            }
            const headers: Record<string, string> = {
              // #5411: the peer re-asserts the caller's namespace (#1097).
              "X-Hapi-Caller-Namespace": c.get("namespace"),
            };
            if (options?.federationApiToken) {
              headers["Authorization"] = `Bearer ${options.federationApiToken}`;
            }
            // #5375/#5404: a transport failure is logged and answers 502; any
            // other error is rethrown so app.onError logs it as a 500.
            // #5410: the timeout bounds only the wait for headers — an OK body
            // streams up to 200 MB and must not be cut off mid-download.
            const { signal, disarm } = federationHeadersSignal(
              c.req.raw.signal
            );
            let resp: Response;
            try {
              resp = await fetch(
                `${node.url}/api/federation/sessions/${encodeURIComponent(sessionId)}/upload/${encodeURIComponent(filename)}`,
                { method: "GET", headers, signal }
              );
            } catch (error) {
              disarm();
              return proxyTransportFailure(c, error, {
                errorLogger: options?.errorLogger,
                nodeId: node.nodeId,
              });
            }
            if (resp.ok) {
              // Headers arrived: stream the binary body back unbounded.
              disarm();
              // #6497 (R3): the hub decides the serving headers from the
              // filename itself and never copies the peer's Content-Type,
              // Content-Disposition or Cache-Control, so a wrong or hostile
              // peer cannot make an upload render on this origin. Only a
              // digits-only Content-Length is relayed.
              const peerLength = resp.headers.get("Content-Length");
              return new Response(resp.body, {
                headers: uploadServeHeaders(
                  filename,
                  peerLength && /^\d+$/.test(peerLength)
                    ? Number(peerLength)
                    : null
                ),
              });
            }
            // #5408: a cut body is a logged 502 (readProxyBodyOr502). The
            // headers timer stays armed through the read, so it is bounded too.
            let read: Awaited<ReturnType<typeof readProxyBodyOr502>>;
            try {
              read = await readProxyBodyOr502(c, resp, {
                errorLogger: options?.errorLogger,
                nodeId: node.nodeId,
              });
            } finally {
              disarm();
            }
            if (read.failure) return read.failure;
            return c.json(read.body, resp.status as 400 | 404 | 500 | 503);
          }
        }
        return sessionResult;
      }

      const { session } = sessionResult;
      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json({ error: "Session has no working directory" }, 400);
      }

      const filename = c.req.param("filename");

      // Security: reject path traversal and dangerous characters
      if (!isSafeUploadFilename(filename)) {
        return c.json({ error: "Invalid filename" }, 400);
      }

      const filePath = join(cwd, "UserFileUploads", filename);

      if (!existsSync(filePath)) {
        return c.json({ error: "File not found" }, 404);
      }

      const data = await readFile(filePath);

      // Security (#6497, R3): only images and PDFs render inline; every other
      // type downloads as application/octet-stream with a sandbox CSP, so an
      // uploaded HTML or SVG file can never run script on this origin.
      return new Response(data, {
        headers: uploadServeHeaders(filename, data.length),
      });
    }
  );

  /**
   * POST /sessions/:id/upload
   * Upload a file to the session's UserFileUploads directory
   */
  app.post(
    "/sessions/:id/upload",
    cataloged(
      defineCapability({
        id: "files-git.create-upload",
        domain: "files-git",
        surface: "rest",
        description:
          "Upload a file of any type (up to 200MB) into a session's upload directory; files are stored as-is, never unpacked, and anything other than an image or PDF is served back as a download.",
        whenToUse: "When attaching a file to a session.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/upload",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    async (c): Promise<Response> => {
      const engine = requireSyncEngine(c, getSyncEngine);
      if (engine instanceof Response) {
        return engine;
      }

      const sessionResult = requireSessionFromParam(c, engine, {
        requireActive: true,
      });
      if (sessionResult instanceof Response) {
        // Federation fallback: proxy file upload to the remote node
        const registry = options?.getNodeRegistry?.();
        if (registry) {
          const sessionId = c.req.param("id");
          const node = registry.findNodeForSession(sessionId);
          if (node) {
            const contentType = c.req.header("content-type");
            const headers: Record<string, string> = {
              // #5411: the peer re-asserts the caller's namespace (#1097).
              "X-Hapi-Caller-Namespace": c.get("namespace"),
            };
            if (contentType) {
              headers["Content-Type"] = contentType;
            }
            if (options?.federationApiToken) {
              headers["Authorization"] = `Bearer ${options.federationApiToken}`;
            }
            // #5375/#5404: a transport failure is logged and answers 502; any
            // other error is rethrown so app.onError logs it as a 500.
            let resp: Response;
            try {
              resp = await fetch(
                `${node.url}/api/federation/sessions/${encodeURIComponent(sessionId)}/upload`,
                {
                  method: "POST",
                  headers,
                  body: c.req.raw.body,
                  duplex: "half",
                }
              );
            } catch (error) {
              return proxyTransportFailure(c, error, {
                errorLogger: options?.errorLogger,
                nodeId: node.nodeId,
              });
            }
            // #5408: a cut body is a logged 502 (readProxyBodyOr502).
            const read = await readProxyBodyOr502(c, resp, {
              errorLogger: options?.errorLogger,
              nodeId: node.nodeId,
            });
            if (read.failure) return read.failure;
            return c.json(
              read.body,
              resp.status as 200 | 400 | 404 | 409 | 500 | 503
            );
          }
        }
        return sessionResult;
      }

      const { session } = sessionResult;

      // Get session's working directory
      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json<UploadResponse>(
          {
            success: false,
            error: "Session does not have a working directory",
          },
          400
        );
      }

      // Parse multipart form data
      const body = await c.req.parseBody();
      const file = body["file"];

      if (!file || !(file instanceof File)) {
        return c.json<UploadResponse>(
          {
            success: false,
            error: "No file provided",
          },
          400
        );
      }

      // Validate file size
      if (file.size > MAX_FILE_SIZE) {
        return c.json<UploadResponse>(
          {
            success: false,
            error: `File too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB`,
          },
          400
        );
      }

      // Issue #6497 (U1a): no type check. Any file type is accepted; the
      // stored name and the serving rule keep it safe.

      // Read file content
      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      // Generate stored filename
      const storedName = generateStoredFilename(file.name, buffer);

      // Write the file and check it on the disk (issue #1442): success is only
      // returned when its size there is what we wrote; a divergence is a per-file
      // 500, so the client marks the attachment failed and leaves it out of the
      // message footer.
      const relativePath = `${UPLOADS_FOLDER}/${storedName}`;
      const auditBase = {
        sessionId: session.id,
        cwd,
        originalName: file.name,
        storedName,
        bytesIn: buffer.length,
        site: "local" as const,
      };

      const { persisted, existed } = await storeUpload(cwd, storedName, buffer);
      if (!persisted) {
        logUploadAudit(options?.errorLogger, {
          ...auditBase,
          dedupSkip: existed,
          postStatOk: false,
        });
        return c.json<UploadResponse>(
          {
            success: false,
            error: "Upload verification failed: persisted size mismatch",
          },
          500
        );
      }

      // Verification passed — emit the durable success audit and return success.
      logUploadAudit(options?.errorLogger, {
        ...auditBase,
        dedupSkip: existed,
        postStatOk: true,
      });

      return c.json<UploadResponse>({
        success: true,
        file: {
          name: file.name,
          storedName,
          path: relativePath,
          size: file.size,
          type: file.type,
        },
      });
    }
  );

  /**
   * POST /sessions/:id/uploads/delete
   * Delete one or more uploaded files from the session's UserFileUploads
   * directory. Idempotent — an absent file is treated as success. Used by the
   * notes trashcan to remove attachment files when notes are cleared (issue
   * #1075). Body: `{ filenames: string[] }` (server-assigned stored filenames).
   *
   * TODO(#1075 OR5 — reference counting): content-addressed storage means two
   * attachments with identical bytes resolve to the SAME on-disk file. This
   * endpoint deletes unconditionally, so removing one notes attachment can
   * delete a file still referenced by another notes/prompt attachment (in this
   * or another session). Reference counting is deferred to a follow-up issue;
   * acceptable for this personal-instance tool where the blast radius is a
   * re-uploadable local file.
   */
  app.post(
    "/sessions/:id/uploads/delete",
    cataloged(
      defineCapability({
        id: "files-git.delete-uploads",
        domain: "files-git",
        surface: "rest",
        description:
          "Delete one or more previously uploaded files from a session's upload directory (irreversible; the files are re-uploadable).",
        whenToUse: "When removing files attached to a session.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/uploads/delete",
        },
        auth: "jwt",
        riskTier: "destructive",
        availability: { scope: "user" },
      })
    ),
    async (c): Promise<Response> => {
      const engine = requireSyncEngine(c, getSyncEngine);
      if (engine instanceof Response) {
        return engine;
      }

      const sessionResult = requireSessionFromParam(c, engine);
      if (sessionResult instanceof Response) {
        // Federation fallback: proxy the delete to the owning remote node.
        const registry = options?.getNodeRegistry?.();
        if (registry) {
          const sessionId = c.req.param("id");
          const node = registry.findNodeForSession(sessionId);
          if (node) {
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              // #5411: the peer re-asserts the caller's namespace (#1097).
              "X-Hapi-Caller-Namespace": c.get("namespace"),
            };
            if (options?.federationApiToken) {
              headers["Authorization"] = `Bearer ${options.federationApiToken}`;
            }
            // #5375: transport failure → 502, not an onError 500. The request
            // body is read before the try so a client-side read error still
            // surfaces as it did before.
            const deleteBody = await c.req.text();
            let resp: Response;
            try {
              resp = await fetch(
                `${node.url}/api/federation/sessions/${encodeURIComponent(sessionId)}/uploads/delete`,
                { method: "POST", headers, body: deleteBody }
              );
            } catch (error) {
              return proxyTransportFailure(c, error, {
                errorLogger: options?.errorLogger,
                nodeId: node.nodeId,
              });
            }
            // #5408: a cut body is a logged 502 (readProxyBodyOr502).
            const read = await readProxyBodyOr502(c, resp, {
              errorLogger: options?.errorLogger,
              nodeId: node.nodeId,
            });
            if (read.failure) return read.failure;
            return c.json(
              read.body,
              resp.status as 200 | 400 | 404 | 500 | 503
            );
          }
        }
        return sessionResult;
      }

      const { session } = sessionResult;
      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json({ error: "Session has no working directory" }, 400);
      }

      const parsed = (await c.req.json().catch(() => null)) as {
        filenames?: unknown;
      } | null;
      const filenames = parsed?.filenames;
      if (!Array.isArray(filenames)) {
        return c.json(
          { error: "Invalid body: expected { filenames: string[] }" },
          400
        );
      }

      let deleted = 0;
      for (const filename of filenames) {
        // Reject path traversal / dangerous chars — same checks as the serve route.
        if (typeof filename !== "string" || !isSafeUploadFilename(filename)) {
          return c.json({ error: "Invalid filename" }, 400);
        }
        // Idempotent: a double-clear or a stale filename is a no-op success.
        await removeUpload(cwd, filename);
        deleted += 1;
      }

      return c.json({ ok: true, deleted });
    }
  );

  return app;
}
