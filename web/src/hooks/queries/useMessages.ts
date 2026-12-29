// SPDX-License-Identifier: AGPL-3.0-only
import {
  type InfiniteData,
  notifyManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ApiClient } from "@/api/client";
import type { DecryptedMessage, MessagesResponse } from "@/types/api";
import { landMessagePages } from "@/lib/landMessagePages";
import {
  holdsOnlyLive,
  mergeMessages,
  reconcileOptimisticStore,
} from "@/lib/messages";
import {
  describeNodeUnavailableAfterRetries,
  describeNodeUnavailable,
  isNodeUnavailableError,
} from "@/lib/nodeAvailability";
import { queryKeys } from "@/lib/query-keys";

// Stable empty default so the client-only optimistic-store read never returns a
// fresh array identity on each render (issue #2556).
const EMPTY_BUBBLES: DecryptedMessage[] = [];
// #8140: while the hub refuses, live messages load a chat once in this time.
const LOAD_PAUSE_MS = 10_000;

// The query option is typed for any data; this query holds message pages.
const landPages = (current: unknown, landed: unknown): unknown =>
  landMessagePages(
    current as InfiniteData<MessagesResponse> | undefined,
    landed as InfiniteData<MessagesResponse>
  );

export function useMessages(
  api: ApiClient | null,
  sessionId: string | null,
  // #1083: session-peek options. `limit` overrides ONLY the initial page size
  // (see queryFn); `enabled` gates the fetch so a per-row peek does not fire on
  // every row mount — it only fires when the peek is open.
  options?: { limit?: number; enabled?: boolean }
): {
  messages: DecryptedMessage[];
  warning: string | null;
  /** #8140: true from a failed first load until the chat has loaded. */
  loadFailed: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  hasMore: boolean;
  loadMore: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
} {
  const resolvedSessionId = sessionId ?? "unknown";
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => queryKeys.messages(resolvedSessionId),
    [resolvedSessionId]
  );
  const query = useInfiniteQuery<MessagesResponse>({
    queryKey,
    queryFn: async ({ pageParam }) => {
      if (!api || !sessionId) {
        throw new Error("Messages unavailable");
      }
      const beforeSeq = typeof pageParam === "number" ? pageParam : null;
      // Initial page (beforeSeq === null) stays small for fast session-open;
      // every "Load older" page fetches deeper (200) — issue #2415. #1083: the
      // session-peek overrides ONLY the initial page size (options.limit) so its
      // last-25 glance shares this query's cache with the full session view; the
      // "Load older" branch stays 200 so pagination depth is unchanged.
      const limit = beforeSeq === null ? (options?.limit ?? 50) : 200;
      return await api.getMessages(sessionId, { limit, beforeSeq });
    },
    initialPageParam: null,
    getNextPageParam: lastPage =>
      lastPage.page.hasMore ? lastPage.page.nextBeforeSeq : undefined,
    // #7581: a fetch that lands replaces the pages; keep what arrived live meanwhile.
    structuralSharing: landPages,
    // #1083: default enabled (true) preserves every existing caller; the peek
    // passes enabled:false until it is open so the query stays idle per row.
    enabled: Boolean(api && sessionId) && (options?.enabled ?? true),
  });

  // Issue #2556: client-only optimistic bubble store. It is never fetched from
  // the server (enabled: false) — it is written by useSendMessage and read here
  // so a poll refetch of the messages query (which replaces query.data.pages
  // with server-only messages) cannot wipe an attempted-and-failed send.
  const { data: optimisticStore = EMPTY_BUBBLES } = useQuery<
    DecryptedMessage[]
  >({
    queryKey: queryKeys.optimisticMessages(resolvedSessionId),
    queryFn: () => EMPTY_BUBBLES,
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
    initialData: EMPTY_BUBBLES,
  });

  const { messages, survivingStore } = useMemo(() => {
    // #3508 (Task 2, non-target): this empty-array fallback is INTERNAL to the
    // useMemo — the returned `messages` identity is memo-stable and the hook seeds
    // EMPTY_BUBBLES initialData, so no fresh per-render array reaches consumers.
    const pages = query.data?.pages ?? [];
    let serverMerged: DecryptedMessage[] = [];
    for (const page of pages) {
      serverMerged = mergeMessages(serverMerged, page.messages);
    }
    // Merge the optimistic store INTO the server messages (store as `existing`,
    // server as `incoming`) so mergeMessages de-dupes a bubble whose server echo
    // has arrived, while failed/sending bubbles with no echo survive.
    const { merged, survivingStore } = reconcileOptimisticStore(
      optimisticStore,
      serverMerged
    );
    return { messages: merged, survivingStore };
  }, [query.data?.pages, optimisticStore]);

  // Prune the store: a bubble the server has echoed was dropped from `messages`
  // by mergeMessages, so drop it from the store too (keeps the store bounded;
  // cannot resurrect an already-delivered message). #7548: take only those
  // bubbles off the CURRENT store. `survivingStore` is the store as this render
  // read it, so writing it back would undo what was written since: a new
  // bubble, a "failed" status, a queue row's id. Match by `id`, because a
  // queued bubble's `localId` changes.
  useEffect(() => {
    if (survivingStore.length === optimisticStore.length) return;
    const echoed = new Set(
      optimisticStore.filter(b => !survivingStore.includes(b)).map(b => b.id)
    );
    queryClient.setQueryData<DecryptedMessage[]>(
      queryKeys.optimisticMessages(resolvedSessionId),
      current =>
        current?.some(b => echoed.has(b.id))
          ? current.filter(b => !echoed.has(b.id))
          : current
    );
  }, [survivingStore, optimisticStore, queryClient, resolvedSessionId]);

  // #8140: not `error`: a live message clears it, and each new load of an empty chat.
  const { data, refetch, fetchNextPage } = query;
  const onlyLive = holdsOnlyLive(data);
  const loadFailed = (!data || onlyLive) && query.errorUpdateCount > 0;

  const warning = useMemo(() => {
    if (!query.error && !loadFailed) return null;
    // #5375: the session's node stayed offline past the retry budget — say so
    // in words instead of the raw `HTTP 503 : {…}` text.
    if (isNodeUnavailableError(query.error)) {
      return describeNodeUnavailableAfterRetries(query.error);
    }
    if (loadFailed) return "This chat could not be loaded.";
    return query.error instanceof Error
      ? query.error.message
      : "Failed to load messages";
  }, [query.error, loadFailed]);

  // #8140: adds what stands before the live messages: a load anew would cut them to 50. It
  // reads the pages of this moment, and joins a load on its way (both halves of a split).
  const loadFirst = useCallback(async () => {
    const now = queryClient.getQueryData<typeof data>(queryKey);
    if (now && !holdsOnlyLive(now)) return;
    await (now ? fetchNextPage : refetch)({ cancelRefetch: false });
  }, [queryClient, queryKey, refetch, fetchNextPage]);

  // It goes by itself when the line is back and at a live message, there after the pause
  // once two loads were refused. Hung on the error or its count it would ask without end.
  useEffect(() => {
    if (options?.enabled === false || !loadFailed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      const state = queryClient.getQueryState(queryKey);
      const pause = state?.errorUpdateCount === 1 ? 0 : LOAD_PAUSE_MS;
      const since = Math.abs(Date.now() - (state?.errorUpdatedAt ?? 0));
      // The load on its way can fail: this message then gets one of its own.
      const busy = state?.fetchStatus === "fetching";
      const wait = busy ? LOAD_PAUSE_MS : pause - since;
      if (wait > 0) timer = setTimeout(ask, wait);
      else void loadFirst();
    };
    if (data) ask();
    window.addEventListener("hapi:sseConnected", loadFirst);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("hapi:sseConnected", loadFirst);
    };
  }, [options?.enabled, loadFailed, data, queryClient, queryKey, loadFirst]);

  const loadMore = async () => {
    if (loadFailed) return loadFirst();
    if (onlyLive || !query.hasNextPage || query.isFetchingNextPage) return;
    await query.fetchNextPage();
  };

  return {
    messages,
    warning,
    loadFailed,
    isLoading: query.isLoading,
    isLoadingMore: query.isFetchingNextPage || (loadFailed && query.isFetching),
    hasMore: !onlyLive && Boolean(query.hasNextPage),
    loadMore,
    refetch: query.refetch,
  };
}

