// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Heartbeat Integration — Pure Helper Functions
 *
 * Extracted from HeartbeatService for shared use between the legacy
 * heartbeat system (during transition) and the new TaskExecutor
 * heartbeat execution path.
 *
 * All functions are pure or async-pure (no shared mutable state).
 */

import { standingOrdersPath } from "@hapi/protocol/standingOrders";
import type { SystemEvent } from "../../../heartbeat/types";
import { isStopHookFeedbackRecord } from "../../../sync/needsReviewContent";
import { isOperatorUserMessage } from "../../../sync/sentFrom";
import type { CreateScheduledTask, ScheduledTask } from "./types";
import {
  loadHeartbeatConfig,
  hasHeartbeatConfig,
} from "../../../config/heartbeatConfig";
import { readHeartbeatFile } from "../../../config/heartbeatFile";
import {
  getSettingsFile,
  readSettings,
  writeSettings,
} from "../../../config/settings";

// ---------- Prompt Construction ----------

/**
 * What a job taken over from the old settings holds as its prompt, because the
 * old settings had none and the store wants one. Nobody wrote it, so a heartbeat
 * run does not send it. Stored jobs hold these very words: do not change them.
 */
export const TAKEN_OVER_PROMPT = "(heartbeat — prompt built dynamically)";

/**
 * Build the text a heartbeat session is sent at every run (#7511): the queued
 * system events (timestamped), what the job's owner wrote (the prompt, then the
 * standing orders), and the two closing sentences. Orders stored as a path are
 * sent as a sentence that names the file; the session reads it itself, because
 * it may run on another machine.
 */
export function buildHeartbeatPrompt(
  systemEvents: SystemEvent[],
  job: Pick<ScheduledTask, "prompt" | "standingOrders">
): string {
  const events = systemEvents.map(event => {
    const ts = new Date(event.timestamp).toISOString();
    return `System: [${ts}] ${event.description} (from ${event.source})`;
  });

  const sections: string[] = [];
  const prompt = job.prompt.trim();
  if (prompt && prompt !== TAKEN_OVER_PROMPT) {
    sections.push(prompt);
  }
  const orders = job.standingOrders?.trim();
  if (orders) {
    const path = standingOrdersPath(orders);
    sections.push(path ? `Read your standing orders file at ${path}.` : orders);
  }
  sections.push(
    "Follow the instructions strictly. Do not repeat old tasks from prior heartbeats.\n" +
      "Reply HEARTBEAT_OK only if every check could be made, nothing at all failed and nothing needs attention; " +
      "otherwise say what is wrong, or which check could not be made, without that word."
  );

  // Without events the text begins with a line break, and must: the tmux launcher
  // loses a message whose first character is "-", and orders are often a list.
  return [...events, "", sections.join("\n\n")].join("\n");
}

// ---------- Response Evaluation ----------

