// SPDX-License-Identifier: AGPL-3.0-only
import { deriveCallerOrigin, readRequestFacts } from "../../sync/callerOrigin";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
  defineCapability,
  describePinIssues,
  PIN_DEADLINE_WORDS_GUARD_OFF_WRITER,
  PIN_DEADLINE_WORDS_GUARD_WRITER,
  PIN_DEADLINE_WRITER_PARAM,
  PinGetResponseSchema,
  PinListQuerySchema,
  PinListResponseSchema,
  PinDeadlineRequestSchema,
  PinUnsentWordsRequestSchema,
  PinMutationResponseSchema,
  PinStarRequestSchema,
  PIN_LEGACY_NOTE_MAX_CHARS,
  PIN_SUBMISSION_NOTE_MAX_CHARS,
  PIN_SUBMISSION_REQUEST_MAX_BYTES,
  namesUnknownKey,
  PIN_MESSAGE_UNSUPPORTED_CODE,
  PinSubmissionRequestSchema,
  PinSubmissionResponseSchema,
  PINS_CLIENT_OUTDATED_CODE,
  PINS_CLIENT_OUTDATED_TEXT,
  PINS_CLIENT_HEADER,
  PINS_TAB_HEADER,
  type PinSubmissionRequest,
} from "@hapi/protocol";

import { cataloged } from "../../capabilities/cataloged";
import type { NodeRegistry } from "../../federation/nodeRegistry";
import type { ErrorLogger } from "../../logging/errorLogger";
import type { SessionService } from "../../services/sessionService";
import type { PinSessionRef, PinService } from "../../sync/pinService";
import { hubNoteMax } from "../../sync/pinById";
import { submitPinAnswersAndMessage } from "../../sync/pinOwnMessage";
import {
  browserOrHostTimeZone,
  type PinSubmissionOutcome,
} from "../../sync/pinSubmission";
import { readPinsId } from "../../sync/pinWordsHold";
import { isPromptPinLive, withRequestLive } from "../../sync/pinPromptMirror";
import type { Session, SyncEngine } from "../../sync/syncEngine";
import type { WebAppEnv } from "../middleware/auth";
import { pinsGate } from "../middleware/pinsGate";
import { createRateLimiter } from "../middleware/rateLimit";
import {
  isPeerWithoutPins,
  pinDeadlineInput,
  pinDeadlineRangeError,
  pinDeadlineResponse,
  PIN_FILES_MISSING_ROUTE,
  pinPath,
  pinSaveResponse,
  pinSubmissionResponse,
  pinWriteResponse,
  pinUnsentWordsResponse,
  PIN_WORDS_MARK_MISSING_ROUTE,
  refuseAgentPinUnsentWords,
  proxiedPinResponse,
  readPinBody,
  PIN_SUPERSEDE_MISSING_ROUTE,
  pinActionResponse,
  refuseAgentPinAnswers,
  refuseAgentPinReopen,
  refuseAgentPinStar,
  reopenPin,
  refuseAgentPinDeadline,
  refuseSelfPinAction,
  withPinErrors,
} from "./pinRouteHelpers";

/** What a proxied pin request answers. */
type ProxyResult = Awaited<ReturnType<SessionService["proxyPinRequest"]>>;

/**
 * The Submit request's fields a peer may predate, each added as its own
 * optional extension: `dismiss` (#6539), `writeIn` (#6803) and `wordsNotSent`
 * (#6994 PR-B). Ruling 1A's follow-up (#6889) adds one name here.
 */
const PEER_OPTIONAL_FIELDS = ["dismiss", "writeIn", "wordsNotSent"] as const;
type PeerOptionalField = (typeof PEER_OPTIONAL_FIELDS)[number];
/** #6969 (D2): a peer's refusal, a field it predates or a note past its 2,048. */
type PeerRefusal = PeerOptionalField | "longNote";

/**
 * #6539, #6803: the fields of this request a peer refused because it predates
 * them. Its strict entry schema refuses an unknown field before its own rules
 * run, so the 400 reads `entries.0: Unrecognized key: "writeIn"`, and
 * `describePinIssues` joins every entry's issue; nothing was sent. Matched on
 * that text and on fields the request carries, nothing looser, so any other
 * 400 passes through unchanged. A node older than both is stripped in one round.
 * #6969 (D2): a node before #6969 refuses a note over 2,048 on its path
 * (`entries.0.note: …`), matched by that path, not its wording, and only when
 * the request carries such a note.
 */
