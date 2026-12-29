// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- Cohesive session-state cache; architecture-hotspot-review.md verdict is "Keep" (not a decomposition target). Crossed 1500 in #2862 (tag-keyed pending-parent map for the timeout-after-success fix); matches the grandfathering on sibling orchestrators syncEngine.ts / nodeRegistry.ts / store/index.ts. */
import {
  AgentStateSchema,
  MetadataSchema,
  SessionSchema,
} from "@hapi/protocol/schemas";
import {
  ASSUMED_SMALL_WINDOW_TOKENS,
  PromptCacheStateSchema,
  resolveReportedWindow,
  scrubThenCap,
  splitModelPin,
  undatedModelId,
  withCleanRepoLink,
  type ClaudeModelsResponse,
} from "@hapi/protocol";
import type {
  AuthBinding,
  BackgroundAgentEntry,
  BackgroundAgentsSnapshot,
  ClaudeAccountInfo,
  Metadata,
} from "@hapi/protocol/schemas";
import { getKnownSecretLiterals } from "../services/knownSecretLiterals";
import { recordFirstCliConnect } from "../socket/handlers/cli/cliConnectFloors";
import type {
  ModelMode,
  PermissionMode,
  Session,
  SessionView,
  UiCollapseState,
} from "@hapi/protocol/types";
import type { EffortLevel } from "@hapi/protocol/effort";
import type { Store } from "../store";
import type { ErrorLogger, ErrorLogOptions } from "../logging/errorLogger";
import { isSqliteBusy } from "../socket/handlers/cli/messageWriteRetryQueue";
import type { StoredSession } from "../store/types";
import type { BillableIntervalTracker } from "../billable/intervalTracker";
import type {
  CloseLandedReport,
  IntervalWriteService,
} from "../billable/intervalWriteService";
import type { BillableMode } from "../billable/mode";
import { requestWaitRef } from "../billable/predicate";
import { newUuidV7 } from "../store/turns/ids";
import type {
  BillableSwitchInitial,
  ManagerStampWrite,
} from "../store/sessions";
import type { BillableSwitchStartContext, NotesWrite } from "@hapi/protocol";
import { logUnseenNotesWritten, notesGuard } from "./notesGuard";
import {
  deleteSpentPendingStart,
  noteQueuedPendingStart,
  recordUnqueuedStart,
  sweepExpiredPendingStarts,
  TRACKING_PENDING_START_MAX_AGE_MS,
  TRACKING_START_ERROR_CATEGORY,
  type TrackingRegistration,
} from "../billableSwitch/trackingStart";
import { clampAliveTime } from "./aliveTime";
import { isHubArchiveHeld } from "./archiveHold";
import { restartIsEnding } from "./cutTurnLine";
import { EventPublisher } from "./eventPublisher";
import { buildSessionRecord } from "./sessionRecord";
import { TodosSchema } from "./todos";

/** What a keepAlive tick reports back to the engine (`handleSessionAlive`). */
export interface SessionAliveResult {
  /** Issue #3563: the `rateLimited.since` null→set rising edge. */
  rateLimitedRisingEdge: boolean;
  /** Issue #3478: the session's inactive→active rising edge (any driver). */
  activatedRisingEdge: boolean;
  /** Issue #4385: background agents that completed on this tick — the SCRUBBED
   *  cache entries, so the recorder copies `description`/`agentType` from the
   *  one scrub site, never from the raw meta file (T11). */
  completedBackgroundAgents: BackgroundAgentEntry[];
}

/**
 * Issue #4823: the metadata fields that make up a session's credential
 * binding — captured before a payment-method switch and handed back to
 * `restoreSessionBinding` on rollback. An absent field was absent originally.
 */
export type SessionBindingSnapshot = Pick<
  Metadata,
  | "accountUuid"
  | "claudeAccount"
  | "authBinding"
  | "apiKeyId"
  | "apiKeyMasked"
  | "apiKeyPlacedBy"
>;

/** #6586: what a failed or absent tracker's `observe` stands for. */
const NO_BILLABLE_OBSERVE = { closedMs: 0, changed: false } as const;

/** #6586: the old-clock stretch's measurements when the tracker has none. */
const NO_STRETCH_MEASUREMENTS = { intervalsMs: 0, waitMs: 0, trimMs: 0 };

/** #6586: the ids of the requests the session lists as pending now. */
function billableRequestIds(session: Session): Set<string> {
  const requests = session.agentState?.requests;
  return new Set(requests ? Object.keys(requests) : []);
}

/**
 * Issue #7428: the API refused the 1M option for this session's account and
 * model, so a 200,000 the record holds from before is no assumption.
 */
function wasRefusedOneMillion(
  session: Session,
  model: string | undefined
): boolean {
  const refusal = session.metadata?.windowRefusal;
  if (!refusal) return false;
  const [now, then] = [model, refusal.model].map(value =>
    undatedModelId(splitModelPin(value)?.id ?? "")
  );
  return (
    now === then &&
    refusal.accountUuid === (session.metadata?.accountUuid ?? null)
  );
}

/** A heartbeat the cache ignores (bad time, archive guard, unknown session). */
const NO_ALIVE_EDGES: SessionAliveResult = {
  rateLimitedRisingEdge: false,
  activatedRisingEdge: false,
  completedBackgroundAgents: [],
};

/** Issue #6646: how long a tag-keyed spawn entry (start context or parent link) is kept. */
export const PENDING_BY_TAG_MAX_AGE_MS = TRACKING_PENDING_START_MAX_AGE_MS;

/** Issue #6646 (PR-2 item E4): the error-log category of a failed billable start. */
export const BILLABLE_SWITCH_START_FAILURE_CATEGORY =
  TRACKING_START_ERROR_CATEGORY;

/**
 * Issue #6646: the start hook; it returns the new row's start value, or null.
 * Since #6778 PR-B it reads the queued start itself, from the durable table,
 * inside the registration transaction. `failed` is set on its second call,
 * after its first call or the insert threw: it then decides the lost start
 * (row 12, `hook-failed`).
 */
export type BillableSwitchStartHook = (
  input: TrackingRegistration
) => BillableSwitchInitial | null;

/**
 * A queued spawn-parent link (#2479 / #2862) and, since #6918, the spawn's
 * manager stamp, decided once at the spawn and applied with the link.
 */
type PendingParentLink = {
  /** Absent on a stamp-only entry (a watermark successor, #6918 R9). */
  parentSessionId?: string;
  parentRelationship?: "branch" | "spawn";
  stamp?: ManagerStampWrite;
  /**
   * Issue #7225: the spawn's operator-facing mark (only `true` is queued). It
   * rides the same ONE entry per id as the link and the stamp, and is applied
   * on any registration of the id (no `rowCreated` rule: it is add-only).
   */
  operatorFacing?: true;
};

/** What the store could not take yet of a session's own values (#3726, #7998). */
type OwedValues = {
  /** A mark: the total is read when it is written. */
  time?: true;
  /**
   * The refused value itself, as with the figures, because a record that is
   * built anew fills what it does not know from the old row.
   */
  model?: { resolvedModel: string };
  figures?: ContextFigures;
  /** #4569's note of a usage limit; without `kept` it is to go. */
  note?: OwedNote;
};
type OwedNote = { kept?: KeptLimit };
type ContextFigures = Pick<
  StoredSession,
  "contextWindowTokens" | "contextUsedTokens" | "contextPercentage"
>;

/**
 * Issue #7225: who changed an operator-facing mark and through which door, for
 * the one change log line the owning node writes per applied change.
 */
export type OperatorFacingChange = {
  /** e.g. `spawn`, `PUT /cli/sessions/:id/operator-facing`. */
  route: string;
  /** `operator` for a headerless JWT call; otherwise the caller session. */
  caller: "operator" | { id: string | null; name: string | null };
};

/** Issue #7225: what a mark write did. */
export type OperatorFacingWriteResult =
  | { status: "applied"; old: boolean | null; value: boolean | null }
  | { status: "unchanged"; value: boolean | null }
  | { status: "queued" }
  | { status: "not_found" }
  | { status: "failed" };

/** Issue #7225: the change a spawn's mark is logged with. */
const SPAWN_OPERATOR_FACING_CHANGE: OperatorFacingChange = {
  route: "spawn",
  caller: { id: null, name: "spawner" },
};

/** Keep a queued operator-facing mark when a later queue call for the same id omits it. */
function mergeQueuedMark(
  existing: PendingParentLink | undefined,
  entry: PendingParentLink
): PendingParentLink {
  return existing?.operatorFacing === true && entry.operatorFacing !== true
    ? { ...entry, operatorFacing: true }
    : entry;
}

/**
 * Issue #4569: in the session's stored record, as #7735's note on a cut turn: the
 * limit that stood when a restart for a renewed sign-in ended the program. The next
 * program of the same account knows nothing of it, nor does a hub that begins anew.
 */
const KEPT_LIMIT_KEY = "limitOverRestart";

interface KeptLimit {
  limit: NonNullable<Session["rateLimited"]>;
  accountUuid?: string;
  /** When the program ended; 0 once the next one is there and has the limit back. */
  endedAt: number;
  /**
   * Whether a person had stopped the session, by his last word on it. The ledger
   * cannot say: the restart's own interrupt closes an open turn as his does.
   */
  stopped?: boolean;
  /** #8165: the program that names the limit itself, and when it attached (0: not
   * known): the next one's first heartbeat still comes under the old number. */
  hostPid?: number;
  attachedAt?: number;
  /** Beside the account: whose limit it is (#8165). */
  apiKeyId?: string;
}

/** A note that nobody can read is none; what is owed of it is newer. */
function keptLimit(session: Session, owed?: object): KeptLimit | null {
  const all = session.metadata as Record<string, unknown> | null;
  const { kept } = (owed ?? { kept: all?.[KEPT_LIMIT_KEY] }) as OwedNote;
  const read = SessionSchema.shape.rateLimited.safeParse(kept?.limit);
  return read.data && typeof kept?.endedAt === "number" ? kept : null;
}

/** #6113: one menu switch that waits, see `menuSwitches` in the cache. */
type MenuSwitch = { ran?: string; begun: boolean; reported: boolean };

export class SessionCache {
  private readonly sessions: Map<string, Session> = new Map();
  private readonly lastBroadcastAtBySessionId: Map<string, number> = new Map();
  /** #4569: the limit of a session that fell silent, until its next heartbeat. */
  private readonly limitAtSilence = new Map<string, KeptLimit["limit"]>();
  /** #8165: whom `limitWaitsForPress` holds only because nobody can say. */
  private readonly onlyDoubt = new Set<string>();
  private readonly attachedAt: (session: Session) => number;
  /** Pending branch info for sessions that haven't registered yet */
  private readonly pendingBranchInfo: Map<
    string,
    { parentSessionId: string; branchLabel: string | null }
  > = new Map();
  /**
   * #2479: pending spawn-parent link for sessions that haven't registered yet.
   * Parallel to pendingBranchInfo but for the spawn path (relationship only, no
   * branch label). Keyed by the daemon's result.sessionId, applied when the
   * session first appears in refreshSession — mirroring the branch race handling.
   */
  private readonly pendingParentInfo: Map<string, PendingParentLink> =
    new Map();
  /**
   * Issue #6918: when each uuid-keyed parent entry was queued, so the 30-minute
   * sweep that ends the tag queue's slow leak ends this one's too (it was never
   * swept: an entry whose child never registered stayed for the process's life).
   */
  private readonly pendingParentInfoQueuedAt: Map<string, number> = new Map();
  /**
   * #2862 (Fix 2): pending spawn-parent link keyed by the pre-generated session
   * TAG (hapiSessionId), NOT the store uuid. The uuid-keyed post-success stamp
   * above is LOST when `rpcGateway.spawnSession` times out (SPAWN_RPC_TIMEOUT_MS)
   * AFTER the daemon has committed the spawn — the RPC returns an error so the
   * choke-point stamp never fires, yet the session exists (the "timeout after
   * success" bug). The tag is the ONLY id known before the daemon wait (the uuid
   * is minted at first registration), so `syncEngine.spawnSession` queues by tag
   * here and `getOrCreateSession` applies it when the child registers. Idempotent
   * with the uuid-keyed `pendingParentInfo` fallback (skips if already stamped).
   */
  private readonly pendingParentInfoByTag: Map<string, PendingParentLink> =
    new Map();
  /** Issue #6646: when each tag-keyed parent entry was queued (the 30-minute sweep). */
  private readonly pendingParentQueuedAt: Map<string, number> = new Map();
  // Issue #6646, #6778 PR-B (ruling 6): the start context of a spawn, queued by
  // TAG before the daemon RPC (as the parent link above, for the same
  // timeout-after-success reason), waits in the durable table
  // `billable_tracking_pending_starts`, so a restart keeps it. The start hook
  // reads and settles it inside the registration transaction
  // (`billableSwitch/trackingStart.ts`).
  /** Issue #6646: decides a new row's start value (installed by index.ts while the gate is on). */
  private billableSwitchStartHook: BillableSwitchStartHook | null = null;
  private billableSwitchStartFailures = 0;
  /**
   * Sessions recently archived via handleSessionEnd(). Heartbeats arriving
   * within the guard window are ignored to prevent the keepAlive interval
   * from re-activating a session the user just disconnected. Entries are
   * cleaned up in expireInactive().
   */
  private readonly recentlyArchivedAt: Map<string, number> = new Map();
  private static readonly ARCHIVE_GUARD_MS = 10_000;

  /**
   * Tracks when each session first became inactive (no heartbeat).
   * After FORCE_KILL_THRESHOLD_MS, escalates to process cleanup via the
   * onForceKill callback. (Issue #849)
   */
  private readonly firstInactiveAt: Map<string, number> = new Map();
  private static readonly FORCE_KILL_THRESHOLD_MS = 300_000; // 5 minutes
  private onForceKill?: (sessionId: string) => void;
  /**
   * Issue #6121: called for each heartbeat this cache holds because the
   * session's stored metadata carries the hub's archive mark; the engine
   * re-sends the kill (rate-limited).
   */
  private onHeldArchivedHeartbeat?: (sessionId: string) => void;

  /**
   * Issue #6264: a gap this long between `expireInactive` ticks (three 5 s tick
   * periods) means the server itself was blocked, so the time a session spent
   * "inactive" during the gap proves nothing about the session — no heartbeat
   * could be processed. The tick after such a gap moves each force-kill clock
   * forward by the gap's excess over one normal tick: inactive time before the
   * stall still counts, the stall itself does not. Shifting rather than
   * restarting means a stall that recurs every few minutes delays a kill but
   * can never prevent it.
   */
  private static readonly STALL_RESET_MS = 15_000;
  /** The `expireInactive` tick period (`SyncEngine`'s inactivity timer). */
  private static readonly EXPECTED_TICK_MS = 5_000;
  private lastExpireTickAt: number | null = null;

  /**
   * Issue #6586: billable intervals. The effective mode comes from the tracker
   * the engine passes in; a cache built without one runs as `off` (today's three
   * timer sites, nothing recorded), so every existing construction is unchanged.
   */
  private readonly billableMode: BillableMode;
  private readonly billableTracker?: BillableIntervalTracker;
  private readonly billableWrites?: IntervalWriteService;
  /** Issue #7225: where the operator-facing change log is written (persisted). */
  private readonly errorLogger: ErrorLogger | null;
  /** Issue #7428: the node's model list, read for an assumed window only. */
  private readModelCatalog: ((model: string) => ClaudeModelsResponse) | null =
    null;
  /**
   * #6586 (`shadow` only): per session, the ids of the requests that are no wait
   * of the turn now running — a request still pending at a no-turn keepAlive, or
   * held when a process attached. Kept by the cache itself and never read from
   * the tracker, so the stretch row's wait reference stays independent of the
   * tracker's state. Dropped where the session is removed.
   */
  private readonly leftoverRequestIds: Map<string, Set<string>> = new Map();
  /** #3726, #7998: per session, what the store could not take yet (`storeNow`). */
  private readonly owed: Map<string, OwedValues & { held: boolean }> =
    new Map();
  /**
   * #6113: switches in the model menu that wait for their first answer, by
   * session: the model reported before a turn began after the switch, whether one
   * has begun, and whether usage was reported since. In such a turn another model
   * reported ends the wait, or its end with its usage reported; the two come in
   * either order. In memory only; a session's end keeps it, because a switch
   * restarts a tmux or pty session. A move to another account waits the same way.
   */
  private readonly menuSwitches = new Map<string, MenuSwitch>();
  private onStallReset?: (gapMs: number, inactiveSessions: number) => void;

  /**
   * Issue #1680: tmux/pty launcher sessions tolerate a wider heartbeat gap
   * before expireInactive flips them inactive. Their CLI wrapper process can be
   * descheduled under CPU load (busy Pi 5, up to 10 concurrent sessions + a
   * build), delaying the dedicated 2s keepAlive heartbeat past the 10s SDK
   * window and falsely flipping a genuinely-live session inactive — the
   * cosmetic "Reconnect" flap that #1661 made *safe* but did not *prevent*.
   * 30s gives ~2x margin over the ">15s under load" acceptance criterion while
   * leaving the flip, the side-effect null-outs, the firstInactiveAt tracking,
   * and the 5-min force-kill watchdog (#849) escalation otherwise unchanged.
   * SDK / unset / legacy launcherKind keep the verified-clean 10s anchor.
   */
  private static readonly TMUX_PTY_INACTIVE_TOLERANCE_MS = 30_000;

