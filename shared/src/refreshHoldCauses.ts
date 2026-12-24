// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7206 (R3): the ONE table of the idle backstop's hold causes, and the
 * kind of each. #6162 PR 2 wrote the cause strings as bare literals on both
 * sides of the wire (its reflector record R-6); this module builds every string
 * the backstop writes and classes each one, and the cli writers, the shared
 * rule and the web words all read it.
 *
 * Two kinds, decided by whose failure it is (KD-2):
 *
 * - `deliberate`: something is holding the copy on purpose: a live session on
 *   another node, a sibling instance, a local session, another node's refresh
 *   lease, or a peer this node could not reach for its independence check
 *   (`remote-session:degraded`, ruling A6-3). The copy reads "Held" for as long
 *   as the hold lasts, as #6162 PR 2 shipped it.
 * - `fault`: this node cannot do its own job: its own view is degraded, its own
 *   copy cannot be read, or its own independence check threw. After
 *   {@link FAULT_HOLD_LIMIT_MS} the copy reads "not refreshing" instead
 *   (`classifyRefreshingState`).
 *
 * An unknown cause (one a newer node writes and an older bundle reads) is
 * deliberate, which keeps the 1.6.4 reading instead of risking a false alarm on
 * a genuine hold (KD-10). Inside one build the typed records below make an
 * unclassed remote-session sub-cause or degraded axis a typecheck failure.
 *
 * Plain strings throughout, never a `z.enum`, so a new cause from a newer node
 * never fails a parse (#5420).
 */
import { scrubSecretTokens } from "./sentryScrub";

/** The prefix of every remote-session skip's cause. */
export const REMOTE_SESSION_HOLD_PREFIX = "remote-session:";
/** The prefix of every degraded-view skip's cause. */
export const DEGRADED_HOLD_PREFIX = "degraded:";
/** This node's own copy cannot be read (the simple assessor's skip). */
export const LOCAL_UNREADABLE_HOLD = "local-unreadable";
/**
 * A rotation could not take the account's login lock (#7554): Claude Code, Hapimatic
 * itself or a folder without permission is in the way.
 */
export const LOGIN_LOCK_HOLD = "login-lock";
/** Another instance's session on this machine holds the account. */
export const SIBLING_INSTANCE_HOLD = "sibling-instance";
/** Rotate-anyway is off and a local session holds the account. */
export const LOCAL_SESSION_HOLD = "local-session";
/** Another node holds the family's refresh lease. */
export const LEASE_HELD_HOLD = "lease-held";

/** The views a degraded pass can lose, in the order the service lists them. */
export const DEGRADED_HOLD_AXES = [
  "federation",
  "local",
  "machine-wide /proc",
] as const;
export type DegradedAxis = (typeof DEGRADED_HOLD_AXES)[number];

export type HoldKind = "deliberate" | "fault";

/**
 * The kind of each remote-session sub-cause. `switch-off` is the gate-off skip
 * (no verdict); the rest are #6997's verdict causes. The cli asserts this record
 * against its `ChainVerdictCause` union, so a cause added there fails typecheck
 * until it is classed here.
 */
export const REMOTE_SESSION_CAUSE_KINDS = {
  "switch-off": "deliberate",
  "copy-collision": "deliberate",
  "same-sign-in": "deliberate",
  "holder-uncovered": "deliberate",
  "no-provenance": "deliberate",
  degraded: "deliberate",
  "assess-error": "fault",
  "local-unreadable": "fault",
} as const satisfies Record<string, HoldKind>;
export type RemoteSessionSubCause = keyof typeof REMOTE_SESSION_CAUSE_KINDS;

/**
 * KD-3: a fault hold reads "not refreshing" once this long has passed since the
 * first fault hold of its run (`since`). The backstop runs every 60 s and
 * re-probes a failed check every pass, so a transient fault clears in minutes;
 * an hour is about 60 failing passes and equal to the hold's refresh interval.
 */
export const FAULT_HOLD_LIMIT_MS = 60 * 60_000;

/** The cause of a remote-session skip; an absent cause is the gate-off skip. */
export function remoteSessionHoldCause(
  cause: string | null | undefined
): string {
  return `${REMOTE_SESSION_HOLD_PREFIX}${cause ?? "switch-off"}`;
}

/** The cause of a degraded-view skip, naming each axis the pass lost. */
export function degradedHoldCause(axes: readonly string[]): string {
  return `${DEGRADED_HOLD_PREFIX}${axes.join("+")}`;
}

/**
 * The kind of a hold cause. A fault is any `degraded:` cause, the bare
 * `local-unreadable` or `login-lock`, or a remote-session sub-cause the record marks fault;
 * everything else, an unknown string included, is deliberate.
 */
export function holdCauseKind(cause: string): HoldKind {
  if (cause.startsWith(DEGRADED_HOLD_PREFIX)) return "fault";
  if (cause === LOCAL_UNREADABLE_HOLD || cause === LOGIN_LOCK_HOLD) {
    return "fault";
  }
  if (cause.startsWith(REMOTE_SESSION_HOLD_PREFIX)) {
    const sub = cause.slice(REMOTE_SESSION_HOLD_PREFIX.length);
    // Object.hasOwn, so "remote-session:constructor" cannot hit the prototype.
    if (Object.hasOwn(REMOTE_SESSION_CAUSE_KINDS, sub)) {
      return REMOTE_SESSION_CAUSE_KINDS[sub as RemoteSessionSubCause];
    }
  }
  return "deliberate";
}

/** The longest error detail a fault line or row carries. */
const ERROR_DETAIL_MAX = 200;

/**
 * A run of 40 or more characters of the full base64 and base64url set (hex
 * included): a bare token that `scrubSecretTokens` (which also feeds Sentry)
 * leaves in place. `/` is IN the run, because a standard base64 secret carries
 * one about every 64 characters (ruling NE-7206); `.` is left out, so a file
 * name keeps its extension. Named limit: a path run of 40 or more such
 * characters with no `.` in it is masked too.
 */
const LONG_TOKEN_RUN = /[A-Za-z0-9+/=_-]{40,}/g;

/**
 * Issue #7206 (R7, R13, ruling NE-7206): a thrown value described for one log
 * line or `error_logs` row, with no secret in it: an Error as its name and its
 * message, a thrown string as its text, both through `scrubSecretTokens` and
 * then masked for any 40+ character token run, then cut to 200 characters;
 * any other value as its type alone. Never a stack, never an object dump.
 * Named limits: a 40-character hex id (a commit sha) in a message is masked
 * too, and so is a path run of 40 or more base64 characters with no `.`.
 */
export function scrubbedErrorDetail(err: unknown): string {
  const text =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === "string"
        ? err
        : null;
  if (text === null) return err === null ? "null" : typeof err;
  return scrubSecretTokens(text)
    .replace(LONG_TOKEN_RUN, "[REDACTED]")
    .slice(0, ERROR_DETAIL_MAX);
}

/**
 * One example of every cause the backstop writes (each degraded axis alone and
 * all three together), so the shared, cli and web tests iterate one list.
 */
export const KNOWN_HOLD_CAUSE_SAMPLES: readonly string[] = [
  ...(Object.keys(REMOTE_SESSION_CAUSE_KINDS) as RemoteSessionSubCause[]).map(
    remoteSessionHoldCause
  ),
  SIBLING_INSTANCE_HOLD,
  LOCAL_SESSION_HOLD,
  LEASE_HELD_HOLD,
  LOCAL_UNREADABLE_HOLD,
  LOGIN_LOCK_HOLD,
  ...DEGRADED_HOLD_AXES.map(axis => degradedHoldCause([axis])),
  degradedHoldCause(DEGRADED_HOLD_AXES),
];
