// SPDX-License-Identifier: AGPL-3.0-only
import {
  SITE_RECORD_LABELS,
  SITE_RECORD_MAX_HISTORY,
  SITE_RECORD_MAX_MESSAGES,
  SITE_RECORD_MAX_PEERS,
  type SiteRecordKind,
  type SiteRecordPush,
} from "@hapi/protocol/siteRecord";
import { normalizeDenyPattern, projectFromOriginUrl } from "./config";

/**
 * The live record title — pure computation (issue #5975, Task 4).
 *
 * The holder is the session with the most accumulated agent time ever seen; it
 * keeps the title until another session STRICTLY surpasses it (D4, Q-B). Two
 * gates decide who is eligible (Matt's ruling 54a): FIRST the operator's allow
 * list, so only a session whose project is named can ever be published (R2-0);
 * then the deny list and "exclusion wins" exactly as before (R2). No I/O here:
 * `now` and `newPublicId` are injected.
 *
 * 🔴 PRIVACY (R2-0, R2, R6, R18). A held entry or a counted peer whose project
 * is not listed is purged before anything else (`applyAllowList`). The deny list
 * still runs over EVERY copy of every session, listed or not, before any other
 * computation, so a denied session outside the list keeps excluding its listed
 * parent and children; such a session contributes only its id to `deniedIds`
 * and `taintedIds`. Matched text is used in memory only; a session is
 * projected field by field to ids, numbers, flags and enums, so no title, path
 * or summary survives `ingest`, and `toDocument` builds every published field
 * explicitly from the state, never by spreading an entry.
 */

export const RECORD_TICK_MS = 10 * 60_000;
/** Consecutive reachable inactive ticks before a live champion turns complete. */
export const COMPLETE_TICKS = 3;
/** An `activeAt` at least this old counts toward completion. */
export const COMPLETE_AFTER_MS = 30 * 60_000;
/** With no reachable observation for this long, a live champion turns complete. */
export const UNOBSERVED_COMPLETE_MS = 24 * 3_600_000;
/** The live thinking segment counted on top of `serverAccumulatedMs` is clamped here. */
export const LIVE_SEGMENT_CAP_MS = 2 * 3_600_000;

export type NodeStatus = "local" | "online" | "degraded" | "offline";

/** One clean session, projected to the fields the keeper reads. */
export interface ObservedSession {
  id: string;
  tag: string | null;
  /** Null for a session on this node. */
  nodeId: string | null;
  nodeStatus: NodeStatus;
  parentId: string | null;
  relationship: "spawn" | "branch" | null;
  active: boolean;
  activeAt: number;
  createdAt: number;
  /** `serverAccumulatedMs`, non-negative and finite. */
  accumulatedMs: number;
  messages: number;
  thinking: boolean;
  thinkingStartedAt: number | null;
}

export interface IngestResult {
  /** De-duplicated clean sessions by id. */
  clean: Map<string, ObservedSession>;
  /** Ids of denied, unevaluable and tainted sessions. Never logged or counted. */
  excluded: Set<string>;
  /**
   * Every DENIED id, and the parents and children of denied sessions: `step` keeps these forever
   * (F2 amended, "exclusion wins"). Never logged or counted.
   */
  denyTaint: Set<string>;
  /** The ids the deny list matched on this tick: `step` adds them to `state.deniedIds`. */
  denied: Set<string>;
  /**
   * Every copy's parent link, `[child, parent]`, from every copy whatever its verdict: `step`
   * taints the relatives of every id in `state.deniedIds` over these (#5975 T1). Ids only, in
   * memory; never logged or counted.
   */
  links: Array<readonly [string, string]>;
}

/** A held title snapshot. `sessionId` stays on the node and is never published. */
export interface HolderSnapshot {
  sessionId: string;
  publicId: string;
  nodeId: string | null;
  status: "live" | "complete";
  startedAt: number;
  lastActiveAt: number;
  completedAt: number | null;
  agentMs: number;
  messages: number;
  seenPeerIds: string[];
  inactiveTicks: number;
  lastObservedAt: number;
}

export interface HistoryEntry extends HolderSnapshot {
  replacedAt: number;
}

export interface BoardReading {
  sessionId: string;
  done: number;
  total: number;
  readAt: number;
}

