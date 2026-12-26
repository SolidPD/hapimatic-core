// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `startsUnderWay`: the daemon's register of session starts that have not ended
 * (issue #7463). The spawner opens an entry for every start that names a
 * session tag and closes it with the start's result, so a second Reconnect can
 * join the start that is under way instead of ending its process.
 *
 * Everything here is synchronous on purpose: the spawner looks and begins in
 * one step, so two presses that find a dead start cannot both replace it. The
 * register lives in the daemon's memory only; after a daemon restart it is
 * empty, and recovery takes over what runs in tmux.
 */
import { readFileSync } from "node:fs";
import { isProcessAlive } from "@/utils/process";
import { HAPI_SPAWN_PANE_SIGNATURE } from "./tmuxSpawnAdapter";
import type {
  SpawnSessionOptions,
  SpawnSessionResult,
} from "@/modules/common/rpcTypes";

/**
 * A start older than this is not joined any more, so a start that hangs (a tmux
 * command without a time limit, for example) never refuses a press for ever. By
 * its waits a Reconnect's start ends within about 100 s (20 s for a process, 60 s
 * for its report, 15 s in the cleanup), a respawn that does not await its report
 * (`awaitWebhook: false`: a switch, a renewal, a relaunch) within about 125 s (45,
 * 60, 15). A fresh start's clone, worktree and install are not in these sums.
 */
export const START_UNDER_WAY_MAX_MS = 180_000;

/** The resolved binding of a start that no account and no API key pays for. */
export const NO_BINDING = "none";

/** What decides whether a Reconnect fits a running start. */
export type StartRequest = Pick<
  SpawnSessionOptions,
  "accountUuid" | "apiKeyId" | "yolo"
>;

/** The signs the register reads; injected by tests. */
export interface StartsUnderWaySigns {
  /** Monotonic milliseconds: a step of the wall clock never moves an age. */
  now?: () => number;
  /** The process's command line, or null when it could not be read. */
  readCommandLine?: (pid: number) => string | null;
  isProcessAlive?: (pid: number) => boolean;
}

/** The start's own side of its entry. */
export interface StartHandle {
  /** The tmux pane's shell. Until it is known the start counts as running. */
  setShellPid(pid: number): void;
  /** The payer the daemon settled on (`bindingOf`, else `NO_BINDING`). */
  setResolvedBinding(binding: string): void;
  /** The request started nothing: the session's own wrapper was alive. */
  reattached(): void;
  /** Closes this entry only and gives its answer to whoever joined it. */
  end(result: SpawnSessionResult): void;
}

/** A running start that a Reconnect may join. */
export interface JoinableStart {
  ageMs: number;
  /**
   * Never rejects: the start's own result, once the start has ended. A start
   * that hangs gives none, and the hub's request limit ends that wait.
   */
  answer: Promise<SpawnSessionResult>;
}

interface StartEntry {
  readonly begunAt: number;
  readonly asked: string | null;
  readonly yolo: boolean;
  readonly answer: Promise<SpawnSessionResult>;
  resolved: string | null;
  shellPid: number | null;
  /** The session reported: the start is over, and its process is the session. */
  reported: boolean;
  /** The hub asked and was told "uncertain" because of this very start. */
  toldUncertain: boolean;
}

/**
 * Who pays, as ONE value: a session carries either an API key or an account.
 * Compared apart, a start on a key would fit a Reconnect that names an account.
 * Null when the request names neither.
 */
export function bindingOf(
  request: Pick<StartRequest, "accountUuid" | "apiKeyId">
): string | null {
  if (request.apiKeyId) return `key:${request.apiKeyId}`;
  if (request.accountUuid) return `account:${request.accountUuid}`;
  return null;
}

/**
 * Whether a tmux start's process has ended. The pane's shell runs
 * `bash <launch script> ; rm … ; exec bash` (`buildPaneInitialCommand`), so its
 * command line names the script until the launch is over. Ended means exactly
 * two things: the shell is gone, or its command line was read and no longer
 * names the script. Whatever is unsure counts as running (no PID yet, a failed
 * read, an empty text, a machine without /proc), because a wrong "ended" ends a
 * living start.
 */
export function startHasEnded(
  shellPid: number | null,
  alive: boolean,
  commandLine: string | null
): boolean {
  if (shellPid === null) return false;
  if (!alive) return true;
  if (!commandLine || commandLine.split("\0").join("").trim() === "") {
    return false;
  }
  return !commandLine.includes(HAPI_SPAWN_PANE_SIGNATURE);
}

function readProcCommandLine(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return null;
  }
}

