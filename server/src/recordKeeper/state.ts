// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  inOwnFolder,
  NotOwnPlaceError,
  openOwnFile,
  type OwnFolder,
  readOwnFile,
  replaceOwnFile,
} from "@hapi/protocol/ownFolder";
import { SITE_RECORD_MAX_HISTORY } from "@hapi/protocol/siteRecord";
import { emptyKeeperState, type KeeperState } from "./champion";

/**
 * Live record keeper state persistence (issue #5975, Task 5, R7).
 *
 * `<dataDir>/record-keeper/state.json`, directory 0700 and file 0600, written
 * atomically: an exclusive temp file (fsync), then the old file copied to
 * `state.json.prev`, then a rename. The folder is opened first and every read, write and rename goes through it, so a link in the
 * place of the folder or of the file is `unreadable` and left alone (#7627). A file that does not parse or fails the
 * schema is renamed `state.json.corrupt-<ts>` and reported as `corrupt`, and the
 * keeper refuses to publish (`state-corrupt`) rather than start a new title from
 * nothing. A missing file with such a set-aside copy beside it is reported as
 * `set-aside` at every load, so a restart alone never starts empty over it
 * (C-1, Matt's answer 78a): the operator restores `state.json` or removes the
 * copy. A file or folder it cannot read, search or list is `unreadable`, never
 * absent and never corrupt, and nothing is written there until its modes are
 * fixed (C-1's unsearchable-folder case). Only a file that is truly absent, with
 * no set-aside copy beside it, starts empty.
 *
 * The state is the title's only system of record on the node: never delete it
 * (archive it with a dated `mv`). It holds ids, the public ids, node ids,
 * numbers, timestamps, flags, fixed kinds, the deny list's hash and the project
 * hashes of held entries and counted peers only (R18), among them the ids of
 * excluded sessions (`taintedIds`) and, of those, the ids the deny list matched
 * (`deniedIds`). It never holds an allow-list entry or a project name, and only
 * listed projects are ever hashed (`projectHashes`, #5975 R2-0). The session id
 * → public id map is the `(sessionId, publicId)` pair of each held entry.
 */

export const RECORD_STATE_DIR = "record-keeper";
export const RECORD_STATE_FILE = "state.json";
/**
 * The keeper's seq reservation (board-26 PM ruling on DR10-1, 2026-11-13), beside the state folder, not
 * in it: it is read before the first listing (N2: before the state is loaded) and written before the
 * request it covers, and it must not follow state.json when that is corrupt, set aside, unreadable or
 * restored (C-1 writes nothing into an unreadable state folder).
 */