export interface KeeperState {
  version: 1;
  champion: HolderSnapshot | null;
  /** Newest first, at most `SITE_RECORD_MAX_HISTORY`, each holder once. */
  history: HistoryEntry[];
  /** Clean spawn children seen per visible candidate (monotonic); sets `kind`. */
  candidatePeers: Record<string, string[]>;
  /** The hash of the normalised deny list the held entries were checked against. */
  denyListHash: string | null;
  /** The last good board read for the champion. */
  board: BoardReading | null;
  /** The last publish outcome kind. */
  lastPush: string | null;
  /** True once the gateway holds a document from this keeper. */
  published: boolean;
  /**
   * Sticky exclusion (PM ruling F2, amended 2026-11-11: "exclusion wins"; a deviation from R2 as
   * written, which Matt may loosen): every id ever seen as denied, or as the parent or child of a
   * denied session, an id that is itself denied included. Nothing in the keeper removes an id; only
   * the operator deleting `state.json` does. So a session the list ever excluded, or a relative of
   * one, is never published, whatever later happens to the list or to its relatives. Ids only: the
   * state may hold the id of an excluded session, never its title, path, summary or issue field.
   */
  taintedIds: string[];
  /**
   * The ids the deny list has ever matched (#5975 fix round 2, T1), each also in `taintedIds`.
   * Every tick taints the parent and the children of each of these over the parent links then
   * visible, so a relative is excluded WHENEVER its link first appears, after the denied session
   * is deleted or stops matching. Only these ids taint: a relative's own relatives (a sibling, a
   * grandchild) stay eligible. Monotone like `taintedIds`; ids only. A file written before the
   * field existed loads with none.
   */
  deniedIds: string[];
  /**
   * The project hash (`hashProject`) of each held entry and each counted peer, taken while its
   * project was on the allow list (#5975 R2-0, R7), so an entry that is no longer visible can still
   * be purged when its project leaves the list. Only listed projects are ever hashed, and only ids
   * that are held, counted or a candidate with a peer list (`candidatePeers`) have an entry. A file written before the field existed loads with none:
   * an invisible held entry with no hash is purged on the first tick.
   */
  projectHashes: Record<string, string>;
  /**
   * Note v3 N4: the public ids that left the keeper's state and must be removed at the site
   * (`drop`), and the held entries, by public id, whose counted peers fell (`recount`). Kept
   * until a removal request is acknowledged; a public id never returns once it has left.
   */
  removal: { drop: string[]; recount: string[] };
}

export function emptyKeeperState(): KeeperState {
  return {
    version: 1,
    champion: null,
    history: [],
    candidatePeers: {},
    denyListHash: null,
    board: null,
    lastPush: null,
    published: false,
    taintedIds: [],
    deniedIds: [],
    projectHashes: {},
    removal: { drop: [], recount: [] },
  };
}

// ── the allow list, the first gate (R2-0) ────────────────────────────────────

/** One tick's reading of every copy's project against the allow list. Ids and hashes only. */
export interface AllowGate {
  /** Every id with at least one copy on this tick. */
  visible: ReadonlySet<string>;
  /**
   * The ids whose every copy carries the same readable project AND that project is listed, each
   * with its project's hash. A session with no project, copies that disagree, or a project not on
   * the list is absent: not eligible on this tick.
   */
  listed: ReadonlyMap<string, string>;
  /** The hashes of the listed projects (empty unless the allow list is `set`). */
  hashes: ReadonlySet<string>;
}

/**
 * Read each copy's project, its origin as its own CLI stamped it (`metadata.repoIdentity.url`),
 * against the listed projects (canonical → hash). An unlisted or unreadable project is never
 * hashed: only the hash of a listed project is ever looked up, and nothing here is stored.
 */
export function readAllowGate(
  local: readonly unknown[],
  remote: readonly unknown[],
  allowProjects: ReadonlyMap<string, string>
): AllowGate {
  const visible = new Set<string>();
  const project = new Map<string, string | null>();
  const visit = (item: unknown): void => {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") {
      return;
    }
    visible.add(item.id);
    const meta = item.metadata;
    const repo = isRecord(meta) ? meta.repoIdentity : undefined;
    const p = isRecord(repo) ? projectFromOriginUrl(repo.url) : null;
    const seen = project.get(item.id);
    if (seen === undefined) project.set(item.id, p);
    else if (seen !== p) project.set(item.id, null); // copies disagree
  };
  for (const item of local) visit(item);
  for (const item of remote) visit(item);
  const listed = new Map<string, string>();
  for (const [id, p] of project) {
    if (p === null) continue;
    const hash = allowProjects.get(p);
    if (hash !== undefined) listed.set(id, hash);
  }
  return { visible, listed, hashes: new Set(allowProjects.values()) };
}

/**
 * The ids held (champion, history), each candidate with a peer list (`candidatePeers`) and every
 * id a peer list counts, sorted.
 */
function referencedIds(state: KeeperState): string[] {
  const ids = new Set<string>();
  for (const h of [
    ...(state.champion ? [state.champion] : []),
    ...state.history,
  ]) {
    ids.add(h.sessionId);
    for (const id of h.seenPeerIds) ids.add(id);
  }
  for (const [id, peers] of Object.entries(state.candidatePeers)) {
    ids.add(id);
    for (const p of peers) ids.add(p);
  }
  return [...ids].sort();
}

