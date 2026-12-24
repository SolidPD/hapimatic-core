// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";

/**
 * Transcript archive contract (#7056): the shapes and pure rules shared by the
 * server's archiver (`server/src/services/transcriptArchive/`) and the CLI's
 * retention hold and legacy-folder guard, and by its Codex hand-off once
 * #7056's second pull request adds it.
 *
 * The archive is switched on only by `HAPI_TRANSCRIPT_ARCHIVE` set to exactly
 * `1` on a server (`parseArchiveSwitch`). Its health reaches the daemon and
 * every wrapper through a state file (`resolveArchiveStatePath`), never through
 * environment forwarding, because the server's switch is not in a tmux worker's
 * environment. Design: `docs/internal/architecture/transcript-archive.md`.
 *
 * Pure module: no `node:` imports, so cli, server and web can all load it.
 */

/** The folder under the archive root that holds Hapimatic's layout. */
export const ARCHIVE_LAYOUT_DIR = "hapimatic-v1";
/** The per-HAPI_HOME folder the daemon hands Codex rollouts to. */
export const ARCHIVE_INBOX_DIR = "transcript-archive-inbox";
/** The hand-off folder's metadata file name. */
export const ARCHIVE_HANDOFF_META_FILE = "meta.json";

/** The retention value the hold asks for (vendor-suggested long retention). */
export const ARCHIVE_HOLD_RETENTION_DAYS = 3650;
/** Claude Code's own default `cleanupPeriodDays`. */
export const CLAUDE_DEFAULT_RETENTION_DAYS = 30;
/**
 * The first Claude Code version whose sweep no longer deletes recent files
 * under a very large `cleanupPeriodDays` (vendor changelog 2.1.310).
 */
export const RETENTION_MIN_CLAUDE_VERSION = "2.1.310";

/** A healthy, running archiver rewrites the state file every tick; older than this is stale. */
export const ARCHIVE_STATE_FRESH_MS = 3_600_000;
/** The restart grace: a state file marked stopped keeps the hold this long. */
export const ARCHIVE_RESTART_GRACE_MS = 1_800_000;
/** The hand-off and the legacy guard act while the file was written or marked this recently. */
export const ARCHIVE_HANDOFF_WINDOW_MS = 86_400_000;

export const ArchiveReasonSchema = z.enum([
  "quiet",
  "session-end",
  "deadline",
  "backfill",
  "codex-handoff",
  "reconciled",
]);
export type ArchiveReason = z.infer<typeof ArchiveReasonSchema>;

export const ArchiveFileKindSchema = z.enum([
  "main",
  "subagent",
  "tool-result",
  "mcp-task",
  "set-aside",
  "other",
  "codex-rollout",
]);
export type ArchiveFileKind = z.infer<typeof ArchiveFileKindSchema>;

/** One line of `<root>/hapimatic-v1/manifest.jsonl`, one per archived segment (R7). */
export const ArchiveManifestLineSchema = z
  .object({
    v: z.literal(1),
    at: z.string(),
    tool: z.object({ name: z.string(), version: z.string() }).passthrough(),
    node: z.string(),
    reason: ArchiveReasonSchema,
    /** Real path of the source when it was read. */
    source: z.string(),
    /** Path of the source relative to its index root (or inbox folder). */
    rel: z.string(),
    kind: ArchiveFileKindSchema,
    ccSessionId: z.string().nullable(),
    parentCcSessionId: z.string().nullable(),
    hapiSessionId: z.string().nullable().optional(),
    namespace: z.string().nullable().optional(),
    harness: z.string(),
    /** Version folder of the logical file (1 for the first; a rewrite takes the next). */
    version: z.number().int().min(1),
    /** Segment number within the version, from 0. */
    segment: z.number().int().min(0),
    /** Byte offset in the logical file where this segment starts. */
    offset: z.number().int().min(0),
    /** Uncompressed bytes in this segment. */
    bytes: z.number().int().min(0),
    /** sha256 of the logical file from byte 0 to this segment's end. */
    sha256: z.string(),
    gzBytes: z.number().int().min(0),
    /** sha256 of the compressed segment file, for a later scrub. */
    gzSha256: z.string(),
    /** Segment file path relative to the archive root. */
    archive: z.string(),
  })
  .passthrough();
