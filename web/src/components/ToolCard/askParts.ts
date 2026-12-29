// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a question asks a yes for, in parts (#7963). A question is a card that
 * waits for an answer, or had one. The parts that are known here have words;
 * every other one is handed on as it came, so that no part of a question is
 * missing on its opened card, and a closed card that hides one can say so.
 *
 * Pure: `ToolCard` calls it once, under a guard, and draws what it gets.
 */
import { MCP_ELICITATION_TOOL, isLeftOutNote } from "@hapi/protocol";
import { bounded, maskTexts } from "@/chat/reducerTools";
import type { SessionMetadataSummary } from "@/types/api";
import { resolveDisplayPath } from "@/utils/path";
import { isAskUserQuestionToolName } from "./askUserQuestion";

type Fields = Record<string, unknown>;

/** One file of a Codex change, its text as it came. */
export type FileRow = {
  word: "New" | "Changed" | "Moved" | "Removed" | "Unknown change";
  path: string;
  /** The new place of a moved file. */
  to: string | null;
  text: string;
  /** What stands before each line that has no sign of its own. */
  sign: "+" | "-" | "";
  added: number;
  removed: number;
};

export type AskParts = {
  /** In the place of the line below the title. */
  line: string | null;
  /** At most two lines below it. */
  closed: { text: string; warn: boolean }[];
  /** The closed card hides something that is not on the quiet list. */
  more: boolean;
  /** What stands in the box of the input: its own view, the raw input, a word. */
  box: "view" | "raw" | "note";
  note: string;
  opened: { label: string; text: string }[];
  /** A text that the view above draws as markdown, plain. */
  asWritten: string | null;
  /** Every part of the question that no drawing has taken, as it came. */
  rest: string | null;
  ids: string | null;
};

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isText);
const own = (fields: Fields, key: string): unknown =>
  Object.hasOwn(fields, key) ? fields[key] : undefined;
/** Whether a record has these names and no other. */
const hasOnly = (value: Fields, names: string[]): boolean =>
  Object.keys(value).every(key => names.includes(key));

/**
 * A sign that is drawn as nothing or that turns the writing: every control but
 * a tab and the end of a line, the marks and overrides of direction, the empty
 * spaces without a width, the tags. Not the two that emoji are made of.
 */
