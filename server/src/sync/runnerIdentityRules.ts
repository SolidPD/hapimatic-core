// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import {
  RUNNER_REFUSED,
  RUNNER_SUPERSEDED,
  type RunnerRefusalReason,
} from "@hapi/protocol";

import type { RunnerRecord } from "../store/sessions";

/**
 * Runner identity's pure rules (issue #6647): the runner key, the attach,
 * handshake and report decisions, and why a live process is unidentified. No
 * state, socket, timer or store handle lives here. Moved unchanged from
 * `runnerIdentity.ts`, which re-exports them (the Project Manager's ruling of
 * 01:00Z on 2026-11-15 on its 1,500-line cap). PR2 (Task 12) adds the shapes
 * of its actions: the 409 refusal with its two texts, the stop's payload and
 * the socket a cut acts on.
 */

/** The first 16 hex characters of the SHA-256 of a runner id (R2). */
export function runnerKeyOf(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

export type AttachDecision =
  | "create"
  | "same-runner"
  | "first-runner"
  | "takeover"
  | "refuse";

export type HandshakeDecision = "accept" | "accept-unknown" | "refuse";

export type ReportDecision = "pass" | "drop";

/**
 * The socket events the per-event backstop checks (R7; #6974 R1, R2). Each
 * name is its socket event's name and holds no digit, because the route's
 * shape tests assert that the counts' JSON holds no digit 1-9 (`cli.test.ts`).
 * The four first are #6647's and keep the counts' key order. The counts are
 * built from this list (`emptyReportKinds`), so a kind cannot lack its leaves;
 * `socket/handlers/cli/socketEventClasses.ts` classifies every other event.
 */
export const GATED_REPORT_KINDS = [
  "session-alive",
  "update-state",
  "update-metadata",
  "session-end",
  "message",
  "turn:open",
  "turn:finalize",
  "provider-usage-snapshot",
  "context-reset:arm",
  "context-reset:disarm",
  "context-reset:result",
  "claude:pty-output",
  // #4194 (Task 3): the wrapper's consumed watermark.
  "message-consumed",
] as const;

export type GatedReportKind = (typeof GATED_REPORT_KINDS)[number];

/** One zero count per gated kind, in the list's order (#6974 R2). */
export function emptyReportKinds(): Record<GatedReportKind, number> {
  return Object.fromEntries(GATED_REPORT_KINDS.map(k => [k, 0])) as Record<
    GatedReportKind,
    number
  >;
}

/** #6647's four kinds, which warn as before (#6974 O10, K3). */
const WARN_ALWAYS_KINDS: ReadonlySet<GatedReportKind> = new Set(
  GATED_REPORT_KINDS.slice(0, 4)
);

/**
 * #6974 O10 (K3): whether a refused report writes its warning row. The four
 * existing kinds warn as before; a kind #6974 added warns only when its event
 * names a session other than the socket's own, which no CLI sends, so the
 * category's rate limit stays the four kinds'. Pure.
 */
export function reportWarning(
  kind: GatedReportKind,
  sidMatches: boolean
): "persist" | "none" {
  return WARN_ALWAYS_KINDS.has(kind) || !sidMatches ? "persist" : "none";
}

export type AttachNewcomer = {
  key: string | null;
  startedBy: string | null | undefined;
  tagExists: boolean;
};

const hasRecord = (record: RunnerRecord | null): record is RunnerRecord =>
  record !== null && record.attachedAt !== null;

/** The attach table of the plan's Task 4 (rows 1-8). Pure. */
export function decideAttach(
  record: RunnerRecord | null,
  newcomer: AttachNewcomer
): AttachDecision {
  if (!newcomer.tagExists) return "create";
  // Two missing ids are never equal: same-runner needs the same non-empty key.
  const sameKey =
    newcomer.key !== null &&
    hasRecord(record) &&
    record.runnerKey === newcomer.key;
  if (sameKey) return "same-runner";
  if (newcomer.startedBy !== "daemon") return "refuse";
  return hasRecord(record) ? "takeover" : "first-runner";
}

/** The handshake test of R6 (ruling STRICT-ID). Pure. */
export function decideHandshake(
  record: RunnerRecord | null,
  socketKey: string | null
): HandshakeDecision {
  const listed =
    socketKey !== null &&
    record !== null &&
    (record.supersededKeys.includes(socketKey) ||
      record.refusedKeys.includes(socketKey));
  if (listed) return "refuse";
  if (!hasRecord(record) || record.runnerKey === null) return "accept";
  if (socketKey === null) return "refuse";
  return socketKey === record.runnerKey ? "accept" : "accept-unknown";
}

/** The per-event backstop of R7. Pure. */
export function decideReport(
  record: RunnerRecord | null,
  socket: { sessionId: string | null; runnerKey: string | null },
  sid: string
): ReportDecision {
  if (socket.sessionId !== sid) return "drop";
  return decideHandshake(record, socket.runnerKey) === "refuse"
    ? "drop"
    : "pass";
}

/** What the registry needs of a socket: its id and `data` (no socket map). */
export type RunnerSocketLike = {
  id: string;
  data: {
    namespace?: string;
    sessionId?: string;
    runnerKey?: string;
    evicted?: boolean;
    /** F1: the runner's auth declared it reads `runner-superseded` (a PR2 binary). */
    readsStop?: boolean;
    /** #7754: the runner's auth declared that it keeps a message that waits in it. */
    keepsWaitingMessages?: boolean;
  };
};

/**
 * #7754: whether every program connected for a session has said that it keeps
 * a message that waits in it, through everything that empties or ends it, and
 * is the one the session's record names. A session with no program connected
 * has nobody who says so, and a program whose successor has attached but not
 * connected yet does not speak for the one that will take the message.
 */
export function allKeepWaitingMessages(
  sockets: RunnerSocketLike[],
  record: RunnerRecord | null
): boolean {
  const current = hasRecord(record) ? record.runnerKey : null;
  return (
    current !== null &&
    sockets.length > 0 &&
    sockets.every(
      ({ data }) =>
        data.keepsWaitingMessages === true && data.runnerKey === current
    )
  );
}

/**
 * Task 9: the first reason a session's live process cannot be named as its
 * current identified runner, or null when every live process is named. A
 * session with no connected socket that is not active has no live process.
 * `socket-other-id` needs an identified record to differ from, so a keyed
 * socket on a session with no record (or an unidentified one) reads
 * `no-record` (or `unidentified-record`).
 */
export function unidentifiedReason(
  sockets: RunnerSocketLike[],
  record: RunnerRecord | null,
  active: boolean,
  writePending: boolean
): UnidentifiedReason | null {
  if (sockets.some(s => !s.data.runnerKey)) return "socket-no-id";
  const recorded = record?.runnerKey ?? null;
  if (recorded !== null && sockets.some(s => s.data.runnerKey !== recorded)) {
    return "socket-other-id";
  }
  const live = active || sockets.length > 0;
  // §7: no record is a row whose `runner_attached_at` is NULL.
  if (live && (record?.attachedAt ?? null) === null) return "no-record";
  if (live && recorded === null) return "unidentified-record";
  if (writePending) return "record-write-pending";
  return null;
}

/** Why a live process cannot be named as the session's identified runner. */
export type UnidentifiedReason =
  | "socket-no-id"
  | "socket-other-id"
  | "no-record"
  | "unidentified-record"
  | "record-write-pending";

/** The three moments of R5 at which a socket is cut off. */
export type CutReason =
  | "takeover"
  | "recorded-runner-connected"
  | "report-dropped";

/** What the `runner-superseded` event tells a replaced runner (R8; TY8). */
export type RunnerSupersededPayload = {
  code: typeof RUNNER_SUPERSEDED;
  sessionId: string;
  why: CutReason;
};

/** Why a session is listed in `replacedStillReporting` (Q9). */
export type ReplacedReportReason = "replaced-key" | "refused-key" | "no-key";

/** The 409 body of a refused attach (R3, plan §4.3; TY9). */
export type RunnerRefusedBody = {
  error: typeof RUNNER_REFUSED;
  reason: RunnerRefusalReason;
  sessionId: string;
  message: string;
};

/** The two refusal texts of plan §4.3; the session's name, or its id. */
export function runnerRefusalMessage(
  reason: RunnerRefusalReason,
  name: string
): string {
  return reason === "runner-present"
    ? `This shell belongs to session ${name}, which already has a runner. \`hapi\` does not attach to a running session from a shell.`
    : `This shell's HAPI_SESSION_ID names session ${name}, which has no runner now. \`hapi\` does not attach to an existing session from a shell. Reconnect it from the app.`;
}

/**
 * R3 (Task 12): the engine throws this for an attach `enforce` refused, before
 * the session cache attaches; the attach route answers it with 409.
 */
export class RunnerAttachRefusedError extends Error {
  readonly body: RunnerRefusedBody;

  constructor(
    reason: RunnerRefusalReason,
    sessionId: string,
    name: string | null
  ) {
    const message = runnerRefusalMessage(reason, name || sessionId);
    super(message);
    this.name = "RunnerAttachRefusedError";
    this.body = { error: RUNNER_REFUSED, reason, sessionId, message };
  }
}

/** R6: the handshake refusal; socket.io sends `data` in the client's `connect_error`. */
export function runnerSupersededError(): Error & {
  data: { code: typeof RUNNER_SUPERSEDED };
} {
  const data: { code: typeof RUNNER_SUPERSEDED } = { code: RUNNER_SUPERSEDED };
  return Object.assign(new Error(RUNNER_SUPERSEDED), { data });
}

/** A socket a cut acts on: socket.io's own, looked up by id (K12). */
export type CuttableSocket = {
  data: RunnerSocketLike["data"];
  emit(event: string, payload: RunnerSupersededPayload): unknown;
  disconnect(close: boolean): unknown;
};

/**
 * Sockets reconnect during the first two minutes after a start (§8.4): the
 * route's `cond1Readable` and `wasCutOff`'s window (Task 12a, OR12).
 */
export const COND1_READABLE_AFTER_SECONDS = 120;

export { hasRecord };
