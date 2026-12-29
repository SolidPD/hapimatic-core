// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from "react";
import type { SessionMetadataSummary } from "@/types/api";
import { MCP_ELICITATION_TOOL } from "@hapi/protocol";
import {
  BulbIcon,
  ClipboardIcon,
  EyeIcon,
  FileDiffIcon,
  GlobeIcon,
  PuzzleIcon,
  QuestionIcon,
  RocketIcon,
  ScrollIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "@/components/ToolCard/icons";
import { basename, resolveDisplayPath } from "@/utils/path";

const DEFAULT_ICON_CLASS = "h-3.5 w-3.5";
// Tool presentation registry for `hapi/web` (aligned with `hapi-app`).

export type ToolPresentation = {
  icon: ReactNode;
  title: string;
  subtitle: string | null;
  minimal: boolean;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function getInputStringAny(input: unknown, keys: string[]): string | null {
  if (!isObject(input)) return null;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

function countLines(text: string): number {
  return text.split("\n").length;
}

function snakeToTitleWithSpaces(value: string): string {
  return value
    .split("_")
    .filter(part => part.length > 0)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function formatMCPTitle(toolName: string): string {
  const withoutPrefix = toolName.replace(/^mcp__/, "");
  const parts = withoutPrefix.split("__");
  if (parts.length >= 2) {
    const serverName = snakeToTitleWithSpaces(parts[0]);
    const toolPart = snakeToTitleWithSpaces(parts.slice(1).join("_"));
    return `MCP: ${serverName} ${toolPart}`;
  }
  return `MCP: ${snakeToTitleWithSpaces(withoutPrefix)}`;
}

type ToolOpts = {
  toolName: string;
  input: unknown;
  result: unknown;
  childrenCount: number;
  description: string | null;
  metadata: SessionMetadataSummary | null;
};

export const knownTools: Record<
  string,
  {
    icon: (opts: ToolOpts) => ReactNode;
    title: (opts: ToolOpts) => string;
    subtitle?: (opts: ToolOpts) => string | null;
    minimal?: boolean | ((opts: ToolOpts) => boolean);
  }
> = {
  Task: {
    icon: () => <RocketIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const description = getInputStringAny(opts.input, ["description"]);
      return description ?? "Task";
    },
    subtitle: opts => {
      const prompt = getInputStringAny(opts.input, ["prompt"]);
      return prompt ? truncate(prompt, 120) : null;
    },
    minimal: opts => opts.childrenCount === 0,
  },
  Bash: {
    icon: () => <TerminalIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => opts.description ?? "Terminal",
    subtitle: opts => getInputStringAny(opts.input, ["command", "cmd"]),
    minimal: true,
  },
  Glob: {
    icon: () => <SearchIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => getInputStringAny(opts.input, ["pattern"]) ?? "Search files",
    minimal: true,
  },
  Grep: {
    icon: () => <EyeIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const pattern = getInputStringAny(opts.input, ["pattern"]);
      return pattern ? `grep(pattern: ${pattern})` : "Search content";
    },
    minimal: true,
  },
  LS: {
    icon: () => <SearchIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const path = getInputStringAny(opts.input, ["path"]);
      return path ? resolveDisplayPath(path, opts.metadata) : "List files";
    },
    minimal: true,
  },
  CodexBash: {
    icon: opts => {
      if (
        isObject(opts.input) &&
        Array.isArray(opts.input.parsed_cmd) &&
        opts.input.parsed_cmd.length > 0
      ) {
        const first = opts.input.parsed_cmd[0];
        const type = isObject(first) ? first.type : null;
        if (type === "read") return <EyeIcon className={DEFAULT_ICON_CLASS} />;
        if (type === "write")
          return <FileDiffIcon className={DEFAULT_ICON_CLASS} />;
      }
      return <TerminalIcon className={DEFAULT_ICON_CLASS} />;
    },
    title: opts => {
      if (
        isObject(opts.input) &&
        Array.isArray(opts.input.parsed_cmd) &&
        opts.input.parsed_cmd.length === 1
      ) {
        const parsed = opts.input.parsed_cmd[0];
        if (
          isObject(parsed) &&
          parsed.type === "read" &&
          typeof parsed.name === "string"
        ) {
          return resolveDisplayPath(parsed.name, opts.metadata);
        }
      }
      return opts.description ?? "Terminal";
    },
    subtitle: opts => {
      const command = getInputStringAny(opts.input, ["command", "cmd"]);
      if (command) return command;
      if (isObject(opts.input) && Array.isArray(opts.input.command)) {
        return opts.input.command
          .filter(part => typeof part === "string")
          .join(" ");
      }
      return null;
    },
    minimal: true,
  },
  Read: {
    icon: () => <EyeIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const file = getInputStringAny(opts.input, ["file_path", "path", "file"]);
      return file ? resolveDisplayPath(file, opts.metadata) : "Read file";
    },
    minimal: true,
  },
  Edit: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const file = getInputStringAny(opts.input, ["file_path", "path"]);
      return file ? resolveDisplayPath(file, opts.metadata) : "Edit file";
    },
    minimal: true,
  },
  MultiEdit: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const file = getInputStringAny(opts.input, ["file_path", "path"]);
      if (!file) return "Edit file";
      const edits =
        isObject(opts.input) && Array.isArray(opts.input.edits)
          ? opts.input.edits
          : null;
      const count = edits ? edits.length : 0;
      const path = resolveDisplayPath(file, opts.metadata);
      return count > 1 ? `${path} (${count} edits)` : path;
    },
    minimal: true,
  },
  Write: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const file = getInputStringAny(opts.input, ["file_path", "path"]);
      return file ? resolveDisplayPath(file, opts.metadata) : "Write file";
    },
    subtitle: opts => {
      const content = getInputStringAny(opts.input, ["content", "text"]);
      if (!content) return null;
      const lines = countLines(content);
      return lines > 1 ? `${lines} lines` : `${content.length} chars`;
    },
    minimal: true,
  },
  WebFetch: {
    icon: () => <GlobeIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const url = getInputStringAny(opts.input, ["url"]);
      if (!url) return "Web fetch";
      try {
        return new URL(url).hostname;
      } catch {
        return url;
      }
    },
    subtitle: opts => {
      const url = getInputStringAny(opts.input, ["url"]);
      if (!url) return null;
      return url;
    },
    minimal: true,
  },
  WebSearch: {
    icon: () => <GlobeIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => getInputStringAny(opts.input, ["query"]) ?? "Web search",
    subtitle: opts => {
      const query = getInputStringAny(opts.input, ["query"]);
      return query ? truncate(query, 80) : null;
    },
    minimal: true,
  },
  NotebookRead: {
    icon: () => <EyeIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const path = getInputStringAny(opts.input, ["notebook_path"]);
      return path ? resolveDisplayPath(path, opts.metadata) : "Read notebook";
    },
    minimal: true,
  },
  NotebookEdit: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const path = getInputStringAny(opts.input, ["notebook_path"]);
      return path ? resolveDisplayPath(path, opts.metadata) : "Edit notebook";
    },
    subtitle: opts => {
      const mode = getInputStringAny(opts.input, ["edit_mode"]);
      return mode ? `mode: ${mode}` : null;
    },
    minimal: false,
  },
  TodoWrite: {
    icon: () => <BulbIcon className={DEFAULT_ICON_CLASS} />,
    title: () => "Todo list",
    subtitle: opts => {
      const todos =
        isObject(opts.input) && Array.isArray(opts.input.todos)
          ? opts.input.todos
          : null;
      if (todos && todos.length > 0) return `${todos.length} items`;
      const newTodos =
        isObject(opts.result) && Array.isArray(opts.result.newTodos)
          ? opts.result.newTodos
          : null;
      if (newTodos && newTodos.length > 0) return `${newTodos.length} items`;
      return null;
    },
    minimal: opts => {
      const todos =
        isObject(opts.input) && Array.isArray(opts.input.todos)
          ? opts.input.todos
          : null;
      if (todos && todos.length > 0) return false;
      const newTodos =
        isObject(opts.result) && Array.isArray(opts.result.newTodos)
          ? opts.result.newTodos
          : null;
      if (newTodos && newTodos.length > 0) return false;
      return true;
    },
  },
  CodexReasoning: {
    icon: () => <BulbIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => getInputStringAny(opts.input, ["title"]) ?? "Reasoning",
    minimal: true,
  },
  CodexPatch: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: () => "Apply changes",
    subtitle: opts => {
      if (isObject(opts.input) && isObject(opts.input.changes)) {
        const files = Object.keys(opts.input.changes);
        if (files.length === 0) return null;
        const first = files[0];
        const display = resolveDisplayPath(first, opts.metadata);
        const name = basename(display);
        return files.length > 1 ? `${name} (+${files.length - 1})` : name;
      }
      return null;
    },
    minimal: true,
  },
  CodexDiff: {
    icon: () => <FileDiffIcon className={DEFAULT_ICON_CLASS} />,
    title: () => "Diff",
    subtitle: opts => {
      const unified = getInputStringAny(opts.input, ["unified_diff"]);
      if (!unified) return null;
      const lines = unified.split("\n");
      for (const line of lines) {
        if (line.startsWith("+++ b/") || line.startsWith("+++ ")) {
          const fileName = line.replace(/^\+\+\+ (b\/)?/, "");
          return fileName.split("/").pop() ?? fileName;
        }
      }
      return null;
    },
    minimal: opts => {
      const unified = getInputStringAny(opts.input, ["unified_diff"]);
      if (!unified) return true;
      return unified.length >= 2000 || countLines(unified) >= 50;
    },
  },
  Skill: {
    icon: () => <ScrollIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const name = getInputStringAny(opts.input, ["skill"]);
      return name ? `Skill: ${name}` : "Skill";
    },
    subtitle: opts => {
      const args = getInputStringAny(opts.input, ["args"]);
      return args ? truncate(args, 120) : null;
    },
    minimal: true,
  },
  ExitPlanMode: {
    icon: () => <ClipboardIcon className={DEFAULT_ICON_CLASS} />,
    title: () => "Plan proposal",
    minimal: false,
  },
  exit_plan_mode: {
    icon: () => <ClipboardIcon className={DEFAULT_ICON_CLASS} />,
    title: () => "Plan proposal",
    minimal: false,
  },
  // #6606: an MCP server's form or link request (its own card). Server text
  // is shown as plain text only.
  [MCP_ELICITATION_TOOL]: {
    icon: () => <QuestionIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const server =
        isObject(opts.input) && typeof opts.input.server === "string"
          ? opts.input.server.trim()
          : "";
      return `${server.length > 0 ? truncate(server, 64) : "An MCP server"} asks for input`;
    },
    // No subtitle: the card below shows the message and the address, and a
    // second copy in the header costs rows on a phone (R10-b).
    subtitle: () => null,
    minimal: opts => opts.result === undefined || opts.result === null,
  },
  AskUserQuestion: {
    icon: () => <QuestionIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const questions =
        isObject(opts.input) && Array.isArray(opts.input.questions)
          ? opts.input.questions
          : [];
      const count = questions.length;
      const first = questions[0] ?? null;
      const header =
        isObject(first) && typeof first.header === "string"
          ? first.header.trim()
          : "";

      if (count > 1) {
        return `${count} Questions`;
      }
      return header.length > 0 ? header : "Question";
    },
    subtitle: opts => {
      const questions =
        isObject(opts.input) && Array.isArray(opts.input.questions)
          ? opts.input.questions
          : [];
      const count = questions.length;
      const first = questions[0] ?? null;
      const question =
        isObject(first) && typeof first.question === "string"
          ? first.question.trim()
          : "";

      if (count > 1 && question.length > 0) {
        return truncate(question, 100) + ` (+${count - 1} more)`;
      }
      return question.length > 0 ? truncate(question, 120) : null;
    },
    minimal: opts => opts.result === undefined || opts.result === null,
  },
  ask_user_question: {
    icon: () => <QuestionIcon className={DEFAULT_ICON_CLASS} />,
    title: opts => {
      const questions =
        isObject(opts.input) && Array.isArray(opts.input.questions)
          ? opts.input.questions
          : [];
      const count = questions.length;
      const first = questions[0] ?? null;
      const header =
        isObject(first) && typeof first.header === "string"
          ? first.header.trim()
          : "";

      if (count > 1) {
        return `${count} Questions`;
      }
      return header.length > 0 ? header : "Question";
    },
    subtitle: opts => {
      const questions =
        isObject(opts.input) && Array.isArray(opts.input.questions)
          ? opts.input.questions
          : [];
      const count = questions.length;
      const first = questions[0] ?? null;
      const question =
        isObject(first) && typeof first.question === "string"
          ? first.question.trim()
          : "";

      if (count > 1 && question.length > 0) {
        return truncate(question, 100) + ` (+${count - 1} more)`;
      }
      return question.length > 0 ? truncate(question, 120) : null;
    },
    minimal: opts => opts.result === undefined || opts.result === null,
  },
};

