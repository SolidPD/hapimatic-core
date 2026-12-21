// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The protected seat's guard (issue #7405). The guard halts accidents by tools
 * and scripts; a process that holds its node's token and sends the confirm
 * header on purpose still gets through until the passkey of hp 7229.
 *
 * - The rule (#7405, the Lead PM's): on a protected session every change that
 *   restarts, ends, interrupts or re-bills it is REFUSED unless it runs inside
 *   a confirmed-change context naming that session and that action. A MISSING
 *   context is no confirm. Only the route helper (`protectedSeatGuard.ts`)
 *   opens a context, and only after the web app's confirm passed its test.
 * - A path that must pass without a confirm passes only by a named reason
 *   (`ProtectedSeatPass`), each from one call site, and writes one info line.
 * - The SyncEngine facades call {@link assertProtectedSeatAllows}; the
 *   automatic paths read {@link seatIsGuarded} and skip with one log line.
 * - `HAPI_PROTECTED_SEAT_GUARD` (#7405 R11) read once at server start: off
 *   makes the guard pass everything, so it never reads the session.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { access } from "node:fs/promises";
import {
  protectedSeatMessageAction,
  isProtectedSeat,
  PROTECTED_SEAT_AUTOMATIC,
  PROTECTED_SEAT_BUSY,
  PROTECTED_SEAT_CONFIRM_HEADER,
  PROTECTED_SEAT_BUSY_TEXT,
  PROTECTED_SEAT_FOLDER_GONE,
  PROTECTED_SEAT_QUEUE_CLEAR,
  PROTECTED_SEAT_QUEUE_CLEAR_TEXT,
  PROTECTED_SEAT_QUEUE_HELD,
  PROTECTED_SEAT_QUEUE_HELD_TEXT,
  PROTECTED_SEAT_REFUSAL_CATEGORY,
  PROTECTED_SEAT_REFUSED,
  type ProtectedSeatAction,
  type ProtectedSeatNotice,
  type ProtectedSeatPass,
  type ProtectedSeatQueueHold,
} from "@hapi/protocol";
import type { Session } from "@hapi/protocol/types";
import type { ErrorLogger } from "../logging/errorLogger";
import type { CallerOrigin } from "./callerOrigin";
import { RUNNING_MAX_MS, SWITCH_SETTLE_MS } from "./sessionSwitchGuard";

/** The error-log category of every protected-seat line (#7405 R6). */
export const PROTECTED_SEAT_LOG_CATEGORY = "protected-seat";

/** What the guard needs to know of a session. */
export type GuardedSession = {
  id: string;
  active?: boolean;
  protectedSeat?: boolean | null;
  metadata?: { name?: string | null; launcherKind?: string | null } | null;
};

/** One operator-confirmed change: the session, the action, the route. */
export type ConfirmedChange = {
  sessionId: string;
  action: ProtectedSeatAction;
  route: string;
  /** Set by {@link runConfirmedChange}: when the confirm began, on {@link confirmClock}. */
  startedAt?: number;
  /**
   * The confirmed request's caller origin (#7405 C1), forwarded with the
   * confirm so the owning node checks the same browser facts again.
   */
  origin?: CallerOrigin;
};

/**
 * The clock a confirm's age is measured on: monotonic (`performance.now`), as
 * #6771's hold measures, so a wall-clock jump neither ages nor renews a
 * confirm. A test moves it with `confirmClock.now = () => t`.
 */
export const confirmClock = { now: (): number => performance.now() };

// ── the confirmed-change context (#7405, the Lead PM's ruling on remediation 3)

const confirmedChange = new AsyncLocalStorage<ConfirmedChange>();

/**
 * Run `fn` inside a confirmed-change context. Called ONLY by
 * `withConfirmedChange` in `web/routes/protectedSeatGuard.ts`, after the R4
 * test passed (a source-scan test pins the one caller).
 */
export function runConfirmedChange<T>(
  change: ConfirmedChange,
  fn: () => Promise<T>
): Promise<T> {
  return confirmedChange.run({ ...change, startedAt: confirmClock.now() }, fn);
}

/**
 * The confirmed change this call runs inside, only while it is younger than
 * #6771's RUNNING_MAX_MS (#7405, the Lead PM's ruling at the build): an older
 * one reads as no confirm. A timer or loop first armed inside a confirmed
 * change can pass the same session and action, and forward the confirm, only
 * until `RUNNING_MAX_MS` after the confirm began; after that it reads as no
 * confirm. There is no reader without this age check (Task 22, N16).
 */
export function activeConfirmedChange(): ConfirmedChange | undefined {
  const change = confirmedChange.getStore();
  if (
    change &&
    change.startedAt !== undefined &&
    confirmClock.now() - change.startedAt < RUNNING_MAX_MS
  ) {
    return change;
  }
  return undefined;
}

/**
 * The confirmed request's caller origin, forwarded beside the confirm (C1) so
 * the owning node re-checks the browser facts through `receiveForwardedOrigin`.
 */
export const PROTECTED_SEAT_ORIGIN_HEADER = "X-Hapi-Protected-Confirm-Origin";

/**
 * The headers every proxy leg made inside a confirmed change adds: the
 * confirm naming the session and the caller origin behind it. Empty outside
 * a context (or once it is older than RUNNING_MAX_MS, R16); never a copy of an
 * inbound header.
 */
export function protectedSeatForwardHeaders(): Record<string, string> {
  const change = activeConfirmedChange();
  if (!change) return {};
  return {
    [PROTECTED_SEAT_CONFIRM_HEADER]: change.sessionId,
    ...(change.origin
      ? { [PROTECTED_SEAT_ORIGIN_HEADER]: JSON.stringify(change.origin) }
      : {}),
  };
}

// ── the kill switch (#7405 R11, OD5)

let guardSwitch: boolean | null = null;

/** `0`, `false`, `no`, `off` (any case) turn the guard off; anything else keeps it on. */
export function readProtectedSeatGuardSwitch(
  value: string | undefined
): boolean {
  if (value === undefined) return true;
  return !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

/**
 * Read `HAPI_PROTECTED_SEAT_GUARD` once, at server start, and write one boot
 * line when the guard is off. Later calls (tests) set the switch again.
 */
export function initProtectedSeatGuard(
  env: Record<string, string | undefined> = process.env,
  log: (line: string) => void = line => console.log(line)
): boolean {
  guardSwitch = readProtectedSeatGuardSwitch(env.HAPI_PROTECTED_SEAT_GUARD);
  if (!guardSwitch) {
    log(
      "[protected-seat] guard OFF (HAPI_PROTECTED_SEAT_GUARD): every protected-seat check passes on this node"
    );
  }
  return guardSwitch;
}

/** Whether the guard is on (read from the environment once if start did not). */
export function guardEnabled(): boolean {
  if (guardSwitch === null) {
    guardSwitch = readProtectedSeatGuardSwitch(
      process.env.HAPI_PROTECTED_SEAT_GUARD
    );
  }
  return guardSwitch;
}

/** True when this session is protected AND the guard is on: what an automatic path reads. */
export function seatIsGuarded(
  session: { protectedSeat?: boolean | null } | null | undefined
): boolean {
  return !!session && guardEnabled() && isProtectedSeat(session);
}

// ── the refusal (#7405 R7, R13)

const ACTION_TEXT: Record<ProtectedSeatAction, string> = {
  abort: "stopping its turn",
  archive: "archiving it",
  delete: "deleting it",
  "switch-mode": "switching it between local and remote",
  relaunch: "relaunching it",
  "config-restart": "a model or effort change that restarts it",
  "payment-switch": "switching how it is billed",
  "payment-stage": "staging a change to how it is billed",
  "set-flag": "changing its protection",
  "token-refresh": "a token-refresh restart",
  "context-reset": "a context reset",
  "session-command": "running a command in it",
};

/** The name a refusal shows: the session's name, else its id. */
export function protectedSeatName(session: GuardedSession): string {
  const name = session.metadata?.name;
  return typeof name === "string" && name.trim().length > 0 ? name : session.id;
}

/** R7: names the session, says the web app's confirm is needed and nothing changed. */
export function protectedSeatRefusalText(
  sessionName: string,
  action: ProtectedSeatAction
): string {
  return `"${sessionName}" is a protected session: ${ACTION_TEXT[action]} needs the operator's confirm in the web app. The session was not changed.`;
}

export class ProtectedSeatRefusal extends Error {
  readonly code:
    | typeof PROTECTED_SEAT_REFUSED
    | typeof PROTECTED_SEAT_BUSY
    | typeof PROTECTED_SEAT_FOLDER_GONE
    | typeof PROTECTED_SEAT_QUEUE_CLEAR;
  readonly status: 403 | 409;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly action: ProtectedSeatAction;

  constructor(
    session: GuardedSession,
    action: ProtectedSeatAction,
    /**
     * `true`: busy, one change at a time (409); `"folder-gone"`: Task 16
     * (409); `"queue-clear"`: Task 26, a queued `/clear` (403, no confirm);
     * `"queue-edit"`: fix round 4, an edit that would make a queued message a
     * command (403, the queue's code, no confirm).
     */
    kind: boolean | "folder-gone" | "queue-clear" | "queue-edit" = false
  ) {
    const sessionName = protectedSeatName(session);
    super(
      kind === "folder-gone"
        ? `"${sessionName}" is a protected session: its working folder is gone, so a restart would end it. The session was not restarted; to end it, use Disconnect in the web app.`
        : kind === "queue-clear"
          ? `"${sessionName}" is a protected session. ${PROTECTED_SEAT_QUEUE_CLEAR_TEXT} The message was not queued.`
          : kind === "queue-edit"
            ? `"${sessionName}" is a protected session. ${PROTECTED_SEAT_QUEUE_CLEAR_TEXT} The queued message was not changed.`
            : kind
              ? `"${sessionName}": ${PROTECTED_SEAT_BUSY_TEXT}. Another confirmed change to this protected session is still running.`
              : protectedSeatRefusalText(sessionName, action)
    );
    this.name = "ProtectedSeatRefusal";
    this.code =
      kind === "folder-gone"
        ? PROTECTED_SEAT_FOLDER_GONE
        : kind === "queue-clear" || kind === "queue-edit"
          ? PROTECTED_SEAT_QUEUE_CLEAR
          : kind
            ? PROTECTED_SEAT_BUSY
            : PROTECTED_SEAT_REFUSED;
    this.status =
      kind === false || kind === "queue-clear" || kind === "queue-edit"
        ? 403
        : 409;
    this.sessionId = session.id;
    this.sessionName = sessionName;
    this.action = action;
  }
}

export function isProtectedSeatRefusal(
  err: unknown
): err is ProtectedSeatRefusal {
  return err instanceof ProtectedSeatRefusal;
}

// ── the guard (#7405 R3)

/**
 * The facades' one guard line. Returns when the guard is off, when the session
 * is unknown or not protected, when the current confirmed-change context names
 * this session and this action, or when a named pass is given (logged once per
 * call); throws {@link ProtectedSeatRefusal} otherwise. A missing context is
 * no confirm.
 */
export function assertProtectedSeatAllows(
  session: GuardedSession | null | undefined,
  action: ProtectedSeatAction,
  opts?: {
    pass?: ProtectedSeatPass;
    errorLogger?: ErrorLogger | null;
    /** Added to the pass's info line (the token refresh names its account). */
    note?: string;
    /** With it, the pass's line is written once per episode (one renewal). */
    episode?: number;
  }
): void {
  if (!guardEnabled()) return;
  if (!session || !isProtectedSeat(session)) return;
  // #7405 (the Lead PM's ruling at the build): a confirm older than #6771's
  // RUNNING_MAX_MS reads as no confirm (activeConfirmedChange).
  const change = activeConfirmedChange();
  if (change && change.sessionId === session.id && change.action === action) {
    return;
  }
  if (opts?.pass) {
    logProtectedSeat(
      opts.errorLogger,
      session,
      `pass:${opts.pass}`,
      "info",
      `${action} passed on a protected session by its named reason "${opts.pass}"${
        opts.note ? ` (${opts.note})` : ""
      }`,
      opts.episode
    );
    return;
  }
  throw new ProtectedSeatRefusal(session, action);
}

/**
 * Task 26 (LP-5), at the engine's message-send entry, which every send path
 * reaches: a message the agent program runs as a command that ends or resets
 * the session (`protectedSeatMessageAction`, fix round 2) to a guarded seat is
 * refused unless a confirmed change of that action names the seat. Any other
 * text, and any message to an unguarded seat, passes as today (R5, R10).
 */
export function assertMessageAllowedOnSeat(
  session: GuardedSession | null | undefined,
  text: string
): void {
  const action = protectedSeatMessageAction(text);
  if (action) assertProtectedSeatAllows(session, action);
}

/**
 * Task 26 (LP-5), at the queue's one enqueue entry: a queued session command
 * (`protectedSeatMessageAction`) to a guarded seat is refused even inside a
 * confirm, because the queue delivers it later, outside the confirm. Its own
 * code; no client opens a confirm.
 */
export function assertQueuedMessageAllowedOnSeat(
  session: GuardedSession | null | undefined,
  body: string
): void {
  const action = protectedSeatMessageAction(body);
  if (!session || !action || !seatIsGuarded(session)) return;
  throw new ProtectedSeatRefusal(session, action, "queue-clear");
}

/**
 * Fix round 4 (the operator's fix-both-now on pin-z46jxcn9th), at the queue's
 * one edit entry: an edit that would make a queued message begin like a command
 * (`protectedSeatMessageAction`, the one function every sender reads) is
 * refused on a guarded seat, with the queue's code and words that say the
 * message was not changed. An edit into plain words passes, and releases a
 * held message.
 */
export function assertQueuedEditAllowedOnSeat(
  session: GuardedSession | null | undefined,
  body: string
): void {
  const action = protectedSeatMessageAction(body);
  if (!session || !action || !seatIsGuarded(session)) return;
  throw new ProtectedSeatRefusal(session, action, "queue-edit");
}

/**
 * Fix round 4: the hold of a queued message on a guarded seat, or null. Held
 * means its first word is a command (`protectedSeatMessageAction`), so no
 * drain may send it without the operator's confirm; it is derived each time
 * it is read, never stored, so removing the protection releases it at once.
 */
export function queuedMessageHold(
  session: GuardedSession | null | undefined,
  body: string
): ProtectedSeatQueueHold | null {
  const action = protectedSeatMessageAction(body);
  if (!session || !action || !seatIsGuarded(session)) return null;
  return {
    code: PROTECTED_SEAT_QUEUE_HELD,
    action,
    reason: `"${protectedSeatName(session)}" is a protected session. ${PROTECTED_SEAT_QUEUE_HELD_TEXT}`,
  };
}

/**
 * Whether a session-config change restarts the session (#7405 R5): a model,
 * effort or raw-model change on the tmux or pty launcher of a LIVE session.
 * Mirrors the gate in `SessionLifecycleOps.applySessionConfig`
 * (`sessionLifecycleOps.ts`, "#2456: an effort or specific raw-model change
 * needs the SAME tmux/pty respawn"); a test pins the two against each other.
 * A Codex native change and a disconnected session's staged change never
 * restart, and a permission-mode change is an RPC.
 */
export function configChangeRestarts(
  session: GuardedSession,
  config: {
    modelMode?: unknown;
    effort?: unknown;
    rawModel?: unknown;
    nativeModel?: unknown;
    nativeReasoningEffort?: unknown;
  }
): boolean {
  if (
    config.nativeModel !== undefined ||
    config.nativeReasoningEffort !== undefined
  ) {
    return false;
  }
  if (session.active !== true) return false;
  if (
    config.modelMode === undefined &&
    config.effort === undefined &&
    config.rawModel === undefined
  ) {
    return false;
  }
  const kind = session.metadata?.launcherKind;
  return kind === "tmux" || kind === "pty";
}

// ── the restart's own scope (#7405 A1, the closer's review; Task 16, N13)

type RestartScope = {
  sessionId: string;
  action: ProtectedSeatAction;
  /** The named pass its facade verified at the door (Task 15's token refresh). */
  pass?: ProtectedSeatPass;
  open: boolean;
};

const restartScope = new AsyncLocalStorage<RestartScope>();

/**
 * Run a restart facade's delegate inside a scope naming the session and the
 * action. The facade asks the guard at the door; the delegate awaits (the turn
 * interrupt, the effort resolver) before its kill, and the seat may be
 * protected meanwhile, so the respawn's kill asks the guard again at the act
 * ({@link assertConfigRestartAtAct}, {@link assertRestartAtAct}). A scope, not
 * a counter, so another restart of the same seat running at the same time is
 * never read as this one; it closes when the delegate settles, so a timer
 * armed inside it is not read as one either.
 */
export async function runRestartScope<T>(
  scope: {
    sessionId: string;
    action: ProtectedSeatAction;
    pass?: ProtectedSeatPass;
  },
  fn: () => Promise<T>
): Promise<T> {
  const open: RestartScope = { ...scope, open: true };
  try {
    return await restartScope.run(open, fn);
  } finally {
    open.open = false;
  }
}

/** A1: the config facade's delegate runs in a `config-restart` scope. */
export function runConfigChange<T>(
  sessionId: string,
  fn: () => Promise<T>
): Promise<T> {
  return runRestartScope({ sessionId, action: "config-restart" }, fn);
}

/** The open restart scope of this session, if this call runs inside one. */
function openRestartScope(sessionId: string): RestartScope | undefined {
  const scope = restartScope.getStore();
  return scope?.open && scope.sessionId === sessionId ? scope : undefined;
}

/**
 * Called by the SyncEngine's `markRespawning` dependency, which the
 * lifecycle's archive calls right before its kill with no await between: a
 * respawn of the session inside its own config change is a config restart,
 * guarded on the seat as it reads now. Anything else returns.
 */
export function assertConfigRestartAtAct(
  session: GuardedSession | null | undefined,
  sessionId: string
): void {
  if (openRestartScope(sessionId)?.action !== "config-restart") return;
  assertProtectedSeatAllows(session, "config-restart");
}

/**
 * Task 16 (N13), beside {@link assertConfigRestartAtAct} in `markRespawning`:
 * a relaunch, switch or token refresh that began before the seat was protected
 * is refused at its kill unless an active confirmed change names the session
 * and the scope's action, or the scope carries the pass its facade verified.
 * A config restart is A1's own check, so A1's removal check still goes red.
 */
export function assertRestartAtAct(
  session: GuardedSession | null | undefined,
  sessionId: string
): void {
  const scope = openRestartScope(sessionId);
  if (!scope || scope.action === "config-restart" || scope.pass) return;
  assertProtectedSeatAllows(session, scope.action);
}

/**
 * Task 16 (N4): the respawn callbacks and the config restart ask this before
 * their archive. A guarded seat whose working folder (the lifecycle's own
 * test, `sessionLifecycleOps.ts`, #1364) is missing is refused, confirmed or
 * not: that archive would mark it orphaned and send no kill, and the respawn
 * would end it. One refusal line and one notice; anything else returns.
 */
export async function assertSeatFolderForRestart(
  session: Session | null | undefined,
  action: ProtectedSeatAction,
  errorLogger: ErrorLogger | null | undefined
): Promise<void> {
  if (!session || !seatIsGuarded(session)) return;
  const folder =
    session.metadata?.worktree?.worktreePath ?? session.metadata?.path;
  if (!folder) return;
  try {
    await access(folder);
    return;
  } catch {
    // the folder is gone: refused below
  }
  const named = openRestartScope(session.id)?.action ?? action;
  const refusal = new ProtectedSeatRefusal(session, named, "folder-gone");
  logProtectedSeat(
    errorLogger,
    session,
    "restart-folder-gone",
    "warn",
    `${refusal.message} (${named}; folder ${folder})`,
    undefined,
    PROTECTED_SEAT_REFUSAL_CATEGORY
  );
  sendProtectedSeatNotice(
    session,
    { kind: "folder-gone", action: named },
    "the restart's respawn"
  );
  throw refusal;
}

/**
 * Task 16: the token-refresh facade's answer to a refusal from inside its
 * delegate, since its one caller (the daemon's chain) reads answers, not
 * throws. Folder gone: an error, so the chain ends (its line and notice are
 * written). Protected after the restart began: deferred with one line, so the
 * chain's next retry asks the daemon at the door and passes by Task 15.
 */
export function tokenRefreshRefusedAtAct(
  session: GuardedSession,
  refusal: ProtectedSeatRefusal,
  errorLogger: ErrorLogger | null | undefined
):
  | { type: "deferred"; reason: string }
  | { type: "error"; message: string; code: string } {
  if (refusal.code === PROTECTED_SEAT_FOLDER_GONE) {
    return { type: "error", message: refusal.message, code: refusal.code };
  }
  logProtectedSeat(
    errorLogger,
    session,
    "token-refresh-at-act",
    "warn",
    `${refusal.message} It was protected after this sign-in renewal's restart began; the renewal's next retry asks again.`,
    undefined,
    PROTECTED_SEAT_REFUSAL_CATEGORY
  );
  return {
    type: "deferred",
    reason:
      "protected seat: protected after the restart began; the next retry asks again",
  };
}

// ── the log lines (#7405 R6)

const episodeLogged = new Map<string, number>();

/**
 * One line naming the session, its name and the path (warn for a skip, info
 * for a pass). With `episode` (the force-kill's `firstInactiveAt`), the line is
 * written once per inactive episode. Its category is `protected-seat` (the
 * audit), or {@link PROTECTED_SEAT_REFUSAL_CATEGORY} for a refusal (Task 18),
 * so refusals never use up the audit's 10 lines a minute.
 */
export function logProtectedSeat(
  errorLogger: ErrorLogger | null | undefined,
  session: GuardedSession,
  path: string,
  level: "warn" | "info",
  message?: string,
  episode?: number,
  category:
    | typeof PROTECTED_SEAT_LOG_CATEGORY
    | typeof PROTECTED_SEAT_REFUSAL_CATEGORY = PROTECTED_SEAT_LOG_CATEGORY
): void {
  if (episode !== undefined) {
    const key = `${session.id}\u0000${path}`;
    if (episodeLogged.get(key) === episode) return;
    episodeLogged.set(key, episode);
  }
  const text =
    message ??
    `${path} skipped protected session "${protectedSeatName(session)}"`;
  const options = {
    category,
    sessionId: session.id,
    context: { path, sessionName: protectedSeatName(session) },
  };
  if (!errorLogger) {
    console.log(`[${category}] ${text}`);
  } else if (level === "warn") {
    errorLogger.warn(text, options);
  } else {
    errorLogger.info(text, options);
  }
}

// ── the notices of the sync side (#7405 R14; sent across nodes by Task 17)

/**
 * Sends one notice about a protected session to the operator's devices: a
 * kind from the closed list in shared (Task 17), never a text of its own. It
 * is not awaited, so its posts to the peers never delay the request.
 */
export type ProtectedSeatNoticeSender = (
  session: Session,
  notice: ProtectedSeatNotice,
  route: string,
  /** #7405 Task 24: the caller's origin class (`browser`, ...), for V11's line. */
  evidence?: string
) => unknown;

let noticeSender: ProtectedSeatNoticeSender | null = null;

/** Wired once at server start (`index.ts`); `null` sends nothing. */
export function setProtectedSeatNoticeSender(
  sender: ProtectedSeatNoticeSender | null
): void {
  noticeSender = sender;
}

/**
 * One notice; best effort, never throws, never awaited. The sender writes its
 * own line for every node; a sender that throws (it is built not to) still
 * leaves a console line naming the notice it lost (fix round 2, A-2).
 */
export function sendProtectedSeatNotice(
  session: Session,
  notice: ProtectedSeatNotice,
  route: string,
  evidence?: string
): void {
  const lost = (err: unknown): void => {
    console.warn(
      `[protected-seat] notice ${notice.kind} (${notice.action}) for session ${session.id} was not sent: ${err instanceof Error ? err.message : String(err)}`
    );
  };
  try {
    const sent = noticeSender?.(session, notice, route, evidence);
    if (sent instanceof Promise) sent.catch(lost);
  } catch (err) {
    lost(err);
  }
}

// ── the token-refresh pass, narrowed to the daemon's renewal (#7405 Task 15)

/** The local daemon's answer: is this restart its own pending renewal? `null`: unknown. */
export type DaemonRenewalAnswer =
  | { pending: true; startedAt: number }
  | { pending: false }
  | null;

/**
 * The wall clock a renewal is timed on: the daemon stamps a renewal's start
 * on the same machine's wall clock. A test moves it.
 */
export const renewalClock = { now: (): number => Date.now() };

/** A refused renewal sends at most one notice per session in this window; a busy seat's notice waits as long. */
export const RENEWAL_NOTICE_WINDOW_MS = 10 * 60_000;

/** An unconfirmed renewal not seen for this long is a new one (the daemon retries every 30 s). */
const UNCONFIRMED_RENEWAL_GAP_MS = 5 * 60_000;

const TOKEN_REFRESH_ROUTE = "the daemon's sign-in renewal";

const refusalNoticeAt = new Map<string, number>();
const renewalNotices = new Map<string, number>();
const unconfirmedRenewals = new Map<
  string,
  { accountUuid: string; firstAt: number; lastAt: number }
>();

/** One notice per renewal and kind: a renewal's retries send none. */
function noticeOncePerRenewal(
  session: Session,
  notice: Omit<ProtectedSeatNotice, "action">,
  episode: number
): void {
  const key = `${session.id}\u0000${notice.kind}`;
  if (renewalNotices.get(key) === episode) return;
  renewalNotices.set(key, episode);
  sendProtectedSeatNotice(
    session,
    { ...notice, action: "token-refresh" },
    TOKEN_REFRESH_ROUTE
  );
}

export type TokenRefreshSeatDecision =
  | { kind: "pass"; episode: number }
  | {
      kind: "answer";
      result:
        | { type: "deferred"; reason: string }
        | { type: "error"; message: string; code: string };
    };

/**
 * Task 15: a GUARDED seat's token-refresh restart passes only when the node's
 * own daemon says it is restarting that seat for a sign-in renewal of that
 * account now (`pending`). Not pending: refused, with one line and at most one
 * notice per session per {@link RENEWAL_NOTICE_WINDOW_MS}. Unknown (the daemon
 * cannot answer): deferred, so the daemon's chain retries, with one line per
 * renewal and one notice at its first forced post. The caller reads
 * {@link seatIsGuarded} first: an unguarded seat never asks the daemon (R10).
 */
export function decideTokenRefreshOnSeat(
  session: Session,
  accountUuid: string,
  answer: DaemonRenewalAnswer,
  opts: { force?: boolean; errorLogger?: ErrorLogger | null }
): TokenRefreshSeatDecision {
  const now = renewalClock.now();
  if (answer?.pending === true) {
    unconfirmedRenewals.delete(session.id);
    return { kind: "pass", episode: answer.startedAt };
  }
  if (answer?.pending === false) {
    const message = `${protectedSeatRefusalText(
      protectedSeatName(session),
      "token-refresh"
    )} This call is not the daemon's sign-in renewal.`;
    logProtectedSeat(
      opts.errorLogger,
      session,
      "token-refresh-refused",
      "warn",
      `${message} (account ${accountUuid})`,
      undefined,
      PROTECTED_SEAT_REFUSAL_CATEGORY
    );
    const last = refusalNoticeAt.get(session.id);
    if (last === undefined || now - last >= RENEWAL_NOTICE_WINDOW_MS) {
      refusalNoticeAt.set(session.id, now);
      sendProtectedSeatNotice(
        session,
        { kind: "renewal-refused", action: "token-refresh" },
        TOKEN_REFRESH_ROUTE
      );
    }
    return {
      kind: "answer",
      result: { type: "error", code: PROTECTED_SEAT_AUTOMATIC, message },
    };
  }
  const seen = unconfirmedRenewals.get(session.id);
  const renewal =
    seen &&
    seen.accountUuid === accountUuid &&
    now - seen.lastAt < UNCONFIRMED_RENEWAL_GAP_MS
      ? seen
      : { accountUuid, firstAt: now, lastAt: now };
  renewal.lastAt = now;
  unconfirmedRenewals.set(session.id, renewal);
  const reason = "protected seat: the daemon's renewal could not be confirmed";
  logProtectedSeat(
    opts.errorLogger,
    session,
    "token-refresh-unconfirmed",
    "warn",
    `token-refresh of protected session "${protectedSeatName(session)}" deferred: its sign-in renewal could not be confirmed with this node's background service (account ${accountUuid})`,
    renewal.firstAt,
    PROTECTED_SEAT_REFUSAL_CATEGORY
  );
  if (opts.force) {
    noticeOncePerRenewal(
      session,
      { kind: "renewal-unconfirmed" },
      renewal.firstAt
    );
  }
  return { kind: "answer", result: { type: "deferred", reason } };
}

/**
 * After a passed renewal's restart: one notice when it restarted, and (OP-7,
 * the operator's answer: a busy seat is never restarted mid-task) one notice
 * when it is still busy {@link RENEWAL_NOTICE_WINDOW_MS} after the renewal or
 * at the daemon's first forced post. Once per renewal each.
 */
export function noteTokenRefreshOnSeat(
  session: Session,
  accountUuid: string,
  episode: number,
  result: { type: string },
  forced: boolean
): void {
  if (result.type === "success") {
    noticeOncePerRenewal(session, { kind: "renewal-restarted" }, episode);
    return;
  }
  if (result.type !== "deferred") return;
  const busyMs = renewalClock.now() - episode;
  if (!forced && busyMs < RENEWAL_NOTICE_WINDOW_MS) return;
  noticeOncePerRenewal(
    session,
    {
      kind: "renewal-busy",
      minutes: Math.max(0, Math.round(busyMs / 60_000)),
    },
    episode
  );
}

// ── one confirmed change at a time (#7405 R9)

type SeatHold = {
  holder: number;
  phase: "running" | "settling";
  enteredAt: number;
  settleUntil?: number;
};

export type SeatEnterResult =
  | { ok: true; holder: number; tookOverAgeMs?: number }
  | { ok: false };

/**
 * The server half of "one change at a time" on a protected session: a second
 * confirmed change while one runs, or until the session is active again or
 * {@link SWITCH_SETTLE_MS} has passed after a restart, is refused; a running
 * entry older than {@link RUNNING_MAX_MS} is taken over (#6771's R11). Pure,
 * injected clock, no timers (the #6771 hold's shape). In memory: a server
 * restart drops it, and nothing is in flight after one.
 */
export class ProtectedSeatHold {
  now: () => number = () => performance.now();
  private readonly holds = new Map<string, SeatHold>();
  private nextHolder = 1;

  tryEnter(sessionId: string, sessionActive: boolean): SeatEnterResult {
    const now = this.now();
    const existing = this.holds.get(sessionId);
    let tookOverAgeMs: number | undefined;
    if (existing) {
      if (existing.phase === "running") {
        const ageMs = now - existing.enteredAt;
        if (ageMs < RUNNING_MAX_MS) return { ok: false };
        tookOverAgeMs = ageMs;
      } else if (
        !sessionActive &&
        now < (existing.settleUntil ?? Number.NEGATIVE_INFINITY)
      ) {
        return { ok: false };
      }
      this.holds.delete(sessionId);
    }
    const holder = this.nextHolder++;
    this.holds.set(sessionId, { holder, phase: "running", enteredAt: now });
    return tookOverAgeMs === undefined
      ? { ok: true, holder }
      : { ok: true, holder, tookOverAgeMs };
  }

  /** Release; a restart settles the hold, anything else deletes it. A stale holder changes nothing. */
  leave(
    sessionId: string,
    holder: number,
    opts: { respawnStarted: boolean }
  ): void {
    const hold = this.holds.get(sessionId);
    if (!hold || hold.holder !== holder || hold.phase !== "running") return;
    if (opts.respawnStarted) {
      this.holds.set(sessionId, {
        ...hold,
        phase: "settling",
        settleUntil: this.now() + SWITCH_SETTLE_MS,
      });
    } else {
      this.holds.delete(sessionId);
    }
  }
}

/** The actions after which the session comes back by a respawn (the hold settles). */
export function actionRestarts(action: ProtectedSeatAction): boolean {
  return (
    action === "relaunch" ||
    action === "config-restart" ||
    action === "payment-switch" ||
    action === "switch-mode"
  );
}
