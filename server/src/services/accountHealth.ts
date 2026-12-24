// SPDX-License-Identifier: AGPL-3.0-only
import {
  AccountHealthEntrySchema,
  LeftoverLoginLocksSchema,
  accountProviderOf,
  deriveAccountHealth,
  isNativeAnthropicAccount,
  remoteSessionHoldCause,
  trustedUnrefreshableAt,
  type AccountHealthEntry,
  type LeftoverLoginLocks,
  type NativeAnthropicStoredAccount,
  type NodeAccountHealthFacts,
  type StoredAccount,
} from "@hapi/protocol";
import { nativeSignInEnded, type NativeSignInState } from "./nativeSignInState";
import type { AccountService } from "./accountService";
import type { StoredMachine } from "../store/types";
import type { ErrorLogOptions } from "../logging/errorLogger";
import { resolve } from "node:path";
import type { NicknameStore } from "../accounts/nicknameStore";
import type { MonogramStore } from "../accounts/monogramStore";
import type { UsageService } from "../accounts/usageService";
import { unreachedNodeIdsFor } from "./chainProbeFailures";

/** Issue #7206 (A6-3): the hold whose entry names the peer it cannot reach. */
const DEGRADED_REMOTE_HOLD = remoteSessionHoldCause("degraded");

/**
 * Node-local account-health reader (issue #4461, epic #4460 sub-issue A).
 *
 * Returns the bare facts — `{ accounts, fetchedAt }` — for every account record
 * THIS node holds, and the daemon's `leftoverLoginLocks` count (#7554); the
 * routes (`web/routes/federation/accountHealth.ts`) add the node identity and
 * status and parse the whole row on egress (the `providerAuthState` split: the
 * reader owns facts, the route owns the envelope).
 *
 * READ-ONLY and cache-only: it never refreshes a token, never imports provider
 * records (`triggerProviderImport` writes), and reads usage through
 * `UsageService.getLatest()`, which never fetches upstream.
 *
 * 🔴 SECRETS: the full record is read ONLY for fields the redacted view does not
 * carry: its `authKind`, and (#6801) its death time, the flag it is bound to, its
 * `unrefreshableReason` and its `signInDeaths`. The time reaches the entry only
 * through `trustedUnrefreshableAt`, the reason only as the `quarantined` boolean,
 * and the history only as the schema-validated `{signedInAt, diedAt, lastAliveAt}`
 * triples. #5354 (R9, R10): a `native` record's own folder file is read ONCE per pass through
 * `readNativeSignInState`, which returns only a finite deadline and two booleans (never a token,
 * R13); its deadline reaches the entry as `folderDeadlineAt`, its end as `signInEnded`, which
 * sets `needsRelogin` and `unrefreshable`. Every entry is built field by field from the redacted
 * row by `deriveAccountHealth` and parsed through the whitelist
 * `AccountHealthEntrySchema`, so no token value can reach the result (R4).
 */
export interface AccountHealthReaderDeps {
  accountService: Pick<AccountService, "list" | "getRawAny">;
  nicknameStore?: Pick<NicknameStore, "get"> | null;
  monogramStore?: Pick<MonogramStore, "get"> | null;
  usageService?: Pick<UsageService, "getLatest"> | null;
  now: () => number;
  /**
   * Issue #6161 (R8): the account folder file's deadline and the time in its
   * sign-in marker, read live (`readFolderDeadline` / `readFolderSignInAt` in
   * `isolatedCredentialsSync.ts`). Read only for an Anthropic `oauth` record;
   * absent ⇒ null facts.
   */
  readFolderDeadline?: (accountUuid: string) => number | null;
  readFolderSignInAt?: (accountUuid: string) => number | null;
  /**
   * Issue #5354 (R9, R10): a native record's sign-in state, read from its own folder file
   * (`readNativeSignInState` bound to the in-VM account-configs base). Absent ⇒ null facts and
   * `signInEnded` false, today's behavior.
   */
  readNativeSignInState?: (
    record: NativeAnthropicStoredAccount
  ) => NativeSignInState;
  /**
   * Issue #6162 (PR 2, Expert review M-1): whether this node's own daemon
   * reports itself the machine rotator in its DaemonState. Only then does an
   * entry carry the backstop's hold keys; absent or false omits them, so the
   * copy reads the neutral overdue. Never read from `daemon.state.json` (it
   * holds the control token).
   */
  isMachineRotator?: () => boolean;
  /**
   * Issue #7206 (R13, A6-3): the ids of the peers this node's chain check last
   * could not reach for the account. Read only for a `remote-session:degraded`
   * hold; absent ⇒ the aggregator's own record (`unreachedNodeIdsFor`).
   */
  readUnreachedNodeIds?: (accountUuid: string, nowMs: number) => string[];
  /**
   * Issue #7554 (LK9): this node's own daemon's count of removed leftover login
   * locks (`localDaemonLeftoverLoginLocks`).
   */
  readLeftoverLoginLocks?: () => LeftoverLoginLocks | undefined;
}

