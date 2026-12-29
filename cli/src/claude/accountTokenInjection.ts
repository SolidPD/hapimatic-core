// SPDX-License-Identifier: AGPL-3.0-only
import { lstatSync, type Stats } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Session } from "@/claude/session";
import type { SessionModelMode } from "@/api/types";
import type { ClaudeAccountInfo } from "@hapi/protocol/schemas";
import type {
  NativeAnthropicStoredAccount,
  StoredAccount,
  ValidateAccountResult,
} from "@hapi/protocol/accounts";
import {
  claudeAccountInfoFromStored,
  isEnvTokenAccount,
  isMaxClassSubscription,
} from "@hapi/protocol/accounts";
import { isQualifiedApiKeyRef } from "@hapi/protocol/apiKeyRef";
import {
  ASSUMED_SMALL_WINDOW_TOKENS,
  ONE_MILLION_TOKENS,
} from "@hapi/protocol";
import { accountStore } from "@/accounts/accountStore";
import { TokenRefreshService } from "@/accounts/tokenRefreshService";
import { saveLockBlocked } from "@/accounts/deadLoginLock";
import {
  NATIVE_STORAGE_WRITE_LOCK_BUDGETS,
  NATIVE_STORAGE_WRITE_LOCK_NAME,
} from "@/accounts/nativeCredentialLock";
import {
  accountConfigDirFor,
  compareWithFolderLogin,
  hasIsolatedConfigDir,
  isIsolatedAccountAnywhere,
  isolatedConfigPath,
  provisionUserScopeConfigDir,
  type ProvisionResult,
  readIsolatedCredentials,
  readPendingWriteBack,
  seedAccountConfigDir,
} from "@/accounts/accountConfigDir";
import {
  CREDENTIAL_LOCK_BUDGETS,
  ROTATE_LOCK_NAME,
  refreshTokenFingerprint,
  withAccountCredentialLock,
} from "@/accounts/machineRotator";
import { FileLockTimeoutError } from "@/utils/fileLock";
import { validateAndRecoverIsolatedSnapshot } from "@/accounts/isolatedSnapshotRecovery";
import { readSettings } from "@/persistence";
import { resolveSharedApiKey } from "@/apiKeys/sharedKeyClient";
import {
  readVaultApiKey,
  type VaultKeyEntry,
} from "@/daemon/sessionSpawnerHelpers";
import { rotationLeaseManager } from "@/accounts/rotationLeaseManager";
import {
  migrateLegacyIsolatedDir,
  type LegacyMigrationOutcome,
} from "@/accounts/legacyConfigDirMigration";
import { logger } from "@/ui/logger";
import { isTenantVm, tenantSignInRequiredMessage } from "@/accounts/tenantMode";
import {
  isTestInstanceProcess,
  nodeAccountFoldersOffLimits,
} from "@/utils/testInstanceProcess";
import {
  signInAgainHereText,
  wrapperClaudeDir,
} from "@/claude/testInstanceConfigDir";
import { sharesHostChain as defaultSharesHostChain } from "@/accounts/hostChainQuarantine";
import {
  permissionNarrowingHolds,
  relaunchPermissionArgs,
  withPermissionModeArg,
} from "@/claude/spawnPermissionSeed";

/**
 * Multi-account OAuth (epic #1446, Sub-Issue D): per-session account-token
 * resolution + injection for all launcher modes.
 *
 * One Hapimatic session = one CLI process = one bound account. The binding is
 * communicated via `process.env.HAPI_ACCOUNT_UUID` (per-process; same channel as
 * `HAPI_ORIGINATING_NODE_ID` — KD-3). When set, each launcher injects the bound
 * account's `CLAUDE_CODE_OAUTH_TOKEN` into the spawned `claude` process; when
 * absent, the existing host-credential path is preserved verbatim (R2).
 *
 * Security: the resolved token value is NEVER logged at any verbosity. Error
 * messages reference `accountUuid` / `emailAddress` only (OR-3).
 */

/**
 * Refresh-before-expiry window. Mirrors B's `DEFAULT_EXPIRY_BUFFER_MS`
 * (`tokenRefreshService.ts`). The daemon's `TokenRefreshService` scheduler is the
 * PRIMARY proactive refresh; this buffer drives D's near-expiry safety-net
 * refresh for edge cases where the scheduler hasn't run (account just bound, or a
 * session with no daemon scheduler) — KD-6.
 */
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

// #6977: the reading moved to its own leaf; #6756's pins import it from here.
export { isTestInstanceProcess };

/**
 * The account UUID this CLI process is bound to, or `null` for the
 * host-credential fallback (R2). The node-default → `HAPI_ACCOUNT_UUID`
 * resolution is the spawner's job (KD-7); D reads only the env var.
 */
export function readBoundAccountUuid(): string | null {
  return process.env.HAPI_ACCOUNT_UUID || null;
}

/**
 * Map an Anthropic AccountStore record to the `ClaudeAccountInfo` shape used
 * for the UI plan badge. Used by `sessionFactory` to stamp the BOUND account's
 * identity instead of the host's on-disk default (R4, KD-5). Delegates to the
 * shared builder (one source, #5354 R6), so a native record stamps only its
 * email and `authKind: "native"`.
 */
export function accountInfoFromStored(
  account: StoredAccount | NativeAnthropicStoredAccount
): ClaudeAccountInfo {
  return claudeAccountInfoFromStored(account);
}

/**
 * Issue #1506: the `--model` value Hapimatic should pin at spawn for a bound
 * account, or `null` when the account's tier does not warrant a pin.
 *
 * Returns the `"opus[1m]"` ALIAS (a raw model string, NOT a `ModelMode`):
 * Claude Code resolves `opus[1m]` to `getDefaultOpusModel() + "[1m]"` — the
 * CURRENT default Opus WITH the 1M-context beta (`utils/model/model.ts`;
 * `utils/model/aliases.ts` lists `opus[1m]` as a first-class alias). Two reasons
 * this is NOT a `ModelMode` and NOT a bare `"opus"`:
 *   1. Bare `"opus"` yields Opus/200k, because Claude Code gates the AUTOMATIC
 *      `[1m]` behind `isMaxSubscriber()` — which the env-token path reports as
 *      `null` (the very bug). The EXPLICIT `[1m]` suffix is honored regardless.
 *   2. The `[1m]` beta cannot be expressed by Hapimatic's `ModelMode` enum
 *      (`default|sonnet|opus`), so the value must travel as a raw `--model`
 *      string. The `opus[1m]` alias (vs a hardcoded `claude-opus-4-8[1m]`) lets
 *      Claude Code track the current Opus id itself — no stale version baked in.
 *
 * Why the pin is needed at all: account binding injects ONLY
 * `CLAUDE_CODE_OAUTH_TOKEN` (see `withAccountToken`); Claude Code's env-token
 * auth reports `subscriptionType: null`, so its Max-default never fires and
 * bound sessions silently fall back to Sonnet 4.6 / 200k.
 */
export function resolveEntitledModel(account: StoredAccount): string | null {
  // #6095: "ultra" (the renamed Max 20x plan) is entitled exactly like "max".
  return isMaxClassSubscription(account.subscriptionType)
    ? ENTITLED_PIN_MODEL
    : null;
}

/**
 * The exact `--model` alias the #1506 entitled pin uses. Exported as the
 * single source of truth for the entitled-pin DISCRIMINATOR (issue #1633):
 * `buildEntitledModelArgs` recognizes an entitled pin by exact match against
 * this value — a `[1m]`-substring check is no longer safe because explicit
 * user selections can now carry the suffix too (`fable[1m]`). If
 * `resolveEntitledModel` ever pins a different alias, this constant moves
 * with it and the discriminator stays correct.
 */
export const ENTITLED_PIN_MODEL = "opus[1m]";

/**
 * Merge `CLAUDE_CODE_OAUTH_TOKEN` into a launcher's `claudeEnvVars`. Pure — returns
 * a new object (or the original `base` when `token` is null), never mutating
 * `base`. Each launcher passes the result as its `claudeEnvVars` spawn argument
 * because `session.claudeEnvVars` is `readonly` (KD-2).
 */
export function withAccountToken(
  base: Record<string, string> | undefined,
  token: string | null
): Record<string, string> | undefined {
  if (!token) return base;
  return { ...(base ?? {}), CLAUDE_CODE_OAUTH_TOKEN: token };
}

// #6980: moved to the leaf that composes every launcher's child env with it.
export { withAccountConfigDir } from "./testInstanceConfigDir";

/**
 * Issue #4568: the node-vault id of the Anthropic API key this CLI process bills
 * to, or `null` for a subscription / host-credential session. Set by the daemon
 * (`HAPI_API_KEY_ID`) for an API-key spawn — the ONE read of the binding, used by
 * every launcher, `sessionFactory` and the account-refresh loop.
 */
