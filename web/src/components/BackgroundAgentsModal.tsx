// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useAppContext } from "@/lib/app-context";
import { useSession } from "@/hooks/queries/useSession";
import { useSessionTokenStats } from "@/hooks/queries/useSessionTokenStats";
import { RobotIcon } from "@/components/icons";
import { BareButton } from "@/components/ui/BareButton";
import { Button } from "@/components/ui/button";
import { CollapsibleSection } from "@/components/ui/CollapsibleSection";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { HoverTooltip } from "@/components/ui/tooltip";
import { AgentPeek } from "@/components/AgentPeek";
import type { Session } from "@/types/api";
import { formatTokens } from "@/lib/formatTokens";
import { rawTokenTotal } from "@/lib/weightedQuota";

type BackgroundAgentsModalProps = {
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialAgentId?: string;
};

/**
 * BackgroundAgentsModal — the centered, READ-ONLY modal listing a session's
 * background agents (issue #4383, DD10). Opened by `SessionAgentsBadge` (list +
 * header). Mirrors `LoopCronModal`'s centered-dialog chrome.
 *
 * Reads the full per-agent list from the session detail (`useSession`) — the list
 * rides the Session record (the summary carries counts only). One card per agent:
 * a `RobotIcon` colored by status (green running / gray done / red error), the
 * agentType, status + elapsed (live-ticking while running), the description, and a
 * chevron that opens the in-place read-only peek (#4386).
 *
 * #4385: each card shows the agent's tokens — the STORED row from token-stats'
 * `backgroundAgentUsage` once the agent has finished (authoritative, the same row
 * folded into the session total), else the tracker's live figure (refreshed by
 * its 30 s reconcile), else "—". The summary adds the tokens the finished agents
 * added to the session.
 *
 * #4386: holds a `view` (`"list" | {agentId}`). The peek swaps `AgentPeek` into
 * the SAME DialogContent at `heightVariant="threeQuarter"` (no second dialog,
 * DD11/DD12). `initialAgentId` opens straight into the peek (so #4385's usage
 * rows can deep-link an agent).
 *
 * #4385 (DD18 Option C, T27) and #7774: an agent leaves the live list a short time
 * after its end, but its stored row persists. It then stands in ONE folded row at
 * the foot, "Finished agents", as a finished card that stays peekable, so its
 * transcript and tokens remain one tap away. A foreground agent has no stored row
 * and leaves no card.
 *
 * #7774: "Clear finished" in the header's own line asks the session's program to
 * drop what has ended; what runs stays. The figures count the live list only.
 */
export function BackgroundAgentsModal(props: BackgroundAgentsModalProps) {
  // #7774: a window of its own for each session. The places that open it stay when
  // Back leads from one session to another, and it keeps a view, a last agent and an
  // error line that belong to one session only.
  return <SessionAgentsWindow key={props.sessionId} {...props} />;
}

