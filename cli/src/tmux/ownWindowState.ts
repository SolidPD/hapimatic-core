// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4453: the facts a daemon start may end a window or restart a session on.
 *
 * THE RULE: a window is ended, or its session is started anew, only on facts
 * read from the one window that was proven in this same pass to be that
 * session's own, and only when it is proven that nothing runs in it. A name, an
 * empty line or an empty list never proves it. Every doubt leaves it alone and
 * writes one line that names the window, the session and the doubt.
 *
 * Every read here THROWS on a fault and on an answer that contradicts another
 * one, so a caller has one arm for both: leave the window and the record alone.
 * `daemon/recoveryRoads.test.ts` holds the rule over every road.
 */

import type { TmuxManager } from "./TmuxManager";

/**
 * "dead": tmux says the pane's process ended. "idle": the pane's process is a
 * known shell at its prompt, with no child at all. "running": a process in it
 * carries a session's tag.
 */
export type OwnWindowState = "dead" | "idle" | "running";

type WindowRow = Awaited<
  ReturnType<TmuxManager["listWindowsWithIdentity"]>
>[number];

/**
 * The windows in which `tag` runs, by the HAPI_SESSION_ID of their processes,
 * beside those that carry its identity. Another session's identity does not
 * rule a window out: it stays when that session ends, and a person can start a
 * new one in the shell it left. A window whose processes we may not read is handed back
 * beside them, because it can hide the session. Any other fault throws, and so
 * does a window that tmux no longer shows: an empty line is no "not here".
 */
export async function windowsRunning(
  tmux: Pick<TmuxManager, "getWindowHapiSessionId">,
  rows: readonly WindowRow[],
  tag: string
): Promise<{ found: WindowRow[]; unreadable: WindowRow[] }> {
  const found: WindowRow[] = [];
  const unreadable: WindowRow[] = [];
  for (const row of rows) {
    if (row.identity === tag) continue;
    try {
      if ((await tmux.getWindowHapiSessionId(row.id, true)) === tag) {
        found.push(row);
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "EACCES") throw error;
      unreadable.push(row);
    }
  }
  return { found, unreadable };
}

/**
 * What the window `id`, which carries the identity `tag`, is doing. Read right
 * before the act it decides. Throws unless it is the only window of that
 * session, tmux shows it in every read, and no other window runs the session.
 */
export async function readOwnWindowState(
  tmux: Pick<
    TmuxManager,
    | "listWindowsWithIdentity"
    | "probePaneState"
    | "isWindowAlive"
    | "getWindowHapiSessionId"
    | "windowIsIdleShell"
  >,
  id: string,
  tag: string
): Promise<OwnWindowState> {
  const rows = await tmux.listWindowsWithIdentity();
  const mine = rows.filter(row => row.identity === tag).map(row => row.id);
  if (mine.length !== 1 || mine[0] !== id) {
    throw new Error(
      `the windows that carry this session's identity are [${mine.join(", ")}], not ${id} alone`
    );
  }
  const { found, unreadable } = await windowsRunning(tmux, rows, tag);
  if (found.length > 0) {
    throw new Error(`this session runs in window ${found[0].id}, not in ${id}`);
  }
  if (unreadable.length > 0) {
    throw new Error(
      `the processes of window ${unreadable[0].id} cannot be read, so this session may run there`
    );
  }
  const pane = await tmux.probePaneState(id);
  if (!pane.exists) {
    throw new Error(`tmux lists window ${id} and says that it is not there`);
  }
  if (pane.paneDead) return "dead";
  if (await tmux.getWindowHapiSessionId(id, true)) return "running";
  // A tag is not always to be seen: a session started from a terminal writes it
  // into its own environment, and /proc shows only what a process started with.
  // So the shell itself is the proof: a session below it is a child, and one
  // that took its place (`exec hapi`) is no shell.
  if (!(await tmux.windowIsIdleShell(id))) {
    throw new Error(
      `window ${id} is not a shell at its prompt: something runs in it, and nothing shows what`
    );
  }
  // Last, so that the two reads above were made on a process that is still there.
  if (!(await tmux.isWindowAlive(id, true))) {
    throw new Error(`the pane of ${id} is not dead, but its process is gone`);
  }
  return "idle";
}
