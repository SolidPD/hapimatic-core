// SPDX-License-Identifier: AGPL-3.0-only
/**
 * SessionRightMetaRow — the shared Row-2 "Status Icon Cluster" of the Session
 * Basic Info Bar, rendered IDENTICALLY by the Session List card and the Session
 * Instance header (issue #1050 extraction; #3287 S2 redesign — the shared
 * foundation the epic #3285 set builds on).
 *
 * Fixed-slot order (R2, E9; #6660): [Loop-Cron Badge 76px] → [Message Count
 * 31px] → [Pins Waiting 25px], `gap-1` between — exactly the width of the Row-1
 * right cluster ([Account Chip] · [Node Badge], `ROW1_RIGHT_CLUSTER_PX`), so the
 * two rows form two aligned BLOCKS: Account Chip over Loop-Cron Chip (one left
 * edge) and Node Badge over [Count · Pins] (one right edge).
 *
 * Issue #6660 (Matt's request and his pick ROW-D, 2026-11-13): the notification
 * bell left this row. Its slot shows the session's pins waiting — the Pins
 * tab's pushpin and the count in the Pins red while pins wait, the grey pushpin
 * alone at zero, nothing (but the reserved width) while the count is unknown.
 * The per-session mute moved to the kebab menu under the session details
 * (`useSessionMuteEntry`, appended by `SessionActionCluster`).
 *
 * E9 (operator round 11, 2026-09-06): the reserved conditional-icon slot that
 * used to lead this row is GONE. The waiting-for-input `?` was dropped outright
 * (the Row-1 status dot already carries that state), and the queued-message icon
 * is replaced by the Message Count's bubble turning YELLOW while the session's
 * server-backed queue (`useQueuedMessages`, authoritative since #1325) is
 * non-empty. Queue MANAGEMENT lives in the composer's queue icon; this row only
 * signals.
 *
 * Per D3(a) the federation NodeBadge no longer lives here — it moved to the Row-1
 * right cluster (its sole render site per surface); see SessionItem/SessionHeader.
 *
 * The badge is its own data-fetching leaf (own-instance loop summary) and the
 * queued signal reads the per-session queue query, so the row is not a pure
 * prop-passthrough.
 */
import { useState } from "react";
import { Pin } from "lucide-react";
import { MessageSquareIcon } from "@/components/icons";
import { BackgroundAgentsModal } from "@/components/BackgroundAgentsModal";
import { SessionLoopCronBadge } from "@/components/session/SessionLoopCronBadge";
import { SessionAgentsBadge } from "@/components/session/SessionAgentsBadge";
import {
  agentCompactForm,
  messageCountDisplay,
  pinCountDisplay,
  shellBadgeForm,
} from "@/components/session/badgeFormat";
import { NODE_BADGE_RADIUS_CSS } from "@/components/session/rowAnchors";
import { useAppContext } from "@/lib/app-context";
import { useSessionLoopSummaries } from "@/hooks/queries/useSessionLoopSummaries";
import type { BackgroundAgentsSummary } from "@hapi/protocol";
import { useQueuedMessages } from "@/hooks/queries/useQueuedMessages";

type SessionRightMetaRowProps = {
  sessionId: string;
  messageCount: number | undefined;
  /**
   * Issue #4383: background-agent counts for the slot's agents badge. Passed by
   * SessionItem from the session SUMMARY and by SessionHeader from the SESSION
   * record (both expose the same counts). `null`/absent = no background agents.
   */
  backgroundAgents?: BackgroundAgentsSummary | null;
  /**
   * #6660: the session's open-pin count. SessionItem passes the list SUMMARY's
   * `openPinCount`, SessionHeader the detail query's (the Pins tab badge's own
   * reader). Absent = unknown (the owning node's Pins gate is closed, or the
   * node is older), never zero.
   */
  openPinCount?: number;
};

/** E9 queued signal: the bubble turns yellow (warning token, tinted fill). Kept
 *  as a constant so the icon's className stays on ONE line with its
 *  `design-tokens-allow` marker — the gate only honors a same-line suppression. */
const QUEUED_BUBBLE_CLASS =
  "text-[var(--app-badge-warning-text)] fill-[var(--app-badge-warning-bg)]";
/** The queued signal for a count with no bubble (1,000 and up): the number
 *  itself takes the warning color, so the signal never depends on the icon. */
const QUEUED_COUNT_CLASS = "text-[var(--app-badge-warning-text)]";
/** An abbreviated count has no bubble to line up under the Node Badge's edge, so
 *  it starts 3px into the slot's own left pad (the badge's 6px corner radius).
 *  Measured on the deployed build, 2026-11-16: `16.9K` and `99.9K` are 31.7px
 *  wide, 0.7px more than the 31px slot; with the 3px they fit with room to
 *  spare, and so does the widest form, `99.9M` (34.0px). */
