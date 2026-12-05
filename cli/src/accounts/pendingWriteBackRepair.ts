// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #5058: the pending write-back repair, beside `machineRotator.ts` (ruling
 * FL1, the epic #6799 PM: the #2077 max-lines guardrail).
 *
 * A rotation parks its new pair in `.credentials.json.pending-writeback` the
 * moment OAuth succeeds. Every Hapimatic presenter repairs the credentials file
 * from that parked pair before it presents a refresh token (R5, R11), under
 * `.rotate.lock`, native's refresh lock and native's storage-write lock, in that
 * order. A parked or held pair is merged into the store only over the token it
 * was refreshed from (ruling RR1).
 *
 * This module and `machineRotator.ts` import each other's functions and use
 * them at call time only, never at module load. Never throws; token values
 * never reach the logger.
 */

import {
  HOST_CHAIN_SHARED_REASON,
  type StoredAccount,
} from "@hapi/protocol/accounts";
import {
  accountConfigDirFor,
  deletePendingWriteBack,
  pendingWriteBackBlocks,
  pendingWriteBackExpired,
  readIsolatedCredentials,
  readPendingWriteBack,
  writeRotatedCredentials,
  type IsolatedClaudeAiOauth,
  type PendingWriteBackEntry,
  type RotatedWriteDecision,
  type UnderLockRead,
} from "@/accounts/accountConfigDir";
import {
  CREDENTIAL_LOCK_BUDGETS,
  ROTATE_LOCK_NAME,
  isFresh,
  logRotationValue,
  refreshTokenFingerprint,
  withAccountCredentialLock,
  withIsolatedLineage,
  withRefreshDeadline,
  withoutFailedTokenFingerprint,
  writeOptsFor,
  type CredentialLockBudgets,
  type HeldPair,
  type HeldPairFate,
  type IsolatedRotationDeps,
  type LockedRepair,
  type RepairPendingDeps,
  type RepairResult,
} from "@/accounts/machineRotator";
import {
  NATIVE_LOCK_BUDGETS,
  postRefreshStorageWriteAttempt,
  withNativeRefreshLock,
} from "@/accounts/nativeCredentialLock";
import { FileLockTimeoutError } from "@/utils/fileLock";
import { logger } from "@/ui/logger";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Issue #5058 (RR1): a parked or held pair, and the token it was refreshed from. */
export interface ParkedPair {
  fromFingerprint: string;
  oauth: Pick<
    IsolatedClaudeAiOauth,
    "accessToken" | "refreshToken" | "expiresAt"
  >;
  refreshTokenExpiresIn?: number | null;
}

/** What {@link mergeParkedPair} did to the store record. */
export type ParkedMergeResult = "applied" | "already" | "newer" | "failed";

/**
 * Issue #5058 (R4, R5(c), R8; ruling RR1): merge a parked or held pair into the
 * store only over the token it was refreshed from, so a sign-in under the same
 * uuid is never overwritten (`newer`). An `unrefreshable` flag clears only when
 * it records that same token, and never a `host-chain-shared` flag. `already`:
 * the record holds the new pair. `failed`: no record was merged (the merge
 * function never ran, or `mergeStore` reported nothing written). Throws what
 * `mergeStore` throws.
 */
export async function mergeParkedPair(
  mergeStore: IsolatedRotationDeps["mergeStore"],
  parked: ParkedPair,
  nowMs: number,
  opts: { lineage: boolean }
): Promise<ParkedMergeResult> {
  const toFingerprint = refreshTokenFingerprint(parked.oauth.refreshToken);
  let seen: ParkedMergeResult = "failed";
  const wrote = await mergeStore(current => {
    const fp = current.refreshToken
      ? refreshTokenFingerprint(current.refreshToken)
      : "";
    if (fp === toFingerprint) {
      seen = "already";
      return current;
    }
    if (fp !== parked.fromFingerprint) {
      seen = "newer";
      return current;
    }
    seen = "applied";
    const clearFlag =
      current.unrefreshable === true &&
      current.unrefreshableTokenFingerprint === parked.fromFingerprint &&
      current.unrefreshableReason !== HOST_CHAIN_SHARED_REASON;
    const base: StoredAccount = clearFlag
      ? { ...withoutFailedTokenFingerprint(current), unrefreshable: false }
      : current;
    const merged: StoredAccount = {
      ...base,
      accessToken: parked.oauth.accessToken,
      refreshToken: parked.oauth.refreshToken,
      expiresAt: parked.oauth.expiresAt,
      lastRefreshedAt: nowMs,
    };
    return withRefreshDeadline(
      opts.lineage
        ? withIsolatedLineage(merged, parked.oauth.expiresAt)
        : merged,
      nowMs,
      parked.refreshTokenExpiresIn ?? null
    );
  });
  return wrote === false ? "failed" : seen;
}