  /**
   * Sessions whose worktree CWD no longer exists on disk. These sessions are
   * unkillable via the normal killSession RPC path and would otherwise trigger
   * the watchdog every 5 minutes forever. Marking them orphaned suppresses
   * watchdog escalation while leaving the session record in cache for explicit
   * cleanup via deleteSession. (Issue #1364)
   */
  private readonly orphanedSessions: Map<
    string,
    { reason: string; at: number }
  > = new Map();

  constructor(
    private readonly store: Store,
    private readonly publisher: EventPublisher,
    options?: {
      onForceKill?: (sessionId: string) => void;
      onHeldArchivedHeartbeat?: (sessionId: string) => void;
      onStallReset?: (gapMs: number, inactiveSessions: number) => void;
      billableTracker?: BillableIntervalTracker;
      billableWrites?: IntervalWriteService;
      /** Issue #7225: the operator-facing change log's writer. */
      errorLogger?: ErrorLogger | null;
      attachedAt?: (session: Session) => number;
    }
  ) {
    // Unread is not known: his Stop goes on, and so does a heartbeat (#8165).
    this.attachedAt = session => {
      try {
        return options?.attachedAt?.(session) ?? 0;
      } catch (error) {
        const what = `nobody can read when ${session.id} attached: ${error}`;
        this.errorLogger?.warn(what, { category: "sync", persist: false });
        return 0;
      }
    };
    this.errorLogger = options?.errorLogger ?? null;
    this.onForceKill = options?.onForceKill;
    this.onHeldArchivedHeartbeat = options?.onHeldArchivedHeartbeat;
    this.onStallReset = options?.onStallReset;
    this.billableTracker = options?.billableTracker;
    this.billableWrites = options?.billableWrites;
    this.billableMode = options?.billableTracker?.mode ?? "off";
    if (this.billableMode === "shadow" && !this.billableWrites) {
      // A wiring fault: shadow's stretch rows are enqueued by the cache itself.
      console.error(
        "[billable-intervals] shadow mode without a write service: no stretch rows will be recorded"
      );
    }
  }

  getSessions(): Session[] {
    return Array.from(this.sessions.values());
  }

  getSessionsByNamespace(namespace: string): Session[] {
    return this.getSessions().filter(
      session => session.namespace === namespace
    );
  }

  getSession(sessionId: string): Session | undefined {
    return (
      this.sessions.get(sessionId) ??
      this.refreshSession(sessionId) ??
      undefined
    );
  }

