// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Minimal persistence functions for HAPI CLI
 *
 * Handles settings, encryption key, and daemon state storage in ~/.hapi/ (or HAPI_HOME override)
 */

import {
  readFile,
  writeFile,
  mkdir,
  open,
  unlink,
  rename,
  stat,
  chmod,
} from "node:fs/promises";
import {
  existsSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  renameSync,
  openSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { configuration } from "@/configuration";
import type { AmbientOnboardingTokenState } from "@hapi/protocol/accounts";
import type { ClaudeRemoteLauncherKind } from "@hapi/protocol/launcherResolver";
import type { StoredApiKey } from "@hapi/protocol/schemas";
import type { DaemonRecordVersionFields, EffortLevel } from "@hapi/protocol";

interface Settings {
  // This ID is used as the actual database ID on the server
  // All machine operations use this ID
  machineId?: string;
  machineIdConfirmedByServer?: boolean;
  daemonAutoStartWhenRunningHappy?: boolean;
  cliApiToken?: string;
  /** Issue #1733: OpenRouter API key for gateway-routed Codex sessions.
   *  Node-local, never transmitted from the web client; redacted in `hapi
   *  doctor` (R10); settings.json is now written 0600 since it holds a
   *  provider secret (R9). */
  openRouterApiKey?: string;
  /** Issue #3458: node-local hardware-toolchain capability override. `add`
   *  advertises a `tool:<name>` tag for an allowlisted tool that is NOT on the
   *  service PATH (e.g. the `kipy` Python venv client, or `freecad`/`renode` under
   *  a restricted systemd unit PATH); `suppress` hides one that IS on PATH. Only
   *  names in @hapi/protocol's TOOL_CAPABILITY_ALLOWLIST take effect — any other
   *  name is ignored (allowlist-only vocabulary). Node-local, never transmitted
   *  from the web client. Cached with the capability set — restart the daemon (and
   *  the server) to re-detect after editing. */
  toolCapabilities?: { add?: string[]; suppress?: string[] };
  /** Issue #1955: node-local provider API keys (the secrets-vault store). The
   *  server's API Keys page (B2) reads/writes this via createApiKeysRoutes; the
   *  daemon reads it node-side at spawn. A `provider:"openrouter"` entry is kept
   *  in sync with `openRouterApiKey` above (write-through) so #1733's Codex
   *  gateway works end-to-end. Round-trips with the server's Settings interface. */
  apiKeys?: StoredApiKey[];
  // Persisted from HAPI_TMUX_PERSISTENCE env var so manual daemon starts inherit the setting
  tmuxPersistenceEnabled?: boolean;
  // Persistent launcher choice — overrides default, overridden by HAPI_CLAUDE_LAUNCHER env var.
  // See claudedocs/pty-launcher-runbook.md for context.
  launcher?: ClaudeRemoteLauncherKind;
  // #1805: user-settable spawn-concurrency cap. The daemon READS this at the
  // spawn gate (clamped to [1, ceiling]); the SERVER is the sole writer
  // (KD-2 — sidesteps the CLI-locked vs server-unlocked settings.json race).
  maxConcurrentSessions?: number;
  /** Issue #6570: the node's "compact at" percentage for every Claude session.
   *  The SERVER is the sole writer (boot seed + the preference PUT); the session
   *  wrapper READS it at start (`claude/utils/sessionCompaction.ts`, through the
   *  shared `resolveCompactAt`) and writes the per-session `env` block. */
  compactAt?: {
    enabled: boolean;
    percent: number;
    seededFrom?: string;
    seededAt?: string;
  };
  /** Issue #3122: absolute path to the HAL canonical-content checkout (the
   *  rp1-home companion epic #1687 tree that owns `.claude/skills/<name>/
   *  envelope.yaml` + the sibling canonical SKILL.md). The skill-projection
   *  compiler reads SHA-pinned envelopes + skill bodies from here at spawn time
   *  (filesystem reads only — NO network on the spawn hot path, KD4). Unset →
   *  projection degrades to an annotated "unavailable" provenance and the spawn
   *  proceeds without projection (never a hard failure, Task 5 failure policy). */
  halCanonicalCheckoutPath?: string;
  /** Issue #5879: the reasoning effort a fresh claude spawn launches with when
   *  the spawn names none. Overridden by the `HAPI_DEFAULT_EFFORT` env var on the
   *  daemon unit; absent → `xhigh` (`SPAWN_DEFAULT_EFFORT_LEVEL`). An invalid
   *  value is ignored with a warning (`resolveSpawnEffort`). */
  defaultEffort?: EffortLevel;
  /** Issue #6263: the remote Codex transport — `mcp` (`codex mcp-server`,
   *  removed in Codex CLI 0.154.0), `app-server` (`codex app-server`), or
   *  `auto` (by Codex version; the default). Overridden by the
   *  `HAPI_CODEX_TRANSPORT` env var; an invalid value means `auto`. Read by the
   *  session wrapper at start, so no restart is needed. */
  codexTransport?: "auto" | "mcp" | "app-server";
  /** Issue #6263: the Codex executable a session runs (the version probe and
   *  both transports). Overridden by `HAPI_CODEX_BIN`; absent → `codex` from
   *  PATH. */
  codexBin?: string;
  /** Issue #5825: a `hapi` typed inside a session, which would take that session
   *  over, is refused (the default) or let go on as before (`observe`). Read at
   *  each such start, so no restart is needed. */
  insideSessionGuard?: "refuse" | "observe";
}

/**
 * Issue #4155: how `hapi doctor` may display each settings key. `public` prints
 * verbatim; `secret` prints "<redacted>". This is an ALLOWLIST: a key in
 * settings.json that this binary does not declare (the server also writes the
 * file — `federation`, `vapidKeys`, `porterAgeKeys`, `accessToken`, …) is hidden
 * by default. `satisfies` makes an unclassified new `Settings` field a type error.
 */
export const SETTINGS_DISPLAY = {
  machineId: "public",
  machineIdConfirmedByServer: "public",
  daemonAutoStartWhenRunningHappy: "public",
  cliApiToken: "secret",
  openRouterApiKey: "secret",
  toolCapabilities: "public",
  apiKeys: "secret",
  tmuxPersistenceEnabled: "public",
  launcher: "public",
  maxConcurrentSessions: "public",
  compactAt: "public",
  halCanonicalCheckoutPath: "public",
  defaultEffort: "public",
  codexTransport: "public",
  codexBin: "public",
  insideSessionGuard: "public",
} as const satisfies Record<keyof Settings, "public" | "secret">;

const defaultSettings: Settings = {};

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state
 */
export interface DaemonLocallyPersistedState extends DaemonRecordVersionFields {
  pid: number;
  httpPort: number;
  /** Daemon control-server bearer token (issue #1738). Local-only — never sent
   * to the server/federation. The same-machine control client reads it here.
   * Secret — redacted in `hapi doctor` (#4155). */
  controlToken: string;
  startTime: string;
  lastHeartbeat?: string;
  daemonLogPath?: string;
  /** Issue #3731 (F2): the tmux socket/session name this daemon spawns sessions on
   *  (its `HAPI_TMUX_SESSION_NAME`, set in its unit; `hapimatic` when unset), so
   *  `hapi doctor` probes the daemon's real socket instead of the operator shell's
   *  default. */
  tmuxSessionName?: string;
  /** Issue #3731 (F1): the daemon's LIVE disposition of the onboarding
   *  `CLAUDE_CODE_OAUTH_TOKEN`, written when it changes (the boot write carries the
   *  initial `pending` / `absent` — #4153 A3). `/proc/<pid>/environ` is the launch
   *  snapshot and cannot show a runtime release, so this is the record
   *  `hapi doctor` reads. */
  ambientOnboardingToken?: AmbientOnboardingTokenState;
  /** Issue #4153 (A1): the ABSOLUTE path of this daemon's tmux socket, computed at
   *  boot the way tmux does (`realpath(${TMUX_TMPDIR:-/tmp})/tmux-<uid>/<name>`).
   *  `hapi doctor` probes exactly this path (`tmux -S`): the socket NAME alone
   *  resolves to a different directory under another uid or `TMUX_TMPDIR`. */
  tmuxSocketPath?: string;
  /** Issue #4153 (A2): the daemon's isolated account-configs directory, so
   *  `hapi doctor` counts the daemon's accounts rather than its own. */
  accountConfigsDir?: string;
  /** Issue #4153 (A5): epoch ms the record entered `pending` (set at boot, left in
   *  place by the later `released` / `retained` writes). */
  pendingSince?: number;
  /** Issue #4153 (A5): epoch ms of daemon start (`startTime` is a locale string). */
  startedAt?: number;
  /** Issue #4153 (A5): epoch ms of the last heartbeat (`lastHeartbeat` is a
   *  locale string). */
  lastHeartbeatAt?: number;
  /** Issue #6617 (R8): the `HAPI_PERMISSION_NARROWING_HOLDS` value this daemon
   *  forwards into every tmux worker it spawns (`"1"` when its own env has none),
   *  so `hapi daemon status` reads back which value is live for new sessions. */
  permissionNarrowingHolds?: string;
  /** Issue #4161 (R1): this daemon's identity beside its pid, written at boot
   *  (all three or none) and carried by every heartbeat (#4153's spread): the
   *  boot id, the `pid:[<inode>]` namespace and the `/proc/<pid>/stat` start
   *  time (clock ticks since boot; NOT the locale `startTime`). A record
   *  without them is a legacy record (`utils/processIdentity.ts`). */
  bootId?: string;
  pidNs?: string;
  pidStartTime?: string;
}

/**
 * Issue #4155: how `hapi doctor` / `hapi daemon status` may display each daemon
 * state field (same allowlist contract as {@link SETTINGS_DISPLAY}). A key read
 * from disk that is not listed here — e.g. a newer daemon's field — is hidden.
 * `ambientOnboardingToken` is `public`: its VALUE is the disposition enum below,
 * not a token.
 */
export const DAEMON_STATE_DISPLAY = {
  pid: "public",
  httpPort: "public",
  controlToken: "secret",
  startTime: "public",
  startedWithCliVersion: "public",
  buildVersion: "public",
  startedWithCliMtimeMs: "public",
  lastHeartbeat: "public",
  daemonLogPath: "public",
  tmuxSessionName: "public",
  ambientOnboardingToken: "public",
  // #4153: a socket path, a directory and three epoch timestamps — no secret.
  tmuxSocketPath: "public",
  accountConfigsDir: "public",
  pendingSince: "public",
  startedAt: "public",
  lastHeartbeatAt: "public",
  // #6617: a switch value ("1", "0", "off", …) — no secret.
  permissionNarrowingHolds: "public",
  // #4161: a boot id, a namespace inode and a tick count: no secret.
  bootId: "public",
  pidNs: "public",
  pidStartTime: "public",
} as const satisfies Record<
  keyof DaemonLocallyPersistedState,
  "public" | "secret"
>;

/**
 * Issue #3731 (F1): what the daemon did with the onboarding
 * `CLAUDE_CODE_OAUTH_TOKEN` from its service env (`absent` / `pending` /
 * `released` / `retained`). Defined in `@hapi/protocol/accounts` since #4736 so the
 * server's reader validates the same set; re-exported here for existing imports.
 */
export type { AmbientOnboardingTokenState };

/**
 * settings.json exists but cannot be read or parsed (issue #4056 R3, R8). The
 * message is the path and the error kind only, never file content: a parse
 * message can quote the file, which holds tokens and keys (#4155 R10).
 */
export class SettingsUnreadableError extends Error {
  readonly settingsFile: string;
  readonly errorKind: string;

  constructor(settingsFile: string, errorKind: string) {
    super(
      `Cannot read ${settingsFile}: ${errorKind}. Fix or remove that file.`
    );
    this.name = "SettingsUnreadableError";
    this.settingsFile = settingsFile;
    this.errorKind = errorKind;
  }
}

/** A parsed settings.json value that is a plain object (#4056 R7). */
function isSettingsObject(value: unknown): value is Settings {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The strict settings read (issue #4056). A missing file reads as the defaults,
 * and so does a file that parses to anything but a plain object (`null`, an
 * array, a string, a number: R7), because it holds no settings. A file that
 * exists but cannot be read or parsed throws {@link SettingsUnreadableError},
 * so a writer never mistakes it for an empty file and overwrites it (R3).
 */
export async function readSettingsStrict(): Promise<Settings> {
  const file = configuration.settingsFile;
  if (!existsSync(file)) {
    return { ...defaultSettings };
  }
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    // Removed between the existence check and the read: still a missing file.
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { ...defaultSettings };
    }
    throw new SettingsUnreadableError(file, describeErrorKind(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new SettingsUnreadableError(file, describeErrorKind(error));
  }
  return isSettingsObject(parsed) ? parsed : { ...defaultSettings };
}

/**
 * The lenient settings read for read-only callers: {@link readSettingsStrict},
 * with an unreadable file read as the defaults. A writer must use
 * {@link updateSettings}, which reads strictly.
 */
export async function readSettings(): Promise<Settings> {
  try {
    return await readSettingsStrict();
  } catch (error) {
    if (error instanceof SettingsUnreadableError) {
      return { ...defaultSettings };
    }
    throw error;
  }
}

/**
 * Synchronous settings read (issue #1733). The capability detector
 * (agentCapabilities.ts) runs synchronously + cached, so it cannot await the
 * async readSettings(). Mirrors its fall-back-to-defaults-on-error semantics,
 * including the defaults for a non-object file (#4056 R7).
 */
export function readSettingsSync(): Settings {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings };
  }
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(configuration.settingsFile, "utf8")
    );
    return isSettingsObject(parsed) ? parsed : { ...defaultSettings };
  } catch {
    return { ...defaultSettings };
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true });
  }

  // Issue #1733 (R9): settings.json holds secrets (cliApiToken,
  // openRouterApiKey) — write owner-only. chmod after write is umask-defense
  // (accountStore.ts precedent).
  await writeFile(
    configuration.settingsFile,
    JSON.stringify(settings, null, 2),
    { mode: 0o600 }
  );
  await chmod(configuration.settingsFile, 0o600).catch(() => {});
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100; // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50; // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true });
  }

  const lockFile = configuration.settingsFile + ".lock";
  // #4510: a per-write unique temp (the server's #2623 name). A fixed
  // `settings.json.tmp` was shared with provision's --federate seed, so one
  // writer's rename could take the other's file (ms1, 2026-10-02).
  const tmpFile = `${configuration.settingsFile}.tmp.${process.pid}.${randomUUID()}`;
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // 'wx' = create exclusively, fail if exists (cross-platform compatible)
      fileHandle = await open(lockFile, "wx");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve =>
          setTimeout(resolve, LOCK_RETRY_INTERVAL_MS)
        );

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => {});
          }
        } catch {}
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(
      `Failed to acquire settings lock after ${(MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS) / 1000} seconds`
    );
  }

  try {
    // #4056 R3: a strict read. A file that exists but cannot be read or parsed
    // throws SettingsUnreadableError and nothing is written (the lock is still
    // released below); it used to read as the defaults and be renamed over.
    const current = await readSettingsStrict();
    // #4510 (D-4510-2): snapshot BEFORE the updater — an updater may mutate
    // `current` in place, so a later comparison would miss its change.
    const before = JSON.stringify(current, null, 2);

    // Apply update
    const updated = await updater(current);
    const after = JSON.stringify(updated, null, 2);

    // #4510 (D-4510-2): an update that changes nothing writes nothing, so a
    // steady-state daemon start no longer rewrites settings.json. 0600 is still
    // enforced on the existing file; when that chmod fails (e.g. a file owned
    // by another user), fall through to the write below, whose rename installs
    // a fresh 0600 file. (An unreadable file never gets here: the strict read
    // above refuses it, #4056.)
    if (after === before && existsSync(configuration.settingsFile)) {
      try {
        await chmod(configuration.settingsFile, 0o600);
        return updated;
      } catch {
        // fall through to the write
      }
    }

    // Write atomically using rename. Issue #1733 (R9): 0600 — settings.json
    // holds secrets; chmod after write is umask-defense. #4510: the temp is
    // unique per write and removed when the write or rename fails, so no
    // secret-bearing copy is left behind.
    try {
      await writeFile(tmpFile, after, { mode: 0o600 });
      await chmod(tmpFile, 0o600).catch(() => {});
      await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX
    } catch (err) {
      await unlink(tmpFile).catch(() => {});
      throw err;
    }

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => {}); // Remove lock file
  }
}

