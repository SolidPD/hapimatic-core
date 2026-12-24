// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { isUnsafePathSegment } from "./capabilityCatalog/pathSegment";
import { addLaneIssues, PinLanesSchema } from "./pinDashboard";
import { isPinIdShaped, PinIdSchema } from "./pinId";
import { canonicalJson, utf8ByteLength } from "./throughput";

// Pins: every decision a session needs from the operator, as a typed record
// (issue #6447, epic #6446; design of record: docs/design/pins/design-brief.md).
// This module is the SINGLE cross-package contract for a pin — the SQLite store,
// the three route surfaces, the agent tools and the Pins tab all validate against
// it, so a later sub-issue adds its fields here rather than growing its own shape.
//
// ## Input is strict, records are loose
//
// What an agent sends is strict: `.passthrough()` would keep a posted `status`,
// Zod's default strip would silently lose a misspelled `consequences`, and a
// stray `tick` field would bump the revision on every loop tick. Every rejection
// names the key, so the agent can correct it. What the server returns is loose,
// because a newer peer's added field must survive a hub and an older web client.
//
// ## The key is one safe segment
//
// `/` is refused because the typed MCP tool layer refuses it in a path segment,
// so a slash key could never be updated. A key is one safe path segment, but not a
// safe folder name on every disk (`:` and reserved names on Windows, case on a
// case-insensitive disk), so a pin's files go in `pinFolderName(key)`
// (`shared/src/pinFiles.ts`, #6453).

/**
 * Pins is on by default (#6458). `HAPI_PINS_ENABLED` set to anything but `1` /
 * `true` / `yes` turns it off on one instance; `server/src/config/pinsConfig.ts`
 * (`resolvePinsEnabled`) is the one reader.
 */
export const PINS_DEFAULT_ENABLED = true;

export const PIN_KINDS = [
  "decision",
  "steps",
  "variants",
  "review",
  "dashboard",
  "detected",
] as const;
export const PIN_STAKES = ["reversible", "costly", "irreversible"] as const;
export const PIN_RISKS = ["low", "medium", "high"] as const;
/**
 * `open` needs the operator and counts toward the badge. `live` is a dashboard,
 * which is never answered and never counts. The rest are closed.
 */
export const PIN_STATUSES = [
  "open",
  "live",
  "answered",
  "auto-answered",
  "withdrawn",
  "dismissed",
] as const;
export const PIN_CHANGES = [
  "created",
  "updated",
  "answered",
  "withdrawn",
  "dismissed",
  "starred",
  // #6452: an automatic pick moved, turned off or on, or rescheduled after a
  // late deadline. Never a content change, so the revision does not move.
  "rescheduled",
  /** "Save to session folder" copied the pin's files (#6453). */
  "saved",
] as const;
export const PIN_ANSWER_BY = ["operator", "agent", "auto"] as const;
/**
 * The kinds an automatic pick may decide (#6452, ruling D4): the ones the
 * operator answers by choosing an option. An automatic "answer" to a steps or
 * review pin would close it with the work undone.
 */
export const PIN_AUTO_PICK_KINDS = ["decision", "variants"] as const;
/** Who set a pin's running automatic pick, or `off` when the operator stopped it (#6452). */
export const PIN_DEADLINE_BY = ["agent", "operator", "off"] as const;
export type PinDeadlineBy = (typeof PIN_DEADLINE_BY)[number];

export type PinKind = (typeof PIN_KINDS)[number];
export type PinStakes = (typeof PIN_STAKES)[number];
export type PinRisk = (typeof PIN_RISKS)[number];
export type PinStatus = (typeof PIN_STATUSES)[number];
export type PinChange = (typeof PIN_CHANGES)[number];
export type PinAnswerBy = (typeof PIN_ANSWER_BY)[number];

/** Canonical JSON of a pin's content, in UTF-8 bytes. */
export const PIN_CONTENT_MAX_BYTES = 32 * 1024;
/** A write request, refused before parsing. Leaves room for JSON whitespace. */
export const PIN_REQUEST_MAX_BYTES = 64 * 1024;
export const PIN_MAX_OPEN_PER_SESSION = 100;
export const PIN_MAX_PER_SESSION = 500;
export const PIN_MAX_ANSWERS = 20;
/** A pin's whole history, which the content cap does not cover. */
export const PIN_ANSWERS_MAX_BYTES = 8 * 1024;
/**
 * #6969 (D4): the longest note every node before #6969 takes in a Submit and
 * parses in a stored answer. Frozen, because it describes shipped binaries.
 */
export const PIN_LEGACY_NOTE_MAX_CHARS = 2048;
/**
 * An answer's note as the pin's record keeps it. The store cuts to it after
 * cleaning (#6450), because neutralizing an approval token lengthens the text
 * and every read checks it. #6969: at most {@link PIN_LEGACY_NOTE_MAX_CHARS},
 * because an older node refuses a whole pin list holding a longer stored note;
 * a longer note reaches the agent whole in its message and is stored shortened
 * and marked ({@link shortenStoredNote}), so #6487 may lower this cap.
 */
export const PIN_ANSWER_NOTE_MAX_CHARS = 2048;
/** An agent's pin title, at most (`pin_post`, a `hapi_pin` fence, a federation write). */
export const PIN_TITLE_MAX_CHARS = 200;
/**
 * A title the server writes into its own pin (#6739: a Detected pin, a mirrored
 * prompt), at most: one complete sentence or a whole quoted line, never cut.
 * Past it the writer stores its fixed label and puts the whole text in the pin's
 * body (ruling RV-1). It is the bound the prompt mirror puts on the same text in
 * a pin's context (`CONTEXT_MAX_CHARS`, pinPromptMirror.ts), and a test there
 * keeps the two equal. Only {@link ServerPinContentSchema} allows it.
 */
