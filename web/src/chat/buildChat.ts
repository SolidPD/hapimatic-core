// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The build of a chat, with a wall around each card (#8047). Today's build runs
 * first and unchanged. Only when it throws, each card is built alone; one that
 * throws there gets a stand-in, and the chat is built once more. An error that
 * no card brings by itself still reaches the page's error view.
 */
import type { AgentState, DecryptedMessage } from "@/types/api";
import { normalizeDecryptedMessage } from "@/chat/normalize";
import { reduceChatBlocks } from "@/chat/reducer";
import { isChangeTitleToolName } from "@/chat/reducerTools";
import type {
  ChatBlock,
  NormalizedAgentContent,
  NormalizedMessage,
} from "@/chat/types";
import { noteResults } from "@/chat/waiting";
import {
  MESSAGE_NOT_SHOWN,
  nameOf,
  stepNotShown,
} from "@/components/ToolCard/NotShown";
import { keepFromAllow, reportNotShown } from "@/lib/notShownReport";

type Built = ReturnType<typeof reduceChatBlocks>;
type AgentMessage = Extract<NormalizedMessage, { role: "agent" }>;
type Requests = NonNullable<AgentState["requests"]>;
type EndedRequests = NonNullable<AgentState["completedRequests"]>;

/** What a read gives, or nothing where it throws. */
function read<T>(get: () => T): T | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

function readText(get: () => unknown): string | undefined {
  const value = read(get);
  return typeof value === "string" ? value : undefined;
}

function errorOf(run: () => void): { error: unknown } | null {
  try {
    run();
    return null;
  } catch (error) {
    return { error };
  }
}

/** A message that says only that one could not be shown. */
function bareMessage(source: { id: string; createdAt: number }): AgentMessage {
  const { id, createdAt } = source;
  return {
    id,
    localId: null,
    createdAt,
    role: "agent",
    isSidechain: false,
    content: [
      { type: "text", text: MESSAGE_NOT_SHOWN, uuid: id, parentUUID: null },
    ],
  };
}

/** One message as the chat reads it; one that cannot be read is a sentence. */
export function normalizeOne(
  message: DecryptedMessage
): NormalizedMessage | null {
  try {
    return normalizeDecryptedMessage(message);
  } catch (error) {
    reportNotShown({
      sessionId: null,
      card: message.id,
      place: "reading",
      error,
    });
    return bareMessage(message);
  }
}

/** The same object with other words; a field that cannot be read is left out. */
function withWords<T extends object>(value: T, words: Partial<T>): T {
  const copy: Partial<T> = {};
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (key in words) continue;
    const kept = read(() => value[key]);
    if (kept !== undefined) copy[key] = kept;
  }
  return { ...copy, ...words } as T;
}

/** The id of the call that a part belongs to, or nothing for a part of its own. */
function callOf(part: NormalizedAgentContent): string | null {
  const id =
    part.type === "tool-call"
      ? part.id
      : part.type === "tool-result"
        ? part.tool_use_id
        : null;
  if (id !== null && typeof id !== "string") throw new TypeError("no id");
  return id;
}

/** The stand-in of a line: its name, and of a `Task` what finds its steps. */
function lostLine(part: NormalizedAgentContent): NormalizedAgentContent {
  if (part.type !== "tool-call") return part;
  const name = readText(() => part.name) ?? "";
  const prompt = readText(() => (part.input as { prompt?: unknown }).prompt);
  return withWords(part, {
    // A title call without its title would be no card at all
    name: isChangeTitleToolName(name) ? "" : name,
    input: name === "Task" && prompt !== undefined ? { prompt } : null,
    description: null,
  });
}

/** The stand-in of a part that belongs to a lost call. */
function lostCallPart(part: NormalizedAgentContent): NormalizedAgentContent {
  if (part.type !== "tool-result") return lostLine(part);
  const answer = read(() => part.permissions && { ...part.permissions });
  return withWords(part, { content: null, permissions: answer });
}

