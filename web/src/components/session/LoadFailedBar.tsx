// SPDX-License-Identifier: AGPL-3.0-only
import { Button } from "@/components/ui/button";
import { useMessagesReconnecting } from "@/hooks/queries/useMessages";

/**
 * The bar of a chat whose first load failed, until the chat has loaded (#8140): above the
 * thread, where nothing that comes live moves it away, and no higher than its button.
 */
export function LoadFailedBar(props: {
  sessionId: string;
  words: string | null;
  loading: boolean;
  onRetry: () => Promise<unknown>;
}) {
  // While the chat's machine is reconnecting, the thread's notice stands alone (#5375).
  if (useMessagesReconnecting(props.sessionId)) return null;
  return (
    <div
      role="alert"
      className="mx-auto flex w-full max-w-content items-center gap-2 bg-amber-500/10 px-3 text-xs"
    >
      <span className="line-clamp-2 min-w-0 flex-1">{props.words}</span>
      <Button
        variant="outline"
        className="h-[var(--control-touch)] shrink-0"
        title="Load this chat again"
        disabled={props.loading}
        onClick={() => void props.onRetry()}
      >
        Retry
      </Button>
    </div>
  );
}
