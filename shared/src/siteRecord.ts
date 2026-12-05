// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The live record — `record.json` v1, the public document (issue #5975).
 *
 * A record keeper on one node publishes the record TITLE to the gateway: the
 * session with the most accumulated agent time ever seen, which keeps the title
 * until another session strictly surpasses it. The gateway serves the document
 * at `/site-data/record.json` and the home page renders its numbers.
 *
 * 🔴 CANONICAL SOURCE. The gateway is deployed standalone and cannot import this
 * package, so it keeps a self-contained replica at `gateway/src/lib/siteRecord.ts`.
 * Change both together: `scripts/site-record-replica-parity-v1.test.ts` compares
 * their JSON schemas, their constants and their verdicts on boundary fixtures.
 *
 * 🔴 PRIVACY. Only the fields below are ever served: numbers, minute
 * timestamps, a random public id, two enums (`kind`, `status`), the fixed
 * `recordMetric` word and the `fresh` flag. The `name` is a
 * fixed label chosen by `kind` and `status`; a session title, id, path,
 * repository, account, model, node, linked issue or prompt is never a field. The
 * push also carries an unkeyed SHA-256 fingerprint of each holder's allowed
 * project and of its counted peers' projects, and the listing carries the list of
 * them (note v3 G1, G2): the gateway stores them and never serves or logs them,
 * because the served shape has no field for them.
 *
 * 🔴 STRIP AT EVERY DEPTH. Every level is a plain `z.object`, which strips unknown
 * keys (zod 4), and only a parse RESULT is ever sent or stored. This file
 * deliberately overrides `shared/CLAUDE.md`'s "always add `.passthrough()`" rule:
 * it uses no `.passthrough()`, `.loose()`, `z.looseObject`, `z.record`,
 * `z.unknown` or `z.any` anywhere.
 *
 * Import this module through the `@hapi/protocol/siteRecord` subpath, never the
 * root barrel.
 */
import { z } from "zod";

/** Hard cap on the raw push body, enforced by the gateway before parse. */
/** 128 KiB, for the project fingerprints (note v3 G1); it was 16 KiB. */
export const SITE_RECORD_MAX_BODY_BYTES = 128 * 1024;

/** At most this many former holders are kept and published. */
export const SITE_RECORD_MAX_HISTORY = 10;

/**
 * The gateway calls a record fresh while its own receive time is at most this
 * old; LIVE shows only while fresh. Nothing is ever aged out.
 */
export const LIVE_FRESH_MS = 30 * 60_000;

/** The longest duration either clock figure may claim: ten years. */
export const SITE_RECORD_MAX_DURATION_MS = 10 * 365 * 86_400_000;

/** No record may start before this instant (before the repository existed). */
export const SITE_RECORD_EARLIEST_START = "2025-12-01T00:00:00Z";

/** Upper bounds on the counts. */
export const SITE_RECORD_MAX_MESSAGES = 1_000_000_000;
export const SITE_RECORD_MAX_PEERS = 1_000_000;
export const SITE_RECORD_MAX_BOARD_ITEMS = 1_000_000;

/** `pm`: the holder has spawned at least one managed peer; else `session`. */
export const SITE_RECORD_KINDS = ["pm", "session"] as const;
export type SiteRecordKind = (typeof SITE_RECORD_KINDS)[number];

export const SITE_RECORD_STATUSES = ["live", "complete"] as const;
export type SiteRecordStatus = (typeof SITE_RECORD_STATUSES)[number];

/**
 * The one label for every holder, live or standing, whatever its `kind` (Matt's
 * M1 ruling, 2026-11-11: one neutral label, in his words). The page never renders
 * this field; its words are static markup.
 */
const LABEL = "Longest Running Agent";
export const SITE_RECORD_LABELS: Readonly<
  Record<SiteRecordKind, Readonly<Record<SiteRecordStatus, string>>>
> = {
  pm: { live: LABEL, complete: LABEL },
  session: { live: LABEL, complete: LABEL },
};