/** The stand-in of a part that stands for itself: a sentence in its place. */
function lostPart(
  message: AgentMessage,
  part: NormalizedAgentContent
): NormalizedAgentContent {
  const type = read(() => part.type);
  const uuid = readText(() => (part as { uuid?: unknown }).uuid) ?? message.id;
  const parentUUID =
    readText(() => (part as { parentUUID?: unknown }).parentUUID) ?? null;
  if (type === "sidechain") {
    return { type, prompt: MESSAGE_NOT_SHOWN, uuid, parentUUID };
  }
  const isStep = type === "tool-call" || type === "tool-result";
  const name = read(() => (part as { name?: unknown }).name);
  return {
    type: type === "reasoning" ? type : "text",
    text: isStep ? stepNotShown(name) : MESSAGE_NOT_SHOWN,
    uuid,
    parentUUID,
  };
}

/** The message without what stands beside its words: they can still be whole. */
function withoutExtras(message: NormalizedMessage): NormalizedMessage {
  return withWords(message, {
    meta: undefined,
    usage: undefined,
    resultUsage: undefined,
    resultModelUsage: undefined,
  });
}

/** The message with a sentence for its words; its id and times stay. */
function withSentence(message: NormalizedMessage): NormalizedMessage {
  if (message.role === "user") {
    return withWords(message, {
      content: { type: "text", text: MESSAGE_NOT_SHOWN },
    });
  }
  if (message.role === "event") {
    return withWords(message, {
      content: { type: "message", message: MESSAGE_NOT_SHOWN },
    });
  }
  return withWords(message, bareMessage(message));
}

/** A message by itself; of an agent's only the frame, without its parts. */
function buildFrame(message: NormalizedMessage): void {
  const alone = { ...message, isSidechain: false };
  if (alone.role === "agent") {
    if (!Array.isArray(alone.content)) throw new TypeError("no parts");
    alone.content = bareMessage(message).content;
  }
  reduceChatBlocks([alone], null);
}

/** What stays of a message whose stand-in fails as well: its id and its side. */
function barest(message: NormalizedMessage): NormalizedMessage {
  const bare = bareMessage(message);
  if (message.role !== "user") return bare;
  const content = { type: "text", text: MESSAGE_NOT_SHOWN } as const;
  return { ...bare, role: "user", content };
}

type Asked = { waits?: Requests[string]; ended?: EndedRequests[string] };

/** Everything that one call's card is made of. */
type Call = { parts: AgentMessage[]; asked: Asked };

class Rebuild {
  private readonly calls = new Map<string, Call>();
  /** The lost calls, each with the name of its tool, as far as one is known. */
  private readonly lostCalls = new Map<string, string>();
  private readonly lostParts = new Map<string, NormalizedAgentContent>();
  private isFound = false;

  constructor(
    private messages: NormalizedMessage[],
    private readonly state: AgentState | null | undefined,
    private readonly sessionId: string
  ) {}

  /** The chat with a stand-in for each lost card; throws when none was found. */
  run(first: unknown): Built {
    this.messages = this.messages.map(message => this.tryFrame(message));
    this.messages.forEach((message, at) => {
      if (message.role !== "agent") return;
      message.content.forEach((_part, idx) => this.tryPart(message, at, idx));
    });
    this.collectRequests();
    for (const [id, call] of this.calls) this.tryCall(id, call);
    if (!this.isFound) throw first;
    const built = reduceChatBlocks(
      this.messages.map((message, at) => this.mended(message, at)),
      this.mendedState()
    );
    this.mark(built.blocks);
    return built;
  }

  private report(card: string, error: unknown, tool?: unknown): void {
    this.isFound = true;
    const { sessionId } = this;
    const place = "building";
    reportNotShown({ sessionId, card, place, tool: nameOf(tool), error });
  }

  /** The message itself, or the first stand-in that can be built. */
  private tryFrame(message: NormalizedMessage): NormalizedMessage {
    const failed = errorOf(() => buildFrame(message));
    if (!failed) return message;
    this.report(message.id, failed.error);
    for (const mend of [withoutExtras, withSentence]) {
      const standIn = mend(message);
      if (!errorOf(() => buildFrame(standIn))) return standIn;
    }
    return barest(message);
  }

  private tryPart(message: AgentMessage, at: number, idx: number): void {
    const part = message.content[idx];
    const alone = { ...message, isSidechain: false, content: [part] };
    const failed = errorOf(() => {
      const id = callOf(part);
      if (id === null) reduceChatBlocks([alone], null);
      else this.callFor(id).parts.push(alone);
    });
    if (!failed) return;
    this.report(`${message.id}:${idx}`, failed.error);
    this.lostParts.set(`${at}:${idx}`, lostPart(message, part));
  }

