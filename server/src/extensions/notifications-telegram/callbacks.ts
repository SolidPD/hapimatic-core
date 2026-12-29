// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Callback Query Handlers for Telegram
 *
 * Handles InlineKeyboard button interactions for permission notifications.
 * Simplified to only support APPROVE and DENY actions.
 */

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { InlineKeyboard } from "grammy";
import type { Session, SyncEngine } from "../../sync/syncEngine";
import type { ErrorLogger } from "../../logging/errorLogger";
import { parseCallbackData, findSessionByPrefix } from "./renderer";

// Callback action types (simplified - only permission actions)
export const ACTIONS = {
  APPROVE: "ap",
  DENY: "dn",
} as const;

/** What a tap says when it is not known to have counted (#7975). */
const LINES = {
  over: "This tap answered nothing. The request is over, or waits on this session's page.",
  notConnected:
    "This tap answered nothing. This session is not connected now. Its page shows what waits.",
  notHere: "This tap answered nothing. This session is not on this machine.",
  unknown:
    "It is not known whether this tap counted. This session's page shows it.",
  earlier:
    "This tap answered nothing. It belonged to an earlier request. The present one still waits on this session's page.",
} as const;

/** What a tap says when the record of its request says the same. */
const COUNTED = {
  [ACTIONS.APPROVE]: {
    status: "approved",
    toast: "Approved!",
    message: "Permission approved.",
  },
  [ACTIONS.DENY]: {
    status: "denied",
    toast: "Denied",
    message: "Permission denied.",
  },
} as const;

/** The record can reach the hub after the session's reply. */
const RECORD_WAIT_MS = 2_000;
const RECORD_LOOK_EVERY_MS = 100;

/**
 * What taps wrote into their messages, by the button without its action; past
 * the most that it keeps, the button that came first goes. A message stands
 * longer than the record of its request, which goes when the session is
 * deleted, or when its id is asked again and has ended again: how the request
 * ended then stays in the message (#7975).
 */
export const lastSaid = new Map<string, string>();
const LAST_SAID_MAX = 500;

/** The bytes a button leaves for a request: 64 less "ap:", 8 characters, ":". */
const REQUEST_KEY_MAX_BYTES = 52;

/**
 * Callback handler context
 */
export interface CallbackContext {
  syncEngine: SyncEngine;
  namespace: string;
  errorLogger?: ErrorLogger | null;
  answerCallback: (text?: string) => Promise<void>;
  editMessage: (text: string, keyboard?: InlineKeyboard) => Promise<void>;
  /** How long a tap looks for the record of its request (2 s). */
  recordWaitMs?: number;
}

/** A waiting request, named as the session stored it. */
type Asked = { id: string; createdAt: number | null };

/**
 * The text by which a button names a request (#7975): a mark made from its id
 * and the time at which it was asked, which together name one request. An
 * agent can use one id twice, and an id can be too long for a button. The mark
 * says neither the id nor the time, and holds no ":", which `parseCallbackData`
 * splits on. A request with no time (the schema allows it, no agent writes it)
 * is named by its whole id where that fits.
 */
export function requestKey(
  id: string,
  createdAt: number | null | undefined
): string {
  const time = createdAt ?? null;
  const whole =
    time === null &&
    !id.includes(":") &&
    !id.startsWith("#") &&
    new TextEncoder().encode(id).length <= REQUEST_KEY_MAX_BYTES;
  if (whole) return id;
  const mark = createHash("sha256")
    .update(JSON.stringify([id, time]))
    .digest("base64url");
  return `#${mark.slice(0, 22)}`;
}

/**
 * The waiting request that a button names. Only an equal key counts: there is
 * no second reading of a button and no fallback to another request, so a tap
 * on an old message, or on one from an older release, finds none.
 */
function findRequestByKey(session: Session, key: string): Asked | undefined {
  if (key.length === 0) return undefined;
  for (const [id, request] of Object.entries(
    session.agentState?.requests ?? {}
  )) {
    const createdAt = request.createdAt ?? null;
    if (requestKey(id, createdAt) === key) return { id, createdAt };
  }
  return undefined;
}

/**
 * How this very request ended, by the hub's record, or undefined when the
 * record does not come in time. The session is read anew at each look, because
 * the hub puts a new object into its cache at every change. The looks are
 * counted, so a clock that is put forward or back changes nothing.
 */