const QUIET_WORD = "HEARTBEAT_OK";
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** "**HEARTBEAT_OK**." is the word alone. No pattern for the end: it is slow. */
function withoutMarksAround(text: string): string {
  const start = text.search(LETTER_OR_DIGIT);
  if (start < 0) return "";
  let end = text.length;
  while (end > start && !LETTER_OR_DIGIT.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/**
 * Evaluate whether a heartbeat response should suppress push notifications.
 *
 * Only the session's own word makes an answer quiet (#7528): HEARTBEAT_OK at its
 * beginning or end, with at most ackMaxChars other characters. An answer without
 * the word is told whatever its length, because "The build is red." is short too.
 */
export function shouldSuppressResponse(
  response: string | null,
  ackMaxChars: number
): boolean {
  if (!response) return true;
  const said = withoutMarksAround(response.replaceAll("\\_", "_"));
  if (!said.startsWith(QUIET_WORD) && !said.endsWith(QUIET_WORD)) return false;
  return said.replaceAll(QUIET_WORD, "").trim().length <= ackMaxChars;
}

// ---------- Message Parsing ----------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type AssistantRow = {
  texts: string[];
  stopReason: unknown;
  toolUse: boolean;
  /** Its last block is work, a tool's call or a thought, and not words. */
  endsInWork: boolean;
  /** A tool's call stands in it, behind its words if it has any. */
  toolBehind: boolean;
  error: boolean;
};

/**
 * A stored message as the session's own words, or null for any other row: what a
 * person or the job wrote, an event, a tool's result, a subagent's row.
 * The nested shape mirrors web/src/chat/normalizeAgent.ts.
 */
function assistantRow(content: unknown): AssistantRow | null {
  const inner = isObj(content) ? content.content : null;
  if (!isObj(inner) || inner.type !== "output" || !isObj(inner.data))
    return null;
  const data = inner.data;
  if (data.type !== "assistant" || data.isSidechain === true) return null;
  const message = isObj(data.message) ? data.message : {};
  const blocks =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content)
        ? message.content.filter(isObj)
        : [];
  const texts: string[] = [];
  let endsInWork = false;
  let toolBehind = false;
  for (const b of blocks) {
    if (b.type === "tool_use") toolBehind = true;
    if (b.type !== "text") endsInWork = true;
    else if (typeof b.text === "string" && b.text.trim()) {
      texts.push(b.text);
      endsInWork = toolBehind = false;
    }
  }
  return {
    texts,
    endsInWork,
    toolBehind,
    stopReason: message.stop_reason,
    toolUse: blocks.some(b => b.type === "tool_use"),
    // pty and tmux say isApiErrorMessage, the SDK launcher sdkApiErrorMessage.
    error: data.isApiErrorMessage === true || data.sdkApiErrorMessage === true,
  };
}

/** The result of one of the session's own tool calls. */
function isToolResult(content: unknown): boolean {
  const inner = isObj(content) ? content.content : null;
  if (!isObj(inner) || inner.type !== "output" || !isObj(inner.data))
    return false;
  const { type, isSidechain, message } = inner.data;
  return (
    type === "user" &&
    isSidechain !== true &&
    isObj(message) &&
    Array.isArray(message.content) &&
    message.content.some(b => isObj(b) && b.type === "tool_result")
  );
}

function extractStoredEventType(content: unknown): unknown {
  const inner = isObj(content) ? content.content : null;
  return isObj(inner) && inner.type === "event" && isObj(inner.data)
    ? inner.data.type
    : null;
}

type TurnResult = {
  /** The turn did not come to its own end. */
  cut: boolean;
  /** API time of the Claude process so far, all its turns together. */
  apiMs: unknown;
  conversation: unknown;
};

/**
 * The row that the SDK launcher stores behind the last words of a turn, in the
 * same queue as they. Nothing else marks the end there, because Claude Code sends
 * the words before it knows their stop_reason. Null for any other row.
 */
export function turnResult(content: unknown): TurnResult | null {
  const inner = isObj(content) ? content.content : null;
  if (!isObj(inner) || inner.type !== "output" || !isObj(inner.data))
    return null;
  const data = inner.data;
  if (data.type !== "system" || data.subtype !== "result") return null;
  return {
    cut: (data.result_subtype ?? "success") !== "success",
    apiMs: data.duration_api_ms,
    conversation: data.sessionId,
  };
}

/**
 * A result that answers nothing: the launcher sends the message again. The API
 * time has not grown since the result before it; a new process begins at 0.
 */
function isEmptyResult(result: TurnResult, before: TurnResult | null): boolean {
  if (result.apiMs === 0) return true;
  return (
    typeof result.apiMs === "number" &&
    result.apiMs === before?.apiMs &&
    result.conversation === before.conversation
  );
}

/** The session's own background work is done, and wakes it. */
function isOwnWorkDone(content: unknown): boolean {
  if (!isObj(content) || content.role !== "user") return false;
  if (isObj(content.meta) && content.meta.isTaskNotification === true)
    return true;
  const text = isObj(content.content) ? content.content.text : null;
  return typeof text === "string" && text.startsWith("<task-notification>");
}

/**
 * A message that opens a turn of its own: a person's, another session's, a pin's.
 * Not auto-recovery's "continue" and not the end of the session's own background
 * work, which belong to the run.
 */
