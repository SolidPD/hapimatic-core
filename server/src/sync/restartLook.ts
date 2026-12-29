// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Issue #7735: the look before a restart for a new sign-in ends a session.
 *
 * No doubt ends a session. While somebody holds its terminal, while anything
 * runs, and while the hub cannot tell, the restart waits and the daemon asks
 * again (`cli/src/daemon/boundSessionRestart.ts`). No clock and no `force`
 * skips the look. It is taken before the hub's own questions, and for the last
 * time right before the end, inside the archive. When the program is asked to stop
 * first, the last look is the one right before that: behind it all goes as in
 * v1.11.0.
 */

import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { Session } from "@hapi/protocol/types";
import { sessionBusyReason } from "@hapi/protocol/sessionBusy";
import { isLocalMode } from "../services/autoSwitchOnRateLimit";
import { isHubArchiveHeld } from "./archiveHold";

/** Why a restart waits, as one word for the page. */
export type RestartWaitWord =
  | "terminal"
  | "turn"
  | "helpers"
  | "commands"
  | "unknown"
  | "folder"
  | "other";

/** The answer "not now": `wait` is for the page, `reason` for the log. */
export interface RestartWait {
  type: "deferred";
  wait: RestartWaitWord;
  reason: string;
}

/** The fields the look reads. */
export type LookedAtSession = Pick<
  Session,
  | "active"
  | "agentState"
  | "backgroundAgents"
  | "blockedOnTuiPrompt"
  | "metadata"
  | "rateLimited"
  | "terminalAt"
  | "thinking"
  | "thinkingAt"
>;

/** A program gives a sign of life every 2 s; an older one says nothing about now. */
const LAST_SIGN_MS = 10_000;
/** How long a mark counts after the last word that somebody holds the terminal. */
const MARK_STANDS_MS = 60_000;
/** How long a working folder may take to answer. */
const FOLDER_READ_MS = 5_000;

const BUSY_WORDS = {
  "mid-inference": "turn",
  "background agents running": "helpers",
  "background shells running": "commands",
} as const;

export function restartWaits(
  wait: RestartWaitWord,
  reason: string
): RestartWait {
  return { type: "deferred", wait, reason };
}

/**
 * Whether somebody holds the session's terminal. A mark whose program no longer
 * lives is no mark: a second program (`hapi` typed in the session's own shell)
 * sets it, and nobody takes it back when that one ends. Every program says every
 * two seconds where it runs, so the mark is nobody's once the session goes on
 * speaking and none has said "local" for a minute. While nobody speaks, and
 * before the hub has heard a word, that is not known, and the mark counts.
 */
export function terminalHeld(s: LookedAtSession, now = Date.now()): boolean {
  const unsaid = now - (s.terminalAt ?? now) > MARK_STANDS_MS;
  return isLocalMode(s) && !(unsaid && now - s.thinkingAt <= MARK_STANDS_MS);
}

/**
 * Null when nobody sits at the session and it does nothing, else why the
 * restart waits. The first that is true wins.
 *
 * @param turnOpen the session's newest turn stands open in the hub's ledger, or
 *   a message can be about to begin one (`CutTurnLine.newestTurnIsOpen`)
 * @param lineWaits it has not read yet that its last restart cut a turn (R7,
 *   `cutTurnLine.ts`); tmux and pty lose what waits in the program that ends
 */
export function lookBeforeRestart(
  session: LookedAtSession,
  turnOpen: boolean,
  now: number,
  lineWaits = false
): RestartWait | null {
  if (terminalHeld(session, now)) {
    return restartWaits("terminal", "somebody holds the session's terminal");
  }
  if (session.blockedOnTuiPrompt) {
    return restartWaits("terminal", "a question stands open in its terminal");
  }
  const busy = sessionBusyReason(session);
  if (busy) return restartWaits(BUSY_WORDS[busy], `session is ${busy}`);
  // In tmux and pty `thinking` falls at Claude's last text, while Hapimatic's
  // own pin reminder can let the turn go on; the ledger still shows it. In the
  // default launcher a turn that has just begun is not reported as working yet.
  // `CutTurnLine.newestTurnIsOpen` says what counts as open, and for how long.
  if (turnOpen) {
    return restartWaits("turn", "its turn stands open in the hub's ledger");
  }
  if (lineWaits) {
    return restartWaits("turn", "it has yet to go on after its last restart");
  }
  // Every program says at its start whether its terminal is held.
  if (typeof session.agentState?.controlledByUser !== "boolean") {
    return restartWaits("unknown", "nothing says whether its terminal is held");
  }
  if (now - session.thinkingAt > LAST_SIGN_MS) {
    return restartWaits("unknown", "its last sign of life is too old");
  }
  return null;
}

