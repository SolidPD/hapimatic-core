// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7774: the readers of `BackgroundAgentTracker`. Each takes a line, a message or
 * a file of Claude Code and says what stands in it; none holds state but the walk
 * that remembers where a pass stopped (#7918). They stand
 * apart from the tracker because it is at the 1,500 lines that lint allows.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  foldSessionTokenUsage,
  type TokenUsageRow,
} from "@hapi/protocol/tokenUsageAggregation";

export type BackgroundAgentStatus = "running" | "done" | "error";

/**
 * SDK `task_type` strings that name a background **Bash shell**, not an agent —
 * excluded from the count (R6 / DD17). PINNED from a live Claude Code 2.1.287
 * remote session (#4383 Task 8 / V4): a background Bash shell's `task_started`
 * carries `task_type:"local_bash"` and a background Agent's carries
 * `task_type:"local_agent"`. The earlier `["bash","shell"]` guess MISSED
 * `local_bash` and counted the shell — caught by the V4 live run. `bash`/`shell`
 * are kept as defensive aliases. The disk-check discriminator
 * (`agent-<id>.meta.json` existence) remains the authoritative LOCAL-mode guard.
 */
export const SHELL_TASK_TYPES = new Set<string>([
  "local_bash",
  "bash",
  "shell",
]);

/**
 * Generic SDK `task_type` values that are NOT a user-meaningful agent name — a
 * background Agent's `task_started` reports the generic `local_agent`, while the
 * Agent tool_use carries the real `subagent_type` (e.g. "Explore"). The tracker
 * prefers the specific subagent_type over a generic type for display (#4383 V4).
 */
const GENERIC_AGENT_TYPES = new Set<string>([
  "local_agent",
  "remote_agent",
  "agent",
  "",
]);

/** Prefer a specific agent type (subagent_type) over a generic one. */
export function betterAgentType(
  current: string,
  incoming: string | undefined
): string {
  if (!incoming) return current;
  if (GENERIC_AGENT_TYPES.has(current) && !GENERIC_AGENT_TYPES.has(incoming))
    return incoming;
  return current || incoming;
}

export type Rec = Record<string, unknown>;

export function asRec(v: unknown): Rec | undefined {
  return typeof v === "object" && v !== null ? (v as Rec) : undefined;
}

export function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** Parse an ISO-8601 string or epoch-ms number to epoch ms, else undefined. */
export function parseTs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/** Extract `agentId: <id>` from a launch tool_result's text. */
export function parseAgentIdFromResult(text: string): string | undefined {
  const m = text.match(/agentId:\s*"?([A-Za-z0-9_-]+)"?/);
  return m ? m[1] : undefined;
}

/** Extract a background Bash shell's id from its launch tool_result text
 *  (`Command running in background with ID: <id>`). #4388 Task 5. */
function parseShellIdFromResult(text: string): string | undefined {
  const m = text.match(
    /Command running in background with ID:\s*"?([A-Za-z0-9_-]+)"?/
  );
  return m ? m[1] : undefined;
}

/** #7774 (R6): the id of a command that moved to the background while it ran, from
 *  Claude Code's own sentence at the BEGINNING of its result
 *  (`Command … was moved to the background (ID: <id>)`). */