/**
 * The project hash of every referenced id: a visible id's from this tick's copies, an invisible
 * one's as stored. Call only on a state whose referenced ids all passed the allow gate, so every
 * hash kept is a listed project's.
 */
function projectHashesFor(
  state: KeeperState,
  gate: AllowGate,
  stored: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of referencedIds(state)) {
    const hash = gate.visible.has(id) ? gate.listed.get(id) : stored[id];
    if (hash !== undefined) out[id] = hash;
  }
  return out;
}

/**
 * The allow purge (R2-0), before every other rule: a held entry or a counted peer stays only while
 * its project is listed. A visible id is judged by this tick's copies (another project or none
 * purges it); an invisible one by the hash it kept while listed, so a deleted standing champion
 * keeps the title until its project leaves the list; the check removes a purged holder at the site
 * by its public id (note v3 N4). A board reading goes with its holder. Pure and idempotent.
 */
export function applyAllowList(
  prev: KeeperState,
  gate: AllowGate
): KeeperState {
  const ok = (id: string): boolean => {
    if (gate.visible.has(id)) return gate.listed.has(id);
    const hash = prev.projectHashes[id];
    return hash !== undefined && gate.hashes.has(hash);
  };
  const keep = (ids: readonly string[]): string[] => ids.filter(ok);
  const state: KeeperState = {
    ...prev,
    champion: prev.champion && {
      ...prev.champion,
      seenPeerIds: keep(prev.champion.seenPeerIds),
    },
    history: prev.history
      .filter(h => ok(h.sessionId))
      .map(h => ({ ...h, seenPeerIds: keep(h.seenPeerIds) })),
    candidatePeers: Object.fromEntries(
      Object.entries(prev.candidatePeers)
        .filter(([id]) => ok(id))
        .map(([id, ids]) => [id, keep(ids)])
    ),
  };
  if (state.champion && !ok(state.champion.sessionId)) {
    state.champion = null;
  }
  if (state.board && !ok(state.board.sessionId)) state.board = null;
  state.projectHashes = projectHashesFor(state, gate, prev.projectHashes);
  return state;
}

// ── ingest: deny first, then taint, then de-duplicate ────────────────────────

type Verdict = "clean" | "denied" | "unevaluable";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The R2 text fields of one copy, or null when the copy cannot be evaluated:
 * `metadata` is not an object, `path` is not a string with a non-space character, or a listed
 * field (or its containing object) is present — not null or undefined — with
 * the wrong type.
 */
function denyFieldValues(raw: Record<string, unknown>): string[] | null {
  const meta = raw.metadata;
  if (!isRecord(meta)) return null;
  if (typeof meta.path !== "string" || meta.path.trim() === "") return null;
  const values: string[] = [meta.path];
  const leaf = (obj: Record<string, unknown>, key: string): boolean => {
    const v = obj[key];
    if (v === undefined || v === null) return true;
    if (typeof v !== "string") return false;
    values.push(v);
    return true;
  };
  const group = (obj: unknown, keys: string[]): boolean => {
    if (obj === undefined || obj === null) return true;
    if (!isRecord(obj)) return false;
    return keys.every(k => leaf(obj, k));
  };
  const ok =
    group(meta.worktree, ["basePath", "worktreePath", "branch", "name"]) &&
    group(meta.repoIdentity, ["name", "url"]) &&
    group(raw.linkedIssue, ["repo", "title"]) &&
    leaf(meta, "name") &&
    group(meta.summary, ["text"]) &&
    group(raw.summary, ["text"]);
  return ok ? values : null;
}

function evaluate(
  raw: Record<string, unknown>,
  patterns: readonly string[]
): Verdict {
  const values = denyFieldValues(raw);
  if (values === null) return "unevaluable";
  for (const value of values) {
    const text = normalizeDenyPattern(value);
    if (patterns.some(p => text.includes(p))) return "denied";
  }
  return "clean";
}

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const STATUS_RANK: Record<NodeStatus, number> = {
  local: 0,
  online: 1,
  degraded: 2,
  offline: 3,
};

