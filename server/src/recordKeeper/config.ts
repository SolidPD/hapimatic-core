// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { SITE_RECORD_MAX_LISTING } from "@hapi/protocol/siteRecord";
import { readFile } from "node:fs/promises";
import { parseFeedbackGatewayUrl } from "../config/serverSettings";
import type { Settings } from "../config/settings";

/**
 * Live record keeper configuration (issue #5975, Task 2).
 *
 * Precedence for `enabled`: env > `settings.recordKeeper.enabled` > default OFF.
 *
 *   HAPI_RECORD_KEEPER=0|1        overrides `enabled` (the release leaves it
 *                                 unset and enables through settings)
 *   HAPI_RECORD_PUBLISH_URL       the gateway origin: https, or http to loopback
 *   HAPI_RECORD_PUBLISH_TOKEN     the publish bearer, at least 32 characters
 *
 * The publish pair is ENV-ONLY and never read from `settings.json` (#2410): it
 * lives in the production server unit's env file on the keeper node, and these
 * distinct names keep its custody apart from every other credential.
 *
 * `settings.recordKeeper` is node-local (never in `FEDERATION_SETTING_KEYS`). Its
 * allow list, deny list and board mapping are re-read every tick
 * (`createTickSettingsReader`), so a change to either list needs no restart. A
 * `settings.json` that exists but cannot be read is never read as an earlier
 * copy: the reader reports it `unreadable` and the keeper publishes nothing
 * until it reads again (E-1, Matt's answer 78a).
 *
 * 🔴 PRIVACY (R17, R18). No repository, project, session, board or deny-pattern
 * value has a default here, and no log line or `rejected` entry ever quotes one:
 * entries are named by setting path and index only, and a JSON parse message
 * (which can quote the file) is never logged.
 */

export const RECORD_PUBLISH_TOKEN_MIN_LENGTH = 32;
export const DEFAULT_BOARD_STATUS_FIELD = "Status";
export const DEFAULT_BOARD_DONE_VALUE = "Done";
export const DEFAULT_BOARD_MAX_PAGES = 100;
const MAX_BOARD_MAX_PAGES = 1000;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * The deny list's state. `unset` (absent from settings) and `invalid` (present
 * but not a list of non-empty strings, or with a pattern that folds to nothing)
 * both refuse publishing; `explicit-empty` (`[]`) means "no exclusions".
 */
export type DenyListState = "unset" | "invalid" | "explicit-empty" | "set";

/**
 * The allow list's state (#5975 R2-0, Matt's ruling 54a). The allow list is the FIRST gate: only a
 * session whose project is on it is ever eligible. `unset` (absent) and `invalid` (not a list, or
 * an entry not in the canonical form) refuse; `explicit-empty` (`[]`) leaves nothing eligible and
 * is not an error. In all three nothing is eligible, so a miss hides a session and cannot leak one.
 * `too-long` (note v3 N2): more than `SITE_RECORD_MAX_LISTING` distinct projects after N3; the
 * keeper holds as for `invalid` and nothing is eligible.
 */
export type AllowListState =
  | "unset"
  | "invalid"
  | "too-long"
  | "explicit-empty"
  | "set";

export interface RecordKeeperBoard {
  /** A session id or tag. Stays on the node; never published or logged. */
  session: string;
  owner: string;
  number: number;
  statusField: string;
  doneValue: string;
  maxPages: number;
}

