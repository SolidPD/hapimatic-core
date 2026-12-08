// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Canonical `content.meta.sentFrom` taxonomy (#2205).
 *
 * SINGLE source of truth for two things that were previously declared apart and
 * could silently drift:
 *   1. The `sentFrom` union accepted by `MessageService.sendMessage` AND
 *      `SyncEngine.sendMessage` (was an inline literal union in BOTH files).
 *   2. The programmatic-sender denylist used by `AutoRecoveryService`'s R3
 *      user-input predicate (was a hardcoded `!== "auto-recovery"` check).
 *
 * Deriving the union type and the runtime denylist from ONE list guarantees they
 * can never disagree about which senders count as "not real user input".
 */

import { APPROVAL_TOKEN_PATTERN } from "@hapi/protocol";
import type { TurnOpenerRead } from "../store/messageStore";
import type {
  ForwardedVia,
  OriginClass,
  OriginDoor,
  OriginEvidence,
  OriginFacts,
} from "./callerOrigin";

/**
 * Genuine end-user input surfaces. A message stamped with one of these ABORTS a
 * pending auto-recovery (R4 — the user took control).
 */
export const USER_SENT_FROM_VALUES = ["webapp", "telegram-bot"] as const;

/**
 * Server-side PROGRAMMATIC senders. A message stamped with one of these must NOT
 * be mistaken for real user input (R3), so it does NOT abort a pending recovery.
 * Each sender carries a DISTINCT value (rather than one lumped `programmatic`) so
 * the originating sender stays observable in `content.meta.sentFrom`.
 */
export const PROGRAMMATIC_SENT_FROM_VALUES = [
  "auto-recovery",
  "watchdog",
  "heartbeat",
  // Issue #3124: previously-mislabeled programmatic senders. These all stamped
  // (or defaulted to) "webapp" despite being server-generated, which (1) made
  // the #3124 message-hook origin filter treat them as user prompts and (2) made
  // the auto-recovery R3 predicate abort a pending recovery on them. Distinct
  // values fix both — they bypass UserPromptSubmit-class hooks by default and no
  // longer masquerade as user input.
  "scheduler", // builtin.scheduler task/heartbeat-mode sends (taskExecutor.ts)
  "handoff", // successor-handoff packet delivery (successorHandoffWiring.ts)
  "system-notice", // server-injected notices, e.g. the model-downgrade halt notice
  "self-update", // self-update impact-analysis peer seed prompt (impactOrchestrator.ts)
  // #6452: an automatic pick the server sends when a pin's deadline passes. Not
  // the operator: it must not reset the runaway ceiling guard (#5254), abort an
  // auto-recovery, or run user-prompt hooks.
  "pin-deadline",
  // #6559: the context-reset service's resume message, sent at a lane's stage
  // boundary (`CONTEXT_RESET_SENT_FROM`). Server-built text, not the operator:
  // it must not reset the ceiling guard, abort an auto-recovery, or run
  // user-prompt hooks (so the approval-token gate never sees it).
  "stage-reset",
] as const;

/** The `sentFrom` union both `sendMessage` signatures accept. */
export type SentFrom =
  | (typeof USER_SENT_FROM_VALUES)[number]
  | (typeof PROGRAMMATIC_SENT_FROM_VALUES)[number];

/**
 * Runtime denylist for the R3 predicate: `content.meta.sentFrom` values that are
 * NOT real user input. An unknown/absent value is treated as user input
 * (fail-safe — a genuine `webapp` / `telegram-bot` send still aborts recovery);
 * the predicate only RELAXES for explicitly-programmatic values.
 */
export const PROGRAMMATIC_SENT_FROM: ReadonlySet<string> = new Set<string>(
  PROGRAMMATIC_SENT_FROM_VALUES
);