/** A UTC timestamp to the minute: seconds are always `00`, no fraction. */
export const SITE_RECORD_MINUTE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/;

/** A random public id: `r-` and 16 hex digits, derived from nothing. */
export const SITE_RECORD_ID_RE = /^r-[0-9a-f]{16}$/;

/** True when `value` is a minute timestamp that round-trips through `Date`. */
export function isMinuteTimestamp(value: string): boolean {
  if (!SITE_RECORD_MINUTE_RE.test(value)) return false;
  const ms = Date.parse(value);
  return (
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === `${value.slice(0, -1)}.000Z`
  );
}

/** `ms` floored to the minute, as a minute timestamp. */
export function toMinuteTimestamp(ms: number): string {
  const floored = Math.floor(ms / 60_000) * 60_000;
  return `${new Date(floored).toISOString().slice(0, 16)}:00Z`;
}

const MinuteTimestampSchema = z
  .string()
  .regex(SITE_RECORD_MINUTE_RE)
  .refine(isMinuteTimestamp, { message: "timestamp" });

const DurationSchema = z.number().int().min(0).max(SITE_RECORD_MAX_DURATION_MS);

const BoardSchema = z.object({
  done: z.number().int().min(0).max(SITE_RECORD_MAX_BOARD_ITEMS),
  total: z.number().int().min(0).max(SITE_RECORD_MAX_BOARD_ITEMS),
});

const StatsSchema = z.object({
  agentMs: DurationSchema,
  elapsedMs: DurationSchema,
  messages: z.number().int().min(0).max(SITE_RECORD_MAX_MESSAGES),
  peers: z.number().int().min(0).max(SITE_RECORD_MAX_PEERS),
  board: BoardSchema.nullable(),
});

/** The fields a holder carries, at the top level and in each history entry. */
const holderShape = {
  championId: z.string().regex(SITE_RECORD_ID_RE),
  kind: z.enum(SITE_RECORD_KINDS),
  name: z.string().max(80),
  status: z.enum(SITE_RECORD_STATUSES),
  startedAt: MinuteTimestampSchema,
  lastActiveAt: MinuteTimestampSchema,
  completedAt: MinuteTimestampSchema.nullable(),
  stats: StatsSchema,
};

const HistoryEntrySchema = z.object({
  ...holderShape,
  replacedAt: MinuteTimestampSchema,
});

const pushShape = {
  schema: z.literal(1),
  recordMetric: z.literal("agentTime"),
  asOf: MinuteTimestampSchema,
  ...holderShape,
  history: z.array(HistoryEntrySchema).max(SITE_RECORD_MAX_HISTORY),
};

type Holder = {
  championId: string;
  kind: SiteRecordKind;
  name: string;
  status: SiteRecordStatus;
  startedAt: string;
  lastActiveAt: string;
  completedAt: string | null;
  stats: z.infer<typeof StatsSchema>;
};

// ── The project fingerprints (#5975 note v3, G1) ─────────────────────────────

/**
 * A project fingerprint: the unkeyed SHA-256 of a project's `host/owner/repo`, in
 * 64 lowercase hex digits. The keeper sends one beside each holder and each group
 * of counted peers; the gateway stores them to apply the listing and NEVER serves
 * or logs them: the served shape has no field for them.
 */
export const SITE_RECORD_PROJECT_RE = /^[0-9a-f]{64}$/;

/** At most this many projects in one holder's peer counts. */
export const SITE_RECORD_MAX_PEER_PROJECTS = 64;

const ProjectSchema = z.string().regex(SITE_RECORD_PROJECT_RE);

const PeerProjectsSchema = z
  .array(
    z.object({
      project: ProjectSchema,
      peers: z.number().int().min(1).max(SITE_RECORD_MAX_PEERS),
    })
  )
  .max(SITE_RECORD_MAX_PEER_PROJECTS);

/** The two fields a pushed holder carries and a served one never does. */
const fingerprintShape = {
  project: ProjectSchema,
  peerProjects: PeerProjectsSchema,
};

const PushHistoryEntrySchema = z.object({
  ...holderShape,
  ...fingerprintShape,
  replacedAt: MinuteTimestampSchema,
});