function opensAnotherTurn(content: unknown): boolean {
  if (!isObj(content) || content.role !== "user") return false;
  return !isAutoRecovery(content) && !isOwnWorkDone(content);
}

/**
 * What a person wrote in the web app or in Telegram. Not what is typed in a
 * terminal: Claude Code's compaction summary carries the same mark.
 */
function isPersonsMessage(content: unknown): boolean {
  if (!isOperatorUserMessage(content)) return false;
  const meta = isObj(content) && isObj(content.meta) ? content.meta : {};
  return meta.sentFrom !== "cli";
}

/** The "continue" that Hapimatic sends after an error or its own interrupt. */
function isAutoRecovery(content: unknown): boolean {
  if (!isObj(content) || content.role !== "user") return false;
  return isObj(content.meta) && content.meta.sentFrom === "auto-recovery";
}

/** Claude Code's own line for a turn that a person stopped (tmux, pty). */
function isInterruptRow(content: unknown): boolean {
  const inner = isObj(content) ? content.content : null;
  if (!isObj(inner)) return false;
  const data = isObj(inner.data) ? inner.data : {};
  if (data.isSidechain === true) return false;
  if (inner.type === "event")
    return (
      data.type === "message" &&
      typeof data.message === "string" &&
      (data.message === "Aborted by user" ||
        data.message.startsWith("Interrupted by Hapimatic:"))
    );
  const said = isObj(data.message) ? data.message.content : inner.text;
  const texts = Array.isArray(said)
    ? said.map(b => (isObj(b) ? b.text : null))
    : [said];
  return texts.some(
    t => typeof t === "string" && t.startsWith("[Request interrupted by user")
  );
}

/** What one turn, or the answer to one Stop hook, ended with. */
export type AnswerPart = {
  text: string;
  /** It stands in front of that turn's last tool call: no report by itself. */
  remark: boolean;
};

/** One run's answer: what the session said behind the job's own message (#7528). */
export type HeartbeatAnswer = {
  /** What it said, in its order. Empty without a report; never remarks alone. */
  parts: AnswerPart[];
  /** An error behind a report that stands: in a hook's answer, or in own work. */
  replyError: string | null;
  /** The last turn was stopped, or broke off by itself. */
  stopped: boolean;
  /** A Stop hook's question has no whole answer yet; `parts` is what was before. */
  asked: boolean;
  /** All its words in this run, one text a line. */
  text: string;
  /** The error text the turn ended with (sign-in, usage limit, API), or null. */
  error: string | null;
  /** The stored rows show that the turn is over (a result, "ready", an ending row, an error). */
  over: boolean;
  /** No row of work stands behind its last words (rule 1 of the reader). */
  complete: boolean;
  /** Nothing more can belong to this run: somebody else has the session now. */
  closed: boolean;
  /** The last row that was read; null when none stood behind the job's message. */
  lastId: string | null;
};

const PAGE = 200; // the store gives no more at a time

type ReadAfter = (
  afterSeq: number,
  limit: number
) => Array<{ id?: string; seq?: number | null; content: unknown }>;

/**
 * The last result in front of the job's message. It is looked for among the 100
 * rows before it; the page is longer, because late rows move the numbers (#952).
 */
function resultBefore(
  readAfter: ReadAfter,
  sent: { id: string; seq: number }
): TurnResult | null {
  let last: TurnResult | null = null;
  for (const row of readAfter(Math.max(0, sent.seq - PAGE / 2), PAGE)) {
    if (row.id === sent.id) return last;
    last = turnResult(row.content) ?? last;
  }
  return null;
}

