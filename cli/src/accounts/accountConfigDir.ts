// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  isDeadlineDisproved,
  isPlausibleDeadline,
  keepKnownPlan,
  parseSignInMarker,
  SIGN_IN_MARKER_FILE,
  type StoredAccount,
} from "@hapi/protocol/accounts";
import {
  REPAIRABLE_FILE_DIMS,
  USER_SCOPE_CONFIG_DIMS,
} from "@hapi/protocol/accountConfigDims";
import { configuration } from "@/configuration";
import { logger } from "@/ui/logger";
import { InvalidAccountUuidError, UUID_REGEX } from "@/accounts/accountStore";
import {
  NATIVE_LOCK_BUDGETS,
  postRefreshStorageWriteAttempt,
  withNativeRefreshLock,
  withNativeStorageWriteLock,
  type NativeLockBudgetSet,
} from "@/accounts/nativeCredentialLock";
import { FileLockTimeoutError, withFileLock } from "@/utils/fileLock";

/**
 * Per-account isolated config dirs (issue #1551 — the #1546 Path A true-fix).
 *
 * Hapimatic binds one Anthropic account per session. The original mechanism
 * (#1446) injected `CLAUDE_CODE_OAUTH_TOKEN` into the native `claude` child,
 * which BYPASSES Claude Code's own auto-refresh — so Hapimatic had to own
 * refresh, and an account's stored refresh token froze and got revoked
 * server-side once it stopped being the host login (#1546 Tier-1: rotating
 * refresh tokens with per-account revocation), producing `HTTP 400 invalid_grant`.
 *
 * This module gives each account its own config dir at
 * `<accountConfigsDir>/<uuid>/` holding `.credentials.json` (tokens) and
 * `.claude.json` (identity). A native `claude` spawned with
 * `CLAUDE_CONFIG_DIR=<that-dir>` reads AND rotates the account's token there
 * (native `utils/secureStorage/plainTextStorage.ts` → `getClaudeConfigHomeDir()`
 * on Linux), making native Claude Code the SOLE owner/rotator per account.
 * Since #6800 that includes the account `~/.claude.json` names. Because
 * revocation is per-account, isolated accounts never cross-kill.
 *
 * Security: `accountUuid` becomes a path component, so every public function
 * gates it through {@link UUID_REGEX} before any `join` (path-traversal
 * defense, reused from `accountStore.ts`). Token VALUES never reach the logger.
 */

/**
 * The `claudeAiOauth` slice native Claude Code reads from `.credentials.json`.
 * Field set mirrors the host's `~/.claude/.credentials.json` `claudeAiOauth`
 * exactly (accessToken, refreshToken, expiresAt, scopes, subscriptionType,
 * rateLimitTier). `mcpOAuth` is intentionally NEVER written (parity with
 * retired credentials watcher's R8, #1449).
 */
export interface IsolatedClaudeAiOauth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  subscriptionType: string;
  rateLimitTier: string;
  /**
   * Issue #6161: the login's sign-in deadline (epoch ms), which native Claude
   * Code writes at its own sign-in and keeps on a refresh. Hapimatic's seed
   * writes it from the store record (when plausible and not disproved), its
   * sign-in writes it, and a Hapimatic rotation never moves it later.
   */
  refreshTokenExpiresAt?: number;
  /**
   * Issue #6161: native's dead-login marker (`"time_limit"` for the server's
   * "Refresh token expired"). Typed for readers; Hapimatic never writes it.
   */
  loginEnded?: string;
}

/** Shape of the isolated `.credentials.json` file native reads on Linux. */
interface IsolatedCredentialsFile {
  claudeAiOauth?: IsolatedClaudeAiOauth;
}

/**
 * Absolute path to an account's isolated config dir. Gates `accountUuid`
 * through {@link UUID_REGEX} first (it becomes a directory name).
 */
export function accountConfigDirFor(accountUuid: string): string {
  if (!UUID_REGEX.test(accountUuid)) {
    throw new InvalidAccountUuidError(accountUuid);
  }
  return join(configuration.accountConfigsDir, accountUuid);
}

/** Path to the isolated `.credentials.json` for an account. */
function isolatedCredentialsPath(accountUuid: string): string {
  return join(accountConfigDirFor(accountUuid), ".credentials.json");
}

/**
 * Issue #5058 (ruling A1): the machine-global pending write-back file. A
 * rotation parks its new pair here the moment OAuth succeeds, and deletes it
 * once the credentials file holds the pair. Every Hapimatic presenter repairs
 * the credentials file from it before presenting a refresh token.
 */
export const PENDING_WRITE_BACK_FILE = ".credentials.json.pending-writeback";

function pendingWriteBackPath(accountUuid: string): string {
  return join(accountConfigDirFor(accountUuid), PENDING_WRITE_BACK_FILE);
}

/**
 * Path to the isolated `.claude.json` (identity) for an account.
 *
 * Exported (issue #2364) so the spawn-time HAPI scrub
 * ({@link scrubHapiFromDisabledMcps}) can target the SAME file Claude Code reads
 * under `CLAUDE_CONFIG_DIR` account binding — reuse this single-source helper
 * rather than re-joining the path. Gates `accountUuid` through {@link UUID_REGEX}
 * via {@link accountConfigDirFor}.
 */
export function isolatedConfigPath(accountUuid: string): string {
  return join(accountConfigDirFor(accountUuid), ".claude.json");
}

/**
 * True when the account already has an isolated config dir that native Claude
 * Code owns (i.e. its `.credentials.json` exists). The presence of this file is
 * the single-owner signal: once present, native owns rotation and Hapimatic
 * MUST NOT overwrite it (except spawn-time recovery's `overwrite:true` re-seed
 * from a fresher store head, `isolatedSnapshotRecovery.ts`).
 */
export async function hasIsolatedConfigDir(
  accountUuid: string
): Promise<boolean> {
  try {
    await readFile(isolatedCredentialsPath(accountUuid), "utf-8");
    return true;
  } catch {
    return false;
  }
}

/**
 * Cache for the enumerated instance-home list used by
 * {@link isIsolatedAccountAnywhere}. The scheduler calls the predicate once per
 * account per tick; re-scanning the home dir for every account would put a
 * readdir on a hot path (non-trivial on CIFS-hosted homes). 30s TTL — instance
 * homes appear/disappear on worktree create/delete, which is minutes-scale.
 */
let instanceHomesCache: { homes: string[]; at: number } | null = null;
const INSTANCE_HOMES_CACHE_TTL_MS = 30_000;

