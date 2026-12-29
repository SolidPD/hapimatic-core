// SPDX-License-Identifier: AGPL-3.0-only
/** Issue #4453: see {@link PersistedSession.pendingKill}. */
export interface PendingKill {
  /** ISO timestamp of the first try. */
  since: string;
  /** What stopped the first try, for a person who opens the store. Nothing reads it. */
  reason: string;
}

/**
 * Issue #4453: a mark this old on a session that the hub lists no longer counts.
 * A hub from before #6656 asks for the window's end before it drops its row, and
 * can still refuse to drop it; and a Reconnect that is already under way can bring
 * the session back. A newer hub drops its row first.
 */
export function isPendingKillStale(mark: PendingKill): boolean {
  return !(Date.now() - Date.parse(mark.since) < 5 * 60_000);
}

/**
 * Session Persistence Types
 *
 * These types define the structure for persisting session state across
 * server restarts and system reboots.
 */

export interface PersistedSession {
  /** Hapimatic's internal session ID */
  hapiSessionId: string;

  /** Claude Code's session ID (for --resume flag) */
  claudeSessionId: string | null;

  /**
   * Agent flavor for this session (#1082). Optional for backward compat —
   * legacy records persisted before this field was added are absent it and
   * default to "claude" on read (see RecoveryService). Both this and
   * codexSessionId are optional, so no CURRENT_SCHEMA_VERSION bump is needed.
   */
  agent?: "claude" | "codex";

  /**
   * Codex's session ID (#1082), mirroring claudeSessionId. Used for remote-mode
   * resume: the daemon threads it into the respawned wrapper as
   * --hapi-codex-resume, and codexRemoteLauncher resolves it via
   * findCodexResumeFile(session.sessionId). Null until codex reports its id.
   */
  codexSessionId?: string | null;

  /**
   * Durable session-scoped CODEX_HOME dir for a tmux-persisted codex session
   * (#1082, ruling D4). Holds auth.json / config.toml and the sessions/ resume
   * JSONL. Tied to the SESSION lifetime (survives child exit + daemon restart);
   * removed on session delete and orphan-GC'd by recovery. Absent for claude
   * and for codex sessions on the direct-spawn path.
   */
  codexHome?: string;

  /** Working directory for the session */
  cwd: string;

  /** tmux window name (e.g., "hapi-abc123") */
  tmuxWindow: string;

  /**
   * tmux window index captured at spawn time (e.g., 7 for window "hapimatic:7").
   * Set by tmuxSpawnAdapter from TmuxSpawnResult.tmuxWindowIndex on fresh spawns.
   * Null/absent for legacy sessions persisted before this field was added — the
   * heartbeat orphan-check falls back to name-based lookup in that case. (#1316)
   */
  tmuxWindowIndex?: number | null;

  /**
   * tmux window id (`@N`, e.g. `@7`) captured race-free at spawn from
   * `new-window -P -F '#{window_index} #{window_id}'` (#3734). Unlike
   * `tmuxWindow` (the NAME, shared by two same-issue sessions) the `@N` is
   * unambiguous within ONE lifetime of the tmux server, so it is THE 1:1
   * lifecycle key: every kill/probe/recovery op targets it. After a tmux server
   * restart the same id can name another session's window, so ownership is
   * checked before each use (#4218). Optional/nullable: absent for legacy records
   * persisted before this field AND for terminal-started sessions that never
   * ran `createWindow`; those fall back to the `@hapi_identity` query, then to
   * the window whose process carries the session's tag (#4453). No CURRENT_SCHEMA_VERSION bump (the `tmuxWindowIndex?` / #2245
   * `archived?` precedent).
   */
  tmuxWindowId?: string | null;

  /**
   * Issue #4453: set when a delete could not end this session's window because
   * tmux did not answer. It proves that the hub ASKED for the delete, not that
   * the session is gone: the daemon's minute loop ends the window only while the
   * hub's own list no longer has the session. A marked record takes no part in a
   * recovery. Always a truthy object while the end is still to be done:
   * `prunePolicy.ts` and `scripts/cleanup-stale-session-state.ts` test it for
   * truth and keep such a record. A fresh spawn of the session (`save`) drops it.
   */
  pendingKill?: PendingKill | null;

  /** ISO timestamp when session was created */
  createdAt: string;

  /** Claude CLI arguments (e.g., ["--dangerously-skip-permissions"]) */
  claudeArgs: string[];

  /** Current session status */
  status: SessionStatus;

  /** Namespace for multi-tenant support */
  namespace: string;
}

export type SessionStatus =
  | "active"
  | "recovering"
  | "offline"
  | "error"
  | "needs-reconnect";

export interface SessionStoreData {
  /** Schema version for future migrations */
  version: number;

  /** Last updated timestamp */
  updatedAt: string;

  /** All persisted sessions */
  sessions: PersistedSession[];
}

export interface SessionStoreOptions {
  /** Path to the JSON state file */
  storePath: string;

  /** Whether to create the file if it doesn't exist */
  createIfMissing?: boolean;
}

export const CURRENT_SCHEMA_VERSION = 1;

export const DEFAULT_STORE_DATA: SessionStoreData = {
  version: CURRENT_SCHEMA_VERSION,
  updatedAt: new Date().toISOString(),
  sessions: [],
};
