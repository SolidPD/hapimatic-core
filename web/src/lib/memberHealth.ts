// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The member-health model behind the health strip (issue #6161, NP-1 / NP-2,
 * pattern C). A card lists an unbounded set of members (the nodes an account
 * is on; #6884 reuses it for the accounts on a node), and its summary is
 * bounded by the STATES, never by the member count: a state with one member
 * names it, a state with more shows a count, so 1 member and 25 members draw
 * the same one-line summary.
 *
 * Worst first: re-login, then stalled, then due, then ending (fewest days
 * first), then quarantined, then undated, then deferred, then overdue, then
 * running, then not read. `unread` is a member whose health this page has not
 * read (an offline node, or the read still loading): it is never painted as
 * running, because nothing says it runs. `undated` (#7029) is a sign-in whose
 * end date nobody knows: it works, but no warning can come before it ends, so
 * it asks for a new sign-in, which sets the date. It stands after quarantined,
 * whose sessions are refused. Past the `refreshing` grace period
 * (`classifyRefreshingState`, #6162) a copy is `deferred` when the node's idle
 * backstop holds it for a recorded cause (shown, never alarmed on; its tile
 * offers the in-app sign-in, #6997 PR 3), `stalled`
 * when nothing holds it or a fault has held it for an hour (#7206; an
 * attention state with a sign-in action, naming the fault), and the
 * neutral `overdue` when the node sends no hold facts (an older node, or an
 * instance that is not the machine rotator).
 *
 * Pure functions only, so the account card's node row (`AccountNodeRow`) and
 * the node card's account row (`NodeAccountRow`, #6884) share them: the
 * per-account state rule (`signInMemberState`) lives here ONCE, so the two
 * rows cannot disagree on a state.
 */
import {
  classifyRefreshingState,
  computeSignInEnding,
  resolveEntryDeadline,
  resolveEntrySignInTime,
  type AccountUsageStatus,
  type RefreshingStateInput,
  type SignInAgeInput,
  type SignInEnding,
} from "@hapi/protocol";
import type { HealthTone } from "@/components/ui/HealthStrip";
import type { AttentionRing } from "@/lib/attentionRing";

export type MemberHealthState =
  | "relogin"
  | "stalled"
  | "due"
  | "ending"
  | "quarantined"
  | "undated"
  | "deferred"
  | "overdue"
  | "running"
  | "unread";

/** Severity order, worst first. */
export const MEMBER_HEALTH_SEVERITY: Record<MemberHealthState, number> = {
  relogin: 0,
  stalled: 1,
  due: 2,
  ending: 3,
  quarantined: 4,
  undated: 5,
  deferred: 6,
  overdue: 7,
  running: 8,
  unread: 9,
};

/** The strip tone each state paints. */
export function memberHealthTone(state: MemberHealthState): HealthTone {
  switch (state) {
    case "relogin":
      return "hot";
    case "stalled":
    case "due":
    case "ending":
    case "undated":
      return "warn";
    case "quarantined":
    case "deferred":
    case "overdue":
      return "held";
    case "running":
      return "ok";
    case "unread":
      return "unknown";
  }
}

/**
 * A state that needs attention: shown in the summary text. Which members get a
 * wide tile is `isWideMember`, which also takes a held member (#6997 PR 3).
 */
export function isAttentionState(state: MemberHealthState): boolean {
  return (
    state === "relogin" ||
    state === "stalled" ||
    state === "due" ||
    state === "ending" ||
    state === "quarantined" ||
    state === "undated"
  );
}

/**
 * A member drawn as a full-width tile (#6997 PR 3, KD-P3-2): an attention
 * state, or a member with a sign-in action, because "Sign in again" renders
 * only on a wide tile, never in the grid. Today that is the attention states
 * plus `deferred` ("Held"), which stays out of the summary's attention text.
 */
export function isWideMember(m: {
  state: MemberHealthState;
  canRelogin: boolean;
}): boolean {
  return isAttentionState(m.state) || m.canRelogin;
}

/**
 * Whether a member's chip or pill tap opens the sign-in (#6997 PR 3, KD-P3-3
 * ruled B): a held member keeps today's tap (the node card's chip reveals its
 * sentence, the account card's pill opens Node Health), and signs in only
 * through its labelled "Sign in again" button.
 */
export function tapOpensRelogin(m: {
  state: MemberHealthState;
  canRelogin: boolean;
}): boolean {
  return m.canRelogin && m.state !== "deferred";
}

/** A hold's holder nodes by label: "ms2", "ms2, RP1", else "another node". */
function holderNames(
  holders: string[],
  labelOf: (nodeId: string) => string | undefined
): string {
  const names: string[] = [];
  let unnamed = 0;
  for (const id of holders) {
    const label = labelOf(id);
    if (label) names.push(label);
    else unnamed += 1;
  }
  if (unnamed === 1) names.push("another node");
  if (unnamed > 1) names.push(`${unnamed} other nodes`);
  return names.length > 0 ? names.join(", ") : "another node";
}

/** The `remote-session:` causes a sign-in here resolves (#6997 F5). */
const SIGN_IN_RESOLVES = new Set([
  "no-provenance",
  "copy-collision",
  "same-sign-in",
]);

/**
 * A held member's one hint line, keyed on its hold's cause (#6997 R12): what
 * the sign-in on its tile does for that cause, never presenting it as the cure
 * where it is not. This node is "this node" (its label is already in every
 * string the hint is joined to); a holder is named as `holdWords` names it.
 * The `remote-session:degraded` line names the peer this node could not reach
 * when the entry carries it (#7206 R13, the Lead PM's condition b), else no
 * node, and never presents the sign-in as the cure. A `degraded:` line names
 * each lost view in `holdCausePlain`'s words (#7206 R8).
 */
export function heldSignInHint(
  hold: HoldFacts,
  labelOf: (nodeId: string) => string | undefined
): string {
  const { cause } = hold;
  const renews =
    "a sign-in here renews this copy for some hours, then it is held again.";
  const unreadable =
    "This node cannot read its copy of this sign-in; signing in here rewrites it unless the file is missing or damaged.";
  if (cause.startsWith("remote-session:")) {
    const sub = cause.slice("remote-session:".length);
    if (SIGN_IN_RESOLVES.has(sub))
      return `Signing in here gives this node its own sign-in; it does not touch the sign-in on ${holderNames(hold.holders, labelOf)}.`;
    if (sub === "holder-uncovered")
      return `This node cannot check the sign-in in use on ${holderNames(hold.holders, labelOf)}; ${renews}`;
    if (sub === "switch-off")
      return `Cross-node refresh is switched off; ${renews}`;
    if (sub === "assess-error")
      return "This node's independence check is failing; a sign-in here does not fix the check.";
    if (sub === "degraded")
      return hold.unreached && hold.unreached.length > 0
        ? `This node cannot check with ${holderNames(hold.unreached, labelOf)} right now; a sign-in here does not change that.`
        : "This node cannot check with another node right now; a sign-in here does not change that.";
    if (sub === "local-unreadable") return unreadable;
  }
  if (cause === "local-unreadable") return unreadable;
  if (cause === "login-lock")
    return "This node cannot take this account's login lock right now; a sign-in here does not change that.";
  if (cause.startsWith("degraded")) {
    // #7206 R8 (fix round 1, finding B): each lost view in the words
    // holdCausePlain gives the tooltip, never a federation view the hold
    // may not have lost.
    const plain = holdCausePlain(cause);
    return `${plain.charAt(0).toUpperCase()}${plain.slice(1)} right now; a sign-in here does not change that.`;
  }
  if (cause === "lease-held")
    return "Another node holds the refresh lease; this copy refreshes when it is released.";
  if (cause === "local-session")
    return "A session on this node uses this sign-in and renews it when it is next used; a sign-in here is not needed for that.";
  if (cause === "sibling-instance")
    return "A session of another instance on this node uses this sign-in and renews it when it is next used; a sign-in here is not needed for that.";
  return "A sign-in here renews this node's copy for now.";
}

/**
 * A past-grace member's facts (#6162 R4; `overdue`, `deferred` and `stalled`):
 * when its token expired, and how long ago.
 */
export type OverdueFacts = { expiredAt: number; overdueMs: number };

/**
 * Why the backstop holds a `deferred` copy (#6162 PR 2), or what fault stalled
 * it (#7206): its cause and holder node ids, and for a `remote-session:degraded`
 * hold the ids of the peers this node could not reach, when the entry names any
 * (#7206 R13).
 */
export type HoldFacts = {
  cause: string;
  holders: string[];
  unreached?: string[];
};

/**
 * The hold facts an entry carries (#6162 PR 2, Task 11), with the run's start
 * (#7206 R4) and the unreached peers (#7206 R13), which the rule does not read.
 */
export type RefreshHoldInput = Pick<
  RefreshingStateInput,
  | "refreshHoldCause"
  | "refreshHoldHolders"
  | "refreshHoldSeenAt"
  | "refreshHoldSince"
> & { refreshHoldUnreached?: string[] };

/**
 * An entry's hold facts for the rule (#6162 PR 2). An entry with no
 * `refreshHoldCause` key (an older node, or an instance that is not the machine
 * rotator) gives none, so its copy stays the neutral `overdue` (M-1). #7206: the
 * start and the unreached peers are copied only when the entry has them, so an
 * older node's facts read exactly as before (a fault stays "Held").
 */
export function pickRefreshHold(entry: {
  refreshHoldCause?: string | null;
  refreshHoldHolders?: string[];
  refreshHoldSeenAt?: number | null;
  refreshHoldSince?: number | null;
  refreshHoldUnreached?: string[];
}): RefreshHoldInput {
  if (entry.refreshHoldCause === undefined) return {};
  return {
    refreshHoldCause: entry.refreshHoldCause,
    refreshHoldHolders: entry.refreshHoldHolders,
    refreshHoldSeenAt: entry.refreshHoldSeenAt,
    ...(entry.refreshHoldSince !== undefined
      ? { refreshHoldSince: entry.refreshHoldSince }
      : {}),
    ...(entry.refreshHoldUnreached !== undefined
      ? { refreshHoldUnreached: entry.refreshHoldUnreached }
      : {}),
  };
}

/**
 * What an `undated` sign-in lacks beside its end date (#7029): `ageUnknown` when
 * nobody knows when it was signed in either.
 */
export type UndatedFacts = { ageUnknown: boolean };

/**
 * Whether a sign-in's end date is unknown at `now` (#7029), so no warning can
 * come before it ends, and one new sign-in would set it. Null for a sign-in that
 * needs nothing: one with a known or estimated end (even when its age is
 * unknown, ruling Q1), and one a new sign-in would not change: not Anthropic
 * `oauth` (a Cloud VM's own sign-in included, ruling Q2), or on a node too old
 * to send the date facts (`unreported`). A refused or quarantined one has a
 * state of its own.
 */
export function undatedSignIn(
  signIn: SignInAgeInput,
  now: number
): UndatedFacts | null {
  if (signIn.provider !== "anthropic" || signIn.authKind !== "oauth")
    return null;
  if (signIn.unrefreshable || signIn.quarantined === true) return null;
  const end = resolveEntryDeadline(signIn, now);
  if (end.at !== null || end.source === "unreported") return null;
  return { ageUnknown: resolveEntrySignInTime(signIn, now).at === null };
}

/** A read member's state (never `unread`), with its window facts. */
export type SignInMemberState = {
  state: Exclude<MemberHealthState, "unread">;
  /** Whole days left, for a `due` or `ending` member. */
  daysLeft?: number;
  ending: SignInEnding | null;
  /** For an `undated` member only (#7029). */
  undated?: UndatedFacts;
  /** For an `overdue`, `deferred` or `stalled` member only. */
  overdue?: OverdueFacts;
  /**
   * For a `deferred` member (#6162 PR 2), or a `stalled` member a fault
   * produced (#7206 R1): its `cause` then names the fault.
   */
  hold?: HoldFacts;
  /**
   * Its tile's button may open the re-login, and its chip's tap unless it is
   * `deferred` (`tapOpensRelogin`). A `deferred` member offers it too, through
   * its button only (#6997 PR 3, HQ1).
   */
  canRelogin: boolean;
};

/**
 * One account's state on one node at `now` (#6161 NP-1; shared with #6884).
 * Order: a quarantined record is `quarantined` even though it also needs a
 * re-login (its re-login stays possible when `needsRelogin`); then re-login;
 * then the one warning-window rule (`computeSignInEnding`: `due` or `ending`),
 * which wins over the past-grace states because its consequence is bigger;
 * then the `refreshing` time limit (`classifyRefreshingState`, #6162: inside
 * the grace period it is still running; past it `deferred` for a current hold,
 * `stalled` with a re-login when nothing holds it or a fault has held it for
 * the fault limit (#7206 R1, carrying the fault as `hold`), the neutral
 * `overdue` when the entry sends no hold facts); else running. The caller
 * decides `unread` first (a member it has not read).
 *
 * A sign-in with no known end is `undated` (#7029, `undatedSignIn`), after
 * `stalled`, a present fault with the same button, and before `deferred` and
 * `overdue`: its consequence is bigger, and a held copy leaves and enters that
 * state at each token expiry, so the cue would blink.
 */
export function signInMemberState(
  input: {
    signIn: SignInAgeInput | undefined;
    needsRelogin: boolean;
    /** The copy's cached usage status (#6162). */
    usageStatus?: AccountUsageStatus | null;
    /** The copy's stored token expiry, epoch ms (#6162). */
    expiresAt?: number | null;
    /** The entry's hold facts (#6162 PR 2; `pickRefreshHold`). */
    hold?: RefreshHoldInput;
  },
  now: number
): SignInMemberState {
  const { signIn, needsRelogin } = input;
  if (signIn?.quarantined === true) {
    return {
      state: "quarantined",
      ending: null,
      canRelogin: needsRelogin,
    };
  }
  if (needsRelogin) {
    return { state: "relogin", ending: null, canRelogin: true };
  }
  const ending = signIn ? computeSignInEnding(signIn, now) : null;
  if (ending) {
    return {
      state: ending.state === "due" ? "due" : "ending",
      daysLeft: ending.daysLeft,
      ending,
      canRelogin: true,
    };
  }
  const refreshing = classifyRefreshingState(
    {
      usageStatus: input.usageStatus,
      expiresAt: input.expiresAt,
      ...input.hold,
    },
    now
  );
  const undated =
    signIn && refreshing?.state !== "stalled"
      ? undatedSignIn(signIn, now)
      : null;
  if (undated) {
    return { state: "undated", undated, ending: null, canRelogin: true };
  }
  if (refreshing && refreshing.state !== "transient") {
    const overdue = {
      expiredAt: refreshing.expiredAt,
      overdueMs: refreshing.overdueMs,
    };
    if (refreshing.state === "deferred") {
      return {
        state: "deferred",
        ending: null,
        overdue,
        hold: {
          cause: refreshing.cause,
          holders: refreshing.holders,
          // #7206 R13: only when the entry names the unreached peers.
          ...(input.hold?.refreshHoldUnreached !== undefined
            ? { unreached: input.hold.refreshHoldUnreached }
            : {}),
        },
        // #6997 PR 3 (HQ1): a held copy offers the standard in-app sign-in
        // (M-SIGNIN), the same offer a stalled copy has; it stays held, grey
        // and out of the summary's attention text.
        canRelogin: true,
      };
    }
    return {
      state: refreshing.state,
      ending: null,
      overdue,
      // #7206 R1: a stalled copy a fault produced carries the fault, so every
      // surface can name it.
      ...(refreshing.state === "stalled" && refreshing.cause !== undefined
        ? {
            hold: {
              cause: refreshing.cause,
              holders: refreshing.holders ?? [],
            },
          }
        : {}),
      // #6162 PR 2: nothing refreshes a stalled copy (nothing holds it, or a
      // fault has held it for the fault limit, #7206), so it offers the in-app
      // sign-in (M-SIGNIN); the neutral overdue offers nothing.
      canRelogin: refreshing.state === "stalled",
    };
  }
  return { state: "running", ending: null, canRelogin: false };
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * When an overdue token expired, in UTC (#6162): "04:40Z" on the same UTC day
 * as `now`, else "Nov 3 04:40Z".
 */
export function formatExpiredClock(expiredAt: number, now: number): string {
  const d = new Date(expiredAt);
  const n = new Date(now);
  const clock = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}Z`;
  const sameDay =
    d.getUTCFullYear() === n.getUTCFullYear() &&
    d.getUTCMonth() === n.getUTCMonth() &&
    d.getUTCDate() === n.getUTCDate();
  return sameDay
    ? clock
    : `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${clock}`;
}

/** How long ago, compact (#6162): "45 min" under an hour, "18 h" under two days, else "23 d". */
export function formatOverdueAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/** The overdue tile's words (#6162): "not refreshed · 18 h". */
export function overdueWords(overdue: OverdueFacts): string {
  return `not refreshed · ${formatOverdueAge(overdue.overdueMs)}`;
}

/**
 * Since when, for the overdue sentences (#6162): "since 04:40Z (18 h ago)".
 * The facts carry their own clock (`expiredAt + overdueMs` is the `now` they
 * were classified at).
 */
export function overduePhrase(overdue: OverdueFacts): string {
  const now = overdue.expiredAt + overdue.overdueMs;
  return `since ${formatExpiredClock(overdue.expiredAt, now)} (${formatOverdueAge(overdue.overdueMs)} ago)`;
}

/**
 * The overdue sentence (#6162 R4), for a tile's tooltip and a pill's title:
 * "Not refreshed on RP2 since 04:40Z (18 h ago)".
 */
export function overdueSentence(
  overdue: OverdueFacts,
  nodeLabel: string
): string {
  return `Not refreshed on ${nodeLabel} ${overduePhrase(overdue)}`;
}

/** How long ago, with the clock: "since 04:40Z (18 h)" (#6162 PR 2). */
function sinceClock(overdue: OverdueFacts): string {
  const now = overdue.expiredAt + overdue.overdueMs;
  return `since ${formatExpiredClock(overdue.expiredAt, now)} (${formatOverdueAge(overdue.overdueMs)})`;
}

/** The stalled tile's words (#6162 PR 2): "not refreshing · 18 h". */
export function stalledWords(overdue: OverdueFacts): string {
  return `not refreshing · ${formatOverdueAge(overdue.overdueMs)}`;
}

/**
 * The stalled sentence (#6162 PR 2): "Not refreshing on RP2 since 04:40Z
 * (18 h); sign in again if it stays". No notification is sent (D3). A stalled
 * copy a fault produced (#7206) adds its fault AFTER the action, so the action
 * survives truncation on a 393 px phone: "...; sign in again if it stays
 * (this node's independence check is failing)".
 */
export function stalledSentence(
  overdue: OverdueFacts,
  nodeLabel?: string,
  fault?: string
): string {
  const lead = nodeLabel ? `Not refreshing on ${nodeLabel}` : "Not refreshing";
  const base = `${lead} ${sinceClock(overdue)}; sign in again if it stays`;
  return fault ? `${base} (${fault})` : base;
}

/** A remote-session verdict cause (#6997), in plain words for a tooltip. */
const REMOTE_CAUSE_WORDS: Record<string, string> = {
  "no-provenance": "cannot confirm the two sign-in chains are independent",
  "copy-collision": "the same copy is on another node",
  "same-sign-in": "the same sign-in is in use on another node",
  "holder-uncovered": "a node holding it could not be checked",
  "local-unreadable": "this node's copy cannot be read",
  "assess-error": "this node's independence check is failing",
  "switch-off": "cross-node refresh is switched off",
};

/**
 * The views a degraded pass lost (#7206 M2), keyed by the axis names the
 * backstop writes (`DEGRADED_HOLD_AXES`): a short phrase for the tile and the
 * detail for the tooltip. An axis this version does not know reads as a view.
 */
const DEGRADED_AXIS_WORDS: Record<string, { short: string; detail: string }> = {
  federation: {
    short: "no federation view",
    detail: "cannot see its federation sessions",
  },
  local: { short: "no local view", detail: "cannot see its own sessions" },
  "machine-wide /proc": {
    short: "no process list",
    detail: "cannot list its processes",
  },
};
const UNKNOWN_AXIS_WORDS = {
  short: "a view is missing",
  detail: "cannot read one of its views",
};

/** A `degraded:` cause's axes, as the backstop joins them with "+". */
function degradedAxisWords(
  cause: string
): Array<{ short: string; detail: string }> {
  const axes = cause.startsWith("degraded:")
    ? cause
        .slice("degraded:".length)
        .split("+")
        .filter(a => a.length > 0)
    : [];
  return axes.length > 0
    ? axes.map(a => DEGRADED_AXIS_WORDS[a] ?? UNKNOWN_AXIS_WORDS)
    : [UNKNOWN_AXIS_WORDS];
}

/** "a", "a and b", "a, b and c". */
function joinPhrases(parts: string[]): string {
  const unique = [...new Set(parts)];
  if (unique.length <= 1) return unique.join("");
  return `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
}

/**
 * A hold's short words (#6162 PR 2, Task 12), with holder ids shown as node
 * labels (M-12): "in use on ms2", "held by a session here; refreshes when
 * used", "a sibling instance's session holds it", "no federation view". A
 * holder whose label the surface does not have reads "another node" ("2 other
 * nodes" for two), never its raw id (ruling NA-6162). This is VISIBLE tile text
 * (#7206 M2), so a degraded view reads one short phrase per axis and a count
 * for a combination ("2 views missing"), each within 28 characters.
 */
export function holdWords(
  hold: HoldFacts,
  labelOf: (nodeId: string) => string | undefined
): string {
  const { cause } = hold;
  if (cause.startsWith("remote-session"))
    return `in use on ${holderNames(hold.holders, labelOf)}`;
  if (cause === "local-session")
    return "held by a session here; refreshes when used";
  if (cause === "sibling-instance")
    return "a sibling instance's session holds it";
  if (cause.startsWith("degraded")) {
    const axes = degradedAxisWords(cause);
    return axes.length === 1 ? axes[0].short : `${axes.length} views missing`;
  }
  if (cause === "local-unreadable")
    return "held: this node's copy is unreadable";
  if (cause === "login-lock") return "held: its login lock is taken";
  if (cause === "lease-held") return "another node holds the lease";
  return "held";
}

/**
 * A hold's cause in plain words, for the tooltip (#6162 PR 2). A
 * `remote-session:degraded` hold (#7206 R13, A6-3 b) says this node cannot
 * check with the peers in `unreachedLabels` (named as `holderNames` names
 * them), or, with none known, that its check with the other nodes did not
 * finish; it never says a sign-in cures it. A cause this version does not know
 * reads a readable fallback, never the raw string.
 */
export function holdCausePlain(
  cause: string,
  unreachedLabels?: string
): string {
  if (cause.startsWith("remote-session")) {
    const sub = cause.slice("remote-session:".length);
    if (sub === "degraded")
      return unreachedLabels
        ? `this node cannot check with ${unreachedLabels} right now`
        : "this node could not finish its check with the other nodes";
    return REMOTE_CAUSE_WORDS[sub] ?? "a session on another node uses it";
  }
  if (cause === "local-session") return "a live session on this node uses it";
  if (cause === "sibling-instance")
    return "a session of another instance on this node uses it";
  if (cause.startsWith("degraded"))
    return `this node ${joinPhrases(degradedAxisWords(cause).map(a => a.detail))}`;
  if (cause === "local-unreadable") return "this node's copy cannot be read";
  if (cause === "login-lock")
    return "this account's login lock cannot be taken on this node";
  if (cause === "lease-held") return "another node holds the refresh lease";
  return "a hold this version does not recognize";
}

/** `holdCausePlain` for a hold, its unreached peers named by label (#7206 R13). */
export function holdPlain(
  hold: HoldFacts,
  labelOf: (nodeId: string) => string | undefined
): string {
  return holdCausePlain(
    hold.cause,
    hold.unreached && hold.unreached.length > 0
      ? holderNames(hold.unreached, labelOf)
      : undefined
  );
}

/**
 * The fault a stalled copy names (#7206 R2), or undefined for a cause that is
 * not a fault: "this node's independence check is failing", "this node's copy
 * cannot be read", or this node's lost views. A degraded view says "for over an
 * hour", because its Held hint said a sign-in does not change it, and only the
 * hour that passed makes the sign-in the next step.
 */
export function faultPhrase(cause: string): string | undefined {
  if (cause === "remote-session:assess-error")
    return "this node's independence check is failing";
  if (
    cause === "local-unreadable" ||
    cause === "remote-session:local-unreadable"
  )
    return "this node's copy cannot be read";
  if (cause === "login-lock") return holdCausePlain(cause);
  if (cause.startsWith("degraded"))
    return `${holdCausePlain(cause)} for over an hour`;
  return undefined;
}

/**
 * A stalled member's fault for `stalledSentence` (#7206 R2): its fault phrase,
 * and for a `remote-session:` fault the holder too ("...; in use on ms2"), or
 * undefined when nothing but the clock stalled it.
 */
export function stalledFault(
  hold: HoldFacts | undefined,
  labelOf: (nodeId: string) => string | undefined
): string | undefined {
  const fault = hold ? faultPhrase(hold.cause) : undefined;
  if (!hold || !fault) return undefined;
  return hold.cause.startsWith("remote-session:") && hold.holders.length > 0
    ? `${fault}; ${holdWords(hold, labelOf)}`
    : fault;
}

/**
 * The deferred sentence (#6162 PR 2): "Held on RP2 since 04:40Z (18 h ago):
 * in use on ms2 (cannot confirm the two sign-in chains are independent)".
 */
export function deferredSentence(
  overdue: OverdueFacts,
  hold: HoldFacts,
  labelOf: (nodeId: string) => string | undefined,
  nodeLabel: string
): string {
  return `Held on ${nodeLabel} ${overduePhrase(overdue)}: ${holdWords(hold, labelOf)} (${holdPlain(hold, labelOf)})`;
}

/**
 * What an undated sign-in lacks, and what sets it (#7029): the one wording the
 * account card's sentence (`undatedSentence`) and the node card's share.
 */
export function undatedPhrase(undated: UndatedFacts | undefined): string {
  return undated?.ageUnknown
    ? "has no known age or end date; one new sign-in sets both"
    : "has no known end date; a new sign-in sets it";
}

/**
 * The undated sentence (#7029): "Sign-in on RP2 has no known end date; a new
 * sign-in sets it".
 */
export function undatedSentence(
  undated: UndatedFacts | undefined,
  nodeLabel: string
): string {
  return `Sign-in on ${nodeLabel} ${undatedPhrase(undated)}`;
}

/**
 * A member's attention ring (#7206 R11, ruling A8): red for re-login, amber for
 * stalled, due, ending and undated, grey for quarantined, else none. ONE mapping
 * for the account card's node pill and the node card's account chip, so the two
 * cannot drift; each row adds its own "default" ring.
 */
export function attentionRingFor(
  state: MemberHealthState
): AttentionRing | undefined {
  switch (state) {
    case "relogin":
      return "alert";
    case "stalled":
    case "due":
    case "ending":
    case "undated":
      return "warn";
    case "quarantined":
      return "held";
    default:
      return undefined;
  }
}

/**
 * A tile's state words. For re-login, due and ending they repeat the token
 * ("died 30d", "due", "2d left") and the ring, so a phone hides them
 * (`phoneHidden`) to keep the tile's controls on the line; "quarantined"
 * and "end unknown" (#7029) always show, because their token is only an age, and
 * so does "not refreshed" (#6162), with how long ago when the member's `overdue`
 * facts are passed.
 * Every state has its own case: a state that fell through to "running" would
 * paint a stale copy as healthy (the #6884 trap #6162 closes).
 */
export function memberStateWords(
  state: MemberHealthState,
  overdue?: OverdueFacts,
  /** A `deferred` member's hold words (`holdWords`, #6162 PR 2). */
  deferredText?: string
): {
  text: string;
  className: string;
  phoneHidden: boolean;
} {
  switch (state) {
    case "relogin":
      return {
        text: "re-login required",
        className: "text-[var(--status-hot)]",
        phoneHidden: true,
      };
    case "stalled":
      return {
        text: overdue ? stalledWords(overdue) : "not refreshing",
        className: "text-[var(--status-warn)]",
        phoneHidden: false,
      };
    case "due":
      return {
        text: "reached its end date",
        className: "text-[var(--status-warn)]",
        phoneHidden: true,
      };
    case "ending":
      return {
        text: "ending soon",
        className: "text-[var(--status-warn)]",
        phoneHidden: true,
      };
    case "quarantined":
      return {
        text: "quarantined",
        className: "text-[var(--app-hint)]",
        phoneHidden: false,
      };
    case "undated":
      return {
        text: "end unknown",
        className: "text-[var(--status-warn)]",
        phoneHidden: false,
      };
    case "deferred":
      return {
        text: deferredText ?? "held",
        className: "text-[var(--app-hint)]",
        phoneHidden: false,
      };
    case "overdue":
      return {
        text: overdue ? overdueWords(overdue) : "not refreshed",
        className: "text-[var(--app-hint)]",
        phoneHidden: false,
      };
    case "unread":
      return {
        text: "not read",
        className: "text-[var(--app-hint)]",
        phoneHidden: false,
      };
    case "running":
      return {
        text: "running",
        className: "text-[var(--app-hint)]",
        phoneHidden: false,
      };
  }
}

/** The minimum a member carries for the model. */
export type HealthMember = {
  state: MemberHealthState;
  /** Whole days left, for an `ending` member (fewest first). */
  daysLeft?: number;
};

/** Members sorted worst first; ties keep their input order. */
export function sortWorstFirst<T extends HealthMember>(members: T[]): T[] {
  return members
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const s =
        MEMBER_HEALTH_SEVERITY[a.m.state] - MEMBER_HEALTH_SEVERITY[b.m.state];
      if (s !== 0) return s;
      if (a.m.state === "ending") {
        const d = (a.m.daysLeft ?? 0) - (b.m.daysLeft ?? 0);
        if (d !== 0) return d;
      }
      return a.i - b.i;
    })
    .map(x => x.m);
}

export type MemberHealthBucketKey =
  | "relogin"
  | "stalled"
  | "ending"
  | "quarantined"
  | "undated"
  | "deferred"
  | "overdue"
  | "running"
  | "unread";

/** One summary bucket: its states and its members, worst first. */
export type MemberHealthBucket<T> = {
  key: MemberHealthBucketKey;
  /** The word after a single member's chip ("re-login", "ending", …). */
  one: string;
  /** The word after a count ("2 ending", …). */
  many: string;
  /** The tooltip heading for the bucket. */
  title: string;
  members: T[];
};

const BUCKETS: {
  key: MemberHealthBucketKey;
  states: MemberHealthState[];
  one: string;
  many: string;
  title: string;
}[] = [
  {
    key: "relogin",
    states: ["relogin"],
    one: "re-login",
    many: "re-login",
    title: "re-login required",
  },
  {
    // #6162 PR 2: nothing holds it and nothing will refresh it.
    key: "stalled",
    states: ["stalled"],
    one: "not refreshing",
    many: "not refreshing",
    title: "not refreshing",
  },
  {
    key: "ending",
    states: ["due", "ending"],
    one: "ending",
    many: "ending",
    title: "ending soon",
  },
  {
    key: "quarantined",
    states: ["quarantined"],
    one: "quarantined",
    many: "quarantined",
    title: "quarantined",
  },
  {
    // #7029: the line follows this array, so its place is after quarantined.
    // The title is what a count's name and the strip say, so it asks too.
    key: "undated",
    states: ["undated"],
    one: "sign in again",
    many: "to sign in again",
    title: "to sign in again, end unknown",
  },
  {
    // #6162 PR 2: the backstop holds it for a recorded cause.
    key: "deferred",
    states: ["deferred"],
    one: "held",
    many: "held",
    title: "held",
  },
  {
    // #6162: never dropped and never counted as running (the #6884 trap).
    key: "overdue",
    states: ["overdue"],
    one: "not refreshed",
    many: "not refreshed",
    title: "not refreshed",
  },
  {
    key: "running",
    states: ["running"],
    one: "running",
    many: "running",
    title: "running",
  },
  {
    key: "unread",
    states: ["unread"],
    one: "not read",
    many: "not read",
    title: "not read",
  },
];

/** The non-empty buckets, worst first, each with its members worst first. */
export function bucketMembers<T extends HealthMember>(
  members: T[]
): MemberHealthBucket<T>[] {
  const sorted = sortWorstFirst(members);
  return BUCKETS.map(b => ({
    key: b.key,
    one: b.one,
    many: b.many,
    title: b.title,
    members: sorted.filter(m => b.states.includes(m.state)),
  })).filter(b => b.members.length > 0);
}

/** The summary text colour of each bucket's word or count. */
export const MEMBER_BUCKET_TEXT_CLASS: Record<MemberHealthBucketKey, string> = {
  relogin: "text-[var(--status-hot)]",
  stalled: "text-[var(--status-warn)]",
  ending: "text-[var(--status-warn)]",
  quarantined: "text-[var(--app-hint)]",
  undated: "text-[var(--status-warn)]",
  deferred: "text-[var(--app-hint)]",
  overdue: "text-[var(--app-hint)]",
  running: "text-[var(--app-hint)]",
  unread: "text-[var(--app-hint)]",
};

/**
 * The buckets that need attention (re-login, stalled, ending, quarantined,
 * undated). `deferred` and the neutral `overdue` (#6162) are deliberately not: a
 * copy held for a recorded cause, or one whose node sends no hold facts, is
 * shown, not alarmed on (R9); of the past-grace states only `stalled` alerts, and
 * it sends nothing (D3).
 */
export function attentionBuckets<T extends HealthMember>(
  members: T[]
): MemberHealthBucket<T>[] {
  return bucketMembers(members).filter(
    b =>
      b.key === "relogin" ||
      b.key === "stalled" ||
      b.key === "ending" ||
      b.key === "quarantined" ||
      b.key === "undated"
  );
}

/** At most this many names per tooltip line, then "+N". */
const NAMES_PER_LINE = 4;

/**
 * The summary's tooltip: one heading line, then one line per bucket, so the
 * tooltip is bounded by the states too ("2 ending: RP2, SP7").
 */
export function memberHealthTooltipLines<T extends HealthMember>(
  members: T[],
  nameOf: (member: T) => string,
  heading: string
): string[] {
  const lines = [heading];
  for (const b of bucketMembers(members)) {
    const n = b.members.length;
    if (b.key === "running" || b.key === "unread") {
      lines.push(`${n} ${b.title}`);
      continue;
    }
    const names = b.members.slice(0, NAMES_PER_LINE).map(nameOf).join(", ");
    const more = n > NAMES_PER_LINE ? ` +${n - NAMES_PER_LINE}` : "";
    lines.push(`${n} ${b.title}: ${names}${more}`);
  }
  return lines;
}