/**
 * Read a run's answer from behind the job's own message to the end.
 *
 * THE ANSWER OF A RUN IS COMPLETE WHEN NO ROW OF WORK (a tool's call, its result,
 * a thinking row) STANDS BEHIND ITS LAST WORDS. So:
 * 1. "ready" with work behind the last words, or without words: the report is on
 *    its way, because the SDK launcher can send "ready" in front of it.
 * 2. "ready" with no work behind them: only a second text can follow, at once.
 * 3. A person's message ends the run only when the run's own turn is over: by the
 *    SDK's result row, words in an ending row, "ready", an error or a stop. If it
 *    comes while the run still works, it waits behind the run, and the next ending
 *    words are the run's. Everything behind that end is never the run's answer.
 * 4. Once the run was told as "No answer" (`noAnswerAt`: its last row then), a
 *    person's message ends it, whatever stands in front of it: on tmux and pty no
 *    row shows the end of a turn whose last row is a tool's result.
 * 5. A Stop hook cuts the run into parts: the job's own turn, then the answer to
 *    each hook. Only words of a turn that ended well are a report. A stop or an
 *    error makes no report of an earlier remark and takes no report away.
 * 6. A REMARK IS WHAT THE JOB SAYS BEFORE ITS LAST TOOL CALL OF THAT TURN. Words
 *    behind the last tool call of a turn that ended well are a report, also when
 *    they sound like a remark, and the quiet word behind a hook never silences them.
 * 7. "THE ANSWER TO THE HOOK WAS NOT SEEN" STANDS AT THE RUN. It goes out as a push
 *    only when the job's own words before the hook were a report; behind a quiet
 *    answer it stands at the run alone.
 * The table of how a run can end, in heartbeatAnswer.test.ts, has a row for each cell.
 *
 * The job's message is looked for by its id, because a row that arrives late is
 * stored in its place and moves the numbers behind it (#952).
 */