/** What each tick re-reads from `settings.json`. */
export interface RecordKeeperTickSettings {
  allowList: AllowListState;
  /**
   * The listed projects, canonical (`canonicalProject`) → `hashProject`. Empty unless `allowList`
   * is `set`. Held in memory only: neither a name nor this map is ever stored, logged or sent.
   */
  allowProjects: ReadonlyMap<string, string>;
  denyList: DenyListState;
  /** Folded (`normalizeDenyPattern`), trimmed, de-duplicated, sorted. */
  denyPatterns: string[];
  /** A sha256 over the normalised patterns; changes when the list changes. */
  denyListHash: string;
  boards: RecordKeeperBoard[];
  /** Ignored invalid entries, by setting path and index, never by value. */
  rejected: string[];
  /**
   * Note v3 N3 (NR9): the allow-list indices whose project a readable deny pattern names; those
   * projects are not in `allowProjects`. Indices only, never a value.
   */
  denyNamed: number[];
  /**
   * Set when `settings.json` exists but cannot be read (E-1, Matt's answer 78a): the keeper then
   * retracts, publishes nothing and keeps its state until it reads again. Such a result also carries
   * an unset allow list and deny list, so a reader of the lists alone finds nothing eligible.
   */
  unreadable?: true;
}

export interface RecordPublishTarget {
  /** The gateway origin, trailing slashes dropped. */
  baseUrl: string;
  token: string;
}

export interface RecordKeeperConfig extends RecordKeeperTickSettings {
  enabled: boolean;
  enabledSource: "env" | "settings" | "default";
  /** Null when the pair is unset, half-set or refused. */
  publish: RecordPublishTarget | null;
  /** Why `publish` is null when the pair was not simply absent; names variables only. */
  publishProblem: string | null;
}

const OFF = new Set(["0", "false", "no", "off"]);
const ON = new Set(["1", "true", "yes", "on"]);

function flag(raw: string | undefined): boolean | null {
  const v = raw?.trim().toLowerCase() ?? "";
  if (ON.has(v)) return true;
  if (OFF.has(v)) return false;
  return null;
}

const COMBINING_MARKS = /\p{M}/gu;

/**
 * The fold deny matching applies to BOTH sides, the pattern and every session field (#5975 N4):
 * compatibility decomposition (NFKD), combining marks removed, lower case, a final sigma read as
 * a medial one, then `\` → `/`. So a pattern and a field written in different Unicode forms
 * (NFC and NFD, a ligature, a fullwidth form, a dotted capital I) still match. It decomposes
 * BEFORE lower-casing because about 650 compatibility characters decompose to a capital letter (a
 * modifier capital such as U+1D2C, a script letter): lower-cased first, they would stay capital.
 * The fold is idempotent over the whole BMP (config.test.ts). ASCII folds exactly as it did before:
 * lower case, `\` → `/`.
 */
export function normalizeDenyPattern(text: string): string {
  return text
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/\u03c2/g, "\u03c3")
    .replace(/\\/g, "/");
}

