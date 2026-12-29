// SPDX-License-Identifier: AGPL-3.0-only
import { MCP_ELICITATION_TOOL, scrubSecretTokens } from "@hapi/protocol";
import { isObject } from "@/chat/normalizeUtils";
import type { AgentState } from "@/types/api";
import type {
  ChatBlock,
  ChatToolCall,
  NormalizedMessage,
  ToolCallBlock,
  ToolPermission,
} from "@/chat/types";

export type PermissionEntry = {
  toolName: string;
  input: unknown;
  permission: ToolPermission;
};

export function getPermissions(
  agentState: AgentState | null | undefined
): Map<string, PermissionEntry> {
  const map = new Map<string, PermissionEntry>();

  const completed = agentState?.completedRequests ?? null;
  if (completed) {
    for (const [id, entry] of Object.entries(completed)) {
      map.set(id, {
        toolName: entry.tool,
        input: bounded(entry.arguments, entry.tool),
        permission: {
          id,
          status: entry.status,
          reason: entry.reason ?? undefined,
          mode: entry.mode ?? undefined,
          decision: entry.decision ?? undefined,
          allowedTools: entry.allowTools,
          answers: entry.answers,
          createdAt: entry.createdAt ?? null,
          completedAt: entry.completedAt ?? null,
          askedKeys: keysOf(entry.arguments),
        },
      });
    }
  }

  const requests = agentState?.requests ?? null;
  if (requests) {
    for (const [requestId, request] of Object.entries(requests)) {
      // An id can be asked again after its request ended (#7975): while the new
      // one waits it has a card of its own, and the finished one keeps its card.
      const ended = map.get(requestId)?.permission;
      const time = request.createdAt ?? null;
      const askedAgain = !!ended && time !== null && time !== ended.createdAt;
      const id = askedAgain ? `${requestId}@${time}` : requestId;
      if (map.has(id)) continue;
      const asked = bounded(request.arguments, request.tool) ?? null;
      map.set(id, {
        toolName: request.tool,
        input: bounded(request.arguments, request.tool),
        permission: {
          id: requestId,
          askedAgain,
          status: "pending",
          createdAt: request.createdAt ?? null,
          hidesWords: hidesAny(request.tool, asked),
          askedKeys: keysOf(asked),
        },
      });
    }
  }

  return map;
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isObject(left) || !isObject(right)) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(key => key in right && sameJson(left[key], right[key]))
  );
}

/** The work on an input is done once, because each new line reads every card. */
const keptInputs = new WeakMap<object, unknown>();

/** An input as the hub keeps it in a message: masked, or itself if whole. */
function asKept(input: unknown): unknown {
  const known = isObject(input) ? keptInputs.get(input) : undefined;
  if (known !== undefined) return known;
  const json = JSON.stringify(input);
  const masked = scrubSecretTokens(json);
  const result: unknown = masked === json ? input : JSON.parse(masked);
  if (isObject(input)) keptInputs.set(input, result);
  return result;
}

/** Levels that a phone's stack bears, those that stay of a deeper input. */
const [DEEPEST, SHOWN, NOTE] = [500, 50, "A part cannot be shown"];

function cutAt(value: unknown, levels: number): unknown {
  if (!isObject(value)) return value;
  if (levels === 0) return NOTE;
  const entries = Object.entries(value).map(
    ([key, item]) => [key, cutAt(item, levels - 1)] as const
  );
  if (entries.every(([key, item]) => item === value[key])) return value;
  const copy = Object.fromEntries(entries);
  return Array.isArray(value) ? Object.values(copy) : copy;
}

/** What stands for each input: the work is done once, not at each new line. */
const bounds = new WeakMap<object, unknown>();
/** Those that were cut: their cards say that a part is hidden. */
const shortened = new WeakSet<object>();

