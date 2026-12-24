// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/api/client";
import type { SearchFilterPreferences } from "@hapi/protocol/schemas";
import { queryKeys } from "@/lib/query-keys";
import {
  SEARCH_FILTER_DEFAULTS,
  searchFilterEditsOf,
  type SearchFilterChange,
} from "@/lib/searchFilterEdits";

/**
 * Server-synced search/filter/sort bar preferences.
 *
 * Reads preferences from the server on mount. Text/selection changes are
 * debounced; sort-direction and clear-all apply immediately. (issue #942)
 *
 * A change goes through `searchFilterEdits`, which shows it in the same event
 * and keeps it over the server's answers until it is saved, so no typed letter
 * is lost (#7686).
 */
export function useSearchFilterPreferences(api: ApiClient | null) {
  const queryClient = useQueryClient();
  const edits = searchFilterEditsOf(queryClient);

  const query = useQuery({
    queryKey: queryKeys.searchFilterPreferences,
    queryFn: async () => {
      if (!api) throw new Error("API unavailable");
      return await edits.load(api);
    },
    enabled: Boolean(api),
    staleTime: 60_000, // Preferences don't change often
    // The value itself is read below; this draws the page when an answer comes.
    notifyOnChangeProps: ["data", "isLoading"],
  });

  // Not `query.data`: that reaches the page a moment after the key's event, and
  // React has put the old text back into the field by then.
  const prefs =
    useSyncExternalStore(edits.subscribe, edits.read) ?? SEARCH_FILTER_DEFAULTS;

  // Immediate update (for sort direction, clear-all)
  const updateImmediate = useCallback(
    (change: SearchFilterChange) => edits.change(api, change, "now"),
    [api, edits]
  );

  // Debounced update (for text input, selection changes)
  const updateDebounced = useCallback(
    (change: SearchFilterChange) => edits.change(api, change, "soon"),
    [api, edits]
  );

  const setSearchText = useCallback(
    (searchText: string) => {
      updateDebounced({ searchText });
    },
    [updateDebounced]
  );

  const setFilterStatus = useCallback(
    (status: SearchFilterPreferences["filters"]["status"]) => {
      updateDebounced({ filters: { status } });
    },
    [updateDebounced]
  );

  const setFilterType = useCallback(
    (type: SearchFilterPreferences["filters"]["type"]) => {
      updateDebounced({ filters: { type } });
    },
    [updateDebounced]
  );

  const setFilterProject = useCallback(
    (project: SearchFilterPreferences["filters"]["project"]) => {
      updateDebounced({ filters: { project } });
    },
    [updateDebounced]
  );

  const setFilterNode = useCallback(
    (node: SearchFilterPreferences["filters"]["node"]) => {
      updateDebounced({ filters: { node } });
    },
    [updateDebounced]
  );

  const setFilterHarness = useCallback(
    (harness: SearchFilterPreferences["filters"]["harness"]) => {
      updateDebounced({ filters: { harness } });
    },
    [updateDebounced]
  );

  const setFilterAccount = useCallback(
    (account: SearchFilterPreferences["filters"]["account"]) => {
      updateDebounced({ filters: { account } });
    },
    [updateDebounced]
  );

  const setFilterProvider = useCallback(
    (provider: SearchFilterPreferences["filters"]["provider"]) => {
      updateDebounced({ filters: { provider } });
    },
    [updateDebounced]
  );

  const setFilterReview = useCallback(
    (review: SearchFilterPreferences["filters"]["review"]) => {
      updateDebounced({ filters: { review } });
    },
    [updateDebounced]
  );

  const setFilterLinkedIssue = useCallback(
    (linkedIssue: SearchFilterPreferences["filters"]["linkedIssue"]) => {
      updateDebounced({ filters: { linkedIssue } });
    },
    [updateDebounced]
  );

  // #6646 (FLT-MENU): the Billable section's choice, applied at once.
  const setFilterBillable = useCallback(
    (billable: SearchFilterPreferences["filters"]["billable"]) => {
      updateImmediate({ filters: { billable } });
    },
    [updateImmediate]
  );

  const setSort = useCallback(
    (sort: SearchFilterPreferences["sort"]) => {
      updateImmediate({ sort });
    },
    [updateImmediate]
  );

  const setSortDirection = useCallback(
    (sortDirection: SearchFilterPreferences["sortDirection"]) => {
      updateImmediate({ sortDirection });
    },
    [updateImmediate]
  );

  const clearAll = useCallback(() => {
    updateImmediate(SEARCH_FILTER_DEFAULTS);
  }, [updateImmediate]);

  // Per-menu clears: reset just the filter groups (leaving sort + search) or
  // just the sort (leaving filters + search), each in one write. (post-#942)
  const clearFilters = useCallback(() => {
    updateImmediate({ filters: SEARCH_FILTER_DEFAULTS.filters });
  }, [updateImmediate]);

  const clearSort = useCallback(() => {
    updateImmediate({
      sort: SEARCH_FILTER_DEFAULTS.sort,
      sortDirection: SEARCH_FILTER_DEFAULTS.sortDirection,
    });
  }, [updateImmediate]);

  return {
    prefs,
    isLoading: query.isLoading,
    setSearchText,
    setFilterStatus,
    setFilterType,
    setFilterProject,
    setFilterNode,
    setFilterHarness,
    setFilterAccount,
    setFilterProvider,
    setFilterReview,
    setFilterLinkedIssue,
    setFilterBillable,
    setSort,
    setSortDirection,
    clearAll,
    clearFilters,
    clearSort,
  };
}
