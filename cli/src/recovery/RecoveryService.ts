// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Recovery Service
 *
 * Handles recovery of Claude sessions after Hapimatic restarts.
 * On startup, checks for persisted sessions and validates they
 * still exist in tmux with running processes.
 */

import fs from "fs/promises";
import { basename, dirname, join } from "node:path";

import { configuration } from "@/configuration";
import { logger } from "@/ui/logger";
import { TmuxManager } from "@/tmux";
import {
  describeTmuxFailure,
  isTmuxTimeoutError,
  TMUX_READ_TIMEOUT_MS,
} from "@/tmux/TmuxManager";
import {
  isDoubt,
  type OwnWindowState,
  readOwnWindowState,
  readWindowState,
  WindowDoubt,
  windowsRunning,
} from "@/tmux/ownWindowState";
import { sessionRunsBelowTmux } from "@/tmux/sessionProcess";
import { isTmuxNameOf } from "@/tmux/tmuxArgEscape";
import {
  describeOwnershipFailure,
  resolveOwnedWindow,
} from "@/tmux/windowOwnership";
import { createSessionStore } from "@/sessionPersistence";
import { isPendingKillStale } from "@/sessionPersistence/types";
import type { PersistedSession, SessionStatus } from "@/sessionPersistence";
import { prunedSideFilePath } from "@/sessionPersistence/sessionStore";
import {
  formatPruneSummary,
  resolvePruneMode,
  runPrunePass,
} from "@/sessionPersistence/prunePolicy";
import {
  createSourceBranchFetchCoalescer,
  type SourceBranchFetch,
} from "@/daemon/worktree";
import { ResumeConfigResyncQueue } from "./resumeConfigResync";
import {
  NotOwnPlaceError,
  openOwnFolder,
  type OwnFolder,
  removeOwnEntryInTurns,
} from "@hapi/protocol/ownFolder";
import type {
  RecoveryOutcome,
  RecoveryStatus,
  RecoveryResult,
  RecoveryError,
  RecoveryServiceOptions,
} from "./types";

// Issue #5117: moved beside the re-sync queue; re-exported for existing importers.
export { isHapimaticPrivateCwd } from "./resumeConfigResync";

/**
 * Issue #4453: why a session was skipped for this pass, its record and window
 * left as they are: a tmux call that timed out, another fault, or not read at
 * all because tmux had stopped answering.
 */
type SkipCause = "timeout" | "fault" | "unread";

/**
 * Issue #7546: a read after the start, by `readAgain`. It ends no window and
 * writes no record, only a status, and that only while `stillWanted()` is true:
 * a start of the session or a caller that waited too long can have overtaken it.
 */
interface LateRead {
  stillWanted: () => boolean;
  /** Only "does ANOTHER session run in its window?": it stops right after that
   *  question and never looks through the other windows. */
  glance?: boolean;
}

/** What `recoverSession` hands to the late judgement of one window (#7546). */
interface JudgedRead extends Pick<LateRead, "glance"> {
  result: RecoveryResult;
  setStatus: (status: SessionStatus) => Promise<void>;
  skip: (
    read: string,
    error: unknown,
    window?: { id: string; name?: string }
  ) => RecoveryResult;
}

/** #4453: this many timed-out skips in a row end a round. */
const TIMEOUTS_ENDING_A_ROUND = 2;

/** #4453: between the two rounds, how often and how long tmux is asked again. */
const RETRY_LISTING_EVERY_MS = 5_000;
const RETRY_LISTING_FOR_MS = 60_000;

/**
 * Issue #4453: runs one strict tmux read and hands a throw back as a value.
 * `recoverSession` uses it for every strict read, because its outer catch
 * writes `error` on ANY throw, which is the opposite of what a fault means.
 */
