// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The note of a unit's daemon that waits for its server (#5369), for `daemon
 * status`, `start` and `stop`. Not in `daemon.state.json`, whose readers expect a
 * control port. The lock decides which daemon runs: only its holder writes the
 * note, and a killed daemon's names a process that is gone, so it reads as none.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configuration } from "@/configuration";
import * as identity from "@/utils/processIdentity";

const path = (): string =>
  join(configuration.happyHomeDir, "daemon.waiting.json");

/** Leaves the note until the process ends; without a server, takes it away. */
export function noteWaiting(server?: string): void {
  try {
    if (server === undefined) return unlinkSync(path());
    const who = { pid: process.pid, ...identity.readSelfIdentity() };
    const says = `pid ${who.pid} waits for its server at ${server} since ${new Date().toLocaleString()}`;
    writeFileSync(path(), JSON.stringify({ ...who, says }), { mode: 0o600 });
    process.once("exit", () => noteWaiting());
  } catch {
    // no note: the wait goes on without it
  }
}

export function readWaiting(): { pid: number; says: string } | null {
  try {
    const note = JSON.parse(readFileSync(path(), "utf8"));
    const lives = identity.probeDaemonIdentity(note).verdict === "alive";
    return lives && identity.carriesIdentity(note) ? note : null;
  } catch {
    return null;
  }
}
