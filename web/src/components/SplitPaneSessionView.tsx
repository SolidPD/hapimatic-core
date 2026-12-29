// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback } from "react";
import type { ApiClient } from "@/api/client";
import { SessionChat } from "@/components/SessionChat";
import { LoadingState } from "@/components/LoadingState";
import { SessionUnavailableView } from "@/components/SessionUnavailableView";
import { useSession } from "@/hooks/queries/useSession";
import { useSessionNodeRecovery } from "@/hooks/useSessionNodeRecovery";
import { useMessages } from "@/hooks/queries/useMessages";
import { useParentMessages } from "@/hooks/queries/useParentMessages";
import {
  useFederationLocalNode,
  useFederationSessionsCache,
} from "@/hooks/queries/useFederatedSessions";
import { useSlashCommands } from "@/hooks/queries/useSlashCommands";
import { useSendMessage } from "@/hooks/mutations/useSendMessage";
import { useSessionActions } from "@/hooks/mutations/useSessionActions";
import { useNeedsReview } from "@/hooks/useNeedsReview";
import { useComposeFocusMarkRead } from "@/hooks/useComposeFocusMarkRead";
import { getSessionTitle, isForkSession } from "@/lib/sessionHelpers";
import { Button } from "@/components/ui/button";

/**
 * Renders a session chat view inside a split pane.
 *
 * Mirrors the data-fetching and rendering logic of SessionPage (router.tsx)
 * but without page-level concerns (useDocumentTitle, useEmojiFavicon, useParams).
 * Receives sessionId as a prop instead of reading from the URL.
 */
export function SplitPaneSessionView(props: {
  sessionId: string;
  api: ApiClient;
  onBack: () => void;
}): React.ReactElement {
  const { sessionId, api, onBack } = props;

  const {
    session,
    messageCount,
    isLoading: sessionLoading,
    errorMessage: sessionErrorMessage,
    reconnectEscalated,
    loadFailure: sessionLoadFailure,
    refetch: refetchSession,
    retry: retrySession,
  } = useSession(api, sessionId, true);
  const { localNode } = useFederationLocalNode(api);
  // #6208: keep the federation list cached (no re-render) for SessionHeader's
  // remote-descendant count and the keepalive check.
  useFederationSessionsCache(api);
  const {
    messages,
    warning: messagesWarning,
    loadFailed,
    isLoading: messagesLoading,
    isLoadingMore: messagesLoadingMore,
    hasMore: messagesHasMore,
    loadMore: loadMoreMessages,
    refetch: refetchMessages,
  } = useMessages(api, sessionId);
  const { parentMessages, isLoading: parentMessagesLoading } =
    useParentMessages(
      api,
      session && isForkSession(session) ? session.parentSessionId : null
    );
  const { sendMessage, retryMessage, isSending } = useSendMessage(
    api,
    sessionId
  );

  const { markAsSeen, checkNeedsReview } = useNeedsReview();
  const { setNeedsReviewOverride } = useSessionActions(api, sessionId ?? null);

  const needsReview = session
    ? checkNeedsReview(
        session.id,
        session.updatedAt,
        session.active,
        session.thinking,
        session.needsReviewOverride as "read" | "unread" | null | undefined
      )
    : false;

  // Compose field focus or press marks an orange session read (#279, #4536).
  const onComposeFocus = useComposeFocusMarkRead({
    session,
    checkNeedsReview,
    markAsSeen,
    setNeedsReviewOverride,
  });

  const agentType = session?.metadata?.flavor ?? "claude";
  const { getSuggestions: getSlashSuggestions } = useSlashCommands(
    api,
    sessionId,
    agentType
  );

  const onToggleReadStatus = useCallback(
    (action: "read" | "unread") => {
      if (session) {
        void setNeedsReviewOverride(action);
      }
    },
    [session, setNeedsReviewOverride]
  );

  const refreshSelectedSession = useCallback(() => {
    void refetchSession();
    void refetchMessages();
  }, [refetchMessages, refetchSession]);

  // #5375: refetch this session's queries when its federation node comes back.
  useSessionNodeRecovery(sessionId, session?.nodeStatus, refetchMessages);

  if (!session) {
    // #5375: once a failure is known, keep its view through the poll's
    // refetches instead of flashing the spinner.
    if (sessionLoading && sessionLoadFailure === null) {
      return (
        <div className="flex-1 flex items-center justify-center p-4">
          <LoadingState label="Loading session…" className="text-sm" />
        </div>
      );
    }
    // #5375: only a definite 404 says "Session not found"; a restarting node
    // shows "Reconnecting…" while the poll recovers it, bounded by #5409
    // (then the error and a Retry).
    return (
      <SessionUnavailableView
        loadFailure={sessionLoadFailure}
        errorMessage={sessionErrorMessage}
        escalated={reconnectEscalated}
        onRetry={() => void retrySession()}
        onBack={onBack}
      />
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Pane-level back button — returns to session list in this pane */}
      <div className="flex shrink-0 items-center px-2 py-1 bg-[var(--app-bg)] border-b border-[var(--app-border)]">
        <Button
          type="button"
          variant="ghost"
          onClick={onBack}
          className="h-auto p-1 rounded-full font-normal hover:bg-[var(--app-secondary-bg)]"
          title="Back to session list"
          aria-label="Back to session list"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m15 18-6-6 6-6" />
          </svg>
        </Button>
        <span className="ml-1 text-xs text-[var(--app-hint)] truncate">
          {session.emoji ? `${session.emoji} ` : ""}
          {getSessionTitle(session)}
        </span>
      </div>
      {/* #6209: SessionChat's root is `h-full`. As the flex item below the
          bar, its default `min-height: auto` is the smaller of its content
          height and 100% of this column, so once its content no longer fit
          below the bar it could not shrink to make room (a fresh, short
          session hides the bug). The pane then overflowed by up to the bar's
          height and hid the bottom of the dock, e.g. the collapsed Prompt /
          Notes / Context line. This box takes exactly the height left after
          the bar and may be smaller than its content. */}
      <div className="flex min-h-0 flex-1 flex-col">
        <SessionChat
          api={api}
          session={session}
          // #3638 (X5): in a split pane, full-screen hides ONLY pane-local
          // chrome (ViewPicker/SessionHeader/info strip); the shared app bar is
          // never hidden, so SessionChat must NOT set the lifted app-bar
          // context here.
          inSplitPane
          messages={messages}
          parentMessages={parentMessages}
          isLoadingParentMessages={parentMessagesLoading}
          messagesWarning={messagesWarning}
          loadFailed={loadFailed}
          hasMoreMessages={messagesHasMore}
          isLoadingMessages={messagesLoading}
          isLoadingMoreMessages={messagesLoadingMore}
          isSending={isSending}
          onBack={onBack}
          onRefresh={refreshSelectedSession}
          onLoadMore={loadMoreMessages}
          onSend={sendMessage}
          onRetryMessage={retryMessage}
          autocompleteSuggestions={getSlashSuggestions}
          onComposeFocus={onComposeFocus}
          needsReview={needsReview}
          onToggleReadStatus={onToggleReadStatus}
          serverMessageCount={messageCount}
          nodeId={session.nodeId ?? localNode?.nodeId}
          nodeLabel={session.nodeLabel ?? localNode?.nodeLabel}
          nodeUrl={session.nodeUrl}
          nodeStatus={session.nodeStatus}
        />
      </div>
    </div>
  );
}
