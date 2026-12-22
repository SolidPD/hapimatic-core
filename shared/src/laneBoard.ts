// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The lane board (issue #7378, PR-1): one row per lane, composed from reads the
 * hub and GitHub already answer. A lane is a session linked to a ticket in the
 * board's repositories.
 *
 * This module is pure: it does no I/O, names no repository, node or account,
 * and reads every input field by name (a whitelist), so nothing the caller does
 * not name can reach the output. The caller (`scripts/lane-board-v1.ts`) makes
 * the reads and passes their results in, each with its own success or fixed
 * failure code, because a read that failed must show as failed and never as a
 * node with no lanes.
 *
 * Page of record: `docs/internal/architecture/lane-board.md`.
 */
import { stageFromLabels, type PinLaneStage } from "./pinDashboard";

/** Same value as `LIVE_SESSION_FRESHNESS_WINDOW_MS` (`sessionSummary.ts`). */
export const LANE_BOARD_STALE_AFTER_MS = 120_000;
/** Ended lanes stay on the board this long (the Lead PM's Q-3: six hours). */
export const LANE_BOARD_ENDED_WITHIN_MS = 6 * 60 * 60 * 1000;
export const LANE_BOARD_REDACTED = "[redacted]";

// ─── Inputs ──────────────────────────────────────────────────

/** One session-list read: `sessions` stays raw JSON until a field is read. */
export type LaneBoardSessionsRead =
  | {
      readonly ok: true;
      readonly sessions: readonly unknown[];
      readonly readAt: number;
    }
  | { readonly ok: false; readonly code: string; readonly readAt: number };

/** One node of `GET /api/federation/nodes`, reduced to the fields the board reads. */
export type LaneBoardNodeInput = {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly lastSuccessfulPoll: number | null;
  readonly consecutiveFailures: number;
};

export type LaneBoardNodesRead =
  | {
      readonly ok: true;
      /** The response's top-level `enabled` (a node config carries none). */
      readonly enabled: boolean;
      readonly role: string;
      readonly localNode: {
        readonly id: string;
        readonly label: string;
      } | null;
      readonly nodes: readonly LaneBoardNodeInput[];
      readonly readAt: number;
    }
  | { readonly ok: false; readonly code: string; readonly readAt: number };

/**
 * The one ticket answer that is not a failed read: GitHub said NOT_FOUND. Every
 * other `ok: false` code, and a ticket with no answer, is a failed read.
 */
export const LANE_BOARD_TICKET_NOT_FOUND = "ticket not found";

export type LaneBoardTicketRead =
  | {
      readonly ok: true;
      readonly state: string;
      readonly title: string;
      readonly labels: readonly string[];
    }
  | { readonly ok: false; readonly code: string };

export type LaneBoardGithubRead = {
  /** Keyed by `laneTicketKey(repo, number)`. */
  readonly tickets: ReadonlyMap<string, LaneBoardTicketRead>;
  /** Keyed by the lowercased repository: a batch of its tickets was not read. */
  readonly repoFailures: ReadonlyMap<string, string>;
  readonly readAt: number;
};

/** The approval-state read for one session: the state only, never the nonce. */
export type LaneBoardApprovalRead =
  | {
      readonly ok: true;
      readonly state: string;
      readonly mintedAt: string | null;
      readonly consumedAt: string | null;
      readonly readAt: number;
    }
  | { readonly ok: false; readonly code: string };

/** The approval-state route's states (`server/src/services/approvalTokens.ts`). */
export const LANE_BOARD_APPROVAL_STATES: readonly string[] = [
  "pending",
  "consumed",
  "used",
  "invalidated",
  "awaiting-overlap-decision",
  "none",
];

export type LaneBoardInputs = {
  readonly localSessions: LaneBoardSessionsRead;
  readonly nodes: LaneBoardNodesRead;
  readonly federationSessions: LaneBoardSessionsRead;
  /** Null when GitHub was not read (`--no-github`). */
  readonly github: LaneBoardGithubRead | null;
  /** Null when no approval was read (`--no-approval`); keyed by session id. */
  readonly approvals: ReadonlyMap<string, LaneBoardApprovalRead> | null;
  readonly now: number;
};

export type LaneBoardOptions = {
  /** The board's repositories, `owner/name`, compared without regard to case. */
  readonly repos: readonly string[];
  /** Node ids that must be present (`--expect-node`). */
  readonly expectNodes?: readonly string[];
  readonly staleAfterMs?: number;
  readonly endedWithinMs?: number;
  /** Strings no field may carry (the session token, the JWT, the hub's host). */
  readonly secrets?: readonly string[];
};

// ─── Output ──────────────────────────────────────────────────

export type LaneBoardState =
  | "running"
  | "waiting"
  | "idle"
  | "ended"
  | "unknown";
export const LANE_BOARD_STATES: readonly LaneBoardState[] = [
  "running",
  "waiting",
  "idle",
  "unknown",
  "ended",
];

export type LaneBoardNodeState =
  | "read"
  | "stale"
  | "not answering"
  | "not read yet"
  | "not known to this hub"
  | "read failed";

export type LaneBoardNodeLine = {
  readonly id: string;
  readonly label: string;
  readonly local: boolean;
  readonly state: LaneBoardNodeState;
  /** The read time (`read`) or the last good read (any other state). */
  readonly at: number | null;
  readonly failures: number | null;
  /** Null when withheld. */
  readonly lanes: number | null;
  /** A fixed failure code, for `read failed`. */
  readonly code: string | null;
};

export type LaneBoardRow = {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly stage: {
    readonly done: PinLaneStage | null;
    readonly active: PinLaneStage | null;
    readonly source: "github" | "badge" | "none";
    /** Why the stage is unknown, or null. */
    readonly note: string | null;
    /** The badge's age, for `source: badge`. */
    readonly ageMs: number | null;
  };
  readonly session: {
    readonly id: string;
    readonly tag: string | null;
    readonly name: string | null;
  };
  readonly node: {
    readonly id: string;
    readonly label: string;
    readonly state: LaneBoardNodeState | "node not known to this hub";
  };
  readonly account: string | null;
  readonly state: LaneBoardState;
  readonly waitsFor: { readonly code: string; readonly detail: string | null };
  readonly since: number | null;
  readonly owner: {
    readonly via: "stamp" | "parent" | "not recorded";
    readonly tag: string | null;
    readonly name: string | null;
    /** False when the owner id is in neither session list. */
    readonly known: boolean;
  };
  readonly approval: string;
  readonly stale: boolean;
  readonly ageMs: number | null;
  readonly redacted: boolean;
  readonly sources: {
    readonly session: { readonly from: string; readonly readAt: number | null };
    readonly github: {
      readonly readAt: number | null;
      readonly status: string;
    };
    readonly approval: {
      readonly readAt: number | null;
      readonly status: string;
    };
  };
};

