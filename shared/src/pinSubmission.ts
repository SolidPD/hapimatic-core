// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { PIN_MAX_OPEN_PER_SESSION, PinKeySchema, PinSchema } from "./pins";

// Its own module, not pins.ts: the main web bundle already loads pins.ts (through
// schemas.ts), and these schemas are needed only by the Submit path, which is
// code-split (#6450).

/** Where an answer was made: the Pins tab or the inline chat card. */
export const PIN_SUBMISSION_VIAS = ["pins", "chat"] as const;
/** A submission request, refused before parsing. Notes and questions make it large. */
export const PIN_SUBMISSION_REQUEST_MAX_BYTES = 256 * 1024;
export const PIN_SUBMISSION_MAX_ENTRIES = PIN_MAX_OPEN_PER_SESSION;
export const PIN_SUBMISSION_MAX_QUESTIONS = 5;
/**
 * One question's length, chosen so a typical Submit fits one pin's 8 KiB history
 * (`PIN_ANSWERS_MAX_BYTES`). Not a guarantee: the caps count characters, and a
 * Submit is recorded whole, so five full questions with a full note, or non-ASCII
 * text, can leave that pin's history over 8 KiB.
 */
export const PIN_SUBMISSION_QUESTION_MAX_CHARS = 1000;
/** An IANA zone name; the longest real one is 32 characters. */
export const PIN_SUBMISSION_TIME_ZONE_MAX_CHARS = 64;
/**
 * #6969 (D1): an entry's note, at most. The agent's message carries it whole;
 * the pin's record keeps at most `PIN_ANSWER_NOTE_MAX_CHARS` of it, marked where
 * it was shortened (`shortenStoredNote`). Each node states it on its pin
 * responses (`noteMaxChars`), so the web counts against the session's own node.
 */
export const PIN_SUBMISSION_NOTE_MAX_CHARS = 10_000;
/**
 * #6969 (D4): a write-in's length, at most. Its own name, so #6487 may lower
 * the record cap without moving it; at most `PIN_LEGACY_NOTE_MAX_CHARS`.
 */
export const PIN_SUBMISSION_WRITE_IN_MAX_CHARS = 2048;
/**
 * The operator's own message, at most, when it rides a Submit (`message` on the
 * request). Their words are not a pin answer and are recorded on no pin, so no
 * record cap applies; the composed message still keeps to
 * `PIN_ANSWERS_MESSAGE_MAX_CHARS`, whatever this allows.
 */
export const PIN_SUBMISSION_MESSAGE_MAX_CHARS = 20_000;
/** A node that predates `message` refused it; the hub answers 501 with this code. */
export const PIN_MESSAGE_UNSUPPORTED_CODE = "pin_message_unsupported";

/**
 * The fields a dismissal refuses beside it (#6539): each one answers the pin, or
 * changes its automatic pick, which a dismissal ends.
 */
const PIN_DISMISS_EXCLUDES = [
  "choice",
  "label",
  "writeIn",
  "steps",
  "questions",
  "automaticPick",
] as const;

/**
 * One pin's staged answer as the PWA sends it. Strict, so `by` can never come
 * from a client. `rev` is required, unlike the agent's resolve: an answer that
 * silently bound to the current revision would settle a question the operator
 * never saw, which is what `moot` exists to prevent. K and F add their own
 * optional fields here; G added `saved` (#6453): the device that saved a pin's
 * files stages it so its Submit is enabled, but the server's own record of the
 * unreported save decides what the message reports. N added `dismiss` (#6539):
 * the operator dismissed the pin without answering it. A dismissal may carry a
 * note and `saved`, and nothing else: an answer beside it would contradict it.
 * #6803 added `writeIn`: the operator's own answer instead of an option.
 * #6994 (PR-B) added `wordsNotSent`: typed words this entry does not carry.
 */
