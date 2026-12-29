// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Isolated-credentials mirror and wipe detector (issue #5020, R3 + R4).
 *
 * Native Claude Code owns in-session refresh of an isolated account: it rotates
 * the pair in `<accountConfigsDir>/<uuid>/.credentials.json` and never tells
 * Hapimatic. Before #5020 nothing copied those rotations into the instance's
 * account store, so the store kept the pair it was seeded with (ms1, 2026-10-10:
 * Emily's store still held the 2026-10-09T22:57Z capture pair, `lastRefreshedAt`
 * 0), and every store-based repair later wrote that long-consumed pair back over
 * the file — then `invalid_grant`, then `unrefreshable`.
 *
 * Once per daemon maintenance tick this module:
 *  - MIRRORS a well-formed file pair whose `expiresAt` is newer than the store's
 *    into the store (tokens, `lastRefreshedAt`, and `isolatedHeadExpiresAt`, the
 *    file lineage spawn-time recovery checks before it seeds — R5). The
 *    `unrefreshable` flag clears only by the #4423 fingerprint rule.
 *  - DETECTS a file native emptied after its own refresh failed (`cleared`:
 *    both tokens empty, `expiresAt` 0). Native clears only a head that just got
 *    `invalid_grant` while it was on disk, so a copy of that head is equally
 *    dead and nothing can restore it without a re-login. The account is marked
 *    `unrefreshable` (reason `native-cleared`, fingerprint of the store head) and
 *    one `error_logs` entry is written — instead of the silent loss before.
 *    Issue #5058 (R6): not while a pending write-back exists for the account:
 *    the cleared file is then the repair pass's to write back, and the flag
 *    would carry the store head's fingerprint, which may be the parked pair.
 *    The pending file expires and R5(b) deletes it when the repair conditions
 *    fail, so this never hides a dead account for good.
 *  - REPORTS a malformed file to `error_logs` once per change, without flagging:
 *    spawn-time recovery can still repair it from a store head the lineage
 *    guard accepts.
 *  - FILLS a blank plan (#6113): a store record without a plan type takes the
 *    plan and the tier the readable file names, which Claude Code keeps there. A
 *    plan the store has always stands, because the file's can be older.
 *
 * It never writes the credentials file and never calls OAuth. It runs on every
 * daemon (each instance has its own store; the same reason #4423's stale-flag
 * clear runs everywhere). It skips env-token accounts (no refresh token, never
 * isolated). Since #6800 the account `~/.claude.json` names is mirrored like any
 * other (a native-emptied folder of it is flagged `native-cleared`), and a file
 * holding the `~/.claude` chain is never mirrored. Never throws. Token values
 * never reach the logger.
 */

import type { StoredAccount } from "@hapi/protocol/accounts";
import {
  HOST_CHAIN_SHARED_REASON,
  isEnvTokenAccount,
  keepKnownPlan,
} from "@hapi/protocol/accounts";
import {
  pendingWriteBackBlocks,
  readIsolatedCredentialsState,
  readPendingWriteBack,
  type IsolatedClaudeAiOauth,
  type IsolatedCredentialsState,
} from "@/accounts/accountConfigDir";
import {
  CREDENTIAL_LOCK_BUDGETS,
  ROTATE_LOCK_NAME,
  adoptPairIntoStore,
  refreshTokenFingerprint,
  withAccountCredentialLock,
  withIsolatedLineage,
  withUnrefreshableFlag,
} from "@/accounts/machineRotator";
import { FileLockTimeoutError } from "@/utils/fileLock";
import { logger } from "@/ui/logger";

/** `unrefreshableReason` for a file native emptied. */
export const NATIVE_CLEARED_REASON = "native-cleared";

export type MirrorDecision =
  | { action: "none" }
  | { action: "mirror"; oauth: IsolatedClaudeAiOauth }
  | { action: "lineage"; expiresAt: number }
  | { action: "flag-cleared"; fingerprint: string | null }
  | { action: "report-malformed"; detail: string };

/**
 * What the mirror does for one account, given its store record and the file
 * state (pure):
 *  - absent → nothing;
 *  - a readable pair newer than the store's → mirror it;
 *  - a readable pair the store already holds (or a newer one) but that is
 *    beyond the recorded lineage → advance the lineage only;
 *  - cleared → flag (once: an account already flagged `native-cleared` is left
 *    alone, and so is one quarantined `host-chain-shared` (#6800), so that
 *    reason is never rewritten under a file it kept); nothing while a pending
 *    write-back exists (#5058 R6: the repair pass owns that state);
 *  - malformed → report.
 */
export function decideMirror(
  account: StoredAccount,
  state: IsolatedCredentialsState,
  pendingWriteBack = false
): MirrorDecision {
  switch (state.kind) {
    case "absent":
      return { action: "none" };
    case "readable": {
      if (state.oauth.expiresAt > account.expiresAt) {
        return { action: "mirror", oauth: state.oauth };
      }
      if ((account.isolatedHeadExpiresAt ?? 0) < state.oauth.expiresAt) {
        return { action: "lineage", expiresAt: state.oauth.expiresAt };
      }
      return { action: "none" };
    }
    case "cleared":
      if (pendingWriteBack) return { action: "none" };
      if (
        account.unrefreshable === true &&
        (account.unrefreshableReason === NATIVE_CLEARED_REASON ||
          account.unrefreshableReason === HOST_CHAIN_SHARED_REASON)
      ) {
        return { action: "none" };
      }
      return {
        action: "flag-cleared",
        fingerprint: account.refreshToken
          ? refreshTokenFingerprint(account.refreshToken)
          : null,
      };
    case "malformed":
      return { action: "report-malformed", detail: state.detail };
  }
}

/**
 * The store merge for a mirrored pair: the rotation's adoption merge (tokens,
 * lineage, the #4423 fingerprint clear rule) plus `lastRefreshedAt`.
 */
export function mergeMirroredPair(
  current: StoredAccount,
  oauth: IsolatedClaudeAiOauth,
  now: number
): StoredAccount {
  return { ...adoptPairIntoStore(current, oauth), lastRefreshedAt: now };
}

export interface MirrorReport {
  message: string;
  category: string;
  severity: "warn" | "error";
  context: string;
}

export interface IsolatedMirrorDeps {
  /** Anthropic account uuids in this instance's store. */
  listAccountUuids: () => Promise<string[]>;
  /** A store record, or null when missing / malformed. */
  getAccount: (uuid: string) => Promise<StoredAccount | null>;
  /** Read-merge-write onto this instance's store record. */
  mergeStore: (
    uuid: string,
    mergeFn: (current: StoredAccount) => StoredAccount
  ) => Promise<void>;
  now: () => number;
  /**
   * Issue #6800 (invariant I1): "is this refresh token the current ~/.claude
   * token?" A readable file holding that chain is never mirrored into the
   * store (no adopt, no flag clear, no lineage). Production passes
   * `hostChainQuarantine.sharesHostChain`.
   */
  sharesHostChain: (refreshToken: string) => Promise<boolean>;
  /** Test seam; production reads the real file. */
  readState?: (uuid: string) => Promise<IsolatedCredentialsState>;
  /** Issue #5058 (R6) test seam: a pending write-back names the account. */
  hasPendingWriteBack?: (uuid: string) => Promise<boolean>;
  /** Ruling R4M test seam for `.rotate.lock` around the native-cleared flag. */
  withRotateLock?: <T>(uuid: string, fn: () => Promise<T>) => Promise<T>;
  /** Test seam; production writes to the server's `error_logs`. */
  report?: (report: MirrorReport) => void;
  /** Per-account file mtime last reported (one report per change). */
  reported?: Map<string, number>;
}

/** Process-wide report dedupe: one `error_logs` entry per file change. */
const reportedMtimes = new Map<string, number>();

/** Accounts whose folder names no plan, said once per daemon start (#6113). */
const reportedNoPlan = new Set<string>();

/** Test hook: forget every reported mtime and every folder without a plan. */
export function clearMirrorReportCache(): void {
  reportedMtimes.clear();
  reportedNoPlan.clear();
}

function defaultReport(r: MirrorReport): void {
  logger.reportError({
    message: r.message,
    category: r.category,
    severity: r.severity,
    context: r.context,
  });
}

function fp8(fingerprint: string | null): string {
  return fingerprint ? fingerprint.slice(0, 8) : "none";
}

/**
 * Issue #6113 (R2, R7): fill a blank plan of the store record from the account's
 * own folder. One merge of the two plan fields and nothing else, decided again on
 * the record read under the store lock, so a plan a sign-in stored meanwhile
 * stands. Makes no request; a merge that fails leaves the plan blank for the next
 * pass and never stops the mirror of the same account. Takes a record the store
 * loaded: its plan is always a text.
 */
async function fillBlankPlan(
  deps: IsolatedMirrorDeps,
  account: StoredAccount,
  folder: IsolatedClaudeAiOauth
): Promise<void> {
  if (account.subscriptionType.trim()) return;
  const uuid = account.accountUuid;
  const id = uuid.slice(0, 8);
  // The file is Claude Code's: its fields can be null or missing.
  const { subscriptionType: type, rateLimitTier: tier } =
    folder as Partial<IsolatedClaudeAiOauth>;
  if (typeof type !== "string" || !type.trim()) {
    if (reportedNoPlan.has(uuid)) return;
    reportedNoPlan.add(uuid);
    logger.info(`[ACCOUNT_PLAN] ${id}: its folder names no plan yet`);
    return;
  }
  try {
    let filled = false;
    await deps.mergeStore(uuid, current => {
      if (current.subscriptionType.trim()) return current;
      const next = keepKnownPlan(current, {
        subscriptionType: type,
        rateLimitTier: tier,
      });
      filled = next !== current;
      return next;
    });
    if (!filled) return;
    logger.info(
      `[ACCOUNT_PLAN] ${id}: filled from its folder (plan=${type} tier=${tier || "none"})`
    );
  } catch (err) {
    logger.warn(
      `[ACCOUNT_PLAN] ${id}: not filled: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * One mirror pass over this instance's Anthropic accounts. Never throws: a
 * failure on one account is logged and the pass moves on.
 */
/** Ruling R4M: how long the mirror waits for `.rotate.lock` before a flag. */
const MIRROR_ROTATE_LOCK_WAIT_MS = 2_000;

/**
 * Ruling R4M: write the native-cleared flag only if, under `.rotate.lock`, the
 * file still reads cleared and no pending write-back blocks it. False when the
 * lock is busy (the next tick decides) or the state moved on.
 */
async function flagClearedUnderLock(
  deps: IsolatedMirrorDeps,
  uuid: string,
  write: () => Promise<void>
): Promise<boolean> {
  const locked = async (): Promise<boolean> => {
    const now = await (deps.readState ?? readIsolatedCredentialsState)(uuid);
    if (now.kind !== "cleared") return false;
    const pending = deps.hasPendingWriteBack
      ? await deps.hasPendingWriteBack(uuid)
      : pendingWriteBackBlocks(await readPendingWriteBack(uuid));
    if (pending) return false;
    await write();
    return true;
  };
  try {
    return await (deps.withRotateLock
      ? deps.withRotateLock(uuid, locked)
      : withAccountCredentialLock(uuid, ROTATE_LOCK_NAME, locked, {
          ...CREDENTIAL_LOCK_BUDGETS,
          waitMs: MIRROR_ROTATE_LOCK_WAIT_MS,
        }));
  } catch (err) {
    if (err instanceof FileLockTimeoutError) return false;
    throw err;
  }
}

export async function runIsolatedCredentialsMirror(
  deps: IsolatedMirrorDeps
): Promise<void> {
  const readState = deps.readState ?? readIsolatedCredentialsState;
  const report = deps.report ?? defaultReport;
  const reported = deps.reported ?? reportedMtimes;
  let uuids: string[];
  try {
    uuids = await deps.listAccountUuids();
  } catch (err) {
    logger.warn(
      `[ISOLATED_MIRROR] pass skipped: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  for (const uuid of uuids) {
    try {
      const account = await deps.getAccount(uuid);
      if (!account || isEnvTokenAccount(account)) continue;
      const state = await readState(uuid);
      if (
        state.kind === "readable" &&
        (await deps.sharesHostChain(state.oauth.refreshToken))
      ) {
        continue;
      }
      if (state.kind === "readable") {
        await fillBlankPlan(deps, account, state.oauth);
      }
      const pending =
        state.kind === "cleared" &&
        (deps.hasPendingWriteBack
          ? await deps.hasPendingWriteBack(uuid)
          : pendingWriteBackBlocks(await readPendingWriteBack(uuid)));
      const decision = decideMirror(account, state, pending);
      switch (decision.action) {
        case "none":
          break;
        case "mirror": {
          const now = deps.now();
          await deps.mergeStore(uuid, current =>
            mergeMirroredPair(current, decision.oauth, now)
          );
          logger.info(
            `[ISOLATED_MIRROR] mirrored the isolated pair for ${uuid} into the store (refresh=${fp8(refreshTokenFingerprint(decision.oauth.refreshToken))} expiresAt=${new Date(decision.oauth.expiresAt).toISOString()})`
          );
          break;
        }
        case "lineage":
          await deps.mergeStore(uuid, current =>
            withIsolatedLineage(current, decision.expiresAt)
          );
          break;
        case "flag-cleared": {
          // #6801: the death time follows the first-flag-wins rule, evaluated
          // against the record read under the store lock.
          const flaggedAt = deps.now();
          // Ruling R4M (the R4M table's row for the pending read above): the
          // flag is decided again and written under `.rotate.lock`, so a repair
          // that wrote the pair back, or a pair parked since that read, is
          // seen. A busy lock leaves it to the next tick.
          const flagged = await flagClearedUnderLock(deps, uuid, () =>
            deps.mergeStore(uuid, current =>
              withUnrefreshableFlag(
                current,
                {
                  reason: NATIVE_CLEARED_REASON,
                  fingerprint: decision.fingerprint ?? undefined,
                },
                flaggedAt
              )
            )
          );
          if (!flagged) break;
          const mtimeMs = state.kind === "cleared" ? state.mtimeMs : 0;
          logger.warn(
            `[ISOLATED_MIRROR] isolated credentials for ${uuid} (${account.emailAddress}) were cleared by a native refresh failure; marked unrefreshable (store head ${fp8(decision.fingerprint)}) — re-login required`
          );
          if (reported.get(uuid) !== mtimeMs) {
            reported.set(uuid, mtimeMs);
            report({
              message: "isolated credentials cleared by native refresh failure",
              category: "accounts",
              severity: "error",
              context: JSON.stringify({
                accountUuid: uuid,
                storeHeadFingerprint: fp8(decision.fingerprint),
                fileMtime: new Date(mtimeMs).toISOString(),
              }),
            });
          }
          break;
        }
        case "report-malformed": {
          const mtimeMs = state.kind === "malformed" ? state.mtimeMs : 0;
          if (reported.get(uuid) === mtimeMs) break;
          reported.set(uuid, mtimeMs);
          logger.warn(
            `[ISOLATED_MIRROR] isolated credentials for ${uuid} are malformed (${decision.detail}); left for spawn-time recovery`
          );
          report({
            message: "isolated credentials file is malformed",
            category: "accounts",
            severity: "warn",
            context: JSON.stringify({
              accountUuid: uuid,
              detail: decision.detail,
            }),
          });
          break;
        }
      }
    } catch (err) {
      logger.warn(
        `[ISOLATED_MIRROR] ${uuid}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
