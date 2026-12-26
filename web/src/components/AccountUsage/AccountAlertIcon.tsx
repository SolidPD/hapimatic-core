// SPDX-License-Identifier: AGPL-3.0-only
/**
 * AccountAlertIcon — the row-1 re-login alert of an account card (issue #4466,
 * R4). A red circled "!" shown while any node holds an unrefreshable record for
 * the account; hover (desktop) or tap (touch) reveals one line per node. It is
 * the only re-login signal a collapsed card carries, and on touch it is where
 * the node names live (the red-ringed node pill's text rides `title`, which a
 * touch screen never shows).
 *
 * The since-time comes from `formatSince` (`addModalDone.ts`, the "+ Add"
 * modal's own wording), so the card and the modal describe a stale record the
 * same way. A picker entry carries no `since` and renders no timestamp.
 *
 * Issue #6161 (R13): the icon also lists the nodes whose sign-in is ENDING
 * ("Sign-in on <node> ends in N days"), from the card's node items. It reads the
 * minute clock itself, so it never lags the token, and it is amber when every
 * line is an ending line, red when any node needs a re-login. Its accessible
 * name uses the ending wording for ending nodes, never "Re-login required".
 *
 * Issue #6161 NP-1 (extension 3): an account can be on 25 nodes, so the tooltip
 * is bounded too: at most {@link ALERT_TOOLTIP_MAX_LINES} lines, worst first
 * (re-login, then due, then the fewest days left, then an unknown end), then
 * "and N more". The accessible name still names every node.
 *
 * Issue #6162 (R6): a re-login line names when the login died
 * ("stopped refreshing 04:35Z, 18 h ago") when the node reported a trusted
 * death time (#6801's `unrefreshableAt`), else the since-time as before. The
 * page and the account switcher build their re-login entries with ONE builder,
 * {@link reloginAlertsByUuid}, so the two cannot disagree.
 *
 * Issue #6162 PR 2 (R6, M-14): a copy past the refreshing grace period that
 * nothing holds, or that a fault has held for an hour (#7206, the fault named
 * after the action), is `stalled`, and it raises this alert as its own kind
 * ("Not refreshing on <node> since 04:40Z (18 h); sign in again if it stays"),
 * amber, never announced as a re-login. The icon finds stalled copies among
 * the card's node items on its own minute clock, with the member rule
 * (`signInMemberState`), so the alert and the node row always agree. A held
 * (`deferred`) copy and the neutral `overdue` copy raise nothing, and no
 * notification is sent for a stall (D3).
 *
 * Issue #7029: a sign-in whose end date nobody knows (`undated`) is listed too,
 * in amber, after the ending ones ("Sign-in on <node> has no known end date; a
 * new sign-in sets it"), found by the same member rule. A collapsed card shows
 * row 1 only, and a phone never shows a pill's `title`.
 */
import { CircleAlert } from "lucide-react";
import {
  computeSignInEnding,
  type AccountHealthSinceSource,
  type AccountUsageStatus,
  type NodeAccountHealth,
  type SignInAgeInput,
} from "@hapi/protocol";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import {
  faultPhrase,
  formatExpiredClock,
  formatOverdueAge,
  signInMemberState,
  stalledSentence,
  undatedSentence,
  type OverdueFacts,
  type RefreshHoldInput,
  type SignInMemberState,
  type UndatedFacts,
} from "@/lib/memberHealth";
import { daysLeftPhrase } from "@/lib/signInAge";
import { useMinuteNow } from "@/lib/pins/useMinuteNow";
import { formatSince } from "./addModalDone";

