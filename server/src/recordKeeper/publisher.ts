// SPDX-License-Identifier: AGPL-3.0-only
import {
  SiteRecordAnswerSchema,
  SiteRecordListingSchema,
  SiteRecordPushRequestSchema,
  SiteRecordRemovalSchema,
  SiteRecordStaleAnswerSchema,
  type SiteRecordAnswer,
  type SiteRecordListing,
  type SiteRecordRemoval,
} from "@hapi/protocol/siteRecord";
import type { RecordPublishTarget } from "./config";

/**
 * Publishes the live record to the gateway (issue #5975, Task 7, R9, R19; note v3 N6).
 *
 * Three requests, each sending ONLY the parse result of its schema (never the object it was
 * given, so a stray key never reaches the gateway) and nothing when the parse fails:
 * `publish(doc)` POSTs `<origin>/api/site-record`; `listing(body)` PUTs `/api/site-record/listing`
 * (the fingerprints of the projects the settings allow, and the hold word, G2);
 * `removal(body)` POSTs `/api/site-record/removal` (public ids and peer counts, G10).
 * Fingerprints travel only in these request bodies, never in a URL or a header. The keeper sends
 * no reset (note v3 N4, PM6): the reset by hand is the operator's alone.
 *
 * The order (the operator's M8; board-26 PM ruling C2'): every request carries
 * `order: { gen, seq }`. This process starts at gen 0; seq rises by one with every request
 * sent, of any kind. A listing answered `409 {"error":"stale","gen":n}` makes n the gen, and the
 * same listing is sent again AT ONCE, once per check (`startCheck()` re-arms that one retry); the
 * seq that n starts at is take()'s (the reservation, kept rising, or the jump; seq 1 with no
 * reservation wired, or with no reservation file). No removal is sent while gen is 0 (line (b)): it
 * answers `no-generation` and the keeper keeps it pending. A push's `409 stale` carries no number.
 * The order is never logged, and never in a URL or a header.
 *
 * Every answer is checked (N6, R-NR NR5): a 200 is `ok` only when its body, read under a 4 KiB
 * cap, parses as the gateway's answer with `"siteRecord":2`; anything else is
 * `gateway-unrecognised`, and nothing in the answer is returned. A 204 is not ok. A 409 maps its
 * body's `not_listed` and `stale`, else `held`.
 *
 * The outcome is a fixed kind, returned and logged once per new kind per request (warn or info
 * only, never error or fatal). No log line carries the token, a body, the order or the gateway's
 * answer. No call ever throws.
 */

export const PUBLISH_TIMEOUT_MS = 10_000;

/**
 * The largest answer body read (N6); a longer one reads as no body: `gateway-unrecognised` on a
 * 200, `held` on a 409.
 */
export const ANSWER_MAX_BYTES = 4096;

export type PublishOutcome =
  | "ok"
  | "held"
  | "not-listed"
  | "stale"
  | "unauthorized"
  | "rejected"
  | "rate-limited"
  | "gateway-unrecognised"
  /** A removal not sent because this process has no generation yet (C2' line (b)). */
  | "no-generation"
  /** Nothing sent: the seq reservation file exists and cannot be read (the ruling on R10-1). */
  | "seq-unreadable"
  | `http-${number}`
  | "network";

/** A request's fixed outcome, and the gateway's answer when the outcome is `ok`. */
export interface PublishResult {
  outcome: PublishOutcome;
  answer: SiteRecordAnswer | null;
}

/** The listing and the removal as the keeper builds them; the publisher adds the order. */
export type ListingBody = Omit<SiteRecordListing, "order">;
export type RemovalBody = Omit<SiteRecordRemoval, "order">;

/**
 * The seq a keeper process jumps to when it takes a number below its gen (board-26 PM ruling B as
 * amended on DR9-2, 2026-11-13). 2^40 is far below the order schema's top, 2^53 - 1, so about 9 * 10^15
 * requests remain after a jump; and a process sends fewer than 2^22 requests in ten years (at most six
 * a check, one check every 10 minutes: about 3.2 million), so no dead process's seq reaches it.
 */
export const SEQ_AFTER_LOSS = 2 ** 40;

/**
 * The block of seqs a keeper process reserves at a time, on disk, before it sends the first request
 * above its reservation (board-26 PM ruling on DR10-1, 2026-11-13). A new process starts above the
 * reservation it reads, so above every request of an earlier process whose newest reservation is the
 * one it reads (not when the file was lost, moved, put back older or not written: record-keeper.md
 * "Known limits"); a file that cannot be read at a process's start sends nothing (R10-1).
 * 2^20 seqs are about three years of requests (at most six a check, one check every 10 minutes), so a
 * process writes the file about once in three years after its start; and 2^53 - 1, the order schema's
 * top, leaves room for about 2^33 starts (8.6 * 10^9), each reserving one block.
 */
