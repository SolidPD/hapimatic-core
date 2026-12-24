// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { scanPinFences } from "./pinFence";
import { APPROVAL_TOKEN_PATTERN } from "./pins";

// The operator's pin answers as the agent receives them (issue #6450, epic #6446):
// one ordinary user message holding a summary line and a fenced
// `hapi_pin_answers` JSON block, schema `hapi_pin_answers/1`. The field names and
// order are the ones Matt's own Submit messages carried in the Nov 6 workshop
// (mockup v6 `payload()` / `submitMessage()`), so changing them is a version bump.
// Shared, because the server composes the message (the submission operation) and
// automatic picks (#6452) send the same one.
//
// ## Built to be read by any model
//
// Writing is strict and reading is loose: a v1 reader keeps working when a newer
// producer adds a field. Everything an agent wrote (option ids and labels) and
// everything the operator typed passes through `neutralizeApprovalTokens`, because
// the approval hook verifies a `USER-APPROVAL-` token found anywhere in a user
// message (`server/src/services/approvalTokens.ts`), and an agent knows its own
// pending token: carried in an option label, it would mint the agent's own
// approval on the operator's Submit. Pins never carry approvals (brief §C).
//
// ## Extending `hapi_pin_answers/1`
//
// A new optional field on an entry is the documented extension, not a version
// bump, because readers are loose: `automaticPick` (#6452), `savedTo` (#6453),
// `dismissed` with `title` (#6539), `pinId` (#6574, placed right after `kind`),
// `notSaved` (#6540, right after `savedTo`), `writeIn` (#6803, right after
// `answer`), and #6994's `afterClose` (right after `title`; the name #6889
// reserved) and `wordsNotSent` (right after `writeIn`) each arrived this way,
// and a later field is added the same way.
// Renaming, removing or re-ordering an existing field is a version bump.
//
// The summary line lists a write-in as `<key> → write-in`, a fixed token, so the
// operator's words never enter line 1. A choice of an option whose id is
// `write-in` prints the same item; the block tells the two apart (`writeIn`
// against `answer`).
//
// ## `wordsNotSent` and `afterClose` (#6994 PR-B)
//
// `wordsNotSent: {chars, from}` says the operator typed words on that pin that
// the entry does not carry (`from`: `own-answer`, `question`, or `elsewhere`
// for words typed on another device, address, or tab), counted, never
// the words; its item ends `(words not sent)`, and the counts say on how many
// pins. Its absence does not prove nothing was typed. `afterClose: "<status>"`
// says the pin was already closed as `<status>` when the words came: such an
// entry carries only `note`, never `answer` or `writeIn`, and counts as an
// other update.
//
// ## What `notSaved` says, and what its absence says (#6540)
//
// `notSaved` rides the one message that reports a partial Save, never a later one.
// 1. On an entry that carries only a Save (the identity fields and `savedTo`), no
//    `notSaved` means that Save skipped nothing; when the notice did not fit the
//    message, the same Save is reported again in the next message, with `notSaved`.
// 2. On an entry with an answer, a dismissal, a note, or questions, no `notSaved`
//    says nothing about a Save.
// 3. `pin_get` with the pin's key holds the record of the last Save
//    (`savedSkipped`, `savedSkippedFiles`) until the next Save replaces it.
// 4. `files: []` beside a count means the names were withheld for size, or none
//    could be recorded (every path over the cap or holding a control character, a
//    Save made before this change, a Save by an older binary, or a stored list that
//    did not read back).

export const PIN_ANSWERS_SCHEMA = "hapi_pin_answers/1";
export const PIN_ANSWERS_FENCE_LANGUAGE = "hapi_pin_answers";
/** Under the 50,000-character queued-message cap, so no later path refuses it for size. */
export const PIN_ANSWERS_MESSAGE_MAX_CHARS = 48_000;
/** Past this many pins the summary line names the rest as "and N more". */
export const PIN_ANSWERS_SUMMARY_MAX_ITEMS = 20;
const SUMMARY_TOKEN_MAX_CHARS = 40;

/**
 * The approval-token acceptor (`USER_APPROVAL_ACCEPT_REGEX`, server/src/services/
 * approvalTokens.ts), global for replacing. The server test pins the two together.
 */
const APPROVAL_TOKEN = new RegExp(APPROVAL_TOKEN_PATTERN.source, "g");
export const APPROVAL_TOKEN_REPLACEMENT = "[approval token removed]";