export type ArchiveManifestLine = z.infer<typeof ArchiveManifestLineSchema>;

/**
 * The state file (R9). Only the archiver that holds the root's lock writes it.
 * `stopped` is marked by `stop()` (it is not removed), so the daemon's hand-off
 * and respawned sessions keep their protection through a restart.
 */
export const ArchiveStateSchema = z
  .object({
    v: z.literal(1),
    enabled: z.boolean(),
    healthy: z.boolean(),
    /** Reason code while the archiver is paused, else null. */
    paused: z.string().nullable(),
    /** Why `healthy` is false when the archiver is not paused (e.g. `source-disk-low`). */
    reason: z.string().nullable().optional(),
    stoppedAtMs: z.number().nullable(),
    root: z.string(),
    retentionDays: z.number(),
    updatedAtMs: z.number(),
    pid: z.number(),
    node: z.string(),
    /** The writer's HAPI_HOME: only that instance may remove the file. */
    home: z.string().optional(),
  })
  .passthrough();
export type ArchiveState = z.infer<typeof ArchiveStateSchema>;

/** `meta.json` beside each Codex hand-off in the inbox (R10). */
export const ArchiveHandoffMetaSchema = z
  .object({
    v: z.literal(1),
    hapiSessionTag: z.string(),
    serverSessionId: z.string().nullable(),
    harness: z.string(),
    reason: z.string(),
    namespace: z.string().nullable(),
  })
  .passthrough();
export type ArchiveHandoffMeta = z.infer<typeof ArchiveHandoffMetaSchema>;

/** The archive block of `GET /api/transcripts` `status` (R11): counts and codes only, never paths. */
export const TranscriptArchiveStatusSchema = z.object({
  enabled: z.boolean(),
  transcripts: z.number(),
  files: z.number(),
  bytes: z.number(),
  gzBytes: z.number(),
  lastPassAtMs: z.number().nullable(),
  pendingFiles: z.number(),
  oldestUnarchivedAgeDays: z.number().nullable(),
  daysToFloor: z.number().nullable(),
  /** Reason code while paused, else null. */
  paused: z.string().nullable(),
  /** `"on"`, or `"off:<reason>"`. */
  hold: z.string(),
  errors: z.number(),
  /** Sources over 50 MB, the size the vendor's startup reports name. */
  largeSources: z.number().optional(),
  /** Transcript roots, folders and files that cannot be read now, so are not archived. */
  unreadable: z.number().optional(),
});
export type TranscriptArchiveStatus = z.infer<
  typeof TranscriptArchiveStatusSchema
>;

/** The switch counts only when it is exactly `1` (after trimming). */
export function parseArchiveSwitch(raw: string | undefined | null): boolean {
  return typeof raw === "string" && raw.trim() === "1";
}

/** The retention the hold writes: max(the host value, 3650), the host value defaulting to 30. */
export function archiveRetentionDays(hostValue: number | undefined): number {
  const host =
    typeof hostValue === "number" && Number.isFinite(hostValue)
      ? hostValue
      : CLAUDE_DEFAULT_RETENTION_DAYS;
  return Math.max(host, ARCHIVE_HOLD_RETENTION_DAYS);
}

/**
 * R9: the hold is active while the archive is enabled and either healthy, not
 * paused, running and fresh (written within the hour), or stopped less than 30
 * minutes ago (the restart grace). The grace only continues a hold that was on:
 * an archiver stopped while it was paused, or while a source disk was low, had
 * ended the hold, and a restart must not turn it back on.
 */
export function holdActive(
  state: ArchiveState | null | undefined,
  nowMs: number
): boolean {
  if (!state || !state.enabled) return false;
  if (state.stoppedAtMs !== null) {
    if (state.paused !== null || state.reason === "source-disk-low") {
      return false;
    }
    return nowMs - state.stoppedAtMs < ARCHIVE_RESTART_GRACE_MS;
  }
  return (
    state.healthy &&
    state.paused === null &&
    nowMs - state.updatedAtMs < ARCHIVE_STATE_FRESH_MS
  );
}