//
// Authentication
//

export async function writeCredentialsDataKey(credentials: {
  publicKey: Uint8Array;
  machineKey: Uint8Array;
  token: string;
}): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true });
  }
  // Issue #1833: access.key holds the encryption key + auth token — write
  // owner-only, mirroring settings.json (#1733). chmod after write is
  // umask-defense (accountStore.ts precedent).
  await writeFile(
    configuration.privateKeyFile,
    JSON.stringify(
      {
        encryption: {
          publicKey: Buffer.from(credentials.publicKey).toString("base64"),
          machineKey: Buffer.from(credentials.machineKey).toString("base64"),
        },
        token: credentials.token,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  await chmod(configuration.privateKeyFile, 0o600).catch(() => {});
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined,
  }));
}

/**
 * The text of the daemon's state record. What is no plain file is never read (#7627): a
 * pipe there would hold the start. A folder answers `EISDIR`, as a read by path does, and
 * anything else `not-a-file`.
 */
function readDaemonStateText(): string {
  // Windows has no O_NONBLOCK, and no pipes in a folder.
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(configuration.daemonStateFile, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      const code = info.isDirectory() ? "EISDIR" : "not-a-file";
      throw Object.assign(new Error(code), { code });
    }
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    return JSON.parse(readDaemonStateText()) as DaemonLocallyPersistedState;
  } catch (error) {
    // Issue #4155 (R10): print the path and the error code/class ONLY. A
    // JSON.parse message can quote the file — Bun echoes an unquoted identifier
    // in full (`Unexpected identifier "<token>"`), V8 ~10 chars around the error —
    // and this file holds the controlToken.
    console.error(
      `[PERSISTENCE] Daemon state file unreadable or not valid JSON: ${configuration.daemonStateFile} (${describeErrorKind(error)})`
    );
    return null;
  }
}

