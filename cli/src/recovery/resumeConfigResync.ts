// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Resume-time `.claude/` re-sync queue (issue #5117).
 *
 * On a daemon start, `RecoveryService` schedules one `.claude/` re-sync per
 * recovered record with a live window (#1320, source-branch-aware since #1399).
 * Before #5117 each was a detached task with no bound, so one restart ran
 * ~112 `git fetch origin ms-dev` against one clone at once. This queue runs at
 * most `HAPI_SYNC_CONFIG_ON_RESUME_CONCURRENCY` (default 2) jobs at a time, in
 * FIFO order, and never blocks recovery; the per-pass fetch coalescer
 * (`createSourceBranchFetchCoalescer`) is passed through to each job.
 */

import { access } from "node:fs/promises";

import { logger } from "@/ui/logger";
import {
  runGit,
  syncConfigFromMain,
  type SourceBranchFetch,
} from "@/daemon/worktree";

export const DEFAULT_RESUME_SYNC_CONCURRENCY = 2;

/**
 * `HAPI_SYNC_CONFIG_ON_RESUME_CONCURRENCY` as a positive integer, else 2.
 */
export function resolveResumeSyncConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.HAPI_SYNC_CONFIG_ON_RESUME_CONCURRENCY;
  if (!raw) return DEFAULT_RESUME_SYNC_CONCURRENCY;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_RESUME_SYNC_CONCURRENCY;
}

/** The existing opt-out: `HAPI_SYNC_CONFIG_ON_RESUME=0` disables the re-sync. */
export function isResumeSyncEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.HAPI_SYNC_CONFIG_ON_RESUME !== "0";
}

/**
 * Our repository's address, whole, as `git remote get-url` prints it: https,
 * with or without a user in front of the host, `git@github.com:` or
 * `ssh://git@github.com/`; with or without `.git` or a slash at the end, in any
 * capitals (GitHub ignores them). The like question in shell is
 * `reconcile_list_origin_check` (scripts/lib/reconcile-surfaces.sh).
 */