export function hashDenyPatterns(normalized: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/** Printable ASCII with no space; `@` is refused separately (credentials). */
const PROJECT_CHARS = /^[\x21-\x7e]+$/;

/**
 * The canonical project, `host/owner/repo` (#5975 R2-0), or null when `text` is not one. It is
 * compared WHOLE: ASCII letters are lower-cased (git hosts treat owner and repo names without regard
 * to case) and nothing else changes. No Unicode fold, no trimming, no pattern: any other form simply
 * fails to match, which hides a session and cannot admit one. Refused: a non-string, any character
 * outside printable ASCII (so a fullwidth, decomposed or compatibility lookalike never matches), `@`
 * (credentials), fewer than three `/`-separated segments, and an empty, `.` or `..` segment.
 */
export function canonicalProject(text: unknown): string | null {
  if (typeof text !== "string" || !PROJECT_CHARS.test(text)) return null;
  if (text.includes("@")) return null;
  const segments = text.split("/");
  if (segments.length < 3) return null;
  if (segments.some(seg => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return text.replace(/[A-Z]/g, c => c.toLowerCase());
}

/**
 * A session's project from its origin URL, as its own CLI stamped it at start
 * (`metadata.repoIdentity.url` = `https://<host>/<owner>/<repo>`, from `git remote get-url origin`;
 * `cli/src/agent/sessionFactory.ts` `resolveRepoIdentity`), or null when it has none that reads.
 */
export function projectFromOriginUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  return canonicalProject(url.slice("https://".length));
}

/** The hash a held entry or a counted peer keeps of its listed project (R7). */
// N14 (note v3, NR6): a STORED format. The site keeps these hashes beside every record it holds,
// so changing this function or canonicalProject makes the first listing after an upgrade name none
// of the stored projects: the site erases everything and the keeper purges every held entry it
// cannot see. Its fixed vector is pinned in config.test.ts.
export function hashProject(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex");
}

function loadAllowList(
  raw: unknown,
  rejected: string[]
): {
  allowList: AllowListState;
  allowProjects: Map<string, string>;
  canonical: string[];
} {
  const allowProjects = new Map<string, string>();
  if (raw === undefined) {
    return { allowList: "unset", allowProjects, canonical: [] };
  }
  if (!Array.isArray(raw)) {
    rejected.push("settings.recordKeeper.allowProjects (not a list)");
    return { allowList: "invalid", allowProjects, canonical: [] };
  }
  const canonical = raw.map(entry => canonicalProject(entry));
  const bad = canonical.findIndex(c => c === null);
  if (bad !== -1) {
    rejected.push(
      `settings.recordKeeper.allowProjects[${bad}] (not host/owner/repo)`
    );
    return { allowList: "invalid", allowProjects: new Map(), canonical: [] };
  }
  for (const c of canonical as string[]) allowProjects.set(c, hashProject(c));
  return {
    allowList: allowProjects.size === 0 ? "explicit-empty" : "set",
    allowProjects,
    canonical: canonical as string[],
  };
}

function parseBoard(entry: unknown): RecordKeeperBoard | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const e = entry as Record<string, unknown>;
  if (typeof e.session !== "string" || e.session.trim() === "") return null;
  if (typeof e.owner !== "string" || !GITHUB_LOGIN.test(e.owner)) return null;
  if (
    typeof e.number !== "number" ||
    !Number.isSafeInteger(e.number) ||
    e.number < 1
  ) {
    return null;
  }
  const text = (v: unknown, fallback: string): string | null =>
    v === undefined
      ? fallback
      : typeof v === "string" && v.trim() !== ""
        ? v
        : null;
  const statusField = text(e.statusField, DEFAULT_BOARD_STATUS_FIELD);
  const doneValue = text(e.doneValue, DEFAULT_BOARD_DONE_VALUE);
  if (statusField === null || doneValue === null) return null;
  let maxPages = DEFAULT_BOARD_MAX_PAGES;
  if (e.maxPages !== undefined) {
    if (
      typeof e.maxPages !== "number" ||
      !Number.isSafeInteger(e.maxPages) ||
      e.maxPages < 1 ||
      e.maxPages > MAX_BOARD_MAX_PAGES
    ) {
      return null;
    }
    maxPages = e.maxPages;
  }
  return {
    session: e.session.trim(),
    owner: e.owner,
    number: e.number,
    statusField,
    doneValue,
    maxPages,
  };
}

/** The allow list, the deny list and the board mapping, from one read of the settings. */
export function loadRecordKeeperTickSettings(
  settings: Settings | null
): RecordKeeperTickSettings {
  const s = settings?.recordKeeper;
  const rejected: string[] = [];
  const loaded = loadAllowList(s?.allowProjects, rejected);
  let { allowList, allowProjects } = loaded;
  let denyList: DenyListState;
  let denyPatterns: string[] = [];
  const raw: unknown = s?.denyPathPatterns;
  if (raw === undefined) {
    denyList = "unset";
  } else if (!Array.isArray(raw)) {
    denyList = "invalid";
    rejected.push("settings.recordKeeper.denyPathPatterns (not a list)");
  } else {
    const bad = raw.findIndex(p => typeof p !== "string" || p.trim() === "");
    if (bad !== -1) {
      denyList = "invalid";
      rejected.push(
        `settings.recordKeeper.denyPathPatterns[${bad}] (not a non-empty string)`
      );
    } else {
      // A pattern that folds to nothing (only marks or spaces) would match every field, since
      // every string includes "": the whole list refuses instead (#5975 N4).
      const folded = (raw as string[]).map(p => normalizeDenyPattern(p).trim());
      const empty = folded.findIndex(p => p === "");
      if (empty !== -1) {
        denyList = "invalid";
        rejected.push(
          `settings.recordKeeper.denyPathPatterns[${empty}] (empty once folded)`
        );
      } else {
        denyPatterns = [...new Set(folded)].sort();
        denyList = denyPatterns.length === 0 ? "explicit-empty" : "set";
      }
    }
  }
  // N3: with the deny list readable, a project whose own address (https:// + the canonical
  // project), folded as the patterns are, contains a pattern is not allowed. Such a pattern
  // already denies every session of the project (its origin fields carry that address), so
  // nothing the deny list would keep is lost. Unset or invalid: the patterns cannot be read (L10).
  const denyNamed: number[] = [];
  if (denyList === "set") {
    const named = new Set<string>();
    for (const c of allowProjects.keys()) {
      const address = normalizeDenyPattern(`https://${c}`);
      if (denyPatterns.some(p => address.includes(p))) named.add(c);
    }
    loaded.canonical.forEach((c, i) => {
      if (named.has(c)) denyNamed.push(i);
    });
    for (const c of named) allowProjects.delete(c);
  }
  // The listing's limit (G2), counted after N3: a longer list sends no list and holds (N2).
  if (allowProjects.size > SITE_RECORD_MAX_LISTING) {
    allowList = "too-long";
    allowProjects = new Map();
    rejected.push(
      `settings.recordKeeper.allowProjects (more than ${SITE_RECORD_MAX_LISTING} projects)`
    );
  }
  const boards: RecordKeeperBoard[] = [];
  const rawBoards: unknown = s?.boards;
  if (rawBoards !== undefined) {
    if (!Array.isArray(rawBoards)) {
      rejected.push("settings.recordKeeper.boards (not a list)");
    } else {
      rawBoards.forEach((entry, i) => {
        const board = parseBoard(entry);
        if (board) boards.push(board);
        else rejected.push(`settings.recordKeeper.boards[${i}]`);
      });
    }
  }
  return {
    allowList,
    allowProjects,
    denyList,
    denyPatterns,
    denyListHash: hashDenyPatterns(denyPatterns),
    boards,
    rejected,
    denyNamed,
  };
}

/**
 * The env-only publish pair. Null when both are unset; `{ problem }` naming the
 * variable when one is unset, the token is short, or the URL is refused. A
 * blank value counts as unset. The problem text never quotes a value.
 */
export function readRecordPublishEnv(
  env: Record<string, string | undefined>
): RecordPublishTarget | { problem: string } | null {
  const url = env.HAPI_RECORD_PUBLISH_URL?.trim();
  const token = env.HAPI_RECORD_PUBLISH_TOKEN?.trim();
  if (!url && !token) return null;
  if (!url) {
    return {
      problem:
        "HAPI_RECORD_PUBLISH_URL is not set but HAPI_RECORD_PUBLISH_TOKEN is — set both or neither",
    };
  }
  if (!token) {
    return {
      problem:
        "HAPI_RECORD_PUBLISH_TOKEN is not set but HAPI_RECORD_PUBLISH_URL is — set both or neither",
    };
  }
  if (token.length < RECORD_PUBLISH_TOKEN_MIN_LENGTH) {
    return {
      problem: `HAPI_RECORD_PUBLISH_TOKEN is shorter than ${RECORD_PUBLISH_TOKEN_MIN_LENGTH} characters`,
    };
  }
  const parsed = parseFeedbackGatewayUrl(url);
  if ("invalid" in parsed) {
    return { problem: `HAPI_RECORD_PUBLISH_URL ${parsed.invalid}` };
  }
  return { baseUrl: parsed.baseUrl, token };
}

export function loadRecordKeeperConfig(input: {
  settings: Settings | null;
  env?: Record<string, string | undefined>;
  /** One line per publish problem; never given a value. */
  warn?: (line: string) => void;
}): RecordKeeperConfig {
  const env = input.env ?? process.env;
  const warn = input.warn ?? ((line: string) => console.warn(line));
  const tick = loadRecordKeeperTickSettings(input.settings);
  const rejected = [...tick.rejected];

  let enabled = false;
  let enabledSource: RecordKeeperConfig["enabledSource"] = "default";
  const envFlag = flag(env.HAPI_RECORD_KEEPER);
  if (env.HAPI_RECORD_KEEPER?.trim() && envFlag === null) {
    rejected.push("HAPI_RECORD_KEEPER (not 0 or 1)");
  }
  if (envFlag !== null) {
    enabled = envFlag;
    enabledSource = "env";
  } else if (typeof input.settings?.recordKeeper?.enabled === "boolean") {
    enabled = input.settings.recordKeeper.enabled;
    enabledSource = "settings";
  }

  const pair = readRecordPublishEnv(env);
  let publish: RecordPublishTarget | null = null;
  let publishProblem: string | null = null;
  if (pair && "problem" in pair) {
    publishProblem = pair.problem;
    warn(`[record-keeper] ${publishProblem}; nothing is published`);
  } else {
    publish = pair;
  }

  return {
    ...tick,
    rejected,
    enabled,
    enabledSource,
    publish,
    publishProblem,
  };
}

/**
 * Why `settings.json` could not be read: fixed words, never the parser's message (which can quote
 * the file). A read error is named by its code only.
 */
type SettingsReadFailure =
  | "does not parse"
  | "is not a JSON object"
  | `cannot be read (${string})`;

async function readSettingsFile(
  file: string
): Promise<{ settings: Settings } | { failure: SettingsReadFailure }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Only a truly absent file is missing, and a missing file is an unset allow list (54a).
    if (code === "ENOENT") return { settings: {} };
    return {
      failure: `cannot be read (${typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "error"})`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { failure: "does not parse" };
  }
  // A list parses as an object: it is read, and has no recordKeeper (nothing eligible, 54a).
  if (parsed === null || typeof parsed !== "object") {
    return { failure: "is not a JSON object" };
  }
  return { settings: parsed as Settings };
}