  getSessionByNamespace(
    sessionId: string,
    namespace: string
  ): Session | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.namespace !== namespace) {
      return undefined;
    }
    return session;
  }

  /**
   * Issue #5819: look up a session by its tag in any namespace. Tags are random
   * and unique. Only the spawn choke point calls it: the placement re-check uses it
   * to ADD a refusal, and the own-place mark (#7444) to read whether the tag is a
   * protected session, which lets its start pass the session limit. Neither gives
   * the caller access to the session.
   */
  getSessionByTag(tag: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.tag === tag) {
        return session;
      }
    }
    return undefined;
  }

  /**
   * Look up a session by its tag (e.g., "hapi-1234567890-abc123") within a namespace.
   * Used by CLI routes where the caller may pass a tag instead of UUID.
   */
  getSessionByTagAndNamespace(
    tag: string,
    namespace: string
  ): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.tag === tag && session.namespace === namespace) {
        return session;
      }
    }
    return undefined;
  }

  getActiveSessions(): Session[] {
    return this.getSessions().filter(session => session.active);
  }

  /**
   * Issue #2627 (Sub-Issue E, R5): scrub a deleted custom output-style name from
   * every persisted session's metadata so a respawn never carries a now-missing
   * style. Best-effort + version-checked per session — a concurrent writer just
   * means that one is skipped (a spawn naming the missing style no-ops to
   * `default` anyway, per D's #2626 Task 1 spike). Returns the count scrubbed.
   */
  clearOutputStyleFromSessions(styleName: string): number {
    let scrubbed = 0;
    for (const session of this.getSessions()) {
      if (session.metadata?.outputStyle !== styleName) continue;
      const newMetadata: Record<string, unknown> = {
        ...(session.metadata as Record<string, unknown>),
      };
      delete newMetadata.outputStyle;
      const result = this.store.sessions.updateSessionMetadata(
        session.id,
        newMetadata,
        session.metadataVersion,
        session.namespace,
        { touchUpdatedAt: false }
      );
      if (result.result !== "success") continue; // best-effort; skip on conflict
      const refreshed = this.refreshSession(session.id);
      if (refreshed) {
        this.publisher.emit({
          type: "session-updated",
          sessionId: session.id,
          data: refreshed,
        });
      }
      scrubbed++;
    }
    return scrubbed;
  }

  /**
   * Mark a session as orphaned (e.g., its worktree CWD permanently gone).
   * Orphaned sessions are skipped by the inactivity watchdog so they stop
   * producing 5-min-cadence killSession error_log spam. The session record
   * stays in cache until deleteSession is called. (Issue #1364)
   */
  markOrphaned(sessionId: string, reason: string): void {
    this.orphanedSessions.set(sessionId, { reason, at: Date.now() });
    // Belt-and-suspenders: drop any existing watchdog entry so a near-term
    // tick can't fire onForceKill before the next expireInactive() pass.
    this.firstInactiveAt.delete(sessionId);
  }

  isOrphaned(sessionId: string): boolean {
    return this.orphanedSessions.has(sessionId);
  }

  /**
   * Issue #5655: drop the orphan mark of a session whose working folder exists
   * again, so the inactivity watchdog covers it again (and the #1443 delete
   * gates read its active state again). Touches nothing else.
   */
  clearOrphaned(sessionId: string): void {
    this.orphanedSessions.delete(sessionId);
  }

  /**
   * Get the stored session's tag from the database.
   * This is needed for reconnect to reuse the same session, as getOrCreateSession
   * looks up sessions by tag, not by id.
   *
   * Falls back to metadata.hapiSessionTag for sessions created before the tag
   * column was properly populated (Issue #185 fix).
   */
  getSessionTag(sessionId: string): string | null {
    const stored = this.store.sessions.getSession(sessionId);
    if (stored?.tag) {
      return stored.tag;
    }
    // Fallback: extract hapiSessionTag from metadata for legacy sessions
    const metadata = stored?.metadata as { hapiSessionTag?: string } | null;
    return metadata?.hapiSessionTag ?? null;
  }

  getOrCreateSession(
    tag: string,
    reported: unknown,
    agentState: unknown,
    namespace: string
  ): Session {
    // #7812: before the start hook below reads the project's name from it.
    const metadata = withCleanRepoLink(reported);
    // Issue #6646 (the plan's ordering rule 1): the lookup and the insert with its
    // start value first, then the parent link and the refresh (#6586's process
    // tracker goes after the refresh).
    this.sweepParentQueue(Date.now());
    // Issue #6918: a queued stamp applies only when this registration creates
    // the row, so learn whether the tag already names one (only when a stamp is
    // queued for it; a failed lookup reads as "existed": no stamp, undecided).
    let rowExisted = true;
    if (this.pendingParentInfoByTag.get(tag)?.stamp) {
      try {
        rowExisted =
          this.store.sessions.findSessionIdByTag(tag, namespace) !== null;
      } catch {
        rowExisted = true;
      }
    }
    const hook = this.billableSwitchStartHook;
    const initial = hook
      ? (): BillableSwitchInitial | null => {
          try {
            return hook({ tag, metadata, namespace });
          } catch (error) {
            // #6778 PR-B: a throw in the hook is a lost start (row 12),
            // counted, with its `start-lost` row in this same insert.
            this.noteBillableSwitchStartFailure(tag, error);
            try {
              return hook({ tag, metadata, namespace, failed: true });
            } catch (second) {
              // Review finding M2: the second failure is logged too, on the
              // console: the failed start already has its one error-log row
              // (#6646 PR-2 item E4: one row per failed start).
              this.logBillableStartProblem(
                `The lost start of session ${tag} could not be decided either: it registers untracked, with no start row.`,
                { tag, reason: errorText(second) },
                { errorLog: false }
              );
              return null;
            }
          }
        }
      : undefined;
    let stored: StoredSession;
    if (!hook || !initial) {
      // No hook (the gate is not on, or a test): exactly the call made before
      // #6646. Nothing is queued while the gate is not on.
      stored = this.store.sessions.getOrCreateSession(
        tag,
        metadata,
        agentState,
        namespace
      );
    } else {
      try {
        const result = this.store.sessions.getOrCreateSessionWithFlag(
          tag,
          metadata,
          agentState,
          namespace,
          initial
        );
        stored = result.session;
        // Found, not created: the queued start is spent (a reattach never leaves one).
        if (!result.created)
          this.spendPendingBillableSwitchStart(tag, namespace);
      } catch (error) {
        // The billing step failed inside the insert (its event or the writer);
        // the transaction rolled the row back, and the queued entry with it. A
        // billing feature must not stop a session from starting: register it
        // untracked, then record the lost start (row 12, `hook-failed`).
        this.noteBillableSwitchStartFailure(tag, error);
        const plain = this.store.sessions.getOrCreateSessionWithFlag(
          tag,
          metadata,
          agentState,
          namespace
        );
        stored = plain.session;
        if (plain.created) {
          this.writeLostStartAfterFailure(hook, stored.id, {
            tag,
            metadata,
            namespace,
          });
        }
      }
    }
    const session =
      this.refreshSession(stored.id) ??
      (() => {
        throw new Error("Failed to load session");
      })();
    this.applyPendingParentByTag(tag, session, !rowExisted);
    this.noteBillableAttach(session);
    return session;
  }

  /**
   * Issue #6646: a reattach spends the tag's live queued start of its own
   * namespace (a registration from another namespace under the same tag does
   * not consume it). Best-effort: a billing feature never stops a registration.
   */
  private spendPendingBillableSwitchStart(
    tag: string,
    namespace: string
  ): void {
    try {
      const entry = this.store.billableTracking.getPendingStart(tag);
      if (
        entry &&
        entry.lostAt === null &&
        (entry.namespace === null || entry.namespace === namespace)
      ) {
        // #6778 PR-C, moved item 8: a failed delete is logged and held as
        // spent, never left to turn into a lost start.
        deleteSpentPendingStart(this.store, tag, "reattach");
      }
    } catch (error) {
      this.logBillableStartProblem(
        `Could not read the queued billable start of session ${tag} at its reattach (#6778).`,
        { tag, reason: errorText(error) }
      );
    }
  }

  /**
   * #6778 PR-B: the insert failed and the row was registered untracked, so the
   * lost start (row 12, `hook-failed`) is written in its own transaction.
   */
  private writeLostStartAfterFailure(
    hook: BillableSwitchStartHook,
    sessionId: string,
    input: { tag: string; metadata: unknown; namespace: string }
  ): void {
    try {
      const lost = hook({ ...input, failed: true });
      if (!lost) return;
      this.store.billableTracking.write({
        namespace: input.namespace,
        sessionId,
        start: true,
        next: () => lost.record,
        reasonFor: () => lost.reason,
        origin: lost.origin,
        event: lost.event,
      });
    } catch (error) {
      // Review finding M2: say that the start-lost row was not written.
      this.logBillableStartProblem(
        `The start-lost row of session ${input.tag} could not be written after its failed start; it is registered untracked with no start row.`,
        { tag: input.tag, reason: errorText(error) },
        { errorLog: false }
      );
    }
  }

  /**
   * One console line and, unless `errorLog` is false, one error-log row
   * (best-effort) about a start. A follow-up of a failed start is console-only,
   * because that start already has its one error-log row.
   */
  private logBillableStartProblem(
    message: string,
    context: Record<string, unknown>,
    opts: { errorLog?: boolean } = {}
  ): void {
    console.error(`[SessionCache] ${message}`, context);
    if (opts.errorLog === false) return;
    try {
      this.store.errorLogs.createEntry({
        severity: "error",
        category: BILLABLE_SWITCH_START_FAILURE_CATEGORY,
        source: "server",
        message,
        context: JSON.stringify(context),
      });
    } catch {
      // The console line above stands.
    }
  }

  private noteBillableSwitchStartFailure(tag: string, error: unknown): void {
    this.billableSwitchStartFailures += 1;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `[SessionCache] Billable switch start failed for ${tag}; the session registers untracked, and a start-lost row records it when one can still be written (#6778):`,
      reason
    );
    // PR-2 item E4: also one row in the error log (Settings → Error Log), so an
    // operator sees each failed start and the count since boot. Best-effort: a
    // failed write never stops the registration this path is already saving.
    try {
      this.store.errorLogs.createEntry({
        severity: "error",
        category: BILLABLE_SWITCH_START_FAILURE_CATEGORY,
        source: "server",
        message: `Billable switch start failed for session ${tag}: it starts untracked, and a start-lost row records it when one can still be written (${this.billableSwitchStartFailures} since this server started).`,
        context: JSON.stringify({
          tag,
          reason,
          failuresSinceStart: this.billableSwitchStartFailures,
        }),
      });
    } catch {
      // The console line above stands.
    }
  }

  /** Issue #6646: install (or remove) the start hook. */
  setBillableSwitchStartHook(hook: BillableSwitchStartHook | null): void {
    this.billableSwitchStartHook = hook;
  }

  /** Issue #6646: how many starts failed and registered non-billable (a counter for operators and tests). */
  getBillableSwitchStartFailures(): number {
    return this.billableSwitchStartFailures;
  }

  /**
   * Issue #6646: queue a spawn's start context by TAG, before the daemon RPC.
   * Kept across an uncoded spawn error on purpose (the call can time out after
   * the daemon started the session); the late registration finds it. #6778
   * PR-B: it is written to the durable table, so a restart keeps it (ruling 6).
   * Never throws: a billing feature must not stop a spawn (the start then
   * registers with no context).
   */
  queuePendingBillableSwitchStartByTag(
    tag: string,
    context: BillableSwitchStartContext
  ): void {
    this.sweepPendingByTag();
    try {
      this.store.billableTracking.putPendingStart({
        tag,
        namespace: context.namespace ?? null,
        kind: context.kind,
        contextJson: JSON.stringify(context),
        entryNodeId: context.entryNodeId ?? null,
        queuedAt: Date.now(),
      });
      noteQueuedPendingStart(tag);
    } catch (error) {
      // Review finding M1 (first half): a dropped start is in the error log
      // too, not only on the console.
      this.logBillableStartProblem(
        `Could not queue the billable start of session ${tag}: it registers with no start context, untracked (#6778).`,
        { tag, reason: errorText(error) }
      );
      // Moved item 6 (M1, its second half): a start with settings is lost now,
      // so its registration still writes the start-lost row.
      recordUnqueuedStart(this.store, tag, context, Date.now());
    }
  }

  /** Issue #6646: drop a tag's queued start (a coded refusal proves no child exists). */
  deletePendingBillableSwitchStartByTag(tag: string): void {
    if (!this.billableSwitchStartHook) {
      // No hook (the gate is not on): this process queues no start, so a delete
      // that fails here is no news, as before PR-C.
      try {
        this.store.billableTracking.deletePendingStart(tag);
      } catch {
        // The sweep removes it later.
      }
      return;
    }
    // #6778 PR-C, moved item 8: never swallowed (deleteSpentPendingStart logs
    // a failure and holds the tag as spent, so it never turns into a lost start).
    deleteSpentPendingStart(this.store, tag, "refused");
  }

  /** Issue #6646: drop a tag's queued parent link (a coded refusal proves no child exists). */
  deletePendingParentByTag(tag: string): void {
    this.pendingParentInfoByTag.delete(tag);
    this.pendingParentQueuedAt.delete(tag);
  }

  /** Issue #6646: true while a tag has a live queued start (tests and diagnostics); a lost one is not live. */
  hasPendingBillableSwitchStart(tag: string): boolean {
    try {
      return this.store.billableTracking.hasPendingStart(tag);
    } catch {
      return false;
    }
  }

  /** Issue #6646: true while a tag has a queued parent link (tests and diagnostics). */
  hasPendingParentByTag(tag: string): boolean {
    return this.pendingParentInfoByTag.has(tag);
  }

  /**
   * Issue #6646: drop entries of BOTH tag queues older than 30 minutes. A bound
   * by budget (the longest budgeted start is about five minutes), not a proof
   * (a clone has no deadline); a registration later than that takes the
   * `unattended` rule. This is also what ends the parent queue's slow leak (an
   * entry whose child never registers). Runs whenever either queue is touched
   * and on a timer (BillableSwitchService). Returns how many were dropped.
   * #6778 PR-B: an expired start that carried settings is not dropped but
   * marked lost (row 12 for its late registration, kept seven days), and counts
   * as swept; the durable table is swept only while its storage is ready.
   */
  sweepPendingByTag(now: number = Date.now()): number {
    let dropped = 0;
    if (this.store.billableSwitchStorageReady) {
      dropped += sweepExpiredPendingStarts(this.store, now);
    }
    return dropped + this.sweepParentQueue(now);
  }

  /** The parent queue's half of the sweep (run on every registration). */
  private sweepParentQueue(now: number): number {
    let dropped = 0;
    for (const [tag, queuedAt] of this.pendingParentQueuedAt) {
      if (now - queuedAt > PENDING_BY_TAG_MAX_AGE_MS) {
        this.pendingParentQueuedAt.delete(tag);
        if (this.pendingParentInfoByTag.delete(tag)) dropped += 1;
      }
    }
    // Issue #6918: the uuid-keyed queue by the same 30-minute rule.
    for (const [id, queuedAt] of this.pendingParentInfoQueuedAt) {
      if (now - queuedAt > PENDING_BY_TAG_MAX_AGE_MS) {
        this.pendingParentInfoQueuedAt.delete(id);
        if (this.pendingParentInfo.delete(id)) dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * #2862 (Fix 2): apply a spawn-parent stamp that was pre-queued by TAG (before
   * the daemon RPC, in `syncEngine.spawnSession`) once the child registers and
   * its store uuid is known. This is the timeout-after-success-safe half of the
   * fix: the choke-point post-success stamp keys on the awaited `result.sessionId`,
   * which is never delivered when `rpcGateway.spawnSession` times out after a
   * successful daemon spawn. Idempotent with that uuid-keyed fallback — skips when
   * a parent is already set so a late post-success stamp can't be clobbered.
   */
  private applyPendingParentByTag(
    tag: string,
    session: Session,
    rowCreated: boolean
  ): void {
    const pending = this.pendingParentInfoByTag.get(tag);
    if (!pending) return;
    this.pendingParentInfoByTag.delete(tag);
    this.pendingParentQueuedAt.delete(tag);
    let changed = false;
    if (
      !session.parentSessionId &&
      pending.parentSessionId &&
      pending.parentRelationship
    ) {
      const applied = this.store.sessions.updateSessionParentRelationship(
        session.id,
        pending.parentSessionId,
        pending.parentRelationship,
        session.namespace
      );
      if (applied) {
        session.parentSessionId = pending.parentSessionId;
        session.parentRelationship = pending.parentRelationship;
        changed = true;
      }
    }
    // Issue #6918: the stamp only on the registration that created the row,
    // because this apply also runs for a tag that already named a row.
    if (pending.stamp && rowCreated) {
      changed = this.applyManagerStamp(session, pending.stamp) || changed;
    }
    // Issue #7225: the mark on ANY registration of the queued tag, outside the
    // parent guard and without the stamp's `rowCreated` rule: it is add-only and
    // true-only, and no client can name an existing tag at spawn. Gated by
    // `rowCreated` it would never apply with HAPI_MANAGER_STAMP off (the default),
    // because the row lookup runs only when a stamp is queued.
    if (pending.operatorFacing === true) {
      changed =
        this.writeOperatorFacing(session, true, SPAWN_OPERATOR_FACING_CHANGE) ||
        changed;
    }
    if (changed) {
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: session,
      });
    }
  }

  /**
   * Issue #6918: write a manager stamp through the set-once store writer and
   * mirror it on the cached record. Never throws (the store writer is guarded),
   * so a failed column migration costs neither the link nor the registration.
   */
  private applyManagerStamp(
    session: Session,
    stamp: ManagerStampWrite
  ): boolean {
    const written = this.store.sessions.setManagerStamp(
      session.id,
      stamp,
      session.namespace
    );
    if (written) {
      session.managerSessionId = stamp.managerSessionId;
      session.managerStampReason = stamp.reason;
    }
    return written;
  }

  refreshSession(
    sessionId: string,
    storedSession?: StoredSession
  ): Session | null {
    const stored = storedSession ?? this.store.sessions.getSession(sessionId);
    if (!stored) {
      // #6586: a deleted row closes its interval, whether or not it was cached.
      this.billableRemoved(sessionId);
      const existed = this.sessions.delete(sessionId);
      if (existed) {
        this.publisher.emit({ type: "session-removed", sessionId });
      }
      return null;
    }

    const existing = this.sessions.get(sessionId);

    const metadata = (() => {
      const parsed = MetadataSchema.safeParse(stored.metadata);
      return parsed.success ? parsed.data : null;
    })();

    const agentState = (() => {
      const parsed = AgentStateSchema.safeParse(stored.agentState);
      return parsed.success ? parsed.data : null;
    })();

    const todos = (() => {
      if (stored.todos === null) return undefined;
      const parsed = TodosSchema.safeParse(stored.todos);
      return parsed.success ? parsed.data : undefined;
    })();

    // Composer-chip pin integrity: the rebuild is a pure function (see
    // sessionRecord.ts) so the ephemeral-field carry-over is unit-tested
    // directly. It seeds `effort` / `rawModel` from the metadata pins when no
    // in-memory value exists — the rebuild used to drop both on every store
    // write, which is what made the composer chip flash the "High" default
    // and show the previous turn's model after a pick.
    // #7998: a value the store has not taken yet is newer than its row. The
    // rebuild fills an unknown figure from the row, and the next write would
    // store that old one again.
    const owed = this.owed.get(sessionId);
    const session: Session = buildSessionRecord({
      stored: owed ? { ...stored, ...owed.model, ...owed.figures } : stored,
      existing,
      metadata,
      agentState,
      todos,
    });

    this.sessions.set(sessionId, session);

    // Apply pending branch info if this session was spawned via branchSession()
    // before the CLI connected. The branch metadata (parent link, label) was
    // queued because the session didn't exist yet at spawn time.
    const pending = this.pendingBranchInfo.get(sessionId);
    if (pending) {
      this.pendingBranchInfo.delete(sessionId);
      const applied = this.store.sessions.updateSessionBranchInfo(
        sessionId,
        pending.parentSessionId,
        pending.branchLabel,
        session.namespace
      );
      if (applied) {
        // Re-read from DB to pick up the branch columns
        const refreshed = this.store.sessions.getSession(sessionId);
        if (refreshed) {
          session.parentSessionId = refreshed.parentSessionId ?? undefined;
          session.parentRelationship =
            refreshed.parentRelationship ?? undefined;
          session.branchLabel = refreshed.branchLabel ?? undefined;
          session.branchCreatedAt = refreshed.branchCreatedAt ?? undefined;
        }
      }
    }

    // #2479: apply pending spawn-parent link (PM-spawned managed peer) if the
    // choke-point write raced ahead of the child's registration. Distinct from
    // the branch-info queue above: relationship only, no branch label. Writing
    // with session.id (the resolved store uuid) — never a raw daemon tag.
    const pendingParent = this.pendingParentInfo.get(sessionId);
    if (pendingParent) {
      this.pendingParentInfo.delete(sessionId);
      this.pendingParentInfoQueuedAt.delete(sessionId);
      const applied =
        !!pendingParent.parentSessionId &&
        !!pendingParent.parentRelationship &&
        this.store.sessions.updateSessionParentRelationship(
          session.id,
          pendingParent.parentSessionId,
          pendingParent.parentRelationship,
          session.namespace
        );
      if (applied) {
        session.parentSessionId = pendingParent.parentSessionId;
        session.parentRelationship = pendingParent.parentRelationship;
      }
      // Issue #6918: the stamp in its own guarded statement (set once).
      if (pendingParent.stamp) {
        this.applyManagerStamp(session, pendingParent.stamp);
      }
      // Issue #7225: the queued mark, whatever the link and the stamp did.
      if (pendingParent.operatorFacing === true) {
        this.writeOperatorFacing(session, true, SPAWN_OPERATOR_FACING_CHANGE);
      }
    }

    // #6586: a store write can add or answer a pending request; the tracker sees
    // it here. In `on` the emit carries the live start explicitly (`null` when no
    // billable interval is open), because the rebuilt record carries the previous
    // start and a federation hub merging this payload would keep ticking.
    let emitted: Session = session;
    if (this.billableMode !== "off") {
      const observed = this.callBillableTracker(
        "observe",
        session.id,
        NO_BILLABLE_OBSERVE,
        tracker => tracker.observe(session, Date.now(), "refresh")
      );
      if (this.billableMode === "on") {
        this.applyBillableObserve(session, observed);
        emitted = {
          ...session,
          thinkingStartedAt: session.thinkingStartedAt ?? null,
        } as Session;
      }
    }

    this.publisher.emit({
      type: existing ? "session-updated" : "session-added",
      sessionId,
      data: emitted,
    });
    return session;
  }

  /**
   * Loads every session at the hub's start. Issue #4213: it reads the sessions
   * table only. It does not look for to-do lists in stored messages: a list is
   * stored when its message lands (`publishStoredMessage`,
   * socket/handlers/cli/sessionHandlers.ts), and that look read the whole
   * messages table before the port opened.
   */
  reloadAll(): void {
    for (const session of this.store.sessions.getSessions()) {
      this.refreshSession(session.id, session);
    }
  }

  handleSessionAlive(payload: {
    sid: string;
    time: number;
    thinking?: boolean;
    mode?: "local" | "remote";
    permissionMode?: PermissionMode;
    modelMode?: ModelMode;
    // Issue #2456: live reasoning-effort level (drives the in-session effort tag).
    effort?: string;
    // Issue #6166: the effort the Claude process applies (`null` = it sends
    // none), the model the read-back reported and the effort the measured query
    // was launched with. Absent = not measured.
    appliedEffort?: string | null;
    appliedModel?: string;
    appliedForEffort?: string | null;
    // Issue #6169: the CLI-reported prompt-cache state, validated below.
    promptCache?: unknown;
    // Composer-chip pin integrity: pinned raw model id riding the keepAlive tick.
    // Always-assign contract: `null` = the pin was cleared (family-mode pick), so
    // a stale id is dropped; absent (old CLI binary) = leave the record untouched.
    rawModel?: string | null;
    resolvedModel?: string;
    contextWindowTokens?: number;
    contextUsedTokens?: number;
    contextPercentage?: number;
    // Issue #7428: the window above is Claude Code's assumption, and whether the
    // session compacts at the setting. Absent from an older wrapper.
    contextWindowGuessed?: boolean;
    compactsAtSetting?: boolean;
    // Issue #1653: blocked-on-TUI-prompt state riding the keepAlive runtime.
    blockedOnTuiPrompt?: { message: string; since: number } | null;
    signInRefused?: { since: number } | null; // #8037
    noAnswer?: { since: number; trialAt: number | null } | null; // #8219
    // Issue #1647: rate-limited (429 session-limit) state riding the runtime.
    rateLimited?: {
      resetText: string;
      resetAt: number | null;
      since: number;
    } | null;
    // Issue #4383: the background-agents snapshot riding the keepAlive runtime.
    // K11 contract: `T | null` on the wire; the server normalises null to ABSENT
    // (see the assign below). An old CLI omits it — also absent (it tracks none).
    backgroundAgents?: BackgroundAgentsSnapshot | null;
    // Issue #3563: reports the `rateLimited.since` null→set rising edge.
    // Issue #4385: reports the background agents that just completed (see
    // `completedBackgroundAgents`) so the engine can record their usage.
  }): SessionAliveResult {
    const t = clampAliveTime(payload.time);
    if (!t) return NO_ALIVE_EDGES;

    // Guard: ignore heartbeats from recently-archived sessions to prevent
    // the keepAlive interval from re-activating a session the user just
    // disconnected (race condition — issue #678).
    const archivedAt = this.recentlyArchivedAt.get(payload.sid);
    if (archivedAt !== undefined) {
      const elapsed = Date.now() - archivedAt;
      if (elapsed < SessionCache.ARCHIVE_GUARD_MS) {
        return NO_ALIVE_EDGES;
      }
      // Guard expired — allow re-activation (e.g., user reconnected)
      this.recentlyArchivedAt.delete(payload.sid);
    }

    const session =
      this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid);
    if (!session) return NO_ALIVE_EDGES;

    // Issue #6121 (R2): the hub archived this session (its stored metadata
    // carries the hub's archive mark), so a heartbeat comes from a wrapper the
    // archive meant to stop. Keep the record archived (no active, no activeAt,
    // no edge) and ask the engine to send the kill again. The mark is read
    // from the stored row, so this holds after a hub restart, when the #678
    // guard above is empty.
    if (isHubArchiveHeld(session.metadata)) {
      try {
        this.onHeldArchivedHeartbeat?.(payload.sid);
      } catch (error) {
        console.warn(
          `[SessionCache] #6121 held heartbeat callback threw for session ${payload.sid}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return NO_ALIVE_EDGES;
    }

    const wasActive = session.active;
    const wasThinking = session.thinking;
    const previousBlockedOnTuiPrompt = session.blockedOnTuiPrompt;
    const previousRateLimited = session.rateLimited;
    const refusedBefore = session.signInRefused?.since;
    const noAnswerBefore = session.noAnswer?.since;
    const previousBackgroundAgents = session.backgroundAgents;
    const previousPermissionMode = session.permissionMode;
    const previousModelMode = session.modelMode;
    const previousEffort = session.effort;
    const previousAppliedEffort = session.appliedEffort;
    const previousAppliedModel = session.appliedModel;
    const previousAppliedForEffort = session.appliedForEffort;
    const previousRawModel = session.rawModel;
    const previousResolvedModel = session.resolvedModel;
    const previousContextWindowTokens = session.contextWindowTokens;
    const previousContextUsedTokens = session.contextUsedTokens;
    const previousContextPercentage = session.contextPercentage;
    const previousContextWindowSource = session.contextWindowSource;

    session.active = true;
    session.activeAt = Math.max(session.activeAt, t);
    session.thinking = Boolean(payload.thinking);
    // Issue #7735: the witness of the mark "open at a terminal" (`terminalHeld`),
    // by the hub's own clock. It starts anew while no mark stands, so that a new
    // one has its minute; at every word that is not "remote"; and at the first
    // word after a silence, because another program can speak before the one at
    // whose terminal somebody sits. The word before this one came no earlier than
    // `thinkingAt` says, so no silence is missed.
    const marked = session.agentState?.controlledByUser === true;
    const silentMs = Date.now() - session.thinkingAt;
    if (!marked || payload.mode !== "remote" || silentMs > 10_000)
      session.terminalAt = Date.now();
    session.thinkingAt = t;
    // Issue #1653: always-assign (mirrors `thinking`) — the CLI sends this every
    // keepAlive tick, so a dropped emit self-heals and a clear (null) lands; an
    // OLD CLI omits it (undefined → null, harmless; `.optional()` Zod field).
    session.blockedOnTuiPrompt = payload.blockedOnTuiPrompt ?? null;
    // Issue #1647: always-assign (mirrors `thinking` / `blockedOnTuiPrompt`).
    // The CLI sends this on every keepAlive tick, so a clear (null) reliably
    // lands and a dropped emit self-heals next tick. An old CLI binary on a
    // mixed-version mesh omits the field → resolves to null (harmless).
    session.rateLimited = payload.rateLimited ?? null;
    this.limitAtSilence.delete(session.id);
    // Issue #4569: the limit that the note keeps stands on until this program works,
    // or is refused itself. One that comes ten minutes late gets nothing back, but
    // where he has stopped the session (#8165). Its own program speaks for itself.
    const own = session.rateLimited;
    const kept = this.limitNote(session);
    const itself = this.isItsOwn(session, kept);
    if (kept) {
      const { limit, endedAt, stopped } = kept;
      const now = Date.now();
      const late = endedAt > 0 && !stopped && now - endedAt > 10 * 60_000;
      const { accountUuid, apiKeyId } = session.metadata ?? {};
      const moved =
        kept.accountUuid !== accountUuid || kept.apiKeyId !== apiKeyId;
      const gone = moved || (itself ? !own : session.thinking || !!own || late);
      // Two hours behind the reset no nudge is set again, and the note goes. Not that
      // of a session which sleeps until a press: its queue would open by itself. The
      // first heartbeat at a new hub settles whether it does, so the second one asks.
      // It still shows the limit: the queue goes when it hears the hold end.
      const old =
        !!previousRateLimited &&
        !session.limitWaitsForPress &&
        now - (limit.resetAt ?? now) > 2 * 60 * 60_000;
      if (!gone) session.rateLimited ??= limit;
      else if (moved || itself || (endedAt && !stopped))
        session.limitWaitsForPress = null;
      if (gone || old) this.keepLimit(session.id);
      else if (endedAt) this.keepLimit(session.id, { ...kept, endedAt: 0 });
    }
    if (own && !itself && this.heStopped(session)) this.noteLimit(session);
    // #8165: a doubt goes with its limit, or it would hold the next one's queue.
    if (!session.rateLimited && this.onlyDoubt.delete(session.id))
      session.limitWaitsForPress = null;
    // Issue #8037: the same, before any event goes out: the queue's drain hears
    // `thinking: false` in the first of them. A word nobody can read is none.
    const refused = payload.signInRefused?.since;
    session.signInRefused =
      typeof refused === "number" ? { since: refused } : null;
    const { since, trialAt } = payload.noAnswer ?? {}; // Issue #8219: the same.
    session.noAnswer =
      typeof since === "number" &&
      (trialAt === null || typeof trialAt === "number")
        ? { since, trialAt }
        : null;
    // Issue #4383: K11 normalise — a null-on-the-wire becomes ABSENT on the
    // record (NOT null, unlike rateLimited). The absent key is dropped by the
    // whole-record `refreshSession` emit so a rebuild never clears the hub; the
    // delta emits below carry an EXPLICIT null when clear (NEW-4383-1). An old
    // CLI omits the field → also absent (it tracks nothing).
    // #4386 (operator ruling 4386-D1 = A): scrub every agent `description` HERE,
    // the one chokepoint every consumer (local web, SSE `session-updated`,
    // `/api/federation/sessions`, #4387's bridge) reads.
    session.backgroundAgents = scrubBackgroundAgentDescriptions(
      payload.backgroundAgents
    );

    // #6586: the hub clock and the old clock's state, read BEFORE the block, so
    // the block's synchronous timer write (which can wait up to busy_timeout)
    // never shows as a difference between the two clocks.
    const billableNowMs = Date.now();
    const legacyStart = session.thinkingStartedAt;
    const legacyBefore = session.serverAccumulatedMs ?? 0;
    let billableChanged = false;
    if (this.billableMode !== "on") {
      // Server-side time accumulation: track thinking segments independently
      // of the frontend timer. This ensures accurate time even when the PWA
      // is backgrounded (iOS suspends JS execution).
      if (!wasThinking && session.thinking) {
        // Thinking started — record segment start
        session.thinkingStartedAt = Date.now();
      } else if (wasThinking && !session.thinking) {
        // Thinking stopped — accumulate elapsed segment time
        if (session.thinkingStartedAt) {
          const elapsed = Date.now() - session.thinkingStartedAt;
          session.serverAccumulatedMs =
            (session.serverAccumulatedMs ?? 0) + elapsed;
          session.thinkingStartedAt = undefined;
          // Persist to DB on thinking stop (natural checkpoint)
          this.storeServerTime(session, elapsed);
        }
      }
    }
    if (this.billableMode === "shadow") {
      this.callBillableTracker(
        "observe",
        session.id,
        NO_BILLABLE_OBSERVE,
        tracker => tracker.observe(session, billableNowMs, "alive")
      );
      this.recordLegacyStretch(
        session,
        legacyStart,
        legacyBefore,
        "stop",
        this.billableSweepGap(billableNowMs)
      );
      // After the stretch row is built: a request still pending while the CLI
      // reports no turn is no wait of the next turn (the tracker's mark 1).
      if (!session.thinking) {
        this.leftoverRequestIds.set(session.id, billableRequestIds(session));
      }
    } else if (this.billableMode === "on") {
      const observed = this.callBillableTracker(
        "observe",
        session.id,
        NO_BILLABLE_OBSERVE,
        tracker => tracker.observe(session, billableNowMs, "alive")
      );
      this.applyBillableObserve(session, observed);
      billableChanged = observed.changed;
    }

    // When thinking transitions true→false, bump updatedAt so the
    // "needs review" indicator (orange dot) triggers in the session list.
    // (#2026) The manual read override is NO LONGER cleared here — thinking→false
    // is not a reliable "new user content" signal (fires on every SDK result,
    // including empty-bounce/autonomous cycles, and on every tmux/pty tool-use
    // boundary). The override is now cleared on genuine new assistant content in
    // syncEngine.handleRealtimeEvent — see needsReviewContent.ts.
    if (wasThinking && !session.thinking) {
      session.updatedAt = Date.now();
    }
    // Always resolve permissionMode to a concrete value — never leave undefined.
    // Prevents client-side "default" fallback flicker when JSON.stringify omits
    // undefined fields.
    session.permissionMode =
      payload.permissionMode ?? session.permissionMode ?? "default";
    if (payload.modelMode !== undefined) {
      session.modelMode = payload.modelMode;
    }
    // Issue #2456: live effort tag — in-memory only (durable effort lives in
    // metadata, stamped CLI-side), mirroring how modelMode is handled here.
    if (payload.effort !== undefined) {
      session.effort = payload.effort as Session["effort"];
    }
    // Issue #6166: the applied effort is an observation of the live process —
    // in-memory only. ALWAYS-ASSIGN (the blockedOnTuiPrompt contract): the CLI
    // sends the fields only while it holds a measurement of its running query,
    // so a tick without them (a new query not yet read, a query that ended, a
    // local-mode process, or a CLI that never measures) clears the record.
    // `null` ("Claude sends no effort") is kept.
    session.appliedEffort = payload.appliedEffort;
    session.appliedModel = payload.appliedModel;
    session.appliedForEffort = payload.appliedForEffort;
    // Issue #6169: always-assign the keep-alive cache state (the SDK remote
    // launcher sends it every tick; anything else, or a malformed value, reads
    // as absent, which the keep-alive scheduler treats as "no cache state").
    // Deliberately outside the change-detection set below: it moves every turn,
    // and its only reader (the keep-alive loop) polls instead of listening.
    // Most heartbeats carry null (every pty/tmux/local session, and an sdk
    // session before its first turn): skip the parse for those.
    const promptCache =
      payload.promptCache == null
        ? null
        : PromptCacheStateSchema.safeParse(payload.promptCache);
    session.promptCache = promptCache?.success ? promptCache.data : undefined;
    // Composer-chip pin integrity: the pinned raw model self-heals from the
    // keepAlive tick (mirrors effort); `null` clears a stale pin.
    if (payload.rawModel !== undefined) {
      session.rawModel = payload.rawModel ?? undefined;
    }
    if (payload.resolvedModel !== undefined) {
      session.resolvedModel = payload.resolvedModel;
      if (payload.resolvedModel !== previousResolvedModel) {
        // #3769 R6: surface a silent tier fallback (downgrade) with the live
        // window — a 1M pick a bound account cannot serve resolves smaller here.
        console.log(
          `[sessionCache #3769] ${session.id} resolvedModel ${previousResolvedModel ?? "?"}->${payload.resolvedModel} ctxWin=${session.contextWindowTokens ?? "?"}`
        );
        this.storeValue(session, {
          model: { resolvedModel: payload.resolvedModel },
        });
      }
    }

    // #6113: the wrapper's tick can tell a menu switch before the hub's own call
    // returns. A first tick after a hub restart (no mode known) is no switch, but
    // one that lost the pin is: a program that starts sets its pin a moment later.
    if (
      session.rawModel === undefined &&
      ((previousModelMode !== undefined &&
        session.modelMode !== previousModelMode) ||
        (previousRawModel !== undefined &&
          !this.isModelSwitchUnsettled(session.id)))
    ) {
      this.awaitModelSwitch(session.id, previousResolvedModel);
    }
    const waiting = this.menuSwitches.get(session.id);
    if (waiting) {
      if (!wasThinking && session.thinking) waiting.begun = true;
      // The turn that ran at the switch still reports the old choice.
      if (!waiting.begun) waiting.ran = session.resolvedModel;
      const used = payload.contextUsedTokens ?? previousContextUsedTokens;
      if (waiting.begun && used !== previousContextUsedTokens) {
        waiting.reported = true;
      }
      const answered = waiting.reported && !session.thinking;
      if (answered || session.resolvedModel !== waiting.ran) {
        this.menuSwitches.delete(session.id);
      }
    }

    // Issue #1469: first-order context window + live usage (per-turn push).
    if (payload.contextWindowTokens !== undefined) {
      session.contextWindowTokens = payload.contextWindowTokens;
    }
    if (payload.contextUsedTokens !== undefined) {
      session.contextUsedTokens = payload.contextUsedTokens;
    }
    if (payload.contextPercentage !== undefined) {
      session.contextPercentage = payload.contextPercentage;
    }
    this.correctClaudeWindow(session, payload);
    if (
      session.contextWindowTokens !== previousContextWindowTokens ||
      session.contextUsedTokens !== previousContextUsedTokens ||
      session.contextPercentage !== previousContextPercentage
    ) {
      this.storeValue(session, { figures: contextFigures(session) });
    }

    const now = Date.now();
    const lastBroadcastAt =
      this.lastBroadcastAtBySessionId.get(session.id) ?? 0;
    const modeChanged =
      previousPermissionMode !== session.permissionMode ||
      previousModelMode !== session.modelMode ||
      previousEffort !== session.effort ||
      previousAppliedEffort !== session.appliedEffort ||
      previousAppliedModel !== session.appliedModel ||
      previousAppliedForEffort !== session.appliedForEffort ||
      previousRawModel !== session.rawModel ||
      previousResolvedModel !== session.resolvedModel ||
      previousContextWindowTokens !== session.contextWindowTokens ||
      previousContextUsedTokens !== session.contextUsedTokens ||
      previousContextPercentage !== session.contextPercentage ||
      previousContextWindowSource !== session.contextWindowSource;
    // Issue #1653: compare by `since` (the prompt episode's identity), NOT by
    // reference — the payload is JSON-deserialized into a fresh object each
    // tick, so a reference compare would broadcast every 2s. This fires only on
    // null↔blocked transitions and on a genuinely new prompt (new `since`).
    const blockedChanged =
      (previousBlockedOnTuiPrompt?.since ?? null) !==
      (session.blockedOnTuiPrompt?.since ?? null);
    // Issue #1647: compare by `since` (the rate-limit episode's identity), NOT
    // by reference — the payload is JSON-deserialized fresh each tick. Fires
    // only on null↔rate-limited transitions and on a genuinely new 429.
    const rateLimitedChanged =
      (previousRateLimited?.since ?? null) !==
      (session.rateLimited?.since ?? null);
    const rateLimitedRose =
      rateLimitedChanged && (previousRateLimited?.since ?? null) === null;
    // Issue #4383: change-detect on a SIGNATURE (running:done:error:total + the
    // max endedAt), NOT by reference — the payload is a fresh object each tick, so
    // a reference compare would broadcast every 2s (the :628 lesson).
    const backgroundAgentsChanged =
      backgroundAgentsSignature(previousBackgroundAgents) !==
        backgroundAgentsSignature(session.backgroundAgents) ||
      // #7774: ended shells that left go out at once. A rise waits for the next
      // message, because a program of v1.10.1 counts every foreground command.
      endedShells(previousBackgroundAgents) >
        endedShells(session.backgroundAgents);
    const shouldBroadcast =
      (!wasActive && session.active) ||
      wasThinking !== session.thinking ||
      blockedChanged ||
      rateLimitedChanged ||
      backgroundAgentsChanged ||
      modeChanged ||
      billableChanged ||
      now - lastBroadcastAt > 10_000;

    if (shouldBroadcast) {
      this.lastBroadcastAtBySessionId.set(session.id, now);
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: {
          activeAt: session.activeAt,
          updatedAt: session.updatedAt,
          thinking: session.thinking,
          // Issue #1653: surface the blocked-on-TUI-prompt delta alongside the
          // cached write (web refetches the cached object via toSessionSummary).
          blockedOnTuiPrompt: session.blockedOnTuiPrompt,
          // Issue #1647: surface the rate-limited delta on the same SSE event.
          rateLimited: session.rateLimited,
          // Issue #4383: the record carries backgroundAgents as ABSENT when clear
          // (K11), and JSON.stringify drops an absent key — so emit an EXPLICIT
          // null here so #4387's `in`-guarded federation bridge clears on a T1
          // clear instead of leaving a stale hub count (NEW-4383-1). The full
          // snapshot (agents list) rides this delta; #4387 projects counts from it.
          backgroundAgents: session.backgroundAgents ?? null,
          // #6586: in `on` an explicit null when no billable interval is open;
          // in `shadow` and `off` today's value (the key set is unchanged).
          thinkingStartedAt:
            this.billableMode === "on"
              ? (session.thinkingStartedAt ?? null)
              : session.thinkingStartedAt,
          serverAccumulatedMs: session.serverAccumulatedMs ?? 0,
          permissionMode: session.permissionMode,
          modelMode: session.modelMode,
          effort: session.effort,
          appliedEffort: session.appliedEffort,
          appliedModel: session.appliedModel,
          appliedForEffort: session.appliedForEffort,
          rawModel: session.rawModel,
          resolvedModel: session.resolvedModel,
          contextWindowTokens: session.contextWindowTokens,
          contextUsedTokens: session.contextUsedTokens,
          contextPercentage: session.contextPercentage,
          contextWindowSource: session.contextWindowSource,
        },
      });
    }
    // Issue #8037: an event of its own, when it changes. A key more in the periodic
    // one would make every open page read its lists again at each heartbeat.
    if (refusedBefore !== session.signInRefused?.since) {
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: { signInRefused: session.signInRefused },
      });
    }
    if (noAnswerBefore !== session.noAnswer?.since) {
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: { noAnswer: session.noAnswer }, // Issue #8219
      });
    }
    return {
      rateLimitedRisingEdge: rateLimitedRose,
      // `session.active` was set true above, so the edge is exactly `!wasActive`.
      activatedRisingEdge: !wasActive,
      completedBackgroundAgents: completedBackgroundAgents(
        previousBackgroundAgents,
        session.backgroundAgents
      ),
    };
  }

  /**
   * Issue #7428 (D-4): the wrapper's numbers were just stored as they came. For
   * a Claude session, replace a window Claude Code only assumed: by the model
   * list's, else by none (then no percentage either). A respawned wrapper reports
   * no window before its first answer, so a held 200,000 is judged as well, and a
   * window nobody knew is asked about again.
   */
  private correctClaudeWindow(
    session: Session,
    tick: {
      contextWindowTokens?: number;
      contextWindowGuessed?: boolean;
      compactsAtSetting?: boolean;
    }
  ): void {
    const flavor = session.metadata?.flavor;
    if (flavor && flavor !== "claude") return;
    const reports = tick.contextWindowTokens !== undefined;
    const unknown = !reports && session.contextWindowSource === "unknown";
    const windowTokens = unknown
      ? ASSUMED_SMALL_WINDOW_TOKENS
      : session.contextWindowTokens;
    if (windowTokens === undefined) return;
    if (
      !reports &&
      (windowTokens !== ASSUMED_SMALL_WINDOW_TOKENS ||
        session.contextWindowSource === "catalog")
    ) {
      return; // already corrected, or never an assumption
    }

    const model = session.resolvedModel ?? session.rawModel;
    const report = {
      model,
      windowTokens,
      usedTokens: session.contextUsedTokens,
      guessed: reports
        ? tick.contextWindowGuessed
        : unknown || (wasRefusedOneMillion(session, model) ? false : undefined),
      compactsAtSetting: tick.compactsAtSetting,
      launcherKind: session.metadata?.launcherKind,
    };
    let shown = resolveReportedWindow(report, null);
    // Only an assumed window has no answer without the list, so only that reads it.
    if (shown.source === "unknown" && model && this.readModelCatalog) {
      shown = resolveReportedWindow(report, this.readModelCatalog(model));
    }
    session.contextWindowSource = shown.source;
    if (shown.windowTokens === session.contextWindowTokens) return;
    session.contextWindowTokens = shown.windowTokens;
    session.contextPercentage =
      shown.windowTokens && session.contextUsedTokens !== undefined
        ? Math.round((session.contextUsedTokens / shown.windowTokens) * 100)
        : undefined;
  }

  /** Issue #7428: see `SyncEngine.setModelCatalogReader`. */
  setModelCatalogReader(read: (model: string) => ClaudeModelsResponse): void {
    this.readModelCatalog = read;
  }

  /**
   * Issue #1661: re-mark a session ACTIVE without a heartbeat payload — used by
   * reconnectSession's re-attach fast path. When the daemon authoritatively
   * reports a tmux-launcher session's wrapper + pane are still alive, the server
   * resumes the SSE subscription WITHOUT killing/respawning Claude — the session
   * was only falsely flagged inactive (the 10s `expireInactive` trip-wire lapsed
   * under load or during a long silent turn). Flip `active` back to true, refresh
   * `activeAt`, clear the inactive/force-kill tracking so the 5-min watchdog does
   * not fire on a session we just confirmed alive, and emit `session-updated` so
   * SSE clients stop offering "Reconnect" and resume the live stream. Symmetric
   * with expireInactive's `{active:false}` emit.
   *
   * Returns true if the session existed and was reactivated; false if unknown.
   */
  reactivate(sessionId: string): boolean {
    const session =
      this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
    if (!session) return false;
    // #4682 (IR-1): record the first-connect floor BEFORE the session goes
    // active. After a restart this re-attach can accept a send before an old
    // wrapper's socket returns; a floor taken at that later connection would
    // sit above the send, and the old wrapper's floor-served backfill would
    // never deliver it. Only the first record per session counts; never throws.
    recordFirstCliConnect(this.store, sessionId);
    const now = Date.now();
    session.active = true;
    session.activeAt = Math.max(session.activeAt, now);
    // Issue #1653 (ruling D2, #1661): blockedOnTuiPrompt is DELIBERATELY NOT
    // cleared on re-attach (may still be blocking; CLI keepAlive re-sets if stale;
    // the emit below is field-whitelisted, so no possibly-stale re-broadcast).
    // Clear inactive + force-kill escalation so expireInactive's 5-min watchdog
    // does not re-fire on this confirmed-alive session.
    this.firstInactiveAt.delete(sessionId);
    // Issue #4569: it is the same program, still at its usage limit. This event
    // opens the queue, and the heartbeat that names the limit comes later.
    const limit =
      this.limitAtSilence.get(sessionId) ?? this.limitNote(session)?.limit;
    if (limit) session.rateLimited = limit;
    this.publisher.emit({
      type: "session-updated",
      sessionId,
      data: {
        active: true,
        activeAt: session.activeAt,
        ...(limit && { rateLimited: limit }),
      },
    });
    return true;
  }

  /**
   * #6559 (R12, Task 10 item 9): a context reset gave the session a fresh
   * conversation, so its last context figures are stale. Zero the used tokens and
   * percentage (the window is unchanged), persist them the way the alive
   * handler does (`storeValue`), and broadcast. The alive handler keeps a figure
   * whenever a tick omits the field, so without this the old value would stand
   * until the fresh conversation's first report. Returns false for an unknown
   * session.
   */
  zeroContextUsage(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    // #7428: a window nobody knows has no percentage, not even 0.
    const percentage =
      session.contextWindowSource === "unknown" ? undefined : 0;
    session.contextUsedTokens = 0;
    session.contextPercentage = percentage;
    this.storeValue(session, { figures: contextFigures(session) });
    this.publisher.emit({
      type: "session-updated",
      sessionId,
      data: { contextUsedTokens: 0, contextPercentage: percentage },
    });
    return true;
  }

  /**
   * Issue #8019: set or clear the ephemeral `messagesNotSaved` field; the waiting
   * room (`heldMessages.ts`) is its only writer and calls every five seconds.
   * Returns false, with no emit, for an unknown session or when nothing changes.
   * It is not in the session list, so no list asks for it.
   */
  setMessagesNotSaved(
    sessionId: string,
    value: { since: number; diskFull: boolean } | null
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const current = session.messagesNotSaved ?? null;
    if (
      current?.since === value?.since &&
      current?.diskFull === value?.diskFull
    ) {
      return false;
    }
    session.messagesNotSaved = value;
    this.publisher.emit({
      type: "session-updated",
      sessionId,
      data: { messagesNotSaved: value },
    });
    return true;
  }

  /**
   * Issue #7083: set or clear the ephemeral `workingFolderMissing` field (the
   * working-folder sweep and the prompt check are its writers). A set with the
   * SAME path keeps the first `since`; a changed path replaces both. Returns
   * false, with no emit, for an unknown session or when nothing changes. `since`
   * is process-local ("observed since"): the field is never persisted. Not part
   * of the keepalive emit, and not cleared at session end: folder state does not
   * depend on activity.
   */
  setWorkingFolderMissing(
    sessionId: string,
    value: { path: string; since: number } | null,
    opts: { silent?: boolean } = {}
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const current = session.workingFolderMissing ?? null;
    let next = value;
    if (value && current && current.path === value.path) {
      next = current;
    }
    if (next === current) return false;
    session.workingFolderMissing = next;
    if (!opts.silent) {
      this.publisher.emit({
        type: "session-updated",
        sessionId,
        data: { workingFolderMissing: next },
      });
    }
    return true;
  }

  /**
   * Issue #7735 (R5): set or clear the ephemeral `signInRestartWait` field: the
   * session's restart for a new sign-in waits, and why. `SyncEngine` writes it for
   * every answer; `CutTurnLine.mark` takes it back when the end goes out. The SAME
   * reason keeps the first `since` and emits nothing, because
   * the daemon asks every 30 s and every event here makes every open page read
   * its lists again. A session that is not active takes no word: nobody asks for
   * its restart, and an answer can come after its end. Returns false, with no
   * emit, when nothing changes. Never persisted, not part of the keepalive emit.
   */
  setSignInRestartWait(
    sessionId: string,
    value: { reason: string; since: number } | null
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const current = session.signInRestartWait ?? null;
    let next = session.active ? value : null;
    if (next && next.reason === current?.reason) next = current;
    if (next === current) return false;
    session.signInRestartWait = next;
    this.publisher.emit({
      type: "session-updated",
      sessionId,
      data: { signInRestartWait: next },
    });
    return true;
  }

  /**
   * Issue #4569: see `limitWaitsForPress`. An event of its own, at a change. Not
   * `said` (#8165): nobody can say whether he has stopped it, nor does a note.
   */
  setLimitWaitsForPress(sessionId: string, value: boolean, said = true): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const changes = !!session.limitWaitsForPress !== value;
    if (said) this.onlyDoubt.delete(sessionId);
    else if (changes) this.onlyDoubt.add(sessionId);
    session.limitWaitsForPress = value;
    // The note tells it to a hub that begins anew. Not one that this heartbeat ends.
    const kept = this.limitNote(session);
    const { active, rateLimited } = session;
    const itself = active && this.isItsOwn(session, kept);
    const same = !active || rateLimited?.since === kept?.limit.since;
    if (kept && !itself && same && said) {
      const endedAt = active ? 0 : Date.now();
      this.keepLimit(sessionId, { ...kept, endedAt, stopped: value });
    } else if (kept && !value) this.keepLimit(sessionId);
    else if (value && said) this.noteLimit(session);
    if (!changes) return;
    const data = { limitWaitsForPress: value };
    this.publisher.emit({ type: "session-updated", sessionId, data });
  }

  /** #8165: whether a person has stopped it. Unset: nobody can say. */
  private heStopped({ id, limitWaitsForPress }: Session): boolean | undefined {
    const doubt = limitWaitsForPress && this.onlyDoubt.has(id);
    return doubt ? undefined : !!limitWaitsForPress;
  }

  /** #8165: whether the note is of the program that lives now, by both its signs. */
  private isItsOwn(session: Session, kept: KeptLimit | null): boolean {
    if (kept?.hostPid !== (session.metadata?.hostPid ?? 0)) return false;
    return (kept.attachedAt ?? 0) === this.attachedAt(session);
  }

  /** The limit in a new note: as he stops it (#8165), or over its program's end. */
  private noteLimit(session: Session, endedAt = 0): void {
    const limit = session.rateLimited ?? this.limitAtSilence.get(session.id);
    if (!limit) return;
    const { accountUuid, apiKeyId, hostPid = 0 } = session.metadata ?? {};
    const stopped = this.heStopped(session);
    const note = { limit, accountUuid, apiKeyId, endedAt, stopped };
    const its = endedAt
      ? {}
      : { hostPid, attachedAt: this.attachedAt(session) };
    this.keepLimit(session.id, { ...note, ...its });
  }

  /** Issue #4569: the note as it stands. Whoever reads it asks here: it can be owed. */
  limitNote(session: Session): KeptLimit | null {
    return keptLimit(session, this.owed.get(session.id)?.note);
  }

  /**
   * Issue #4569: writes the note, or takes it away. Every write builds the session's
   * record anew, so it comes behind the heartbeat or the end that asks for it.
   */
  private keepLimit(sessionId: string, kept?: KeptLimit): void {
    queueMicrotask(() => {
      const session = this.sessions.get(sessionId);
      const refused = session && this.storeNow(session, { note: { kept } });
      if (!refused) return;
      const what = "the note of a usage limit over a restart";
      this.sayOwed(session, refused.error, what, { category: "sync" });
    });
  }

  /** #3726: a session's accumulated time, to which `pieceMs` was just added. */
  private storeServerTime(session: Session, pieceMs: number): void {
    const refused = this.storeNow(session, { time: true });
    if (!refused) return;
    this.sayOwed(
      session,
      refused.error,
      `${pieceMs} ms of thinking time of session ${session.id}`,
      {
        category: "server-time",
        context: { pieceMs, totalMs: session.serverAccumulatedMs ?? 0 },
      }
    );
  }

  /**
   * #7998: a new model or new context figures. A refused one is named only when
   * none was owed yet: a session at work changes them every few seconds.
   */
  private storeValue(
    session: Session,
    fresh: Pick<OwedValues, "model"> | Pick<OwedValues, "figures">
  ): void {
    const before = this.owed.get(session.id);
    const refused = this.storeNow(session, fresh);
    const [[key, value]] = Object.entries(fresh);
    if (!refused || before?.[key as keyof OwedValues]) return;
    const [[what, words]] = owedInWords(session, fresh);
    this.sayOwed(
      session,
      refused.error,
      `${what} of session ${session.id} (${words})`,
      { category: "session-values", context: value }
    );
  }

  /**
   * #3726, #7998: writes what is new of a session, with what it owed before.
   * Never throws and never waits, so these writes keep no sign of life, no
   * session's end, no stop of a turn and no sweep from going on while the
   * database is held. What is refused stays owed (`storeOwed`); a newer value
   * takes the place of an owed one. An owed note is left to `storeOwed`: its write
   * builds the record anew, and whoever stores here in the middle of a sign of life
   * or of an end goes on with the one it holds.
   */
  private storeNow(
    session: Session,
    fresh: OwedValues
  ): { error: unknown } | null {
    const { note, ...before } = this.owed.get(session.id) ?? {};
    const owed: OwedValues & { held: boolean } = {
      ...before,
      ...fresh,
      held: false,
    };
    let refused: { error: unknown } | null = null;
    try {
      this.writeOwed(session, owed);
    } catch (error) {
      owed.held = isSqliteBusy(error);
      refused = { error };
    }
    if (note && !fresh.note) owed.note = note;
    if (refused || owed.note) this.owed.set(session.id, owed);
    return refused;
  }

  /** One value after the other; throws at the first that the store refuses. */
  private writeOwed(session: Session, owed: OwedValues): void {
    const { id, namespace } = session;
    if (owed.time) {
      // The whole total, not a sum of pieces: written again, it counts nothing twice.
      const total = session.serverAccumulatedMs ?? 0;
      this.store.sessions.updateSessionServerTime(id, total, namespace);
      delete owed.time;
    }
    if (owed.model) {
      const { resolvedModel } = owed.model;
      this.store.sessions.updateSessionResolvedModel(
        id,
        resolvedModel,
        namespace
      );
      delete owed.model;
    }
    if (owed.figures) {
      this.store.sessions.updateSessionContextUsage(
        id,
        owed.figures.contextWindowTokens,
        owed.figures.contextUsedTokens,
        owed.figures.contextPercentage,
        namespace
      );
      delete owed.figures;
    }
    if (owed.note) {
      const note = { [KEPT_LIMIT_KEY]: owed.note.kept };
      const { turns } = this.store;
      const stored = turns.withBusyTimeout(0, () =>
        this.patchMetadata(id, old => ({ ...old, ...note }))
      );
      // The store says no more than that; a held database is what it is most often.
      const code = stored || turns.tryWriteLock(0) ? undefined : "SQLITE_BUSY";
      if (!stored) throw Object.assign(new Error("not written"), { code });
      delete owed.note;
    }
    this.owed.delete(id);
  }

  /** One line in the log for what the store refused. */
  private sayOwed(
    session: Session,
    error: unknown,
    what: string,
    options: Pick<ErrorLogOptions, "category" | "context">
  ): void {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `${what} could not be stored now, a later tick stores it: ${reason}`;
    if (!this.errorLogger) {
      console.warn(`[SessionCache] ${message}`);
      return;
    }
    this.errorLogger.warn(message, {
      ...options,
      sessionId: session.id,
      // A row is a store write: it would wait for the same lock.
      persist: !isSqliteBusy(error),
    });
  }

  /**
   * #3726, #7998: what is owed, at each inactivity tick and at the hub's stop.
   * `atStop`: no later tick comes, so what still cannot be stored is named,
   * past the logger's rate limit.
   */
  storeOwed(atStop = false): void {
    for (const [sid, owed] of this.owed) {
      const session = this.sessions.get(sid);
      if (!session) {
        this.owed.delete(sid); // the session is removed
        continue;
      }
      try {
        this.writeOwed(session, owed);
      } catch (error) {
        // The next tick asks again.
        owed.held = isSqliteBusy(error);
        if (!atStop) continue;
        for (const [what, words] of owedInWords(session, owed)) {
          console.error(
            `[SessionCache] the hub stops with ${what} of session ${sid} not stored: ${words}`
          );
        }
      }
    }
  }

  /**
   * #7998: a held database keeps a value of this session out of the store, so
   * whatever else would be written behind it waits too.
   */
  isHeldBack(sessionId: string): boolean {
    return this.owed.get(sessionId)?.held ?? false;
  }

  handleSessionEnd(payload: {
    sid: string;
    time: number;
    archived?: boolean;
  }): void {
    const t = clampAliveTime(payload.time) ?? Date.now();

    const session =
      this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid);
    if (!session) return;

    const renewed = restartIsEnding(session, Date.now());
    if (!session.active && !session.thinking) {
      // #8165: it hung while the restart ended it, and counts as gone by now.
      if (renewed) this.noteLimit(session, Date.now());
      return;
    }

    // #6586: read before the block (see the keepAlive edge).
    const billableNowMs = Date.now();
    const legacyStart = session.thinkingStartedAt;
    const legacyBefore = session.serverAccumulatedMs ?? 0;
    // `archived` is a server-side fact the CLI listener strips: a hub-originated end.
    const hubOriginated = payload.archived === true;
    if (this.billableMode !== "on") {
      // Finalize server-side time if session was thinking when it ended
      if (session.thinking && session.thinkingStartedAt) {
        const elapsed = Date.now() - session.thinkingStartedAt;
        session.serverAccumulatedMs =
          (session.serverAccumulatedMs ?? 0) + elapsed;
        session.thinkingStartedAt = undefined;
        this.storeServerTime(session, elapsed);
      }
    }
    if (this.billableMode === "shadow") {
      this.callBillableTracker(
        "closeOnSessionEnd",
        payload.sid,
        null,
        tracker =>
          tracker.closeOnSessionEnd(payload.sid, billableNowMs, {
            hubOriginated,
          })
      );
      this.recordLegacyStretch(
        session,
        legacyStart,
        legacyBefore,
        "session_end",
        this.billableSweepGap(billableNowMs)
      );
    } else if (this.billableMode === "on") {
      const closed = this.callBillableTracker(
        "closeOnSessionEnd",
        payload.sid,
        null,
        tracker =>
          tracker.closeOnSessionEnd(payload.sid, billableNowMs, {
            hubOriginated,
          })
      );
      if (closed) {
        session.serverAccumulatedMs =
          (session.serverAccumulatedMs ?? 0) + closed.durationMs;
      }
      session.thinkingStartedAt = undefined;
    }

    session.active = false;
    session.thinking = false;
    // Issue #1653 (dead-session clear): null the banner on session end so a
    // disconnected session never shows a stale "waiting on terminal prompt".
    session.blockedOnTuiPrompt = null;
    // Issue #4569: a restart that the hub makes itself is no end of the limit, nor is
    // any end where he has stopped the session (#8165), and his Stop stands on with it.
    if (session.rateLimited && (renewed || this.heStopped(session))) {
      this.noteLimit(session, Date.now());
    } else {
      session.limitWaitsForPress = null;
      if (this.limitNote(session)) this.keepLimit(session.id);
    }
    // Issue #1647 (dead-session clear): a disconnected session must not show a
    // stale rate-limited chip.
    session.rateLimited = null;
    // Issue #7735 (dead-session clear): nobody asks for its restart any more.
    session.signInRestartWait = null;
    // Issue #8037: the next program tries anew. `expireInactive` leaves it: a gap
    // in the heartbeats is no end, and must not open the queue's hold.
    session.signInRefused = null;
    session.noAnswer = null; // Issue #8219: the same.
    // Issue #4383 (dead-session clear): a disconnected session must not show a
    // stale agents badge. ABSENT on the record (K11); explicit null on the emit.
    session.backgroundAgents = undefined;
    // Issue #6166 (dead-session clear): the applied effort described the process
    // that just ended; the next process reports its own. The web refetches the
    // record on this event, so clearing the record is enough.
    session.appliedEffort = undefined;
    session.appliedModel = undefined;
    session.appliedForEffort = undefined;
    // Issue #6169 (dead-session clear): no process, no cache to keep warm.
    session.promptCache = undefined;
    session.thinkingAt = t;

    // Record archive guard so heartbeats arriving after disconnect
    // don't re-activate the session (issue #678).
    if (payload.archived) {
      this.recentlyArchivedAt.set(payload.sid, Date.now());
    }

    this.publisher.emit({
      type: "session-updated",
      sessionId: session.id,
      data: {
        active: false,
        thinking: false,
        blockedOnTuiPrompt: null,
        rateLimited: null,
        signInRestartWait: null,
        signInRefused: null,
        noAnswer: null,
        // Issue #4383: explicit null so #4387's bridge clears the hub count.
        backgroundAgents: null,
        // #6586: in `on` the end carries the live start and the timer.
        ...this.billableEndFields(session),
      },
    });
  }

  expireInactive(now: number = Date.now()): void {
    // Timeout before marking a session inactive when no heartbeat is received.
    // SDK sessions use 10s for fast detection when tmux windows are manually
    // closed (reduced from 30s historically). tmux/pty launcher sessions get a
    // wider grace window per Issue #1680 — see TMUX_PTY_INACTIVE_TOLERANCE_MS.
    const SDK_SESSION_TIMEOUT_MS = 10_000;

    // #6264: was the server itself blocked since the previous tick?
    const stallGapMs =
      this.lastExpireTickAt === null ? 0 : now - this.lastExpireTickAt;
    const afterStall = stallGapMs > SessionCache.STALL_RESET_MS;
    this.lastExpireTickAt = now;
    this.storeOwed();
    let stallResets = 0;

    for (const session of this.sessions.values()) {
      if (session.active) {
        // Session is alive — clear any inactive tracking
        this.firstInactiveAt.delete(session.id);

        // Issue #1680: per-launcher inactive tolerance. A tmux/pty session's
        // wrapper can be descheduled under CPU load, delaying its dedicated 2s
        // keepAlive emit past 10s and falsely flipping a live session inactive.
        // Give those launchers a wider grace window; sdk/unset launcherKind is
        // byte-identical to the prior 10s behavior (Fallback Preservation).
        const launcherKind = session.metadata?.launcherKind;
        const sessionTimeoutMs =
          launcherKind === "tmux" || launcherKind === "pty"
            ? SessionCache.TMUX_PTY_INACTIVE_TOLERANCE_MS
            : SDK_SESSION_TIMEOUT_MS;

        if (now - session.activeAt <= sessionTimeoutMs) continue;
        // #6586 stall guard (`on` only): after the hub itself was blocked, the
        // overdue sweep runs before the queued keepAlives; flipping a live session
        // here would un-bill the stall. The next tick decides.
        if (this.billableMode === "on" && stallGapMs > sessionTimeoutMs) {
          continue;
        }
        // #6586: read before the block (see the keepAlive edge).
        const legacyStart = session.thinkingStartedAt;
        const legacyBefore = session.serverAccumulatedMs ?? 0;
        if (this.billableMode !== "on") {
          // Finalize server-side time before marking inactive
          if (session.thinking && session.thinkingStartedAt) {
            const elapsed = now - session.thinkingStartedAt;
            session.serverAccumulatedMs =
              (session.serverAccumulatedMs ?? 0) + elapsed;
            session.thinkingStartedAt = undefined;
            this.storeServerTime(session, elapsed);
          }
        }
        if (this.billableMode === "shadow") {
          this.callBillableTracker("closeOnExpiry", session.id, null, tracker =>
            tracker.closeOnExpiry(session.id)
          );
          this.recordLegacyStretch(
            session,
            legacyStart,
            legacyBefore,
            "expired",
            stallGapMs
          );
        } else if (this.billableMode === "on") {
          const closed = this.callBillableTracker(
            "closeOnExpiry",
            session.id,
            null,
            tracker => tracker.closeOnExpiry(session.id)
          );
          if (closed) {
            session.serverAccumulatedMs =
              (session.serverAccumulatedMs ?? 0) + closed.durationMs;
          }
          session.thinkingStartedAt = undefined;
        }
        session.active = false;
        session.thinking = false;
        // Issue #1653 (dead-session clear): an expired session must not show a
        // stale banner. If it was only falsely flagged inactive, reactivate()
        // preserves nothing here — the CLI's next keepAlive re-sets the banner.
        session.blockedOnTuiPrompt = null;
        // Issue #1647 (dead-session clear): same for the rate-limited chip. #4569:
        // it is kept aside, because a look can find the program alive.
        if (session.rateLimited)
          this.limitAtSilence.set(session.id, session.rateLimited);
        session.rateLimited = null;
        // Issue #7735 (dead-session clear): same for the restart that waits; the
        // daemon asks again once the session gives signs of life.
        session.signInRestartWait = null;
        // Issue #4383 (dead-session clear): same for the agents badge.
        session.backgroundAgents = undefined;
        // Issue #6166 (dead-session clear): a CLI that died without a
        // session-end leaves no process to describe; a live CLI that was only
        // falsely expired re-sends its measurement on the next tick.
        session.appliedEffort = undefined;
        session.appliedModel = undefined;
        session.appliedForEffort = undefined;
        // Issue #6169 (dead-session clear): same for the keep-alive cache state.
        session.promptCache = undefined;
        this.publisher.emit({
          type: "session-updated",
          sessionId: session.id,
          data: {
            active: false,
            thinking: false,
            blockedOnTuiPrompt: null,
            rateLimited: null,
            signInRestartWait: null,
            backgroundAgents: null,
            // #6586: in `on` the expiry carries the live start and the timer.
            ...this.billableEndFields(session),
          },
        });
      }

      // Track when the session first became inactive (Issue #849).
      // Orphaned sessions (#1364) are skipped — they can never recover and
      // would trigger the watchdog every 5 minutes forever.
      if (
        !session.active &&
        !this.firstInactiveAt.has(session.id) &&
        !this.orphanedSessions.has(session.id)
      ) {
        this.firstInactiveAt.set(session.id, now);
      } else if (afterStall && this.firstInactiveAt.has(session.id)) {
        // #6264: the clock ran while no heartbeat could be processed — take
        // the stall out of it.
        const since = this.firstInactiveAt.get(session.id) as number;
        this.firstInactiveAt.set(
          session.id,
          Math.min(now, since + stallGapMs - SessionCache.EXPECTED_TICK_MS)
        );
        stallResets += 1;
      }

      // Escalation: if inactive for >5 minutes, trigger force kill
      // to clean up orphaned MCP server processes. (Issue #849)
      // Orphaned sessions (#1364) are skipped — killSession would fail and
      // the next watchdog tick would just re-fire forever.
      const inactiveSince = this.firstInactiveAt.get(session.id);
      if (
        inactiveSince &&
        now - inactiveSince > SessionCache.FORCE_KILL_THRESHOLD_MS &&
        this.onForceKill &&
        !this.orphanedSessions.has(session.id)
      ) {
        this.firstInactiveAt.delete(session.id);
        this.onForceKill(session.id);
      }
    }

    if (afterStall) this.onStallReset?.(stallGapMs, stallResets);

    // Clean up expired archive guards
    for (const [sid, archivedAt] of this.recentlyArchivedAt) {
      if (now - archivedAt >= SessionCache.ARCHIVE_GUARD_MS) {
        this.recentlyArchivedAt.delete(sid);
      }
    }

    // Clean up firstInactiveAt entries for sessions that no longer exist
    for (const sid of this.firstInactiveAt.keys()) {
      if (!this.sessions.has(sid)) {
        this.firstInactiveAt.delete(sid);
      }
    }

    // Clean up orphanedSessions entries for sessions that no longer exist (#1364)
    for (const sid of this.orphanedSessions.keys()) {
      if (!this.sessions.has(sid)) {
        this.orphanedSessions.delete(sid);
      }
    }
  }

  /** #6113: whether the model on the record is the one from before a menu switch. */
  isModelSwitchUnsettled(sessionId: string): boolean {
    return this.menuSwitches.has(sessionId);
  }

  private awaitModelSwitch(sessionId: string, ran: string | undefined): void {
    this.menuSwitches.set(sessionId, { ran, begun: false, reported: false });
  }

  applySessionConfig(
    sessionId: string,
    config: {
      permissionMode?: PermissionMode;
      modelMode?: ModelMode;
      /** Issue #6070: `null` clears it (a model switch re-fitted to no effort). */
      effort?: EffortLevel | null;
      rawModel?: string;
    }
  ): void {
    const session =
      this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
    if (!session) {
      return;
    }

    if (config.permissionMode !== undefined) {
      session.permissionMode = config.permissionMode;
    }
    if (config.modelMode !== undefined) {
      if (
        config.rawModel === undefined &&
        (config.modelMode !== session.modelMode ||
          session.rawModel !== undefined)
      ) {
        this.awaitModelSwitch(sessionId, session.resolvedModel);
      }
      session.modelMode = config.modelMode;
      // #3769 R3: a family pick supersedes a specific rawModel pin. The CLI drops
      // the cleared value from JSON, so clear the stale concrete pin here NOW
      // (else it flashes until the next ~2s keepalive `rawModel: null`).
      if (config.rawModel === undefined) session.rawModel = undefined;
    }
    // Issue #2456: mirror the effort + raw-model pins onto the live record.
    if (config.effort !== undefined) {
      session.effort = config.effort ?? undefined;
    }
    if (config.rawModel !== undefined) {
      session.rawModel = config.rawModel;
    }

    this.publisher.emit({ type: "session-updated", sessionId, data: session });
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const currentMetadata = session.metadata ?? { path: "", host: "" };
    const newMetadata = { ...currentMetadata, name };

    const result = this.store.sessions.updateSessionMetadata(
      sessionId,
      newMetadata,
      session.metadataVersion,
      session.namespace,
      { touchUpdatedAt: false }
    );

    if (result.result === "error") {
      throw new Error("Failed to update session metadata");
    }

    if (result.result === "version-mismatch") {
      throw new Error("Session was modified concurrently. Please try again.");
    }

    this.refreshSession(sessionId);
  }

  /**
   * Persist a mid-session account switch (issue #1517). Writes `accountUuid` +
   * `claudeAccount` + `authBinding` (#3351 — the binding is refreshed here so
   * both the live switch and #3633's staged path stay fresh) into the session
   * metadata blob, preserving every other field (`claudeSessionId`, `name`,
   * `resolvedModel`, todos, ...).
   *
   * Version-checked with a bounded re-read-on-mismatch retry that mirrors the
   * CLI's `applyVersionedAck` + `backoff` discipline
   * (`cli/src/api/versionedUpdate.ts`): if the respawned CLI concurrently stamps
   * `claudeSessionId` (its base metadata is the server's pre-switch row), the
   * loser re-reads the winner's fresh metadata and re-merges, so both writes
   * converge to `{new account, claudeSessionId}` with NO clobber (R4). This is
   * why the write MUST be version-checked + retried, not a blanket overwrite —
   * an unconditional write would be silently clobbered by the CLI's stamp.
   *
   * Returns `true` on success, `false` if the session is gone or the write
   * could not land within the retry budget. `engine.switchAccount` logs a
   * warning on `false` but does NOT roll back the process switch — the next CLI
   * metadata write self-heals via the same optimistic-concurrency machinery.
   *
   * Emits a `session-updated` event on success so SSE clients reflect the new
   * account within the refresh window (R3) without waiting for the next poll.
   */
  async updateSessionAccount(
    sessionId: string,
    accountUuid: string,
    claudeAccount: ClaudeAccountInfo
  ): Promise<boolean> {
    // Issue #3351 (epic #3345 Sub-Issue F): refresh `authBinding` alongside
    // `claudeAccount` (R6 freshness). An account switch is inherently an
    // Anthropic subscription-account rebind (both callers — the live switch and
    // #3633's stageAccount — pass a validated Anthropic `StoredAccount`), so the
    // binding is derived here from the new account rather than trusting the
    // respawned CLI to re-stamp it (the reconnect-by-tag path DISCARDS the child's
    // fresh metadata — see this method's doc; the same hazard `claudeAccount`
    // itself is written here to avoid). Folding it INTO this ONE site (per the
    // #3633 cross-reference on #3351) keeps BOTH the live switch and the staged
    // path fresh from a single write — a future third caller can't miss it.
    // displayIdentity is the NEW account email (authoritative at switch time, not
    // the child-filled empty the spawn path uses).
    const authBinding: AuthBinding = {
      kind: "subscription-account",
      displayIdentity: claudeAccount.email ?? "",
      providerId: "anthropic",
    };
    // Targeted merge: only the account fields + authBinding change; everything
    // else (re-read each attempt) is preserved verbatim. The version-checked
    // re-read-on-mismatch retry loop lives in updateSessionMetadataFields.
    // Issue #4568: binding an ACCOUNT replaces an API-key binding — drop
    // `apiKeyId` / `apiKeyMasked` in the same write. The reconnect-by-tag path
    // keeps this blob (it discards the child's fresh metadata), so a key that
    // survived here would ride the next respawn beside the new account and the
    // spawn choke point would refuse the two-credential payload.
    // Issue #5819: the cross-node placement marker goes with the key binding.
    // #6113: the record names the model of the old account until the next answer.
    const session = this.sessions.get(sessionId);
    if (session) this.awaitModelSwitch(sessionId, session.resolvedModel);
    return this.updateSessionMetadataFields(sessionId, current => {
      const {
        apiKeyId: _droppedApiKeyId,
        apiKeyMasked: _droppedApiKeyMasked,
        apiKeyPlacedBy: _droppedApiKeyPlacedBy,
        ...rest
      } = current;
      return {
        ...rest,
        accountUuid,
        claudeAccount,
        authBinding,
      };
    });
  }

  /**
   * Issue #4823: bind the session to a node-vault Anthropic API key — the
   * account→key counterpart of {@link updateSessionAccount}. Writes the vault id,
   * the mask recorded for the launch-time `api_key_changed` check, and an
   * `api-key` auth binding, and DROPS `accountUuid` + `claudeAccount` in the same
   * write: every respawn path threads both `accountUuid` and `apiKeyId` from this
   * record, and `spawnSession` refuses a payload carrying both
   * (`api_key_with_account`), so a record holding both would make every later
   * respawn fail. A lingering `claudeAccount` would also let an account surface
   * name a subscription the session no longer bills.
   *
   * Never key material: `displayIdentity` is the vault label (else the masked
   * key), the same value the daemon's `computeAuthBinding` stamps at spawn.
   *
   * Issue #5819: also drops `apiKeyPlacedBy` — a key chosen on this node is a
   * local binding, so a later unshare no longer blocks its relaunch — and writes
   * the binding's own marker when another node placed the key here (#6740).
   */
  async updateSessionApiKeyBinding(
    sessionId: string,
    binding: {
      apiKeyId: string;
      apiKeyMasked: string;
      displayIdentity: string;
      apiKeyPlacedBy?: string;
    }
  ): Promise<boolean> {
    const authBinding: AuthBinding = {
      kind: "api-key",
      displayIdentity: binding.displayIdentity,
      providerId: "anthropic",
    };
    return this.updateSessionMetadataFields(sessionId, current => {
      const {
        accountUuid: _droppedAccountUuid,
        claudeAccount: _droppedClaudeAccount,
        apiKeyPlacedBy: _droppedApiKeyPlacedBy,
        ...rest
      } = current;
      return {
        ...rest,
        apiKeyId: binding.apiKeyId,
        apiKeyMasked: binding.apiKeyMasked,
        ...(binding.apiKeyPlacedBy !== undefined
          ? { apiKeyPlacedBy: binding.apiKeyPlacedBy }
          : {}),
        authBinding,
      };
    });
  }

  /**
   * Issue #4823 (R5): restore a session's credential binding to an exact earlier
   * snapshot — the rollback of a failed payment-method switch. Drops every
   * binding field (#5819: the placement marker too), then re-sets exactly the ones the snapshot carried, so ONE
   * writer restores an account-bound, key-bound or unbound (host-credential)
   * original without per-kind branches and can never leave two kinds mixed.
   */
  async restoreSessionBinding(
    sessionId: string,
    original: SessionBindingSnapshot
  ): Promise<boolean> {
    return this.updateSessionMetadataFields(sessionId, current => {
      const {
        accountUuid: _a,
        claudeAccount: _c,
        authBinding: _b,
        apiKeyId: _k,
        apiKeyMasked: _m,
        apiKeyPlacedBy: _p,
        ...rest
      } = current;
      return {
        ...rest,
        ...(original.accountUuid !== undefined
          ? { accountUuid: original.accountUuid }
          : {}),
        ...(original.claudeAccount !== undefined
          ? { claudeAccount: original.claudeAccount }
          : {}),
        ...(original.authBinding !== undefined
          ? { authBinding: original.authBinding }
          : {}),
        ...(original.apiKeyId !== undefined
          ? { apiKeyId: original.apiKeyId }
          : {}),
        ...(original.apiKeyMasked !== undefined
          ? { apiKeyMasked: original.apiKeyMasked }
          : {}),
        ...(original.apiKeyPlacedBy !== undefined
          ? { apiKeyPlacedBy: original.apiKeyPlacedBy }
          : {}),
      };
    });
  }

  /**
   * Round 11 (epic #3285, 2026-09-07): apply a targeted patch to the session's
   * metadata blob — version-checked with the same bounded re-read-on-mismatch
   * retry as `updateSessionAccount`, so a concurrent writer never loses the
   * patch and the patch never clobbers a concurrent write. Used to STAGE a
   * disconnected session's configuration (modelMode / rawModel / effort /
   * permissionMode / stagedMcpDesired pins) and to consume the MCP stage on
   * reactivation. Returns false if the session is gone or the write could not
   * land within the retry budget. Emits `session-updated` on success.
   */
  async updateSessionMetadataFields(
    sessionId: string,
    patch: (current: Metadata) => Metadata
  ): Promise<boolean> {
    return this.patchMetadata(sessionId, patch);
  }

  private patchMetadata(
    sessionId: string,
    patch: (current: Metadata) => Metadata
  ): boolean {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const session =
        this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
      if (!session) {
        return false;
      }
      const currentMetadata = session.metadata ?? { path: "", host: "" };
      const newMetadata = patch(currentMetadata);
      const result = this.store.sessions.updateSessionMetadata(
        sessionId,
        newMetadata,
        session.metadataVersion,
        session.namespace,
        { touchUpdatedAt: false }
      );
      if (result.result === "success") {
        const refreshed = this.refreshSession(sessionId);
        if (refreshed) {
          this.publisher.emit({
            type: "session-updated",
            sessionId,
            data: refreshed,
          });
        }
        return true;
      }
      if (result.result === "error") {
        return false;
      }
      // version-mismatch: re-sync the in-memory version, then re-apply the
      // patch over the winner's fresh metadata.
      this.refreshSession(sessionId);
    }
    return false;
  }

  async updateSessionSource(
    sessionId: string,
    source: "scheduler" | "heartbeat",
    scheduleKind?: "at" | "cron" | "every",
    scheduleId?: string
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const currentMetadata = session.metadata ?? { path: "", host: "" };
    const newMetadata = {
      ...currentMetadata,
      source,
      ...(scheduleKind ? { scheduleKind } : {}),
      ...(scheduleId ? { scheduleId } : {}),
    };

    const result = this.store.sessions.updateSessionMetadata(
      sessionId,
      newMetadata,
      session.metadataVersion,
      session.namespace,
      { touchUpdatedAt: false }
    );

    if (result.result === "error") {
      throw new Error("Failed to update session source");
    }

    if (result.result === "version-mismatch") {
      throw new Error("Session was modified concurrently. Please try again.");
    }

    this.refreshSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    // #1443: orphaned sessions (CWD gone) are deletable even while the cache
    // still reports active:true. A live orphan CLI may re-flip active after
    // the 10s archive guard, but the session is unrecoverable and must be
    // cleanable — deleteSession kills the tmux window, so delete is terminal.
    if (session.active && !this.isOrphaned(sessionId)) {
      throw new Error("Cannot delete active session");
    }

    // Issue #1325: cascade-delete any queued messages for this session
    // before removing the session row. Same transaction is unnecessary —
    // session deletion already cascades client-side via session-removed,
    // and the queue delete is a pure DELETE that can't leave the row in
    // an inconsistent state. R9 guarantees no orphan queue rows after
    // session deletion.
    this.store.queuedMessages.deleteForSession(sessionId);

    // #2480: dissolve this parent's children BEFORE removing the parent row, so
    // they survive as independent top-level sessions instead of being
    // cascade-destroyed. The dissolve UPDATE runs synchronously immediately
    // before the parent DELETE — no interleave window (Bun is single-threaded
    // and these store calls are synchronous), so no transaction is needed. The
    // WHERE parent_session_id predicate still matches because the parent row
    // still exists here.
    const dissolvedChildIds = this.store.sessions.dissolveChildSessions(
      sessionId,
      session.namespace
    );

    const deleted = this.store.sessions.deleteSession(
      sessionId,
      session.namespace
    );
    if (!deleted) {
      throw new Error("Failed to delete session");
    }

    // #6586: below every refusal, so a refused delete closes no interval.
    this.billableRemoved(sessionId);
    this.sessions.delete(sessionId);
    this.limitAtSilence.delete(sessionId);
    this.lastBroadcastAtBySessionId.delete(sessionId);

    // #6656: a delete removes no upload. `UserFileUploads` belongs to everybody
    // who works in that folder, and the hub cannot know whose the files are.

    // Emit queue-changed before session-removed so any client still
    // showing the session sees the queue clear out first (cosmetic, but
    // matches the order the user expects).
    this.publisher.emit({
      type: "queue-changed",
      sessionId,
      namespace: session.namespace,
    });

    this.publisher.emit({
      type: "session-removed",
      sessionId,
      namespace: session.namespace,
    });

    // #2480 (R2): re-read + emit `session-updated` for each dissolved child so
    // connected clients re-render it as a top-level session (parent fields now
    // nulled). refreshSession reads the nulled row from the store, refreshes the
    // in-memory map, and emits the event. Remote federation hubs converge on the
    // next registry poll (accepted per the epic's per-node-count limitation).
    for (const childId of dissolvedChildIds) {
      this.refreshSession(childId);
    }
  }

  deleteSessions(
    sessionIds: string[],
    namespace: string
  ): { deleted: string[]; skipped: string[] } {
    const toDelete: string[] = [];
    const skipped: string[] = [];

    for (const id of sessionIds) {
      const session = this.sessions.get(id);
      // #1443: orphaned sessions bypass the active-check (covers the
      // user-reported "Delete All Disconnected" bulk path).
      if (
        !session ||
        session.namespace !== namespace ||
        (session.active && !this.isOrphaned(id))
      ) {
        skipped.push(id);
      } else {
        toDelete.push(id);
      }
    }

    if (toDelete.length > 0) {
      // Issue #1325: cascade-delete queued messages for each session.
      for (const id of toDelete) {
        this.store.queuedMessages.deleteForSession(id);
      }

      // #2480: dissolve the out-of-batch children of every parent being deleted,
      // BEFORE the bulk row removal. excludeIds = toDelete, so children that are
      // themselves in the batch ("Delete all (N)" sends parent + all descendants)
      // are left for the DELETE to remove — the whole group still goes. Only
      // children that SURVIVE the batch are dissolved (e.g. delete-disconnected
      // of a parent whose active children stay). Same shared store fn as the
      // single path (D3a) → identical dissolve semantics across single, bulk, and
      // the federation per-id bulk-delete loop.
      const dissolvedChildIds = this.store.sessions.dissolveChildSessions(
        toDelete,
        namespace,
        toDelete
      );

      this.store.sessions.deleteSessions(toDelete, namespace);

      for (const id of toDelete) {
        const session = this.sessions.get(id);
        // #6586: only ids that passed every refusal reach here.
        this.billableRemoved(id);
        this.sessions.delete(id);
        this.limitAtSilence.delete(id);
        this.lastBroadcastAtBySessionId.delete(id);

        this.publisher.emit({
          type: "queue-changed",
          sessionId: id,
          namespace: session?.namespace ?? namespace,
        });

        this.publisher.emit({
          type: "session-removed",
          sessionId: id,
          namespace: session?.namespace ?? namespace,
        });
      }

      // #2480 (R2): re-read + emit session-updated for each surviving dissolved
      // child so connected clients re-render it as top-level. Runs after the
      // batch removal — the dissolved children are NOT in toDelete, so they are
      // still in the cache map and refreshSession emits session-updated.
      for (const childId of dissolvedChildIds) {
        this.refreshSession(childId);
      }
    }

    return { deleted: toDelete, skipped };
  }

  /**
   * #3636: "refused" when the write names a version and would remove notes that
   * its writer has not seen.
   */
  async updateSessionNotes(
    sessionId: string,
    write: NotesWrite
  ): Promise<"saved" | "refused"> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const outcome = this.store.sessions.updateSessionNotes(
      sessionId,
      write,
      session.namespace,
      notesGuard.holds(write)
    );
    if (outcome === "refused") return "refused";
    if (outcome === "missing") {
      throw new Error("Failed to update session notes");
    }
    if (outcome === "forced") {
      logUnseenNotesWritten(sessionId, session.notes, write.notes);
    }

    this.refreshSession(sessionId);
    return "saved";
  }

  async updateSessionView(
    sessionId: string,
    view: SessionView | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionView(
      sessionId,
      view,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session view");
    }

    // #3286: refreshSession re-emits the session so the SSE/session-summary flow
    // carries persistedView cross-device (R2), exactly as notes does.
    this.refreshSession(sessionId);
  }

  async updateSessionPromptDraft(
    sessionId: string,
    promptDraft: string | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionPromptDraft(
      sessionId,
      promptDraft,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session prompt draft");
    }

    this.refreshSession(sessionId);
  }

  async updateSessionEmoji(
    sessionId: string,
    emoji: string | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionEmoji(
      sessionId,
      emoji,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session emoji");
    }

    this.refreshSession(sessionId);
  }

  async updateSessionLinkedIssue(
    sessionId: string,
    linkedIssue: {
      number: number;
      title: string;
      repo: string;
      state?: "open" | "closed";
    } | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionLinkedIssue(
      sessionId,
      linkedIssue,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session linked issue");
    }

    this.refreshSession(sessionId);
  }

  /**
   * #2026: clear a manual "needs-review" override IFF the session currently
   * carries one, keeping the in-memory session object and the persisted DB row
   * consistent at the moment of the clear (fixes the delayed-reveal aggravating
   * factor — no stale-green followed by a flip on the next refreshSession()).
   *
   * Called from `syncEngine.handleRealtimeEvent` when a genuinely new
   * user-facing assistant answer is persisted (see `needsReviewContent.ts`). It
   * is deliberately NOT keyed on `thinking:true→false` (issue #2026, R1/R2).
   */
  clearNeedsReviewOverrideOnNewContent(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // No-op when there is nothing to clear — avoids a spurious DB write + emit
    // when the session is not currently marked "read"/"unread". The in-memory
    // value is authoritative for the live session, so we do NOT re-read the DB.
    if (session.needsReviewOverride == null) return;

    // DB clear (idempotent — the SQL is guarded by needs_review_override IS NOT NULL).
    this.store.sessions.clearSessionNeedsReviewOverride(
      sessionId,
      session.namespace
    );
    // In-memory consistency (fixes the delayed-reveal aggravating factor).
    session.needsReviewOverride = null;
    // Notify clients promptly so the dot updates within an SSE cycle instead of
    // waiting for the next refreshSession()/poll. Field-whitelisted emit
    // (mirrors reactivate()) carrying the single explicit delta.
    this.publisher.emit({
      type: "session-updated",
      sessionId,
      data: { needsReviewOverride: null },
    });
  }

  async updateSessionNeedsReviewOverride(
    sessionId: string,
    needsReviewOverride: "read" | "unread" | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionNeedsReviewOverride(
      sessionId,
      needsReviewOverride,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session needs review override");
    }

    this.refreshSession(sessionId);
  }

  async updateSessionAutoRecoverFromApiError(
    sessionId: string,
    autoRecover: boolean | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionAutoRecoverFromApiError(
      sessionId,
      autoRecover,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session auto-recover override");
    }

    this.refreshSession(sessionId);
  }

  async updateSessionUiCollapseState(
    sessionId: string,
    uiCollapseState: UiCollapseState | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const updated = this.store.sessions.updateSessionUiCollapseState(
      sessionId,
      uiCollapseState,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session UI collapse state");
    }

    this.refreshSession(sessionId);
  }

  async updateSessionBranchInfo(
    sessionId: string,
    parentSessionId: string,
    branchLabel: string | null
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Session hasn't registered yet (CLI still starting up).
      // Queue the branch info and apply it when the session first appears.
      this.pendingBranchInfo.set(sessionId, { parentSessionId, branchLabel });
      return;
    }

    const updated = this.store.sessions.updateSessionBranchInfo(
      sessionId,
      parentSessionId,
      branchLabel,
      session.namespace
    );
    if (!updated) {
      throw new Error("Failed to update session branch info");
    }

    this.refreshSession(sessionId);
  }

  /**
   * #2862 (Fix 2): queue a spawn-parent stamp keyed by the session TAG
   * (hapiSessionId), applied in {@link getOrCreateSession} when the child first
   * registers. Called from the `syncEngine.spawnSession` choke point BEFORE the
   * daemon RPC — which can return an error after the daemon has already committed
   * the spawn (SPAWN_RPC_TIMEOUT_MS) — so a timeout-after-success can no longer
   * drop the managed-peer link (the uuid-keyed post-success stamp never fires on
   * that path). Relationship-only, no branch label.
   */
  queuePendingParentByTag(
    tag: string,
    parentSessionId: string,
    parentRelationship: "branch" | "spawn",
    stamp?: ManagerStampWrite,
    operatorFacing?: true
  ): void {
    this.queuePendingByTag(tag, {
      parentSessionId,
      parentRelationship,
      ...(stamp ? { stamp } : {}),
      ...(operatorFacing === true ? { operatorFacing: true as const } : {}),
    });
  }

  /**
   * Issue #7225: queue a spawn's operator-facing mark by TAG, into the tag's ONE
   * entry beside any link and stamp already queued (a spawn whose parent did not
   * resolve queues a mark-only entry, so a later orphan heal through `PUT
   * /parent` cannot make it managed without the mark).
   */
  queuePendingOperatorFacingByTag(tag: string): void {
    const existing = this.pendingParentInfoByTag.get(tag);
    this.queuePendingByTag(tag, { ...(existing ?? {}), operatorFacing: true });
  }

  /**
   * Issue #6918: the one writer of the TAG-keyed queue. The entry and its
   * queued-at time are always set together, so the 30-minute sweep sees every
   * entry.
   */
  private queuePendingByTag(tag: string, entry: PendingParentLink): void {
    this.sweepPendingByTag();
    // Issue #7225: one entry per tag; a later call never drops a queued mark.
    this.pendingParentInfoByTag.set(
      tag,
      mergeQueuedMark(this.pendingParentInfoByTag.get(tag), entry)
    );
    this.pendingParentQueuedAt.set(tag, Date.now());
  }

  /**
   * Issue #6918: the one writer of the uuid-keyed queue. The entry and its
   * queued-at time are always set together, so the 30-minute sweep sees every
   * entry (before #6918 this queue kept no time and was never swept).
   */
  private queuePendingParentInfo(
    sessionId: string,
    entry: PendingParentLink
  ): void {
    // Issue #7225: one entry per id; a later call never drops a queued mark.
    this.pendingParentInfo.set(
      sessionId,
      mergeQueuedMark(this.pendingParentInfo.get(sessionId), entry)
    );
    this.pendingParentInfoQueuedAt.set(sessionId, Date.now());
  }

  /**
   * #2479: persist a spawn-originated parent link for a managed peer.
   *
   * Called from the syncEngine.spawnSession choke point after a PM/public-route
   * spawn succeeds. `sessionId` is the daemon's result.sessionId (a uuid on the
   * webhook/create path; a tag only on reattach paths, which never set a spawn
   * relationship). We resolve it through the cache first and write the store row
   * keyed on the RESOLVED session.id (uuid) — never the raw arg. If the child
   * has not registered yet, queue it (mirrors the branch-info race handling).
   */
  updateSessionParentRelationship(
    sessionId: string,
    parentSessionId: string,
    parentRelationship: "branch" | "spawn",
    stamp?: ManagerStampWrite
  ): void {
    const session =
      this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
    if (!session) {
      // Child not registered yet — apply when it first appears (refreshSession).
      this.queuePendingParentInfo(sessionId, {
        parentSessionId,
        parentRelationship,
        ...(stamp ? { stamp } : {}),
      });
      return;
    }

    const oldParentSessionId = session.parentSessionId ?? null;
    const updated = this.store.sessions.updateSessionParentRelationship(
      session.id,
      parentSessionId,
      parentRelationship,
      session.namespace
    );
    // Issue #6918: a spawn's stamp, set once, in its own guarded statement. The
    // retroactive parent routes pass none (D5), so they never stamp.
    const stamped = stamp ? this.applyManagerStamp(session, stamp) : false;
    if (updated || stamped) {
      if (updated) {
        session.parentSessionId = parentSessionId;
        session.parentRelationship = parentRelationship;
        // Issue #7225 (L7): a re-parent of a marked session moves who may clear
        // its mark, so it is logged in the clear category with the old parent.
        if (
          session.operatorFacing === true &&
          oldParentSessionId !== parentSessionId
        ) {
          this.logOperatorFacing(
            session,
            "operator-facing-clear",
            `re-parented a marked session from ${oldParentSessionId ?? "none"}`,
            {
              route: "parent-link",
              caller: { id: null, name: "unknown" },
              oldParentSessionId,
            }
          );
        }
      }
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: session,
      });
    }
  }

  /**
   * Issue #6918 (R9): queue a stamp with no parent link by TAG (a watermark
   * successor sends a parent with no relationship), applied when the child
   * first registers, under the same 30-minute sweep as the parent queue.
   */
  queuePendingManagerStampByTag(tag: string, stamp: ManagerStampWrite): void {
    this.queuePendingByTag(tag, { stamp });
  }

  /**
   * Issue #7225: write a session's operator-facing mark, the one cache writer
   * (the spawn path, the later-mark routes and the federation receiver all end
   * here, so every applied change is logged on the owning node). Never throws:
   * a missing session answers `not_found`, or, on the spawn path
   * (`queueIfMissing`), queues the mark by uuid for its registration; a failed
   * store write (a node whose migration failed) answers `failed`.
   */
  updateSessionOperatorFacing(
    sessionId: string,
    value: boolean | null,
    change: OperatorFacingChange,
    options?: { queueIfMissing?: boolean }
  ): OperatorFacingWriteResult {
    const session =
      this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
    if (!session) {
      if (options?.queueIfMissing && value === true) {
        const existing = this.pendingParentInfo.get(sessionId);
        this.queuePendingParentInfo(sessionId, {
          ...(existing ?? {}),
          operatorFacing: true,
        });
        return { status: "queued" };
      }
      return { status: "not_found" };
    }
    const old = session.operatorFacing ?? null;
    if (old === value) return { status: "unchanged", value };
    if (!this.writeOperatorFacing(session, value, change)) {
      return { status: "failed" };
    }
    this.publisher.emit({
      type: "session-updated",
      sessionId: session.id,
      data: session,
    });
    return { status: "applied", old, value };
  }

  /**
   * Issue #7225: write the mark through the guarded store writer, mirror it on
   * the cached record, and log the change once. A no-op write is skipped and
   * not logged. Never throws. Returns true only when it wrote.
   */
  private writeOperatorFacing(
    session: Session,
    value: boolean | null,
    change: OperatorFacingChange
  ): boolean {
    const old = session.operatorFacing ?? null;
    if (old === value) return false;
    const written = this.store.sessions.updateSessionOperatorFacing(
      session.id,
      value,
      session.namespace
    );
    if (!written) return false;
    session.operatorFacing = value;
    this.logOperatorFacing(
      session,
      value === true ? "operator-facing-set" : "operator-facing-clear",
      `mark ${String(old)} -> ${String(value)}`,
      {
        route: change.route,
        caller: change.caller,
        old,
        value,
      }
    );
    return true;
  }

  /**
   * Issue #7225: one persisted `info` line per applied change, in its own
   * category (sets never exhaust the clears' per-category rate limit). When the
   * logger drops it (rate limit) or there is none, the same line goes to
   * `console.warn`, so a change is never unrecorded.
   */
  private logOperatorFacing(
    session: Session,
    category: "operator-facing-set" | "operator-facing-clear",
    what: string,
    fields: {
      route: string;
      caller: OperatorFacingChange["caller"];
      old?: boolean | null;
      value?: boolean | null;
      oldParentSessionId?: string | null;
    }
  ): void {
    const callerText =
      fields.caller === "operator"
        ? "operator"
        : `${fields.caller.name ?? "unnamed"} (${fields.caller.id ?? "no id"})`;
    const message = `[operator-facing] session ${session.id}: ${what} by ${callerText} via ${fields.route} (parent ${session.parentSessionId ?? "none"})`;
    const logged =
      this.errorLogger?.log("info", message, {
        category,
        context: {
          target: session.id,
          caller:
            fields.caller === "operator"
              ? "operator"
              : { id: fields.caller.id, name: fields.caller.name },
          route: fields.route,
          ...(fields.old !== undefined ? { old: fields.old } : {}),
          ...(fields.value !== undefined ? { new: fields.value } : {}),
          ...(fields.oldParentSessionId !== undefined
            ? { oldParentSessionId: fields.oldParentSessionId }
            : {}),
          parentSessionId: session.parentSessionId ?? null,
        },
      }) ?? false;
    if (!logged) console.warn(message);
  }

  /**
   * Issue #6918 (R9): the post-success half of a stamp with no parent link.
   * Resolves the id through the cache; queues it when the child has not
   * registered yet. Set once (the store writer never changes a decision).
   */
  updateSessionManagerStamp(sessionId: string, stamp: ManagerStampWrite): void {
    const session =
      this.sessions.get(sessionId) ?? this.refreshSession(sessionId);
    if (!session) {
      this.queuePendingParentInfo(sessionId, { stamp });
      return;
    }
    if (this.applyManagerStamp(session, stamp)) {
      this.publisher.emit({
        type: "session-updated",
        sessionId: session.id,
        data: session,
      });
    }
  }

  /**
   * Child branches per parent session, of one namespace or of the whole node, in
   * one pass over the sessions in memory. The federation session list asks for the
   * whole node at every poll; asking the store once per session read the whole
   * `sessions` table each time (3.9 s for 1,201 sessions, #7485).
   */
  getChildBranchCounts(namespace?: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const session of this.sessions.values()) {
      // #2479: exclude spawn peers from the BRANCH count — a managed peer is not
      // a branch. Managed-peer counts are computed separately (client-side).
      if (
        (namespace === undefined || session.namespace === namespace) &&
        session.parentSessionId &&
        session.parentRelationship !== "spawn"
      ) {
        counts.set(
          session.parentSessionId,
          (counts.get(session.parentSessionId) ?? 0) + 1
        );
      }
    }
    return counts;
  }

  getMessageCountForSession(sessionId: string): number {
    return this.store.sessions.getMessageCountForSession(sessionId);
  }

  getMessageCountsByNamespace(namespace: string): Map<string, number> {
    return this.store.sessions.getMessageCountsByNamespace(namespace);
  }

  /**
   * #6586: the write service's `onCloseLanded` (wired by the engine). In `on`,
   * once a close has landed and no later close of the session is queued, memory
   * takes the stored sum, so it converges on the stored timer after every close.
   * While a later close is queued it does nothing, because the stored sum does
   * not yet hold a duration memory already holds and the timer must not step
   * back. In `shadow` and `off` the timer belongs to today's code.
   */
  applyBillableCloseLanded(report: CloseLandedReport): void {
    if (this.billableMode !== "on") return;
    if (report.laterCloseQueued) return;
    const session = this.sessions.get(report.sessionId);
    if (!session) return;
    const memoryMs = session.serverAccumulatedMs ?? 0;
    if (report.sessionTotalMs < memoryMs) {
      // Memory counted a close the store does not hold (the write service set
      // it aside, and logged that). The timer follows the store; say so here
      // too, so the step back is tied to this session's timer.
      console.warn(
        `[billable-intervals] session ${report.sessionId} timer set back to the stored sum`,
        { memoryMs, storedMs: report.sessionTotalMs }
      );
    }
    session.serverAccumulatedMs = report.sessionTotalMs;
  }

  /**
   * #6586: run one tracker call. The tracker catches its own failures; this
   * catches what escapes it, so a billable fault never breaks a socket
   * listener, a sweep or a delete. Logged to the console only, because the
   * cache holds no error logger and a store write here could block (#3631).
   */
  private callBillableTracker<T>(
    method: string,
    sessionId: string,
    fallback: T,
    fn: (tracker: BillableIntervalTracker) => T
  ): T {
    const tracker = this.billableTracker;
    if (!tracker) return fallback;
    try {
      return fn(tracker);
    } catch (error) {
      console.error(
        `[billable-intervals] tracker ${method} failed for session ${sessionId}`,
        error
      );
      return fallback;
    }
  }

  /**
   * #6586 (`on` only): apply an `observe` to the cached record: the closed time
   * joins the timer at close time, and the live start becomes the start of the
   * open billable interval (undefined while none is open).
   */
  private applyBillableObserve(
    session: Session,
    observed: { closedMs: number; changed: boolean }
  ): void {
    if (observed.closedMs > 0) {
      session.serverAccumulatedMs =
        (session.serverAccumulatedMs ?? 0) + observed.closedMs;
    }
    session.thinkingStartedAt =
      this.callBillableTracker("openStartMs", session.id, null, tracker =>
        tracker.openStartMs(session.id)
      ) ?? undefined;
  }

  /**
   * #6586: a CLI process attached (`getOrCreateSession`). The tracker closes what
   * the previous process left open and marks the requests it left behind. In
   * `on` the closed time joins the timer; in `shadow` the cache's own leftover
   * set takes the same requests, replacing the previous set.
   */
  private noteBillableAttach(session: Session): void {
    if (this.billableMode === "off") return;
    const attached = this.callBillableTracker(
      "noteProcessStart",
      session.id,
      null,
      tracker => tracker.noteProcessStart(session, Date.now())
    );
    if (this.billableMode === "on") {
      if (attached) {
        session.serverAccumulatedMs =
          (session.serverAccumulatedMs ?? 0) + attached.durationMs;
      }
      session.thinkingStartedAt = undefined;
      return;
    }
    this.leftoverRequestIds.set(session.id, billableRequestIds(session));
  }

  /** #6586: a session's row is gone; close its interval and drop its state. */
  private billableRemoved(sessionId: string): void {
    this.leftoverRequestIds.delete(sessionId);
    this.menuSwitches.delete(sessionId);
    if (this.billableMode === "off") return;
    this.callBillableTracker("closeOnRemoval", sessionId, null, tracker =>
      tracker.closeOnRemoval(sessionId)
    );
  }

  /** #6586: the gap since the last expiry sweep (0 before the first one). */
  private billableSweepGap(nowMs: number): number {
    return this.lastExpireTickAt === null ? 0 : nowMs - this.lastExpireTickAt;
  }

  /**
   * #6586: the keys an end or expiry emit adds in `on`: the live start, which
   * is gone, and the timer the close just set. Nothing in `shadow` and `off`,
   * whose payloads stay byte-identical to today's.
   */
  private billableEndFields(
    session: Session
  ): { thinkingStartedAt: null; serverAccumulatedMs: number } | object {
    if (this.billableMode !== "on") return {};
    return {
      thinkingStartedAt: null,
      serverAccumulatedMs: session.serverAccumulatedMs ?? 0,
    };
  }

  /**
   * #6586 (`shadow` only): when the old clock's block has just closed a stretch,
   * enqueue its row with the tracker's measurements of it and the wait the
   * session's request records give for it. Enqueued by the cache, with the
   * namespace from the session, so a tracker that failed or holds no entry
   * still leaves a row (measurements 0) and the daily check lists the whole
   * `legacy_ms`. `recorded_at_ms` is read at the enqueue.
   */
  private recordLegacyStretch(
    session: Session,
    legacyStart: number | null | undefined,
    legacyBefore: number,
    site: "stop" | "session_end" | "expired",
    sweepGapMs: number
  ): void {
    if (this.billableMode !== "shadow") return;
    if (legacyStart == null || session.thinkingStartedAt != null) return;
    const tracker = this.billableTracker;
    const writes = this.billableWrites;
    if (!tracker || !writes) return;
    try {
      const legacyMs = (session.serverAccumulatedMs ?? 0) - legacyBefore;
      const legacyEndedAtMs = legacyStart + legacyMs;
      const measured = this.callBillableTracker(
        "stretchMeasurements",
        session.id,
        NO_STRETCH_MEASUREMENTS,
        t =>
          t.stretchMeasurements(session.id, {
            stretchStartedAtMs: legacyStart,
            legacyEndedAtMs,
          })
      );
      const waitRef = requestWaitRef(
        session.agentState,
        legacyStart,
        legacyEndedAtMs,
        this.leftoverRequestIds.get(session.id)
      );
      writes.enqueueLegacyStretch({
        id: newUuidV7(),
        hapi_session_id: session.id,
        namespace: session.namespace,
        node_id: tracker.nodeId,
        launcher_kind: session.metadata?.launcherKind ?? "unknown",
        stretch_started_at_ms: legacyStart,
        legacy_ended_at_ms: legacyEndedAtMs,
        legacy_ms: legacyMs,
        intervals_ms: measured.intervalsMs,
        wait_ms: measured.waitMs,
        trim_ms: measured.trimMs,
        wait_ref_ms: waitRef.ms,
        wait_ref_incomplete: waitRef.incomplete ? 1 : 0,
        sweep_gap_ms: sweepGapMs,
        site,
        recorded_at_ms: Date.now(),
      });
    } catch (error) {
      console.error(
        `[billable-intervals] stretch row not recorded for session ${session.id} (${site})`,
        error
      );
    }
  }
}

