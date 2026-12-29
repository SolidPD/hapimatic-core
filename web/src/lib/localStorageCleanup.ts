// SPDX-License-Identifier: AGPL-3.0-only
/**
 * localStorage cleanup utilities for TTL expiration, orphan pruning, and LRU eviction.
 *
 * Hapimatic stores per-session and per-project data in localStorage that grows unbounded
 * as sessions are deleted and projects change. This module provides cleanup functions to
 * prevent quota exhaustion and performance degradation.
 *
 * @see https://github.com/MattStarfield/hapimatic-private/issues/237
 */

import { pruneBranchCache } from "@/hooks/useBranchCache";
import { pruneStalePromptDrafts } from "@/hooks/usePromptDraft";
import {
  pruneMutedSessions,
  syncPreferencesToCache,
} from "@/lib/notificationPreferences";
import { pruneSessionOrder } from "@/lib/sessionListManualOrder";
import { pruneAttachedToPrompt } from "@/lib/pins/promptAttach";
import {
  flushStaging,
  PENDING_KEY_PREFIX,
  pruneStaging,
  STAGING_KEY_PREFIX,
  stagingOnlyInMemory,
} from "@/lib/pins/staging";
import { prunePinsView } from "@/lib/pins/viewState";
import { pruneHeldPicks } from "@/lib/pins/wordsGuard";
import { pruneTyped } from "@/lib/typedDrafts";

const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_ENTRIES = 500;

interface TimestampedEntry {
  lastAccessed: number;
  [key: string]: unknown;
}

/**
 * Remove entries older than maxAge from a localStorage object that uses
 * `{ lastAccessed: number }` entries.
 */
export function cleanupStaleEntries(
  key: string,
  maxAgeMs: number = DEFAULT_TTL_MS
): number {
  const raw = localStorage.getItem(key);
  if (!raw) return 0;

  try {
    const data = JSON.parse(raw) as Record<string, TimestampedEntry>;
    const cutoff = Date.now() - maxAgeMs;
    let removedCount = 0;

    const cleaned: Record<string, TimestampedEntry> = {};
    for (const [id, entry] of Object.entries(data)) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        "lastAccessed" in entry &&
        entry.lastAccessed > cutoff
      ) {
        cleaned[id] = entry;
      } else {
        removedCount++;
      }
    }

    if (removedCount > 0) {
      localStorage.setItem(key, JSON.stringify(cleaned));
      console.debug(
        `[localStorage] Cleaned ${removedCount} stale entries from ${key}`
      );
    }

    return removedCount;
  } catch {
    return 0;
  }
}

/**
 * Prune all session-scoped localStorage keys against a set of valid session IDs.
 * Centralizes orphan cleanup so callers only need a single function call.
 *
 * #6253: a session missing from the list is no proof that it was deleted: the
 * hub's list can lack a node it has not polled yet or has evicted, and a delete
 * can fail. So what the operator typed (drafts, staged pin answers) goes by
 * age, never by absence. A new store of typed words belongs with those.
 */
export function pruneOrphanedSessions(validIds: Set<string>): void {
  pruneBranchCache(validIds);

  // #6253: typed words, by age.
  pruneStalePromptDrafts();
  prunePinAnswers(validIds);

  // Expanded sessions stored as string[] — filter in-place
  pruneExpandedSessions(validIds);

  // Issue #466: prune the manual reorder store's per-group root-session order
  // (root ids are a subset of session ids; drop entries for deleted sessions).
  pruneSessionOrder(validIds);

  // Issue #6451: each session's Pins view (filters, sort, grouping).
  prunePinsView(validIds);

  // Issue #87: muted sessions stored as string[] — drop ids for deleted
  // sessions and, when the set changed, re-sync the SW preferences cache so the
  // service worker sees the pruned set (it never reads localStorage).
  if (pruneMutedSessions(validIds)) {
    void syncPreferencesToCache();
  }
}

/**
 * Prune staged pin answers (#6450) and what goes with them. #6253: a session
 * missing from the list keeps them until {@link DEFAULT_TTL_MS} after its
 * answers, or its unfinished Submit, were last saved.
 */
