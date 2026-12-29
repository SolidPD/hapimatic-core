// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a person chose and typed on a question card and has not sent (#8234), in
 * this browser's lasting store, because a phone ends a hidden page with no sign.
 *
 * - Each card has a record of its own, by its session and its own id: a question
 *   that is asked again under the same request id has another card (#7975).
 * - A record goes when the session shows the question as settled or he signs out,
 *   else seven days after the last change. Never because a session is missing
 *   from a list (#6253), or because he has to sign in again.
 * - A store that refuses changes nothing: the words live as long as the card.
 */
import { PROMPT_APPROVAL_TOKEN_PATTERN } from "@/lib/pins/promptAttach";
import type { AgentState } from "@/types/api";

export type TypedAnswer = {
  step: number;
  selected: number[][];
  other: boolean[];
  text: string[];
  /** The answer to a card whose questions could not be read. */
  free: string;
};

const PREFIX = "hapi:typed:v1:";
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

const keyOf = (sessionId: string, cardId: string): string =>
  `${PREFIX}${sessionId}:question:${cardId}`;

function read(key: string): TypedAnswer | undefined {
  try {
    const record = JSON.parse(localStorage.getItem(key)!) as {
      at: number;
      data: TypedAnswer;
    };
    return Date.now() - record.at < TTL_MS ? record.data : undefined;
  } catch {
    return undefined; // None, not readable, or the store is off.
  }
}

export const readTyped = (
  sessionId: string,
  cardId: string
): TypedAnswer | undefined => read(keyOf(sessionId, cardId));

/**
 * Whether the card has, or had, a record: its next change passes that on as
 * `had`. A record that is gone then was removed, most of all by a Sign Out in
 * another tab, and is not written again.
 */
export function keepTyped(
  sessionId: string,
  cardId: string,
  data: TypedAnswer,
  had = false
): boolean {
  const key = keyOf(sessionId, cardId);
  const record = JSON.stringify({ at: Date.now(), data });
  try {
    if (had && localStorage.getItem(key) === null) return true;
    // Out first: when the store refuses the new words, the older ones would
    // come back as if they were all of them.
    localStorage.removeItem(key);
    // An answer with an approval code in it is not kept.
    if (PROMPT_APPROVAL_TOKEN_PATTERN.test(record)) return false;
    localStorage.setItem(key, record);
    return true;
  } catch {
    return false; // Full, or switched off.
  }
}

function dropWhere(prefix: string, goes: (key: string) => boolean): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix) && goes(key)) localStorage.removeItem(key);
    }
  } catch {
    // Switched off: nothing is stored.
  }
}

/**
 * Whoever settled a question, and whether or not its card is drawn. Its id can
 * wait again, on another card (`getPermissions`): that card's answer stays.
 */
export function dropSettled(
  sessionId: string,
  state: AgentState | null | undefined
): void {
  const prefix = keyOf(sessionId, "");
  dropWhere(prefix, key => {
    const card = key.slice(prefix.length);
    const id = card.split("@")[0]!;
    if (!state?.completedRequests?.[id]) return false;
    return card !== `${id}@${state.requests?.[id]?.createdAt}`;
  });
}

export const pruneTyped = (): void => dropWhere(PREFIX, key => !read(key));

/** At a deliberate Sign Out (`signOut`): the next person is not shown them. */
export const dropAllTyped = (): void => dropWhere(PREFIX, () => true);