export function parkedPairOf(entry: PendingWriteBackEntry): ParkedPair {
  return {
    fromFingerprint: entry.fromFingerprint,
    oauth: entry.claudeAiOauth,
    refreshTokenExpiresIn: entry.refreshTokenExpiresIn,
  };
}

/** The last time a kept pending write-back was logged, per account (hourly). */
const keptLoggedAt = new Map<string, number>();

function logKept(accountUuid: string, why: string): void {
  const now = Date.now();
  if (now - (keptLoggedAt.get(accountUuid) ?? 0) < 60 * 60_000) return;
  keptLoggedAt.set(accountUuid, now);
  logger.warn(
    `[TOKEN_REFRESH] pending write-back for ${accountUuid} kept: ${why} (#5058)`
  );
}

/**
 * Issue #5058 (ruling R3M): a held pair's fate from its own repair: written,
 * given up (with the repair's reason), or kept.
 */
export function heldFateOf(pair: HeldPair, repair: LockedRepair): HeldPairFate {
  switch (repair.result) {
    case "repaired":
      return { pair, fate: "written" };
    case "dropped-moved-on":
      return {
        pair,
        fate: "given-up",
        why: repair.why ?? "its repair dropped it",
      };
    default:
      return { pair, fate: "kept" };
  }
}

/**
 * Issue #5058 (R5, R13): write a parked pair back, deciding on the read taken
 * under native's storage-write lock. The caller holds `.rotate.lock` and
 * native's refresh lock (none is re-entrant). `fromFile` is false for a pair
 * held in memory (R7). A drop names its reason (ruling R3M). Never throws.
 */