/** Map computer use MCP tool names to action-specific presentation. */
function getComputerUsePresentation(
  toolName: string,
  input: unknown
): ToolPresentation | null {
  // Match mcp__computer_use__computer_* pattern (server name may vary)
  const match = toolName.match(/^mcp__[^_]+(?:_[^_]+)*__computer_(\w+)$/);
  if (!match) return null;

  const action = match[1];
  const iconEl = <GlobeIcon className={DEFAULT_ICON_CLASS} />;

  const titles: Record<string, (input: unknown) => string> = {
    screenshot: () => "Screenshot",
    click: inp => {
      const x = isObject(inp) ? inp.x : null;
      const y = isObject(inp) ? inp.y : null;
      const btn =
        isObject(inp) && typeof inp.button === "string" ? inp.button : "left";
      return x != null && y != null
        ? `Click (${btn}) at (${x}, ${y})`
        : "Click";
    },
    type: inp => {
      const text =
        isObject(inp) && typeof inp.text === "string" ? inp.text : null;
      return text ? `Type: ${truncate(text, 40)}` : "Type text";
    },
    key: inp => {
      const key = isObject(inp) && typeof inp.key === "string" ? inp.key : null;
      return key ? `Key: ${key}` : "Key press";
    },
    mouse_move: inp => {
      const x = isObject(inp) ? inp.x : null;
      const y = isObject(inp) ? inp.y : null;
      return x != null && y != null ? `Move to (${x}, ${y})` : "Mouse move";
    },
    scroll: inp => {
      const dir =
        isObject(inp) && typeof inp.direction === "string" ? inp.direction : "";
      return dir ? `Scroll ${dir}` : "Scroll";
    },
    drag: () => "Drag",
    cursor_position: () => "Cursor position",
    display_info: () => "Display info",
    health_check: () => "Health check",
  };

  const titleFn = Object.hasOwn(titles, action) ? titles[action] : undefined;
  if (!titleFn) return null;

  return {
    icon: iconEl,
    title: titleFn(input),
    subtitle: null,
    minimal: action === "screenshot" ? false : true,
  };
}