export const RECORD_SEQ_FILE = "record-keeper-seq.json";
const SeqFileSchema = z.object({
  reserved: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

const ms = z.number().finite();
const id = z.string().min(1).max(200);

/** A holder's random public id (`r-` + 16 hex), the only id the site ever sees. */
const PUBLIC_ID_RE = /^r-[0-9a-f]{16}$/;

const HolderSchema = z.object({
  sessionId: id,
  publicId: z.string().regex(PUBLIC_ID_RE),
  nodeId: z.string().max(200).nullable(),
  status: z.enum(["live", "complete"]),
  startedAt: ms,
  lastActiveAt: ms,
  completedAt: ms.nullable(),
  agentMs: ms.min(0),
  messages: z.number().int().min(0),
  seenPeerIds: z.array(id),
  inactiveTicks: z.number().int().min(0),
  lastObservedAt: ms,
});

const KeeperStateSchema = z.object({
  version: z.literal(1),
  champion: HolderSchema.nullable(),
  history: z
    .array(HolderSchema.extend({ replacedAt: ms }))
    .max(SITE_RECORD_MAX_HISTORY),
  candidatePeers: z.record(id, z.array(id)),
  denyListHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  board: z
    .object({
      sessionId: id,
      done: z.number().int().min(0),
      total: z.number().int().min(0),
      readAt: ms,
    })
    .nullable(),
  lastPush: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .nullable(),
  published: z.boolean(),
  // Note v3 N4: the reset flag left the keeper; a file from before still loads, and the flag is dropped.
  retractPending: z.boolean().optional(),
  // F2 sticky taint; a file saved before the field existed loads with none (no migration).
  taintedIds: z.array(id).default([]),
  // #5975 T1: the ids the deny list has ever matched; likewise none in an older file.
  deniedIds: z.array(id).default([]),
  // #5975 R2-0: the hash of each held entry's and counted peer's listed project; none in an older file.
  projectHashes: z.record(id, z.string().regex(/^[0-9a-f]{64}$/)).default({}),
  // Note v3 N4: the public ids to remove at the site, and the holders whose counted peers fell,
  // pending until a removal request is acknowledged; nothing pending in an older file.
  removal: z
    .object({
      drop: z.array(z.string().regex(PUBLIC_ID_RE)),
      recount: z.array(z.string().regex(PUBLIC_ID_RE)),
    })
    .default({ drop: [], recount: [] }),
});

export type LoadedState =
  | { status: "ok"; state: KeeperState }
  | { status: "absent"; state: KeeperState }
  | { status: "corrupt" }
  /** No state.json and a `state.json.corrupt-*` copy beside it. */
  | { status: "set-aside" }
  /** A state file or folder it cannot read, search or list; `failure` is fixed words and a code. */
  | { status: "unreadable"; failure: string };

const SET_ASIDE_PREFIX = `${RECORD_STATE_FILE}.corrupt-`;

/** An error's code when it looks like one (`EACCES`), else `error`; never its message. */
export function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "error";
}

export function stateDir(dataDir: string): string {
  return join(dataDir, RECORD_STATE_DIR);
}

export function statePath(dataDir: string): string {
  return join(stateDir(dataDir), RECORD_STATE_FILE);
}

/**
 * Load the state. A corrupt file is moved aside (`.corrupt-<ts>`) and reported;
 * nothing is ever started empty over it, at this load or a later one.
 */
export function loadState(
  dataDir: string,
  now: number = Date.now()
): LoadedState {
  try {
    return inOwnFolder(dataDir, [RECORD_STATE_DIR], folder =>
      loadFrom(folder, now)
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return { status: "absent", state: emptyKeeperState() };
    }
    if (error instanceof NotOwnPlaceError) {
      return {
        status: "unreadable",
        failure: "it is a link, or not a folder; move it away",
      };
    }
    return { status: "unreadable", failure: notOpened(dataDir, code) };
  }
}

/** Why a folder that cannot be opened keeps the state unreadable. */
function notOpened(dataDir: string, code: string): string {
  try {
    const there = lstatSync(statePath(dataDir), { throwIfNoEntry: false });
    // Searchable, and no state.json in it: a set-aside copy cannot be ruled out.
    if (!there) return `the folder cannot be listed (${code})`;
  } catch {
    // It cannot be searched either.
  }
  return `state.json cannot be read (${code})`;
}

function loadFrom(folder: OwnFolder, now: number): LoadedState {
  // No existence test: one cannot tell "absent" from "cannot look" (an unsearchable folder hides
  // the file from it). Only ENOENT is absence; any other failure is unreadable.
  let text: string;
  try {
    text = readOwnFile(folder, RECORD_STATE_FILE);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT") {
      return {
        status: "unreadable",
        failure:
          error instanceof NotOwnPlaceError
            ? "state.json is a link, or not a plain file; move it away"
            : `state.json cannot be read (${code})`,
      };
    }
    let names: string[];
    try {
      names = readdirSync(folder.inside);
    } catch (listError) {
      // A set-aside copy cannot be ruled out.
      return {
        status: "unreadable",
        failure: `the folder cannot be listed (${errorCode(listError)})`,
      };
    }
    if (names.some(name => name.startsWith(SET_ASIDE_PREFIX))) {
      return { status: "set-aside" };
    }
    return { status: "absent", state: emptyKeeperState() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const result = KeeperStateSchema.safeParse(parsed);
  if (result.success) {
    const { retractPending: _dropped, ...state } = result.data;
    return { status: "ok", state };
  }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  try {
    renameSync(
      folder.at(RECORD_STATE_FILE),
      folder.at(`${SET_ASIDE_PREFIX}${stamp}`)
    );
  } catch {
    // Leave it in place; the keeper refuses to publish either way.
  }
  return { status: "corrupt" };
}

/**
 * A seq reservation file that exists but cannot be read or parsed; `reason` is its error code, or
 * `unparseable`.
 */
export class SeqFileUnreadable extends Error {
  constructor(readonly reason: string) {
    super(`${RECORD_SEQ_FILE} cannot be read (${reason})`);
  }
}

/**
 * The seq reservation on disk. Only a missing file (ENOENT) reads as 0; a file that exists but cannot be
 * read or parsed throws SeqFileUnreadable, because it may hold a value above a dead process's requests
 * (the board-26 PM's ruling on R10-1, 2026-11-13).
 */
export function loadSeqReservation(dataDir: string): number {
  let text: string;
  try {
    text = readFileSync(join(dataDir, RECORD_SEQ_FILE), "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return 0;
    throw new SeqFileUnreadable(code);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SeqFileUnreadable("unparseable");
  }
  const result = SeqFileSchema.safeParse(parsed);
  if (!result.success) throw new SeqFileUnreadable("unparseable");
  return result.data.reserved;
}

/**
 * Writes the seq reservation atomically and owner-only; throws on any failure. A value at or below the
 * one on disk writes nothing (DR11-4), and a file that cannot be read makes it throw, so it is never
 * written over (R10-0): one write never lowers the value. The read and the write are not one step, so
 * two keepers writing at once on one data folder can still lower it (L6, record-keeper.md).
 */
export function saveSeqReservation(dataDir: string, reserved: number): void {
  const path = join(dataDir, RECORD_SEQ_FILE);
  const body = `${JSON.stringify(SeqFileSchema.parse({ reserved }))}\n`;
  if (reserved <= loadSeqReservation(dataDir)) return;
  const tmp = `${path}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * The reservation for a new keeper process: a reader, null while the file exists and cannot be read
 * (one line names the file and the error when reading starts to fail, one when it reads again), and a
 * writer that logs one line (the file and an error code) when writing starts to fail and one when it
 * works again.
 */
export function seqReservation(
  dataDir: string,
  log: (level: "warn" | "info", line: string) => void
): { read(): number | null; reserve(upTo: number): void } {
  let failing = false;
  let unreadable = false;
  return {
    read() {
      try {
        const value = loadSeqReservation(dataDir);
        if (unreadable) {
          unreadable = false;
          log(
            "info",
            `[record-keeper] ${RECORD_SEQ_FILE} reads again; requests go out`
          );
        }
        return value;
      } catch (error) {
        if (!unreadable) {
          unreadable = true;
          const reason =
            error instanceof SeqFileUnreadable
              ? error.reason
              : errorCode(error);
          log(
            "warn",
            `[record-keeper] ${RECORD_SEQ_FILE} cannot be read in ${dataDir} (${reason}); nothing is sent and nothing is written there until it reads (fix its modes, or put back its newest copy; never delete it); the keeper tries again at each request`
          );
        }
        return null;
      }
    },
    reserve(upTo) {
      try {
        saveSeqReservation(dataDir, upTo);
      } catch (error) {
        if (!failing) {
          failing = true;
          log(
            "warn",
            `[record-keeper] ${RECORD_SEQ_FILE} cannot be written in ${dataDir} (${errorCode(error)}); requests still go out`
          );
        }
        throw error;
      }
      if (failing) {
        failing = false;
        log("info", `[record-keeper] ${RECORD_SEQ_FILE} is written again`);
      }
    },
  };
}

/** Save the state atomically, owner-only, keeping the previous version as `.prev`. */
export function saveState(dataDir: string, state: KeeperState): void {
  const body = `${JSON.stringify(KeeperStateSchema.parse(state))}\n`;
  const write = (folder: OwnFolder): void => {
    chmodSync(folder.inside, 0o700);
    const previous = previousText(folder);
    const tmp = `${RECORD_STATE_FILE}.tmp-${process.pid}`;
    // Exclusive create: a leftover temp file from a crashed run is removed first,
    // and a file or symlink appearing in between makes the write fail.
    rmSync(folder.at(tmp), { force: true });
    const { O_WRONLY, O_CREAT, O_EXCL } = constants;
    const fd = openOwnFile(folder, tmp, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (previous !== null) {
      const prev = `${RECORD_STATE_FILE}.prev`;
      replaceOwnFile(folder, prev, previous, { mode: 0o600 });
    }
    renameSync(folder.at(tmp), folder.at(RECORD_STATE_FILE));
  };
  inOwnFolder(dataDir, [RECORD_STATE_DIR], write, true);
}

function previousText(folder: OwnFolder): string | null {
  try {
    return readOwnFile(folder, RECORD_STATE_FILE);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}