const pushOnlyShape = {
  ...pushShape,
  ...fingerprintShape,
  history: z.array(PushHistoryEntrySchema).max(SITE_RECORD_MAX_HISTORY),
};

type PeerCounted = {
  peerProjects: ReadonlyArray<{ project: string; peers: number }>;
  stats: { peers: number };
};

/**
 * The fingerprint rules of a pushed document, as fixed rule names: in each
 * holder the peer counts name each project once and sum to `stats.peers`.
 */
export function siteRecordPeerRuleViolations(
  doc: PeerCounted & { history: ReadonlyArray<PeerCounted> }
): string[] {
  const out: string[] = [];
  [doc, ...doc.history].forEach((h, i) => {
    const where = i === 0 ? "top" : `history.${i - 1}`;
    const projects = new Set(h.peerProjects.map(p => p.project));
    if (projects.size !== h.peerProjects.length)
      out.push(`${where}:peer-projects-duplicate`);
    if (h.peerProjects.reduce((n, p) => n + p.peers, 0) !== h.stats.peers)
      out.push(`${where}:peer-projects-sum`);
  });
  return out;
}

function applyPeerRules(
  doc: Parameters<typeof siteRecordPeerRuleViolations>[0],
  ctx: z.RefinementCtx
): void {
  for (const rule of siteRecordPeerRuleViolations(doc)) {
    ctx.addIssue({ code: "custom", message: rule });
  }
}

/**
 * Every cross-field rule a holder must obey. `end` is the instant its figures
 * are frozen at: `asOf` for the champion, `replacedAt` for a history entry.
 * Returns the fixed rule names it breaks (empty when the holder is valid).
 */
function holderRuleViolations(h: Holder, end: string): string[] {
  const out: string[] = [];
  const started = Date.parse(h.startedAt);
  const lastActive = Date.parse(h.lastActiveAt);
  const stop = Date.parse(end);
  if (started < Date.parse(SITE_RECORD_EARLIEST_START))
    out.push("started-too-early");
  if (!(started <= lastActive && lastActive <= stop))
    out.push("timestamps-out-of-order");
  if ((h.status === "live") !== (h.completedAt === null))
    out.push("status-completed-mismatch");
  if (h.status === "live" && h.lastActiveAt !== end)
    out.push("live-last-active");
  if (h.completedAt !== null && Date.parse(h.completedAt) > stop)
    out.push("completed-after-end");
  const finish = h.completedAt === null ? stop : Date.parse(h.completedAt);
  if (h.stats.elapsedMs !== finish - started) out.push("elapsed-mismatch");
  if (h.stats.agentMs > h.stats.elapsedMs) out.push("agent-exceeds-elapsed");
  if (h.stats.board !== null && h.stats.board.done > h.stats.board.total)
    out.push("board-done-exceeds-total");
  if (h.name !== SITE_RECORD_LABELS[h.kind][h.status])
    out.push("name-label-mismatch");
  return out;
}

/**
 * The cross-field rules of the whole document, as fixed rule names: each holder's
 * own rules, history newest first and frozen no later than `asOf`, and each
 * holder appearing once.
 */
export function siteRecordRuleViolations(
  doc: {
    asOf: string;
    history: ReadonlyArray<Holder & { replacedAt: string }>;
  } & Holder
): string[] {
  const out = holderRuleViolations(doc, doc.asOf).map(r => `top:${r}`);
  const asOf = Date.parse(doc.asOf);
  const ids = new Set<string>([doc.championId]);
  let previous = asOf;
  doc.history.forEach((entry, i) => {
    for (const r of holderRuleViolations(entry, entry.replacedAt))
      out.push(`history.${i}:${r}`);
    const replaced = Date.parse(entry.replacedAt);
    if (replaced > previous) out.push(`history.${i}:history-order`);
    previous = replaced;
    if (ids.has(entry.championId)) out.push(`history.${i}:duplicate-holder`);
    ids.add(entry.championId);
  });
  return out;
}

