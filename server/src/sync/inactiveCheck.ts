// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7629: the questions of the five-minute check (#849), and what it says.
 *
 * THE RULE: no doubt may end a session. Before the check closes a session that
 * read as inactive for five minutes, it asks the session's own machine what runs
 * of it. Only "ended" closes it. Everything else, and no answer at all, ends
 * nothing: it is said once for each reason, and asked again every five minutes.
 *
 * What the check does with an answer stands in `SyncEngine` (`onForceKill`). This
 * file asks, one question at a time for each machine, and remembers per session
 * what was said and how often in a row it was found ended. Nothing is stored: a
 * restart of the hub begins anew.
 */
import type { ErrorLogger } from "../logging/errorLogger";
import type { WindowAnswer, WindowRead } from "./disconnectCleanup";

/** The logger drops what is above 10 lines a minute, so lines are gathered. */
const GATHER_MS = 30_000;
/** How many sessions one line names. A line is cut at 2,000 characters, so the
 *  context names them all. */
const LINE_NAMES = 10;
/** A doubt that lasts is said again after this time. */
const SAY_AGAIN_MS = 24 * 60 * 60_000;
/** So many "ended" in a row, and the session is not asked again. Two, because
 *  the clean-up behind the first one is best effort. */
const ENDED_IS_ENOUGH = 2;

const NO_ANSWER: WindowAnswer = { askable: true, read: null };

type Level = "info" | "warn";

export interface InactiveCheckDeps {
  getSession: (
    sessionId: string
  ) =>
    | { activeAt: number; metadata?: { machineId?: string } | null }
    | undefined;
  getSessionTag: (sessionId: string) => string | null | undefined;
  readSessionWindow: (sessionId: string) => Promise<WindowAnswer>;
  getErrorLogger: () => Pick<ErrorLogger, Level> | null | undefined;
}

/** What is remembered of a session while it stays inactive. */
interface Memory {
  /** Its last sign of life; a newer one begins a new memory. */
  activeAt: number;
  /** Null: it has none, or it could not be read. */
  tag: string | null;
  endedInARow: number;
  /** Reason to the time it was said. */
  said: Map<string, number>;
}

/** A question that waits for its turn, or is being asked. */
interface Question {
  sessionId: string;
  overtaken: boolean;
  resolve: (answer: WindowAnswer) => void;
}