function prunePinAnswers(validIds: ReadonlySet<string>): void {
  // An answer staged a moment ago is in no record yet, so staging saves it
  // first. While storage refuses answers, memory holds the only copy, and
  // `pruneStaging` would drop it: prune nothing until they are saved.
  if (!stagingOnlyInMemory()) flushStaging();
  if (stagingOnlyInMemory()) return;

  const kept = new Set(validIds);
  const cutoff = Date.now() - DEFAULT_TTL_MS;
  try {
    for (const key of Object.keys(localStorage)) {
      const prefix = [STAGING_KEY_PREFIX, PENDING_KEY_PREFIX].find(p =>
        key.startsWith(p)
      );
      if (!prefix) continue;
      const sessionId = key.slice(prefix.length);
      if (!kept.has(sessionId) && pinRecordSavedAt(key) >= cutoff) {
        kept.add(sessionId);
      }
    }
  } catch {
    return; // Storage disabled: nothing stored to prune.
  }
  pruneStaging(kept);
  // #6994 (PR-A2, types-F1): the held pick times kept in memory while storage
  // refused them; pruneStaging forgets only the stored ones.
  pruneHeldPicks(kept);
  // #7266: a gone session's answers are attached to no prompt field either.
  pruneAttachedToPrompt(kept);
}

/**
 * When a stored pins record was last saved, by its own stamp: `updatedAt` on a
 * session's staged answers, `at` on its unfinished Submit. Only the stamp is
 * read and the record is never written back, so fields that other code adds to
 * it stay as they are. An unreadable record was last saved at no time.
 */
function pinRecordSavedAt(key: string): number {
  try {
    const { updatedAt, at } = JSON.parse(localStorage.getItem(key) ?? "") as {
      updatedAt?: unknown;
      at?: unknown;
    };
    const stamp = updatedAt ?? at;
    return typeof stamp === "number" ? stamp : -Infinity;
  } catch {
    return -Infinity;
  }
}

/**
 * Prune `hapi:expandedSessions` (stored as string[]) against valid session IDs.
 */
function pruneExpandedSessions(validIds: Set<string>): void {
  const key = "hapi:expandedSessions";
  const raw = localStorage.getItem(key);
  if (!raw) return;

  try {
    const ids = JSON.parse(raw) as string[];
    const filtered = ids.filter(id => validIds.has(id));
    if (filtered.length !== ids.length) {
      localStorage.setItem(key, JSON.stringify(filtered));
      console.debug(
        `[localStorage] Pruned ${ids.length - filtered.length} orphaned entries from ${key}`
      );
    }
  } catch {
    // Ignore parse errors
  }
}

/**
 * Apply LRU eviction if entry count exceeds threshold.
 * Keeps the most recently accessed entries based on `lastAccessed` timestamp.
 */
export function enforceLRULimit(
  key: string,
  maxEntries: number = MAX_ENTRIES
): number {
  const raw = localStorage.getItem(key);
  if (!raw) return 0;

  try {
    const data = JSON.parse(raw) as Record<string, TimestampedEntry>;
    const entries = Object.entries(data);

    if (entries.length <= maxEntries) return 0;

    // Sort by lastAccessed ascending (oldest first), then keep most recent
    entries.sort((a, b) => (a[1].lastAccessed || 0) - (b[1].lastAccessed || 0));
    const toKeep = entries.slice(-maxEntries);
    const cleaned = Object.fromEntries(toKeep);
    const evicted = entries.length - maxEntries;

    localStorage.setItem(key, JSON.stringify(cleaned));
    console.debug(`[localStorage] Evicted ${evicted} LRU entries from ${key}`);

    return evicted;
  } catch {
    return 0;
  }
}

/**
 * Handle QuotaExceededError with aggressive cleanup.
 * Uses a shorter TTL (7 days) and clears ephemeral data like prompt drafts.
 */
export function handleQuotaExceeded(): void {
  console.warn("[localStorage] Quota exceeded, running aggressive cleanup");
  const aggressiveTtl = 7 * 24 * 60 * 60 * 1000; // 7 days

  cleanupStaleEntries("hapi:projectExpandState", aggressiveTtl);

  // Clear all prompt drafts (ephemeral data)
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("hapi:promptDraft:")) {
      localStorage.removeItem(key);
    }
  }
}

/**
 * Safe localStorage write wrapper that catches QuotaExceededError
 * and triggers aggressive cleanup before retrying once.
 */
export function safeSetItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    if (e instanceof DOMException && e.name === "QuotaExceededError") {
      handleQuotaExceeded();
      try {
        localStorage.setItem(key, value);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * Run all TTL-based cleanup tasks. Called on app mount and visibility change.
 */
export function runScheduledCleanup(): void {
  cleanupStaleEntries("hapi:projectExpandState", DEFAULT_TTL_MS);
  enforceLRULimit("hapi:projectExpandState", MAX_ENTRIES);
  pruneTyped();
}