async function strictRead<T>(
  read: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Issue #7546: `readWindowState`, with the empty shell asked before the tag. The
 * shell an ended session left can carry that session's tag in its environment,
 * and it is empty all the same.
 */
async function readLateState(
  tmux: TmuxManager,
  id: string
): Promise<OwnWindowState> {
  const pane = await tmux.probePaneState(id);
  if (pane.exists && !pane.paneDead && (await tmux.windowIsIdleShell(id))) {
    return "idle";
  }
  return readWindowState(tmux, id);
}

export class RecoveryService {
  private readonly hapiHome: string;
  private readonly tmuxSessionName: string;
  private readonly autoRecover: boolean;
  // Issue #5117: bounds the resume-time .claude/ re-sync fan-out.
  private readonly resumeResync = new ResumeConfigResyncQueue();

  private status: RecoveryStatus = {
    totalPersisted: 0,
    recovered: 0,
    failed: 0,
    needsReconnect: 0,
    inProgress: 0,
    lastRecoveryAt: null,
    errors: [],
  };

  private initialized = false;

  /**
   * #4320 R5: whether this boot's strict store read (taken before
   * `markAllOffline`) succeeded with no `.corrupted.*` file beside the store.
   * When false, the prune pass and the Codex-home GC were skipped this boot,
   * and `initializeRecovery` skips `cleanupGhostWindows` too.
   */
  private storeReadable = true;

  /** #7546: the sessions this start left unread, by tag, each with the reason. */
  private readonly unread = new Map<string, string>();

  /** #7546: how many of them have lost their folder, and were judged all the same. */
  private foldersGone = 0;

  /** #7546: how many this start could not judge. */
  private unjudged = 0;

  /** #7546: the sessions this start found running, by tag. */
  private ran: string[] = [];

  constructor(options: RecoveryServiceOptions) {
    this.hapiHome = options.hapiHome;
    this.tmuxSessionName = options.tmuxSessionName;
    this.autoRecover = options.autoRecover ?? true;
  }

  /**
   * Initialize the recovery service
   * Should be called on Hapimatic server startup
   *
   * @param serverSessionTags Optional set of valid session tags from the server.
   *        If provided, sessions NOT in this set will be immediately marked as error
   *        and excluded from recovery. This prevents stale local sessions from
   *        incorrectly claiming tmux windows that belong to valid sessions.
   */
  async initialize(serverSessionTags?: Set<string>): Promise<void> {
    if (this.initialized) {
      logger.debug("[RecoveryService] Already initialized");
      return;
    }

    logger.info("[RecoveryService] Initializing...");

    const store = createSessionStore(this.hapiHome);

    // #4320 R2: remove temp files a writer left when it died before its rename.
    await store.sweepStaleTemps().catch(err => {
      logger.debug(`[RecoveryService] Stale temp sweep failed: ${err}`);
    });

    // #4320 R5: read the store strictly BEFORE markAllOffline, because every
    // locked writer replaces a missing or unparseable store with a valid empty
    // one, which a later strict read would accept. A store that cannot be read,
    // or a `.corrupted.*` file beside it, holds back this boot's destructive
    // steps (the prune pass, the Codex-home GC, the ghost-window cleanup).
    // #4320 fix round 3: when the strict read itself failed, this boot also
    // writes nothing to the store (no offline marking, no recovery walk), so
    // the next boot meets the same store and holds back again, until the store
    // reads again.
    const boot = await this.checkStoreReadable(store, serverSessionTags);
    this.storeReadable = boot.cleanupAllowed;

    // Mark all sessions as offline initially
    if (boot.storeRead) {
      await store.markAllOffline();
      logger.debug("[RecoveryService] Marked all sessions as offline");
    }

    // If server validation is provided, mark invalid sessions as error BEFORE recovery
    if (serverSessionTags && boot.storeRead) {
      const sessions = await store.getAll();
      for (const session of sessions) {
        if (!serverSessionTags.has(session.hapiSessionId)) {
          logger.info(
            `[RecoveryService] Session not found on server, marking as error: ${session.hapiSessionId}`
          );
          await store.updateStatus(session.hapiSessionId, "error");
        } else if (
          session.pendingKill &&
          isPendingKillStale(session.pendingKill)
        ) {
          // #4453: that delete did not go through, so the session is recovered.
          await store.clearPendingKill(session.hapiSessionId);
        }
      }
    }

    // #4320 R1/R6: one prune pass at daemon start, before the recovery walk,
    // only with server data and a store that read cleanly. `report` (the
    // default) logs what it would remove and writes nothing.
    if (this.storeReadable && serverSessionTags) {
      await this.runBootPrunePass(store, serverSessionTags).catch(err => {
        logger.warn(`[RecoveryService] Store prune pass failed: ${err}`);
      });
    }

    // Issue #1082 (ruling D4 / Task 6): GC orphan durable CODEX_HOME dirs whose
    // hapiSessionId no longer has ANY PersistedSession record (the session is
    // gone). Sessions that merely need reconnect KEEP their dir — its sessions/
    // JSONL IS the resume history. Best-effort; never blocks init. #4320 R5:
    // skipped when the boot's strict read failed.
    if (this.storeReadable) {
      await this.gcOrphanCodexHomes(store).catch(err => {
        logger.debug(`[RecoveryService] Orphan CODEX_HOME GC failed: ${err}`);
      });
    }

    if (this.autoRecover && boot.storeRead) {
      await this.recoverAllSessions();
    }

    this.initialized = true;
    logger.info("[RecoveryService] Initialization complete");
  }

  /** #4320 R5: whether this boot's strict store read succeeded (see `storeReadable`). */
  storeReadableAtBoot(): boolean {
    return this.storeReadable;
  }

  /**
   * #4320 R5: one strict read of the store and a look for a `.corrupted.*`
   * file beside it. On a failure: one warn naming the file, one report to the
   * hub's error log (category `daemon-store-unreadable`), and
   * `cleanupAllowed` false. A node holding an old `.corrupted.*` file runs
   * neither the prune nor the GC nor the ghost cleanup until the operator
   * checks that file and moves it away. `storeRead` is false only when the
   * strict read itself failed (fix round 3: the boot then writes nothing to
   * the store, so a missing or unreadable store holds the cleanup back at
   * every boot until it reads again).
   */
  private async checkStoreReadable(
    store: ReturnType<typeof createSessionStore>,
    serverSessionTags: Set<string> | undefined
  ): Promise<{ storeRead: boolean; cleanupAllowed: boolean }> {
    const storePath = join(this.hapiHome, "sessions-state.json");
    const problems: string[] = [];
    try {
      const corruptedPrefix = `${basename(storePath)}.corrupted.`;
      const beside = (await fs.readdir(dirname(storePath))).filter(name =>
        name.startsWith(corruptedPrefix)
      );
      if (beside.length > 0) {
        problems.push(
          `${join(dirname(storePath), beside[0]!)} is beside the store`
        );
      }
    } catch (err) {
      problems.push(`cannot list ${dirname(storePath)}: ${err}`);
    }
    let storeRead = true;
    let missing = false;
    try {
      await store.getAllStrict();
    } catch (err) {
      storeRead = false;
      missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      problems.push(`${storePath} could not be read: ${err}`);
    }
    if (problems.length === 0) return { storeRead, cleanupAllowed: true };

    const message =
      `[RecoveryService] Store not readable at boot (${problems.join("; ")}); ` +
      `this boot skips the store prune, the Codex-home GC and the ghost-window ` +
      `cleanup${storeRead ? "" : ", and writes nothing to the store"}`;
    // A fresh node has no store until its first spawn and no Codex home to
    // protect: an info line, no hub report (#4320, finding fd894b4b). It is
    // fresh only when no session window and no hub session record shows
    // otherwise; a window listing that fails, or a hub list that could not be
    // read, counts as not fresh (#4320, findings 27a74d4f and 86b098ee).
    const codexHomes = await fs
      .readdir(join(this.hapiHome, "codex-homes"))
      .catch(() => []);
    if (
      missing &&
      problems.length === 1 &&
      codexHomes.length === 0 &&
      serverSessionTags?.size === 0 &&
      (await this.noSessionWindow())
    ) {
      logger.info(message);
      return { storeRead, cleanupAllowed: false };
    }
    logger.warn(message);
    logger.reportError({
      message,
      category: "daemon-store-unreadable",
      severity: "warn",
    });
    return { storeRead, cleanupAllowed: false };
  }

  /**
   * #4320 (finding 27a74d4f): true only when the daemon's tmux session holds
   * no window but `control`. A listing that fails returns false.
   */
  private async noSessionWindow(): Promise<boolean> {
    const tmux = new TmuxManager({
      sessionName: this.tmuxSessionName,
      socketName: this.tmuxSessionName,
    });
    try {
      return (await tmux.listWindowsWithIdentity()).every(
        w => w.name === "control" && w.identity === null
      );
    } catch {
      return false;
    }
  }

  /**
   * #4320 R1/R6/R7/R8: the daemon-start prune pass. Liveness from ONE
   * `listWindowsWithIdentity()` (a throw skips); no session is tracked yet at
   * boot. `report` logs the would-prune line; `apply` removes through the
   * store's locked prune (backup, side file, then the store).
   */
  private async runBootPrunePass(
    store: ReturnType<typeof createSessionStore>,
    serverSessionTags: Set<string>
  ): Promise<void> {
    const tmux = new TmuxManager({
      sessionName: this.tmuxSessionName,
      socketName: this.tmuxSessionName,
    });
    const sideFile = prunedSideFilePath(
      join(this.hapiHome, "sessions-state.json")
    );
    const result = await runPrunePass(
      {
        readRecords: () => store.getAllStrict(),
        listLiveWindows: async () =>
          (await tmux.listWindowsWithIdentity()).map(w => ({
            id: w.id,
            identity: w.identity,
          })),
        prune: select => store.prune(select, sideFile),
      },
      {
        mode: resolvePruneMode(),
        trackedIds: new Set(),
        serverTags: serverSessionTags,
        now: Date.now(),
      }
    );
    if (result.status === "skipped") {
      const detail = result.error ? `: ${result.error}` : "";
      if (result.error) {
        logger.warn(
          `[RecoveryService] Store prune skipped (${result.why})${detail}`
        );
      } else {
        logger.debug(`[RecoveryService] Store prune skipped (${result.why})`);
      }
      return;
    }
    const line = formatPruneSummary(result);
    if (line) logger.info(`[RecoveryService] Store prune: ${line}`);
  }

  /**
   * Issue #1082 (ruling D4): remove orphan durable CODEX_HOME dirs — those under
   * `<hapiHome>/codex-homes/` whose directory name (the hapiSessionId) has no
   * PersistedSession record. A record in ANY status (active/offline/error/
   * needs-reconnect) protects its dir, so a resumable session's resume JSONL is
   * never GC'd. Covers the daemon-crash-before-stopTmuxSession leak case.
   *
   * Issue #7606: only the real `codex-homes` folder is cleaned up. A link in its
   * place, or at an entry of it, is never followed.
   */
  private async gcOrphanCodexHomes(
    store: ReturnType<typeof createSessionStore>
  ): Promise<void> {
    let codexHomes: OwnFolder;
    try {
      codexHomes = openOwnFolder(this.hapiHome, ["codex-homes"]);
    } catch (err) {
      // Dir absent (no codex tmux session ever created one) — nothing to GC.
      if (err instanceof NotOwnPlaceError) {
        logger.warn(
          `[RecoveryService] Codex-home GC skipped (#7606): ${err.message}`
        );
      }
      return;
    }
    try {
      await this.removeOrphanCodexHomes(codexHomes, store);
    } finally {
      codexHomes.close();
    }
  }

  private async removeOrphanCodexHomes(
    codexHomes: OwnFolder,
    store: ReturnType<typeof createSessionStore>
  ): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(codexHomes.inside);
    } catch {
      return;
    }
    // #4320 R5: a strict read. A missing or unparseable store must never read
    // as "no records", which would remove every Codex home.
    let records: PersistedSession[];
    try {
      records = await store.getAllStrict();
    } catch (err) {
      logger.warn(
        `[RecoveryService] Codex-home GC skipped: the store could not be read (${err})`
      );
      return;
    }
    // #4320 R5: a session pruned within the last 7 days keeps its home, so a
    // wrong prune can be restored from the side file with its resume history.
    const pruned = await store.recentlyPrunedIds(Date.now());
    if (pruned.kind === "keep-all") {
      logger.warn(
        `[RecoveryService] Codex-home GC keeps every dir this pass: ${pruned.why}`
      );
      return;
    }
    const liveIds = new Set(records.map(s => s.hapiSessionId));
    for (const entry of entries) {
      if (liveIds.has(entry) || pruned.ids.has(entry)) {
        continue; // has a record (any status) or was pruned recently: keep the dir.
      }
      try {
        await removeOwnEntryInTurns(codexHomes, entry);
        logger.info(`[RecoveryService] GC'd orphan CODEX_HOME: ${entry}`);
      } catch (err) {
        logger.debug(
          `[RecoveryService] Failed to GC orphan CODEX_HOME ${join(codexHomes.path, entry)}: ${err}`
        );
      }
    }
  }

  /**
   * Attempt to recover all persisted sessions.
   *
   * Issue #4453: a session whose tmux read faulted is skipped, its record and
   * window left alone. Recovery runs only at daemon start and nothing else
   * re-adopts an `offline` record, so the skipped ones get ONE second try, once
   * tmux answers a listing again.
   */
  async recoverAllSessions(): Promise<RecoveryResult[]> {
    const store = createSessionStore(this.hapiHome);
    // #4453: bounded, so a tmux that hangs is a fault here. Safe because every
    // bounded read below that can end a window or restart a session tells a
    // fault from an answer.
    const tmux = new TmuxManager({
      sessionName: this.tmuxSessionName,
      socketName: this.tmuxSessionName,
      readTimeoutMs: TMUX_READ_TIMEOUT_MS,
    });

    const allSessions = await store.getAll();

    // Filter out sessions already marked as error (e.g., from server validation)
    // These should NOT participate in recovery and should NOT claim tmux windows.
    // #4453: nor does a record whose window is still to be ended: the hub asked for
    // its delete, and the minute loop finishes it.
    const sessions = allSessions.filter(
      s => s.status !== "error" && !s.pendingKill
    );
    const alreadyFailed = allSessions.length - sessions.length;

    this.status.totalPersisted = allSessions.length;
    this.status.inProgress = sessions.length;
    this.status.failed = alreadyFailed; // Count pre-filtered sessions as failed
    this.status.errors = [];

    logger.info(
      `[RecoveryService] Attempting to recover ${sessions.length} sessions (${alreadyFailed} already marked as error, or waiting for their window to be ended)`
    );

    // Issue #5117: one fetch per (clone, source branch) for this pass.
    const passFetch = createSourceBranchFetchCoalescer();
    const skips = new Map<string, SkipCause>();
    this.foldersGone = 0;
    const recoverOne = (session: PersistedSession): Promise<RecoveryResult> =>
      this.recoverSession(session, tmux, store, skips, passFetch);

    const results = await this.recoverRound(sessions, recoverOne, skips);
    for (const result of results) {
      this.status.inProgress--;
      this.countResult(result);
    }

    const skipped = sessions.filter(s => skips.has(s.hapiSessionId));
    if (skipped.length > 0 && (await this.waitForTmuxAnswer(tmux))) {
      logger.info(
        `[RecoveryService] tmux answers: second try for ${skipped.length} skipped session(s)`
      );
      skips.clear();
      for (const second of await this.recoverRound(
        skipped,
        recoverOne,
        skips
      )) {
        const at = results.findIndex(
          first => first.hapiSessionId === second.hapiSessionId
        );
        this.uncountSkipped(results[at]);
        this.countResult(second);
        results[at] = second;
      }
    }
    // #7546: "not read" is not "dead". The daemon keeps these apart
    // (`daemon/unreadSessions.ts`) until a later read shows what they are.
    this.unread.clear();
    this.ran = results
      .filter(({ outcome }) => outcome === "running")
      .map(({ hapiSessionId }) => hapiSessionId);
    for (const { hapiSessionId, outcome, error } of results) {
      if (skips.has(hapiSessionId) || outcome === "unread") {
        this.unread.set(hapiSessionId, error ?? "not read");
      }
    }
    this.unjudged = this.unread.size - this.foldersGone;
    if (this.unread.size > 0) {
      logger.warn(
        `[RecoveryService] ${this.unread.size} session(s) not recovered, for the reasons above; their windows are left as they are, and the daemon reads them again every minute and before a Reconnect: ${[...this.unread.keys()].join(", ")}`
      );
    }

    // #7546: a session marked for a restart can run again before that comes, and
    // it may never come. So it is read again, until the restart ends its window.
    for (const { hapiSessionId, needsReconnect } of results) {
      if (needsReconnect) this.unread.set(hapiSessionId, "not restarted");
    }
    // #4453: nor was a session read whose delete is not finished, and the hub can
    // still list it. One the hub is known to lack ("error") is nobody's question.
    for (const { hapiSessionId, pendingKill, status } of allSessions) {
      if (pendingKill && status !== "error") {
        this.unread.set(hapiSessionId, "its delete is not finished");
      }
    }

    this.status.lastRecoveryAt = new Date().toISOString();

    logger.info(
      `[RecoveryService] Recovery complete: ${this.status.recovered} recovered, ${this.status.needsReconnect} need reconnect, ${this.status.failed} failed`
    );

    return results;
  }

  /**
   * Issue #4453: one pass over `sessions`, in order. Two skips in a row whose
   * tmux call timed out end the reading: each session after them would wait on
   * the same tmux while the daemon is not yet connected to the hub, so the rest
   * are skipped unread.
   */
  private async recoverRound(
    sessions: PersistedSession[],
    recoverOne: (session: PersistedSession) => Promise<RecoveryResult>,
    skips: Map<string, SkipCause>
  ): Promise<RecoveryResult[]> {
    const results: RecoveryResult[] = [];
    let timeoutsInARow = 0;
    for (const session of sessions) {
      if (timeoutsInARow >= TIMEOUTS_ENDING_A_ROUND) {
        skips.set(session.hapiSessionId, "unread");
        results.push({
          hapiSessionId: session.hapiSessionId,
          outcome: "unread",
          success: false,
          error: `not read: tmux did not answer for ${TIMEOUTS_ENDING_A_ROUND} sessions in a row`,
          tmuxWindowExists: false,
          processAlive: false,
          needsReconnect: false,
        });
        continue;
      }
      results.push(await recoverOne(session));
      timeoutsInARow =
        skips.get(session.hapiSessionId) === "timeout" ? timeoutsInARow + 1 : 0;
    }
    return results;
  }

  /**
   * Issue #4453: asks tmux for a strict listing every 5 s, for up to 60 s, until
   * one answers. An absent tmux session or server is an answer too.
   */
  private async waitForTmuxAnswer(tmux: TmuxManager): Promise<boolean> {
    const giveUpAt = Date.now() + RETRY_LISTING_FOR_MS;
    for (;;) {
      const listing = await strictRead(() => tmux.listWindowsWithIdentity());
      if (listing.ok) return true;
      if (Date.now() + RETRY_LISTING_EVERY_MS >= giveUpAt) {
        logger.warn(
          `[RecoveryService] tmux still cannot be read, no second try: ${describeTmuxFailure(listing.error)}`
        );
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_LISTING_EVERY_MS));
    }
  }

  private countResult(result: RecoveryResult): void {
    if (result.success && result.needsReconnect) {
      this.status.needsReconnect++;
    } else if (result.success) {
      this.status.recovered++;
    } else {
      this.status.failed++;
      if (result.error) {
        this.status.errors.push({
          sessionId: result.hapiSessionId,
          error: result.error,
          timestamp: new Date().toISOString(),
        });
      }
    }
  }

  /** Takes a skipped session's first result, always a failure, out of the counts. */
  private uncountSkipped(first: RecoveryResult): void {
    this.status.failed--;
    this.status.errors = this.status.errors.filter(
      e => e.sessionId !== first.hapiSessionId
    );
  }

  /**
   * Recover a single session. Issue #4453: a tmux read that faults puts the
   * session in `skips` and returns: no status is written, no window is ended.
   * Issue #7546: with `late`, a read after the start. It looks for the window in
   * the same way, and `judgeLate` says what it shows.
   */
  private async recoverSession(
    session: PersistedSession,
    tmux: TmuxManager,
    store: ReturnType<typeof createSessionStore>,
    skips: Map<string, SkipCause>,
    resyncFetch?: SourceBranchFetch,
    late?: LateRead
  ): Promise<RecoveryResult> {
    logger.debug(
      `[RecoveryService] Recovering session: ${session.hapiSessionId}`
    );

    const result: RecoveryResult = {
      hapiSessionId: session.hapiSessionId,
      // #7546: every return below that knows better says so.
      outcome: "unread",
      success: false,
      tmuxWindowExists: false,
      processAlive: false,
      needsReconnect: false,
      // Issue #1082: surface a recovered codex session's durable CODEX_HOME.
      // The validation flow below is agent-agnostic (window/process/env checks);
      // codex recovery differs only server-side (sessionRespawn threads the
      // codex resume id, ruling D5) — nothing agent-specific is needed here.
      ...(session.codexHome ? { codexHome: session.codexHome } : {}),
    };

    /**
     * A fault proves nothing: leave the record and the window for a later try.
     * `window`: the one the doubt is about, for the person who has to look (#7546).
     */
    const skip: JudgedRead["skip"] = (read, error, window) => {
      result.error = `${read} failed: ${describeTmuxFailure(error)}`;
      result.outcome = isDoubt(error) ? "unclear" : "unread";
      result.timedOut = isTmuxTimeoutError(error);
      result.windowId = window?.id;
      result.windowName = window?.name ?? (window && session.tmuxWindow);
      skips.set(session.hapiSessionId, result.timedOut ? "timeout" : "fault");
      const line = `[RecoveryService] ${result.error}; skipping ${session.hapiSessionId} this pass`;
      // Every minute while it lasts: the daemon's own line says it then (#7546).
      if (late) logger.debug(line);
      else logger.warn(line);
      return result;
    };
    /** #7546: a late read writes a status only while somebody still wants it. */
    const setStatus: JudgedRead["setStatus"] = async status => {
      if (late && !late.stillWanted()) return;
      try {
        await store.updateStatus(session.hapiSessionId, status);
      } catch (error) {
        if (!late) throw error;
        // What was read stays true; the next start writes the status anew.
        logger.warn(
          `[RecoveryService] #7546: status "${status}" of ${session.hapiSessionId} not written: ${describeTmuxFailure(error)}`
        );
      }
    };

    try {
      // Check if tmux session exists (#4453: strict, only an absent session or
      // server is a "no")
      const exists = await strictRead(() => tmux.sessionExists(true));
      if (!exists.ok) return skip("tmux session read", exists.error);
      if (!exists.value) {
        const hidden = late?.glance ? null : this.runsUnseen(session);
        if (hidden) return skip(...hidden);
        result.error = "tmux session does not exist";
        result.outcome = "ended";
        await setStatus("error");
        return result;
      }

      // #3734/#3732 Task 3: resolve the session's window by IDENTITY, never by
      // the collision-prone name — restart recovery must never cross-adopt a
      // same-titled sibling (R2). `winTarget` is the @N of the window proven to
      // be this session's own; every window op below uses it. Ordered tiers:
      //   (1) persisted @N — only if this session OWNS it (#4218: an @N is an
      //       address within ONE tmux-server lifetime; after a server restart
      //       the same id can name another session's live window);
      //   (2) @hapi_identity == hapiSessionId dedicated query (legacy record or
      //       stale id → adopt + persist the id);
      //   (3) the window whose process carries this session's HAPI_SESSION_ID,
      //       ONLY for a record that never had an @N (#4218 F2).
      let winTarget = "";
      result.tmuxWindowExists = false;
      const hadWindowId = Boolean(session.tmuxWindowId);

      // (1) persisted @N fast path — exists AND owned
      if (session.tmuxWindowId) {
        const windowId = session.tmuxWindowId;
        const byId = await resolveOwnedWindow(
          tmux,
          windowId,
          session.hapiSessionId
        );
        if (byId.kind === "owned") {
          winTarget = windowId;
          result.tmuxWindowExists = true;
        } else if (byId.kind === "fault") {
          // Keep the id and the status; the second try reads again.
          return skip(
            `tmux ownership read for window ${windowId}`,
            byId.error,
            { id: windowId }
          );
        } else {
          // Keep the id (operator ruling on the #4218 close, overriding 4238-3):
          // clearing it made the record look id-less, so the next daemon start
          // (markAllOffline resets the status) would reach the NAME tier, and the
          // two #4038-owned sites (rename sync, detector stale-kill) would fall
          // back from the cleared id to the window NAME — a same-titled live
          // window. A kept id keeps F2 in force on every pass; tier 2 below
          // replaces it when the identity row is found. Those two sites now
          // check ownership of a kept id before reading, renaming or killing
          // through it (#4038), so a recycled id reaches no other window.
          logger[late ? "debug" : "warn"](
            `[RecoveryService] stale window id ${windowId} for ${session.hapiSessionId} (tmux server restarted?) — kept; identity tier only`
          );
        }
      }

      if (!result.tmuxWindowExists) {
        // #4453: the listing that THROWS on a fault. The other one answers a
        // fault with [], which would mark a running session `error` below.
        const listing = await strictRead(() => tmux.listWindowsWithIdentity());
        if (!listing.ok) return skip("tmux identity listing", listing.error);
        // (2) the @hapi_identity row (legacy / stale id)
        let own = listing.value.find(r => r.identity === session.hapiSessionId);
        let how = "@hapi_identity";
        // (3) A record that never had an @N, as a session started from a
        // terminal has: the window whose process carries its HAPI_SESSION_ID.
        // Never for a record that had an @N (#4218 F2), and never by NAME
        // (#4453): another window can hold it, and tmux then answers for that.
        if (!own && !hadWindowId && !late?.glance) {
          const byProcess = await strictRead(() =>
            windowsRunning(tmux, listing.value, session.hapiSessionId)
          );
          if (!byProcess.ok) {
            return skip("search for its process", byProcess.error);
          }
          const { found, unreadable } = byProcess.value;
          // #4313: tmux can hold the record's title changed.
          const hasItsName = (r: { name: string }): boolean =>
            isTmuxNameOf(r.name, session.tmuxWindow);
          const named = listing.value.filter(hasItsName);
          // #7755: a Reconnect is not refused for a window of another name (one
          // under sudo, whoever has it). /proc is asked before "ended" is said.
          const mayBeIts = late ? unreadable.filter(hasItsName) : unreadable;
          if (found.length === 1) {
            own = found[0];
            how = "its process";
          } else if (found.length > 1 || mayBeIts.length > 0) {
            const [other] = [...found, ...mayBeIts];
            return skip(
              "search for its window",
              new WindowDoubt(
                found.length > 1
                  ? `it runs in the windows ${found.map(r => r.id).join(", ")}`
                  : `the processes of window ${other.id} cannot be read`
              ),
              other
            );
          } else if (named.length > 0 && !late) {
            return skip(
              "search for its window",
              new WindowDoubt(
                `only a window named "${session.tmuxWindow}" was found, and nothing proves that it is this session's`
              ),
              named[0]
            );
          }
          // #7546 (D1): a Reconnect opens a window of its own for such a session,
          // and with the tmux launcher the new process takes the remote window in
          // which the old one works. So every window of its name is read first.
          for (const row of own ? [] : named) {
            const state = await strictRead(() => readLateState(tmux, row.id));
            if (state.ok && state.value !== "running") continue;
            // Not with a window left unread: the session itself may be in it.
            if (state.ok && unreadable.length === 0) result.another = true;
            return skip(
              `check of window ${row.id}`,
              state.ok
                ? new WindowDoubt("another session runs in it")
                : state.error,
              row
            );
          }
        }
        if (own) {
          logger[late ? "debug" : "info"](
            `[RecoveryService] Resolved session ${session.hapiSessionId} to window ${own.id} by ${how}`
          );
          winTarget = own.id;
          // Stored only with the identity (#4453): the heartbeat asks a stored
          // @N for proof at every tick, and would drop a living session whose
          // window cannot give it.
          if (own.identity === session.hapiSessionId) {
            session.tmuxWindowId = own.id;
          }
          // Keep the stored name a hint in step with the resolved window.
          if (own.name) session.tmuxWindow = own.name;
          // #7546: the whole record would put a rename written meanwhile back.
          if (!late) await store.save(session);
          result.tmuxWindowExists = true;
        }
      }

      if (!result.tmuxWindowExists) {
        result.error = hadWindowId
          ? `tmux window for ${session.hapiSessionId} not found (its stored window id was stale and no @hapi_identity row matched)`
          : `tmux window "${session.tmuxWindow}" does not exist`;
        // #7546: "not there" can be an empty answer about a living one. Without a
        // window number the search above has asked every window.
        if (hadWindowId && !late?.glance) {
          const elsewhere = await this.runsElsewhere(session, tmux);
          if (elsewhere) return skip(...elsewhere);
        }
        const hidden = late?.glance ? null : this.runsUnseen(session);
        if (hidden) return skip(...hidden);
        result.outcome = "ended";
        await setStatus("error");
        return result;
      }

      if (late) {
        return await this.judgeLate(session, tmux, winTarget, {
          ...{ result, setStatus, skip },
          glance: late.glance,
        });
      }

      // Check if the process is still alive (#3734: by the resolved @N target,
      // which every way above ends in). #4453: strict, a "no" can end the window.
      const alive = await strictRead(() => tmux.isWindowAlive(winTarget, true));
      if (!alive.ok) {
        return skip(`liveness read of window ${winTarget}`, alive.error);
      }
      result.processAlive = alive.value;
      if (!result.processAlive) {
        // The process is dead but its window lingers: end it, on the facts of
        // that one window (#4453, `readOwnWindowState`). An identity-less
        // window with a dead process cannot prove its owner, so it never gets
        // here: the minute loop ends it (`reconcileOrphanWindows`).
        const owned = await resolveOwnedWindow(
          tmux,
          winTarget,
          session.hapiSessionId
        );
        // #4453: with the record left as it is, the second try ends the window.
        if (owned.kind === "fault") {
          return skip(`tmux ownership read for "${winTarget}"`, owned.error);
        }
        if (owned.kind !== "owned") {
          return skip(
            `check of window ${winTarget}`,
            new Error(describeOwnershipFailure(owned))
          );
        }
        const state = await strictRead(() =>
          readOwnWindowState(tmux, winTarget, session.hapiSessionId)
        );
        if (!state.ok) return skip(`check of window ${winTarget}`, state.error);
        if (state.value !== "dead") {
          return skip(
            `check of window ${winTarget}`,
            new Error(`it read as dead and then as ${state.value}`)
          );
        }
        // Tested once more by tmux as it ends it: a session that was started
        // again in this pane meanwhile is kept. Only "killed" is an end.
        const end = await tmux.killWindowIf(owned.target, "pane-dead");
        if (end !== "killed") {
          return skip(
            `end of window ${winTarget}`,
            new Error(`tmux did not end it (${end})`)
          );
        }
        logger.info(
          `[RecoveryService] Killed orphan tmux window "${session.tmuxWindow}" (${winTarget}) for session ${session.hapiSessionId}`
        );
        result.error =
          "Process in tmux window is not alive (window cleaned up)";
        result.outcome = "ended";
        await store.updateStatus(session.hapiSessionId, "error");
        return result;
      }

      // Verify the alive process is actually a HAPI session, not a zombie
      // shell from tmux-resurrect. tmux-resurrect spawns fresh bash shells
      // in recovered windows: these pass isWindowAlive() but aren't HAPI
      // sessions (no HAPI_SESSION_ID in process environment, no Socket.IO
      // connection, no heartbeats).
      // #4453 (NF-1): the read is strict. A fault or a time-out answered as "no
      // HAPI_SESSION_ID" would mark a RUNNING session needs-reconnect, and the
      // daemon would then end its window and start it again. It comes before the
      // re-sync below, so a session skipped here is not re-synced twice.
      const env = await strictRead(() =>
        tmux.probeWindowHapiSessionId(winTarget)
      );
      if (!env.ok) {
        return skip(`environment read of window ${winTarget}`, env.error);
      }
      const windowHapiId = env.value;
      // Read lax on purpose: a fault reads as "not archived", and
      // `classifyArchivedZombies` reads the tag strictly before any end.
      const archived = !windowHapiId && (await tmux.isArchiveTagged(winTarget));
      if (!windowHapiId && !archived) {
        // #4453: "no session here" starts the session anew, so it needs the
        // facts of this one window (`readOwnWindowState`), not one null.
        const state = await strictRead(() =>
          readOwnWindowState(tmux, winTarget, session.hapiSessionId)
        );
        if (!state.ok) return skip(`check of window ${winTarget}`, state.error);
        if (state.value !== "idle") {
          return skip(
            `check of window ${winTarget}`,
            new Error(`it read as idle and then as ${state.value}`)
          );
        }
      }

      // Check if session CWD still exists on disk — a deleted worktree
      // means this session can never be reconnected successfully. (#956)
      // #7546: after the look at what runs in the window, so that a folder that is
      // gone hides no doubt about that.
      if (session.cwd) {
        try {
          await fs.access(session.cwd);
        } catch (error) {
          // #7546: any other error says that the folder did not answer, not that
          // it is gone.
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            const unread = skip(`read of its folder ${session.cwd}`, error);
            unread.outcome = "unread";
            return unread;
          }
          // expected: non-existent CWD is the trigger condition for marking
          // the session as error and cleaning up the orphan tmux window (#956).
          // #7546: its process lives (read above), and the folder can be back
          // by the next question: a drive that was away, a moved worktree.
          result.outcome = "unread";
          logger.warn(
            `[RecoveryService] Session ${session.hapiSessionId} has non-existent CWD: ${session.cwd} — marking as error`
          );
          result.error = `Session working directory no longer exists: ${session.cwd}`;
          await store.updateStatus(session.hapiSessionId, "error");
          this.foldersGone++;
          return result;
        }
      }

      // Resume-time .claude/ re-sync (#1320; source-branch-aware since #1399).
      // Existing worktrees created before #1076 (the env-var-paths fix) may
      // still carry pre-fix settings.json content baked in from a stale local
      // source branch. Bring them up to date with `origin/<source-branch>` on
      // resume (default `origin/main` if `.worktree-meta.json` is missing or
      // malformed). Fire-and-forget so a slow network does not block session
      // start — the SessionStart settings validator hook is the fail-fast
      // surface.
      //
      // #5117: the job goes through a bounded queue (at most
      // HAPI_SYNC_CONFIG_ON_RESUME_CONCURRENCY at once, default 2) with the
      // pass's coalesced fetch, so one restart fetches each (clone, source
      // branch) once instead of once per record. Scheduling never waits.
      //
      // Disable by setting HAPI_SYNC_CONFIG_ON_RESUME=0 (default ON).
      if (session.cwd) {
        this.resumeResync.schedule({
          worktreePath: session.cwd,
          sessionId: session.hapiSessionId,
          fetch: resyncFetch,
        });
      }

      if (!windowHapiId) {
        // #2245 [2245-1]: an archived-for-reconnect window (#2683) is
        // deliberately kept alive but carries NO live HAPI process — only the
        // outer `exec bash` of the launch script — so getWindowHapiSessionId()
        // returns null and this window reaches the zombie branch. Left
        // unchecked it becomes "needs-reconnect" → autoReconnectZombieSessions
        // KILLS the preserved window and respawns `hapi claude --resume`, whose
        // heartbeat flips the session back to active: the exact restart
        // resurrection this issue reports. Consult the durable archive signal —
        // the `@hapi_archive` window tag (surfaced as `archiveTag` on
        // listWindows(), #2683 field-7) — BEFORE classifying as a zombie. This
        // check sits inside the null-windowHapiId branch, so a genuinely running
        // session (windowHapiId === session.hapiSessionId) never reaches it and
        // always wins to "active". An archived window is preserved (window NOT
        // killed), kept archived (status "offline"), and NEVER needs-reconnect.
        // #3734: read the archive tag on the RESOLVED window by its @N
        // (isArchiveTagged(winTarget)) rather than a name-matched listWindows()
        // row, so a same-title collision cannot read another session's tag.
        // #2245's ordering is preserved — this check stays inside the
        // null-windowHapiId branch, AFTER the live-process match.
        if (archived) {
          logger.info(
            `[RecoveryService] Window "${session.tmuxWindow}" is archive-tagged (@hapi_archive) — preserving as archived, NOT reconnecting: ${session.hapiSessionId}`
          );
          await store.updateStatus(session.hapiSessionId, "offline");
          // #7546: the tag shows an archive, not that the shell is empty.
          result.outcome = "unclear";
          result.success = true;
          result.needsReconnect = false;
          return result;
        }

        // Window has a live process but no HAPI_SESSION_ID — zombie shell.
        // Mark for auto-reconnect so the daemon can kill it and spawn a
        // real hapi session with --resume.
        logger.info(
          `[RecoveryService] Window "${session.tmuxWindow}" is alive but has no HAPI_SESSION_ID — marking for reconnect: ${session.hapiSessionId}`
        );
        await store.updateStatus(session.hapiSessionId, "needs-reconnect");
        result.outcome = "ended";
        result.success = true;
        result.needsReconnect = true;
        return result;
      }

      // HAPI_SESSION_ID found — verify it matches the expected session
      if (windowHapiId !== session.hapiSessionId) {
        logger.warn(
          `[RecoveryService] Window "${session.tmuxWindow}" has mismatched HAPI_SESSION_ID: expected ${session.hapiSessionId}, found ${windowHapiId}`
        );
        await store.updateStatus(session.hapiSessionId, "error");
        result.outcome = "unclear"; // #7546: a session runs there, another one
        result.error = `HAPI_SESSION_ID mismatch: expected ${session.hapiSessionId}, found ${windowHapiId}`;
        return result;
      }

      // Success! Real HAPI session running in this window.
      await store.updateStatus(session.hapiSessionId, "active");
      result.outcome = "running";
      result.windowId = winTarget;
      result.windowName = session.tmuxWindow;
      result.success = true;

      logger.info(
        `[RecoveryService] Successfully recovered session: ${session.hapiSessionId}`
      );
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      // #7546: nothing was shown, so the daemon reads it again.
      result.outcome = "unread";
      result.success = false;
      if (late) return result;
      await store
        .updateStatus(session.hapiSessionId, "error")
        .catch((writeError: unknown) =>
          logger.warn(
            `[RecoveryService] status of ${session.hapiSessionId} not written: ${writeError}`
          )
        );
      logger.warn(
        `[RecoveryService] Failed to recover session ${session.hapiSessionId}: ${result.error}`
      );
      logger.reportCaught(error, {
        category: "recovery-session-fail",
        severity: "error",
        sessionId: session.hapiSessionId,
      });
    }

    return result;
  }

  /**
   * Get current recovery status
   */
  getStatus(): RecoveryStatus {
    return { ...this.status };
  }

  /**
   * Get all sessions with their current status
   */
  async getSessions(): Promise<PersistedSession[]> {
    const store = createSessionStore(this.hapiHome);
    return store.getAll();
  }

  /**
   * Get only active (recovered) sessions
   */
  async getActiveSessions(): Promise<PersistedSession[]> {
    const sessions = await this.getSessions();
    return sessions.filter(s => s.status === "active");
  }

  /**
   * Get sessions that need reconnection (zombie shells from tmux-resurrect).
   * These have live tmux windows but no HAPI process running inside.
   */
  async getNeedsReconnectSessions(): Promise<PersistedSession[]> {
    const sessions = await this.getSessions();
    return sessions.filter(s => s.status === "needs-reconnect");
  }

  /** Issue #7546: the sessions this start left unread, by tag, with the reason;
   *  also those it marked for a restart that has not ended their window. */
  unreadAfterStart(): ReadonlyMap<string, string> {
    return this.unread;
  }

  /** Issue #7546: the restart of a marked session has ended its window. */
  windowEnded(hapiSessionId: string): void {
    this.unread.delete(hapiSessionId);
  }

  /** Issue #7546: how many sessions this start could not judge. One that has only
   *  lost its folder was judged: it is known what runs in its window. */
  unjudgedAtStart(): number {
    return this.unjudged;
  }

  /** Issue #7546: the sessions this start found running, by tag. The daemon fills
   *  its list from the store, and a read of that can come back empty. */
  ranAtStart(): readonly string[] {
    return this.ran;
  }

  /**
   * Issue #7546: reads one session again after the start and says what it is.
   * Every tmux read is bounded, no window is ended, and the record is not put
   * back: only its status is written, and only while `stillWanted()` is true.
   */
  async readAgain(
    hapiSessionId: string,
    stillWanted: () => boolean,
    glance = false
  ): Promise<RecoveryResult> {
    const store = createSessionStore(this.hapiHome);
    const tmux = new TmuxManager({
      sessionName: this.tmuxSessionName,
      socketName: this.tmuxSessionName,
      readTimeoutMs: TMUX_READ_TIMEOUT_MS,
    });
    const without = (
      outcome: RecoveryOutcome,
      error: string
    ): RecoveryResult => ({
      ...{ hapiSessionId, outcome, error },
      success: false,
      tmuxWindowExists: false,
      processAlive: false,
      needsReconnect: false,
    });
    // Strict: a store that cannot be read is not a record that is gone.
    const records = await strictRead(() => store.getAllStrict());
    if (!records.ok) {
      return without("unread", `session store read failed: ${records.error}`);
    }
    const session = records.value.find(s => s.hapiSessionId === hapiSessionId);
    if (!session) return without("ended", "Session not found");
    return this.recoverSession(session, tmux, store, new Map(), undefined, {
      ...{ stillWanted, glance },
    });
  }

  /**
   * Issue #7546: the name of the session's own window when ANOTHER session runs
   * in it, else null, a failed read included. It writes nothing. The window keeps
   * the identity of the session that ended there, and a Reconnect goes by that.
   */
  async windowOfAnother(hapiSessionId: string): Promise<string | null> {
    const found = await this.readAgain(hapiSessionId, () => false, true);
    return found.another ? (found.windowName ?? "unknown") : null;
  }

  /**
   * Issue #7546: what runs in `id`, the window found to be the session's own, by
   * a read after the start. It never gets to the lines that end a window. The
   * session's folder has no say: a session that runs is running, folder or not.
   */
  private async judgeLate(
    session: PersistedSession,
    tmux: TmuxManager,
    id: string,
    { result, setStatus, skip, glance }: JudgedRead
  ): Promise<RecoveryResult> {
    const window = { id };
    const what = `check of window ${id}`;
    const env = await strictRead(() => tmux.probeWindowHapiSessionId(id));
    if (!env.ok) return skip(what, env.error, window);
    let state: OwnWindowState = "idle";
    if (env.value) {
      // The shell an ended session left can carry a tag, and is empty all the same.
      const empty = await strictRead(() => tmux.windowIsIdleShell(id));
      if (!empty.ok) return skip(what, empty.error, window);
      if (!empty.value && env.value !== session.hapiSessionId) {
        // The window keeps this session's identity when a person starts another
        // session in the shell it left, and a Reconnect would replace that one.
        const other = new WindowDoubt(`session ${env.value} runs in it`);
        result.another = true;
        return skip(what, other, window);
      }
      if (!empty.value) {
        result.processAlive = true;
        await setStatus("active");
        result.outcome = "running";
        result.windowId = id;
        result.windowName = session.tmuxWindow;
        result.record = session;
        result.success = true;
        return result;
      }
    } else if (!glance) {
      const read = await strictRead(() => readWindowState(tmux, id));
      if (!read.ok) return skip(what, read.error, window);
      if (read.value === "running") {
        const changed = new Error("it read as empty and then as running");
        return skip(what, changed, window);
      }
      state = read.value;
    }
    if (glance) return result;
    const elsewhere = await this.runsElsewhere(session, tmux, id);
    if (elsewhere) return skip(...elsewhere);
    // The window stays, for the Reconnect that takes it over. "offline", not
    // "needs-reconnect", which only a start reads.
    await setStatus(state === "dead" ? "error" : "offline");
    result.outcome = "ended";
    result.error = `its process has ended (window ${id}: ${state})`;
    return result;
  }

  /**
   * Issue #7546: tmux shows no window of the session, and that alone is no proof
   * of its end: /proc is asked too (`tmux/sessionProcess.ts`). Hands back the
   * arguments of `skip` when it runs, and when /proc does not say. Both are a
   * read to be made again, never a doubt about a window that somebody can look at.
   */
  private runsUnseen(
    session: PersistedSession
  ): Parameters<JudgedRead["skip"]> | null {
    let why = "it runs below a tmux server, and tmux shows no window of it";
    try {
      const names = {
        daemon: this.tmuxSessionName,
        launcher: configuration.tmuxRemoteSessionName,
      };
      if (!sessionRunsBelowTmux(session.hapiSessionId, names)) return null;
    } catch (error) {
      why = `/proc does not say: ${error instanceof Error ? error.message : String(error)}`;
    }
    return ["search for its process", new Error(why)];
  }

  /**
   * Issue #7546: "ended" also needs that no OTHER window runs the session. A
   * window whose processes may not be read does not count, or one of them would
   * hold back every ended session. A second window with the session's identity
   * does count, and an empty shell with its tag does not. Hands back the
   * arguments of `skip`.
   */
  private async runsElsewhere(
    session: PersistedSession,
    tmux: TmuxManager,
    own?: string
  ): Promise<Parameters<JudgedRead["skip"]> | null> {
    const search = await strictRead(async () => {
      const rows = await tmux.listWindowsWithIdentity();
      const others = rows
        .filter(row => row.id !== own)
        .map(row => ({ ...row, identity: null }));
      const { found, unreadable } = await windowsRunning(
        tmux,
        others,
        session.hapiSessionId
      );
      for (const row of found) {
        if ((await readLateState(tmux, row.id)) === "running") return row;
      }
      // One that carries the session's identity and hides what it runs.
      const mine = new Set(
        rows.filter(r => r.identity === session.hapiSessionId).map(r => r.id)
      );
      return unreadable.find(row => mine.has(row.id));
    });
    if (!search.ok) return ["search for its process", search.error];
    const other = search.value;
    if (!other) return null;
    const doubt = new WindowDoubt(`it runs, or may run, in window ${other.id}`);
    return ["search for its process", doubt, other];
  }
}

/**
 * Create a RecoveryService with default settings
 */
export function createRecoveryService(
  hapiHome: string,
  tmuxSessionName: string
): RecoveryService {
  return new RecoveryService({
    hapiHome,
    autoRecover: true,
    tmuxSessionName,
  });
}