export function getToolPresentation(
  opts: Omit<ToolOpts, "metadata"> & { metadata: SessionMetadataSummary | null }
): ToolPresentation {
  if (opts.toolName.startsWith("mcp__")) {
    // Check for computer use tools first (action-specific presentation)
    const cuPresentation = getComputerUsePresentation(
      opts.toolName,
      opts.input
    );
    if (cuPresentation) return cuPresentation;

    return {
      icon: <PuzzleIcon className={DEFAULT_ICON_CLASS} />,
      title: formatMCPTitle(opts.toolName),
      subtitle: null,
      minimal: true,
    };
  }

  // An entry of the list alone, never what every object has under that name
  const known = Object.hasOwn(knownTools, opts.toolName)
    ? knownTools[opts.toolName]
    : undefined;
  if (known) {
    const minimal =
      typeof known.minimal === "function"
        ? known.minimal(opts)
        : (known.minimal ?? false);
    return {
      icon: known.icon(opts),
      title: known.title(opts),
      subtitle: known.subtitle ? known.subtitle(opts) : null,
      minimal,
    };
  }

  const filePath = getInputStringAny(opts.input, [
    "file_path",
    "path",
    "filePath",
    "file",
  ]);
  const command = getInputStringAny(opts.input, ["command", "cmd"]);
  const pattern = getInputStringAny(opts.input, ["pattern"]);
  const url = getInputStringAny(opts.input, ["url"]);
  const query = getInputStringAny(opts.input, ["query"]);

  const subtitle = filePath ?? command ?? pattern ?? url ?? query;

  return {
    icon: <WrenchIcon className={DEFAULT_ICON_CLASS} />,
    title: opts.toolName,
    subtitle: subtitle ? truncate(subtitle, 80) : null,
    minimal: true,
  };
}

/**
 * Per-tool icon accessor (#2991, S4/R4/KD2). Returns the same icon the full
 * `ToolCard` renders (`presentation.icon`), reusing the canonical name→icon
 * mapping (`getToolPresentation`) rather than a second registry — so the compact
 * tool row and the `ToolRunGroup` summary stay in lockstep with the full card.
 *
 * The icon depends only on the tool NAME for every tool except `CodexBash` /
 * computer-use, which return a sane default (`TerminalIcon` / `GlobeIcon`) for the
 * empty input passed here — so name (+ optional session metadata) is sufficient
 * for a compact row that has no tool input on hand.
 */
export function getToolIcon(
  toolName: string,
  metadata: SessionMetadataSummary | null = null
): ReactNode {
  return getToolPresentation({
    toolName,
    input: undefined,
    result: undefined,
    childrenCount: 0,
    description: null,
    metadata,
  }).icon;
}
