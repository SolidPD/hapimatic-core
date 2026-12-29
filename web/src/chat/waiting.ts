// SPDX-License-Identifier: AGPL-3.0-only
import type {
  ChatBlock,
  NormalizedMessage,
  ToolCallBlock,
  ToolPermission,
} from "@/chat/types";
import { isWaiting, waitingIn } from "@/components/ToolCard/NotShown";

/** The requests that still wait although the step under their id has a result. */
const withResult = new WeakSet<ToolPermission>();

export function hasResult(permission: ToolPermission): boolean {
  return withResult.has(permission);
}

/** The steps that this message ends; none for one that cannot be read. */
function endedBy(message: NormalizedMessage): string[] {
  try {
    if (message.role !== "agent") return [];
    return message.content.flatMap(part =>
      part.type === "tool-result" ? [part.tool_use_id] : []
    );
  } catch {
    return [];
  }
}

/**
 * Notes each request whose step has a result (#8061): a tap on it answers
 * whatever waits under its id by then, so no closed part opens for it.
 */
export function noteResults(
  blocks: readonly ChatBlock[],
  messages: readonly NormalizedMessage[]
): void {
  const waiting = waitingIn(blocks);
  if (waiting.length === 0) return;
  const ended = new Set(messages.flatMap(endedBy));
  for (const { tool } of waiting) {
    const { permission } = tool;
    if (permission && ended.has(permission.id)) withResult.add(permission);
  }
}

function isEnded(block: ChatBlock): boolean {
  if (!isWaiting(block)) return false;
  const { permission } = block.tool;
  return permission !== undefined && hasResult(permission);
}

/**
 * What is brought out of a closed part (#8061): every waiting request below
 * these blocks whose step has no result yet, at any depth, without one that
 * belongs to another one here: whoever draws the outer card draws the inner one.
 */
export function outermostWaitingIn(
  blocks: readonly ChatBlock[]
): ToolCallBlock[] {
  return blocks.flatMap(block => {
    if (block?.kind !== "tool-call") return [];
    return isWaiting(block) && !isEnded(block)
      ? [withoutEnded(block)]
      : outermostWaitingIn(block.children);
  });
}

/** The same block without the ended ones below it: they stay in the closed part. */
export function withoutEnded<T extends ChatBlock>(block: T): T {
  if (block.kind !== "tool-call") return block;
  const { children } = block;
  const left = children.flatMap(child =>
    isEnded(child) ? outermostWaitingIn([child]) : [withoutEnded(child)]
  );
  const isSame =
    left.length === children.length && left.every((c, i) => c === children[i]);
  return isSame ? block : { ...block, children: left };
}
