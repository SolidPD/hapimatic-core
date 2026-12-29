// SPDX-License-Identifier: AGPL-3.0-only
import { constants, type Database } from "bun:sqlite";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  errorMessage,
  isSqliteBusy,
} from "../socket/handlers/cli/messageWriteRetryQueue";

/** How often a database in doubt is asked, and how long it may give no good answer. */
export const DATABASE_LOOK_MS = 5_000;
export const DATABASE_LOST_MS = 20_000;

/** The file or its log cannot be read or written: a new start opens both anew. */
const FAULTS = [
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
  "SQLITE_CANTOPEN",
  "SQLITE_READONLY",
  "SQLITE_NOMEM",
];

type Answer = "good" | "locked" | "refused" | "fault" | "our own fault";

let hear: ((error: unknown) => void) | null = null;

/** For whoever catches an error that may be the database's. */
export function databaseFailed(error: unknown): void {
  hear?.(error);
}

function answerOf(error: unknown): Answer {
  if (isSqliteBusy(error)) return "locked";
  const { code } = Object(error) as { code?: unknown };
  if (typeof code !== "string") return "our own fault";
  if (code.startsWith("SQLITE_LOCKED") || code === "SQLITE_PROTOCOL")
    return "locked";
  // The system's own words for a disk that is read only, and for a full quota.
  if (code === "EROFS" || code === "EDQUOT") return "refused";
  // It reads, and it would write: a new start makes no room on a full disk. The
  // second is the same said of the log's index, which cannot grow.
  if (code === "SQLITE_FULL" || code === "SQLITE_IOERR_SHMSIZE") return "good";
  // Another database was put in the file's place: ours has its tables.
  if (/no such table/.test(errorMessage(error))) return "fault";
  return FAULTS.some(fault => code.startsWith(fault))
    ? "fault"
    : "our own fault";
}

/**
 * A small new file beside the database, gone at once; more than a page of the
 * log, or a quota's last room would take it. Never the database's own file:
 * closing a second handle of it takes SQLite's locks away, and the next program
 * that closes the database then deletes the log under the hub.
 */
function writeBeside(file: string): void {
  try {
    writeFileSync(file, Buffer.alloc(65_536));
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * One question to the database, on the hub's own connection: a second one would
 * open the file anew and find it good. It throws what SQLite says, or the
 * system when the disk takes no writing at all.
 */
export function askDatabase(db: Database, beside = writeBeside): void {
  // Out of SQLite's own memory each answer is good, even with a dead file.
  db.run("PRAGMA shrink_memory");
  // What the list of sessions reads, so that the two fail together.
  db.query("SELECT total(user_message_count) FROM sessions").get();
  // And a write: with a bad log each read is good and each word is lost. The
  // version's own number once more, because SQLite leaves out an UPDATE that
  // changes nothing. In one transaction, so that no other process's is undone,
  // and with no wait: a lock is no fault, and the whole hub would stand still.
  const { timeout } = db.query("PRAGMA busy_timeout").get() as {
    timeout: number;
  };
  db.run("PRAGMA busy_timeout = 0");
  try {
    db.transaction(() => {
      const { user_version } = db.query("PRAGMA user_version").get() as {
        user_version: number;
      };
      db.run(`PRAGMA user_version = ${user_version}`);
    }).immediate();
  } catch (error) {
    // Each read was good. SQLite says the same of a dead open file, which a new
    // start heals, and of a disk that takes no writing, where it heals nothing
    // and nobody could read any more. A new file beside it tells them apart,
    // as long as the hub's own file (its number) still is where it was opened.
    try {
      const moved = new Int32Array(2);
      db.fileControl(constants.SQLITE_FCNTL_HAS_MOVED, moved);
      if (answerOf(error) === "fault" && !moved[0])
        beside(`${realpathSync(db.filename)}.look`);
    } catch (word) {
      if (answerOf(word) === "refused") throw word;
    }
    throw error;
  } finally {
    db.run(`PRAGMA busy_timeout = ${timeout}`);
  }
}

/**
 * Ends a hub that can keep nothing any more (#7997, #3726), so that the next
 * start heals it. One failed read never ends the hub; but when its open database
 * has gone bad it would go on answering, and every word of the agents would be
 * lost, while they wait in the sessions as long as the hub is away.
 *
 * The engine looks every minute. From the first fault, here or wherever the hub
 * catches one (`databaseFailed`), it looks every 5 seconds, and the hub ends
 * after 20 seconds without one good answer. Only a look's own good answer sets
 * that back, or that the disk takes no writing: such a hub can still show each
 * chat, and a new start could not write either. The seconds are counted by
 * looks and not by a clock, so that a machine that slept or stood still does
 * not count as a bad database.
 */
export class DatabaseLook {
  private lostForMs: number | null = null;
  private next: ReturnType<typeof setTimeout> | null = null;
  private saidOwnFault = false;
  private saidRefused = false;

  constructor(
    private readonly ask: () => void,
    private readonly end: (line: string) => void = line => {
      console.error(line);
      process.exit(1);
    }
  ) {}

  start(): void {
    hear = this.doubt;
  }

  stop(): void {
    if (hear === this.doubt) hear = null;
    if (this.next) clearTimeout(this.next);
    this.next = null;
    this.lostForMs = null;
  }

  /** Every minute. In doubt the next look is already on its way. */
  look(): void {
    this.saidRefused = false;
    if (!this.next) this.lookNow();
  }

  /** Somebody met an error; only a fault of the database puts it in doubt. */
  private readonly doubt = (error: unknown): void => {
    if (answerOf(error) !== "fault") return;
    this.lostForMs ??= 0;
    this.lookSoon();
  };

  private lookSoon(): void {
    this.next ??= setTimeout(() => {
      this.next = null;
      this.lookNow();
    }, DATABASE_LOOK_MS);
  }

  private lookNow(): void {
    let answer: Answer = "good";
    let why = "";
    try {
      this.ask();
    } catch (error) {
      answer = answerOf(error);
      const { code = "no code" } = Object(error) as { code?: unknown };
      why = `${errorMessage(error)}, ${String(code)}`;
    }
    if (answer === "locked") {
      // Neither good nor bad: what was counted stands, and nothing is added.
      if (this.lostForMs !== null) this.lookSoon();
      return;
    }
    if (answer !== "fault") {
      this.lostForMs = null;
      if (answer === "our own fault" && !this.saidOwnFault) {
        this.saidOwnFault = true;
        console.error(`[hub] looking at the database failed: ${why}`);
      }
      if (answer === "refused" && !this.saidRefused) {
        this.saidRefused = true;
        console.error(`[hub] the disk takes no writing: ${why}`);
      }
      return;
    }
    this.lostForMs =
      this.lostForMs === null ? 0 : this.lostForMs + DATABASE_LOOK_MS;
    if (this.lostForMs < DATABASE_LOST_MS) {
      this.lookSoon();
      return;
    }
    this.stop();
    this.end(
      `[hub] ending: the database gave no good answer for ${DATABASE_LOST_MS / 1000} seconds (${why}). The next start opens it anew.`
    );
  }
}