/**
 * True when the account is isolated ANYWHERE this machine's schedulers must
 * respect — so Hapimatic's `TokenRefreshService` defers rotation to native.
 *
 * Issue #1643 (KD-6 Option A — STAGED retirement): this predicate is now
 * SHARED-FIRST. {@link hasIsolatedConfigDir} checks
 * `configuration.accountConfigsDir`, which post-#1643 is the machine-global
 * SHARED base (`~/.config/hapimatic/account-configs`) — so once the account is
 * migrated to the shared dir, the FIRST check returns true and the single shared
 * dir is the one owner. The subsequent `~/.hapimatic-*` instance-home scan is a
 * TRANSITIONAL deprecation-window fallback (R6): during a rolling deployment an
 * un-upgraded sibling instance on the old binary still rotates its OWN
 * per-instance `~/.hapimatic-<instance>/account-configs/<uuid>` dir, so this scan must
 * keep deferring on a legacy-dir-only holder until the migration sweep (#1643
 * Task 9) confirms zero legacy dirs. AFTER the sweep, this whole machine-global
 * scan can be retired and the predicate collapses to {@link hasIsolatedConfigDir}
 * (the single shared dir makes the cross-instance race structurally impossible).
 * Under the `HAPI_ACCOUNT_CONFIG_SHARED=0` kill-switch, `hasIsolatedConfigDir`
 * reverts to checking this instance's `<HAPI_HOME>/account-configs` and the scan
 * stays load-bearing — i.e. exact pre-#1643 (#1635 machine-global) behavior.
 *
 * Issue #1635 (R2) — original machine-global rationale: every instance's isolated
 * dir + store copy shared ONE Anthropic refresh-token family per account. The
 * pre-#1635 LOCAL deferral let a sibling instance's `TokenRefreshService`
 * proactively rotate a family this instance had isolated, superseding (and
 * server-side revoking) the isolated snapshot — the #1635 401-on-spawn. Deferral
 * must therefore cover every holder: if anyone isolates the account, NO scheduler
 * rotates it. #1643 makes "every holder" converge on ONE shared dir.
 *
 * Over-deferral is BENIGN: an orphaned/trashed instance's leftover dir makes
 * every scheduler defer, so the token drifts to natural expiry — which the
 * spawn-time recovery path (`isolatedSnapshotRecovery.ts`, #1635 R1) self-heals
 * at the next spawn. The inverse failure (under-deferral → live revocation
 * race) is the one that must never happen.
 *
 * Cross-MACHINE residual (documented, out of scope): the family is an Anthropic
 * server-side construct; the same account live on two machines (rp1 vs rp2/sl7)
 * cannot be coordinated by any filesystem check. See issue #1635 KD-5.
 *
 * Enumeration is prefix-bound (`.hapimatic-*` directly under the home dir) —
 * never a generic glob. The `opts.homeDir` seam exists for tests; passing it
 * bypasses the cache so fixtures never leak across tests.
 */
export async function isIsolatedAccountAnywhere(
  accountUuid: string,
  opts: { homeDir?: string } = {}
): Promise<boolean> {
  if (!UUID_REGEX.test(accountUuid)) {
    throw new InvalidAccountUuidError(accountUuid);
  }

  // Shared dir first (#1643) — cheap; this is the single machine-global owner
  // once migrated. Under the kill-switch it is this instance's per-instance dir.
  if (await hasIsolatedConfigDir(accountUuid)) return true;

  // Transitional legacy fallback (#1643 R6): scan sibling ~/.hapimatic-*
  // per-instance dirs for an un-migrated holder. Removable post-sweep (Task 9).
  const paths = await isolatedCredentialPathsAnywhere(accountUuid, opts);
  for (const path of paths.slice(1)) {
    try {
      await readFile(path, "utf-8");
      return true;
    } catch {
      // not isolated in this instance — keep scanning
    }
  }
  return false;
}

/**
 * The `~/.hapimatic-*` instance homes directly under the home dir
 * (prefix-bound, never a generic glob), cached for
 * {@link INSTANCE_HOMES_CACHE_TTL_MS}. Passing `opts.homeDir` (a test seam)
 * bypasses the cache so fixtures never leak across tests. Never throws: an
 * unreadable home dir yields an empty list.
 */
export async function listInstanceHomes(
  opts: { homeDir?: string } = {}
): Promise<string[]> {
  const home = opts.homeDir ?? homedir();
  const cacheable = opts.homeDir === undefined;
  if (
    cacheable &&
    instanceHomesCache &&
    Date.now() - instanceHomesCache.at < INSTANCE_HOMES_CACHE_TTL_MS
  ) {
    return instanceHomesCache.homes;
  }
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  const homes = entries
    .filter(e => e.isDirectory() && e.name.startsWith(".hapimatic-"))
    .map(e => join(home, e.name));
  if (cacheable) {
    instanceHomesCache = { homes, at: Date.now() };
  }
  return homes;
}

/**
 * Every path where an account's isolated `.credentials.json` can live on this
 * machine: the machine-global folder first, then each legacy per-instance
 * `~/.hapimatic-*\/account-configs/<uuid>/.credentials.json` (the same
 * enumeration {@link isIsolatedAccountAnywhere} uses), without duplicates. The
 * paths are not checked for existence. Gates `accountUuid` through
 * {@link UUID_REGEX} first (it becomes a directory name). Used by the #6800
 * shared-chain detector.
 */
export async function isolatedCredentialPathsAnywhere(
  accountUuid: string,
  opts: { homeDir?: string } = {}
): Promise<string[]> {
  const shared = isolatedCredentialsPath(accountUuid);
  const paths = [shared];
  for (const instanceHome of await listInstanceHomes(opts)) {
    const legacy = join(
      instanceHome,
      "account-configs",
      accountUuid,
      ".credentials.json"
    );
    if (!paths.includes(legacy)) paths.push(legacy);
  }
  return paths;
}

/**
 * Atomic 0600 write (tmp + chmod + rename) — mirrors `accountStore.put`. A
 * failed write or rename unlinks its temp file before rethrowing (#5058), so a
 * retry loop never leaves token-bearing temp files behind.
 */