/**
 * Origin-CLASS provenance (issue #3331, epic #3329 Sub B — R2, ruling D6(a)).
 *
 * A COMPANION to `sentFrom`, deliberately NOT folded into it. `sentFrom` is the
 * recovery-abort taxonomy above and its flat union cannot carry a `uid`; and web
 * vs CLI cannot be told apart by the JWT (both mint identical `{uid, ns}` claims
 * from the same `/api/auth` accessToken branch). So origin class is carried as a
 * separate `content.meta.origin` object, discriminated on the wire by the CLI's
 * `X-Hapi-Session-Id` request header.
 *
 * `class` values match the registry's `origin` vocabulary
 * (`~/.claude/skills/_shared/token-conventions.md` §4.1); the flat grant `origin`
 * string is derived from this object by the token service.
 *
 * ⚠️ Adding `cli-api`/`federation` to `PROGRAMMATIC_SENT_FROM_VALUES` instead was
 * evaluated and REJECTED: it would make `originAdmits` skip ALL
 * UserPromptSubmit-class hooks for CLI sends — INCLUDING the token gate itself —
 * and would flip the AutoRecoveryService R3 abort predicate. The companion
 * `meta.origin` avoids both.
 */
export interface MessageOrigin {
  /** Channel origin class (registry §4.1 vocabulary, `callerOrigin.ts`). */
  class: OriginClass;
  /** Numeric owner id (web-user path) — the JWT `uid`. */
  uid?: number;
  /** The SENDER's session id (cli-api path, from `X-Hapi-Session-Id`) — the R3
   *  self-send discriminator. The raw header, as it arrived. */
  sessionId?: string;
  /** #6715 R10: the resolved sender session, UNVERIFIED (the header is
   *  self-declared). Stored apart from the raw `sessionId`. */
  senderSessionId?: string;
  /** #6715 R1: `browser` only on the browser's own headers; a hint, not a proof. */
  evidence?: OriginEvidence;
  /** #6715 R1: the way in, for the audit. */
  door?: OriginDoor;
  /** #6715 R1: the raw facts behind `evidence`, none of them a secret. */
  facts?: OriginFacts;
  /** #6715 R3: what the forwarding node derived (a `federation` origin only). */
  via?: ForwardedVia;
}

/**
 * Operator-message predicate for the runaway ceiling guard (#5254 R2a).
 *
 * A user-role message counts as OPERATOR input — a human at a keyboard — unless
 * it is provably programmatic:
 *   - `meta.sentFrom` is in {@link PROGRAMMATIC_SENT_FROM} (scheduler, watchdog,
 *     handoff, …), or
 *   - `meta.origin.sessionId` is set: a session-to-session send (`cli-api` with
 *     `X-Hapi-Session-Id`, or its federated forward), i.e. PM→lane / lane→PM.
 *
 * Web UI, telegram, federated-from-hub-UI, queue-drained and local-terminal
 * input therefore count as operator input. An absent `meta` / `sentFrom` /
 * `origin` reads as operator input — fail-safe toward NOT hard-stopping a
 * session. Known gap: a shell or cron send without `X-Hapi-Session-Id` is
 * classed `web-user` and so reads as operator input too.
 */
export function isOperatorUserMessage(content: unknown): boolean {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return false;
  }
  const record = content as { role?: unknown; meta?: unknown };
  if (record.role !== "user") return false;
  const meta =
    record.meta &&
    typeof record.meta === "object" &&
    !Array.isArray(record.meta)
      ? (record.meta as { sentFrom?: unknown; origin?: unknown })
      : undefined;
  if (!meta) return true;
  if (
    typeof meta.sentFrom === "string" &&
    PROGRAMMATIC_SENT_FROM.has(meta.sentFrom)
  ) {
    return false;
  }
  const origin =
    meta.origin && typeof meta.origin === "object"
      ? (meta.origin as { sessionId?: unknown })
      : undefined;
  if (typeof origin?.sessionId === "string" && origin.sessionId.length > 0) {
    return false;
  }
  return true;
}