/**
 * Issue #4155 (R10): an error's code (`ENOENT`, `EACCES`, …) or class name —
 * never its message, which may quote file content.
 */
export function describeErrorKind(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Issue #4196 (R1): what a read of daemon.state.json found. Only `missing`
 * (ENOENT) and `invalid` (not JSON) make the file stale; `io-error` (EIO,
 * EMFILE, EACCES, EISDIR, ...) means the file may still be a live daemon's
 * record, so every caller keeps it. `errorKind` is `describeErrorKind`'s code
 * or class, never the error's message, which can quote the file.
 */
export type DaemonStateReadResult =
  | { kind: "ok"; record: unknown }
  | { kind: "missing" }
  | { kind: "invalid"; errorKind: string }
  | { kind: "io-error"; errorKind: string };

/**
 * Issue #4155 (R11) / #4196 (R1): synchronous read for the daemon's
 * compare-and-write, so no `await` separates the ownership check from the
 * write. That is compare-and-write within this process only; across processes
 * it is check-then-write with a sub-ms window, ownership is re-checked every
 * tick, and the structural close is #4161. Never logs: the caller decides.
 * No `existsSync` first, because it reports false on EACCES/ELOOP/ENOTDIR too.
 */
export function readDaemonStateResultSync(): DaemonStateReadResult {
  let content: string;
  try {
    content = readDaemonStateText();
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "ENOENT"
      ? { kind: "missing" }
      : { kind: "io-error", errorKind };
  }
  try {
    return { kind: "ok", record: JSON.parse(content) as unknown };
  } catch (error) {
    return { kind: "invalid", errorKind: describeErrorKind(error) };
  }
}

/**
 * Write daemon state to local file (synchronously for atomic operation)
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  // Issue #1833: daemon.state.json holds the #1738 control-server bearer
  // token — write owner-only. writeDaemonState runs on daemon startup
  // (daemon/run.ts) and every heartbeat (daemon/healthScheduler.ts).
  //
  // Issue #4155 (R9): replace the file ATOMICALLY (temp in the same directory +
  // rename) so no reader — the CLI, the server, or another daemon's heartbeat —
  // ever parses a half-written record. The rename installs the temp's fresh 0600
  // inode, so a pre-existing world-readable file is remediated too (#1833 R2).
  // #7606: a random name, made exclusively: nothing left there is written through.
  const target = configuration.daemonStateFile;
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  // The write sits inside the cleanup `try` too: a write that fails after
  // creating the temp (ENOSPC, EIO) must not leave a partial, token-bearing
  // `.tmp-*` behind — no later daemon ever reuses its name.
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      // Ruling D3 (2026-08-23): a failed chmod must be LOGGED, but must NOT throw
      // (it must never crash the daemon startup/heartbeat path).
      try {
        fchmodSync(fd, 0o600);
      } catch (err) {
        console.warn(
          `[persistence] chmod 0600 on daemon.state.json failed: ${err}`
        );
      }
      writeFileSync(fd, JSON.stringify(state, null, 2), "utf-8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort — the write/rename failure below is the error that matters
    }
    throw err;
  }
}