/** A fact the envelope may carry: a finite number, else null. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Issue #6162 (PR 2): the record's hold when it is for the stored expiry, with
 * finite numbers and string holders only, because one bad entry would make the
 * parse below throw for the whole node (M-17). Else null: no current hold.
 *
 * Issue #7206 (R4): `since` travels too. A non-finite `since` KEEPS the hold
 * and sends null for it, which the rule reads as 1.6.4 did (`deferred`);
 * dropping the hold instead would read a genuine hold as `stalled`. A `since`
 * the store schema rejects already dropped the hold at the record parse.
 */
function currentHold(stored: StoredAccount): {
  cause: string;
  holders: string[];
  seenAt: number;
  since: number | null;
} | null {
  const hold = stored.refreshHold;
  if (
    !hold ||
    typeof hold.cause !== "string" ||
    hold.forExpiresAt !== stored.expiresAt ||
    finiteOrNull(hold.seenAt) === null ||
    !Array.isArray(hold.holders)
  ) {
    return null;
  }
  return {
    cause: hold.cause,
    holders: hold.holders.filter(h => typeof h === "string"),
    seenAt: hold.seenAt,
    since: finiteOrNull(hold.since),
  };
}

/**
 * Issue #6162 (PR 2, DR-6162-PR2c): whether THIS server's own daemon reports
 * itself the machine rotator. Its record is the stored machine on this host
 * (`metadata.host`, the daemon's `os.hostname()`) whose `metadata.happyHomeDir`
 * is this server's data dir, the match `getProviderAuthState` uses; when a
 * re-registered machine left several, the most recently active one speaks.
 * The role comes from the stored DaemonState, never `daemon.state.json`, which
 * holds the control token. No record, or a daemon that does not say, is not
 * the rotator, so every copy reads the neutral overdue (M-1).
 */
export function localDaemonIsMachineRotator(
  machines: readonly LocalDaemonMachine[],
  local: { dataDir: string; host: string },
  onRoleUnknown?: (why: RotatorRoleUnknown) => void
): boolean {
  const best = localDaemonRecord(machines, local);
  const state = best?.daemonState as { machineRotator?: unknown } | null;
  // Issue #7206 (R9, A4-1): say once per process when the role cannot be read.
  // Zero records is a fresh instance whose daemon has not registered yet, and a
  // record that says `machineRotator: false` is a non-rotator by design.
  if (best === null && machines.length > 0) {
    reportRoleUnknown("no-record", onRoleUnknown);
  } else if (
    best !== null &&
    !(state !== null && typeof state === "object" && "machineRotator" in state)
  ) {
    reportRoleUnknown("no-role-key", onRoleUnknown);
  }
  return state?.machineRotator === true;
}

/** The machine-record fields the own-daemon lookups read. */
export type LocalDaemonMachine = Pick<
  StoredMachine,
  "metadata" | "daemonState" | "activeAt" | "updatedAt"
>;

/**
 * Issue #7251 (Task 4): THIS server's own daemon's machine record, the one
 * lookup every own-daemon reader in this file uses: the stored machine on this host
 * (`metadata.host`) whose `metadata.happyHomeDir` is this server's data dir;
 * when a re-registered machine left several, the most recently active
 * (`activeAt ?? updatedAt`) speaks. Null when none matches.
 */
function localDaemonRecord<M extends LocalDaemonMachine>(
  machines: readonly M[],
  local: { dataDir: string; host: string }
): M | null {
  let best: M | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const m of machines) {
    const md = m.metadata as { host?: unknown; happyHomeDir?: unknown } | null;
    if (
      !sameDataDir(md?.happyHomeDir, local.dataDir) ||
      md?.host !== local.host
    )
      continue;
    const at = m.activeAt ?? m.updatedAt;
    if (best === null || at > bestAt) {
      best = m;
      bestAt = at;
    }
  }
  return best;
}

/**
 * Issue #7251 (R4): why this server could not read its own daemon's layout:
 * no machine record matches, the matching record's daemon state has no
 * `accountConfigsShared` key (a daemon older than #7251, or one that has not
 * connected), or the key holds something other than a boolean.
 */
export type DaemonLayoutUnknown = "no-record" | "no-key" | "not-boolean";

/** Issue #7251 (R4): the layout the daemon reports, or why there is none. */
export type DaemonLayoutReport =
  | { shared: boolean; reason: null }
  | { shared: null; reason: DaemonLayoutUnknown };