export const PIN_SERVER_TITLE_MAX_CHARS = 4000;
export const PIN_LIST_DEFAULT_LIMIT = 200;
export const PIN_LIST_MAX_LIMIT = 500;
/** Server-created pins only (#6455), so an agent cannot overwrite or withdraw one. */
export const PIN_RESERVED_KEY_PREFIXES = ["prompt:", "detected:"] as const;

/**
 * #6456: the most pin IDs one pin may name in `repeats`, and the longest reason a
 * closure keeps.
 */
export const PIN_REPEATS_MAX = 8;
export const PIN_CLOSURE_REASON_MAX_CHARS = 500;

const PIN_TEXT_MAX_CHARS = 16 * 1024;

/**
 * An approval token, as the server's acceptor matches it
 * (`USER_APPROVAL_ACCEPT_REGEX`, server/src/services/approvalTokens.ts): unanchored,
 * so it is found anywhere in a text. Kept equal by
 * `server/src/sync/pinSubmission.test.ts`.
 */
export const APPROVAL_TOKEN_PATTERN = /USER-APPROVAL-[A-Z2-9]{4}-[A-Z2-9]{4}/;

export const PinKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,199}$/,
    "must be 1 to 200 characters of letters, digits, '.', '_', ':' or '-', starting with a letter, digit or '_'; a '/' is not allowed, so write pm26:release-go"
  )
  .refine(key => !isUnsafePathSegment(key), "must not contain '..'")
  // #6450: the key reaches the operator's Submit message verbatim, and the approval
  // hook accepts a token anywhere in a user message, so a key carrying the agent's
  // own pending token would mint its approval. Pins never carry approvals.
  .refine(
    key => !APPROVAL_TOKEN_PATTERN.test(key),
    "must not contain an approval token (USER-APPROVAL-…)"
  )
  // #6574 (R10): a key shaped like a pin ID would be read as one by anyone who
  // pastes it, and every pin already has a server-owned ID; refuse it so a key and
  // an ID can never be confused.
  .refine(
    key => !isPinIdShaped(key),
    "must not look like a pin ID (pin- and ten characters): the server gives every pin its own ID; read another session's pin with pin_get({id})"
  );

/** True for a key only the server may create, withdraw, or resolve (#6455). */
export function isReservedPinKey(key: string): boolean {
  return PIN_RESERVED_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
}

/** Only `http:` and `https:`, because a `javascript:` link rendered on the PWA origin could read the login token. */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * A path below the session's working directory, such as `GeneratedFiles/x.png`.
 * Refused now rather than where it is read, because a stored value outlives a later
 * tightening. `%` goes too, because a reader that decodes it would see `%2e%2e`.
 */
function isWorkingTreePath(path: string): boolean {
  return (
    !/^(?:\/|~|[A-Za-z]:)|[\\%]|\p{Cc}/u.test(path) &&
    !path.split("/").includes("..")
  );
}

const PinLinkSchema = z
  .string()
  .max(2048)
  .refine(isHttpUrl, "must be an http or https URL");

export const PinEvidenceSchema = z.strictObject({
  type: z.enum(["image", "diff", "page"]),
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine(
      isWorkingTreePath,
      "must be a relative path below the session's working directory, such as GeneratedFiles/x.png"
    ),
  label: z.string().max(200).optional(),
});
export type PinEvidence = z.infer<typeof PinEvidenceSchema>;

export const PinOptionSchema = z.strictObject({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(200),
  consequence: z.string().max(1000).optional(),
});
export type PinOption = z.infer<typeof PinOptionSchema>;

/** One run of a step: plain words, a real link, or a tap-to-copy value. */
export const PinStepPartSchema = z.union([
  z.strictObject({ text: z.string().min(1).max(1000) }),
  z.strictObject({ link: PinLinkSchema, label: z.string().min(1).max(200) }),
  z.strictObject({
    copy: z.string().min(1).max(2000),
    label: z.string().max(200).optional(),
  }),
]);
export type PinStepPart = z.infer<typeof PinStepPartSchema>;

export const PinStepSchema = z.strictObject({
  id: z.string().min(1).max(64),
  where: z.string().min(1).max(200),
  parts: z.array(PinStepPartSchema).min(1).max(10),
});
export type PinStep = z.infer<typeof PinStepSchema>;

/**
 * An `ifUnanswered.after` duration (`PT4H`, `P1DT2H`) in milliseconds. The
 * schema below admits only days, hours and minutes, so those are all it reads.
 * The server arms a deadline with this (#6452), so the schema and the store
 * cannot disagree about how long a duration is.
 */
export function pinDeadlineAfterMs(after: string): number {
  const part = (unit: string): number =>
    Number(new RegExp(`(\\d+)${unit}`).exec(after)?.[1] ?? 0);
  const minutes = part("D") * 1440 + part("H") * 60 + part("M");
  return minutes * 60_000;
}

/** A zero duration would let an automatic pick fire before anyone could answer. */
function isPlausibleDeadline(after: string): boolean {
  const ms = pinDeadlineAfterMs(after);
  return ms > 0 && ms <= 365 * 86_400_000;
}

/** An operator's deadline must be at least this far ahead (#6452). */
export const PIN_DEADLINE_MIN_LEAD_MS = 60_000;
/** ... and at most this far ahead, matching the longest `after`. */
export const PIN_DEADLINE_MAX_AHEAD_MS = 365 * 86_400_000;
/**
 * A pick that comes due more than this late (an outage, an inactive session,
 * Pins switched off) is rescheduled instead of fired (#6452, ruling D2) ...
 */
export const PIN_DEADLINE_LATE_GRACE_MS = 3_600_000;
/** ... to this far ahead, so the operator sees it before it fires. */
export const PIN_DEADLINE_LATE_NOTICE_MS = 900_000;

/**
 * #6994 (PR-C, R16, ER4): an unsent-words mark lives this long after its last
 * renewal. A tab renews it at least once per 30 s bound while its words stay on
 * an open pin and its page is visible (round 15, `UNSENT_MARK_BOUND_MS` in the
 * web's words guard); the second constant, once that renewal's period, caps a
 * node's retry hint on the tab's marks.
 */