function SessionAgentsWindow({
  sessionId,
  open,
  onOpenChange,
  initialAgentId,
}: BackgroundAgentsModalProps) {
  const { api } = useAppContext();
  const { session } = useSession(api, sessionId, true);
  const snapshot = session?.backgroundAgents ?? null;
  const liveAgents = snapshot?.agents ?? [];
  // #4385: stored per-agent usage — the authoritative figure for a finished agent.
  const { data: tokenStats, refetch: refetchTokenStats } = useSessionTokenStats(
    open ? api : null,
    sessionId
  );
  const storedUsage = tokenStats?.backgroundAgentUsage;
  const storedTokensById = new Map<string, number>();
  for (const a of storedUsage?.agents ?? []) {
    storedTokensById.set(a.agentId, rawTokenTotal(a));
  }
  const addedToSession = storedUsage ? rawTokenTotal(storedUsage) : 0;
  // #4385 (T27): stored agents the live snapshot no longer carries become finished
  // cards, so the list and the peek outlive the badge.
  const liveIds = new Set(liveAgents.map(a => a.id));
  const mayRun = listUnknown(session);
  const storedOnly = (storedUsage?.agents ?? [])
    .filter(a => !liveIds.has(a.agentId))
    .map(row => storedRowToAgent(row, mayRun));
  const leftAgents = storedOnly.filter(a => a.status !== "running");
  // #7774: when the live list changes, the stored rows are read again, so an agent
  // that has just left stands in the folded row at once.
  const liveKey = liveAgents.map(a => a.id).join(" ");
  const readKey = useRef(liveKey);
  useEffect(() => {
    if (readKey.current === liveKey) return;
    readKey.current = liveKey;
    if (open) void refetchTokenStats();
  }, [liveKey, open, refetchTokenStats]);
  // #4388 (R2, B1 pick): order the live agents parent-before-child with a
  // render depth so a nested agent renders indented (with a connector rail)
  // under its parent. The summary/badge counts already include every depth (the
  // tracker counts the whole map); foreground children never reach the snapshot
  // (#4599).
  const agentRows = useMemo(
    () => buildAgentRows(snapshot?.agents ?? []),
    [snapshot]
  );

  // #4386: which view the modal shows. Reset each time the modal opens (or the
  // deep-link target changes) so a stale peek never lingers across reopens.
  const [view, setView] = useState<"list" | { agentId: string }>(
    initialAgentId ? { agentId: initialAgentId } : "list"
  );
  const [foldOpen, setFoldOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setView(initialAgentId ? { agentId: initialAgentId } : "list");
    setFoldOpen(false);
    setClearError(null);
  }, [open, initialAgentId]);

  const clearFinished = async (): Promise<void> => {
    if (!api || clearing) return;
    // An answer that comes when nothing is left to clear has nothing to say, and
    // it must not wait for the next end.
    const say = (line: string) => {
      if (stillEnded.current) setClearError(line);
    };
    setClearing(true);
    setClearError(null);
    try {
      const result = await api.clearFinishedBackground(sessionId);
      if (!result.ok) {
        say(result.code === "unsupported" ? CLEAR_UNSUPPORTED : CLEAR_FAILED);
      }
    } catch {
      say(CLEAR_FAILED);
    } finally {
      setClearing(false);
    }
  };

  // Live clock for the elapsed display — ticks only while a card is running.
  const hasRunning = liveAgents.some(a => a.status === "running");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  const running = snapshot?.running ?? 0;
  const done = snapshot?.done ?? 0;
  const error = snapshot?.error ?? 0;
  // #4388 R3: background Bash shell counts (shown in the summary so the badge's
  // degraded "dot" form still has its count visible — the C1→C3 fallback).
  const shells = snapshot?.shells;
  const endedShells = shells ? shells.total - shells.running : 0;
  const hasEnded = done + error + endedShells > 0;

  // The line about a press that failed goes when nothing is left to clear.
  const stillEnded = useRef(hasEnded);
  useEffect(() => {
    stillEnded.current = hasEnded;
    if (!hasEnded) setClearError(null);
  }, [hasEnded]);

  const listed =
    view === "list"
      ? undefined
      : (liveAgents.find(a => a.id === view.agentId) ??
        storedOnly.find(a => a.id === view.agentId));
  // #7774: the agent as it was last listed, because some leave the live list
  // without a stored row (a foreground agent) or before it is read. The transcript
  // then stays open, with the last state, and never closes under a reader. A state
  // "running" ends with the list that gave it.
  const lastListed = useRef<AgentCardProps["agent"] | undefined>(undefined);
  useEffect(() => {
    if (listed) lastListed.current = listed;
  });
  const last =
    view !== "list" && lastListed.current?.id === view.agentId
      ? lastListed.current
      : undefined;
  const peekAgent =
    listed ??
    (last?.status === "running" && !mayRun
      ? { ...last, status: "done" as const }
      : last);

  // Peek view: swap AgentPeek into the SAME dialog at threeQuarter height.
  if (peekAgent) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          data-testid={`background-agents-modal-${sessionId}`}
          description="Background agent transcript (read-only)"
          className="flex flex-col overflow-hidden p-0"
          heightVariant="threeQuarter"
        >
          <DialogTitle className="sr-only">
            {peekAgent.agentType} transcript
          </DialogTitle>
          <AgentPeek
            api={api}
            sessionId={sessionId}
            agent={peekAgent}
            now={now}
            onBack={() => setView("list")}
          />
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={`background-agents-modal-${sessionId}`}
        description="Background agents launched by this session"
        className="flex flex-col overflow-hidden p-0"
        style={{ maxHeight: "85vh" }}
        // #7774: the window takes the first focus. On the button it would open the
        // button's hint, unasked.
        onOpenAutoFocus={event => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        hideCloseButton
      >
        {/* Header — `pr-12` clears the primitive's absolute close button. */}
        <div className="flex items-center gap-2 border-b border-[var(--app-border)] px-4 py-3 pr-12">
          <DialogTitle className="min-w-0 flex-1 truncate text-[length:var(--text-body)] font-semibold leading-tight tracking-normal text-[var(--app-fg)]">
            Background Agents{" "}
            {/* #7774: beside the button it would be cut on a phone, so it goes whole. */}
            <span
              className={`text-[length:var(--text-caption)] font-medium text-[var(--app-hint)] ${hasEnded ? "hidden sm:inline" : ""}`}
            >
              · this session
            </span>
          </DialogTitle>
          {/* #7774: `-my-2` keeps the header as tall as without the button. */}
          {hasEnded ? (
            <HoverTooltip content={CLEAR_HINT} side="top" align="end">
              <Button
                type="button"
                variant="ghost"
                size="dense"
                className="-my-2 h-8 shrink-0"
                disabled={clearing}
                onClick={() => void clearFinished()}
                data-testid={`background-agents-clear-${sessionId}`}
              >
                Clear finished
              </Button>
            </HoverTooltip>
          ) : null}
        </div>

        {/* Summary line. */}
        <div
          className="border-b border-[var(--app-border)] px-4 py-2 text-[length:var(--text-caption)] tabular-nums text-[var(--app-hint)]"
          data-testid={`background-agents-summary-${sessionId}`}
        >
          <span className="text-[var(--app-badge-success-text)]">
            {running} active
          </span>{" "}
          · <span>{done} done</span> ·{" "}
          <span
            className={error > 0 ? "text-[var(--app-badge-error-text)]" : ""}
          >
            {error} error
          </span>
          {addedToSession > 0 ? (
            <span
              data-testid={`background-agents-added-${sessionId}`}
              title="Finished background agents' full usage, already included in the session total"
            >
              {" "}
              · +{formatTokens(addedToSession)} tokens added to the session
            </span>
          ) : null}
          {shells && shells.total > 0 ? (
            <>
              {" · "}
              <span
                data-testid={`background-shells-summary-${sessionId}`}
                className={
                  shells.error > 0 ? "text-[var(--app-badge-error-text)]" : ""
                }
              >
                Shells: {shells.running} running · {endedShells} ended
              </span>
            </>
          ) : null}
          {clearError && hasEnded ? (
            <p
              role="status"
              className="mt-1 text-[var(--app-badge-error-text)]"
            >
              {clearError}
            </p>
          ) : null}
        </div>

        {/* Body: one card per agent in the live list, then the folded row of those
            that have left it (#7774), or the empty state. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          {liveAgents.length === 0 && leftAgents.length === 0 ? (
            <p
              data-testid={`background-agents-empty-${sessionId}`}
              className="px-1 py-6 text-center text-[length:var(--text-body-dense)] text-[var(--app-hint)]"
            >
              No background agents.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {agentRows.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {agentRows.map(({ agent, depth }) => (
                    <AgentCard
                      key={agent.id}
                      agent={agent}
                      depth={depth}
                      now={now}
                      storedTokens={storedTokensById.get(agent.id)}
                      onPeek={() => setView({ agentId: agent.id })}
                    />
                  ))}
                </ul>
              ) : null}
              {leftAgents.length > 0 ? (
                <CollapsibleSection
                  title={`Finished agents · ${leftAgents.length}`}
                  open={foldOpen}
                  onOpenChange={setFoldOpen}
                  data-testid={`background-agents-left-${sessionId}`}
                >
                  <ul className="flex flex-col gap-2">
                    {leftAgents.map(agent => (
                      <AgentCard
                        key={agent.id}
                        agent={agent}
                        now={now}
                        storedTokens={storedTokensById.get(agent.id)}
                        onPeek={() => setView({ agentId: agent.id })}
                      />
                    ))}
                  </ul>
                </CollapsibleSection>
              ) : null}
            </div>
          )}
        </div>
        {/* #7774: on the title's line, 6 px higher than the dialog's own place. */}
        <DialogClose className="top-1.5" />
      </DialogContent>
    </Dialog>
  );
}

