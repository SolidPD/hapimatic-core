// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { join } from "node:path";
import {
  access,
  type FileHandle,
  link,
  lstat,
  mkdir,
  readFile,
  stat,
  unlink,
} from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import type { SyncEngine } from "../../sync/syncEngine";
import { classifyFolderError } from "../../sync/workingFolder";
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
  return storedNames(originalName, buffer)(1);
}

/** The names one upload may get, by a count: 1 is the first one, 2 the one beside it. */
export type StoredNames = (count: number) => string;

/**
 * The names an upload may get (#7957). The first is {@link generateStoredFilename}'s; a
 * later one carries its count at the end of the base, `2026-12-25_note_2_abc123.txt`, so
 * date, name, six signs and ending keep their places for whoever reads them. It is no
 * longer than the first one can be. Date and checksum are made once, for all of them.
 */
export function storedNames(originalName: string, buffer: Buffer): StoredNames {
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

  return count => {
    const mark = count === 1 ? "" : `_${count}`;
    const base = sanitizedBase.slice(0, STORED_BASE_MAX_CHARS - mark.length);
    return `${date}_${base}${mark}_${hash}${ext}`;
  };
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
  code?: string;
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
  /** The file is on the disk with its whole size, under `storedName`. */
  persisted: boolean;
  /** The same bytes stood there already and were taken; nothing was written. */
  existed: boolean;
  /** The name it has. Without `persisted`, the first name it would have had. */
  storedName: string;
};

/**
 * The session's own folder is not there: its worktree was removed, say, or somebody moved
 * the folder away. Nothing was made at its place (#7987).
 */
export class SessionFolderGoneError extends Error {
  constructor(folder: string) {
    super(
      `This session's working folder ${folder} no longer exists, so this file was not uploaded. Start a new session, or archive this one.`
    );
    this.name = "SessionFolderGoneError";
  }
}

/** What both upload roads answer to it, with status 409. No lost file, so no audit row. */
export function folderGoneAnswer(
  error: SessionFolderGoneError
): UploadResponse {
  console.warn(`[Upload] ${error.message}`);
  return { success: false, error: error.message, code: "cwd_missing" };
}

/** So many names are tried for one file on one day. */
const NAMES_A_FILE = 100;
/** Compared in steps, so that a file of 200 MB is not in memory a second time. */
const COMPARE_STEP_BYTES = 1024 * 1024;

/**
 * Put an upload into the project's upload folder and check what is there afterwards
 * (#1442: a write that resolves without its bytes must never read as success).
 *
 * Nothing that stands at a stored name is ever removed or written over (#7957): it can be
 * an attached file that a person or Claude has edited since, and neither its size nor its
 * content tells an edit from a cut-off one. Only the same bytes are the same file, and
 * that one is taken. Beside anything else the upload gets the next name with a count, and
 * the caller names the file by the `storedName` it gets back. A link, a folder, a pipe or
 * a file that cannot be read is stepped over the same way, untouched, with one line
 * (#7627). A link its owner made at the folder itself is followed.
 *
 * The upload folder is made when it is missing, and no folder above it (#7987): what stands
 * at the place of a removed worktree is the project's to git, and so is all work in it.
 * Throws {@link SessionFolderGoneError} when the session's folder `cwd` is gone, also when
 * it went while the file was stored, and took it along into the trash.
 */
export async function storeUpload(
  cwd: string,
  nameOf: StoredNames,
  buffer: Buffer
): Promise<StoredUpload> {
  const failed = { persisted: false, existed: false, storedName: nameOf(1) };
  const uploads = join(cwd, UPLOADS_FOLDER);
  // With the slash a file at that place is no folder.
  const isGone = (): Promise<boolean> => isMissing(`${cwd}/`);
  try {
    await makeUploadsFolder(uploads);
    const stored = await inOwnFolder(uploads, [], folder =>
      inUploadTurn(uploadKey(folder, nameOf(1)), () =>
        storeIn(folder, nameOf, buffer)
      )
    );
    // Looked at by the path that is answered: a folder that is moved takes the file along.
    if (stored && !(await isMissing(join(uploads, stored.storedName)))) {
      return stored;
    }
    if (!(await isGone())) return failed;
  } catch (error) {
    if (!(await isGone())) {
      if (!(error instanceof NotOwnPlaceError)) throw error;
      console.warn(`[Upload] ${error.message}`);
      return failed;
    }
  }
  throw new SessionFolderGoneError(cwd);
}

/**
 * Make the upload folder if it is missing: this one level, so the folder above it has to be
 * there. A drive may answer the making of a folder that is there with any refusal, so it is
 * looked for before and after: only one that is still missing then is an error.
 */