const HIDDEN_SIGN =
  /(?![\t\n]|\r\n)\p{Cc}|[\u034f\u17b4\u17b5\u180b-\u180f\ufe00-\ufe0e\u00ad\u061c\u115f\u1160\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufffc\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
/** Whether a text, a name or a value below it holds such a sign. */
const hidesSign = (value: unknown): boolean =>
  typeof value === "string"
    ? value.search(HIDDEN_SIGN) >= 0
    : typeof value === "object" && value !== null
      ? Object.entries(value).some(
          ([key, item]) => hidesSign(key) || hidesSign(item)
        )
      : false;
/** A fence with its language alone; what stands in it is drawn as it is. */
const FENCE = /^( *)```\w*\r?\n(?:(?!.*```)(?:\1.*)?\r?\n)*\1```[ \t]*$/gm;
/** The first mark of a heading or a list, and words in bold between spaces. */
const PLAIN_MARK =
  /^[ \t]*(?:#{1,6}|[-*+]|\d+[.)])(?=[ \t]+\S)|(^|[\s(|])\*\*[\p{L}\p{N}](?:[\p{L}\p{N} ,.:'()-]*[\p{L}\p{N}.:)])?\*\*(?=[\s.,:;!?)|]|$)/gmu;
/** What else markdown can take away, a sign alone or with a second one. */
const TAKEN =
  /[`\\]|\|\||\*.*\*|~.*~|\b_|_\b|&[#\w]+;|:[-+\w]+:|^[ \t]*(?:>|(?:#+|[-*+]|\d+[.)])(?:[ \t]|$))|[ \t]#+[ \t]*$|^-*[ \t]+-[- \t]*$|\n[ \t]*(?:=+|:?-+:?)[ \t]*$/ms;
const cells = (row: string) => row.trim().split(/(?!^)\|(?!$)/).length;
/** The same for a part between two empty lines, its fences taken out. */
const hidesInBlock = (block: string): boolean => {
  const heads = block.match(/^(?=.*-)[ \t|:-]+$/gm) ?? [];
  const width = Math.min(...heads.map(cells));
  // A pipe parts a row of a table, also between the marks of a code
  const left = block
    .replace(/`[^`\n]+`/g, code => (heads[0] && /\|/.test(code) ? "`" : "x"))
    .replace(PLAIN_MARK, "$1");
  return TAKEN.test(left) || block.split("\n").some(r => cells(r) > width);
};
/**
 * Whether markdown can draw less than this text holds: an address, a comment,
 * a cell too many, a sign. Too wide rather than with a hole; headings, lists,
 * bold words, code and a plain table alone are not told.
 */
const hidesInMarkdown = (value: unknown): boolean =>
  isText(value) &&
  (/\]\s*[([:]|<[!?/a-z]/i.test(value) ||
    value
      .replace(FENCE, "x")
      .split(/\n\s*\n/)
      .some(hidesInBlock));

/** A text with each hidden sign as its code, so that it reads as it is sent. */
export function plain(text: string): string {
  return text.replace(HIDDEN_SIGN, sign => {
    const code = sign.codePointAt(0)!.toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}

const asJson = (value: unknown): string =>
  plain(JSON.stringify(value, null, 2) ?? "undefined");

/** The end of a long path, because its name stands there, and never cut. */
function pathEnd(path: string, longest: number): string {
  if (path.length <= longest) return path;
  const name = path.search(/\/[^/]+\/*$/);
  const slash = path.indexOf("/", path.length - longest + 3);
  const from = slash < 0 || slash > name ? name : slash;
  return from <= 0 ? path : `...${path.slice(from)}`;
}

/** Without the session's folder only when it lies in it, letter for letter. */
export function shortPath(
  path: string,
  metadata: SessionMetadataSummary | null
): string {
  const root = metadata?.path;
  const inside = root ? path.slice(root.length + 1) : "";
  return root &&
    inside &&
    path === `${root}/${inside}` &&
    !/^\/|(^|\/)\.\.?(\/|$)/.test(inside)
    ? inside
    : path;
}

/** The files of a Codex change; `whole` when nothing of it was left over. */
export function fileRows(changes: unknown): {
  files: FileRow[];
  whole: boolean;
} {
  if (!isFields(changes)) return { files: [], whole: changes == null };
  let whole = true;
  const files = Object.entries(changes).map(([path, change]): FileRow => {
    const row = { path, to: null, sign: "", added: 0, removed: 0 } as const;
    const unknown = (): FileRow => ({
      ...row,
      word: "Unknown change",
      text: isText(change) ? change : JSON.stringify(change, null, 2),
    });
    if (!isFields(change)) return unknown();
    // `{ add: { content } }`, and the older `{ type: "add", content }`
    const { type, ...flat } = change;
    const [kind, body] = isText(type)
      ? [type, flat]
      : Object.keys(change).length === 1
        ? Object.entries(change)[0]!
        : [];
    if (!isFields(body)) return unknown();
    if (kind === "add" || kind === "delete") {
      const text = own(body, "content");
      if (!isText(text)) return unknown();
      whole &&= hasOnly(body, ["content"]);
      const count = isLeftOutNote(text) ? 0 : linesOf(text).length;
      return kind === "add"
        ? { ...row, word: "New", text, sign: "+", added: count }
        : { ...row, word: "Removed", text, sign: "-", removed: count };
    }
    const text = own(body, "unified_diff");
    if (kind !== "update" || !isText(text)) return unknown();
    const to = own(body, "move_path") ?? null;
    whole &&=
      hasOnly(body, ["unified_diff", "move_path"]) &&
      (to === null || isText(to));
    const moved = isText(to) && to !== "" ? to : null;
    const change_ = withoutMove(text, moved);
    // A sign counts only below the first place of a change
    const lines = linesOf(change_);
    const first = lines.findIndex(line => line.startsWith("@@"));
    const signs = first < 0 ? [] : lines.slice(first);
    return {
      ...row,
      word: moved ? "Moved" : "Changed",
      to: moved,
      text: change_,
      added: signs.filter(line => line.startsWith("+")).length,
      removed: signs.filter(line => line.startsWith("-")).length,
    };
  });
  return { files, whole };
}

const readFiles = new WeakMap<object, ReturnType<typeof fileRows>>();

/** The files that a Codex question or step names, masked as a card shows them. */
export function codexFiles(input: unknown): ReturnType<typeof fileRows> {
  // The words of a step that asks nothing come here as deep as they are
  const step = bounded(input, "CodexPatch");
  const changes = isFields(step) ? own(step, "changes") : undefined;
  if (!isFields(changes)) return fileRows(changes);
  const known = readFiles.get(changes);
  if (known) return known;
  const masked = maskTexts("CodexPatch", { changes }) as Fields;
  const files = fileRows(masked.changes);
  readFiles.set(changes, files);
  return files;
}

/** The lines of a text; the end of its last line makes no line of its own. */
export function linesOf(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Codex ends each move with this line; the row of the file says it instead. */
function withoutMove(text: string, to: string | null): string {
  if (to === null) return text;
  const masked = maskTexts("", to) as string;
  for (const path of [to, masked]) {
    const end = `\n\nMoved to: ${path}`;
    if (`\n\n${text}`.endsWith(end)) {
      return text.slice(0, Math.max(0, text.length - end.length + 1));
    }
  }
  return text;
}

/** The access that Codex asks for, in words; `whole` when all of it has some. */
function accessWords(
  permissions: unknown,
  metadata: SessionMetadataSummary | null
): { text: string; whole: boolean } {
  if (!isFields(permissions)) return { text: "", whole: false };
  let whole = true;
  const words: string[] = [];
  const places = { write: [] as string[], read: [] as string[] };
  for (const [key, value] of Object.entries(permissions)) {
    if (value === null) continue;
    if (key === "network" && isFields(value)) {
      if (own(value, "enabled") === true) words.push("network");
      whole &&= own(value, "enabled") === true && hasOnly(value, ["enabled"]);
    } else if (/^file_?system$/i.test(key) && isFields(value)) {
      for (const [name, list] of Object.entries(value)) {
        if (list === null) continue;
        if ((name === "write" || name === "read") && isTexts(list)) {
          places[name].push(...list);
        } else if (name === "entries" && Array.isArray(list)) {
          for (const entry of list) {
            const place = isFields(entry) ? own(entry, "path") : undefined;
            const access = isFields(entry) ? own(entry, "access") : undefined;
            const path =
              isFields(place) && place.type === "path" ? place.path : place;
            if (isText(path) && (access === "write" || access === "read")) {
              places[access].push(path);
            } else {
              whole = false;
            }
          }
        } else {
          whole = false;
        }
      }
    } else {
      whole = false;
    }
  }
  for (const [name, word] of [
    ["write", "writing in"],
    ["read", "reading in"],
  ] as const) {
    if (places[name].length === 0) continue;
    const short = places[name].map(path => shortPath(path, metadata));
    words.push(`${word} ${short.join(", ")}`);
  }
  return { text: words.join(", "), whole };
}

/** The own view of the opened card, and how much of a part it draws. */
const VIEWS: Record<
  string,
  Record<string, (value: unknown, input: Fields) => "whole" | "part" | "none">
> = {
  Edit: { old_string: drawsEdit, new_string: drawsEdit },
  MultiEdit: {
    edits: value => {
      const texts = Array.isArray(value) ? value.filter(isFields) : [];
      const seen = texts.filter(
        edit => own(edit, "old_string") || own(edit, "new_string")
      );
      if (seen.length === 0) return "none";
      return seen.length === (value as unknown[]).length &&
        seen.every(
          edit =>
            isText(edit.old_string) &&
            isText(edit.new_string) &&
            (hasOnly(edit, ["old_string", "new_string"]) ||
              isDrawnEverywhere(edit.old_string, edit.new_string, edit))
        )
        ? "whole"
        : "part";
    },
  },
  Write: {
    content: value => (isText(value) ? "whole" : "none"),
    text: (value, input) =>
      isText(value) && !isText(own(input, "content")) ? "whole" : "none",
  },
  CodexDiff: { unified_diff: value => (isText(value) ? "whole" : "none") },
  CodexPatch: {
    changes: (_value, input) => {
      const { files, whole } = codexFiles(input);
      return files.length === 0 ? "none" : whole ? "whole" : "part";
    },
  },
  Task: { prompt: value => (isText(value) ? "whole" : "none") },
  Bash: { command: drawsCommand, cmd: drawsCommand },
  CodexBash: { command: drawsCommand, cmd: drawsCommand },
  ExitPlanMode: { plan: value => (isText(value) && value ? "whole" : "none") },
  AskUserQuestion: { questions: drawsQuestions },
};
VIEWS.exit_plan_mode = VIEWS.ExitPlanMode!;
VIEWS.ask_user_question = VIEWS.AskUserQuestion!;

function drawsEdit(_value: unknown, input: Fields): "whole" | "none" {
  return isText(own(input, "old_string")) && isText(own(input, "new_string"))
    ? "whole"
    : "none";
}

/**
 * The view says at an edit that it is for every place. It draws no end of a
 * line and no masked value, so an edit with one of them stands below, too.
 */
const isDrawnEverywhere = (old: string, fresh: string, edit: Fields): boolean =>
  own(edit, "replace_all") === true &&
  hasOnly(edit, ["old_string", "new_string", "replace_all"]) &&
  old.endsWith("\n") === fresh.endsWith("\n") &&
  [old, fresh].every(
    text => !/\r|\[REDACTED\]/.test(text) && maskTexts("", text) === text
  );

function drawsCommand(
  value: unknown,
  input: Fields
): "whole" | "part" | "none" {
  const { command, cmd } = input;
  if (Array.isArray(command)) {
    if (value !== command || !command.some(isText)) return "none";
    return command.every(isText) ? "whole" : "part";
  }
  const drawn = isText(command) && command ? command : cmd;
  return isText(drawn) && drawn && value === drawn ? "whole" : "none";
}

function drawsQuestions(value: unknown): "whole" | "part" | "none" {
  if (!Array.isArray(value) || !value.some(isFields)) return "none";
  const known = value.every(
    question =>
      isFields(question) &&
      hasOnly(question, ["question", "header", "multiSelect", "options"]) &&
      isText(question.question) &&
      isText(question.header ?? "") &&
      typeof (question.multiSelect ?? false) === "boolean" &&
      Array.isArray(question.options) &&
      question.options.every(
        option =>
          isFields(option) &&
          hasOnly(option, ["label", "description"]) &&
          isText(option.label) &&
          option.label.trim() !== "" &&
          isText(option.description ?? "")
      )
  );
  return known ? "whole" : "part";
}

/** The parts that the title, or the line below it, can hold. */
const FILE = ["file_path", "path"];
const ON_CARD: Record<string, string[]> = {
  Task: ["description", "prompt"],
  Bash: ["command", "cmd", "description"],
  CodexBash: ["command", "cmd", "description"],
  Glob: ["pattern"],
  Grep: ["pattern"],
  LS: ["path"],
  Read: [...FILE, "file"],
  Edit: FILE,
  MultiEdit: FILE,
  Write: FILE,
  WebFetch: ["url"],
  WebSearch: ["query"],
  NotebookRead: ["notebook_path"],
  NotebookEdit: ["notebook_path", "edit_mode"],
  CodexReasoning: ["title"],
  Skill: ["skill", "args"],
  // Its form stands on the closed card, whole
  [MCP_ELICITATION_TOOL]: [
    "mode",
    "server",
    "message",
    "fields",
    "url",
    "host",
    "punycode",
  ],
  CodexPatch: [],
  CodexDiff: [],
  CodexPermission: [],
  TodoWrite: [],
  ExitPlanMode: [],
  exit_plan_mode: [],
  AskUserQuestion: [],
  ask_user_question: [],
};
/** A tool without words of its own shows the first of these. */
const ON_ANY_CARD = [
  ...FILE,
  "filePath",
  "file",
  "command",
  "cmd",
  "pattern",
  "url",
  "query",
];

const IDS = [
  "threadId",
  "turnId",
  "itemId",
  "approvalId",
  "tool_use_id",
  "agent_id",
  "toolCallId",
  "elicitationId",
  "startedAtMs",
];
const ONE_LINE = 300;

type Reader = {
  toolName: string;
  metadata: SessionMetadataSummary | null;
};

/**
 * The quiet list (ruled 2026-12-25): what never changes what a yes starts. A
 * closed card hides it without a word; the opened one shows it. A value of a
 * form that nobody knows is never on it, and neither is a part of a tool that
 * has no words here, because its parts are that tool's own.
 */
const QUIET: Record<string, (value: unknown, reader: Reader) => boolean> = {
  timeout: value => typeof value === "number",
  timeout_ms: value => typeof value === "number",
  run_in_background: value => typeof value === "boolean",
  description: isText,
  reason: (value, { toolName }) => isText(value) && toolName === "CodexBash",
  environmentId: value => value === "" || value === "local",
  cwd: (value, { metadata }) => value === "" || value === metadata?.path,
  commandActions: Array.isArray,
  availableDecisions: Array.isArray,
  proposedExecpolicyAmendment: () => true,
  proposedNetworkPolicyAmendments: () => true,
  allowedPrompts: (_value, { toolName }) => isPlan(toolName),
  planFilePath: (value, { toolName }) => isText(value) && isPlan(toolName),
  ...Object.fromEntries(
    IDS.map(id => [
      id,
      (value: unknown) => isText(value) || typeof value === "number",
    ])
  ),
};
const isPlan = (toolName: string): boolean =>
  toolName === "ExitPlanMode" || toolName === "exit_plan_mode";

/** A time limit in words. Only whole seconds, up to a day, have some. */
function timeWords(ms: unknown): string | null {
  if (typeof ms !== "number" || ms % 1000 !== 0) return null;
  if (ms <= 0 || ms > 86_400_000) return null;
  const minutes = Math.floor(ms / 60_000);
  const seconds = (ms % 60_000) / 1000;
  return [minutes && `${minutes} min`, seconds && `${seconds} s`]
    .filter(Boolean)
    .join(" ");
}

/** A gap in a line: what stands behind it can be out of sight, or read as new. */
const GAP = /\t|\s{4}/;

/** The prompts that a plan names, each on a line of its own. */
function promptWords(prompts: unknown): string | null {
  if (!Array.isArray(prompts) || prompts.length === 0) return null;
  const isKnown = prompts.every(
    item =>
      isFields(item) &&
      hasOnly(item, ["tool", "prompt"]) &&
      item.tool === "Bash" &&
      isText(item.prompt) &&
      item.prompt.trim() !== "" &&
      !item.prompt.includes("\n") &&
      !GAP.test(item.prompt)
  );
  return isKnown
    ? prompts.map(item => `\nBash: ${(item as Fields).prompt}`).join("")
    : null;
}

/** What a helper is sent with. A name alone has words, so that none hides one. */
const HELPER = [
  ["subagent_type", "type"],
  ["model", "model"],
  ["effort", "effort"],
  ["mode", "mode"],
  ["isolation", "place"],
] as const;
const isName = (value: unknown): value is string =>
  isText(value) && /^[\w.:@/[\]-]+$/.test(value);

/** Of these an empty value, or `false`, says that nothing is asked for. */
const SAYS_NOTHING = [
  "replace_all",
  "dangerouslyDisableSandbox",
  "allowed_domains",
  "grant_root",
  "permissions",
  "message",
  "content",
  "changes",
];
const isNothing = (value: unknown): boolean =>
  !value || (typeof value === "object" && Object.keys(value).length === 0);

export function askParts(question: {
  toolName: string;
  input: unknown;
  askedKeys: string[] | undefined;
  pending: boolean;
  /** Asked again (#7975): the reason stands beside the buttons already. */
  askedAgain?: boolean;
  metadata: SessionMetadataSummary | null;
  /** The two lines that stand on the card today, as drawn. */
  title: string;
  subtitle: string | null;
  /** What the body of the closed card draws of the input. */
  body: "raw" | "view" | "none";
}): AskParts {
  const { toolName, metadata, pending } = question;
  const input = isFields(question.input) ? question.input : {};
  const keys = (question.askedKeys ?? []).filter(key =>
    Object.hasOwn(input, key)
  );
  const asked = maskTexts(
    toolName,
    Object.fromEntries(keys.map(key => [key, input[key]]))
  ) as Fields;
  const codex = toolName.startsWith("Codex");
  const get = (key: string): unknown => own(asked, key);

  // The box of the opened card, and what it draws of each part
  const view = Object.hasOwn(VIEWS, toolName) ? VIEWS[toolName]! : null;
  const viewDraws = (key: string): "whole" | "part" | "none" =>
    view && Object.hasOwn(view, key) ? view[key]!(input[key], input) : "none";
  const isEmptyInput =
    question.input == null ||
    question.input === "" ||
    (typeof question.input === "object" &&
      Object.keys(question.input).length === 0);
  const files = toolName === "CodexPatch" ? codexFiles(input).files : [];
  const namesNoFile =
    toolName === "CodexPatch" &&
    files.length === 0 &&
    !isEmptyInput &&
    (get("changes") == null || isFields(get("changes")));
  const isCommand = ["Bash", "CodexBash"].includes(toolName);
  const box =
    isEmptyInput || namesNoFile
      ? "note"
      : view && Object.keys(input).every(key => viewDraws(key) === "none")
        ? "raw"
        : view
          ? "view"
          : "raw";

  // The parts with words, in the order of the two lines on the closed card
  const lines: { key: string; text: string; warn: boolean; whole: boolean }[] =
    [];
  const opened: AskParts["opened"] = [];
  const worded = new Set<string>();
  const asksNothing = new Set<string>();
  const addLine = (
    key: string,
    closed: { text: string; warn?: boolean; whole?: boolean }
  ): void => {
    const line = plain(closed.text)
      .replace(/\s+/g, space => (space.includes("\n") ? " " : space))
      .trim();
    lines.push({
      key,
      text: line.length > ONE_LINE ? `${line.slice(0, ONE_LINE)}...` : line,
      warn: closed.warn ?? false,
      whole:
        (closed.whole ?? true) && line.length <= ONE_LINE && !GAP.test(line),
    });
  };
  const say = (
    key: string,
    closed: { text: string; warn?: boolean; whole?: boolean } | null,
    label: string,
    text: string
  ): void => {
    worded.add(key);
    opened.push({ label, text: plain(text) });
    if (!closed) return;
    addLine(key, closed);
  };

  if (toolName === "Bash" && get("dangerouslyDisableSandbox")) {
    const text = "Runs outside the sandbox";
    say("dangerouslyDisableSandbox", { text, warn: true }, "", text);
    // Any other value than `true` stands below as it came, too
    if (get("dangerouslyDisableSandbox") !== true) {
      worded.delete("dangerouslyDisableSandbox");
    }
  }
  // On the opened card alone; a value that nobody expects stands below as it came
  if (toolName === "Bash" && get("run_in_background") === true) {
    say("run_in_background", null, "", "Runs in the background");
  }
  const limit = toolName === "Bash" ? timeWords(get("timeout")) : null;
  if (limit) say("timeout", null, "Time limit", limit);
  const named = isPlan(toolName) ? promptWords(get("allowedPrompts")) : null;
  if (named) {
    const label = "Named with the plan, not handed on by Hapimatic:";
    say("allowedPrompts", null, label, named);
  }
  if (toolName === "Task" || toolName === "Agent") {
    const sent = HELPER.filter(([key]) => isName(get(key)));
    const text = sent.map(([key, word]) => `${word} ${get(key)}`).join(", ");
    for (const [key] of sent) worded.add(key);
    if (text) opened.push({ label: "Helper:", text: plain(text) });
  }
  const root = get("grant_root");
  if (toolName === "CodexPatch" && isText(root) && root) {
    const end = pathEnd(root, 36);
    // A name is never cut, but the width of the card can cut it
    const whole = end === root && root.length <= 36;
    say(
      "grant_root",
      { text: `Also asks to write in ${end}`, warn: true, whole },
      "Also asks to write in",
      root
    );
  }
  const cwd = get("cwd");
  if (codex && toolName !== "CodexPermission" && isText(cwd) && cwd) {
    const end = pathEnd(cwd, 48);
    const whole = end === cwd && cwd.length <= 48;
    say(
      "cwd",
      cwd === metadata?.path
        ? null
        : { text: `Runs in ${end}`, warn: true, whole },
      "Folder",
      cwd
    );
  }
  if (toolName === "CodexPermission") {
    const access = accessWords(get("permissions"), metadata);
    if (access.text || access.whole) {
      if (access.text) {
        const text = `Asks for: ${access.text}`;
        addLine("permissions", { text, warn: true, whole: access.whole });
      } else {
        asksNothing.add("permissions");
      }
    }
  }
  const hosts = get("allowed_domains");
  if (toolName === "Bash" && isTexts(hosts)) {
    const others = hosts.length > 1 ? ` (+${hosts.length - 1})` : "";
    say(
      "allowed_domains",
      {
        text: `May reach ${hosts[0]}${others}`,
        warn: true,
        whole: hosts.length === 1,
      },
      "May reach",
      hosts.join("\n")
    );
  }
  const why = get(toolName === "CodexPermission" ? "message" : "reason");
  if (codex && isText(why) && why) {
    const line = { text: `Codex says: ${why}` };
    if (toolName === "CodexPermission") {
      addLine("message", line);
    } else {
      const isSaid = toolName === "CodexBash" || question.askedAgain;
      say("reason", isSaid ? null : line, "Codex says", why);
    }
  }
  if (toolName === "CodexPatch" && files.length > 0) {
    const counts = (
      [
        ["New", "new"],
        ["Changed", "changed"],
        ["Moved", "moved"],
        ["Removed", "removed"],
        ["Unknown change", "unknown"],
      ] as const
    ).flatMap(([word, small]) => {
      const count = files.filter(file => file.word === word).length;
      return count > 0 ? [`${count} ${small}`] : [];
    });
    addLine("", { text: counts.join(", ") });
  }
  if (toolName === "Edit" && get("replace_all") === true) {
    const text = "Every place in the file";
    say("replace_all", { text }, "", text);
  }
  const { old_string: old, new_string: fresh } = asked;
  /** A line that a change takes away and puts back, alike once it is masked. */
  const isMaskedChange = ({ text, sign }: FileRow): boolean => {
    if (sign || !text.includes("[REDACTED]")) return false;
    const changed = linesOf(text).filter(part => part.includes("[REDACTED]"));
    const gone = new Set(
      changed.filter(part => part.startsWith("-")).map(part => part.slice(1))
    );
    return changed.some(
      part => part.startsWith("+") && gone.has(part.slice(1))
    );
  };
  if (isText(old) && old === fresh && old.includes("[REDACTED]")) {
    opened.push({ label: "", text: "A masked value changes" });
  }
  // Both lines can hold the same value, when only the end of the line changes
  if (files.some(isMaskedChange)) {
    opened.push({ label: "", text: "A masked value may change" });
  }

  const about = get("description");
  if (box !== "raw" && isText(about) && about && about !== question.title) {
    if (Object.hasOwn(ON_CARD, toolName)) {
      say("description", null, "Description", about);
    }
  }

  const first = files[0] ? shortPath(files[0].path, metadata) : null;
  const line = namesNoFile
    ? "The files were not named"
    : first !== null
      ? plain(pathEnd(first, 72)) +
        (files.length > 1 ? ` (+${files.length - 1} more)` : "")
      : isCommand && !question.subtitle && isNothing(input.command || input.cmd)
        ? "The command was not named"
        : null;
  const subtitle = line ?? question.subtitle;

  const known = Object.hasOwn(ON_CARD, toolName);
  /** The title of a screen tool holds these of its parts. */
  const inTitle = (key: string, value: unknown): boolean =>
    key === "x" || key === "y"
      ? question.title.endsWith(`(${String(input.x)}, ${String(input.y)})`)
      : key === "button"
        ? question.title.startsWith(`Click (${String(value)})`)
        : // A title draws the end of a line as a space
          ["text", "key", "direction"].includes(key) &&
          !/[\r\n]/.test(String(value)) &&
          [`Type: `, `Key: `, `Scroll `].some(
            word => question.title === `${word}${String(value)}`
          );
  /** Whether the closed card shows a part whole, as its title or its line. */
  const onCard = (key: string): boolean => {
    const value = input[key];
    // The body draws such a sign as nothing; its code stands inside alone
    if (!hidesSign(key) && !hidesSign(value)) {
      if (question.body === "raw") return true;
      if (key === "reason" && question.askedAgain) return isText(value);
      if (question.body === "view" && viewDraws(key) === "whole") {
        return !(isPlan(toolName) && hidesInMarkdown(value));
      }
      if (toolName === MCP_ELICITATION_TOOL) {
        return pending && ON_CARD[toolName]!.includes(key);
      }
      if (isAskUserQuestionToolName(toolName)) {
        return pending && viewDraws(key) === "whole";
      }
      if (toolName.includes("__computer_")) {
        return typeof value !== "object" && inTitle(key, value);
      }
    }
    if (!(known ? ON_CARD[toolName]! : ON_ANY_CARD).includes(key)) return false;
    const text = isTexts(value) && key === "command" ? value.join(" ") : value;
    // The card draws the end of a line as a space, and that can turn a comment
    // into the command below it
    if (!isText(text) || text.trimEnd().includes("\n")) return false;
    // The title takes the session's folder off in any case of its letters
    const display = resolveDisplayPath(text, metadata);
    const path = plain(display === shortPath(text, metadata) ? display : text);
    const edits = Array.isArray(input.edits) ? input.edits.length : 0;
    return [
      plain(text),
      path,
      `${path} (${edits} edits)`,
      `grep(pattern: ${plain(text)})`,
      `Skill: ${plain(text)}`,
      `mode: ${plain(text)}`,
    ].some(shown => shown === question.title || shown === subtitle);
  };
  /** A part with a name that has a meaning here, and nothing in it. */
  const isUnused = (key: string): boolean =>
    (input[key] === null &&
      (Object.hasOwn(QUIET, key) ||
        ON_CARD[toolName]!.includes(key) ||
        (view !== null && Object.hasOwn(view, key)))) ||
    (SAYS_NOTHING.includes(key) && isNothing(input[key])) ||
    asksNothing.has(key);
  const isQuiet = (key: string): boolean =>
    known &&
    (isUnused(key) ||
      (Object.hasOwn(QUIET, key) &&
        QUIET[key]!(input[key], { toolName, metadata })));

  const drawn = lines.slice(0, 2);
  const said = new Set(drawn.filter(part => part.whole).map(part => part.key));
  const more =
    pending &&
    (isFields(question.input) || isEmptyInput
      ? keys.some(key => !said.has(key) && !onCard(key) && !isQuiet(key))
      : question.body !== "raw");

  // What no drawing has taken, and last of all the ids and times
  const isDrawn = (key: string): boolean => {
    if (worded.has(key)) return true;
    if (hidesSign(key) || hidesSign(asked[key])) {
      // The list of files draws each sign as its code
      const isList = toolName === "CodexPatch" && key === "changes";
      return isList && viewDraws(key) === "whole";
    }
    if (box === "raw") return true;
    if (namesNoFile && key === "changes") return true;
    if (viewDraws(key) === "whole") return true;
    return known && FILE.concat("description").includes(key) && onCard(key);
  };
  const left = keys.filter(key => !isDrawn(key));
  const pick = (names: string[]): string | null =>
    names.length > 0
      ? asJson(Object.fromEntries(names.map(key => [key, asked[key]])))
      : null;
  const markdown = isPlan(toolName)
    ? own(input, "plan")
    : toolName === "Task"
      ? own(input, "prompt")
      : null;

  return {
    line,
    closed: (pending
      ? drawn
      : lines.filter(part => part.key === "dangerouslyDisableSandbox")
    ).map(({ text, warn }) => ({ text, warn })),
    more,
    box,
    note: namesNoFile
      ? "The files were not named"
      : "This session kept nothing more of this question.",
    opened,
    asWritten:
      isText(markdown) && markdown
        ? plain(maskTexts("", markdown) as string)
        : null,
    rest: pick(left.filter(key => !IDS.includes(key))),
    ids: pick(left.filter(key => IDS.includes(key))),
  };
}