function project(
  raw: Record<string, unknown>,
  local: boolean
): ObservedSession | null {
  const createdAt = finite(raw.createdAt);
  if (createdAt === null || typeof raw.id !== "string") return null;
  const remoteStatus = raw.nodeStatus;
  const nodeStatus: NodeStatus = local
    ? "local"
    : remoteStatus === "online" ||
        remoteStatus === "degraded" ||
        remoteStatus === "offline"
      ? remoteStatus
      : "offline";
  const relationship = raw.parentRelationship;
  return {
    id: raw.id,
    tag: typeof raw.tag === "string" ? raw.tag : null,
    nodeId: local ? null : typeof raw.nodeId === "string" ? raw.nodeId : "",
    nodeStatus,
    parentId:
      typeof raw.parentSessionId === "string" ? raw.parentSessionId : null,
    relationship:
      relationship === "spawn" || relationship === "branch"
        ? relationship
        : null,
    active: raw.active === true,
    activeAt: finite(raw.activeAt) ?? 0,
    createdAt,
    accumulatedMs: Math.max(0, finite(raw.serverAccumulatedMs) ?? 0),
    messages: Math.max(0, Math.floor(finite(raw.messageCount) ?? 0)),
    thinking: raw.thinking === true,
    thinkingStartedAt: finite(raw.thinkingStartedAt),
  };
}

/**
 * Evaluate every copy against the deny list FIRST, taint parents and children
 * of every denied or unevaluable copy over `parentSessionId`, then de-duplicate
 * the clean copies by id: local first, then online, degraded, offline, then the
 * higher `serverAccumulatedMs`.
 */
export function ingest(
  local: readonly unknown[],
  remote: readonly unknown[],
  denyPatterns: readonly string[]
): IngestResult {
  const excluded = new Set<string>();
  const denied = new Set<string>();
  const parentOf = new Map<string, string>();
  const links: Array<readonly [string, string]> = [];
  const copies: Array<{ raw: Record<string, unknown>; local: boolean }> = [];
  const visit = (item: unknown, isLocal: boolean): void => {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") {
      return;
    }
    if (typeof item.parentSessionId === "string") {
      parentOf.set(item.id, item.parentSessionId);
      if (item.parentSessionId !== "") {
        links.push([item.id, item.parentSessionId]);
      }
    }
    const verdict = evaluate(item, denyPatterns);
    if (verdict !== "clean") {
      excluded.add(item.id);
      if (verdict === "denied") denied.add(item.id);
      return;
    }
    copies.push({ raw: item, local: isLocal });
  };
  for (const item of local) visit(item, true);
  for (const item of remote) visit(item, false);

  // Taint both ways over parentSessionId (spawn and branch alike).
  const tainted = new Set(excluded);
  for (const id of excluded) {
    const parent = parentOf.get(id);
    if (parent) tainted.add(parent);
  }
  for (const [child, parent] of parentOf) {
    if (excluded.has(parent)) tainted.add(child);
  }
  // Only a DENIAL excludes for good (F2 amended): the denied ids AND their parents and children.
  // An unevaluable copy (a spawn placeholder) excludes itself and its relatives for this tick only.
  const denyTaint = new Set<string>(denied);
  for (const [child, parent] of parentOf) {
    if (denied.has(child)) denyTaint.add(parent);
    if (denied.has(parent)) denyTaint.add(child);
  }

  const clean = new Map<string, ObservedSession>();
  for (const copy of copies) {
    if (tainted.has(copy.raw.id as string)) continue;
    const s = project(copy.raw, copy.local);
    if (!s) continue;
    const held = clean.get(s.id);
    if (
      !held ||
      STATUS_RANK[s.nodeStatus] < STATUS_RANK[held.nodeStatus] ||
      (STATUS_RANK[s.nodeStatus] === STATUS_RANK[held.nodeStatus] &&
        s.accumulatedMs > held.accumulatedMs)
    ) {
      clean.set(s.id, s);
    }
  }
  return { clean, excluded: tainted, denyTaint, denied, links };
}

// ── agent time (R3) ───────────────────────────────────────────────────────────

/**
 * `serverAccumulatedMs` plus the live thinking segment, which counts only when
 * the session is thinking AND active and its node is local or online, clamped
 * to `[0, LIVE_SEGMENT_CAP_MS]` (the base sum is `deriveSessionInfoRecord`'s in
 * `shared/src/sessionInfoText.ts`; the gate and the cap are the keeper's own).
 */
export function agentMs(s: ObservedSession, now: number): number {
  let total = s.accumulatedMs;
  if (
    s.thinking &&
    s.active &&
    (s.nodeStatus === "local" || s.nodeStatus === "online") &&
    s.thinkingStartedAt !== null
  ) {
    total += Math.min(
      LIVE_SEGMENT_CAP_MS,
      Math.max(0, now - s.thinkingStartedAt)
    );
  }
  return total;
}

// ── step: the title, completion and revival ──────────────────────────────────

export interface StepInput {
  observed: IngestResult;
  /** This tick's allow gate (R2-0): applied first; only listed sessions are candidates or peers. */
  allow: AllowGate;
  denyListHash: string;
  /** Remote node ids whose status is `online` (this node is always reachable). */
  reachableNodeIds: ReadonlySet<string>;
  now: number;
  newPublicId: () => string;
}