export type LaneBoardTotals = {
  readonly lanes: number | null;
  readonly byState: Readonly<Record<LaneBoardState, number>> | null;
  /** How far a shown total reaches; null when the total is withheld. */
  readonly qualifier: string | null;
  readonly withheld: readonly string[];
  readonly byStateWithheld: readonly string[];
};

export type LaneBoard = {
  readonly generatedAt: number;
  readonly staleAfterMs: number;
  readonly endedWithinMs: number;
  readonly repos: readonly string[];
  readonly federation: {
    readonly mode: "mesh" | "local-only" | "unknown";
    readonly line: string | null;
  };
  readonly nodes: readonly LaneBoardNodeLine[];
  readonly remoteSessions: string;
  readonly rows: readonly LaneBoardRow[];
  /** Lanes linked outside the repositories; null when withheld (R4). */
  readonly outsideScope: number | null;
  readonly totals: LaneBoardTotals;
  readonly warnings: readonly string[];
  /** Why the board is incomplete; empty when every read succeeded. */
  readonly incomplete: readonly string[];
  readonly complete: boolean;
};

export type LaneBoardReadPlan = {
  readonly tickets: readonly {
    readonly repo: string;
    readonly number: number;
  }[];
  readonly approvals: readonly {
    readonly sessionId: string;
    readonly issue: number;
  }[];
};

// ─── Field readers (the whitelist) ───────────────────────────

type Raw = Readonly<Record<string, unknown>>;