function parseMovedShellId(text: string): string | undefined {
  return text.match(
    /^Command [^\n(]{0,120}moved to the background \(ID: ([A-Za-z0-9_-]+)\)/
  )?.[1];
}

/** #7774 (H2): the id of a watcher, from the result line that BEGINS with
 *  `Monitor started (task <id>, …`; any output can quote the sentence. */
function parseMonitorIdFromResult(text: string): string | undefined {
  return text.match(/^Monitor started \(task ([A-Za-z0-9_-]+)/)?.[1];
}

/** A `Bash` or `Monitor` call whose result was not read yet. */
export interface ShellCall {
  tool: "Bash" | "Monitor";
  startedAt: number;
  /** The call carried `run_in_background:true`. */
  background: boolean;
}

/**
 * The id of the shell that a call began, from its result. The sentences of a move
 * and of a watcher are read in a transcript only: the SDK stream reports both
 * itself, and an output can begin with the same words.
 */
export function launchedShellId(
  text: string,
  call: ShellCall,
  feed: "sdk" | "transcript"
): string | undefined {
  const launched = call.background ? parseShellIdFromResult(text) : undefined;
  if (launched || feed === "sdk") return launched;
  return call.tool === "Monitor"
    ? parseMonitorIdFromResult(text)
    : parseMovedShellId(text);
}

/** #7774: a Stop hook's list counts, except while the SDK launcher runs in remote
 *  mode: its own stream carries the fresher list, and the two could cross. */
export function stopListApplies(
  launcher: string,
  mode: "local" | "remote"
): boolean {
  return launcher !== "sdk" || mode !== "remote";
}

export interface ParsedNotification {
  taskId?: string;
  toolUseId?: string;
  status?: string;
}

/** Parse a `<task-notification>` block's `<task-id>`, `<tool-use-id>`, `<status>`. */
export function parseTaskNotification(content: string): ParsedNotification {
  const taskId = content.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim();
  const toolUseId = content
    .match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1]
    ?.trim();
  const status = content.match(/<status>([^<]+)<\/status>/)?.[1]?.trim();
  return { taskId, toolUseId, status };
}

/**
 * The end a notice reports, or undefined when it reports none. #7774 (C1): each
 * line a watcher (Monitor) prints comes as a notice with its id and NO status;
 * only its end carries one. No status, no end.
 */
export function statusFromNotification(
  raw: string | undefined
): BackgroundAgentStatus | undefined {
  if (raw === undefined) return undefined;
  // `stopped` is an operator stop, not a failure — keeps DD8's red for real
  // errors only. `failed` → error; `completed`/`stopped`/anything else → done.
  return raw === "failed" ? "error" : "done";
}

/** #7774: one entry of a full list. A kind that is neither a shell nor an agent
 *  has Claude's own word for it as its `agentType` (ruling D1). */
export interface ListedTask {
  id: string;
  shell: boolean;
  agentType: string;
  description: string;
  runId?: string;
}

/** #7918: an id is one plain part of a file's name, by the hub's own rule
 *  (`server/src/sync/agentId.ts`). Real ones have 17 characters at the most. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isPlainId(id: string): boolean {
  return PLAIN_ID.test(id);
}

/** #7918: more entries than this are no list, by the hub's own bound
 *  (`MAX_BACKGROUND_AGENTS`). Once lists end nothing they start no new entry
 *  beyond it either. */
export const TASK_LIST_CAP = 500;

/** #7918: a text of a list, cut to what is shown. It is a copy, because a slice
 *  alone keeps the whole text in memory. */
const short = (v: unknown): string =>
  Buffer.from((asStr(v) ?? "").slice(0, 200)).toString();

/** #7918: the name an entry is shown by. One that is there and is no text is shown
 *  by its kind, which is no plain id. */
const nameOf = (v: unknown): string =>
  v === undefined || v === null
    ? ""
    : typeof v === "string"
      ? short(v) || "(empty)"
      : `(${typeof v})`;

/** Task states that are an end; what a list names with one does not run. */
const END_STATES = new Set(["completed", "failed", "killed", "stopped"]);

/**
 * #7774: read Claude's full list of what runs in the background, from the SDK
 * stream (`background_tasks_changed`: `task_id`, `task_type`) or from the input of
 * a Stop hook (`background_tasks`: `id`, `type`, `status`). Undefined means "not
 * known": no array, too many entries (#7918), or one entry without an id. A list
 * that is read in part would end what it did hold. An entry whose id is no plain
 * one stands in the list like any other; no file is looked for (`agentPath`).
 */
export function readTaskList(
  raw: unknown,
  from: "sdk" | "stop"
): ListedTask[] | undefined {
  if (!Array.isArray(raw) || raw.length > TASK_LIST_CAP) return undefined;
  const tasks: ListedTask[] = [];
  for (const item of raw) {
    const rec = asRec(item);
    const id = nameOf(from === "sdk" ? rec?.task_id : rec?.id);
    if (!rec || !id) return undefined;
    if (END_STATES.has(asStr(rec.status) ?? "")) continue;
    const kind = short(from === "sdk" ? rec.task_type : rec.type) || "agent";
    const agentKind = from === "sdk" ? "local_agent" : "subagent";
    tasks.push({
      id,
      shell: SHELL_TASK_TYPES.has(kind) || kind === "monitor",
      agentType:
        kind === agentKind
          ? short(rec.subagent_type) || short(rec.agent_type) || "local_agent"
          : kind,
      description: short(rec.description),
      runId: short(rec.run_id) || undefined,
    });
  }
  return tasks;
}

/** Published rule: the run ids of one task sort in the order the runs started. */
export function isEarlierRun(
  runId: string | undefined,
  than: string | undefined
): boolean {
  return runId !== undefined && than !== undefined && runId < than;
}

/** Set a key as the newest one and drop the oldest ones over `cap`. */
export function remember<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  cap: number
): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= cap) return;
    map.delete(oldest);
  }
}