const CLEAR_HINT =
  "Takes what has finished or failed out of this list. What still runs stays.";
const CLEAR_UNSUPPORTED =
  "This session's program or node is older than this button. Nothing was changed.";
const CLEAR_FAILED = "Could not clear. Try again.";

type AgentCardProps = {
  agent: {
    id: string;
    agentType: string;
    description: string;
    status: "running" | "done" | "error";
    startedAt: number;
    endedAt?: number;
    tokens?: { in: number; out: number; cacheRead: number; cacheWrite: number };
  };
  /** #4388 (R2): render depth (0 = top-level). > 0 indents under the parent. */
  depth?: number;
  now: number;
  /** #4385: the agent's stored (authoritative) token total, once recorded. */
  storedTokens?: number;
  onPeek: () => void;
};

/**
 * #4385: the card's token figure. A finished agent shows its stored row (the
 * full file, recorded at completion). A running agent shows its live estimate:
 * its stored row, if any, is the partial written when its spawning turn ended
 * and is replaced in full when the agent finishes.
 */
function cardTokens(
  agent: AgentCardProps["agent"],
  storedTokens: number | undefined
): { text: string; title: string } {
  const live = agent.tokens
    ? {
        text: `${formatTokens(agent.tokens.in + agent.tokens.out + agent.tokens.cacheRead + agent.tokens.cacheWrite)} tokens so far`,
        title:
          "Live estimate from the agent's transcript, refreshed every 30 s",
      }
    : null;
  if (agent.status === "running") {
    if (live) return live;
    if (storedTokens !== undefined) {
      return {
        text: `${formatTokens(storedTokens)} tokens so far`,
        title:
          "Counted when its turn ended — replaced by the full figure when the agent finishes",
      };
    }
    return { text: "— tokens", title: "No usage recorded yet" };
  }
  if (storedTokens !== undefined) {
    return {
      text: `${formatTokens(storedTokens)} tokens`,
      title: "Recorded when the agent finished — included in the session total",
    };
  }
  return live ?? { text: "— tokens", title: "No usage recorded yet" };
}