export const PIN_UNSENT_MARK_TTL_MS = 15 * 60_000;
export const PIN_UNSENT_MARK_RENEW_MS = 5 * 60_000;
/** The id rule of a Submit's `pinsClient` (#6994 R13), for both mark ids. */
export const PinsIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,80}$/,
    "must be 8 to 80 letters, digits, '-' or '_'"
  );
/**
 * #6994 (PR-C, R16, SR11, N1): a tab's count-only mark that it holds words on an
 * open pin, never the words: `pinsClient` is the device or address (one per
 * origin store), `pinsTab` the tab (one per tab), and `unstaged` says the count
 * includes words this address's storage does not hold yet (round 23, B: field
 * text not yet staged, or staged words not yet written). `chars: 0` clears
 * this tab's mark.
 */
export const PinUnsentWordsRequestSchema = z.strictObject({
  pinsClient: PinsIdSchema,
  pinsTab: PinsIdSchema,
  chars: z.number().int().nonnegative().max(1_000_000),
  unstaged: z.boolean(),
});
export type PinUnsentWordsRequest = z.infer<typeof PinUnsentWordsRequestSchema>;

export const PinIfUnansweredSchema = z.strictObject({
  option: z.string().min(1).max(64),
  // A duration, not an instant: an agent computing `now + 4h` on each loop tick
  // would change the content, bump the revision, and push the deadline forever.
  // #6452 derives the instant from it when the pick is set. After that an
  // agent revision can only move it later, a re-raise or a late pick re-arms
  // it from now, and a re-post that changes nothing leaves it alone.
  after: z
    .string()
    .regex(
      /^P(?=\d|T\d)(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?)?$/,
      "must be an ISO-8601 duration such as PT4H or P1DT2H"
    )
    .refine(isPlausibleDeadline, "must be longer than zero and at most a year"),
});
export type PinIfUnanswered = z.infer<typeof PinIfUnansweredSchema>;

/**
 * What an agent authors, with no cross-field rules. Kept separate from
 * {@link PinContentSchema} because Zod's `.pick`/`.omit`/`.partial` handling of a
 * refined object varies by version.
 *
 * A field added here later must be optional with no `.default()`, because a default
 * changes the canonical JSON of every stored row: an identical re-post would then
 * bump an open pin's revision and earn an answered pin a 409.
 *
 * `title` is an agent's limit ({@link PIN_TITLE_MAX_CHARS}). A stored row may hold
 * a server-made title of up to {@link PIN_SERVER_TITLE_MAX_CHARS} (#6739,
 * {@link ServerPinContentSchema}), so a stored row must never be re-validated
 * with {@link PinContentSchema}: it would refuse that title. Stored rows are read
 * with a bare `JSON.parse` today (pinStore.ts).
 */
export const PinContentObjectSchema = z.strictObject({
  key: PinKeySchema,
  kind: z.enum(PIN_KINDS),
  title: z.string().min(1).max(PIN_TITLE_MAX_CHARS),
  /** Markdown. */
  context: z.string().max(PIN_TEXT_MAX_CHARS).optional(),
  evidence: z.array(PinEvidenceSchema).max(20).optional(),
  options: z.array(PinOptionSchema).max(12).optional(),
  steps: z.array(PinStepSchema).max(30).optional(),
  recommended: z.string().min(1).max(64).optional(),
  rationale: z.string().max(2000).optional(),
  // Required with no default: a pin that omitted them must never read as the
  // reversible, low-risk pin an automatic pick is allowed on.
  stakes: z.enum(PIN_STAKES),
  risk: z.enum(PIN_RISKS),
  blocking: z.boolean().default(false),
  ifUnanswered: PinIfUnansweredSchema.optional(),
  /**
   * A Project Manager's lanes, on a `dashboard` pin only (#6454). Optional with no
   * default, so a pin stored before #6454 keeps its canonical JSON and revision.
   * The contract and its producer are in `./pinDashboard`.
   */
  lanes: PinLanesSchema.optional(),
  /**
   * A mirrored prompt's request was first seen pending under this host pid
   * (#6527, CR2-CM2): the prompt mirror writes it and reads it back after a
   * server restart, so a resumed process that still lists a dead process's
   * request neither reopens its pin nor keeps it live. Top-level and optional
   * with no default (above); the server sets it, and an agent's write that
   * carries it is refused.
   */
  requestHostPid: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Set by the server on a mirrored prompt; leave it out."),
  /**
   * #6456: the pins this one repeats, by pin ID. What each does depends on the pin
   * it names: an open pin of this session is replaced by this one when this one is
   * created; an open Detected pin of this session is linked, and closes when every
   * pin linked to it is settled; another session's pin is followed, so this one
   * closes when that one is decided and stays open when it is only withdrawn,
   * unless this session's working folder is gone (#7198). Optional with no default
   * (above).
   */
  repeats: z
    .array(PinIdSchema)
    .max(PIN_REPEATS_MAX)
    .optional()
    .describe(
      "Pin IDs this pin repeats: an open pin of your own session that this one replaces, an open Detected pin of your session that this one answers, or another session's pin whose ask this one copies: this pin closes when that one is decided (answered, picked automatically, dismissed, resolved, ruled on, or retired) and stays open when it is only withdrawn, unless your session's working folder is gone."
    ),
  /** Required on every pin, for any surface that cannot render it. */
  plainText: z
    .string()
    .max(PIN_TEXT_MAX_CHARS)
    .refine(text => text.trim().length > 0, "must not be blank"),
});
export type PinContent = z.infer<typeof PinContentObjectSchema>;

/** The fields the automatic-pick rule reads. */
export type AutoPickFields = Pick<
  PinContent,
  "kind" | "stakes" | "risk" | "options" | "ifUnanswered"
>;

/** Whether a kind may carry an automatic pick (#6452, ruling D4). */
export function isAutoPickKind(kind: string): boolean {
  return (PIN_AUTO_PICK_KINDS as readonly string[]).includes(kind);
}