export class InactiveCheck {
  private readonly memories = new Map<string, Memory>();
  private readonly questions = new Map<string, Question>();
  /** Machine to the questions that wait for it. */
  private readonly lines = new Map<string, Question[]>();
  private readonly gathered: Record<Level, Array<[string, string]>> = {
    ...{ info: [], warn: [] },
  };
  private gatherTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly deps: InactiveCheckDeps) {}

  /**
   * Asks the session's machine. Null: there is nothing to decide, because it is
   * being asked already, it was proven ended twice in a row, or a start of it was
   * ordered meanwhile. It never throws: whatever fails is "no answer".
   */
  async ask(sessionId: string): Promise<WindowAnswer | null> {
    if (this.stopped || this.questions.has(sessionId)) return null;
    if (this.memoryOf(sessionId).endedInARow >= ENDED_IS_ENOUGH) return null;
    const { answer, question } = this.inTurn(sessionId);
    const given = await answer;
    this.questions.delete(sessionId);
    if (this.stopped || question.overtaken) return null;
    const memory = this.memoryOf(sessionId);
    const ended = given.askable && given.read?.state === "ended";
    memory.endedInARow = ended ? memory.endedInARow + 1 : 0;
    return given;
  }

  /** Nothing was ended on this answer: says so, once for each reason. */
  hold(sessionId: string, answer: WindowAnswer): void {
    const reason = reasonOf(answer);
    const { said } = this.memoryOf(sessionId);
    // A number in a reason (a process, a window) makes it no other reason.
    const key = reason.replace(/\d+/g, "#");
    const last = said.get(key);
    if (last !== undefined && Date.now() - last < SAY_AGAIN_MS) return;
    said.set(key, Date.now());
    this.gathered[answer.askable ? "warn" : "info"].push([sessionId, reason]);
    this.gatherTimer ??= setTimeout(() => this.writeLines(), GATHER_MS);
  }

  /** A start of the session with this tag goes out: what was found is over. */
  startOrdered(tag: string): void {
    for (const [sessionId, memory] of [...this.memories]) {
      if (memory.tag !== tag) continue;
      this.memories.delete(sessionId);
      const question = this.questions.get(sessionId);
      if (question) question.overtaken = true;
    }
  }

  /** Whether what was found of the session still counts: no start of it was
   *  ordered since, and the hub does not shut down. */
  stillHolds(sessionId: string): boolean {
    return !this.stopped && this.memories.has(sessionId);
  }

  /** The hub shuts down: nothing is asked or ended any more. */
  stop(): void {
    this.stopped = true;
    this.writeLines();
  }

  /** One line for each level, whatever came together in `GATHER_MS`. */
  writeLines(): void {
    clearTimeout(this.gatherTimer);
    this.gatherTimer = undefined;
    for (const level of ["info", "warn"] as const) {
      const said = this.gathered[level].splice(0);
      if (said.length === 0) continue;
      const names = said
        .slice(0, LINE_NAMES)
        .map(([id, text]) => `${id} (${text})`)
        .join("; ");
      const rest = Math.max(0, said.length - LINE_NAMES);
      this.deps
        .getErrorLogger()
        ?.[
          level
        ](`Five-minute check: ${said.length} inactive session(s) not proven ended, so nothing was ended; asked again every five minutes: ${names}${rest > 0 ? `; and ${rest} more` : ""}`, {
          category: "inactive-check",
          sessionId: said.length === 1 ? said[0]![0] : null,
          ...(said.length > 1 ? { context: { sessions: said } } : {}),
        });
    }
  }

  /** The memory of a session, a new one after a sign of life. */
  private memoryOf(sessionId: string): Memory {
    const activeAt = this.deps.getSession(sessionId)?.activeAt ?? 0;
    const known = this.memories.get(sessionId);
    if (known && known.activeAt >= activeAt) return known;
    for (const id of this.memories.keys()) {
      if (!this.deps.getSession(id)) this.memories.delete(id);
    }
    let tag: string | null = null;
    try {
      tag = this.deps.getSessionTag(sessionId) ?? null;
    } catch {
      // The database is busy: then a start order is not noticed, only a heartbeat.
    }
    const memory: Memory = { activeAt, tag, endedInARow: 0, said: new Map() };
    this.memories.set(sessionId, memory);
    return memory;
  }

  /**
   * One question at a time for each machine. After a restart of the hub every
   * inactive session is due in the same second, and a machine that is silent for
   * one is silent for all: whoever waits for it then gets "no answer" at once.
   */
  private inTurn(sessionId: string): {
    answer: Promise<WindowAnswer>;
    question: Question;
  } {
    let resolve: Question["resolve"] = () => {};
    const answer = new Promise<WindowAnswer>(done => {
      resolve = done;
    });
    const question: Question = { sessionId, overtaken: false, resolve };
    this.questions.set(sessionId, question);
    const machine = this.deps.getSession(sessionId)?.metadata?.machineId ?? "";
    const line = this.lines.get(machine);
    if (line) {
      line.push(question);
    } else {
      const mine = [question];
      this.lines.set(machine, mine);
      void this.workOff(machine, mine);
    }
    return { answer, question };
  }

  private async workOff(machine: string, line: Question[]): Promise<void> {
    for (let next = line.shift(); next; next = line.shift()) {
      let answer = NO_ANSWER;
      try {
        answer = await this.deps.readSessionWindow(next.sessionId);
      } catch {
        // No answer. The reason is the same for whoever reads the line.
      }
      next.resolve(answer);
      if (!answer.askable || answer.read) continue;
      for (const waiting of line.splice(0)) waiting.resolve(answer);
    }
    this.lines.delete(machine);
  }
}

function reasonOf(answer: WindowAnswer): string {
  if (!answer.askable) {
    return "its record names no machine or no tag, so nobody can be asked";
  }
  if (!answer.read) return "no answer from its machine";
  const { state, by, why, windowName }: WindowRead = answer.read;
  if (state === "running" && by === "process") {
    return "it runs and has no connection";
  }
  const where = windowName ? ` "${windowName}"` : "";
  return `${state}${where}${why ? `: ${why}` : ""}`;
}
