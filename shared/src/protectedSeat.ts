// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The protected seat (issue #7405, epic #4406): one flag on a session record
 * that makes its owning node refuse every change that restarts, ends,
 * interrupts or re-bills the session, unless the operator confirmed that one
 * change in the web app. Messages and reads stay open.
 *
 * Read the flag only through {@link isProtectedSeat}, so #7228's lead-session
 * mark can take it over by changing this one function (never a second mark).
 */

import { z } from "zod";

/** Node capability: this binary stores the protected-seat flag and enforces it. */
export const PROTECTED_SEAT_CAPABILITY = "session:protected-seat";

/**
 * Node capability (#7405 Task 17): this binary takes a peer's protected-seat
 * notice and pushes it to its own subscribers. An owner skips a node without it.
 */
export const PROTECTED_SEAT_NOTICE_CAPABILITY = "session:protected-seat-notice";

/**
 * The error-log category of a protected-seat REFUSAL (#7405 Task 18). The
 * logger limits each category to 10 lines a minute, so a caller retrying a
 * refused change fills this one and never pushes the audit lines (category
 * `protected-seat`: passes, skips, notices, flag changes) out of the log.
 */
export const PROTECTED_SEAT_REFUSAL_CATEGORY = "protected-seat-refusal";

/**
 * Every notice this ticket sends about a protected session (#7405 Task 17), a
 * closed list: each node writes the sentence itself from its kind, so a peer
 * never puts words of its own on the operator's devices.
 */
export const PROTECTED_SEAT_NOTICE_KINDS = [
  "change-confirmed",
  "flag-set",
  "flag-cleared",
  "renewal-refused",
  "renewal-unconfirmed",
  "renewal-restarted",
  "renewal-busy",
  "folder-gone",
] as const;
export type ProtectedSeatNoticeKind =
  (typeof PROTECTED_SEAT_NOTICE_KINDS)[number];

/** What a notice says: its kind and the few fields its sentence needs. */
export type ProtectedSeatNotice = {
  kind: ProtectedSeatNoticeKind;
  action: ProtectedSeatAction;
  /** `renewal-busy`: whole minutes since the renewal began. */
  minutes?: number;
};

/** The longest session name a receiver shows (named limit L9). */
export const PROTECTED_SEAT_NOTICE_NAME_MAX = 60;

/**
 * The notice an owner posts to each peer (#7405 Task 17), strict: no text of
 * the sender's own but the session's name, which the receiver cuts to
 * {@link PROTECTED_SEAT_NOTICE_NAME_MAX}. `kind` and `action` are read
 * against the receiver's own lists; an unknown one gives the generic line.
 */
export const ProtectedSeatNoticeBodySchema = z
  .object({
    noticeId: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    sessionName: z.string().max(200),
    kind: z.string().min(1).max(40),
    action: z.string().min(1).max(40),
    minutes: z.number().int().min(0).max(1_000_000).optional(),
    ownerNodeId: z.string().min(1).max(200),
  })
  .strict();
export type ProtectedSeatNoticeBody = z.infer<
  typeof ProtectedSeatNoticeBodySchema
>;

const PROTECTED_SEAT_ACTIONS: readonly string[] = [
  "abort",
  "archive",
  "delete",
  "switch-mode",
  "relaunch",
  "config-restart",
  "payment-switch",
  "payment-stage",
  "set-flag",
  "token-refresh",
  "context-reset",
  "session-command",
] satisfies readonly ProtectedSeatAction[];

/** The line for a kind or an action this node does not know. */
export const PROTECTED_SEAT_NOTICE_GENERIC =
  "Protected session: its node reported a change; open it in the web app";

