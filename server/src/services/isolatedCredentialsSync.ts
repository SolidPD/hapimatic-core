// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  SIGN_IN_MARKER_FILE,
  parseSignInMarker,
  parseSignInMarkerWrittenAt,
  type SignInMarker,
} from "@hapi/protocol";
import { accountFoldersOffLimits } from "@hapi/protocol/accountConfigLayout";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import { getServerInstanceKind } from "./serverInstanceKind";

/**
 * Write-through of a freshly-obtained OAuth token into an account's EXISTING
 * isolated credentials file(s).
 *
 * Why this exists: the web Add Account flow (`AccountLoginService.complete()`)
 * persists only the account store (`<dataDir>/accounts/<uuid>.json`), but every
 * token READER resolves the isolated dir FIRST and unconditionally —
 * `UsageService.resolveToken()` (`server/src/accounts/usageService.ts`) Tier 1,
 * and the cli-side `resolveAccountTokenForSession()`
 * (`cli/src/claude/accountTokenInjection.ts`). So a successful interactive
 * re-login was invisible to those readers: they kept serving the DEAD token
 * from the isolated dir, and the Usage card kept rendering "Re-login required"
 * after a login that had in fact succeeded. Observed on RP1 2026-09-04 — the
 * store was rewritten at 19:27:12Z with a token valid until 03:27Z, while the
 * isolated dir still held the expired one four and a half minutes later.
 *
 * A user who has just completed a full interactive OAuth login holds, by
 * definition, the newest generation of that refresh-token family — so writing
 * it over an older on-disk snapshot supersedes rather than races it. This is
 * the one write path where that is unambiguously true, which is why the
 * write-through lives here and not in a general-purpose store helper.
 *
 * 🔴 LOAD-BEARING INVARIANT — update-only, never create. This function writes
 * ONLY to a `.credentials.json` that already exists. Creating one would newly
 * mark the account as "isolated", and `TokenRefreshService.tick()`
 * (`cli/src/accounts/tokenRefreshService.ts`) DEFERS every isolated account to
 * native Claude Code — so creating a dir here would silently remove that
 * account from Hapimatic's proactive refresh coverage and expose it to the
 * starvation bug tracked in #3541. An account with no isolated dir is served
 * from the store (Tier 2), which this login path already wrote correctly.
 *
 * Merge semantics: the token fields are replaced. `subscriptionType` and
 * `rateLimitTier`, which native Claude Code writes too, are replaced only by a
 * value this sign-in's own profile named, and PRESERVED when it named none
 * (#6113). Any unrecognized key is preserved, so this write never degrades
 * identity metadata that another writer owns.
 *
 * Issue #6161 (R3): the sign-in also writes its deadline,
 * `claudeAiOauth.refreshTokenExpiresAt`, and removes `loginEnded`. Before #6161
 * the spread kept the DEAD login's deadline and `loginEnded: "time_limit"`, so
 * Claude Code and every other instance on the machine read a stale end date.
 */

/**
 * Canonical UUID format (8-4-4-4-12 hex). `accountUuid` is used as a filesystem
 * path component, so this is the path-traversal defense. Mirrors `UUID_REGEX`
 * in `accountService.ts` (the server package cannot import the cli-side store,
 * so the constant is duplicated exactly as that service duplicates it).
 */
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The token fields a completed login supersedes. */
export interface FreshOauthToken {
  accessToken: string;
  refreshToken: string;
  /** Unix epoch ms. */
  expiresAt: number;
  scopes: string[];
  /**
   * Issue #6161 (R3): this sign-in's deadline (epoch ms, from `signInDeadline`).
   * REQUIRED, so no caller can omit it and leave the old login's value in place
   * through the spread below (the pre-#6161 bug). Written as a finite number,
   * never `null` or `0`. Its source tag never goes into `claudeAiOauth`: Claude
   * Code rebuilds that object from a fixed key list on every save.
   */
  refreshTokenExpiresAt: number;
  /**
   * Issue #6113: the plan this sign-in's profile named. Empty or absent leaves
   * the file's own value: Claude Code renews the plan in this file by itself, so
   * a plan the store merely kept can be older and is never passed here.
   */
  subscriptionType?: string;
  rateLimitTier?: string;
}

