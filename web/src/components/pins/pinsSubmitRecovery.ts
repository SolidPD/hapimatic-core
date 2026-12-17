// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Submit dialog's recovery rules for a Submit whose outcome is unknown
 * (#6521 S2/S3, ER-D2, #6458 review): one id belongs to one frozen request,
 * which refusals prove it undelivered, and how the edits made since go as a new
 * Submit. Helpers moved out of `PinsSubmitDialog.tsx` so the component stays
 * under the `max-lines` guard (#2077). All are pure but the ones that say they
 * write (`settleStaging`, `withoutDelivered`, `applyHeldAct`,
 * `clearOutdatedPending`). The dialog's tests cover them through the
 * component, `pinsSubmitRecovery.test.ts` directly.
 */
import type {
  PinSubmissionEntry,
  PinSubmissionRequest,
  PinSubmissionResponse,
  PinSubmissionResult,
} from "@hapi/protocol";
import {
  PIN_WORDS_ELSEWHERE_CODE,
  PIN_WORDS_UNATTRIBUTED_CODE,
} from "@hapi/protocol";
import { ApiError } from "@/api/client";
import {
  makeSubmissionId,
  elsewhereReleaseKey,
  unsentReleaseKey,
  type BuiltSubmission,
} from "@/lib/pins/submission";
import {
  addQuestion,
  clearPendingSubmission,
  clearSubmitted,
  clearUnsent,
  clearWords,
  dropPins,
  getStagedPins,
  hasOwnWords,
  hasUpdates,
  loadPendingSubmission,
  moveUnsentToNote,
  resolveNoteMax,
  STAGED_QUESTION_MAX_CHARS,
  STAGED_QUESTIONS_MAX,
  unsentWords,
  type PendingSubmission,
  type StagedPin,
  type StagedPins,
  type StagingPin,
} from "@/lib/pins/staging";
import { stillSent } from "@/lib/pins/stagingMerge";
import { settleHeldPicks } from "@/lib/pins/wordsGuard";

/** The refusals of a relay that delivered nothing: the session takes the answers instead. */
export function isRelayRefusal(code: string | undefined): boolean {
  return (
    code === "session_active" ||
    code === "parent_unavailable" ||
    code === "parent_mismatch"
  );
}

/** #6539: dropped keys. A sent row under one is the pin's save (#6453), not its
 *  dismissal or answer. */
export function droppedKeysOf(
  entries: readonly { key: string; outcome: string }[]
): Set<string> {
  return new Set(entries.filter(e => e.outcome === "dropped").map(e => e.key));
}

/** A server refusal, read from an `ApiError`'s body. */
export type Refusal = {
  code?: string;
  error: string;
  entries?: PinSubmissionResult[];
  /**
   * #6803: the request fields an older node refused (`dismiss`, `writeIn`).
   * Read through `refusedFieldsOf`, which trusts only an array of strings.
   * #6969: `longNote`, a note over the node's `maxNoteChars`.
   */
  unsupported?: unknown;
  /** #6969 (D2): the longest note the node takes; read through `resolveNoteMax`. */
  maxNoteChars?: unknown;
};

/**
 * #6803: the request fields an older node may refuse, each its own extension.
 * #6969 (D2): `longNote`, a note longer than an older node takes. #6994 (R6,
 * PR-B): `wordsNotSent`, checked by presence, so such an entry is left out
 * whole and never sent stripped of it.
 */
export const REFUSABLE_FIELDS = [
  "dismiss",
  "writeIn",
  "wordsNotSent",
  "longNote",
] as const;
export type RefusableField = (typeof REFUSABLE_FIELDS)[number];

/** Each refusal code, and what it means when its 501 lists nothing. */
const REFUSAL_CODES: Record<string, RefusableField> = {
  pin_dismiss_unsupported: "dismiss",
  pin_writein_unsupported: "writeIn",
  pin_words_not_sent_unsupported: "wordsNotSent",
  pin_long_note_unsupported: "longNote",
};

/**
 * #6539, #6803, #6969: the fields an older node refused, from its 501. A hub
 * from before #6803 sends `pin_dismiss_unsupported` with no list, which means
 * the dismissals alone. Null for any other refusal.
 */
export function refusedFieldsOf(
  refusal: Refusal | null
): RefusableField[] | null {
  const alone = refusal?.code ? REFUSAL_CODES[refusal.code] : undefined;
  if (!refusal || !alone) return null;
  const listed = refusal.unsupported;
  if (Array.isArray(listed) && listed.every(item => typeof item === "string")) {
    const fields = REFUSABLE_FIELDS.filter(field => listed.includes(field));
    if (fields.length > 0) return fields;
  }
  return [alone];
}

/** #6969 (D2): the longest note a refusing node takes, else 2,048. */
export function refusedNoteMaxOf(refusal: Refusal | null): number {
  return resolveNoteMax(refusal?.maxNoteChars);
}

/**
 * #6803, #6969: whether an entry carries a refused field: a dismissal or a
 * write-in by its presence, a long note by its length against `maxNoteChars`.
 */
export function carriesRefused(
  entry: PinSubmissionEntry,
  field: RefusableField,
  maxNoteChars: number
): boolean {
  return field === "longNote"
    ? (entry.note?.length ?? 0) > maxNoteChars
    : entry[field] !== undefined;
}

/**
 * #6539, #6803: the same Submit without every entry that carries one of
 * `fields`, each left out whole with its note, under a new id, because the
 * entry set changed and the old id may be on record somewhere. Its `submitted`
 * holds only the pins it still sends, so the left-out entries stay staged.
 */
export function withoutFields(
  built: BuiltSubmission,
  fields: readonly RefusableField[],
  maxNoteChars: number
): BuiltSubmission {
  const entries = (built.request?.entries ?? []).filter(
    entry => !carriesAny(entry, fields, maxNoteChars)
  );
  const kept = new Set(entries.map(entry => entry.key));
  return {
    ...built,
    request:
      built.request && entries.length > 0
        ? { ...built.request, submissionId: makeSubmissionId(), entries }
        : null,
    submitted: Object.fromEntries(
      Object.entries(built.submitted).filter(([key]) => kept.has(key))
    ),
    stale: built.stale.filter(row => kept.has(row.key)),
  };
}

/** #6539: the same Submit without its dismissals (a plain message records none). */
export function withoutDismissals(built: BuiltSubmission): BuiltSubmission {
  return withoutFields(built, ["dismiss"], Number.POSITIVE_INFINITY);
}

/** #6803, #6969: whether an entry carries any of `fields`. */
export function carriesAny(
  entry: PinSubmissionEntry,
  fields: readonly RefusableField[],
  maxNoteChars: number
): boolean {
  return fields.some(field => carriesRefused(entry, field, maxNoteChars));
}

/**
 * #6803, #6969: the entries the older-node phase lists with their words when
 * nothing else can go: each carrying a refused write-in or long note. #6994
 * (SR8): an entry refused only for `wordsNotSent` is `refusedUnsentKeys`'s,
 * because its Clear forgets only the unsent words.
 */
export function refusedWordKeys(
  entries: readonly PinSubmissionEntry[],
  fields: readonly RefusableField[],
  maxNoteChars: number
): string[] {
  const withWords = fields.filter(
    field => field !== "dismiss" && field !== "wordsNotSent"
  );
  return entries
    .filter(entry => carriesAny(entry, withWords, maxNoteChars))
    .map(entry => entry.key);
}

export function refusalOf(error: unknown): Refusal | null {
  if (!(error instanceof ApiError)) return null;
  try {
    const body = JSON.parse(error.body ?? "") as Refusal;
    return { ...body, code: body.code ?? error.code };
  } catch {
    return { code: error.code, error: error.message };
  }
}

/** #6521 S2: the server's code for an entry a replayed Submit did not carry. */
export const NOT_IN_SUBMISSION = "pin_not_in_submission";

/** #6539: the server's code for a dismissal made on an older revision. */
export const STALE_DISMISS = "pin_dismiss_stale";

/**
 * #6994 (Task 14): a sent row's code for a pin an automatic pick answered.
 * Only the entry's note and write-in's words went (ER3), never its questions.
 */
export const AFTER_PICK_CODE = "pin_after_automatic_pick";

/**
 * A dropped entry the Submit keeps staged, so it goes again with its note: a
 * stale dismissal (#6539 R1) and a replay's entry not in the message already
 * sent (#6521 S2/N). #6768: its row offers nothing to clear. #6994 (PR-C,
 * SR7): and an entry the owning node held for words typed elsewhere, whose
 * staged choice must survive a real Send on a device that holds no words.
 */
export function keepsStaged(entry: Pick<PinSubmissionResult, "code">): boolean {
  return (
    entry.code === STALE_DISMISS ||
    entry.code === NOT_IN_SUBMISSION ||
    entry.code === PIN_WORDS_ELSEWHERE_CODE ||
    entry.code === PIN_WORDS_UNATTRIBUTED_CODE
  );
}

/** #6521 S2: what the dialog says after a lost response or a 5xx. */
export const UNCERTAIN_TEXT =
  "The answer did not come back, so the session may already have your answers. Send again: it finishes the same Submit and never delivers twice.";

/**
 * #6994 (R13, ER1): the hub's refusal of a request without `pinsClient`,
 * `PINS_CLIENT_OUTDATED_CODE` in `@hapi/protocol` (copied here, so this module
 * keeps out of Zod's bundle; pinsSubmitRecovery.test.ts keeps them equal).
 */
export const PINS_CLIENT_OUTDATED = "pins_client_outdated";

/**
 * #6458 (review D1): the Submit refusals the server returns only after it
 * found the id undelivered, in the session's chat and the named PM's
 * (`server/src/sync/pinSubmission.ts`). Any of them on a frozen request's dry
 * run proves it never arrived, so its pending record may go.
 */
const UNDELIVERED_CODES: ReadonlySet<string> = new Set([
  "session_active",
  "session_inactive",
  "parent_unavailable",
  "parent_mismatch",
  "pin_submission_empty",
  "pin_submission_too_large",
  // #6994 (R13): the hub answers it to a request without `pinsClient` only
  // after its dry run found the id undelivered.
  PINS_CLIENT_OUTDATED,
  // #6994 (PR-C): refused whole, before anything was composed.
  PIN_WORDS_UNATTRIBUTED_CODE,
]);

export function provesUndelivered(error: unknown): boolean {
  const code = refusalOf(error)?.code;
  return typeof code === "string" && UNDELIVERED_CODES.has(code);
}

/**
 * #6994 (R13, ER1): a pending Submit an older copy of the app saved carries no
 * `pinsClient`, so the hub refuses its replay once it finds the id undelivered.
 * Nothing of it arrived, so its pending record goes and the dialog builds the
 * staging again under a new id, where the unsent-words hold applies. True for
 * every such refusal: #6994 PR-B (PR-A2 errors-F2, step4-F1) a record another
 * tab or a prune already removed still proves this page's request came from
 * that older copy, so this current page rebuilds instead of showing the
 * out-of-date text it does not need.
 */
export function clearOutdatedPending(
  error: unknown,
  sessionId: string
): boolean {
  if (refusalOf(error)?.code !== PINS_CLIENT_OUTDATED) return false;
  if (loadPendingSubmission(sessionId)) clearPendingSubmission(sessionId);
  return true;
}

/**
 * #6994 (R9, issue item 1): a pin the preview sends keeps words no Submit
 * sends (a write-in not chosen, a question not added), so the one-press "Send
 * without" path stops at the preview, where that pin's sent row names them
 * before Send, instead of sending at once.
 */
export function sentKeepUnsent(
  preview: Pick<PinSubmissionResponse, "entries">,
  staged: StagedPins
): boolean {
  return preview.entries.some(
    e => e.outcome === "sent" && unsentWords(staged[e.key]) !== null
  );
}

/**
 * #6521 S2: a lost response (no HTTP answer) or a 5xx may have delivered. A
 * 501 is a definite answer (the node does not serve that Submit, #6458 review),
 * so it is not an unknown outcome.
 */
export function uncertainOf(error: unknown): { uncertain?: true } {
  if (error instanceof ApiError && (error.status < 500 || error.status === 501))
    return {};
  return { uncertain: true };
}

/** #6521 S2: the entries a frozen Submit was built from, by their stamps and (round 18) hashes. */
export function stampedSubmitted(
  pending: PendingSubmission
): Record<string, Readonly<StagedPin>> {
  return Object.fromEntries(
    Object.entries(pending.stamps).map(([key, updatedAt]) => {
      // Round 18 (RULE K): the hash the request went with, where kept.
      const sentHash = pending.versions?.[key];
      return [key, { updatedAt, sentHash } as StagedPin];
    })
  );
}

/**
 * The staged entries a pending Submit names that are still the version it
 * sent (round 18, RULE K: its stamp and hash), so a Retry of the frozen
 * request clears only those, and an entry edited since stays staged.
 */
export function subsetOf(
  staged: StagedPins,
  pending: PendingSubmission
): Record<string, StagedPin> {
  return Object.fromEntries(
    Object.entries(pending.stamps)
      .filter(([key, at]) =>
        stillSent(staged[key], at, pending.versions?.[key])
      )
      .map(([key]) => [key, staged[key] as StagedPin])
  );
}

/**
 * #6521 S2/S3 (ER-D2): a new Submit for the edits made after `delivered` went
 * out, without the questions and the identical notes the agent already has. An
 * entry left with nothing to say is cleared from staging, because the message
 * already delivered carried all of it. #6994 (round 12): a row with
 * `AFTER_PICK_CODE` keeps its questions, which that message did not carry.
 * #6994 (round 18): a question goes out as often as it is staged past the
 * copies the message carried, so one asked again after it is not stripped.
 */
export function withoutDelivered(
  next: BuiltSubmission,
  delivered: PinSubmissionRequest,
  result: PinSubmissionResponse,
  sessionId: string
): BuiltSubmission {
  if (!next.request) return next;
  // Only what the message carried: an entry the server dropped never reached
  // the agent, so its note and questions still go.
  const carried = new Set(
    result.entries.filter(e => e.outcome === "sent").map(e => e.key)
  );
  // #6994 (round 12): a row the automatic pick had already answered carried
  // only its note and write-in's words, so its questions are not the agent's.
  const afterPick = new Set(
    result.entries.filter(e => e.code === AFTER_PICK_CODE).map(e => e.key)
  );
  const sentByKey = new Map(
    delivered.entries.filter(e => carried.has(e.key)).map(e => [e.key, e])
  );
  const emptied: Record<string, Readonly<StagedPin>> = {};
  const entries = next.request.entries.flatMap(entry => {
    const sent = sentByKey.get(entry.key);
    if (!sent) return [entry];
    // #6994 (round 18): strip only as many copies of a question as the
    // delivered request carried, so one asked again after it still goes.
    const carriedCopies = new Map<string, number>();
    for (const q of sent.questions ?? [])
      carriedCopies.set(q, (carriedCopies.get(q) ?? 0) + 1);
    const questions = afterPick.has(entry.key)
      ? (entry.questions ?? [])
      : (entry.questions ?? []).filter(q => {
          const left = carriedCopies.get(q) ?? 0;
          carriedCopies.set(q, left - 1);
          return left <= 0;
        });
    const note =
      entry.note !== undefined && entry.note === sent.note
        ? undefined
        : entry.note;
    const { questions: _q, note: _n, ...rest } = entry;
    const stripped = {
      ...rest,
      ...(questions.length > 0 ? { questions } : {}),
      ...(note !== undefined ? { note } : {}),
    };
    const saysSomething =
      stripped.choice !== undefined ||
      // #6803: a write-in staged after a delivered Submit is new, so it goes.
      stripped.writeIn !== undefined ||
      stripped.note !== undefined ||
      (stripped.questions?.length ?? 0) > 0 ||
      stripped.steps !== undefined ||
      stripped.automaticPick !== undefined ||
      stripped.saved === true ||
      stripped.dismiss === true;
    if (saysSomething) return [stripped];
    const staged = next.submitted[entry.key];
    if (staged) emptied[entry.key] = staged;
    return [];
  });
  if (Object.keys(emptied).length > 0) clearSubmitted(sessionId, emptied);
  const kept = new Set(entries.map(e => e.key));
  return {
    ...next,
    request: entries.length > 0 ? { ...next.request, entries } : null,
    submitted: Object.fromEntries(
      Object.entries(next.submitted).filter(([key]) => kept.has(key))
    ),
    stale: next.stale.filter(row => kept.has(row.key)),
  };
}

/** #6768 (R3): said when the dialog re-checked instead of sending. */
export const STAGING_MOVED_TEXT = "Your answers changed, so check them again";

/**
 * #6768 (R3): staging moved on after this request was built, so sending it
 * would send what the operator no longer has staged, or leave out what they
 * added: an entry it sends changed or went, or an entry with something to send
 * is not the one the build read. An entry the build left out and that has not
 * changed (a held choice, ticks with no pin to send them to) is not a move, so
 * it never turns every Send into another check.
 */
export function stagingMovedSince(
  built: Pick<BuiltSubmission, "from" | "submitted">,
  staged: StagedPins
): boolean {
  for (const [key, entry] of Object.entries(built.submitted)) {
    if (staged[key]?.updatedAt !== entry.updatedAt) return true;
  }
  return Object.entries(staged).some(
    ([key, entry]) =>
      hasUpdates(entry) && built.from[key]?.updatedAt !== entry.updatedAt
  );
}

/**
 * What a held row's action does to staging before the dialog checks again:
 * #6969 (B2) `words` forgets the words a note-too-long or message-full row
 * names; #6994 (R2, R3) `note` adds the unsent words as the note, `question`
 * adds a question draft as a question, and `drafts` forgets only the drafts.
 * #6994 (PR-B, Task 6) `release` is Send without them: it changes no staging,
 * and lets this opening send the pin with its `wordsNotSent`, words kept.
 */
export type HeldAct =
  | "words"
  | "note"
  | "question"
  | "drafts"
  | "release"
  /** #6994 (PR-C): Send without the words typed elsewhere, with their count. */
  | `elsewhere:${number}`;

/**
 * #6994 (S2): a question draft can go as a question when it fits one (1,000
 * characters, five questions) and no dismissal is staged; else it goes as the
 * note (`addQuestion` refuses it there).
 */
export function draftFitsQuestion(
  entry: Readonly<StagedPin> | undefined
): boolean {
  const draft = unsentWords(entry)?.questionDraft?.trim();
  return (
    draft !== undefined &&
    draft.length <= STAGED_QUESTION_MAX_CHARS &&
    (entry?.questions?.length ?? 0) < STAGED_QUESTIONS_MAX &&
    entry?.dismiss !== true
  );
}

/**
 * Apply a held row's action. Built from the staged entry's own revision, kind
 * and via, because the dialog may not hold the pin (RM14). `release` adds the
 * pin's words, as they read now, to the opening's `released` set, so words
 * changed after it hold the pin again.
 */
export function applyHeldAct(
  sessionId: string,
  key: string,
  act: HeldAct,
  released?: Set<string>
): void {
  if (act.startsWith("elsewhere:")) {
    released?.add(elsewhereReleaseKey(key, Number(act.slice(10))));
    return;
  }
  if (act === "release") {
    const unsent = unsentWords(getStagedPins(sessionId)[key]);
    if (unsent) released?.add(unsentReleaseKey(key, unsent.text));
    return;
  }
  if (act === "words") return clearWords(sessionId, key);
  if (act === "drafts") return clearUnsent(sessionId, key);
  if (act === "note") return moveUnsentToNote(sessionId, key);
  const entry = getStagedPins(sessionId)[key];
  const draft = unsentWords(entry)?.questionDraft;
  if (!entry || draft === undefined) return;
  // Staged from a real pin, so its kind is one of the pin kinds.
  const pin: StagingPin = {
    key,
    revision: entry.rev,
    kind: entry.kind as StagingPin["kind"],
  };
  if (!addQuestion(sessionId, pin, draft, entry.via)) {
    moveUnsentToNote(sessionId, key, ["question"]);
  }
}

/**
 * #6994 (R6, RM7, SR8): the entries the older-node phase lists because the
 * node refused `wordsNotSent` and no refused write-in or long note lists them
 * already; their Clear calls `clearUnsent`, which keeps the note.
 */
export function refusedUnsentKeys(
  entries: readonly PinSubmissionEntry[],
  fields: readonly RefusableField[],
  maxNoteChars: number
): string[] {
  if (!fields.includes("wordsNotSent")) return [];
  const listed = new Set(refusedWordKeys(entries, fields, maxNoteChars));
  return entries
    .filter(entry => entry.wordsNotSent !== undefined && !listed.has(entry.key))
    .map(entry => entry.key);
}

/** True when every entry the session received is on record. */
export function allRecorded(result: PinSubmissionResponse): boolean {
  return result.entries.every(
    e => e.outcome !== "sent" || e.recorded !== false
  );
}

/**
 * What was sent and recorded leaves staging, and what the server dropped is
 * forgotten, except a stale dismissal (#6539 R1), whose pin is still open, and
 * an entry that carries a note or questions (#6768 R5), which stays until the
 * operator clears it; an entry delivered but not yet recorded stays staged, so
 * closing before Retry loses nothing. A sent row the automatic pick had already
 * answered (code `pin_after_automatic_pick`, first sent or replayed) keeps its
 * added questions, because only its note and write-in's words went (#6994).
 * Writes to the staging store.
 */
export function settleStaging(
  sessionId: string,
  result: PinSubmissionResponse,
  submitted: Readonly<Record<string, Readonly<StagedPin>>>,
  stamps?: Readonly<Record<string, number>>
): void {
  // #6539 R1: a stale dismissal stays staged, even when the pin's save went.
  // #6521 S2/N: on a replay, an entry "not in the message already sent" was
  // never delivered, so it is still staged (a stale dismissal N keeps among
  // them), never forgotten.
  const keep = new Set(result.entries.filter(keepsStaged).map(e => e.key));
  // #6521 S2: an entry edited since the request was built is the operator's
  // newer answer and is never dropped. #6768 (review H1): on every path, so the
  // stamps come from what was submitted when no frozen Submit gives them.
  const current = getStagedPins(sessionId);
  const unchanged = (key: string): boolean =>
    current[key]?.updatedAt ===
    (stamps ? stamps[key] : submitted[key]?.updatedAt);
  // #6768 R5: a dropped pin's note and questions never reached the agent, so
  // they stay, even when its save went as a sent row under the same key.
  // #6803 (R11): so do its write-in words, chosen or a draft, and #6969
  // (R-2) a question draft.
  for (const e of result.entries) {
    if (e.outcome === "dropped" && hasOwnWords(current[e.key])) {
      keep.add(e.key);
    }
  }
  const done: Record<string, Readonly<StagedPin>> = {};
  for (const entry of result.entries) {
    const staged = submitted[entry.key];
    if (
      entry.outcome === "sent" &&
      entry.recorded !== false &&
      staged &&
      !keep.has(entry.key)
    ) {
      done[entry.key] = staged;
    }
  }
  settleHeldPicks(sessionId, done); // #6994 (RM1): words sent keep the pick off
  // #6994 (round 10): an after-pick send delivers no questions, so they stay.
  const afterPick = result.entries.filter(e => e.code === AFTER_PICK_CODE);
  clearSubmitted(sessionId, done, new Set(afterPick.map(e => e.key)));
  dropPins(
    sessionId,
    result.entries
      .filter(
        e => e.outcome === "dropped" && !keep.has(e.key) && unchanged(e.key)
      )
      .map(e => e.key)
  );
}