function isReachable(
  nodeId: string | null,
  obs: ObservedSession | undefined,
  reachableNodeIds: ReadonlySet<string>
): boolean {
  if (obs) return obs.nodeStatus === "local" || obs.nodeStatus === "online";
  return nodeId === null || reachableNodeIds.has(nodeId);
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].sort();
}

function snapshotOf(
  obs: ObservedSession,
  publicId: string,
  peers: readonly string[],
  now: number
): HolderSnapshot {
  const inactive = isInactive(obs, now);
  return {
    sessionId: obs.id,
    publicId,
    nodeId: obs.nodeId,
    status: "live",
    startedAt: obs.createdAt,
    lastActiveAt: Math.max(obs.activeAt, obs.createdAt),
    completedAt: null,
    agentMs: agentMs(obs, now),
    messages: obs.messages,
    seenPeerIds: [...peers].sort(),
    inactiveTicks: inactive ? 1 : 0,
    lastObservedAt: now,
  };
}

function isInactive(obs: ObservedSession, now: number): boolean {
  return obs.active === false && now - obs.activeAt >= COMPLETE_AFTER_MS;
}

/** Refresh the champion from this tick's observation, then run R5. */
function refresh(
  ch: HolderSnapshot,
  input: StepInput,
  peers: readonly string[]
): HolderSnapshot {
  const obs = input.observed.clean.get(ch.sessionId);
  const next: HolderSnapshot = { ...ch, seenPeerIds: [...ch.seenPeerIds] };
  if (obs) next.nodeId = obs.nodeId;
  const reachable = isReachable(next.nodeId, obs, input.reachableNodeIds);
  if (obs && reachable && next.status === "complete" && obs.active) {
    next.status = "live"; // revival
    next.completedAt = null;
    next.inactiveTicks = 0;
  }
  if (next.status === "live") {
    if (obs) {
      next.agentMs = Math.max(next.agentMs, agentMs(obs, input.now));
      next.messages = Math.max(next.messages, obs.messages);
      next.lastActiveAt = Math.max(next.lastActiveAt, obs.activeAt);
      next.seenPeerIds = union(next.seenPeerIds, peers);
    }
    if (reachable) {
      next.lastObservedAt = input.now;
      if (!obs || isInactive(obs, input.now)) next.inactiveTicks += 1;
      else next.inactiveTicks = 0;
    }
    if (
      next.inactiveTicks >= COMPLETE_TICKS ||
      input.now - next.lastObservedAt >= UNOBSERVED_COMPLETE_MS
    ) {
      next.status = "complete";
      next.completedAt = Math.max(next.lastActiveAt, next.startedAt);
    }
  }
  return next;
}

// ── N11: a check that cannot read a copy (note v3; R-NR NR3) ─────────────────

/** The project a copy shows, from the origin its own CLI stamped, or null. */
function originProject(c: Record<string, unknown>): string | null {
  const meta = c.metadata;
  const repo = isRecord(meta) ? meta.repoIdentity : undefined;
  return isRecord(repo) ? projectFromOriginUrl(repo.url) : null;
}

export interface CopyClasses {
  /** The copies that read; the allow purge and the verdict pass run over these. */
  readLocal: unknown[];
  readRemote: unknown[];
  /** Held session ids in doubt on this check. */
  doubt: Set<string>;
  /** How many copies could not be read. */
  unreadable: number;
}

/**
 * The copies that cannot be read (N11; PM5): (a) the deny rule cannot evaluate it
 * (`denyFieldValues` is null), or (b) it shows no project while another readable copy of the same
 * session shows one. An only copy that shows no project, and a copy that shows another project,
 * read: they are verdicts (54a). A held entry is in doubt when such a copy is its own, or, in case
 * (a), its parent's or child's over `parentSessionId`.
 */
export function classifyCopies(
  local: readonly unknown[],
  remote: readonly unknown[],
  held: ReadonlySet<string>
): CopyClasses {
  const all = [...local, ...remote].filter(
    (c): c is Record<string, unknown> =>
      isRecord(c) && typeof c.id === "string" && c.id !== ""
  );
  const unreadDeny = new Set(all.filter(c => denyFieldValues(c) === null));
  const shows = new Set(
    all
      .filter(c => !unreadDeny.has(c) && originProject(c) !== null)
      .map(c => c.id as string)
  );
  const unread = new Set([
    ...unreadDeny,
    ...all.filter(
      c =>
        !unreadDeny.has(c) &&
        originProject(c) === null &&
        shows.has(c.id as string)
    ),
  ]);
  const unreadDenyIds = new Set([...unreadDeny].map(c => c.id as string));
  const doubt = new Set<string>();
  for (const c of unread)
    if (held.has(c.id as string)) doubt.add(c.id as string);
  for (const c of all) {
    const parent =
      typeof c.parentSessionId === "string" ? c.parentSessionId : null;
    if (!parent) continue;
    if (unreadDenyIds.has(c.id as string) && held.has(parent))
      doubt.add(parent);
    if (unreadDenyIds.has(parent) && held.has(c.id as string)) {
      doubt.add(c.id as string);
    }
  }
  const reads = (xs: readonly unknown[]) =>
    xs.filter(c => !(isRecord(c) && unread.has(c)));
  return {
    readLocal: reads(local),
    readRemote: reads(remote),
    doubt,
    unreadable: unread.size,
  };
}

