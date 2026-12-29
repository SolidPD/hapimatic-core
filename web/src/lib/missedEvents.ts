// SPDX-License-Identifier: AGPL-3.0-only
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import type { SessionResponse, SessionSummary, SyncEvent } from "@/types/api";

const MISSED = "hapi:missedEvents";

/**
 * #8215: this hub missed events of another machine and can answer for it again.
 * Read again what the page shows of that machine. Not `hapi:sseConnected`: the
 * page's own line never broke, so no toast is held back (#1612) and no banner comes.
 */
export function readAfterGap(queryClient: QueryClient, event: SyncEvent): void {
  const nodeId = event.type === "connection-changed" && event.data?.nodeId;
  if (!nodeId) return;
  const list = queryClient.getQueryData<{ sessions: SessionSummary[] }>(
    queryKeys.federationAllSessions
  );
  const details = queryClient.getQueriesData<SessionResponse>({
    queryKey: ["session"],
  });
  const known = [
    ...(list?.sessions ?? []),
    ...details.flatMap(([, data]) => data?.session ?? []),
  ];
  // A page opened by its own address knows few sessions: one that it does not know
  // (a lane of another session on the Pins page) may be of that machine.
  const elsewhere = new Set<unknown>(known.map(s => s.id));
  for (const s of known) if (s.nodeId === nodeId) elsewhere.delete(s.id);
  const missed = (id: unknown) => !elsewhere.has(id);

  void queryClient.invalidateQueries({
    queryKey: queryKeys.federationAllSessions,
  });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.allPins,
    refetchType: "none",
  });
  const ofThese =
    (...kinds: unknown[]) =>
    ({ queryKey: [kind, id] }: { queryKey: readonly unknown[] }) =>
      kinds.includes(kind) && missed(id);
  // A queue on the page is not read: the row he is editing could go, with his words
  // (#8229). As in 1.12.1 it counts on until the queue changes or he opens the chat.
  // An open chat is read by its bar, which adds; a whole load could cut it. Its state
  // comes with its own poll (5 s, `useSession`): at the link, a machine that has just
  // begun anew still calls its sessions offline.
  void queryClient.invalidateQueries({
    predicate: ofThese("messages", "session", "queue"),
    type: "inactive",
    refetchType: "none",
  });
  window.dispatchEvent(new CustomEvent(MISSED, { detail: missed }));
}

/**
 * Calls `read` whenever events of this session may have been missed: at the page's
 * own connection, and after `readAfterGap`. Returns the off.
 */
export function onMissedEvents(
  sessionId: string,
  read: () => void
): () => void {
  const own = () => read();
  const other = (e: Event) => {
    if ((e as CustomEvent<(id: string) => boolean>).detail(sessionId)) read();
  };
  window.addEventListener("hapi:sseConnected", own);
  window.addEventListener(MISSED, other);
  return () => {
    window.removeEventListener("hapi:sseConnected", own);
    window.removeEventListener(MISSED, other);
  };
}