function peerRefusedFields(
  result: { status: number; message: string },
  request: PinSubmissionRequest
): PeerRefusal[] {
  if (result.status !== 400) return [];
  const refused: PeerRefusal[] = result.message.includes("Unrecognized key")
    ? PEER_OPTIONAL_FIELDS.filter(
        field =>
          result.message.includes(`"${field}"`) &&
          request.entries.some(entry => entry[field] !== undefined)
      )
    : [];
  if (
    /(^|; )entries\.\d+\.note: /.test(result.message) &&
    request.entries.some(
      entry => (entry.note?.length ?? 0) > PIN_LEGACY_NOTE_MAX_CHARS
    )
  ) {
    refused.push("longNote");
  }
  return refused;
}

/**
 * A peer that predates one of the two fields for the operator's words refuses
 * it at the request's root, before anything is sent: `Unrecognized key:
 * "message"` (#7266) or `"ownMessage"` (#7440). Matched on that text, nothing
 * looser, and only on a request that carries his words.
 */
function peerRefusedWords(
  result: ProxyResult,
  field: "message" | "ownMessage"
): boolean {
  return (
    result.type === "error" &&
    result.status === 400 &&
    namesUnknownKey(result.message, field)
  );
}

/**
 * #6969 (review F1): a proxied list or pin read states the peer's note limit
 * capped at this hub's own (`hubNoteMax`). The parsed body is a fresh object,
 * so it is changed in place before it is sent.
 */
function capStatedNoteMax(data: { noteMaxChars?: number }): void {
  if (data.noteMaxChars !== undefined) {
    data.noteMaxChars = hubNoteMax(data.noteMaxChars);
  }
}

const REFUSAL_WORDS: Record<PeerRefusal, string> = {
  dismiss: "dismissals",
  writeIn: "your own answers",
  wordsNotSent: "notices of words you typed but did not send",
  longNote: `notes over ${PIN_LEGACY_NOTE_MAX_CHARS.toLocaleString("en-US")} characters`,
};

/** "a", "a or b", "a, b, or c" (Oxford comma). */
function eitherOf(words: readonly string[]): string {
  if (words.length < 3) return words.join(" or ");
  return `${words.slice(0, -1).join(", ")}, or ${words.at(-1)}`;
}

/**
 * The 501 for a peer that refused `fields`. A refusal of dismissals alone keeps
 * #6539's body byte for byte, so an older web client still reads it; any other
 * lists what was refused, so the dialog holds back every entry that carries one.
 * #6969: a refusal holding long notes says the limit they passed. #6994 (RM6):
 * only dismissals alone keep #6539's body; with `wordsNotSent` beside them the
 * body lists both, so the operator gets one round, not two.
 */
function refusedFieldsBody(fields: readonly PeerRefusal[]): {
  error: string;
  code:
    | "pin_dismiss_unsupported"
    | "pin_writein_unsupported"
    | "pin_words_not_sent_unsupported"
    | "pin_long_note_unsupported";
  unsupported?: PeerRefusal[];
  maxNoteChars?: number;
} {
  const dismiss = fields.includes("dismiss");
  const writeIn = fields.includes("writeIn");
  const wordsNotSent = fields.includes("wordsNotSent");
  const longNote = fields.includes("longNote");
  if (dismiss && fields.length === 1) {
    return {
      error: "The session's node cannot receive dismissals yet",
      code: "pin_dismiss_unsupported",
    };
  }
  return {
    error: `The session's node cannot receive ${eitherOf(
      fields.map(field => REFUSAL_WORDS[field])
    )} yet`,
    code: dismiss
      ? "pin_dismiss_unsupported"
      : writeIn
        ? "pin_writein_unsupported"
        : wordsNotSent
          ? "pin_words_not_sent_unsupported"
          : "pin_long_note_unsupported",
    unsupported: [...fields],
    ...(longNote ? { maxNoteChars: PIN_LEGACY_NOTE_MAX_CHARS } : {}),
  };
}