async function makeUploadsFolder(uploads: string): Promise<void> {
  if (!(await isMissing(uploads))) return;
  try {
    await mkdir(uploads, 0o777);
  } catch (error) {
    if (!(await isMissing(uploads))) return; // another upload made it meanwhile
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new NotOwnPlaceError(uploads, "a link that leads nowhere");
  }
}

/** Only a clear answer counts, as for a message (#7083): not a drive with another error. */
async function isMissing(path: string): Promise<boolean> {
  return access(path).then(
    () => false,
    error => classifyFolderError(error).state === "missing"
  );
}

/**
 * Store `buffer` under the first name that is free, or find it there. Null: its bytes did
 * not reach the disk, or no name was free.
 *
 * It is written under a hidden name of its own first and measured there, so only a whole
 * file ever gets a stored name, and the only file this function removes is that hidden
 * one. `link` gives the name: unlike `rename`, it fails when anything stands there.
 */
async function storeIn(
  folder: OwnFolder,
  nameOf: StoredNames,
  buffer: Buffer
): Promise<StoredUpload | null> {
  const hidden = `.upload-${randomBytes(8).toString("hex")}.tmp`;
  let hiddenIsWhole = false;
  let secondNames = true;
  let count = 1;
  try {
    // Bounded by the looks too, should somebody take and leave one name again and again.
    for (let looks = 0; looks < 2 * NAMES_A_FILE; looks++) {
      if (count > NAMES_A_FILE) return null;
      const storedName = nameOf(count);
      const there = await whatStandsAt(folder, storedName, buffer);
      if (there === "the same file") {
        return { persisted: true, existed: true, storedName };
      }
      if (there === "something else") {
        count++;
        continue;
      }
      const stored = { persisted: true, existed: false, storedName };
      if (secondNames) {
        hiddenIsWhole ||= await writeNew(folder, hidden, buffer).catch(notMade);
        if (!hiddenIsWhole && (await isThere(folder, hidden))) return null;
        // Only a whole one gets the name. Not there at all: the same as no second names.
        const given =
          hiddenIsWhole &&
          (await giveName(folder, hidden, storedName, buffer.length));
        if (given === "given") return stored;
        if (given === "taken") continue; // somebody was quicker: look at it again
        // Gone before the next write, so that no upload needs its size on the drive twice.
        // The second try below tells when it cannot be removed.
        secondNames = false;
        await unlink(folder.at(hidden)).catch(() => undefined);
      }
      // A drive without second names for a file: written straight at the free name, as
      // before #7957. What stands there afterwards stays, whole or not.
      try {
        return (await writeNew(folder, storedName, buffer)) ? stored : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return null;
  } finally {
    await removeHidden(folder, hidden);
  }
}

/**
 * Remove the hidden file, if there is one. The upload is as good as it was when that
 * fails, but the rest takes room that nobody sees, so one line tells.
 */
async function removeHidden(folder: OwnFolder, hidden: string): Promise<void> {
  try {
    await unlink(folder.at(hidden));
  } catch (error) {
    if (!(await isThere(folder, hidden))) return;
    const { code } = error as NodeJS.ErrnoException;
    const place = join(folder.path, hidden);
    console.warn(`[Upload] ${place} could not be removed (${code})`);
  }
}

/** Make the file `name` new. True when all its bytes are on the disk (#1442). */
async function writeNew(
  folder: OwnFolder,
  name: string,
  buffer: Buffer
): Promise<boolean> {
  const { O_WRONLY, O_CREAT, O_EXCL } = constants;
  const flags = O_WRONLY | O_CREAT | O_EXCL;
  const file = await openOwnFileHandle(folder, name, flags, 0o666);
  try {
    await file.writeFile(buffer);
  } finally {
    await file.close();
  }
  return verifyWrittenFile(folder.at(name), buffer.length);
}

/**
 * Refused before it was made: a share may take no such name (a rule against *.tmp files).
 * A full drive, or a write that broke off, is an error: no other name helps then.
 */
function notMade(error: NodeJS.ErrnoException): false {
  if (error.syscall === "open" && error.code !== "ENOSPC") return false;
  throw error;
}

/** Give the whole hidden file its stored name, if nothing stands there. */
async function giveName(
  folder: OwnFolder,
  hidden: string,
  storedName: string,
  size: number
): Promise<"given" | "taken" | "no second names"> {
  try {
    await link(folder.at(hidden), folder.at(storedName));
    // Looked at under the name that is answered (#1442): a file, no link, and whole. A
    // drive that copies where it should link can say yes to an empty or a cut-off one.
    const named = await lstat(folder.at(storedName)).catch(() => null);
    const whole = named?.isFile() && named.size === size;
    return whole ? "given" : "no second names";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") return "taken";
    // Network drives and memory cards say it in many ways, so every other answer counts,
    // also that something cleared the hidden file away.
    return "no second names";
  }
}

/**
 * What stands at a stored name. Only the same bytes are the same file; whatever else is
 * there, or cannot be proven, is somebody's and stays.
 */
async function whatStandsAt(
  folder: OwnFolder,
  name: string,
  buffer: Buffer
): Promise<"nothing" | "the same file" | "something else"> {
  const place = join(folder.path, name);
  const unreadable = (code: string | undefined): NotOwnPlaceError =>
    new NotOwnPlaceError(place, `it cannot be read, ${code}`);
  let file: FileHandle;
  try {
    file = await openOwnFileHandle(folder, name, constants.O_RDONLY);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return "nothing";
    let known = error instanceof NotOwnPlaceError ? error : null;
    // Of the file it is stepped over, whatever a drive calls it (its rights, or a program
    // that holds it); of the folder it is an error, once.
    if (code && (await isThere(folder, name))) {
      known = unreadable(code);
    }
    if (!known) throw error;
    console.warn(`[Upload] ${known.message}`);
    return "something else";
  }
  try {
    const before = await file.stat();
    if (before.size !== buffer.length) return "something else";
    if (!(await holdsBytes(file, buffer))) return "something else";
    // Changed, or exchanged for another one, while it was read? The number of the file is
    // not asked: not every drive has a steady one. An opened file that has lost its last
    // name was exchanged, also by one of the same size and time.
    const after = await lstat(folder.at(name)).catch(() => null);
    const steady =
      after?.size === before.size && after.mtimeMs === before.mtimeMs;
    const exchanged = before.nlink > 0 && (await file.stat()).nlink === 0;
    return steady && !exchanged ? "the same file" : "something else";
  } catch (error) {
    // It opens, and its bytes do not come: a lock of another program, or a bad drive.
    const { code } = error as NodeJS.ErrnoException;
    console.warn(`[Upload] ${unreadable(code).message}`);
    return "something else";
  } finally {
    await file.close();
  }
}

async function isThere(folder: OwnFolder, name: string): Promise<boolean> {
  return lstat(folder.at(name)).then(
    () => true,
    () => false
  );
}

/** True when `file`, which has the size of `buffer`, has its bytes too. */
async function holdsBytes(file: FileHandle, buffer: Buffer): Promise<boolean> {
  const step = Buffer.allocUnsafe(Math.min(COMPARE_STEP_BYTES, buffer.length));
  let at = 0;
  while (at < buffer.length) {
    const wanted = Math.min(step.length, buffer.length - at);
    const { bytesRead } = await file.read(step, 0, wanted, at);
    if (bytesRead === 0) return false; // it got shorter meanwhile
    if (step.compare(buffer, at, at + bytesRead, 0, bytesRead) !== 0) {
      return false;
    }
    at += bytesRead;
  }
  return true;
}

/** The writes that go on, by the file they write. */
const uploadTurns = new Map<string, Promise<unknown>>();

/** One key for the names of one file, however the path to its project is spelled. */
export function uploadKey(folder: OwnFolder, storedName: string): string {
  return `${folder.info.dev}:${folder.info.ino}/${storedName}`;
}

/**
 * Let writes of the same file wait for each other, so that the second finds the first one
 * whole and takes it: on a drive without second names it would see a half-written one and
 * store the file twice (#7957). Only the write to the disk is waited for, never a request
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

      // Write the file and check it on the disk (issue #1442): success is only
      // returned when its size there is what we wrote; a divergence is a per-file
      // 500, so the client marks the attachment failed and leaves it out of the
      // message footer. The answer and the audit name the file that was stored: it
      // lies beside an earlier one that was edited meanwhile (#7957).
      let stored: StoredUpload;
      try {
        stored = await storeUpload(cwd, storedNames(file.name, buffer), buffer);
      } catch (error) {
        if (!(error instanceof SessionFolderGoneError)) throw error;
        return c.json<UploadResponse>(folderGoneAnswer(error), 409);
      }
      const { persisted, existed, storedName } = stored;
      const auditBase = {
        sessionId: session.id,
        cwd,
        originalName: file.name,
        storedName,
        bytesIn: buffer.length,
        site: "local" as const,
      };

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
          path: `${UPLOADS_FOLDER}/${storedName}`,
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