export function readBoundApiKeyId(): string | null {
  return process.env.HAPI_API_KEY_ID || null;
}

/**
 * Issue #4568 (D-4568-2 A): the refusal every non-SDK launcher raises for an
 * API-key session — API billing runs on the SDK launcher only.
 */
export const API_KEY_SDK_ONLY_MESSAGE =
  "API-key sessions run on the SDK launcher only — this launcher does not support API billing. Start the session with the SDK launcher.";

/**
 * Issue #4568: the vault REFERENCE an API-key session carries — never key
 * material. The SDK child obtains the key itself, through the `apiKeyHelper` in
 * the per-session `--settings` file (`hapi api-key-helper`), so the key is in no
 * process environment: a hook, the Bash tool or an MCP server cannot inherit it.
 */
export interface ApiKeySessionBinding {
  apiKeyId: string;
  /** The mask recorded at spawn (`HAPI_API_KEY_MASKED`). */
  masked?: string;
  /**
   * Issue #5127: the session tag (`HAPI_SESSION_ID`, set by both spawn arms)
   * the helper fetches a key homed on another node for. Only a qualified ref
   * carries it, so a bare id's binding is unchanged.
   */
  sessionId?: string;
  /**
   * Issue #5819: `HAPI_API_KEY_PLACED_BY` — set when another node placed this
   * session here on one of this node's keys. Read for a bare id only (a key on
   * another node is re-checked by its home anyway); present ⇒ every launch
   * requires the vault entry to still be shared.
   */
  placedBy?: string;
}

/** Issue #4568: this process's API-key binding, or `null` for any other session. */
export function readBoundApiKeyBinding(): ApiKeySessionBinding | null {
  const apiKeyId = readBoundApiKeyId();
  if (!apiKeyId) return null;
  const masked = process.env.HAPI_API_KEY_MASKED || undefined;
  const binding: ApiKeySessionBinding = masked
    ? { apiKeyId, masked }
    : { apiKeyId };
  const sessionId = process.env.HAPI_SESSION_ID || undefined;
  if (sessionId && isQualifiedApiKeyRef(apiKeyId))
    binding.sessionId = sessionId;
  const placedBy = process.env.HAPI_API_KEY_PLACED_BY || undefined;
  if (placedBy && !isQualifiedApiKeyRef(apiKeyId)) binding.placedBy = placedBy;
  return binding;
}

/** Test seam for {@link verifyApiKeyForSession}. */
export interface ResolveApiKeyDeps {
  /** Defaults to the node vault (`readSettings().apiKeys`). */
  readApiKeys?: () => Promise<VaultKeyEntry[] | undefined>;
  /** Issue #5127: defaults to `resolveSharedApiKey` (a key on another node). */
  resolveShared?: typeof resolveSharedApiKey;
}

/**
 * Issue #4568 (R4): check this session's API-key binding against the node vault
 * at each (re)launch, and return the binding — NEVER the key. `null` when the
 * session is not key-bound. The launcher only needs to know the binding is good;
 * the key itself reaches Claude Code through `apiKeyHelper` (F1: a key in the
 * child's environment is inherited by every hook, the Bash tool and every stdio
 * MCP server, so any `env` print would write it into the transcript).
 *
 * Fails CLOSED with a message that names the key (label / mask, never the key):
 * the id is gone, it no longer names an Anthropic key, or the entry's mask no
 * longer matches the one recorded at spawn (`HAPI_API_KEY_MASKED`). Never falls
 * back to an account or the host login: a client's per-token charges cannot be
 * reversed.
 *
 * Issue #5127: a key homed on another node (a qualified ref) is checked with
 * its home, through this host's server, on every (re)launch. A refusal (the
 * home is offline, the key is no longer shared, its mask changed …) throws the
 * message that names the home, and the launch fails the same way.
 *
 * Issue #5819: a session another node placed here on one of this node's keys
 * (`placedBy`) also requires the entry to still be shared, so unticking "Make
 * available to all nodes" stops its in-process relaunches (mode change, abort,
 * crash) too. The `apiKeyHelper` is deliberately unchanged: a running session
 * keeps the key until it stops.
 */
export async function verifyApiKeyForSession(
  deps: ResolveApiKeyDeps = {}
): Promise<ApiKeySessionBinding | null> {
  const binding = readBoundApiKeyBinding();
  if (!binding) return null;
  if (isQualifiedApiKeyRef(binding.apiKeyId)) {
    if (!binding.sessionId) {
      logger.warn(
        `[API_KEY] launch refused (no session id) for shared key ref ${binding.apiKeyId}`
      );
      throw new Error(
        "This session has no session id, so its API key from another node cannot be fetched"
      );
    }
    const resolved = await (deps.resolveShared ?? resolveSharedApiKey)({
      ref: binding.apiKeyId,
      ...(binding.masked !== undefined
        ? { expectedMasked: binding.masked }
        : {}),
      sessionId: binding.sessionId,
    });
    if (!resolved.ok) {
      logger.warn(
        `[API_KEY] launch refused (${resolved.code}) for shared key ref ${binding.apiKeyId}`
      );
      throw new Error(resolved.message);
    }
    return binding;
  }
  const apiKeys = await (
    deps.readApiKeys ?? (async () => (await readSettings()).apiKeys)
  )();
  const result = readVaultApiKey({
    apiKeyId: binding.apiKeyId,
    expectedMasked: binding.masked,
    apiKeys,
    requireShared: binding.placedBy !== undefined,
  });
  if (!result.ok) {
    logger.warn(
      `[API_KEY] launch refused (${result.code}) for vault key id ${binding.apiKeyId}`
    );
    throw new Error(result.message);
  }
  return binding;
}

/**
 * Issue #1551 (the #1546 Path-A true-fix): resolve the isolated `CLAUDE_CONFIG_DIR`
 * to spawn this session's bound NON-host account into, or `null` to fall through
 * to the env-token path ({@link resolveAccountTokenForSession}).
 *
 * 🔴 Fallback Preservation Rule (CLAUDE.md): this AUGMENTS the env-token path —
 * it never replaces it. A `null` return is the signal "use the token path", and
 * the caller MUST still call {@link resolveAccountTokenForSession} on null (which
 * carries the precise unknown/malformed/unrefreshable throws — R3/R4). The config
 * dir is the fast path; the token is the preserved fallback.
 *
 * Returns the isolated config dir (after ensuring it is seeded) when ALL hold:
 *  - an account is bound (`HAPI_ACCOUNT_UUID` set) — since #6800 that includes the
 *    account `~/.claude.json` names, which runs from its own folder like any other,
 *  - the account record loads cleanly, and
 *  - it either already owns an isolated dir (native is the live rotator — return
 *    it WITHOUT re-seeding so a stale store token never clobbers native's
 *    freshly-rotated one, KD-2) OR it is refreshable and seeds cleanly from the
 *    store (`overwrite:false` bootstrap).
 *
 * Returns `null` (→ token fallback) when no account is bound, on a test instance
 * with the machine-wide layout (#7030: those folders are the node's), the record is
 * unknown/malformed, the account is `unrefreshable` with no isolated dir (the
 * token path then throws the re-login error — R4), the folder or the store token
 * holds the `~/.claude` chain (#6800), or a transient seed failure occurs (the
 * token path is still a valid spawn).
 * NEVER throws — the env-token fallback owns the loud-failure surface.
 */