export type AlertNodeEntry = {
  /** The node's label; absent when the surface has no node in scope. */
  nodeLabel?: string;
  /** Issue #6162: the node whose record holds the flag, when known. */
  nodeId?: string;
  /** Epoch ms of the last refresh (or of the capture), from #4461's read. */
  since?: number;
  sinceSource?: AccountHealthSinceSource;
  /**
   * Issue #6162 (R6): epoch ms the node first flagged the record dead: #6801's
   * `unrefreshableAt`, which a node sends only when the time is trusted.
   */
  diedAt?: number;
  /**
   * Issue #6161: `ending` for a sign-in inside its warning window. Issue #6162
   * PR 2: `stalled` for a copy past the grace period that nothing holds, or
   * (#7206) that a fault has held for an hour. Issue #7029: `undated` for a
   * sign-in whose end date nobody knows.
   */
  kind?: "relogin" | "ending" | "stalled" | "undated";
  /** Issue #7029: whether its age is unknown too (`kind: "undated"`). */
  undated?: UndatedFacts;
  /** Issue #6162 PR 2: when the stalled copy expired, and for how long. */
  overdue?: OverdueFacts;
  /** Issue #7206 (R2): the fault that stalled the copy (`faultPhrase`). */
  fault?: string;
  /** Issue #6161: whole days left (`kind: "ending"`). */
  daysLeft?: number;
  /** Issue #6161: the deadline has passed (`kind: "ending"`). */
  due?: boolean;
  /** Issue #6161: the deadline is an estimate ("about"). */
  estimated?: boolean;
};

/**
 * Issue #6161 (R13): a card node the icon may list as ending, or (#7029) as
 * undated. Issue #6162 PR 2: its cached usage status and hold facts let the icon
 * list it as stalled.
 */
export type EndingCandidate = {
  nodeLabel: string;
  needsRelogin: boolean;
  signIn?: SignInAgeInput;
  usageStatus?: AccountUsageStatus | null;
  refreshHold?: RefreshHoldInput;
};

/** A re-login entry: no kind (the default) or `relogin`. */
function isRelogin(entry: AlertNodeEntry): boolean {
  return entry.kind === undefined || entry.kind === "relogin";
}

/** "Sign-in on <node> ends in N days" / "… reached its end date". */
function endingLine(entry: AlertNodeEntry): string {
  const where = `Sign-in on ${entry.nodeLabel ?? "this node"}`;
  if (entry.due) return `${where} reached its end date`;
  return `${where} ends in ${daysLeftPhrase(entry.daysLeft ?? 0, entry.estimated === true)}`;
}

/** "Not refreshing on <node> since 04:40Z (18 h); sign in again if it stays". */
function stalledLine(entry: AlertNodeEntry): string {
  if (entry.overdue)
    return stalledSentence(entry.overdue, entry.nodeLabel, entry.fault);
  const where = entry.nodeLabel
    ? `Not refreshing on ${entry.nodeLabel}`
    : "Not refreshing";
  return `${where}; sign in again if it stays${entry.fault ? ` (${entry.fault})` : ""}`;
}

/** "Sign-in on <node> has no known end date; a new sign-in sets it" (#7029). */
function undatedLine(entry: AlertNodeEntry): string {
  return undatedSentence(entry.undated, entry.nodeLabel ?? "this node");
}

/**
 * One tooltip line per node: "Re-login required on <node> (stopped refreshing
 * 04:35Z, 18 h ago)" when the entry has a trusted death time and `now` is
 * given (#6162 R6), else "Re-login required on <node> (since …)".
 */
export function alertLine(entry: AlertNodeEntry, now?: number): string {
  if (entry.kind === "ending") return endingLine(entry);
  if (entry.kind === "stalled") return stalledLine(entry);
  if (entry.kind === "undated") return undatedLine(entry);
  const where = entry.nodeLabel
    ? `Re-login required on ${entry.nodeLabel}`
    : "Re-login required";
  if (entry.diedAt !== undefined && now !== undefined) {
    return `${where} (stopped refreshing ${formatExpiredClock(entry.diedAt, now)}, ${formatOverdueAge(now - entry.diedAt)} ago)`;
  }
  const since = formatSince(entry);
  return since ? `${where} (${since})` : where;
}

