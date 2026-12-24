// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7546: does a session's process still run below a tmux server of this
 * machine? Asked of /proc, before a session whose window tmux does not show is
 * called ended.
 *
 * tmux can be wrong about "no window": a server whose socket file is lost runs on
 * with every session in it and answers nobody (#4204), and a list of windows can
 * be cut short. Its processes are there in both cases.
 *
 * Every process a session starts inherits its HAPI_SESSION_ID, and some outlive
 * it. So a process with the tag is NOT the session when it is proven to be
 *   - a tool it left in the background: no tmux server is above it, because a
 *     process that ends hands its children to init, never to the shell above;
 *   - in a tmux server that the session began for its own work: that server
 *     carries the tag itself. Except the daemon's own, which a wrapper can begin;
 *   - its Claude in the tmux launcher's second server: without a wrapper in the
 *     daemon's tmux nobody reaches it, and a Reconnect takes its window over;
 *   - the empty shell it left.
 * Without such a proof it counts, a program a person started in the shell the
 * session left included: the Reconnect is refused then, and none is begun beside
 * a session that works.
 */

import { readdirSync, readFileSync } from "node:fs";
import { isNotPermitted } from "./ownWindowState";
import { isVanishedProcessError, SHELL_AT_PROMPT } from "./TmuxManager";

/** The names (`tmux -L`) of the two servers Hapimatic runs sessions in. */
export interface TmuxNames {
  daemon: string;
  launcher: string;
}

/** The reads of /proc; a stand-in in tests. */
export interface ProcReads {
  platform: NodeJS.Platform;
  pids: () => string[];
  /** One file below /proc. */
  read: (path: string) => string;
}

/** Synchronous: a look takes 10 ms for 400 processes, and few end inside it. */
const PROC: ProcReads = {
  platform: process.platform,
  pids: () => readdirSync("/proc").filter(name => /^\d+$/.test(name)),
  read: path => readFileSync(`/proc/${path}`, "utf-8"),
};

/** So many times the list of processes is read again while some of them end. */
const MOST_LISTS = 5;

/**
 * Whether a process that is, or may be, the session `tag` runs below a tmux
 * server. THROWS when that cannot be told: a fault, a process of the session that
 * cannot be read to the end, one that ends in that second.
 */
export function sessionRunsBelowTmux(
  tag: string,
  names: TmuxNames,
  proc: ProcReads = PROC
): boolean {
  // Without a /proc there is nothing to ask, and what tmux says stands.
  if (proc.platform !== "linux") return false;
  const entry = `HAPI_SESSION_ID=${tag}`;
  const judged = new Set<string>();
  for (let list = 0; list < MOST_LISTS; list++) {
    let someEnded = false;
    for (const pid of proc.pids()) {
      if (judged.has(pid)) continue;
      const environ = readEnviron(proc, pid);
      if (environ === null) {
        // The shell above it may have started the session next.
        someEnded = true;
        continue;
      }
      judged.add(pid);
      if (
        environ.split("\0").includes(entry) &&
        isIt(proc, pid, entry, names)
      ) {
        return true;
      }
    }
    if (!someEnded) return false;
  }
  throw new Error("processes ended each time /proc was read");
}

/**
 * Null: it ended. One that may not be read (root's, a browser's sandbox) reads as
 * empty: the daemon's user starts every session, and a tag above it still counts.
 */
function readEnviron(proc: ProcReads, pid: string): string | null {
  try {
    return proc.read(`${pid}/environ`);
  } catch (error) {
    if (isVanishedProcessError(error)) return null;
    if (isNotPermitted(error)) return "";
    throw error;
  }
}

/** Whether `pid`, which carries the tag, is the session. Every fault throws. */
function isIt(
  proc: ProcReads,
  pid: string,
  entry: string,
  names: TmuxNames
): boolean {
  const server = serverAbove(proc, pid);
  if (!server) return false;
  const argv = proc.read(`${server}/cmdline`).split("\0");
  const name = argv.includes("-L") ? argv[argv.indexOf("-L") + 1] : undefined;
  if (name === names.launcher) return false;
  if (
    name !== names.daemon &&
    proc.read(`${server}/environ`).split("\0").includes(entry)
  ) {
    return false;
  }
  const isEmptyShell =
    proc.read(`${pid}/task/${pid}/children`).trim() === "" &&
    SHELL_AT_PROMPT.test(proc.read(`${pid}/cmdline`));
  return !isEmptyShell;
}

/** The nearest tmux server above `pid`, or null. */
function serverAbove(proc: ProcReads, pid: string): string | null {
  // "PID (NAME) STATE PPID …", and NAME can hold spaces and brackets.
  const stat = (of: string): { name: string; parent: string } => {
    const text = proc.read(`${of}/stat`);
    const end = text.lastIndexOf(")");
    const name = text.slice(text.indexOf("(") + 1, end);
    return { name, parent: text.slice(end + 2).split(" ")[1] ?? "0" };
  };
  for (let at = stat(pid).parent; Number(at) > 1; ) {
    const { name, parent } = stat(at);
    if (name === "tmux: server") return at;
    at = parent;
  }
  return null;
}