/**
 * #8126: the messages that the open chat has loaded, for a reader beside it: an
 * approval card, the token field, the feedback assist. It follows each change of the
 * pages and never fetches.
 *
 * Every reader but the chat itself takes this hook, because `useMessages` fetches when
 * it mounts on stale pages, and each live message marks them stale. That fetch trims
 * the chat to 50 messages plus the older pages, and the person loses their place.
 * `useMessages.readers.test.ts` holds who may take `useMessages`.
 *
 * It needs the client although it fetches nothing: the query keeps the options of the
 * reader that rendered last, and a later fetch of the pages can run with them.
 */
export function useLoadedMessages(
  api: ApiClient | null,
  sessionId: string | null
): DecryptedMessage[] {
  return useMessages(api, sessionId, { enabled: false }).messages;
}

/**
 * #5375: the reconnecting notice for a session's messages, read straight from
 * the query cache (no second fetch observer, no prop threading). While TanStack
 * retries a node_offline / node_unreachable error it keeps `error` null and
 * records the attempt's error as `fetchFailureReason` (cleared when a new fetch
 * starts or succeeds), so the notice shows exactly for that window — on a cold
 * open as well as on a loaded thread. Returns null otherwise, including once the
 * retry budget is spent and `error` is set (`useMessages`' warning takes over).
 */
export function useMessagesReconnecting(
  sessionId: string | null
): string | null {
  const queryClient = useQueryClient();
  const resolvedSessionId = sessionId ?? "unknown";
  // batchCalls, as TanStack's own hooks do: the cache notifies synchronously,
  // possibly while another component renders, so the update is deferred to
  // the notify manager's batch instead of setting state mid-render.
  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe(notifyManager.batchCalls(onChange)),
    [queryClient]
  );
  const getSnapshot = useCallback((): string | null => {
    const state = queryClient.getQueryState(
      queryKeys.messages(resolvedSessionId)
    );
    if (!state || state.error || state.fetchStatus === "idle") return null;
    return isNodeUnavailableError(state.fetchFailureReason)
      ? describeNodeUnavailable(state.fetchFailureReason)
      : null;
  }, [queryClient, resolvedSessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