/**
 * #6994 (R13, ER1, SR4): a Submit with no `pinsClient` comes from a copy of the
 * app that predates the unsent-words hold, which can send a bare pick while
 * words typed on the pin stay unsent (the 2026-11-27 incident). It is asked
 * about first, stripped and as a dry run, through the path it would take:
 * - its id was delivered: null, so it goes on as today, a replay that delivers
 *   nothing new and records what is not yet on record;
 * - a 5xx or a transport fault: passed through as it is, because nothing then
 *   says whether the id was delivered;
 * - anything else (undelivered, a refusal, a peer without the route, a peer's
 *   field refusal, a missing session): 426 `pins_client_outdated` with the
 *   reload line. Never 401, 429, 501 or a 5xx, which the old dialog reads as a
 *   lost login, a retry, "Send as a message" (a bare pick by another route), or
 *   an unknown outcome; v1.5.0 shows any other refusal's text as it is.
 */
async function refuseOutdatedCopy(
  c: Context<WebAppEnv>,
  request: PinSubmissionRequest,
  path:
    | { local: (probe: PinSubmissionRequest) => Promise<PinSubmissionOutcome> }
    | { remote: (probe: PinSubmissionRequest) => Promise<ProxyResult> }
): Promise<Response | null> {
  const probe = { ...request, dryRun: true };
  if ("local" in path) {
    const outcome = await path.local(probe);
    if (outcome.ok && outcome.response.delivered) return null;
  } else {
    const result = await path.remote(probe);
    if (result.type === "success" && result.data.delivered === true) {
      return null;
    }
    if (result.type === "error" && result.status >= 500) {
      return proxiedPinResponse(c, result, PinSubmissionResponseSchema);
    }
  }
  return c.json(
    { error: PINS_CLIENT_OUTDATED_TEXT, code: PINS_CLIENT_OUTDATED_CODE },
    426
  );
}

/**
 * #6994 (PR-A2, step4-F1): the words guard's own counted deadline writes per
 * session per minute. Sized at PR-A2 for 200 worded pin and tab pairs (50 pins
 * in 4 tabs) at 3 offs a minute, where the shared 120 filled at about 60.
 * Since PR-A3 (step4-F2) the guard's offs are uncounted, so this counts its
 * restores, and offs from a page built before PR-A3. PR-B (PR-A2 step4-F2, the
 * Pins PM's Q3): the sweeps (on each reconnect, pageshow and return, in every
 * tab) are uncapped and can pass 600; past it a restore waits up to 60 s, so
 * a pick stays off longer and never comes on, and an off from a page built
 * before PR-A3 can wait too, which no new code changes. No change to the
 * guard's timing.
 */
export const PIN_WORDS_GUARD_WRITE_LIMIT = 600;

/**
 * Session-scoped pin routes for the web client (issue #6447, epic #6446).
 *
 * ## 🔴 Auth comes from the MOUNT POSITION
 *
 * Mounted below the global JWT gate in `buildWebApp.ts`, beside the bookmark
 * routes, so every route here is JWT-gated positionally and `namespace` is set.
 *
 * ## Federation: the shape of the bookmark routes, the behavior of `linked-issue`
 *
 * A pin lives on the node that owns its session, so a peer-owned session goes to
 * that node through `SessionService` (server/CLAUDE.md "Federation Authorization
 * Model"), and the receiver re-asserts the namespace. A local session in another
 * namespace answers 404 `Session not found`, the exact text the availability guard
 * recognises. A missing pin answers `Pin not found`, so the guard leaves it alone.
 *
 * ## Closed gate
 *
 * Each route takes the gate as a route argument after `cataloged(...)`, so a closed
 * instance answers 404 and omits the route from the served catalog.
 */
