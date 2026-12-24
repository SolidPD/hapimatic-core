// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Machine-level coordination for an account's machine-global isolated
 * credentials (issue #4423).
 *
 * Every Hapimatic instance on a machine (prod, dev, every worktree) and every
 * session wrapper they spawn shares ONE credentials file per account:
 * `<accountConfigsDir>/<uuid>/.credentials.json` (#1643). Native Claude Code is
 * a writer of that file too: every bound session refreshes the account in-session
 * and saves the rotated pair back (#5020). Refresh tokens are single-use, so two
 * writers that each rotate the token they last read race each other: the loser
 * presents a consumed token, gets `invalid_grant`, and the account is flagged
 * `unrefreshable` until a manual re-login. That is the mechanism behind #4423's
 * RP1 deaths.
 *
 * Issue #5020: native already coordinates its own refreshes (it re-reads the
 * file under its refresh lock and saves by compare-and-swap), so a Hapimatic
 * rotation joins that protocol (`nativeCredentialLock.ts`) instead of only
 * excluding other Hapimatic writers. Per-account lock order, never taken in
 * another order: `.recovery.lock` → `.rotate.lock` → native
 * `.oauth_refresh.lock` (+ legacy `<realpath(dir)>.lock`) → native
 * `.storage-write.lock` → the account store's own file lock.
 *
 * This module holds the pieces that keep those writers from destroying each
 * other's work:
 *  - {@link withAccountCredentialLock} — a per-account cross-process lock whose
 *    mtime is refreshed while held, so a slow holder is never reaped as stale.
 *  - {@link rotateIsolatedCredentials} — compare-and-swap rotation under that
 *    lock: adopt a fresher on-disk token instead of calling OAuth, and flag an
 *    account only when the rejected token is still the one on disk.
 *  - {@link refreshTokenFingerprint} — the record of WHICH token failed, so a
 *    stale flag clears only when a different token is on disk.
 *
 * It must not import `tokenRefreshService.ts` or `isolatedSnapshotRecovery.ts`
 * (both import it): `refreshFn`, the store merge and the clock arrive as
 * arguments. Token values never reach the logger.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { WORKTREE_PORT_MAX, WORKTREE_PORT_MIN } from "@hapi/protocol";
import {
  HOST_CHAIN_SHARED_REASON,
  isNonDeathFlag,
  refreshDeadline,
  trustedUnrefreshableAt,
  type StoredAccount,
} from "@hapi/protocol/accounts";
import {
  accountConfigDirFor,
  deletePendingWriteBack,
  readIsolatedCredentials,
  readPendingWriteBack,
  writePendingWriteBack,
  writeRotatedCredentials,
  type IsolatedClaudeAiOauth,
  type PendingWriteBackEntry,
  type PendingWriteBackRead,
  type RotatedWriteOptions,
  type RotatedWriteResult,
} from "@/accounts/accountConfigDir";
import { UUID_REGEX } from "@/accounts/accountStore";
import { isTenantVm } from "@/accounts/tenantMode";
import { saveLockBlocked } from "@/accounts/deadLoginLock";
import {
  NATIVE_LOCK_BUDGETS,
  NATIVE_STORAGE_WRITE_LOCK_NAME,
  POST_REFRESH_WRITE_DEADLINE_MS,
  withNativeRefreshLock,
  type NativeLockBudgetSet,
} from "@/accounts/nativeCredentialLock";
import { normalizeHapiHome } from "@/daemon/orphanMcpReaper";
import {
  heldFateOf,
  mergeParkedPair,
  parkedPairOf,
  repairPendingLocked,
} from "@/accounts/pendingWriteBackRepair";
import { FileLockTimeoutError, withFileLock } from "@/utils/fileLock";
import { logger } from "@/ui/logger";

// --- Per-account credential lock ------------------------------------------------

/** Lock taken around every rotation of the shared credentials file. */
export const ROTATE_LOCK_NAME = ".rotate.lock";
/**
 * Lock taken around spawn-time recovery. A DISTINCT file from
 * {@link ROTATE_LOCK_NAME}: recovery holds it while it calls the rotation path,
 * and `withFileLock` is not re-entrant. Lock order is always
 * `.recovery.lock` → `.rotate.lock` → native `.oauth_refresh.lock` (+ legacy)
 * → native `.storage-write.lock` → the account store's own file lock (#5020;
 * the native locks live in `nativeCredentialLock.ts`).
 */
export const RECOVERY_LOCK_NAME = ".recovery.lock";

export type CredentialLockName =
  | typeof ROTATE_LOCK_NAME
  | typeof RECOVERY_LOCK_NAME;

/** Timing budgets for {@link withAccountCredentialLock}. All values in ms. */
export interface CredentialLockBudgets {
  /** How often the holder refreshes the lock file's mtime. */
  heartbeatMs: number;
  /** A lock whose mtime is older than this is presumed abandoned and reaped. */
  staleTimeoutMs: number;
  /** How long a waiter tries to acquire before giving up. */
  waitMs: number;
  /** Interval between acquisition attempts. */
  retryIntervalMs: number;
}

/**
 * Production budgets. `withFileLock`'s defaults (5 s wait, 10 s stale reap,
 * mtime written once at creation) are unsafe here: the refresh request alone
 * may take 15 s (`REQUEST_TIMEOUT_MS`), so a waiter could reap a LIVE lock,
 * re-read an unchanged file and present the same refresh token a second time —
 * and the first holder's release (by path) would then delete the second
 * holder's lock.
 *
 * The hold (#5058): up to 30 s waiting for native's refresh lock, the OAuth
 * call (one 15 s timer, response and body), the pending write-back file, then
 * the post-refresh credentials write, which retries until one 60 s deadline
 * plus at most one 20 s attempt, then the store merge: the worst hold is about
 * 130 s. The holder refreshes its mtime every 5 s, which makes "stale" mean
 * "the holder died" however long the hold lasts; the stale timeout is 30 s (six
 * missed heartbeats). The wait stays 30 s, so a waiter can now time out during
 * a contended write: it makes no OAuth call and returns `transient`, and native
 * refreshes on the account give up meanwhile without presenting the consumed
 * token. A time-out is not always benign: another instance's spawn recovery
 * waits 30 s on `.recovery.lock`, times out during the longer hold and falls
 * back to the env-token spawn, which injects the store's access token (#5058
 * Task 5b makes the spawn path's folder-to-store copy never overwrite a newer
 * store pair), so the session starts on the newest pair Hapimatic holds. After
 * a holder is killed mid-rotation the account is locked for up to 30 s.
 */
export const CREDENTIAL_LOCK_BUDGETS: CredentialLockBudgets = {
  heartbeatMs: 5_000,
  staleTimeoutMs: 30_000,
  waitMs: 30_000,
  retryIntervalMs: 100,
};

/**
 * Run `fn` under the per-account credential lock `lockName` in the account's
 * machine-global config dir. Throws `FileLockTimeoutError` when the lock cannot
 * be acquired within `budgets.waitMs` — callers map that to a transient outcome.
 */
export async function withAccountCredentialLock<T>(
  accountUuid: string,
  lockName: CredentialLockName,
  fn: () => Promise<T>,
  budgets: CredentialLockBudgets = CREDENTIAL_LOCK_BUDGETS
): Promise<T> {
  const dir = accountConfigDirFor(accountUuid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = join(dir, lockName);
  return withFileLock(
    {
      lockPath,
      staleTimeoutMs: budgets.staleTimeoutMs,
      retryIntervalMs: budgets.retryIntervalMs,
      maxAttempts: Math.max(
        1,
        Math.ceil(budgets.waitMs / budgets.retryIntervalMs)
      ),
    },
    async () => {
      const heartbeat = setInterval(() => {
        const t = new Date();
        utimes(lockPath, t, t).catch(() => {});
      }, budgets.heartbeatMs);
      heartbeat.unref?.();
      try {
        return await fn();
      } finally {
        clearInterval(heartbeat);
      }
    }
  );
}

// --- Machine rotator role (R1, R2) ----------------------------------------------

export interface MachineRotatorRoleInputs {
  /** This daemon runs as a `hapimatic-wt-<port>-daemon.service` unit. */
  selfIsWorktreeDaemonUnit: boolean;
  /** `configuration.serverUrl` — the daemon's own server. */
  serverUrl: string;
  /** `configuration.idleRefreshEnabled` (HAPI_IDLE_REFRESH). */
  idleRefreshEnabled: boolean;
  /**
   * Issue #7206 (R10): this daemon runs on a tenant VM, whose idle backstop
   * never runs. Absent reads this machine's tenant markers (`isTenantVm()`).
   */
  tenantVm?: boolean;
}

export interface MachineRotatorRole {
  /** This daemon's idle backstop may proactively rotate the shared credentials. */
  rotator: boolean;
  /** This daemon belongs to a worktree instance (by unit or by server port). */
  worktreeInstance: boolean;
}

/** True when `serverUrl`'s explicit port lies in the worktree port range. */
function isWorktreeServerUrl(serverUrl: string): boolean {
  try {
    const port = Number(new URL(serverUrl).port);
    return port >= WORKTREE_PORT_MIN && port <= WORKTREE_PORT_MAX;
  } catch {
    return false;
  }
}

/**
 * The machine-rotator role (ER-D1, ER-D2): a daemon proactively rotates a
 * machine's shared credentials if and only if it is NOT a worktree-instance
 * daemon AND `HAPI_IDLE_REFRESH` is on. No owner lock, no lock file, no new
 * environment variable: worktree daemons are excluded in code, a dev daemon opts
 * out with its permanent `HAPI_IDLE_REFRESH=off` drop-in, and the node's primary
 * daemon rotates. A worktree daemon is recognized by EITHER signal: its systemd
 * unit name, or its server port (which catches one started outside its unit by
 * `hapi` / `hapi daemon start`). Every input arrives as an argument except one:
 * an absent `tenantVm` reads this machine's tenant markers (`isTenantVm()`).
 *
 * Issue #7206 (R10): a tenant VM is never the rotator, because its idle
 * backstop never runs there (`healthScheduler.ts`); the daemon then reports
 * `machineRotator: false` and its past-grace copies read the neutral overdue
 * instead of a false stalled.
 *
 * Accepted consequence: a second NON-worktree instance without the opt-out is a
 * second proactive rotator, bounded only by the compare-and-swap rotation and
 * the sibling-liveness scan. Spawn-time recovery is NOT gated by this role.
 */
export function resolveMachineRotatorRole(
  inputs: MachineRotatorRoleInputs
): MachineRotatorRole {
  const worktreeInstance =
    inputs.selfIsWorktreeDaemonUnit || isWorktreeServerUrl(inputs.serverUrl);
  const tenantVm = inputs.tenantVm ?? isTenantVm();
  return {
    rotator: !worktreeInstance && !tenantVm && inputs.idleRefreshEnabled,
    worktreeInstance,
  };
}

/** The start-up role line (soak criterion S1 reads it). */
export function machineRotatorRoleLine(
  role: MachineRotatorRole,
  idleRefreshEnabled: boolean
): string {
  return `[IDLE_REFRESH] machine rotator: ${role.rotator ? "yes" : "no"} (worktree-instance daemon: ${role.worktreeInstance ? "yes" : "no"}; HAPI_IDLE_REFRESH: ${idleRefreshEnabled ? "on" : "off"})`;
}

// --- Sibling-instance liveness (R5) ---------------------------------------------

/**
 * Issue #6847 (R2): one process of another Hapimatic instance that binds an
 * account, so a refusal can name it. `sessionTag` is its `HAPI_SESSION_ID`
 * (a session wrapper carries it on both spawn paths; a native `claude` child
 * may not), `hapiHome` its `HAPI_HOME`. `kind` says which branch matched it:
 * a session wrapper, a native `claude`, or a process whose argv was unreadable.
 */
export interface SiblingHolder {
  pid: number;
  hapiHome: string | null;
  sessionTag: string | null;
  kind: "wrapper" | "native" | "unknown";
}

/** Accounts bound by a live session of ANOTHER Hapimatic instance on this machine. */
export interface SiblingBindingScan {
  uuids: Set<string>;
  /** `/proc` could not be listed: liveness is unknown, so the caller fails safe. */
  degraded: boolean;
  /**
   * Issue #6847 (R2): the processes behind each uuid in `uuids`. Optional and
   * additive: the idle backstop and the host-chain detector read only `uuids`
   * and `degraded`, and a fake or fallback scan may leave it out.
   */
  holders?: Map<string, SiblingHolder[]>;
}

export interface SiblingScanOptions {
  /** This daemon's `configuration.happyHomeDir`. */
  ownHapiHome: string;
  /** `configuration.accountConfigsDir` (the machine-global isolated base). */
  accountConfigsDir: string;
  /** Test seams; production reads the real `/proc`. */
  platform?: NodeJS.Platform;
  procRoot?: string;
  listDir?: (path: string) => string[];
  readFile?: (path: string) => string;
  selfPid?: number;
}

/** The env keys the scan reads — nothing else is parsed out of an environ. */
const SCAN_ENV_KEYS = [
  "HAPI_ACCOUNT_UUID",
  "CLAUDE_CONFIG_DIR",
  "HAPI_HOME",
  // Issue #6847 (R2): names the sibling session in a force-refresh refusal.
  "HAPI_SESSION_ID",
];

function parseScanEnv(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0 && SCAN_ENV_KEYS.includes(entry.slice(0, eq))) {
      out.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
  return out;
}

/**
 * A Hapimatic SESSION WRAPPER (the process that owns a session and carries
 * `HAPI_ACCOUNT_UUID`). The daemon launches it as
 * `<binary> --hapi-starting-mode remote --started-by daemon …` — observed on RP1
 * (2026-10-05): `claude` is the default command and is NOT passed, so the key is
 * the `--started-by` flag (an explicit `claude` subcommand also counts). The
 * binary's name differs per instance, so argv[0] is not consulted. A
 * `<binary> mcp` child also carries the variable but is not a wrapper.
 */
function isSessionWrapperArgv(argv: readonly string[]): boolean {
  return argv.includes("--started-by") || argv[1] === "claude";
}

/**
 * A native Claude Code process (carries `CLAUDE_CONFIG_DIR`). Observed on RP1:
 * argv[0] is `claude` or `…/bin/claude`. Keyed on argv[0]'s basename, NOT on
 * `comm`: the `ugrep` shim execs the Claude binary with comm `claude.exe` and
 * argv[0] `ugrep`, and a tool must never pin an account.
 */
function isNativeClaudeArgv(argv: readonly string[]): boolean {
  return argv.length > 0 && basename(argv[0]) === "claude";
}

/** `<accountConfigsDir>/<uuid>` → uuid; anything else → null. */
function uuidFromConfigDir(
  configDir: string | undefined,
  accountConfigsDir: string
): string | null {
  if (!configDir) return null;
  const dir = resolve(configDir);
  const uuid = basename(dir);
  return dirname(dir) === resolve(accountConfigsDir) && UUID_REGEX.test(uuid)
    ? uuid
    : null;
}

/**
 * Issue #4423 (R5): the accounts bound by a live session of a SIBLING instance
 * on this machine. A daemon's own server reports only its own sessions, so a dev
 * or worktree daemon used to see every prod session as idle. Two process kinds
 * bind an account — a session wrapper carrying `HAPI_ACCOUNT_UUID=<uuid>`, and a
 * native `claude` carrying `CLAUDE_CONFIG_DIR=<accountConfigsDir>/<uuid>` (an
 * env-token session's `claude` carries neither, so only its wrapper shows the
 * account). Shells, tools and MCP servers inside a session inherit the variables
 * and are NOT counted, or one leftover background job would pin an account.
 *
 * Own versus sibling: ancestry cannot decide it (under tmux persistence the
 * daemon is never an ancestor of its sessions), so the matched process's
 * `HAPI_HOME` is compared with this daemon's. Equal → own instance → NOT
 * reported (the daemon's own server already reports it, under the #3541 rules).
 * Different, or absent → sibling.
 *
 * Failure handling: an unreadable environ (another user's process) or a pid
 * that exits mid-scan is ignored; a matched process whose argv cannot be read is
 * counted; an unlistable `/proc` on Linux is DEGRADED, not empty. On a
 * non-Linux platform the scan is unavailable: empty, not degraded. Never throws.
 */
export function scanSiblingBoundAccounts(
  opts: SiblingScanOptions
): SiblingBindingScan {
  const none = (degraded: boolean): SiblingBindingScan => ({
    uuids: new Set(),
    degraded,
  });
  if ((opts.platform ?? process.platform) !== "linux") return none(false);
  const root = opts.procRoot ?? "/proc";
  const listDir = opts.listDir ?? (path => readdirSync(path));
  const readFile = opts.readFile ?? (path => readFileSync(path, "utf8"));
  const selfPid = opts.selfPid ?? process.pid;
  const ownHome = normalizeHapiHome(opts.ownHapiHome);
  const read = (pid: string, name: string): string | null => {
    try {
      return readFile(join(root, pid, name));
    } catch {
      return null;
    }
  };

  let pids: string[];
  try {
    pids = listDir(root).filter(p => /^\d+$/.test(p));
  } catch {
    return none(true);
  }
  const uuids = new Set<string>();
  const holders = new Map<string, SiblingHolder[]>();
  for (const pid of pids) {
    if (Number(pid) === selfPid) continue;
    const envRaw = read(pid, "environ");
    if (!envRaw) continue;
    const env = parseScanEnv(envRaw);
    const wrapperRaw = env.get("HAPI_ACCOUNT_UUID");
    const wrapperUuid =
      wrapperRaw && UUID_REGEX.test(wrapperRaw) ? wrapperRaw : null;
    const nativeUuid = uuidFromConfigDir(
      env.get("CLAUDE_CONFIG_DIR"),
      opts.accountConfigsDir
    );
    if (!wrapperUuid && !nativeUuid) continue;
    const argvRaw = read(pid, "cmdline");
    const argv = argvRaw ? argvRaw.split("\0").filter(Boolean) : [];
    let uuid: string | null;
    let kind: SiblingHolder["kind"];
    if (argv.length === 0) {
      uuid = wrapperUuid ?? nativeUuid; // kind unknown → count it
      kind = "unknown";
    } else if (isSessionWrapperArgv(argv)) {
      uuid = wrapperUuid;
      kind = "wrapper";
    } else if (isNativeClaudeArgv(argv)) {
      uuid = nativeUuid;
      kind = "native";
    } else {
      continue; // a shell or tool started inside a session
    }
    if (!uuid) continue;
    const home = normalizeHapiHome(env.get("HAPI_HOME"));
    if (home !== null && home === ownHome) continue;
    uuids.add(uuid);
    const holder: SiblingHolder = {
      pid: Number(pid),
      hapiHome: env.get("HAPI_HOME") ?? null,
      sessionTag: env.get("HAPI_SESSION_ID") ?? null,
      kind,
    };
    const list = holders.get(uuid);
    if (list) list.push(holder);
    else holders.set(uuid, [holder]);
  }
  return { uuids, degraded: false, holders };
}

// --- Failed-token fingerprint ---------------------------------------------------

/**
 * SHA-256 hex digest of a refresh token — persisted beside the `unrefreshable`
 * flag to record WHICH token was rejected. Never the token itself, and never
 * logged beyond its first 8 characters.
 */
export function refreshTokenFingerprint(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex");
}

/**
 * A copy of `account` without the flag's detail fields: the failed-token
 * fingerprint, its reason, and the time it was set (`unrefreshableAt` and its
 * binding `unrefreshableAtFor`, #6801 R3). Keeps `signInDeaths`, which is
 * history. The ONLY clear choke point: every flag clear spreads it.
 */
export function withoutFailedTokenFingerprint(
  account: StoredAccount
): StoredAccount {
  const {
    unrefreshableTokenFingerprint: _dropped,
    unrefreshableReason: _reason,
    unrefreshableAt: _at,
    unrefreshableAtFor: _atFor,
    ...rest
  } = account;
  return rest as StoredAccount;
}

/**
 * Issue #6801 (R1, R2, R14): `current` flagged `unrefreshable`, with the death
 * time the flag carries. Sets ONLY the detail keys it is given (a site that has
 * no fingerprint or no reason leaves the stored one), then the time:
 *
 * - a non-death flag (#6800's `host-chain-shared` quarantine, `isNonDeathFlag`)
 *   carries no time: both time fields are dropped, so a quarantine written
 *   through this helper can never become a death;
 * - already flagged with a TRUSTED time: keep it (first flag wins) and rebind it
 *   to the new flag key;
 * - already flagged with no trusted time (an older build's flag, or a stamp bound
 *   to another flag): drop both fields, never invent a time;
 * - not flagged: stamp `nowMs`, bound to `unrefreshableTokenFingerprint ??
 *   unrefreshableReason`.
 *
 * Evaluate it inside the caller's locked store merge, against the `current`
 * read under the lock.
 */
export function withUnrefreshableFlag(
  current: StoredAccount,
  detail: { reason?: string; fingerprint?: string },
  nowMs: number
): StoredAccount {
  const {
    unrefreshableAt: _at,
    unrefreshableAtFor: _atFor,
    ...withoutTime
  } = current;
  const merged = {
    ...withoutTime,
    unrefreshable: true,
    ...(detail.reason ? { unrefreshableReason: detail.reason } : {}),
    ...(detail.fingerprint
      ? { unrefreshableTokenFingerprint: detail.fingerprint }
      : {}),
  } as StoredAccount;
  if (isNonDeathFlag(merged)) return merged;
  const key =
    merged.unrefreshableTokenFingerprint ?? merged.unrefreshableReason;
  if (key === undefined) return merged;
  if (current.unrefreshable === true) {
    const kept = trustedUnrefreshableAt(current);
    return kept === null
      ? merged
      : { ...merged, unrefreshableAt: kept, unrefreshableAtFor: key };
  }
  return { ...merged, unrefreshableAt: nowMs, unrefreshableAtFor: key };
}

/**
 * Task 6's clear rule for a flag that carries a fingerprint: true when the
 * credentials now on disk hold a refresh token OTHER than the one recorded as
 * failed (a re-login, a sibling's successful rotation, or a last-resort seed).
 * False for an unflagged record, a legacy flag with no fingerprint (the caller
 * keeps its probe arm for that case), or the same token. Always false for a
 * `host-chain-shared` flag (#6800 round 2, R2-1): a token that merely differs
 * from the flagged one may be an older token of the same `~/.claude` chain, so
 * only a sign-in's own marker lifts it (`clearStaleUnrefreshableFlags`).
 */
export function fingerprintedFlagIsStale(
  account: StoredAccount,
  onDiskRefreshToken: string
): boolean {
  const failed = account.unrefreshableTokenFingerprint;
  return (
    account.unrefreshable === true &&
    account.unrefreshableReason !== HOST_CHAIN_SHARED_REASON &&
    typeof failed === "string" &&
    failed.length > 0 &&
    failed !== refreshTokenFingerprint(onDiskRefreshToken)
  );
}

/**
 * Issue #6161 (R5): `record` with its `refreshTokenExpiresAt` set by Claude Code
 * 2.1.321's refresh rule over its own current value ({@link refreshDeadline}):
 * a rotation never moves the deadline later and never creates one. The key is
 * removed when the rule gives no deadline (an absent or implausible old value),
 * so a spread never carries an implausible value forward. Used for the folder
 * write-back and every store merge of a rotation's result.
 */
export function withRefreshDeadline<
  T extends { refreshTokenExpiresAt?: number },
>(record: T, nowMs: number, expiresIn: number | null): T {
  const next = { ...record };
  const deadline = refreshDeadline(
    record.refreshTokenExpiresAt,
    nowMs,
    expiresIn
  );
  if (deadline === undefined) delete next.refreshTokenExpiresAt;
  else next.refreshTokenExpiresAt = deadline;
  return next;
}

/** Issue #6161 (R20): the UTC day each account's rotation was last logged on. */
const rotationLogDays = new Map<string, string>();

/**
 * Issue #6161 (R20, DEC-5): log the server's raw `refresh_token_expires_in` for
 * a rotation of `accountUuid` — `[accounts] rotation <uuid8>:
 * refresh_token_expires_in=<tag>`, where the tag is the number, `absent`, or
 * `non-number:<typeof>` — at most once per account per UTC day per process.
 * Never a token, never an email. Called where a rotation's result is merged
 * into the store.
 */
export function logRotationValue(
  accountUuid: string,
  tag: string,
  nowMs: number
): void {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (rotationLogDays.get(accountUuid) === day) return;
  rotationLogDays.set(accountUuid, day);
  logger.info(
    `[accounts] rotation ${accountUuid.slice(0, 8)}: refresh_token_expires_in=${tag}`
  );
}

/** Test seam: forget which days {@link logRotationValue} has logged. */
export function resetRotationLogDays(): void {
  rotationLogDays.clear();
}

/**
 * `current` with its isolated-file lineage (`isolatedHeadExpiresAt`, #5020)
 * advanced to `expiresAt` — never moved back.
 */
export function withIsolatedLineage(
  current: StoredAccount,
  expiresAt: number
): StoredAccount {
  return {
    ...current,
    isolatedHeadExpiresAt: Math.max(
      current.isolatedHeadExpiresAt ?? 0,
      expiresAt
    ),
  };
}

/**
 * The store merge for a pair taken from the isolated file (an adoption here, or
 * the #5020 daemon mirror): the token triple, the lineage, and Task 6's flag
 * rule — the `unrefreshable` flag clears only when it records a different
 * failed token, never outright.
 */
export function adoptPairIntoStore(
  current: StoredAccount,
  onDisk: Pick<
    IsolatedClaudeAiOauth,
    "accessToken" | "refreshToken" | "expiresAt"
  >
): StoredAccount {
  const base = fingerprintedFlagIsStale(current, onDisk.refreshToken)
    ? { ...withoutFailedTokenFingerprint(current), unrefreshable: false }
    : current;
  return withIsolatedLineage(
    {
      ...base,
      accessToken: onDisk.accessToken,
      refreshToken: onDisk.refreshToken,
      expiresAt: onDisk.expiresAt,
    },
    onDisk.expiresAt
  );
}

// --- Compare-and-swap decisions (pure) -----------------------------------------

/** True when `expiresAt` lies beyond the expiry buffer. */
export function isFresh(
  expiresAt: number,
  now: number,
  bufferMs: number
): boolean {
  return expiresAt - now > bufferMs;
}

export type RotationDecision =
  | { action: "not-found" }
  | { action: "rotate"; refreshToken: string }
  | { action: "adopt" }
  | {
      action: "refuse";
      reason: "fingerprint-changed" | "token-fresh" | "expiry-unknown";
    };

/**
 * Issue #6997 (R9): what the idle backstop proved before it asked for this
 * rotation — the fingerprint of the token its cross-node check compared, and
 * the window it selected the account in (the expiry buffer, or the #4679 lead
 * for a locally-bound account).
 */
export interface ExpectedRotation {
  /** sha256 hex of the refresh token the cross-node check proved independent. */
  refreshFingerprint: string;
  /** The on-disk access token must expire within this many ms of now. */
  withinMs: number;
}

/**
 * What to do once the lock is held, given the refresh token the caller read
 * before waiting (`presented`) and the credentials now on disk:
 *  1. unreadable → `not-found`;
 *  2. the same token → rotate it;
 *  3. a different, fresh token → someone already rotated or re-logged in:
 *     adopt it, no OAuth call;
 *  4. a different token that is NOT fresh (e.g. a pre-fix binary seeded an
 *     expired head) → rotate the ON-DISK token.
 *
 * Issue #6997 (R9): with an `expected` rotation (the idle backstop's proven
 * cross-node paths), the on-disk token must be the one the check proved AND
 * still inside the window it was selected in, else `refuse` (no OAuth call, no
 * write). Cases 2 and 4 would otherwise rotate a token with no freshness test,
 * or a different token the check never compared. Callers that pass no
 * expectation (spawn-time recovery, force-refresh) keep cases 1-4 exactly.
 */
export function decideRotation(
  presented: string,
  onDisk: IsolatedClaudeAiOauth | null,
  now: number,
  expiryBufferMs: number,
  expected?: ExpectedRotation
): RotationDecision {
  if (!onDisk) return { action: "not-found" };
  if (expected) {
    if (
      refreshTokenFingerprint(onDisk.refreshToken) !==
      expected.refreshFingerprint
    ) {
      return { action: "refuse", reason: "fingerprint-changed" };
    }
    // A missing or non-numeric expiry cannot show the token is near expiry.
    if (!Number.isFinite(onDisk.expiresAt)) {
      return { action: "refuse", reason: "expiry-unknown" };
    }
    if (onDisk.expiresAt - now > expected.withinMs) {
      return { action: "refuse", reason: "token-fresh" };
    }
    return { action: "rotate", refreshToken: onDisk.refreshToken };
  }
  if (onDisk.refreshToken === presented) {
    return { action: "rotate", refreshToken: presented };
  }
  if (isFresh(onDisk.expiresAt, now, expiryBufferMs)) {
    return { action: "adopt" };
  }
  return { action: "rotate", refreshToken: onDisk.refreshToken };
}

/**
 * After a successful OAuth call: true when a late writer replaced the presented
 * token with a fresh head while the call was in flight, so the rotated pair
 * must NOT overwrite it.
 */
export function lateWriterWins(
  presented: string,
  onDiskNow: IsolatedClaudeAiOauth | null,
  now: number,
  expiryBufferMs: number
): boolean {
  return (
    onDiskNow !== null &&
    onDiskNow.refreshToken !== presented &&
    isFresh(onDiskNow.expiresAt, now, expiryBufferMs)
  );
}

/**
 * After a permanent rejection: flag the account only when the rejected token
 * is still the one on disk. If the file changed during the call (a login
 * write-through or a peer rotation landed), the rejected token is no longer the
 * account's token.
 */
export function rejectedTokenStillOnDisk(
  presented: string,
  onDiskNow: IsolatedClaudeAiOauth | null
): boolean {
  return onDiskNow !== null && onDiskNow.refreshToken === presented;
}

// --- Compare-and-swap rotation --------------------------------------------------

export interface RotatedPair {
  accessToken: string;
  refreshToken: string;
  /** Unix epoch ms. */
  expiresAt: number;
  /** Issue #6161 (R5): the response's `refresh_token_expires_in`, finite or null. */
  refreshTokenExpiresIn: number | null;
  /** Issue #6161 (R20): its non-secret log tag. */
  refreshTokenExpiresInTag: string;
}

/**
 * Issue #5058 (R7): a rotated pair this process holds in memory because the
 * pending write-back file could not be written either. Consumed in-process by
 * `TokenRefreshService`; it never enters a log line or a mapped outcome.
 */
export type HeldPair = PendingWriteBackEntry;

/**
 * Issue #5058 (ruling R3M): what became of a pair the caller held, decided by
 * that pair's own repair: `kept` (untouched, or its repair kept it), `written`
 * (the credentials file holds it now) or `given-up` (its repair dropped it).
 */
export type HeldPairFate =
  | { pair: HeldPair; fate: "kept" | "written" }
  | { pair: HeldPair; fate: "given-up"; why: string };

/**
 * Issue #5058 (ruling R3M): a rotation's report on held pairs, attached to
 * every outcome (a thrown one included) whenever a held pair is involved, so
 * the caller changes its hold from this and nothing else. `prior`: the fate of
 * `deps.held`. `next`: a pair this rotation refreshed and could neither write
 * nor park, to hold in place of any earlier one.
 */
export interface HeldPairReport {
  prior?: HeldPairFate;
  next?: HeldPair;
}

export type IsolatedRotationOutcome = (
  | { status: "success"; accessToken: string }
  | { status: "permanent"; detail: string; rejectedTokenFingerprint: string }
  /** `lockUnavailable` (#7554): the login's locks could not be taken; nothing was sent. */
  | { status: "transient"; detail: string; lockUnavailable?: true }
  | { status: "not-found" }
  /**
   * Issue #5058 (R4): OAuth consumed the presented token but the credentials
   * write did not land. The new pair is parked in the pending write-back file
   * (or held in memory: `held.next`); the next pass writes it back.
   */
  | { status: "unsaved"; detail: string }
) & { held?: HeldPairReport };

/** The store merge for a pair the credentials file now holds (a rotation's write). */
function rotatedPairMerge(
  current: StoredAccount,
  pair: Pick<
    IsolatedClaudeAiOauth,
    "accessToken" | "refreshToken" | "expiresAt"
  >,
  nowMs: number,
  expiresIn: number | null
): StoredAccount {
  return withRefreshDeadline(
    withIsolatedLineage(
      {
        ...withoutFailedTokenFingerprint(current),
        accessToken: pair.accessToken,
        refreshToken: pair.refreshToken,
        expiresAt: pair.expiresAt,
        lastRefreshedAt: nowMs,
        unrefreshable: false,
      },
      pair.expiresAt
    ),
    nowMs,
    expiresIn
  );
}

export interface IsolatedRotationDeps {
  accountUuid: string;
  /** The refresh token the caller read BEFORE taking the lock. */
  presentedRefreshToken: string;
  refreshFn: (refreshToken: string) => Promise<RotatedPair>;
  /** Classifies a `refreshFn` rejection as a permanent (`invalid_grant`-class) failure. */
  isPermanentError: (err: unknown) => boolean;
  /**
   * Read-merge-write onto THIS instance's store record for the account.
   * Issue #5058: resolves `false` when no record was written (a missing or
   * malformed record); `true` or nothing when it was.
   */
  mergeStore: (
    mergeFn: (current: StoredAccount) => StoredAccount
  ) => Promise<boolean | void>;
  now: () => number;
  expiryBufferMs: number;
  /**
   * Issue #6997 (R9): the idle backstop's proven expectation, re-checked under
   * the lock ({@link decideRotation}). Absent ⇒ today's compare-and-swap rules.
   */
  expected?: ExpectedRotation;
  /**
   * Issue #6800 (invariant I1): "is this refresh token the current ~/.claude
   * token?" — `hostChainQuarantine.sharesHostChain` in production. Required, so
   * no caller can forget the guard. It is passed in, not imported, because
   * `hostChainQuarantine.ts` imports this module.
   */
  sharesHostChain: (refreshToken: string) => Promise<boolean>;
  /** Test seam; production uses {@link CREDENTIAL_LOCK_BUDGETS}. */
  budgets?: CredentialLockBudgets;
  /** Test seam; production uses `NATIVE_LOCK_BUDGETS` (#5020). */
  nativeLockBudgets?: NativeLockBudgetSet;
  /** Test seams; production uses the real file helpers. */
  readCredentials?: (
    accountUuid: string
  ) => Promise<IsolatedClaudeAiOauth | null>;
  writeCredentials?: (
    accountUuid: string,
    oauth: IsolatedClaudeAiOauth
  ) => Promise<void>;
  /**
   * Issue #5058 (Task 6b): "begin" once the OAuth refresh has succeeded, "end"
   * once the credentials write and its store merge have settled, so the
   * daemon's shutdown can wait out a rotation that is past OAuth.
   */
  onPostOAuthWrite?: (phase: "begin" | "end") => void;
  /** Issue #5058 (R7): a pair this process holds in memory; repaired first. */
  held?: HeldPair;
  /**
   * Ruling R4M (RV1): the pair this process holds, read once the locks are
   * held; it takes the place of `held`, a copy taken before the wait.
   */
  heldNow?: () => HeldPair | undefined;
  /** Issue #5058 test seams for the post-refresh write and the pending file. */
  writeDeadlineMs?: number;
  writeClock?: () => number;
  writeSleep?: (ms: number) => Promise<void>;
  writeRotated?: (
    accountUuid: string,
    next: IsolatedClaudeAiOauth,
    opts: RotatedWriteOptions
  ) => Promise<RotatedWriteResult>;
  readPending?: (accountUuid: string) => Promise<PendingWriteBackRead>;
  writePending?: (
    accountUuid: string,
    entry: PendingWriteBackEntry
  ) => Promise<void>;
}

/** What a pending write-back repair did (#5058 R5). */
export type RepairResult = "repaired" | "dropped-moved-on" | "kept" | "none";

/** What one locked repair did, and why it dropped the pair (ruling R3M). */
export interface LockedRepair {
  result: RepairResult;
  why?: string;
}

/** What {@link repairPendingWriteBack} needs: a subset of the rotation's deps. */
export type RepairPendingDeps = Pick<
  IsolatedRotationDeps,
  | "accountUuid"
  | "sharesHostChain"
  | "mergeStore"
  | "now"
  | "expiryBufferMs"
  | "budgets"
  | "nativeLockBudgets"
  | "held"
  | "heldNow"
  | "readCredentials"
  | "writeDeadlineMs"
  | "writeClock"
  | "writeSleep"
  | "writeRotated"
  | "readPending"
> & {
  /** Ruling R4M (RV6): delete a pending file still malformed under the locks. */
  deleteMalformed?: boolean;
  /** Test seam for `.rotate.lock` in the repair entry (ruling R4M, RV3's row). */
  withRotateLock?: <T>(fn: () => Promise<T>) => Promise<T>;
};

/**
 * Issue #6997 PR 2 (RR1): an error that already names the rotation step it came
 * from, so a `transient` outcome says why.
 */
class RotationStepError extends Error {}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run one step of the locked rotation; a throw names the step (RR1). */
async function rotationStep<T>(
  step: string,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof RotationStepError) throw err;
    throw new RotationStepError(`${step}: ${errorText(err)}`);
  }
}

/**
 * One rotation of an account's shared credentials file, compare-and-swap under
 * {@link ROTATE_LOCK_NAME} (R4) and, inside it, native Claude Code's refresh lock
 * (#5020 R1): the read → decide → refresh → write body runs while no native
 * session of the account can refresh, so the two never present the same
 * refresh token, and a head native saved before the lock is adopted, not
 * rotated again. Never throws: a lock timeout (ours or native's) or a store
 * failure before the OAuth call maps to `transient`. #6997 PR 2 (RR1): that
 * outcome's detail names the step (`lock timeout`, `OAuth refresh`,
 * `store flag write`, `store adopt`) and is logged at warn here.
 * Issue #5058: once OAuth has succeeded, both locks are held until the file
 * holds the new pair (one deadline, {@link writeRotatedCredentials}); a write
 * that never lands returns `unsaved` with the pair parked in the pending
 * write-back file, and a store-mirror failure after a written file is a
 * `success` with a warning. A store-mirror failure beside a late writer's
 * ~/.claude chain is `unsaved` (the review's F2). A parked pair is written
 * back before anything presents a refresh token. Ruling R3M: every outcome
 * carries the held pair's own fate (`held`), a thrown one included.
 */
export async function rotateIsolatedCredentials(
  deps: IsolatedRotationDeps
): Promise<IsolatedRotationOutcome> {
  const uuid = deps.accountUuid;
  // Filled under the locks (ruling R4M): a call that never got them touched
  // no held pair.
  const heldReport: HeldPairReport = {};
  let locked = false;
  try {
    const outcome = await withAccountCredentialLock(
      uuid,
      ROTATE_LOCK_NAME,
      () =>
        withNativeRefreshLock(
          accountConfigDirFor(uuid),
          () => {
            locked = true;
            return rotateLocked(deps, heldReport);
          },
          (deps.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS).refresh
        ),
      deps.budgets
    );
    return withHeldReport(outcome, heldReport);
  } catch (err) {
    const detail =
      err instanceof FileLockTimeoutError
        ? `lock timeout: ${err.message}`
        : errorText(err);
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} → transient: ${detail}`
    );
    // A throw before the locks were held: they could not be taken (#7554).
    const lockUnavailable = locked ? undefined : true;
    const outcome = { status: "transient", detail, lockUnavailable } as const;
    return withHeldReport(outcome, heldReport);
  }
}

/** Issue #5058 (ruling R3M): attach the held-pair report when it says anything. */
function withHeldReport(
  outcome: IsolatedRotationOutcome,
  heldReport: HeldPairReport
): IsolatedRotationOutcome {
  return heldReport.prior || heldReport.next
    ? { ...outcome, held: heldReport }
    : outcome;
}

/** The post-refresh write's deadline options, from the deps' seams. */
export function writeOptsFor(
  deps: RepairPendingDeps
): Pick<
  RotatedWriteOptions,
  "deadlineMs" | "clock" | "sleep" | "nativeLockBudgets"
> {
  return {
    deadlineMs: deps.writeDeadlineMs ?? POST_REFRESH_WRITE_DEADLINE_MS,
    clock: deps.writeClock,
    sleep: deps.writeSleep,
    nativeLockBudgets: deps.nativeLockBudgets,
  };
}

/**
 * The rotation's writer. The pre-#5058 `writeCredentials` test seam still works:
 * one late-writer read, then one plain write.
 */
function rotationWriter(
  deps: IsolatedRotationDeps
): NonNullable<IsolatedRotationDeps["writeRotated"]> {
  if (deps.writeRotated) return deps.writeRotated;
  const legacy = deps.writeCredentials;
  if (!legacy) return writeRotatedCredentials;
  const read = deps.readCredentials ?? readIsolatedCredentials;
  return async (accountUuid, next, opts) => {
    const onDisk = await read(accountUuid);
    if (onDisk && opts.isLateWriter?.(onDisk)) {
      return { kind: "late-writer", onDisk };
    }
    try {
      await legacy(accountUuid, next);
      return { kind: "written", oauth: next };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      return { kind: "failed", error, attempts: 1 };
    }
  };
}

/**
 * The locked body of {@link rotateIsolatedCredentials}. Ruling R3M: it records
 * the held pair's fate in `heldReport` the moment that pair's own repair
 * decides it, and a pair to hold in its place, so a later throw keeps both.
 */
async function rotateLocked(
  deps: IsolatedRotationDeps,
  heldReport: HeldPairReport
): Promise<IsolatedRotationOutcome> {
  const uuid = deps.accountUuid;
  const read = deps.readCredentials ?? readIsolatedCredentials;
  const readPending = deps.readPending ?? readPendingWriteBack;

  // Issue #5058 (R5, R11): a parked pair is written back before anything here
  // can present a refresh token, and before the not-found return below (a file
  // native cleared reads as null).
  // Ruling R4M (RV1): the held pair is read now, under the locks; it stays
  // held until its own repair says otherwise.
  const heldPair = deps.heldNow ? deps.heldNow() : deps.held;
  if (heldPair) heldReport.prior = { pair: heldPair, fate: "kept" };
  const pending = await readPending(uuid);
  // The review's delta D1: while the pending file cannot be read, nothing is
  // written back, a pair held in memory neither. The file may name the on-disk
  // token; a held pair written now could be consumed by native and then written
  // back again later over a file native cleared.
  const parked =
    pending.kind === "entry"
      ? pending.entry
      : pending.kind === "unreadable"
        ? undefined
        : heldPair;
  let latest = pending;
  if (parked) {
    const repair = await repairPendingLocked(
      deps,
      parked,
      pending.kind === "entry"
    );
    if (heldPair && parked === heldPair) {
      heldReport.prior = heldFateOf(heldPair, repair);
    }
    const after = await readPending(uuid);
    latest = after;
    // A pending entry, or a held pair its repair kept or never touched.
    const still =
      after.kind === "entry"
        ? after.entry
        : heldReport.prior?.fate === "kept"
          ? heldReport.prior.pair
          : undefined;
    const onDiskAfter = await read(uuid);
    if (
      still &&
      onDiskAfter &&
      refreshTokenFingerprint(onDiskAfter.refreshToken) ===
        still.fromFingerprint
    ) {
      // The file still holds the consumed token: presenting it would be
      // rejected and flag the account (the review's HIGH finding F1).
      const detail = `pending write-back not yet repaired (${repair.result})`;
      logger.warn(
        `[TOKEN_REFRESH] isolated rotation for ${uuid} → unsaved: ${detail}; no OAuth call (#5058)`
      );
      return { status: "unsaved", detail };
    }
  }
  // The review's F1: a pending file that cannot be read may name the on-disk
  // token as consumed. It blocks until it can be read; the daemon pass reports it.
  if (latest.kind === "unreadable") {
    const detail = `pending write-back unreadable (${latest.detail})`;
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} → unsaved: ${detail}; no OAuth call (#5058)`
    );
    return { status: "unsaved", detail };
  }

  const onDisk = await read(uuid);
  const decision = decideRotation(
    deps.presentedRefreshToken,
    onDisk,
    deps.now(),
    deps.expiryBufferMs,
    deps.expected
  );
  if (decision.action === "not-found" || !onDisk) {
    logger.warn(
      `[TOKEN_REFRESH] forceRefreshIsolated: no readable isolated credentials for ${uuid}`
    );
    return { status: "not-found" };
  }
  // Issue #6997 (R9): the token on disk is not the one the cross-node check
  // proved, or it is no longer near expiry. No OAuth call, no write.
  if (decision.action === "refuse") {
    const detail =
      decision.reason === "fingerprint-changed"
        ? "the token on disk is not the one the cross-node check proved"
        : decision.reason === "expiry-unknown"
          ? "the token on disk has no readable expiry"
          : "the token on disk is no longer near expiry";
    logger.info(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} refused under the lock: ${detail} (#6997); no OAuth call`
    );
    return { status: "transient", detail: `rotation refused: ${detail}` };
  }
  // Issue #6800 (Task 1b): checked after the locked read, so a shared chain an
  // older daemon wrote while this caller waited for the lock is still refused:
  // no adopt, no OAuth call, no flag (the shared-chain detector owns flagging).
  if (await deps.sharesHostChain(onDisk.refreshToken)) {
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} refused: the file holds the ~/.claude login chain (#6800); no OAuth call`
    );
    return {
      status: "transient",
      detail: "isolated credentials share the ~/.claude login chain",
    };
  }
  if (decision.action === "adopt") {
    return await adoptOnDisk(deps, onDisk);
  }

  // Issue #7554 (LK14): a leftover save lock that holds a file blocks every save
  // of this login until the leftover pass has removed it, so nothing is sent now
  // and the next try comes later.
  if (
    saveLockBlocked(
      join(accountConfigDirFor(uuid), NATIVE_STORAGE_WRITE_LOCK_NAME),
      (deps.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS).storageWrite.staleMs
    )
  ) {
    const detail = "the login's save lock is blocked";
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} refused: ${detail} (#7554); no OAuth call`
    );
    return { status: "transient", detail, lockUnavailable: true };
  }

  const presented = decision.refreshToken;
  let rotated: RotatedPair;
  try {
    rotated = await deps.refreshFn(presented);
  } catch (err) {
    if (!deps.isPermanentError(err)) {
      throw new RotationStepError(`OAuth refresh: ${errorText(err)}`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    const onDiskNow = await read(uuid);
    if (!rejectedTokenStillOnDisk(presented, onDiskNow)) {
      logger.warn(
        `[TOKEN_REFRESH] isolated rotation for ${uuid} was rejected (${detail}), but the credentials file changed during the call; not flagged`
      );
      return {
        status: "transient",
        detail: `rejected token superseded on disk (${detail})`,
      };
    }
    const fingerprint = refreshTokenFingerprint(presented);
    // #6801: first flag wins — the death time is evaluated against the record
    // read under the store lock.
    await rotationStep(`store flag write (rejected: ${detail})`, () =>
      deps.mergeStore(current =>
        withUnrefreshableFlag(current, { fingerprint }, deps.now())
      )
    );
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid} permanently rejected (${detail}); marked unrefreshable (failed token ${fingerprint.slice(0, 8)})`
    );
    return {
      status: "permanent",
      detail,
      rejectedTokenFingerprint: fingerprint,
    };
  }

  // Issue #5058 (R3): the server has consumed `presented`; park the new pair at
  // once. The parked object is the exact object to write: the locked read's
  // fields (scopes, subscriptionType, rateLimitTier, native's own) with the new
  // pair and the deadline by Claude Code's refresh rule, never `loginEnded`.
  deps.onPostOAuthWrite?.("begin");
  try {
    const { loginEnded: _ended, ...kept } = onDisk;
    const entry: PendingWriteBackEntry = {
      version: 1,
      accountUuid: uuid,
      fromFingerprint: refreshTokenFingerprint(presented),
      toFingerprint: refreshTokenFingerprint(rotated.refreshToken),
      writtenAt: (deps.writeClock ?? Date.now)(),
      claudeAiOauth: withRefreshDeadline(
        {
          ...kept,
          accessToken: rotated.accessToken,
          refreshToken: rotated.refreshToken,
          expiresAt: rotated.expiresAt,
        },
        deps.now(),
        rotated.refreshTokenExpiresIn
      ),
      refreshTokenExpiresIn: rotated.refreshTokenExpiresIn,
      refreshTokenExpiresInTag: rotated.refreshTokenExpiresInTag,
    };
    let held: HeldPair | undefined;
    try {
      await (deps.writePending ?? writePendingWriteBack)(uuid, entry);
    } catch (err) {
      held = entry;
      logger.warn(
        `[TOKEN_REFRESH] isolated rotation for ${uuid}: could not park the new pair (${errorText(err)}); holding it in memory (#5058)`
      );
    }
    const outcome = await writeAfterOAuth(
      deps,
      presented,
      rotated,
      entry,
      held
    );
    // Ruling R3M: a pair that is neither written nor parked is held instead.
    if (outcome.status === "unsaved" && held) heldReport.next = held;
    return outcome;
  } finally {
    deps.onPostOAuthWrite?.("end");
  }
}

