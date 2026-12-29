// SPDX-License-Identifier: AGPL-3.0-only
/**
 * SessionActionCluster — the shared horizontal Session Action Cluster (issue
 * #3288, S3, R2/R5/R7). Rendered BY `SessionExpandedDetails` for BOTH the
 * Session Card (list) and the Instance header, so the two surfaces are
 * byte-identical except the ONE R3 divergence (kebab-hover Notes Preview, which
 * lives in `SessionKebabMenu`). This REPLACES the per-container `actions`
 * ReactNode injection that made R7 parity impossible.
 *
 * **Row 1** = Chain (connect/disconnect) · Trash · Kebab, plus the interim
 * prop-gated Desktop (#2693) + Files buttons appended AFTER the kebab — those
 * retire when #3286's View Picker unwires `onDesktop`/`onViewFiles` via
 * SessionChat props, with no further work here. Beneath this cluster
 * `SessionExpandedDetails` composes the Session ID row (`SessionIdDisplay`) and
 * then the one-line `[terminal] Harness | Launcher` row (`SessionModelInfo`)
 * (#4479).
 *
 * This is a plain flex row, NOT the old `.icon-col-N` absolutely-positioned grid
 * — so DOM order == painted order and the #2377 WCAG-focus-order guard is
 * structurally moot for this row.
 *
 * Dialog ownership (deliberate split): this cluster owns ONLY the NEW R5
 * disconnect-and-delete confirm (built once, so both surfaces share it). Every
 * EXISTING dialog (disconnect / reconnect / delete / worktree-delete / branch)
 * stays in the container and is reached via a callback prop — their tested
 * semantics are preserved verbatim through the reflow. The kebab's Copy Session
 * Info entry (#4480) is a callback too; the container owns the copy hook.
 *
 * Issue #6660: the per-session notifications mute moved here from the bell in
 * the session row. The cluster builds that entry itself
 * (`useSessionMuteEntry`) and appends it LAST, after Peers, so both surfaces
 * get it from one place. The cluster is mounted on every list row (the details
 * panel collapses by CSS), so the entry's device push check runs only while
 * this cluster's menu is open.
 */
import { useState } from "react";
import { useSessionMuteEntry } from "@/hooks/useSessionMuteEntry";
import { withFilesNote } from "@/lib/deleteFilesNote";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Spinner } from "@/components/Spinner";
import {
  BranchIcon,
  ChainIcon,
  CopyIcon,
  DesktopIcon,
  FilesIcon,
  LayersIcon,
  TrashIcon,
  TreeIcon,
} from "@/components/icons";
import { SessionKebabMenu, type SessionKebabEntry } from "./SessionKebabMenu";

export type SessionActionClusterProps = {
  surface: "list" | "instance";
  /** #6660: the session the kebab's notifications entry mutes. */
  sessionId: string;
  /** session.active (instance) / online (list). Drives chain direction + R5. */
  isActive: boolean;

  // Chain (connect/disconnect) — the container owns the confirm dialogs.
  onDisconnect: () => void;
  onReconnect: () => void;
  showReconnectSpinner: boolean;
  showArchiveSpinner: boolean;

  // Trash — always clickable (R5). Inactive → the container's existing delete
  // flow; active → this cluster's NEW disconnect-and-delete confirm.
  onDelete: () => void;
  onDisconnectAndDelete: () => Promise<void>;

  // Kebab entries (D2(a)) — thin pointers into the container's handlers. The
  // notifications entry (#6660) is built by the cluster itself.
  onBranch: () => void;
  isBranching: boolean;
  isBranchDisabled: boolean;
  /** #4480: writes the `HAPImatic Session Info v1` block to the clipboard. */
  onCopySessionInfo: () => void;
  /** #4480: kebab open/close — the container prefetches on open. */
  onKebabOpenChange?: (open: boolean) => void;

  // Interim prop-gated view buttons (instance surface only, retire with #3286).
  onDesktop?: () => void;
  onViewFiles?: () => void;
  /** #3818: opens the fan-out dialog. Both surfaces (#4469 operator review);
   *  `useFanOutMenu` leaves it unset for a session served by another node. */
  onFanOut?: () => void;
  /** #4469: opens the Experiment view of this session's peers. Both surfaces;
   *  `useFanOutMenu` sets it only when the session has spawn children. */
  onPeers?: () => void;
  /** #7405: entries the container adds after all of the above (the instance
   *  header's "Protect this session"). */
  extraKebabEntries?: SessionKebabEntry[];

  // Dialog copy + pending state for the R5 confirm.
  sessionName: string;
  isPending: boolean;
  /** #6656: what becomes of this session's files; asked for by the press alone. */
  readFilesNote?: () => string;

  // List-surface kebab hover Notes Preview (R3).
  notesValue?: string;
  sessionTitle?: string;
};

