// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7546: the sessions a daemon's start could not read, "not read yet".
 *
 * A start that saw the process alive never lets a later question hear "dead":
 * whatever kept it from being listed (its folder away, too) counts as not read.
 *
 * THE RULE: "not in the daemon's list" is not "dead" while the start has not read
 * the session. Until one good read shows that it runs or has ended, nobody is
 * told "dead" and no Reconnect replaces what runs in its window. All callers
 * share one read per session: the minute loop (`readAll`), the hub's question
 * (`isSessionAlive`) and a Reconnect (`read`). A read ends nothing.
 *
 * The set lives as long as the daemon. A next start builds it anew, because it
 * walks every stored session again (`RecoveryService.unreadAfterStart`).
 */
import { configuration } from "@/configuration";
import type { RecoveryResult } from "@/recovery/types";
import type { PersistedSession } from "@/sessionPersistence";
import { TmuxManager } from "@/tmux";
import { TMUX_READ_TIMEOUT_MS } from "@/tmux/TmuxManager";
import { logger } from "@/ui/logger";
import { isProcessAlive } from "@/utils/process";
import type { DaemonContext } from "./daemonContext";
import type { TrackedSession } from "./types";

/**
 * The longest anybody waits for one read, and the longest a pass of the minute
 * loop takes. The hub gives a Reconnect 45 s (`server/src/sync/switchTarget.ts`).
 */
export const READ_LIMIT_MS = 20_000;
export const PASS_BUDGET_MS = 20_000;

/** A pass that still cannot read says so the first time and then every tenth. */
const WARN_EVERY_PASSES = 10;
/** How many sessions that line names. */
const WARN_NAMES = 5;

/** What a caller learns. `why` is set unless it runs. */
export interface SessionRead {
  outcome: RecoveryResult["outcome"];
  /** `unclear`: the name of the window somebody has to look at. */
  windowName?: string;
  /** `unclear`: it is proven that ANOTHER session runs in that window. */
  another?: true;
  why?: string;
}

/** The strict reads of a window, each with a time limit; a stand-in in tests. */
export type StrictReads = Pick<
  TmuxManager,
  "probePaneState" | "windowIsIdleShell" | "getWindowHapiSessionId"
>;

export interface UnreadSessionsDeps {
  /** `RecoveryService.readAgain`. */
  readAgain: (
    tag: string,
    stillWanted: () => boolean
  ) => Promise<RecoveryResult>;
  /** Whether a start of the session is under way (#7463). It is a question of
   *  the HUB's: it marks that start, so only `isSessionAlive` may ask it. */
  isStarting: (tag: string) => boolean;
  /** `SessionTracker.isTmuxWindowWrapperAlive`. */
  isWrapperAlive: (windowTarget: string) => Promise<boolean>;
  /** `RecoveryService.windowOfAnother`. */
  windowOfAnother: (tag: string) => Promise<string | null>;
  strict?: StrictReads;
}

export interface UnreadSessions {
  add(tag: string, why: string): void;
  /** Not read yet, and not in the list by another way meanwhile. */
  has(tag: string): boolean;
  /** The daemon has started a new process for it. */
  drop(tag: string): void;
  /** A start of the session begins: until the returned function is called, no
   *  read lists what it finds, or the list would hold the session twice. */
  hold(tag: string): () => void;
  read(tag: string): Promise<SessionRead>;
  readAll(): Promise<void>;
  isSessionAlive(tag: string): Promise<boolean | null>;
  /** The name of the window of ANY session when another session runs in it. Null
   *  when none does, and when that cannot be read within the limit: a Reconnect
   *  then goes on as it always did, so that nobody is locked out. */
  windowOfAnother(tag: string): Promise<string | null>;
}

/** The daemon's own tmux, read strictly and with a time limit. */
export function boundedTmux(): TmuxManager {
  return new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
    readTimeoutMs: TMUX_READ_TIMEOUT_MS,
  });
}

/** A session that was found running, with the window it was found in. */
type FoundSession = Pick<
  PersistedSession,
  "hapiSessionId" | "tmuxWindow" | "tmuxWindowIndex" | "tmuxWindowId"
>;

/** Adds a session that was found running to the daemon's list. */
function trackRecovered(
  list: DaemonContext["pidToTrackedSession"],
  found: FoundSession,
  pid: number
): void {
  list.set(pid, {
    startedBy: "daemon",
    pid,
    tmuxSessionId: found.hapiSessionId,
    tmuxWindow: found.tmuxWindow,
    tmuxWindowIndex: found.tmuxWindowIndex, // #1316
    tmuxWindowId: found.tmuxWindowId, // #3734
    persistedHapiSessionId: found.hapiSessionId,
  });
}

/**
 * Fills the daemon's list with the sessions its start found running, so that
 * they count toward the concurrency cap (#603). Hands back the ones whose process
 * was not found, by tag, with the reason: they are not read yet (#7546).
 *
 * #3734: each is asked by its `@N`, so two same-titled sessions map to their own
 * panes; by name both would map to the first window's.
 */