/**
 * The safety boundary for automatic picks (#6452): a decision or variants pin,
 * reversible, low risk, whose named option exists. The schema rule, the
 * deadline route and the scheduler's fire-time re-check all call this, so the
 * three cannot disagree. Typed loosely enough to take a stored record, because
 * the scheduler re-checks content that may have been written by an older build.
 */
export function isAutoPickEligible(pin: AutoPickFields): boolean {
  const pick = pin.ifUnanswered;
  if (!pick) return false;
  return (
    isAutoPickKind(pin.kind) &&
    pin.stakes === "reversible" &&
    pin.risk === "low" &&
    (pin.options ?? []).some(option => option.id === pick.option)
  );
}

function addDuplicateIdIssues(
  ids: readonly string[],
  path: string,
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>();
  ids.forEach((id, index) => {
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: [path, index, "id"],
        message: `duplicate id "${id}"`,
      });
    }
    seen.add(id);
  });
}

/**
 * A pin's cross-field rules, shared by {@link PinContentSchema} and
 * {@link ServerPinContentSchema} (#6739). A named function, not a derived schema,
 * because zod refuses to `.extend` a refined object and its handling of derived
 * refined objects varies by version (see {@link PinContentObjectSchema}).
 */
function addPinContentIssues(pin: PinContent, ctx: z.RefinementCtx): void {
  addDuplicateIdIssues(
    (pin.options ?? []).map(o => o.id),
    "options",
    ctx
  );
  addDuplicateIdIssues(
    (pin.steps ?? []).map(s => s.id),
    "steps",
    ctx
  );

  const optionIds = new Set((pin.options ?? []).map(o => o.id));
  if (pin.recommended !== undefined && !optionIds.has(pin.recommended)) {
    ctx.addIssue({
      code: "custom",
      path: ["recommended"],
      message: `must name an option id, but no option is "${pin.recommended}"`,
    });
  }
  if (pin.ifUnanswered && !optionIds.has(pin.ifUnanswered.option)) {
    ctx.addIssue({
      code: "custom",
      path: ["ifUnanswered", "option"],
      message: `must name an option id, but no option is "${pin.ifUnanswered.option}"`,
    });
  }
  // The safety boundary for automatic picks: a hole here lets a costly or
  // irreversible decision be made with no one asked (#6452). The same rule as
  // `isAutoPickEligible`, split so each failure names its reason.
  if (pin.ifUnanswered && (pin.stakes !== "reversible" || pin.risk !== "low")) {
    ctx.addIssue({
      code: "custom",
      path: ["ifUnanswered"],
      message: "automatic picks are for reversible, low-risk pins only",
    });
  }
  if (pin.ifUnanswered && !isAutoPickKind(pin.kind)) {
    ctx.addIssue({
      code: "custom",
      path: ["ifUnanswered"],
      message: `automatic picks are for ${PIN_AUTO_PICK_KINDS.join(" or ")} pins only`,
    });
  }
  if (pin.lanes !== undefined && pin.kind !== "dashboard") {
    ctx.addIssue({
      code: "custom",
      path: ["lanes"],
      message: 'lanes are for a pin of kind "dashboard"',
    });
  }
  addLaneIssues(pin.lanes, ctx);
  const repeated = new Set<string>();
  (pin.repeats ?? []).forEach((pinId, index) => {
    if (repeated.has(pinId)) {
      ctx.addIssue({
        code: "custom",
        path: ["repeats", index],
        message: `names ${pinId} twice`,
      });
    }
    repeated.add(pinId);
  });
  if (pin.kind === "steps" && !pin.steps?.length) {
    ctx.addIssue({
      code: "custom",
      path: ["steps"],
      message: 'a pin of kind "steps" must carry at least one step',
    });
  }
  if (utf8ByteLength(canonicalJson(pin)) > PIN_CONTENT_MAX_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: `content is over the ${PIN_CONTENT_MAX_BYTES}-byte limit`,
    });
  }
}

/** The content object plus its cross-field rules. */
export const PinContentSchema =
  PinContentObjectSchema.superRefine(addPinContentIssues);

/**
 * The schema the server's own pin writers parse with, and only they: the
 * Detected pin (pinTurnCheck.ts) and the prompt mirror (pinPromptMirror.ts),
 * #6739. It is {@link PinContentSchema} with a title of up to
 * {@link PIN_SERVER_TITLE_MAX_CHARS}, allowed past {@link PIN_TITLE_MAX_CHARS}
 * only on a reserved key, so a server-made title is stored whole (TITLE-D: an
 * expanded pin shows its whole title). An agent's write never reaches it: the
 * CLI, fence and federation surfaces use {@link parseAgentPin}, whose title stays
 * at most {@link PIN_TITLE_MAX_CHARS}.
 */
export const ServerPinContentSchema = PinContentObjectSchema.extend({
  title: z.string().min(1).max(PIN_SERVER_TITLE_MAX_CHARS),
}).superRefine((pin, ctx) => {
  addPinContentIssues(pin, ctx);
  if (pin.title.length > PIN_TITLE_MAX_CHARS && !isReservedPinKey(pin.key)) {
    ctx.addIssue({
      code: "custom",
      path: ["title"],
      message: `only a pin the server writes (a key starting ${PIN_RESERVED_KEY_PREFIXES.join(" or ")}) may have a title over ${PIN_TITLE_MAX_CHARS} characters`,
    });
  }
});

/** {@link PinContentSchema} plus what only the server may create. */
const AgentPinContentSchema = PinContentSchema.superRefine((pin, ctx) => {
  if (pin.kind === "detected") {
    ctx.addIssue({
      code: "custom",
      path: ["kind"],
      message: 'only the server creates a pin of kind "detected"',
    });
  }
  if (isReservedPinKey(pin.key)) {
    ctx.addIssue({
      code: "custom",
      path: ["key"],
      message: `keys starting ${PIN_RESERVED_KEY_PREFIXES.join(" or ")} are reserved for the server`,
    });
  }
  if (pin.requestHostPid !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["requestHostPid"],
      message: "only the server sets requestHostPid, on a mirrored prompt",
    });
  }
});