/** The placeholder the verdict pass crowns with: it never draws a real public id (ruling 3). */
const VERDICT_PASS_ID = "r-0000000000000000";

/**
 * One check with N11 (note v3). `prev` is the state after the allow purge over the copies that
 * read. The verdict pass, today's `step` over the readable copies (`readOnly`), decides which held
 * entries the readable verdicts exclude. If a held entry in doubt survives them, the check HOLDS:
 * nothing held changes except by those verdicts (no crowning, no refresh of figures or status, no
 * peer set lost but a newly tainted one, the stored hashes kept), and the caller publishes nothing
 * and sends the `copy-unreadable` hold. Otherwise the check is today's `step` over every copy
 * (`full`, its allow gate over every copy too), so a candidate that is not held is treated as
 * today: one that cannot be read, and its relatives, are not crowned and not counted (07b).
 */
export function checkedStep(
  prev: KeeperState,
  full: StepInput,
  readOnly: StepInput,
  doubt: ReadonlySet<string>
): { state: KeeperState; hold: boolean } {
  const heldIds = [prev.champion, ...prev.history]
    .filter((h): h is HolderSnapshot => h !== null)
    .map(h => h.sessionId);
  if (!heldIds.some(id => doubt.has(id))) {
    return { state: step(prev, full), hold: false };
  }
  const verdict = step(prev, {
    ...readOnly,
    newPublicId: () => VERDICT_PASS_ID,
  });
  // Judged by the verdicts alone (exclusion, as step purges), never by what crowning or the cap
  // of ten would do on a check that holds.
  const sticky = new Set(verdict.taintedIds);
  const excluded = new Set([...readOnly.observed.excluded, ...sticky]);
  const survive = new Set(heldIds.filter(id => !excluded.has(id)));
  if (![...doubt].some(id => survive.has(id))) {
    return { state: step(prev, full), hold: false };
  }
  const notSticky = (ids: readonly string[]): string[] =>
    ids.filter(id => !sticky.has(id));
  let champion =
    prev.champion && survive.has(prev.champion.sessionId)
      ? prev.champion
      : null;
  const history = prev.history.filter(h => survive.has(h.sessionId));
  if (!champion && history.length > 0) {
    let best = 0;
    history.forEach((h, i) => {
      if (h.agentMs > history[best]!.agentMs) best = i; // the first maximum, as step
    });
    const [promoted] = history.splice(best, 1);
    const { replacedAt: _replacedAt, ...snapshot } = promoted!;
    champion = snapshot;
  }
  const next: KeeperState = {
    ...prev,
    champion: champion && {
      ...champion,
      seenPeerIds: notSticky(champion.seenPeerIds),
    },
    history: history.map(h => ({
      ...h,
      seenPeerIds: notSticky(h.seenPeerIds),
    })),
    candidatePeers: Object.fromEntries(
      Object.entries(prev.candidatePeers)
        .filter(([id]) => !sticky.has(id))
        .map(([id, ids]) => [id, notSticky(ids)])
    ),
    taintedIds: verdict.taintedIds,
    deniedIds: verdict.deniedIds,
    denyListHash: verdict.denyListHash,
  };
  if (next.board && !survive.has(next.board.sessionId)) next.board = null;
  const keep = new Set(referencedIds(next));
  next.projectHashes = Object.fromEntries(
    Object.entries(prev.projectHashes).filter(([id]) => keep.has(id))
  );
  return { state: next, hold: true };
}

