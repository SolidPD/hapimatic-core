// SPDX-License-Identifier: AGPL-3.0-only
/**
 * AccountNodeRow — the nodes an account is on, in its expanded card (issue
 * #4466 R6 + R7; issue #6161 NP-1 / NP-2: pattern C, the health strip).
 *
 * Collapsed (the default) it is ONE line whatever the node count, so the card
 * keeps one height at 1, 6 and 25 nodes: a chevron, the label "Nodes" (#8127),
 * the node count with a strip of one cell per node (`HealthStrip`; colour = the
 * node's state, worst first, so it reads as a stacked bar) that fills the free
 * width, then the attention text.
 * The text is bounded by the states, never by the count: a state with one node
 * names it as its pill (re-login, ending, quarantined, undated), a state with
 * more shows a count ("2 ending"), and an account on one node shows that node's
 * pill and sign-in age token, with a word beside them when the node needs a new
 * sign-in (`SIGN_IN_WORDS`, #7134). It ellipsizes rather than wrapping.
 *
 * The chevron expands the card in place to tiles (each its own rounded box, 4 px
 * apart, `brand-visual-language.md` R10-a): the nodes that need attention, then
 * the held ones (`isWideMember`, #6997 PR 3), as full-width rows (pill, sign-in
 * age token or countdown, the state, and "Sign in again"), then the others as
 * a compact grid (pill, age token, and "default" or the "set default" link).
 *
 * Node states (`lib/memberHealth.ts`), worst first:
 * - **re-login** (#4461's `needsRelogin`): red ring; the pill's tap and the
 *   tile's button open the "+ Add" modal on that node (`requestRelogin`).
 * - **due / ending** (#6161 R10, inside the 3-day window): amber ring and the
 *   countdown; the same tap and button.
 * - **quarantined** (#6800's host-chain hold): a grey ring at 75 % (NodeBadge
 *   `held`). The record also needs a new sign-in (`needsRelogin`), so its pill
 *   and tile keep the re-login.
 * - **undated** (#7029: nobody knows when the sign-in ends, so no warning can
 *   come before it does): an amber ring and "sign in again" (on a phone "sign in"
 *   behind another state, `PhoneWord`), "end unknown" on its tile, and the same
 *   tap and button, because one new sign-in sets the date.
 * - **not refreshing** (#6162 PR 2's `stalled`: past the `refreshing` grace
 *   period and nothing holds it, or a fault has held it for an hour, #7206):
 *   an amber ring and strip cell, "not refreshing · 18 h" on its tile, the
 *   fault named in its title, and the in-app sign-in (tap and button); no
 *   notification.
 * - **held** (#6162 PR 2's `deferred`: the node's idle backstop holds it for a
 *   recorded cause): a grey strip cell and a full-width tile with the cause's
 *   words ("in use on ms2"), the plain cause and a hint keyed on it in its
 *   title, and "Sign in again" (#6997 PR 3, HQ1). Not an alarm: no ring, no
 *   summary text; its pill's tap still opens Node Health (KD-P3-3 B).
 * - **not refreshed** (#6162's neutral `overdue`: past the grace period on a
 *   node that sends no hold facts): a grey strip cell, "not refreshed · 18 h" on
 *   its tile, and since-when in its title. Not an alarm: no ring, no re-login.
 * - **running**: the node's default (`set`, or `expired` when the default is the
 *   unrefreshable record) carries a mint ring and a "default" caption; any other
 *   online node offers "set default" (#3973's confirm and toast), gated by
 *   `canSetDefault` and `disableSetActive`.
 * - **not read**: a `machines` label whose node this page has not read (offline,
 *   or the read still loading); never painted as running.
 *
 * The row reads the minute clock itself (an ending node turns amber without a
 * data change); its parents never do (#6801 Key Decision 15).
 */
