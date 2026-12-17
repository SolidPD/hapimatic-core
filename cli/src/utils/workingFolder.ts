// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7083 (R4): name the working folder when Claude cannot start because
 * that folder no longer exists, instead of the program path alone.
 *
 * `node:child_process.spawn` reports a missing `cwd` as an `ENOENT` error event
 * that names the program, so a crash report reads as if `claude` were missing.
 * The launchers check the folder before they spawn, and the spawn error
 * handlers map a late `ENOENT` (the folder was removed after the check) through
 * {@link workingFolderSpawnError}.
 */
import { promises as fsPromises, statSync } from "node:fs";
import { logger } from "@/ui/logger";

/** The folder a session's Claude runs in no longer exists. */
export class WorkingFolderMissingError extends Error {
  readonly path: string;

  constructor(path: string, options?: { cause?: unknown }) {
    super(
      `Working folder no longer exists: ${path}`,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = "WorkingFolderMissingError";
    this.path = path;
  }
}

/** The outcome of one folder read; `unknown` leaves the spawn to go ahead. */
export type WorkingFolderState = "present" | "missing" | "unknown";

function classify(err: unknown): WorkingFolderState {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
}

/**
 * Read `path` with a timeout. ENOENT, ENOTDIR or a path that is not a
 * directory is `missing`; a timeout or any other error is `unknown`.
 */
export async function checkWorkingFolder(
  path: string,
  timeoutMs = 2000
): Promise<WorkingFolderState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<WorkingFolderState>(resolve => {
    timer = setTimeout(() => resolve("unknown"), timeoutMs);
  });
  const read = fsPromises
    .stat(path)
    .then(
      (st): WorkingFolderState => (st.isDirectory() ? "present" : "missing"),
      classify
    );
  try {
    return await Promise.race([read, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Throw {@link WorkingFolderMissingError} when `path` reads missing; anything
 * else (present, or an error such as EACCES) is left to the spawn. Synchronous,
 * for the pty and tmux launcher starts and the `query()` backstop.
 *
 * In `query()` the backstop runs ABOVE the CLAUDE_CODE_ENTRYPOINT write: that
 * variable is removed only on the child's exit, so a throw after it would leak
 * it for the wrapper's life (the #1692 class). claudeRemote checks first; the
 * backstop covers other callers.
 */
export function assertWorkingFolderSync(path: string): void {
  let state: WorkingFolderState;
  try {
    state = statSync(path).isDirectory() ? "present" : "missing";
  } catch (err) {
    state = classify(err);
  }
  if (state === "missing") throw new WorkingFolderMissingError(path);
}

/**
 * Map a spawn error to {@link WorkingFolderMissingError} when it is an `ENOENT`
 * and `cwd` now reads missing; otherwise null (the program really is missing,
 * or the error is something else).
 *
 * In `query()`'s child `error` handler (the folder went away between the check
 * and the spawn; `spawn` reports a missing cwd only as that event) it is read
 * after the abort check, and its error is passed through unwrapped so the
 * launcher's `instanceof` holds after the rethrow in claudeRemote.
 */
export function workingFolderSpawnError(
  error: unknown,
  cwd: string | undefined
): WorkingFolderMissingError | null {
  if (!cwd) return null;
  if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return null;
  try {
    assertWorkingFolderSync(cwd);
  } catch (missing) {
    if (missing instanceof WorkingFolderMissingError) {
      return new WorkingFolderMissingError(cwd, { cause: error });
    }
  }
  return null;
}

/** The one plain chat line a launcher sends for a missing working folder. */
export function workingFolderMessage(path: string): string {
  return `This session's working folder ${path} no longer exists, so the prompt could not run. Start a new session, or archive this one.`;
}

/** What {@link reportWorkingFolderMissing} needs of the SDK launcher's session. */
export type WorkingFolderLaunchSession = {
  contextReset?: { onLaunchFailed(detail: string): void };
  client: {
    readonly sessionId: string;
    sendSessionEvent(event: { type: "message"; message: string }): void;
  };
};

/**
 * Issue #7083 (R4): the SDK launcher's answer when the session's working
 * folder is gone. Say so in one plain chat line, end a taken context-reset item
 * with the folder reason (launch_error), and wait for the next message: no
 * crash report, no exit-diagnostics event, no change to the failure counters.
 * The wrapper lives on, so a restored folder (or a mount that comes back) works
 * with no reconnect (K4). Returns false, doing nothing, for any other error;
 * on true the launcher's loop continues.
 */
export function reportWorkingFolderMissing(
  e: unknown,
  session: WorkingFolderLaunchSession
): boolean {
  if (!(e instanceof WorkingFolderMissingError)) return false;
  const folderLine = workingFolderMessage(e.path);
  session.contextReset?.onLaunchFailed(folderLine);
  logger.warn(`[remote]: ${e.message}`);
  session.client.sendSessionEvent({
    type: "message",
    message: folderLine,
  });
  logger.reportError({
    category: "session-working-folder-missing",
    severity: "warn",
    sessionId: session.client.sessionId,
    message: e.message,
  });
  return true;
}