/** The session left while the hub asked: gone, not active, or archived. */
export interface SessionLeft {
  type: "error";
  message: string;
  code: "not_active";
}

export interface EndForNewSignInDeps {
  /** The session's record as it is now. */
  read: () => LookedAtSession | undefined;
  turnOpen: () => boolean;
  lineWaits?: () => boolean;
  /** The last look lets the end go out: called right behind it, without a wait. */
  mark?: () => void;
  /** Whether the program is asked to stop before the end. */
  asksFirst?: () => boolean;
  /** Asks it, and waits for its answer, but not for long. */
  interrupt?: () => Promise<void>;
  /** #6771: this restart still holds the session. */
  holds: () => boolean;
  /** Ends the session. It asks once more after its last wait, right before the end. */
  archive: (stillHolds: () => boolean) => Promise<unknown>;
  readFolder?: (path: string) => Promise<void>;
  folderMs?: number;
  now?: () => number;
}

const readable = (path: string): Promise<void> =>
  access(path, constants.R_OK | constants.X_OK);

/**
 * The reads of folders that have not answered yet. A folder on a drive that
 * hangs is asked once, not once more at every question of the daemon: each
 * hanging read keeps one of the hub's few file threads.
 */
const foldersAsked = new Map<string, Promise<boolean>>();

function folderAnswers(
  path: string,
  deps: Pick<EndForNewSignInDeps, "readFolder" | "folderMs">
): Promise<boolean> {
  let asked = foldersAsked.get(path);
  if (!asked) {
    asked = (deps.readFolder ?? readable)(path)
      .then(
        () => true,
        () => false
      )
      .finally(() => foldersAsked.delete(path));
    foldersAsked.set(path, asked);
  }
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), deps.folderMs ?? FOLDER_READ_MS);
  });
  return Promise.race([asked, late]).finally(() => clearTimeout(timer));
}

/**
 * Ends the session when the last look lets it, and only then: null. Any other
 * answer means that nothing was ended, and the caller MUST return it at once: a
 * start after it would put a second process beside the living one.
 *
 * Null also when the hold was lost (`holds` is false); nothing was ended then
 * either, and the caller asks its hold before it goes on (#6771 R11).
 */
export async function endForNewSignIn(
  deps: EndForNewSignInDeps
): Promise<RestartWait | SessionLeft | null> {
  // The archive would mark a living session as ended when its folder is gone,
  // and the start needs the folder too. It looks at the worktree's own folder.
  const metadata = deps.read()?.metadata;
  const folders = [metadata?.path, metadata?.worktree?.worktreePath];
  const asked = [...new Set(folders.filter(path => !!path))] as string[];
  const answers = await Promise.all(asked.map(p => folderAnswers(p, deps)));
  if (answers.includes(false)) {
    return restartWaits("folder", "its working folder cannot be read");
  }

  let answer: RestartWait | SessionLeft | null = null;
  // `asked`: it takes nothing more, so no turn can have begun; it can only have left.
  const mayEnd = (asked = false): boolean => {
    if (!deps.holds()) return false;
    const session = deps.read();
    answer =
      !session?.active || isHubArchiveHeld(session.metadata)
        ? { type: "error", message: "Session not active", code: "not_active" }
        : asked
          ? null
          : lookBeforeRestart(
              session,
              deps.turnOpen(),
              (deps.now ?? Date.now)(),
              deps.lineWaits?.()
            );
    return answer === null;
  };
  if (mayEnd()) {
    const asked = deps.asksFirst?.() ?? false;
    if (asked) {
      deps.mark?.();
      await deps.interrupt?.();
    }
    await deps.archive(() => {
      const yes = mayEnd(asked);
      if (yes && !asked) deps.mark?.();
      return yes;
    });
  }
  return answer;
}
