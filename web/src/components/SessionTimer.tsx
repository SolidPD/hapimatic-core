// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useCallback, useRef, useEffect } from "react";
import type { ReactNode } from "react";
import { formatDuration, parseTimeInput } from "@/utils/duration";
import {
  anyLiveSegment,
  elapsedWithLiveSegment,
  sumDisplayElapsedMs,
  type ElapsedSessionLike,
} from "@/utils/sessionElapsed";
import { useAppContext } from "@/lib/app-context";
import { useTimelogControls } from "@/hooks/mutations/useTimelogControls";
import { useToast } from "@/components/Toast";
import { ApiError, type ApiClient } from "@/api/client";
import { LOCAL_NODE_ID } from "@hapi/protocol";
import { useFederationLocalNode } from "@/hooks/queries/useFederatedSessions";
import type { TimelogAdjustmentRequest } from "@/types/api";
import { Button } from "@/components/ui/button";
import { BareButton } from "@/components/ui/BareButton";
import { Switch } from "@/components/ui/Switch";
import { CoinIcon, LockIcon } from "@/components/icons";
import type {
  BillableMark,
  BillableTimerBlock,
} from "@/hooks/useBillableSwitch";

/**
 * The data attribute on the timer menu's root. It is part of the list's
 * `INTERACTIVE_SELECTOR` (`SortableListEntry.tsx`), so a tap on the menu's own
 * padding neither opens the session nor arms a drag of its row (#6646).
 */
export const SESSION_TIMER_MENU_ATTR = "data-session-timer-menu";

interface TimelogControlMenuProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string;
  api: ApiClient | null;
  anchorRef: React.RefObject<HTMLElement | null>;
  /** #6646: the billable block above the clock controls; absent renders none. */
  billable?: BillableTimerBlock;
  nodeId?: string;
  nodeLabel?: string;
}

/** The hub's refusal; it cannot tell another machine's session from one still starting. */
const REFUSED =
  "This session does not run on this machine, or it has not started yet. Correct its time on the page of the machine where it runs.";

const elsewhereSentence = (machine = "") =>
  machine
    ? `This session runs on ${machine}. Open ${machine}'s own page to correct its time.`
    : "This session runs on another machine. Open that machine's own page to correct its time.";

/**
 * #4437: Adjust, Set and Reset act only on the machine where the session runs.
 * Mounted while the menu is open, so a closed menu does not watch the nodes.
 */
function ElsewhereGate(props: {
  api: ApiClient | null;
  nodeId: string;
  children: (elsewhere: boolean) => ReactNode;
}) {
  const { localNode } = useFederationLocalNode(props.api);
  const { nodeId } = props;
  return props.children(
    localNode !== null &&
      nodeId !== LOCAL_NODE_ID &&
      nodeId !== localNode.nodeId
  );
}

/** One line of the timer menu: Adjust, Set, Reset, Undo and the billable Keep and Reverse. */
const MENU_ITEM_CLASS =
  "w-full h-auto justify-start rounded-none px-3 py-1.5 text-left text-xs font-normal text-[var(--app-fg)] hover:bg-[var(--app-hover)] disabled:opacity-50 disabled:cursor-not-allowed";

/**
 * #6646 (ROW-C): the billable block at the top of the timer menu. The switch
 * only reports intent upward and closes the menu; the session's row (or the
 * open session's header) owns the confirmation, because the menu renders
 * nothing once it closes. While the session waits ("To confirm"), Keep acts at
 * once and Reverse asks for the switch-off confirmation (ruling REV-1).
 */