/** The next keeper state. Pure: the input state is never mutated. */
export function step(before: KeeperState, raw: StepInput): KeeperState {
  // The allow list first (R2-0): a held entry or a counted peer whose project is not listed goes.
  const prev = applyAllowList(before, raw.allow);
  // Then the deny rules exactly as before. Sticky exclusion (F2 amended): an id ever denied, or a relative of one, stays excluded
  // from everything below. The relatives are found at EVERY tick (#5975 T1): the parent and the
  // children of each id the list has ever denied, over the links visible now, so a relative whose
  // link first appears after the denied session is gone or no longer matches is excluded too.
  // Only a denied id taints: a relative's own relatives (a sibling, a grandchild) stay eligible.
  const deniedIds = new Set([...prev.deniedIds, ...raw.observed.denied]);
  const sticky = new Set([
    ...prev.taintedIds,
    ...raw.observed.denyTaint,
    ...deniedIds,
  ]);
  for (const [child, parent] of raw.observed.links) {
    if (deniedIds.has(parent)) sticky.add(child);
    if (deniedIds.has(child)) sticky.add(parent);
  }
  const input: StepInput = {
    ...raw,
    observed: {
      ...raw.observed,
      // The allow gate on the clean set (R2-0): only a listed session is a candidate or a peer.
      clean: new Map(
        [...raw.observed.clean].filter(
          ([id]) => !sticky.has(id) && raw.allow.listed.has(id)
        )
      ),
      excluded: new Set([...raw.observed.excluded, ...sticky]),
    },
  };
  const { observed, now } = input;
  // A tainted session is never counted as a peer (R2; #5975 P1): every peer list is filtered at
  // every tick, so an id counted while it was clean stops counting once it is tainted.
  const notSticky = (ids: readonly string[]): string[] =>
    ids.filter(id => !sticky.has(id));
  const state: KeeperState = {
    ...prev,
    champion: prev.champion && {
      ...prev.champion,
      seenPeerIds: notSticky(prev.champion.seenPeerIds),
    },
    history: prev.history.map(h => ({
      ...h,
      seenPeerIds: notSticky(h.seenPeerIds),
    })),
    candidatePeers: Object.fromEntries(
      Object.entries(prev.candidatePeers).map(([id, ids]) => [
        id,
        notSticky(ids),
      ])
    ),
    taintedIds: [...sticky].sort(),
    deniedIds: [...deniedIds].sort(),
  };
  // A held entry that is now excluded is purged (R2). A held entry with no visible copy stands
  // through a deny-list edit (Matt's M7, 113-3 a; note v3 N13): it goes only when its stored
  // project leaves the allow map (its project delisted, or a deny pattern names it: N3), which
  // applyAllowList above judges, or through a visible relative the new list denies (sticky).
  const purge = (id: string): boolean => observed.excluded.has(id);
  if (state.champion && purge(state.champion.sessionId)) {
    state.champion = null;
  }
  state.history = state.history.filter(h => !purge(h.sessionId));
  // A board reading goes with its purged holder, champion or history entry (#5975 N3).
  if (state.board && purge(state.board.sessionId)) state.board = null;
  state.denyListHash = input.denyListHash;

  // Peers: clean spawn children seen, monotonic per visible candidate.
  const children = new Map<string, string[]>();
  for (const s of observed.clean.values()) {
    if (
      s.relationship === "spawn" &&
      s.parentId &&
      observed.clean.has(s.parentId)
    ) {
      const list = children.get(s.parentId) ?? [];
      list.push(s.id);
      children.set(s.parentId, list);
    }
  }
  const nextPeers: Record<string, string[]> = {};
  for (const [parent, ids] of children) {
    nextPeers[parent] = union(state.candidatePeers[parent] ?? [], ids);
  }
  for (const [id, ids] of Object.entries(state.candidatePeers)) {
    if (!nextPeers[id] && observed.clean.has(id) && ids.length > 0) {
      nextPeers[id] = ids;
    }
  }
  state.candidatePeers = nextPeers;
  const peersOf = (id: string): string[] => nextPeers[id] ?? [];

  // A purged champion is replaced by the best remaining clean history entry.
  if (!state.champion && state.history.length > 0) {
    let best = 0;
    state.history.forEach((h, i) => {
      if (h.agentMs > state.history[best]!.agentMs) best = i;
    });
    const [promoted] = state.history.splice(best, 1);
    const { replacedAt: _replacedAt, ...snapshot } = promoted!;
    state.champion = snapshot;
  }

  if (state.champion) {
    state.champion = refresh(
      state.champion,
      input,
      peersOf(state.champion.sessionId)
    );
  }

  // The title: a clean session that strictly exceeds the champion's agent time.
  let challenger: ObservedSession | null = null;
  let challengerMs = 0;
  for (const s of observed.clean.values()) {
    if (state.champion && s.id === state.champion.sessionId) continue;
    const ms = agentMs(s, now);
    if (ms > challengerMs) {
      challenger = s;
      challengerMs = ms;
    }
  }
  const championMs = state.champion?.agentMs ?? 0;
  const winner = challenger;
  if (winner && challengerMs > championMs) {
    if (state.champion) {
      state.history.unshift({ ...state.champion, replacedAt: now });
    }
    const former = state.history.findIndex(h => h.sessionId === winner.id);
    let crowned: HolderSnapshot;
    if (former !== -1) {
      // A former holder takes the title back: it leaves history and keeps its id.
      const [entry] = state.history.splice(former, 1);
      const { replacedAt: _replacedAt, ...snapshot } = entry!;
      crowned = refresh(
        {
          ...snapshot,
          status: "live",
          completedAt: null,
          inactiveTicks: 0,
          lastObservedAt: now,
        },
        input,
        peersOf(winner.id)
      );
    } else {
      crowned = snapshotOf(
        winner,
        input.newPublicId(),
        peersOf(winner.id),
        now
      );
    }
    state.champion = crowned;
    state.history = state.history.slice(0, SITE_RECORD_MAX_HISTORY);
  }
  // Every id still held or counted passed both gates; keep exactly their listed projects' hashes.
  state.projectHashes = projectHashesFor(state, raw.allow, prev.projectHashes);
  return state;
}