/**
 * Issue #5058 (R1, R2, R4, R9): the credentials write after a successful OAuth
 * call, the late-writer decision made under native's storage-write lock, and
 * what each result does with the pending write-back file.
 */
async function writeAfterOAuth(
  deps: IsolatedRotationDeps,
  presented: string,
  rotated: RotatedPair,
  entry: PendingWriteBackEntry,
  held: HeldPair | undefined
): Promise<IsolatedRotationOutcome> {
  const uuid = deps.accountUuid;
  const result = await rotationWriter(deps)(uuid, entry.claudeAiOauth, {
    ...writeOptsFor(deps),
    writer: "rotation",
    isLateWriter: onDisk =>
      lateWriterWins(presented, onDisk, deps.now(), deps.expiryBufferMs),
  });
  if (result.kind === "late-writer") {
    if (await deps.sharesHostChain(result.onDisk.refreshToken)) {
      // Issue #6800 (Task 1b): the late writer put the ~/.claude chain in the
      // file. Never adopt it. The pair just rotated is this account's own,
      // independent chain, so keep it in the store (the file is left for the
      // detector to move aside; the next spawn re-seeds it from the store).
      // #5058 (R13): the pending file goes only once that merge applied.
      let failure: string | undefined;
      try {
        const wrote = await deps.mergeStore(current =>
          rotatedPairMerge(
            current,
            rotated,
            deps.now(),
            rotated.refreshTokenExpiresIn
          )
        );
        if (wrote === false) failure = "the store merge wrote no record";
      } catch (err) {
        failure = errorText(err);
      }
      if (failure !== undefined) {
        // The review's F2: the pair is in neither the file nor the store.
        return unsavedBesideHostChain(deps, entry, held, failure);
      }
      await deletePendingWriteBack(uuid);
      logRotationValue(uuid, rotated.refreshTokenExpiresInTag, deps.now());
      logger.warn(
        `[TOKEN_REFRESH] isolated rotation for ${uuid}: a late writer put the ~/.claude login chain in the file (#6800); kept the rotated pair in the store only`
      );
      return {
        status: "transient",
        detail: "a late writer put the ~/.claude login chain in the file",
      };
    }
    const adopted = await adoptOnDisk(deps, result.onDisk);
    await deletePendingWriteBack(uuid);
    return adopted;
  }
  if (result.kind === "written") {
    await deletePendingWriteBack(uuid);
    // Mirror into the store and clear the flag (this token demonstrably
    // works). #5058 (R9): the file holds the pair, so a failure here is a
    // warning; the daemon mirror catches the store up.
    try {
      const wrote = await rotationStep("store mirror", () =>
        deps.mergeStore(current =>
          rotatedPairMerge(
            current,
            rotated,
            deps.now(),
            rotated.refreshTokenExpiresIn
          )
        )
      );
      if (wrote === false) {
        logger.warn(
          `[TOKEN_REFRESH] isolated rotation for ${uuid}: the credentials file holds the new pair, but the store merge wrote no record; the mirror catches the store up (#5058)`
        );
      }
    } catch (err) {
      logger.warn(
        `[TOKEN_REFRESH] isolated rotation for ${uuid}: the credentials file holds the new pair, but ${errorText(err)}; the mirror catches the store up (#5058)`
      );
    }
    logRotationValue(uuid, rotated.refreshTokenExpiresInTag, deps.now());
    // Byte-stable: this line means a real OAuth rotation that is on disk — the
    // #4423 soak attributes every one of them.
    logger.info(
      `[TOKEN_REFRESH] forceRefreshIsolated: rotated isolated token for ${uuid}`
    );
    return { status: "success", accessToken: rotated.accessToken };
  }
  const error =
    result.kind === "failed" ? result.error : new Error(result.reason);
  return await unsavedAfterOAuth(deps, entry, held, error);
}