export interface IsolatedCredentialsSyncOptions {
  /**
   * Machine-global isolated-config base — mirrors `configuration.accountConfigsDir`
   * (`cli/src/configuration.ts`, #1643). Defaults to
   * `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs`.
   */
  accountConfigsDir?: string;
  /**
   * Per-instance legacy layout base (`<dataDir>/account-configs`), the
   * `HAPI_ACCOUNT_CONFIG_SHARED=0` kill-switch layout. Supplied via `dataDir`
   * unless overridden directly.
   */
  perInstanceConfigsDir?: string;
  /** `HAPI_HOME`-rooted data dir; used to derive `perInstanceConfigsDir`. */
  dataDir?: string;
  /**
   * Issue #7251 (R1, R2, R8): the layout this instance's sessions read, as the
   * server resolved it (`resolveAccountConfigsLayout`): true or absent for the
   * machine-wide folder, false for the per-instance folder
   * (`HAPI_ACCOUNT_CONFIG_SHARED=0/false/no/off`). It picks the one folder a
   * sign-in writes and which folder the deadline and sign-in time readers try
   * first. {@link resolveIsolatedCredentialPaths} ignores it (K3: the chain
   * facts keep the machine-wide-first order).
   */
  accountConfigsShared?: boolean;
  /** Issue #7251 (R9): where a skipped write is reported; defaults to console.log. */
  log?: (line: string) => void;
  /** Issue #7030: this server's kind; defaults to the boot's reading. */
  instanceKind?: InstanceKind;
  /** Issue #7030: whether this is a tenant VM; defaults to the machine's markers. */
  tenantVm?: () => boolean;
}

/** Issue #7251: the two account-folder layouts, as a log line names them. */
type CredentialFolderKind = "machine-wide" | "per-instance";