export function readHeartbeatAnswer(
  readAfter: ReadAfter,
  sent: { id: string; seq: number },
  noAnswerAt?: string | null
): HeartbeatAnswer {
  let before: AnswerPart[] = []; // what the turns in front of this one ended with
  let now = null as AnswerPart | null; // the last words of this one
  let hooked = false; // a Stop hook asked for it
  // Own background work woke the session: if it ends with last words, they take the
  // place of the report in front of them, and only this is left standing.
  let left: AnswerPart[] | null = null;
  let stopped = false;
  let replyError: string | null = null;
  let texts: string[] = [];
  let error: string | null = null;
  let over = false;
  let others = false; // somebody else wrote before this run's turn was over
  let handedOver = false; // cut short with their message waiting: they are next
  let worded = false; // the last words stand in a row that ends the turn
  let wordless = false; // the turn's end held no words; they may stand in the next
  let complete = false;
  let closed = false;
  let waiting = false; // closed, and nobody has answered the other's message yet
  let lastId: string | null = null;
  let told = noAnswerAt === null; // this row came after "No answer" was told
  let resultSoFar = resultBefore(readAfter, sent);
  let after = sent.seq;
  const front = (): AnswerPart[] =>
    left && now && !now.remark ? left : before;
  const parts = (): AnswerPart[] => {
    const all = over && now ? [...front(), now] : before;
    const end = all.at(-1);
    // Nothing was said behind this remark, so it is what the session has to say.
    if (over && !stopped && !error && !replyError && end?.remark)
      return [...all.slice(0, -1), { text: end.text, remark: false }];
    return all.some(p => !p.remark) ? all : [];
  };
  const speak = (row: AssistantRow): void => {
    const text = row.texts.at(-1);
    if (text !== undefined) now = { text, remark: row.toolBehind };
    else if (now && row.toolBehind) now = { ...now, remark: true };
  };
  const breakOff = (): void => {
    now = null; // half a sentence is no report
    if (before.every(p => p.remark)) before = [];
    complete = before.length > 0;
    stopped = true;
  };
  for (;;) {
    const page = readAfter(after, PAGE);
    for (const row of page) {
      if (lastId !== null && lastId === noAnswerAt) told = true;
      lastId = row.id ?? null;
      if (row.id === sent.id) {
        before = [];
        now = left = error = replyError = null;
        texts = [];
        hooked = stopped = waiting = false;
        over = others = handedOver = closed = false;
        worded = wordless = complete = false;
        continue;
      }
      const asks = isStopHookFeedbackRecord(row.content);
      const said = assistantRow(row.content);
      if (closed) {
        // The question of a turn that has just ended is stored behind a message
        // that waits. A thought may stand between them; words or a tool's call are
        // the next turn's, and so is a question behind them.
        if (said && (said.toolUse || said.texts.length > 0)) waiting = false;
        if (!asks || !waiting) continue;
        closed = waiting = false;
        others = true;
      }
      if (isInterruptRow(row.content)) {
        if (!over) {
          breakOff();
          error = null;
        }
        over = true;
        wordless = false;
        handedOver = others;
        continue;
      }
      if (isAutoRecovery(row.content)) {
        over = handedOver = worded = complete = false; // the run goes on
        continue;
      }
      if (asks) {
        if (now) before = [...front(), now];
        now = left = null;
        hooked = true;
        over = worded = wordless = complete = false;
        continue;
      }
      if (isOwnWorkDone(row.content)) {
        if (over) {
          [left, before] = [front(), parts()];
          now = null;
          hooked = false;
        }
        continue;
      }
      if (isToolResult(row.content)) {
        complete = false;
        continue;
      }
      if (opensAnotherTurn(row.content)) {
        if ((over && !wordless) || (told && isPersonsMessage(row.content))) {
          closed = true;
          waiting = !told;
        } else others = true; // the row that ends the job's turn may be stored behind it
        continue;
      }
      const result = turnResult(row.content);
      if (result) {
        const empty = isEmptyResult(result, resultSoFar);
        resultSoFar = result;
        if (empty) continue;
      }
      if (result || extractStoredEventType(row.content) === "ready") {
        if (result?.cut && !over) breakOff();
        if (result) complete = before.length > 0 || now !== null;
        over = true;
        wordless = false;
      } else if (said?.error) {
        if (over && now) before = [...front(), now]; // a new turn, unannounced
        now = null; // as at a stop
        over = true;
        wordless = false;
        const what = said.texts.join("\n") || "an API error";
        if (before.some(p => !p.remark)) replyError = what;
        else {
          before = [];
          error = what;
        }
        told = false; // the run says the error from here on, not "No answer"
        handedOver = others;
      } else if (said) {
        if (handedOver) {
          closed = true; // these words are for somebody else
          continue;
        }
        over = endsTurn(row.content) === true;
        if (said.texts.length > 0 || !over) worded = over;
        wordless = over && !worded;
        complete = !said.endsInWork && (said.texts.length > 0 || complete);
        error = replyError = null;
        stopped = false;
        speak(said);
        texts.push(...said.texts);
      }
      // An error is no end here: auto-recovery may go on with the run.
      if (over && others && !error && !replyError && !wordless)
        closed = waiting = true;
    }
    const end = page.at(-1)?.seq ?? after;
    if (page.length < PAGE || end <= after) break;
    after = end;
  }
  const text = texts.join("\n");
  return {
    parts: parts(),
    replyError,
    stopped,
    asked: hooked && !over,
    text,
    error,
    over,
    complete,
    closed,
    lastId,
  };
}

/** The session's own words in these rows, one line each. */
export function extractResponseText(
  messages: Array<{ content: unknown }>
): string {
  return messages.flatMap(m => assistantRow(m.content)?.texts ?? []).join("\n");
}

/**
 * Whether a row ends the session's turn by itself: true, false, or null for a row
 * that says nothing about it. The tmux and pty launchers never send "ready"; there
 * the turn ends with this row, by the rule of cli/src/claude/utils/turnEndDetector.ts.
 */
export function endsTurn(content: unknown): boolean | null {
  if (isInterruptRow(content)) return true;
  const row = assistantRow(content);
  if (!row) return null;
  // No Stop hook follows it on tmux and pty, and before #4684 no idle either.
  if (row.error) return true;
  return (
    !row.toolUse &&
    (row.stopReason === "end_turn" || row.stopReason === "stop_sequence")
  );
}

export function isErrorRow(content: unknown): boolean {
  return assistantRow(content)?.error === true;
}

// ---------- Active Hours Check ----------

