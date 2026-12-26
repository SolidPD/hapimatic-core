// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4383: `BackgroundAgentTracker` — the single component that sees every
 * launcher's background-Agent START and END.
 *
 * Why the CLI owns this counter (not the web): remote (SDK) sessions see
 * `system/task_started` / `system/task_notification` on the SDK stream, but
 * **local (tmux/pty) sessions never forward the completion** — Claude Code
 * records it as a `queue-operation` line that the session scanner skips as
 * internal. The CLI is therefore the only process that observes both launchers'
 * starts AND ends and owns the session's `subagents/` disk. The derived snapshot
 * rides the always-present keepAlive runtime (the `rateLimited` contract, Task 3).
 *
 * This is a pure detector in the spirit of `contextUsageDetector.ts`: it is fed
 * parsed messages/lines and holds state, and it reads the session's `subagents/`
 * directory only when explicitly reconciled (`reconcile`) or for the ONE cheap
 * existence check that separates a real agent's completion from a background Bash
 * shell's (R6). It never performs network I/O and never touches keepAlive — the
 * owning `SessionBase` reads `snapshot()` each tick.
 *
 * Lifecycle (#7774): what has ended leaves one minute after its end was read, a
 * failed one after ten, whatever else runs (`sweep`), or when the operator clears
 * it (`clearFinished`). Sooner (DD14 / T1): a done agent's badge clears on the
 * first turn END after the last completion was CONSUMED (the `queue-operation`
 * `remove`, else the notification), driven by `SessionBase.onThinkingChange(false)`
 * and never by a turn start. See `onTurnEnd` + `maybeClear`.
 */

import type { Stats } from "node:fs";
import { join } from "node:path";
import type {
  BackgroundAgentEntry,
  BackgroundAgentsSnapshot,
} from "@hapi/protocol/schemas";
import { logger } from "@/ui/logger";
import {
  NameWalk,
  SHELL_TASK_TYPES,
  TASK_LIST_CAP,
  agentFileExists,
  agentFileStat,
  agentFolderNames,
  agentPath,
  asRec,
  asStr,
  betterAgentType,
  endsFinished,
  parseAgentIdFromResult,
  launchedShellId,
  parseTaskNotification,
  parseTs,
  isEarlierRun,
  readFileLines,
  readTaskList,
  readAgentMeta,
  readAgentToolUseIds,
  fileWrittenBefore,
  remember,
  resultText,
  stampedAfter,
  statusFromNotification,
  refreshTokens,
  type AgentMeta,
  type BackgroundAgentStatus,
  type ListedTask,
  type ParsedNotification,
  type Rec,
  type ShellCall,
} from "./backgroundTaskFiles";

export type { BackgroundAgentEntry, BackgroundAgentsSnapshot };
export { SHELL_TASK_TYPES, type BackgroundAgentStatus };

/** Max agents carried in the snapshot list (oldest finished dropped first). */
const AGENT_LIST_CAP = 50;
/** Description field cap in the snapshot list. */
const DESCRIPTION_CAP = 200;
/** #7918: about how long one pass over the agents' files takes. */
const PASS_MS = 1_000;
/** A tracked running agent whose file has been silent this long AND ends in a
 *  finished `end_turn` line is drift-detected as done (a missed completion). */
const DRIFT_SILENCE_MS = 10 * 60 * 1000;
/** #7774 (R1, R2): how long what has ended stands in the list, from the moment its
 *  end was read; a failed one stands long enough to be seen. */
const DONE_LINGER_MS = 60_000;
const FAILED_LINGER_MS = 10 * 60 * 1000;
/** Max agents remembered after they left the list (oldest out). */
const LEFT_CAP = 1000;
/** File times can lag the clock by a little. */
const FILE_TIME_SLACK_MS = 2000;
/** #7774: a Stop list ends what it lacks and no list ever held only when that was
 *  first seen this long ago: a launch line and a list can cross. */
const UNLISTED_GRACE_MS = 10_000;
/** #7774: how long an agent's end that a list overruled is kept, for a list that
 *  only crossed that end. A shell's is kept for good. */
const OVERRULED_END_MS = 10_000;
/** Max ids each short-lived memory of the tracker holds (oldest out). */
const MEMORY_CAP = 200;

/**
 * #7774: what an agent and a shell carry about their PRESENT RUN. An agent can
 * run again under the same id; a shell cannot.
 */
interface RunFacts {
  /** The tracker's clock when it first saw this run (`startedAt` is the time of
   *  the tool call). */
  firstSeenAt: number;
  /** It runs in the background, so a full list has to hold it while it runs. */
  background: boolean;
  /** A full list held it in this run. */
  heldByList: boolean;
  /** Claude Code's id of the run; the ids of one task sort by their start. */
  runId?: string;
  /** What ended it. */
  endedBy?: "notice" | "list" | "file";
  /** The tracker's clock when the end was read. It says when the entry leaves. */
  endReadAt?: number;
  /** The end that a list overruled, and when. */
  overruled?: EndFacts & { at: number };
}

/** The fields an end sets. */
interface EndFacts {
  status: "done" | "error";
  endedAt?: number;
  consumedAt?: number;
  endReadAt?: number;
  endedBy?: "notice" | "list" | "file";
}

interface InternalAgent extends BackgroundAgentEntry, RunFacts {
  /** The `remove` time (local) or the notification time (SDK) — the T1 clock. */
  consumedAt?: number;
  /** Last completion-record timestamp applied, for idempotent re-delivery. */
  lastNotificationTs?: number;
  /** #7774 (M5): it ran at this time for certain: a list that held it arrived, or
   *  it was resumed. A transcript notice carries no run id, so one stamped before
   *  this is an earlier run's. */
  ranAt?: number;
  /** Last size/mtime seen for the drift guard (reconcile). */
  lastMetaMtime?: number;
  /** #4385: the agent file's (mtime, size) when `tokens` was last summed — an
   *  unchanged file is never re-read. */
  tokensFileMtime?: number;
  tokensFileSize?: number;
  /** #7774 (H1): the file's (mtime, size) last read for work after the end; an
   *  unchanged file is never read again for that. */
  judgedFileMtime?: number;
  judgedFileSize?: number;
}

/** An `Agent` tool_use whose result was not read yet. */
interface PendingAgent {
  toolUseId: string;
  agentType: string;
  description: string;
  startedAt: number;
  /** #4599: the call carried `run_in_background:true`. Gates the tool_result tap:
   *  a flagged launch is background. */
  runInBackground: boolean;
}

/**
 * #4388 (R3): a background Bash shell. A SEPARATE bucket from `agents` so the
 * agent counts stay agents-only (DD5); it rides the SAME `<task-notification>`
 * channel and the same T1 clear-clock, but a shell id never names an
 * `agent-<id>.jsonl`, so the tracker never looks for a file for one.
 */
interface ShellEntry extends RunFacts {
  id: string;
  status: BackgroundAgentStatus;
  startedAt: number;
  endedAt?: number;
  consumedAt?: number;
  lastNotificationTs?: number;
}

export class BackgroundAgentTracker {
  /** Canonical store, keyed by the agent id (== task-id == file id). */
  private readonly agents = new Map<string, InternalAgent>();
  /** Agents seen via a tool_use but not yet resolved to an agent id. */
  private readonly pending = new Map<string, PendingAgent>();
  /** toolUseId → resolved agent id (once the tool_result mapped it). */
  private readonly toolUseIndex = new Map<string, string>();
  /** #4388 (R2): per-agent-file cache of the `Agent` tool_use ids in its
   *  assistant lines, keyed by (size, mtime) so an unchanged parent file is never
   *  rescanned during nested-agent parent resolution (bounds the reconcile cost). */
  private readonly agentToolUseCache = new Map<
    string,
    { size: number; mtimeMs: number; ids: Set<string> }
  >();
  /** #4388 (R3): background Bash shells, keyed by shell id (== task-id). A
   *  SEPARATE bucket so `agents` (DD5) never counts a shell. */
  private readonly shells = new Map<string, ShellEntry>();
  /** #4388 (R3): a `Bash` or `Monitor` tool_use whose result was not read yet. */
  private readonly pendingShells = new Map<string, ShellCall>();
  /** #7774 (R6, #4722): start times of commands that run in the FOREGROUND, by
   *  task id. They count as nothing; one that moves to the background later
   *  starts with the time kept here. */
  private readonly foregroundStarts = new Map<string, number>();
  /** #7774 (H4): ids whose end (a notice WITH a status) was read while the
   *  tracker did not know them. A command can end before its launch result is
   *  read, and that result must not start it then. A shell that left the list is
   *  kept here too, with its entry. A launch result, a sign of life and the
   *  file look ask. */
  private readonly earlyEnds = new Map<string, ShellEntry | null>();
  /** #7774 (R7): agents that ended and left the list. Their files are still there,
   *  and only new work, a list, a start or a resume brings one back. */
  private readonly left = new Map<string, InternalAgent>();
  private lastLeftAt: number | undefined;
  /** When this tracker began to follow the present Claude process. */
  private bornAt: number;
  /** #7774: the ids of Claude's last full list, each with its run id. */
  private lastList = new Map<string, string | undefined>();
  private lastListAt: number | undefined;
  /** #7774: a sign of life contradicted a list, so in this Claude process a
   *  missing entry ends nothing any more. */
  private listDoubted = false;
  private listWarned = false;
  /** A turn ended while a done agent had no `consumedAt` — armed for re-eval. */
  private armedTurnEndAt: number | null = null;
  /** The resolved `subagents/` dir for this session (the disk-check + reconcile). */
  private subagentsDir: string | undefined;
  /** #7918: where the last pass over the files stopped when its time was up. */
  private metaWalk = new NameWalk();
  private readonly figuresWalk = new NameWalk(true);
  /** #7918: the files that an unfinished search for an agent's parent has done. */
  private readonly parentSearch = new Map<string, Set<string>>();
  private readonly now: () => number;
  private readonly warn: (message: string) => void;

  constructor(opts?: { now?: () => number; warn?: (message: string) => void }) {
    this.now = opts?.now ?? (() => Date.now());
    this.warn = opts?.warn ?? (message => logger.warn(message));
    this.bornAt = this.now();
  }

  /**
   * Issue #6559 (Task 3, R12): the query ended, so its Claude process and every
   * agent and shell it ran are gone. Clears everything, the `subagents/` dir
   * included (the next launch sets it again), so an agent that died with the
   * process is never shown as running for ever.
   */
  reset(): void {
    // #7774: its agents ended with it, and are remembered as ended now. Their
    // files are fresh, and the next process may resume the same conversation; so
    // may an agent, whose start, list or later work then brings it back.
    for (const agent of this.agents.values()) {
      if (agent.status === "running") agent.endedAt = this.now();
      agent.status = "done";
      remember(this.left, agent.id, agent, LEFT_CAP);
    }
    for (const agent of this.left.values()) {
      agent.runId = undefined;
      agent.endedBy = undefined;
    }
    this.agents.clear();
    this.pending.clear();
    this.toolUseIndex.clear();
    this.shells.clear();
    this.pendingShells.clear();
    this.armedTurnEndAt = null;
    this.lastLeftAt = undefined;
    this.bornAt = this.now();
    this.earlyEnds.clear();
    this.foregroundStarts.clear();
    this.lastList.clear();
    this.lastListAt = undefined;
    this.listDoubted = false;
    this.listWarned = false;
    this.agentToolUseCache.clear();
    this.setSubagentsDir(undefined);
  }

  /** Set the session's resolved `subagents/` directory (account-isolated config
   *  dir root, NOT a hardcoded ~/.claude). Omit/undefined → no disk checks. */
  setSubagentsDir(dir: string | undefined): void {
    if (dir !== this.subagentsDir) this.metaWalk = new NameWalk();
    this.subagentsDir = dir;
  }

  // ─────────────────────────── Feed: SDK (remote) ───────────────────────────

  onSdkMessage(msg: unknown): void {
    const rec = asRec(msg);
    if (!rec) return;
    const type = rec.type;
    if (type === "system") {
      const subtype = rec.subtype;
      if (subtype === "task_started") {
        const taskId = asStr(rec.task_id);
        if (!taskId) return;
        const taskType = asStr(rec.task_type);
        // #4388 R3: a shell task_type starts a background SHELL (its own bucket),
        // never an agent (DD5). Previously these were dropped (counted as nothing).
        if (taskType && SHELL_TASK_TYPES.has(taskType)) {
          const ts = parseTs(rec.timestamp);
          // #7774 (R6, #4722): a longer foreground command, the session's own or
          // an agent's, reports itself too. Its turn or its agent is what runs.
          if (rec.is_backgrounded === false && !this.shells.has(taskId)) {
            remember(
              this.foregroundStarts,
              taskId,
              ts ?? this.now(),
              MEMORY_CAP
            );
            return;
          }
          this.startShell(taskId, ts, asStr(rec.run_id));
          return;
        }
        this.startAgent({
          id: taskId,
          agentType: taskType ?? "agent",
          description: asStr(rec.description) ?? "",
          ts: parseTs(rec.timestamp),
          runId: asStr(rec.run_id),
          background: rec.is_backgrounded === true,
        });
        return;
      }
      if (subtype === "background_tasks_changed") {
        this.takeList(rec.tasks, "sdk");
        return;
      }
      if (subtype === "task_progress") {
        this.signOfLife(asStr(rec.task_id), asStr(rec.run_id));
        return;
      }
      if (subtype === "task_updated") {
        const patch = asRec(rec.patch);
        this.handleTaskUpdated(asStr(rec.task_id), patch);
        if (patch?.status === "running" || patch?.status === "pending") {
          this.signOfLife(asStr(rec.task_id), asStr(rec.run_id));
        }
        return;
      }
      if (subtype === "task_notification") {
        const taskId = asStr(rec.task_id);
        const status = statusFromNotification(asStr(rec.status));
        if (!taskId || !status) return;
        // #7774: a late notice of an earlier run of the same task.
        const known = this.agents.get(taskId) ?? this.shells.get(taskId);
        if (isEarlierRun(asStr(rec.run_id), known?.runId)) return;
        // #4388 R3: a notification for a tracked SHELL completes the shell. SDK
        // has no observable dequeue, so the notification IS the consume signal.
        if (this.shells.has(taskId)) {
          this.applyShellCompletion(
            taskId,
            status,
            parseTs(rec.timestamp),
            true
          );
          return;
        }
        // An id we never started: only its end is kept, for a launch result
        // that is still to come (#7774 H4).
        if (!this.agents.has(taskId)) {
          this.foregroundStarts.delete(taskId);
          remember(this.earlyEnds, taskId, null, MEMORY_CAP);
          return;
        }
        // SDK has no observable dequeue — the notification itself IS the
        // "consumed" signal (consumedAt = the notification time).
        this.applyCompletion(taskId, status, parseTs(rec.timestamp), true);
        return;
      }
      return;
    }
    // Shared tool_use / tool_result ingestion (appears in both streams).
    this.ingestConversationMessage(rec, "sdk");
  }

  /** #7774 (R6): a foreground command moved to the background. */
  private handleTaskUpdated(
    id: string | undefined,
    patch: Rec | undefined
  ): void {
    if (!id || patch?.is_backgrounded !== true) return;
    const startedAt = this.foregroundStarts.get(id);
    if (startedAt === undefined) return;
    this.foregroundStarts.delete(id);
    this.startShell(id, startedAt);
  }

  // ─────────────────── Claude's full lists of what runs (#7774) ──────────────

  /** The `background_tasks` of a Stop hook's input (tmux, pty and local mode). */
  onStopTasks(raw: unknown): void {
    this.takeList(raw, "stop");
  }

  private takeList(raw: unknown, from: "sdk" | "stop"): void {
    const tasks = readTaskList(raw, from);
    if (tasks) {
      this.applyLiveList(tasks, from);
      return;
    }
    if (this.listWarned) return;
    this.listWarned = true;
    this.warn(
      `[backgroundAgentTracker] Claude's list of background tasks (${from}) cannot be read; nothing is concluded from it`
    );
  }

  /**
   * A full list. What stands in it runs, whoever had said that it ended. What a
   * list held in its present run and the list now lacks has ended. A Stop list
   * comes at turn ends only, so a background task can begin and end between two of
   * them: there a missing entry also ends what was first seen a while ago.
   */
  private applyLiveList(
    tasks: readonly ListedTask[],
    from: "sdk" | "stop"
  ): void {
    const now = this.now();
    this.lastList = new Map(tasks.map(task => [task.id, task.runId]));
    this.lastListAt = now;
    for (const task of tasks) {
      const known =
        this.agents.get(task.id) ??
        this.shells.get(task.id) ??
        this.takeBack(this.left.get(task.id));
      if (known) this.holdByList(known, task.runId);
      else this.addListed(task);
    }
    for (const agent of this.agents.values()) {
      if (this.lastList.has(agent.id)) agent.ranAt = now;
    }
    if (this.listDoubted) return;
    for (const entry of [...this.agents.values(), ...this.shells.values()]) {
      if (entry.status !== "running" || this.lastList.has(entry.id)) continue;
      const unlisted =
        from === "stop" &&
        entry.background &&
        now - entry.firstSeenAt >= UNLISTED_GRACE_MS;
      if (entry.heldByList || unlisted) this.endByList(entry, now);
    }
  }

  private addListed(task: ListedTask): void {
    if (this.listDoubted && this.runningCount() >= TASK_LIST_CAP) return;
    if (task.shell) {
      this.addShell(task.id, this.foregroundStarts.get(task.id), task.runId);
      this.foregroundStarts.delete(task.id);
    } else {
      this.addAgent({ ...task, background: true });
    }
    const added = this.agents.get(task.id) ?? this.shells.get(task.id);
    if (added) added.heldByList = true;
  }

  private holdByList(
    entry: InternalAgent | ShellEntry,
    runId: string | undefined
  ): void {
    const newRun = isEarlierRun(entry.runId, runId);
    if (newRun) {
      this.runAgain(entry, runId);
    } else if (entry.status !== "running") {
      // The list and the end crossed, or the end was wrong. The end is kept for a
      // moment, so that a failed one does not come out of a crossing as finished.
      entry.overruled = {
        at: this.now(),
        status: entry.status,
        endedAt: entry.endedAt,
        consumedAt: entry.consumedAt,
        endReadAt: entry.endReadAt,
        endedBy: entry.endedBy,
      };
      entry.status = "running";
      entry.endedAt = undefined;
      entry.consumedAt = undefined;
      entry.endedBy = undefined;
    } else if (isEarlierRun(runId, entry.runId)) {
      return; // an old list; it says nothing about the present run
    }
    entry.runId ??= runId;
    entry.heldByList = true;
    entry.background = true;
  }

  private endByList(entry: InternalAgent | ShellEntry, now: number): void {
    const before = entry.overruled;
    // A shell's id is given once, so its end stays its end, however late.
    const crossed =
      before &&
      (this.shells.has(entry.id) || now - before.at <= OVERRULED_END_MS);
    entry.status = crossed ? before.status : "done";
    entry.endedAt = now;
    entry.endReadAt = (crossed ? before.endReadAt : undefined) ?? now;
    entry.endedBy = (crossed ? before.endedBy : undefined) ?? "list";
    entry.consumedAt = now;
    entry.overruled = undefined;
  }

  /**
   * Something that a list had ended reports that it works. Then the real list
   * does not mean what its documentation says: the entry runs, and from here on a
   * missing entry ends nothing until the next Claude process.
   */
  private signOfLife(id: string | undefined, runId: string | undefined): void {
    if (!id) return;
    const entry =
      this.agents.get(id) ??
      this.shells.get(id) ??
      this.left.get(id) ??
      this.earlyEnds.get(id);
    if (!entry || entry.status === "running" || entry.endedBy !== "list")
      return;
    if (runId && entry.runId && runId !== entry.runId) return;
    this.takeBack(entry);
    this.runAgain(entry, entry.runId);
    if (this.listDoubted) return;
    this.listDoubted = true;
    this.warn(
      `[backgroundAgentTracker] ${id} still works although Claude's list of background tasks had dropped it; a missing entry ends nothing from here on`
    );
  }

  // ─────────────────────────── Feed: transcript (local) ─────────────────────

  onTranscriptLine(line: unknown): void {
    const rec = asRec(line);
    if (!rec) return;
    if (rec.type === "queue-operation") {
      const op = rec.operation;
      const content = asStr(rec.content);
      if (!content || !content.includes("<task-notification>")) return;
      const parsed = parseTaskNotification(content);
      if (!parsed.taskId) return;
      const ts = parseTs(rec.timestamp);
      if (op === "enqueue") {
        this.handleTranscriptNotification(parsed, ts);
      } else if (op === "remove") {
        this.handleRemove(parsed.taskId, ts ?? this.now());
      }
      return;
    }
    if (rec.type === "user") {
      // #7774 (H1): Claude writes the id of an agent it resumed into the result
      // line of the resume. Only this feed reads it: the SDK stream reports the
      // new run with a `task_started`, and its message carries no time.
      const resumedId = asStr(asRec(rec.toolUseResult)?.resumedAgentId);
      if (resumedId) {
        this.resumeAgent(resumedId, parseTs(rec.timestamp));
        return;
      }
    }
    this.ingestConversationMessage(rec, "transcript");
  }

  // ───────────────────────── Shared conversation ingest ─────────────────────

  private ingestConversationMessage(
    rec: Rec,
    feed: "sdk" | "transcript"
  ): void {
    const ts = parseTs(rec.timestamp);
    const inner = asRec(rec.message);
    const content = inner?.content;
    if (!Array.isArray(content)) return;

    if (rec.type === "assistant") {
      for (const block of content) {
        const b = asRec(block);
        if (!b) continue;
        if (b.type !== "tool_use") continue;
        const name = asStr(b.name);
        const toolUseId = asStr(b.id);
        if (!toolUseId) continue;
        const input = asRec(b.input);
        // #4388 R3: a `Bash` tool_use → pending shell, resolved to a shell id by
        // its result below when that says the command runs in the background.
        if (name === "Bash" || name === "Monitor") {
          const call = {
            tool: name,
            startedAt: ts ?? this.now(),
            background: input?.run_in_background === true,
          } as const;
          remember(this.pendingShells, toolUseId, call, MEMORY_CAP);
          continue;
        }
        if (name !== "Agent") continue;
        // #4599: record EVERY Agent tool_use in `pending` (not only flagged ones),
        // carrying whether it was a background launch. The tool_result tap reads
        // this flag — a sync (foreground) Agent must NOT start an agent even though
        // its completed result carries the `agentId:` trailer.
        this.handleAgentToolUse(
          toolUseId,
          asStr(input?.subagent_type) ?? "agent",
          asStr(input?.description) ?? "",
          ts,
          input?.run_in_background === true
        );
      }
      return;
    }

    if (rec.type === "user") {
      // One `toolUseResult` per user line (the local transcript sibling of
      // `message`; the SDK stream may omit it). Read it once per line (#4599).
      const tur = asRec(rec.toolUseResult) ?? asRec(rec.tool_use_result);
      const isAsync = asStr(tur?.status) === "async_launched";
      for (const block of content) {
        const b = asRec(block);
        if (!b) continue;
        if (b.type !== "tool_result") continue;
        const toolUseId = asStr(b.tool_use_id);
        if (!toolUseId) continue;
        const text = resultText(b.content);
        // #4388 R3: resolve a pending call to its shell id and start the shell.
        const call = this.pendingShells.get(toolUseId);
        if (call) {
          this.pendingShells.delete(toolUseId);
          const shellId = text ? launchedShellId(text, call, feed) : undefined;
          if (shellId) this.launchShell(shellId, call.startedAt);
          continue;
        }
        const pend = this.pending.get(toolUseId);
        const textId = text ? parseAgentIdFromResult(text) : undefined;
        // #4599: start an agent ONLY on a real background launch — a flagged
        // tool_use, an `async_launched` result, or an id already tracked (the SDK
        // `task_started` order). EVERY completed sync `Agent` result carries an
        // `agentId:` trailer, and any tool output can mention one, so an ungated
        // tap started a phantom `running` agent that never ended.
        const background =
          pend?.runInBackground === true ||
          isAsync ||
          (textId !== undefined && this.agents.has(textId));
        if (!background) {
          // A sync result or an interrupted call — never starts an agent.
          this.pending.delete(toolUseId);
          continue;
        }
        const agentId = (isAsync ? asStr(tur?.agentId) : undefined) ?? textId;
        if (!agentId) {
          // A background launch with no resolvable id — a failed launch.
          this.pending.delete(toolUseId);
          continue;
        }
        // A flag-less background launch's description lives on the async result.
        if (isAsync && pend && !pend.description) {
          const desc = asStr(tur?.description);
          if (desc) pend.description = desc;
        }
        this.handleAgentToolResult(toolUseId, agentId, ts);
      }
      return;
    }
  }

  // ─────────────────────────────── Primitives ───────────────────────────────

  /** A new entry for an agent that runs. */
  private addAgent(a: {
    id: string;
    agentType: string;
    description: string;
    background: boolean;
    toolUseId?: string;
    startedAt?: number;
    runId?: string;
    ranAt?: number;
    depth?: number;
    parentAgentId?: string;
  }): void {
    const now = this.now();
    this.agents.set(a.id, {
      id: a.id,
      toolUseId: a.toolUseId,
      agentType: a.agentType,
      description: a.description,
      status: "running",
      startedAt: a.startedAt ?? now,
      notifications: 0,
      ...(a.depth !== undefined ? { depth: a.depth } : {}),
      ...(a.parentAgentId ? { parentAgentId: a.parentAgentId } : {}),
      firstSeenAt: now,
      background: a.background,
      ranAt: a.ranAt,
      runId: a.runId,
      heldByList: this.lastListHeldRun(a.id, a.runId),
    });
    this.pruneFinished();
  }

  private startAgent(a: {
    id: string;
    agentType: string;
    description: string;
    background: boolean;
    toolUseId?: string;
    ts?: number;
    runId?: string;
  }): void {
    const gone = this.left.get(a.id);
    if (gone && isEarlierRun(a.runId, gone.runId)) return;
    const existing = this.agents.get(a.id) ?? this.takeBack(gone);
    if (existing) {
      // A `task_started` for a done id is a resume → running again.
      this.startKnown(existing, a.runId);
      if (a.background) existing.background = true;
      existing.agentType = betterAgentType(existing.agentType, a.agentType);
      if (a.description && !existing.description)
        existing.description = a.description;
      if (a.toolUseId) existing.toolUseId = a.toolUseId;
      return;
    }
    this.addAgent({ ...a, startedAt: a.ts });
  }

  /** A start for an entry that exists. One that runs already, in the same run as
   *  far as is known, stays as it is (measured order: list, then start). */
  private startKnown(
    entry: InternalAgent | ShellEntry,
    runId: string | undefined
  ): void {
    if (isEarlierRun(runId, entry.runId)) return;
    if (entry.status === "running" && !isEarlierRun(entry.runId, runId)) {
      entry.runId ??= runId;
      return;
    }
    this.runAgain(entry, runId);
  }

  /** An entry begins a new run: nothing of the earlier one stays, and whether a
   *  list held it is asked again. */
  private runAgain(
    entry: InternalAgent | ShellEntry,
    runId: string | undefined
  ): void {
    entry.status = "running";
    entry.endedAt = undefined;
    entry.consumedAt = undefined;
    entry.lastNotificationTs = undefined;
    entry.endedBy = undefined;
    entry.overruled = undefined;
    entry.firstSeenAt = this.now();
    entry.runId = runId;
    entry.heldByList = this.lastListHeldRun(entry.id, runId);
  }

  /** The last list held this very run. Without a run id on both sides it is not
   *  known, and a list that is older than the run must not end it. */
  private lastListHeldRun(id: string, runId: string | undefined): boolean {
    return runId !== undefined && this.lastList.get(id) === runId;
  }

  /**
   * #7774 (H1): the result line of a resume. Notices are written to the file
   * ahead of conversation lines, so an end stamped later than the resume may have
   * been read already; then the resumed run is over.
   */
  private resumeAgent(id: string, ts: number | undefined): void {
    const agent = this.agents.get(id) ?? this.left.get(id);
    if (agent) {
      const end = agent.lastNotificationTs;
      if (end !== undefined && ts !== undefined && end > ts) return;
      this.takeBack(agent);
      this.startKnown(agent, undefined);
      agent.background = true;
      agent.ranAt = Math.max(ts ?? 0, agent.ranAt ?? 0);
      return;
    }
    // First run in the foreground, or before this tracker began: never tracked.
    const meta = this.readMeta(id);
    this.addAgent({
      id,
      agentType: meta?.agentType ?? "agent",
      description: meta?.description ?? "",
      toolUseId: meta?.toolUseId,
      startedAt: ts,
      background: true,
      ranAt: ts,
    });
  }

  private handleAgentToolUse(
    toolUseId: string,
    agentType: string,
    description: string,
    ts: number | undefined,
    runInBackground: boolean
  ): void {
    // Already resolved to an agent id → update that agent's metadata.
    const resolved = this.toolUseIndex.get(toolUseId);
    if (resolved) {
      const agent = this.agents.get(resolved);
      if (agent) {
        agent.agentType = betterAgentType(agent.agentType, agentType);
        if (description && !agent.description) agent.description = description;
      }
      return;
    }
    const existing = this.pending.get(toolUseId);
    if (existing) {
      existing.agentType = betterAgentType(existing.agentType, agentType);
      if (description) existing.description = description;
      if (runInBackground) existing.runInBackground = true;
      return;
    }
    const call: PendingAgent = {
      toolUseId,
      agentType,
      description,
      startedAt: ts ?? this.now(),
      runInBackground,
    };
    remember(this.pending, toolUseId, call, MEMORY_CAP);
  }

  private handleAgentToolResult(
    toolUseId: string,
    agentId: string,
    ts: number | undefined
  ): void {
    this.toolUseIndex.set(toolUseId, agentId);
    const pend = this.pending.get(toolUseId);
    const existing = this.agents.get(agentId);
    if (existing) {
      // task_started already created the canonical entry; carry the tool_use id.
      existing.toolUseId = toolUseId;
      if (pend) {
        existing.agentType = betterAgentType(
          existing.agentType,
          pend.agentType
        );
        if (pend.description && !existing.description)
          existing.description = pend.description;
      }
      this.pending.delete(toolUseId);
      return;
    }
    this.pending.delete(toolUseId);
    // #7774: a launch result never brings back an agent that ended and left.
    if (this.left.has(agentId)) return;
    // Without a pending call the entry is created from the result alone.
    this.addAgent({
      id: agentId,
      toolUseId,
      agentType: pend?.agentType ?? "agent",
      description: pend?.description ?? "",
      startedAt: pend?.startedAt ?? ts,
      background: true,
    });
  }

  /**
   * A transcript `<task-notification>` enqueue. Resolve the target agent:
   *   1. a known agent id (== task-id);
   *   2. a known background `Agent` tool_use (by tool-use-id);
   *   3. ONE cheap disk check — `agent-<task-id>.meta.json` exists → a real agent
   *      whose start we missed (CLI restart / resume / skipped scan); attach it;
   *   4. otherwise it is a background Bash shell's → only its end is kept (#7774).
   */
  private handleTranscriptNotification(
    parsed: ParsedNotification,
    ts: number | undefined
  ): void {
    const taskId = parsed.taskId!;
    const status = statusFromNotification(parsed.status);
    if (!status) return;
    // #4388 R3: a notification for a tracked SHELL completes it (local path —
    // consumedAt is set by the `queue-operation` `remove`, like agents).
    if (this.shells.has(taskId)) {
      this.applyShellCompletion(taskId, status, ts, false);
      return;
    }
    const agent = this.agents.get(taskId) ?? this.left.get(taskId);
    if (agent) {
      // #7774 (M5): of an earlier run. Its own end that fell between the Stop and
      // the list's arrival reads the same; it runs until the next list then.
      if (ts !== undefined && agent.ranAt !== undefined && ts < agent.ranAt)
        return;
      // A repeat of the end with which it left.
      if (ts !== undefined && ts === agent.lastNotificationTs) return;
      this.takeBack(agent);
      this.applyCompletion(taskId, status, ts);
      return;
    }
    if (parsed.toolUseId) {
      const resolved = this.toolUseIndex.get(parsed.toolUseId);
      if (resolved && this.agents.has(resolved)) {
        this.applyCompletion(resolved, status, ts);
        return;
      }
      const pend = this.pending.get(parsed.toolUseId);
      if (pend) {
        // Promote the pending tool_use agent to the now-known task id.
        this.pending.delete(parsed.toolUseId);
        this.toolUseIndex.set(parsed.toolUseId, taskId);
        this.addAgent({
          id: taskId,
          toolUseId: pend.toolUseId,
          agentType: pend.agentType,
          description: pend.description,
          startedAt: pend.startedAt,
          background: true,
        });
        this.applyCompletion(taskId, status, ts);
        return;
      }
    }
    // Disk check — IS the <task-id> an agent file, or a background shell's id?
    if (agentFileExists(agentPath(taskId, "meta.json", this.subagentsDir))) {
      const meta = this.readMeta(taskId);
      this.addAgent({
        id: taskId,
        toolUseId: meta?.toolUseId,
        agentType: meta?.agentType ?? "agent",
        description: meta?.description ?? "",
        startedAt: ts,
        background: true,
      });
      this.applyCompletion(taskId, status, ts);
      this.pruneFinished();
      return;
    }
    // No agent file and not a tracked shell → a shell whose launch we never saw
    // (CLI restart / skipped scan), or whose launch line is still to come. A shell
    // has no file to attach and no start to display (#4388 R3: shell ids never
    // name an `agent-<id>.jsonl`), so only its end is kept (#7774 H4).
    remember(this.earlyEnds, taskId, null, MEMORY_CAP);
  }

  private applyCompletion(
    id: string,
    status: BackgroundAgentStatus,
    ts: number | undefined,
    setConsumed = false
  ): void {
    const agent = this.agents.get(id);
    if (!agent) return;
    const recordTs = ts;
    // Idempotent: a re-delivered IDENTICAL record (same timestamp) is a no-op.
    if (
      recordTs !== undefined &&
      agent.lastNotificationTs !== undefined &&
      recordTs === agent.lastNotificationTs
    ) {
      return;
    }
    agent.status = status;
    agent.endedBy = "notice";
    agent.endReadAt = this.now();
    agent.overruled = undefined;
    agent.endedAt = recordTs ?? this.now();
    agent.lastNotificationTs = recordTs;
    agent.notifications += 1;
    // SDK path: the notification is also the consume signal. Local path leaves
    // consumedAt unset — the `queue-operation` `remove` sets it.
    if (setConsumed) agent.consumedAt = recordTs ?? this.now();
  }

  private handleRemove(taskId: string, removeTs: number): void {
    // #4388 R3: a `remove` consumes an agent OR a shell (same T1 clock).
    const entry = this.agents.get(taskId) ?? this.shells.get(taskId);
    // #7774 (C1): what still runs has no end to take in. This `remove` belongs to
    // a watcher's own event, and its time would clear the later end too soon.
    if (!entry || entry.status === "running") return;
    entry.consumedAt = removeTs;
    // #4383 [ER 4383-3]: a `remove` can land AFTER the turn's `onTurnEnd` (the
    // watcher and the Stop hook are unordered). If a turn end already armed a
    // re-eval and this remove is at/before it, clear now without a further turn.
    if (
      this.armedTurnEndAt !== null &&
      removeTs <= this.armedTurnEndAt &&
      this.runningCount() === 0 &&
      this.allFinishedConsumed()
    ) {
      this.dropConsumed();
    }
  }

  // ─────────────────────────────── Shells (#4388 R3) ────────────────────────

  /**
   * #7774 (H4): the launch result of a shell. It introduces a shell the tracker
   * does not know and never changes one that exists: a command can end before
   * its launch result is read, in both feeds, and a shell's id is given once.
   */
  private launchShell(id: string, ts: number | undefined): void {
    if (this.shells.has(id) || this.earlyEnds.has(id)) return;
    this.startShell(id, ts);
  }

  private startShell(id: string, ts: number | undefined, runId?: string): void {
    const existing = this.shells.get(id);
    // A re-start for a done shell id → running again.
    if (existing) this.startKnown(existing, runId);
    else this.addShell(id, ts, runId);
  }

  private addShell(
    id: string,
    startedAt: number | undefined,
    runId: string | undefined
  ): void {
    const now = this.now();
    this.shells.set(id, {
      id,
      status: "running",
      startedAt: startedAt ?? now,
      firstSeenAt: now,
      background: true,
      runId,
      heldByList: this.lastListHeldRun(id, runId),
    });
    this.pruneShells();
  }

  private applyShellCompletion(
    id: string,
    status: BackgroundAgentStatus,
    ts: number | undefined,
    setConsumed: boolean
  ): void {
    const shell = this.shells.get(id);
    if (!shell) return;
    const recordTs = ts;
    // Idempotent: a re-delivered identical record (same timestamp) is a no-op.
    if (
      recordTs !== undefined &&
      shell.lastNotificationTs !== undefined &&
      recordTs === shell.lastNotificationTs
    ) {
      return;
    }
    shell.status = status;
    shell.endedBy = "notice";
    shell.endReadAt = this.now();
    shell.overruled = undefined;
    shell.endedAt = recordTs ?? this.now();
    shell.lastNotificationTs = recordTs;
    // SDK path: the notification is the consume signal. Local path leaves
    // consumedAt unset — the `queue-operation` `remove` sets it (handleRemove).
    if (setConsumed) shell.consumedAt = recordTs ?? this.now();
  }

  /** Bound memory: keep all running + the newest AGENT_LIST_CAP finished shells. */
  private pruneShells(): void {
    const finished = [...this.shells.values()].filter(
      s => s.status !== "running"
    );
    if (finished.length <= AGENT_LIST_CAP) return;
    finished
      .sort((x, y) => (x.endedAt ?? x.startedAt) - (y.endedAt ?? y.startedAt))
      .slice(0, finished.length - AGENT_LIST_CAP)
      .forEach(s => this.leave(s));
  }

  // ───────────────────────────────── Reconcile ──────────────────────────────

  /**
   * Reconcile against the session's `subagents/` dir (every 30 s while
   * `wantsFileCheck()`, and at each turn end):
   *   - a `*.meta.json` with an unknown `toolUseId` and `requestShape:"background"`
   *     whose `agent-<id>.jsonl` is still LIVE → add as running; a
   *     finished historical meta older than the tracker is skipped;
   *   - a tracked running agent whose file has been silent ≥10 min and ends in a
   *     finished `end_turn` line → drift-done (missed completion), consumedAt now;
   *   - an agent that had ended, in the list or gone from it, and whose file shows
   *     work after that end → running again (#7774 H1, R7).
   * Unreadable dir → no-op.
   *
   * `requestShape` is absent on CC 2.1.260 for EVERY agent (foreground included),
   * and later builds' synchronous metas carry `requestShape:"foreground"` — so an
   * absent field is FOREGROUND, NOT background (#4599). Only a `"background"` meta
   * is ADDED; the drift guard runs for ANY already-tracked agent regardless of its
   * meta's `requestShape`.
   */
  reconcile(subagentsDir?: string): void {
    const dir = subagentsDir ?? this.subagentsDir;
    if (!dir) return;
    let entries: string[];
    try {
      entries = agentFolderNames(dir);
    } catch {
      this.metaWalk = new NameWalk();
      return; // unreadable dir → no-op
    }
    const now = this.now();
    // A clock that goes back ends the pass too.
    const timeUp = (): boolean => Math.abs(this.now() - now) >= PASS_MS;
    const knownToolUseIds = new Set(this.toolUseIndex.keys());
    const ids = entries.flatMap(
      name => name.match(/^agent-(.+)\.meta\.json$/)?.[1] ?? []
    );
    if (!this.metaWalk.unfinished) this.parentSearch.clear();
    for (const id of this.metaWalk.names(ids, timeUp)) {
      const meta = this.readMeta(id);
      if (!meta) continue;
      const jsonlPath = agentPath(id, "jsonl", dir);
      // Drift guard FIRST, before the shape filter: an already-tracked agent must
      // drift-done whatever its meta's requestShape says — a `foreground`/absent
      // meta previously skipped the guard and made the phantom permanent (#4599).
      const known = this.agents.get(id) ?? this.left.get(id);
      if (known) {
        if (known.status === "running") {
          this.driftCheck(known, jsonlPath, now);
        } else if (this.workedAfterEnd(known, jsonlPath)) {
          this.takeBack(known);
          known.ranAt = (known.endedAt ?? 0) + 1;
          this.runAgain(known, undefined);
          known.background = true;
        }
        // #7918: named by a list or a notice before its parent was looked for.
        if (known.depth || (meta.spawnDepth ?? 0) < 2) continue;
      }
      // absent is foreground: CC 2.1.260 writes none for any agent; later sync
      // metas say foreground — add ONLY a `"background"` meta (#4599).
      if (meta.requestShape !== "background") continue;
      // #7774: its end was read before the tracker knew it (a resume reports what
      // ended with the program before). A start, a resume or a list brings it back.
      if (this.earlyEnds.has(id)) continue;
      if (meta.toolUseId && knownToolUseIds.has(meta.toolUseId)) continue;
      // #7774: written before this Claude process began, so what wrote it is gone.
      // Without this an agent that failed before a restart would run for ever.
      if (fileWrittenBefore(jsonlPath, this.bornAt - FILE_TIME_SLACK_MS))
        continue;
      // An unknown agent is added ONLY while its file is live, or once the search
      // for its parent has begun; a finished historical one is never carried.
      if (this.parentSearch.has(id) || this.fileIsLive(jsonlPath, now)) {
        const depth = meta.spawnDepth;
        // #4388 (R2): a depth-≥2 agent is nested — resolve its parent by the
        // `Agent` tool_use that launched it (its launch lives in the parent's
        // file). Depth-1 (and depth-less) agents stay top-level (flat).
        const parentAgentId = this.parentOf(id, meta, dir, entries, timeUp);
        if (parentAgentId === null) {
          this.metaWalk.putOff(id);
          break;
        }
        if (known) {
          known.depth = depth;
          known.parentAgentId = parentAgentId;
          continue;
        }
        this.addAgent({
          id,
          toolUseId: meta.toolUseId,
          agentType: meta.agentType ?? "agent",
          description: meta.description ?? "",
          background: true,
          depth,
          parentAgentId,
        });
      }
    }
    refreshTokens(this.agents, dir, changed =>
      this.figuresWalk.names(changed, timeUp)
    );
  }

  private driftCheck(
    agent: InternalAgent,
    jsonlPath: string,
    now: number
  ): void {
    // #7774: an agent that stands in Claude's last list runs. One that waits for
    // its own shell can be silent for long after a finished answer.
    // A list that is older than a background agent says nothing about it yet.
    if (this.lastList.has(agent.id)) return;
    if (agent.background && agent.firstSeenAt >= (this.lastListAt ?? Infinity))
      return;
    let st: Stats;
    try {
      st = agentFileStat(jsonlPath);
    } catch {
      return;
    }
    if (now - st.mtimeMs < DRIFT_SILENCE_MS) return;
    if (!this.fileEndsFinished(jsonlPath)) return;
    // Drift-done: no notification, no remove — set consumedAt so the T1 rule
    // (now > consumedAt of the LAST agent) still clears it at the next turn end.
    agent.status = "done";
    agent.endedBy = "file";
    agent.endReadAt = now;
    agent.endedAt = st.mtimeMs;
    agent.consumedAt = now;
  }

  /** A jsonl file is "live" if it grew within DRIFT_SILENCE_MS OR does not yet
   *  end in a finished assistant `stop_reason:"end_turn"` line. */
  private fileIsLive(jsonlPath: string, now: number): boolean {
    let st: Stats;
    try {
      st = agentFileStat(jsonlPath);
    } catch {
      return false; // no jsonl yet → not live
    }
    if (now - st.mtimeMs < DRIFT_SILENCE_MS) return true;
    return !this.fileEndsFinished(jsonlPath);
  }

  /**
   * #7774 (H1): the agent's file shows that it works again: it holds a line
   * stamped after the end and does not end in a finished answer. The write time
   * alone says nothing, because the last lines of a stopped agent are often
   * written after its end notice.
   */
  private workedAfterEnd(agent: InternalAgent, jsonlPath: string): boolean {
    const endedAt = agent.endedAt;
    if (endedAt === undefined) return false;
    let st: Stats;
    try {
      st = agentFileStat(jsonlPath);
    } catch {
      return false;
    }
    if (st.mtimeMs <= endedAt) return false;
    if (
      agent.judgedFileMtime === st.mtimeMs &&
      agent.judgedFileSize === st.size
    ) {
      return false;
    }
    agent.judgedFileMtime = st.mtimeMs;
    agent.judgedFileSize = st.size;
    const lines = readFileLines(jsonlPath, "whole");
    return lines.some(l => stampedAfter(l, endedAt)) && !endsFinished(lines);
  }

  private fileEndsFinished(jsonlPath: string): boolean {
    return endsFinished(readFileLines(jsonlPath));
  }

  private readMeta(id: string): AgentMeta | undefined {
    return this.subagentsDir ? readAgentMeta(this.subagentsDir, id) : undefined;
  }

  /** #4388 (R2): the `Agent` tool_use ids inside one agent file's `assistant` lines:
   *  a nested child's launch lives there. Cached by (size, mtime). */
  private agentToolUseIds(path: string): Set<string> {
    try {
      const st = agentFileStat(path);
      const cached = this.agentToolUseCache.get(path);
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        return cached.ids;
      }
      const ids = readAgentToolUseIds(path);
      this.agentToolUseCache.set(path, {
        size: st.size,
        mtimeMs: st.mtimeMs,
        ids,
      });
      return ids;
    } catch {
      return new Set();
    }
  }

  /**
   * #4388 (R2): resolve a nested child's parent — the candidate agent file whose
   * `Agent` tool_use ids include the child's `toolUseId`. Scans only the other
   * `agent-*.jsonl` files in the dir (bounded by the per-file cache above), never
   * the child's own file. #7918: null when the time of the pass is up before that; the
   * next search goes on with the files that are left, each is read once.
   */
  private parentOf(
    childId: string,
    meta: AgentMeta,
    dir: string,
    entries: readonly string[],
    timeUp: () => boolean
  ): string | null | undefined {
    if ((meta.spawnDepth ?? 0) < 2 || !meta.toolUseId) return undefined;
    const done = this.parentSearch.get(childId) ?? new Set<string>();
    this.parentSearch.set(childId, done);
    for (const name of entries) {
      const m = name.match(/^agent-(.+)\.jsonl$/);
      if (!m) continue;
      const pid = m[1];
      if (pid === childId || done.has(name)) continue; // never its own parent
      const path = join(dir, name);
      if (this.agentToolUseIds(path).has(meta.toolUseId)) return pid;
      done.add(name);
      if (timeUp()) return null;
    }
    return undefined;
  }

  // ───────────────────────────────── Turn end (T1) ──────────────────────────

  onTurnEnd(): void {
    this.maybeClear(this.now());
  }

  private maybeClear(now: number): void {
    // #4388 R3: "empty" counts shells too — the snapshot is non-null while either
    // an agent OR a shell is present.
    if (this.agents.size === 0 && this.shells.size === 0) {
      this.armedTurnEndAt = null;
      return;
    }
    if (this.runningCount() > 0) return; // active agents — never clear
    if (!this.allFinishedConsumed()) {
      // A done agent has no consumedAt yet (its `remove` may still arrive) —
      // arm ONE re-evaluation so a late `remove` can clear without a new turn.
      this.armedTurnEndAt = now;
      return;
    }
    const lastConsumed = this.maxConsumedAt();
    if (lastConsumed !== undefined && now > lastConsumed) {
      this.dropConsumed();
    } else {
      this.armedTurnEndAt = now;
    }
  }

  /** A turn end took in every end: all but the failed ones leave at once. */
  private dropConsumed(): void {
    for (const entry of this.ended()) {
      if (entry.status !== "error") this.leave(entry);
    }
    this.armedTurnEndAt = null;
  }

  // ──────────────────────── Leaving the list (#7774 R1, R2, R4) ─────────────

  /** What ended a while ago leaves, whatever else runs. Called at every tick. */
  sweep(): void {
    const now = this.now();
    for (const entry of this.ended()) {
      const linger =
        entry.status === "error" ? FAILED_LINGER_MS : DONE_LINGER_MS;
      if (now - (entry.endReadAt ?? now) >= linger) this.leave(entry);
    }
  }

  /** Everything that has ended leaves now, failed ones included. */
  clearFinished(): { agents: number; shells: number } {
    const before = { agents: this.agents.size, shells: this.shells.size };
    for (const entry of this.ended()) this.leave(entry);
    return {
      agents: before.agents - this.agents.size,
      shells: before.shells - this.shells.size,
    };
  }

  /** The files are worth a look: an agent is tracked, or left a short time ago
   *  and may be resumed without a line that says so, or the last look stopped. */
  wantsFileCheck(): boolean {
    return (
      this.metaWalk.unfinished ||
      this.agents.size > 0 ||
      (this.lastLeftAt !== undefined &&
        this.now() - this.lastLeftAt < DRIFT_SILENCE_MS)
    );
  }

  private ended(): Array<InternalAgent | ShellEntry> {
    return [...this.agents.values(), ...this.shells.values()].filter(
      e => e.status !== "running"
    );
  }

  /** The one way out of the list, for an entry that has ended. */
  private leave(entry: InternalAgent | ShellEntry): void {
    if (!("agentType" in entry)) {
      this.shells.delete(entry.id);
      remember(this.earlyEnds, entry.id, entry, MEMORY_CAP);
      return;
    }
    this.agents.delete(entry.id);
    for (const [toolUseId, id] of this.toolUseIndex) {
      if (id === entry.id) this.toolUseIndex.delete(toolUseId);
    }
    remember(this.left, entry.id, entry, LEFT_CAP);
    this.lastLeftAt = this.now();
  }

  /** The way back in: the caller then says that it runs, or how it ended. */
  private takeBack<E extends InternalAgent | ShellEntry>(
    entry: E | undefined
  ): E | undefined {
    if (!entry) return undefined;
    if ("agentType" in entry) {
      if (this.left.delete(entry.id)) this.agents.set(entry.id, entry);
    } else if (this.earlyEnds.get(entry.id) === entry) {
      this.earlyEnds.delete(entry.id);
      this.shells.set(entry.id, entry);
    }
    return entry;
  }

  // ───────────────────────────────── Snapshot ───────────────────────────────

  snapshot(): BackgroundAgentsSnapshot | null {
    // #4388 R3: non-null while either an agent OR a shell is present.
    if (this.agents.size === 0 && this.shells.size === 0) return null;
    let running = 0;
    let done = 0;
    let error = 0;
    for (const a of this.agents.values()) {
      if (a.status === "running") running += 1;
      else if (a.status === "error") error += 1;
      else done += 1;
    }
    const total = this.agents.size;
    // Cap the list at 50 (oldest finished dropped first); keep the running ones.
    const all = [...this.agents.values()];
    const runningAgents = all.filter(a => a.status === "running");
    const finished = all
      .filter(a => a.status !== "running")
      .sort((x, y) => (y.endedAt ?? y.startedAt) - (x.endedAt ?? x.startedAt));
    const room = Math.max(0, AGENT_LIST_CAP - runningAgents.length);
    // #7918: the hub takes no longer list than this one; the newest stay.
    const kept = [...runningAgents, ...finished.slice(0, room)].slice(
      -TASK_LIST_CAP
    );
    const agents = kept.map(a => ({
      id: a.id.slice(0, DESCRIPTION_CAP),
      ...(a.toolUseId
        ? { toolUseId: a.toolUseId.slice(0, DESCRIPTION_CAP) }
        : {}),
      agentType: a.agentType.slice(0, DESCRIPTION_CAP),
      description: a.description.slice(0, DESCRIPTION_CAP),
      status: a.status,
      startedAt: a.startedAt,
      ...(a.endedAt !== undefined ? { endedAt: a.endedAt } : {}),
      notifications: a.notifications,
      // #4385: the live per-agent token figure (present after the first reconcile).
      ...(a.tokens ? { tokens: { ...a.tokens } } : {}),
      // #4388 (R2): nested-tree fields, present only for a reconciled depth-≥2 agent.
      ...(a.depth !== undefined ? { depth: a.depth } : {}),
      ...(a.parentAgentId ? { parentAgentId: a.parentAgentId } : {}),
    }));
    // The agent counts above are agents-only (DD5). #4388 R3: shell counts ride
    // their own nested bucket, present only when shells exist (D-4388-D1 = A).
    const snap: BackgroundAgentsSnapshot = {
      running,
      done,
      error,
      total,
      agents,
    };
    if (this.shells.size > 0) {
      let sRunning = 0;
      let sDone = 0;
      let sError = 0;
      for (const s of this.shells.values()) {
        if (s.status === "running") sRunning += 1;
        else if (s.status === "error") sError += 1;
        else sDone += 1;
      }
      snap.shells = {
        running: sRunning,
        done: sDone,
        error: sError,
        total: this.shells.size,
      };
    }
    return snap;
  }

  // ───────────────────────────────── Helpers ────────────────────────────────

  private runningCount(): number {
    let n = 0;
    for (const a of this.agents.values()) if (a.status === "running") n += 1;
    for (const s of this.shells.values()) if (s.status === "running") n += 1; // #4388 R3
    return n;
  }

  private allFinishedConsumed(): boolean {
    for (const a of this.agents.values()) {
      if (a.status !== "running" && a.consumedAt === undefined) return false;
    }
    for (const s of this.shells.values()) {
      // #4388 R3: a finished shell must be consumed before the set can clear.
      if (s.status !== "running" && s.consumedAt === undefined) return false;
    }
    return true;
  }

  private maxConsumedAt(): number | undefined {
    let max: number | undefined;
    const consider = (c: number | undefined): void => {
      if (c !== undefined && (max === undefined || c > max)) max = c;
    };
    for (const a of this.agents.values()) consider(a.consumedAt);
    for (const s of this.shells.values()) consider(s.consumedAt); // #4388 R3
    return max;
  }

  /** Bound memory: keep all running + the newest AGENT_LIST_CAP finished. */
  private pruneFinished(): void {
    const finished = [...this.agents.values()].filter(
      a => a.status !== "running"
    );
    if (finished.length <= AGENT_LIST_CAP) return;
    finished
      .sort((x, y) => (x.endedAt ?? x.startedAt) - (y.endedAt ?? y.startedAt))
      .slice(0, finished.length - AGENT_LIST_CAP)
      .forEach(a => this.leave(a));
  }
}
