// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #1507 / #4679: restart the sessions bound to an account after its OAuth
 * token was rotated, so each running `claude` process picks up the fresh token
 * (its `CLAUDE_CODE_OAUTH_TOKEN` env is frozen at spawn).
 *
 * Extracted from the inline closure in `daemon/run.ts` (#4679) so the retry
 * behaviour is unit-testable.
 *
 * Issue #7735: THE HUB DECIDES, THE DAEMON ONLY ASKS, and a waiting restart is
 * neither lost nor doubled.
 *
 *   - A renewal makes a wait for every session bound to the account, also for one
 *     that reads as not active, and the daemon asks again every
 *     `retryIntervalMs`. Before the list of sessions is read, and while it cannot
 *     be, one wait of the account stands for them.
 *   - What ends a wait, and nothing else does: a success; an answer of the hub
 *     with a code of its own other than `not_active`; a session that the hub does
 *     not know any more; an archived record of a session that is not active; and
 *     the wait's own process, when this machine has it no more and the session
 *     reads as not active or shows another `hostPid`: what stands in its place
 *     took the new sign-in at its start. Another number alone ends nothing: a
 *     second program (`hapi` typed in the session's own shell) changes it and
 *     ends, and the first one lives on with the old sign-in. Only for a session
 *     of another machine, whose process cannot be looked at from here, another
 *     number is enough. No answer, an error without a code, a list that fails and
 *     "not active" are doubts: the wait stands. A session that is not active is
 *     not asked for.
 *   - The waits stand in one small file (`waitsFile`), so a restart of the daemon
 *     loses none. It holds ids, a time and a process number, no secret.
 *   - After `forceAfterMs` of waiting the daemon sends `force: true`. A hub since
 *     #7735 skips nothing for it and only tells the operator about a protected
 *     session that waits; a hub of v1.10.1 skips its busy guard. 0 disables it.
 *   - At most one wait exists per session: a newer renewal replaces the older.
 *
 * Kept from #1507: the per-account in-flight guard (no concurrent restart
 * passes for the same account, R4) and the `RestartSummary` first-attempt tally
 * the force-refresh harness asserts on (#1547).
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { RestartSummary } from "@/modules/common/rpcTypes";

/** The logger surface the restarter writes to (the daemon passes `@/ui/logger`). */
export interface RestarterLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export interface BoundSessionRestarterDeps {
  serverUrl: string;
  cliApiToken?: string;
  /** Send `force` after this long of waiting (ms); 0 disables it. */
  forceAfterMs: number;
  /** Where the waits stand (#7735). Absent: in memory only. */
  waitsFile?: string;
  /** This machine: the process number of a session elsewhere says nothing here. */
  machineId?: string;
  /**
   * Is the daemon's own connection to the hub up? The hub needs it to start a
   * session again, so a wait read from the file is not asked for before.
   */
  isConnected?: () => boolean;
  /** Gap between attempts while the server defers (ms). Default 30_000. */
  retryIntervalMs?: number;
  logger: RestarterLogger;
  /** Test seams. */
  fetch?: typeof fetch;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
}

export interface BoundSessionRestarter {
  /** Restart every session bound to `accountUuid`; see the module doc. */
  restartBoundSessions(accountUuid: string): Promise<RestartSummary>;
  /** Sessions whose restart still waits. */
  pendingCount(): number;
  /** Cancel every scheduled retry (daemon shutdown). The file stays. */
  stop(): void;
}

/** Every Nth consecutive deferral of one session is logged at info. */
const DEFERRAL_LOG_EVERY = 10;

interface PendingChain {
  accountUuid: string;
  deferrals: number;
  /** Whether the "still waiting" warning was already logged for this chain. */
  forced: boolean;
  /** Undefined while a question for it is under way. */
  timer: unknown;
  /** The renewal this chain carries on (#7405 Task 15). */
  renewal: Renewal;
  /** The session's process when the wait began; a missing number judges nothing. */
  hostPid?: number;
  /** Read from the file, and not asked for since. */
  fromFile?: boolean;
}

/** One wait of the account, while the list of its sessions cannot be read. */
interface AccountWait {
  startedAt: number;
  timer: unknown;
  fromFile?: boolean;
}

/** The waits as they stand in the file. */
const StoredWaits = z.object({
  sessions: z.array(
    z.object({
      // It becomes a part of a URL.
      sessionId: z.string().regex(/^[\w-]+$/),
      accountUuid: z.string(),
      startedAt: z.number(),
      hostPid: z.number().optional(),
    })
  ),
  accounts: z.array(
    z.object({ accountUuid: z.string(), startedAt: z.number() })
  ),
});
type StoredWaits = z.infer<typeof StoredWaits>;

/** Missing or empty: no waits. Broken: no waits, and one warning. */
function readWaits(file: string, log: RestarterLogger): StoredWaits {
  try {
    const text = readFileSync(file, "utf8");
    if (text.trim() !== "") return StoredWaits.parse(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(
        `[TOKEN_REFRESH] the waiting restarts in ${file} cannot be read, so none is carried over`
      );
    }
  }
  return { sessions: [], accounts: [] };
}

/** Certain only: every other error, and a process of another user, is a doubt. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** What the daemon reads of a session in the hub's list. */
interface ListedSession {
  id: string;
  active?: boolean;
  metadata?: {
    accountUuid?: string;
    hostPid?: number;
    lifecycleState?: string;
    machineId?: string;
  } | null;
}

/**
 * #7405 Task 15: the sign-in renewals this daemon is restarting a session for,
 * by session id. The hub asks it (`POST /token-refresh-pending` on the control
 * server) before a protected session's token-refresh restart passes, so that
 * restart serves this daemon's own renewal and nothing else. An entry is made
 * before a renewal's first attempt and removed whenever that renewal ends.
 */
interface Renewal {
  accountUuid: string;
  startedAt: number;
}
const renewals = new Map<string, Renewal>();

function endRenewal(sessionId: string, renewal: Renewal): void {
  if (renewals.get(sessionId) === renewal) renewals.delete(sessionId);
}

/** When this daemon's pending renewal of `(sessionId, accountUuid)` began, or null. */
export function tokenRefreshRenewalStartedAt(
  sessionId: string,
  accountUuid: string
): number | null {
  const renewal = renewals.get(sessionId);
  return renewal && renewal.accountUuid === accountUuid
    ? renewal.startedAt
    : null;
}

/** Whether this daemon is restarting `sessionId` for a renewal of `accountUuid` now. */
export function isTokenRefreshRestartPending(
  sessionId: string,
  accountUuid: string
): boolean {
  return tokenRefreshRenewalStartedAt(sessionId, accountUuid) !== null;
}

/** The hub refused to list the sessions. */
class ListRefused extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export function createBoundSessionRestarter(
  deps: BoundSessionRestarterDeps
): BoundSessionRestarter {
  const doFetch = deps.fetch ?? fetch;
  const schedule =
    deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel =
    deps.clearTimeout ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = deps.now ?? Date.now;
  const retryIntervalMs = deps.retryIntervalMs ?? 30_000;
  const log = deps.logger;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (deps.cliApiToken) {
    headers["Authorization"] = `Bearer ${deps.cliApiToken}`;
  }

  const refreshingAccounts = new Set<string>();
  const pending = new Map<string, PendingChain>();
  const accountWaits = new Map<string, AccountWait>();
  let stopped = false;

  let stored = "";
  let writeFailed = false;
  /** Brings the file in line with the waits; a write that fails changes nothing else. */
  const save = (): void => {
    if (!deps.waitsFile || stopped) return;
    const waits: StoredWaits = {
      sessions: [...pending].map(([sessionId, chain]) => ({
        sessionId,
        accountUuid: chain.accountUuid,
        startedAt: chain.renewal.startedAt,
        hostPid: chain.hostPid,
      })),
      accounts: [...accountWaits].map(([accountUuid, { startedAt }]) => ({
        accountUuid,
        startedAt,
      })),
    };
    const text = JSON.stringify(waits);
    if (text === stored) return;
    const beside = `${deps.waitsFile}.${process.pid}.tmp`;
    try {
      writeFileSync(beside, text, { mode: 0o600 });
      renameSync(beside, deps.waitsFile);
      stored = text;
      writeFailed = false;
    } catch (error) {
      if (!writeFailed) {
        log.warn(
          `[TOKEN_REFRESH] the waiting restarts cannot be written to ${deps.waitsFile} (${error instanceof Error ? error.message : String(error)}); they go on, but a restart of the daemon would lose them`
        );
      }
      writeFailed = true;
      try {
        rmSync(beside, { force: true });
      } catch {
        // Nothing depends on it.
      }
    }
  };

  const dropChain = (sessionId: string, chain: PendingChain): void => {
    if (pending.get(sessionId) === chain) {
      cancel(chain.timer);
      pending.delete(sessionId);
      save();
    }
    endRenewal(sessionId, chain.renewal);
  };

  const listSessions = async (): Promise<ListedSession[]> => {
    const resp = await doFetch(`${deps.serverUrl}/cli/sessions`, { headers });
    if (!resp.ok) throw new ListRefused(resp.status);
    const { sessions } = (await resp.json()) as { sessions: ListedSession[] };
    return sessions;
  };

  let listing: Promise<ListedSession[] | null> | null = null;
  /** The list for a retry, null when it failed. Waits that are due together share one read. */
  const listForRetry = (): Promise<ListedSession[] | null> =>
    (listing ??= listSessions()
      .catch(() => null)
      .finally(() => {
        listing = null;
      }));

  /** Why a wait is over by what the hub shows of its session, or null. */
  const whyOver = (
    session: ListedSession,
    hostPid: number | undefined
  ): string | null => {
    const seen = session.metadata;
    // A living session can read as archived: somebody typed `hapi` in its own
    // shell and left it.
    if (seen?.lifecycleState === "archived" && !session.active) {
      return "it is archived";
    }
    // The wait's own process, not the one that the record shows by now. While it
    // gives signs of life under its number it runs, whatever that number says here
    // (in a jail of its own a process has a number of that jail).
    const pid = hostPid ?? seen?.hostPid;
    const runs = session.active && seen?.hostPid === pid;
    const elsewhere =
      deps.machineId && seen?.machineId && seen.machineId !== deps.machineId;
    // Its process cannot be looked at from here, so the number has to do.
    if (elsewhere && seen?.hostPid && seen.hostPid !== pid)
      return "a new process took the new sign-in at its start";
    if (!runs && pid && !elsewhere && processGone(pid)) {
      return "its process has ended";
    }
    return null;
  };

  type AttemptResult =
    | { kind: "restarted" }
    | { kind: "deferred"; reason: string }
    /** The hub does not know the session. */
    | { kind: "unknown"; detail: string }
    /** The hub's own word: this restart will not come. */
    | { kind: "refused"; detail: string }
    /** No answer, or one that settles nothing: the wait stands. */
    | { kind: "unsettled"; detail: string };

  const attempt = async (
    sessionId: string,
    accountUuid: string,
    force: boolean
  ): Promise<AttemptResult> => {
    let r: Response;
    try {
      r = await doFetch(
        `${deps.serverUrl}/cli/sessions/${sessionId}/token-refresh`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(
            force ? { accountUuid, force } : { accountUuid }
          ),
        }
      );
    } catch (e) {
      // The local server did not answer (e.g. it is restarting).
      return {
        kind: "unsettled",
        detail: e instanceof Error ? e.message : String(e),
      };
    }
    if (r.status === 202) {
      const body = (await r.json().catch(() => null)) as {
        reason?: string;
      } | null;
      return { kind: "deferred", reason: body?.reason ?? "deferred" };
    }
    if (r.ok) return { kind: "restarted" };
    const text = await r.text().catch(() => "");
    let code: string | undefined;
    try {
      code = (JSON.parse(text) as { code?: string }).code;
    } catch {
      code = undefined;
    }
    const detail = `HTTP ${r.status} ${text}`.trim();
    if (r.status === 404) return { kind: "unknown", detail };
    if (code && code !== "not_active") return { kind: "refused", detail };
    return { kind: "unsettled", detail };
  };

  /** The next question about a wait, one interval from now. */
  const askAgain = (sessionId: string, chain: PendingChain): void => {
    if (pending.get(sessionId) !== chain) return;
    chain.timer = schedule(() => void retry(sessionId, chain), retryIntervalMs);
    save();
  };

  const waitsOn = (
    sessionId: string,
    chain: PendingChain,
    why: string
  ): void => {
    chain.deferrals++;
    const line = `[TOKEN_REFRESH] session ${sessionId} still waits for its restart (${why}), asked ${chain.deferrals} time(s), again in ${Math.round(retryIntervalMs / 1000)}s`;
    if (chain.deferrals % DEFERRAL_LOG_EVERY === 0) log.info(line);
    else log.debug(line);
    askAgain(sessionId, chain);
  };

  const over = (sessionId: string, chain: PendingChain, why: string): void => {
    log.info(
      `[TOKEN_REFRESH] session ${sessionId} needs no restart any more: ${why}`
    );
    dropChain(sessionId, chain);
  };

  /** One question about a wait. */
  const retry = async (
    sessionId: string,
    chain: PendingChain
  ): Promise<void> => {
    if (pending.get(sessionId) !== chain) return; // superseded or stopped
    if (chain.fromFile && deps.isConnected?.() === false) {
      askAgain(sessionId, chain);
      return;
    }
    const sessions = await listForRetry();
    if (pending.get(sessionId) !== chain) return;
    if (!sessions) {
      waitsOn(sessionId, chain, "the hub's list of sessions cannot be read");
      return;
    }
    chain.fromFile = undefined;
    const session = sessions.find(s => s.id === sessionId);
    if (session) {
      const why = whyOver(session, chain.hostPid);
      if (why) {
        over(sessionId, chain, why);
        return;
      }
      chain.hostPid ??= session.metadata?.hostPid;
      if (!session.active) {
        waitsOn(sessionId, chain, "it reads as not active");
        return;
      }
    }
    const waited = now() - chain.renewal.startedAt;
    const force = deps.forceAfterMs > 0 && waited >= deps.forceAfterMs;
    if (force && !chain.forced) {
      chain.forced = true;
      log.warn(
        `[TOKEN_REFRESH] session ${sessionId}: its restart for the new sign-in is still waiting after ${Math.round(waited / 60_000)} minutes; the hub decides`
      );
    }
    const result = await attempt(sessionId, chain.accountUuid, force);
    if (pending.get(sessionId) !== chain) return;
    switch (result.kind) {
      case "restarted":
        log.info(
          `[TOKEN_REFRESH] session ${sessionId} restarted with fresh token after ${chain.deferrals} deferral(s)`
        );
        dropChain(sessionId, chain);
        return;
      case "refused":
        log.warn(
          `[TOKEN_REFRESH] failed to restart session ${sessionId}: ${result.detail}`
        );
        dropChain(sessionId, chain);
        return;
      case "unknown":
        // Not in the list either: deleted. Still listed: a doubt.
        if (!session) over(sessionId, chain, "the hub does not know it");
        else waitsOn(sessionId, chain, result.detail);
        return;
      case "deferred":
        waitsOn(sessionId, chain, result.reason);
        return;
      case "unsettled":
        waitsOn(sessionId, chain, result.detail);
        return;
    }
  };

  /** One question for the list, by the account's own wait. */
  const retryAccount = async (
    accountUuid: string,
    wait: AccountWait
  ): Promise<void> => {
    if (accountWaits.get(accountUuid) !== wait) return;
    if (
      refreshingAccounts.has(accountUuid) ||
      (wait.fromFile && deps.isConnected?.() === false)
    ) {
      askListAgain(accountUuid, wait);
      return;
    }
    await pass(accountUuid, wait.startedAt);
  };

  const askListAgain = (accountUuid: string, wait: AccountWait): void => {
    if (accountWaits.get(accountUuid) !== wait) return;
    wait.timer = schedule(
      () => void retryAccount(accountUuid, wait),
      retryIntervalMs
    );
  };

  const dropAccountWait = (accountUuid: string): void => {
    cancel(accountWaits.get(accountUuid)?.timer);
    accountWaits.delete(accountUuid);
  };

  const restartBoundSessions = (accountUuid: string): Promise<RestartSummary> =>
    pass(accountUuid, now());

  /** The first question for every session bound to an account whose sign-in is new. */
  const pass = async (
    accountUuid: string,
    startedAt: number
  ): Promise<RestartSummary> => {
    const summary: RestartSummary = {
      skipped: false,
      boundCount: 0,
      restarted: 0,
      busy: 0,
      failed: 0,
      errors: [],
    };
    if (refreshingAccounts.has(accountUuid)) {
      log.debug(
        `[TOKEN_REFRESH] already restarting sessions for account ${accountUuid}, skipping`
      );
      return { ...summary, skipped: true };
    }
    refreshingAccounts.add(accountUuid);
    // Until the list is read, the account's own wait stands for its sessions.
    dropAccountWait(accountUuid);
    const accountWait: AccountWait = { startedAt, timer: undefined };
    accountWaits.set(accountUuid, accountWait);
    save();
    const begun: Array<{ session: ListedSession; chain: PendingChain }> = [];
    try {
      for (const session of await listSessions()) {
        if (stopped) return summary;
        if (session.metadata?.accountUuid !== accountUuid) continue;
        if (whyOver(session, undefined)) continue;
        // R7: a newer rotation replaces any chain still pending for the session.
        const previous = pending.get(session.id);
        if (previous) {
          cancel(previous.timer);
          endRenewal(session.id, previous.renewal);
        }
        const renewal: Renewal = { accountUuid, startedAt };
        const chain: PendingChain = {
          accountUuid,
          deferrals: 0,
          forced: false,
          timer: undefined,
          renewal,
          hostPid: session.metadata.hostPid,
        };
        pending.set(session.id, chain);
        renewals.set(session.id, renewal);
        begun.push({ session, chain });
      }
      dropAccountWait(accountUuid);
      save();
      const bound = begun.filter(({ session }) => session.active);
      summary.boundCount = bound.length;
      log.info(
        `[TOKEN_REFRESH] restarting ${bound.length} session(s) bound to account ${accountUuid}; ${begun.length - bound.length} more read as not active and wait`
      );
      for (const { session, chain } of bound) {
        if (pending.get(session.id) !== chain) continue; // superseded or stopped
        // The summary tallies the FIRST attempt per session (#1547).
        const result = await attempt(session.id, accountUuid, false);
        chain.deferrals = 1;
        switch (result.kind) {
          case "restarted":
            summary.restarted++;
            log.info(
              `[TOKEN_REFRESH] session ${session.id} restarted with fresh token`
            );
            dropChain(session.id, chain);
            break;
          case "deferred":
            summary.busy++;
            log.info(
              `[TOKEN_REFRESH] session ${session.id} waits for its restart (${result.reason})`
            );
            break;
          case "unknown":
          case "refused":
          case "unsettled":
            summary.failed++;
            summary.errors.push(`session ${session.id}: ${result.detail}`);
            log.warn(
              `[TOKEN_REFRESH] failed to restart session ${session.id}: ${result.detail}${result.kind === "refused" ? "" : "; it is asked for again"}`
            );
            if (result.kind === "refused") dropChain(session.id, chain);
            break;
        }
      }
    } catch (err) {
      if (err instanceof ListRefused) {
        log.warn(
          `[TOKEN_REFRESH] failed to list sessions for restart: ${err.status}`
        );
        summary.errors.push(`list sessions failed: HTTP ${err.status}`);
      } else {
        const why = err instanceof Error ? err.message : String(err);
        log.warn(`[TOKEN_REFRESH] error in restartBoundSessions: ${why}`);
        summary.errors.push(why);
      }
    } finally {
      refreshingAccounts.delete(accountUuid);
      // Whatever this pass did not settle is asked for again.
      askListAgain(accountUuid, accountWait);
      for (const { session, chain } of begun) askAgain(session.id, chain);
    }
    return summary;
  };

  // The waits of the daemon before this one. A protected session's restart passes
  // the hub only while `renewals` holds it, with its first start time.
  if (deps.waitsFile) {
    const { sessions, accounts } = readWaits(deps.waitsFile, log);
    for (const { sessionId, accountUuid, startedAt, hostPid } of sessions) {
      const renewal: Renewal = { accountUuid, startedAt };
      const chain: PendingChain = {
        accountUuid,
        deferrals: 0,
        forced: false,
        timer: undefined,
        renewal,
        hostPid,
        fromFile: true,
      };
      pending.set(sessionId, chain);
      renewals.set(sessionId, renewal);
    }
    for (const { accountUuid, startedAt } of accounts) {
      const wait: AccountWait = { startedAt, timer: undefined, fromFile: true };
      accountWaits.set(accountUuid, wait);
    }
    // Only now: the first of these writes the file anew from both lists.
    for (const [sessionId, chain] of pending) askAgain(sessionId, chain);
    for (const [uuid, wait] of accountWaits) askListAgain(uuid, wait);
    if (sessions.length + accounts.length > 0) {
      log.info(
        `[TOKEN_REFRESH] ${sessions.length} session(s) and ${accounts.length} account(s) still wait for a restart from before this daemon's start`
      );
    }
  }

  return {
    restartBoundSessions,
    pendingCount: () => pending.size,
    stop: () => {
      stopped = true; // from here on the file is left alone
      for (const [sessionId, chain] of pending) dropChain(sessionId, chain);
      for (const accountUuid of accountWaits.keys())
        dropAccountWait(accountUuid);
    },
  };
}