// #4385 storedTokens + #4388 R2 depth: the card renders both the per-agent token
// figure (C) and the nested-tree indent/rail (F).
function AgentCard({
  agent,
  depth = 0,
  now,
  storedTokens,
  onPeek,
}: AgentCardProps) {
  const color =
    agent.status === "running"
      ? "text-[var(--app-badge-success-text)]"
      : agent.status === "error"
        ? "text-[var(--app-badge-error-text)]"
        : "text-[var(--app-hint)]";
  // No end time: nobody saw the end, so nobody knows how long it ran (#7774).
  const end = agent.status === "running" ? now : agent.endedAt;
  const elapsed =
    end === undefined
      ? ""
      : ` · ${formatElapsed(Math.max(0, end - agent.startedAt))}`;
  const tok = cardTokens(agent, storedTokens);

  return (
    <li
      data-testid={`background-agent-card-${agent.id}`}
      data-status={agent.status}
      data-depth={depth}
      // #4388 B1: a nested agent indents under its parent with a left connector
      // rail; depth scales the indent so depth-3+ keeps nesting legibly.
      className={
        depth > 0
          ? "relative border-l border-[var(--app-border)] pl-3"
          : undefined
      }
      style={depth > 0 ? { marginLeft: depth * 14 } : undefined}
    >
      {/* #4386: the whole card opens the in-place read-only peek. BareButton
          (ghostStatic/bare) adds no chrome, so the card keeps its own box;
          justify-start + whitespace-normal counteract BareButton's centered,
          no-wrap base (same lesson as the transcript list row). */}
      <BareButton
        type="button"
        onClick={onPeek}
        data-testid={`background-agent-peek-${agent.id}`}
        className="flex w-full items-start justify-start gap-2 whitespace-normal rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--app-hover)]"
      >
        <RobotIcon className={`mt-px h-4 w-4 shrink-0 ${color}`} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-semibold text-[length:var(--text-caption)] text-[var(--app-fg)]">
              {agent.agentType}
            </span>
            <span
              className={`shrink-0 tabular-nums text-[length:var(--text-caption-xs)] ${color}`}
            >
              {agent.status}
              {elapsed}
            </span>
          </div>
          {agent.description ? (
            <p className="mt-0.5 line-clamp-2 text-[length:var(--text-caption-xs)] text-[var(--app-hint)]">
              {agent.description}
            </p>
          ) : null}
          <p
            data-testid={`background-agent-tokens-${agent.id}`}
            className="mt-0.5 tabular-nums text-[length:var(--text-caption-xs)] text-[var(--app-hint)]"
            title={tok.title}
          >
            {tok.text}
          </p>
        </div>
        <ChevronRight className="mt-px h-4 w-4 shrink-0 text-[var(--app-hint)]" />
      </BareButton>
    </li>
  );
}