const OWN_ORIGIN =
  /^(?:https:\/\/(?:[^/?#\\@\s]*@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)MattStarfield\/hapimatic-private(?:\.git)?\/?\n?$/i;

/**
 * Whether the resume-time `.claude/` re-sync runs in a session's cwd: only when
 * the address of the folder's `origin` is hapimatic-private, compared whole
 * (#1328, #7968). It holds for our worktrees, made by Hapimatic or by hand, and
 * for the base clones. A `.worktree-meta.json` is no answer, because Hapimatic
 * makes worktrees of other repositories too.
 *
 * `runGit` gives the question the time limit and the cleaned environment of the
 * re-sync's own git calls. No origin, an unreadable one and a git that does not
 * answer in time are all `false`. The error is not logged, because git's text
 * can hold the address; the caller logs one line for every `false`.
 */
export async function isHapimaticPrivateCwd(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(["remote", "get-url", "origin"], cwd);
    return OWN_ORIGIN.test(stdout);
  } catch {
    return false;
  }
}

/**
 * Whether `path` is still there. Only ENOENT reads as gone (#5202 U6): an
 * EACCES or EIO path is still there, so the job proceeds and git reports the
 * real error instead of the record being skipped as a removed worktree.
 */
export async function pathExists(
  path: string,
  accessPath: (path: string) => Promise<void> = access
): Promise<boolean> {
  try {
    await accessPath(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    logger.debug(
      `[resume-resync] could not check ${path} (${code ?? String(err)}); treating it as present`
    );
    return true;
  }
}

export type ResumeResyncJob = {
  worktreePath: string;
  sessionId: string;
  fetch?: SourceBranchFetch;
};

export type ResumeResyncDeps = {
  sync: typeof syncConfigFromMain;
  isEligible: (cwd: string) => Promise<boolean>;
  pathExists: (path: string) => Promise<boolean>;
};

/**
 * A FIFO queue of resume-time re-sync jobs with a concurrency cap. `schedule`
 * returns at once and never throws; a job can never reject.
 */
export class ResumeConfigResyncQueue {
  private readonly concurrency: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: ResumeResyncDeps;
  private readonly pending: ResumeResyncJob[] = [];
  private running = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(
    options: {
      concurrency?: number;
      env?: NodeJS.ProcessEnv;
      deps?: Partial<ResumeResyncDeps>;
    } = {}
  ) {
    this.env = options.env ?? process.env;
    this.concurrency =
      options.concurrency ?? resolveResumeSyncConcurrency(this.env);
    this.deps = {
      sync: options.deps?.sync ?? syncConfigFromMain,
      isEligible: options.deps?.isEligible ?? isHapimaticPrivateCwd,
      pathExists: options.deps?.pathExists ?? pathExists,
    };
  }

  /** Queue a re-sync. A no-op when `HAPI_SYNC_CONFIG_ON_RESUME=0`. */
  schedule(job: ResumeResyncJob): void {
    if (!isResumeSyncEnabled(this.env)) {
      return;
    }
    this.pending.push(job);
    this.pump();
  }

  /** Resolves when nothing is queued or running. Production never awaits it. */
  whenIdle(): Promise<void> {
    if (this.running === 0 && this.pending.length === 0) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this.idleWaiters.push(resolve);
    });
  }

  private pump(): void {
    while (this.running < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift() as ResumeResyncJob;
      this.running++;
      void this.runJob(job).finally(() => {
        this.running--;
        this.pump();
        if (this.running === 0 && this.pending.length === 0) {
          const waiters = this.idleWaiters;
          this.idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    }
  }

  private async runJob(job: ResumeResyncJob): Promise<void> {
    const { worktreePath, sessionId } = job;
    try {
      // #5117: the job may run seconds after it was scheduled; a worktree
      // removed in between must not reach git.
      if (!(await this.deps.pathExists(worktreePath))) {
        logger.debug(
          `[RecoveryService] Resume-time .claude/ re-sync: skipping gone cwd ${worktreePath} (${sessionId})`
        );
        return;
      }

      // Issue #1328: scope to hapimatic-private worktrees. Skip the
      // sync for sessions whose cwd belongs to a different repo
      // (rp1-home, rp1-home worktrees, other projects), whether or not
      // Hapimatic made the worktree (#7968), so nothing is fetched or
      // renewed there on a daemon recovery.
      if (!(await this.deps.isEligible(worktreePath))) {
        logger.debug(
          `[RecoveryService] Resume-time .claude/ re-sync: skipping cwd whose origin did not read as hapimatic-private ${worktreePath} (${sessionId})`
        );
        return;
      }

      const syncResult = await this.deps.sync({
        worktreePath,
        fetch: job.fetch,
      });
      if (syncResult.ok) {
        // Issue #1327: surface fetch failure even when sync overall
        // succeeded — without this, a hung/failed fetch followed by a
        // successful diff/checkout against the (potentially stale) local
        // origin/<source-branch> ref would log nothing, recreating the
        // silent-failure mode that #1320 was meant to close.
        if (!syncResult.fetchSucceeded) {
          logger.warn(
            `[RecoveryService] Resume-time .claude/ re-sync: fetch failed, used local origin/<source-branch> ref (${syncResult.filesUpdated} files updated) (${sessionId})`
          );
        } else if (syncResult.filesUpdated > 0) {
          logger.info(
            `[RecoveryService] Resume-time .claude/ re-sync: ${syncResult.filesUpdated} files updated (${sessionId})`
          );
        }
      } else {
        logger.warn(
          `[RecoveryService] Resume-time .claude/ re-sync failed (non-fatal): ${syncResult.error} (${sessionId})`
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[RecoveryService] Resume-time .claude/ re-sync threw (non-fatal): ${message} (${sessionId})`
      );
    }
  }
}