/**
 * Issue #7251 (Task 4, R4): the account-configs layout THIS server's own daemon
 * reports in its stored DaemonState (`accountConfigsShared`, true for the
 * machine-wide folder). The daemon's env decides the folder its sessions read,
 * so a sign-in writes where this says. Only a boolean under the key counts.
 * Never read from `daemon.state.json` (it holds the control token).
 */
export function localDaemonAccountConfigsShared(
  machines: readonly LocalDaemonMachine[],
  local: { dataDir: string; host: string }
): DaemonLayoutReport {
  const record = localDaemonRecord(machines, local);
  if (record === null) return { shared: null, reason: "no-record" };
  const state = record.daemonState;
  if (
    state === null ||
    typeof state !== "object" ||
    !("accountConfigsShared" in state)
  ) {
    return { shared: null, reason: "no-key" };
  }
  const value = (state as { accountConfigsShared?: unknown })
    .accountConfigsShared;
  return typeof value === "boolean"
    ? { shared: value, reason: null }
    : { shared: null, reason: "not-boolean" };
}

/**
 * Issue #7554 (LK6, LK9): how many leftover login locks THIS server's own
 * daemon reports it has removed, from its stored DaemonState. None without a
 * record, before the first removal, or for a value that is not a count.
 */
export function localDaemonLeftoverLoginLocks(
  machines: readonly LocalDaemonMachine[],
  local: { dataDir: string; host: string }
): LeftoverLoginLocks | undefined {
  const state = localDaemonRecord(machines, local)?.daemonState as
    | { leftoverLoginLocks?: unknown }
    | null
    | undefined;
  return LeftoverLoginLocksSchema.safeParse(state?.leftoverLoginLocks).data;
}

/**
 * Issue #7206 (R9): why the server could not read its own daemon's rotator
 * role: no machine record matches its data dir and host, or the matching
 * record's daemon state has no `machineRotator` key (an old or never-connected
 * daemon).
 */
export type RotatorRoleUnknown = "no-record" | "no-role-key";

/** Issue #7206 (R9): one report per server process, shared by both callers. */
let roleUnknownReported = false;

function reportRoleUnknown(
  why: RotatorRoleUnknown,
  onRoleUnknown: ((why: RotatorRoleUnknown) => void) | undefined
): void {
  if (!onRoleUnknown || roleUnknownReported) return;
  roleUnknownReported = true;
  onRoleUnknown(why);
}

/** Test seam: forget that this process already reported (#7206 R9). */
export function resetRoleUnknownLatchForTests(): void {
  roleUnknownReported = false;
}

/**
 * Issue #7206 (R9): one data-dir compare for every machine-record match:
 * `path.resolve` on both sides (a trailing slash and `..` collapse; no
 * filesystem call, no symlink resolution).
 */
export function sameDataDir(candidate: unknown, dataDir: string): boolean {
  return (
    typeof candidate === "string" && resolve(candidate) === resolve(dataDir)
  );
}

/**
 * Issue #7206 (R9): the `error_logs` row for a role that cannot be read: a
 * warn (a row and a console line, no Sentry, no push) naming why, the data dir
 * and host looked for, and the number of machine records read. Past-grace
 * copies keep reading the neutral overdue meanwhile.
 */
export function warnRoleUnknown(
  logger:
    | { warn: (message: string, options?: ErrorLogOptions) => void }
    | null
    | undefined,
  why: RotatorRoleUnknown,
  local: { dataDir: string; host: string },
  machineRecords: number
): void {
  logger?.warn(
    `[account-health] cannot read this server's own daemon's rotator role (${why}): looked for data dir ${local.dataDir} on host ${local.host} among ${machineRecords} machine records; past-grace copies read overdue, not held or stalled`,
    {
      category: "account-health",
      context: {
        why,
        dataDir: local.dataDir,
        host: local.host,
        machineRecords,
      },
    }
  );
}

