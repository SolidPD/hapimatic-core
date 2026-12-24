// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback } from "react";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  notesStamp,
  parseNotes,
  serializeNotes,
  type NotesContent,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import type {
  FederationAllSessionsResponse,
  SessionResponse,
  SessionsResponse,
} from "@/types/api";
import { queryKeys } from "@/lib/query-keys";
import {
  setFederationOverride,
  clearFederationOverride,
} from "@/lib/federation-mutation-overrides";
import { NotesKeeper, type HubCopy } from "@/hooks/notesKeeper";

/** One save: the notes, their session, and the versions the page has seen. */
type NotesSave = { sessionId: string; content: NotesContent; seen?: string[] };

/** #3636: the notes of each session, held once for the whole page. */
const keepers = new WeakMap<QueryClient, Map<string, NotesKeeper>>();

function keeperOf(queryClient: QueryClient, sessionId: string): NotesKeeper {
  let ofPage = keepers.get(queryClient);
  if (!ofPage) keepers.set(queryClient, (ofPage = new Map()));
  let keeper = ofPage.get(sessionId);
  if (!keeper) ofPage.set(sessionId, (keeper = new NotesKeeper(sessionId)));
  return keeper;
}

function cancelReads(queryClient: QueryClient, sessionId: string) {
  return Promise.all(
    [
      queryKeys.session(sessionId),
      queryKeys.sessions,
      queryKeys.federationAllSessions,
    ].map(queryKey => queryClient.cancelQueries({ queryKey }))
  );
}

/** Write a session's notes into the three caches and the federation override. */
function showInCaches(
  queryClient: QueryClient,
  sessionId: string,
  content: NotesContent
): void {
  // Serialize ONCE: this string is what every cache/override stores, because
  // `metadata.notes` holds the serialized envelope (not raw text).
  const notes = serializeNotes(content) ?? undefined;
  const prevSession = queryClient.getQueryData<SessionResponse>(
    queryKeys.session(sessionId)
  );
  const prevSessions = queryClient.getQueryData<SessionsResponse>(
    queryKeys.sessions
  );
  const prevFederation =
    queryClient.getQueryData<FederationAllSessionsResponse>(
      queryKeys.federationAllSessions
    );
  // `notes` lives INSIDE metadata on the SessionSummary of both lists.
  const inList = <T extends SessionsResponse["sessions"][number]>(s: T): T =>
    s.id === sessionId && s.metadata
      ? { ...s, metadata: { ...s.metadata, notes } }
      : s;

  // Register the override so the 10s federation poll doesn't revert our value.
  // MUST wrap the full metadata object (R4): a bare `{ notes }` never applies
  // (applyFederationOverrides spreads at the top level).
  const fedSession = prevFederation?.sessions.find(s => s.id === sessionId);
  if (fedSession?.metadata) {
    setFederationOverride(sessionId, {
      metadata: { ...fedSession.metadata, notes },
    });
  }
  // Detail cache: `notes` is a TOP-LEVEL field on the raw Session.
  if (prevSession?.session) {
    queryClient.setQueryData<SessionResponse>(queryKeys.session(sessionId), {
      ...prevSession,
      session: { ...prevSession.session, notes },
    });
  }
  if (prevSessions) {
    queryClient.setQueryData<SessionsResponse>(queryKeys.sessions, {
      ...prevSessions,
      sessions: prevSessions.sessions.map(inList),
    });
  }
  if (prevFederation) {
    queryClient.setQueryData<FederationAllSessionsResponse>(
      queryKeys.federationAllSessions,
      { ...prevFederation, sessions: prevFederation.sessions.map(inList) }
    );
  }
}

/** What the page holds of a session's notes; only the session itself has a mark. */
function copiesInCaches(
  queryClient: QueryClient,
  sessionId: string
): HubCopy[] {
  const detail = queryClient.getQueryData<SessionResponse>(
    queryKeys.session(sessionId)
  )?.session;
  const rows = [queryKeys.sessions, queryKeys.federationAllSessions]
    .map(queryKey => queryClient.getQueryData<SessionsResponse>(queryKey))
    .map(list => list?.sessions.find(s => s.id === sessionId)?.metadata)
    .filter(metadata => metadata != null);
  return [
    ...(detail
      ? [
          {
            content: parseNotes(detail.notes),
            mark: detail.seq,
            stamp: notesStamp(detail.notes),
            rev: detail.notesRev,
          },
        ]
      : []),
    ...rows.map(({ notes }) => ({
      content: parseNotes(notes),
      stamp: notesStamp(notes),
    })),
  ];
}