/**
 * Issue #5058 (review F2): a late writer put the ~/.claude chain in the file and
 * the store merge of the rotated pair failed, so the pair is only parked (or
 * held). Keep it, log at error with fingerprints only, report it, and return
 * `unsaved`; the caller holds a held pair (ruling R3M), so it is never dropped
 * silently.
 */
function unsavedBesideHostChain(
  deps: IsolatedRotationDeps,
  entry: PendingWriteBackEntry,
  held: HeldPair | undefined,
  failure: string
): IsolatedRotationOutcome {
  const uuid = deps.accountUuid;
  const to8 = entry.toFingerprint.slice(0, 8);
  const where = held ? "this process's memory" : "the pending file";
  const message = `[TOKEN_REFRESH] isolated rotation for ${uuid} → unsaved: a late writer put the ~/.claude login chain in the file (#6800) and the store merge failed (${failure}); new pair refresh=${to8} kept in ${where} (#5058)`;
  logger.error(message);
  logger.reportError({
    message,
    category: "accounts",
    severity: "error",
    context: JSON.stringify({ accountUuid: uuid, to: to8, where }),
  });
  return { status: "unsaved", detail: `store mirror: ${failure}` };
}

/**
 * Issue #5058 (R4): the write never landed. Keep the pending file, copy the
 * pair into this instance's store (best effort, no lineage advance, only over
 * the consumed token: RR1), log at error with fingerprints only, report it, and
 * return `unsaved`.
 */