/**
 * Check if the current time is within the operating schedule's active hours.
 *
 * The operating schedule stores clockIn/clockOut as hour integers (0-23).
 * Supports overnight ranges (e.g., 22-8 spans midnight).
 *
 * Extracted from HeartbeatService.isWithinActiveHours()
 */
export function isWithinActiveHours(
  operatingSchedule: {
    clockIn: number;
    clockOut: number;
    timezone: string;
  } | null
): boolean {
  if (!operatingSchedule) return true; // No schedule = always active

  const { clockIn, clockOut, timezone } = operatingSchedule;

  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: false,
    timeZone: timezone,
  });
  const currentHour = parseInt(formatter.format(now), 10);

  if (clockIn < clockOut) {
    // Normal range: e.g., 8-22
    return currentHour >= clockIn && currentHour < clockOut;
  } else {
    // Overnight range: e.g., 22-8
    return currentHour >= clockIn || currentHour < clockOut;
  }
}

// ---------- Migration ----------

/**
 * Migrate heartbeat config from settings.json to a CreateScheduledTask input.
 *
 * Reads the legacy `heartbeat` key from settings.json. If present:
 * 1. Maps all fields to the scheduler's CreateScheduledTask format
 * 2. Reads standing orders file content (stored in DB, not as a path)
 * 3. Renames the `heartbeat` key to `heartbeat_migrated` in settings.json
 *
 * Returns null if:
 * - No heartbeat config found
 * - Config already migrated (key is `heartbeat_migrated`)
 * - Config exists but is disabled
 *
 * Throws, and changes nothing, when the stored instructions file is refused.
 */
export async function migrateHeartbeatConfig(
  dataDir: string,
  _namespace: string
): Promise<CreateScheduledTask | null> {
  // Check if legacy heartbeat config exists
  const hasConfig = await hasHeartbeatConfig(dataDir);
  if (!hasConfig) return null;

  const config = await loadHeartbeatConfig(dataDir);

  // Don't migrate disabled configs — they haven't been set up
  if (!config.enabled) return null;

  // Read standing orders file content for DB storage. A stored path outside the
  // heartbeat's place throws here (#7000), before the settings change: the old
  // service keeps the heartbeat and says why it does not run. Taking it over
  // without its orders would lose them.
  const standingOrders = await readHeartbeatFile(dataDir, config);

  // Build operating schedule JSON from active hours
  // Convert numeric hours (0-23) to "HH:MM" strings for temporal filter compatibility
  const operatingSchedule = JSON.stringify({
    clockIn: `${String(config.activeHours.start).padStart(2, "0")}:00`,
    clockOut: `${String(config.activeHours.end).padStart(2, "0")}:00`,
    timezone: config.activeHours.timezone,
    activeDays: [0, 1, 2, 3, 4, 5, 6], // All days (heartbeat ran every day)
    everyNWeeks: 1,
  });

  // Build rotation config JSON
  const rotationConfig = JSON.stringify({
    mode: "count",
    count: config.rotateAfterBeats,
  });

  const task: CreateScheduledTask = {
    name: config.sessionName ?? "HEARTBEAT",
    emoji: config.sessionEmoji ?? "💓",
    prompt: TAKEN_OVER_PROMPT,
    projectDirectory: config.sessionDirectory,
    scheduleType: "every",
    intervalMs: config.every,
    timezone: config.activeHours.timezone,
    notifyOn: "none", // Heartbeat handles its own notifications
    overlapPolicy: "skip",
    heartbeatMode: true,
    standingOrders: standingOrders ?? undefined,
    ackMaxChars: config.ackMaxChars,
    operatingSchedule,
    rotationConfig,
    runOnceAtCreation: false,
  };

  // Rename heartbeat → heartbeat_migrated in settings.json
  const settingsFile = getSettingsFile(dataDir);
  const settings = await readSettings(settingsFile);
  if (settings) {
    const raw = settings as Record<string, unknown>;
    raw.heartbeat_migrated = raw.heartbeat;
    delete raw.heartbeat;
    await writeSettings(settingsFile, raw);
  }

  return task;
}