/**
 * R10 and R15: the hand-off and the legacy guard act while the archive is
 * enabled and the file was written or marked stopped within the last 24 hours.
 */
export function handoffEnabled(
  state: ArchiveState | null | undefined,
  nowMs: number
): boolean {
  if (!state || !state.enabled) return false;
  const last = Math.max(state.updatedAtMs, state.stoppedAtMs ?? 0);
  return nowMs - last < ARCHIVE_HANDOFF_WINDOW_MS;
}

/** Parses a state file's text; any parse or shape error is `null` (treated as absent). */
export function parseArchiveState(text: string): ArchiveState | null {
  try {
    const parsed = ArchiveStateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return path.slice(0, end);
}

function xdgDir(
  env: Record<string, string | undefined>,
  key: string,
  homeDir: string,
  fallback: string
): string {
  const raw = env[key];
  // The XDG spec ignores a relative value.
  if (typeof raw === "string" && raw.startsWith("/")) {
    return trimTrailingSlashes(raw);
  }
  const home = trimTrailingSlashes(homeDir);
  return `${home === "/" ? "" : home}/${fallback}`;
}

/** `${XDG_STATE_HOME:-~/.local/state}/hapimatic/transcript-archive.json` */
export function resolveArchiveStatePath(
  env: Record<string, string | undefined>,
  homeDir: string
): string {
  return `${xdgDir(env, "XDG_STATE_HOME", homeDir, ".local/state")}/hapimatic/transcript-archive.json`;
}

/** `${XDG_DATA_HOME:-~/.local/share}/hapimatic/transcript-archive` (the machine-wide default root). */
export function resolveDefaultArchiveRoot(
  env: Record<string, string | undefined>,
  homeDir: string
): string {
  return `${xdgDir(env, "XDG_DATA_HOME", homeDir, ".local/share")}/hapimatic/transcript-archive`;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * The R9 version read, never by running `claude`: the `claude/versions/<x.y.z>`
 * segment of a native install's real path (never a version manager's own
 * `versions/<x.y.z>` folder), or the `version` of a `package.json` named
 * `@anthropic-ai/claude-code`. Anything else is unknown (`null`).
 */
export function parseClaudeVersionFromRealPath(
  realPath: string,
  packageJsonText?: string
): string | null {
  const native = /(?:^|\/)claude\/versions\/(\d+\.\d+\.\d+)(?:\/|$)/.exec(
    realPath
  );
  if (native) return native[1] ?? null;
  if (typeof packageJsonText !== "string") return null;
  try {
    const pkg = JSON.parse(packageJsonText) as unknown;
    if (
      pkg &&
      typeof pkg === "object" &&
      (pkg as { name?: unknown }).name === "@anthropic-ai/claude-code"
    ) {
      const v = (pkg as { version?: unknown }).version;
      if (typeof v === "string" && SEMVER.test(v)) return v;
    }
  } catch {
    // unreadable package.json: unknown
  }
  return null;
}

/**
 * Claude Code's version from its program's real path, else from the package.json
 * beside the program or one folder up (npm keeps the program in `bin/`).
 * `readText` throws for a file that is not there. Null when unknown.
 */
export function readClaudeVersionAt(
  realPath: string,
  readText: (path: string) => string
): string | null {
  const native = parseClaudeVersionFromRealPath(realPath);
  if (native) return native;
  const dir = realPath.slice(0, realPath.lastIndexOf("/"));
  for (const at of [dir, dir.slice(0, dir.lastIndexOf("/"))]) {
    try {
      const pkg = readText(`${at}/package.json`);
      const version = parseClaudeVersionFromRealPath(realPath, pkg);
      if (version) return version;
    } catch {
      // no package.json there
    }
  }
  return null;
}

/** True when `version` is a plain x.y.z at or above 2.1.310. */
export function claudeVersionSupportsRetention(
  version: string | null | undefined
): boolean {
  if (!version) return false;
  const have = SEMVER.exec(version);
  const want = SEMVER.exec(RETENTION_MIN_CLAUDE_VERSION);
  if (!have || !want) return false;
  for (let i = 1; i <= 3; i++) {
    const a = Number(have[i]);
    const b = Number(want[i]);
    if (a !== b) return a > b;
  }
  return true;
}