/** An origin whose door and evidence both read `browser`, on itself or on its `via`. */
function browserOrigin(origin: unknown): boolean {
  if (!origin || typeof origin !== "object") return false;
  const o = origin as {
    door?: unknown;
    evidence?: unknown;
    via?: { door?: unknown; evidence?: unknown };
  };
  if (o.door === "browser" && o.evidence === "browser") return true;
  const via = o.via;
  return (
    !!via &&
    typeof via === "object" &&
    via.door === "browser" &&
    via.evidence === "browser"
  );
}

/**
 * A stored message the operator typed in the web app (#6456 R4, the Pins PM's
 * stricter reading): an operator message whose door and evidence both read
 * `browser`, on its own origin or, forwarded, on the origin's `via`. A Pins
 * Submit (`pins-submit`), a shell send (`unattributed`), a capability-invoker
 * send, a Telegram or terminal message, and a row with no origin are none.
 * Moved here from pinRouteHelpers.ts by #7225 (the sync layer must not import a
 * routes module); pinRouteHelpers re-exports it.
 */
export function isTypedInWebApp(content: unknown): boolean {
  if (!isOperatorUserMessage(content)) return false;
  const meta = (content as { meta?: { origin?: unknown } }).meta;
  return browserOrigin(meta?.origin);
}

/**
 * Issue #7225 (R3, ruling XD2): a turn opener typed in the web app. Either
 * {@link isTypedInWebApp}, or a drained queued prompt, which is stored at drain
 * time with `meta.queuedOrigin` and no `meta.origin`
 * (queueDrainObserver.ts, messageService.ts): it counts when its queued origin
 * reads `browser` (door and evidence, on itself or its `via`) and carries no
 * session id. The `browser` reading is a hint a hand-built request can carry;
 * it only adds nudges.
 */
export function isWebTypedOpener(content: unknown): boolean {
  if (isTypedInWebApp(content)) return true;
  if (!isOperatorUserMessage(content)) return false;
  const meta = (
    content as { meta?: { origin?: unknown; queuedOrigin?: unknown } }
  ).meta;
  if (!meta || meta.origin !== undefined) return false;
  const queued = meta.queuedOrigin;
  if (!queued || typeof queued !== "object") return false;
  const sessionId = (queued as { sessionId?: unknown }).sessionId;
  if (typeof sessionId === "string" && sessionId.length > 0) return false;
  return browserOrigin(queued);
}

/** A GLOBAL copy of the approval-token pattern (the shared one has no `g` flag). */
const APPROVAL_TOKENS = new RegExp(APPROVAL_TOKEN_PATTERN.source, "g");

/**
 * Issue #7225 (XF17): whether `text` holds anything besides approval tokens and
 * whitespace. Strips EVERY token with a global copy of the pattern, as
 * `shared/src/pinAnswers.ts` does (`.replace` with the shared pattern removes
 * only the first, and `.replaceAll` throws on a non-global pattern).
 */
export function hasTextBesidesApprovalTokens(text: string): boolean {
  return text.replace(APPROVAL_TOKENS, "").replace(/\s+/g, "") !== "";
}

/**
 * Issue #7225 (R3): did the operator open this turn? True only when the walk
 * found an opener, no agent row lies between it and the turn start, no
 * Claude-side turn-opening record was stored after it, it was typed in the web
 * app (or drained from the queue on browser evidence), and its text is not only
 * approval tokens. Anything else, a miss included, answers false (today's rule).
 */
export function turnOpenedByOperator(opener: TurnOpenerRead | null): boolean {
  if (!opener || opener.agentRowBeforeTurn || opener.claudeOpenerAfter) {
    return false;
  }
  if (!isWebTypedOpener(opener.content)) return false;
  const inner = (opener.content as { content?: unknown }).content;
  const text =
    inner && typeof inner === "object"
      ? (inner as { text?: unknown }).text
      : undefined;
  return typeof text === "string" && hasTextBesidesApprovalTokens(text);
}