/** The sentence of a notice, written by the node that pushes it. */
export function protectedSeatNoticeText(notice: {
  kind: string;
  action: string;
  minutes?: number;
}): string {
  if (!PROTECTED_SEAT_ACTIONS.includes(notice.action)) {
    return PROTECTED_SEAT_NOTICE_GENERIC;
  }
  switch (notice.kind) {
    case "change-confirmed":
      return `Protected session: ${notice.action} confirmed in the web app`;
    case "flag-set":
      return "Protected session: protection set in the web app";
    case "flag-cleared":
      return "Protected session: protection removed in the web app";
    case "renewal-refused":
      return "Protected session: a token-refresh restart was refused; it was not its node's own sign-in renewal";
    case "renewal-unconfirmed":
      return "Protected session: its sign-in renewal could not be confirmed with its node's background service; a confirmed Restart in the web app restarts it now";
    case "renewal-restarted":
      return "Protected session: restarted by its sign-in renewal";
    case "renewal-busy":
      return notice.minutes === undefined
        ? PROTECTED_SEAT_NOTICE_GENERIC
        : `Protected session: still busy ${notice.minutes} minutes after its sign-in renewal; it restarts when idle; a confirmed Restart in the web app does it now`;
    case "folder-gone":
      return `Protected session: not restarted (${notice.action}); its working folder is gone`;
    default:
      return PROTECTED_SEAT_NOTICE_GENERIC;
  }
}

/**
 * The web app's confirm mark: its value names the one session the operator
 * confirmed a change for. The owning node accepts a protected change only with
 * it (and with none of the agent-origin headers).
 */
export const PROTECTED_SEAT_CONFIRM_HEADER = "X-Hapi-Protected-Confirm";

/** 403: a change to a protected session came without the web app's confirm. */
export const PROTECTED_SEAT_REFUSED = "protected_seat_refused";
/** 409: another confirmed change to this protected session is still running or settling. */
export const PROTECTED_SEAT_BUSY = "protected_seat_busy";
/** 409: the owning node cannot store the flag (an older build). */
export const PROTECTED_SEAT_UNSUPPORTED = "protected_seat_unsupported";
/** An automatic path skipped or refused a protected session. */
export const PROTECTED_SEAT_AUTOMATIC = "protected_seat";
/** 409: a protected session whose working folder is gone is not restarted; no confirm helps. */
export const PROTECTED_SEAT_FOLDER_GONE = "protected_seat_folder_gone";

/** Task 26 (LP-5): a queued exact `/clear` to a protected seat; no confirm opens. */
export const PROTECTED_SEAT_QUEUE_CLEAR = "protected_seat_queue_clear";

/** The answer to a queued session command on a protected seat (Task 26). */
export const PROTECTED_SEAT_QUEUE_CLEAR_TEXT =
  "Send this command when the session is idle: a queued message is delivered later, outside the confirm.";

/**
 * Fix round 4 (the operator's fix-both-now on pin-z46jxcn9th): a queued
 * message that begins with a command, on a guarded seat, is HELD. It stays in
 * the queue, marked with this code and its reason, and no drain sends it; it
 * leaves only by delivery after the operator edits it into plain words or
 * removes the protection, or by his own removal. A hold is never stored: the
 * owning node derives it from the message and the seat each time it reads.
 */
export const PROTECTED_SEAT_QUEUE_HELD = "protected_seat_queue_held";

/** Why a held message waits, and how the operator releases it. */
export const PROTECTED_SEAT_QUEUE_HELD_TEXT =
  "This queued message begins with a command, so it is never sent without your confirm. Edit it into plain words, remove it, or send it from the composer when the session is idle, where the confirm is asked.";

/** A held queued message's mark, on the queue list and on Send now's answer. */
export type ProtectedSeatQueueHold = {
  code: typeof PROTECTED_SEAT_QUEUE_HELD;
  action: ProtectedSeatAction;
  reason: string;
};

/**
 * The hold an answer carries, or null: a valid code, a known action and a
 * non-empty reason, and nothing else kept. The web reads holds only through it.
 */
export function readProtectedSeatQueueHold(
  value: unknown
): ProtectedSeatQueueHold | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { code, action, reason } = value as Record<string, unknown>;
  if (code !== PROTECTED_SEAT_QUEUE_HELD) return null;
  if (typeof action !== "string" || !PROTECTED_SEAT_ACTIONS.includes(action)) {
    return null;
  }
  if (typeof reason !== "string" || reason.length === 0) return null;
  return {
    code: PROTECTED_SEAT_QUEUE_HELD,
    action: action as ProtectedSeatAction,
    reason,
  };
}

