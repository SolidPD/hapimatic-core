// SPDX-License-Identifier: AGPL-3.0-only
import type { Database } from "bun:sqlite";

/**
 * #7998: runs `fn` with a wait for the write lock of `ms`, and puts the
 * connection's own wait back afterwards, also when `fn` throws. bun:sqlite is
 * synchronous, so that wait stops the whole hub. With 0 nothing waits: while
 * another connection holds the lock, SQLITE_BUSY is thrown at once, and the
 * caller keeps what it wanted to write and tries again later.
 */
export function withBusyTimeout<T>(db: Database, ms: number, fn: () => T): T {
  const before = readBusyTimeout(db);
  try {
    setBusyTimeout(db, ms);
    return fn();
  } finally {
    setBusyTimeout(db, before);
  }
}

function readBusyTimeout(db: Database): number {
  const statement = db.prepare("PRAGMA busy_timeout");
  try {
    const row = statement.get() as { timeout?: unknown } | null;
    return typeof row?.timeout === "number" ? row.timeout : 5000;
  } finally {
    statement.finalize();
  }
}

function setBusyTimeout(db: Database, ms: number): void {
  db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(ms))}`);
}