/**
 * A per-tick reader of the allow list, the deny list and boards: re-reads `settingsFile` every
 * tick. A missing file reads as `{}` (both lists unset). A file that exists but cannot be read (a
 * syntax error, a value that is not an object, any read error) comes back `unreadable` with nothing
 * eligible, never as an earlier copy (E-1, Matt's answer 78a). One line at the first failure names
 * the file and the failure, and one when it reads again; none per tick.
 */
export function createTickSettingsReader(opts: {
  settingsFile: string;
  warn?: (line: string) => void;
  info?: (line: string) => void;
}): () => Promise<RecordKeeperTickSettings> {
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const info = opts.info ?? ((line: string) => console.info(line));
  let failing = false;
  return async () => {
    const read = await readSettingsFile(opts.settingsFile);
    if ("failure" in read) {
      if (!failing) {
        failing = true;
        warn(
          `[record-keeper] ${opts.settingsFile} ${read.failure}; nothing is published and the site holds the banner until it reads again (the keeper's state is kept)`
        );
      }
      return { ...loadRecordKeeperTickSettings(null), unreadable: true };
    }
    if (failing) {
      failing = false;
      info(
        `[record-keeper] ${opts.settingsFile} reads again; the keeper resumes with its kept state`
      );
    }
    return loadRecordKeeperTickSettings(read.settings);
  };
}