// ── toDocument: the record.json v1 push document ─────────────────────────────

const floorMinute = (ms: number): number => Math.floor(ms / 60_000) * 60_000;
const iso = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 16)}:00Z`;

interface HolderFields {
  championId: string;
  kind: SiteRecordKind;
  name: string;
  status: "live" | "complete";
  startedAt: string;
  lastActiveAt: string;
  completedAt: string | null;
  stats: {
    agentMs: number;
    elapsedMs: number;
    messages: number;
    peers: number;
    board: { done: number; total: number } | null;
  };
  /**
   * note v3 N1: the fingerprint of the holder's listed project, and its counted peers grouped by
   * theirs. A missing hash gives `""` here or a short count, so the document fails its own schema and
   * the publisher sends nothing (`rejected`): a holder is never pushed without its project.
   */
  project: string;
  peerProjects: { project: string; peers: number }[];
}

/** One holder's published fields, frozen at `endMs` (asOf or replacedAt). */
function holderFields(
  h: HolderSnapshot,
  endMs: number,
  board: { done: number; total: number } | null,
  hashes: Readonly<Record<string, string>>
): HolderFields {
  const startedMs = Math.min(floorMinute(h.startedAt), endMs);
  const completedMs =
    h.status === "complete" && h.completedAt !== null
      ? Math.min(Math.max(floorMinute(h.completedAt), startedMs), endMs)
      : null;
  const lastActiveMs = completedMs ?? endMs;
  const elapsedMs = (completedMs ?? endMs) - startedMs;
  const kind: SiteRecordKind = h.seenPeerIds.length > 0 ? "pm" : "session";
  const byProject = new Map<string, number>();
  for (const peerId of h.seenPeerIds) {
    const hash = hashes[peerId];
    if (hash !== undefined) byProject.set(hash, (byProject.get(hash) ?? 0) + 1);
  }
  return {
    championId: h.publicId,
    kind,
    name: SITE_RECORD_LABELS[kind][h.status],
    status: h.status,
    startedAt: iso(startedMs),
    lastActiveAt: iso(lastActiveMs),
    completedAt: completedMs === null ? null : iso(completedMs),
    stats: {
      agentMs: Math.min(Math.floor(h.agentMs), elapsedMs),
      elapsedMs,
      messages: Math.min(h.messages, SITE_RECORD_MAX_MESSAGES),
      peers: Math.min(h.seenPeerIds.length, SITE_RECORD_MAX_PEERS),
      board: board ? { done: board.done, total: board.total } : null,
    },
    project: hashes[h.sessionId] ?? "",
    peerProjects: [...byProject]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([project, peers]) => ({ project, peers })),
  };
}

/**
 * The push document for `state`, or null with no champion. The publisher sends
 * it only when `SiteRecordPushRequestSchema` (the document with its order) parses
 * it; otherwise nothing is sent (`rejected`). History entries carry no
 * board figures: a board shows only for the current holder's mapped board.
 */
export function toDocument(
  state: KeeperState,
  now: number,
  board: { done: number; total: number } | null
): SiteRecordPush | null {
  if (!state.champion) return null;
  const asOfMs = floorMinute(now);
  const top = holderFields(state.champion, asOfMs, board, state.projectHashes);
  return {
    schema: 1,
    recordMetric: "agentTime",
    asOf: iso(asOfMs),
    championId: top.championId,
    kind: top.kind,
    name: top.name,
    status: top.status,
    startedAt: top.startedAt,
    lastActiveAt: top.lastActiveAt,
    completedAt: top.completedAt,
    stats: top.stats,
    project: top.project,
    peerProjects: top.peerProjects,
    history: state.history.map(h => {
      const replacedMs = Math.min(floorMinute(h.replacedAt), asOfMs);
      const f = holderFields(h, replacedMs, null, state.projectHashes);
      return {
        championId: f.championId,
        kind: f.kind,
        name: f.name,
        status: f.status,
        startedAt: f.startedAt,
        lastActiveAt: f.lastActiveAt,
        completedAt: f.completedAt,
        stats: f.stats,
        project: f.project,
        peerProjects: f.peerProjects,
        replacedAt: iso(replacedMs),
      };
    }),
  };
}