export interface StartsUnderWay {
  begin(tag: string, request: StartRequest): StartHandle;
  /** The newest start of `tag`, when it still runs and `request` fits it. */
  joinable(tag: string, request: StartRequest): JoinableStart | null;
  /**
   * The hub's question: does a start of `tag` still run? The caller answers
   * "uncertain" on a yes, so the register notes it on that start.
   */
  isStarting(tag: string): boolean;
  /**
   * Issue #7582: the same question without the mark. For whoever only looks: a
   * start marked by `isStarting` may be ended later (`mustReplace`).
   */
  isUnderWay(tag: string): boolean;
  /**
   * Whether an order of an unsure hub must end what runs, because it has another
   * payer or posture than `request` asks for. A press is compared with the
   * NEWEST start of its session and with no other: a start that was replaced is
   * never asked again. A start that has reported is ended only when this daemon
   * itself had answered "uncertain" because of that very start; in every other
   * doubt the living session stays.
   */
  mustReplace(tag: string, request: StartRequest): boolean;
}

export function createStartsUnderWay(
  signs: StartsUnderWaySigns = {}
): StartsUnderWay {
  const now = signs.now ?? (() => performance.now());
  const readCommandLine = signs.readCommandLine ?? readProcCommandLine;
  const alive = signs.isProcessAlive ?? isProcessAlive;
  /**
   * Per tag, oldest first. An entry leaves when it ends without a report, when it
   * started nothing, or when a newer start of its tag reports. The last one that
   * reported stays until it is as old as the limit.
   */
  const startsByTag = new Map<string, StartEntry[]>();
  const isTooOld = (entry: StartEntry): boolean =>
    now() - entry.begunAt >= START_UNDER_WAY_MAX_MS;
  const newestOf = (tag: string): StartEntry | undefined =>
    startsByTag.get(tag)?.at(-1);
  const keep = (tag: string, starts: StartEntry[]): void => {
    if (starts.length > 0) startsByTag.set(tag, starts);
    else startsByTag.delete(tag);
  };

  const hasEnded = (entry: StartEntry): boolean => {
    const { shellPid } = entry;
    if (shellPid === null) return false;
    let commandLine: string | null = null;
    try {
      commandLine = readCommandLine(shellPid);
    } catch {
      // Unsure, so it counts as running.
    }
    return startHasEnded(shellPid, alive(shellPid), commandLine);
  };

  /**
   * The newest entry decides alone. An older one below it was replaced, so a
   * request that does not fit the newest must not fall through to it. The older
   * one counts again only when the newest ended without a report (it was refused,
   * say), and then its own shell says whether it was replaced.
   */
  const running = (tag: string): StartEntry | null => {
    const newest = newestOf(tag);
    return !newest || newest.reported || isTooOld(newest) || hasEnded(newest)
      ? null
      : newest;
  };

  /**
   * Only what a joined start could not put right again is compared: who pays,
   * and whether permissions are bypassed (a start launched with `--yolo`
   * outranks a stricter mode saved meanwhile).
   */
  const fits = (entry: StartEntry, request: StartRequest): boolean => {
    if (entry.yolo !== (request.yolo === true)) return false;
    const wanted = bindingOf(request);
    return (
      wanted === null || wanted === entry.asked || wanted === entry.resolved
    );
  };

  return {
    begin(tag, request) {
      let settle!: (result: SpawnSessionResult) => void;
      const entry: StartEntry = {
        begunAt: now(),
        asked: bindingOf(request),
        yolo: request.yolo === true,
        answer: new Promise<SpawnSessionResult>(resolve => {
          settle = resolve;
        }),
        resolved: null,
        shellPid: null,
        reported: false,
        toldUncertain: false,
      };
      for (const [other, starts] of startsByTag) {
        keep(
          other,
          starts.filter(start => !start.reported || !isTooOld(start))
        );
      }
      startsByTag.set(tag, [...(startsByTag.get(tag) ?? []), entry]);
      const leave = (): void =>
        keep(
          tag,
          (startsByTag.get(tag) ?? []).filter(start => start !== entry)
        );
      return {
        setShellPid(pid) {
          entry.shellPid = pid;
        },
        setResolvedBinding(binding) {
          entry.resolved = binding;
        },
        reattached: leave,
        end(result) {
          settle(result);
          const starts = startsByTag.get(tag) ?? [];
          const at = starts.indexOf(entry);
          if (at < 0 || entry.reported) return;
          if (result.type !== "success") return leave();
          entry.reported = true;
          startsByTag.set(tag, starts.slice(at));
        },
      };
    },
    joinable(tag, request) {
      const entry = running(tag);
      return entry && fits(entry, request)
        ? { ageMs: now() - entry.begunAt, answer: entry.answer }
        : null;
    },
    isUnderWay: tag => running(tag) !== null,
    isStarting(tag) {
      const entry = running(tag);
      if (entry) entry.toldUncertain = true;
      return entry !== null;
    },
    mustReplace(tag, request) {
      const newest = newestOf(tag);
      if (!newest || isTooOld(newest) || hasEnded(newest)) return false;
      return (
        !fits(newest, request) && (!newest.reported || newest.toldUncertain)
      );
    },
  };
}
