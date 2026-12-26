// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7464: a made-up hub with two sessions, for the tests that move a session's
 * page from one to the other (`components/sessionMove.test.tsx` in a half of a
 * split page, `sessionMoveRoute.test.tsx` in the running router).
 */
import { act } from "@testing-library/react";
import { QueryClient, onlineManager } from "@tanstack/react-query";
import type { ApiClient } from "@/api/client";
import { queryKeys } from "@/lib/query-keys";

export const A = "sess-A";
export const B = "sess-B";

type HubSession = Record<string, unknown> & {
  id: string;
  notes: string | null;
  promptDraft: string | null;
};
type Handler = (...args: never[]) => Promise<unknown>;

/** Wait inside `act`, so what the page does meanwhile is rendered. */
export async function pass(ms: number): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
}

export function makeHub(over: Record<string, Record<string, unknown>>) {
  const net = { online: true };
  const sessions: Record<string, HubSession> = {};
  for (const id of [A, B]) {
    sessions[id] = {
      id,
      tag: id,
      active: true,
      thinking: false,
      agentState: null,
      namespace: "default",
      metadata: {
        name: `name of ${id}`,
        path: "/x",
        host: "h",
        flavor: "claude",
      },
      notes: null,
      uiCollapseState: { promptCollapsed: false, notesCollapsed: false },
      permissionMode: "default",
      modelMode: "default",
      createdAt: 1,
      updatedAt: 1,
      activeAt: 1,
      seq: 1,
      promptDraft: null,
      ...over[id],
    };
  }
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const queries = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 5_000, gcTime: 300_000 },
      mutations: { retry: 0 },
    },
  });
  // The hub's live event: `useSSE` answers it by reading the session again,
  // also when its page is not open.
  const changed = (id: string): void => {
    setTimeout(() => {
      if (!net.online) return;
      void queries.refetchQueries({ queryKey: queryKeys.session(id) });
    }, 60);
  };
  const done = async (): Promise<Record<string, never>> => ({});
  const handlers: Record<string, Handler> = {
    getSession: async (id: string) => ({
      session: structuredClone(sessions[id]),
      messageCount: 0,
    }),
    getMessages: async () => ({
      messages: [],
      page: { limit: 50, beforeSeq: null, nextBeforeSeq: null, hasMore: false },
    }),
    getMessagesAfter: async () => ({ messages: [] }),
    getSessions: async () => ({ sessions: [] }),
    getFederationNodes: async () => ({ nodes: [], localNode: null }),
    getFederationAllSessions: async () => ({ sessions: [], nodes: [] }),
    getQueue: async () => ({ messages: [] }),
    getSlashCommands: async () => ({ success: true, commands: [] }),
    getAccounts: async () => ({ accounts: [] }),
    getBookmarks: async () => ({ bookmarks: [] }),
    getMcpCatalog: async () => ({
      success: true,
      catalog: {
        servers: ["one", "two"].map(name => ({
          name,
          status: "connected",
          projectDisabled: false,
          hosted: false,
        })),
        projectRoot: "/x",
        projectDefault: null,
        checkedAt: "2026-12-22T00:00:00Z",
        stale: false,
      },
    }),
    updateSessionPromptDraft: async (id: string, draft: string | null) => {
      sessions[id]!.promptDraft = draft;
      changed(id);
      return {};
    },
    updateSessionNotes: async (id: string, notes: unknown) => {
      sessions[id]!.notes =
        typeof notes === "string" ? notes : JSON.stringify(notes);
      changed(id);
      return {};
    },
    updateSessionUiCollapseState: async (id: string, state: unknown) => {
      sessions[id]!.uiCollapseState = state;
      changed(id);
      return {};
    },
    enqueueQueuedMessage: async () => ({ row: { id: "row-1" } }),
    sendMessage: done,
    listSessionPins: async () => ({
      pins: [],
      openPinCount: 0,
      hasMore: false,
    }),
    archiveSession: done,
    renameSession: done,
    setSessionRawModel: done,
    setPermissionMode: done,
    relaunchSession: done,
    updateSessionNeedsReviewOverride: done,
  };
  const api = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== "string" || method === "then") return undefined;
        return (...args: unknown[]) => {
          calls.push({ method, args });
          if (!net.online) {
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          const handler = handlers[method] as
            | ((...a: unknown[]) => Promise<unknown>)
            | undefined;
          // What no case needs stays unanswered, like a request under way.
          return handler ? handler(...args) : new Promise(() => {});
        };
      },
    }
  ) as unknown as ApiClient;
  return {
    api,
    queries,
    sessions,
    handlers,
    setOnline: async (online: boolean): Promise<void> => {
      net.online = online;
      await act(async () => {
        onlineManager.setOnline(online);
        await new Promise(resolve => setTimeout(resolve, 20));
      });
    },
    calls,
    argsOf: (method: string): unknown[][] =>
      calls.filter(c => c.method === method).map(c => c.args),
    /** The sessions a request named, in order. */
    sentTo: (method: string): unknown[] =>
      calls.filter(c => c.method === method).map(c => c.args[0]),
  };
}