export const SEQ_RESERVE_BLOCK = 2 ** 20;

/** The keeper's seq reservation: how to read it before the first request, and how to write a new one. */
export interface SeqReservation {
  /**
   * The reservation on disk: 0 when the file is missing; null when it exists and cannot be read, and
   * then nothing is sent (the board-26 PM's ruling on R10-1, 2026-11-13).
   */
  read(): number | null;
  /** Writes a new reservation; it may throw, and a failure never holds a request back. */
  reserve(upTo: number): void;
}

export function isPublishFailure(outcome: PublishOutcome): boolean {
  return outcome !== "ok";
}

type FetchImpl = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: "manual";
  }
) => Promise<Response>;

type Request = "publish" | "listing" | "removal";

/** A classified answer; `gen` is the number a late listing's 409 carries, else null. */
type Classified = PublishResult & { gen: number | null };

/** The body, decoded, or null when it is longer than the cap or cannot be read. */
async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ANSWER_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function classify(status: number, body: unknown): Classified {
  const failed = (outcome: PublishOutcome): Classified => ({
    outcome,
    answer: null,
    gen: null,
  });
  if (status === 200) {
    const answer = SiteRecordAnswerSchema.safeParse(body);
    return answer.success
      ? { outcome: "ok", answer: answer.data, gen: null }
      : failed("gateway-unrecognised");
  }
  const error =
    typeof body === "object" && body !== null
      ? (body as { error?: unknown }).error
      : undefined;
  if (status === 409) {
    if (error === "not_listed") return failed("not-listed");
    if (error === "stale") {
      const stale = SiteRecordStaleAnswerSchema.safeParse(body);
      return {
        outcome: "stale",
        answer: null,
        gen: stale.success ? (stale.data.gen ?? null) : null,
      };
    }
    return failed("held");
  }
  if (status === 401 || status === 403) return failed("unauthorized");
  if (status === 400 || status === 413) return failed("rejected");
  if (status === 429) return failed("rate-limited");
  return failed(`http-${status}`);
}

export interface RecordPublisher {
  publish(doc: unknown): Promise<PublishResult>;
  listing(body: ListingBody): Promise<PublishResult>;
  removal(body: RemovalBody): Promise<PublishResult>;
  /** A new check begins: re-arms the one at-once retry of a stale listing (C2'). */
  startCheck(): void;
}