/** The schema an agent's post goes through, on the CLI and federation surfaces. */
export function parseAgentPin(
  input: unknown
): z.ZodSafeParseResult<z.infer<typeof AgentPinContentSchema>> {
  return AgentPinContentSchema.safeParse(input);
}

/**
 * `text` cut to at most `max` characters, never splitting a surrogate pair
 * (#6450's rule for a stored note; #6969 D-Q1 cuts a by-ID read the same way).
 */
export function cutPairSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * #6969 (D1, E2): a note as a pin's record keeps it, at most `max` characters.
 * A note within `max` comes back as it is. A longer one keeps its start and ends
 * with a marker naming the whole note's length and `where` it is whole (the
 * Pins answers message, by its heading time), so every reader of every version
 * shows that the stored copy was shortened; without `where` (an agent's
 * resolve, which has no message) the marker names only the length. Cut after
 * cleaning, and the marker carries no token (R9). A marker that cannot fit
 * leaves a plain cut.
 */
export function shortenStoredNote(
  note: string,
  max: number,
  where?: string
): string {
  if (note.length <= max) return note;
  const total = note.length.toLocaleString("en-US");
  const marker = where
    ? `\n\n[Shortened here: the whole note, ${total} characters, is in ${where}]`
    : `\n\n[Shortened here: the whole note had ${total} characters]`;
  if (marker.length >= max) return cutPairSafe(note, max);
  return cutPairSafe(note, max - marker.length) + marker;
}

/** One line naming each field, because a federation proxy keeps only the `error` string. */
export function describePinIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export type PinUpsertParse =
  | { ok: true; content: PinContent; reopen: boolean }
  | { ok: false; error: string };

/**
 * Parse an agent's `PUT .../pins/:key` body, shared by the CLI route and the
 * federation receiver. The key comes from the path, so a body key may only repeat
 * it. `reopen` is a request flag, not content, so it never bumps the revision.
 */