/** #7918: the one place where an id becomes a path. Without a folder or a plain id
 *  the path is empty, and an empty path is no file. */
export function agentPath(id: string, end: string, dir = ""): string {
  return dir && isPlainId(id) ? join(dir, `agent-${id}.${end}`) : "";
}

/** #7918: far more than an agent's file holds; the largest one seen has 13 MB. */
const AGENT_FILE_CAP = 64 * 1024 * 1024;
/** #7918: the same for its meta file; the largest one seen has 381 bytes. */
const META_FILE_CAP = 1024 * 1024;
/** #7918: and for the lines of one file, each of which is parsed. */
const AGENT_LINES_CAP = 100_000;
const AGENT_LINE_CAP = 4 * 1024 * 1024;
/** #7918: calls of one file that are kept, and the letters of a call's id. */
const CALLS_CAP = 1_000;
const CALL_ID_CAP = 200;

/** #7918: the lines of an agent's file that are not empty, one after the other.
 *  Throws when there are more than an agent writes; one that is too long is given
 *  as an empty record. */
function* linesOf(text: string): Generator<string> {
  let count = 0;
  for (let from = 0; from < text.length; ) {
    count += 1;
    if (count > AGENT_LINES_CAP) throw new Error("no agent file");
    const end = text.indexOf("\n", from);
    const line = text.slice(from, end === -1 ? text.length : end);
    from += line.length + 1;
    if (line.length > AGENT_LINE_CAP) yield "{}";
    else if (line.trim() !== "") yield line;
  }
}

const OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** #7918: the real path of a session's own `<project>/<session>/subagents`. Throws
 *  when a link stands there; the project's folder itself can be one. */
function ownFolder(dir: string): string {
  const session = dirname(dir);
  const project = realpathSync.native(dirname(session));
  const own = join(project, basename(session), basename(dir));
  if (realpathSync.native(dir) !== own) throw new Error("no agent folder");
  return own;
}

function ordinary(stat: Stats, cap = AGENT_FILE_CAP): Stats {
  if (stat.isFile() && stat.size <= cap) return stat;
  throw new Error("no agent file");
}

/** #7918: size and time of an agent's file. Throws for what is no ordinary file of
 *  the session's own folder, or is too large to be read. */
export function agentFileStat(path: string): Stats {
  const stat = ordinary(lstatSync(path));
  ownFolder(dirname(path));
  return stat;
}

/** #7918: the text of an agent's file, by the same rule. What was opened is looked
 *  at once more, and read from there up to the size it has now. */
function agentFileText(path: string, cap?: number): string {
  agentFileStat(path);
  const fd = openSync(path, OPEN_FLAGS);
  try {
    const opened = ordinary(fstatSync(fd), cap);
    const own = join(ownFolder(dirname(path)), basename(path));
    // Linux says where the opened file lies. Elsewhere the file at that name has to
    // be the one that was opened.
    const named = lstatSync(own);
    const same =
      process.platform === "linux"
        ? readlinkSync(`/proc/self/fd/${fd}`) === own
        : named.dev === opened.dev && named.ino === opened.ino;
    if (!same) throw new Error("no agent file");
    const { size } = opened;
    const bytes = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const more = readSync(fd, bytes, read, size - read, null);
      if (more === 0) break;
      read += more;
    }
    return bytes.toString("utf-8", 0, read);
  } finally {
    closeSync(fd);
  }
}