export function SessionActionCluster({
  surface,
  sessionId,
  isActive,
  onDisconnect,
  onReconnect,
  showReconnectSpinner,
  showArchiveSpinner,
  onDelete,
  onDisconnectAndDelete,
  onBranch,
  isBranching,
  isBranchDisabled,
  onCopySessionInfo,
  onKebabOpenChange,
  onDesktop,
  onViewFiles,
  onFanOut,
  onPeers,
  extraKebabEntries = [],
  sessionName,
  isPending,
  readFilesNote,
  notesValue,
  sessionTitle,
}: SessionActionClusterProps) {
  const [disconnectAndDeleteOpen, setDisconnectAndDeleteOpen] = useState(false);
  const [filesNote, setFilesNote] = useState<string>();
  const isList = surface === "list";
  // #6660: the menu's open state drives the mute entry's device push check; the
  // container's own handler (#4480 prefetch) still hears every change.
  const [kebabOpen, setKebabOpen] = useState(false);
  const handleKebabOpenChange = (open: boolean) => {
    setKebabOpen(open);
    onKebabOpenChange?.(open);
  };
  const muteEntry = useSessionMuteEntry(sessionId, kebabOpen);

  // List card row-navigation fires from up-handlers, so a tap on any control
  // must stop here or it would ALSO open the session. Instance surface has no
  // clickable wrapper → no isolation needed.
  const guard = (fn: () => void) => (e: React.MouseEvent) => {
    if (isList) {
      e.stopPropagation();
      e.preventDefault();
    }
    fn();
  };
  const rowIsolation = isList
    ? {
        onClick: (e: React.MouseEvent) => e.stopPropagation(),
        onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
        onMouseUp: (e: React.MouseEvent) => e.stopPropagation(),
        onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
        onTouchEnd: (e: React.TouchEvent) => e.stopPropagation(),
      }
    : {};

  const chainSpinning = showReconnectSpinner || showArchiveSpinner;

  // Order ruled by Matt, 2026-11-16: Copy Session Info, the notifications
  // toggle, Branch, then Fan out and Peers. It replaces the earlier "mute
  // always last" order (#6660 P3).
  const kebabEntries: SessionKebabEntry[] = [
    {
      // #4480: replaces the "Session Configuration" entry — that modal still
      // opens from the Account Badge and the composer config cluster.
      key: "copy-session-info",
      label: "Copy Session Info",
      icon: <CopyIcon className="h-4 w-4" />,
      onSelect: onCopySessionInfo,
    },
    // #6660: mute / unmute this session's notifications.
    muteEntry,
    {
      key: "branch",
      label: "Branch",
      icon: <BranchIcon className="h-4 w-4" />,
      onSelect: onBranch,
      disabled: isBranchDisabled,
    },
    // #3818: fan out N peers from this session (it becomes their parent).
    // Gated on the prop only, so the card and the header offer the same
    // entries (#3288 parity; #4469 operator review 2026-10-27).
    ...(onFanOut
      ? [
          {
            key: "fan-out",
            label: "Fan out",
            icon: <LayersIcon className="h-4 w-4" />,
            onSelect: onFanOut,
          },
        ]
      : []),
    // #4469: review and rank this session's peers, after "Fan out".
    ...(onPeers
      ? [
          {
            key: "peers",
            label: "Peers",
            icon: <TreeIcon className="h-4 w-4" />,
            onSelect: onPeers,
          },
        ]
      : []),
    ...extraKebabEntries,
  ];

  return (
    <div className="flex items-center gap-0.5" {...rowIsolation}>
      {/* Chain — connect/disconnect */}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        data-testid="session-cluster-chain"
        disabled={chainSpinning}
        onClick={guard(isActive ? onDisconnect : onReconnect)}
        className={`disabled:opacity-100 ${
          isActive
            ? "text-[var(--app-badge-error-text)] hover:text-[var(--app-badge-error-text)]"
            : "text-[var(--app-badge-success-text)] hover:text-[var(--app-badge-success-text)]"
        }`}
        title={
          showArchiveSpinner
            ? "Disconnecting..."
            : isActive
              ? "Disconnect session"
              : showReconnectSpinner
                ? "Reconnecting..."
                : "Reconnect session"
        }
        aria-label={isActive ? "Disconnect session" : "Reconnect session"}
      >
        {chainSpinning ? (
          <Spinner
            size="md"
            label={showArchiveSpinner ? "Disconnecting" : "Reconnecting"}
            className={
              showArchiveSpinner
                ? "text-[var(--app-badge-error-text)]"
                : "text-[var(--app-badge-success-text)]"
            }
          />
        ) : (
          <ChainIcon className="h-5 w-5" connected={!isActive} />
        )}
      </Button>

      {/* Trash — always clickable (R5). Active → disconnect-and-delete confirm. */}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        data-testid="session-cluster-trash"
        onClick={guard(() => {
          if (!isActive) return onDelete();
          setFilesNote(readFilesNote?.());
          setDisconnectAndDeleteOpen(true);
        })}
        className="text-[var(--app-badge-error-text)] hover:text-[var(--app-badge-error-text)]"
        title={isActive ? "Disconnect and delete session" : "Delete session"}
        aria-label={
          isActive ? "Disconnect and delete session" : "Delete session"
        }
      >
        <TrashIcon className="h-5 w-5" />
      </Button>

      {/* Kebab — Copy Session Info, the notifications mute (#6660), Branch,
          Fan out?, Peers?; list-hover Notes Preview. */}
      <SessionKebabMenu
        surface={surface}
        entries={kebabEntries}
        onOpenChange={handleKebabOpenChange}
        notesValue={notesValue}
        sessionTitle={sessionTitle}
        isolatePointerEvents={isList}
      />

      {/* Interim view buttons (instance only) — retire with #3286's View Picker. */}
      {onDesktop && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="session-cluster-desktop"
          onClick={guard(onDesktop)}
          title="Open desktop"
          aria-label="Open desktop"
        >
          <DesktopIcon className="h-5 w-5" />
        </Button>
      )}
      {onViewFiles && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="session-cluster-files"
          onClick={guard(onViewFiles)}
          title="View files"
          aria-label="View files"
        >
          <FilesIcon className="h-5 w-5" />
        </Button>
      )}

      {/* R5 (NEW) — the connected-session disconnect-and-delete confirm, built
          once here so both surfaces share it. Preserves the container's separate
          Disconnect and inactive-path Delete confirms untouched. */}
      <ConfirmDialog
        isOpen={disconnectAndDeleteOpen}
        onClose={() => setDisconnectAndDeleteOpen(false)}
        title="Disconnect and Delete Session"
        description={withFilesNote(
          `"${sessionName}" is still connected. Disconnect it and delete? This action cannot be undone.`,
          filesNote
        )}
        confirmLabel="Disconnect & Delete"
        confirmingLabel="Deleting..."
        onConfirm={onDisconnectAndDelete}
        isPending={isPending}
        destructive
        nonBlocking
      />
    </div>
  );
}
