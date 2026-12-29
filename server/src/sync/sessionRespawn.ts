// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Session respawn delegate (issue #2080 — extracted from syncEngine.ts).
 *
 * Owns the two "respawn an existing session" flows — `reconnectSession` (reuse
 * the same HAPI session with `--resume`) and `branchSession` (fork a NEW HAPI
 * session with `--resume --fork-session`). Refs #1664/#1661/#1778/#1396/#1401/
 * #370/#494/#1698/#1248/#1238.
 *
 * Issue #966 consolidation: the metadata prelude that both flows shared —
 * session lookup → claudeSessionId → cwd (+ #1778 cwd-gone probe) → machineId →
 * agent validation → sessionTag — is unified into `resolveRespawnContext`. The
 * #1778 `fsAccess` probe is PARAMETERIZED to reconnect ONLY: branchSession has no
 * cwd-gone probe and its error shape has no `code` field, so enabling it there
 * would change its return contract. The reconnect-only `session.active` guard and
 * the #1664 orphan sweep are likewise gated by parameters so both flows keep
 * their exact pre-extraction behavior (error priority + side-effect ordering).
 *
 * Behaviour-preserving move: the post-prelude bodies are byte-identical to the
 * pre-extraction `SyncEngine` methods. `spawnSession` stays a `SyncEngine` facade
 * method (the universal spawn choke point + account-health gate #1698) and is
 * injected here as a callback; `turnLifecycle` (set post-construction) is read via
 * a lazy getter.
 */

import { access as fsAccess } from "node:fs/promises";
import type { Session } from "@hapi/protocol/types";
import {
  inheritSpawnPosture,
  respawnYoloFromPosture,
  tryResolveHarnessManifest,
  type BillableSwitchBranchClaim,
} from "@hapi/protocol";
import type { SpawnSessionOptions } from "./syncEngine";
import {
  RECORD_CHANGED_CODE,
  RECORD_GONE_CODE,
  inheritedSessionPins,
  respawnRecordText,
} from "./respawnBase";
import type { SessionCache } from "./sessionCache";
import {
  ARCHIVE_REASON_CWD_GONE,
  clearHubArchiveMark,
  hubArchiveReason,
  isHubArchiveHeld,
} from "./archiveHold";
import type { RpcGateway } from "./rpcGateway";
import type { EventPublisher } from "./eventPublisher";
import type { TurnLifecycle } from "./turnLifecycle";
import type { ErrorLogger } from "../logging/errorLogger";
import type { LoopCronLifecycleCoupler } from "./loopCronLifecycle";
// Issue #2301 (Task 4): the shared bounded-retry helper (rpcGateway imports no
// call-site module → acyclic) + the shared capacity deadline (D1/OR-2 — one
// deadline for the pre-kill wait, the switch tail, and this reconnect poll).
import { spawnWithRetry } from "./rpcGateway";
import { ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS } from "./accountRestart";
import {
  accountUnrefreshableNotification,
  type ProducerNotification,
  waitingForSlotNotification,
} from "../notifications/producerNotifications";

type SpawnSessionResult =
  | { type: "success"; sessionId: string; resolvedName?: string }
  | { type: "error"; message: string; code?: string };

type SpawnSessionFn = (
  opts: SpawnSessionOptions
) => Promise<SpawnSessionResult>;

type RespawnAgent = "claude" | "codex" | "gemini" | "opencode";

type RespawnContextResult =
  | {
      ok: true;
      session: Session;
      claudeSessionId: string | undefined;
      /** Issue #1082: codex resume id (mirror of claudeSessionId). Populated by
       *  onSessionFound → server metadata; the reconnect path threads it into
       *  the respawn resume id for codex sessions (ruling D5). */
      codexSessionId: string | undefined;
      cwd: string;
      machineId: string;
      agent: RespawnAgent;
      sessionTag: string | null;
    }
  | { ok: false; error: string; code?: string };

export interface SessionRespawnDeps {
  sessionCache: SessionCache;
  rpcGateway: RpcGateway;
  eventPublisher: EventPublisher;
  errorLogger?: ErrorLogger | null;
  /** Lazy read — TurnLifecycle is injected into SyncEngine post-construction. */
  getTurnLifecycle: () => TurnLifecycle | null;
  /** The SyncEngine facade's spawnSession (universal spawn choke point). */
  spawnSession: SpawnSessionFn;
  /**
   * Issue #2453 (Task 7): lazy read — the loop-cron lifecycle coupler, wired
   * post-construction. `reconnectSession` (NOT branchSession) calls its
   * onReconnect at each success exit to auto-resume the session's ledgered loops.
   */
  getLoopCronCoupler?: () => LoopCronLifecycleCoupler | null;
  /**
   * Issue #4914: raise a user notification (`SyncEngine.notifyUser`). Optional,
   * so a construction without it raises none; the legacy events still fire.
   */
  notifyUser?: (input: ProducerNotification) => void;
  /**
   * Issue #6647 (Task 12a, R15): whether the runner identity layer cut this
   * session's wrapper off (its stored mark). Optional: absent, Reconnect
   * behaves as before.
   */
  wasCutOffByIdentity?: (sessionId: string) => boolean;
  /**
   * Issue #6656: ends (when connected) and deletes a session. `hasWindow`: its
   * agent runs in a tmux window, which the deletion ends. False: its program can
   * take no stop yet, or its line is gone, so the row stands and may be tried again.
   * `stillUnwanted` is read right before the row goes.
   */
  discardSession?: (
    sessionId: string,
    hasWindow: boolean,
    stillUnwanted: () => boolean
  ) => Promise<boolean>;
}

/**
 * Issue #6656: how long after a start its program may still register. The
 * longest wait in the code is 125 s from the press: the last order leaves within
 * 45 s (60 at most), then the daemon waits 20 s for the program and 60 s for its
 * report. The daemon counts a deletion's mark for the same five minutes
 * (`isPendingKillStale`).
 */
const LATE_REGISTER_MS = 5 * 60_000;

/** Issue #6656: a start that is over and may still bring its session back. */
interface EndedStart {
  tag: string;
  namespace: string;
  /** The record it began from; one with another id came back. */
  sessionId: string;
  startedAt: number;
  endedAt: number;
  hasWindow: boolean;
  /** The row that was tried: once only, because a refusal would come again. */
  tried?: string;
  /** The row whose program could take no stop yet: each sign of life asks again. */
  waits?: string;
}

export class SessionRespawn {
  private readonly sessionCache: SessionCache;
  private readonly rpcGateway: RpcGateway;
  private readonly eventPublisher: EventPublisher;
  private readonly errorLogger?: ErrorLogger | null;
  private readonly getTurnLifecycle: () => TurnLifecycle | null;
  private readonly spawnSession: SpawnSessionFn;
  private readonly getLoopCronCoupler: () => LoopCronLifecycleCoupler | null;
  private readonly notifyUser: (input: ProducerNotification) => void;
  private readonly wasCutOffByIdentity: (sessionId: string) => boolean;
  private readonly discardSession: NonNullable<
    SessionRespawnDeps["discardSession"]
  >;
  /** Issue #6656: by tag. Two sessions share one only as `backOf` says. */
  private readonly endedStarts = new Map<string, EndedStart>();
  /**
   * Issue #6656: by tag, the row that Reconnect was pressed on last, or the one that
   * stood beside it when it was deleted. It is wanted, so no older start takes it
   * back. One short text for each tag, until a restart.
   */
  private readonly wanted = new Map<string, string>();

  constructor(deps: SessionRespawnDeps) {
    this.sessionCache = deps.sessionCache;
    this.rpcGateway = deps.rpcGateway;
    this.eventPublisher = deps.eventPublisher;
    this.errorLogger = deps.errorLogger ?? null;
    this.getTurnLifecycle = deps.getTurnLifecycle;
    this.spawnSession = deps.spawnSession;
    this.getLoopCronCoupler = deps.getLoopCronCoupler ?? (() => null);
    this.notifyUser = deps.notifyUser ?? (() => {});
    this.wasCutOffByIdentity = deps.wasCutOffByIdentity ?? (() => false);
    this.discardSession = deps.discardSession ?? (async () => true);
    this.eventPublisher.subscribe(event => {
      if (event.type === "session-removed") this.keepBeside(event.sessionId);
      if (event.type !== "session-added" && event.type !== "session-updated") {
        return;
      }
      for (const start of this.endedStarts.values()) {
        if (this.backOf(start)?.id !== event.sessionId) continue;
        // Afterwards: the register that brings the row is still being answered.
        setTimeout(() => void this.takeBack(start), 0);
      }
    });
  }

  /**
   * Issue #6656: a row that stands under the tag of a session as that one goes came
   * while its record stood. It is a session of its own, which nobody deleted.
   */
  private keepBeside(removed: string): void {
    for (const [tag, id] of this.wanted) {
      const beside =
        id === removed &&
        this.sessionCache.getSessions().find(s => s.tag === tag);
      if (beside) this.wanted.set(tag, beside.id);
    }
  }

  /**
   * Issue #6656: the row that the program of `start` made after the session was
   * deleted: under its tag, with another id, and younger than the start. None while
   * the session's record stands, nor one that came while it stood (`keepBeside`): a
   * session from before #185 can have its tag in the metadata alone, and then a late
   * program makes a second row unasked.
   */
  private backOf(start: EndedStart): Session | undefined {
    const back = this.sessionCache.getSessionByTagAndNamespace(
      start.tag,
      start.namespace
    );
    if (!back || this.sessionCache.getSession(start.sessionId))
      return undefined;
    if (back.id === this.wanted.get(start.tag)) return undefined;
    return back.createdAt >= start.startedAt ? back : undefined;
  }

  /**
   * Issue #6656: ends and deletes that row, and no other. An agent without a tmux
   * window is waited for until it is connected and can take a stop, because only
   * then can its program be ended; without its row nobody would see it run. When
   * the five minutes end for one that was connected, one line says so; one that
   * never connected stays without a line. A Reconnect pressed on the row ends all
   * of this at once (`wanted`).
   */
  private async takeBack(start: EndedStart): Promise<void> {
    const back = this.backOf(start);
    if (!back || back.id === start.tried) return;
    const left = start.endedAt + LATE_REGISTER_MS - Date.now();
    if (left < 0 && back.id !== start.waits) return;
    if (left >= 0 && !start.hasWindow && !back.active) return;
    start.tried = back.id;
    const stillUnwanted = () => this.backOf(start)?.id === back.id;
    try {
      if (left < 0) {
        throw new Error("its program took no stop within five minutes");
      }
      if (await this.discardSession(back.id, start.hasWindow, stillUnwanted)) {
        return;
      }
      start.tried = undefined;
      if (start.waits === back.id) return;
      start.waits = back.id;
      setTimeout(() => void this.takeBack(start), left + 1_000).unref();
    } catch (err) {
      // Somebody else has deleted it meanwhile.
      if (!stillUnwanted()) return;
      this.errorLogger?.error(
        `Reconnect session ${start.sessionId}: it was deleted while it started, and the session ${back.id} that came back could not be removed: ${err instanceof Error ? err.message : String(err)}`,
        { category: "sync", sessionId: back.id }
      );
    }
  }

  /** #6647 (Task 12a): marked cut off and no CLI socket connected; false on a fault. */
  private cutOffWithNoSocket(sessionId: string): boolean {
    try {
      return (
        this.wasCutOffByIdentity(sessionId) &&
        !this.rpcGateway.hasConnectedCli(sessionId)
      );
    } catch {
      return false;
    }
  }

  /**
   * Issue #6121 (R5, ruling D1): the reconnect fast path for a session whose
   * stored metadata carries the hub's archive mark. `none`: no mark (or its
   * read threw), today's fast path. `cleared`: the CLI is connected and the
   * mark is cleared, so the re-attach proceeds. `respawn`: the live wrapper
   * has no connected socket, or the clear failed; the caller takes the respawn
   * with killLivePane:true. Never throws.
   */
  private async releaseHubArchiveForReattach(
    sessionId: string
  ): Promise<"none" | "cleared" | "respawn"> {
    let held = false;
    try {
      held = isHubArchiveHeld(
        this.sessionCache.getSession(sessionId)?.metadata
      );
    } catch {
      held = false;
    }
    if (!held) return "none";
    let connected = false;
    try {
      connected = this.rpcGateway.hasConnectedCli(sessionId);
    } catch {
      connected = false;
    }
    if (!connected) {
      this.errorLogger?.warn(
        `Reconnect session ${sessionId}: archived by the hub, the wrapper is alive but has no socket; respawning it (issue #6121)`,
        { category: "sync", sessionId }
      );
      return "respawn";
    }
    if (await clearHubArchiveMark(this.sessionCache, sessionId)) {
      return "cleared";
    }
    this.errorLogger?.warn(
      `Reconnect session ${sessionId}: clearing the hub archive mark failed; respawning instead of re-attaching (issue #6121)`,
      { category: "sync", sessionId }
    );
    return "respawn";
  }

  /**
   * Issue #6121: true when the stored metadata carries the hub's `cwd-gone`
   * archive mark (#5655's persisted hold). Never throws.
   */
  private heldCwdGoneMark(sessionId: string): boolean {
    try {
      const metadata = this.sessionCache.getSession(sessionId)?.metadata;
      return (
        isHubArchiveHeld(metadata) &&
        hubArchiveReason(metadata) === ARCHIVE_REASON_CWD_GONE
      );
    } catch {
      return false;
    }
  }

  /**
   * Issue #6121: a reconnect released a `cwd-gone` mark. After a hub restart
   * its kill re-send marked the session orphaned (`cwd-missing`), and once the
   * mark is gone nothing else drops that (#5655's in-memory folder recheck did
   * not survive the restart), so the live session would stay outside the
   * watchdog. The reconnect's own folder check proved the folder is back, so
   * drop the orphan mark, as the folder-back release does. Never throws.
   */
  private clearCwdGoneOrphan(sessionId: string): void {
    try {
      this.sessionCache.clearOrphaned(sessionId);
    } catch {
      // Best-effort: the orphan mark must never fail the reconnect.
    }
  }

  /**
   * Issue #966 consolidation: the shared respawn metadata prelude used by both
   * `reconnectSession` and `branchSession`. Resolves session → claudeSessionId →
   * cwd (+ the #1778 cwd-gone probe when enabled) → machineId → agent → sessionTag,
   * returning either the resolved context or a structured error.
   *
   * Parameterized so both flows keep their exact pre-extraction behavior:
   *   - `rejectIfActive`  — reconnect refuses an already-active session (branch does not).
   *   - `sweepOrphans`    — reconnect fires the #1664 resume orphan sweep at ENTRY.
   *   - `checkCwdExists`  — reconnect runs the #1778 cwd-gone probe (returns
   *                          code `cwd_missing`); branch has no probe and no `code`
   *                          field, so this MUST stay reconnect-only (R4).
   */
  private async resolveRespawnContext(
    sessionId: string,
    opts: {
      logLabel: string;
      rejectIfActive: boolean;
      sweepOrphans: boolean;
      checkCwdExists: boolean;
    }
  ): Promise<RespawnContextResult> {
    // Get the existing session to extract its metadata
    const session = this.sessionCache.getSession(sessionId);
    if (!session) {
      return { ok: false, error: "Session not found" };
    }

    if (opts.rejectIfActive && session.active) {
      return { ok: false, error: "Session is already active" };
    }

    if (opts.sweepOrphans) {
      // Issue #1664 (epic #1662, Sub B): resume orphan sweep (R5). A session
      // killed mid-turn (#1661) left its turn row status='open'; orphan any
      // stale-open turn for THIS session that the current process is not actively
      // tracking. Placed at the reconnect ENTRY so the #1661 alive===true
      // re-attach early-return below cannot skip it (D4a). Fail-open: a
      // genuinely-open turn this process tracks is guarded out, and a late
      // finalize self-corrects a premature orphan (the UPDATE is keyed by
      // (hapi_session_id, seq), status-agnostic).
      this.getTurnLifecycle()?.sweepOrphans({ hapiSessionId: sessionId });
    }

    // Get the Claude session ID from metadata (needed for --resume)
    const claudeSessionId = session.metadata?.claudeSessionId;
    // Issue #1082 (ruling D5): the codex resume id, mirror of claudeSessionId.
    // Populated server-side by onSessionFound (codex/session.ts). The reconnect
    // path threads it into the respawn resume id for codex sessions.
    const codexSessionId = session.metadata?.codexSessionId;
    this.errorLogger?.debug(
      `${opts.logLabel} session ${sessionId}: claudeSessionId = ${claudeSessionId ?? "MISSING"}`,
      { category: "sync", sessionId }
    );

    // Get the working directory from metadata (stored as 'path')
    const cwd = session.metadata?.path;
    if (!cwd) {
      return {
        ok: false,
        error: "Session does not have a working directory",
      };
    }

    if (opts.checkCwdExists) {
      // #1778: PROACTIVE CWD-gone check (mirrors the #1364 archiveSession guard).
      //
      // If the session's working directory no longer exists on disk (e.g. an
      // external stale-worktree cleanup tool ran `git worktree remove`), the
      // respawn below can NEVER succeed — the daemon's RecoveryService detects the
      // missing cwd and marks the session "error", but on the FEDERATED path that
      // terminal failure was previously swallowed by a fire-and-forget call (the
      // reconnect spinner that never resolves). Detecting it here returns a
      // structured terminal error (code "cwd_missing") that BOTH the local route
      // (sessions.ts → 502) and the node-to-node federated endpoint
      // (sessionLifecycle.ts pre-check) surface to the client. This is purely
      // additive — it short-circuits a case that already failed terminally; the
      // spawn-fresh / fire-and-forget fallbacks below are untouched (Fallback
      // Preservation Rule). markOrphaned silences the inactivity watchdog's 5-min
      // archive spam, same as #1364.
      try {
        await fsAccess(cwd);
      } catch {
        this.sessionCache.markOrphaned(sessionId, "cwd-missing");
        this.errorLogger?.warn(
          `${opts.logLabel} refused for ${sessionId}: CWD ${cwd} no longer exists — terminal (cwd_missing)`,
          { category: "sync", sessionId, context: { cwd } }
        );
        return {
          ok: false,
          code: "cwd_missing",
          error: `Session working directory no longer exists: ${cwd}`,
        };
      }
    }

    // Get the machine ID from session metadata
    const machineId = session.metadata?.machineId;
    if (!machineId) {
      return { ok: false, error: "Session does not have a machine ID" };
    }

    // Get agent type (default to claude)
    const agent = session.metadata?.flavor ?? "claude";
    if (
      agent !== "claude" &&
      agent !== "codex" &&
      agent !== "gemini" &&
      agent !== "opencode"
    ) {
      return { ok: false, error: `Unsupported agent type: ${agent}` };
    }

    // Get the original session's tag from the database
    // This is critical: getOrCreateSession looks up by tag, not by id
    // So we must pass the same tag that was used when the session was created
    const sessionTag = this.sessionCache.getSessionTag(sessionId);

    return {
      ok: true,
      session,
      claudeSessionId,
      codexSessionId,
      cwd,
      machineId,
      agent,
      sessionTag,
    };
  }

  /**
   * Reconnect to an existing (disconnected) session by spawning a new process
   * with the --resume flag to continue the Claude conversation.
   */
  async reconnectSession(
    sessionId: string,
    // Issue #2301 (Task 4, R3): the route's abort signal (`c.req.raw.signal`), so a
    // client disconnect cancels the bounded wait-for-slot poll. Optional — a
    // federated / signal-less caller degrades to the deadline-only bound.
    signal?: AbortSignal,
    // Issue #7463: this press is already taken for the second time.
    takenAgain = false
  ): Promise<
    | { type: "success"; newSessionId: string }
    | { type: "error"; message: string; code?: string }
  > {
    // Issue #6656: before the first wait, also when this press is refused below, and
    // while an older start may still be under way.
    const pressedTag = this.sessionCache.getSessionTag(sessionId);
    if (pressedTag) this.wanted.set(pressedTag, sessionId);
    const ctx = await this.resolveRespawnContext(sessionId, {
      logLabel: "Reconnect",
      rejectIfActive: true,
      sweepOrphans: true,
      checkCwdExists: true,
    });
    if (!ctx.ok) {
      return { type: "error", message: ctx.error, code: ctx.code };
    }
    const { session, cwd, machineId, agent, sessionTag } = ctx;
    let claudeSessionId = ctx.claudeSessionId;
    // Issue #1082 (ruling D5): codex resume id. No stale-guard for codex — a
    // stale id simply fails findCodexResumeFile and codex starts fresh (#1082
    // R14: acceptable, no codex conversation-store validator is built).
    const codexSessionId = ctx.codexSessionId;

    this.errorLogger?.debug(
      `Reconnect session ${sessionId}: tag = ${sessionTag ?? "NULL"}`,
      { category: "sync", sessionId }
    );
    if (!sessionTag) {
      return {
        type: "error",
        message: "Session does not have a tag - cannot reuse",
      };
    }

    // ⚠️ ISSUE #1661 RE-ATTACH FAST PATH — DO NOT REMOVE
    //
    // BEFORE any respawn, ask the daemon whether this session's launcher wrapper
    // + tmux pane are actually alive. The web client offered "Reconnect" only
    // because the session was flagged active=false — but a loaded / long-silent-
    // turn tmux-launcher session routinely misses the 10s `expireInactive`
    // trip-wire while genuinely alive. Respawning it would `respawn-pane -k`
    // (SIGTERM 143) the in-flight Claude mid-turn → the stuck-"Thinking" zombie
    // this issue fixes.
    //
    //   - alive === true  → the wrapper is live and still relaying pane output
    //     via its FIFO; SSE is decoupled from respawn, so just re-mark the
    //     session active and return success WITHOUT spawning. The re-subscribing
    //     client resumes the in-flight stream. (R1)
    //   - alive === false → the daemon authoritatively reports it dead. Fall
    //     through to the spawn path with killLivePane:true — a dead session's
    //     pane usually holds a live `; exec bash` shell, so the pane MUST be
    //     respawn-killed. (R2)
    //   - alive === null  → liveness UNCERTAIN (RPC fault / daemon offline). Fall
    //     through with killLivePane:false — never force-kill a possibly-live pane
    //     on uncertainty; the daemon-side adapter does a fresh local re-check and
    //     re-attaches if alive, else respawns (Fallback Preservation Rule). (R2)
    //
    // SDK-launcher sessions are unaffected: they never go through the tmux
    // reused-window respawn, and a live SDK session is not flagged inactive in
    // the first place. (R6)
    // Issue #6121: whether this reconnect releases a `cwd-gone` hub mark, read
    // before the respawn's attach can strip it. The prelude above proved the
    // folder exists, so the orphan mark that mark's re-send set is stale.
    const cwdGoneHeld = this.heldCwdGoneMark(sessionId);
    const aliveness = await this.rpcGateway.isSessionAlive(
      machineId,
      sessionTag
    );
    // Issue #6647 (Task 12a, R15): a wrapper the identity layer cut off is
    // alive but has no socket and never reconnects, so re-marking it active
    // would flap. With the mark set and no connected CLI socket, fall through
    // to the respawn below with the dead-wrapper value killLivePane:true. Every
    // other session keeps this fast path (Fallback Preservation Rule).
    const cutOff = aliveness === true && this.cutOffWithNoSocket(sessionId);
    // Issue #6121 (R5, ruling D1): a session the hub archived carries the
    // hub's archive mark, which holds its heartbeats. Re-attaching it clears
    // the mark first (fresh metadata, read after the await above); if the
    // clear fails, or its live wrapper has no socket (it sends no heartbeats,
    // so a re-mark would flap), take the respawn below with killLivePane:true,
    // as #6647's cutOff does. A row without the mark keeps this fast path.
    const hubHold =
      aliveness === true && !cutOff
        ? await this.releaseHubArchiveForReattach(sessionId)
        : "none";
    if (aliveness === true && !cutOff && hubHold !== "respawn") {
      if (hubHold === "cleared" && cwdGoneHeld) {
        this.clearCwdGoneOrphan(sessionId);
      }
      this.sessionCache.reactivate(sessionId);
      this.errorLogger?.debug(
        `Reconnect session ${sessionId}: daemon reports wrapper+pane ALIVE — re-attaching (no respawn) (issue #1661)`,
        { category: "sync", sessionId }
      );
      // #2453 (Task 7): auto-resume this session's ledgered loops (the #1661
      // alive-fast-path IS a genuine reconnect success — reactivate, no spawn).
      void this.getLoopCronCoupler()?.onReconnect(sessionId);
      return { type: "success", newSessionId: sessionId };
    }
    // alive===false → killLivePane:true (respawn the dead/bash-occupied pane);
    // alive===null → killLivePane:false (uncertain — the daemon adapter re-checks
    // liveness before any kill, re-attaching if the wrapper is in fact alive).
    const killLivePane = aliveness === false || cutOff || hubHold === "respawn";
    if (cutOff) {
      this.errorLogger?.warn(
        `Reconnect session ${sessionId}: the wrapper is alive but was cut off by runner identity and has no socket — respawning it (issue #6647)`,
        { category: "sync", sessionId }
      );
    }

    // ⚠️ CRITICAL FALLBACK — DO NOT REMOVE OR REPLACE WITH AN ERROR
    //
    // Reconnect must follow a two-tier pattern:
    //   1. Fast path: recover claudeSessionId via daemon RPC → --resume
    //   2. Slow path: if recovery fails, fall through and spawn fresh
    //      (no --resume) — the session continues in its existing tmux
    //      window, preserving HAPI identity but losing Claude history.
    //
    // Only if BOTH paths fail should reconnect return an error.
    //
    // History (do not un-learn these lessons):
    //   - #293 (Feb 2026) added the spawn-fresh fallback. Unmessaged
    //     sessions legitimately have no claudeSessionId anywhere — the
    //     fallback is the only way they can reconnect.
    //   - #370 (Mar 2026) added the RPC fast path but mistakenly
    //     REPLACED the fallback with a hard error when recovery missed.
    //   - #494 (Mar 2026) surfaced the regression: unmessaged sessions
    //     hit the hard error → 500 → spinner forever.
    //   - #1396 (May 2026) added a stale-ID guard for STALE-BUT-PRESENT
    //     claudeSessionIds (the gate below only handles ABSENT IDs).
    //     A stored UUID whose JSONL no longer exists in Claude Code's
    //     per-cwd conversation store crashed the SDK with "No conversation
    //     found with session ID: <uuid>" on stderr → exit code 1 → the
    //     wrapper emitted `exitType=crash` with no recovery path. The
    //     fix calls `hasClaudeConversation` BEFORE `--resume` and, on a
    //     definitive `false`, clears claudeSessionId so the existing
    //     spawn-fresh fall-through fires naturally.
    //
    //     IMPORTANT: the #1396 guard AUGMENTS the fast path (matches the
    //     "Fallback Preservation Rule" in CLAUDE.md). The check is
    //     null-tolerant: when RpcGateway returns null (RPC unavailable,
    //     daemon offline, malformed response) we PROCEED with --resume
    //     unchanged — same #370-class reasoning as above. DO NOT remove
    //     the null-tolerant branch: when validation is uncertain, prefer
    //     "try to resume" over "fail hard".
    //
    // See CLAUDE.md § "Fallback Preservation Rule" for the general
    // principle. If you're optimizing this path, AUGMENT the fast path;
    // do not delete the slow one.
    if (!claudeSessionId) {
      this.errorLogger?.debug(
        `Reconnect session ${sessionId}: attempting claudeSessionId recovery from daemon store`,
        { category: "sync", sessionId }
      );
      const recovered = await this.rpcGateway.getSessionClaudeId(
        machineId,
        sessionTag
      );
      if (recovered) {
        this.errorLogger?.debug(
          `Reconnect session ${sessionId}: recovered claudeSessionId = ${recovered}`,
          { category: "sync", sessionId }
        );
        claudeSessionId = recovered;
      } else {
        this.errorLogger?.warn(
          `Reconnect session ${sessionId}: claudeSessionId not found — will start fresh session (no --resume)`,
          { category: "sync", sessionId }
        );
        // ⚠️ DO NOT replace this fall-through with `return { type: "error", ... }`.
        // That was the #370 regression that broke unmessaged sessions (#494).
        // The session starts fresh in the existing tmux window, preserving
        // the HAPI session identity but without Claude conversation history.
      }
    }

    // Issue #1396: stale-claudeSessionId guard.
    //
    // The gate above only fires when claudeSessionId is ABSENT. A
    // stale-but-present ID — one that exists in Hapimatic's metadata but
    // whose JSONL no longer exists in Claude Code's per-cwd conversation
    // store — would otherwise be passed straight to `--resume` and crash
    // the SDK ("No conversation found with session ID: <uuid>"). Validate
    // the ID against the conversation store BEFORE invoking --resume.
    //
    // Null-tolerance: when the RPC returns null (daemon offline, malformed
    // response), we PROCEED with --resume unchanged — see the CRITICAL
    // block above for the #370/#494/#1396 rationale.
    if (claudeSessionId) {
      const exists = await this.rpcGateway.hasClaudeConversation(
        machineId,
        cwd,
        claudeSessionId
      );
      if (exists === false) {
        this.errorLogger?.warn(
          `Reconnect session ${sessionId}: claudeSessionId ${claudeSessionId} is stale (no conversation file in cwd) — clearing and spawning fresh (issue #1396)`,
          { category: "sync", sessionId }
        );
        claudeSessionId = undefined;
      } else if (exists === null) {
        this.errorLogger?.debug(
          `Reconnect session ${sessionId}: hasClaudeConversation returned null — proceeding with --resume ${claudeSessionId} (uncertain validation)`,
          { category: "sync", sessionId }
        );
      }
      // exists === true → proceed silently (no log noise on the happy path)
    }

    // Issue #7463: an order leaves the hub only with what the record says in that
    // moment, and none leaves for a record that is gone. The hub repeats an order,
    // and he may save another mode or payer, clear the conversation, or delete the
    // session, meanwhile.
    const carried = (record: Session): string =>
      respawnRecordText(record, { machineId, directory: cwd, sessionTag });
    const refuseSend = () => {
      const now = this.sessionCache.getSession(sessionId);
      if (now && carried(now) === carried(session)) return null;
      return {
        type: "error" as const,
        code: now ? RECORD_CHANGED_CODE : RECORD_GONE_CODE,
        message: now
          ? "The session was changed again while it was being reconnected, so it was not started."
          : "The session was deleted, so it was not started again.",
      };
    };

    // Spawn a session that reuses the existing HAPI session.
    // If claudeSessionId is available, uses --resume for conversation continuity.
    // If not (e.g. session was disconnected before first message), starts fresh.
    //
    // Issue #1262: explicit `claimPort: true` preserves pre-gate behavior for
    // reconnect — if the spawn ends up creating a worktree, the port is
    // claimed at spawn-time just as before.
    const sessionName = session.metadata?.name;
    // Issue #1248: Reconnect must NEVER create a new worktree. The session
    // is being resumed in its existing tmux window using the same cwd.
    // Without this explicit "simple", the daemon defaults to "worktree"
    // (cli/src/daemon/run.ts:704, issue #1095) and createWorktree could
    // run against an already-managed worktree directory (the parent's cwd
    // when it lives inside an existing worktree). Same omission pattern
    // fixed for branchSession in #1238.
    // Issue #6656: what an older start of this tag brought is this start's to end, so
    // it counts from the beginning of that one.
    const older = this.endedStarts.get(sessionTag);
    const startedAt = older?.startedAt ?? Date.now();
    this.endedStarts.delete(sessionTag);
    const result = await spawnWithRetry(
      () =>
        this.spawnSession({
          machineId,
          directory: cwd,
          agent,
          // Issue #6646: a reconnect reuses the tag, so the row and its switch
          // stay; inherit applies only if a new row appears.
          billableSwitchStart: { kind: "inherit", fromSessionId: session.id },
          // Round 11 (epic #3285): a SAVED permission posture
          // (metadata.permissionMode — stamped by the CLI at spawn (#6218) and on
          // a live mode change, or staged by the disconnected Session
          // Configuration save) decides the respawn's --yolo. Absent → the
          // pre-existing always-bypass reconnect. One shared helper (#6218).
          yolo: respawnYoloFromPosture(session.metadata?.permissionMode),
          claimPort: true,
          // Issue #1082 (ruling D5): codex threads its own resume id (→ the
          // daemon's tmux path → buildCodexCommand --hapi-codex-resume →
          // findCodexResumeFile), NOT claudeSessionId (which codex never sets).
          resumeSessionId:
            agent === "codex"
              ? (codexSessionId ?? undefined)
              : (claudeSessionId ?? undefined),
          hapiSessionId: sessionTag,
          name: sessionName,
          sessionType: "simple",
          // Account-binding parity with switchAccount / tokenRefreshRestart: a
          // reconnect-style respawn MUST thread the session's bound account, or the
          // daemon spawns with no HAPI_ACCOUNT_UUID and the launcher applies no
          // per-account CLAUDE_CONFIG_DIR — silently reverting an account-bound
          // session to the ~/.claude login (observed as rate-limited-account drift
          // after a user disconnect/reconnect). `undefined` => a session that was
          // started unbound; the daemon keeps it unbound and logs one warn
          // (#6800 ruling D1 = (a), cli/src/daemon/sessionSpawner.ts).
          accountUuid: session.metadata?.accountUuid,
          // Issue #4568 (R6): the same parity for an API-key binding — without it a
          // reconnect respawns the key session on the node-default subscription.
          apiKeyId: session.metadata?.apiKeyId,
          apiKeyMasked: session.metadata?.apiKeyMasked,
          // Issue #5819: the cross-node placement marker (re-checked at spawn).
          apiKeyPlacedBy: session.metadata?.apiKeyPlacedBy,
          // Issue #1633: preserve Safe Mode across the respawn.
          safeMode: session.metadata?.safeMode === true,
          // Issue #1660: preserve the per-session launcher across the respawn
          // (mirrors safeMode). metadata.launcherKind is the resolved kind frozen
          // at spawn by runClaude (#1613); undefined for legacy sessions → omitted.
          launcher: session.metadata?.launcherKind,
          // Issue #2155: preserve the role-scoped profile across the respawn
          // (mirrors safeMode/launcherKind) — else a respawn silently reverts to
          // the FULL stack (OR-4). Undefined for legacy/interactive sessions.
          sessionRole: session.metadata?.sessionRole,
          // Issue #6171: the output style and the MCP set (reconnect dropped the
          // style before #6171, so a styled session came back on the default).
          ...inheritedSessionPins(session),
          // Issue #2434: preserve the model pin across the reconnect respawn
          // (mirrors safeMode/launcherKind/sessionRole). This is the resume
          // boundary #2092 reports: without it, a pinned session that reconnects
          // after an idle gap silently comes back on the default model.
          modelMode: session.metadata?.modelMode,
          // Round 11 (epic #3285): thread the OTHER durable pins too. The CLI stamps
          // metadata.effort / metadata.rawModel on a live change (#2456) and the
          // disconnected Session Configuration save stages them, but reconnect only
          // re-sourced modelMode — a pinned effort or specific model silently
          // reverted on every reconnect.
          effort: session.metadata?.effort,
          rawModel: session.metadata?.rawModel,
          // Issue #1661: kill-vs-reattach intent for the reused-window path. true
          // when the daemon reported the session dead (respawn the bash-occupied
          // pane); false when liveness was uncertain (the daemon re-checks locally
          // and re-attaches a live wrapper rather than SIGTERM-killing it).
          killLivePane,
          refuseSend,
        }),
      {
        // #2301 (Task 4, R1/R3/R4): the reconnect session is ALREADY disconnected,
        // so the full poll-until-slot regime is safe (no disconnected-window concern
        // like the switch has). Shares the ONE deadline (D1) + the SAME probeCapacity
        // truth (OR-2). The #1661 re-attach fast path above short-circuits before this
        // (it needs no spawn), so it is untouched (Fallback Preservation Rule).
        capacityMode: "full",
        capacityDeadlineMs: ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
        signal,
        onWaitingForSlot: info => {
          // TODO(#4912): legacy waiting-for-slot SyncEvent, kept for one
          // release so a pre-#4915 web client still toasts. Remove its SSE/web
          // delivery once Sub C (#4915) has shipped for a release.
          this.eventPublisher.emit({
            type: "waiting-for-slot",
            sessionId,
            context: "reconnect",
            deadlineMs: ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
          });
          this.notifyUser({
            ...waitingForSlotNotification({
              sessionId,
              context: "reconnect",
              deadlineMs: ACCOUNT_SWITCH_SLOT_WAIT_DEADLINE_MS,
              elapsedMs: info.elapsedMs,
              cause: info.cause,
            }),
            namespace: session.namespace,
          });
        },
      }
    );

    // Issue #6656: the record decides, never how the start ended. When the session
    // was deleted meanwhile, a program that this start brought back goes again.
    // The deletion ends the window under the start, so an error or no answer at
    // all is as likely as success, and the program can register before this line
    // or after it. (`getSession` asks the store before it says gone.)
    const refusal = refuseSend();
    const gone = refusal?.code === RECORD_GONE_CODE;
    if (gone || result.type === "error") {
      const start: EndedStart = {
        tag: sessionTag,
        namespace: session.namespace,
        sessionId,
        startedAt,
        endedAt: Date.now(),
        hasWindow:
          tryResolveHarnessManifest(agent)?.sessionPersistence.tmuxSafe ===
          true,
      };
      for (const [tag, { endedAt }] of this.endedStarts) {
        if (start.endedAt - endedAt > LATE_REGISTER_MS) {
          this.endedStarts.delete(tag);
        }
      }
      this.endedStarts.set(sessionTag, start);
      if (gone) {
        await this.takeBack(start);
        return refusal;
      }
    }

    // Issue #7463: an order failed and the record has changed, so the failure may
    // be the old payer's. A session that has come back meanwhile is the answer;
    // else the press is taken once more, from its beginning. Once only.
    if (result.type === "error" && refusal) {
      if (this.sessionCache.getSession(sessionId)?.active) {
        return { type: "success", newSessionId: sessionId };
      }
      return takenAgain
        ? refusal
        : this.reconnectSession(sessionId, signal, true);
    }

    if (result.type === "success") {
      // Issue #6121 (R5, finding S4): clear the hub's archive mark when it is
      // still there. Needed, not only belt and braces: when the liveness read
      // was null the daemon re-attaches a live wrapper with no new
      // registration, so the #6324 attach (which strips the mark) never runs.
      // A failure here fails the reconnect (#6121 fix round 1, FR-1): the mark
      // stays, so the wrapper's heartbeats are held and the hub sends the kill
      // again, or, for a cwd-gone mark whose folder is back, retries the clear
      // (resendHeldArchiveKill), and a success answer would report a session
      // the hub still holds or is about to stop. A second Reconnect retries
      // the clear.
      if (!(await clearHubArchiveMark(this.sessionCache, sessionId))) {
        this.errorLogger?.warn(
          `Reconnect session ${sessionId}: clearing the hub archive mark after the respawn failed; its heartbeats stay held and the hub sends the kill again, or, for a cwd-gone mark whose folder is back, retries the clear, so the reconnect answers an error (issue #6121)`,
          { category: "sync", sessionId }
        );
        return {
          type: "error",
          message:
            "Reconnect did not finish: the hub could not clear the session's archive mark, so it keeps holding the session and may stop it again. Reconnect it again.",
          code: "hub_archive_mark_not_cleared",
        };
      }
      if (cwdGoneHeld) {
        this.clearCwdGoneOrphan(sessionId);
      }
      // On reconnect, we return the SAME session ID since we're reusing it
      // #2453 (Task 7): auto-resume this session's ledgered loops (post-spawn
      // reconnect success). branchSession returns result.sessionId (a NEW id)
      // and is deliberately NOT hooked — a fork must not un-pause the parent.
      void this.getLoopCronCoupler()?.onReconnect(sessionId);
      return { type: "success", newSessionId: sessionId };
    }

    // Issue #1698 (G3-b, R4): if the reconnect respawn was refused by the
    // pre-spawn account-health gate in spawnSession (code account_unrefreshable),
    // emit the session-scoped account-unrefreshable event so the UI surfaces the
    // existing #1531 "re-login required" toast instead of looping back to an
    // offline respawn. A reconnect has a real sessionId (unlike a fresh create),
    // so the SSE event is the correct surface here. The healthy-account
    // start-fresh fallback above (#370/#494) is UNTOUCHED — the gate only fires
    // on unrefreshable===true, so a healthy account with a missing
    // claudeSessionId still falls through to start-fresh.
    if (result.code === "account_unrefreshable") {
      const accountUuid = session.metadata?.accountUuid;
      if (accountUuid) {
        // TODO(#4912): legacy account-unrefreshable SyncEvent, kept for one
        // release so a pre-#4915 web client still toasts. Remove its SSE/web
        // delivery once Sub C (#4915) has shipped for a release. Server
        // consumers: InitiativeEventObserver — keep the internal event or
        // migrate it first.
        this.eventPublisher.emit({
          type: "account-unrefreshable",
          sessionId,
          accountUuid,
        });
        this.notifyUser({
          ...accountUnrefreshableNotification({
            sessionId,
            accountUuid,
            source: "reconnect",
          }),
          namespace: session.namespace,
        });
      }
      return { type: "error", message: result.message, code: result.code };
    }

    // Issue #2300 (Task 2, R2): preserve the spawn-result `code` on the generic
    // reconnect-failure return. The daemon capacity gate mints code "at_capacity"
    // (#1772) and it flows through syncEngine.spawnSession unchanged; dropping it
    // here (as before) forced the route's generic 500 and left the UI spinning.
    // account_unrefreshable keeps its dedicated branch above (the SSE re-login
    // event); every other code — at_capacity included — rides this return.
    return { type: "error", message: result.message, code: result.code };
  }

  /**
   * Branch a session: create a new session that inherits the full conversation
   * history from the parent session via Claude's --fork-session flag.
   *
   * Unlike reconnect (which reuses the same HAPI session), branching creates
   * a NEW HAPI session with a new tag and a new Claude session ID that has
   * the full conversation context copied from the parent.
   */
  async branchSession(
    sessionId: string,
    branchLabel?: string,
    // #6778 PR-C (Task 15b): who asked, from the route or the hop. None: the
    // copy waits under "To confirm" (ruling PRC-R5).
    claim?: BillableSwitchBranchClaim
  ): Promise<
    | { type: "success"; newSessionId: string }
    | { type: "error"; message: string; code?: string }
  > {
    const ctx = await this.resolveRespawnContext(sessionId, {
      logLabel: "Branch",
      rejectIfActive: false,
      sweepOrphans: false,
      checkCwdExists: false,
    });
    if (!ctx.ok) {
      return { type: "error", message: ctx.error };
    }
    const { session, cwd, machineId, agent, sessionTag } = ctx;
    let claudeSessionId = ctx.claudeSessionId;

    // If claudeSessionId is missing from server metadata, attempt recovery
    if (!claudeSessionId && sessionTag) {
      this.errorLogger?.debug(
        `Branch session ${sessionId}: attempting claudeSessionId recovery from daemon store`,
        { category: "sync", sessionId }
      );
      const recovered = await this.rpcGateway.getSessionClaudeId(
        machineId,
        sessionTag
      );
      if (recovered) {
        claudeSessionId = recovered;
      }
    }

    if (!claudeSessionId) {
      return {
        type: "error",
        message:
          "Cannot branch session — Claude session ID not found. The original Claude process may have ended before reporting its session ID.",
      };
    }

    // Issue #1401: stale-claudeSessionId guard (companion to #1396).
    //
    // The hard-error gate above only fires when claudeSessionId is ABSENT. A
    // stale-but-present ID — one that exists in Hapimatic's metadata but whose
    // JSONL no longer exists in Claude Code's per-cwd conversation store —
    // would otherwise be passed straight to `--resume` and crash the SDK
    // ("No conversation found with session ID: <uuid>") → exit code 1 →
    // unrecoverable branched session.
    //
    // Recovery model DIFFERS from reconnect: reconnect can spawn-fresh (losing
    // Claude history but preserving HAPI identity), but branch CANNOT —
    // branching is a conversation-fork operation that requires the parent
    // conversation to exist. On a definitive `false`, return a clear error
    // message.
    //
    // Null-tolerance: when the RPC returns null (daemon offline, malformed
    // response), PROCEED with `--resume` unchanged — same #370/#494/#1396
    // principle: when state is uncertain, prefer "try to resume" over
    // "fail hard".
    //
    // #7030: `fork` makes a test instance answer for the folder the branch runs on, so
    // a parent only the node's folder holds is refused here, not branched empty.
    if (claudeSessionId) {
      const exists = await this.rpcGateway.hasClaudeConversation(
        machineId,
        cwd,
        claudeSessionId,
        { fork: true }
      );
      if (exists === false) {
        this.errorLogger?.warn(
          `Branch session ${sessionId}: claudeSessionId ${claudeSessionId} is stale (no conversation file in cwd) — cannot branch (issue #1401)`,
          { category: "sync", sessionId }
        );
        return {
          type: "error",
          message:
            "Cannot branch session — the parent Claude conversation no longer exists in Claude Code's store (the session ID is stale). Branching requires an existing parent conversation to fork from.",
        };
      } else if (exists === null) {
        this.errorLogger?.debug(
          `Branch session ${sessionId}: hasClaudeConversation returned null — proceeding with --resume ${claudeSessionId} (uncertain validation)`,
          { category: "sync", sessionId }
        );
      }
      // exists === true → proceed silently (no log noise on the happy path)
    }

    // Spawn a NEW session with --resume + --fork-session
    // Key difference from reconnect: do NOT pass hapiSessionId — let the daemon
    // generate a new tag, creating a brand new HAPI session
    //
    // Issue #1238: Branch must NEVER create a new worktree. The intent of
    // "branch conversation" is to fork conversation context, not filesystem
    // context — the child shares the parent's cwd byte-for-byte so it sees
    // the parent's exact uncommitted state. Without this explicit "simple",
    // the daemon defaults to "worktree" (cli/src/daemon/run.ts:704, issue
    // #1095) and createWorktree runs against the parent's cwd, producing
    // either a nested worktree (pre-#1219) or a sibling worktree (post-#1219)
    // — both wrong for branch.
    // Issue #1262: `claimPort: true` is a no-op for `sessionType: "simple"`
    // (the daemon's port-claim block only fires for "worktree") but the
    // explicit field documents intent and preserves call-site uniformity.
    //
    // Issue #1401: stale-claudeSessionId guard is now implemented above
    // (see "Issue #1401: stale-claudeSessionId guard" block).
    const result = await this.spawnSession({
      machineId,
      directory: cwd,
      agent,
      // Issue #6218 (absorbs #5353 R2): the branched child inherits the parent's
      // SAVED posture (an absent posture keeps the legacy bypass branch).
      ...inheritSpawnPosture(session.metadata?.permissionMode, agent),
      claimPort: true,
      resumeSessionId: claudeSessionId,
      name: branchLabel ?? undefined,
      forkSession: true,
      parentSessionId: sessionId,
      // Issue #6646 (A4): a branch takes its parent's switch. #6778 PR-C (Task
      // 15b, ruling 5): its claim decides whether the copy waits (row 6a or 6b)
      // and is the start row's actor.
      billableSwitchStart: {
        ...claim,
        kind: "inherit",
        fromSessionId: sessionId,
      },
      // #2479: stamp the discriminator so a branched child reads as "branch".
      // (The branch persistence itself is updateSessionBranchInfo below, which
      // also writes parent_relationship='branch'; this makes intent explicit and
      // lets the spawn choke point skip the branch — it only writes "spawn".)
      parentRelationship: "branch",
      sessionType: "simple",
      // Inherit the parent's bound account (same parity fix as
      // reconnectSession): a branched child must spawn under the parent's
      // account or it reverts to the ~/.claude login. `undefined` => a parent
      // that was started unbound; the daemon keeps the branch unbound and logs
      // one warn (#6800 ruling D1 = (a)).
      accountUuid: session.metadata?.accountUuid,
      // Issue #4568 (R6): a branch of an API-key session bills the SAME key (the
      // daemon forces the SDK launcher for it); absent for a subscription parent.
      apiKeyId: session.metadata?.apiKeyId,
      apiKeyMasked: session.metadata?.apiKeyMasked,
      // Issue #5819: a branch child of a cross-node placement is one too.
      apiKeyPlacedBy: session.metadata?.apiKeyPlacedBy,
      // Issue #5879 (R7): a branched child keeps its parent's recorded reasoning
      // effort, threaded as a body effort (reconnect re-sources metadata.effort
      // the same way). A branch carries `resumeSessionId`; since #6166 the
      // daemon gives a resume that names no effort its node default, so a parent
      // with no recorded level yields a child on the node default, not the
      // binary default.
      effort: session.metadata?.effort,
      // Issue #6313 (item 3): a branched child keeps its parent's model pin, as
      // reconnect does (#2434); without it a branch spawns on the default model.
      modelMode: session.metadata?.modelMode,
      rawModel: session.metadata?.rawModel,
      // Issue #6171: a branched child keeps its parent's output style and MCP
      // set (the style was dropped here before #6171).
      ...inheritedSessionPins(session),
    });

    if (result.type === "success") {
      // Update the new session's branch metadata
      try {
        await this.sessionCache.updateSessionBranchInfo(
          result.sessionId,
          sessionId,
          branchLabel ?? null
        );
      } catch (err) {
        // Non-fatal: session was spawned but branch metadata wasn't stored.
        // The session is still usable.
        this.errorLogger?.warn(
          `Branch session: spawned ${result.sessionId} but failed to store branch info: ${err}`,
          { category: "sync", sessionId }
        );
      }

      return { type: "success", newSessionId: result.sessionId };
    }

    // Issue #5819: carry the spawn refusal's code (e.g. "api_key_not_shared").
    return { type: "error", message: result.message, code: result.code };
  }
}