function asRaw(value: unknown): Raw | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Raw)
    : null;
}
function str(o: Raw | null, key: string): string | null {
  const v = o?.[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}
function num(o: Raw | null, key: string): number | null {
  const v = o?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function bool(o: Raw | null, key: string): boolean | null {
  const v = o?.[key];
  return typeof v === "boolean" ? v : null;
}

/** An ISO time, or null for a value `Date` cannot hold (one bad row must not end the run). */
function isoOf(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) {
    return null;
  }
  return new Date(ms).toISOString();
}

/** `owner/name#N`, lowercased repository. */
export function laneTicketKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

type Prepared = {
  id: string;
  tag: string | null;
  name: string | null;
  nodeId: string;
  fromLocal: boolean;
  active: boolean;
  thinking: boolean;
  thinkingStartedAt: number | null;
  activeAt: number | null;
  updatedAt: number | null;
  rateLimited: { since: number | null; resetAt: number | null } | null;
  tuiPrompt: { since: number | null } | null;
  question: boolean | null;
  pendingRequests: number | null;
  folderMissing: { since: number | null } | null;
  openPinCount: number | null;
  linkRepo: string | null;
  linkNumber: number | null;
  linkTitle: string | null;
  linkState: string | null;
  repoIdentity: string | null;
  account: string | null;
  managerSessionId: string | null;
  parentSessionId: string | null;
  parentRelationship: string | null;
  badge: {
    issueNumber: number;
    activeLabels: string[];
    lastEventTsMs: number | null;
  } | null;
};

/** Read one session row field by field; never spread it. */
function prepareSession(
  value: unknown,
  nodeId: string,
  fromLocal: boolean
): Prepared | null {
  const s = asRaw(value);
  const id = str(s, "id");
  if (!s || !id) return null;
  const lifecycle = str(s, "lifecycleState");
  // Spawn placeholders (local ones carry no spawnCorrelationId).
  if (lifecycle === "spawning" || lifecycle === "failed") return null;
  const meta = asRaw(s.metadata);
  const link = asRaw(s.linkedIssue);
  const rate = asRaw(s.rateLimited);
  const tui = asRaw(s.blockedOnTuiPrompt);
  const folder = asRaw(s.workingFolderMissing);
  const badgeRaw = asRaw(s.workflowBadge);
  const badgeLabels = badgeRaw?.activeLabels;
  const badgeIssue = num(badgeRaw, "issueNumber");
  const pins = s.openPinCount;
  return {
    id,
    tag: str(s, "tag"),
    name: str(meta, "name"),
    nodeId: fromLocal ? nodeId : (str(s, "nodeId") ?? nodeId),
    fromLocal,
    active: bool(s, "active") === true,
    thinking: bool(s, "thinking") === true,
    thinkingStartedAt: num(s, "thinkingStartedAt"),
    activeAt: num(s, "activeAt"),
    updatedAt: num(s, "updatedAt"),
    rateLimited: rate
      ? { since: num(rate, "since"), resetAt: num(rate, "resetAt") }
      : null,
    tuiPrompt: tui ? { since: num(tui, "since") } : null,
    question: bool(s, "isWaitingForUserQuestion"),
    pendingRequests: num(s, "pendingRequestsCount"),
    folderMissing: folder ? { since: num(folder, "since") } : null,
    openPinCount:
      typeof pins === "number" && Number.isFinite(pins) ? pins : null,
    linkRepo: str(link, "repo"),
    linkNumber: num(link, "number"),
    linkTitle: str(link, "title"),
    linkState: str(link, "state"),
    // Compared with the linked repository, never printed.
    repoIdentity: str(asRaw(meta?.repoIdentity), "name"),
    account: str(asRaw(meta?.claudeAccount), "email"),
    managerSessionId: str(s, "managerSessionId"),
    parentSessionId: str(s, "parentSessionId"),
    parentRelationship: str(s, "parentRelationship"),
    badge:
      badgeRaw && badgeIssue !== null && Array.isArray(badgeLabels)
        ? {
            issueNumber: badgeIssue,
            activeLabels: badgeLabels.filter(
              (l): l is string => typeof l === "string"
            ),
            lastEventTsMs: num(badgeRaw, "lastEventTsMs"),
          }
        : null,
  };
}

// ─── Redaction and the whole-output check ────────────────────

const JWT_SHAPE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const APPROVAL_CODE_SHAPE = /USER-APPROVAL-[A-Z2-9]{4}-[A-Z2-9]{4}/g;
const KEY_PREFIX_SHAPE =
  /\b(?:ghp_|gho_|github_pat_|sk-ant-|sk-or-|sk-proj-|xox[abprs]-)[A-Za-z0-9_-]*/g;
const PATH_SHAPE =
  /(^|[\s("'`=,;:[{<])(~?\/[^\s/"'`)\]},;>]+(?:\/[^\s/"'`)\]},;>]*)*)/g;
// Control characters (a newline in a name could forge a table line).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Any whitespace-separated token holding `://` (linear: no regex scan). */
function redactUrls(text: string): string {
  return text
    .split(/(\s+)/)
    .map(token => (token.includes("://") ? LANE_BOARD_REDACTED : token))
    .join("");
}
// Not preceded by a digit or dot, so `v192.0.2.10` is caught as well.
const IPV4_SHAPE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?!\d)/g;

/** Strings worth checking: a short one would match ordinary text. */
function usableSecrets(secrets: readonly string[] | undefined): string[] {
  return (secrets ?? []).filter(s => typeof s === "string" && s.length >= 6);
}

/**
 * Replace URL, absolute-path, IPv4[:port] and token shapes (and any passed-in
 * secret) in one free-text field with `[redacted]` (ruling D2). Control
 * characters become one space.
 */
export function redactFreeText(
  text: string,
  secrets?: readonly string[]
): { text: string; redacted: boolean } {
  let out = text.replace(CONTROL_CHARS, " ");
  for (const secret of usableSecrets(secrets)) {
    out = out.split(secret).join(LANE_BOARD_REDACTED);
  }
  out = redactUrls(
    out
      .replace(JWT_SHAPE, LANE_BOARD_REDACTED)
      .replace(APPROVAL_CODE_SHAPE, LANE_BOARD_REDACTED)
      .replace(KEY_PREFIX_SHAPE, LANE_BOARD_REDACTED)
  )
    .replace(PATH_SHAPE, (_m, lead: string) => `${lead}${LANE_BOARD_REDACTED}`)
    .replace(IPV4_SHAPE, LANE_BOARD_REDACTED);
  return { text: out, redacted: out !== text };
}

export type SecretShapeCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly shape: "jwt" | "approval-code" | "passed-in" | "key-prefix";
    };

/**
 * The whole-output check (ruling D2): only high-confidence shapes. On a hit it
 * names the shape and never the text; the caller then prints nothing.
 */
export function assertNoSecretShapes(
  output: string,
  secrets?: readonly string[]
): SecretShapeCheck {
  if (/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(output)) {
    return { ok: false, shape: "jwt" };
  }
  if (/USER-APPROVAL-[A-Z2-9]{4}-[A-Z2-9]{4}/.test(output)) {
    return { ok: false, shape: "approval-code" };
  }
  for (const secret of usableSecrets(secrets)) {
    if (output.includes(secret)) return { ok: false, shape: "passed-in" };
  }
  if (
    /\b(?:ghp_|gho_|github_pat_|sk-ant-|sk-or-|sk-proj-|xox[abprs]-)/.test(
      output
    )
  ) {
    return { ok: false, shape: "key-prefix" };
  }
  return { ok: true };
}

// ─── Building the board ──────────────────────────────────────

type Collected = {
  mode: "mesh" | "local-only" | "unknown";
  modeLine: string | null;
  localId: string;
  localLabel: string;
  nodeLines: LaneBoardNodeLine[];
  nodeById: Map<string, LaneBoardNodeLine>;
  remoteRead: boolean;
  remoteLine: string;
  sessions: Prepared[];
  inScope: (Prepared & { repo: string; number: number })[];
  /** Null when a node or session read behind the count is missing (R4). */
  outsideScope: number | null;
  incomplete: string[];
  withheld: string[];
};

/** A node label, redacted once here so every later line uses the clean one. */
function cleanLabel(label: string, secrets?: readonly string[]): string {
  return redactFreeText(label, secrets).text;
}

function nodeLineOf(
  node: LaneBoardNodeInput,
  now: number,
  staleAfterMs: number,
  secrets?: readonly string[]
): LaneBoardNodeLine {
  const base = {
    id: node.id,
    label: cleanLabel(node.label, secrets),
    local: false,
    at: node.lastSuccessfulPoll,
    failures: node.consecutiveFailures,
    lanes: null,
    code: null,
  };
  // Every static peer starts offline and never read, so this check comes first.
  if (node.lastSuccessfulPoll === null)
    return { ...base, state: "not read yet" };
  if (node.status === "offline") return { ...base, state: "not answering" };
  // A poll time further ahead of the clock than the limit gives no age at all.
  const age = Math.abs(now - node.lastSuccessfulPoll);
  if (node.status === "online" && age <= staleAfterMs) {
    return { ...base, state: "read" };
  }
  return { ...base, state: "stale" };
}

/** A node line's reason, worded for the withheld and incomplete lists. */
export function describeNodeLine(line: LaneBoardNodeLine, now: number): string {
  switch (line.state) {
    case "read":
      return `${line.label}: read at ${formatLaneTime(line.at, now)}`;
    case "stale":
      return `${line.label}: stale, last good read ${formatLaneTime(line.at, now)}, ${line.failures ?? 0} failures`;
    case "not answering":
      return `${line.label}: not answering since ${formatLaneTime(line.at, now)}`;
    case "not read yet":
      return `${line.label}: not read yet, ${line.failures ?? 0} failures`;
    case "not known to this hub":
      return `${line.label}: not known to this hub`;
    case "read failed":
      return `${line.label}: read failed (${line.code ?? "unknown"})`;
  }
}

function collect(
  inputs: Omit<LaneBoardInputs, "github" | "approvals">,
  opts: LaneBoardOptions
): Collected {
  const now = inputs.now;
  const staleAfterMs = opts.staleAfterMs ?? LANE_BOARD_STALE_AFTER_MS;
  const incomplete: string[] = [];
  const withheld: string[] = [];
  const nodesRead = inputs.nodes;

  let mode: Collected["mode"] = "unknown";
  let modeLine: string | null = null;
  let localId = "local";
  let localLabel = "this node";
  const remoteLines: LaneBoardNodeLine[] = [];
  if (nodesRead.ok) {
    localId = nodesRead.localNode?.id ?? localId;
    localLabel = cleanLabel(
      nodesRead.localNode?.label ?? localLabel,
      opts.secrets
    );
    if (!nodesRead.enabled) {
      mode = "local-only";
      modeLine = "this node only: federation is off";
    } else if (nodesRead.role === "node") {
      mode = "local-only";
      modeLine = "this node only: no mesh registry on this node";
    } else {
      mode = "mesh";
      if (nodesRead.nodes.length === 0) {
        modeLine = "no peers known to this hub";
        withheld.push("no peers known to this hub");
        incomplete.push("no peers known to this hub");
      }
      for (const node of nodesRead.nodes) {
        if (node.id === localId) continue;
        remoteLines.push(nodeLineOf(node, now, staleAfterMs, opts.secrets));
      }
    }
  } else {
    modeLine = `federation nodes read failed (${nodesRead.code})`;
    withheld.push(`federation nodes: read failed (${nodesRead.code})`);
    incomplete.push(`federation nodes: read failed (${nodesRead.code})`);
  }

  const local = inputs.localSessions;
  const localLine: LaneBoardNodeLine = local.ok
    ? {
        id: localId,
        label: localLabel,
        local: true,
        state: "read",
        at: local.readAt,
        failures: null,
        lanes: null,
        code: null,
      }
    : {
        id: localId,
        label: localLabel,
        local: true,
        state: "read failed",
        at: null,
        failures: null,
        lanes: null,
        code: local.code,
      };
  if (!local.ok) {
    withheld.push(`${localLabel}: local sessions read failed (${local.code})`);
    incomplete.push(
      `${localLabel}: local sessions read failed (${local.code})`
    );
  }

  for (const line of remoteLines) {
    if (line.state !== "read") {
      withheld.push(describeNodeLine(line, now));
      incomplete.push(describeNodeLine(line, now));
    }
  }
  const known = new Set([localId, ...remoteLines.map(l => l.id)]);
  for (const id of opts.expectNodes ?? []) {
    if (known.has(id)) continue;
    const line: LaneBoardNodeLine = {
      id,
      label: cleanLabel(id, opts.secrets),
      local: false,
      state: "not known to this hub",
      at: null,
      failures: null,
      lanes: null,
      code: null,
    };
    remoteLines.push(line);
    known.add(id);
    withheld.push(describeNodeLine(line, now));
    incomplete.push(describeNodeLine(line, now));
  }
  const nodeLines = [localLine, ...remoteLines];
  const nodeById = new Map(nodeLines.map(l => [l.id, l]));

  // The remote half: read in mesh mode (and when the mode is unknown).
  const fed = inputs.federationSessions;
  const wantRemote = mode !== "local-only";
  const remoteRead = wantRemote && fed.ok;
  let remoteLine = "not applicable";
  if (wantRemote) {
    remoteLine = fed.ok ? "read" : `read failed (${fed.code})`;
    if (!fed.ok) {
      withheld.push(`remote sessions: read failed (${fed.code})`);
      incomplete.push(`remote sessions: read failed (${fed.code})`);
    }
  }

  const sessions: Prepared[] = [];
  const seen = new Set<string>();
  if (local.ok) {
    for (const raw of local.sessions) {
      const p = prepareSession(raw, localId, true);
      if (p && !seen.has(p.id)) {
        seen.add(p.id);
        sessions.push(p);
      }
    }
  }
  if (remoteRead && fed.ok) {
    for (const raw of fed.sessions) {
      const p = prepareSession(raw, "", false);
      if (p && !seen.has(p.id)) {
        seen.add(p.id);
        sessions.push(p);
      }
    }
  }

  const repoByLower = new Map(opts.repos.map(r => [r.toLowerCase(), r]));
  const inScope: Collected["inScope"] = [];
  // R4: this count sums the active lanes of every node, so it needs every
  // session and node read the lane total needs (GitHub is not needed), and every
  // listed session's node read: on a node that was not read, active:false does
  // not mean the lane ended.
  let outsideScope: number | null = withheld.length === 0 ? 0 : null;
  for (const p of sessions) {
    if (!activeFlagTrusted({ nodeById }, p)) outsideScope = null;
    // A ticket number is a positive integer; anything else is no link.
    if (
      !p.linkRepo ||
      p.linkNumber === null ||
      !Number.isInteger(p.linkNumber) ||
      p.linkNumber <= 0
    ) {
      continue;
    }
    const repo = repoByLower.get(p.linkRepo.toLowerCase());
    if (!repo) {
      if (p.active && outsideScope !== null) outsideScope += 1;
      continue;
    }
    inScope.push({ ...p, repo, number: p.linkNumber });
  }
  // R4: a session on a node with no line withholds the count above, so it names
  // the missing read too. buildLaneBoard names the board's own lanes on such a
  // node, and a node that has a line but was not read is named by that line.
  const noLine = (p: Prepared): boolean => !nodeStateOf({ nodeById }, p);
  const unnamed =
    sessions.filter(noLine).length - inScope.filter(noLine).length;
  if (unnamed > 0) {
    const reason = `${unnamed} sessions on a node not known to this hub`;
    withheld.push(reason);
    incomplete.push(reason);
  }

  return {
    mode,
    modeLine,
    localId,
    localLabel,
    nodeLines,
    nodeById,
    remoteRead,
    remoteLine,
    sessions,
    inScope,
    outsideScope,
    incomplete,
    withheld,
  };
}

function isOpen(state: string | null | undefined): boolean | null {
  if (!state) return null;
  return state.toLowerCase() === "open";
}

function nodeStateOf(
  c: Pick<Collected, "nodeById">,
  p: Prepared
): LaneBoardNodeLine | null {
  return c.nodeById.get(p.nodeId) ?? null;
}

/**
 * True when this session's `active` flag can be trusted: its node was read.
 * The hub turns every session of an offline peer to active:false once its
 * activeAt is older than the live window (getAllRemoteSessions in
 * server/src/federation/nodeRegistry.ts), so on a node that was not read,
 * active:false does not mean the lane ended (R3, E3c).
 */
function activeFlagTrusted(
  c: Pick<Collected, "nodeById">,
  p: Prepared
): boolean {
  return nodeStateOf(c, p)?.state === "read";
}

/** True when this session's rows should get an approval read. */
/** A session id that is safe as one path segment (no `.` or `..`). */
export const LANE_BOARD_READABLE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function approvalReadable(
  c: Collected,
  p: Prepared & { repo: string }
): boolean {
  const line = nodeStateOf(c, p);
  return (
    p.active &&
    LANE_BOARD_READABLE_SESSION_ID.test(p.id) &&
    line !== null &&
    line.state === "read" &&
    (p.fromLocal || c.remoteRead) &&
    p.repoIdentity !== null &&
    p.repoIdentity.toLowerCase() === p.repo.toLowerCase()
  );
}

/**
 * Which tickets to read from GitHub and which sessions' approval state to read,
 * from the session and node reads alone.
 */
export function planLaneBoardReads(
  inputs: Omit<LaneBoardInputs, "github" | "approvals">,
  opts: LaneBoardOptions
): LaneBoardReadPlan {
  const c = collect(inputs, opts);
  const endedWithinMs = opts.endedWithinMs ?? LANE_BOARD_ENDED_WITHIN_MS;
  const tickets = new Map<string, { repo: string; number: number }>();
  const approvals: { sessionId: string; issue: number }[] = [];
  for (const p of c.inScope) {
    const recent =
      p.updatedAt !== null && inputs.now - p.updatedAt <= endedWithinMs;
    if (!p.active && activeFlagTrusted(c, p) && !recent) continue;
    tickets.set(laneTicketKey(p.repo, p.number), {
      repo: p.repo,
      number: p.number,
    });
    if (approvalReadable(c, p)) {
      approvals.push({ sessionId: p.id, issue: p.number });
    }
  }
  return { tickets: [...tickets.values()], approvals };
}

const WAITING_APPROVAL = new Set([
  "pending",
  "awaiting-overlap-decision",
  "invalidated",
]);

type Wait = {
  state: LaneBoardState;
  code: string;
  detail: string | null;
  since: number | null;
  unknownInputs: string[];
  /** The unread inputs that come from the session row itself, each named. */
  unreadFields: string[];
};

function deriveWait(
  p: Prepared,
  approval: string,
  approvalKnown: boolean,
  activeTrusted: boolean
): Wait {
  const unreadFields: string[] = [];
  if (p.openPinCount === null) unreadFields.push("pin count not read");
  if (p.question === null) unreadFields.push("question state not read");
  if (p.pendingRequests === null) {
    unreadFields.push("permission requests not read");
  }
  const unknownInputs = [...unreadFields];
  if (!approvalKnown) unknownInputs.push(`approval ${approval}`);
  const w = (
    state: LaneBoardState,
    code: string,
    detail: string | null,
    since: number | null
  ): Wait => ({ state, code, detail, since, unknownInputs, unreadFields });

  if (!p.active) {
    // An inactive session on a node that was not read may be a live lane the
    // hub marked inactive while its node was offline: never read it as ended.
    return activeTrusted
      ? w("ended", "ended", null, p.activeAt)
      : w("unknown", "node not read", null, null);
  }
  if (p.rateLimited) {
    const resetIso = isoOf(p.rateLimited.resetAt);
    const reset = resetIso ? `resets ${resetIso.slice(0, 16)}Z` : null;
    return w("waiting", "usage limit", reset, p.rateLimited.since);
  }
  if (p.tuiPrompt) {
    return w("waiting", "terminal prompt", null, p.tuiPrompt.since);
  }
  if (p.question === true) {
    return w("waiting", "question to the user", null, null);
  }
  if (p.pendingRequests !== null && p.pendingRequests > 0) {
    return w(
      "waiting",
      "permission request",
      `${p.pendingRequests} pending`,
      null
    );
  }
  if (p.folderMissing) {
    return w("waiting", "working folder missing", null, p.folderMissing.since);
  }
  if (p.openPinCount !== null && p.openPinCount > 0) {
    return w("waiting", "open pins", `${p.openPinCount} open`, null);
  }
  if (approvalKnown && WAITING_APPROVAL.has(approval)) {
    // A pending challenge carries no time.
    return w("waiting", "approval token", approval, null);
  }
  if (p.thinking) return w("running", "running", null, p.thinkingStartedAt);
  if (unknownInputs.length > 0) {
    return w("unknown", "unknown", unknownInputs.join("; "), null);
  }
  return w("idle", "no wait recorded", null, null);
}

function approvalFor(
  c: Collected,
  p: Prepared & { repo: string },
  approvals: LaneBoardInputs["approvals"]
): { text: string; known: boolean; readAt: number | null; failed: boolean } {
  if (!p.active && activeFlagTrusted(c, p))
    return {
      text: "not read (ended)",
      known: true,
      readAt: null,
      failed: false,
    };
  if (approvals === null) {
    return {
      text: "not read (--no-approval)",
      known: false,
      readAt: null,
      failed: false,
    };
  }
  const read = approvals.get(p.id);
  if (read?.ok && !LANE_BOARD_APPROVAL_STATES.includes(read.state)) {
    return {
      text: "unknown (malformed answer)",
      known: false,
      readAt: null,
      failed: true,
    };
  }
  if (read) {
    return read.ok
      ? { text: read.state, known: true, readAt: read.readAt, failed: false }
      : { text: read.code, known: false, readAt: null, failed: true };
  }
  if (!LANE_BOARD_READABLE_SESSION_ID.test(p.id)) {
    return {
      text: "unknown (session id not readable)",
      known: false,
      readAt: null,
      failed: false,
    };
  }
  if (
    p.repoIdentity === null ||
    p.repoIdentity.toLowerCase() !== p.repo.toLowerCase()
  ) {
    return {
      text: "unknown (repo not matched)",
      known: false,
      readAt: null,
      failed: false,
    };
  }
  const line = nodeStateOf(c, p);
  if (!line || line.state !== "read" || (!p.fromLocal && !c.remoteRead)) {
    return {
      text: "unknown (node not read)",
      known: false,
      readAt: null,
      failed: false,
    };
  }
  return {
    text: "unknown (not read)",
    known: false,
    readAt: null,
    failed: true,
  };
}

function stageFor(
  p: Prepared & { repo: string; number: number },
  github: LaneBoardInputs["github"],
  now: number
): {
  stage: LaneBoardRow["stage"];
  ticket: LaneBoardTicketRead | null;
  status: string;
  readAt: number | null;
} {
  let ticket: LaneBoardTicketRead | null = null;
  let note: string;
  if (github === null) {
    note = "unknown (GitHub not read)";
  } else {
    const repoFailure = github.repoFailures.get(p.repo.toLowerCase());
    ticket = github.tickets.get(laneTicketKey(p.repo, p.number)) ?? null;
    if (ticket?.ok) {
      const s = stageFromLabels(ticket.labels);
      return {
        stage: {
          done: s.done,
          active: s.active,
          source: "github",
          note: s.done || s.active ? null : "unknown (no checkpoint label)",
          ageMs: null,
        },
        ticket,
        status: "read",
        readAt: github.readAt,
      };
    }
    note = ticket
      ? `unknown (${ticket.code})`
      : repoFailure
        ? `unknown (${repoFailure})`
        : "unknown (GitHub not read)";
  }
  const status = note.replace(/^unknown \((.*)\)$/, "$1");
  if (p.badge && p.badge.issueNumber === p.number) {
    const s = stageFromLabels(p.badge.activeLabels);
    return {
      stage: {
        done: s.done,
        active: s.active,
        source: "badge",
        note,
        ageMs:
          p.badge.lastEventTsMs !== null
            ? Math.max(0, now - p.badge.lastEventTsMs)
            : null,
      },
      ticket,
      status,
      readAt: github?.readAt ?? null,
    };
  }
  return {
    stage: { done: null, active: null, source: "none", note, ageMs: null },
    ticket,
    status,
    readAt: github?.readAt ?? null,
  };
}

/** Build the board from the reads. Pure: the same inputs give the same board. */
export function buildLaneBoard(
  inputs: LaneBoardInputs,
  opts: LaneBoardOptions
): LaneBoard {
  const now = inputs.now;
  const staleAfterMs = opts.staleAfterMs ?? LANE_BOARD_STALE_AFTER_MS;
  const endedWithinMs = opts.endedWithinMs ?? LANE_BOARD_ENDED_WITHIN_MS;
  const secrets = opts.secrets;
  const c = collect(inputs, opts);
  const incomplete = [...c.incomplete];
  const withheld = [...c.withheld];
  const warnings: string[] = [];
  const byId = new Map(c.sessions.map(p => [p.id, p]));

  const rows: LaneBoardRow[] = [];
  let approvalFailures = 0;
  let approvalsNotMade = 0;
  let unknownRows = 0;
  const unreadFields = new Map<string, number>();
  const unreadTickets = new Map<string, Set<number>>();
  let unreadEnded = 0;
  const unreadEndedNodes = new Set<string>();
  let noNodeLine = 0;
  const githubFailures = new Set<string>();
  if (inputs.github) {
    for (const [repo, code] of inputs.github.repoFailures) {
      githubFailures.add(`GitHub read failed for ${repo} (${code})`);
    }
  }

  for (const p of c.inScope) {
    const st = stageFor(p, inputs.github, now);
    const ticketState = st.ticket?.ok ? st.ticket.state : p.linkState;
    const line = nodeStateOf(c, p);
    // The ended-row filter runs only where active:false can be trusted; a row
    // on a node that was not read stays, marked stale (R3, E3c).
    const activeTrusted = activeFlagTrusted(c, p);
    const ended = !p.active && activeTrusted;
    if (ended && (p.updatedAt === null || now - p.updatedAt > endedWithinMs)) {
      continue;
    }
    // GitHub was asked and gave no answer for this ticket: a failed read.
    if (
      inputs.github &&
      !st.ticket?.ok &&
      st.ticket?.code !== LANE_BOARD_TICKET_NOT_FOUND
    ) {
      if (!inputs.github.repoFailures.has(p.repo.toLowerCase())) {
        const numbers = unreadTickets.get(p.repo) ?? new Set<number>();
        unreadTickets.set(p.repo, numbers.add(p.number));
      }
      // Whether an ended lane counts is GitHub's word on its ticket (R4).
      if (ended) {
        unreadEnded += 1;
        unreadEndedNodes.add(p.nodeId);
      }
    }
    // Left out only when a known state says closed: GitHub's, else the one
    // stored with the link. With neither, nothing says so and the lane is shown.
    if (ended && isOpen(ticketState) === false) continue;
    if (!line) noNodeLine += 1;
    const stale = !line || line.state !== "read";
    const ageMs =
      line?.at !== null && line?.at !== undefined
        ? Math.max(0, now - line.at)
        : null;

    const appr = approvalFor(c, p, inputs.approvals);
    if (appr.failed) approvalFailures += 1;
    else if (!appr.known && inputs.approvals !== null && activeTrusted) {
      // Its node was read, so the board itself could not ask for this one.
      approvalsNotMade += 1;
    }
    const wait = deriveWait(p, appr.text, appr.known, activeTrusted);
    // R4: a running or waiting lane with an unread input could belong to an
    // earlier wait, so any active lane with one withholds the per-state counts.
    // A lane whose active flag cannot be trusted counts as possibly active.
    if ((p.active || !activeTrusted) && wait.unknownInputs.length > 0) {
      unknownRows += 1;
      for (const field of wait.unreadFields) {
        unreadFields.set(field, (unreadFields.get(field) ?? 0) + 1);
      }
    }

    // A node label is redacted once, on its node line, so cleaning it again here
    // changes nothing: carry the line's own redaction into the row's mark.
    let redacted = line?.label.includes(LANE_BOARD_REDACTED) ?? false;
    const clean = (text: string | null): string | null => {
      if (text === null) return null;
      const r = redactFreeText(text, secrets);
      if (r.redacted) redacted = true;
      return r.text;
    };

    let ownerVia: LaneBoardRow["owner"]["via"] = "not recorded";
    let ownerId: string | null = null;
    if (p.managerSessionId) {
      ownerVia = "stamp";
      ownerId = p.managerSessionId;
    } else if (p.parentSessionId && p.parentRelationship === "spawn") {
      ownerVia = "parent";
      ownerId = p.parentSessionId;
    }
    const owner = ownerId ? (byId.get(ownerId) ?? null) : null;

    const titleSource =
      (st.ticket?.ok ? st.ticket.title : null) ?? p.linkTitle ?? "";
    rows.push({
      repo: p.repo,
      number: p.number,
      title: clean(titleSource) ?? "",
      stage: st.stage,
      session: { id: p.id, tag: p.tag, name: clean(p.name) },
      node: {
        id: p.nodeId,
        label: clean(line?.label ?? p.nodeId) ?? "",
        state: line ? line.state : "node not known to this hub",
      },
      account: p.account,
      state: wait.state,
      waitsFor: { code: wait.code, detail: clean(wait.detail) },
      since: wait.since,
      owner: {
        via: ownerVia,
        tag: owner?.tag ?? null,
        name: clean(owner?.name ?? null),
        known: ownerId === null || owner !== null,
      },
      approval: appr.text,
      stale,
      ageMs,
      redacted,
      sources: {
        session: {
          from: p.fromLocal ? "local" : `remote:${p.nodeId}`,
          readAt: line?.at ?? null,
        },
        github: { readAt: st.readAt, status: st.status },
        approval: { readAt: appr.readAt, status: appr.text },
      },
    });
  }

  // Node lines: lane counts only for nodes that were read.
  const laneCounts = new Map<string, number>();
  for (const row of rows) {
    laneCounts.set(row.node.id, (laneCounts.get(row.node.id) ?? 0) + 1);
  }
  const nodes = c.nodeLines.map(line => {
    const sessionsRead = line.local ? inputs.localSessions.ok : c.remoteRead;
    return {
      ...line,
      label: redactFreeText(line.label, secrets).text,
      lanes:
        line.state === "read" && sessionsRead && !unreadEndedNodes.has(line.id)
          ? (laneCounts.get(line.id) ?? 0)
          : null,
    };
  });

  if (noNodeLine > 0) {
    const reason = `${noNodeLine} lanes on a node not known to this hub`;
    withheld.push(reason);
    incomplete.push(reason);
  }
  for (const failure of githubFailures) incomplete.push(failure);
  for (const [repo, numbers] of unreadTickets) {
    const list = [...numbers].sort((a, b) => a - b).map(n => `#${n}`);
    incomplete.push(`GitHub read failed for ${repo} ${list.join(", ")}`);
  }
  // Named above as the failed read it is; here it is why the counts are withheld.
  if (unreadEnded > 0) {
    withheld.push(
      `GitHub read failed for the tickets of ${unreadEnded} ended lanes`
    );
  }
  const byStateWithheld: string[] = [];
  if (approvalFailures > 0) {
    const reason = `${approvalFailures} approval reads failed`;
    incomplete.push(reason);
    byStateWithheld.push(reason);
  }
  if (approvalsNotMade > 0) {
    incomplete.push(
      `${approvalsNotMade} approval reads not made (repo not matched, or session id not readable)`
    );
  }
  for (const [field, lanes] of unreadFields) {
    incomplete.push(`${field} for ${lanes} lanes`);
  }
  if (unknownRows > 0) {
    byStateWithheld.push(`${unknownRows} lanes with a wait input not read`);
  }

  let qualifier: string | null = null;
  if (withheld.length === 0) {
    if (c.mode === "local-only") {
      qualifier = "this node only";
    } else if ((opts.expectNodes ?? []).length > 0) {
      qualifier = "complete for the expected nodes";
    } else {
      qualifier = `complete for the ${c.nodeLines.length} nodes this hub knows`;
      warnings.push(
        "no --expect-node given: a node this hub has forgotten is not counted"
      );
    }
  }
  const lanes = withheld.length === 0 ? rows.length : null;
  let byState: Record<LaneBoardState, number> | null = null;
  if (lanes === null) {
    byStateWithheld.unshift("the lane total is withheld");
  } else if (byStateWithheld.length === 0) {
    const counts: Record<LaneBoardState, number> = {
      running: 0,
      waiting: 0,
      idle: 0,
      unknown: 0,
      ended: 0,
    };
    for (const row of rows) counts[row.state] += 1;
    byState = counts;
  }

  return {
    generatedAt: now,
    staleAfterMs,
    endedWithinMs,
    repos: [...opts.repos],
    federation: { mode: c.mode, line: c.modeLine },
    nodes,
    remoteSessions: c.remoteLine,
    rows,
    outsideScope: c.outsideScope,
    totals: { lanes, byState, qualifier, withheld, byStateWithheld },
    warnings,
    incomplete,
    complete: incomplete.length === 0,
  };
}

// ─── Rendering ───────────────────────────────────────────────

/** `HH:MM:SSZ` on the same UTC day as `now`, else `YYYY-MM-DD HH:MMZ`. */
export function formatLaneTime(ms: number | null, now: number): string {
  const iso = isoOf(ms);
  if (iso === null) return "unknown";
  const today = isoOf(now)?.slice(0, 10);
  return iso.slice(0, 10) === today
    ? `${iso.slice(11, 19)}Z`
    : `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

export function formatLaneAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  if (s < 172_800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

function stageText(stage: LaneBoardRow["stage"]): string {
  if (stage.source === "none") return stage.note ?? "unknown";
  const done = stage.done ?? "unknown";
  const text = stage.active ? `${done}, ${stage.active} running` : done;
  if (stage.source === "badge") {
    const age =
      stage.ageMs !== null ? formatLaneAge(stage.ageMs) : "age unknown";
    // The badge stands in for a ticket that gave no stage: say why.
    const why = stage.note?.replace(/^unknown \((.*)\)$/, "$1");
    return `${text} (source: badge, ${age} old${why ? `; ${why}` : ""})`;
  }
  return stage.note ?? text;
}

function shortRepo(repo: string): string {
  return repo.slice(repo.indexOf("/") + 1);
}

/** The board as text for a seat. Reads only the board's own fields. */
export function renderLaneBoardTable(board: LaneBoard): string {
  const now = board.generatedAt;
  const out: string[] = [];
  out.push(
    `Lane board, ${(isoOf(now) ?? "unknown").slice(0, 19)}Z (stale after ${Math.round(board.staleAfterMs / 1000)} s; ended lanes kept ${Math.round(board.endedWithinMs / 3_600_000)} h)`
  );
  out.push(`Repositories: ${board.repos.join(", ")}`);
  out.push(
    `Federation: ${board.federation.mode}${board.federation.line ? `, ${board.federation.line}` : ""}`
  );
  out.push("Nodes:");
  for (const n of board.nodes) {
    const lanes = n.lanes === null ? "lanes withheld" : `${n.lanes} lanes`;
    const tag = n.local ? `${n.id}, this hub` : n.id;
    out.push(`  ${describeNodeLine(n, now)} [${tag}]; ${lanes}`);
  }
  out.push(`Remote sessions: ${board.remoteSessions}`);
  out.push(`Lanes (${board.rows.length} shown):`);
  for (const r of board.rows) {
    const since = r.since !== null ? formatLaneTime(r.since, now) : "none";
    const wait = r.waitsFor.detail
      ? `${r.waitsFor.code} (${r.waitsFor.detail})`
      : r.waitsFor.code;
    out.push(
      `  ${shortRepo(r.repo)}#${r.number} | ${stageText(r.stage)} | ${r.state}: ${wait} | since ${since}`
    );
    const session = `${r.session.tag ?? r.session.id}${r.session.name ? ` "${r.session.name}"` : ""}`;
    const owner =
      r.owner.via === "not recorded"
        ? "not recorded"
        : r.owner.known
          ? `${r.owner.tag ?? "untagged"}${r.owner.name ? ` "${r.owner.name}"` : ""} (via ${r.owner.via})`
          : `unknown session (via ${r.owner.via})`;
    out.push(
      `      session ${session} | node ${r.node.label} (${r.node.state}) | owner ${owner} | account ${r.account ?? "unknown"} | approval ${r.approval}`
    );
    const marks = [
      r.stale
        ? `[stale${r.ageMs !== null ? ` ${formatLaneAge(r.ageMs)}` : ""}]`
        : "",
      r.redacted ? "[redacted]" : "",
    ]
      .filter(Boolean)
      .join(" ");
    out.push(`      "${r.title}"${marks ? ` ${marks}` : ""}`);
  }
  const t = board.totals;
  if (t.lanes !== null) {
    const states =
      t.byState !== null
        ? LANE_BOARD_STATES.map(s => `${s} ${t.byState?.[s] ?? 0}`).join(", ")
        : `per-state counts withheld: ${t.byStateWithheld.join("; ")}`;
    out.push(`Totals: ${t.lanes} lanes, ${t.qualifier ?? ""}. ${states}`);
  } else {
    out.push(`Totals withheld: ${t.withheld.join("; ")}`);
  }
  for (const w of board.warnings) out.push(`Warning: ${w}`);
  out.push(
    board.outsideScope === null
      ? "Outside the board's repositories: count withheld (a session read failed, or a node was not read or is not known)"
      : `Outside the board's repositories: ${board.outsideScope} lanes (names not shown)`
  );
  out.push(
    board.complete
      ? "Board complete: every read succeeded."
      : `Board incomplete: ${board.incomplete.join("; ")}`
  );
  return `${out.join("\n")}\n`;
}