/**
 * Task 26 (LP-5), widened in fix round 2 (A-4): the names under which the
 * agent program itself runs, from a message, a command that ends, resets or
 * signs out the session, each with the action its confirm names. Read by
 * search only (nothing run) in the installed program 2.1.321, the native
 * binary `~/.local/share/claude/versions/2.1.321`, on 2026-12-19: of its
 * command table's entries marked `supportsNonInteractive`, `clear` with its
 * aliases `reset` and `new` ("Start a new session with empty context", byte
 * 294815503), `exit` (byte 295149680) and `stop` ("Stop this background
 * session", byte 310177974). No sign-out command carries that mark (`logout`
 * is interactive only, byte 294861215). Since fix round 3 (the operator's
 * round-default-deny on pin-ezq2fnwuck) every other command-shaped message is
 * refused too, as `session-command`; this list only chooses the words and the
 * action for the names it knows.
 */
export const PROTECTED_SEAT_MESSAGE_COMMANDS = {
  programVersion: "2.1.321",
  commands: {
    clear: "context-reset",
    reset: "context-reset",
    new: "context-reset",
    exit: "archive",
    stop: "archive",
  },
} as const satisfies {
  programVersion: string;
  commands: Readonly<Record<string, ProtectedSeatAction>>;
};

/** A command's name: letters, digits, hyphen, underscore or colon. */
const COMMAND_NAME = /^[A-Za-z0-9_:-]+$/;

/**
 * The action a message to a protected seat asks for when its first word has
 * the shape of a command, else null (fix round 3, the operator's
 * round-default-deny on pin-ezq2fnwuck: EVERY slash command by message needs
 * the confirm, because on the tmux and pty launchers a message is typed into
 * the live program, whose interactive commands end, sign out or restart it).
 * The first word is the trimmed text up to the first whitespace; it is a
 * command when it is a `/` and then a name ({@link COMMAND_NAME}), so a file
 * path (a second slash), `//x` and `/` alone are not. A name in
 * {@link PROTECTED_SEAT_MESSAGE_COMMANDS} (compared exactly, as the program
 * compares) gets its action; any other name, in any case, is
 * `session-command`.
 */
export function protectedSeatMessageAction(
  text: string
): ProtectedSeatAction | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const rest = trimmed.slice(1);
  const end = rest.search(/\s/);
  const name = end === -1 ? rest : rest.slice(0, end);
  if (!COMMAND_NAME.test(name)) return null;
  const commands: Readonly<Record<string, ProtectedSeatAction>> =
    PROTECTED_SEAT_MESSAGE_COMMANDS.commands;
  return Object.prototype.hasOwnProperty.call(commands, name)
    ? commands[name]!
    : "session-command";
}

/** The text of a {@link PROTECTED_SEAT_BUSY} answer. */
export const PROTECTED_SEAT_BUSY_TEXT = "one change at a time";

/** Every change the guard rules on. */
export type ProtectedSeatAction =
  | "abort"
  | "archive"
  | "delete"
  | "switch-mode"
  | "relaunch"
  | "config-restart"
  | "payment-switch"
  | "payment-stage"
  | "set-flag"
  | "token-refresh"
  | "context-reset"
  | "session-command";

/**
 * The only ways a protected session passes without a confirm, each by its own
 * name and each from one call site: the respawn inside an authorized restart,
 * the archive of a process the node found dead, and the daemon's token-refresh
 * restart (the token is already rotated when it asks).
 */
export type ProtectedSeatPass = "respawn" | "dead-process" | "token-refresh";

/**
 * What the guard is, in the Lead PM's words (ruling 5). The web app's
 * "Protect this session" control and the docs show it word for word.
 */
export const PROTECTED_SEAT_GUARD_SENTENCE =
  "The guard halts accidents by tools and scripts; a process that holds its node's token and sends the confirm header on purpose still gets through until the passkey of hp 7229.";

/** The one predicate: only `true` protects; absent, `null` and `false` do not. */
export function isProtectedSeat(session: {
  protectedSeat?: boolean | null;
}): boolean {
  return session.protectedSeat === true;
}