/** The on-disk shape of a `.credentials.json`; unknown keys are preserved. */
interface ClaudeAiOauthFile {
  claudeAiOauth?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * The isolated credential paths a token reader would consult, in the SAME
 * priority order as `UsageService.resolveToken()` Tier 1 (machine-global first,
 * then the per-instance kill-switch layout). Exported for tests and for callers
 * that want to report which locations were considered.
 */
export function resolveIsolatedCredentialPaths(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): string[] {
  const paths = layoutCredentialPaths(accountUuid, opts);
  if (paths === null) return [];
  return paths.perInstance === null
    ? [paths.machineWide]
    : [paths.machineWide, paths.perInstance];
}

/**
 * Issue #7251: the account's credentials path in each layout: the
 * machine-wide base and, when one is configured, the per-instance base. Null
 * for an invalid uuid (path-traversal defense).
 */
function layoutCredentialPaths(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions
): { machineWide: string; perInstance: string | null } | null {
  if (!UUID_REGEX.test(accountUuid)) return null;
  const xdgBase =
    process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const machineWideBase =
    opts.accountConfigsDir ?? join(xdgBase, "hapimatic", "account-configs");
  const perInstanceBase =
    opts.perInstanceConfigsDir ??
    (opts.dataDir ? join(opts.dataDir, "account-configs") : null);
  return {
    machineWide: join(machineWideBase, accountUuid, ".credentials.json"),
    perInstance:
      perInstanceBase === null
        ? null
        : join(perInstanceBase, accountUuid, ".credentials.json"),
  };
}

/**
 * Issue #7030: whether the machine-wide folder is the node's login, which this
 * test instance leaves alone. A layout nobody named counts as the machine-wide one.
 */
export function machineWideOffLimits(
  opts: IsolatedCredentialsSyncOptions
): boolean {
  return accountFoldersOffLimits(
    opts.instanceKind ?? getServerInstanceKind(),
    opts.accountConfigsShared !== false,
    (opts.tenantVm ?? isTenantVm)()
  );
}

/**
 * Issue #7030: whether a store record's refresh token is the one the node's own
 * folder holds now, asked only where that folder is off limits (elsewhere false).
 * A caller then sends none of the record's tokens. It compares hashes, with the
 * machine-wide file only: the instance's own folder is not the node's login. A file
 * that is missing or cannot be read has nothing to compare with, so false (limit
 * N12). Never logs.
 */
export function recordHoldsNodeLogin(
  record: { accountUuid: string; refreshToken?: string | null },
  opts: IsolatedCredentialsSyncOptions = {}
): boolean {
  if (!record.refreshToken || !machineWideOffLimits(opts)) return false;
  const paths = layoutCredentialPaths(record.accountUuid, opts);
  if (paths === null) return false;
  return (
    readCredentialFacts(paths.machineWide, "isolated")?.fingerprint ===
    createHash("sha256").update(record.refreshToken).digest("hex")
  );
}

/**
 * Issue #7030: whether nothing on this test instance renews a sign-in to this account
 * (limit N2), because the node's folder for it exists, or one left in the instance's own
 * data. The daemon defers for either; it also defers for a folder in another instance's
 * home, which is not looked for here. False wherever the node's folders are not off limits.
 */
export function signInNotRenewedHere(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): boolean {
  if (!machineWideOffLimits(opts)) return false;
  const paths = layoutCredentialPaths(accountUuid, opts);
  return (
    paths !== null &&
    [paths.machineWide, paths.perInstance].some(
      path => path !== null && existsSync(path)
    )
  );
}

/**
 * Issue #7251 (R8): the order the folder deadline and sign-in time readers
 * try: the per-instance layout first under that layout, else today's order.
 * Issue #7030: never the machine-wide file (always the first path) where it is the
 * node's login; its dates say nothing about this instance's record.
 */
function readerCredentialPaths(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions
): string[] {
  const paths = resolveIsolatedCredentialPaths(accountUuid, opts);
  if (machineWideOffLimits(opts)) return paths.slice(1);
  return opts.accountConfigsShared === false ? paths.reverse() : paths;
}

/**
 * Issue #7251 (R1, R2, R3, R6): the ONE credentials file a sign-in may update,
 * or null.
 *
 * - Per-instance layout (`accountConfigsShared === false`): this instance's
 *   per-instance file when it exists, never the machine-wide one.
 * - Machine-wide layout (true, or absent): the machine-wide file when it
 *   exists; else this instance's own per-instance file when it exists (R6,
 *   ruling D1: with the machine-wide file absent, the next spawn's legacy
 *   migration and the mirror would otherwise bring the older chain of that
 *   leftover back over this sign-in); else null.
 *
 * Update-only: a file is never created here (#3541).
 */
export function resolveSignInWriteTarget(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): string | null {
  const paths = layoutCredentialPaths(accountUuid, opts);
  if (paths === null) return null;
  if (opts.accountConfigsShared === false) {
    return paths.perInstance !== null && existsSync(paths.perInstance)
      ? paths.perInstance
      : null;
  }
  if (existsSync(paths.machineWide)) return paths.machineWide;
  if (paths.perInstance !== null && existsSync(paths.perInstance)) {
    return paths.perInstance;
  }
  return null;
}

/** Issue #7251 (R9): one line per skipped write; the uuid's first 8 only. */
function logSignInSkip(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions,
  what: string
): void {
  (opts.log ?? console.log)(
    `[accounts] sign-in ${accountUuid.slice(0, 8)}: ${what}`
  );
}

/** The layout's kind, as {@link resolveSignInWriteTarget}'s caller names it. */
function layoutKind(
  opts: IsolatedCredentialsSyncOptions
): CredentialFolderKind {
  return opts.accountConfigsShared === false ? "per-instance" : "machine-wide";
}

/**
 * Issue #3784: the sha256-hex fingerprint of THIS node's isolated refresh-token
 * chain for `accountUuid` (the FIRST existing isolated credentials file, in the
 * same priority order as {@link resolveIsolatedCredentialPaths} / the daemon's
 * reader), or null when the account owns no readable isolated dir on this node.
 * NEVER returns or logs the raw token — only its fingerprint. Identical to the
 * cli `refreshTokenFingerprint` (`createHash("sha256")…digest("hex")`) so the
 * cross-node comparison in `TokenRefreshService` matches byte-for-byte.
 */
export function isolatedChainFingerprint(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): string | null {
  return firstFingerprint(readIsolatedLayouts(accountUuid, opts));
}

/** Issue #6997: one credentials file's chain facts — a hash and a time, never a token. */
export interface ChainLayoutFacts {
  /** sha256 hex of the file's refresh token, or null when it holds none. */
  fingerprint: string | null;
  /** The file's `claudeAiOauth.refreshTokenExpiresAt` (epoch ms), or null. */
  deadlineAt: number | null;
  /** An account folder layout, or the node's own `~/.claude` login. */
  source: "isolated" | "host";
}

/** Issue #6997: a sign-in marker's comparable facts. */
export interface ChainMarkerFacts {
  /** The refresh fingerprint the marker names, or null. */
  fingerprint: string | null;
  /** The marker's `writtenAt` (epoch ms), or null. */
  writtenAt: number | null;
}

/** Issue #6997: what this node reports for an account's chain (hashes and times only). */
export interface IsolatedChainFacts {
  /** Exactly {@link isolatedChainFingerprint}'s answer (the first folder layout with a token). */
  fingerprint: string | null;
  /** Every non-null fingerprint, across every folder layout and the host login. */
  layoutFingerprints: string[];
  /** The first existing folder layout's deadline, as {@link readFolderDeadline}. */
  deadlineAt: number | null;
  /** Each folder layout that exists (in order), then the host login when it is this account. */
  layouts: ChainLayoutFacts[];
  /** Every sign-in marker found beside a folder layout. */
  markers: ChainMarkerFacts[];
  /**
   * #6997 PR 2 (S1): true when a chain source exists but could not be read: a
   * folder layout or the host login's credentials file that does not parse, a
   * `~/.claude.json` that does not parse (so whether the host login is this
   * account is unknown), or a sign-in marker that cannot be read or holds
   * neither a fingerprint nor a time. The facts above then may miss a chain, so
   * a peer must not treat this node as covered on the remote-only path. Always
   * set by {@link isolatedChainFacts}; absent only in a reply from a node
   * before PR 2.
   */
  unreadable?: boolean;
}

/** Issue #6997: the chain-facts reader's options. */
export interface ChainFactsOptions extends IsolatedCredentialsSyncOptions {
  /** The home whose `~/.claude` login is checked (default `homedir()`). */
  homeDir?: string;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** One parse of a credentials file: its fingerprint and deadline, or null when unreadable. */
function readCredentialFacts(
  path: string,
  source: ChainLayoutFacts["source"]
): ChainLayoutFacts | null {
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf-8")
    ) as ClaudeAiOauthFile | null;
    const oauth =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.claudeAiOauth === "object" &&
      parsed.claudeAiOauth !== null
        ? (parsed.claudeAiOauth as {
            refreshToken?: unknown;
            refreshTokenExpiresAt?: unknown;
          })
        : null;
    const refreshToken = oauth?.refreshToken;
    return {
      fingerprint:
        typeof refreshToken === "string" && refreshToken.length > 0
          ? createHash("sha256").update(refreshToken).digest("hex")
          : null,
      deadlineAt: finiteOrNull(oauth?.refreshTokenExpiresAt),
      source,
    };
  } catch {
    return null;
  }
}

