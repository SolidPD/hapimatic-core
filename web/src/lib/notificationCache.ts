// SPDX-License-Identifier: AGPL-3.0-only
// TanStack Query cache upkeep for the notification inbox (issue #4915, epic
// #4912 Sub C). `NotificationListener` calls these on every `notification` /
// `notifications-cleared` SyncEvent so the inbox (Sub D) and the gear badge
// (Sub E) stay live without refetching the list.
import type { QueryClient } from "@tanstack/react-query";
import type { NotificationListResponse, StoredNotification } from "@/types/api";
import { queryKeys } from "@/lib/query-keys";

function isUnreadOnlyKey(queryKey: readonly unknown[]): boolean {
  const filter = queryKey[2];
  return (
    typeof filter === "object" &&
    filter !== null &&
    (filter as { unreadOnly?: unknown }).unreadOnly === true
  );
}

/**
 * Apply one stored row to every cached inbox list: replace it by id or prepend
 * it, drop it when dismissed (and from an unread-only list when read), and keep
 * the newest-first order the server returns. A list that was never fetched is
 * left alone. An ephemeral row (never persisted) is not added, because the
 * server would never list it and the next refetch would make it vanish.
 *
 * A row bridged from a federation peer arrives without `nodeId` (the event
 * bridge forwards a peer's `notification` event as-is), so an incoming row with no
 * `nodeId` keeps the one the cached copy carries. The inbox's read and dismiss
 * send it, which routes the call straight to the node that holds the row
 * (#4916).
 */
export function applyNotificationToCache(
  queryClient: QueryClient,
  row: StoredNotification
): void {
  if (row.ephemeral) return;
  const lists = queryClient.getQueriesData<NotificationListResponse>({
    queryKey: queryKeys.notificationLists,
  });
  for (const [queryKey, data] of lists) {
    if (!data) continue;
    const drop =
      row.dismissedAt != null ||
      (row.readAt != null && isUnreadOnlyKey(queryKey));
    const existing = data.notifications.find(n => n.id === row.id);
    const merged =
      row.nodeId || !existing?.nodeId
        ? row
        : { ...row, nodeId: existing.nodeId };
    const rest = data.notifications.filter(n => n.id !== row.id);
    const next = drop ? rest : [merged, ...rest];
    next.sort((a, b) => b.lastAt - a.lastAt);
    writeNotificationList(queryClient, queryKey, {
      ...data,
      notifications: next,
    });
  }
}

/**
 * Write one cached inbox list without hiding a failed refetch (#5796).
 * setQueryData records a manual fetch success, which clears the error and so
 * hides the inbox's "Couldn't refresh" note while the list GET still fails.
 * It is kept anyway, not swapped for Query.setState: only a manual success
 * moves the point an in-flight fetch goes back to when it is cancelled, so a
 * row written during that fetch survives the cancel the inbox actions make
 * first. A list whose last fetch failed is put back to its error right after.
 */
export function writeNotificationList(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  data: NotificationListResponse
): void {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  const before = query?.state;
  queryClient.setQueryData<NotificationListResponse>(queryKey, data);
  if (query && before?.status === "error") {
    query.setState({ status: "error", error: before.error });
  }
}

/**
 * Cancel in-flight inbox list fetches before an optimistic write, without
 * hiding a failed refetch (#5796). A cancel puts a list back to where its fetch
 * started, or to the last write made during the fetch, and that write recorded
 * a success; a list whose last fetch failed stays failed.
 */
export async function cancelNotificationLists(
  queryClient: QueryClient
): Promise<void> {
  const failed = queryClient
    .getQueryCache()
    .findAll({ queryKey: queryKeys.notificationLists })
    .filter(query => query.state.status === "error")
    .map(query => ({ query, error: query.state.error }));
  await queryClient.cancelQueries({ queryKey: queryKeys.notificationLists });
  for (const { query, error } of failed) {
    if (query.state.status !== "error") {
      query.setState({ status: "error", error });
    }
  }
}

/**
 * Dismiss-all on some node: its `dismissedAt` is that node's clock, so refetch
 * the lists and the count rather than applying the timestamp locally.
 */
export function applyNotificationsCleared(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
}

export type UnreadCountRefresher = {
  /** Requests a refetch of the unread count; bursts collapse into one. */
  schedule(): void;
  /** Cancels a pending refetch (on unmount). */
  cancel(): void;
};

/**
 * A trailing single-timer refresher for the unread count. The count is the
 * server's federation-wide figure and is never incremented locally (Sub G
 * #4921 R7); a burst of events (e.g. 50 tool errors) makes one request.
 */
export function createUnreadCountRefresher(
  queryClient: QueryClient,
  delayMs = 500
): UnreadCountRefresher {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule() {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({
          queryKey: queryKeys.notificationUnreadCount,
        });
      }, delayMs);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
