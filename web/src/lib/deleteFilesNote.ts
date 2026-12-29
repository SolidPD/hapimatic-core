// SPDX-License-Identifier: AGPL-3.0-only
import type { QueryClient } from "@tanstack/react-query";
import {
  LOCAL_NODE_ID,
  UPLOADS_OUTLIVE_DELETE_CAPABILITY,
} from "@hapi/protocol";
import {
  dedupeById,
  findDescendantIds,
} from "@/hooks/mutations/useSessionActions";
import type { FederationRemoteNode } from "@/hooks/queries/useFederatedSessions";
import { isClaudeFlavor } from "@/hooks/queries/useSessionAccountEmail";
import { queryKeys } from "@/lib/query-keys";
import type {
  FederationAllSessionsResponse,
  FederationNodesResponse,
  SessionSummary,
  SessionsResponse,
} from "@/types/api";

/** What the sentence reads of a session that is about to be deleted. */
export type DeletedSession = {
  metadata?: {
    path?: string;
    flavor?: string | null;
    /** Its conversation; a session that never got a message has none. */
    claudeSessionId?: string | null;
  } | null;
  workingFolderMissing?: { path: string } | null;
  nodeId?: string | null;
  nodeLabel?: string | null;
};

type Machine = Pick<
  FederationRemoteNode,
  "nodeId" | "nodeLabel" | "capabilities"
>;

const PROJECT_FILES_NOTE =
  "Uploaded files stay in the project folder, under UserFileUploads.";

/** Both kinds of folder; a schedule's question always says this one. */
export const MIXED_FILES_NOTE =
  "Uploaded files stay in the project folder. Where a session has its own copy of the project, they are kept for at least 10 days.";

/**
 * #6656: what a delete question says about uploaded files, true on every road a
 * deletion takes. Of the other files in an own copy it says nothing, because on a
 * nearly full disk they can still go before the ten days (until #4891's second
 * pull request). It asks no machine. A machine that does not show the tag, or
 * that `machines` does not hold, is promised nothing. The path alone decides
 * what an own copy is: `metadata.worktree` also stands on a working copy a
 * person linked by hand, and no deletion moves that one.
 */
export function deleteFilesNote(
  sessions: readonly DeletedSession[],
  machines: readonly Machine[],
  localNodeId: string | null | undefined
): string {
  const isLocal = ({ nodeId }: DeletedSession) =>
    !nodeId || nodeId === LOCAL_NODE_ID || nodeId === localNodeId;
  const older = new Map<string, string>();
  let project = false;
  let ownCopy = false;
  for (const session of sessions) {
    if (!isLocal(session)) {
      const nodeId = session.nodeId as string;
      const machine = machines.find(m => m.nodeId === nodeId);
      if (!machine?.capabilities?.includes(UPLOADS_OUTLIVE_DELETE_CAPABILITY)) {
        older.set(nodeId, session.nodeLabel || machine?.nodeLabel || nodeId);
        continue;
      }
    }
    if (session.workingFolderMissing) continue;
    if (session.metadata?.path?.includes("/.worktrees/")) ownCopy = true;
    else project = true;
  }

  const several = sessions.length > 1;
  const notes: string[] = [];
  if (project) notes.push(ownCopy ? MIXED_FILES_NOTE : PROJECT_FILES_NOTE);
  else if (ownCopy) {
    notes.push(
      `All uploaded files in ${several ? "their own copies" : "its own copy"} of the project are kept for at least 10 days. Then they can be deleted.`
    );
    const resumable = (s: DeletedSession) =>
      isLocal(s) &&
      isClaudeFlavor(s.metadata?.flavor) &&
      !!s.metadata?.claudeSessionId;
    if (sessions.every(resumable)) {
      notes.push(
        `To get them back, resume ${several ? "their conversations" : "its conversation"} under Settings, Transcripts.`
      );
    }
  }
  for (const label of older.values()) {
    notes.push(`${label} may delete uploaded files at once.`);
  }
  return notes.join(" ");
}

/** A question with the sentence after it, when there is one. */
export function withFilesNote(question: string, note?: string): string {
  return note ? `${question} ${note}` : question;
}

/** The sentence for `sessions`, from the session list the page already holds. */
export function readDeleteFilesNote(
  queryClient: QueryClient,
  sessions: readonly DeletedSession[]
): string {
  const list = queryClient.getQueryData<FederationAllSessionsResponse>(
    queryKeys.federationAllSessions
  );
  const own = queryClient.getQueryData<FederationNodesResponse>(
    queryKeys.federationNodes
  );
  return deleteFilesNote(sessions, list?.nodes ?? [], own?.localNode?.nodeId);
}

/**
 * `session` and everything "Delete all" removes with it (#2480): a protected
 * session below it stays (#7405).
 */
export function withDescendants<T extends DeletedSession & { id: string }>(
  queryClient: QueryClient,
  session: T
): Array<T | SessionSummary> {
  const all = dedupeById([
    ...(queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
      ?.sessions ?? []),
    ...(queryClient.getQueryData<FederationAllSessionsResponse>(
      queryKeys.federationAllSessions
    )?.sessions ?? []),
  ]);
  const below = new Set(findDescendantIds(session.id, all));
  return [session, ...all.filter(s => below.has(s.id) && !s.protectedSeat)];
}
