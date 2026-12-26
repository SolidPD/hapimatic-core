// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7582: what follows a connection that stayed lost for 30 s.
 *
 * THE RULE: no doubt may end a session. The hub asks the session's own machine
 * what runs in the session's window, and only "ended", its own window found dead
 * or empty, cleans up (#849). No answer, an older daemon, "cannot be read" and
 * "not found" end nothing. The hub asks again every minute, four times in all
 * ("not found" only once); after that the 5-minute watchdog decides, a road of
 * its own.
 */
import type { ErrorLogger } from "../logging/errorLogger";
import {
  logProtectedSeat,
  seatIsGuarded,
  type GuardedSession,
} from "./protectedSeat";

/** From question to question. An answer is in within 30 s, or it is none. */
export const ASK_AGAIN_MS = 60_000;
/** The last answer is in before the watchdog's first look, 5 min after the last
 *  sign of life; a lost network is noticed up to 45 s late. */
export const MAX_ASKS = 4;
/** The logger drops what is above 10 lines a minute, so lines are gathered. */
export const GATHER_MS = 30_000;
/** How many sessions one line names. A line is cut at 2,000 characters, so the
 *  context names them all. */
const LINE_NAMES = 10;
const CATEGORY = "disconnect-cleanup";

const STATES = {
  running: "it runs",
  starting: "it is being started",
  ended: "it has ended",
  unread: "its window cannot be read",
  unclear: "something else runs, or may run, in its window",
  "no-window": "no window of it was found",
} as const;

/** What the hub's record says of a session, sent with the question (#7629). */
export interface KnownToHub {
  /** Absent when the record does not say it. It never means "daemon". */
  begunBy?: "daemon" | "hand";
  pid?: number;
}

/** A daemon's answer to `read-session-window` (`cli/.../rpcTypes.ts`). */
export interface WindowRead {
  state: keyof typeof STATES;
  why?: string;
  windowName?: string;
  // #7629 fills these; nothing here reads them.
  by?: string;
  window?: string;
  otherSession?: string;
  pid?: number;
  pidStartTime?: string;
  begunBy?: string;
  say?: string;
}
const TEXTS = [
  ...(["why", "windowName", "by", "window", "otherSession"] as const),
  ...(["pidStartTime", "begunBy", "say"] as const),
];

/** Reads an answer. A field it does not know is ignored; a state it does not know
 *  is no answer (null), like anything that is no answer at all. */
export function toWindowRead(answer: unknown): WindowRead | null {
  if (!answer || typeof answer !== "object") return null;
  const given = answer as Record<string, unknown>;
  const { state, pid } = given;
  if (typeof state !== "string" || !Object.hasOwn(STATES, state)) return null;
  const read: WindowRead = { state: state as WindowRead["state"] };
  for (const name of TEXTS) {
    const value = given[name];
    if (typeof value === "string") read[name] = value;
  }
  if (typeof pid === "number") read.pid = pid;
  return read;
}

/** `askable: false`: without a machine id or a tag nobody can be asked. */
export type WindowAnswer =
  | { askable: false }
  | { askable: true; read: WindowRead | null };

/** The archive. It reads `stillHolds` once more, right before it ends anything. */
type Archive = (stillHolds: () => boolean) => Promise<unknown> | undefined;

export interface DisconnectCleanupDeps {
  getSession: (
    sessionId: string
  ) => (GuardedSession & { activeAt: number }) | undefined;
  hasConnectedCli: (sessionId: string) => boolean;
  readSessionWindow: (sessionId: string) => Promise<WindowAnswer>;
  errorLogger?: ErrorLogger | null;
}

interface Chain {
  sessionId: string;
  archive: Archive;
  /** The last sign of life when the 30 s were over; a newer one ends the chain. */
  activeAt: number | null;
  asked: number;
  told?: string;
  timer?: ReturnType<typeof setTimeout>;
}

type Level = "info" | "warn";
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class DisconnectCleanup {
  /** One chain of questions per session, the newest. */
  private readonly chains = new Map<string, Chain>();
  private readonly gathered: Record<Level, Array<[string, string]>> = {
    ...{ info: [], warn: [] },
  };
  private gatherTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly deps: DisconnectCleanupDeps) {}

  /** The 30 s are over and no socket of the session is there. */
  graceExpired(sessionId: string, archive: Archive): void {
    if (this.stopped) return; // a 30 s timer can still fire in the shutdown
    this.end(this.chains.get(sessionId));
    const chain: Chain = { sessionId, archive, activeAt: null, asked: 0 };
    this.chains.set(sessionId, chain);
    void this.ask(chain);
  }

  /** The hub shuts down: nothing is asked or archived any more. */
  stop(): void {
    this.stopped = true;
    for (const chain of [...this.chains.values()]) this.end(chain);
    this.writeLines();
  }

  /**
   * One question and what follows. It begins in a timer, and an unhandled
   * rejection ends the hub (#6264), so nothing here may throw: whatever fails
   * counts as "no answer".
   */
  private async ask(chain: Chain): Promise<void> {
    const { sessionId } = chain;
    chain.asked += 1;
    if (chain.asked < MAX_ASKS) {
      chain.timer = setTimeout(() => void this.ask(chain), ASK_AGAIN_MS);
    }
    let answer: WindowAnswer = { askable: true, read: null };
    let failure: string | undefined;
    try {
      if (chain.asked === 1) {
        chain.activeAt = this.deps.getSession(sessionId)?.activeAt ?? null;
      }
      if (!this.stillLost(chain)) return this.end(chain);
      answer = await this.deps.readSessionWindow(sessionId);
      if (!this.stillLost(chain)) return this.end(chain);
    } catch (error) {
      answer = { askable: true, read: null };
      failure = `the question failed: ${messageOf(error)}`;
    }
    if (this.chains.get(sessionId) !== chain) return;

    const read = answer.askable ? answer.read : null;
    if (read?.state === "ended") {
      clearTimeout(chain.timer);
      try {
        await chain.archive(() => this.stillLost(chain));
      } catch (error) {
        const why = `it has ended, but its archive failed: ${messageOf(error)}`;
        this.say("warn", sessionId, why);
      }
      return this.end(chain);
    }
    const reason = answer.askable
      ? (failure ?? reasonOf(read))
      : "its record names no machine or no tag, so nobody can be asked";
    // Asking again does not change it, and it proves nothing (R2a).
    if (!answer.askable || read?.state === "no-window") {
      this.say("info", sessionId, `${reason}; nothing was ended`);
      return this.end(chain);
    }
    if (chain.asked >= MAX_ASKS) {
      this.say(
        "warn",
        sessionId,
        read?.state === "running"
          ? "it runs and has no connection; nothing was ended on this road. The 5-minute watchdog decides next. End its process on that machine, or delete the session, if it is not wanted"
          : `not proven ended after ${MAX_ASKS} questions (${reason}); nothing was ended on this road. The 5-minute watchdog decides next`
      );
      return this.end(chain);
    }
    if (chain.told !== reason) {
      chain.told = reason;
      this.say("info", sessionId, `${reason}; nothing was ended, asking again`);
    }
  }

  /**
   * Whether this chain may still ask and end: it is the newest, and the session is
   * there, gave no sign of life and is no protected seat (#7405). `active` says
   * nothing here: a tmux session can still read active after 30 s.
   */
  private stillLost(chain: Chain): boolean {
    const { sessionId } = chain;
    if (this.chains.get(sessionId) !== chain) return false;
    const session = this.deps.getSession(sessionId);
    if (!session || this.deps.hasConnectedCli(sessionId)) return false;
    if (session.activeAt > (chain.activeAt ?? 0)) return false;
    if (!seatIsGuarded(session)) return true;
    const { errorLogger } = this.deps;
    logProtectedSeat(errorLogger, session, "disconnect-grace", "warn");
    return false;
  }

  private end(chain: Chain | undefined): void {
    if (!chain) return;
    clearTimeout(chain.timer);
    if (this.chains.get(chain.sessionId) === chain) {
      this.chains.delete(chain.sessionId);
    }
  }

  private say(level: Level, sessionId: string, text: string): void {
    this.gathered[level].push([sessionId, text]);
    this.gatherTimer ??= setTimeout(() => this.writeLines(), GATHER_MS);
  }

  /** One line for each level, whatever came together in `GATHER_MS`. */
  private writeLines(): void {
    clearTimeout(this.gatherTimer);
    this.gatherTimer = undefined;
    for (const level of ["info", "warn"] as const) {
      const said = this.gathered[level].splice(0);
      if (said.length === 0) continue;
      const line = (part: typeof said): string =>
        part.map(([id, text]) => `${id} (${text})`).join("; ");
      const rest = Math.max(0, said.length - LINE_NAMES);
      const message = `Lost connection of ${said.length} session(s): ${line(said.slice(0, LINE_NAMES))}${rest > 0 ? `; and ${rest} more` : ""}`;
      this.deps.errorLogger?.[level](message, {
        category: CATEGORY,
        sessionId: said.length === 1 ? said[0]![0] : null,
        ...(said.length > 1 ? { context: { sessions: said } } : {}),
      });
    }
  }
}

function reasonOf(read: WindowRead | null): string {
  if (!read) return "no answer from its machine";
  const { state, why, windowName } = read;
  const where = windowName ? ` "${windowName}"` : "";
  return `${STATES[state]}${where}${why ? `: ${why}` : ""}`;
}