import { useState, type ReactNode } from "react";
import {
  displayNodeLabel,
  type AccountUsageStatus,
  type NodeAccountHealth,
  type ProviderId,
  type SignInAgeInput,
  type SignInEnding,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { HealthStrip } from "@/components/ui/HealthStrip";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import { ChevronIcon } from "@/components/icons";
import { NodeBadge } from "@/components/NodeBadge";
import { FadeTruncate } from "@/components/session/FadeTruncate";
import { useNodeActiveAccount } from "@/hooks/queries/useNodeActiveAccount";
import { useAccountActions } from "@/hooks/mutations/useAccountActions";
import { requestRelogin } from "@/lib/reloginLink";
import { daysLeftPhrase, pickSignInAgeInput } from "@/lib/signInAge";
import { useMinuteNow } from "@/lib/pins/useMinuteNow";
import {
  attentionBuckets,
  attentionRingFor,
  bucketMembers,
  heldSignInHint,
  isWideMember,
  memberHealthTone,
  memberHealthTooltipLines,
  deferredSentence,
  holdWords,
  memberStateWords,
  MEMBER_BUCKET_TEXT_CLASS,
  overdueSentence,
  pickRefreshHold,
  signInMemberState,
  sortWorstFirst,
  stalledFault,
  stalledSentence,
  tapOpensRelogin,
  undatedSentence,
  type HoldFacts,
  type MemberHealthBucket,
  type MemberHealthState,
  type OverdueFacts,
  type RefreshHoldInput,
  type UndatedFacts,
} from "@/lib/memberHealth";
import { SignInAgeToken } from "./SignInAgeToken";
import { SignInAgainButton } from "./SignInAgainButton";

export type AccountNodeItem = {
  /** Absent ⇒ a `machines` label that resolves to no known node (plain label). */
  nodeId?: string;
  nodeLabel: string;
  /** The peer's URL (`remoteNodes`), for the casing rule; absent for the UI host. */
  nodeUrl?: string;
  nodeStatus?: "online" | "degraded" | "offline";
  /** #4461: this node's record for the account needs a re-login. */
  needsRelogin: boolean;
  /** The node serving this UI (its label is passed through as received). */
  isUiHost?: boolean;
  /**
   * #6801: this node's record for the account, for the sign-in age token.
   * Absent for a `machines` label, which has no health entry.
   */
  signIn?: SignInAgeInput;
  /**
   * #6162: this node's cached usage status for the account, which the
   * `refreshing` time limit reads with `signIn.expiresAt`. Absent for a
   * `machines` label.
   */
  usageStatus?: AccountUsageStatus | null;
  /** The entry's hold facts (#6162 PR 2; absent keys stay absent). */
  refreshHold?: RefreshHoldInput;
  /**
   * #7206 R8: the labels the account-health response carries for the hold's
   * nodes (holders and unreached peers), by node id. A peer may hold no copy of
   * this account, so its label is in no item; present only when one is known.
   */
  holdLabels?: Readonly<Record<string, string>>;
};

/**
 * #7206 R8: the labels a hold's node ids read as. A node's own item names it
 * first, then the labels the response carried for the hold's nodes; an id no
 * label is known for anywhere stays unnamed ("another node", NA-6162).
 */
export function itemsLabelOf(
  items: AccountNodeItem[]
): (nodeId: string) => string | undefined {
  return id =>
    items.find(i => i.nodeId === id)?.nodeLabel ??
    items.find(
      i => i.holdLabels !== undefined && Object.hasOwn(i.holdLabels, id)
    )?.holdLabels?.[id];
}

/** The labels `labels` knows for the hold's node ids, or none. */
function holdLabelsFor(
  entry: { refreshHoldHolders?: string[]; refreshHoldUnreached?: string[] },
  labels: ReadonlyMap<string, string>
): Pick<AccountNodeItem, "holdLabels"> {
  const out: Record<string, string> = {};
  for (const id of [
    ...(entry.refreshHoldHolders ?? []),
    ...(entry.refreshHoldUnreached ?? []),
  ]) {
    const label = labels.get(id);
    if (label !== undefined) out[id] = label;
  }
  return Object.keys(out).length > 0 ? { holdLabels: out } : {};
}

/** A resolved node: its id and its label. */
export type NodeRef = { nodeId: string; nodeLabel: string };

/** What the page knows about a node beyond its id: its URL, its connectivity,
 *  and whether it serves this UI. */
export type NodeFacts = Pick<
  AccountNodeItem,
  "nodeUrl" | "nodeStatus" | "isUiHost"
>;

/**
 * The node row's items for one account (#4466 R6): every node whose account
 * health read is `ok` and lists the account (with its `needsRelogin`, which
 * only an Anthropic record carries), then any node the usage row's `machines`
 * names that the read did not cover — while it loads, or for a node it could
 * not read. An `ok` read with no rejected entries lists every record on its
 * node (every provider), so a node it read without this account does not hold
 * it, even when a stale `machines` label still names it. A label that resolves
 * to no known node
 * stays as a plain item.
 * `fallbackNode` is the implicit local node of a non-federated install, whose
 * usage rows carry no `machines` (D2).
 */
export function buildAccountNodeItems(input: {
  provider: ProviderId;
  accountUuid: string;
  machines: string[];
  resolveLabel: (label: string) => NodeRef | undefined;
  fallbackNode?: NodeRef;
  healthNodes: NodeAccountHealth[];
  describe: (nodeId: string) => NodeFacts;
}): AccountNodeItem[] {
  const items: AccountNodeItem[] = [];
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  // Nodes A read in full: authoritative for whether they hold the account. A
  // read that dropped malformed entries (`rejectedEntries`) proves only what it
  // lists, so a `machines` label may still name its node.
  const readIds = new Set<string>();
  // #7206 R8: every node label the response carries, whatever its read status,
  // so a hold names a peer that holds no copy of this account.
  const responseLabels = new Map<string, string>();
  for (const row of input.healthNodes) {
    if (!responseLabels.has(row.nodeId))
      responseLabels.set(row.nodeId, row.nodeLabel);
  }
  for (const row of input.healthNodes) {
    if (row.status !== "ok") continue;
    if (!row.rejectedEntries) readIds.add(row.nodeId);
    const entry = row.accounts.find(
      e => e.provider === input.provider && e.accountUuid === input.accountUuid
    );
    if (!entry || seenIds.has(row.nodeId)) continue;
    seenIds.add(row.nodeId);
    seenLabels.add(row.nodeLabel);
    const facts = input.describe(row.nodeId);
    items.push({
      nodeId: row.nodeId,
      nodeLabel: row.nodeLabel,
      ...facts,
      isUiHost: row.isLocal || facts.isUiHost === true,
      needsRelogin: input.provider === "anthropic" && entry.needsRelogin,
      signIn: pickSignInAgeInput(entry),
      usageStatus: entry.usageStatus,
      // #6162 PR 2: only an entry that carries the hold key (M-1).
      ...(entry.refreshHoldCause !== undefined
        ? {
            refreshHold: pickRefreshHold(entry),
            ...holdLabelsFor(entry, responseLabels),
          }
        : {}),
    });
  }
  const labels =
    input.machines.length > 0
      ? input.machines
      : input.fallbackNode
        ? [input.fallbackNode.nodeLabel]
        : [];
  for (const label of labels) {
    const node =
      input.resolveLabel(label) ??
      (input.machines.length === 0 ? input.fallbackNode : undefined);
    if (node) {
      if (seenIds.has(node.nodeId) || readIds.has(node.nodeId)) continue;
      seenIds.add(node.nodeId);
      seenLabels.add(node.nodeLabel);
      items.push({
        nodeId: node.nodeId,
        nodeLabel: node.nodeLabel,
        ...input.describe(node.nodeId),
        needsRelogin: false,
      });
    } else if (!seenLabels.has(label)) {
      seenLabels.add(label);
      items.push({ nodeLabel: label, needsRelogin: false });
    }
  }
  return items;
}

export type AccountNodeRowProps = {
  items: AccountNodeItem[];
  accountUuid: string;
  /** Names the account in the set-default confirm. */
  accountLabel: string;
  provider: ProviderId;
  api: ApiClient | null;
  disableSetActive?: boolean;
  /** Whether a "set default" caption may render (default true). */
  canSetDefault?: boolean;
  /**
   * At the right end of the summary line (#7763: the card's Remove icon). It
   * stands there without nodes too, so it does not move or go missing while
   * their state loads or cannot be read.
   */
  trailing?: ReactNode;
};

/** One node of the account with its state at `now` (#6161 NP-1). */
export type AccountNodeMember = {
  item: AccountNodeItem;
  /** The node id, or the unresolved label. */
  key: string;
  state: MemberHealthState;
  /** Whole days left, for an ending node. */
  daysLeft?: number;
  ending: SignInEnding | null;
  /** For an `undated` node: whether its sign-in's age is unknown too (#7029). */
  undated?: UndatedFacts;
  /** For a node whose copy is past the grace period (#6162). */
  overdue?: OverdueFacts;
  /**
   * For a `deferred` node (#6162 PR 2): the hold, its words and its sentence,
   * and the hint keyed on its cause (#6997 PR 3, `heldSignInHint`).
   */
  hold?: HoldFacts;
  holdText?: string;
  holdTitle?: string;
  holdHint?: string;
  /**
   * For a `stalled` node a fault produced (#7206 R2): the fault its title
   * names after the sign-in action (`stalledFault`).
   */
  faultText?: string;
  /**
   * The tile's button opens the re-login for this node, and so does the pill's
   * tap unless the node is held (`tapOpensRelogin`, #6997 KD-P3-3 B).
   */
  canRelogin: boolean;
};

/**
 * A node's state for this account at `now`. A node the page has not read (a
 * `machines` label, or an unresolved one) is `unread`; a quarantined record is
 * `quarantined` even though it also needs a re-login; then re-login; then the
 * one warning-window rule (`computeSignInEnding`); then the `refreshing` time
 * limit (#6162: `deferred`, `stalled` or the neutral `overdue`), where an
 * unknown end date comes right after `stalled` (#7029: `undated`); else running.
 * `labelOf` maps a hold's holder node ids to their labels (M-12).
 */
export function accountNodeMember(
  item: AccountNodeItem,
  now: number,
  labelOf: (nodeId: string) => string | undefined = () => undefined
): AccountNodeMember {
  const key = item.nodeId ?? `label:${item.nodeLabel}`;
  if (!item.nodeId || (item.signIn === undefined && !item.needsRelogin)) {
    return { item, key, state: "unread", ending: null, canRelogin: false };
  }
  // The one state rule, shared with the node card's account row (#6884 R5).
  const s = signInMemberState(
    {
      signIn: item.signIn,
      needsRelogin: item.needsRelogin,
      usageStatus: item.usageStatus,
      expiresAt: item.signIn?.expiresAt,
      hold: item.refreshHold,
    },
    now
  );
  if (s.state === "deferred" && s.hold && s.overdue) {
    return {
      item,
      key,
      ...s,
      holdText: holdWords(s.hold, labelOf),
      holdTitle: deferredSentence(s.overdue, s.hold, labelOf, item.nodeLabel),
      holdHint: heldSignInHint(s.hold, labelOf),
    };
  }
  if (s.state === "stalled" && s.hold) {
    return { item, key, ...s, faultText: stalledFault(s.hold, labelOf) };
  }
  return { item, key, ...s };
}

/** A copy past the `refreshing` grace period (#6162): its words stay on the row. */
function isPastGrace(state: MemberHealthState): boolean {
  return state === "overdue" || state === "deferred" || state === "stalled";
}

/** The label the pill shows (the system casing rule), for tooltips. */
export function shownNodeLabel(item: AccountNodeItem): string {
  return item.isUiHost
    ? item.nodeLabel
    : displayNodeLabel(item.nodeLabel, { url: item.nodeUrl });
}

/** The members' shown labels, comma-separated (a count's tooltip). */
function nodeNames(members: AccountNodeMember[]): string {
  return members.map(m => shownNodeLabel(m.item)).join(", ");
}

/**
 * The pill's sentence for a node that needs attention or is past the grace
 * period, else undefined. A held node's adds its hint (#6997 R12), and its tap
 * suffix follows `tapOpensRelogin`, so a held pill never says "tap to sign in".
 * `namesTap` false: the sentence alone, for the word beside the pill, which
 * takes no tap (#7134).
 */
function pillTitle(
  member: AccountNodeMember,
  namesTap = true
): string | undefined {
  // The label as received, as the age token and R10's wording name it.
  const label = member.item.nodeLabel;
  const tap =
    namesTap && tapOpensRelogin(member) ? " · tap to sign in again" : "";
  switch (member.state) {
    case "relogin":
      return `Re-login required on ${label}${namesTap ? " · tap to log in there" : ""}`;
    case "due":
      return `Sign-in on ${label} reached its end date${tap}`;
    case "ending":
      return `Sign-in on ${label} ends in ${daysLeftPhrase(member.daysLeft ?? 0, member.ending?.estimated === true)}${tap}`;
    case "quarantined":
      return `Quarantined on ${label}: its login was shared with a host's ~/.claude, so Hapimatic holds it until a new sign-in${tap}`;
    case "undated":
      return `${undatedSentence(member.undated, label)}${tap}`;
    case "stalled":
      return member.overdue
        ? stalledSentence(member.overdue, label, member.faultText)
        : undefined;
    case "deferred":
      return member.holdTitle && member.holdHint
        ? `${member.holdTitle} · ${member.holdHint}`
        : member.holdTitle;
    case "overdue":
      return member.overdue
        ? overdueSentence(member.overdue, label)
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The node pill: its ring from its state (red re-login, amber ending or undated,
 * grey quarantined, mint default), and a tap that opens the re-login when the node
 * needs one (#6161 R10), else Node Health. A held node keeps Node Health; its
 * sign-in is the tile's button (#6997 KD-P3-3 B).
 */
function NodePill(props: {
  member: AccountNodeMember;
  accountUuid: string;
  isDefault: boolean;
}) {
  const { member, accountUuid, isDefault } = props;
  const { item } = member;
  if (!item.nodeId) {
    return (
      <span
        data-testid="account-node-unresolved"
        title={`${item.nodeLabel}: not a known node`}
        className="shrink-0 text-[length:var(--text-caption)] leading-tight text-[var(--app-hint)]"
      >
        {item.nodeLabel}
      </span>
    );
  }
  const nodeId = item.nodeId;
  // #7206 (R11, A8): the shared mapping, so a stalled pill is amber here too.
  const ring =
    attentionRingFor(member.state) ?? (isDefault ? "default" : undefined);
  return (
    <span className="inline-flex shrink-0 align-middle">
      <NodeBadge
        nodeId={nodeId}
        nodeLabel={item.nodeLabel}
        nodeUrl={item.nodeUrl}
        nodeStatus={item.nodeStatus}
        labelAsReceived={item.isUiHost === true}
        ring={ring}
        title={pillTitle(member)}
        onActivate={
          tapOpensRelogin(member)
            ? () =>
                requestRelogin({ provider: "anthropic", nodeId, accountUuid })
            : undefined
        }
      />
    </span>
  );
}

type RowContext = {
  accountUuid: string;
  accountLabel: string;
  provider: ProviderId;
  api: ApiClient | null;
  disableSetActive: boolean;
  canSetDefault: boolean;
};

/** Whether this account is the node's default (`set`, or `expired`). */
function useIsNodeDefault(ctx: RowContext, nodeId: string | undefined) {
  const scopedProvider =
    ctx.provider === "anthropic" ? undefined : ctx.provider;
  // The same per-node read as before #6161 NP-1 (disabled without a node id).
  const { account: active, status } = useNodeActiveAccount(
    ctx.api,
    nodeId ?? "",
    scopedProvider ? { provider: scopedProvider } : undefined
  );
  // The hook reports "expired" for an unrefreshable default; it is still THE
  // default (R7).
  return (
    active?.accountUuid === ctx.accountUuid &&
    (status === "set" || status === "expired")
  );
}

/**
 * One node's tile, its own rounded box. `wide` (`isWideMember`: a node that
 * needs attention, or a held one, #6997 PR 3): full width, with the pill, the
 * sign-in age token (the countdown while ending), the state (titled on a
 * past-grace tile, as in the grid), and "Sign in again" (R10; on a held tile
 * its title carries the hint). Otherwise a compact grid tile:
 * the pill and the token. Both keep R7: "default" on the node whose default
 * this account is, else "set default" (an online node, gated by
 * `canSetDefault` and `disableSetActive`, whatever its state, as before).
 */
function NodeTile(props: {
  member: AccountNodeMember;
  ctx: RowContext;
  wide: boolean;
}) {
  const { member, ctx, wide } = props;
  const { item } = member;
  const isDefault = useIsNodeDefault(ctx, item.nodeId);
  const scopedProvider =
    ctx.provider === "anthropic" ? undefined : ctx.provider;
  const { selectAccount, isPending } = useAccountActions(ctx.api, {
    nodeId: item.nodeId,
    nodeLabel: item.nodeLabel,
  });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const showSetDefault =
    item.nodeId != null &&
    !isDefault &&
    item.nodeStatus !== "offline" &&
    ctx.api != null &&
    ctx.canSetDefault &&
    !ctx.disableSetActive;
  const words = memberStateWords(member.state, member.overdue, member.holdText);
  return (
    <div
      data-testid={`account-node-${member.key}`}
      data-state={member.state}
      data-default={isDefault ? "true" : undefined}
      className={`flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--app-border)] ${
        wide ? "h-8 pl-1.5 pr-1" : "h-7 px-1.5"
      }`}
    >
      <NodePill
        member={member}
        accountUuid={ctx.accountUuid}
        isDefault={isDefault}
      />
      {member.state === "unread" ? (
        <span className="min-w-0 truncate text-[length:var(--text-caption-xs)] text-[var(--app-hint)]">
          not read
        </span>
      ) : (
        <SignInAgeToken
          entry={item.signIn}
          nodeLabel={item.nodeLabel}
          surface="node-row"
        />
      )}
      {wide ? (
        // #6997 F7: a wide held or stalled tile keeps its since-when title.
        <span
          data-testid="account-node-state-words"
          title={isPastGrace(member.state) ? pillTitle(member) : undefined}
          className={`min-w-0 flex-1 truncate text-[length:var(--text-caption-xs)] ${words.className}`}
        >
          <span className={words.phoneHidden ? "max-sm:hidden" : undefined}>
            {words.text}
          </span>
        </span>
      ) : isPastGrace(member.state) ? (
        // #6162: a past-grace copy stays in the grid, and its words and title
        // say why it is not "running" (held, not refreshing, not refreshed).
        <span
          data-testid="account-node-state-words"
          title={pillTitle(member)}
          className={`min-w-0 flex-1 truncate text-[length:var(--text-caption-xs)] ${words.className}`}
        >
          {words.text}
        </span>
      ) : null}
      {isDefault ? (
        <span
          data-testid="account-node-default"
          title={`${ctx.accountLabel} is the default account on ${shownNodeLabel(item)}`}
          className={`${wide ? "" : "ml-auto "}shrink-0 text-[length:var(--text-caption-xs)] leading-none text-[var(--app-accent)]`}
        >
          default
        </span>
      ) : showSetDefault ? (
        <>
          <Button
            type="button"
            variant="ghostStatic"
            size="bare"
            data-testid="account-node-set-default"
            onClick={e => {
              e.stopPropagation();
              setConfirmOpen(true);
            }}
            title="Set as Default Acct on Node"
            className={`${wide ? "" : "ml-auto "}shrink-0 text-[length:var(--text-caption-xs)] font-normal leading-none text-[var(--app-link)] hover:text-[var(--app-link)] hover:opacity-80`}
          >
            set default
          </Button>
          <ConfirmDialog
            isOpen={confirmOpen}
            onClose={() => setConfirmOpen(false)}
            title="Set active account?"
            description={`Make ${ctx.accountLabel} the active account for ${item.nodeLabel}. New sessions on this node will use it — your running sessions are not affected.`}
            confirmLabel="Set active"
            confirmingLabel="Setting…"
            onConfirm={async () => {
              if (scopedProvider) {
                await selectAccount(ctx.accountUuid, {
                  provider: scopedProvider,
                });
              } else {
                await selectAccount(ctx.accountUuid);
              }
            }}
            isPending={isPending}
          />
        </>
      ) : null}
      {wide && member.canRelogin && item.nodeId ? (
        <SignInAgainButton
          nodeId={item.nodeId}
          nodeLabel={shownNodeLabel(item)}
          accountUuid={ctx.accountUuid}
          accountLabel={ctx.accountLabel}
          // Keyed on the state: after #7206 a stalled member can carry a hold.
          hint={member.state === "deferred" ? member.holdHint : undefined}
          data-testid="account-node-sign-in-again"
        />
      ) : null}
    </div>
  );
}

/**
 * What a node past its end date (#7134), or with no known one (#7029), asks for:
 * its title and its button say so too.
 */
const SIGN_IN_AGAIN = "sign in again";

/** `SIGN_IN_AGAIN` for an undated member where the line has no room (#7029). */
export const SIGN_IN_SHORT = "sign in";

/**
 * #7134: the visible words of a card's only node in a state that needs a new
 * sign-in, so its ring and the alert icon are not the only sign. `wideRest` is
 * seen from 640 px up and read by a screen reader at every width. A state with
 * no entry shows no word here.
 */
const SIGN_IN_WORDS: Partial<
  Record<MemberHealthState, { text: string; wideRest?: string }>
> = {
  relogin: { text: "re-login", wideRest: " required" },
  due: { text: SIGN_IN_AGAIN },
  quarantined: { text: "quarantined" },
  undated: { text: SIGN_IN_AGAIN },
};

/**
 * The one-member summary: the node's pill (with its default ring), the word for
 * a needed sign-in, and the token. The word stands before the token because the
 * line fades at its right edge; from 640 px up it follows it, as on a tile.
 */
function SinglePill(props: { member: AccountNodeMember; ctx: RowContext }) {
  const { member, ctx } = props;
  const isDefault = useIsNodeDefault(ctx, member.item.nodeId);
  const signInWords = SIGN_IN_WORDS[member.state];
  return (
    <span className="inline-flex items-center gap-1.5 align-middle">
      <NodePill
        member={member}
        accountUuid={ctx.accountUuid}
        isDefault={isDefault}
      />
      {signInWords ? (
        <span
          data-testid="account-node-single-words"
          title={pillTitle(member, false)}
          className={`relative whitespace-nowrap sm:order-last ${memberStateWords(member.state).className}`}
        >
          {signInWords.text}
          {signInWords.wideRest ? (
            <span className="max-sm:sr-only">{signInWords.wideRest}</span>
          ) : null}
        </span>
      ) : null}
      {member.state === "unread" ? (
        <span className="text-[var(--app-hint)]">not read</span>
      ) : (
        <SignInAgeToken
          entry={member.item.signIn}
          nodeLabel={member.item.nodeLabel}
          surface="node-row"
        />
      )}
      {isPastGrace(member.state) ? (
        <span
          data-testid="account-node-single-words"
          title={pillTitle(member)}
          className={
            memberStateWords(member.state, member.overdue, member.holdText)
              .className
          }
        >
          {memberStateWords(member.state, member.overdue, member.holdText).text}
        </span>
      ) : null}
    </span>
  );
}

const PHONE_WORD_CLASS = {
  sm: { long: "max-sm:sr-only", short: "sm:hidden" },
  lg: { long: "max-lg:sr-only", short: "lg:hidden" },
  never: { long: "sr-only", short: undefined },
} as const;

/**
 * Words in two lengths, for a line with no room (#7134, #7029): below `from` the
 * eye reads `short`; a screen reader reads `long` at every width. This card's
 * line has room again from 640 px (`sm`), the node card's from 1024 px (`lg`),
 * because those cards stand in two columns from 640 px, and there behind a named
 * account at no width (`never`).
 */
export function PhoneWord(props: {
  long: string;
  short: string;
  from: keyof typeof PHONE_WORD_CLASS;
  className?: string;
}) {
  const { long, short, from, className } = props;
  return (
    <span
      className={`relative whitespace-nowrap${className ? ` ${className}` : ""}`}
    >
      <span className={PHONE_WORD_CLASS[from].long}>{long}</span>
      <span className={PHONE_WORD_CLASS[from].short} aria-hidden="true">
        {short}
      </span>
    </span>
  );
}

/** A state that asks "sign in again": its phone word behind another state. */
const PHONE_SHORT: Partial<Record<MemberHealthState, string>> = {
  due: "ended",
  undated: SIGN_IN_SHORT,
};

/**
 * The word after the one node a state names. A node past its end date shares
 * the `ending` bucket but says "sign in again" (#7134), as an undated one does
 * (#7029). `afterOther`: another state's count or node stands before it on the
 * line, which leaves a phone no room for those three words, so the eye reads
 * "ended" or "sign in" there (`PhoneWord`).
 */
function OneMemberWord(props: {
  bucket: MemberHealthBucket<AccountNodeMember>;
  afterOther: boolean;
}) {
  const { bucket, afterOther } = props;
  const color = MEMBER_BUCKET_TEXT_CLASS[bucket.key];
  const tone = `ml-1 ${color}`;
  const short = PHONE_SHORT[bucket.members[0].state];
  if (short === undefined) {
    return <span className={tone}>{bucket.one}</span>;
  }
  if (!afterOther) return <span className={tone}>{SIGN_IN_AGAIN}</span>;
  // #7029 (ruling X6): "sign in" is 1.4 px longer than "ended", which just fits
  // behind a count and a six-letter node name, so it stands 2 px closer there.
  const gap = short === SIGN_IN_SHORT ? "ml-0.5 sm:ml-1" : "ml-1";
  return (
    <PhoneWord
      long={SIGN_IN_AGAIN}
      short={short}
      from="sm"
      className={`${gap} ${color}`}
    />
  );
}

/**
 * The attention text: each state that needs attention, worst first — one node
 * as its pill and a word, more as a count with its names in a tooltip. With no
 * attention: "all running", or the running and not-read counts.
 */
function AttentionText(props: {
  members: AccountNodeMember[];
  ctx: RowContext;
}) {
  const { members, ctx } = props;
  if (members.length === 1) {
    return <SinglePill member={members[0]} ctx={ctx} />;
  }
  const attention = attentionBuckets(members);
  if (attention.length === 0) {
    const buckets = bucketMembers(members);
    if (buckets.length === 1 && buckets[0].key === "running") {
      return <span className="text-[var(--status-ok)]">all running</span>;
    }
    return (
      <>
        {buckets.map((b, i) => (
          <span key={b.key}>
            {i > 0 ? (
              <span className="mx-1 text-[var(--app-hint)]">·</span>
            ) : null}
            <span className={MEMBER_BUCKET_TEXT_CLASS[b.key]}>
              {b.members.length} {b.many}
            </span>
          </span>
        ))}
      </>
    );
  }
  return (
    <>
      {attention.map((b, i) => (
        <span key={b.key} data-testid={`account-node-summary-${b.key}`}>
          {i > 0 ? (
            <span className="mx-1 text-[var(--app-hint)]">·</span>
          ) : null}
          {b.members.length === 1 ? (
            <>
              <NodePill
                member={b.members[0]}
                accountUuid={ctx.accountUuid}
                isDefault={false}
              />
              <OneMemberWord bucket={b} afterOther={i > 0} />
            </>
          ) : (
            <HoverTooltipButton
              type="button"
              content={nodeNames(b.members)}
              aria-label={`${b.members.length} ${b.title}: ${nodeNames(b.members)}`}
              onClick={e => e.stopPropagation()}
              onPointerDown={e => e.stopPropagation()}
              className={`inline ${MEMBER_BUCKET_TEXT_CLASS[b.key]}`}
            >
              {b.members.length}{" "}
              {b.key === "undated" && i > 0 ? (
                <PhoneWord long={b.many} short={SIGN_IN_SHORT} from="sm" />
              ) : (
                b.many
              )}
            </HoverTooltipButton>
          )}
        </span>
      ))}
    </>
  );
}

export function AccountNodeRow(props: AccountNodeRowProps) {
  const {
    items,
    accountUuid,
    accountLabel,
    provider,
    api,
    disableSetActive = false,
    canSetDefault = true,
    trailing,
  } = props;
  const now = useMinuteNow();
  const [open, setOpen] = useState(false);
  if (items.length === 0) {
    return trailing ? (
      <div className="flex h-7 items-center justify-end">{trailing}</div>
    ) : null;
  }
  const ctx: RowContext = {
    accountUuid,
    accountLabel,
    provider,
    api,
    disableSetActive,
    canSetDefault,
  };
  // #6162 PR 2 (M-12): a hold names its holder nodes by label; #7206 R8: an
  // unreached peer too, from the response's labels when it holds no copy.
  const labelOf = itemsLabelOf(items);
  const members = sortWorstFirst(
    items.map(i => accountNodeMember(i, now, labelOf))
  );
  const nodesWord = members.length === 1 ? "node" : "nodes";
  const tipLines = memberHealthTooltipLines(
    members,
    m => shownNodeLabel(m.item),
    `${accountLabel} · ${members.length} ${nodesWord}`
  );
  // #6997 PR 3: a held node leaves the grid with the attention states, so its
  // "Sign in again" can render; worst first puts the attention states first.
  const wideMembers = members.filter(m => isWideMember(m));
  const gridMembers = members.filter(m => !isWideMember(m));
  return (
    <div data-testid="account-node-row" data-open={open ? "true" : "false"}>
      <div
        data-testid="account-node-summary"
        className="flex h-7 min-w-0 items-center gap-1.5"
      >
        <Button
          type="button"
          variant="ghostStatic"
          size="bare"
          data-testid="account-node-toggle"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} ${accountLabel}'s ${members.length} ${nodesWord}`}
          title={`${open ? "Hide" : "Show"} the ${nodesWord}`}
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
          data-testid="account-node-label"
          aria-hidden="true"
          className="shrink-0 text-[length:var(--text-caption)] leading-none text-[var(--app-hint)]"
        >
          Nodes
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
          aria-label={`${members.length} ${nodesWord}: ${tipLines.slice(1).join("; ")}`}
          data-testid="account-node-strip"
        />
        {/* As wide as its words, so the strip gets the rest (#8127). A chip the
            line cannot fit fades out at the edge instead of being cut. The side
            padding holds a pill's ring (2 px outside it) and the age token's
            touch area (4 px past its text), which are not cut text. */}
        <FadeTruncate
          data-testid="account-node-summary-text"
          className="block pl-0.5 pr-1 text-[length:var(--text-caption)] leading-7"
        >
          <AttentionText members={members} ctx={ctx} />
        </FadeTruncate>
        {trailing}
      </div>
      {open ? (
        <div
          data-testid="account-node-tiles"
          className="flex flex-col gap-1 pb-1 pt-0.5"
        >
          {wideMembers.map(m => (
            <NodeTile key={m.key} member={m} ctx={ctx} wide />
          ))}
          {gridMembers.length > 0 ? (
            <div
              data-testid="account-node-grid"
              className="grid grid-cols-[repeat(auto-fill,minmax(172px,1fr))] gap-1" /* design-tokens-allow: the running-tile column width (pattern C, #6161 NP-1): the widest pill + "29d left" or "not read" + "set default" (one column on a phone) */
            >
              {gridMembers.map(m => (
                <NodeTile key={m.key} member={m} ctx={ctx} wide={false} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
