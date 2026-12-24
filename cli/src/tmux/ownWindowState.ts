// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4453: the facts the daemon may end a window or restart a session on, at
 * its start (`readOwnWindowState`) and in its minute loop (`readWindowState`,
 * asked by `reconcileOrphanWindows` for a window no session is tracked in).
 *
 * THE RULE: a window is ended, or its session is started anew, only when it is
 * proven that nothing runs in it. A name, an empty line or an empty list never
 * proves it. Every doubt leaves it alone and writes one line that names the
 * window, the session and the doubt. A daemon start also proves, in this same
 * pass, that the window is that session's own. The minute loop proves no owner:
 * it ends what no session is tracked in, and a dead pane only when its window
 * carries no session's identity. Not under the rule: `cleanupGhostWindows`, which
 * has only a heuristic, and a spawn that replaces the window of its name.
 *
 * Every read here THROWS on a fault and on an answer that contradicts another
 * one, so a caller has one arm for both: leave the window and the record alone.
 * `daemon/recoveryRoads.test.ts` holds the rule over every road. A caller that
 * has to say WHY asks `isDoubt` (#7546).
 */

import type { TmuxManager } from "./TmuxManager";

/**
 * Issue #7546: every read was answered, and still nothing shows whose process it
 * is. It lasts until the program or the window ends, unlike a read that failed
 * or a window that changed between two reads: those throw a plain `Error`, and
 * the next read can settle them.
 */
export class WindowDoubt extends Error {
  override readonly name = "WindowDoubt";
}

/** #7546: whether /proc refused a read, as it does for another user's process. */
export function isNotPermitted(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/** #7546: whether `error` is a lasting doubt, not a read to be made again. */
export function isDoubt(error: unknown): boolean {
  return error instanceof WindowDoubt || isNotPermitted(error);
}

/**
 * "dead": tmux says the pane's process ended. "idle": the pane's process is a
 * known shell at its prompt, with no child at all. "running": a process in it
 * carries a session's tag.
 */
export type OwnWindowState = "dead" | "idle" | "running";

const NOT_THERE = { exists: false, paneDead: false, panePid: null };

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
  tmux: Pick<TmuxManager, "getWindowHapiSessionId" | "probeAllPaneStates">,
  rows: readonly WindowRow[],
  tag: string
): Promise<{ found: WindowRow[]; unreadable: WindowRow[] }> {
  const found: WindowRow[] = [];
  const unreadable: WindowRow[] = [];
  const others = rows.filter(row => row.identity !== tag);
  if (others.length === 0) return { found, unreadable };
  const panes = await tmux.probeAllPaneStates();
  for (const row of others) {
    const pane = panes.get(row.id) ?? NOT_THERE;
    try {
      if ((await tmux.getWindowHapiSessionId(row.id, true, pane)) === tag) {
        found.push(row);
      }
    } catch (error) {
      if (!isNotPermitted(error)) throw error;
      unreadable.push(row);
    }
  }
  return { found, unreadable };
}

/**
 * What the window `id` (an `@N`) is doing, whoever it belongs to: the one
 * reading of "nothing runs in it", for a daemon start and for the minute loop. A
 * delete does not ask it: it ends the session with its window. Read right before
 * the act it decides. Throws when tmux or /proc does not say, and when
 * nothing shows that its process is a known shell at its prompt. `listedPid`: the
 * process of the window the caller means, when it got `id` from another answer of
 * tmux; a pane with another process throws too, a dead one included.
 */
export async function readWindowState(
  tmux: Pick<
    TmuxManager,
    | "probePaneState"
    | "isWindowAlive"
    | "getWindowHapiSessionId"
    | "windowIsIdleShell"
  >,
  id: string,
  listedPid?: number
): Promise<OwnWindowState> {
  const pane = await tmux.probePaneState(id);
  if (!pane.exists) {
    throw new Error(`tmux lists window ${id} and says that it is not there`);
  }
  if (listedPid !== undefined && pane.panePid !== listedPid) {
    throw new Error(
      `window ${id} holds process ${pane.panePid}, not the listed ${listedPid}: it may be another window`
    );
  }
  if (pane.paneDead) return "dead";
  if (await tmux.getWindowHapiSessionId(id, true)) return "running";
  // A tag is not always to be seen: a session started from a terminal writes it
  // into its own environment, and /proc shows only what a process started with.
  // So the shell itself is the proof: a session below it is a child, and one
  // that took its place (`exec hapi`) is no shell.
  if (!(await tmux.windowIsIdleShell(id))) {
    throw new WindowDoubt(
      `window ${id} is not a known shell at its prompt: something runs in it, or its shell is not on the list, and nothing shows which`
    );
  }
  // Last, so that the two reads above were made on a process that is still there.
  if (!(await tmux.isWindowAlive(id, true))) {
    throw new Error(`the pane of ${id} is not dead, but its process is gone`);
  }
  return "idle";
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
    | "probeAllPaneStates"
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
    throw new WindowDoubt(
      `the windows that carry this session's identity are [${mine.join(", ")}], not ${id} alone`
    );
  }
  const { found, unreadable } = await windowsRunning(tmux, rows, tag);
  if (found.length > 0) {
    throw new WindowDoubt(
      `this session runs in window ${found[0].id}, not in ${id}`
    );
  }
  if (unreadable.length > 0) {
    throw new WindowDoubt(
      `the processes of window ${unreadable[0].id} cannot be read, so this session may run there`
    );
  }
  return readWindowState(tmux, id);
}