export async function repairPendingLocked(
  deps: RepairPendingDeps,
  entry: PendingWriteBackEntry,
  fromFile: boolean
): Promise<LockedRepair> {
  const uuid = deps.accountUuid;
  const drop = async (
    why: string,
    level: "info" | "warn" = "info"
  ): Promise<LockedRepair> => {
    if (fromFile) await deletePendingWriteBack(uuid);
    logger[level](
      `[TOKEN_REFRESH] pending write-back for ${uuid} dropped: ${why} (#5058)`
    );
    return { result: "dropped-moved-on", why };
  };
  try {
    const parked = entry.claudeAiOauth;
    if (
      pendingWriteBackExpired(
        entry,
        deps.now(),
        (deps.writeClock ?? Date.now)()
      )
    ) {
      return await drop("its pair's sign-in deadline has passed", "warn");
    }
    // Issue #6800 (I1): never write the ~/.claude chain back.
    if (await deps.sharesHostChain(parked.refreshToken)) {
      return await drop("the parked pair shares the ~/.claude login chain");
    }
    const before = await (deps.readCredentials ?? readIsolatedCredentials)(
      uuid
    );
    const beforeFp = before
      ? refreshTokenFingerprint(before.refreshToken)
      : undefined;
    const hostOnDisk = before
      ? await deps.sharesHostChain(before.refreshToken)
      : false;
    const decide = ({
      state,
      clearedLoginEnded,
    }: UnderLockRead): RotatedWriteDecision => {
      if (state.kind === "readable") {
        const fp = refreshTokenFingerprint(state.oauth.refreshToken);
        // (a) the file still holds the consumed token.
        if (fp === entry.fromFingerprint)
          return { kind: "write", oauth: parked };
        if (fp !== beforeFp) return { kind: "skip", reason: "changed" };
        // (c) another token: the ~/.claude chain, a newer pair, or an older one.
        if (hostOnDisk) return { kind: "skip", reason: "host-chain" };
        if (
          isFresh(state.oauth.expiresAt, deps.now(), deps.expiryBufferMs) ||
          state.oauth.expiresAt >= parked.expiresAt
        ) {
          return { kind: "skip", reason: "moved-on" };
        }
        return { kind: "write", oauth: parked };
      }
      // (b) native cleared the file after the pair was parked.
      if (state.kind === "cleared") {
        return state.mtimeMs > entry.writtenAt &&
          clearedLoginEnded !== "time_limit"
          ? { kind: "write", oauth: parked }
          : { kind: "skip", reason: "cleared" };
      }
      // (d) absent or malformed: write nothing.
      return { kind: "skip", reason: state.kind };
    };
    const result = await (deps.writeRotated ?? writeRotatedCredentials)(
      uuid,
      parked,
      { ...writeOptsFor(deps), writer: "repair", decide }
    );
    if (result.kind === "written") {
      if (fromFile) await deletePendingWriteBack(uuid);
      try {
        await mergeParkedPair(
          deps.mergeStore,
          parkedPairOf(entry),
          deps.now(),
          {
            lineage: true,
          }
        );
      } catch (err) {
        logger.warn(
          `[TOKEN_REFRESH] pending write-back for ${uuid} repaired, but the store merge failed: ${errorText(err)}; the mirror catches the store up (#5058)`
        );
      }
      logRotationValue(
        uuid,
        entry.refreshTokenExpiresInTag ?? "absent",
        deps.now()
      );
      logger.info(
        `[TOKEN_REFRESH] pending write-back for ${uuid} repaired: the credentials file holds refresh=${entry.toFingerprint.slice(0, 8)} (#5058)`
      );
      return { result: "repaired" };
    }
    if (result.kind === "failed") {
      logKept(uuid, `the repair write failed: ${result.error.message}`);
      return { result: "kept" };
    }
    if (result.kind === "late-writer") return { result: "kept" };
    switch (result.reason) {
      case "host-chain": {
        // (c) the ~/.claude chain is on disk: keep the pair in the store, and
        // delete the pending file only once that merge applied (R13).
        let merged: ParkedMergeResult;
        try {
          merged = await mergeParkedPair(
            deps.mergeStore,
            parkedPairOf(entry),
            deps.now(),
            { lineage: false }
          );
        } catch (err) {
          logKept(uuid, `the store merge failed: ${errorText(err)}`);
          return { result: "kept" };
        }
        if (merged === "failed") {
          logKept(uuid, "the store merge wrote no record");
          return { result: "kept" };
        }
        if (merged === "newer") {
          // The review's F11: `newer` means only that this instance's store
          // holds neither the consumed token nor the new pair; that store may
          // lag, and the file may be the pair's only copy. A parked file is
          // kept until its own sign-in deadline (R5(c)); a held pair is
          // dropped (RR1).
          if (fromFile) {
            logKept(
              uuid,
              "the ~/.claude chain is on disk and this instance's store record holds another pair; the file waits for its pair's sign-in deadline"
            );
            return { result: "kept" };
          }
          // Delta D4: the held pair is its own only copy, so say it at warn.
          return await drop(
            `a newer pair is in the store record; the held pair refresh=${entry.toFingerprint.slice(0, 8)} (refreshed from refresh=${entry.fromFingerprint.slice(0, 8)}) is given up`,
            "warn"
          );
        }
        return await drop(
          "the ~/.claude chain is on disk; the pair is kept in the store"
        );
      }
      case "moved-on":
        return await drop("the credentials file holds a newer or fresh pair");
      case "cleared":
        // The review's F8: a refreshed pair is given up here, so warn and
        // name it (8-character fingerprints only).
        return await drop(
          `the cleared file does not meet the repair conditions (parked refresh=${entry.toFingerprint.slice(0, 8)}, refreshed from refresh=${entry.fromFingerprint.slice(0, 8)}); the mirror may flag it`,
          "warn"
        );
      default:
        logKept(uuid, `the credentials file is ${result.reason}`);
        return { result: "kept" };
    }
  } catch (err) {
    logKept(uuid, errorText(err));
    return { result: "kept" };
  }
}

/**
 * Issue #5058 (ruling R3M): a repair entry's result, and the fate of the pair
 * the caller held (`deps.held`), absent when it held none. Only a repair of
 * that pair itself changes its fate; a repair of the pending file's entry
 * leaves it `kept`.
 */
export interface RepairReport {
  result: RepairResult;
  held?: HeldPairFate;
}

/**
 * Ruling R4M (RV3): the held pair's fate, recorded as it is decided, so a lock
 * release that throws after the repair still reports it.
 */
interface HeldFateRecord {
  held?: HeldPairFate;
}

/** A result with the recorded fate of the caller's held pair, if any. */
function withFate(fate: HeldFateRecord, result: RepairResult): RepairReport {
  return fate.held ? { result, held: fate.held } : { result };
}

/** The pair the caller holds now (ruling R4M, RV1): read under the locks. */
function heldNow(deps: RepairPendingDeps): HeldPair | undefined {
  return deps.heldNow ? deps.heldNow() : deps.held;
}