function applyRules(
  doc: Parameters<typeof siteRecordRuleViolations>[0],
  ctx: z.RefinementCtx
): void {
  for (const rule of siteRecordRuleViolations(doc)) {
    ctx.addIssue({ code: "custom", message: rule });
  }
}

/**
 * What the keeper sends: the push shape with every holder's project fingerprint
 * and peer counts by project (note v3 G1), bounds and cross-field rules.
 */
export const SiteRecordPushSchema = z
  .object(pushOnlyShape)
  .superRefine(applyRules)
  .superRefine(applyPeerRules);
export type SiteRecordPush = z.infer<typeof SiteRecordPushSchema>;

/**
 * What the gateway serves: the push shape WITHOUT the fingerprints, plus its own
 * receive time and its freshness verdict, set after the parse (a keeper-sent copy
 * is stripped). A parse of a pushed document drops `project` and `peerProjects`
 * at every depth, because this shape has no field for them (note v3 G1, NR7).
 */
export const SiteRecordServedSchema = z
  .object({
    ...pushShape,
    receivedAt: MinuteTimestampSchema,
    fresh: z.boolean(),
  })
  .superRefine(applyRules);
export type SiteRecordServed = z.infer<typeof SiteRecordServedSchema>;

export type SiteRecordHistoryEntry = z.infer<typeof HistoryEntrySchema>;
export type SiteRecordPushHistoryEntry = z.infer<typeof PushHistoryEntrySchema>;

// ── The listing, the removal and the answer (#5975 note v3, G2, G10, G7) ─────

/**
 * Why the keeper asks the site to hold: it cannot tell what it may publish. While
 * a hold stands the site serves nothing and keeps everything (G9).
 */
export const SITE_RECORD_HOLD_KINDS = [
  "settings-unreadable",
  "allow-list-unset",
  "allow-list-invalid",
  "allow-list-too-long",
  "state-corrupt",
  "state-unreadable",
  "copy-unreadable",
] as const;
export type SiteRecordHoldKind = (typeof SITE_RECORD_HOLD_KINDS)[number];

/** At most this many projects in one listing. */
export const SITE_RECORD_MAX_LISTING = 1000;

/** At most this many public ids, and holders' counts, in one removal. */
export const SITE_RECORD_MAX_REMOVAL_IDS = 4096;
export const SITE_RECORD_MAX_REMOVAL_PEERS = SITE_RECORD_MAX_HISTORY + 1;

/** The marker every answer of a write route carries (G7); the keeper requires it (N6). */
export const SITE_RECORD_PROTOCOL = 2;

/** The switch on the site's host: `off` serves no record (G4). */
export const SITE_RECORD_BANNER_STATES = ["on", "off"] as const;
export type SiteRecordBannerState = (typeof SITE_RECORD_BANNER_STATES)[number];

const HoldKindSchema = z.enum(SITE_RECORD_HOLD_KINDS);
const PublicIdSchema = z.string().regex(SITE_RECORD_ID_RE);

// ── The order of the keeper's requests (the operator's M8; board-26 PM ruling C2', 2026-11-13) ──

/**
 * Every keeper request carries its order: `gen`, the generation the site issued to this keeper
 * process (0 until it has one), and `seq`, which rises by one with every request of any kind. The
 * site refuses a late push or listing, always applies a removal, and never stores the order in the
 * document, serves it or logs it (its own file keeps the gen and the highest seq it has applied in
 * that gen). It reads no clock.
 */
