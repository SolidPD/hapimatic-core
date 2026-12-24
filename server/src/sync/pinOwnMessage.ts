// SPDX-License-Identifier: AGPL-3.0-only
import {
  APPROVAL_TOKEN_PATTERN,
  ownMessageLocalId,
  splitOperatorMessage,
  type PinSubmissionRequest,
  type PinSubmissionResponse,
} from "@hapi/protocol";

import { typedOriginOf } from "./callerOrigin";
import {
  submitPinAnswers,
  type PinSubmissionContext,
  type PinSubmissionEngine,
  type PinSubmissionOutcome,
  type PinSubmissionRefusal,
  type PinSubmissionSession,
} from "./pinSubmission";
import type { SyncEngine } from "./syncEngine";

/**
 * What the operator types with his pin answers goes to the session in one of
 * two forms, and only here is it decided which (#7754).
 *
 * #7440: as his OWN chat message, apart from the answers and after them, so it
 * counts like any line he types. While the agent works on the answers that
 * message waits in the session's program, and some programs drop what waits (a
 * Codex Stop, a restart of any agent but Claude on the sdk launcher). So it is
 * sent only to a session whose program has said itself that it keeps a message
 * that waits (`keepsWaitingMessages`). `submitPinAnswers` stores it in one step
 * with the answers: both (R2), or neither (R3). So his message is never owed,
 * and a Submit asked for again is answered from what stands (R4).
 *
 * To every other session, and in every doubt, his words go inside the answers
 * message, as before #7440 (`pinOperatorMessage.ts`): the agent has them once
 * it has taken the answers. The answer then carries no `messageApart`, and the
 * page does what it does toward a node from before #7440.
 *
 * His words never go with a relay (R5). His own message passes the message
 * hooks like any typed line; the answers message keeps `kind: "pin-answers"`,
 * so an approval code in it is never read.
 */
export type PinOwnMessageEngine = PinSubmissionEngine &
  Pick<SyncEngine, "messageTextByLocalId" | "keepsWaitingMessages">;

/**
 * The real sends in flight, by session and Submit, so a second request of the
 * same Submit (a dry run too) is answered from what the first one stored. One
 * process owns a session, so a map is enough.
 */
const inFlight = new Map<string, Promise<unknown>>();

export async function submitPinAnswersAndMessage(
  engine: PinOwnMessageEngine,
  session: PinSubmissionSession,
  request: PinSubmissionRequest,
  context: PinSubmissionContext
): Promise<PinSubmissionOutcome> {
  // A hub sends a page's `message` on as `ownMessage`: the same words.
  const { ownMessage, message, ...answers } = request;
  const words = ownMessage ?? message;
  if (words === undefined) {
    return submitPinAnswers(engine, session, answers, context);
  }
  const key = `${session.id}:${request.submissionId}`;
  // A loop, because two waiters can wake together and only one may go on.
  for (let first = inFlight.get(key); first; first = inFlight.get(key)) {
    await first.catch(() => undefined);
  }
  const run = (): Promise<PinSubmissionOutcome> =>
    engine.keepsWaitingMessages(session.id)
      ? submitBoth(engine, session, answers, words, context)
      : submitAsOne(engine, session, { ...answers, message: words }, context);
  if (request.dryRun) return run();
  const sending = run();
  inFlight.set(key, sending);
  try {
    return await sending;
  } finally {
    inFlight.delete(key);
  }
}

/** What refuses his own message before anything is sent, or null. */
function refusalOfWords(
  words: string,
  request: PinSubmissionRequest,
  went: boolean
): PinSubmissionRefusal | null {
  const refuse = (
    code: PinSubmissionRefusal["code"],
    error: string
  ): PinSubmissionRefusal => ({
    ok: false,
    status: 400,
    code,
    error,
    entries: [],
  });
  if (request.deliverTo !== undefined) {
    return refuse(
      "pin_message_with_relay",
      "Your message cannot go to the Project Manager with the answers. Send the answers alone"
    );
  }
  // As a message of its own it would run as a command, and a `/compact` runs ahead
  // of answers that still wait (#7442). The page sends a command by itself; this
  // holds for any other caller.
  if (words.trim().startsWith("/")) {
    return refuse(
      "pin_message_command",
      "A message that starts with / cannot go with pin answers. Send it by itself"
    );
  }
  // A message hook can use a code up while the Submit can still be refused. One
  // that already went is answered: a hub before #7440 took the code out.
  if (!went && APPROVAL_TOKEN_PATTERN.test(words)) {
    return refuse(
      "pin_message_approval_code",
      "An approval code cannot go with pin answers. Send it by itself"
    );
  }
  return null;
}

async function submitBoth(
  engine: PinOwnMessageEngine,
  session: PinSubmissionSession,
  answers: PinSubmissionRequest,
  words: string,
  context: PinSubmissionContext
): Promise<PinSubmissionOutcome> {
  const answersId = `pins-${answers.submissionId}`;
  const went = engine.hasMessageLocalId(session.id, answersId);
  const refusal = refusalOfWords(words, answers, went);
  if (refusal) return refusal;
  const localId = ownMessageLocalId(answers.submissionId);
  const outcome = await submitPinAnswers(engine, session, answers, {
    ...context,
    ownMessage: { text: words, localId, origin: typedOriginOf(context.origin) },
  });
  if (!outcome.ok) return outcome;
  return withWordsWent(engine, session.id, answers, {
    ...outcome.response,
    messageApart: true,
  });
}

/** #7754: one message, his words inside it. `request.message` holds them. */
async function submitAsOne(
  engine: PinOwnMessageEngine,
  session: PinSubmissionSession,
  request: PinSubmissionRequest,
  context: PinSubmissionContext
): Promise<PinSubmissionOutcome> {
  const outcome = await submitPinAnswers(engine, session, request, context);
  if (!outcome.ok) return outcome;
  return withWordsWent(engine, session.id, request, outcome.response);
}

/**
 * The answer with whether his words went (`messageDelivered`): read from what
 * stands in the chat, in either form, because the session's program may have
 * changed since the first request of this Submit.
 */
function withWordsWent(
  engine: PinOwnMessageEngine,
  sessionId: string,
  request: PinSubmissionRequest,
  response: PinSubmissionResponse
): PinSubmissionOutcome {
  // Denied, or a check: it says nothing of his words.
  if (!response.delivered) return { ok: true, response };
  const { submissionId } = request;
  const messageDelivered =
    // Sent now: they stand, and nothing is read after the commit.
    (request.dryRun !== true && response.replayed !== true) ||
    engine.hasMessageLocalId(sessionId, ownMessageLocalId(submissionId)) ||
    // The part is looked for, never compared: codes were taken out of it.
    splitOperatorMessage(
      engine.messageTextByLocalId(sessionId, `pins-${submissionId}`) ?? ""
    ).message !== undefined;
  return { ok: true, response: { ...response, messageDelivered } };
}