/**
 * Issue #6162: every Anthropic account's re-login entries, one per node whose
 * read is `ok` and whose record needs a re-login (only such a read carries a
 * trustworthy flag, #4466 R6 amended). The one builder the Provider Accounts
 * page and the account switcher share; each entry names its node and carries
 * the since-time and, when trusted, the death time.
 */
export function reloginAlertsByUuid(
  nodes: NodeAccountHealth[]
): Map<string, AlertNodeEntry[]> {
  const m = new Map<string, AlertNodeEntry[]>();
  for (const row of nodes) {
    if (row.status !== "ok") continue;
    for (const e of row.accounts) {
      if (e.provider !== "anthropic" || !e.needsRelogin) continue;
      const list = m.get(e.accountUuid) ?? [];
      const diedAt = e.unrefreshableAt;
      list.push({
        nodeId: row.nodeId,
        nodeLabel: row.nodeLabel,
        since: e.since,
        sinceSource: e.sinceSource,
        ...(typeof diedAt === "number" && Number.isFinite(diedAt) && diedAt > 0
          ? { diedAt }
          : {}),
      });
      m.set(e.accountUuid, list);
    }
  }
  return m;
}

/** The accessible name: every node in one sentence. */
export function alertLabel(entries: AlertNodeEntry[]): string {
  const relogin = entries.filter(isRelogin);
  const stalled = entries.filter(e => e.kind === "stalled");
  const ending = entries.filter(e => e.kind === "ending");
  const undated = entries.filter(e => e.kind === "undated");
  const parts: string[] = [];
  if (relogin.length > 0) {
    const labels = relogin
      .map(e => e.nodeLabel)
      .filter((l): l is string => Boolean(l));
    parts.push(
      labels.length > 0
        ? `Re-login required on ${labels.join(", ")}`
        : "Re-login required"
    );
  }
  parts.push(
    ...stalled.map(stalledLine),
    ...ending.map(endingLine),
    ...undated.map(undatedLine)
  );
  return parts.join("; ");
}

/**
 * A candidate's state at `now`, by the member rule the node row uses; undefined
 * for a node that needs a re-login (the red line's) or has no record.
 */
function candidateState(
  c: EndingCandidate,
  now: number
): SignInMemberState | undefined {
  if (c.needsRelogin || !c.signIn) return undefined;
  return signInMemberState(
    {
      signIn: c.signIn,
      needsRelogin: false,
      usageStatus: c.usageStatus,
      expiresAt: c.signIn.expiresAt,
      hold: c.refreshHold,
    },
    now
  );
}

/**
 * Issue #6162 PR 2 (R6, M-14): the stalled entries among a card's node items at
 * `now`, by the member rule the node row uses, so a quarantined, re-login,
 * ending or held copy is never listed as stalled.
 */
export function stalledAlertEntries(
  candidates: EndingCandidate[],
  now: number
): AlertNodeEntry[] {
  const out: AlertNodeEntry[] = [];
  for (const c of candidates) {
    const s = candidateState(c, now);
    if (s?.state !== "stalled" || !s.overdue) continue;
    // #7206 (R2): a stall a fault produced names the fault.
    const fault = s.hold ? faultPhrase(s.hold.cause) : undefined;
    out.push({
      nodeLabel: c.nodeLabel,
      kind: "stalled",
      overdue: s.overdue,
      ...(fault ? { fault } : {}),
    });
  }
  return out;
}

/**
 * Issue #7029: the undated entries among a card's node items at `now`, by the
 * member rule, so a sign-in that is also not refreshing is listed once, as that.
 */
export function undatedAlertEntries(
  candidates: EndingCandidate[],
  now: number
): AlertNodeEntry[] {
  const out: AlertNodeEntry[] = [];
  for (const c of candidates) {
    const s = candidateState(c, now);
    if (s?.state !== "undated") continue;
    out.push({ nodeLabel: c.nodeLabel, kind: "undated", undated: s.undated });
  }
  return out;
}