function readAgain(queryClient: QueryClient, sessionId: string): void {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.session(sessionId),
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
  // Mark the federation cache stale WITHOUT an immediate refetch: the
  // NodeRegistry cache on the hub may still hold stale data for up to 10s.
  // Letting the regular poll pick up fresh data avoids overwriting our value.
  void queryClient.invalidateQueries({
    queryKey: queryKeys.federationAllSessions,
    refetchType: "none",
  });
}

/**
 * The notes mutation (issue #1617).
 *
 * Mirrors `renameMutation` in `useSessionActions.ts` — the only other
 * metadata-field mutation — but is kept OUT of that already-large hook so the
 * consumers that need ONLY notes (SessionNotes, the session-list notes modal)
 * don't instantiate a dozen unrelated mutations. The shared autosave hook
 * (`useSessionNotesAutosave`) composes this.
 *
 * 🔴 R9 (envelope preservation): the mutation variable is a `NotesContent`
 * ENVELOPE, never `string | null`. The OBJECT is passed to
 * `api.updateSessionNotes` (which serializes it), and the SERIALIZED envelope
 * string is written into every cache/override — because `metadata.notes` holds
 * the serialized envelope and every consumer decodes it with `parseNotes()`. A
 * text-only cache write would orphan the session's attachments in the preview.
 *
 * 🔴 R4 (federation correctness): the federation override wraps the FULL
 * `metadata` object (`{ metadata: { ...fedSession.metadata, notes } }`).
 * `applyFederationOverrides` spreads overrides at the TOP level and `notes`
 * lives INSIDE `metadata` on `SessionSummary`, so a bare `{ notes }` override
 * would never apply and the value would silently revert within 10-30s.
 *
 * NOTE the cache-shape asymmetry: `notes` is a TOP-LEVEL field on the detail
 * `Session` (`session.notes`, read by SessionChat) but lives INSIDE `metadata`
 * on the list/federation `SessionSummary` (`s.metadata.notes`, read by
 * SessionItem). Each cache is updated in its own correct location.
 *
 * 🔴 #3636: a save carries the session it was made for. The observer hands its
 * newest options to a mutation that still waits, so a `sessionId` read from the
 * closure would be the session the page shows when the save runs. What is sent,
 * and when, is the keeper's business (`notesKeeper.ts`). The caches are
 * written after the save was accepted and keep the session's old `seq`, so the
 * keeper never takes them for news.
 */
export function useUpdateSessionNotes(
  api: ApiClient | null,
  sessionId: string | null
): {
  updateNotes: (content: NotesContent, seen?: string[]) => Promise<void>;
  /** The one place the page holds this session's notes; null without a session. */
  keeper: NotesKeeper | null;
  /** The notes as they stand in the page's caches. */
  copies: () => HubCopy[];
  isPending: boolean;
} {
  const queryClient = useQueryClient();
  const keeper = sessionId ? keeperOf(queryClient, sessionId) : null;

  const { mutateAsync, isPending } = useMutation({
    mutationFn: async ({ sessionId, content, seen }: NotesSave) => {
      if (!api) {
        throw new Error("Session unavailable");
      }
      // Pass the OBJECT: api.updateSessionNotes serializes it to the envelope.
      await keeperOf(queryClient, sessionId).inTurn(() =>
        seen
          ? api.updateSessionNotes(sessionId, content, { seen })
          : api.updateSessionNotes(sessionId, content)
      );
    },
    // #3636: only what the hub has accepted stands in the caches, so a refused
    // save has nothing to take back and no list shows words that are not stored.
    onSuccess: async (_data, { sessionId, content }) => {
      // A read that began before the save would write the older notes over it.
      await cancelReads(queryClient, sessionId);
      showInCaches(queryClient, sessionId, content);
    },
    // The override of our last accepted save may hide a newer text by now.
    onError: (_err, { sessionId }) => clearFederationOverride(sessionId),
    // Not awaited: `mutateAsync` resolves after onSettled, so a slow refetch
    // would hold the answer.
    onSettled: (_data, _err, { sessionId }) => {
      readAgain(queryClient, sessionId);
    },
  });

  const updateNotes = useCallback(
    async (content: NotesContent, seen?: string[]) => {
      if (!sessionId) throw new Error("Session unavailable");
      await mutateAsync({ sessionId, content, seen });
    },
    [mutateAsync, sessionId]
  );
  const copies = useCallback(
    () => (sessionId ? copiesInCaches(queryClient, sessionId) : []),
    [queryClient, sessionId]
  );

  return { updateNotes, keeper, copies, isPending };
}
