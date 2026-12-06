// SPDX-License-Identifier: AGPL-3.0-only
import {
  AccountHealthEntrySchema,
  accountProviderOf,
  deriveAccountHealth,
  isNativeAnthropicAccount,
  trustedUnrefreshableAt,
  type AccountHealthEntry,
  type NativeAnthropicStoredAccount,
  type NodeAccountHealthFacts,
  type StoredAccount,
} from "@hapi/protocol";
import { nativeSignInEnded, type NativeSignInState } from "./nativeSignInState";
import type { AccountService } from "./accountService";
import type { StoredMachine } from "../store/types";
import type { NicknameStore } from "../accounts/nicknameStore";
import type { MonogramStore } from "../accounts/monogramStore";
import type { UsageService } from "../accounts/usageService";

/**
 * Node-local account-health reader (issue #4461, epic #4460 sub-issue A).
 *
 * Returns the bare facts — `{ accounts, fetchedAt }` — for every account record
 * THIS node holds; the routes (`web/routes/federation/accountHealth.ts`) add the
 * node identity and status and parse the whole row on egress (the
 * `providerAuthState` split: the reader owns facts, the route owns the envelope).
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
}

/** A fact the envelope may carry: a finite number, else null. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Issue #6162 (PR 2): the record's hold when it is for the stored expiry, with
 * finite numbers and string holders only, because one bad entry would make the
 * parse below throw for the whole node (M-17). Else null: no current hold.
 */
function currentHold(
  stored: StoredAccount
): { cause: string; holders: string[]; seenAt: number } | null {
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
  machines: readonly Pick<
    StoredMachine,
    "metadata" | "daemonState" | "activeAt" | "updatedAt"
  >[],
  local: { dataDir: string; host: string }
): boolean {
  let best: (typeof machines)[number] | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const m of machines) {
    const md = m.metadata as { host?: unknown; happyHomeDir?: unknown } | null;
    if (md?.happyHomeDir !== local.dataDir || md?.host !== local.host) continue;
    const at = m.activeAt ?? m.updatedAt;
    if (best === null || at > bestAt) {
      best = m;
      bestAt = at;
    }
  }
  const state = best?.daemonState as { machineRotator?: unknown } | null;
  return state?.machineRotator === true;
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
    accounts.push(AccountHealthEntrySchema.parse(entry));
  }
  return { accounts, fetchedAt: deps.now() };
}