export async function loadRecovered(
  list: DaemonContext["pidToTrackedSession"],
  recovered: readonly FoundSession[],
  tmux: Pick<TmuxManager, "getWindowPid"> = boundedTmux()
): Promise<Map<string, string>> {
  const unread = new Map<string, string>();
  for (const session of recovered) {
    const pid = await tmux.getWindowPid(
      session.tmuxWindowId ?? session.tmuxWindow
    );
    if (!pid) {
      unread.set(session.hapiSessionId, "its process id could not be read");
    } else if (list.has(pid)) {
      // Two windows of one name: the later read finds each by its process.
      unread.set(session.hapiSessionId, "its window answered for another one");
    } else if (isProcessAlive(pid)) {
      trackRecovered(list, session, pid);
      logger.info(
        `[DAEMON RUN] Loaded recovered session into tracking map: ${session.hapiSessionId} (PID ${pid})`
      );
    } else {
      // The start found it running a moment ago: the next read tells which is true.
      unread.set(session.hapiSessionId, `its process ${pid} is not there`);
    }
  }
  return unread;
}

const carries = (entry: TrackedSession, tag: string): boolean =>
  entry.happySessionId === tag ||
  entry.persistedHapiSessionId === tag ||
  entry.tmuxSessionId === tag;

export function createUnreadSessions(
  ctx: Pick<DaemonContext, "pidToTrackedSession" | "shellPidToTrackedSession">,
  deps: UnreadSessionsDeps
): UnreadSessions {
  const strict = deps.strict ?? boundedTmux();
  /** Tag to the reason of the last read that did not settle it. */
  const waiting = new Map<string, string>();
  const reads = new Map<
    string,
    Promise<SessionRead & { timedOut?: boolean }>
  >();
  const held = new Map<string, number>();
  let lastRead: string | undefined;
  let passesInDoubt = 0;

  const listed = (tag: string): TrackedSession | undefined => {
    for (const list of [
      ctx.pidToTrackedSession,
      ctx.shellPidToTrackedSession,
    ]) {
      for (const entry of list.values()) if (carries(entry, tag)) return entry;
    }
    return undefined;
  };

  const has = (tag: string): boolean => {
    if (waiting.has(tag) && listed(tag)) waiting.delete(tag);
    return waiting.has(tag);
  };

  /** One read. `stillWanted` turns false when its caller has given up. */
  const readOnce = async (
    tag: string,
    stillWanted: () => boolean
  ): Promise<SessionRead & { timedOut?: boolean }> => {
    const settle = (what: string): void => {
      waiting.delete(tag);
      logger.info(
        `[DAEMON RUN] #7546: read ${tag}, which the start could not read: ${what}`
      );
    };
    const unread = (why: string) => ({ outcome: "unread" as const, why });
    const found = await deps.readAgain(tag, stillWanted);
    // What was read may be the start's own work, half done: never `unclear` then,
    // whose text sends the person to end what runs in the window.
    if (held.has(tag)) return unread("a start of it is under way");
    if (found.outcome === "ended") {
      // A start has replaced what was read, or listed it, in the meantime.
      if (!has(tag) || !stillWanted()) return unread("a start overtook it");
      settle(`it has ended (${found.error})`);
      return { outcome: "ended", why: found.error };
    }
    if (found.outcome !== "running") {
      return {
        outcome: found.outcome,
        windowName: found.windowName,
        another: found.another,
        why: found.error ?? "not read",
        timedOut: found.timedOut,
      };
    }
    if (!found.windowId || !found.record) return unread("no window was named");
    const pane = await strict.probePaneState(found.windowId);
    if (!pane.exists || pane.paneDead || pane.panePid === null) {
      return unread(`its process id in ${found.windowId} could not be read`);
    }
    // No `await` from here on: the list is looked at and filled in one step.
    if (!has(tag)) return { outcome: "running" };
    if (!stillWanted()) return unread("a start of it is under way");
    const holder = ctx.pidToTrackedSession.get(pane.panePid);
    if (holder) {
      return unread(
        `its process ${pane.panePid} is listed for another session, ${holder.persistedHapiSessionId ?? holder.happySessionId}`
      );
    }
    trackRecovered(ctx.pidToTrackedSession, found.record, pane.panePid);
    settle(`it runs (PID ${pane.panePid}), and is in the list now`);
    return { outcome: "running" };
  };

  /** The one read of `tag` under way, or a new one; never longer than the limit. */
  const readShared = (
    tag: string
  ): Promise<SessionRead & { timedOut?: boolean }> => {
    const underWay = reads.get(tag);
    if (underWay) return underWay;
    let over = false;
    const stillWanted = (): boolean =>
      !over && waiting.has(tag) && !held.has(tag);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = Promise.race([
      readOnce(tag, stillWanted).catch((error: unknown) => ({
        outcome: "unread" as const,
        why: error instanceof Error ? error.message : String(error),
      })),
      new Promise<SessionRead & { timedOut: true }>(resolve => {
        timer = setTimeout(
          () =>
            resolve({
              outcome: "unread",
              why: `not read within ${READ_LIMIT_MS / 1000} s`,
              timedOut: true,
            }),
          READ_LIMIT_MS
        );
      }),
    ]).then(result => {
      over = true;
      clearTimeout(timer);
      reads.delete(tag);
      if (result.why && waiting.has(tag)) waiting.set(tag, result.why);
      return result;
    });
    reads.set(tag, answer);
    return answer;
  };

  const readAll = async (): Promise<void> => {
    const tags = [...waiting.keys()].filter(tag => has(tag) && !held.has(tag));
    if (tags.length === 0) {
      passesInDoubt = 0;
      return;
    }
    // After the tag at which the last pass stopped, so that no tag starves.
    const from = lastRead ? tags.indexOf(lastRead) + 1 : 0;
    const order = [...tags.slice(from), ...tags.slice(0, from)];
    const endsAt = Date.now() + PASS_BUDGET_MS;
    for (const tag of order) {
      const left = endsAt - Date.now();
      if (left <= 0) break;
      lastRead = tag;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        readShared(tag),
        new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), left);
        }),
      ]);
      clearTimeout(timer);
      // The next one would wait on the same tmux.
      if (result.timedOut) break;
    }
    if (waiting.size === 0) {
      passesInDoubt = 0;
      return;
    }
    if (passesInDoubt++ % WARN_EVERY_PASSES !== 0) return;
    const names = [...waiting]
      .slice(0, WARN_NAMES)
      .map(([tag, why]) => `${tag}: ${why}`)
      .join("; ");
    logger.warn(
      `[DAEMON RUN] #7546: ${waiting.size} session(s) that the start could not read still cannot be read, after ${passesInDoubt} pass(es): ${names}`
    );
  };

  /**
   * Issue #1661: authoritative session-liveness probe for the server's
   * reconnect re-attach gate + the 5-min force-kill watchdog. Returns:
   *   true: it runs (re-attach; do NOT respawn)
   *   false: it is proven dead or idle, or the daemon knows nothing of it
   *         (caller may respawn it)
   *   null: uncertain: a start is under way (#7463), it is not read yet and
   *         cannot be read now (#7546), it is listed without a tmux window, or
   *         any fault (caller falls through: Fallback Preservation Rule)
   */
  const isSessionAlive = async (tag: string): Promise<boolean | null> => {
    try {
      if (deps.isStarting(tag)) return null;
      let tracked: TrackedSession | undefined;
      for (const entry of ctx.pidToTrackedSession.values()) {
        if (carries(entry, tag)) {
          tracked = entry;
          break;
        }
      }
      if (!tracked) {
        if (!has(tag)) return false;
        const { outcome } = await readShared(tag);
        return outcome === "running"
          ? true
          : outcome === "ended"
            ? false
            : null;
      }
      if (!tracked.tmuxWindow) return null;
      // #3734: probe by the tracked session's @N when known, so a
      // same-title collision reports on THIS window, not a sibling's.
      const target = tracked.tmuxWindowId ?? tracked.tmuxWindow;
      if (await deps.isWrapperAlive(target)) return true;
      // #7546 (D2): that says "no" also when a read failed, and a "no" ends the
      // process. So "dead" needs a proof: no pane, or an empty shell. The shell
      // is asked first, because an ended session's shell can carry its tag.
      const pane = await strict.probePaneState(target);
      if (!pane.exists || pane.paneDead) return false;
      if (await strict.windowIsIdleShell(target)) return false;
      const own =
        tracked.persistedHapiSessionId ?? tracked.tmuxSessionId ?? tag;
      return (await strict.getWindowHapiSessionId(target, true)) === own
        ? true
        : null;
    } catch (error) {
      logger.warn(
        `[DAEMON RUN] isSessionAlive(${tag}) failed: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  };

  return {
    add: (tag, why) => {
      if (!listed(tag)) waiting.set(tag, why);
    },
    has,
    drop: tag => {
      waiting.delete(tag);
    },
    hold: tag => {
      if (!waiting.has(tag)) return () => {};
      held.set(tag, (held.get(tag) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (held.get(tag) ?? 1) - 1;
        if (left > 0) held.set(tag, left);
        else held.delete(tag);
      };
    },
    read: async tag => {
      const { timedOut: _timedOut, ...read } = await readShared(tag);
      return read;
    },
    readAll,
    isSessionAlive,
    windowOfAnother: async tag => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          deps.windowOfAnother(tag),
          new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), READ_LIMIT_MS);
          }),
        ]);
      } catch (error) {
        logger.debug(
          `[DAEMON RUN] #7546: whether another session runs in the window of ${tag} could not be read: ${error instanceof Error ? error.message : String(error)}`
        );
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