/** Max `description` length cached after scrubbing (matches the CLI tracker's cap). */
const BACKGROUND_AGENT_DESCRIPTION_CAP = 200;

/**
 * Issue #4386 (operator ruling 4386-D1 = A): scrub every background agent's
 * `description` before it is cached. The description is the `Agent` call's
 * prompt — transcript text that can carry a secret token or an approval nonce —
 * and the cached value is what reaches the session list, SSE `session-updated`,
 * `/api/federation/sessions` and #4387's bridge, so this one chokepoint is the
 * only scrub site (#4383 and #4387 add none). `scrubThenCap` applies the same
 * transcript scrub the peek route uses (`sentryScrub.ts`, incl. the #4386 nonce
 * pattern) and keeps the 200-char cap AFTER scrubbing (a mask can lengthen the
 * string slightly). Null/undefined → undefined (the K11 normalize, #4383).
 */
function scrubBackgroundAgentDescriptions(
  snapshot: BackgroundAgentsSnapshot | null | undefined
): BackgroundAgentsSnapshot | undefined {
  if (!snapshot) return undefined;
  // #4657: defense in depth behind the `session-alive` boundary validation —
  // `handleSessionAlive` is reachable without it (tests, future callers), and
  // an unexpected shape must clear the badge, never throw.
  if (!Array.isArray(snapshot.agents)) return undefined;
  const literals = getKnownSecretLiterals({ ownToken: null });
  return {
    ...snapshot,
    agents: snapshot.agents.map(a => ({
      ...a,
      description:
        typeof a?.description === "string"
          ? scrubThenCap(
              a.description,
              BACKGROUND_AGENT_DESCRIPTION_CAP,
              literals
            )
          : "",
    })),
  };
}

