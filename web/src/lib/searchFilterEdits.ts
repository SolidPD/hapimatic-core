// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What was changed here in the session list's search, filters and sort, and
 * whether the server has it yet (#7686).
 *
 * The setting shown is the page's copy in the query cache. The cache alone
 * lost letters in two ways: it tells the page about a change one moment later,
 * and until then React puts the old text back into the field; and every answer
 * of the server replaced what had been typed since. So a change goes through
 * here: the page is told in the same event, and an answer is laid under what
 * is not saved yet.
 *
 * One object for each `QueryClient`, shared by the session list and the
 * Preferences page.
 */
import {
  onlineManager,
  QueryObserver,
  type QueryClient,
} from "@tanstack/react-query";
import type { SearchFilterPreferences } from "@hapi/protocol/schemas";
import type { ApiClient } from "@/api/client";
import { queryKeys } from "@/lib/query-keys";

export const SEARCH_FILTER_DEFAULTS: SearchFilterPreferences = {
  searchText: "",
  filters: {
    status: "all",
    type: "all",
    project: "all",
    node: "all",
    harness: "all",
    account: "all",
    provider: "all",
    review: "all",
    linkedIssue: "all",
    // #6646 (FLT-MENU): the Filter menu's Billable section; Clear filters and
    // Revert reset it.
    billable: "all",
  },
  sort: "updated",
  sortDirection: "desc",
};

/** A typed text and a chosen filter are saved this long after the last change. */
export const SEARCH_FILTER_SAVE_MS = 500;
/** The waits before a refused save is tried again; after the last one it rests. */
export const SEARCH_FILTER_RETRY_MS: readonly number[] = [
  1_000, 3_000, 10_000, 30_000, 60_000,
];

/** The fields a change names; the others stay as they are. */
export type SearchFilterChange = Partial<
  Omit<SearchFilterPreferences, "filters">
> & { filters?: Partial<SearchFilterPreferences["filters"]> };

const KEY = queryKeys.searchFilterPreferences;

function withChange(
  base: SearchFilterPreferences,
  change: SearchFilterChange | null
): SearchFilterPreferences {
  return {
    ...base,
    ...change,
    filters: { ...base.filters, ...change?.filters },
  };
}

class SearchFilterEdits {
  /** Changed here, and not known to be saved. */
  private unsaved: SearchFilterChange | null = null;
  /** Counts the changes, so a save knows whether there was one after it. */
  private changes = 0;
  /** A text was typed since the list was opened: it stays until the list closes. */
  private typed = false;
  /** The server has answered a read, so a save carries its filters, not ours. */
  private answered = false;
  private savesOut = 0;
  /** Two saves were out at one time: which one the server took last is unknown. */
  private savesCrossed = false;
  private refusals = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private api: ApiClient | null = null;
  /** Lets the cache drop the setting again; held while something is unsaved. */
  private release: (() => void) | null = null;
  /** Changes when the cache drops the setting; what began before is ignored. */
  private era = 0;
  private readonly listeners = new Set<() => void>();
  private readonly queryClient: QueryClient;

  constructor(queryClient: QueryClient) {
    this.queryClient = queryClient;
    // The cache is emptied for another server (App.tsx) or, with nothing unsaved,
    // after minutes without a list. Nothing of before may then be shown, or sent
    // to the new server. An entry of before is told as removed once more when its
    // time runs out; by then the new server has one of its own.
    const cache = queryClient.getQueryCache();
    cache.subscribe(event => {
      if (event.type !== "removed" || event.query.queryKey[0] !== KEY[0])
        return;
      if (!cache.find({ queryKey: KEY })) this.forget();
    });
    // The net is back: what rests goes out, also when no list is open.
    onlineManager.subscribe(online => {
      if (online) this.sendRest();
    });
  }

  /** An open list. Never a new function, or a renewed token would end the opening. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.sendRest();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.typed = false;
    };
  };

  /** The setting as the page shows it; undefined before the first answer. */
  readonly read = (): SearchFilterPreferences | undefined =>
    this.queryClient.getQueryData<SearchFilterPreferences>(KEY);

  /** Shows a change in this same event, and saves it at once or a moment later. */
  change(
    api: ApiClient | null,
    change: SearchFilterChange,
    save: "now" | "soon"
  ): void {
    const next = withChange(this.read() ?? SEARCH_FILTER_DEFAULTS, change);
    this.unsaved = {
      ...this.unsaved,
      ...change,
      filters: { ...this.unsaved?.filters, ...change.filters },
    };
    this.changes += 1;
    this.refusals = 0;
    this.api = api;
    if (change.searchText !== undefined) this.typed = true;
    this.queryClient.setQueryData(KEY, next);
    this.release ??= new QueryObserver(this.queryClient, {
      queryKey: KEY,
      enabled: false,
    }).subscribe(() => {});
    for (const listener of [...this.listeners]) listener();
    // One timer: this change takes the place of a save that has not gone out.
    this.stopTimer();
    if (save === "now") void this.save();
    else this.saveIn(SEARCH_FILTER_SAVE_MS);
  }

  /** Reads the setting; what is not saved yet lies over the server's answer. */
  async load(api: ApiClient): Promise<SearchFilterPreferences> {
    const { era } = this;
    const answer = await api.getSearchFilterPreferences();
    if (era !== this.era) return answer;
    this.answered = true;
    this.sendRest();
    const next = withChange(answer, this.unsaved);
    const here = this.typed ? this.read() : undefined;
    return here ? { ...next, searchText: here.searchText } : next;
  }

  private async save(): Promise<void> {
    this.stopTimer();
    const { api, era } = this;
    if (!api || !this.unsaved) return;
    if (!this.answered) {
      // A save carries the whole setting, so the server's own comes first. Its
      // answer sends the change (load). A read on its way is not asked twice.
      await this.queryClient
        .fetchQuery({
          queryKey: KEY,
          queryFn: () => this.load(api),
          staleTime: 0,
        })
        .catch(() => undefined);
      if (era === this.era && !this.answered) this.saveAgain();
      return;
    }

    if (this.savesOut > 0) this.savesCrossed = true;
    this.savesOut += 1;
    let sent = this.changes;
    let taken = false;
    try {
      // A read that began before this save would bring the old setting back.
      await this.queryClient.cancelQueries({ queryKey: KEY });
      const shown = this.read();
      if (era !== this.era || !shown) return;
      sent = this.changes;
      await api.setSearchFilterPreferences(shown);
      taken = true;
    } catch {
      // Refused, or no answer: the change stays on the page and is sent again.
    }
    if (era !== this.era) return;
    this.savesOut -= 1;
    if (this.savesOut > 0) return;
    const crossed = this.savesCrossed;
    this.savesCrossed = false;
    if (!taken) {
      this.saveAgain();
    } else if (crossed) {
      this.sendRest();
    } else {
      if (sent === this.changes) this.nothingUnsaved();
      void this.queryClient.invalidateQueries({ queryKey: KEY });
    }
  }

  /** Sends what is unsaved, unless a save is out or about to go. */
  private sendRest(): void {
    if (this.unsaved && this.timer === null && this.savesOut === 0) {
      this.saveIn(0);
    }
  }

  /** After a refusal. Without a list it rests until one opens or the net is back. */
  private saveAgain(): void {
    if (this.timer !== null || this.listeners.size === 0) return;
    const wait = SEARCH_FILTER_RETRY_MS[this.refusals];
    this.refusals += 1;
    if (wait !== undefined) this.saveIn(wait);
  }

  private saveIn(ms: number): void {
    this.timer = setTimeout(() => void this.save(), ms);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private nothingUnsaved(): void {
    this.unsaved = null;
    this.release?.();
    this.release = null;
  }

  private forget(): void {
    this.stopTimer();
    this.era += 1;
    this.nothingUnsaved();
    this.typed = false;
    this.answered = false;
    this.savesOut = 0;
    this.savesCrossed = false;
    this.refusals = 0;
  }
}

const editsOf = new WeakMap<QueryClient, SearchFilterEdits>();

/** The one object of this `QueryClient`. */
export function searchFilterEditsOf(
  queryClient: QueryClient
): SearchFilterEdits {
  let edits = editsOf.get(queryClient);
  if (!edits) {
    edits = new SearchFilterEdits(queryClient);
    editsOf.set(queryClient, edits);
  }
  return edits;
}