/** An input that the walks of its card read to the end (#7963). */
export function bounded(input: unknown, tool: string): unknown {
  if (!isObject(input)) return input;
  if (!bounds.has(input)) {
    const isWhole = cutAt(input, DEEPEST) === input;
    bounds.set(input, isWhole ? input : maskTexts(tool, cutAt(input, SHOWN)));
    if (!isWhole) shortened.add(bounds.get(input) as object);
  }
  return bounds.get(input);
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  isObject(value) && !Array.isArray(value);

/** Whether the place at the end of these keys holds a path. */
type IsPath = (trail: readonly string[]) => boolean;

const CODEX_ACCESS = ["permissions", "additionalPermissions"];
const isCodexPath: IsPath = ([first = "", second = "", ...deeper]) =>
  second === ""
    ? first === "cwd" || first === "grant_root"
    : first === "changes"
      ? deeper.at(-1) === "move_path"
      : CODEX_ACCESS.includes(first) &&
        /^file_?system$/i.test(second) &&
        (["read", "write"].includes(deeper[0] ?? "") ||
          deeper.at(-1) === "path");

/**
 * A question's own words as a card may show them (#7963): each text masked by
 * itself, as the hub masks a line. Never a key, and of Codex no path, because
 * two files must not become one. The value itself when nothing is hidden.
 */
export function maskTexts(tool: string, asked: unknown): unknown {
  const isPath: IsPath = tool.startsWith("Codex") ? isCodexPath : () => false;
  const mask = (value: unknown, trail: readonly string[]): unknown => {
    if (typeof value === "string") {
      return isPath(trail) ? value : scrubSecretTokens(value);
    }
    if (!isObject(value)) return value;
    const entries = Object.entries(value).map(
      ([key, item]) => [key, mask(item, [...trail, key])] as const
    );
    if (entries.every(([key, item]) => item === value[key])) return value;
    return Array.isArray(value)
      ? entries.map(([, item]) => item)
      : Object.fromEntries(entries);
  };
  try {
    return mask(asked, []);
  } catch {
    // Nested too deep for a walk; the way of the hub bears more
    return asKept(asked);
  }
}

const isEmpty = (value: unknown): boolean =>
  value == null ||
  value === "" ||
  (isObject(value) && Object.keys(value).length === 0);

/**
 * The words of another agent's question over those of the line of its step
 * (#7963). The line's word stays where the question has none, or the same.
 */
function joinAsked(tool: string, line: Fields, asked: Fields): Fields {
  const masked = maskTexts(tool, asked) as Fields;
  const { command } = asked;
  const isOther =
    !isEmpty(command) &&
    !isEmpty(line.command) &&
    !sameJson(asKept(command), line.command);
  // A question about another command: what the line says is of that one
  if (isOther) return masked;
  const joined = new Map(Object.entries(line));
  for (const [key, own] of Object.entries(asked)) {
    if (joined.has(key)) {
      if (isEmpty(own)) continue;
      const said = joined.get(key);
      // A path is the question's, because the line's is masked
      const hasPath =
        isCodexPath([key]) || ["changes", ...CODEX_ACCESS].includes(key);
      const same = hasPath ? own : asKept(own);
      if (sameJson(same, said)) continue;
    }
    joined.set(key, masked[key]);
  }
  const result = Object.fromEntries(joined);
  return sameJson(result, line) ? line : result;
}

/** The last join of each line, so that its card is not drawn anew. */
const joins = new WeakMap<Fields, { asked: Fields; joined: Fields }>();

function joinedOnce(tool: string, line: Fields, asked: Fields): Fields {
  const last = joins.get(line);
  if (last?.asked === asked) return last.joined;
  const fresh = joinAsked(tool, line, asked);
  const joined = last && sameJson(last.joined, fresh) ? last.joined : fresh;
  const isCut = shortened.has(line) || shortened.has(asked);
  if (isCut && JSON.stringify(joined).includes(NOTE)) shortened.add(joined);
  joins.set(line, { asked, joined });
  return joined;
}

/**
 * A card shows the words of the call that it asks for (#7942): the request's,
 * where it carries any and they mean something else than the message's.
 */
export function wordsOfCall(
  call: {
    name: string;
    input: unknown;
    description: string | null;
    otherShape?: true;
  },
  asked: unknown
): { input: unknown; description: string | null; changedByHook?: true } {
  const { description } = call;
  const input = bounded(call.input, call.name);
  if (call.otherShape && input != null) {
    if (!isFields(input) || !isFields(asked)) return { input, description };
    return { input: joinedOnce(call.name, input, asked), description };
  }
  if (
    asked == null ||
    sameJson(asked, input) ||
    sameJson(asKept(asked), input)
  ) {
    return { input, description };
  }
  const kept = call.otherShape ? maskTexts(call.name, asked) : asKept(asked);
  // The masked copy of a question that was cut is cut as well
  if (shortened.has(asked as object)) shortened.add(kept as object);
  const named = (kept as { description?: unknown }).description;
  return {
    input: kept,
    description: typeof named === "string" ? named : null,
    ...(input == null ? {} : { changedByHook: true }),
  };
}

/**
 * The cards that stay as they are before their step has come (#8160): what they
 * send is made of the words on the card. A question, an MCP server's form, and
 * our own form for a key.
 */
const ANSWERS_WITH_ITS_WORDS: readonly string[] = [
  "AskUserQuestion",
  "ask_user_question",
  MCP_ELICITATION_TOOL,
  "mcp__hapi__register_service_key",
  "hapi__register_service_key",
];

/**
 * The card of a request that waits before its step has come (#8160): the words
 * that it will have with its step, by the same rule, as if the line held the
 * request's own words.
 */
export function wordsBeforeStep({
  toolName,
  input,
  permission,
}: PermissionEntry): Pick<PermissionEntry, "input" | "permission"> & {
  description: string | null;
} {
  if (ANSWERS_WITH_ITS_WORDS.includes(toolName)) {
    const asBefore = { ...permission, hidesWords: false };
    return { input, description: null, permission: asBefore };
  }
  const line = asKept(input);
  const named = isFields(line) ? line.description : null;
  // Only Claude's line has a description of its own
  const isCodex = toolName.startsWith("Codex");
  const call = {
    name: toolName,
    input: line,
    description: !isCodex && typeof named === "string" ? named : null,
    ...(isCodex ? { otherShape: true as const } : {}),
  };
  const words = wordsOfCall(call, input);
  // A yes for the session names the request's own command, never the masked one
  const isWhole = words.input === input;
  return {
    ...words,
    permission: isWhole ? permission : { ...permission, asked: input },
  };
}

/**
 * A tool's name as the page draws it while its request waits (#8160): Gemini
 * and OpenCode name a tool by a title. The name itself stays the request's,
 * because an answer can name it.
 */
export function drawnNameOf({ name, permission }: ChatToolCall): string {
  return permission?.status === "pending" ? scrubSecretTokens(name) : name;
}

const keysOf = (asked: unknown): string[] =>
  isFields(asked) ? Object.keys(asked) : [];

/** Whether the card of a question that waits masks a part of its words. */
function hidesAny(tool: string, asked: unknown): boolean {
  if (shortened.has(asked as object)) return true;
  if (asKept(asked) === asked) return false;
  return !tool.startsWith("Codex") || maskTexts(tool, asked) !== asked;
}

export function ensureToolBlock(
  blocks: ChatBlock[],
  toolBlocksById: Map<string, ToolCallBlock>,
  id: string,
  seed: {
    createdAt: number;
    localId: string | null;
    meta?: unknown;
    name: string;
    input: unknown;
    description: string | null;
    changedByHook?: true;
    permission?: ToolPermission;
  }
): ToolCallBlock {
  const existing = toolBlocksById.get(id);
  if (seed.permission) {
    const isCut = shortened.has((seed.input ?? existing?.tool.input) as object);
    const hidesWords = isCut || seed.permission.hidesWords;
    seed = { ...seed, permission: { ...seed.permission, hidesWords } };
  }
  if (existing) {
    const isPlaceholderToolName = (name: string): boolean => {
      const normalized = name.trim().toLowerCase();
      return (
        normalized === "" || normalized === "tool" || normalized === "unknown"
      );
    };

    // Preserve earliest createdAt for stable ordering.
    if (seed.createdAt < existing.createdAt) {
      existing.createdAt = seed.createdAt;
      existing.tool.createdAt = seed.createdAt;
    }
    if (seed.permission) {
      existing.tool.permission = {
        ...existing.tool.permission,
        ...seed.permission,
      };
      // Update tool state based on permission status changes
      if (seed.permission.status === "pending") {
        if (existing.tool.state === "running") {
          existing.tool.state = "pending";
        }
      } else if (seed.permission.status === "approved") {
        // When permission is approved, mark tool as completed
        // This handles AskUserQuestion and other permission-based tools
        if (existing.tool.state !== "completed") {
          existing.tool.state = "completed";
          existing.tool.completedAt = seed.permission.completedAt ?? Date.now();
        }
      } else if (
        seed.permission.status === "denied" ||
        seed.permission.status === "canceled"
      ) {
        // When permission is denied/canceled, mark tool as error
        if (existing.tool.state !== "error") {
          existing.tool.state = "error";
          existing.tool.completedAt = seed.permission.completedAt ?? Date.now();
        }
      }
    }
    if (
      seed.name &&
      (!isPlaceholderToolName(seed.name) ||
        isPlaceholderToolName(existing.tool.name))
    ) {
      existing.tool.name = seed.name;
    }
    if (seed.input !== null && seed.input !== undefined) {
      existing.tool.input = seed.input;
    }
    if (seed.description !== null) {
      existing.tool.description = seed.description;
    }
    if (seed.changedByHook) existing.tool.changedByHook = true;
    return existing;
  }

  const initialState: ChatToolCall["state"] =
    seed.permission?.status === "pending"
      ? "pending"
      : seed.permission?.status === "denied" ||
          seed.permission?.status === "canceled"
        ? "error"
        : "running";

  const tool: ChatToolCall = {
    id,
    name: seed.name,
    state: initialState,
    input: seed.input,
    createdAt: seed.createdAt,
    startedAt: initialState === "running" ? seed.createdAt : null,
    completedAt: null,
    description: seed.description,
    ...(seed.changedByHook ? { changedByHook: true } : {}),
    permission: seed.permission,
  };

  const block: ToolCallBlock = {
    kind: "tool-call",
    id,
    localId: seed.localId,
    createdAt: seed.createdAt,
    tool,
    children: [],
    meta: seed.meta,
  };

  toolBlocksById.set(id, block);
  blocks.push(block);
  return block;
}

/**
 * The card of a request that waits under the id of a step that has ended (#8160)
 * is the one before a step: with nothing that the ended one said or gave.
 */
export function leaveEndedStep(block: ToolCallBlock, asked?: PermissionEntry) {
  const waits = (one: ToolCallBlock): boolean =>
    one.tool.permission?.status === "pending";
  if (!asked || !waits(block) || block.tool.completedAt === null) return;
  const own = { ...block, name: asked.toolName, ...wordsBeforeStep(asked) };
  block.tool = ensureToolBlock([], new Map(), block.id, own).tool;
  block.children = block.children.filter(
    child => child.kind === "tool-call" && waits(child)
  );
}

export function collectToolIdsFromMessages(
  messages: NormalizedMessage[]
): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "agent") continue;
    for (const content of msg.content) {
      if (content.type === "tool-call") {
        ids.add(content.id);
      } else if (content.type === "tool-result") {
        ids.add(content.tool_use_id);
      }
    }
  }
  return ids;
}

export function isChangeTitleToolName(name: string): boolean {
  return name === "mcp__hapi__change_title" || name === "hapi__change_title";
}

export function extractTitleFromChangeTitleInput(
  input: unknown
): string | null {
  if (!input || typeof input !== "object") return null;
  const title = (input as { title?: unknown }).title;
  return typeof title === "string" && title.trim().length > 0
    ? title.trim()
    : null;
}

export function collectTitleChanges(
  messages: NormalizedMessage[]
): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "agent") continue;
    for (const content of msg.content) {
      if (content.type !== "tool-call") continue;
      if (!isChangeTitleToolName(content.name)) continue;
      const title = extractTitleFromChangeTitleInput(content.input);
      if (!title) continue;
      map.set(content.id, title);
    }
  }
  return map;
}