function BillableMenuBlock({
  block,
  onClose,
}: {
  block: BillableTimerBlock;
  onClose: () => void;
}) {
  const {
    billable,
    billableConfirm,
    sessionName,
    switchState,
    switchNote,
    onRequestBillable,
    onConfirm,
  } = block;
  const canSwitch =
    switchState === "can-switch" ||
    (switchState === "off-only" && billable === true);
  const waiting = billable === true && billableConfirm === "pending";
  const lineClass =
    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-xs text-[var(--app-fg)]";
  return (
    <div
      className="mb-1 border-b border-[var(--app-divider)] pb-1"
      data-testid="billable-menu-block"
    >
      {canSwitch ? (
        <Button
          type="button"
          variant="ghost"
          role="switch"
          aria-checked={billable === true}
          onClick={e => {
            e.stopPropagation();
            onRequestBillable(billable !== true);
            onClose();
          }}
          className={`${lineClass} h-auto rounded-none font-normal hover:bg-[var(--app-hover)]`}
        >
          <span>Billable</span>
          <Switch checked={billable === true} />
        </Button>
      ) : (
        <div className={lineClass}>
          <span>Billable</span>
          <LockIcon className="h-3 w-3 text-[var(--app-hint)]" />
        </div>
      )}
      {switchNote ? (
        <div className="px-3 pb-1 text-[length:var(--text-caption-xs)] text-[var(--app-hint)]">
          {switchNote}
        </div>
      ) : null}
      {waiting ? (
        <>
          <div className="px-3 py-1 text-xs text-[var(--status-cat-attention)]">
            To confirm
          </div>
          {/* P2 (2026-11-18): the menu's own ghost lines, in the colours the
              row's Keep and Reverse use. */}
          {switchState === "can-switch" ? (
            <Button
              type="button"
              variant="ghost"
              aria-label={`Keep ${sessionName} billable`}
              onClick={e => {
                e.stopPropagation();
                onConfirm("keep");
                onClose();
              }}
              className={`${MENU_ITEM_CLASS} text-[var(--app-accent)] hover:text-[var(--app-accent)]`}
            >
              Keep
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            aria-label={`Reverse ${sessionName}: make it non-billable`}
            onClick={e => {
              e.stopPropagation();
              onConfirm("reverse");
              onClose();
            }}
            className={`${MENU_ITEM_CLASS} text-[var(--status-cat-attention)] hover:text-[var(--status-cat-attention)]`}
          >
            Reverse
          </Button>
        </>
      ) : null}
      {/* #6203 slot: the three amounts (tracked today, logged not synced,
          synced) go here, above the clock controls. */}
    </div>
  );
}

/**
 * Issue #1670 (Sub H1, PR-2): the six clock controls (Adjust / Set / Reset /
 * Disable / Enable / Undo) wired to the append-only timelog_adjustments ledger.
 * Adjust, Set and Reset change this session's time of the day (#4437), and are off
 * for a session of another machine. Disable and Enable act on the whole local day of
 * the user's namespace, Undo on its newest row.
 * Issue #1892 (Sub H2): this is now the sole per-session timer menu — the legacy
 * TimerMenu (Clear/Restore/Edit of the free-running client timer) was deleted.
 */
function TimelogControlMenu({
  isOpen,
  onClose,
  sessionId,
  api,
  anchorRef,
  billable,
  nodeId,
  nodeLabel,
}: TimelogControlMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<"menu" | "adjust" | "set">("menu");
  const [inputValue, setInputValue] = useState("");
  const [inputError, setInputError] = useState(false);
  const { submit, isPending } = useTimelogControls(api);
  const { showToast } = useToast();

  useEffect(() => {
    if (!isOpen) {
      setMode("menu");
      setInputValue("");
      setInputError(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (mode !== "menu" && inputRef.current) {
      inputRef.current.focus();
    }
  }, [mode]);

  useEffect(() => {
    if (!isOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        anchorRef.current &&
        !anchorRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    };
    const timeoutId = setTimeout(() => {
      document.addEventListener("click", handleClick);
    }, 0);
    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener("click", handleClick);
    };
  }, [isOpen, onClose, anchorRef]);

  const run = useCallback(
    async (req: TimelogAdjustmentRequest) => {
      try {
        await submit(req);
      } catch (err) {
        const refused =
          err instanceof ApiError && err.code === "session_elsewhere";
        showToast(refused ? REFUSED : "Failed to apply clock adjustment", {
          type: "error",
        });
        console.error("[SessionTimer] timelog adjustment failed", err);
      } finally {
        onClose();
      }
    },
    [submit, onClose, showToast]
  );

  const currentDayBounds = useCallback(() => {
    const now = new Date();
    const start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    ).getTime();
    return { fromMs: start, toMs: start + 86_400_000 - 1 };
  }, []);

  const handleInputSubmit = useCallback(() => {
    const parsedMs = parseTimeInput(inputValue.replace(/^\+/, ""));
    if (parsedMs === null) {
      setInputError(true);
      setTimeout(() => setInputError(false), 1000);
      return;
    }
    if (mode === "adjust") {
      void run({ type: "adjust", hapiSessionId: sessionId, deltaMs: parsedMs });
    } else {
      void run({ type: "set", hapiSessionId: sessionId, toMs: parsedMs });
    }
  }, [inputValue, mode, run, sessionId]);

  const handleUndo = useCallback(async () => {
    if (!api) {
      onClose();
      return;
    }
    try {
      const { adjustments } = await api.getTimelogAdjustments();
      const target = [...adjustments].reverse().find(a => a.type !== "undo");
      if (target) {
        void run({
          type: "undo",
          hapiSessionId: sessionId,
          targetAdjustmentId: target.id,
        });
      } else {
        onClose();
      }
    } catch (err) {
      showToast("Failed to undo clock adjustment", { type: "error" });
      console.error("[SessionTimer] timelog undo read failed", err);
      onClose();
    }
  }, [api, run, sessionId, onClose, showToast]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleInputSubmit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        setMode("menu");
        setInputValue("");
        setInputError(false);
      }
    },
    [handleInputSubmit]
  );

  if (!isOpen) return null;

  const itemClass = MENU_ITEM_CLASS;
  const sessionControls = (elsewhere: boolean) => (
    <>
      {elsewhere ? (
        <div className="w-52 break-words px-3 py-1 text-[length:var(--text-caption-xs)] text-[var(--app-hint)]">
          {elsewhereSentence(nodeLabel)}
        </div>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        disabled={isPending || elsewhere}
        onClick={e => {
          e.stopPropagation();
          setMode("adjust");
        }}
        className={itemClass}
      >
        Adjust
      </Button>
      <Button
        type="button"
        variant="ghost"
        disabled={isPending || elsewhere}
        onClick={e => {
          e.stopPropagation();
          setMode("set");
        }}
        className={itemClass}
      >
        Set
      </Button>
      <Button
        type="button"
        variant="ghost"
        disabled={isPending || elsewhere}
        onClick={() => void run({ type: "reset", hapiSessionId: sessionId })}
        className={itemClass}
      >
        Reset
      </Button>
    </>
  );

  return (
    <div
      ref={menuRef}
      {...{ [SESSION_TIMER_MENU_ATTR]: "" }}
      // #6646: a key pressed inside the menu (Space on the switch) acts on the
      // menu only; the row under it would otherwise open the session.
      onKeyDown={e => e.stopPropagation()}
      // `whitespace-normal`: the list row's time block is `whitespace-nowrap`,
      // which the menu would inherit and lay its inline-flex items out on one
      // line, off the menu's right edge (seen at 393 px, #6646 Task 16).
      className={`absolute top-full left-0 mt-1 z-50 whitespace-normal bg-[var(--app-bg)] border border-[var(--app-divider)] rounded-md shadow-lg py-1 ${billable ? "w-56" : "min-w-[140px]"}`} /* design-tokens-allow: 140px menu min-width; no exact spacing token (--space tops at 32px) - L2 exception (#3404) */
    >
      {mode !== "menu" ? (
        <div
          className="px-2 py-1"
          onClick={e => e.stopPropagation()}
          onKeyDown={e => e.stopPropagation()}
        >
          <input
            autoCapitalize="none"
            ref={inputRef}
            type="text"
            value={inputValue}
            onChange={e => {
              setInputValue(e.target.value);
              setInputError(false);
            }}
            onKeyDown={e => {
              e.stopPropagation();
              handleKeyDown(e);
            }}
            placeholder={mode === "adjust" ? "+/- H:MM:SS" : "H:MM:SS"}
            className={
              "w-full px-2 py-1 text-xs rounded bg-[var(--app-bg)] border " +
              (inputError
                ? "border-red-500 text-red-500"
                : "border-[var(--app-border)] text-[var(--app-fg)]") +
              " focus:outline-none focus:border-[var(--app-accent)]"
            }
          />
          <div className="text-[length:var(--text-caption-xs)] text-[var(--app-hint)] mt-1">
            Enter, Esc to cancel
          </div>
        </div>
      ) : (
        <>
          {billable ? (
            <BillableMenuBlock block={billable} onClose={onClose} />
          ) : null}
          {nodeId ? (
            <ElsewhereGate api={api} nodeId={nodeId}>
              {sessionControls}
            </ElsewhereGate>
          ) : (
            sessionControls(false)
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={isPending}
            onClick={() => {
              const b = currentDayBounds();
              void run({
                type: "disable",
                hapiSessionId: sessionId,
                fromMs: b.fromMs,
                toMs: b.toMs,
              });
            }}
            className={itemClass}
          >
            Disable (today)
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={isPending}
            onClick={() => {
              const b = currentDayBounds();
              void run({
                type: "enable",
                hapiSessionId: sessionId,
                fromMs: b.fromMs,
                toMs: b.toMs,
              });
            }}
            className={itemClass}
          >
            Enable (today)
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={isPending}
            onClick={() => void handleUndo()}
            className={itemClass}
          >
            Undo
          </Button>
        </>
      )}
    </div>
  );
}

export function ClockIcon(props: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={
        props.className ??
        "h-[11px] w-[11px]" /* design-tokens-allow: 11px clock glyph; no exact icon token (icon-2xs=8/icon-xs=12) - L2 exception (#3404) */
      }
    >
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

/**
 * Wall-clock that ticks ~1/s while `active` and freezes otherwise. The
 * interval lives in the leaf timer component that calls this hook, so a
 * per-second tick re-renders only that timer — never the surrounding session
 * list (#2505 R7). `resyncKey` forces an immediate resync when a new thinking
 * segment begins.
 */
export function useLiveNow(active: boolean, resyncKey?: unknown): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    // Resync immediately on activation, then tick ~1/s.
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active, resyncKey]);
  return nowMs;
}

/**
 * #6646 (ROW-C): the time block's glyph. The clock, or the coin for a billable
 * session (the accent; the attention orange while it waits to be confirmed),
 * or the lock where its switch cannot be read. On a phone the coin's meaning
 * is read in the timer menu; the `title` serves a pointer.
 */
export function TimeBlockGlyph(props: {
  mark: BillableMark;
  className: string;
}) {
  const { mark, className } = props;
  if (mark === "coin" || mark === "coin-pending") {
    const waiting = mark === "coin-pending";
    return (
      <span
        title={waiting ? "Billable, to confirm" : "Billable"}
        className="flex items-center justify-center"
        data-billable-mark={mark}
      >
        <CoinIcon
          className={`${className} ${
            waiting
              ? "text-[var(--status-cat-attention)]"
              : "text-[var(--app-accent)]"
          }`}
        />
      </span>
    );
  }
  if (mark === "lock") {
    return (
      <span
        title="The billable switch cannot be read here"
        className="flex items-center justify-center"
        data-billable-mark="lock"
      >
        <LockIcon className={`${className} text-[var(--app-hint)]`} />
      </span>
    );
  }
  return <ClockIcon className={`${className} text-[var(--app-hint)]`} />;
}

/**
 * The billable block's props, all optional: none given (the server's state
 * `off`, a placeholder) draws today's menu.
 */
type SessionTimerBillableProps = Partial<BillableTimerBlock>;

function toBillableBlock(
  p: SessionTimerBillableProps
): BillableTimerBlock | undefined {
  if (
    !p.switchState ||
    !p.onRequestBillable ||
    !p.onConfirm ||
    p.sessionName === undefined
  ) {
    return undefined;
  }
  return {
    billable: p.billable,
    billableConfirm: p.billableConfirm ?? null,
    sessionName: p.sessionName,
    switchState: p.switchState,
    switchNote: p.switchNote ?? null,
    onRequestBillable: p.onRequestBillable,
    onConfirm: p.onConfirm,
  };
}

interface SessionTimerProps extends SessionTimerBillableProps {
  sessionId: string;
  /** The machine the session runs on (#4437); absent reads as this one. */
  nodeId?: string;
  nodeLabel?: string;
  thinking: boolean;
  /** Server-tracked accumulated thinking time in ms */
  serverAccumulatedMs?: number;
  /** Server-tracked timestamp when current thinking segment started */
  serverThinkingStartedAt?: number | null;
  /** Compact mode for session list items */
  compact?: boolean;
  /**
   * TGT-1 (Matt, 2026-11-17): compact only, the time block's glyph, drawn
   * inside the same button as the time, so a tap on it opens the menu too.
   */
  glyph?: ReactNode;
  /** Compact only: classes on the root (the menu's anchor). */
  className?: string;
}

/**
 * Session timer display component.
 *
 * Issue #1892 (Sub H2): the sole per-session display is H1's breathing in-flight
 * stepper — the last-known finalized total (`serverAccumulatedMs`, stepped once
 * per finalized turn by the server) with a gentle breathing animation while
 * thinking and NO live client tick. The legacy free-running `useSessionTimer`
 * machinery, its Play/Pause button, and the legacy Clear/Restore menu were deleted
 * with the client timer surface; the turns-derived read path is now the sole time
 * source. Clicking opens the six-control ledger menu (`TimelogControlMenu`).
 */
export function SessionTimer({
  sessionId,
  nodeId,
  nodeLabel,
  thinking,
  serverAccumulatedMs,
  serverThinkingStartedAt,
  compact = false,
  glyph,
  className = "",
  ...billableProps
}: SessionTimerProps) {
  const { api } = useAppContext();
  const billable = toBillableBlock(billableProps);

  const [menuOpen, setMenuOpen] = useState(false);
  const timerRef = useRef<HTMLDivElement>(null);

  // Issue #2505: while Claude is thinking, tick the DISPLAY up live from the last
  // server-finalized total. This is display-only theater — the value is never
  // written back to serverAccumulatedMs, the #1892 turn ledger, or CSV exports
  // (R3). Gated on a live segment timestamp so a session with no in-flight
  // segment (and the no-timestamp test path) shows the frozen server total
  // unchanged.
  const isTicking = thinking && serverThinkingStartedAt != null;
  const nowMs = useLiveNow(isTicking, serverThinkingStartedAt);

  const handleClick = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuOpen(prev => !prev);
  }, []);

  // Displayed total. While thinking with a live segment timestamp, add the
  // elapsed segment (the ≥0 clock-skew clamp lives in elapsedWithLiveSegment —
  // R5). Otherwise show the authoritative server total; when a turn finalizes
  // (thinking → false) the display snaps back to it (R4 — a small backward
  // correction is expected, not a bug).
  const displayTotal = formatDuration(
    elapsedWithLiveSegment(
      serverAccumulatedMs,
      isTicking,
      serverThinkingStartedAt,
      nowMs
    )
  );

  // Compact mode (session list, session header): the caller's glyph and the
  // time are ONE button (TGT-1), so a tap on either, or between, opens the menu.
  if (compact) {
    return (
      <div
        className={`relative inline-flex ${className}`}
        ref={timerRef as React.RefObject<HTMLDivElement>}
      >
        <BareButton
          type="button"
          onClick={handleClick}
          className="cursor-pointer font-normal hover:text-[var(--app-fg)]"
          title="Processing time (click for options)"
        >
          {glyph}
          <span
            className={`text-[length:var(--text-caption)] tabular-nums ${
              thinking ? "animate-pulse" : ""
            }`}
          >
            {displayTotal}
          </span>
        </BareButton>
        <TimelogControlMenu
          isOpen={menuOpen}
          onClose={() => setMenuOpen(false)}
          sessionId={sessionId}
          api={api}
          anchorRef={timerRef}
          billable={billable}
          nodeId={nodeId}
          nodeLabel={nodeLabel}
        />
      </div>
    );
  }

  // Full mode for StatusBar.
  return (
    <div className="relative" ref={timerRef as React.RefObject<HTMLDivElement>}>
      <div className="flex items-center gap-1.5 text-xs tabular-nums text-[var(--app-hint)]">
        {/* Clickable clock + time area (opens the ledger menu) */}
        <div
          onClick={handleClick}
          className="flex items-center gap-1 cursor-pointer hover:text-[var(--app-fg)]"
          title="Processing time (click for options)"
        >
          <ClockIcon className={`h-3 w-3 ${thinking ? "animate-pulse" : ""}`} />
          <span>{displayTotal}</span>
        </div>
      </div>
      <TimelogControlMenu
        isOpen={menuOpen}
        onClose={() => setMenuOpen(false)}
        sessionId={sessionId}
        api={api}
        anchorRef={timerRef}
        billable={billable}
        nodeId={nodeId}
        nodeLabel={nodeLabel}
      />
    </div>
  );
}

