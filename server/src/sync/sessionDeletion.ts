// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Session deletion delegate (issue #2080 — extracted from syncEngine.ts).
 *
 * Owns the two deletion flows — `deleteSession` (single) and `deleteSessions`
 * (bulk). Each performs DB/cache removal, file-claim release (#1968/#2088) and
 * MCP batch-coordinator state teardown (#1102), then tmux-window cleanup (#1628
 * direct-reap ride-along) and worktree cleanup (with the #1364 sibling-ownership
 * guard), and, last, the session's pin files (#6453, `reapPinFiles`).
 * Refs #1349/#1364/#1628/#1968/#2088/#1102/#6453.
 *
 * 🔴 These are PARALLEL SIBLINGS, NOT an orchestration: `deleteSessions` runs its
 * own batch cleanup whose #1364 sibling check treats WITHIN-batch siblings as
 * non-blockers (a shared worktree of two co-deleted sessions IS cleaned up),
 * which differs from single-`deleteSession` semantics (any sibling blocks).
 * `deleteSessions` is NEVER a loop over `deleteSession`.
 *
 * All collaborators are the SAME object references the facade holds (so test spies on
 * `engine.rpcGateway.cleanupTmuxSession` / `engine.mcpBatchCoordinator.clear`
 * still apply).
 *
 * Issue #6656: the record goes first on EVERY path, then tmux, then the
 * worktree. A delete that is refused (the session is connected) has therefore
 * cleaned nothing. A session that comes back meanwhile is not listed under its id
 * any more. A Reconnect that is already under way lists it again, as a new row;
 * `sessionRespawn.ts` ends and deletes that row, however the start ends and also
 * when its program registers later. A bulk delete cleans up only for the ids the
 * cache really deleted. Right before the worktree step every path looks
 * once more for a session that uses the folder, because the tmux step can take up
 * to the 30 s RPC timeout: no path moves a folder in which it still sees a listed
 * session. One that registers there while the move is already under way moves with
 * it.
 *
 * Issue #6210 — `detachCleanup` (opt-in, both methods). It changes only WHEN the
 * caller is answered: with it, once the record is gone, and tmux then worktree
 * cleanup continue in a detached chain that logs its failures and never rejects.
 *
 * Measured reason: on 2026-11-03 a hub sent 55 per-session deletes to one peer.
 * The peer's 55 concurrent `cleanup-worktree` RPCs ran past the 30 s ack
 * timeout, so 53 of the 55 deletes answered only after 40 s. The hub's
 * per-session call gives up at 10 s, so it reported failures for sessions the
 * peer then deleted.
 *
 * Callers that do not pass the option are answered after every cleanup.
 */

import type { WorktreeMetadata } from "@hapi/protocol/types";
import type { SessionCache } from "./sessionCache";
import type { RpcGateway } from "./rpcGateway";
import type { McpBatchCoordinator } from "./mcpBatchCoordinator";
import type { Store } from "../store";
import type { ErrorLogger } from "../logging/errorLogger";
import type { LoopCronLifecycleCoupler } from "./loopCronLifecycle";
import { reapSessionPinFiles } from "./pinFiles";
// #7083 R5: the worktree guard uses containment (a session in a subfolder of the
// worktree also protects it), as remove_worktree already does.
import { sessionsUsingFolder } from "./workingFolder";

/** #6453: the sessions whose pin files a delete reaps; one with no folder has none. */
function pinReapsFor(
  candidates: readonly { sessionId: string; path: string | undefined }[]
): { sessionId: string; path: string }[] {
  return candidates.flatMap(({ sessionId, path }) =>
    typeof path === "string" && path !== "" ? [{ sessionId, path }] : []
  );
}

/** One tmux cleanup a bulk delete gathers before the records go (#1349). */
type BulkTmuxCleanup = {
  machineId: string;
  sessionTag: string;
  serverSessionId: string; // #1628: window-name UUID for the direct reap path
};

/** One worktree cleanup a bulk delete gathers before the records go (#1349). */
type BulkWorktreeCleanup = {
  machineId: string;
  worktreeInfo: {
    basePath: string;
    worktreePath?: string;
    branch: string;
    sessionId: string;
  };
};

export interface SessionDeletionDeps {
  sessionCache: SessionCache;
  rpcGateway: RpcGateway;
  store: Store;
  mcpBatchCoordinator: McpBatchCoordinator;
  errorLogger?: ErrorLogger | null;
  /**
   * Issue #2453 (Task 7): lazy read — the loop-cron lifecycle coupler. Purges
   * a deleted session's bound loops (D1: a `purge` removes the crontab line AND
   * the state dir, so the server never `rm -rf`s a state dir itself).
   */
  getLoopCronCoupler?: () => LoopCronLifecycleCoupler | null;
  /**
   * Issue #1969 (R1): fired after a delete releases a session's claims, wired to
   * `SyncEngine.emitFileClaimDelta()` so peers converge. The dominant path is a
   * no-op — a deletable session is inactive, so its claims are already absent
   * from published snapshots; the residual `expireInactive` liveness-flip case
   * heals via the ≤15 s anti-entropy poll by design. Optional / best-effort.
   */
  onClaimsChanged?: () => void;
  /**
   * Issue #1905 (1905-4): fired once per actually-deleted session (single +
   * bulk), wired to prune `SyncEngine`'s in-memory per-session dedupe Sets
   * (`ceilingBreached`, `downgradeNotified`) so they do not leak one entry per
   * deleted session. Optional / best-effort — a throwing callback must never
   * break a deletion.
   */
  onSessionDeleted?: (sessionId: string) => void;
}

export class SessionDeletion {
  private readonly sessionCache: SessionCache;
  private readonly rpcGateway: RpcGateway;
  private readonly store: Store;
  private readonly mcpBatchCoordinator: McpBatchCoordinator;
  private readonly errorLogger?: ErrorLogger | null;
  private readonly getLoopCronCoupler: () => LoopCronLifecycleCoupler | null;
  private readonly onClaimsChanged: () => void;
  private readonly onSessionDeleted: (sessionId: string) => void;

  constructor(deps: SessionDeletionDeps) {
    this.sessionCache = deps.sessionCache;
    this.rpcGateway = deps.rpcGateway;
    this.store = deps.store;
    this.mcpBatchCoordinator = deps.mcpBatchCoordinator;
    this.errorLogger = deps.errorLogger ?? null;
    this.getLoopCronCoupler = deps.getLoopCronCoupler ?? (() => null);
    this.onClaimsChanged = deps.onClaimsChanged ?? (() => {});
    this.onSessionDeleted = deps.onSessionDeleted ?? (() => {});
  }

  /**
   * #1905: best-effort per-session prune hook after a delete. A throwing callback
   * must never break a deletion (mirrors {@link emitClaimsChanged}).
   */
  private notifySessionDeleted(sessionId: string): void {
    try {
      this.onSessionDeleted(sessionId);
    } catch (err) {
      this.errorLogger?.warn(
        `Failed to run onSessionDeleted hook for ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { category: "sync", sessionId }
      );
    }
  }

  /**
   * #1969 (R1): best-effort claim-delta emit after a delete releases claims.
   * #2088 discipline — an emit failure must never break a deletion.
   */
  private emitClaimsChanged(context: string): void {
    try {
      this.onClaimsChanged();
    } catch (err) {
      this.errorLogger?.warn(
        `Failed to emit file-claim delta on ${context}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { category: "sync" }
      );
    }
  }

  async deleteSession(
    sessionId: string,
    opts?: { detachCleanup?: boolean }
  ): Promise<void> {
    // Get session metadata to find machineId for tmux cleanup
    const session = this.sessionCache.getSession(sessionId);
    const machineId = session?.metadata?.machineId;

    // Get the session's tag - this is the daemon's hapiSessionId used in the tmux session store
    // The server's sessionId is a UUID, but the daemon stores sessions by the tag
    // (which is the HAPI_SESSION_ID env var passed when spawning)
    const sessionTag = this.sessionCache.getSessionTag(sessionId);
    const worktree = session?.metadata?.worktree;
    // #6453: captured now, because the record (and its metadata) goes below.
    const pinReaps = pinReapsFor([
      { sessionId, path: session?.metadata?.path },
    ]);

    if (opts?.detachCleanup) {
      // #6210: delete the record and answer the caller now; tmux then worktree
      // cleanup run after it (see the header). If the record delete throws
      // (e.g. the session is still active), no cleanup runs at all.
      await this.sessionCache.deleteSession(sessionId);
      this.afterSessionDeleted(sessionId);
      void this.runDeleteCleanups(sessionId, machineId, sessionTag, worktree)
        // #6453: last, after the worktree step (see `reapPinFiles`).
        .then(() => this.reapPinFiles(pinReaps))
        .catch(err => this.logDetachedCleanupFailure(err, sessionId));
      return;
    }

    // #6656: the same order here, so a delete that throws has cleaned nothing;
    // only the answer waits for the cleanups.
    await this.sessionCache.deleteSession(sessionId);
    this.afterSessionDeleted(sessionId);
    await this.runDeleteCleanups(sessionId, machineId, sessionTag, worktree);
    // #6453: after the worktree step.
    await this.reapPinFiles(pinReaps);
  }

  /**
   * #6453: remove each deleted session's pin files, `<path>/.hapi/pins/<id>/`.
   * Always the last step of a delete: the record is gone (so a delete that threw
   * reaps nothing), and the worktree step has run, so a worktree moved to
   * `.worktrees/.trash/` took its pin files with it and its path no longer exists,
   * which makes this a no-op. Never move this into `sessionCache.deleteSession`:
   * the record goes BEFORE the worktree soft-delete, so it would destroy a
   * worktree session's pin files before they could ride to the trash (as uploads
   * once were, #6656). Never throws; failures are logged.
   */
  private async reapPinFiles(
    entries: readonly { sessionId: string; path: string }[]
  ): Promise<void> {
    for (const { sessionId, path } of entries) {
      try {
        const result = await reapSessionPinFiles(path, sessionId);
        if ("refused" in result) {
          this.errorLogger?.warn(
            `Pin files for session ${sessionId} not removed: ${result.refused}`,
            { category: "sync", sessionId }
          );
        } else if ("error" in result) {
          this.errorLogger?.warn(
            `Pin files for session ${sessionId} not removed: ${result.error}`,
            { category: "sync", sessionId }
          );
        } else if (result.removed) {
          this.errorLogger?.info(`Removed pin files for session ${sessionId}`, {
            category: "sync",
            sessionId,
          });
        }
      } catch (err) {
        this.errorLogger?.warn(
          `Pin files for session ${sessionId} not removed: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { category: "sync", sessionId }
        );
      }
    }
  }

  /**
   * #6210: the single delete's tmux cleanup, then its worktree cleanup, moved
   * verbatim out of `deleteSession`. Neither RPC wrapper throws (rpcGateway
   * catches and returns `success: false`), and the #1364 sibling check reads
   * the cache when the worktree step runs, so a session spawned into the same
   * cwd meanwhile still blocks the worktree cleanup.
   */
  private async runDeleteCleanups(
    sessionId: string,
    machineId: string | undefined,
    sessionTag: string | null,
    worktree: WorktreeMetadata | undefined
  ): Promise<void> {
    // Clean up tmux window if we know the machine and have a valid tag
    if (machineId && sessionTag) {
      // #1628: sessionId (the server UUID) rides along so the daemon can
      // direct-kill the exact-named remote window where enumeration is blind.
      const result = await this.rpcGateway.cleanupTmuxSession(
        machineId,
        sessionTag,
        sessionId
      );
      if (result.success) {
        this.errorLogger?.info(
          `Tmux cleanup for session ${sessionId} (tag: ${sessionTag}): ${result.message ?? "no message"}`,
          { category: "sync", sessionId }
        );
      } else {
        // #1349: log at `error` severity so orphan accumulation is detectable
        // in production logs. The row is already gone here (#6656);
        // reconciliation backstops the orphan within one heartbeat cycle (~60s).
        this.errorLogger?.error(
          `Tmux cleanup failed for session ${sessionId} (tag: ${sessionTag}): ${result.errorKind ?? "unknown"} — orphan tmux window may exist; reconciliation will reclaim within ~60s`,
          {
            category: "sync-delete",
            sessionId,
            context: {
              sessionTag,
              errorKind: result.errorKind,
              originalError: result.originalError,
            },
          }
        );
      }
    }

    // Clean up worktree directory + branch if this was a worktree session
    if (machineId && worktree?.basePath && worktree?.branch) {
      // #1364: Refuse to destroy the worktree CWD when another live session
      // still owns it (via metadata.path or metadata.worktree.worktreePath).
      // Only the on-disk worktree-cleanup RPC is skipped then.
      const siblings = worktree.worktreePath
        ? sessionsUsingFolder(
            this.sessionCache.getSessions(),
            worktree.worktreePath,
            sessionId
          )
        : [];
      if (siblings.length > 0) {
        this.errorLogger?.warn(
          `Skipping worktree cleanup for ${sessionId}: ${siblings.length} other session(s) still own ${worktree.worktreePath}`,
          {
            category: "sync",
            sessionId,
            context: { siblings: siblings.map(s => s.id) },
          }
        );
      } else {
        const result = await this.rpcGateway.cleanupWorktree(machineId, {
          basePath: worktree.basePath,
          worktreePath: worktree.worktreePath,
          branch: worktree.branch,
          sessionId,
        });
        this.errorLogger?.info(
          `Worktree cleanup for session ${sessionId} (branch: ${worktree.branch}): ${result.message ?? "no message"}`,
          { category: "sync", sessionId }
        );
      }
    }
  }

  /**
   * #6210: the single delete's bookkeeping after the record is gone (loop purge,
   * claim release, MCP batch state, dedupe prune), moved verbatim out of
   * `deleteSession` so both the awaited and the detached path run it.
   */
  private afterSessionDeleted(sessionId: string): void {
    // #2453 (Task 7): purge this session's bound loops (D1). Fire-and-forget
    // best-effort — the coupler reads loop configs by session_uuid (independent
    // of the just-deleted cache entry) and absorbs its own failures. Delete
    // bypasses handleSessionEnd, so this is delete's own purge hook.
    void this.getLoopCronCoupler()?.onDelete(sessionId);

    // #1968 (R3): release file claims for the deleted session (delete bypasses
    // handleSessionEnd). Idempotent with the handleSessionEnd release.
    // #2088: best-effort — never let advisory-claim cleanup break session delete.
    let releasedClaims = 0;
    try {
      releasedClaims = this.store.fileClaims.releaseClaimsBySession(sessionId);
    } catch (err) {
      this.errorLogger?.warn(
        `Failed to release file claims on session delete for ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { category: "sync", sessionId }
      );
    }
    // #1969 (R1): ONLY when the delete actually released claims does the live
    // snapshot change → publish it for peer convergence (best-effort). The
    // dominant path is a no-op (a deletable session is inactive, so its claims
    // are already released → 0 released → no emit).
    if (releasedClaims > 0) {
      this.emitClaimsChanged(`session delete for ${sessionId}`);
    }

    // Drop coordinator's per-session batch state — the session no longer
    // exists, so any in-flight reconciliation is moot. Without this, the
    // coordinator's `states` Map leaks one entry per deleted session and
    // can surface stale "in-flight batch" snapshots for ghost sessions.
    // See #1102.
    this.mcpBatchCoordinator.clear(sessionId);

    // #1905 (1905-4): prune SyncEngine's per-session dedupe Sets. Last, so it
    // runs only after the session is actually gone.
    this.notifySessionDeleted(sessionId);
  }

  async deleteSessions(
    sessionIds: string[],
    namespace: string,
    opts?: { detachCleanup?: boolean }
  ): Promise<{ deleted: string[]; skipped: string[] }> {
    // Gather tmux cleanup info before deleting from cache
    const tmuxCleanups: BulkTmuxCleanup[] = [];
    const worktreeCleanups: BulkWorktreeCleanup[] = [];
    // #6453: each session's folder, read now, because the records go below.
    const pinCandidates: { sessionId: string; path: string | undefined }[] = [];
    for (const id of sessionIds) {
      const session = this.sessionCache.getSession(id);
      pinCandidates.push({ sessionId: id, path: session?.metadata?.path });
      const machineId = session?.metadata?.machineId;
      const sessionTag = this.sessionCache.getSessionTag(id);
      if (machineId && sessionTag) {
        tmuxCleanups.push({ machineId, sessionTag, serverSessionId: id });
      }
      const worktree = session?.metadata?.worktree;
      if (machineId && worktree?.basePath && worktree?.branch) {
        // #1364: Skip per-entry if any sibling OUTSIDE this batch still owns
        // the worktree. Siblings within sessionIds are NOT blockers — bulk-
        // delete of two CWD-sharing sessions should still clean up the
        // shared worktree (no orphan left behind).
        if (worktree.worktreePath) {
          const externalSiblings = sessionsUsingFolder(
            this.sessionCache.getSessions(),
            worktree.worktreePath,
            id
          ).filter(s => !sessionIds.includes(s.id));
          if (externalSiblings.length > 0) {
            this.errorLogger?.warn(
              `Bulk-delete: skipping worktree cleanup for ${id} — ${externalSiblings.length} external sibling(s) still own ${worktree.worktreePath}`,
              {
                category: "sync",
                sessionId: id,
                context: { siblings: externalSiblings.map(s => s.id) },
              }
            );
            continue;
          }
        }
        worktreeCleanups.push({
          machineId,
          worktreeInfo: {
            basePath: worktree.basePath,
            worktreePath: worktree.worktreePath,
            branch: worktree.branch,
            sessionId: id,
          },
        });
      }
    }

    // Bulk delete from DB + cache
    const result = this.sessionCache.deleteSessions(sessionIds, namespace);

    // Drop coordinator state for actually-deleted sessions only — `skipped`
    // entries (e.g. namespace mismatch) are still live and must keep their
    // batch state. See #1102.
    let totalReleasedClaims = 0; // #1969: gate the once-after-loop emit on this.
    for (const id of result.deleted) {
      this.mcpBatchCoordinator.clear(id);
      // #1905 (1905-4): prune SyncEngine's per-session dedupe Sets for each
      // actually-deleted session (skipped ids are still live — do NOT prune).
      this.notifySessionDeleted(id);
      // #2453 (Task 7): purge each deleted session's bound loops (D1). Only
      // actually-deleted ids (skipped sessions are still live). Best-effort.
      void this.getLoopCronCoupler()?.onDelete(id);
      // #1968 (R3): release file claims for each actually-deleted session
      // (skipped sessions are still live — do NOT release theirs).
      // #2088: per-session try/catch so one DB error doesn't abort releasing
      // the rest of the batch (and never breaks bulk delete).
      try {
        totalReleasedClaims += this.store.fileClaims.releaseClaimsBySession(id);
      } catch (err) {
        this.errorLogger?.warn(
          `Failed to release file claims on bulk delete for ${id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { category: "sync", sessionId: id }
        );
      }
    }
    // #1969 (R1): emit ONCE after the bulk loop (not per-id) — but ONLY if the
    // batch actually released claims, so a bulk delete of claimless sessions
    // changes nothing and emits nothing. Best-effort.
    if (totalReleasedClaims > 0) {
      this.emitClaimsChanged(
        `bulk delete of ${result.deleted.length} session(s)`
      );
    }

    // #6210: the cache delete above is done, so a `detachCleanup` caller is
    // answered now and the tmux + worktree cleanups below finish in the background.
    // #6656: only for ids actually deleted. A skipped session is connected again
    // (or another namespace's), so its window and its worktree stay.
    // #6453: pin files are reaped last, for the same ids.
    const deleted = new Set(result.deleted);
    const pinReaps = pinReapsFor(
      pinCandidates.filter(({ sessionId }) => deleted.has(sessionId))
    );
    const cleanups = this.runBulkCleanups(
      tmuxCleanups.filter(c => deleted.has(c.serverSessionId)),
      worktreeCleanups.filter(c => deleted.has(c.worktreeInfo.sessionId)),
      deleted
    ).then(() => this.reapPinFiles(pinReaps));
    if (opts?.detachCleanup) {
      void cleanups.catch(err => this.logDetachedCleanupFailure(err));
    } else {
      await cleanups;
    }

    return result;
  }

  /**
   * #6210: the bulk delete's cleanup RPCs, moved verbatim out of
   * `deleteSessions` — tmux for every gathered entry, then worktree, each
   * settled and logged per entry (#1349).
   *
   * The #1364 sibling check runs again right before the worktree step, against
   * the ids the cache really deleted (#6656): the tmux step can take up to the
   * 30 s RPC timeout, so a session spawned into one of these worktrees meanwhile
   * must keep it, and so must a session of the same list that was skipped.
   */
  private async runBulkCleanups(
    tmuxCleanups: BulkTmuxCleanup[],
    worktreeCleanups: BulkWorktreeCleanup[],
    deleted: ReadonlySet<string>
  ): Promise<void> {
    // Fire tmux cleanup in parallel and surface failures (#1349).
    // Previously this was `void Promise.allSettled(...)` which discarded
    // failure information — orphan tmux windows accumulated invisibly.
    // Bulk delete still completes regardless of per-cleanup outcome
    // (best-effort intent preserved); reconciliation backstops orphans
    // within ~60s via the daemon's heartbeat cycle.
    if (tmuxCleanups.length > 0) {
      const tmuxResults = await Promise.allSettled(
        tmuxCleanups.map(({ machineId, sessionTag, serverSessionId }) =>
          this.rpcGateway.cleanupTmuxSession(
            machineId,
            sessionTag,
            serverSessionId
          )
        )
      );
      tmuxResults.forEach((r, i) => {
        const { machineId, sessionTag } = tmuxCleanups[i];
        if (r.status === "rejected") {
          this.errorLogger?.error(
            `Bulk tmux cleanup rejected for tag ${sessionTag}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
            {
              category: "sync-delete",
              context: { machineId, sessionTag, rejection: String(r.reason) },
            }
          );
        } else if (!r.value.success) {
          this.errorLogger?.error(
            `Bulk tmux cleanup failed for tag ${sessionTag}: ${r.value.errorKind ?? "unknown"} — orphan tmux window may exist; reconciliation will reclaim within ~60s`,
            {
              category: "sync-delete",
              context: {
                machineId,
                sessionTag,
                errorKind: r.value.errorKind,
                originalError: r.value.originalError,
              },
            }
          );
        }
      });
    }

    const worktreeTargets = worktreeCleanups.filter(({ worktreeInfo }) => {
      const { worktreePath, sessionId } = worktreeInfo;
      if (!worktreePath) return true;
      const siblings = sessionsUsingFolder(
        this.sessionCache.getSessions(),
        worktreePath,
        sessionId
      ).filter(s => !deleted.has(s.id));
      if (siblings.length === 0) return true;
      this.errorLogger?.warn(
        `Bulk-delete: skipping worktree cleanup for ${sessionId} — ${siblings.length} session(s) use ${worktreePath}`,
        {
          category: "sync",
          sessionId,
          context: { siblings: siblings.map(s => s.id) },
        }
      );
      return false;
    });

    // Fire worktree cleanup in parallel and surface failures (#1349 — same
    // observability treatment as tmuxCleanups above).
    if (worktreeTargets.length > 0) {
      const worktreeResults = await Promise.allSettled(
        worktreeTargets.map(({ machineId, worktreeInfo }) =>
          this.rpcGateway.cleanupWorktree(machineId, worktreeInfo)
        )
      );
      worktreeResults.forEach((r, i) => {
        const { machineId, worktreeInfo } = worktreeTargets[i];
        if (r.status === "rejected") {
          this.errorLogger?.error(
            `Bulk worktree cleanup rejected for branch ${worktreeInfo.branch}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
            {
              category: "sync-delete",
              context: {
                machineId,
                worktreeBranch: worktreeInfo.branch,
                sessionId: worktreeInfo.sessionId,
                rejection: String(r.reason),
              },
            }
          );
        } else if (!r.value.success) {
          this.errorLogger?.error(
            `Bulk worktree cleanup failed for branch ${worktreeInfo.branch}: ${r.value.message ?? "no message"} — worktree may persist on disk`,
            {
              category: "sync-delete",
              context: {
                machineId,
                worktreeBranch: worktreeInfo.branch,
                sessionId: worktreeInfo.sessionId,
              },
            }
          );
        }
      });
    }
  }

  /**
   * #6210: the end of every detached cleanup chain. The server registers no
   * `unhandledRejection` handler and Bun exits on one, so a detached chain must
   * never reject; its RPC wrappers already turn failures into logged results,
   * and this catches anything else.
   */
  private logDetachedCleanupFailure(err: unknown, sessionId?: string): void {
    const message = err instanceof Error ? err.message : String(err);
    if (this.errorLogger) {
      this.errorLogger.error(
        `Detached delete cleanup failed${sessionId ? ` for session ${sessionId}` : ""}: ${message}`,
        {
          category: "sync-delete",
          ...(sessionId ? { sessionId } : {}),
          stack: err instanceof Error ? err.stack : null,
        }
      );
    } else {
      console.error(
        `[SessionDeletion] Detached delete cleanup failed:`,
        message
      );
    }
  }
}