async function recordedStatus(
  ctx: CallbackContext,
  sessionId: string,
  asked: Asked
): Promise<string | undefined> {
  let left = ctx.recordWaitMs ?? RECORD_WAIT_MS;
  for (;;) {
    const record = ctx.syncEngine
      .getSessionsByNamespace(ctx.namespace)
      .find(s => s.id === sessionId)?.agentState?.completedRequests?.[asked.id];
    if (record && (record.createdAt ?? null) === asked.createdAt) {
      return record.status;
    }
    if (left <= 0) return undefined;
    await sleep(Math.min(left, RECORD_LOOK_EVERY_MS));
    left -= RECORD_LOOK_EVERY_MS;
  }
}

function report(ctx: CallbackContext, error: unknown, data: string): void {
  if (ctx.errorLogger) {
    ctx.errorLogger.warn("[Callback] Error processing callback", {
      category: "telegram-callback",
      stack: error instanceof Error ? error.stack : null,
      context: { data, namespace: ctx.namespace },
    });
  } else {
    console.error("[Callback] Error:", error);
  }
}

/** The small note after a tap; false when Telegram refuses it (too late). */
async function toast(ctx: CallbackContext, text: string): Promise<boolean> {
  try {
    await ctx.answerCallback(text);
    return true;
  } catch {
    return false;
  }
}

/** Puts a line in the place of the message and takes its buttons away. */
async function edit(
  ctx: CallbackContext,
  text: string,
  data: string
): Promise<void> {
  lastSaid.set(data.slice(2), text);
  const [oldest] = lastSaid.keys();
  if (lastSaid.size > LAST_SAID_MAX) lastSaid.delete(oldest);
  try {
    await ctx.editMessage(text, new InlineKeyboard());
  } catch (error) {
    report(ctx, error, data);
  }
}

/**
 * Says one line: as the small note, else in the message itself. There it stands
 * behind how the message's own request ended, where the hub's record or
 * `lastSaid` says so, because an earlier tap can have counted.
 */
async function say(
  ctx: CallbackContext,
  line: string,
  data: string
): Promise<void> {
  if (await toast(ctx, line)) return;
  const { sessionPrefix, extra } = parseCallbackData(data);
  const session = findSessionByPrefix(
    ctx.syncEngine.getSessionsByNamespace(ctx.namespace),
    sessionPrefix
  );
  const ended = Object.entries(
    session?.agentState?.completedRequests ?? {}
  ).find(([id, record]) => requestKey(id, record.createdAt) === extra)?.[1];
  const said = lastSaid.get(data.slice(2)) ?? "";
  const outcome = ended
    ? `Permission ${ended.status}.`
    : /^Permission \w+\./.exec(said)?.[0];
  await edit(ctx, outcome ? `${outcome} ${line}` : line, data);
}

/**
 * Hands a tap to the session and gives back the line it says, or null when the
 * record of this very request says what the tap said.
 */
async function answerTap(
  ctx: CallbackContext,
  action: keyof typeof COUNTED,
  sessionPrefix: string,
  key: string
): Promise<string | null> {
  const { syncEngine } = ctx;
  const session = findSessionByPrefix(
    syncEngine.getSessionsByNamespace(ctx.namespace),
    sessionPrefix
  );
  if (!session) return LINES.notHere;
  if (!session.active) return LINES.notConnected;

  const asked = findRequestByKey(session, key);
  if (!asked) return LINES.over;

  // The session drops the answer when the same id has been asked again.
  const askedAt = asked.createdAt ?? undefined;
  const declined =
    action === ACTIONS.APPROVE
      ? await syncEngine.approvePermission(
          session.id,
          asked.id,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          askedAt
        )
      : await syncEngine.denyPermission(
          session.id,
          asked.id,
          undefined,
          askedAt
        );
  if (declined?.earlier) return LINES.earlier;

  // A reply alone proves nothing: a session that no longer holds the request
  // gives none, and an error comes back as a value.
  const status = await recordedStatus(ctx, session.id, asked);
  if (status === undefined) return LINES.unknown;
  return status === COUNTED[action].status ? null : LINES.over;
}

/**
 * Handle callback query. It does not throw.
 */
export async function handleCallback(
  data: string,
  ctx: CallbackContext
): Promise<void> {
  const { action, sessionPrefix, extra } = parseCallbackData(data);
  if (action !== ACTIONS.APPROVE && action !== ACTIONS.DENY) {
    await say(ctx, "Unknown action", data);
    return;
  }

  let line: string | null;
  try {
    line = await answerTap(ctx, action, sessionPrefix, extra ?? "");
  } catch (error) {
    // Also reached after an answer that counted, when its reply was lost.
    report(ctx, error, data);
    line = LINES.unknown;
  }
  if (line !== null) {
    await say(ctx, line, data);
    return;
  }
  await toast(ctx, COUNTED[action].toast);
  await edit(ctx, COUNTED[action].message, data);
}
