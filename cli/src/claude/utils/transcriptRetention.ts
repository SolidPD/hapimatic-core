// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7056 (R9, Task 6): the transcript archive's retention hold for every
 * `claude` process Hapimatic starts.
 *
 * While the server's archiver is healthy, it rewrites a state file every tick
 * (`server/src/services/transcriptArchive/archiver.ts` `writeState`, path
 * `resolveArchiveStatePath`). While that file holds the hold (`holdActive`:
 * enabled and healthy, not paused and written within the hour, or stopped less
 * than 30 minutes ago while it was on, the restart grace), the settings
 * Hapimatic hands a `claude` child (a file, or in safe mode inline JSON) carry
 * `cleanupPeriodDays` = max(the host user value, 3650), which tells Claude
 * Code's own sweep to leave the transcript in place, where the index can read
 * it. A `--settings` value outranks the user and project files (vendor
 * "Settings precedence").
 *
 * The answer is decided when the settings are built and is fixed for as long
 * as they live. The hook settings file is built once per wrapper, so a pause,
 * a stop past the grace or a rollback reaches the wrappers started after it,
 * and a running wrapper keeps the key it started with (7056-8); in safe mode
 * each `claude` start asks again. With the state file absent, stale, paused or
 * disabled, on a test instance, on any read error, or unless the resolved
 * Claude Code is 2.1.310 or later, there is no answer: no key is written and
 * every file is byte-identical to what it was before #7056.
 *
 * The version is read from the real path of `getDefaultClaudeCodePath()` (the
 * `claude/versions/<x.y.z>` segment of a native install, or the `package.json`
 * named `@anthropic-ai/claude-code` of an npm install), never by running
 * `claude`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  archiveRetentionDays,
  claudeVersionSupportsRetention,
  holdActive,
  parseArchiveState,
  readClaudeVersionAt,
  resolveArchiveStatePath,
} from "@hapi/protocol/transcriptArchive";
import { logger } from "@/ui/logger";
import { isTestInstanceProcess } from "@/utils/testInstanceProcess";
import { getDefaultClaudeCodePath } from "../sdk/utils";

/**
 * The vendor mode (Claude Code 2.1.287 and later) that removes pre-compaction
 * history from a live `-p` or Agent SDK transcript over 5 MB. While the hold
 * answers a number, a Hapimatic-started `claude` runs without it, because it
 * would trim a live transcript before the archive's first copy (7056-14).
 */
export const TRANSCRIPT_LOCAL_GC_ENV = "CLAUDE_CODE_TRANSCRIPT_LOCAL_GC";

/** Seams for tests; every default reads the real machine. */
export interface TranscriptRetentionDeps {
  /** Environment for `XDG_STATE_HOME` (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** Home folder for the state file and `~/.claude/settings.json` (default: `homedir()`). */
  homeDir?: string;
  now?: () => number;
  /** Whether this process runs on a test instance (default: the process's own reading). */
  isTestInstance?: () => boolean;
  /** The `claude` executable (default: `getDefaultClaudeCodePath`). */
  claudePath?: () => string;
  platform?: NodeJS.Platform;
}

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** The resolved `claude` install's version from its real path, or null; never runs it. */
function readClaudeVersion(
  claudePath: () => string,
  platform: NodeJS.Platform
): string | null {
  // On Windows a PATH hit is the bare "claude", which has no real path, and
  // the last tier runs `claude --version`: no version is read there.
  if (platform === "win32") return null;
  try {
    return readClaudeVersionAt(realpathSync(claudePath()), path =>
      readFileSync(path, "utf8")
    );
  } catch {
    return null;
  }
}

/**
 * The host user `settings.json` `cleanupPeriodDays` (that key only).
 * `undefined` value: the file or the key is absent, or the value is not a
 * valid period. `{ unreadable: true }`: the file exists but cannot be read or
 * parsed, so max(host, 3650) cannot be known.
 */
function readHostRetention(
  homeDir: string
): { value: number | undefined } | { unreadable: true } {
  let text: string;
  try {
    text = readFileSync(join(homeDir, ".claude", "settings.json"), "utf8");
  } catch (err) {
    return errorCode(err) === "ENOENT"
      ? { value: undefined }
      : { unreadable: true };
  }
  let value: unknown;
  try {
    value = (JSON.parse(text) as { cleanupPeriodDays?: unknown } | null)
      ?.cleanupPeriodDays;
  } catch {
    return { unreadable: true };
  }
  return {
    value:
      typeof value === "number" && Number.isFinite(value) && value >= 1
        ? value
        : undefined,
  };
}

/**
 * The `cleanupPeriodDays` a newly generated settings file carries, or
 * `undefined` for none (R9). Never throws. Reads the state file first, so a
 * node with no archive reads nothing else.
 */
export function resolveTranscriptRetentionDays(
  deps: TranscriptRetentionDeps = {}
): number | undefined {
  const homeDir = deps.homeDir ?? homedir();
  let stateText: string;
  try {
    stateText = readFileSync(
      resolveArchiveStatePath(deps.env ?? process.env, homeDir),
      "utf8"
    );
  } catch {
    return undefined; // absent, or unreadable: no hold
  }
  const state = parseArchiveState(stateText);
  if (!holdActive(state, (deps.now ?? Date.now)())) return undefined;
  if ((deps.isTestInstance ?? isTestInstanceProcess)()) {
    logger.debug("[transcriptRetention] test instance: no retention key");
    return undefined;
  }
  const version = readClaudeVersion(
    deps.claudePath ?? getDefaultClaudeCodePath,
    deps.platform ?? process.platform
  );
  if (!claudeVersionSupportsRetention(version)) {
    logger.debug(
      `[transcriptRetention] Claude Code version ${version ?? "unknown"}: no retention key`
    );
    return undefined;
  }
  const host = readHostRetention(homeDir);
  if ("unreadable" in host) {
    logger.debug(
      "[transcriptRetention] host settings.json unreadable: no retention key"
    );
    return undefined;
  }
  return archiveRetentionDays(host.value);
}

/**
 * Issue #7056 (7056-14): the tmux launcher's pane inherits the tmux server's
 * environment, which the env file only adds to, so while the hold answers a
 * number the pane also unsets {@link TRANSCRIPT_LOCAL_GC_ENV} before it starts
 * `claude`. Empty with no hold, so the command is unchanged.
 */
export function transcriptLocalGcUnsetNames(
  deps: TranscriptRetentionDeps = {}
): string[] {
  return resolveTranscriptRetentionDays(deps) === undefined
    ? []
    : [TRANSCRIPT_LOCAL_GC_ENV];
}

let loggedLocalGcDrop = false;

/**
 * Issue #7056 (7056-14): drops {@link TRANSCRIPT_LOCAL_GC_ENV} from a `claude`
 * child's environment while the hold answers a number, and logs that once per
 * process. With no number the environment is unchanged. Mutates `env`; the
 * hold is not read at all when the variable is absent.
 */
export function dropTranscriptLocalGcWhileHeld(
  env: Record<string, unknown>,
  deps: TranscriptRetentionDeps = {}
): void {
  if (!(TRANSCRIPT_LOCAL_GC_ENV in env)) return;
  if (resolveTranscriptRetentionDays(deps) === undefined) return;
  delete env[TRANSCRIPT_LOCAL_GC_ENV];
  if (!loggedLocalGcDrop) {
    loggedLocalGcDrop = true;
    logger.debug(
      `[transcriptRetention] the retention hold is on: ${TRANSCRIPT_LOCAL_GC_ENV} left out of the claude child's environment`
    );
  }
}