/**
 * Every existing folder layout's facts, in {@link resolveIsolatedCredentialPaths}
 * order. An unreadable or corrupt file reads as no fingerprint and no deadline,
 * so it is skipped by the fingerprint's fall-through and stops the deadline's;
 * `onUnreadable` is told (#6997 PR 2, S1).
 */
function readIsolatedLayouts(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions,
  onUnreadable: () => void = () => {}
): ChainLayoutFacts[] {
  const layouts: ChainLayoutFacts[] = [];
  for (const path of resolveIsolatedCredentialPaths(accountUuid, opts)) {
    if (!existsSync(path)) continue;
    const facts = readCredentialFacts(path, "isolated");
    if (!facts) onUnreadable();
    layouts.push(
      facts ?? { fingerprint: null, deadlineAt: null, source: "isolated" }
    );
  }
  return layouts;
}

/** The first layout with a fingerprint — the fall-through #3784 always used. */
function firstFingerprint(layouts: ChainLayoutFacts[]): string | null {
  return layouts.find(l => l.fingerprint !== null)?.fingerprint ?? null;
}

/**
 * Issue #6997 (M5): the node's own `~/.claude` login chain when `~/.claude.json`
 * names this account (`oauthAccount.accountUuid`), else null. A holder running
 * on its host login is then covered and compared like a folder. Reads the
 * identity file for the uuid only, and the credentials file for a hash and a
 * time. Never throws. #6997 PR 2 (S1): an identity file or a credentials file
 * that exists but does not parse calls `onUnreadable`, because the host chain
 * may then be this account's and is not reported; a missing one does not.
 */