/**
 * Issue #4383: a stable change-detection signature for a background-agents
 * snapshot — the four counts plus the max `endedAt` (so a new completion with the
 * same counts still broadcasts). Compared string-to-string each keepAlive tick so
 * a fresh-but-equal payload never triggers a 2s broadcast (the :628 lesson).
 */
function backgroundAgentsSignature(
  snapshot: BackgroundAgentsSnapshot | null | undefined
): string {
  if (!snapshot) return "null";
  let maxEnded = 0;
  for (const a of snapshot.agents) {
    if (typeof a.endedAt === "number" && a.endedAt > maxEnded)
      maxEnded = a.endedAt;
  }
  return `${snapshot.running}:${snapshot.done}:${snapshot.error}:${snapshot.total}:${maxEnded}`;
}

/** Issue #7774: how many shells of the snapshot have ended. */
function endedShells(
  snapshot: BackgroundAgentsSnapshot | null | undefined
): number {
  const shells = snapshot?.shells;
  return shells ? shells.total - shells.running : 0;
}

/**
 * Issue #4385 (T10): the agents of `next` that just completed — status `done` /
 * `error` where the previous snapshot had the agent `running`, had no entry for
 * it at all, or had a different `endedAt` (a re-notification after a resume:
 * #4383's tracker sets `endedAt` to each completion record's own timestamp).
 * An id first seen as finished counts too, because the snapshot is ephemeral (a
 * hub restart) and the recorder's full-file REPLACE is idempotent. Pure: reads no
 * file — the engine records the returned agents off the socket handler.
 */