  private callFor(id: string): Call {
    const known = this.calls.get(id) ?? { parts: [], asked: {} };
    this.calls.set(id, known);
    return known;
  }

  /** By their keys: an empty request is a lost card and no error of this walk. */
  private collectRequests(): void {
    const { requests, completedRequests } = this.state ?? {};
    for (const id of Object.keys(completedRequests ?? {})) {
      this.callFor(id).asked.ended = read(() => completedRequests![id]);
    }
    for (const id of Object.keys(requests ?? {})) {
      this.callFor(id).asked.waits = read(() => requests![id]);
    }
  }

  private tryCall(id: string, { parts, asked }: Call): void {
    const failed = errorOf(() => {
      const requests = "waits" in asked ? { [id]: asked.waits! } : null;
      const completedRequests =
        "ended" in asked ? { [id]: asked.ended! } : null;
      reduceChatBlocks(parts, { requests, completedRequests });
    });
    if (!failed) return;
    const line = parts
      .map(({ content: [part] }) => part)
      .find(part => part.type === "tool-call");
    const tool =
      readText(() => line?.name) ??
      readText(() => (asked.waits ?? asked.ended)?.tool) ??
      "";
    this.lostCalls.set(id, tool);
    this.report(id, failed.error, tool);
    if (!("waits" in asked)) return;
    keepFromAllow(this.sessionId, { id, createdAt: timeOf(asked.waits) });
  }

  private mended(message: NormalizedMessage, at: number): NormalizedMessage {
    if (message.role !== "agent") return message;
    let isWhole = true;
    const content = message.content.map((part, idx) => {
      const own = this.lostParts.get(`${at}:${idx}`);
      const id = own ? null : callOf(part);
      if (!own && (id === null || !this.lostCalls.has(id))) return part;
      isWhole = false;
      return own ?? lostCallPart(part);
    });
    return isWhole ? message : { ...message, content };
  }

  /** In the order of the session's state, because the cards follow it. */
  private mendedState(): AgentState | null {
    if (!this.state) return null;
    const requests: Requests = {};
    const completedRequests: EndedRequests = {};
    for (const id of Object.keys(this.state.completedRequests ?? {})) {
      const { ended } = this.callFor(id).asked;
      const own = this.lostCalls.has(id) ? lostEnded(ended) : ended;
      if (own) completedRequests[id] = own;
    }
    for (const id of Object.keys(this.state.requests ?? {})) {
      const { waits } = this.callFor(id).asked;
      requests[id] = this.lostCalls.has(id) ? lostWaiting(waits) : waits!;
    }
    return { requests, completedRequests };
  }

  /** The cards of the lost calls say so; the drawing draws a sentence there. */
  private mark(blocks: ChatBlock[]): void {
    for (const block of blocks) {
      if (block.kind !== "tool-call") continue;
      const { tool } = block;
      const id = tool.permission?.askedAgain ? tool.permission.id : tool.id;
      const name = this.lostCalls.get(id);
      if (name !== undefined) Object.assign(tool, { name, notShown: true });
      this.mark(block.children);
    }
  }
}

function timeOf(request: unknown): number | null {
  const time = read(() => (request as { createdAt?: unknown }).createdAt);
  return typeof time === "number" ? time : null;
}

/** A waiting request without its words. */
function lostWaiting(waits: Requests[string] | undefined): Requests[string] {
  const tool = readText(() => waits?.tool) ?? "";
  return { tool, arguments: null, createdAt: timeOf(waits) };
}

/** An ended request without its words, or nothing when its end is unknown. */
function lostEnded(
  ended: EndedRequests[string] | undefined
): EndedRequests[string] | null {
  const status = read(() => ended?.status);
  if (!status) return null;
  const completedAt = read(() => ended?.completedAt);
  return {
    tool: readText(() => ended?.tool) ?? "",
    arguments: null,
    createdAt: timeOf(ended),
    completedAt: typeof completedAt === "number" ? completedAt : null,
    status,
  };
}

/** The blocks of a chat, as `reduceChatBlocks` gives them. */
export function buildChatBlocks(
  messages: NormalizedMessage[],
  state: AgentState | null | undefined,
  sessionId: string
): Built {
  let built: Built;
  try {
    built = reduceChatBlocks(messages, state);
  } catch (error) {
    built = new Rebuild(messages, state, sessionId).run(error);
  }
  noteResults(built.blocks, messages);
  return built;
}
