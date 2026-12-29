// SPDX-License-Identifier: AGPL-3.0-only
/**
 * NodeAccountRow — the accounts signed in on one node, on its federation node
 * card (issue #6884: #6161's pattern C, the health strip, in reverse; the
 * forward view is `AccountUsage/AccountNodeRow`).
 *
 * Collapsed it is ONE line whatever the account count, so the card keeps one
 * height at 1, 6 and 25 accounts: a chevron, the label "Accounts" (#8127), the
 * account count with a strip of one cell per account (`HealthStrip`, worst
 * first) that fills the free width, then the attention text.
 * A state with one account names it as its chip, a state with more shows a
 * count, and a node with one account shows that account's chip and age.
 *
 * The chevron expands the line in place to tiles, each its own rounded box 4 px
 * apart (R10-a): the accounts that need attention, then the held ones
 * (`isWideMember`, #6997 PR 3), as full-width rows (chip, age or countdown,
 * the state, "Sign in again"), then the others as a grid of two per row on a
 * phone and three at 1280 (Matt's V1 = C: no "set
 * default" on a tile; the default account keeps its mint ring and the card's
 * Active Account Switch stays the way to change it).
 *
 * The members are the node's Anthropic records only, every auth kind (Q1);
 * their state is the one rule in `lib/memberHealth.ts` (R5).
 *
 * Chip taps (ruling NAME-2, the #6161 node-pill precedent):
 * - a chip whose account can sign in again (re-login, due, ending, undated
 *   (#7029: its end date is unknown), quarantined with a re-login) opens that
 *   re-login on any pointer, and its sentence is its hover title; there is no
 *   tap bubble on touch. Its full nickname stays readable on touch in its own
 *   full-width row, where the chip gets the row's width.
 * - every other chip (running, held, quarantined without a re-login) opens a
 *   tap bubble on touch (hover on a mouse) whose sentence starts with the
 *   account's full nickname, so a nickname cut in the grid is one tap from
 *   readable. A held chip's sentence also carries the hint keyed on its cause;
 *   a held account signs in only through its tile's "Sign in again" (#6997
 *   PR 3, KD-P3-3 B: `tapOpensRelogin`).
 *
 * No control here opens the node: each stops `click` and `pointerdown`, and the
 * card ignores a key that is not on the card itself.
 *
 * The row reads the minute clock itself; its parents never do (#6801 Key
 * Decision 15). It runs no query of its own: the page passes the node's
 * account-health row and the account labels, so the card renders without a
 * query client.
 */