async function atomicWrite600(path: string, body: string): Promise<void> {
  const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await writeFile(tmpPath, body, { mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Issue #5020 (R7): one line per Hapimatic write of an isolated credentials
 * file, so a soak can attribute every chain change. Carries the writer, the
 * account, the first 8 hex of the refresh token's SHA-256 (the
 * `refreshTokenFingerprint` digest) and the expiry — never a token value.
 */
function logIsolatedWrite(
  writer: string,
  accountUuid: string,
  refreshToken: string,
  expiresAt: number
): void {
  const fp = createHash("sha256")
    .update(refreshToken)
    .digest("hex")
    .slice(0, 8);
  const exp =
    Number.isFinite(expiresAt) && expiresAt > 0
      ? new Date(expiresAt).toISOString()
      : String(expiresAt);
  logger.info(
    `[ISOLATED_WRITE] writer=${writer} uuid=${accountUuid} refresh=${fp} expiresAt=${exp}`
  );
}

/**
 * User-scope config dimensions Claude Code reads off `CLAUDE_CONFIG_DIR`
 * (issue #1562). #1551 isolated a non-host session's config root but only seeded
 * `.claude.json` + `.credentials.json`, orphaning everything else — custom skills,
 * commands, agents, plugins, user `CLAUDE.md` (+ `@`-includes), `rules/`,
 * `settings.json` (hooks + permissions), and session transcripts (`projects/`).
 * {@link provisionUserScopeConfigDir} restores them by symlinking each dim back to
 * the host `~/.claude`.
 *
 * `.claude.json` and `.credentials.json` are deliberately ABSENT from this list:
 * native writes the bound account's identity + rotated token to them, so they stay
 * real per-account files (symlinking `.claude.json` would overwrite the host's
 * `oauthAccount` — catastrophic).
 *
 * The list itself + its per-dimension host-path mapping live in
 * `@hapi/protocol/accountConfigDims` (#3246), so this bridge AND the server-side
 * post-import visibility probe (`server/src/porter/visibilityProbe.ts`) import ONE
 * authority — a divergence would silently misclassify a dimension. Re-exported here
 * for API stability (imported at the top of this file for the loop below).
 */
export { USER_SCOPE_CONFIG_DIMS };

/** Per-dimension outcome of {@link provisionUserScopeConfigDir}. */
export interface ProvisionResult {
  /** Dims now correctly symlinked (created, re-pointed, or already correct). */
  linked: string[];
  /** Dims skipped because the host source does not exist (legitimate absence). */
  skipped: string[];
  /**
   * Dims left untouched because `$CONFIG/<dim>` is a real file/dir (or a
   * wrong-target symlink), not the host symlink. Caller should fall back to the
   * env-token path — native would otherwise read stale/wrong data for that
   * dimension (e.g. a stale real `projects` orphaning transcripts; #1574).
   */
  conflicts: string[];
  /** Dims that hit a real filesystem error (caller should fall back). */
  failed: string[];
  /**
   * Dims whose real regular file was byte-identical to the host source and was
   * replaced by the managed symlink (#4681). Also counted in `linked`.
   */
  repaired: string[];
}

/**
 * True when `dst` is a regular file at a repairable file dim whose bytes equal the
 * host source `src` (followed through links). Such a file is a stray copy — e.g. the
 * result of `sed -i` on the managed symlink (#4681) — so replacing it loses nothing.
 */
async function isByteIdenticalCopy(
  dim: string,
  src: string,
  dst: string
): Promise<boolean> {
  if (!(REPAIRABLE_FILE_DIMS as readonly string[]).includes(dim)) return false;
  if (!(await stat(src)).isFile()) return false;
  const [copy, host] = await Promise.all([readFile(dst), readFile(src)]);
  return copy.equals(host);
}

/**
 * Symlink the host's user-scope config dimensions into an isolated account config
 * dir (issue #1562 — the durable fix that lets #1551 isolation be safely
 * re-enabled). Idempotent; safe to run on EVERY spawn.
 *
 * Per-dim semantics:
 *  - host source absent → `skipped` (no error, no broken link — R2).
 *  - `$CONFIG/<dim>` absent → create the symlink (`linked`).
 *  - `$CONFIG/<dim>` already a symlink to the host source → no-op (`linked`).
 *  - `$CONFIG/<dim>` a symlink to the WRONG target → re-point (`linked`).
 *  - `$CONFIG/<dim>` a REAL regular file at a repairable file dim (`CLAUDE.md`,
 *    `settings.json`) whose bytes equal the host source → a stray copy (e.g. `sed -i`
 *    renamed a temp file over the link, #4681); replace it with the symlink
 *    (`linked` + `repaired`). Nothing is lost because the bytes are identical.
 *  - `$CONFIG/<dim>` any other REAL file/dir → never clobber user data; log + `conflicts` (R3).
 *  - a real FS error on any dim → `failed` (the caller returns null → env-token
 *    fallback per the Fallback Preservation Rule — R5).
 *
 * Throws ONLY when `configDir` is not under {@link configuration.accountConfigsDir}
 * (a mis-call guard — provisioning must never touch paths outside the isolated root).
 */
export async function provisionUserScopeConfigDir(
  configDir: string,
  opts: { hostClaudeDir?: string } = {}
): Promise<ProvisionResult> {
  const result: ProvisionResult = {
    linked: [],
    skipped: [],
    conflicts: [],
    failed: [],
    repaired: [],
  };

  // Mis-call / traversal guard: only ever provision INSIDE the account-configs root.
  const root = configuration.accountConfigsDir;
  if (configDir !== root && !configDir.startsWith(`${root}/`)) {
    throw new Error(
      `provisionUserScopeConfigDir refusing to operate outside accountConfigsDir: ${configDir}`
    );
  }

  const hostClaudeDir = opts.hostClaudeDir ?? join(homedir(), ".claude");
  await mkdir(configDir, { recursive: true, mode: 0o700 });

  for (const dim of USER_SCOPE_CONFIG_DIMS) {
    const src = join(hostClaudeDir, dim);
    const dst = join(configDir, dim);
    try {
      // Host source must exist; a legitimately-absent dim is skipped cleanly (R2).
      const srcExists = await lstat(src).then(
        () => true,
        () => false
      );
      if (!srcExists) {
        result.skipped.push(dim);
        continue;
      }

      const existing = await lstat(dst).then(
        s => s,
        () => null
      );

      if (existing === null) {
        try {
          await symlink(src, dst);
          result.linked.push(dim);
        } catch (err) {
          // Concurrent-spawn race: another session created the link first.
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            const tgt = await readlink(dst).catch(() => null);
            if (tgt === src) result.linked.push(dim);
            else result.conflicts.push(dim);
          } else {
            throw err;
          }
        }
      } else if (existing.isSymbolicLink()) {
        const tgt = await readlink(dst).catch(() => null);
        if (tgt === src) {
          result.linked.push(dim); // already correct — idempotent no-op
        } else {
          await unlink(dst);
          await symlink(src, dst);
          result.linked.push(dim); // re-pointed a stale/wrong symlink
        }
      } else if (
        existing.isFile() &&
        (await isByteIdenticalCopy(dim, src, dst))
      ) {
        // #4681: a regular file byte-identical to the host source is a stray copy
        // of the managed link (an in-place editor renamed a temp file over it).
        // Replace it with the link; the identical bytes mean nothing is lost.
        await unlink(dst);
        try {
          await symlink(src, dst);
        } catch (err) {
          // Concurrent-spawn race: another session restored the link first.
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          const tgt = await readlink(dst).catch(() => null);
          if (tgt !== src) {
            result.conflicts.push(dim);
            continue;
          }
        }
        logger.warn(
          `[ACCOUNT_CONFIG_DIR] repaired ${dim} at ${dst}: a regular file byte-identical to ${src} replaced the managed symlink; restored the symlink`
        );
        result.linked.push(dim);
        result.repaired.push(dim);
      } else {
        // dst exists as a REAL file/dir that is not a byte-identical copy — never
        // clobber user data (R3).
        logger.warn(
          `[ACCOUNT_CONFIG_DIR] refusing to clobber real ${dim} at ${dst} (content differs from ${src}, or not a regular file); replace it with a symlink to ${src} to restore isolation. Do NOT delete the account dir: it holds the account's credentials.`
        );
        result.conflicts.push(dim);
      }
    } catch (err) {
      result.failed.push(dim);
      logger.warn(
        `[ACCOUNT_CONFIG_DIR] provisioning ${dim} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  logger.debug(
    `[ACCOUNT_CONFIG_DIR] provisioned ${configDir}: linked=${result.linked.length} skipped=${result.skipped.length} conflicts=${result.conflicts.length} failed=${result.failed.length}`
  );
  return result;
}

/** A settings file's text as an object. Throws when it is none. */
function parseSettings(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || !parsed || Array.isArray(parsed)) {
    throw new TypeError("not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** The `oauthAccount` a settings file of `account` carries. */
function identityOf(account: StoredAccount): Record<string, unknown> {
  return {
    accountUuid: account.accountUuid,
    emailAddress: account.emailAddress,
    organizationUuid: account.organizationUuid,
    organizationName: account.organizationName,
    displayName: account.displayName,
    billingType: account.billingType,
  };
}

/**
 * Build the isolated `.claude.json` for a bound account (#1551 patch) whose
 * folder has no settings file that can be read; one that can is kept
 * ({@link settleSettingsFile}, #8053).
 *
 * A non-host session's `claude` reads its ENTIRE config — `mcpServers`,
 * `projects`/trust, `numStartups`, onboarding flags — from
 * `$CLAUDE_CONFIG_DIR/.claude.json`. A minimal stub (identity + onboarding flags
 * only) crashes the session on its first message (zero MCP servers, no project
 * entry). So we deep-copy the host `~/.claude.json` (the known-good machine config
 * that runs sessions today) and override only the account identity:
 *
 *  - `oauthAccount` ← the BOUND account (kept consistent with the isolated
 *    `.credentials.json` token — both are this account).
 *  - `userID` is STRIPPED (it is the host account's Anthropic user id; native
 *    re-derives the bound account's from its credentials/profile — never carry a
 *    cross-account identity).
 *  - onboarding-completeness fields are force-set so the session never first-run
 *    prompts: `hasCompletedOnboarding`, `hasTrustDialogAccepted`, `theme`,
 *    `numStartups ≥ 1`.
 *
 * The host config's `mcpServers` carry the USER servers (serena, tavily, …); the
 * Hapimatic `hapi` MCP is injected separately at spawn, so it is fine that the
 * host config does not list it. Token VALUES never live in `.claude.json` (they
 * are in `.credentials.json`), so the deep copy carries no OAuth secret. If the
 * host config is unreadable or no JSON object, fall back to the minimal identity
 * config (degraded: the session may still lack MCP servers, but seeding never
 * fails the spawn).
 */
async function buildIsolatedClaudeJson(
  account: StoredAccount,
  hostClaudeConfigPath: string
): Promise<Record<string, unknown>> {
  let base: Record<string, unknown> = {};
  try {
    base = parseSettings(await readFile(hostClaudeConfigPath, "utf-8"));
  } catch (err) {
    // #5694: never log the parser message - a malformed host file can put a
    // bare-word secret in it. Name the path and the error code or name only.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const reason =
      typeof code === "string"
        ? code
        : err instanceof Error
          ? err.name
          : "unknown error";
    logger.warn(
      `[ACCOUNT_CONFIG_DIR] host ~/.claude.json unreadable (${reason}) at ${hostClaudeConfigPath}; seeding minimal config for ${account.accountUuid} (session may lack MCP servers)`
    );
  }

  // Drop the host account's identity fields before overriding (never carry a
  // cross-account user id into the bound account's dir).
  delete base.userID;
  delete base.oauthAccount;

  const existingStartups =
    typeof base.numStartups === "number" && base.numStartups > 0
      ? (base.numStartups as number)
      : 1;

  return {
    ...base,
    oauthAccount: identityOf(account),
    hasCompletedOnboarding: true,
    hasTrustDialogAccepted: true,
    theme: typeof base.theme === "string" ? base.theme : "dark",
    numStartups: existingStartups,
  };
}

/**
 * Issue #8053: make the account's `.claude.json` fit for its next session and
 * keep what the account has of its own in it (MCP servers, trusted folders).
 *
 *  - It names this account and carries the first-launch mark: left as it is.
 *  - It lacks one of the two (a sign-out can take both off): only these are
 *    set, and `userID` goes when the file did not name this account.
 *  - It is missing: built from the machine's file.
 *  - It cannot be read or is no JSON object: kept beside itself as
 *    `.claude.json.corrupted.<ms>` (0600: it can hold keys of MCP servers), then
 *    built from the machine's file. The rename comes first, because on a test
 *    instance the machine's file IS this path (#6980).
 *
 * Returns the kept file's path, or `null` when nothing was set aside.
 */
async function settleSettingsFile(
  account: StoredAccount,
  hostClaudeConfigPath: string
): Promise<string | null> {
  const path = isolatedConfigPath(account.accountUuid);
  let next: Record<string, unknown>;
  let keptAt: string | null = null;
  try {
    next = parseSettings(await readFile(path, "utf-8"));
    const owner = next.oauthAccount as { accountUuid?: unknown } | undefined;
    const isOwn = owner?.accountUuid === account.accountUuid;
    if (isOwn && next.hasCompletedOnboarding === true) return null;
    if (!isOwn) {
      delete next.userID;
      next.oauthAccount = identityOf(account);
    }
    next.hasCompletedOnboarding = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      keptAt = `${path}.corrupted.${Date.now()}`;
      await rename(path, keptAt);
      await chmod(keptAt, 0o600).catch(() => {});
      // #5694: the path only, never the parser message.
      logger.warn(
        `[ACCOUNT_CONFIG_DIR] unreadable ${path} kept at ${keptAt} (#8053)`
      );
    }
    next = await buildIsolatedClaudeJson(account, hostClaudeConfigPath);
  }
  try {
    await atomicWrite600(path, JSON.stringify(next, null, 2));
  } catch (err) {
    // A full disk: put the old file back rather than leave the folder without one.
    if (keptAt) await rename(keptAt, path).catch(() => {});
    throw err;
  }
  return keptAt;
}

/**
 * Seed (or refresh) an account's isolated config dir from a {@link StoredAccount}.
 *
 * Writes `.credentials.json` (tokens native reads + rotates), then sees to
 * `.claude.json` ({@link settleSettingsFile}): a file the account already has is
 * kept, whichever caller seeds (#8053); a folder without one gets a deep copy of
 * the machine's, with this account's identity and the flags that keep native from
 * its first-run prompts (`hasCompletedOnboarding`, `theme`,
 * `hasTrustDialogAccepted`).
 *
 * `overwrite` is the single-owner safety valve:
 *  - `overwrite: false` — bootstrap only. Seeds ONLY when `.credentials.json` is
 *    absent; a no-op (returns `false`) when native already owns the dir, so a
 *    stale store token can never clobber native's freshly-rotated one. This is
 *    the launcher's just-in-time seed path.
 *  - `overwrite: true` — spawn-time recovery's re-seed from a fresher store head
 *    (`isolatedSnapshotRecovery.ts`), under the per-account recovery lock. (The
 *    retired credentials watcher used it to copy the `~/.claude` chain in; #6800
 *    removed that copy.)
 *
 * Issue #5020: the `.credentials.json` write joins native Claude Code's lock
 * protocol (`nativeCredentialLock.ts`) — always under native's storage-write
 * lock, and an `overwrite: true` seed also under native's refresh lock, so it
 * can never replace a pair a native refresh is about to save (or present). The
 * `overwrite: false` check is repeated under the lock: native may have written
 * the file since the first check. `skipIfOnDiskNewer` (the host-capture
 * re-seed) leaves a file whose `expiresAt` is newer than the seed's pair alone —
 * native already rotated past it.
 *
 * Returns `true` when it wrote, `false` when it skipped (already seeded with
 * `overwrite:false`, or a newer pair on disk under `skipIfOnDiskNewer`). Throws
 * on a missing token (a record cannot be seeded without an access+refresh
 * token) and on a native-lock timeout (`FileLockTimeoutError`).
 */
export async function seedAccountConfigDir(
  account: StoredAccount,
  opts: {
    overwrite: boolean;
    hostClaudeConfigPath?: string;
    hostClaudeDir?: string;
    /** Writer tag for the #5020 R7 write log. */
    writer?: string;
    /** Skip when the file on disk holds a newer pair than `account` (#5020). */
    skipIfOnDiskNewer?: boolean;
    /** Told the path of a settings file that could not be read (#8053). */
    onSettingsSetAside?: (keptAt: string) => void;
    /** Test seam; production uses {@link NATIVE_LOCK_BUDGETS}. */
    nativeLockBudgets?: NativeLockBudgetSet;
  }
): Promise<boolean> {
  if (!account.accessToken || !account.refreshToken) {
    throw new Error(
      `Cannot seed isolated config dir for ${account.accountUuid}: missing token(s)`
    );
  }

  if (!opts.overwrite && (await hasIsolatedConfigDir(account.accountUuid))) {
    logger.debug(
      `[ACCOUNT_CONFIG_DIR] seed skipped for ${account.accountUuid} (already owned by native; overwrite=false)`
    );
    return false;
  }

  const dir = accountConfigDirFor(account.accountUuid);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  // Issue #6161 (R4): the seed carries the record's deadline only when it is
  // plausible and the record's own facts do not disprove it: the store's pair
  // may be a mirrored later login whose record still holds the older login's
  // deadline. Otherwise the key is omitted (the pre-#6161 file shape). This
  // rule lives here so all three seed callers (the spawn bootstrap, the
  // recovery last-resort seed and the legacy-folder migration) get it.
  const deadline = account.refreshTokenExpiresAt;
  const seedDeadline =
    isPlausibleDeadline(deadline, Date.now()) &&
    !isDeadlineDisproved(deadline, account.lastRefreshedAt, account.expiresAt);
  const oauth: IsolatedClaudeAiOauth = {
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    expiresAt: account.expiresAt,
    scopes: account.scopes,
    subscriptionType: account.subscriptionType,
    rateLimitTier: account.rateLimitTier,
    ...(seedDeadline ? { refreshTokenExpiresAt: deadline } : {}),
  };

  const uuid = account.accountUuid;
  const refreshToken = account.refreshToken;
  const budgets = opts.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS;
  const writer =
    opts.writer ?? (opts.overwrite ? "seed-overwrite" : "seed-bootstrap");
  const writeCredentials = () =>
    withNativeStorageWriteLock(
      dir,
      async (): Promise<"written" | "owned" | "newer"> => {
        if (!opts.overwrite && (await hasIsolatedConfigDir(uuid))) {
          return "owned";
        }
        if (opts.skipIfOnDiskNewer) {
          const onDisk = await readIsolatedCredentials(uuid);
          if (onDisk && onDisk.expiresAt > account.expiresAt) return "newer";
        }
        const { top } = await readCredentialsStateWithTop(uuid);
        const credentials: IsolatedCredentialsFile = {
          claudeAiOauth: keepKnownPlan(oauth, planOnDisk(top)),
        };
        await atomicWrite600(
          isolatedCredentialsPath(uuid),
          JSON.stringify(credentials, null, 2)
        );
        logIsolatedWrite(writer, uuid, refreshToken, account.expiresAt);
        return "written";
      },
      budgets.storageWrite
    );
  const written = opts.overwrite
    ? await withNativeRefreshLock(dir, writeCredentials, budgets.refresh)
    : await writeCredentials();
  if (written === "owned") {
    logger.debug(
      `[ACCOUNT_CONFIG_DIR] seed skipped for ${uuid} (native wrote the credentials first; overwrite=false)`
    );
    return false;
  }
  if (written === "newer") {
    logger.info(
      `[ACCOUNT_CONFIG_DIR] seed skipped for ${uuid}: the isolated credentials on disk are newer than the seed's pair (native already rotated past it)`
    );
    return false;
  }
  // Issue #8053: under the lock that the porter and `projectMcpConfig.ts` take,
  // and read only once it is held. When the wait runs out the file is read then
  // and written all the same: a session must not start without settings.
  const settle = () =>
    settleSettingsFile(
      account,
      opts.hostClaudeConfigPath ?? join(homedir(), ".claude.json")
    );
  const lockPath = `${isolatedConfigPath(uuid)}.lock`;
  // No file, nothing to keep: no wait, a second start would find none (#8053 F1).
  const there = await stat(isolatedConfigPath(uuid)).catch(() => null);
  const settling = there ? withFileLock({ lockPath }, settle) : settle();
  const keptAt = await settling.catch(err => {
    if (err instanceof FileLockTimeoutError) return settle();
    throw err;
  });
  if (keptAt) opts.onSettingsSetAside?.(keptAt);

  // Issue #1562: provision the host's user-scope config (skills/commands/agents/
  // plugins/rules/projects/CLAUDE.md/settings.json) into the isolated dir so the
  // bound session loads the user's customizations. Best-effort — provisioning
  // problems are logged inside the helper and never fail the seed (the seed's
  // contract is "never fail the spawn"; the resolve-time caller owns the
  // env-token fallback when provisioning fails).
  await provisionUserScopeConfigDir(dir, {
    hostClaudeDir: opts.hostClaudeDir,
  }).catch(err => {
    logger.warn(
      `[ACCOUNT_CONFIG_DIR] provisioning during seed failed for ${account.accountUuid}: ${err instanceof Error ? err.message : String(err)}`
    );
  });

  logger.debug(
    `[ACCOUNT_CONFIG_DIR] seeded ${account.accountUuid} (email: ${account.emailAddress ? "present" : "absent"}, overwrite: ${opts.overwrite})`
  );
  return true;
}

/**
 * Issue #6800 (round 2, R2-1): the refresh fingerprint named by the sign-in
 * marker a Provider Accounts sign-in left in the account's folder
 * ({@link SIGN_IN_MARKER_FILE}), or null when there is none or it is not a
 * well-formed marker. Never throws.
 */
export async function readSignInMarkerFingerprint(
  accountUuid: string
): Promise<string | null> {
  try {
    const raw = await readFile(
      join(accountConfigDirFor(accountUuid), SIGN_IN_MARKER_FILE),
      "utf-8"
    );
    return parseSignInMarker(raw);
  } catch {
    return null;
  }
}

/**
 * Read an account's isolated `claudeAiOauth` (the live source of truth for a
 * non-host account's tokens — KD-2). Returns `null` when the dir is unseeded or
 * the file is unreadable/malformed. Token values are NEVER logged.
 *
 * Used by the force-refresh harness (#1547, issue #1551 Task 9 Option A) to read
 * the refresh token native owns, and by diagnostics.
 */
export async function readIsolatedCredentials(
  accountUuid: string
): Promise<IsolatedClaudeAiOauth | null> {
  try {
    const raw = await readFile(isolatedCredentialsPath(accountUuid), "utf-8");
    const parsed = JSON.parse(raw) as IsolatedCredentialsFile;
    const oauth = parsed.claudeAiOauth;
    if (!oauth?.accessToken || !oauth?.refreshToken) return null;
    return oauth;
  } catch {
    return null;
  }
}

/**
 * The state of an account's isolated `.credentials.json`, as the #5020 mirror
 * needs it — {@link readIsolatedCredentials} collapses every failure to `null`.
 *  - `absent` — no file (the account is not isolated here).
 *  - `readable` — both tokens present.
 *  - `cleared` — the file parses but both tokens are empty: native Claude Code
 *    emptied it after its own refresh failed (`invalid_grant` on the head that
 *    was on disk). Observed on ms1, 2026-10-10: a 271-byte file with empty
 *    tokens and `expiresAt: 0`.
 *  - `malformed` — anything else (unparseable, one token missing, unreadable).
 * Never throws; token values never leave the returned object.
 */
export type IsolatedCredentialsState =
  | { kind: "absent" }
  | { kind: "readable"; oauth: IsolatedClaudeAiOauth; mtimeMs: number }
  | { kind: "cleared"; mtimeMs: number }
  | { kind: "malformed"; mtimeMs: number; detail: string };

export async function readIsolatedCredentialsState(
  accountUuid: string
): Promise<IsolatedCredentialsState> {
  return (await readCredentialsStateWithTop(accountUuid)).state;
}

/** What {@link compareWithFolderLogin} found; `not-made` says why in fixed text. */
export type FolderLoginComparison =
  | { kind: "same" }
  | { kind: "different" }
  | { kind: "not-made"; reason: string };

/**
 * Whether a store record holds the login its account's folder has now (#7030). On a test
 * instance that folder is the node's, and a record with the same login is not used.
 * `not-made` when there is no login to compare with: no file, one Claude Code emptied, or
 * one that cannot be read. Never throws for a stored record, and logs nothing.
 */
export async function compareWithFolderLogin(
  record: Pick<StoredAccount, "accountUuid" | "refreshToken">
): Promise<FolderLoginComparison> {
  if (!record.refreshToken) return { kind: "different" };
  const folder = await readIsolatedCredentialsState(record.accountUuid);
  if (folder.kind === "readable") {
    const same = folder.oauth.refreshToken === record.refreshToken;
    return { kind: same ? "same" : "different" };
  }
  return {
    kind: "not-made",
    reason: folder.kind === "malformed" ? folder.detail : folder.kind,
  };
}

/**
 * {@link readIsolatedCredentialsState} plus the parsed top-level object (null
 * when the file is absent, unreadable, not JSON, or not a JSON object), so a
 * write can keep every other top-level key native keeps in the file (#5058).
 */
async function readCredentialsStateWithTop(accountUuid: string): Promise<{
  state: IsolatedCredentialsState;
  top: Record<string, unknown> | null;
}> {
  const path = isolatedCredentialsPath(accountUuid);
  let raw: string;
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
    raw = await readFile(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { state: { kind: "absent" }, top: null };
    }
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    return {
      state: { kind: "malformed", mtimeMs: 0, detail: `unreadable: ${code}` },
      top: null,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      state: { kind: "malformed", mtimeMs, detail: "not valid JSON" },
      top: null,
    };
  }
  const top =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  const oauth = (top as IsolatedCredentialsFile | null)?.claudeAiOauth as
    | Partial<IsolatedClaudeAiOauth>
    | undefined;
  if (!oauth || typeof oauth !== "object") {
    return {
      state: { kind: "malformed", mtimeMs, detail: "no claudeAiOauth" },
      top,
    };
  }
  const access = oauth.accessToken;
  const refresh = oauth.refreshToken;
  if (!access && !refresh) return { state: { kind: "cleared", mtimeMs }, top };
  if (
    typeof access !== "string" ||
    typeof refresh !== "string" ||
    !access ||
    !refresh
  ) {
    return {
      state: { kind: "malformed", mtimeMs, detail: "one token missing" },
      top,
    };
  }
  return {
    state: { kind: "readable", oauth: oauth as IsolatedClaudeAiOauth, mtimeMs },
    top,
  };
}

/**
 * The object that holds the file's plan, for {@link keepKnownPlan} (#6113). From
 * the raw file, not from {@link readIsolatedCredentials}: that one is null for a
 * file native cleared, although its plan is still there.
 */
function planOnDisk(top: Record<string, unknown> | null) {
  return top?.claudeAiOauth as
    | { subscriptionType?: unknown; rateLimitTier?: unknown }
    | undefined;
}

/**
 * Write back an account's isolated `claudeAiOauth` (atomic 0600). Used by the
 * Hapimatic rotation (force-refresh harness, idle backstop, spawn-time
 * recovery) to persist the rotated token native will pick up on its next read —
 * keeping the isolated dir the single source of truth and preventing the
 * rotation from diverging from native's view.
 *
 * Issue #5020 (R2, R7): the write holds native's storage-write lock, so it never
 * interleaves with native's read-modify-write save, and logs its writer. A
 * caller that rotates must ALSO hold native's refresh lock around its whole
 * read → refresh → write (`rotateIsolatedCredentials` does). Throws
 * `FileLockTimeoutError` when the lock cannot be taken.
 */
export async function writeIsolatedCredentials(
  accountUuid: string,
  oauth: IsolatedClaudeAiOauth,
  opts: { writer?: string; nativeLockBudgets?: NativeLockBudgetSet } = {}
): Promise<void> {
  const dir = accountConfigDirFor(accountUuid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const credentials: IsolatedCredentialsFile = { claudeAiOauth: oauth };
  await withNativeStorageWriteLock(
    dir,
    () =>
      atomicWrite600(
        isolatedCredentialsPath(accountUuid),
        JSON.stringify(credentials, null, 2)
      ),
    (opts.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS).storageWrite
  );
  logIsolatedWrite(
    opts.writer ?? "rotation",
    accountUuid,
    oauth.refreshToken,
    oauth.expiresAt
  );
}

// --- Issue #5058: the post-refresh write and the pending write-back file -------

/** What {@link writeRotatedCredentials} decides on the read taken under the lock. */
export type RotatedWriteDecision =
  | { kind: "write"; oauth: IsolatedClaudeAiOauth }
  | { kind: "late-writer"; onDisk: IsolatedClaudeAiOauth }
  | { kind: "skip"; reason: string };

/** The read a decision sees: the file's state and a cleared object's marker. */
export interface UnderLockRead {
  state: IsolatedCredentialsState;
  /** `claudeAiOauth.loginEnded` of a `cleared` file (native's dead-login marker). */
  clearedLoginEnded?: string;
}

export type RotatedWriteResult =
  | { kind: "written"; oauth: IsolatedClaudeAiOauth }
  | { kind: "late-writer"; onDisk: IsolatedClaudeAiOauth }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; error: Error; attempts: number };

export interface RotatedWriteOptions {
  /** Default decision: a readable file this returns true for is a late writer. */
  isLateWriter?: (onDisk: IsolatedClaudeAiOauth) => boolean;
  /** Overrides the default decision (the pending write-back repair, R5). */
  decide?: (read: UnderLockRead) => RotatedWriteDecision;
  /** One deadline for every attempt, on {@link RotatedWriteOptions.clock}. */
  deadlineMs: number;
  /** The deadline's clock: the real clock, never a rotation's injected `now`. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  nativeLockBudgets?: NativeLockBudgetSet;
  writer?: string;
  /** Test seam for the file write (ENOSPC rows); production: atomic 0600. */
  atomicWrite?: (path: string, body: string) => Promise<void>;
}

/**
 * The rotation's write: the new pair rebuilt on the object read under the lock,
 * so a field another writer added while the rotation waited is kept, with
 * native's dead-login marker dropped (the pair is live).
 */
function rebaseOnto(
  onDisk: IsolatedClaudeAiOauth,
  next: IsolatedClaudeAiOauth
): IsolatedClaudeAiOauth {
  const { loginEnded: _ended, ...rest } = onDisk;
  const rebased: IsolatedClaudeAiOauth = {
    ...rest,
    accessToken: next.accessToken,
    refreshToken: next.refreshToken,
    expiresAt: next.expiresAt,
  };
  // The deadline is the one `next` carries (Claude Code's refresh rule, #6161),
  // removed when it has none, so an implausible on-disk value is never kept.
  if (next.refreshTokenExpiresAt !== undefined) {
    rebased.refreshTokenExpiresAt = next.refreshTokenExpiresAt;
  } else {
    delete rebased.refreshTokenExpiresAt;
  }
  return rebased;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function folderExists(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Issue #5058 (R1, R2): the credentials write that follows a successful OAuth
 * refresh. It retries native's storage-write lock until one deadline, each
 * attempt waiting past the lock's stale time, and makes the late-writer
 * decision on a read taken under that lock, so a pair another writer saved
 * during the wait is never overwritten. Every write keeps the file's other
 * top-level keys, and none empties the plan the file names (#6113: a parked pair
 * can hold none). The deadline is checked before each attempt, so the bound is
 * `deadlineMs` plus at most one attempt's wait. A lock timeout loops at once;
 * any other error backs off (1 s; ENOSPC doubles on each consecutive one)
 * because a full disk or EIO may clear. A folder that is gone fails at once and
 * creates nothing. Never throws.
 */
export async function writeRotatedCredentials(
  accountUuid: string,
  next: IsolatedClaudeAiOauth,
  opts: RotatedWriteOptions
): Promise<RotatedWriteResult> {
  let dir: string;
  try {
    dir = accountConfigDirFor(accountUuid);
  } catch (err) {
    return { kind: "failed", error: toError(err), attempts: 0 };
  }
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? sleepMs;
  const write = opts.atomicWrite ?? atomicWrite600;
  const budgets = postRefreshStorageWriteAttempt(
    (opts.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS).storageWrite
  );
  const decide =
    opts.decide ??
    ((read: UnderLockRead): RotatedWriteDecision =>
      read.state.kind === "readable"
        ? opts.isLateWriter?.(read.state.oauth)
          ? { kind: "late-writer", onDisk: read.state.oauth }
          : { kind: "write", oauth: rebaseOnto(read.state.oauth, next) }
        : { kind: "write", oauth: next });
  const deadline = clock() + opts.deadlineMs;
  let attempts = 0;
  let lastError: Error = new Error(
    "the write deadline passed before any attempt"
  );
  let enospcBackoffMs = 1_000;
  while (clock() < deadline) {
    attempts++;
    if (!(await folderExists(dir))) {
      return {
        kind: "failed",
        error: new Error("the account folder is gone"),
        attempts,
      };
    }
    try {
      return await withNativeStorageWriteLock(
        dir,
        async (): Promise<RotatedWriteResult> => {
          const { state, top } = await readCredentialsStateWithTop(accountUuid);
          const cleared =
            state.kind === "cleared"
              ? (top?.claudeAiOauth as { loginEnded?: unknown } | undefined)
                  ?.loginEnded
              : undefined;
          const decision = decide({
            state,
            clearedLoginEnded:
              typeof cleared === "string" ? cleared : undefined,
          });
          if (decision.kind === "late-writer") return decision;
          if (decision.kind === "skip") {
            return { kind: "skipped", reason: decision.reason };
          }
          const oauth = keepKnownPlan(decision.oauth, planOnDisk(top));
          const body = { ...(top ?? {}), claudeAiOauth: oauth };
          await write(
            isolatedCredentialsPath(accountUuid),
            JSON.stringify(body, null, 2)
          );
          logIsolatedWrite(
            opts.writer ?? "rotation",
            accountUuid,
            oauth.refreshToken,
            oauth.expiresAt
          );
          return { kind: "written", oauth };
        },
        budgets
      );
    } catch (err) {
      lastError = toError(err);
      if (err instanceof FileLockTimeoutError) {
        enospcBackoffMs = 1_000;
        continue;
      }
      const enospc = (err as NodeJS.ErrnoException).code === "ENOSPC";
      const backoff = enospc ? enospcBackoffMs : 1_000;
      enospcBackoffMs = enospc ? enospcBackoffMs * 2 : 1_000;
      const remaining = deadline - clock();
      if (remaining <= 0) break;
      await sleep(Math.min(backoff, remaining));
    }
  }
  return { kind: "failed", error: lastError, attempts };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * A parked object with no sign-in deadline expires this long after it was
 * written (the epic #6799 PM's PM-AGE ruling). The longest sign-in measured on
 * the fleet lived 29.7 days (#5354 row P5-AN1), so a parked pair older than
 * this cannot refresh and removing it loses nothing.
 */
export const PENDING_WRITE_BACK_NO_DEADLINE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

/**
 * The pending write-back file's body (#5058 R3, R13): the complete
 * `claudeAiOauth` object the rotation would write (never `loginEnded`), the
 * SHA-256 fingerprints of the consumed refresh token (`fromFingerprint`) and of
 * the new one, and the time it was parked.
 */
export interface PendingWriteBackEntry {
  version: 1;
  accountUuid: string;
  fromFingerprint: string;
  toFingerprint: string;
  writtenAt: number;
  claudeAiOauth: IsolatedClaudeAiOauth;
  refreshTokenExpiresIn?: number | null;
  refreshTokenExpiresInTag?: string;
}

export type PendingWriteBackRead =
  | { kind: "none" }
  | { kind: "entry"; entry: PendingWriteBackEntry }
  | { kind: "malformed"; detail: string }
  /**
   * The file exists but could not be read (EIO, EACCES, EMFILE...): it may name
   * the on-disk token as consumed, so it is kept and it blocks every presenter
   * until it can be read (the review's F1). Never deleted for this reason.
   */
  | { kind: "unreadable"; detail: string };

/**
 * Issue #5058 (review F1): true when the pending file may name a token no
 * presenter may present: an entry, or a file that exists but cannot be read.
 */
export function pendingWriteBackBlocks(read: PendingWriteBackRead): boolean {
  return read.kind === "entry" || read.kind === "unreadable";
}

/**
 * True once the parked pair can no longer refresh (R5, R13, PM-AGE). The
 * sign-in deadline is compared with `nowMs` (the clock that set it); the age of
 * an entry with no deadline with `wallNowMs`, the clock `writtenAt` was read on.
 */
export function pendingWriteBackExpired(
  entry: PendingWriteBackEntry,
  nowMs: number,
  wallNowMs: number = nowMs
): boolean {
  const deadline = entry.claudeAiOauth.refreshTokenExpiresAt;
  if (
    typeof deadline === "number" &&
    Number.isFinite(deadline) &&
    deadline > 0
  ) {
    return nowMs >= deadline;
  }
  return (
    wallNowMs >= entry.writtenAt + PENDING_WRITE_BACK_NO_DEADLINE_MAX_AGE_MS
  );
}

/**
 * Park a rotated pair (0600, temp file and rename). Uses the account folder
 * only if it exists (#6756): it never creates one. Throws on failure; the
 * caller holds the pair in memory instead (R7).
 */
export async function writePendingWriteBack(
  accountUuid: string,
  entry: PendingWriteBackEntry
): Promise<void> {
  if (!(await folderExists(accountConfigDirFor(accountUuid)))) {
    throw new Error("the account folder is gone");
  }
  await atomicWrite600(
    pendingWriteBackPath(accountUuid),
    JSON.stringify(entry, null, 2)
  );
}

function isParkedObject(v: unknown): v is IsolatedClaudeAiOauth {
  const o = v as Partial<IsolatedClaudeAiOauth> | null;
  return (
    !!o &&
    typeof o === "object" &&
    typeof o.accessToken === "string" &&
    o.accessToken.length > 0 &&
    typeof o.refreshToken === "string" &&
    o.refreshToken.length > 0 &&
    typeof o.expiresAt === "number"
  );
}

/**
 * Read the pending write-back file. A file that exists but cannot be read is
 * `unreadable`, never `malformed` (the review's F1). Never throws; never logs a
 * token.
 */
export async function readPendingWriteBack(
  accountUuid: string
): Promise<PendingWriteBackRead> {
  let raw: string;
  try {
    raw = await readFile(pendingWriteBackPath(accountUuid), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { kind: "none" };
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    return { kind: "unreadable", detail: `unreadable: ${code}` };
  }
  let e: Partial<PendingWriteBackEntry>;
  try {
    e = JSON.parse(raw) as Partial<PendingWriteBackEntry>;
  } catch {
    return { kind: "malformed", detail: "not valid JSON" };
  }
  if (
    !e ||
    typeof e !== "object" ||
    e.version !== 1 ||
    e.accountUuid !== accountUuid ||
    typeof e.fromFingerprint !== "string" ||
    !e.fromFingerprint ||
    typeof e.toFingerprint !== "string" ||
    typeof e.writtenAt !== "number" ||
    !Number.isFinite(e.writtenAt) ||
    !isParkedObject(e.claudeAiOauth)
  ) {
    return {
      kind: "malformed",
      detail: "not a version-1 entry for this account",
    };
  }
  return { kind: "entry", entry: e as PendingWriteBackEntry };
}

/** Delete the pending write-back file; a missing file is fine. Never throws. */
export async function deletePendingWriteBack(
  accountUuid: string
): Promise<boolean> {
  try {
    await unlink(pendingWriteBackPath(accountUuid));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    logger.warn(
      `[ACCOUNT_CONFIG_DIR] could not delete the pending write-back of ${accountUuid}: ${(err as NodeJS.ErrnoException).code ?? "error"}`
    );
    return false;
  }
}

/** The last "cannot list the account folders" warning, per base folder (F6). */
const pendingListWarnedAt = new Map<string, number>();

/**
 * The uuid folders under the account-configs base that hold a pending
 * write-back file (stat only; no credentials file is opened), so a file whose
 * store record was removed is still found (R13). Never throws.
 */
export async function listPendingWriteBackUuids(): Promise<string[]> {
  const base = configuration.accountConfigsDir;
  let names: string[];
  try {
    names = await readdir(base);
  } catch (err) {
    // The review's F6: a listing that fails for any reason but a missing base
    // folder skips the whole pass, so say it (once an hour per base folder).
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    const last = pendingListWarnedAt.get(base);
    if (
      code !== "ENOENT" &&
      (last === undefined || Date.now() - last >= 60 * 60_000)
    ) {
      pendingListWarnedAt.set(base, Date.now());
      logger.warn(
        `[ACCOUNT_CONFIG_DIR] cannot list the account folders for pending write-backs (${code}); the repair pass finds none until it can (#5058)`
      );
    }
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    if (!UUID_REGEX.test(name)) continue;
    try {
      await stat(
        join(configuration.accountConfigsDir, name, PENDING_WRITE_BACK_FILE)
      );
      found.push(name);
    } catch (err) {
      // No pending file (ENOENT), or no folder (ENOTDIR). The review's delta
      // D2: any other error (EACCES, EIO, ELOOP) may hide a pending file, so
      // the pass visits the account and its read reports `unreadable`.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") found.push(name);
    }
  }
  return found;
}

/**
 * Remove `.credentials.json*.tmp.*` files older than `olderThanMs` from an
 * account folder (R13): a writer that died between its temp write and its
 * rename leaves one. Stat and unlink only. Returns how many it removed; never
 * throws.
 */
export async function removeStaleCredentialTempFiles(
  accountUuid: string,
  olderThanMs: number,
  nowMs: number = Date.now()
): Promise<number> {
  let dir: string;
  let names: string[];
  try {
    dir = accountConfigDirFor(accountUuid);
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(".credentials.json") || !name.includes(".tmp."))
      continue;
    try {
      const path = join(dir, name);
      if (nowMs - (await stat(path)).mtimeMs < olderThanMs) continue;
      await unlink(path);
      removed++;
    } catch {
      // gone meanwhile, or not removable: the next pass tries again
    }
  }
  return removed;
}