export const SiteRecordOrderSchema = z.object({
  gen: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
export type SiteRecordOrder = z.infer<typeof SiteRecordOrderSchema>;

/**
 * `POST /api/site-record`'s body: the pushed document and its order. The site stores the document
 * without the order.
 */
export const SiteRecordPushRequestSchema = z
  .object({ ...pushOnlyShape, order: SiteRecordOrderSchema })
  .superRefine(applyRules)
  .superRefine(applyPeerRules);
export type SiteRecordPushRequest = z.infer<typeof SiteRecordPushRequestSchema>;

/**
 * The 409 of a late request. A late listing's carries `gen`, the next number, which the keeper
 * takes as its generation before it sends the listing again; a late push's carries none.
 */
export const SiteRecordStaleAnswerSchema = z.object({
  error: z.literal("stale"),
  gen: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type SiteRecordStaleAnswer = z.infer<typeof SiteRecordStaleAnswerSchema>;

/**
 * `PUT /api/site-record/listing` (G2): the fingerprints of the projects the
 * keeper's settings allow now, and what to do with the hold. `keep` leaves it as
 * it is, `none` lifts it, a hold kind sets it. `keep` and `none` need a list.
 */
export const SiteRecordListingSchema = z
  .object({
    projects: z.array(ProjectSchema).max(SITE_RECORD_MAX_LISTING).optional(),
    hold: z.union([z.literal("keep"), z.literal("none"), HoldKindSchema]),
    order: SiteRecordOrderSchema,
  })
  .superRefine((body, ctx) => {
    if (body.projects && new Set(body.projects).size !== body.projects.length)
      ctx.addIssue({ code: "custom", message: "listing-duplicate-project" });
    if (!body.projects && (body.hold === "keep" || body.hold === "none"))
      ctx.addIssue({ code: "custom", message: "listing-needs-projects" });
  });
export type SiteRecordListing = z.infer<typeof SiteRecordListingSchema>;

/**
 * `POST /api/site-record/removal` (G10): the public ids the keeper dropped, and
 * each remaining holder's peer counts as the keeper has them now. A count is only
 * ever lowered; at least one of the two lists is not empty.
 */
export const SiteRecordRemovalSchema = z
  .object({
    drop: z.array(PublicIdSchema).max(SITE_RECORD_MAX_REMOVAL_IDS),
    peers: z
      .array(z.object({ id: PublicIdSchema, peerProjects: PeerProjectsSchema }))
      .max(SITE_RECORD_MAX_REMOVAL_PEERS),
    order: SiteRecordOrderSchema,
  })
  .superRefine((body, ctx) => {
    if (new Set(body.drop).size !== body.drop.length)
      ctx.addIssue({ code: "custom", message: "removal-duplicate-id" });
    if (new Set(body.peers.map(p => p.id)).size !== body.peers.length)
      ctx.addIssue({ code: "custom", message: "removal-duplicate-holder" });
    for (const entry of body.peers) {
      if (
        new Set(entry.peerProjects.map(p => p.project)).size !==
        entry.peerProjects.length
      )
        ctx.addIssue({ code: "custom", message: "removal-duplicate-project" });
    }
    if (body.drop.length === 0 && body.peers.length === 0)
      ctx.addIssue({ code: "custom", message: "removal-empty" });
  });
export type SiteRecordRemoval = z.infer<typeof SiteRecordRemovalSchema>;

/**
 * The answer of a write route's 200 (G7): the marker, the switch and the hold;
 * a listing and a removal add what they changed and the public ids the site holds
 * now, with their peer counts. Public figures only: never a fingerprint.
 */
export const SiteRecordAnswerSchema = z.object({
  ok: z.literal(true),
  siteRecord: z.literal(SITE_RECORD_PROTOCOL),
  changed: z.boolean().optional(),
  removed: z
    .object({
      record: z.boolean(),
      former: z.number().int().min(0).max(SITE_RECORD_MAX_HISTORY),
      peers: z
        .number()
        .int()
        .min(0)
        .max(SITE_RECORD_MAX_PEERS * SITE_RECORD_MAX_REMOVAL_PEERS),
    })
    .optional(),
  holds: z
    .array(
      z.object({
        id: PublicIdSchema,
        peers: z.number().int().min(0).max(SITE_RECORD_MAX_PEERS),
      })
    )
    .max(SITE_RECORD_MAX_REMOVAL_PEERS)
    .optional(),
  banner: z.enum(SITE_RECORD_BANNER_STATES),
  held: z.union([z.literal(false), HoldKindSchema]),
});
export type SiteRecordAnswer = z.infer<typeof SiteRecordAnswerSchema>;