export const PinSubmissionEntrySchema = z
  .strictObject({
    key: PinKeySchema,
    rev: z.number().int().positive(),
    choice: z.string().min(1).max(64).optional(),
    /** The option's label when it was chosen, for a choice on an older revision. */
    label: z.string().max(200).optional(),
    /**
     * #6803: the operator's own answer, in their own words, instead of one of
     * the pin's options; it settles the pin like a choice. An older node
     * refuses the field (400), so a write-in is never sent through Submit to a
     * node that could not record it.
     */
    writeIn: z
      .string()
      .max(PIN_SUBMISSION_WRITE_IN_MAX_CHARS)
      .refine(text => text.trim() !== "", "must not be blank")
      .optional(),
    note: z.string().max(PIN_SUBMISSION_NOTE_MAX_CHARS).optional(),
    questions: z
      .array(z.string().min(1).max(PIN_SUBMISSION_QUESTION_MAX_CHARS))
      .max(PIN_SUBMISSION_MAX_QUESTIONS)
      .optional(),
    steps: z
      .strictObject({
        done: z.number().int().nonnegative(),
        total: z.number().int().positive(),
      })
      .optional(),
    /**
     * Report this pin's automatic-pick change to the agent (#6452, ruling D5).
     * Only a flag: the server builds the `{at, local}` or `{off: true}` it sends
     * from its own state, never from the client.
     */
    automaticPick: z.literal(true).optional(),
    /** #6453: this device saved the pin's files ("Save to session folder"). */
    saved: z.literal(true).optional(),
    /**
     * #6539: close this pin as dismissed and tell the agent, in the same
     * transaction as the message. An older node refuses the field (400), so a
     * dismissal is never sent to a node that could not record it.
     */
    dismiss: z.literal(true).optional(),
    /**
     * #6994 (R1c, PR-B): words the operator typed on this pin that this entry
     * does not carry (an unchosen write-in draft, a question draft), counted,
     * never the words. `from` takes free strings on purpose, so a later source
     * value is not a raw 400 at an older peer; the server keeps the known ones.
     * Any entry may carry it, a dismissal included. An older node refuses the
     * field (400), so the web leaves such an entry out whole there.
     */
    wordsNotSent: z
      .strictObject({
        chars: z.number().int().positive().max(1_000_000),
        from: z.array(z.string().min(1).max(40)).min(1).max(4),
      })
      .optional(),
    via: z.enum(PIN_SUBMISSION_VIAS),
  })
  .superRefine((entry, ctx) => {
    if (
      !hasPinAnswer(entry) &&
      entry.automaticPick === undefined &&
      entry.saved !== true &&
      entry.dismiss !== true
    ) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message:
          "must carry a choice, a note, a question, steps, an automatic-pick change, a save or a dismissal",
      });
    }
    if (entry.dismiss === true) {
      for (const field of PIN_DISMISS_EXCLUDES) {
        if (entry[field] !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "does not go with a dismissal",
          });
        }
      }
    }
    // #6803: a write-in is the answer instead of an option, and steps answer
    // a different kind of pin.
    if (entry.writeIn !== undefined) {
      if (entry.choice !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["writeIn"],
          message: "does not go with a choice",
        });
      }
      if (entry.steps !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["writeIn"],
          message: "does not go with steps",
        });
      }
    }
    if (entry.label !== undefined && entry.choice === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "only goes with a choice",
      });
    }
    if (entry.steps && entry.steps.done > entry.steps.total) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", "done"],
        message: "must not exceed total",
      });
    }
  });
export type PinSubmissionEntry = z.infer<typeof PinSubmissionEntrySchema>;

/**
 * True when an entry answers anything: a choice, a non-blank write-in (#6803),
 * a non-blank note, a question, or steps. An entry that only carries `saved`
 * (#6453) does not, and neither does a dismissal (#6539), which closes the
 * question without answering it.
 */
export function hasPinAnswer(
  entry: Pick<
    PinSubmissionEntry,
    "choice" | "writeIn" | "note" | "questions" | "steps"
  >
): boolean {
  return (
    entry.choice !== undefined ||
    (entry.writeIn !== undefined && entry.writeIn.trim() !== "") ||
    (entry.note !== undefined && entry.note.trim() !== "") ||
    (entry.questions?.length ?? 0) > 0 ||
    entry.steps !== undefined
  );
}

/**
 * `POST .../pin-answers`. The same `submissionId` on a retry delivers no second
 * message and records nothing twice. `dryRun` checks and composes without
 * sending, for the Submit dialog's preview.
 */
export const PinSubmissionRequestSchema = z.strictObject({
  submissionId: z
    .string()
    .regex(
      /^[A-Za-z0-9_-]{8,80}$/,
      "must be 8 to 80 letters, digits, '-' or '_'"
    ),
  dryRun: z.boolean().optional(),
  /**
   * The submitting browser's IANA zone. The summary line uses it when the
   * operator set no Time Log timezone; the server ignores an unknown zone.
   */
  timeZone: z
    .string()
    .min(1)
    .max(PIN_SUBMISSION_TIME_ZONE_MAX_CHARS)
    .optional(),
  entries: z
    .array(PinSubmissionEntrySchema)
    .min(1)
    .max(PIN_SUBMISSION_MAX_ENTRIES),
  /**
   * Relay the answers to this running session, the stopped session's Project
   * Manager, instead (#6454): its spawn parent, or a session whose live dashboard
   * names it in a lane, on the same node. The answers are still recorded on the
   * stopped session's pins. An older node refuses the field (400), so nothing is
   * sent to the wrong place.
   */
  deliverTo: z.string().min(1).max(200).optional(),
  /**
   * What the operator typed in the prompt field, delivered in the SAME user
   * message as the answers, after the answers block (`appendOperatorMessage`
   * says why after, never before). It is chat text: recorded on no pin, and
   * sent only when at least one entry is. Never with `deliverTo`, because a
   * relay goes to another session's chat; the server refuses the pair. An
   * older node refuses the field (400), so the hub answers 501
   * `pin_message_unsupported` and nothing is sent.
   */
  message: z
    .string()
    .max(PIN_SUBMISSION_MESSAGE_MAX_CHARS)
    .refine(text => text.trim() !== "", "must not be blank")
    .optional(),
  /**
   * #6994 (R13, ER1): the submitting copy of the app's id, one per origin
   * store. Every Submit a copy with the unsent-words hold builds carries it;
   * the hub's `/api` route answers 426 `pins_client_outdated` to an
   * undelivered request without it, so a copy that predates the hold cannot
   * send a bare pick. The hub strips it before it calls the session's node,
   * whose own schema (an older peer's included) never sees it.
   */
  pinsClient: z
    .string()
    .regex(
      /^[A-Za-z0-9_-]{8,80}$/,
      "must be 8 to 80 letters, digits, '-' or '_'"
    )
    .optional(),
});
export type PinSubmissionRequest = z.infer<typeof PinSubmissionRequestSchema>;