export async function resolveAccountConfigDirForSession(
  session: Session,
  deps: ResolveAccountTokenDeps = {}
): Promise<string | null> {
  // ── Issue #1562: per-account CLAUDE_CONFIG_DIR isolation is ENABLED BY DEFAULT ──
  // The #1551 regression (isolation orphaned all user-scope config — skills,
  // commands, agents, plugins, rules, global+project CLAUDE.md, settings.json/hooks,
  // and session transcripts) is FIXED by `provisionUserScopeConfigDir` below, which
  // symlinks the host `~/.claude` config dimensions into the isolated dir on every
  // spawn. With config restored, isolation delivers its #1546 benefit (native Claude
  // Code owns token refresh for non-host accounts) with no downside, so it is the
  // default. Verified end-to-end by the #1562 live red-team (skills/hooks/CLAUDE.md/
  // transcript-continuity/refresh-ownership on a real isolated session at runtime 2.1.x).
  //
  // Issue #4349 (R3): a TENANT VM binds only through the account's own config dir.
  if (tenantSpawn(deps)) return resolveTenantConfigDir(deps);

  // KILL-SWITCH: set HAPI_ACCOUNT_CONFIG_ISOLATION to a falsy value (`0`/`false`/`no`/
  // `off`) to revert to the env-token path (inject CLAUDE_CODE_OAUTH_TOKEN, use the
  // real ~/.claude) WITHOUT a code change — the #1551-era behavior, retained as the
  // runtime escape hatch.
  //
  // ACTIVATION (#1575): this gate runs in the spawn WORKER. Under tmux persistence
  // the worker inherits the persistent `tmux -L hapimatic-*` server's env (alive
  // across daemon restarts via KillMode=process), NOT the daemon's — so a systemd
  // `Environment=HAPI_ACCOUNT_CONFIG_ISOLATION=0` drop-in on the daemon reaches the
  // daemon MainPID but the worker only sees it because the daemon forwards it into
  // the worker spawn env (`tmuxSpawnAdapter.ts` → `buildAccountConfigIsolationEnv`).
  // Working activation: set Environment= on the daemon unit → `systemctl --user
  // daemon-reload` → restart the daemon. Existing sessions pick it up on their next
  // switch/respawn; fresh spawns get it immediately. A full tmux-server restart is
  // NOT required.
  const isolationFlag = (
    process.env.HAPI_ACCOUNT_CONFIG_ISOLATION ?? ""
  ).toLowerCase();
  if (
    isolationFlag === "0" ||
    isolationFlag === "false" ||
    isolationFlag === "no" ||
    isolationFlag === "off"
  ) {
    return null;
  }

  const accountUuid = readBoundAccountUuid();
  if (!accountUuid) return null; // no binding — host-credential path (R2)

  try {
    const store = deps.accountStore ?? accountStore;
    const res = await store.get(accountUuid);
    // Unknown/malformed → defer to the token path, which throws the precise
    // account-specific error (R4 — no silent fallback to a different account).
    if (!res || !res.ok) return null;
    const account = res.account;

    // Issue #2268: an env-token account has NO refresh token to seed into an
    // isolated CLAUDE_CONFIG_DIR (`seedAccountConfigDir` throws "missing
    // token(s)" without one). Route it to the env-token injection path instead —
    // return null so the caller falls through to `resolveAccountTokenForSession`,
    // which injects the stored `CLAUDE_CODE_OAUTH_TOKEN` directly.
    if (isEnvTokenAccount(account)) return null;

    // Issue #6756 (R6) and #7030 (R1, R2; D1): on a test instance the machine-global
    // account folders hold the NODE's logins, so none is ever used, created, migrated,
    // validated or seeded, whether or not one exists for this account. Take the token
    // path with the store's own token BEFORE all of that. Under the per-instance layout
    // (HAPI_ACCOUNT_CONFIG_SHARED=0) the folder is inside the instance's own data: an
    // existing one is used, and none is created.
    const testInstance = (deps.testInstance ?? isTestInstanceProcess)();
    if (
      testInstance &&
      (nodeAccountFoldersOffLimits(testInstance) ||
        !(await hasIsolatedConfigDir(accountUuid)))
    ) {
      logger.info(
        "[ACCOUNT_CONFIG_DIR] test instance: this session leaves the node's account folders alone (#7030); it uses the store token on the instance's own config folder (#6980) and creates no account folder"
      );
      return null;
    }

    const dir = accountConfigDirFor(accountUuid);

    // Issue #1562: provision the host's user-scope config (skills, commands,
    // agents, plugins, rules, projects/transcripts, CLAUDE.md, settings.json) into
    // the isolated dir on EVERY spawn — idempotent, and run in BOTH the
    // already-owned and bootstrap branches below (the already-owned branch never
    // calls seedAccountConfigDir, so provisioning must be its own call here).
    // #1551 isolated only the credential files; without this, an isolated session
    // loads NONE of the user's customizations. Fall back to the env-token path
    // (real ~/.claude — all config works) rather than spawn an isolated session
    // with stale/missing config when provisioning either (a) hits a real FS error
    // (`failed`) OR (b) leaves a required dimension unlinked because a real
    // file/dir (or wrong-target symlink) occupies the symlink path (`conflicts` —
    // e.g. a stale real `projects` from older isolation code). Both leave that
    // dimension reading stale/wrong data, so both MUST trigger the fallback (R5,
    // 🔴 Fallback Preservation Rule; #1574). A healthy concurrent spawn yields
    // `linked` (matching symlink target), NOT `conflicts`, so this never
    // spuriously falls back under normal parallelism.
    const provision = await (
      deps.provisionConfigDir ?? provisionUserScopeConfigDir
    )(dir);
    const reportProvision = deps.reportProvision ?? reportProvisionOutcome;
    if (provision.failed.length > 0 || provision.conflicts.length > 0) {
      logger.warn(
        `[ACCOUNT_CONFIG_DIR] provisioning incomplete for ${accountUuid} (failed=[${provision.failed.join(", ")}], conflicts=[${provision.conflicts.join(", ")}]); falling back to env-token path`
      );
      // Issue #4681: surface the fallback where an operator looks, not only here.
      reportProvision({
        kind: "degraded",
        accountUuid,
        configDir: dir,
        result: provision,
        session,
      });
      return null;
    }
    if (provision.repaired.length > 0) {
      reportProvision({
        kind: "repaired",
        accountUuid,
        configDir: dir,
        result: provision,
        session,
      });
    }

    // Issue #8053: the one seed of all three callers below, so each tells the
    // person when the account's own settings file had to be set aside.
    //
    // Issue #6980 (D3-19): on a test instance the folder's own path stands in for
    // the host's `.claude.json`, so the host's is never opened: a missing or
    // unreadable file becomes the minimal one. Reached only under the
    // per-instance layout, where the folder is the instance's own (#7030).
    const seedFn: typeof seedAccountConfigDir = (seeded, opts) =>
      seedAccountConfigDir(seeded, {
        ...opts,
        ...(testInstance && {
          hostClaudeConfigPath: isolatedConfigPath(seeded.accountUuid),
        }),
        onSettingsSetAside: keptAt => reportSettingsSetAside(keptAt, session),
      });

    // Issue #1643 (R2): the isolated dir is now a machine-global SHARED dir. If
    // this account has no shared dir yet but legacy per-instance dirs exist
    // (prod/dev/worktree copies from before #1643), migrate the LIVE family head
    // into the shared dir BEFORE the bootstrap-seed-from-store path below — so the
    // account never re-logins solely because of the relocation (a stale store head
    // would 401 → recovery → possibly invalid_grant). Lazy, best-effort, and
    // NON-destructive (no rotation); NEVER throws. A "none"/"skipped" result simply
    // falls through to the existing seed paths (the bootstrap branch handles the
    // no-legacy case). Self-gates to no-op under the HAPI_ACCOUNT_CONFIG_SHARED
    // kill-switch.
    //
    // Issue #6800 (Task 1b (ii)): never re-populate the folder of a flagged
    // account from a legacy folder — a flagged account may be quarantined for
    // sharing the ~/.claude chain, and a legacy copy is that same chain.
    if (!account.unrefreshable && !(await hasIsolatedConfigDir(accountUuid))) {
      const migrate =
        deps.migrateLegacy ??
        ((uuid: string) => migrateLegacyIsolatedDir(uuid, { seedFn }));
      await migrate(accountUuid);
    }

    const sharesHost = deps.sharesHostChain ?? defaultSharesHostChain;

    // Isolated dir already owned by native — the dir is the source of truth
    // (KD-2). Do NOT blind-trust it, though (issue #1635, R1): the snapshot
    // can be server-side REVOKED with a future `expiresAt` (refresh-token
    // family rotation by a sibling holder). Validate it — probe the access
    // token and, when dead, recover (re-seed from a fresher store head, else
    // one deduplicated rotation). On unrecoverable, fall through to the
    // env-token path, which owns the loud "re-login" failure (R3/R4 +
    // Fallback Preservation Rule). The validator NEVER throws. (Post-#1643 this
    // branch also catches a just-migrated shared dir.)
    if (await hasIsolatedConfigDir(accountUuid)) {
      // Issue #6800 (Task 1b (i), invariant I1): a folder that holds the
      // ~/.claude login chain is refused at the point of use, so a copy an older
      // daemon made between two detector passes never reaches a session. The
      // token path then throws the re-login error or uses an independent store
      // token. The folder is left as it is: the detector owns the move-aside.
      const folder = await readIsolatedCredentials(accountUuid);
      if (folder && (await sharesHost(folder.refreshToken))) {
        logger.warn(
          `[ACCOUNT_CONFIG_DIR] the folder of ${accountUuid} holds the ~/.claude login chain (#6800); refusing it and falling back to the token path`
        );
        return null;
      }
      const validate =
        deps.validateSnapshot ??
        (acct =>
          validateAndRecoverIsolatedSnapshot(acct, {
            // #1644: gate the destructive tier-b rotation on the cross-machine
            // family lease. NOTE (#4423): this runs in the session WRAPPER
            // process, so the lease lands in the wrapper's own manager singleton
            // and is NOT heartbeated by the daemon — it lapses at the hub TTL.
            acquireRotationLease: uuid => rotationLeaseManager.acquire(uuid),
            seedFn,
          }));
      const verdict = await validate(account);
      if (verdict === "ok") {
        return dir;
      }
      logger.warn(
        `[ACCOUNT_CONFIG_DIR] isolated snapshot for ${accountUuid} failed validation and recovery (#1635); falling back to env-token path`
      );
      return null;
    }

    // No isolated dir yet. A dead store token can't bootstrap one — defer to the
    // token path so its `unrefreshable` throw surfaces the re-login state (R4).
    if (account.unrefreshable) return null;

    // Issue #6800 (Task 1b (iii)): a store token that is the ~/.claude chain
    // never seeds a folder; the token path throws the re-login error.
    if (await sharesHost(account.refreshToken)) return null;

    // Bootstrap: seed from the store token (overwrite:false is a no-op if a
    // concurrent spawn already seeded). On success, native takes over rotation.
    await seedFn(account, { overwrite: false });
    return dir;
  } catch (err) {
    // Transient (FS error, etc.) — fall back to the env-token path rather than
    // fail the spawn (Fallback Preservation Rule). Never log token values.
    logger.warn(
      `[ACCOUNT_CONFIG_DIR] isolation resolve failed for ${accountUuid}; falling back to env-token path: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

/** Minimal structural seam for the bound-account read (test injection). */
interface AccountReader {
  get(accountUuid: string): Promise<ValidateAccountResult | null>;
  /**
   * The account index only: ids and addresses, no token values (`AccountStore.list()` reads
   * `index.json`). Optional so a fake store may leave it out; the tenant sign-in message then
   * names the uuid (#7085).
   */
  list?(): Promise<Array<{ accountUuid: string; emailAddress: string }>>;
}

/**
 * The email the account index records for `accountUuid`, or undefined. It reads the index alone
 * (`list()`), never a full record (`get()`) or a token file (#7085, PM ruling XR-1 X3); a read
 * error or a store without `list` leaves the tenant message on the uuid.
 */
async function indexedEmail(
  store: AccountReader,
  accountUuid: string
): Promise<string | undefined> {
  try {
    const entries = (await store.list?.()) ?? [];
    const email = entries.find(
      e => e.accountUuid === accountUuid
    )?.emailAddress;
    return email || undefined;
  } catch {
    return undefined;
  }
}

/** Minimal structural seam for the reactive refresh primitive (test injection). */
interface TokenRefresher {
  handleAuthFailure(
    accountUuid: string
  ): Promise<{ refreshed: boolean; accessToken?: string }>;
}

/** Optional dependency injection for offline unit testing (OR-4). */
export interface ResolveAccountTokenDeps {
  /** Defaults to the real `accountStore` singleton. */
  accountStore?: AccountReader;
  /** Defaults to a fresh `TokenRefreshService` over the real `accountStore`. */
  tokenRefreshService?: TokenRefresher;
  /** Clock seam. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Issue #1562: override the user-scope config provisioner (test seam).
   * Defaults to {@link provisionUserScopeConfigDir}.
   */
  provisionConfigDir?: (configDir: string) => Promise<ProvisionResult>;
  /**
   * Issue #1635: override the isolated-snapshot validator (test seam — the
   * real one probes the network). Defaults to
   * {@link validateAndRecoverIsolatedSnapshot}.
   */
  validateSnapshot?: (account: StoredAccount) => Promise<"ok" | "fallback">;
  /**
   * Issue #1643: override the legacy-dir migration (test seam — the real one
   * scans the filesystem and probes the network). Defaults to
   * {@link migrateLegacyIsolatedDir}. Kept OPTIONAL so the other consumers of
   * this interface (e.g. `resolveSpawnContextWindow`, #1556) compile unchanged.
   */
  migrateLegacy?: (accountUuid: string) => Promise<LegacyMigrationOutcome>;
  /**
   * Issue #4681: override how a provisioning outcome is reported (test seam).
   * Defaults to {@link reportProvisionOutcome}.
   */
  reportProvision?: (report: ProvisionReport) => void;
  /**
   * Issue #4349: the tenant predicate (test seam). Defaults to {@link isTenantVm}. On a tenant
   * the resolvers take the in-VM sign-in path ({@link resolveTenantConfigDir}) and never a token.
   */
  tenantVm?: () => boolean;
  /** Issue #4349: whether an account's own dir holds the binary's credential (test seam). */
  hasConfigDir?: (accountUuid: string) => Promise<boolean>;
  /**
   * Issue #6756: "is this process a test instance?" (test seam). Defaults to
   * {@link isTestInstanceProcess}, the instance-kind reading made once per process.
   */
  testInstance?: () => boolean;
  /**
   * Issue #6800: "is this refresh token the current ~/.claude token?" (test
   * seam). Defaults to `hostChainQuarantine.sharesHostChain`, which compares
   * sha256 fingerprints read fresh on each call.
   */
  sharesHostChain?: (
    refreshToken: string | null | undefined
  ) => Promise<boolean>;
}

/**
 * Issue #4349 (R3, Task 4(c)): the TENANT spawn binding. On a tenant VM a bound account is
 * selected ONLY by its own `CLAUDE_CONFIG_DIR`, the dir the customer signed in to with the
 * unmodified binary's `/login`: never seeded from the store, never probed or re-seeded
 * (`validateAndRecoverIsolatedSnapshot`), never rotated or bootstrapped by Hapimatic, and the
 * `HAPI_ACCOUNT_CONFIG_ISOLATION` kill switch does not apply (its fallback is token injection).
 *
 * Returns the dir, or `null` for: an unbound session (native Claude Code reads `~/.claude`,
 * nothing injected), and a bound account whose dir holds no credential — then
 * {@link resolveAccountTokenForSession} raises "sign in to this account". Since #6800 the
 * account `~/.claude.json` names binds its own dir here like any other account (R9). The user-scope
 * config (skills, CLAUDE.md, settings) is still linked into the dir — symlinks, never a
 * credential; a provisioning gap is logged, not a reason to inject a token.
 */
async function resolveTenantConfigDir(
  deps: ResolveAccountTokenDeps
): Promise<string | null> {
  const accountUuid = readBoundAccountUuid();
  if (!accountUuid) return null;
  if (!(await (deps.hasConfigDir ?? hasIsolatedConfigDir)(accountUuid)))
    return null;
  const dir = accountConfigDirFor(accountUuid);
  const provision = await (
    deps.provisionConfigDir ?? provisionUserScopeConfigDir
  )(dir).catch(() => null);
  if (
    provision &&
    (provision.failed.length > 0 || provision.conflicts.length > 0)
  ) {
    logger.warn(
      `[TENANT] user-scope config incomplete for ${accountUuid} (failed=[${provision.failed.join(", ")}], conflicts=[${provision.conflicts.join(", ")}]); spawning with its own config dir anyway (#4349)`
    );
  }
  return dir;
}

/** Issue #4349: true when the tenant path applies to this spawn. */
function tenantSpawn(deps: ResolveAccountTokenDeps): boolean {
  return (deps.tenantVm ?? isTenantVm)();
}

/**
 * Issue #7473: the folder whose `settings.json` is the user's own for this session, told
 * before a launcher picks the folder. It only looks at file entries: it links nothing, asks
 * no network and opens no login, so {@link resolveAccountConfigDirForSession} stays the one
 * place that prepares an account's folder. `null` when it cannot be told.
 */
export function sessionSettingsDir(): string | null {
  const accountUuid = readBoundAccountUuid();
  const tenant = isTenantVm();
  // No account folder, or a test instance, which runs on its own (#6980, #7030).
  if (
    !accountUuid ||
    readBoundApiKeyId() ||
    (isTestInstanceProcess() && !tenant)
  ) {
    return wrapperClaudeDir();
  }
  // As in the link step (`provisionUserScopeConfigDir`), an entry that cannot be looked at
  // counts as absent, and a link to nothing counts as present.
  const entry = (dir: string): Stats | null => {
    try {
      return lstatSync(join(dir, "settings.json"));
    } catch {
      return null;
    }
  };
  try {
    const host = join(homedir(), ".claude");
    const own = accountConfigDirFor(accountUuid);
    if (!entry(host)) return own;
    // A customer's machine keeps the account's folder also when it holds a file of its
    // own ({@link resolveTenantConfigDir}); elsewhere such a session runs on ~/.claude.
    return tenant && entry(own)?.isSymbolicLink() === false ? own : host;
  } catch {
    return null; // an account id that names no folder
  }
}

/** What {@link resolveAccountConfigDirForSession} reports about one provisioning run (#4681). */
export interface ProvisionReport {
  kind: "degraded" | "repaired";
  accountUuid: string;
  configDir: string;
  result: ProvisionResult;
  session: Session;
}

/**
 * Issue #4681: make an env-token fallback (and a self-repair) visible beyond a
 * session log line. A fallback goes to the server `error_logs` table (the web
 * `/error-logs` page, category `account-isolation-degraded`) and into the affected
 * session's chat; a repair is recorded once at info. Fire-and-forget and NEVER
 * throws — reporting must not change whether or how the session spawns.
 */
export function reportProvisionOutcome(report: ProvisionReport): void {
  try {
    const { kind, accountUuid, configDir, result, session } = report;
    const accountPrefix = accountUuid.slice(0, 8);
    const sessionId = session?.client?.sessionId ?? null;
    const context = JSON.stringify({
      accountUuidPrefix: accountPrefix,
      configDir,
      conflicts: result.conflicts,
      failed: result.failed,
      repaired: result.repaired,
    });
    if (kind === "repaired") {
      logger.reportError({
        message: `Account ${accountPrefix} isolated config dir self-repaired: restored the managed link(s) [${result.repaired.join(", ")}] over byte-identical copies`,
        category: "account-isolation-repaired",
        severity: "info",
        sessionId,
        context,
      });
      return;
    }
    const dims = [...result.conflicts, ...result.failed].join(", ");
    logger.reportError({
      message: `Account ${accountPrefix} spawned on the env-token path: isolated config dir has conflicts=[${result.conflicts.join(", ")}] failed=[${result.failed.join(", ")}]; the session cannot refresh its own token`,
      category: "account-isolation-degraded",
      severity: "warn",
      sessionId,
      context,
    });
    session?.client?.sendSessionEvent({
      type: "message",
      message:
        result.failed.length === 0
          ? `⚠️ Account isolation degraded: this session runs on an access token only and cannot refresh it itself, because ${configDir} has a real file, folder or foreign link where a managed link belongs (${dims}). Restore the link(s); details are in /error-logs under account-isolation-degraded.`
          : `⚠️ Account isolation degraded: this session runs on an access token only and cannot refresh it itself, because ${configDir} could not be provisioned (conflicts=[${result.conflicts.join(", ")}], failed=[${result.failed.join(", ")}]). Details are in /error-logs under account-isolation-degraded.`,
    });
  } catch (err) {
    // Reporting is best-effort; never affect the spawn.
    logger.debug(
      `[ACCOUNT_CONFIG_DIR] provision report failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Issue #8053: tell the person that this account's settings file was set aside,
 * in the chat of the session that is starting and on `/error-logs` (category
 * `account-settings-set-aside`). It names the kept file, and neither the
 * account's address or nickname nor anything that stood in the file. NEVER
 * throws: it must not change whether the session starts.
 */
export function reportSettingsSetAside(keptAt: string, session: Session): void {
  const message = `This account's own settings file could not be read, so it was set up again from this machine's settings. MCP servers and trusted folders that only this account had may be missing. The old file is kept at ${keptAt}.`;
  try {
    logger.reportError({
      message,
      category: "account-settings-set-aside",
      severity: "warn",
      sessionId: session?.client?.sessionId ?? null,
    });
    session?.client?.sendSessionEvent({ type: "message", message });
  } catch (err) {
    logger.debug(
      `[ACCOUNT_CONFIG_DIR] settings report failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Resolve the access token to inject for this session's bound account.
 *
 * - When no account is bound, returns the wrapper's launch-time
 *   `CLAUDE_CODE_OAUTH_TOKEN` — the node's instance credential, delivered
 *   explicitly by the daemon to unbound claude spawns (#3731 R0b/R2b) — or `null`
 *   when there is none, in which case the host-credential path is used unchanged
 *   (R2). Returning it makes the instance credential the session's EXPLICIT binding,
 *   so every launcher's unconditional ambient `BINDING_ENV_VARS` strip
 *   (`buildLauncherEnv` / `buildSdkSpawnEnv`) keeps it instead of dropping it. On
 *   the daemon path this value is exactly what the daemon delivered: on the tmux
 *   arm the per-pane `unset` in `buildTmuxEnvFileCommand` removes any
 *   tmux-inherited copy BEFORE the env file is sourced (#3731 R3); on the direct
 *   arm the daemon builds the child env with `buildSdkSpawnEnv`, which drops any
 *   ambient copy. On a node without an instance token (e.g. RP1) the daemon
 *   delivers none, so the result is `null` as before. A `hapi` started from a
 *   terminal whose shell exports `CLAUDE_CODE_OAUTH_TOKEN` now binds that token
 *   explicitly (the pty/tmux launchers used to strip it) — by design.
 * - Throws a clear error when the bound account is unknown, malformed, or
 *   `unrefreshable` — never a silent fallback to a different account or to host
 *   credentials (R3).
 * - Otherwise returns the account's current access token, force-refreshing via
 *   `TokenRefreshService.handleAuthFailure` when within the expiry buffer so a
 *   long-lived session crossing the expiry boundary respawns fresh (R1, R7, KD-6).
 *
 * The `session` parameter is retained per the issue's contract and is available
 * if a future caller needs `session.metadata`; the binding itself comes from the
 * process env (KD-3).
 */
/** Ruling R4M: how long the spawn copy waits for `.rotate.lock` before keeping the store record. */
const SPAWN_COPY_ROTATE_LOCK_WAIT_MS = 2_000;

export async function resolveAccountTokenForSession(
  session: Session,
  deps: ResolveAccountTokenDeps = {}
): Promise<string | null> {
  void session;
  const now = deps.now ?? Date.now;

  // Issue #4349 (R3): a TENANT VM never injects CLAUDE_CODE_OAUTH_TOKEN — not a stored token, not
  // the instance credential, not a refreshed one. An unbound session gets nothing (native reads
  // ~/.claude); a bound account — since #6800 including the one ~/.claude.json names (R9) —
  // reaches here only when its own dir holds no credential (resolveTenantConfigDir), so the
  // customer must sign in to it in the VM.
  if (tenantSpawn(deps)) {
    const bound = readBoundAccountUuid();
    if (!bound || readBoundApiKeyId()) return null;
    const email = await indexedEmail(deps.accountStore ?? accountStore, bound);
    const message = tenantSignInRequiredMessage(bound, email);
    logger.warn(`[TENANT] ${message}`);
    throw new Error(message);
  }

  // Issue #4568: an API-key session has NO account token — its only credential is
  // the vault key, which Claude Code reads through `hapi api-key-helper` (the
  // launcher only checks the binding, {@link verifyApiKeyForSession}).
  // Returning null here keeps any caller from handing it the wrapper's OAuth token
  // as a second credential.
  if (readBoundApiKeyId()) return null;

  const accountUuid = readBoundAccountUuid();
  // R2 — host-credential path. #3731 R2b: an unbound session's instance credential
  // (the token this wrapper was launched with) becomes its explicit binding.
  if (!accountUuid) return process.env.CLAUDE_CODE_OAUTH_TOKEN || null;

  const store = deps.accountStore ?? accountStore;
  // #7030 (R6): on a test instance only, a refusal that a new sign-in cures says so.
  const testInstance = (deps.testInstance ?? isTestInstanceProcess)();
  const remedy = testInstance ? `. ${signInAgainHereText()}` : "";
  const res = await store.get(accountUuid);
  if (res === null) {
    throw new Error(
      `Account-bound session references unknown accountUuid ${accountUuid}${remedy}`
    ); // R3
  }
  if (!res.ok) {
    // #7030 (R9): a test instance shows this text in the session, and a JSON parser's
    // message can quote the record, so it is left out there. The log names its class.
    if (testInstance) {
      const reason = res.error.startsWith("Invalid JSON")
        ? "it is not JSON"
        : "it does not fit the record's schema";
      logger.warn(
        `[TOKEN_REFRESH] account ${accountUuid}: this test instance's record cannot be used, because ${reason} (spawn refused)`
      );
    }
    throw new Error(
      `Account record for ${accountUuid} is malformed${testInstance ? "" : `: ${res.error}`}`
    ); // R3
  }
  let account = res.account;
  const sharesHost = deps.sharesHostChain ?? defaultSharesHostChain;
  // Issue #6800 (Task 1b, invariant I1): a store record that holds the
  // ~/.claude login chain is never injected. Two refreshers on one chain is the
  // #1520 race; the account needs a sign-in through Provider Accounts.
  if (!isEnvTokenAccount(account) && (await sharesHost(account.refreshToken))) {
    const node = hostname();
    logger.warn(
      `[TOKEN_REFRESH] account ${accountUuid} shares the ~/.claude login on ${node} — re-login required (spawn refused)`
    );
    throw new Error(
      `Account ${accountUuid} (${account.emailAddress}) shares the ~/.claude login on ${node} — re-login required${remedy}`
    );
  }
  // #4423: each spawn-failure throw below is preceded by a [TOKEN_REFRESH]-tagged
  // log line with the same wording — the soak filter matches tagged lines only,
  // and these messages are plain Errors. The thrown messages stay byte-identical.
  if (account.unrefreshable) {
    logger.warn(
      `[TOKEN_REFRESH] account ${accountUuid} is unrefreshable — user must re-login (spawn refused)`
    );
    throw new Error(
      `Account ${accountUuid} (${account.emailAddress}) is unrefreshable — user must re-login${remedy}`
    ); // R3
  }

  // Issue #2268: an env-token account carries a long-lived token with no refresh
  // token — inject it directly and return BEFORE the isolated-dir mirror and the
  // near-expiry safety net below. Env-token records have a synthesized
  // `expiresAt: 0`, so the near-expiry check would (a) treat the token as expired,
  // (b) call `handleAuthFailure` — which skips the kind, so no refresh happens —
  // and (c) throw "token expired and on-demand refresh failed". These accounts
  // are never Hapimatic-refreshed, so short-circuit here with the stored token.
  if (isEnvTokenAccount(account)) return account.accessToken;

  // Issue #7030 (R2, R3): on a test instance the folder below is the NODE's login. It is
  // never used and never copied into this store, and `.rotate.lock` is not taken, because
  // taking it writes into that folder. A record that holds the same login (an older
  // program's copy, or a sign-in that one also wrote to the folder) is refused: a session
  // on it would run on the node's login. With no login there to compare with, the start
  // goes on (limit N12), and one line per launch says so: at debug for an account the node
  // does not hold, which is the normal case.
  const offLimits = nodeAccountFoldersOffLimits(testInstance);
  let saidNotCompared = false;
  const refuseNodeLogin = async (record: StoredAccount): Promise<void> => {
    if (!offLimits) return;
    const compared = await compareWithFolderLogin(record);
    if (compared.kind === "not-made" && !saidNotCompared) {
      saidNotCompared = true;
      const line = `[TOKEN_REFRESH] account ${accountUuid}: this test instance's record was not compared with the node's own login (${compared.reason}); that does not stop this start (#7030)`;
      if (compared.reason === "absent") logger.debug(line);
      else logger.warn(line);
    }
    if (compared.kind === "same") {
      logger.warn(
        `[TOKEN_REFRESH] account ${accountUuid}: this test instance's record holds the node's own login (#7030) — a sign-in on this instance is needed (spawn refused)`
      );
      throw new Error(
        `The sign-in this test instance has for account ${accountUuid} (${record.emailAddress}) is the node's own login, and a test instance never uses it (#7030)${remedy}`
      );
    }
  };
  await refuseNodeLogin(account);

  // Issue #1635 (R7/F4): when this instance holds an isolated dir for the
  // account, the dir is the LIVE source of truth — the store copy froze at
  // seed time and diverges on native's first rotation (and under the #1635
  // race the store token is revoked-but-future-dated, so the expiry guard
  // below would happily inject it). Prefer the isolated tokens; mirror them
  // into the store best-effort so the UI badge stays fresh. This path is
  // reached on the isolation kill-switch, provisioning-conflict fallback, and
  // snapshot-recovery fallback. All R3 throws above/below stay byte-identical.
  if (!offLimits && (await hasIsolatedConfigDir(accountUuid))) {
    // Ruling R4M (the R4M table's row for this read): the folder pair and the
    // pending file are read, and the copy decided and made, under
    // `.rotate.lock`, so a rotation that is consuming the folder token and
    // parking its pair is never missed. A busy lock (a rotation or a repair in
    // progress) keeps the store record for this spawn, as a pending entry does.
    try {
      await withAccountCredentialLock(
        accountUuid,
        ROTATE_LOCK_NAME,
        async () => {
          const oauth = await readIsolatedCredentials(accountUuid);
          // Issue #6800 (invariant I1): a folder that holds the ~/.claude chain is
          // neither injected nor copied into the store; the independent store token
          // below is used instead.
          // Issue #5058 (R11): copy only a folder pair that is newer than the store
          // pair and not named consumed by a pending write-back. After an `unsaved`
          // the store holds the new pair and the folder the consumed one: the store
          // pair is injected instead. The copy merges under the store lock.
          const pending = oauth
            ? await readPendingWriteBack(accountUuid)
            : null;
          // A pending file that cannot be read may name the folder pair: treat it as
          // consumed (the review's F1).
          const consumed =
            pending?.kind === "unreadable" ||
            (pending?.kind === "entry" &&
              !!oauth &&
              pending.entry.fromFingerprint ===
                refreshTokenFingerprint(oauth.refreshToken));
          if (
            oauth &&
            oauth.accessToken !== account.accessToken &&
            oauth.expiresAt > account.expiresAt &&
            !consumed &&
            !(await sharesHost(oauth.refreshToken))
          ) {
            const pair = {
              accessToken: oauth.accessToken,
              refreshToken: oauth.refreshToken,
              expiresAt: oauth.expiresAt,
            };
            account = { ...account, ...pair };
            const maybeUpdate = (
              store as AccountReader & {
                update?: (
                  uuid: string,
                  fn: (current: StoredAccount) => StoredAccount
                ) => Promise<boolean>;
              }
            ).update;
            if (typeof maybeUpdate === "function") {
              // The review's F4: "newer" is decided again on the record read under
              // the store lock, so a pair written after the read above is kept.
              await maybeUpdate
                .call(store, accountUuid, current =>
                  pair.expiresAt > current.expiresAt
                    ? { ...current, ...pair }
                    : current
                )
                .catch((err: unknown) => {
                  // Best effort: never fail the spawn over a store write, but say so.
                  logger.warn(
                    `[TOKEN_REFRESH] could not copy the folder pair of ${accountUuid} into the store: ${err instanceof Error ? err.message : String(err)} (#5058)`
                  );
                });
            }
          }
        },
        { ...CREDENTIAL_LOCK_BUDGETS, waitMs: SPAWN_COPY_ROTATE_LOCK_WAIT_MS }
      );
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        logger.info(
          `[TOKEN_REFRESH] spawn for ${accountUuid}: a rotation or repair holds the account; the store record is used (#5058)`
        );
      } else {
        // Ruling RW1-A: any other lock error (EROFS, EACCES, EMFILE, a full
        // disk) is treated as busy too, so the env-token path below carries the
        // spawn as it did before round 4 (the Fallback Preservation Rule). The
        // line names the error class only: an fs error's message holds a path.
        const errorClass =
          (err as NodeJS.ErrnoException | null)?.code ??
          (err instanceof Error ? err.name : typeof err);
        logger.warn(
          `[TOKEN_REFRESH] spawn for ${accountUuid}: .rotate.lock failed (${errorClass}); treated as busy, the spawn goes on (#5058)`
        );
      }
    }
  }

  // R1/R7 near-expiry safety net. The daemon scheduler keeps tokens fresh in
  // steady state (KD-6); this covers the just-bound / no-scheduler edge cases.
  if (account.expiresAt - now() <= EXPIRY_BUFFER_MS) {
    // #5058 (review F7, named limit L6): this per-call service is never
    // started, so a pair it holds after a failed save ends with this call.
    const refresher =
      deps.tokenRefreshService ?? new TokenRefreshService({ accountStore });
    const { refreshed, accessToken } =
      await refresher.handleAuthFailure(accountUuid);
    if (refreshed && accessToken) return accessToken;

    // Not refreshed (transient failure, or a concurrent refresh already
    // updated the record) — re-read and re-check before deciding.
    const reread = await store.get(accountUuid);
    if (reread?.ok) {
      if (reread.account.unrefreshable) {
        logger.warn(
          `[TOKEN_REFRESH] account ${accountUuid} became unrefreshable during refresh — user must re-login (spawn refused)`
        );
        throw new Error(
          `Account ${accountUuid} became unrefreshable during refresh — user must re-login${remedy}`
        ); // R3
      }
      account = reread.account;
      // #7030: the record may have changed meanwhile, by a program that still copies.
      await refuseNodeLogin(account);
    }
    if (account.expiresAt <= now()) {
      // #7554 (LK13): no renewal is sent while a leftover save lock holds a file, so
      // name that cause. A test instance opens no folder of the node.
      const cause =
        !offLimits &&
        saveLockBlocked(
          join(
            accountConfigDirFor(accountUuid),
            NATIVE_STORAGE_WRITE_LOCK_NAME
          ),
          NATIVE_STORAGE_WRITE_LOCK_BUDGETS.staleMs
        )
          ? "this account's login lock cannot be taken on this node"
          : "on-demand refresh failed";
      logger.warn(
        `[TOKEN_REFRESH] account ${accountUuid} token expired and ${cause} (spawn refused)`
      );
      // #7030 (R6): the refresher never renews an account the node holds, so there only
      // a new sign-in helps. Elsewhere a renewal was tried and failed, perhaps for the
      // network, and the text stays as it is.
      const nothingRenewsIt =
        offLimits &&
        (await isIsolatedAccountAnywhere(accountUuid).catch(() => false));
      throw new Error(
        `Account ${accountUuid} token expired and ${cause}${nothingRenewsIt ? remedy : ""}`
      ); // R3
    }
  }

  return account.accessToken; // R1
}

/**
 * Issue #1506: resolve the `--model` value to pin for THIS process's bound
 * account, or `null` when no account is bound or anything goes wrong.
 *
 * Mirrors `resolveAccountTokenForSession`'s binding read (the binding is the
 * `HAPI_ACCOUNT_UUID` env var, NOT the `session`), but is intentionally
 * fail-SAFE rather than fail-LOUD: token resolution must abort the spawn when
 * the bound account is unusable, but a model-resolution miss must NEVER throw —
 * it degrades to `null` so the spawn proceeds with Claude Code's own model
 * selection. The caller (`runClaude`) consults this only when the session has
 * no explicit model, so `null` is always a safe answer.
 */
export async function resolveEntitledModelForBoundAccount(
  deps: ResolveAccountTokenDeps = {}
): Promise<string | null> {
  const accountUuid = readBoundAccountUuid();
  if (!accountUuid) return null; // no binding — host-credential path (R3)
  try {
    const store = deps.accountStore ?? accountStore;
    const res = await store.get(accountUuid);
    if (!res || !res.ok) return null; // unknown/malformed — fail safe (R6)
    return resolveEntitledModel(res.account);
  } catch {
    return null; // never throw into the spawn path
  }
}

/** Subscriptions whose 1M option is included, beside the Max class (#7428). */
const ONE_MILLION_PLANS: ReadonlySet<string> = new Set(["team", "enterprise"]);

/**
 * Issue #7428: whether this process's account includes the 1M context option
 * (`[1m]`): Max, Ultra, Team, Enterprise, or an API-key session. Pro, an
 * unknown plan and no bound account answer `false`. Fail-safe
 * like {@link resolveEntitledModelForBoundAccount}: it never throws.
 */
export async function boundAccountIncludesOneMillion(
  deps: ResolveAccountTokenDeps = {}
): Promise<boolean> {
  if (readBoundApiKeyId()) return true;
  const accountUuid = readBoundAccountUuid();
  if (!accountUuid) return false;
  try {
    const res = await (deps.accountStore ?? accountStore).get(accountUuid);
    if (!res?.ok) return false;
    const plan = res.account.subscriptionType;
    return (
      isMaxClassSubscription(plan) ||
      ONE_MILLION_PLANS.has(plan.trim().toLowerCase())
    );
  } catch {
    return false;
  }
}

/**
 * Issue #1488 (Gap 4): build the launcher spawn-args with the entitled `--model`
 * pin appended for an account-bound session, or return the input `claudeArgs`
 * unchanged.
 *
 * The SDK launcher threads the entitled model via the per-message
 * `EnhancedMode.model` (set by `runClaude.ts`'s #1506 block). The PTY/tmux launchers
 * consume the queue as raw text and spawn `claude` ONCE with fixed args, so they
 * never observe `mode.model`. This helper restores the #1506 pin at spawn time,
 * symmetric to the `resolveAccountTokenForSession` call those launchers already make
 * at entry.
 *
 * Invariants (preserve #1506 semantics):
 *   - Apply when no EXPLICIT user model is selected. The discriminator is the
 *     `resolvedSpawnModel` `[1m]` alias, NOT `modelMode` (issue #1608): for a
 *     bound-Max default-mode session, `syncSessionModes` overloads
 *     `modelMode = "opus"` for DISPLAY (via `setModelMode`), so `modelMode` alone
 *     can no longer distinguish an entitled pin from a real user "opus" choice by
 *     the time the PTY/tmux launcher reads `session.getModelMode()`. The
 *     `resolvedSpawnModel` (`session.getModel()`) still carries the `"opus[1m]"`
 *     alias the #1506 block set, which the UI never offers — so `[1m]` present
 *     ⇒ entitled pin (bypass the R3 guard); `[1m]` absent + `modelMode` explicit
 *     ⇒ user selection (honor R3).
 *   - If `claudeArgs` already carries a `--model` flag, leave it untouched (defensive).
 *   - Fail-safe: `resolveEntitledModelForBoundAccount` returns null on any miss, so a
 *     non-bound / non-Max / errored session spawns with its original args unchanged.
 *     The pin VALUE is re-derived (not copied from `resolvedSpawnModel`) so a stale
 *     `[1m]` alias on a now-unentitled account still no-ops.
 */
export async function buildEntitledModelArgs(
  modelMode: SessionModelMode | undefined,
  claudeArgs: string[] | undefined,
  deps: ResolveAccountTokenDeps = {},
  resolvedSpawnModel?: string
): Promise<string[]> {
  const base = claudeArgs ?? [];
  // Issue #1608: the runClaude-resolved spawn model carries the entitled
  // "opus[1m]" alias ONLY when the #1506 block fired for a bound-Max
  // default-mode session. In that case modelMode has been overloaded to "opus"
  // for DISPLAY (syncSessionModes -> setModelMode), which is NOT a user
  // selection -- so the R3 guard below must NOT treat it as one.
  // Issue #1633: the discriminator is an EXACT match against the entitled pin
  // alias, NOT a "[1m]"-substring check — explicit user selections can now
  // carry the suffix too ("fable[1m]"), and a substring check would
  // false-positive on them, bypass R3, and clobber Fable with opus[1m].
  const isEntitledPin = resolvedSpawnModel === ENTITLED_PIN_MODEL;
  // R3: never override an EXPLICIT user model selection. An entitled "[1m]" pin
  // is not a user selection (see above), so it bypasses this guard.
  if (!isEntitledPin && modelMode !== undefined && modelMode !== "default") {
    return base;
  }
  // Defensive: respect a model already present in claudeArgs.
  if (hasModelArg(base)) return base;
  const model = await resolveEntitledModelForBoundAccount(deps);
  if (!model) return base;
  return [...base, "--model", model];
}

/**
 * Whether a claude argv already names a model, as `--model <m>` or
 * `--model=<m>` (#6400). Claude Code accepts both spellings and keeps the LAST
 * `--model`, so an appended model would override a caller's `=` form; every
 * appender in this module skips when this is true, as {@link appendEffortArg}
 * does for `--effort=` (#6166).
 */
export function hasModelArg(args: readonly string[]): boolean {
  return args.some(a => a === "--model" || a.startsWith("--model="));
}

/** Where a claude argv names its model (#7428). */
export interface ModelArg {
  value: string | undefined;
  /** Index of the token that holds the value. */
  at: number;
  /** Written as `--model=<m>`. */
  joined: boolean;
}

/**
 * The LAST `--model <m>` or `--model=<m>` of a claude argv, or `undefined`
 * (#6400). Claude Code keeps the last model flag in either spelling (measured on
 * 2.1.321), so this is the model the child runs. Nothing after `--` is a flag.
 */
export function findModelArg(args: readonly string[]): ModelArg | undefined {
  let found: ModelArg | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "--model") {
      i += 1;
      found = { value: args[i], at: i, joined: false };
    } else if (a.startsWith("--model=")) {
      found = { value: a.slice("--model=".length), at: i, joined: true };
    }
  }
  return found;
}

/**
 * Append `--effort <effort>` to a claude argv (issue #2456; lifted out of
 * {@link resolveSpawnClaudeArgs} by #6166 so the local launcher uses it too).
 * A missing effort leaves the args unchanged, and so does an `--effort` already
 * present (`--effort <level>` or `--effort=<level>`): a user's own passthrough
 * wins. Returns a new array; the input is never mutated.
 */
export function appendEffortArg(
  args: string[],
  effort: string | undefined
): string[] {
  if (!effort) return args;
  if (args.some(a => a === "--effort" || a.startsWith("--effort="))) {
    return args;
  }
  return [...args, "--effort", effort];
}

/**
 * Issue #6617 (Matt 43a, 2026-11-11): the permission step of a tmux / pty
 * child's argv. Switch on, the live mode decides the flags, the bypass tokens
 * included ({@link relaunchPermissionArgs}), so a session started in bypass and
 * narrowed in the UI relaunches in the narrower mode. Switch off, the
 * pre-#6617 step ({@link withPermissionModeArg}).
 */
export function applySpawnPermissionArgs(
  args: string[],
  mode: string | undefined
): string[] {
  return permissionNarrowingHolds()
    ? relaunchPermissionArgs(args, mode, { appendMode: true })
    : withPermissionModeArg(args, mode);
}

/**
 * Issue #1608: resolve the final spawn args for the PTY/tmux launchers. Both
 * launchers previously inlined the identical `accountConfigDir ? raw :
 * buildEntitledModelArgs(...)` branch — this DRYs it and creates the test seam
 * the regression test drives.
 *
 *   - Explicit user selection (issue #1633 — checked FIRST, on BOTH paths):
 *     modelMode ∈ {sonnet, opus, fable} with a raw model that is not the
 *     entitled pin alias appends `--model <raw>` so the selection survives
 *     respawn/recovery. Native honors an explicit argv model over its own
 *     resolution; the #1551 oscillation was specific to the entitled AUTO-pin
 *     disagreeing with native's default resolution, which cannot occur for a
 *     stable explicit selection.
 *   - Isolated path (`accountConfigDir` set, #1551/#1562 default-on): native
 *     self-resolves the entitled model from the isolated credentials, so pass
 *     `claudeArgs` through untouched (R4). Pinning here would collide with
 *     native's resolution and oscillate modelMode → respawn → SIGTERM 143.
 *   - Env-token path (`accountConfigDir === null`): append the entitled
 *     `--model` pin, keying the entitled-vs-explicit decision off the
 *     runClaude-resolved spawn model (`session.getModel()` — carries the
 *     `[1m]` alias), NOT the #1506-overloaded `session.getModelMode()` (the
 *     #1608 root cause: `syncSessionModes` clobbers modelMode to "opus" before
 *     the launcher reads it).
 *
 * The `Pick<…>` structural type keeps the helper unit-testable.
 */
export async function resolveSpawnClaudeArgs(
  session: Pick<
    Session,
    "getModelMode" | "getModel" | "getEffort" | "getPermissionMode"
  >,
  accountConfigDir: string | null,
  claudeArgs: string[] | undefined,
  deps: ResolveAccountTokenDeps = {},
  opts: { permission?: boolean } = {}
): Promise<string[]> {
  const base = claudeArgs ?? [];
  const mode = session.getModelMode();
  const raw = session.getModel();
  // Issue #2456: reasoning-effort is orthogonal to model resolution — append it
  // to EVERY return path (the binary accepts --effort alongside any --model).
  // Idempotent: skip if a --effort already rode in via the claudeArgs passthrough.
  const effort = session.getEffort();
  // Issue #6218: the LIVE permission mode reaches the tmux / pty child as
  // `--permission-mode` on every return path too. It is read per launch, so a
  // relaunch follows the session's saved mode, not the start-time seed.
  // Issue #6617: the live mode also decides the bypass tokens (a start in
  // bypass narrowed in the UI drops them). `{ permission: false }` skips the
  // step, for the tmux launcher, which applies it per attempt instead.
  const permissionMode = session.getPermissionMode();
  const withEffort = (args: string[]): string[] => {
    const withEff = appendEffortArg(args, effort);
    return opts.permission === false
      ? withEff
      : applySpawnPermissionArgs(withEff, permissionMode);
  };

  // Issue #1633: an EXPLICIT user model selection must reach the child's argv
  // on BOTH paths — before this, nothing ever appended it: the isolated path
  // passed args through (native resolved its own default, dropping the
  // selection) and buildEntitledModelArgs' R3 guard only avoided OVERRIDING.
  // "Explicit" = modelMode set to a non-default value AND the raw model is NOT
  // the entitled pin alias (an entitled-default session has modelMode
  // display-overloaded to "opus" with raw "opus[1m]" — that is #1506's pin,
  // not a user selection, and on the isolated path appending it would
  // reintroduce the #1551 native-resolution collision). An explicit selection
  // is a single stable source of truth, so no oscillation risk applies.
  if (
    mode !== undefined &&
    mode !== "default" &&
    raw !== undefined &&
    raw !== ENTITLED_PIN_MODEL &&
    !hasModelArg(base)
  ) {
    return withEffort([...base, "--model", raw]);
  }

  // Issue #2456: a specific pinned raw Claude model id ("More models") displays
  // modelMode "default" (a concrete version id is not a bare alias, so
  // deriveModelModeFromRaw returns "default"), which the #1633 guard above skips.
  // A concrete, non-entitled raw model with a "default" display mode can ONLY be
  // a deliberate rawModel pin — an entitled default carries ENTITLED_PIN_MODEL and
  // a host default carries no raw — so it is a single stable source of truth with
  // no oscillation risk; append it to the child argv on the PTY/tmux path too.
  if (
    mode === "default" &&
    raw !== undefined &&
    raw !== ENTITLED_PIN_MODEL &&
    !hasModelArg(base)
  ) {
    return withEffort([...base, "--model", raw]);
  }

  if (accountConfigDir) return withEffort(base);
  return withEffort(await buildEntitledModelArgs(mode, claudeArgs, deps, raw));
}

/**
 * Issue #1488 (Gap 2): resolve the effective context-window size (max tokens) for a
 * spawn `--model` string, or `undefined` when it cannot be determined.
 *
 * The JSONL transcript the PTY/tmux scanner reads carries `message.model` (the bare
 * resolved id) and `message.usage` (token counts), but NOT the effective context
 * window — that lives behind the SDK `get_context_usage` control_request, which is
 * structurally unavailable on the non-SDK launchers (`--input-format stream-json` is a
 * `FORBIDDEN_CLAUDE_ARG`). Hapimatic does, however, know the model string it spawned.
 *
 * Rule: a `[1m]` suffix selects the 1M-context beta (1_000_000). Any other concrete
 * model gets 200_000, which is an ASSUMPTION: `ContextUsageDetector` marks it as one,
 * and the server shows the catalog's window instead (#7428). An absent model returns
 * `undefined` so the display degrades to model-name-only (the host-credential path with
 * no pinned model).
 */
export function resolveContextWindowForModel(
  modelArg: string | undefined
): number | undefined {
  if (!modelArg) return undefined;
  return modelArg.includes("[1m]")
    ? ONE_MILLION_TOKENS
    : ASSUMED_SMALL_WINDOW_TOKENS;
}

/**
 * Issue #1556: resolve the context window for a NON-SDK launcher (PTY/tmux) spawn,
 * covering BOTH the host/env-token path AND the CLAUDE_CONFIG_DIR-isolated path.
 *
 * Precedence:
 *   1. An explicit `--model <m>` or `--model=<m>` (#6400) in the spawn args
 *      wins: resolve the window from it.
 *      This covers a user selection (incl. the isolated explicit-selection pin
 *      #1633 appends via `resolveSpawnClaudeArgs`) AND the entitled `opus[1m]`
 *      pin the env-token path appends via `buildEntitledModelArgs`. Preserves
 *      the #1488 Gap 2 behavior unchanged.
 *   2. Otherwise, for a CLAUDE_CONFIG_DIR-isolated session (`accountConfigDir`
 *      non-null) carrying no `--model` pin (#1551 suppressed it for the isolated
 *      default-mode path), derive the window from the entitled model native
 *      self-resolves from the isolated credentials — the SAME model the
 *      non-isolated path pins. `opus[1m]`/`fable[1m]` (Max) → 1M; null
 *      (non-Max/unknown) → undefined → detector no-ops (R4 — never assert a
 *      wrong denominator).
 *   3. Otherwise undefined (host-credential path with no pin — detector no-ops,
 *      unchanged from #1488).
 *
 * This NEVER mutates `spawnArgs` — it only reads them — so it cannot re-add a
 * `--model` spawn argument for isolated sessions (#1556 AC #3 / R3).
 */
export async function resolveSpawnContextWindow(
  spawnArgs: string[],
  accountConfigDir: string | null,
  deps: ResolveAccountTokenDeps = {}
): Promise<number | undefined> {
  const explicitModel = findModelArg(spawnArgs)?.value;
  if (explicitModel) return resolveContextWindowForModel(explicitModel);
  if (accountConfigDir) {
    const entitled = await resolveEntitledModelForBoundAccount(deps);
    return resolveContextWindowForModel(entitled ?? undefined);
  }
  return undefined;
}