/**
 * Read-only aggregate timer for the sessions-toolbar total. Sums each
 * session's display total (finalized serverAccumulatedMs + live in-flight
 * segment) and ticks ~1/s while any session has a live segment, so the
 * aggregate rolls up the same live theater the per-row SessionTimer shows.
 * Display-only — when a turn finalizes the server total arrives via props and
 * the sum snaps to the authoritative value.
 */
interface CumulativeTimerProps {
  sessions: readonly ElapsedSessionLike[];
}

/**
 * Read-only aggregate timer for a project group header. Same live roll-up
 * semantics as CumulativeTimer, scoped to the group's sessions.
 */
interface ProjectTimerProps {
  sessions: readonly ElapsedSessionLike[];
}

export function ProjectTimer({ sessions }: ProjectTimerProps) {
  const nowMs = useLiveNow(anyLiveSegment(sessions));
  return (
    <span
      className="text-[length:var(--text-caption)] text-white/70 tabular-nums"
      title="Total processing time for this project"
    >
      {formatDuration(sumDisplayElapsedMs(sessions, nowMs))}
    </span>
  );
}

export function CumulativeTimer({ sessions }: CumulativeTimerProps) {
  // Issue #1892 (Sub H2): read-only — the legacy Clear/Restore-all menu operated
  // on the deleted free-running client timers and was removed with them.
  const nowMs = useLiveNow(anyLiveSegment(sessions));
  return (
    <span
      className="text-[length:var(--text-caption)] text-[var(--app-hint)] tabular-nums"
      title="Total processing time across all sessions"
    >
      {formatDuration(sumDisplayElapsedMs(sessions, nowMs))}
    </span>
  );
}
