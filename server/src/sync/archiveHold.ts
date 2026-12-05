// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Issue #6121: the hub's own archive mark, which keeps a session archived
 * through a surviving wrapper's heartbeats, the force-kill watchdog and a hub
 * restart.
 *
 * The hub stores the mark in the session's metadata when it archives a session
 * (an archive for reconnect, or #5655's archive of a session whose folder is
 * gone): `lifecycleState: "archived"`, `archivedBy: "hub"`, an `archiveReason`
 * and the hub-owned key `hubArchivedAt`. The one exception (#7116): a
 * folder-gone mark written with no CLI connected keeps a row another author
 * already archived with a reason (its state, author, reason and time) and puts
 * the hub's reason in `hubArchiveReason`. The wrapper's own exit write sets
 * `archivedBy: "cli"` but keeps keys it does not name, so the hold keys on
 * `hubArchivedAt`, never on `archivedBy`. `MetadataSchema` is `.passthrough()`,
 * so the keys need no shared-schema field and an old row (no key) reads as
 * today.
 *
 * The rule functions are pure. `clearHubArchiveMark` takes the cache as a
 * parameter, so the archive path and the reconnect path share one clear rule
 * and this module still imports nothing but the `Metadata` type.
 */

import type { Metadata } from "@hapi/protocol/types";

export const HUB_ARCHIVED_AT_KEY = "hubArchivedAt";
export const HUB_ARCHIVE_REAP_KEY = "hubArchiveReap";
export const HUB_ARCHIVE_REASON_KEY = "hubArchiveReason";
export const ARCHIVE_REASON_RECONNECT = "archive-for-reconnect";
export const ARCHIVE_REASON_CWD_GONE = "cwd-gone";

/** The least gap between two kills the hub sends to one held session. */
export const ARCHIVE_KILL_RESEND_MS = 30_000;

type MetadataView = Record<string, unknown>;

function view(metadata: Metadata): MetadataView {
  return metadata as unknown as MetadataView;
}

function hasHubArchivedAt(metadata: Metadata): boolean {
  return Object.prototype.hasOwnProperty.call(
    view(metadata),
    HUB_ARCHIVED_AT_KEY
  );
}

/**
 * True when the stored metadata reads `archived` and carries a numeric
 * `hubArchivedAt`: the hub archived this session, so a heartbeat must not set
 * it active (#6121 R2). A row archived by the CLI alone (no key), a row that
 * reads `running` with a stale key, and absent metadata are not held.
 */
export function isHubArchiveHeld(
  metadata: Metadata | null | undefined
): boolean {
  if (!metadata) return false;
  const fields = view(metadata);
  return (
    fields.lifecycleState === "archived" &&
    typeof fields[HUB_ARCHIVED_AT_KEY] === "number"
  );
}

/**
 * The reason the hub archived this session: `hubArchiveReason` when the mark
 * kept another author's archive (see `withHubArchiveMark`), else
 * `archiveReason`. The own key counts only when it is a string and the row's
 * author is not the hub (#7116 ruling D1-A): a stale key left by a revert and
 * an old binary's re-mark (which sets `archivedBy: "hub"`) reads as absent.
 * Absent metadata reads undefined.
 */
export function hubArchiveReason(
  metadata: Metadata | null | undefined
): unknown {
  if (!metadata) return undefined;
  const fields = view(metadata);
  const own = fields[HUB_ARCHIVE_REASON_KEY];
  return typeof own === "string" && fields.archivedBy !== "hub"
    ? own
    : fields.archiveReason;
}

/**
 * The metadata with the hub's archive mark. `hubArchiveReap` is set only when
 * the archive asked for the #1603 window-B reap; otherwise the key is absent.
 * With `keepArchive`, a row another author already archived with a reason (the
 * CLI's "Session crashed") keeps its state, author, reason and time, and the
 * hub's reason goes in `hubArchiveReason` instead (#6121 ruling AD-1). Only
 * the folder-gone writer passes `keepArchive`, and only with no CLI connected
 * (#7116 KD-1); every other mark replaces them as before.
 */
export function withHubArchiveMark(
  metadata: Metadata,
  reason: string,
  now: number,
  opts?: { reap?: boolean; keepArchive?: boolean }
): Metadata {
  const {
    [HUB_ARCHIVE_REAP_KEY]: _reap,
    [HUB_ARCHIVE_REASON_KEY]: _hubReason,
    ...kept
  } = view(metadata);
  const reap = opts?.reap === true ? { [HUB_ARCHIVE_REAP_KEY]: true } : {};
  if (
    opts?.keepArchive === true &&
    kept.lifecycleState === "archived" &&
    typeof kept.archiveReason === "string" &&
    kept.archivedBy !== "hub"
  ) {
    return {
      ...kept,
      [HUB_ARCHIVED_AT_KEY]: now,
      [HUB_ARCHIVE_REASON_KEY]: reason,
      ...reap,
    } as unknown as Metadata;
  }
  return {
    ...kept,
    lifecycleState: "archived",
    lifecycleStateSince: now,
    archivedBy: "hub",
    archiveReason: reason,
    [HUB_ARCHIVED_AT_KEY]: now,
    ...reap,
  } as unknown as Metadata;
}

/**
 * The metadata without the hub's archive mark, reading `running`, or null when
 * it carries no `hubArchivedAt` (the caller then writes nothing). It strips the
 * same keys as the #6324 attach (`attachedMetadata`): `hubArchivedAt`,
 * `hubArchiveReap`, `hubArchiveReason`, `archivedBy` and `archiveReason`.
 */
export function withoutHubArchiveMark(
  metadata: Metadata,
  now: number
): Metadata | null {
  if (!hasHubArchivedAt(metadata)) return null;
  const {
    [HUB_ARCHIVED_AT_KEY]: _at,
    [HUB_ARCHIVE_REAP_KEY]: _reap,
    [HUB_ARCHIVE_REASON_KEY]: _hubReason,
    archivedBy: _by,
    archiveReason: _reason,
    ...kept
  } = view(metadata);
  return {
    ...kept,
    lifecycleState: "running",
    lifecycleStateSince: now,
  } as unknown as Metadata;
}

/** The two cache methods the shared clear uses (`SessionCache` fits it). */
export interface HubArchiveMarkCache {
  getSession(sessionId: string): { metadata: Metadata | null } | undefined;
  updateSessionMetadataFields(
    sessionId: string,
    patch: (current: Metadata) => Metadata
  ): Promise<boolean>;
}

/**
 * Clears the hub's archive mark from a session's stored metadata. It reads the
 * cache's current metadata and writes nothing when that is null (a write there
 * would replace the row, #6121 finding S1), carries no `hubArchivedAt`, or,
 * with `reason`, carries another hub reason as `hubArchiveReason()` reads it
 * (#5655's folder-back release clears only a `cwd-gone` mark; a kept row's
 * reason is its `hubArchiveReason`, #7116). When a concurrent clear wins the
 * version race, the patch keeps the metadata as it is.
 *
 * Returns true when it cleared the mark or there was nothing to clear, false
 * when the write failed or threw. Never throws.
 */
export async function clearHubArchiveMark(
  cache: HubArchiveMarkCache,
  sessionId: string,
  opts?: { reason?: string }
): Promise<boolean> {
  const reasonMatches = (metadata: Metadata): boolean =>
    opts?.reason === undefined || hubArchiveReason(metadata) === opts.reason;
  try {
    const metadata = cache.getSession(sessionId)?.metadata;
    if (!metadata || !hasHubArchivedAt(metadata) || !reasonMatches(metadata)) {
      return true;
    }
    const now = Date.now();
    return await cache.updateSessionMetadataFields(sessionId, current =>
      reasonMatches(current)
        ? (withoutHubArchiveMark(current, now) ?? current)
        : current
    );
  } catch {
    return false;
  }
}
