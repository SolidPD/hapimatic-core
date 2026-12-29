// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The greatest size of one websocket message to the hub, and what a session or
 * the daemon sends in the place of a message that would pass it (#7897).
 *
 * Above the limit Bun closes the connection by itself, with no text: the
 * message is lost, and so is every other request that was open on it. The hub
 * cannot answer such a message, so the sender measures before it sends.
 *
 * Why 16 MiB:
 * - It is what always held (Bun's own default), so a hub and a session of
 *   different versions agree without asking each other.
 * - Memory: ten such messages at once take the hub up to about 1 GB (measured on
 *   a laptop). One of 220 MB would take about 1.4 GB (worked out).
 * - Nothing on an ordinary day comes near it.
 * - Bun takes a message in before the hub knows who sends it.
 *
 * It holds for every websocket of the hub, because `Bun.serve` has one setting
 * for all of them. Plain HTTP has a limit of its own (server/src/socket/server.ts).
 */
export const SOCKET_MESSAGE_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * What the state of a session may take. The rest is for the frame around it:
 * the event's name, the session's id, the version and the request's number,
 * 135 bytes at most. A chat line has a smaller frame, and its sender names the
 * real size, because a line in this strip arrived before #7897.
 */
export const SOCKET_SEND_LIMIT_BYTES = SOCKET_MESSAGE_LIMIT_BYTES - 256;

/**
 * What an answer may take. Its frame is `43/cli,`, the request's number and
 * `[]`. The hub picks the number, so the longest one counts (16 digits): of the
 * answers that would arrive, only one in the last 15 bytes can be refused.
 */
const ANSWER_LIMIT_BYTES = SOCKET_MESSAGE_LIMIT_BYTES - 25;

const LIMIT_TEXT = `the limit is ${SOCKET_MESSAGE_LIMIT_BYTES / 1024 / 1024} MB`;

const inMb = (bytes: number): string =>
  `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * The bytes of a text in UTF-8. `asString`: of a JSON text that is packed as a
 * JSON string once more, where each quote and each backslash takes one more (it
 * holds no other character that is escaped). Counted, because a copy to measure
 * would take the memory once more.
 */
function countBytes(text: string, asString = false): number {
  let bytes = asString ? 2 : 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += asString && (code === 34 || code === 92) ? 2 : 1;
    else if (code < 0x800 || (code & 0xf800) === 0xd800) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

/** The size of a JSON text on the wire when it is over `most`, else undefined. */
function bytesOverLimit(
  json: string,
  most: number,
  asString?: boolean
): number | undefined {
  // No character takes more than three bytes: most texts need no count.
  if (json.length * 3 <= most) return undefined;
  const bytes = countBytes(json, asString);
  return bytes > most ? bytes : undefined;
}

/**
 * The JSON of a value that is over `most`, with its size; undefined when it
 * fits, and when it cannot be turned into JSON (it then goes out as before).
 */
function measure(
  value: unknown,
  most: number
): { json: string; bytes: number } | undefined {
  let json: string | undefined;
  try {
    json = JSON.stringify(value) as string | undefined;
  } catch {
    return undefined;
  }
  const bytes = json && bytesOverLimit(json, most);
  return json && bytes ? { json, bytes } : undefined;
}

/**
 * The answer to a request, as the JSON text that is sent. One over the limit
 * becomes a refusal that names the size and the limit. The refusal carries both
 * forms that are read: `success` with `error` by the page, `type` with
 * `errorMessage` by the hub. An answer is packed as JSON twice, so the size
 * that counts is the one after the second time.
 */
export function fitRpcAnswer<T extends string | undefined>(
  json: T
): { json: T | string; refusedBytes?: number } {
  const bytes = json && bytesOverLimit(json, ANSWER_LIMIT_BYTES, true);
  if (!bytes) return { json };
  const text = `The answer is too large to send (${inMb(bytes)}, ${LIMIT_TEXT}). Ask for less.`;
  return {
    json: JSON.stringify({
      success: false,
      error: text,
      type: "error",
      errorMessage: text,
      code: "answer_too_large",
      bytes,
      limit: SOCKET_MESSAGE_LIMIT_BYTES,
    }),
    refusedBytes: bytes,
  };
}

/** What the chat shows in the place of a line that `fitChatContent` gives up. */
export function chatLineTooLarge(bytes: number): string {
  return `One line of this chat was too large to show (${inMb(bytes)}, ${LIMIT_TEXT}).`;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NOTE_START = "[Left out by Hapimatic: ";
const NOTE_END = ", too large to send to the page]";

function note(leftOut: unknown): string {
  const bytes = countBytes(
    typeof leftOut === "string" ? leftOut : JSON.stringify(leftOut)
  );
  const size =
    bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : inMb(bytes);
  return `${NOTE_START}${size}${NOTE_END}`;
}

/** Whether a text is, as a whole, the note that stands for one left out (#7963). */
export function isLeftOutNote(text: string): boolean {
  return (
    text.startsWith(NOTE_START) &&
    text.endsWith(NOTE_END) &&
    /^\d+(\.\d+)? [KM]B$/.test(text.slice(NOTE_START.length, -NOTE_END.length))
  );
}

/** The data of a picture or a document, in Claude's form or in that of Codex tools. */
function pictureData(value: Fields): unknown {
  if (value.type !== "image" && value.type !== "document") return undefined;
  if (isFields(value.source)) return value.source.data;
  return "mimeType" in value ? value.data : undefined;
}

/**
 * Put a note in the place of every text longer than `longest`, in a copy that
 * is ours. `kept` is passed over. A picture becomes a text as a whole, so that
 * no broken picture is drawn.
 */
function leaveOutTexts(
  value: unknown,
  longest: number,
  kept: ReadonlySet<unknown>
): unknown {
  if (typeof value === "string") {
    return value.length > longest ? note(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => leaveOutTexts(item, longest, kept));
  }
  if (!isFields(value) || kept.has(value)) return value;
  const picture = pictureData(value);
  if (typeof picture === "string" && picture.length > longest) {
    return { type: "text", text: note(picture) };
  }
  for (const [key, item] of Object.entries(value)) {
    value[key] = leaveOutTexts(item, longest, kept);
  }
  return value;
}

/** Put a note in the place of a tool's whole answer; its card still closes. */
function leaveOutToolAnswers(value: unknown): void {
  if (Array.isArray(value)) value.forEach(leaveOutToolAnswers);
  if (!isFields(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const isAnswer =
      key === "toolUseResult" ||
      (key === "content" && value.type === "tool_result") ||
      (key === "output" && value.type === "tool-call-result");
    if (!isAnswer) leaveOutToolAnswers(item);
    else if (JSON.stringify(item).length > 1024) value[key] = note(item);
  }
}

/**
 * The texts that a person typed in a line of Claude's `user` kind that is a
 * list (typed text beside pasted pictures). A tool's answer has the same outer
 * form, but its own element (`tool_result`).
 */
function typedTexts(content: unknown): ReadonlySet<unknown> {
  const data = isFields(content) ? content.data : undefined;
  const message =
    isFields(data) && data.type === "user" ? data.message : undefined;
  const blocks = isFields(message) ? message.content : undefined;
  return new Set(
    Array.isArray(blocks)
      ? blocks.filter(block => isFields(block) && block.type === "text")
      : []
  );
}

/**
 * One line of the chat. `most` is the limit less the line's own frame. A line
 * over it is copied without its largest texts; ids, kinds and figures stay.
 * `content` is null when that does not help, and the caller then says so in the
 * chat (`chatLineTooLarge`). `bytes` is given for every line over `most`.
 *
 * A person's own words are never shortened. A line they typed (`role: "user"`),
 * and an event, which can quote them, goes whole or not at all. What they typed
 * into a question or as the reason of a refusal is part of a tool's answer here;
 * when they did so in a card on the page, the state holds it, whole.
 */
export function fitChatContent<T>(
  content: T,
  most = SOCKET_SEND_LIMIT_BYTES
): { content: T | null; bytes?: number } {
  const over = measure(content, most);
  if (!over) return { content };
  const { bytes } = over;
  let copy = JSON.parse(over.json) as unknown;
  const line = isFields(copy) ? copy : {};
  const inner = isFields(line.content) ? line.content : {};
  if (line.role === "user" || inner.type === "event") {
    return { content: null, bytes };
  }
  const kept = typedTexts(inner);
  for (const longest of [65_536, 1024]) {
    copy = leaveOutTexts(copy, longest, kept);
    if (!measure(copy, most)) return { content: copy as T, bytes };
  }
  leaveOutToolAnswers(copy);
  return { content: measure(copy, most) ? null : (copy as T), bytes };
}

/**
 * The state of a session, with every permission request. Over the limit, the
 * answered requests lose what they asked for, at first where that is long (a
 * finished card has it from its chat line; a short one can be the only copy).
 * All at once, so that the next change is small again. It becomes null and not a
 * note, because the page would show a note in the place of the card's own text.
 * `answers` (what a person typed) and `reason` stay: a state that is over the
 * limit by them alone goes out as it is, as in v1.11.0.
 */
export function fitAgentState<
  T extends {
    completedRequests?: Record<string, { arguments?: unknown }> | null;
  },
>(state: T): { state: T; bytes?: number } {
  const over = measure(state, SOCKET_SEND_LIMIT_BYTES);
  if (!over) return { state };
  for (const longest of [1024, 0]) {
    const shorter = {
      ...state,
      completedRequests: Object.fromEntries(
        Object.entries(state.completedRequests ?? {}).map(([id, request]) => [
          id,
          JSON.stringify(request.arguments ?? null).length > longest
            ? { ...request, arguments: null }
            : request,
        ])
      ),
    };
    if (!measure(shorter, SOCKET_SEND_LIMIT_BYTES)) {
      return { state: shorter, bytes: over.bytes };
    }
  }
  // WAITING FOR THE OPERATOR'S ANSWER (#7897): what a card shows when a request that still waits is over the limit by itself. His answer goes in here; until then the state goes out as it is, as in v1.11.0.
  return { state };
}