/** One review mark (K, #6457): a numbered point or box and the parts it covers. */
export type PinAnswerMark = {
  n: number;
  type: "point" | "box";
  parts: string[];
  at: { x: number; y: number; w?: number; h?: number };
  comment: string;
};

/**
 * An automatic pick (F, #6452). Its meaning depends on the message:
 * - in a message whose summary line starts `Pins automatic pick,`, the entry's
 *   `answer` was made automatically when the deadline at `at` passed;
 * - in a `Pins answers,` message (the operator's Submit), `{at, local}` says the
 *   operator moved the pick to `at`, and `{off: true}` that they turned it off.
 * Matt's own 7:13 PM message (mockup era) carried an answer and a move in one
 * entry; the server's Submit sends a move only on an entry without a resolving
 * answer, because the answer settles the pin and the move is then moot.
 */
export type PinAutomaticPick = { at: string; local: string } | { off: true };

/** One pin's entry. Only `pin`, `rev` and `kind` are always present. */
export type PinAnswersEntry = {
  pin: string;
  /** The revision the operator answered, which may be older than the pin's. */
  rev: number;
  kind: string;
  /**
   * #6574: the pin's server-owned ID, when it has one, so the agent can name the
   * pin to another session. An identity field like `pin`, `rev` and `kind`.
   */
  pinId?: string;
  /**
   * #6539: the operator dismissed this pin without answering it, and the pin is
   * closed. Such an entry carries no `answer`; it may carry a `note`.
   */
  dismissed?: true;
  /** The dismissed pin's title, so the agent need not look the key up. */
  title?: string;
  /**
   * #6994 (ER3, R15; the name #6889 reserved): the pin was already closed as
   * this status (`auto-answered`) when the operator's words came. Such an entry
   * carries only `note`, never `answer` or `writeIn`, and answers nothing.
   */
  afterClose?: string;
  answer?: { choice: string; label: string };
  /**
   * #6803: the operator's own answer, in their own words, instead of one of
   * the pin's options. It settles the pin like a choice. An entry carries
   * `answer` or `writeIn`, never both.
   */
  writeIn?: string;
  /**
   * #6994 (R5, PR-B): the operator typed words on this pin that this entry
   * does not carry; counted, never the words. See the header.
   */
  wordsNotSent?: { chars: number; from: string[] };
  note?: string;
  questions?: string[];
  automaticPick?: PinAutomaticPick;
  marks?: PinAnswerMark[];
  steps?: { done: number; total: number };
  savedTo?: string;
  /**
   * #6540 S-4: on the entry that reports a partial Save, how many of the pin's
   * files it did not copy (`count`, every one) and up to ten of them, each a path
   * relative to the session's folder and a reason. See the header for what its
   * absence means.
   */
  notSaved?: { count: number; files: { path: string; reason: string }[] };
};

export type PinAnswersBlock = {
  schema: typeof PIN_ANSWERS_SCHEMA;
  session: string;
  submittedAt: string;
  submittedLocal: string;
  pins: PinAnswersEntry[];
};

const PinAnswersEntrySchema = z
  .object({
    pin: z.string(),
    rev: z.number().int(),
    kind: z.string(),
    pinId: z.string().optional(),
    dismissed: z.literal(true).optional(),
    title: z.string().optional(),
    afterClose: z.string().optional(),
    answer: z
      .object({ choice: z.string(), label: z.string() })
      .loose()
      .optional(),
    writeIn: z.string().optional(),
    wordsNotSent: z
      .object({ chars: z.number(), from: z.array(z.string()) })
      .loose()
      .optional(),
    note: z.string().optional(),
    questions: z.array(z.string()).optional(),
    automaticPick: z
      .union([
        z.object({ at: z.string(), local: z.string() }).loose(),
        z.object({ off: z.literal(true) }).loose(),
      ])
      .optional(),
    marks: z
      .array(z.object({ n: z.number(), comment: z.string() }).loose())
      .optional(),
    steps: z
      .object({ done: z.number().int(), total: z.number().int() })
      .loose()
      .optional(),
    savedTo: z.string().optional(),
    notSaved: z
      .object({
        count: z.number().int(),
        files: z.array(
          z.object({ path: z.string(), reason: z.string() }).loose()
        ),
      })
      .loose()
      .optional(),
  })
  .loose();