function readHostLoginFacts(
  accountUuid: string,
  homeDir: string,
  onUnreadable: () => void
): ChainLayoutFacts | null {
  const identityPath = join(homeDir, ".claude.json");
  if (!existsSync(identityPath)) return null;
  try {
    const identity = JSON.parse(readFileSync(identityPath, "utf-8")) as {
      oauthAccount?: { accountUuid?: unknown };
    } | null;
    const named = identity?.oauthAccount?.accountUuid;
    if (
      typeof named !== "string" ||
      named.toLowerCase() !== accountUuid.toLowerCase()
    ) {
      return null;
    }
  } catch {
    onUnreadable();
    return null;
  }
  const path = join(homeDir, ".claude", ".credentials.json");
  if (!existsSync(path)) return null;
  const facts = readCredentialFacts(path, "host");
  if (!facts) onUnreadable();
  return facts;
}

/**
 * Every sign-in marker beside a folder layout, in path order. #6997 PR 2 (S1):
 * a marker file that cannot be read, or that holds neither a fingerprint nor a
 * time, calls `onUnreadable`.
 */
function readSignInMarkers(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions,
  onUnreadable: () => void
): ChainMarkerFacts[] {
  const markers: ChainMarkerFacts[] = [];
  for (const credentialsPath of resolveIsolatedCredentialPaths(
    accountUuid,
    opts
  )) {
    const path = join(dirname(credentialsPath), SIGN_IN_MARKER_FILE);
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, "utf-8");
      const facts = {
        fingerprint: parseSignInMarker(raw),
        writtenAt: parseSignInMarkerWrittenAt(raw),
      };
      if (facts.fingerprint !== null || facts.writtenAt !== null) {
        markers.push(facts);
      } else {
        onUnreadable();
      }
    } catch {
      onUnreadable();
    }
  }
  return markers;
}

/**
 * Issue #6997 (R3, Task 4): this node's chain facts for `accountUuid`, for the
 * cross-node independence check. Each folder layout's fingerprint and deadline
 * come from ONE parse of that layout's file, so a deadline always belongs to the
 * fingerprint beside it (M10). The node's own `~/.claude` login joins as one
 * more layout when it is this account (M5), and every sign-in marker is
 * reported (M2), with `unreadable` when a source exists but cannot be read
 * (S1, #6997 PR 2). The top-level `fingerprint` and `deadlineAt` keep
 * {@link isolatedChainFingerprint}'s and {@link readFolderDeadline}'s answers
 * for older callers. Hashes and times only; never returns or logs a token.
 */
export function isolatedChainFacts(
  accountUuid: string,
  opts: ChainFactsOptions = {}
): IsolatedChainFacts {
  if (!UUID_REGEX.test(accountUuid)) {
    return {
      fingerprint: null,
      layoutFingerprints: [],
      deadlineAt: null,
      layouts: [],
      markers: [],
      unreadable: false,
    };
  }
  let unreadable = false;
  const markUnreadable = (): void => {
    unreadable = true;
  };
  const isolated = readIsolatedLayouts(accountUuid, opts, markUnreadable);
  const host = readHostLoginFacts(
    accountUuid,
    opts.homeDir ?? homedir(),
    markUnreadable
  );
  const layouts = host ? [...isolated, host] : isolated;
  const markers = readSignInMarkers(accountUuid, opts, markUnreadable);
  return {
    fingerprint: firstFingerprint(isolated),
    layoutFingerprints: [
      ...new Set(
        layouts.flatMap(l => (l.fingerprint === null ? [] : [l.fingerprint]))
      ),
    ],
    deadlineAt: isolated[0]?.deadlineAt ?? null,
    layouts,
    markers,
    unreadable,
  };
}

