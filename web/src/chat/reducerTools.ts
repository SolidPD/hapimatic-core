// SPDX-License-Identifier: AGPL-3.0-only
import { scrubSecretTokens } from "@hapi/protocol";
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
        input: entry.arguments,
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
        },
      });
    }
  }

  const requests = agentState?.requests ?? null;
  if (requests) {
    for (const [id, request] of Object.entries(requests)) {
      if (map.has(id)) continue;
      const asked = request.arguments ?? null;
      map.set(id, {
        toolName: request.tool,
        input: request.arguments,
        permission: {
          id,
          status: "pending",
          createdAt: request.createdAt ?? null,
          hidesWords: asKept(asked) !== asked,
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

/** An input as the hub keeps it in a message: masked, or itself if whole. */
function asKept(input: unknown): unknown {
  const kept: unknown = JSON.parse(scrubSecretTokens(JSON.stringify(input)));
  return sameJson(kept, input) ? input : kept;
}

/**
 * A card shows the words of the call that it asks for (#7942): the request's,
 * where it carries any and they mean something else than the message's.
 */
export function wordsOfCall(
  call: { input: unknown; description: string | null; otherShape?: true },
  asked: unknown
): { input: unknown; description: string | null; changedByHook?: true } {
  const { input, description } = call;
  if (
    asked == null ||
    (call.otherShape && input != null) ||
    sameJson(asked, input) ||
    sameJson(asKept(asked), input)
  ) {
    return { input, description };
  }
  const kept = asKept(asked);
  const named = (kept as { description?: unknown }).description;
  return {
    input: kept,
    description: typeof named === "string" ? named : null,
    ...(input == null ? {} : { changedByHook: true }),
  };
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