export function createPinsRoutes(
  getSyncEngine: () => SyncEngine | null,
  options: {
    pinsEnabled: boolean;
    getSessionService: () => Pick<SessionService, "proxyPinRequest"> | null;
    getNodeRegistry: () =>
      | (Pick<NodeRegistry, "updateCachedSessionOpenPinCount"> &
          // #6715 (R3): the hub's node id, sent with a forwarded Submit.
          Partial<Pick<NodeRegistry, "getLocalNodeId">>)
      | null;
    errorLogger?: ErrorLogger | null;
    /**
     * The zone for a Submit's summary line (#6450): the operator's Time Log
     * zone, else the zone the browser sent, else the host's.
     */
    getTimeZone?: (browserZone?: string) => Promise<string>;
    /**
     * The operator's Time Log zone, or null when none is set (#6452). Pin reads
     * carry it as `timeZone`, so deadlines show in the zone of the automatic
     * pick's message. A proxied read carries the owning node's, whose loop fires.
     */
    getPreferenceTimeZone?: () => Promise<string | null>;
    now?: () => number;
  }
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const gate = pinsGate(options.pinsEnabled);
  /** #6715 (R3): this node's federation id, when the registry knows it. */
  const forwarderNodeOf = (): { forwarderNode?: string } => {
    const nodeId = options.getNodeRegistry()?.getLocalNodeId?.();
    return typeof nodeId === "string" && nodeId.length > 0
      ? { forwarderNode: nodeId }
      : {};
  };
  const { errorLogger } = options;
  // Per session, like the CLI routes (R18). These take a server id, never a tag. A
  // person cannot reach this limit by opening or starring pins by hand.
  const writeLimiter = createRateLimiter({
    name: "pins",
    limit: 120,
    keyFn: c => `${c.get("namespace")}:${c.req.param("id")}`,
  });
  // #6450: a Submit has its own bucket, so star and mark-seen writes in the shared
  // one can never starve the operator's answers.
  const submitLimiter = createRateLimiter({
    name: "pin-answers",
    limit: 30,
    keyFn: c => `${c.get("namespace")}:${c.req.param("id")}`,
  });
  // #6453: Save copies files, so it has its own, smaller bucket.
  const saveLimiter = createRateLimiter({
    name: "pins-save",
    limit: 20,
    keyFn: c => `${c.get("namespace")}:${c.req.param("id")}`,
  });
  // #6994 (PR-A2, step4-F1): the words guard's restores, and the offs from a
  // page built before PR-A3, have their own bucket, so its sweeps never refuse
  // the operator's star, seen, dismiss, reopen or the deadline dialog's Save in
  // the shared one. A `words-guard` write is still counted and refused at its
  // own limit; a `words-guard-off` write is never counted, and the handler
  // answers 400 unless its body is the off body (PR-A3, A3-7). No other route
  // reads the query.
  const wordsGuardLimiter = createRateLimiter({
    name: "pins-words-guard",
    limit: PIN_WORDS_GUARD_WRITE_LIMIT,
    keyFn: c => `${c.get("namespace")}:${c.req.param("id")}`,
  });
  // #6994 (PR-C, step4 F1): a tab's unsent-words marks have a bucket of their
  // own at the words guard's limit, so they never refuse the operator's star,
  // seen, reopen or the deadline dialog's Save, nor the guard's restores.
  const unsentWordsLimiter = createRateLimiter({
    name: "pins-unsent-words",
    limit: PIN_WORDS_GUARD_WRITE_LIMIT,
    keyFn: c => `${c.get("namespace")}:${c.req.param("id")}`,
  });
  // #6994 (PR-A3, step4-F2): the guard's off goes through uncounted, so no
  // limit can keep a pick on beside the operator's typed words. The handler
  // answers 400 to such a write whose body is not the off body, so this can
  // only ever turn a pick off. PR-B (A3-15): for a peer-owned session it is
  // forwarded as a PUT with no timeout, so while that node is slow each such
  // off holds one federation fetch open here, uncounted.
  const deadlineLimiter: MiddlewareHandler<WebAppEnv> = (c, next) => {
    const writer = c.req.query(PIN_DEADLINE_WRITER_PARAM);
    if (writer === PIN_DEADLINE_WORDS_GUARD_OFF_WRITER) return next();
    return writer === PIN_DEADLINE_WORDS_GUARD_WRITER
      ? wordsGuardLimiter(c, next)
      : writeLimiter(c, next);
  };
  const getTimeZone =
    options.getTimeZone ??
    (async (browserZone?: string) => browserOrHostTimeZone(browserZone));
  const getPreferenceTimeZone =
    options.getPreferenceTimeZone ?? (async () => null);
  const clock = options.now ?? Date.now;

  type Target =
    | {
        kind: "local";
        pins: PinService;
        session: PinSessionRef;
        engine: SyncEngine;
        record: Session;
      }
    | { kind: "remote"; service: Pick<SessionService, "proxyPinRequest"> }
    | { kind: "response"; response: Response };

  const resolveTarget = (c: Context<WebAppEnv>): Target => {
    const engine = getSyncEngine();
    if (!engine) {
      return {
        kind: "response",
        response: c.json({ error: "Not connected" }, 503),
      };
    }
    const namespace = c.get("namespace");
    const session = engine.getSession(c.req.param("id") as string);
    if (session) {
      // #1097: no existence leak across namespaces.
      if (session.namespace !== namespace) {
        return {
          kind: "response",
          response: c.json({ error: "Session not found" }, 404),
        };
      }
      return {
        kind: "local",
        pins: engine.pins,
        session: { id: session.id, namespace },
        engine,
        record: session,
      };
    }
    const service = options.getSessionService();
    if (!service) {
      return {
        kind: "response",
        response: c.json({ error: "Session not found" }, 404),
      };
    }
    return { kind: "remote", service };
  };

  /** A proxied write: the hub's cached count follows the peer's answer. */
  const proxyWrite = async (
    c: Context<WebAppEnv>,
    service: Pick<SessionService, "proxyPinRequest">,
    suffix: string,
    method: string,
    body?: unknown,
    /** The 501 for a peer without this route (#6453). */
    missingRoute?: { error: string; code: string }
  ): Promise<Response> => {
    const sessionId = c.req.param("id") as string;
    const result = await service.proxyPinRequest(
      sessionId,
      suffix,
      method,
      c.get("namespace"),
      body
    );
    return proxiedPinResponse(
      c,
      result,
      PinMutationResponseSchema,
      data => {
        options
          .getNodeRegistry()
          ?.updateCachedSessionOpenPinCount(sessionId, data.openPinCount);
      },
      missingRoute
    );
  };

  app.get(
    "/sessions/:id/pins",
    cataloged(
      defineCapability({
        id: "session-introspection.list-pins",
        domain: "session-introspection",
        surface: "rest",
        description:
          "List a session's pins: the decisions, steps, and dashboards it has raised for the operator, with the open count.",
        whenToUse: "When rendering a session's Pins tab.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/sessions/:id/pins",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
      })
    ),
    gate,
    c =>
      withPinErrors(c, errorLogger, "pins-list", async () => {
        const query = PinListQuerySchema.safeParse(c.req.query());
        if (!query.success) {
          return c.json({ error: describePinIssues(query.error) }, 400);
        }
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        if (target.kind === "local") {
          return c.json({
            ...withRequestLive(
              target.record,
              target.pins.list(target.session.id, query.data)
            ),
            timeZone: await getPreferenceTimeZone(),
            // #6969 (D2): this node owns the session, so its limit is the one.
            noteMaxChars: PIN_SUBMISSION_NOTE_MAX_CHARS,
          });
        }
        const params = new URLSearchParams({
          limit: String(query.data.limit),
          ...(query.data.status ? { status: query.data.status } : {}),
        });
        const result = await target.service.proxyPinRequest(
          c.req.param("id"),
          `/pins?${params.toString()}`,
          "GET",
          c.get("namespace")
        );
        // An older peer's session simply has no pins to show: an empty list the
        // tab can render, rather than an error, while nodes upgrade at their pace.
        if (result.type === "error" && isPeerWithoutPins(result)) {
          return c.json({
            pins: [],
            openPinCount: 0,
            hasMore: false,
            peerUnsupported: true,
          });
        }
        return proxiedPinResponse(
          c,
          result,
          PinListResponseSchema,
          capStatedNoteMax
        );
      })
  );

  app.get(
    "/sessions/:id/pins/:key",
    cataloged(
      defineCapability({
        id: "session-introspection.get-pin",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Read one of a session's pins by its key, with its answer history.",
        whenToUse: "When showing a single pin.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/sessions/:id/pins/:key",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
      })
    ),
    gate,
    c =>
      withPinErrors(c, errorLogger, "pins-get", async () => {
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          const found = target.pins.get(target.session.id, key);
          return found
            ? c.json({
                ...withRequestLive(target.record, found),
                timeZone: await getPreferenceTimeZone(),
                noteMaxChars: PIN_SUBMISSION_NOTE_MAX_CHARS,
              })
            : c.json({ error: "Pin not found" }, 404);
        }
        const result = await target.service.proxyPinRequest(
          c.req.param("id"),
          pinPath(key),
          "GET",
          c.get("namespace")
        );
        return proxiedPinResponse(
          c,
          result,
          PinGetResponseSchema,
          capStatedNoteMax
        );
      })
  );

  app.put(
    "/sessions/:id/pins/:key/star",
    cataloged(
      defineCapability({
        id: "session-introspection.star-pin",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Star or unstar one of a session's pins, which floats it to the top of the session's Action Items.",
        whenToUse: "When the user stars or unstars a pin.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/sessions/:id/pins/:key/star",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    writeLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-star", async () => {
        // #6456 (R8): only the operator stars, before any proxy.
        const agentStar = refuseAgentPinStar(c);
        if (agentStar) return agentStar;
        const read = await readPinBody(c);
        if (!read.ok) return read.response;
        const body = PinStarRequestSchema.safeParse(read.body);
        if (!body.success) {
          return c.json({ error: describePinIssues(body.error) }, 400);
        }
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinWriteResponse(
            c,
            target.pins.setStarred(target.session, key, body.data.starred)
          );
        }
        return proxyWrite(
          c,
          target.service,
          pinPath(key, "/star"),
          "PUT",
          body.data
        );
      })
  );

  app.put(
    "/sessions/:id/pins/:key/deadline",
    cataloged(
      defineCapability({
        id: "session-introspection.set-pin-deadline",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Move, stop, or restart the automatic pick on one of a session's open pins (one minute to a year away), or keep it off, also on a closed pin and the pins re-asking it. Refuses an agent caller.",
        whenToUse:
          "When the user changes or turns off a pin's automatic pick in the deadline dialog.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/sessions/:id/pins/:key/deadline",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    deadlineLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-deadline", async () => {
        const agent = refuseAgentPinDeadline(c);
        if (agent) return agent;
        const read = await readPinBody(c);
        if (!read.ok) return read.response;
        const body = PinDeadlineRequestSchema.safeParse(read.body);
        if (!body.success) {
          return c.json({ error: describePinIssues(body.error) }, 400);
        }
        // #6994 (PR-A3, step4-F2): the uncounted off marker carries only an off.
        if (
          c.req.query(PIN_DEADLINE_WRITER_PARAM) ===
            PIN_DEADLINE_WORDS_GUARD_OFF_WRITER &&
          !("off" in body.data)
        ) {
          return c.json(
            {
              error: "This write can only turn the automatic pick off",
              code: "pin_deadline_off_only",
            },
            400
          );
        }
        const range = pinDeadlineRangeError(body.data, clock());
        if (range) {
          return c.json(
            { error: range, code: "pin_deadline_out_of_range" },
            400
          );
        }
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinDeadlineResponse(
            c,
            target.pins.setDeadline(
              target.session,
              key,
              pinDeadlineInput(body.data),
              clock()
            )
          );
        }
        const sessionId = c.req.param("id");
        const result = await target.service.proxyPinRequest(
          sessionId,
          pinPath(key, "/deadline"),
          "PUT",
          c.get("namespace"),
          body.data
        );
        // A peer built before #6452 serves pins but not this route.
        if (result.type === "error" && isPeerWithoutPins(result)) {
          return c.json(
            {
              error: "The session's node cannot change automatic picks yet",
              code: "pin_deadline_unsupported",
            },
            501
          );
        }
        return proxiedPinResponse(
          c,
          result,
          PinMutationResponseSchema,
          data => {
            options
              .getNodeRegistry()
              ?.updateCachedSessionOpenPinCount(sessionId, data.openPinCount);
          }
        );
      })
  );

  app.put(
    "/sessions/:id/pins/:key/seen",
    cataloged(
      defineCapability({
        id: "session-introspection.mark-pin-seen",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Mark one of a session's pins seen at its current revision, which clears its New marker until it changes again.",
        whenToUse: "When the user opens a pin.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/sessions/:id/pins/:key/seen",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    writeLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-seen", async () => {
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinWriteResponse(c, target.pins.markSeen(target.session, key));
        }
        return proxyWrite(c, target.service, pinPath(key, "/seen"), "PUT");
      })
  );

  // #6994 (PR-C, Task 18, R16): a tab's count-only mark that it holds words on
  // an open pin. An older peer has no route (a 401 through the proxy), so the
  // web gets the 501 and stops marking that session.
  app.put(
    "/sessions/:id/pins/:key/unsent-words",
    cataloged(
      defineCapability({
        id: "session-introspection.mark-pin-unsent-words",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Mark, renew or clear one tab's count of typed, unsent words on an open pin (never the words); a live mark holds other devices' Submits and the automatic pick. Refuses an agent caller.",
        whenToUse:
          "When the operator's app holds or stops holding typed words on an open pin.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/sessions/:id/pins/:key/unsent-words",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    unsentWordsLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-unsent-words", async () => {
        const agent = refuseAgentPinUnsentWords(c);
        if (agent) return agent;
        const read = await readPinBody(c);
        if (!read.ok) return read.response;
        const body = PinUnsentWordsRequestSchema.safeParse(read.body);
        if (!body.success) {
          return c.json({ error: describePinIssues(body.error) }, 400);
        }
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinUnsentWordsResponse(
            c,
            target.pins.markUnsentWords(target.session, key, {
              ...body.data,
              now: Date.now(),
            })
          );
        }
        return proxyWrite(
          c,
          target.service,
          pinPath(key, "/unsent-words"),
          "PUT",
          body.data,
          PIN_WORDS_MARK_MISSING_ROUTE
        );
      })
  );

  app.post(
    "/sessions/:id/pins/:key/dismiss",
    cataloged(
      defineCapability({
        id: "session-introspection.dismiss-pin",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Dismiss one of a session's pins on the operator's behalf, which closes it without an answer. A session cannot dismiss its own pins.",
        whenToUse: "When the user dismisses a pin.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/pins/:key/dismiss",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    writeLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-dismiss", async () => {
        const selfRefusal = refuseSelfPinAction(c, getSyncEngine());
        if (selfRefusal) return selfRefusal;
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          const record = target.record;
          return pinWriteResponse(
            c,
            target.pins.dismissForOperator(target.session, key, {
              isRequestLive: k => isPromptPinLive(record, k),
            })
          );
        }
        return proxyWrite(c, target.service, pinPath(key, "/dismiss"), "POST");
      })
  );

  app.post(
    "/sessions/:id/pins/:key/reopen",
    cataloged(
      defineCapability({
        id: "session-introspection.reopen-pin",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Put a pin closed as superseded back in Action Items, so it is open again and no agent or Project Manager can close it as superseded again. Only the operator reopens; a session cannot.",
        whenToUse:
          "When the user taps Reopen on a superseded pin in the Completed list.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/pins/:key/reopen",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    writeLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-reopen", async () => {
        const agentReopen = refuseAgentPinReopen(c);
        if (agentReopen) return agentReopen;
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinActionResponse(
            c,
            reopenPin(target.pins, target.session, key)
          );
        }
        return proxyWrite(
          c,
          target.service,
          pinPath(key, "/reopen"),
          "POST",
          undefined,
          PIN_SUPERSEDE_MISSING_ROUTE
        );
      })
  );

  app.post(
    "/sessions/:id/pins/:key/save",
    cataloged(
      defineCapability({
        id: "session-introspection.save-pin-files",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Copy one pin's files into its folder under GeneratedFiles/pins/ in the session's folder and record it, so the next Submit tells the agent. A session cannot save its own pins.",
        whenToUse: "When the user presses Save to session folder on a pin.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/pins/:key/save",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    saveLimiter,
    c =>
      withPinErrors(c, errorLogger, "pins-save", async () => {
        // #6453: the operator's action; the agent's own kept assets are reported
        // through the derived savedTo, never through this route.
        const selfRefusal = refuseSelfPinAction(c, getSyncEngine());
        if (selfRefusal) return selfRefusal;
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        const key = c.req.param("key");
        if (target.kind === "local") {
          return pinSaveResponse(c, target.pins, target.record, key);
        }
        return proxyWrite(
          c,
          target.service,
          pinPath(key, "/save"),
          "POST",
          undefined,
          PIN_FILES_MISSING_ROUTE
        );
      })
  );

  app.post(
    "/sessions/:id/pin-answers",
    cataloged(
      defineCapability({
        id: "session-introspection.submit-pin-answers",
        domain: "session-introspection",
        surface: "rest",
        description:
          "Send the operator's staged pin answers to a session as one user message and record them on its pins, each against the revision it was made on. Refuses an agent caller.",
        whenToUse: "When the user submits staged pin answers.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/sessions/:id/pin-answers",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    gate,
    submitLimiter,
    c =>
      withPinErrors(c, errorLogger, "pin-answers", async () => {
        const agent = refuseAgentPinAnswers(c);
        if (agent) return agent;
        const read = await readPinBody(c, PIN_SUBMISSION_REQUEST_MAX_BYTES);
        if (!read.ok) return read.response;
        const body = PinSubmissionRequestSchema.safeParse(read.body);
        if (!body.success) {
          return c.json({ error: describePinIssues(body.error) }, 400);
        }
        const target = resolveTarget(c);
        if (target.kind === "response") return target.response;
        // From the authenticated context, never the body (#3331). #6715 (R1):
        // the caller-origin module decides the evidence at the pins-submit door.
        // An agent caller (one sending the session header) is refused above, so
        // the class is web-user, as before.
        const origin = deriveCallerOrigin(
          readRequestFacts(name => c.req.header(name), c.get("userId")),
          { door: "pins-submit" }
        );
        // #6994 (R13, ER1): the copy marker is the hub's alone. It is stripped
        // before the session's node sees the request, because a peer's strict
        // schema (an older one's included) refuses it.
        const { pinsClient, ...request } = body.data;
        // #6994 (PR-C, R16): the sending tab, a header; both ids reach the
        // owning node as its Submit context, never the body.
        const pinsTab = readPinsId(c.req.header(PINS_TAB_HEADER));
        const ids = { pinsClient, pinsTab };
        const idHeaders: Record<string, string> = {
          ...(pinsClient ? { [PINS_CLIENT_HEADER]: pinsClient } : {}),
          ...(pinsTab ? { [PINS_TAB_HEADER]: pinsTab } : {}),
        };
        const sessionId = c.req.param("id");
        // #6715 (R3): the forwarded origin carries the hub's verdict and its
        // node id; the owning node keeps them as `via`.
        const proxySubmit = (
          service: Pick<SessionService, "proxyPinRequest">,
          r: PinSubmissionRequest
        ) =>
          service.proxyPinRequest(
            sessionId,
            "/pin-answers",
            "POST",
            c.get("namespace"),
            { ...r, origin: { ...origin, ...forwarderNodeOf() } },
            idHeaders
          );
        // #7440: his words are offered first under the name only a node with
        // this version knows. One from before it refuses that name with nothing
        // sent, and then has the request as it came, a check and a Send alike:
        // toward it, this hub does what version 1.9 did.
        const forward = async (
          service: Pick<SessionService, "proxyPinRequest">,
          r: PinSubmissionRequest
        ): Promise<ProxyResult> => {
          const { message, ...rest } = r;
          if (message === undefined) return proxySubmit(service, r);
          const result = await proxySubmit(service, {
            ...rest,
            ownMessage: message,
          });
          return peerRefusedWords(result, "ownMessage")
            ? proxySubmit(service, r)
            : result;
        };
        if (pinsClient === undefined) {
          const outdated = await refuseOutdatedCopy(
            c,
            request,
            target.kind === "local"
              ? {
                  local: async probe =>
                    submitPinAnswersAndMessage(
                      target.engine,
                      target.record,
                      probe,
                      {
                        origin,
                        timeZone: await getTimeZone(probe.timeZone),
                      }
                    ),
                }
              : { remote: probe => forward(target.service, probe) }
          );
          if (outdated) return outdated;
        }
        if (target.kind === "local") {
          return pinSubmissionResponse(
            c,
            await submitPinAnswersAndMessage(
              target.engine,
              target.record,
              request,
              {
                origin,
                timeZone: await getTimeZone(request.timeZone),
                ...ids,
              }
            )
          );
        }
        const result = await forward(target.service, request);
        // A peer running A to C serves pins but not this route, so "does not
        // support pins" would be false; nothing was sent.
        if (result.type === "error" && isPeerWithoutPins(result)) {
          return c.json(
            {
              error: "The session's node cannot receive pin answers yet",
              code: "pin_answers_unsupported",
            },
            501
          );
        }
        // #6539, #6803, #6969: a peer that predates dismissals, write-ins, or
        // long notes refuses them, so nothing was sent. Say so plainly, in one 501: the
        // dialog then offers to send the other answers and keeps the refused
        // ones staged.
        const refused =
          result.type === "error" ? peerRefusedFields(result, body.data) : [];
        if (refused.length > 0) {
          return c.json(refusedFieldsBody(refused), 501);
        }
        // The peer predates a message with the answers (#7266): nothing was
        // sent. The dialog then sends the answers alone and leaves the
        // operator's words in the prompt field.
        if (peerRefusedWords(result, "message")) {
          return c.json(
            {
              error:
                "The session's node cannot receive a message with pin answers yet",
              code: PIN_MESSAGE_UNSUPPORTED_CODE,
            },
            501
          );
        }
        return proxiedPinResponse(
          c,
          result,
          PinSubmissionResponseSchema,
          data => {
            options
              .getNodeRegistry()
              ?.updateCachedSessionOpenPinCount(sessionId, data.openPinCount);
          }
        );
      })
  );

  return app;
}