/** The names in a session's own `subagents` folder. Throws when it is not there. */
export function agentFolderNames(dir: string): string[] {
  return readdirSync(ownFolder(dir));
}

export function agentFileExists(path: string): boolean {
  try {
    agentFileStat(path);
    return true;
  } catch {
    return false;
  }
}

/** The file was last written before `time` (false when it cannot be read). */
export function fileWrittenBefore(path: string, time: number): boolean {
  try {
    return agentFileStat(path).mtimeMs < time;
  } catch {
    return false;
  }
}

/** #7918: takes names in turn, at least one in each pass. When the time is up the
 *  pass stops, and the next ones finish the round before a new one begins: a name
 *  that comes meanwhile stands behind the others. */
export class NameWalk {
  /** What is left of the round, the next one last. */
  private rest: string[] = [];
  private readonly done = new Set<string>();

  /** `again`: a name that had its turn and comes once more is a new one. */
  constructor(private readonly again = false) {}

  get unfinished(): boolean {
    return this.rest.length > 0;
  }

  *names(all: Iterable<string>, timeUp: () => boolean): Generator<string> {
    const present = new Set(all);
    if (!this.unfinished) this.done.clear();
    const known = new Set([...this.rest, ...this.done]);
    const coming = [...present].filter(name => !known.has(name));
    this.rest = [...coming.reverse(), ...this.rest];
    let taken = false;
    for (;;) {
      const name = this.rest.at(-1);
      if (name === undefined || (taken && timeUp())) return;
      this.rest.pop();
      if (!present.has(name)) continue;
      taken = true;
      if (!this.again) this.done.add(name);
      yield name;
    }
  }

  /** This one was not finished: it comes once more, after the others. */
  putOff(name: string): void {
    this.rest.unshift(name);
  }
}

/** What Claude Code writes beside an agent's file (`agent-<id>.meta.json`). */
export interface AgentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  requestShape?: string;
  /** #4388: nesting depth (1 = top-level). A depth-≥2 meta is a nested agent. */
  spawnDepth?: number;
}

export function readAgentMeta(dir: string, id: string): AgentMeta | undefined {
  try {
    const raw = agentFileText(agentPath(id, "meta.json", dir), META_FILE_CAP);
    const obj = asRec(JSON.parse(raw));
    if (!obj) return undefined;
    return {
      agentType: asStr(obj.agentType),
      description: asStr(obj.description),
      toolUseId: asStr(obj.toolUseId),
      requestShape: asStr(obj.requestShape),
      spawnDepth:
        typeof obj.spawnDepth === "number" && Number.isFinite(obj.spawnDepth)
          ? obj.spawnDepth
          : undefined,
    };
  } catch {
    return undefined;
  }
}

/** The ids of the `Agent` calls in one agent file's assistant lines. Throws when
 *  the file cannot be read. */
export function readAgentToolUseIds(path: string): Set<string> {
  const ids = new Set<string>();
  for (const line of linesOf(agentFileText(path))) {
    let rec: Rec | undefined;
    try {
      rec = asRec(JSON.parse(line));
    } catch {
      continue;
    }
    if (!rec || rec.type !== "assistant") continue;
    const content = asRec(rec.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const b = asRec(block);
      if (b?.type === "tool_use" && asStr(b.name) === "Agent") {
        const id = asStr(b.id);
        if (id && id.length <= CALL_ID_CAP && ids.size < CALLS_CAP) ids.add(id);
      }
    }
  }
  return ids;
}

/** The non-empty lines of an agent file; none when it cannot be read. `whole`
 *  leaves out a last line without its line end, which is still being written. */
export function readFileLines(path: string, which?: "whole"): string[] {
  try {
    const text = agentFileText(path);
    const end = which === "whole" ? text.lastIndexOf("\n") + 1 : text.length;
    return [...linesOf(text.slice(0, end))];
  } catch {
    return [];
  }
}