async function unsavedAfterOAuth(
  deps: IsolatedRotationDeps,
  entry: PendingWriteBackEntry,
  held: HeldPair | undefined,
  error: Error
): Promise<IsolatedRotationOutcome> {
  const uuid = deps.accountUuid;
  let inStore = false;
  try {
    inStore =
      (await rotationStep("store fallback", () =>
        mergeParkedPair(deps.mergeStore, parkedPairOf(entry), deps.now(), {
          lineage: false,
        })
      )) === "applied";
  } catch (err) {
    logger.warn(
      `[TOKEN_REFRESH] isolated rotation for ${uuid}: ${errorText(err)} (#5058)`
    );
  }
  logRotationValue(
    uuid,
    entry.refreshTokenExpiresInTag ?? "absent",
    deps.now()
  );
  const from8 = entry.fromFingerprint.slice(0, 8);
  const to8 = entry.toFingerprint.slice(0, 8);
  const where = [held ? "this process's memory" : "the pending file"]
    .concat(inStore ? ["the store"] : [])
    .join(" and ");
  // The review's F7: a pair held in memory dies with this process (a session
  // wrapper's service ends with its call), so only a parked pair is promised
  // to the next pass.
  const next = held
    ? "lost if this process ends before a write lands"
    : "next pass writes it back";
  const message = `[TOKEN_REFRESH] isolated rotation for ${uuid} → unsaved: the credentials write failed after OAuth consumed refresh=${from8}; new pair refresh=${to8} kept in ${where}; ${next} (#5058)`;
  logger.error(message);
  logger.reportError({
    message,
    category: "accounts",
    severity: "error",
    context: JSON.stringify({ accountUuid: uuid, from: from8, to: to8, where }),
  });
  return { status: "unsaved", detail: `credentials write: ${error.message}` };
}

/**
 * Case 3 of {@link decideRotation} (and a late writer after a rotation): mirror
 * the on-disk triple into this instance's store without an OAuth call. The
 * `unrefreshable` flag follows Task 6's rule — it clears only when it records a
 * different failed token — rather than being cleared outright.
 */
async function adoptOnDisk(
  deps: IsolatedRotationDeps,
  onDisk: IsolatedClaudeAiOauth
): Promise<IsolatedRotationOutcome> {
  await rotationStep("store adopt", () =>
    deps.mergeStore(current => adoptPairIntoStore(current, onDisk))
  );
  logger.info(
    `[TOKEN_REFRESH] forceRefreshIsolated: adopted the on-disk credentials for ${deps.accountUuid} — another writer already rotated (no OAuth call)`
  );
  return { status: "success", accessToken: onDisk.accessToken };
}