import { useState, type SyntheticEvent } from "react";
import type {
  AccountHealthEntry,
  AccountMonogram,
  NodeAccountHealth,
  SignInAgeInput,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { Button } from "@/components/ui/button";
import { HealthStrip } from "@/components/ui/HealthStrip";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import { ChevronIcon } from "@/components/icons";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import {
  AccountChip,
  accountShortName,
} from "@/components/session/AccountChip";
import {
  PhoneWord,
  SIGN_IN_SHORT,
} from "@/components/AccountUsage/AccountNodeRow";
import { SignInAgeToken } from "@/components/AccountUsage/SignInAgeToken";
import { SignInAgainButton } from "@/components/AccountUsage/SignInAgainButton";
import type { AccountLabelSource } from "@/hooks/queries/useAccountLabels";
import { useNodeActiveAccount } from "@/hooks/queries/useNodeActiveAccount";
import type { AttentionRing } from "@/lib/attentionRing";
import {
  attentionBuckets,
  attentionRingFor,
  bucketMembers,
  heldSignInHint,
  isWideMember,
  MEMBER_BUCKET_TEXT_CLASS,
  memberHealthTone,
  memberHealthTooltipLines,
  deferredSentence,
  holdWords,
  memberStateWords,
  overduePhrase,
  overdueSentence,
  pickRefreshHold,
  signInMemberState,
  sortWorstFirst,
  stalledFault,
  stalledSentence,
  tapOpensRelogin,
  undatedPhrase,
  type SignInMemberState,
} from "@/lib/memberHealth";
import { useMinuteNow } from "@/lib/pins/useMinuteNow";
import { requestRelogin } from "@/lib/reloginLink";
import { daysLeftPhrase, pickSignInAgeInput } from "@/lib/signInAge";

/** One account on the node, with its state at `now`. */
export type NodeAccountMember = SignInMemberState & {
  entry: AccountHealthEntry;
  /** The account uuid. */
  key: string;
  /** The full nickname (never cut here; the chip ellipsizes by width only). */
  label: string;
  monogram?: AccountMonogram;
  signIn: SignInAgeInput;
  /**
   * A `deferred` member's hold words and sentence (#6162 PR 2), and the hint
   * keyed on its cause (#6997 PR 3, `heldSignInHint`).
   */
  holdText?: string;
  holdTitle?: string;
  holdHint?: string;
  /**
   * A `stalled` member a fault produced (#7206 R2): the fault its sentence and
   * title name after the sign-in action (`stalledFault`).
   */
  faultText?: string;
};

/** How a hold names its holder nodes (#6162 PR 2, M-12), and this node's label. */
export type HoldNaming = {
  labelOf: (nodeId: string) => string | undefined;
  nodeLabel: string;
};

/**
 * One account's member. Its name: the UI host's nickname (`/api/accounts`),
 * else the host's `displayName` (the precedence `resolveAccountLabelByUuid`
 * uses, #6897), else the node's own `nickname` (an account held only by a
 * peer), else the email's local part. Its monogram likewise.
 */
export function nodeAccountMember(
  entry: AccountHealthEntry,
  labels: ReadonlyMap<string, AccountLabelSource>,
  now: number,
  naming?: HoldNaming
): NodeAccountMember {
  const host = labels.get(entry.accountUuid);
  const label =
    host?.nickname?.trim() ||
    host?.displayName?.trim() ||
    (entry.nickname ?? "").trim() ||
    accountShortName(entry.emailAddress);
  const signIn = pickSignInAgeInput(entry);
  const m: NodeAccountMember = {
    entry,
    key: entry.accountUuid,
    label,
    monogram: host?.monogram ?? entry.monogram ?? undefined,
    signIn,
    ...signInMemberState(
      {
        signIn,
        needsRelogin: entry.needsRelogin,
        // #6162: the `refreshing` time limit reads the entry's own facts.
        usageStatus: entry.usageStatus,
        expiresAt: entry.expiresAt,
        hold: pickRefreshHold(entry),
      },
      now
    ),
  };
  if (m.state === "deferred" && m.hold && m.overdue) {
    // NA-6162: a holder this card cannot name reads "another node".
    const labelOf = naming?.labelOf ?? (() => undefined);
    return {
      ...m,
      holdText: holdWords(m.hold, labelOf),
      holdTitle: deferredSentence(
        m.overdue,
        m.hold,
        labelOf,
        naming?.nodeLabel ?? ""
      ),
      holdHint: heldSignInHint(m.hold, labelOf),
    };
  }
  if (m.state === "stalled" && m.hold) {
    return {
      ...m,
      faultText: stalledFault(m.hold, naming?.labelOf ?? (() => undefined)),
    };
  }
  return m;
}

/** The node's Anthropic members (Q1: every auth kind), worst first. */
export function nodeAccountMembers(
  row: NodeAccountHealth,
  labels: ReadonlyMap<string, AccountLabelSource>,
  now: number,
  labelOf: (nodeId: string) => string | undefined = () => undefined
): NodeAccountMember[] {
  const naming = { labelOf, nodeLabel: row.nodeLabel };
  return sortWorstFirst(
    row.accounts
      .filter(e => e.provider === "anthropic")
      .map(e => nodeAccountMember(e, labels, now, naming))
  );
}

/** A past-grace member's title (#6162): held, not refreshing, or not refreshed. */
function pastGraceTitle(
  m: NodeAccountMember,
  nodeLabel: string
): string | undefined {
  if (!m.overdue) return undefined;
  if (m.state === "stalled")
    return stalledSentence(m.overdue, nodeLabel, m.faultText);
  if (m.state === "deferred") return m.holdTitle;
  if (m.state === "overdue") return overdueSentence(m.overdue, nodeLabel);
  return undefined;
}

/**
 * The chip's ring: its attention state (`attentionRingFor`, shared with the
 * account card's node pill, #7206 R11), else mint for the node's default.
 */
function memberRing(
  m: NodeAccountMember,
  isDefault: boolean
): AttentionRing | undefined {
  return attentionRingFor(m.state) ?? (isDefault ? "default" : undefined);
}

/**
 * The chip's sentence: the full nickname first, then its state on the node
 * (ruling NAME), then the email.
 */
export function memberSentence(
  m: NodeAccountMember,
  nodeLabel: string,
  isDefault: boolean
): string {
  // #6997 KD-P3-3 B: a held chip's tap reveals, so it never says "tap".
  const tap = tapOpensRelogin(m) ? " · tap to sign in again" : "";
  const email = m.entry.emailAddress ? ` · ${m.entry.emailAddress}` : "";
  switch (m.state) {
    case "relogin":
      return `${m.label}: re-login required on ${nodeLabel} · tap to log in there${email}`;
    case "due":
      return `${m.label}: its sign-in on ${nodeLabel} reached its end date${tap}${email}`;
    case "ending":
      return `${m.label}: its sign-in on ${nodeLabel} ends in ${daysLeftPhrase(m.daysLeft ?? 0, m.ending?.estimated === true)}${tap}${email}`;
    case "quarantined":
      return `${m.label}: quarantined on ${nodeLabel}; its login was shared with a host's ~/.claude, so Hapimatic holds it until a new sign-in${tap}${email}`;
    case "undated":
      return `${m.label}: its sign-in on ${nodeLabel} ${undatedPhrase(m.undated)}${tap}${email}`;
    case "stalled":
      // #6162 PR 2: nothing holds it and nothing will refresh it; #7206: or a
      // fault has held it for an hour, named after the action.
      return `${m.label}: not refreshing on ${nodeLabel}${m.overdue ? ` ${overduePhrase(m.overdue)}` : ""}; sign in again if it stays${m.faultText ? ` (${m.faultText})` : ""}${tap}${email}`;
    case "deferred":
      // #6162 PR 2: the backstop holds it for a recorded cause; #6997 PR 3
      // adds the hint keyed on that cause, readable on a phone by a tap.
      return `${m.label}: held on ${nodeLabel}${m.holdText ? `, ${m.holdText}` : ""}${m.holdHint ? ` · ${m.holdHint}` : ""}${isDefault ? " · the default account" : ""}${email}`;
    case "overdue":
      // #6162: never "running", because nothing has rotated this copy.
      return `${m.label}: not refreshed on ${nodeLabel}${m.overdue ? ` ${overduePhrase(m.overdue)}` : ""}${isDefault ? " · the default account" : ""}${email}`;
    default:
      return `${m.label}: running on ${nodeLabel}${isDefault ? " · the default account" : ""}${email}`;
  }
}

const stop = (e: SyntheticEvent) => e.stopPropagation();

/**
 * The account chip in its tap target (ruling NAME-2): a re-login button when
 * its tap opens the sign-in (`tapOpensRelogin`; never a held account, #6997
 * KD-P3-3 B), else a tap-bubble button. `fill` (a
 * full-width attention row) lets the chip take the row's width.
 */
function MemberChip(props: {
  m: NodeAccountMember;
  nodeId: string;
  nodeLabel: string;
  isDefault: boolean;
  fill?: boolean;
}) {
  const { m, nodeId, nodeLabel, isDefault, fill = false } = props;
  const sentence = memberSentence(m, nodeLabel, isDefault);
  const chip = (
    <AccountChip
      email={m.entry.emailAddress}
      label={m.label}
      monogram={m.monogram}
      colorSeed={m.entry.emailAddress || m.key}
      ring={memberRing(m, isDefault)}
      nativeTitle={false}
    />
  );
  const wrapClass = `inline-flex min-w-0 ${fill ? "" : "max-w-full "}items-center rounded-md p-0.5 align-middle`;
  if (tapOpensRelogin(m)) {
    return (
      // An enabled `Button` with a `title` stays a plain button (no tap
      // bubble on touch): the hover title only, as the #6161 node pill.
      <Button
        type="button"
        variant="ghostStatic"
        size="bare"
        data-testid="node-account-chip"
        data-action="relogin"
        title={sentence}
        aria-label={sentence}
        onPointerDown={stop}
        onClick={e => {
          e.stopPropagation();
          requestRelogin({ provider: "anthropic", nodeId, accountUuid: m.key });
        }}
        className={wrapClass}
      >
        {chip}
      </Button>
    );
  }
  return (
    <HoverTooltipButton
      type="button"
      data-testid="node-account-chip"
      data-action="reveal"
      content={sentence}
      aria-label={sentence}
      onPointerDown={stop}
      onClick={stop}
      className={wrapClass}
    >
      {chip}
    </HoverTooltipButton>
  );
}

/**
 * One account's tile, its own rounded box. `wide` (`isWideMember`: an account
 * that needs attention, or a held one, #6997 PR 3): full width, the chip, its
 * age or countdown, its state (titled on a past-grace tile, as in the grid),
 * and "Sign in again" (on a held tile its title carries the hint); the state
 * words take only the space left, so the chip keeps the full nickname.
 * Otherwise a grid tile: the chip and its age on one row.
 */
function AccountTile(props: {
  m: NodeAccountMember;
  nodeId: string;
  nodeLabel: string;
  isDefault: boolean;
  wide: boolean;
}) {
  const { m, nodeId, nodeLabel, isDefault, wide } = props;
  const words = memberStateWords(m.state, m.overdue, m.holdText);
  const graceTitle = pastGraceTitle(m, nodeLabel);
  return (
    <div
      data-testid={`node-account-${m.key}`}
      data-state={m.state}
      data-default={isDefault ? "true" : undefined}
      className={`flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--app-border)] ${
        wide ? "h-8 pl-1 pr-1" : "h-7 pl-1 pr-1.5"
      }`}
    >
      <MemberChip
        m={m}
        nodeId={nodeId}
        nodeLabel={nodeLabel}
        isDefault={isDefault}
        fill={wide}
      />
      <span className="inline-flex shrink-0">
        <SignInAgeToken
          entry={m.signIn}
          nodeLabel={nodeLabel}
          surface="node-card"
        />
      </span>
      {wide ? (
        // #6997 F7: a wide held or stalled tile keeps its since-when title.
        <span
          data-testid="node-account-state-words"
          title={graceTitle}
          className={`min-w-0 flex-1 basis-0 truncate text-[length:var(--text-caption-xs)] ${words.className}`}
        >
          <span className={words.phoneHidden ? "max-sm:hidden" : undefined}>
            {words.text}
          </span>
        </span>
      ) : graceTitle !== undefined ? (
        // #6162: a past-grace copy stays in the grid; the words say why it is
        // not "running" and truncate before the chip does.
        <span
          data-testid="node-account-state-words"
          title={graceTitle}
          className={`min-w-0 flex-1 basis-0 truncate text-[length:var(--text-caption-xs)] ${words.className}`}
        >
          {words.text}
        </span>
      ) : null}
      {wide && m.canRelogin ? (
        <SignInAgainButton
          nodeId={nodeId}
          nodeLabel={nodeLabel}
          accountUuid={m.key}
          accountLabel={m.label}
          // Keyed on the state: after #7206 a stalled member can carry a hold.
          hint={m.state === "deferred" ? m.holdHint : undefined}
          data-testid="node-account-sign-in-again"
        />
      ) : null}
    </div>
  );
}

/**
 * The attention text: each state that needs attention, worst first (one
 * account as its chip and a word, more as a count whose tooltip names them).
 * An undated state behind another one reads "sign in" until 1024 px
 * (`PhoneWord`, #7029), because the line has no room for the whole words; one
 * account behind another NAMED one reads it at every width (ruling X6).
 * With none: "all running". A read that dropped entries (`rejectedEntries`)
 * never says "all running": it says how many were not read.
 */
function AttentionText(props: {
  members: NodeAccountMember[];
  nodeId: string;
  nodeLabel: string;
  defaultUuid: string | null;
  rejected: number;
}) {
  const { members, nodeId, nodeLabel, defaultUuid, rejected } = props;
  const notRead =
    rejected > 0 ? (
      <span data-testid="node-account-summary-unread">
        <span className="mx-1 text-[var(--app-hint)]">·</span>
        <span className={MEMBER_BUCKET_TEXT_CLASS.unread}>
          {rejected} not read
        </span>
      </span>
    ) : null;
  if (members.length === 1) {
    const m = members[0];
    return (
      <>
        <span className="inline-flex items-center gap-1.5 align-middle">
          <MemberChip
            m={m}
            nodeId={nodeId}
            nodeLabel={nodeLabel}
            isDefault={m.key === defaultUuid}
          />
          <SignInAgeToken
            entry={m.signIn}
            nodeLabel={nodeLabel}
            surface="node-card"
          />
          {pastGraceTitle(m, nodeLabel) !== undefined ? (
            <span
              data-testid="node-account-single-words"
              title={pastGraceTitle(m, nodeLabel)}
              className={
                memberStateWords(m.state, m.overdue, m.holdText).className
              }
            >
              {memberStateWords(m.state, m.overdue, m.holdText).text}
            </span>
          ) : null}
        </span>
        {notRead}
      </>
    );
  }
  const attention = attentionBuckets(members);
  if (attention.length === 0) {
    const buckets = bucketMembers(members);
    if (
      rejected === 0 &&
      buckets.length === 1 &&
      buckets[0].key === "running"
    ) {
      return <span className="text-[var(--status-ok)]">all running</span>;
    }
    // #6162: a not-refreshed account is never counted as running.
    return (
      <>
        {buckets.map((b, i) => (
          <span key={b.key} data-testid={`node-account-summary-${b.key}`}>
            {i > 0 ? (
              <span className="mx-1 text-[var(--app-hint)]">·</span>
            ) : null}
            <span className={MEMBER_BUCKET_TEXT_CLASS[b.key]}>
              {b.members.length} {b.many}
            </span>
          </span>
        ))}
        {notRead}
      </>
    );
  }
  return (
    <>
      {attention.map((b, i) => {
        const names = b.members.map(m => m.label).join(", ");
        const tone = MEMBER_BUCKET_TEXT_CLASS[b.key];
        const short = b.key === "undated" && i > 0;
        const afterNamed = attention
          .slice(0, i)
          .some(x => x.members.length === 1);
        return (
          <span key={b.key} data-testid={`node-account-summary-${b.key}`}>
            {i > 0 ? (
              <span className="mx-1 text-[var(--app-hint)]">·</span>
            ) : null}
            {b.members.length === 1 ? (
              <>
                <MemberChip
                  m={b.members[0]}
                  nodeId={nodeId}
                  nodeLabel={nodeLabel}
                  isDefault={false}
                />
                {short ? (
                  <PhoneWord
                    long={b.one}
                    short={SIGN_IN_SHORT}
                    from={afterNamed ? "never" : "lg"}
                    className={`ml-1 ${tone}`}
                  />
                ) : (
                  <span className={`ml-1 ${tone}`}>{b.one}</span>
                )}
              </>
            ) : (
              <HoverTooltipButton
                type="button"
                data-testid={`node-account-count-${b.key}`}
                content={names}
                aria-label={`${b.members.length} ${b.title}: ${names}`}
                onClick={stop}
                onPointerDown={stop}
                className={`inline ${tone}`}
              >
                {b.members.length}{" "}
                {short ? (
                  <PhoneWord long={b.many} short={SIGN_IN_SHORT} from="lg" />
                ) : (
                  b.many
                )}
              </HoverTooltipButton>
            )}
          </span>
        );
      })}
      {notRead}
    </>
  );
}

/** The one-line hint where no strip can be drawn (R8), at the line's height. */
function HintLine(props: { state: string; text: string; tooltip: string }) {
  return (
    <div
      data-testid="node-account-row"
      data-hint={props.state}
      className="flex h-7 min-w-0 items-center"
      // A tap inside the hint's portaled bubble reaches here through React's
      // tree, not the button: it stays in the accounts, never the card (R7).
      onClick={stop}
    >
      <HoverTooltipButton
        type="button"
        data-testid="node-account-hint"
        content={props.tooltip}
        aria-label={props.tooltip}
        onClick={stop}
        onPointerDown={stop}
        className="min-w-0 truncate text-left text-[length:var(--text-caption)] text-[var(--app-hint)]"
      >
        {props.text}
      </HoverTooltipButton>
    </div>
  );
}

/** Why a node's accounts were not read, for the hint's tooltip. */
function notReadReason(nodeLabel: string, row: NodeAccountHealth): string {
  const why = row.reason ? ` (${row.reason})` : "";
  switch (row.status) {
    case "offline":
      return `${nodeLabel} is offline, so its accounts were not read`;
    case "unreachable":
      return `${nodeLabel} did not answer the account read${why}`;
    case "unsupported":
      return `${nodeLabel}'s build does not report its accounts`;
    default:
      return `${nodeLabel}'s account read failed${why}`;
  }
}

export type NodeAccountRowProps = {
  api: ApiClient | null;
  nodeId: string;
  nodeLabel: string;
  /** This node's account-health row, if the read has one. */
  row: NodeAccountHealth | undefined;
  /** The account-health read has succeeded at least once (`hasData`). */
  read: boolean;
  /** The UI host's account labels by uuid (`useAccountLabelsByUuid`). */
  labels?: ReadonlyMap<string, AccountLabelSource>;
  /**
   * Node labels by node id, so a hold names its holder nodes (#6162 PR 2,
   * M-12). Absent (the node card today, `FederationNodeCard`): every holder
   * reads "another node", never its raw id (NA-6162).
   */
  nodeLabels?: ReadonlyMap<string, string>;
};

const NO_LABELS: ReadonlyMap<string, AccountLabelSource> = new Map();

export function NodeAccountRow(props: NodeAccountRowProps) {
  const {
    api,
    nodeId,
    nodeLabel,
    row,
    read,
    labels = NO_LABELS,
    nodeLabels,
  } = props;
  const now = useMinuteNow();
  const [open, setOpen] = useState(false);
  // ONE read of the node's default per row (R12), never per tile.
  const { account: active, status: activeStatus } = useNodeActiveAccount(
    api,
    nodeId
  );
  if (!read) {
    return (
      <HintLine
        state="reading"
        text="Reading accounts…"
        tooltip={`Reading the accounts signed in on ${nodeLabel}`}
      />
    );
  }
  if (!row) {
    return (
      <HintLine
        state="not-read"
        text="Accounts not read"
        tooltip={`This page has no account read for ${nodeLabel} yet`}
      />
    );
  }
  if (row.status !== "ok") {
    return (
      <HintLine
        state="not-read"
        text="Accounts not read"
        tooltip={notReadReason(nodeLabel, row)}
      />
    );
  }
  const members = nodeAccountMembers(row, labels, now, id =>
    nodeLabels?.get(id)
  );
  const rejected = row.rejectedEntries ?? 0;
  if (members.length === 0) {
    // R8: entries the read could not parse mean the list is incomplete, so
    // "No accounts signed in" would be a false claim.
    if (rejected > 0) {
      return (
        <HintLine
          state="not-read"
          text={`${rejected} not read`}
          tooltip={`${rejected} of ${nodeLabel}'s account records could not be read`}
        />
      );
    }
    return (
      <HintLine
        state="none"
        text="No accounts signed in"
        tooltip={`No Anthropic account is signed in on ${nodeLabel}`}
      />
    );
  }
  // `set`, or `expired` when the default is the unrefreshable record; drawn
  // only when that account is on this row (the two reads poll at 30 s and 60 s).
  const activeUuid =
    activeStatus === "set" || activeStatus === "expired"
      ? (active?.accountUuid ?? null)
      : null;
  const defaultUuid =
    activeUuid && members.some(m => m.key === activeUuid) ? activeUuid : null;
  // A re-login targets the node the read names: the identity-only fallback's
  // local card carries the LOCAL_NODE_ID sentinel, its row the real id.
  const reloginNodeId = row.nodeId;
  const word = members.length === 1 ? "account" : "accounts";
  const tipLines = memberHealthTooltipLines(
    members,
    m => m.label,
    `${nodeLabel} · ${members.length} ${word}`
  );
  if (rejected > 0) tipLines.push(`${rejected} not read`);
  // #6997 PR 3: a held account leaves the grid with the attention states, so
  // its "Sign in again" can render; worst first puts attention first.
  const wideMembers = members.filter(m => isWideMember(m));
  const gridMembers = members.filter(m => !isWideMember(m));
  return (
    <div
      data-testid="node-account-row"
      data-open={open ? "true" : "false"}
      // A tap inside a chip's portaled bubble reaches here through React's
      // tree, not the chip: it stays in the accounts, never the card (R7).
      onClick={stop}
    >
      <div
        data-testid="node-account-summary"
        className="flex h-7 min-w-0 items-center gap-1.5"
      >
        <Button
          type="button"
          variant="ghostStatic"
          size="bare"
          data-testid="node-account-toggle"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${nodeLabel}'s ${members.length} ${word}`}
          title={`${open ? "Hide" : "Show"} the ${word}`}
          onPointerDown={stop}
          onClick={e => {
            e.stopPropagation();
            setOpen(o => !o);
          }}
          className="h-6 w-5 shrink-0 justify-center rounded-sm hover:bg-[var(--app-hover)]"
        >
          <ChevronIcon
            className="h-3.5 w-3.5 text-[var(--app-hint)]"
            collapsed={!open}
          />
        </Button>
        <span
          data-testid="node-account-label"
          aria-hidden="true"
          className="shrink-0 text-[length:var(--text-caption)] leading-none text-[var(--app-hint)]"
        >
          Accounts
        </span>
        <HealthStrip
          tones={members.map(m => memberHealthTone(m.state))}
          tooltip={
            <div className="flex flex-col gap-0.5">
              {tipLines.map((line, i) => (
                <span key={i}>{line}</span>
              ))}
            </div>
          }
          aria-label={`${members.length} ${word}: ${tipLines.slice(1).join("; ")}`}
          data-testid="node-account-strip"
        />
        {/* As wide as its words, so the strip gets the rest (#8127). A chip the
            line cannot fit fades out at the edge instead of being cut. The side
            padding holds a chip's ring (2 px outside it) and the age token's
            touch area (4 px past its text), which are not cut text. */}
        <FadeTruncate
          data-testid="node-account-summary-text"
          className="block pl-0.5 pr-1 text-[length:var(--text-caption)] leading-7"
        >
          <AttentionText
            members={members}
            nodeId={reloginNodeId}
            nodeLabel={nodeLabel}
            defaultUuid={defaultUuid}
            rejected={rejected}
          />
        </FadeTruncate>
      </div>
      {open ? (
        <div
          data-testid="node-account-tiles"
          className="flex flex-col gap-1 pb-1 pt-0.5"
          // A tap between tiles is still inside the accounts, not the card.
          onClick={stop}
        >
          {wideMembers.map(m => (
            <AccountTile
              key={m.key}
              m={m}
              nodeId={reloginNodeId}
              nodeLabel={nodeLabel}
              isDefault={m.key === defaultUuid}
              wide
            />
          ))}
          {gridMembers.length > 0 ? (
            <div
              data-testid="node-account-grid"
              className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1" /* design-tokens-allow: the running-tile column width (Matt's V1 = C, #6884): two tiles per row in a phone's card, three at 1280, a nickname and its age on one row */
            >
              {gridMembers.map(m => (
                <AccountTile
                  key={m.key}
                  m={m}
                  nodeId={reloginNodeId}
                  nodeLabel={nodeLabel}
                  isDefault={m.key === defaultUuid}
                  wide={false}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