export function parsePinUpsert(key: string, body: unknown): PinUpsertParse {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid pin: the body must be a JSON object" };
  }
  const { reopen, ...fields } = body as Record<string, unknown>;
  if (reopen !== undefined && typeof reopen !== "boolean") {
    return { ok: false, error: "Invalid pin: reopen: must be a boolean" };
  }
  if (fields.key !== undefined && fields.key !== key) {
    return {
      ok: false,
      // Never interpolate it: `String()` throws on a hostile object or a deep array.
      error: `Invalid pin: key: does not match the path's "${key}"`,
    };
  }
  const parsed = parseAgentPin({ ...fields, key });
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid pin: ${describePinIssues(parsed.error)}`,
    };
  }
  return { ok: true, content: parsed.data, reopen: reopen === true };
}

/** The anchor of the chat message that posted a pin, the bookmark anchor's shape. */
export const PinAnchorSchema = z
  .object({
    messageId: z.string().min(1).max(200),
    blockId: z.string().min(1).max(200).nullable(),
    offsetPx: z.number().nonnegative(),
    anchorHeightPx: z.number().int().nonnegative().nullable(),
  })
  .loose();
export type PinAnchor = z.infer<typeof PinAnchorSchema>;

/** One entry in a pin's answer history. */
export const PinAnswerSchema = z
  .object({
    /** The revision this answer was made against. */
    revision: z.number().int(),
    /** ISO-8601 UTC. */
    at: z.string(),
    /** A plain string, because a record may come from a newer peer. */
    by: z.string(),
    /** Where it was made: `pins`, `chat`, `deadline`, or `inbox`. */
    via: z.string().max(40),
    option: z.string().optional(),
    label: z.string().optional(),
    text: z.string().optional(),
    note: z.string().max(PIN_ANSWER_NOTE_MAX_CHARS).optional(),
    /** False for a question-first entry, which leaves the pin open. */
    resolves: z.boolean(),
    /** Made against any revision but the current one, or on a closed pin; it changed no status. */
    moot: z.boolean(),
    /**
     * The session the answer's message went to when it was not this pin's own
     * session: its Project Manager, because this session was not running (#6454).
     */
    deliveredTo: z.string().max(200).optional(),
    /**
     * The operator dismissed the pin in a Submit (#6539). Such an entry has
     * `resolves: false`, so it is never read as the pin's answer.
     */
    dismissed: z.literal(true).optional(),
    /**
     * #6456 (R7): on a Project Manager's ruling (`by: "agent"`, `via: "pm"`), the
     * PM's session and its name, so the ruling reads as the Project Manager's and
     * never as the operator's.
     */
    bySession: z.string().max(200).optional(),
    byName: z.string().max(200).optional(),
    /**
     * #6994 (R5, D4, PR-B): the operator typed words on this pin that its
     * answer did not carry; counted, never the words. Read loosely, so an older
     * node ignores it.
     */
    wordsNotSent: z
      .object({ chars: z.number(), from: z.array(z.string()) })
      .loose()
      .optional(),
    /**
     * #6994 (round 12, ER3): on the one note a Submit records after the
     * automatic pick settled the pin, the pin's status then (`auto-answered`),
     * so a replay knows the record whatever the history holds later. Read
     * loosely, so an older node ignores it.
     */
    afterClose: z.string().max(40).optional(),
  })
  .loose();
export type PinAnswer = z.infer<typeof PinAnswerSchema>;

/** The answer that settled a pin, if one did: the last that resolved and was not moot. */
export function settlingAnswer(
  answers: readonly PinAnswer[]
): PinAnswer | undefined {
  for (let i = answers.length - 1; i >= 0; i--) {
    const answer = answers[i];
    if (answer?.resolves && !answer.moot) return answer;
  }
  return undefined;
}

/**
 * The answer a closed pin may quote back to the agent that re-posted it (#6448):
 * the settling answer, only for an `answered` or `auto-answered` pin, and only
 * when it answered the pin's current revision. A pin answered, re-opened and then
 * dismissed has no answer on record, and quoting the old one would tell the agent
 * a question it re-asked was decided. The server's 409 text and the agent tools
 * both use this, so they cannot disagree.
 */
export function answerOnRecord(
  pin: Pick<Pin, "status" | "revision" | "answers">
): PinAnswer | undefined {
  if (pin.status !== "answered" && pin.status !== "auto-answered") {
    return undefined;
  }
  const settled = settlingAnswer(pin.answers);
  return settled?.revision === pin.revision ? settled : undefined;
}

/**
 * #6540 S-4: one file a Save did not copy, as a path relative to the session's
 * folder (the form `pin_folder` gives the agent) and the reason. Defined here, not
 * in `./pinFiles`, because that module imports a value from this one.
 */
export type PinNotSavedFile = { path: string; reason: string };

/**
 * #6456: how a pin closed because its ask was settled elsewhere, by which rule:
 * `repeats` (a copy followed the pin it repeats), `linked` (a Detected pin whose
 * linked pins were all settled), `replaced` (a newer pin of the session named it in
 * `repeats` at create) or `retired` (the session's Project Manager, or the session
 * with proof, retired a Detected pin). A pin closed this way keeps status
 * `withdrawn`, because a client drops a status it does not know; the closure is
 * what tells it apart, and it is never an answer.
 */
export const PIN_CLOSURE_RULES = [
  "repeats",
  "linked",
  "replaced",
  "retired",
] as const;
export type PinClosureRule = (typeof PIN_CLOSURE_RULES)[number];

export type PinClosure = {
  how: "superseded";
  /** `server` for a server-made close; `agent` when the act was an agent's. */
  by: "server" | "agent";
  rule: PinClosureRule;
  /** ISO-8601 UTC. */
  at: string;
  /** The session whose act closed it (a retire or the agent's own settle). */
  bySession?: string;
  /** That session's name, as it read when the pin closed. */
  byName?: string;
  /** The pin ID of the pin that settled it. */
  ref?: string;
  reason?: string;
  /**
   * How the settling pin was settled (`operator`, `pm`, `auto`, `agent`,
   * `dismissed` or `server`), so a pin that follows this one can tell the
   * operator's or a Project Manager's act from an agent's (the Pins PM's
   * correction of R1, #6456).
   */
  settledBy?: string;
};

/**
 * Loose, with plain strings: a closure from a newer peer with a rule this build
 * does not know still reads, and still counts as superseded.
 */
export const PinClosureSchema = z
  .object({
    how: z.string(),
    by: z.string(),
    rule: z.string(),
    at: z.string(),
    bySession: z.string().optional(),
    byName: z.string().optional(),
    ref: z.string().optional(),
    reason: z.string().min(1).max(PIN_CLOSURE_REASON_MAX_CHARS).optional(),
    settledBy: z.string().optional(),
  })
  .loose();

/**
 * #6456: a pin's closure, but only while it counts: the pin is still `withdrawn`,
 * the closure says `superseded`, and the operator has not reopened the pin since.
 * The store's sticky rule and the web's Completed list both read this, so they
 * cannot disagree on whether a pin was superseded.
 */
export function countedClosure(
  pin: Pick<Pin, "status" | "closure" | "reopenedAt">
): PinClosure | null {
  const closure = pin.closure;
  if (!closure || closure.how !== "superseded") return null;
  if (pin.status !== "withdrawn") return null;
  if (pin.reopenedAt) return null;
  return closure;
}

/** A pin as the server returns it: the content plus everything the server owns. */
export type Pin = PinContent & {
  sessionId: string;
  /** The session that asked. Always `sessionId`, because writes go to the owner. */
  sourceSessionId: string;
  revision: number;
  status: PinStatus;
  starred: boolean;
  /** ISO-8601 UTC, or null when never opened. */
  seenAt: string | null;
  /** New or changed is exactly `seenRevision === null || seenRevision < revision`. */
  seenRevision: number | null;
  /** The session's latest message seq when the pin was first posted (#6453). */
  postedSeq: number | null;
  anchor: PinAnchor | null;
  answers: PinAnswer[];
  /**
   * #6453: the `GeneratedFiles/pins/<folder>/` the operator's last Save copied
   * into, the revision it saved, and whether the agent has yet to hear about it.
   * Server-owned like `starred`: a save never moves `updatedAt`. Optional because
   * a peer older than G omits them, and `PinSchema`'s cast would otherwise claim
   * a value an older peer never sent; read a missing value as null / false.
   */
  savedTo?: string | null;
  savedRevision?: number | null;
  saveReportPending?: boolean;
  /**
   * #6458 (#6540 S-4): how many of the pin's files the last Save left in the
   * folder and how many it skipped. Optional for the same reason; null on a save
   * made before them, which reads as complete.
   */
  savedFiles?: number | null;
  savedSkipped?: number | null;
  /**
   * #6540 S-4: up to 10 of the files the last Save did not save, each relative to
   * the session's folder; null on a full save or one made before this field.
   * Server-owned like `savedTo`; optional, because a peer older than this omits it.
   * `savedSkipped` counts every skipped file, so it can be larger than this list.
   */
  savedSkippedFiles?: PinNotSavedFile[] | null;
  /**
   * #6458 (D-b): on an open `prompt:` pin only, whether the request it mirrors
   * still waits. False when it is gone (a restart left the pin open), so the
   * operator may dismiss it. Set when the pin is read, never stored; absent
   * reads as live, so a node older than L offers no Dismiss.
   */
  requestLive?: boolean;
  /**
   * #6574: the pin's server-owned ID (`pin-` and ten characters,
   * `shared/src/pinId.ts`), minted when the pin is first posted and never changed or
   * reused. Server-owned like `savedTo`: an agent never sends it. Optional because a
   * peer older than P omits it; read a missing value as null.
   */
  pinId?: string | null;
  /**
   * #6456: why the pin closed when its ask was settled elsewhere; read it through
   * {@link countedClosure}. Server-owned; optional, because an older peer omits it.
   */
  closure?: PinClosure | null;
  /**
   * #6456: when the operator reopened the pin after a supersede, ISO-8601 UTC. Once
   * set it is never cleared: no supersede, retire, ruling or cap closes the pin
   * again. Optional for the same reason.
   */
  reopenedAt?: string | null;
  /** ISO-8601 UTC. */
  createdAt: string;
  /** ISO-8601 UTC. Moves on a content or status change, not on a star or a mark-seen. */
  updatedAt: string;
  /**
   * When the automatic pick fires (#6452), ISO-8601 UTC; null when the pin has
   * no running pick (none named, turned off, or the pin is closed). Absent from a
   * node that predates #6452, which cannot fire one: read absent as "unsupported",
   * never as "off".
   */
  deadlineAt?: string | null;
  /** Who set the running pick, or `off` when the operator turned it off (#6452). */
  deadlineBy?: PinDeadlineBy | null;
  /** The operator changed the pick since a Submit last told the agent (#6452, ruling D5). */
  deadlineReportPending?: boolean;
};

/** Loose on purpose: see the header. Enum fields are plain strings for the same reason. */
export const PinSchema = z
  .object({
    key: z.string(),
    kind: z.string(),
    title: z.string(),
    plainText: z.string(),
    stakes: z.string(),
    risk: z.string(),
    blocking: z.boolean(),
    sessionId: z.string(),
    sourceSessionId: z.string(),
    revision: z.number().int(),
    status: z.string(),
    starred: z.boolean(),
    seenAt: z.string().nullable(),
    seenRevision: z.number().int().nullable(),
    postedSeq: z.number().int().nullable(),
    anchor: PinAnchorSchema.nullable(),
    answers: z.array(PinAnswerSchema),
    // #6453: optional, because a peer older than G omits them.
    savedTo: z.string().nullable().optional(),
    savedRevision: z.number().int().nullable().optional(),
    saveReportPending: z.boolean().optional(),
    // #6458 (#6540 S-4): optional, because a peer older than L omits them.
    savedFiles: z.number().int().nullable().optional(),
    savedSkipped: z.number().int().nullable().optional(),
    // #6540 S-4: a wrong-shaped list from another node reads as no list, so it
    // never fails a pin list.
    savedSkippedFiles: z
      .array(z.object({ path: z.string(), reason: z.string() }).loose())
      .nullable()
      .optional()
      .catch(null),
    requestLive: z.boolean().optional(),
    // #6574: optional, because a peer older than P omits it.
    pinId: z.string().nullable().optional(),
    // #6456: optional, because an older peer omits them; a wrong-shaped value
    // from another node reads as none, so it never fails a pin list.
    closure: PinClosureSchema.nullable().optional().catch(null),
    reopenedAt: z.string().nullable().optional().catch(null),
    createdAt: z.string(),
    updatedAt: z.string(),
    deadlineAt: z.string().nullable().optional(),
    deadlineBy: z.string().nullable().optional(),
    deadlineReportPending: z.boolean().optional(),
  })
  .loose() as unknown as z.ZodType<Pin>;

export const PinResolveRequestSchema = z
  .strictObject({
    revision: z.number().int().positive().optional(),
    option: z.string().min(1).max(64).optional(),
    text: z.string().min(1).max(4000).optional(),
    note: z.string().max(PIN_ANSWER_NOTE_MAX_CHARS).optional(),
  })
  .refine(
    body => body.option !== undefined || body.text !== undefined,
    "must carry option or text"
  );
export type PinResolveRequest = z.infer<typeof PinResolveRequestSchema>;

export const PinStarRequestSchema = z.strictObject({ starred: z.boolean() });

/**
 * #6456 (R6): `POST .../pins/:key/retire`, on an open Detected pin: why it is
 * settled elsewhere, and, for the session's own retire, the closed pin that is
 * its proof.
 */
export const PinRetireRequestSchema = z.strictObject({
  reason: z
    .string()
    .max(PIN_CLOSURE_REASON_MAX_CHARS)
    .refine(text => text.trim().length > 0, "must not be blank"),
  ref: PinIdSchema.optional(),
});
export type PinRetireRequest = z.infer<typeof PinRetireRequestSchema>;

/**
 * #6456 (R7): `POST .../pins/:key/rule`, a Project Manager's ruling on its
 * lane's pin: the resolve body, with the revision the PM read required.
 */
export const PinRuleRequestSchema = z
  .strictObject({
    revision: z.number().int().positive(),
    option: z.string().min(1).max(64).optional(),
    text: z.string().min(1).max(4000).optional(),
    note: z.string().max(PIN_ANSWER_NOTE_MAX_CHARS).optional(),
  })
  .refine(
    body => body.option !== undefined || body.text !== undefined,
    "must carry option or text"
  );
export type PinRuleRequest = z.infer<typeof PinRuleRequestSchema>;

/**
 * `PUT .../pins/:key/deadline` (#6452): move the automatic pick to an instant
 * (with an offset, so no zone is assumed) or turn it off. Turning a stopped
 * pick back on is a move. Only the operator sends this.
 */
export const PinDeadlineRequestSchema = z.union([
  z.strictObject({ at: z.iso.datetime({ offset: true }) }),
  z.strictObject({ off: z.literal(true) }),
]);
export type PinDeadlineRequest = z.infer<typeof PinDeadlineRequestSchema>;

/**
 * #6994 (PR-A2, step4-F1): the query the web's words guard adds to its own
 * deadline writes. Its restore carries `?writer=words-guard`, which the hub
 * counts in the session's words-guard bucket instead of the shared pin-write
 * one, so the guard's sweeps never refuse the operator's star, seen, dismiss,
 * reopen or the deadline dialog's Save; it only chooses the bucket, and the
 * write is still counted and limited. The hub's forward builds its own path,
 * so an owning node never sees either value.
 *
 * #6994 (PR-A3, step4-F2): its off carries `?writer=words-guard-off`, which
 * the hub lets through uncounted, so no limit can keep a pick on beside the
 * operator's typed words. A write carrying it must be the off body, or the
 * hub answers 400: an off can only turn a pick off, never on.
 */
export const PIN_DEADLINE_WRITER_PARAM = "writer";
export const PIN_DEADLINE_WORDS_GUARD_WRITER = "words-guard";
export const PIN_DEADLINE_WORDS_GUARD_OFF_WRITER = "words-guard-off";

/** `?status=&limit=` on the list routes. */
export const PinListQuerySchema = z.object({
  status: z.enum(PIN_STATUSES).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PIN_LIST_MAX_LIMIT)
    .default(PIN_LIST_DEFAULT_LIMIT),
});
export type PinListQuery = z.infer<typeof PinListQuerySchema>;

/**
 * #6969 (D2): a node's stated note limit on a pin response, the longest note it
 * takes in a Submit. Absent from a node before #6969, which takes 2,048
 * ({@link PIN_LEGACY_NOTE_MAX_CHARS}). Read leniently, so a bad value reads as
 * absent and never fails the response.
 */
export const NoteMaxCharsSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .catch(undefined);

/** `GET .../pins`. `peerUnsupported`: the owning node has no pin routes. */
export const PinListResponseSchema = z
  .object({
    pins: z.array(PinSchema),
    openPinCount: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    peerUnsupported: z.boolean().optional(),
    /**
     * The operator's Time Log zone on the session's node, or null when none is
     * set (#6452). The client falls back to the browser's zone, as the server's
     * Submit summary does. Absent from a node that predates #6452.
     */
    timeZone: z.string().nullable().optional(),
    /**
     * #6969 (D2): the session's node's note limit ({@link NoteMaxCharsSchema});
     * a hub states a peer's capped at its own (review F1).
     */
    noteMaxChars: NoteMaxCharsSchema,
  })
  .loose();
export type PinListResponse = z.infer<typeof PinListResponseSchema>;

/** `GET .../pins/:key`. */
export const PinGetResponseSchema = z
  .object({
    pin: PinSchema,
    openPinCount: z.number().int().nonnegative(),
    /** As on the list (#6452): a chat card reads one pin, not the list. */
    timeZone: z.string().nullable().optional(),
    /** As on the list (#6969). */
    noteMaxChars: NoteMaxCharsSchema,
  })
  .loose();
export type PinGetResponse = z.infer<typeof PinGetResponseSchema>;

/** #6574: a node named in a by-ID answer. */
export const PinByIdNodeSchema = z
  .object({ nodeId: z.string(), nodeLabel: z.string() })
  .loose();

/**
 * #6574: `GET /api/pins/by-id/:pinId` and `GET /cli/pins/by-id/:pinId`, the 200
 * body: the pin (approval tokens blanked), its session's open count, the owning
 * node's pin time zone, and the owning session. Loose, for a newer server.
 */
export const PinByIdResponseSchema = z
  .object({
    pin: PinSchema,
    openPinCount: z.number().int(),
    timeZone: z.string().nullable().optional(),
    /** As on the list (#6969): the owning node's, capped at the hub's (F1). */
    noteMaxChars: NoteMaxCharsSchema,
    session: z
      .object({
        id: z.string(),
        name: z.string().nullable().optional(),
        nodeId: z.string().nullable().optional(),
        nodeLabel: z.string().nullable().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
export type PinByIdResponse = z.infer<typeof PinByIdResponseSchema>;

/**
 * #6574: the body of a by-ID refusal: 404 `pin_not_found` (with `notAsked`, the
 * offline nodes that were not asked), 409 `pin_id_ambiguous` (with `matches`), 503
 * `pin_lookup_incomplete` (with `nodes`). Loose; every field optional.
 */
export const PinByIdErrorBodySchema = z
  .object({
    error: z.string().optional(),
    code: z.string().optional(),
    notAsked: z.array(PinByIdNodeSchema).optional(),
    /** A federated spoke's miss: only its own store was searched (#6458 Task 11i). */
    localOnly: z.boolean().optional(),
    nodes: z.array(PinByIdNodeSchema).optional(),
    matches: z
      .array(
        PinByIdNodeSchema.extend({ sessionId: z.string(), key: z.string() })
      )
      .optional(),
  })
  .loose();

/** #6994 round 7 (A1, W1): one pin an operator's off reached through `repeats`. */
export const PinDeadlineReAskSchema = z
  .object({
    key: z.string(),
    revision: z.number().int().positive(),
    replacedDeadlineAt: z.string().nullable(),
  })
  .loose();
export type PinDeadlineReAsk = z.infer<typeof PinDeadlineReAskSchema>;

/**
 * Every pin write. `changed` is false for a no-op. A resolve also carries
 * `moot`: true when the answer was recorded in the history but changed nothing,
 * because the pin was no longer open or the answer named another revision. An
 * operator's off on the deadline route also carries `replacedDeadlineAt`
 * (#6994): the running pick's time it turned off (ISO), or null when none was
 * running. A node built before #6994 sends none.
 */
export const PinMutationResponseSchema = z
  .object({
    pin: PinSchema,
    openPinCount: z.number().int().nonnegative(),
    changed: z.boolean(),
    moot: z.boolean().optional(),
    replacedDeadlineAt: z.string().nullable().optional(),
    /**
     * #6994 round 7 (A1, W1): an off on a closed pin names each open pin of the
     * session re-asking it, which that off turned off, with the running time it
     * replaced (null when none ran). Since round 8 (P-A), an off on an open pin
     * names them too.
     */
    reAsks: z.array(PinDeadlineReAskSchema).optional(),
  })
  .loose();
export type PinMutationResponse = z.infer<typeof PinMutationResponseSchema>;