/**
 * Issue #5058 (R5, R12): the repair entry for the daemon pass and the other
 * presenters. Takes `.rotate.lock`, then native's refresh lock, then (inside the
 * writer) the storage-write lock, each waiting past its stale time so a lock a
 * holder abandoned after OAuth is reaped inside one call, with one retry after
 * a `.rotate.lock` timeout. Never throws.
 */
export async function repairPendingWriteBack(
  deps: RepairPendingDeps
): Promise<RepairResult> {
  return (await repairPendingWriteBackReport(deps)).result;
}

/**
 * {@link repairPendingWriteBack}, also reporting what became of the caller's
 * held pair (ruling R3M), for a caller that holds pairs in memory. Never throws.
 */
export async function repairPendingWriteBackReport(
  deps: RepairPendingDeps
): Promise<RepairReport> {
  const uuid = deps.accountUuid;
  // A gate only: the re-read under the locks decides (ruling R4M).
  const first = await (deps.readPending ?? readPendingWriteBack)(uuid);
  if (
    !pendingWriteBackBlocks(first) &&
    !heldNow(deps) &&
    !(deps.deleteMalformed && first.kind === "malformed")
  ) {
    return { result: "none" };
  }
  const b = deps.budgets ?? CREDENTIAL_LOCK_BUDGETS;
  const aboveStale: CredentialLockBudgets = {
    ...b,
    waitMs: Math.max(
      b.waitMs,
      b.staleTimeoutMs +
        Math.max(2 * b.retryIntervalMs, Math.ceil(b.staleTimeoutMs / 3))
    ),
  };
  const fate: HeldFateRecord = {};
  const locked = (): Promise<RepairReport> =>
    repairHoldingRotateLockReport(deps, fate);
  for (let attempt = 0; ; attempt++) {
    try {
      return await (deps.withRotateLock
        ? deps.withRotateLock(locked)
        : withAccountCredentialLock(
            uuid,
            ROTATE_LOCK_NAME,
            locked,
            aboveStale
          ));
    } catch (err) {
      if (attempt === 0 && err instanceof FileLockTimeoutError) continue;
      logKept(uuid, errorText(err));
      return withFate(fate, "kept");
    }
  }
}

/**
 * {@link repairPendingWriteBack} for a caller that already holds `.rotate.lock`
 * (`recoverUnreadableFile`): native's refresh lock, then the repair. Re-reads
 * the pending file once it holds the lock. Never throws.
 */
export async function repairPendingHoldingRotateLock(
  deps: RepairPendingDeps
): Promise<RepairResult> {
  return (await repairHoldingRotateLockReport(deps)).result;
}

async function repairHoldingRotateLockReport(
  deps: RepairPendingDeps,
  fate: HeldFateRecord = {}
): Promise<RepairReport> {
  const uuid = deps.accountUuid;
  const native = deps.nativeLockBudgets ?? NATIVE_LOCK_BUDGETS;
  try {
    return await withNativeRefreshLock(
      accountConfigDirFor(uuid),
      async (): Promise<RepairReport> => {
        const held = heldNow(deps);
        if (held) fate.held = { pair: held, fate: "kept" };
        const now = await (deps.readPending ?? readPendingWriteBack)(uuid);
        if (now.kind === "malformed" && deps.deleteMalformed) {
          // Ruling R4M (RV6): deleted only under the locks, so a fresh entry
          // parked since the caller's read is never taken for it.
          await deletePendingWriteBack(uuid);
          logger.warn(
            `[TOKEN_REFRESH] deleted the malformed pending write-back of ${uuid} (${now.detail}) (#5058)`
          );
        }
        if (now.kind === "entry") {
          // The pending file's own pair; a held pair keeps its own fate (R3M).
          const repair = await repairPendingLocked(deps, now.entry, true);
          return withFate(fate, repair.result);
        }
        if (now.kind === "unreadable") {
          // The review's F1: it may name the on-disk token, so it blocks. Delta
          // D1: a pair held in memory is not written back either while it
          // blocks (it stays held), so a stale held pair is never written over
          // a file native has moved on from.
          logKept(
            uuid,
            `the pending write-back file cannot be read (${now.detail})`
          );
          return withFate(fate, "kept");
        }
        if (!held) return { result: "none" };
        const repair = await repairPendingLocked(deps, held, false);
        fate.held = heldFateOf(held, repair);
        return { result: repair.result, held: fate.held };
      },
      postRefreshStorageWriteAttempt(native.refresh)
    );
  } catch (err) {
    logKept(uuid, errorText(err));
    return withFate(fate, "kept");
  }
}