/** The last line is a finished assistant `stop_reason:"end_turn"`. */
export function endsFinished(lines: readonly string[]): boolean {
  const last = lines[lines.length - 1];
  if (!last) return false;
  try {
    const obj = asRec(JSON.parse(last));
    return (
      asRec(obj?.message)?.stop_reason === "end_turn" ||
      obj?.stop_reason === "end_turn"
    );
  } catch {
    return false;
  }
}

/**
 * #7774 (H1): the line was written by work after `time`. A stamp that is there
 * and cannot be read, or a line that is no JSON yet, counts as later (it errs
 * toward "runs"). A line without a stamp says nothing: Claude Code writes such
 * lines (`api-request-blob`) into every agent file, beside stamped ones.
 */
export function stampedAfter(line: string, time: number): boolean {
  let stamp: unknown;
  try {
    stamp = asRec(JSON.parse(line))?.timestamp;
  } catch {
    return true;
  }
  if (stamp === undefined) return false;
  const ts = parseTs(stamp);
  return ts === undefined || ts > time;
}

/**
 * #4385: sum one agent file's assistant usage, deduped by API message id. Null
 * when the file cannot be read (the caller keeps the previous figure).
 */
export function sumAgentFileUsage(jsonlPath: string): {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
} | null {
  const rows: TokenUsageRow[] = [];
  try {
    for (const raw of linesOf(agentFileText(jsonlPath))) {
      let obj: Rec | undefined;
      try {
        obj = asRec(JSON.parse(raw));
      } catch {
        continue;
      }
      if (!obj || obj.type !== "assistant") continue;
      const inner = asRec(obj.message);
      const usage = asRec(inner?.usage);
      if (!usage) continue;
      rows.push({ apiMessageId: asStr(inner?.id), usage });
    }
  } catch {
    return null;
  }
  const t = foldSessionTokenUsage(rows);
  // #7918: a sum that is no number would make the whole list unfit to be sent.
  const sums = [t.tokIn, t.tokOut, t.tokCacheRead, t.tokCacheWrite];
  if (!sums.every(Number.isFinite)) return null;
  return {
    in: t.tokIn,
    out: t.tokOut,
    cacheRead: t.tokCacheRead,
    cacheWrite: t.tokCacheWrite,
  };
}

/** One agent's figures, and size and time of its file when they were read. */
export interface AgentFigures {
  tokens?: { in: number; out: number; cacheRead: number; cacheWrite: number };
  tokensFileMtime?: number;
  tokensFileSize?: number;
}

/**
 * #4385 (Task 7): refresh each tracked agent's live `tokens` from its
 * `agent-<id>.jsonl`, summed with the #2229 per-API-message-id dedup (the
 * shared `foldSessionTokenUsage` fold: Claude Code repeats a message's usage
 * on every content-block line, so a naive per-line sum reads several times
 * high). Re-reads only a file whose (mtime, size) changed, so a finished agent
 * is read once more after its last write and never again (#7918: when its turn
 * comes before it leaves). A live estimate:
 * the server's stored row is authoritative once the agent has finished.
 */
export function refreshTokens(
  agents: ReadonlyMap<string, AgentFigures>,
  dir: string,
  walk: (changed: Iterable<string>) => Iterable<string>
): void {
  const changed = new Map<string, Stats>();
  for (const [id, agent] of agents) {
    let st: Stats;
    try {
      st = agentFileStat(agentPath(id, "jsonl", dir));
    } catch {
      continue; // no file yet
    }
    if (
      agent.tokensFileMtime !== st.mtimeMs ||
      agent.tokensFileSize !== st.size
    )
      changed.set(id, st);
  }
  for (const id of walk(changed.keys())) {
    const agent = agents.get(id);
    const st = changed.get(id);
    const totals = sumAgentFileUsage(agentPath(id, "jsonl", dir));
    if (!agent || !st || !totals) continue;
    agent.tokens = totals;
    agent.tokensFileMtime = st.mtimeMs;
    agent.tokensFileSize = st.size;
  }
}

/** A tool_result's `content` may be a plain string or an array of text blocks. */
export function resultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = asRec(block);
      const t = asStr(b?.text);
      if (t) parts.push(t);
      else if (typeof block === "string") parts.push(block);
    }
    return parts.length ? parts.join("\n") : undefined;
  }
  return undefined;
}