function completedBackgroundAgents(
  previous: BackgroundAgentsSnapshot | null | undefined,
  next: BackgroundAgentsSnapshot | null | undefined
): BackgroundAgentEntry[] {
  const prevById = new Map<string, BackgroundAgentEntry>();
  for (const a of previous?.agents ?? []) prevById.set(a.id, a);
  const out: BackgroundAgentEntry[] = [];
  const nextIds = new Set<string>();
  for (const a of next?.agents ?? []) {
    nextIds.add(a.id);
    if (a.status !== "done" && a.status !== "error") continue;
    const prev = prevById.get(a.id);
    if (
      !prev ||
      prev.status === "running" ||
      (prev.endedAt ?? null) !== (a.endedAt ?? null)
    ) {
      out.push(a);
    }
  }
  // #4385 fix round 1: the CLI tracker clears only finished agents (T1, and the
  // snapshot keeps the newest 500 running ones), so one that is missing from the next
  // snapshot finished and was cleared before any tick reported it. Recording it
  // from its file is idempotent (full-file REPLACE).
  for (const p of previous?.agents ?? []) {
    if (p.status === "running" && !nextIds.has(p.id)) {
      out.push({ ...p, status: "done" });
    }
  }
  return out;
}

/** The context figures of a session as its row holds them. */
function contextFigures(session: Session): ContextFigures {
  return {
    contextWindowTokens: session.contextWindowTokens ?? null,
    contextUsedTokens: session.contextUsedTokens ?? null,
    contextPercentage: session.contextPercentage ?? null,
  };
}

/** #7998: what is owed of a session, in words: what it is, and its value. */
function owedInWords(
  session: Session,
  owed: OwedValues
): Array<[what: string, value: string]> {
  const words: Array<[string, string]> = [];
  if (owed.time) {
    const total = session.serverAccumulatedMs ?? 0;
    words.push(["the thinking time", `${total} ms in all`]);
  }
  if (owed.model) words.push(["the model", owed.model.resolvedModel]);
  if (owed.note)
    words.push(["the note of a usage limit", owed.note.kept ? "new" : "gone"]);
  if (owed.figures) {
    const { contextUsedTokens: used, contextWindowTokens: of } = owed.figures;
    words.push([
      "the context figures",
      `${used ?? "unknown"} of ${of ?? "unknown"} tokens`,
    ]);
  }
  return words;
}

/** An error's message, for a log line. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
