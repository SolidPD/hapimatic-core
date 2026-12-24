// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Recovery Service Types
 */
import type { PersistedSession } from "@/sessionPersistence";

export interface RecoveryStatus {
  /** Total sessions found in persistence */
  totalPersisted: number;

  /** Sessions that were successfully recovered (real HAPI process running) */
  recovered: number;

  /** Sessions that could not be recovered (tmux window gone, etc.) */
  failed: number;

  /** Sessions with zombie shells needing auto-reconnect */
  needsReconnect: number;

  /** Sessions currently being recovered */
  inProgress: number;

  /** Last recovery attempt timestamp */
  lastRecoveryAt: string | null;

  /** Recovery errors encountered */
  errors: RecoveryError[];
}

export interface RecoveryError {
  sessionId: string;
  error: string;
  timestamp: string;
}

/**
 * Issue #7546: what a read of one session showed. Only `ended` allows a new
 * process in its window, so it needs a proof; every doubt is one of the last two.
 * - `running`: its process works in `windowId`.
 * - `ended`: no window runs it, and its own is dead or holds an empty shell. When
 *   tmux shows none of its own, /proc shows none of its processes below a tmux
 *   server either (`tmux/sessionProcess.ts`).
 * - `unread`: a read failed, or the window changed meanwhile. A later read can
 *   settle it.
 * - `unclear`: every read was answered, and something runs in `windowId` that is
 *   not proven to be this session. It lasts until that program or window ends.
 */
export type RecoveryOutcome = "running" | "ended" | "unread" | "unclear";

export interface RecoveryResult {
  /** Session that was recovered */
  hapiSessionId: string;

  /** What the read showed (#7546). Set at every return. */
  outcome: RecoveryOutcome;

  /** The window (`@N`) and its name that `outcome` is about, when one is (#7546). */
  windowId?: string;
  windowName?: string;

  /** `unclear`, because ANOTHER session runs in that window (#7546). */
  another?: true;

  /** A tmux call of this read took longer than its limit (#7546). */
  timedOut?: boolean;

  /** `running`, by a later read only: the record as the daemon's list holds it,
   *  with the window it was found in. The store keeps its own (#7546). */
  record?: PersistedSession;

  /** Whether recovery was successful */
  success: boolean;

  /** Error message if recovery failed */
  error?: string;

  /** Whether the session was found in tmux */
  tmuxWindowExists: boolean;

  /** Whether the process in the window was alive */
  processAlive: boolean;

  /** Whether the window has a live process but no HAPI_SESSION_ID in its
   *  environment — indicates a zombie shell (e.g. from tmux-resurrect)
   *  that needs to be killed and reconnected. */
  needsReconnect: boolean;

  /** Issue #1082: the durable CODEX_HOME of a recovered codex session (ruling
   *  D4), surfaced for observability. Undefined for claude and for codex
   *  sessions that use codex's default ~/.codex. */
  codexHome?: string;
}

export interface RecoveryServiceOptions {
  /** HAPI home directory */
  hapiHome: string;

  /** tmux socket/session name — pass the instance's configuration.tmuxSessionName (per-instance: hapimatic-private / hapimatic-dev / hapimatic-wt-<port>). */
  tmuxSessionName: string;

  /** Whether to auto-recover on startup */
  autoRecover?: boolean;
}