export function readNodeAccountHealth(
  deps: AccountHealthReaderDeps
): NodeAccountHealthFacts {
  const usage = deps.usageService?.getLatest() ?? null;
  const rotator = deps.isMachineRotator?.() === true;
  const accounts: AccountHealthEntry[] = [];
  // #5354: this pass reads each native folder once below, so the list does not read it too.
  for (const row of deps.accountService.list({ skipNativeSignIn: true })) {
    // `authKind` lives on the stored record only. `getRawAny` (not `getRaw`)
    // because a token-less native record (#4349) fails the Anthropic-only
    // `StoredAccountSchema` that `getRaw` validates with. Read once per
    // Anthropic row: #6801 reads the death time and history from it too.
    const raw =
      row.provider === "anthropic"
        ? deps.accountService.getRawAny(row.accountUuid)
        : null;
    const authKind = raw
      ? ((raw as { authKind?: unknown }).authKind ?? undefined)
      : row.provider === "anthropic"
        ? undefined
        : null;
    // #6801: the death fields exist on a token-bearing Anthropic record only.
    const stored: StoredAccount | null =
      raw &&
      accountProviderOf(raw) === "anthropic" &&
      !isNativeAnthropicAccount(raw)
        ? (raw as StoredAccount)
        : null;
    // #5354 (R9, R10, D5): ONE folder read per native record per pass; a fail-soft reader.
    const nativeState =
      raw && isNativeAnthropicAccount(raw)
        ? (deps.readNativeSignInState?.(raw) ?? null)
        : null;
    // Issue #6161 (R8): the deadline facts, for an Anthropic `oauth` record only
    // (`stored` also admits an env-token record). Facts, never the resolved
    // deadline: consumers run the rule, so a rule fix needs no node redeploy.
    // Only finite numbers pass: a JSON `1e999` is Infinity, which the entry
    // schema rejects, and the parse below would then throw for the whole node.
    const oauth = stored !== null && stored.authKind !== "env-token";
    const deadlineFacts = oauth
      ? {
          signInDeadlineAt: finiteOrNull(stored.refreshTokenExpiresAt),
          signInDeadlineSource: stored.refreshTokenExpiresAtSource ?? null,
          folderDeadlineAt: finiteOrNull(
            deps.readFolderDeadline?.(row.accountUuid)
          ),
          folderSignInAt: finiteOrNull(
            deps.readFolderSignInAt?.(row.accountUuid)
          ),
          // Issue #6895 (R5): `adopted` when the boot adoption wrote the
          // record. Only a string passes, because the parse below throws for
          // the whole node on one bad entry (review F5).
          capturedAtSource:
            typeof stored.capturedAtSource === "string"
              ? stored.capturedAtSource
              : null,
        }
      : {
          signInDeadlineAt: null,
          signInDeadlineSource: null,
          // #5354 (R9): a native record's folder deadline; null for every other kind.
          folderDeadlineAt: finiteOrNull(nativeState?.deadlineAt),
          folderSignInAt: null,
          capturedAtSource: null,
        };
    const entry = deriveAccountHealth(
      {
        provider: row.provider,
        accountUuid: row.accountUuid,
        emailAddress: row.emailAddress,
        authKind: typeof authKind === "string" ? authKind : null,
        // #6801: the flag and its times from the same read as the death fields
        // below, so a sign-in or a clear landing between list() and that read
        // never pairs an old flag with a new record. The row is the fallback.
        unrefreshable: stored
          ? stored.unrefreshable === true
          : row.unrefreshable,
        lastRefreshedAt: stored ? stored.lastRefreshedAt : row.lastRefreshedAt,
        capturedAt: stored ? stored.capturedAt : row.capturedAt,
        expiresAt: stored ? stored.expiresAt : row.expiresAt,
        // #6801: the TRUSTED death time only (a stamp bound to another flag is
        // unknown), the reason (so a quarantine is marked, R14), the history.
        unrefreshableAt: stored ? trustedUnrefreshableAt(stored) : null,
        unrefreshableReason: stored?.unrefreshableReason ?? null,
        // Already valid: the record schema reads a malformed history as absent,
        // so the hub never drops the entry for it on ingress.
        signInDeaths: stored?.signInDeaths,
        ...deadlineFacts,
        // #6162 (PR 2): a rotator's vetted hold; omitted otherwise (M-1).
        refreshHold: rotator && oauth ? currentHold(stored) : undefined,
        // #5354 (R10): the same read decides the end (`deriveAccountHealth` ignores it unless native).
        signInEnded: nativeState
          ? nativeSignInEnded(nativeState, deps.now())
          : false,
      },
      {
        nickname: deps.nicknameStore?.get(row.accountUuid) ?? null,
        monogram: deps.monogramStore?.get(row.accountUuid) ?? null,
        usageStatus:
          usage?.find(u => u.accountUuid === row.accountUuid)?.status ?? null,
      }
    );
    // #7206 (R13, A6-3 b): a degraded hold names the peers the check could not
    // reach, when any is known; the key is omitted otherwise.
    const unreached =
      entry.refreshHoldCause === DEGRADED_REMOTE_HOLD
        ? (deps.readUnreachedNodeIds ?? unreachedNodeIdsFor)(
            row.accountUuid,
            deps.now()
          )
        : [];
    accounts.push(
      AccountHealthEntrySchema.parse(
        unreached.length > 0
          ? { ...entry, refreshHoldUnreached: unreached }
          : entry
      )
    );
  }
  return {
    accounts,
    fetchedAt: deps.now(),
    leftoverLoginLocks: deps.readLeftoverLoginLocks?.(),
  };
}
