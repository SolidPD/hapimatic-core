// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The member-health model behind the health strip (issue #6161, NP-1 / NP-2,
 * pattern C). A card lists an unbounded set of members (the nodes an account
 * is on; #6884 reuses it for the accounts on a node), and its summary is
 * bounded by the STATES, never by the member count: a state with one member
 * names it, a state with more shows a count, so 1 member and 25 members draw
 * the same one-line summary.
 *
 * Worst first: re-login, then due, then ending (fewest days first), then
 * quarantined, then overdue, then running, then not read. `unread` is a member
 * whose health this page has not read (an offline node, or the read still
 * loading): it is never painted as running, because nothing says it runs.
 * `overdue` (#6162 R4) is a copy that has read `refreshing` past the grace
 * period (`classifyRefreshingState`): not an alarm, but never "running" either,
 * because nothing has rotated it.
 *
 * Pure functions only, so the account card's node row (`AccountNodeRow`) and
 * the node card's account row (`NodeAccountRow`, #6884) share them: the
 * per-account state rule (`signInMemberState`) lives here ONCE, so the two
 * rows cannot disagree on a state.
 */
import {
  classifyRefreshingState,
  computeSignInEnding,
  type AccountUsageStatus,
  type SignInAgeInput,
  type SignInEnding,
} from "@hapi/protocol";
import type { HealthTone } from "@/components/ui/HealthStrip";

export type MemberHealthState =
  | "relogin"
  | "due"
  | "ending"
  | "quarantined"
  | "overdue"
  | "running"
  | "unread";

/** Severity order, worst first. */
export const MEMBER_HEALTH_SEVERITY: Record<MemberHealthState, number> = {
  relogin: 0,
  due: 1,
  ending: 2,
  quarantined: 3,
  overdue: 4,
  running: 5,
  unread: 6,
};

/** The strip tone each state paints. */
export function memberHealthTone(state: MemberHealthState): HealthTone {
  switch (state) {
    case "relogin":
      return "hot";
    case "due":
    case "ending":
      return "warn";
    case "quarantined":
    case "overdue":
      return "held";
    case "running":
      return "ok";
    case "unread":
      return "unknown";
  }
}

/** A state that needs attention: shown in the summary text, and as a wide tile. */
export function isAttentionState(state: MemberHealthState): boolean {
  return (
    state === "relogin" ||
    state === "due" ||
    state === "ending" ||
    state === "quarantined"
  );
}

/** An `overdue` member's facts (#6162 R4): when its token expired, and how long ago. */
export type OverdueFacts = { expiredAt: number; overdueMs: number };

/** A read member's state (never `unread`), with its window facts. */
export type SignInMemberState = {
  state: Exclude<MemberHealthState, "unread">;
  /** Whole days left, for a `due` or `ending` member. */
  daysLeft?: number;
  ending: SignInEnding | null;
  /** For an `overdue` member only. */
  overdue?: OverdueFacts;
  /** Its chip's tap and its tile's button may open the re-login. */
  canRelogin: boolean;
};

/**
 * One account's state on one node at `now` (#6161 NP-1; shared with #6884).
 * Order: a quarantined record is `quarantined` even though it also needs a
 * re-login (its re-login stays possible when `needsRelogin`); then re-login;
 * then the one warning-window rule (`computeSignInEnding`: `due` or `ending`),
 * which wins over `overdue` because its consequence is bigger; then the
 * `refreshing` time limit (`classifyRefreshingState`, #6162: past the grace
 * period it is `overdue`, inside it still running); else running. The caller
 * decides `unread` first (a member it has not read).
 */
export function signInMemberState(
  input: {
    signIn: SignInAgeInput | undefined;
    needsRelogin: boolean;
    /** The copy's cached usage status (#6162). */
    usageStatus?: AccountUsageStatus | null;
    /** The copy's stored token expiry, epoch ms (#6162). */
    expiresAt?: number | null;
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
    { usageStatus: input.usageStatus, expiresAt: input.expiresAt },
    now
  );
  if (refreshing?.state === "overdue") {
    return {
      state: "overdue",
      ending: null,
      overdue: {
        expiredAt: refreshing.expiredAt,
        overdueMs: refreshing.overdueMs,
      },
      canRelogin: false,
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

/**
 * A tile's state words. For re-login, due and ending they repeat the token
 * ("died 30d", "due", "2d left") and the ring, so a phone hides them
 * (`phoneHidden`) to keep the tile's controls on the line; "quarantined"
 * always shows, because its token is only an age, and so does "not refreshed"
 * (#6162), with how long ago when the member's `overdue` facts are passed.
 * Every state has its own case: a state that fell through to "running" would
 * paint a stale copy as healthy (the #6884 trap #6162 closes).
 */
export function memberStateWords(
  state: MemberHealthState,
  overdue?: OverdueFacts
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
  | "ending"
  | "quarantined"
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
  ending: "text-[var(--status-warn)]",
  quarantined: "text-[var(--app-hint)]",
  overdue: "text-[var(--app-hint)]",
  running: "text-[var(--app-hint)]",
  unread: "text-[var(--app-hint)]",
};

/**
 * The buckets that need attention (re-login, ending, quarantined). `overdue`
 * (#6162) is deliberately not one: a copy past the grace period is shown, not
 * alarmed on (R9); PR 2 of #6162 alerts only on `stalled`.
 */
export function attentionBuckets<T extends HealthMember>(
  members: T[]
): MemberHealthBucket<T>[] {
  return bucketMembers(members).filter(
    b => b.key === "relogin" || b.key === "ending" || b.key === "quarantined"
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