export function createRecordPublisher(opts: {
  target: RecordPublishTarget;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  log?: (level: "warn" | "info", line: string) => void;
  /** The seq reservation (DR10-1); without it a process starts at seq 1 and reserves nothing. */
  seq?: SeqReservation;
}): RecordPublisher {
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchImpl);
  const timeoutMs = opts.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const log =
    opts.log ??
    ((level: "warn" | "info", line: string) =>
      level === "warn" ? console.warn(line) : console.info(line));
  const base = `${opts.target.baseUrl}/api/site-record`;
  const last: Record<Request, PublishOutcome | null> = {
    publish: null,
    listing: null,
    removal: null,
  };
  const note = (op: Request, result: PublishResult): PublishResult => {
    if (last[op] !== result.outcome) {
      last[op] = result.outcome;
      log(
        result.outcome === "ok" ? "info" : "warn",
        `[record-keeper] ${op}: ${result.outcome}`
      );
    }
    return { outcome: result.outcome, answer: result.answer };
  };
  const rejected = (op: Request): PublishResult =>
    note(op, { outcome: "rejected", answer: null });

  // The order of this process's requests (C2'): gen 0 until the site issues one; the next request
  // carries `seq` + 1 (`seq` is the last seq sent, or the base take() set for a new number).
  let gen = 0;
  let seq = 0;
  let retryArmed = true;
  // The seq reservation, when one is wired (DR10-1).
  const reservation = opts.seq ?? null;
  // The reservation this process read before its first request; null until one was read (R10-1).
  let readAtStart: number | null = null;
  // The highest seq this process may send without writing a new reservation first (DR10-1).
  let reserved = Number.MAX_SAFE_INTEGER;
  /**
   * Takes a late listing's number; true when taken. A number above the current gen starts a new gen.
   * A number at or below it means the site lost numbers (its file restored, removed or replaced): it
   * is taken, so the listing lands in this same check (board-26 PM ruling B on DR1/DR2, 2026-11-13).
   * Equal to the gen, the seq keeps rising by one, so this process's older requests stay behind the
   * next one. Below it, the number may be one a dead process held before the loss, whose held-up
   * requests carry its seq; the seq is raised to at least SEQ_AFTER_LOSS so that every one of them is
   * behind this process's next request (the ruling as amended on DR9-2). This process's first number
   * (gen 0 before it) starts its seq at the reservation it read, so its requests are above every
   * earlier process's (the ruling on DR10-1). With a reservation, a later number above the gen keeps
   * the seq rising, because after a loss that number too may be one a dead process held, and every
   * seq this process sends is above that process's (the ruling on DR11-1 and DR11-2). Without one
   * (none wired), a number above the gen starts at seq 1, as before.
   */
  const take = (issued: number | null): boolean => {
    if (issued === null) return false;
    if (issued > gen) {
      if (!reservation) seq = 0;
      else if (gen === 0) seq = readAtStart ?? 0;
    } else if (issued < gen) seq = Math.max(seq, SEQ_AFTER_LOSS);
    gen = issued;
    return true;
  };
  /** The body parsed with the order it would carry next; null when it fails its schema. */
  const build = <T>(
    schema: { safeParse(v: unknown): { success: boolean; data?: T } },
    body: unknown
  ): T | null => {
    const parsed = schema.safeParse({
      ...(body as object),
      order: { gen, seq: seq + 1 },
    });
    return parsed.success ? (parsed.data as T) : null;
  };

  const send = async (
    method: "POST" | "PUT",
    path: "" | "/listing" | "/removal",
    body?: string
  ): Promise<Classified> => {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.target.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(timeoutMs),
        // Never follow a redirect: a followed POST becomes a GET elsewhere, and a 2xx there
        // would read as "ok" with nothing stored or removed. A 3xx is the failure http-3xx.
        redirect: "manual",
      });
      // A 200's answer and a 409's error word are read, under the cap; nothing else is, and the
      // body is never logged or returned except as the parsed answer.
      let read: unknown = null;
      if (response.status === 200 || response.status === 409) {
        read = parseJson(await readCapped(response));
      } else {
        await response.body?.cancel().catch(() => {});
      }
      return classify(response.status, read);
    } catch {
      return { outcome: "network", answer: null, gen: null };
    }
  };
  /** Sends a built body with the next seq of the current gen. */
  const sendOrdered = (
    method: "POST" | "PUT",
    path: "" | "/listing" | "/removal",
    body: object
  ): Promise<Classified> => {
    if (reservation && readAtStart === null) {
      // R10-1: a file that cannot be read may hold a value above a dead process's requests, so
      // nothing is sent until it reads; it is read again at the next request.
      readAtStart = reservation.read();
      if (readAtStart === null)
        return Promise.resolve({
          outcome: "seq-unreadable",
          answer: null,
          gen: null,
        });
      reserved = readAtStart;
    }
    seq += 1;
    if (reservation && seq > reserved) {
      // Written before the request it covers, so a later process starts above it (DR10-1). Taken
      // as reserved only once written, so a failed write is tried again at the next request (DR11-3).
      const upTo = seq - 1 + SEQ_RESERVE_BLOCK;
      try {
        reservation.reserve(upTo);
        reserved = upTo;
      } catch {
        // The residual named in record-keeper.md: the request still goes out.
      }
    }
    return send(method, path, JSON.stringify({ ...body, order: { gen, seq } }));
  };

  return {
    async publish(doc) {
      const parsed = build(SiteRecordPushRequestSchema, doc);
      if (!parsed) return rejected("publish");
      return note("publish", await sendOrdered("POST", "", parsed));
    },
    async listing(body) {
      const parsed = build(SiteRecordListingSchema, body);
      if (!parsed) return rejected("listing");
      let result = await sendOrdered("PUT", "/listing", parsed);
      if (result.outcome === "stale" && take(result.gen) && retryArmed) {
        retryArmed = false;
        result = await sendOrdered("PUT", "/listing", parsed);
        if (result.outcome === "stale") take(result.gen);
      }
      return note("listing", result);
    },
    async removal(body) {
      const parsed = build(SiteRecordRemovalSchema, body);
      if (!parsed) return rejected("removal");
      if (gen === 0)
        return note("removal", { outcome: "no-generation", answer: null });
      return note("removal", await sendOrdered("POST", "/removal", parsed));
    },
    startCheck() {
      retryArmed = true;
    },
  };
}