/**
 * #7774: true while nobody can say what runs: the session is not read yet, or it
 * still shows as connected, its machine does not answer, and the hub gives the last
 * counts without the agents. Else the live list says it, and no list means that
 * nothing runs: a session gets its list with the message that connects it (after a
 * re-attach with the next one, about 2 seconds later).
 */
function listUnknown(session: Session | null): boolean {
  if (!session) return true;
  const list = session.backgroundAgents;
  return session.active && !!list && !list.agents;
}

/**
 * #4385: a stored `backgroundAgentUsage` row as a finished card / peek target.
 * The stored status is "done" or "error" (recorded at completion), or "running":
 * on the partial row written when a turn ended, and for good on the row of an agent
 * whose session ended, or whose machine went down, while it worked. Only the live
 * list says that an agent runs (#7774), so such a row reads as running only while
 * that list is unknown, and never once it has an end time.
 */
function storedRowToAgent(
  row: {
    agentId: string;
    agentType: string | null;
    description: string | null;
    status: string;
    startedAtMs: number | null;
    endedAtMs: number | null;
  },
  mayRun: boolean
): AgentCardProps["agent"] {
  const runs = row.status === "running" && row.endedAtMs === null && mayRun;
  return {
    id: row.agentId,
    agentType: row.agentType ?? "agent",
    description: row.description ?? "",
    status: row.status === "error" ? "error" : runs ? "running" : "done",
    startedAt: row.startedAtMs ?? row.endedAtMs ?? 0,
    ...(row.endedAtMs !== null ? { endedAt: row.endedAtMs } : {}),
  };
}

/** Compact elapsed: `45s`, `2m 03s`, `1h 04m`. */
function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

type AgentRow<T> = { agent: T; depth: number };

/**
 * #4388 (R2, B1): order the agents parent-before-child with a render depth
 * (0 = top-level). A child whose `parentAgentId` is absent from the list (its
 * parent dropped by the 50-cap, or not a tracked agent) renders top-level.
 * Cycle-safe via a visited set; any agent left unreached still renders flat so
 * nothing is ever dropped from the list.
 *
 * Generic over the element type (reads only `id` + optional `parentAgentId`).
 */
function buildAgentRows<T extends { id: string; parentAgentId?: string }>(
  agents: readonly T[]
): AgentRow<T>[] {
  const ids = new Set(agents.map(a => a.id));
  const childrenOf = new Map<string, T[]>();
  const topLevel: T[] = [];
  for (const a of agents) {
    const p = a.parentAgentId;
    if (p && p !== a.id && ids.has(p)) {
      const arr = childrenOf.get(p) ?? [];
      arr.push(a);
      childrenOf.set(p, arr);
    } else {
      topLevel.push(a);
    }
  }
  const rows: AgentRow<T>[] = [];
  const seen = new Set<string>();
  const walk = (a: T, depth: number): void => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    rows.push({ agent: a, depth });
    for (const c of childrenOf.get(a.id) ?? []) walk(c, depth + 1);
  };
  for (const a of topLevel) walk(a, 0);
  for (const a of agents)
    if (!seen.has(a.id)) rows.push({ agent: a, depth: 0 });
  return rows;
}