const ABBREVIATED_COUNT_CLASS =
  "-ml-[3px]"; /* design-tokens-allow: 3px of the slot's 6px left pad (NODE_BADGE_RADIUS), used only by a bubble-less abbreviated count; no --space token is 3px */

/** #6660 Pins Waiting slot: one constant per fixed-px class string, so each
 *  `design-tokens-allow` marker sits on the same line as the px it excuses. */
const PIN_SLOT_CLASS =
  "flex w-[25px] shrink-0 items-center justify-start gap-px whitespace-nowrap tabular-nums leading-none text-[length:var(--text-caption)]"; /* design-tokens-allow: 25px fixed anchor slot (PIN_COUNT_SLOT_PX, #6660); no --space token is 25px */
const PIN_GLYPH_CLASS =
  "h-[11px] w-[11px] shrink-0"; /* design-tokens-allow: 11px pin glyph, the message bubble's size (variant D, #6660); no icon-size token at 11px */
const PIN_WAITING_CLASS = "font-semibold text-[var(--view-accent-pins)]";

export function SessionRightMetaRow({
  sessionId,
  messageCount,
  backgroundAgents,
  openPinCount,
}: SessionRightMetaRowProps) {
  const { api } = useAppContext();
  // E9: the queued signal. Server-backed queue (#1325); non-empty ⇒ yellow bubble.
  const { length: queuedCount } = useQueuedMessages(api, sessionId);
  const queued = queuedCount > 0;
  const messages = messageCountDisplay(messageCount);
  // The exact count is the slot's title everywhere it shows (Matt, 2026-11-16);
  // a queue is named first, because it is the thing to act on.
  const messagesTitle = queued
    ? `${queuedCount} queued message${queuedCount > 1 ? "s" : ""} · ${messages.exact}`
    : messages.exact;
  const pins = pinCountDisplay(openPinCount);

  // Issue #4383: the slot composes the loop badge and/or the agents badge. Read
  // the loop summary (cached — the badge reads the same query) only to decide
  // whether a loop box is present and, in S3, to weigh the compact C1/C3 fit.
  const { bySession } = useSessionLoopSummaries(api);
  const loopTotal = bySession.get(sessionId)?.loops.length ?? 0;
  const hasLoops = loopTotal > 0;
  const agents = backgroundAgents ?? null;
  const hasAgents = !!agents && agents.total > 0;
  // #4388 R3 (C1): background Bash shell counts ride the SAME summary. The slot
  // shows a shell cell (pill/dot) whenever shells exist — even with 0 agents, in
  // which case the agent box stays absent (DD4) and the shell cell stands alone.
  const hasShells = !!agents?.shells && agents.shells.total > 0;
  // #7774: held here and not in the badge, so the window stays open when the last
  // entry leaves the list and the badge goes.
  const [agentsOpen, setAgentsOpen] = useState(false);

  return (
    <div className="flex items-center gap-1">
      {/* Issue #4383: the fixed 76px anchor slot (moved here from
          SessionLoopCronBadge). It composes up to four states: S0 empty · S1 full
          loop badge (byte-identical) · S2 full agents badge · S3 the compact loop
          + compact agents boxes side by side. The slot's testid + data-empty are
          preserved so rowAnchors alignment is unchanged. */}
      <span
        className="flex w-[76px] shrink-0 items-center justify-center gap-0.5" /* design-tokens-allow: 76px fixed anchor slot (= the Account Chip cell, E9 `--chip-w`); no --space token exceeds 32px */
        data-testid={`loop-cron-slot-${sessionId}`}
        data-empty={!hasLoops && !hasAgents && !hasShells ? "true" : undefined}
      >
        {hasLoops && (
          <SessionLoopCronBadge
            sessionId={sessionId}
            compact={hasAgents || hasShells}
          />
        )}
        {(hasAgents || hasShells) && agents && (
          <SessionAgentsBadge
            sessionId={sessionId}
            counts={agents}
            // #4388 R3: a shell cell also forces the agents badge compact (not
            // w-full) so the ">_" cell has room beside it (DD7).
            compact={hasLoops || hasShells}
            // #4388 R3 (DD7): the triple case (loop + agents + shells) crowds the
            // 76px slot, so the agents badge takes its tighter C3 form (active
            // only) — the same anti-overflow lever agentCompactForm applies for
            // multi-digit counts, extended to the extra shell cell.
            form={
              hasLoops && hasShells
                ? "C3"
                : agentCompactForm(loopTotal, agents.running, agents.total)
            }
            // #4388 R3 (C1): the ">_" pill degrades to a dot only when the slot
            // already holds BOTH the loop badge AND the agents badge (DD7).
            shellForm={shellBadgeForm(hasLoops, hasAgents)}
            onOpen={() => setAgentsOpen(true)}
          />
        )}
      </span>
      {/* Mounted ONLY while open (the loop badge's rule). */}
      {agentsOpen && (
        <BackgroundAgentsModal
          sessionId={sessionId}
          open={agentsOpen}
          onOpenChange={setAgentsOpen}
        />
      )}
      {/* #3287 R4: Message Count — fixed 31px slot holding an SVG line-icon chat
          bubble (`MessageSquareIcon`, the exact E6 path — NEVER the 💬 emoji) and
          the tabular count with NO space between them (messageCountDisplay →
          `999`, then `1.1K` / `16.9K` with the bubble giving its room to the
          number; Matt, 2026-11-16). Operator ruling (2026-09-07, round 10): the content is
          LEFT-justified and the slot is padded left by the Node Badge's corner
          RADIUS (`NODE_BADGE_RADIUS_CSS`, box-content so the 31px stays the
          content width), so the bubble's left edge sits where the badge's
          straight top/bottom edge begins one row above — not on its rounded
          corner. The Node Badge cell above grows by the same radius
          (`plusNodeBadgeRadius(NODE_BADGE_CELL_PX)`), so the E9 right block
          still shares both edges — and the slot still reserves the worst-case
          `999` width so the cluster never reflows.
          The icon + count ALWAYS render (a zero/undefined count shows `0`, gray)
          — operator ruling 2026-09-05: no dead cell where the count will appear
          once the user starts messaging. E9: while ≥1 message is queued the
          bubble turns yellow (warning token, tinted fill) — the queued signal
          that replaced the dedicated queued icon; with no bubble (1,000 and up)
          the number turns yellow instead. The title is the exact count, a
          native `title` on a non-interactive span like the pin slot beside it
          (the D1 exception below). */}
      <span
        className="box-content flex w-[31px] shrink-0 items-center justify-start gap-px whitespace-nowrap tabular-nums text-[length:var(--text-caption)] text-[var(--app-hint)]" /* design-tokens-allow: 31px fixed anchor slot for worst-case `999` + icon (#3287 R4); no --space token is 31px */
        style={{ paddingLeft: NODE_BADGE_RADIUS_CSS }}
        data-testid={`message-count-${sessionId}`}
        data-queued={queued ? "true" : undefined}
        data-abbreviated={messages.glyph ? undefined : "true"}
        title={messagesTitle}
        aria-label={messagesTitle}
        role="img"
      >
        {messages.glyph && (
          <MessageSquareIcon
            className={`h-[11px] w-[11px] shrink-0 ${queued ? QUEUED_BUBBLE_CLASS : ""}`} /* design-tokens-allow: 11px E6 message-bubble glyph (mockup-pinned); no icon-size token at 11px */
          />
        )}
        <span
          className={`leading-none ${messages.glyph ? "" : ABBREVIATED_COUNT_CLASS} ${queued && !messages.glyph ? QUEUED_COUNT_CLASS : ""}`}
        >
          {messages.text}
        </span>
      </span>
      {/* #6660: Pins Waiting — where the bell was (Matt's ROW-D). A plain
          pushpin and number in the Pins red while pins wait; the grey pushpin
          alone at zero; an empty slot of the same width while the count is
          unknown, so the cluster never reflows. At 100 (the most a session can
          hold) the number shows without the glyph (D2, ruled by the Pins PM).
          design-system exception (D1, ruled by the Pins PM, 2026-11-13): a
          native `title` and an accessible name on a non-interactive span, like
          the message count beside it, instead of the `ui/tooltip.tsx` surface —
          `HoverTooltipButton` measured 6.8–9.5 ms per 60-row re-render against
          0.5–0.7 ms for a plain element, and taps on its portaled bubble reach
          the row through React. Not a tap target, no pointer cursor of its own:
          a tap here opens the session like the rest of the row (P1 dropped). */}
      <span
        className={`${PIN_SLOT_CLASS} ${
          pins.state === "waiting"
            ? PIN_WAITING_CLASS
            : "text-[var(--app-hint)]"
        }`}
        data-testid={`pin-count-${sessionId}`}
        data-state={pins.state}
        data-empty={pins.state === "unknown" ? "true" : undefined}
        title={pins.title ?? undefined}
        aria-label={pins.title ?? undefined}
        role={pins.title ? "img" : undefined}
      >
        {pins.glyph && <Pin aria-hidden="true" className={PIN_GLYPH_CLASS} />}
        {pins.text}
      </span>
    </div>
  );
}