/** Loose on purpose: see the header. */
export const PinAnswersBlockSchema = z
  .object({
    schema: z.literal(PIN_ANSWERS_SCHEMA),
    session: z.string(),
    submittedAt: z.string(),
    submittedLocal: z.string(),
    pins: z.array(PinAnswersEntrySchema),
  })
  .loose();

/** Replace every approval token in `text` with an inert marker. */
export function neutralizeApprovalTokens(text: string): string {
  return text.replace(APPROVAL_TOKEN, APPROVAL_TOKEN_REPLACEMENT);
}

/**
 * One option id as it may appear in the summary line: one line, no backticks,
 * no control characters, at most 40 characters. Option ids are unconstrained, so
 * one holding a newline and a fence would otherwise split the line or forge a
 * second block.
 */
export function summaryToken(text: string): string {
  const cleaned = neutralizeApprovalTokens(text)
    .replace(/[\p{Cc}`]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > SUMMARY_TOKEN_MAX_CHARS
    ? `${cleaned.slice(0, SUMMARY_TOKEN_MAX_CHARS - 1)}…`
    : cleaned;
}

const timeFormats = new Map<string, Intl.DateTimeFormat>();

function timeFormatFor(timeZone: string): Intl.DateTimeFormat {
  const cached = timeFormats.get(timeZone);
  if (cached) return cached;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  } catch {
    // An unknown zone must not fail a Submit: fall back to UTC, which every
    // runtime knows.
    return timeFormatFor("UTC");
  }
  timeFormats.set(timeZone, format);
  return format;
}

/**
 * "Fri Nov 6, 7:13 PM EST": built from the parts, never from `format()`, because
 * engines join them differently (iOS Safari wrote "Fri Nov 6 at 8:43 PM EST").
 */
export function formatPinAnswerTime(ms: number, timeZone: string): string {
  const parts: Record<string, string> = {};
  for (const part of timeFormatFor(timeZone).formatToParts(ms)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return `${parts.weekday} ${parts.month} ${parts.day}, ${parts.hour}:${parts.minute} ${parts.dayPeriod} ${parts.timeZoneName}`;
}

/** The entry as sent: keys in the contract's order, every text neutralized. */
/** #6994 (R5): the sources of `wordsNotSent` this version knows. */
const WORDS_NOT_SENT_SOURCES: ReadonlySet<string> = new Set([
  "own-answer",
  "question",
  // #6994 (PR-C, R16): typed on another device, address, or tab.
  "elsewhere",
]);

/** #6994 (R5): the qualifier an entry carrying `wordsNotSent` adds to its item. */
const WORDS_NOT_SENT_ITEM = "words not sent";

function cleanEntry(entry: PinAnswersEntry): PinAnswersEntry {
  const out: PinAnswersEntry = {
    // The key is refused at creation when it carries a token; this is the
    // second layer, for a record written before that rule or by a newer peer.
    pin: neutralizeApprovalTokens(entry.pin),
    rev: entry.rev,
    // #6458 Task 11l: a record from a newer peer is read loosely, so the kind is
    // cleaned like every other text.
    kind: neutralizeApprovalTokens(entry.kind),
    // #6574: the fourth identity field. The server mints it, but a record from a
    // newer peer is read loosely, so it is cleaned like the key.
    ...(entry.pinId !== undefined
      ? { pinId: neutralizeApprovalTokens(entry.pinId) }
      : {}),
  };
  if (entry.dismissed === true) out.dismissed = true;
  // #6539: the agent wrote the title, so it may carry a token like any label.
  if (entry.title !== undefined) {
    out.title = neutralizeApprovalTokens(entry.title);
  }
  // #6994 (ER3): a closed status the server wrote; cleaned like any text.
  if (entry.afterClose !== undefined) {
    out.afterClose = neutralizeApprovalTokens(entry.afterClose);
  }
  if (entry.answer) {
    out.answer = {
      choice: neutralizeApprovalTokens(entry.answer.choice),
      label: neutralizeApprovalTokens(entry.answer.label),
    };
  }
  // #6803: the operator typed it, so it is cleaned like a note. It is an
  // answer, never an approval.
  if (entry.writeIn !== undefined) {
    out.writeIn = neutralizeApprovalTokens(entry.writeIn);
  }
  // #6994 (R5, RM10): kept whenever the count is a positive whole number, even
  // when `from` filters to nothing, so a newer web's new source never drops the
  // notice; only the known sources are passed on.
  const wordsNotSent = entry.wordsNotSent;
  if (
    wordsNotSent &&
    Number.isSafeInteger(wordsNotSent.chars) &&
    wordsNotSent.chars > 0
  ) {
    out.wordsNotSent = {
      chars: wordsNotSent.chars,
      from: (Array.isArray(wordsNotSent.from) ? wordsNotSent.from : []).filter(
        (from): from is string =>
          typeof from === "string" && WORDS_NOT_SENT_SOURCES.has(from)
      ),
    };
  }
  if (entry.note !== undefined) out.note = neutralizeApprovalTokens(entry.note);
  if (entry.questions && entry.questions.length > 0) {
    out.questions = entry.questions.map(neutralizeApprovalTokens);
  }
  if (entry.automaticPick) {
    out.automaticPick =
      "off" in entry.automaticPick
        ? { off: true }
        : {
            at: neutralizeApprovalTokens(entry.automaticPick.at),
            local: neutralizeApprovalTokens(entry.automaticPick.local),
          };
  }
  if (entry.marks && entry.marks.length > 0) {
    out.marks = entry.marks.map(mark => ({
      ...mark,
      parts: mark.parts.map(neutralizeApprovalTokens),
      comment: neutralizeApprovalTokens(mark.comment),
    }));
  }
  if (entry.steps)
    out.steps = { done: entry.steps.done, total: entry.steps.total };
  // #6453: a derived savedTo is cut from an agent-written evidence path, which
  // may carry a token even though a key cannot.
  if (entry.savedTo !== undefined) {
    out.savedTo = neutralizeApprovalTokens(entry.savedTo);
  }
  // #6540 S-4: only a positive whole count is sent, because the summary line
  // prints it; the paths are agent-written file names, so each text is cleaned,
  // and only a string path and a string reason are kept from each file.
  const notSaved = entry.notSaved;
  if (notSaved && Number.isSafeInteger(notSaved.count) && notSaved.count > 0) {
    out.notSaved = {
      count: notSaved.count,
      files: (Array.isArray(notSaved.files) ? notSaved.files : [])
        .filter(
          file =>
            typeof file?.path === "string" && typeof file.reason === "string"
        )
        .map(file => ({
          path: neutralizeApprovalTokens(file.path),
          reason: neutralizeApprovalTokens(file.reason),
        })),
    };
  }
  // Only identity fields (pin, rev, kind and, when present, pinId) means nothing to send.
  if (Object.keys(out).length <= (out.pinId === undefined ? 3 : 4)) {
    throw new Error(
      `pin "${entry.pin}" has nothing to send; the caller drops such entries`
    );
  }
  return out;
}

/**
 * `<key> (dismissed by you: <title>)`; a pin with no title drops the colon.
 * #6994 (RM11): `; words not sent` closes the parentheses' text when it applies.
 */
function dismissedItem(entry: PinAnswersEntry, words: string): string {
  const title = entry.title === undefined ? "" : summaryToken(entry.title);
  return title === ""
    ? `${entry.pin} (dismissed by you${words})`
    : `${entry.pin} (dismissed by you: ${title}${words})`;
}

/**
 * One summary item (see `formatPinAnswersMessage`). #6994 (SR5): an
 * `afterClose` entry's item is chosen first, before a dismissal's, an answer's,
 * a write-in's and a save's; `(words not sent)` ends every form (RM11).
 */
function summaryItem(entry: PinAnswersEntry): string {
  const words = entry.wordsNotSent !== undefined;
  const inner = words ? `; ${WORDS_NOT_SENT_ITEM}` : "";
  const after = words ? ` (${WORDS_NOT_SENT_ITEM})` : "";
  if (entry.afterClose !== undefined) {
    return `${entry.pin} (${
      entry.afterClose === "auto-answered"
        ? "words sent after the automatic pick"
        : "words sent after it closed"
    }${inner})`;
  }
  if (entry.dismissed === true) return dismissedItem(entry, inner);
  if (entry.answer) {
    return `${entry.pin} → ${summaryToken(entry.answer.choice)}${after}`;
  }
  // #6803: before `savedTo`, which the server puts on every entry of a pin
  // with a saved folder; a fixed token, never the words.
  if (entry.writeIn !== undefined) return `${entry.pin} → write-in${after}`;
  if (entry.savedTo !== undefined) {
    return `${entry.pin} (saved to ${summaryToken(entry.savedTo)}${
      // #6540: the cleaned count, a positive safe integer, is all of
      // `notSaved` this line prints, so line 1 stays one line.
      entry.notSaved ? `, ${entry.notSaved.count} not saved` : ""
    }${inner})`;
  }
  return `${entry.pin}${after}`;
}

export type PinAnswersMessageInput = {
  /** The id the agent knows itself by: the session's tag, else its id. */
  session: string;
  /** Epoch ms of the submission. */
  now: number;
  /** The zone the caller resolved (on the server: the Time Log zone, else the browser's, else the host's). */
  timeZone: string;
  entries: readonly PinAnswersEntry[];
  /**
   * An automatic pick the server made when a deadline passed (#6452): the summary
   * line says so, so neither the operator reading the chat nor the agent takes it
   * for the operator's answer. The block is unchanged.
   */
  automatic?: boolean;
};

export type PinAnswersMessage =
  | { ok: true; text: string; block: PinAnswersBlock }
  | { ok: false; reason: "empty" }
  | { ok: false; reason: "too_large"; length: number };

/**
 * The exact message: `Pins answers, <time>: <counts> (<item>, …)`, where an
 * item is `<key> (dismissed by you: <title>)` for a dismissal (#6539),
 * `<key> → <choice>` for an answer, `<key> → write-in` for the operator's own
 * answer (#6803), `<key> (words sent after the automatic pick)` for words
 * that came after an automatic pick (#6994), `<key> (saved to <folder>)` for an
 * entry that carries only a save (#6453), `<key> (saved to <folder>, <N> not
 * saved)` when that save was partial (#6540), or the bare `<key>` otherwise
 * (`Pins automatic pick, …` for an automatic pick, #6452); an entry carrying
 * `wordsNotSent` ends its item `(words not sent)` (#6994),
 * a blank line, and the fenced block pretty-printed with two-space indent, which
 * can never close the fence early (every JSON line is indented or starts `{`/`}`).
 */
export function formatPinAnswersMessage(
  input: PinAnswersMessageInput
): PinAnswersMessage {
  if (input.entries.length === 0) return { ok: false, reason: "empty" };
  const pins = input.entries.map(cleanEntry);
  const local = formatPinAnswerTime(input.now, input.timeZone);
  // #6539: a dismissal is counted apart, and checked first. The server puts
  // `savedTo` on every entry of a pin with a saved folder, and a dismissed pin
  // must read "dismissed by you", never "saved to".
  const dismissed = pins.filter(entry => entry.dismissed === true).length;
  // #6803: a write-in answers its pin like a choice. #6994 (SR5): an
  // `afterClose` entry never counts as an answer, whatever else it carries.
  const answered = pins.filter(
    entry =>
      entry.dismissed !== true &&
      entry.afterClose === undefined &&
      (entry.answer !== undefined || entry.writeIn !== undefined)
  ).length;
  const other = pins.length - answered - dismissed;
  // #6994 (M4): the list shows at most 20 items, so the counts say how many
  // pins carry `wordsNotSent`.
  const unsent = pins.filter(entry => entry.wordsNotSent !== undefined).length;
  const counts =
    `${answered} answer${answered === 1 ? "" : "s"}` +
    (dismissed > 0
      ? `, ${dismissed} dismissal${dismissed === 1 ? "" : "s"}`
      : "") +
    (other > 0 ? `, ${other} other update${other === 1 ? "" : "s"}` : "") +
    (unsent > 0
      ? `, ${WORDS_NOT_SENT_ITEM} on ${unsent} pin${unsent === 1 ? "" : "s"}`
      : "");
  const items = pins.map(summaryItem);
  const shown = items.slice(0, PIN_ANSWERS_SUMMARY_MAX_ITEMS);
  const more = items.length - shown.length;
  const list = shown.join(", ") + (more > 0 ? `, and ${more} more` : "");
  const block: PinAnswersBlock = {
    schema: PIN_ANSWERS_SCHEMA,
    session: neutralizeApprovalTokens(input.session),
    submittedAt: new Date(input.now).toISOString(),
    submittedLocal: local,
    pins,
  };
  const heading = input.automatic ? "Pins automatic pick" : "Pins answers";
  const text =
    `${heading}, ${local}: ${counts} (${list})\n\n` +
    "```" +
    `${PIN_ANSWERS_FENCE_LANGUAGE}\n${JSON.stringify(block, null, 2)}\n` +
    "```";
  if (text.length > PIN_ANSWERS_MESSAGE_MAX_CHARS) {
    return { ok: false, reason: "too_large", length: text.length };
  }
  return { ok: true, text, block };
}

export type PinAnswersParse =
  | { ok: true; block: PinAnswersBlock }
  | {
      ok: false;
      reason: "no_block" | "unclosed" | "invalid_json" | "invalid_block";
    };

/**
 * Read the block back the way an agent would: the first closed
 * `hapi_pin_answers` fence (the `hapi_pin` scanner's nesting rules), parsed and
 * validated.
 */
export function parsePinAnswersMessage(text: string): PinAnswersParse {
  const scan = scanPinFences(text, {
    maxBlocks: 1,
    language: PIN_ANSWERS_FENCE_LANGUAGE,
  });
  const first = scan.blocks[0];
  if (!first) {
    return { ok: false, reason: scan.unclosed ? "unclosed" : "no_block" };
  }
  let json: unknown;
  try {
    json = JSON.parse(first.body);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const parsed = PinAnswersBlockSchema.safeParse(json);
  return parsed.success
    ? { ok: true, block: parsed.data as unknown as PinAnswersBlock }
    : { ok: false, reason: "invalid_block" };
}

// ## What stands after the block
//
// What the operator types with his answers goes in one of two forms, and the
// session's program decides which (`pinOwnMessage.ts` on the hub, #7440, #7754).
//
// 1. As a chat message of its own, right after the answers message, so it counts
// like any line he types: only when the program keeps a message that waits in
// it. The answers message then ends with one fixed line, written by the app,
// that says so:
//
//     Pins answers, <time>: …
//
//     ```hapi_pin_answers
//     { … }
//     ```
//
//     The operator also typed a message with these answers. …
//
// 2. Inside the answers message, in the same place, under a heading
// (`appendOperatorMessage`), as before #7440. There they approve nothing and
// start no workflow, and codes are taken out of them.
//
// Either goes AFTER the block, never before it. That order is a security
// rule, not a taste: the prompt-reading hooks treat a prompt that BEGINS with a
// Pins answers message as machine text in full (rp1-home
// `orchestration_markers.is_pins_answers_message`, #3226), and any text between
// the heading and the block hides the block from them, so they would read its
// agent-written labels and titles as typed by the operator.

/**
 * #7440 (R11): how the answers message ends when the operator's own message
 * follows it. It holds none of his words and approves nothing. It asks the
 * agent to read his message before anything it cannot undo, because an agent
 * takes one message per turn.
 */
export const PIN_ANSWERS_MESSAGE_FOLLOWS_LINE =
  "The operator also typed a message with these answers. It is sent next, by itself. Before anything you cannot undo, end this turn and read it. If it does not come, ask first.";

/** The line that opens the operator's words inside the answers message. */
export const PIN_ANSWERS_OPERATOR_MESSAGE_HEADING =
  "The operator's message, sent with these answers:";

/**
 * Where the answers end and the operator's message begins: the block's closing
 * fence, a blank line, the heading, a blank line. The pretty-printed block
 * cannot hold a bare fence line (every JSON line is indented or starts `{`/`}`),
 * so the first match is the boundary the hub wrote.
 */
const OPERATOR_MESSAGE_BOUNDARY = `\n\`\`\`\n\n${PIN_ANSWERS_OPERATOR_MESSAGE_HEADING}\n\n`;

/**
 * `text`, a composed Pins answers message, with the operator's own `message`
 * after it. A blank message adds nothing.
 */
export function appendOperatorMessage(text: string, message: string): string {
  const words = neutralizeApprovalTokens(message.trim());
  if (words === "") return text;
  return `${text}\n\n${PIN_ANSWERS_OPERATOR_MESSAGE_HEADING}\n\n${words}`;
}

/**
 * A Pins answers message as its two parts: the answers (the heading line and
 * the block, as `formatPinAnswersMessage` wrote them) and the operator's own
 * words after it, undefined when the message carries none. The fixed line that
 * says his own message follows stays with the answers.
 */
export function splitOperatorMessage(text: string): {
  answers: string;
  message: string | undefined;
} {
  const at = text.indexOf(OPERATOR_MESSAGE_BOUNDARY);
  if (at < 0) return { answers: text, message: undefined };
  // Keep the closing fence (a newline and three backticks) with the answers.
  const fenceEnd = at + "\n```".length;
  const message = text.slice(at + OPERATOR_MESSAGE_BOUNDARY.length);
  return {
    answers: text.slice(0, fenceEnd),
    message: message.trim() === "" ? undefined : message,
  };
}