/**
 * Issue #6161 (R13): the ending entries among a card's node items at `now` — a
 * node that needs a re-login is the red line's, never an ending one.
 */
export function endingAlertEntries(
  candidates: EndingCandidate[],
  now: number
): AlertNodeEntry[] {
  const out: AlertNodeEntry[] = [];
  for (const c of candidates) {
    if (c.needsRelogin || !c.signIn) continue;
    const ending = computeSignInEnding(c.signIn, now);
    if (!ending) continue;
    out.push({
      nodeLabel: c.nodeLabel,
      kind: "ending",
      daysLeft: ending.daysLeft,
      due: ending.state === "due",
      estimated: ending.estimated,
    });
  }
  return out;
}

/** Issue #6161 NP-1 (extension 3): the tooltip's line cap. */
export const ALERT_TOOLTIP_MAX_LINES = 5;

/**
 * The tooltip's lines: worst first (re-login, then stalled (#6162 PR 2), then
 * due, then the fewest days left, then an unknown end (#7029)), at most
 * {@link ALERT_TOOLTIP_MAX_LINES}, then "and N more".
 */
export function alertTooltipLines(
  entries: AlertNodeEntry[],
  now?: number
): {
  lines: string[];
  more: number;
} {
  const rank = (e: AlertNodeEntry) => {
    if (isRelogin(e)) return 0;
    if (e.kind === "stalled") return 1;
    if (e.kind === "undated") return 4;
    return e.due ? 2 : 3;
  };
  const sorted = entries
    .map((e, i) => ({ e, i }))
    .sort(
      (a, b) =>
        rank(a.e) - rank(b.e) ||
        (rank(a.e) === 3 ? (a.e.daysLeft ?? 0) - (b.e.daysLeft ?? 0) : 0) ||
        a.i - b.i
    )
    .map(x => x.e);
  const shown = sorted.slice(0, ALERT_TOOLTIP_MAX_LINES);
  return {
    lines: shown.map(e => alertLine(e, now)),
    more: sorted.length - shown.length,
  };
}

export function AccountAlertIcon(props: {
  nodes: AlertNodeEntry[];
  /**
   * Issue #6161: the card's node items, checked for an ending sign-in,
   * (#6162 PR 2) for a stalled copy, and (#7029) for one with no known end.
   */
  endingCandidates?: EndingCandidate[];
}) {
  const now = useMinuteNow();
  const candidates = props.endingCandidates ?? [];
  const nodes = [
    ...props.nodes,
    ...stalledAlertEntries(candidates, now),
    ...endingAlertEntries(candidates, now),
    ...undatedAlertEntries(candidates, now),
  ];
  if (nodes.length === 0) return null;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const anyRelogin = nodes.some(isRelogin);
  const tip = alertTooltipLines(nodes, now);
  return (
    <HoverTooltipButton
      type="button"
      data-testid="account-alert-icon"
      data-tone={anyRelogin ? "hot" : "warn"}
      aria-label={alertLabel(nodes)}
      // #6162 F1 (ruling F1-1): the icon sits near the card's right edge and its
      // line names the death time, so a centred bubble passed the content column
      // at 2560 px. End alignment keeps the bubble on the icon's left side.
      align="end"
      content={
        <div className="flex flex-col gap-0.5">
          {tip.lines.map((line, i) => (
            <span key={`${i}:${line}`}>{line}</span>
          ))}
          {tip.more > 0 ? (
            <span
              data-testid="account-alert-more"
              className="text-[var(--app-hint)]"
            >
              and {tip.more} more
            </span>
          ) : null}
        </div>
      }
      // Never toggles or selects the card it sits on.
      onClick={stop}
      onPointerDown={stop}
      className={`inline-flex shrink-0 items-center justify-center rounded-full hover:opacity-80 ${anyRelogin ? "text-[var(--status-hot)]" : "text-[var(--status-warn)]"}`}
    >
      <CircleAlert className="h-4 w-4" aria-hidden="true" />
    </HoverTooltipButton>
  );
}