function iso(ms: number | null): string | null {
  return isoOf(ms);
}

/** The board as JSON. Reads only the board's own fields, one by one. */
export function laneBoardToJson(board: LaneBoard): Record<string, unknown> {
  return {
    generatedAt: iso(board.generatedAt),
    staleAfterSeconds: Math.round(board.staleAfterMs / 1000),
    endedWithinHours: board.endedWithinMs / 3_600_000,
    repos: [...board.repos],
    federation: {
      mode: board.federation.mode,
      line: board.federation.line,
    },
    nodes: board.nodes.map(n => ({
      id: n.id,
      label: n.label,
      local: n.local,
      state: n.state,
      at: iso(n.at),
      failures: n.failures,
      lanes: n.lanes,
      code: n.code,
    })),
    remoteSessions: board.remoteSessions,
    lanes: board.rows.map(r => ({
      repo: r.repo,
      number: r.number,
      title: r.title,
      stage: {
        done: r.stage.done,
        active: r.stage.active,
        source: r.stage.source,
        note: r.stage.note,
        ageSeconds:
          r.stage.ageMs === null ? null : Math.round(r.stage.ageMs / 1000),
      },
      session: { id: r.session.id, tag: r.session.tag, name: r.session.name },
      node: { id: r.node.id, label: r.node.label, state: r.node.state },
      account: r.account,
      state: r.state,
      waitsFor: { code: r.waitsFor.code, detail: r.waitsFor.detail },
      since: iso(r.since),
      owner: {
        via: r.owner.via,
        tag: r.owner.tag,
        name: r.owner.name,
        known: r.owner.known,
      },
      approval: r.approval,
      stale: r.stale,
      ageSeconds: r.ageMs === null ? null : Math.round(r.ageMs / 1000),
      redacted: r.redacted,
      sources: {
        session: {
          from: r.sources.session.from,
          readAt: iso(r.sources.session.readAt),
        },
        github: {
          readAt: iso(r.sources.github.readAt),
          status: r.sources.github.status,
        },
        approval: {
          readAt: iso(r.sources.approval.readAt),
          status: r.sources.approval.status,
        },
      },
    })),
    outsideScope: board.outsideScope,
    totals: {
      lanes: board.totals.lanes,
      byState: board.totals.byState ? { ...board.totals.byState } : null,
      qualifier: board.totals.qualifier,
      withheld: [...board.totals.withheld],
      byStateWithheld: [...board.totals.byStateWithheld],
    },
    warnings: [...board.warnings],
    incomplete: [...board.incomplete],
    complete: board.complete,
  };
}