/** #6994 (R13): the hub's refusal of a Submit from a copy of the app without `pinsClient`. */
export const PINS_CLIENT_OUTDATED_CODE = "pins_client_outdated";
/**
 * #6994 (R13): its text, which an older copy of the dialog shows as it is
 * (`PinsSubmitDialog`'s error phase), so it names the one way out. PR-A2
 * (errors-F1): Refresh in the title bar, then the update banner in Settings.
 * Refresh reloads and then looks for the new version, which puts the banner
 * there; a reload alone under the old service worker serves the old page
 * again, and the banner's tap is what moves the page to the new one. PR-B
 * (PR-A2 errors-F1, the Pins PM's Q1): a full-screen thread hides the title
 * bar, so the text names its Exit full-screen thread control as the screen
 * shows it (`SessionChat.tsx`).
 */
export const PINS_CLIENT_OUTDATED_TEXT =
  "Nothing was sent. This page is out of date: tap Refresh in the title bar (in a full-screen thread, tap Exit full-screen thread first), then the update banner in Settings, and send again";

/**
 * #6994 (PR-C, R16, SR11, N1): the sending tab's id rides a Submit as this
 * header, never a body field, because the request schema is strict and a hub
 * before PR-C ignores a header. The hub forwards both ids to the owning node
 * as headers, since it strips `pinsClient` from the body (R13).
 */
export const PINS_TAB_HEADER = "X-Hapi-Pins-Tab";
export const PINS_CLIENT_HEADER = "X-Hapi-Pins-Client";
/** A settling entry held because words were typed on its pin elsewhere. */
export const PIN_WORDS_ELSEWHERE_CODE = "pin_words_elsewhere";
/**
 * The Pins PM's PR-C revision of N2 and SR12 (2026-12-10): a Submit that does
 * not name both ids is refused whole, 409, while a mark stands on any of its
 * pins, because a page from before PR-C forgets a per-entry dropped choice it
 * does not keep staged and re-previews on every 426.
 */
export const PIN_WORDS_UNATTRIBUTED_CODE = "pin_words_unattributed";
export const PIN_WORDS_UNATTRIBUTED_TEXT =
  "Nothing was sent. Words are typed on a pin in this Submit on another device, address, or tab, which this page cannot see: send them from there, or refresh this page (tap Refresh in the title bar, then the update banner in Settings) and send again";

/** One entry's outcome. A `moot` entry was recorded but changed nothing. */
export const PinSubmissionResultSchema = z
  .object({
    key: z.string(),
    outcome: z.enum(["sent", "dropped"]),
    /** Why it was dropped, or why recording failed. */
    reason: z.string().optional(),
    code: z.string().optional(),
    /** Answered against an older revision; recorded moot. */
    stale: z.boolean().optional(),
    moot: z.boolean().optional(),
    /** False when delivered but not recorded (retry with the same `submissionId`). */
    recorded: z.boolean().optional(),
    pin: PinSchema.optional(),
    /** #6994 (PR-C): a held entry's count of the marks' words, never the words. */
    wordsChars: z.number().int().nonnegative().optional(),
  })
  .loose();
export type PinSubmissionResult = z.infer<typeof PinSubmissionResultSchema>;

export const PinSubmissionResponseSchema = z
  .object({
    submissionId: z.string(),
    /** The exact message, also for a dry run. */
    text: z.string(),
    delivered: z.boolean(),
    denied: z
      .object({ hookId: z.string(), reason: z.string() })
      .loose()
      .optional(),
    entries: z.array(PinSubmissionResultSchema),
    openPinCount: z.number().int().nonnegative(),
    /** The session the message went to, when relayed to a Project Manager (#6454). */
    deliveredTo: z.string().optional(),
    /**
     * Whether the operator's own words (`message` on the request) are in the
     * delivered message: true when they were sent or already had been, false
     * when the Submit succeeded without sending a message at all (only saves
     * the agent already had). Absent when the request carried none, on a dry
     * run, and when nothing was delivered. The web drops the words from the
     * prompt field only on true.
     */
    messageDelivered: z.boolean().optional(),
  })
  .loose();
export type PinSubmissionResponse = z.infer<typeof PinSubmissionResponseSchema>;