/**
 * Issue #6161 (Task 8, R8): the account folder's own deadline — the FIRST
 * existing credentials file, in {@link resolveIsolatedCredentialPaths} order
 * (per-instance first under that layout, #7251 R8), and
 * its `claudeAiOauth.refreshTokenExpiresAt` when that is a finite number. Claude
 * Code writes this value at its own sign-in and keeps it on a refresh.
 *
 * Unlike {@link isolatedChainFingerprint} there is NO fall-through: when the
 * first existing file is unreadable, malformed or holds no finite number, the
 * answer is null, never another layout's value. Never throws; never returns or
 * logs a token.
 */
export function readFolderDeadline(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): number | null {
  for (const path of readerCredentialPaths(accountUuid, opts)) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) return null;
      const oauth = (parsed as ClaudeAiOauthFile).claudeAiOauth;
      if (typeof oauth !== "object" || oauth === null) return null;
      const value = (oauth as { refreshTokenExpiresAt?: unknown })
        .refreshTokenExpiresAt;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Issue #6161 (DEC-1, Task 8): the time in the account folder's sign-in marker
 * ({@link SIGN_IN_MARKER_FILE}) as epoch ms — the first existing marker file in
 * {@link resolveIsolatedCredentialPaths} order (per-instance first under that
 * layout, #7251 R8) decides — or null when there is
 * none or it does not parse. The credentials file need not exist: the marker is
 * written whenever the folder exists. Never throws.
 */
export function readFolderSignInAt(
  accountUuid: string,
  opts: IsolatedCredentialsSyncOptions = {}
): number | null {
  for (const credentialsPath of readerCredentialPaths(accountUuid, opts)) {
    const path = join(dirname(credentialsPath), SIGN_IN_MARKER_FILE);
    if (!existsSync(path)) continue;
    try {
      return parseSignInMarkerWrittenAt(readFileSync(path, "utf-8"));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Merge `token` into the ONE isolated credentials file this sign-in may update
 * ({@link resolveSignInWriteTarget}: the folder of the layout this instance's
 * sessions read, #7251) and return the paths actually updated: that one, or
 * none when the account owns no file there (the normal, correct outcome for a
 * store-only account). Before #7251 it wrote every existing layout, so under a
 * mixed layout one refresh token sat in two folders whose locks are not shared.
 *
 * Best-effort by contract: never throws. A login that succeeded must not be
 * reported as failed because a secondary cache could not be refreshed — the
 * store write already happened and is authoritative for a non-isolated account.
 * Each skip or failure logs one line naming the layout kind and the reason
 * (#7251 R9), never a token or a path.
 */
export function syncIsolatedCredentials(
  accountUuid: string,
  token: FreshOauthToken,
  opts: IsolatedCredentialsSyncOptions = {}
): string[] {
  const updated: string[] = [];
  if (!UUID_REGEX.test(accountUuid)) return updated;
  // Update-only: a missing file means this account is not isolated at this
  // layout. Creating it would change the account's refresh ownership (#3541).
  const path = resolveSignInWriteTarget(accountUuid, opts);
  if (path === null) {
    logSignInSkip(
      accountUuid,
      opts,
      `write-through skipped the ${layoutKind(opts)} file (absent)`
    );
    return updated;
  }
  const kind: CredentialFolderKind =
    path === layoutCredentialPaths(accountUuid, opts)?.machineWide
      ? "machine-wide"
      : "per-instance";
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf-8")
    ) as ClaudeAiOauthFile | null;
    // A non-object (or null) file is corrupt; overwriting it would discard
    // whatever a concurrent writer is mid-way through. Leave it for the
    // spawn-time recovery path, which probes and re-seeds under a lock.
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      logSignInSkip(
        accountUuid,
        opts,
        `write-through skipped the ${kind} file (not-an-object)`
      );
      return updated;
    }
    const existingOauth =
      typeof parsed.claudeAiOauth === "object" &&
      parsed.claudeAiOauth !== null &&
      !Array.isArray(parsed.claudeAiOauth)
        ? parsed.claudeAiOauth
        : {};
    // Issue #6161 (R3): drop `loginEnded`, which a dead login's clear wrote;
    // this sign-in is a live login.
    const keptOauth: Record<string, unknown> = { ...existingOauth };
    delete keptOauth.loginEnded;
    const next: ClaudeAiOauthFile = {
      ...parsed,
      claudeAiOauth: {
        // Preserve any unknown key, and the plan fields this sign-in's profile
        // did not name (#6113): native Claude Code writes those too.
        ...keptOauth,
        ...(token.subscriptionType?.trim()
          ? { subscriptionType: token.subscriptionType }
          : {}),
        ...(token.rateLimitTier?.trim()
          ? { rateLimitTier: token.rateLimitTier }
          : {}),
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: token.expiresAt,
        scopes: token.scopes,
        refreshTokenExpiresAt: token.refreshTokenExpiresAt,
      },
    };
    atomicWrite600(path, JSON.stringify(next, null, 2));
    updated.push(path);
  } catch {
    // Unreadable, unparseable, or unwritable — non-fatal. The store copy
    // still carries the fresh token and spawn-time recovery self-heals.
    logSignInSkip(
      accountUuid,
      opts,
      `write-through skipped the ${kind} file (write-failed)`
    );
  }
  return updated;
}

/**
 * Issue #6800 (round 2, R2-1): leave the sign-in marker ({@link SIGN_IN_MARKER_FILE})
 * naming only the sha256 fingerprint of the refresh token this sign-in
 * produced. Another instance on this machine lifts its own `host-chain-shared`
 * flag only when the folder's token matches it.
 *
 * Issue #7251 (R7): the marker goes in the folder of the layout this instance's
 * sessions read (`opts.accountConfigsShared`) whenever that folder exists,
 * whether or not its credentials file does (the #6800 round-2 design: the
 * shared-chain quarantine moves the file aside and leaves the folder, and the
 * marker must be there when the next spawn re-seeds it), and beside each
 * credentials file in `updatedPaths` (the write-through's result, which under
 * R6 can be this instance's per-instance leftover). Never in the other
 * layout's folder otherwise.
 *
 * Never creates a folder (the same #3541 reason as the write-through above).
 * Best-effort by contract: never throws; returns the marker paths written.
 */
export function writeSignInMarker(
  accountUuid: string,
  refreshToken: string,
  opts: IsolatedCredentialsSyncOptions = {},
  now: () => number = Date.now,
  updatedPaths: readonly string[] = []
): string[] {
  const written: string[] = [];
  if (!refreshToken) return written;
  const paths = layoutCredentialPaths(accountUuid, opts);
  if (paths === null) return written;
  const marker: SignInMarker = {
    version: 1,
    refreshFingerprint: createHash("sha256").update(refreshToken).digest("hex"),
    writtenAt: new Date(now()).toISOString(),
  };
  const kind = layoutKind(opts);
  const layoutPath =
    kind === "per-instance" ? paths.perInstance : paths.machineWide;
  const known = resolveIsolatedCredentialPaths(accountUuid, opts);
  const dirs = new Set<string>();
  if (layoutPath !== null) dirs.add(dirname(layoutPath));
  for (const updated of updatedPaths) {
    // Only a credentials path of this account; anything else is ignored.
    if (known.includes(updated)) dirs.add(dirname(updated));
  }
  for (const dir of dirs) {
    const dirKind: CredentialFolderKind =
      dir === dirname(paths.machineWide) ? "machine-wide" : "per-instance";
    if (!existsSync(dir)) {
      logSignInSkip(
        accountUuid,
        opts,
        `marker skipped the ${dirKind} folder (absent)`
      );
      continue;
    }
    try {
      const path = join(dir, SIGN_IN_MARKER_FILE);
      atomicWrite600(path, JSON.stringify(marker, null, 2));
      written.push(path);
    } catch {
      // Best-effort: a missing marker only leaves the flag on the other
      // instances until a sign-in there, which is the safe side.
      logSignInSkip(
        accountUuid,
        opts,
        `marker skipped the ${dirKind} folder (write-failed)`
      );
    }
  }
  if (layoutPath === null) {
    logSignInSkip(
      accountUuid,
      opts,
      `marker skipped the ${kind} folder (absent)`
    );
  }
  return written;
}

/** Atomic write via a per-call unique tmp sibling + rename (mode 0600). */
function atomicWrite600(finalPath: string, content: string): void {
  const tmpPath = `${finalPath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  renameSync(tmpPath, finalPath);
}
