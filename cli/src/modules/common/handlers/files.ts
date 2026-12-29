// SPDX-License-Identifier: AGPL-3.0-only
import { constants } from "fs";
import { logger } from "@/ui/logger";
import {
  lstat,
  mkdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "fs/promises";
import { createHash } from "crypto";
import type { FileStep } from "@hapi/protocol/closedPlaces";
import {
  isRemovedInPart,
  NotOwnPlaceError,
  openOwnFileHandle,
  type OwnFolder,
  removeOwnEntryInTurns,
  withOrdinaryPath,
} from "@hapi/protocol/ownFolder";
import type { RpcHandlerManager } from "@/api/rpc/RpcHandlerManager";
import { openFileStep, ownPlaces } from "../pathSecurity";
import {
  getErrorMessage,
  rpcError,
  type RpcErrorResponse,
} from "../rpcResponses";
import {
  READ_FILE_META,
  WRITE_FILE_META,
  CREATE_DIRECTORY_META,
  RENAME_PATH_META,
  DELETE_PATH_META,
} from "@/api/rpc/capabilityMeta";

// issue #2518: cap the bytes the CLI will base64 into a JSON RPC response. The
// read path holds the whole file in memory and base64-encodes it, so a 500 MB
// file would OOM the CLI *before* any client-side guard fires. Gating on
// stat().size BEFORE the read keeps oversized files out of the editor (R4) — the
// UI shows a download affordance instead.
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

const NAME_TAKEN = "File already exists but was expected to be new";
/** Before the disk's words, when a folder went only in part. */
export const PART_DELETED = "Only part of this folder was deleted.";

interface ReadFileRequest {
  path: string;
}

interface ReadFileResponse {
  success: boolean;
  content?: string;
  hash?: string;
  size?: number;
  tooLarge?: boolean;
  error?: string;
}

interface WriteFileRequest {
  path: string;
  content: string;
  expectedHash?: string | null;
}

interface WriteFileResponse {
  success: boolean;
  hash?: string;
  conflict?: boolean;
  error?: string;
}

// issue #2715: the V2 mutating file ops (create-folder / rename / delete).
interface CreateDirectoryRequest {
  path: string;
}

interface RenamePathRequest {
  path: string;
  newPath: string;
}

interface DeletePathRequest {
  path: string;
  // Recursive removal of a non-empty directory is an explicit, separately
  // confirmed opt-in from the UI (sweep finding 2715-5) — never the default.
  recursive?: boolean;
}

interface MutationResponse {
  success: boolean;
  error?: string;
}

/** What a step says when it cannot be done, in place of the disk's or a helper's words. */
interface FailureWords {
  /** When the error has no words of its own. */
  failed: string;
  /**
   * Something else stands at the name than was looked at: a link that came meanwhile, or
   * no file. The helpers' own words are about Hapimatic's folders, not a person's.
   */
  exchanged: string;
  /** The entry, or a folder above it, is not there. */
  missing?: string;
}

const notAFile = (path: string): string => `Not a regular file: '${path}'`;
const notVerified = (path: string): string =>
  `Access denied: could not verify the real path of '${path}'`;

const sha256 = (content: Buffer): string =>
  createHash("sha256").update(content).digest("hex");

/** What the plain file `name` holds. A link that came to the name is not followed. */
async function readIn(folder: OwnFolder, name: string): Promise<Buffer> {
  const file = await openOwnFileHandle(folder, name, constants.O_RDONLY);
  try {
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** The text of a failed rename, with the ordinary path of the folder it goes to. */
function inOrdinaryWords({ inside, path }: OwnFolder, error: unknown): unknown {
  if (error instanceof Error) {
    error.message = error.message.replaceAll(`${inside}/`, () => `${path}/`);
  }
  return error;
}

/** Save the plain file `name`: the file itself stays, with its mode and its owner. */
async function overwriteIn(
  folder: OwnFolder,
  name: string,
  content: Buffer
): Promise<void> {
  const { O_WRONLY, O_CREAT, O_TRUNC } = constants;
  const flags = O_WRONLY | O_CREAT | O_TRUNC;
  // The mode counts only when the file went away since it was read.
  const file = await openOwnFileHandle(folder, name, flags, 0o666);
  try {
    await file.writeFile(content);
  } finally {
    await file.close();
  }
}

/** The last turn at each file that is being saved, by its real folder and its name. */
const turns = new Map<string, Promise<unknown>>();

/** Take `act` at `file` once all that came before it have ended, well or not. */
async function inTurn<T>(file: string, act: () => Promise<T>): Promise<T> {
  const turn = (turns.get(file) ?? Promise.resolve()).then(act, act);
  turns.set(file, turn);
  return await turn.finally(() => {
    if (turns.get(file) === turn) turns.delete(file);
  });
}

export function registerFileHandlers(
  rpcHandlerManager: RpcHandlerManager,
  workingDirectory: string,
  places = ownPlaces()
): void {
  /**
   * issue #8045: check the path of a step, and take the step in the folder that was
   * looked at. Every step of this file goes through here, so the checks cannot drift
   * apart, and an answer never shows the way through an opened folder.
   */
  async function inStep<T>(
    path: string,
    step: FileStep,
    words: FailureWords,
    act: (folder: OwnFolder, name: string) => Promise<T>,
    options: { notTheRoot?: boolean } = {}
  ): Promise<T | RpcErrorResponse> {
    let folder: OwnFolder | undefined;
    try {
      const target = openFileStep(path, workingDirectory, step, {
        places,
        ...options,
      });
      if ("error" in target) return rpcError(target.error);
      folder = target.folder;
      return await act(folder, target.name);
    } catch (thrown) {
      const error = folder ? withOrdinaryPath(folder, thrown) : thrown;
      logger.debug(`${words.failed}:`, error);
      const part = isRemovedInPart(error) ? `${PART_DELETED} ` : "";
      if (error instanceof NotOwnPlaceError) {
        return rpcError(part + words.exchanged);
      }
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" && words.missing) return rpcError(words.missing);
      return rpcError(part + getErrorMessage(error, words.failed));
    } finally {
      folder?.close();
    }
  }

  rpcHandlerManager.registerHandler<ReadFileRequest, ReadFileResponse>(
    "readFile",
    async data => {
      logger.debug("Read file request:", data.path);

      const words = {
        failed: "Failed to read file",
        exchanged: notAFile(data.path),
      };
      return await inStep<ReadFileResponse>(
        data.path,
        "read",
        words,
        async (folder, name) => {
          // A look first, as before: to open a pipe lets go of who waits to write to it.
          const looked = await stat(folder.at(name));
          if (!looked.isFile()) return rpcError(words.exchanged);
          const { O_RDONLY } = constants;
          const file = await openOwnFileHandle(folder, name, O_RDONLY);
          try {
            // issue #2518: gate on size BEFORE reading (OOM guard, R4).
            const { size } = await file.stat();
            if (size > MAX_FILE_BYTES) {
              return rpcError(
                `File is too large to open in the browser (${size} bytes; limit ${MAX_FILE_BYTES}). Download it instead.`,
                { tooLarge: true, size }
              );
            }

            const buffer = await file.readFile();
            const content = buffer.toString("base64");
            return { success: true, content, hash: sha256(buffer), size };
          } finally {
            await file.close();
          }
        }
      );
    },
    READ_FILE_META
  );

  rpcHandlerManager.registerHandler<WriteFileRequest, WriteFileResponse>(
    "writeFile",
    async data => {
      logger.debug("Write file request:", data.path);

      const expectedHash = data.expectedHash ?? null;
      const words = {
        failed: "Failed to write file",
        exchanged: notAFile(data.path),
        ...(expectedHash === null
          ? {}
          : { missing: "File does not exist but hash was provided" }),
      };
      return await inStep<WriteFileResponse>(
        data.path,
        "change",
        words,
        async (folder, name) => {
          const buffer = Buffer.from(data.content, "base64");
          // issue #2518: cap the write payload (defense-in-depth against a huge body).
          if (buffer.length > MAX_FILE_BYTES) {
            return rpcError(
              `Content too large to write (${buffer.length} bytes; limit ${MAX_FILE_BYTES}).`,
              { tooLarge: true, size: buffer.length }
            );
          }

          // issue #7979: without a hash the write makes a new file at this name, or
          // none; a save (with a hash) writes the file that is there, as before.
          if (expectedHash === null) {
            try {
              await writeFile(folder.at(name), buffer, { flag: "wx" });
            } catch (error) {
              const nodeError = error as NodeJS.ErrnoException;
              if (nodeError.code === "EEXIST") return rpcError(NAME_TAKEN);
              throw error;
            }
          } else {
            // issue #8045: saves that come together are all judged by the text that
            // stands, and then written whole in the order they came: the last one stays.
            const file = `${folder.info.dev}:${folder.info.ino}/${name}`;
            const there = await inTurn(file, () => readIn(folder, name));
            const existingHash = sha256(there);
            if (existingHash !== expectedHash) {
              // issue #2518: conflict → the route maps this to HTTP 409 and the
              // client offers a reload instead of clobbering the newer file.
              return rpcError(
                `File changed on disk since it was opened. Expected hash ${expectedHash}, found ${existingHash}.`,
                { conflict: true, hash: existingHash }
              );
            }
            await inTurn(file, () => overwriteIn(folder, name, buffer));
          }

          return { success: true, hash: sha256(buffer) };
        }
      );
    },
    WRITE_FILE_META
  );

  // issue #2715: create-folder, rename and delete change the tree, so none of them
  // takes the session's own folder (R5).
  const notTheRoot = true;

  rpcHandlerManager.registerHandler<CreateDirectoryRequest, MutationResponse>(
    "createDirectory",
    async data => {
      logger.debug("Create directory request:", data.path);

      const words = {
        failed: "Failed to create directory",
        exchanged: notVerified(data.path),
      };
      return await inStep<MutationResponse>(
        data.path,
        "change",
        words,
        async (folder, name) => {
          // recursive:false — the parent must already exist (the user creates a
          // folder inside a directory they are browsing), and an existing target
          // must fail loudly (EEXIST) rather than silently succeed.
          await mkdir(folder.at(name), { recursive: false });
          return { success: true };
        },
        { notTheRoot }
      );
    },
    CREATE_DIRECTORY_META
  );

  // issue #2715: rename a file/folder. Guards BOTH legs (sweep finding 2715-6):
  // guarding only the destination would let rename(".env", "visible.txt") move a
  // secret out of the read-path deny-list; guarding only the source would let a
  // rename land the file on a denied/escaping destination.
  rpcHandlerManager.registerHandler<RenamePathRequest, MutationResponse>(
    "renamePath",
    async data => {
      logger.debug("Rename request:", data.path, "->", data.newPath);

      const failed = "Failed to rename";
      return await inStep<MutationResponse>(
        data.path,
        "remove",
        { failed, exchanged: notVerified(data.path) },
        async (from, name) =>
          await inStep<MutationResponse>(
            data.newPath,
            "change",
            { failed, exchanged: notVerified(data.newPath) },
            async (to, newName) => {
              // No silent clobber: refuse to overwrite an existing destination.
              try {
                await lstat(to.at(newName));
                return rpcError(`Destination '${data.newPath}' already exists`);
              } catch (error) {
                const nodeError = error as NodeJS.ErrnoException;
                if (nodeError.code !== "ENOENT") {
                  throw error;
                }
              }

              try {
                await rename(from.at(name), to.at(newName));
              } catch (error) {
                // Its text names both folders, and `inStep` tells the path of one.
                throw withOrdinaryPath(from, inOrdinaryWords(to, error));
              }
              return { success: true };
            },
            { notTheRoot }
          ),
        { notTheRoot }
      );
    },
    RENAME_PATH_META
  );

  // issue #2715: delete a file/folder. Non-recursive by default (sweep finding
  // 2715-5): a non-empty directory surfaces ENOTEMPTY loudly unless the UI sets
  // the explicit, separately-confirmed `recursive` flag.
  rpcHandlerManager.registerHandler<DeletePathRequest, MutationResponse>(
    "deletePath",
    async data => {
      logger.debug("Delete request:", data.path, "recursive:", data.recursive);

      const words = {
        failed: "Failed to delete",
        exchanged: notVerified(data.path),
      };
      return await inStep<MutationResponse>(
        data.path,
        "remove",
        words,
        async (folder, name) => {
          // lstat (not stat) so a symlink is classified as a symlink, not the
          // target it points at — we then unlink the LINK itself. (validatePath
          // already rejects a symlink whose realpath escapes the cwd.)
          const stats = await lstat(folder.at(name));

          if (!stats.isDirectory()) {
            await unlink(folder.at(name));
          } else if (data.recursive === true) {
            await removeOwnEntryInTurns(folder, name);
          } else {
            // Empty-only: ENOTEMPTY surfaces loudly instead of silently wiping
            // the directory's contents.
            await rmdir(folder.at(name));
          }

          return { success: true };
        },
        { notTheRoot }
      );
    },
    DELETE_PATH_META
  );
}
