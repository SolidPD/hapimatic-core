// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Minimal persistence functions for HAPI CLI
 *
 * Handles settings, encryption key, and daemon state storage in ~/.hapi/ (or HAPI_HOME override)
 */

import { FileHandle } from "node:fs/promises";
import {
  readFile,
  writeFile,
  mkdir,
  open,
  unlink,
  rename,
  stat,
  chmod,
  lstat,
} from "node:fs/promises";
import {
  existsSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  chmodSync,
  renameSync,
  lstatSync,
  linkSync,
  readdirSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  fstatSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { configuration } from "@/configuration";
import { isProcessAlive } from "@/utils/process";
import {
  askLockHolder,
  carriesIdentity,
  holdLockFile,
  probeDaemonIdentity,
  readSelfIdentity,
  removeFreeLockFile,
  withLockHolder,
  type RecordedIdentity,
} from "@/utils/processIdentity";
import type { AmbientOnboardingTokenState } from "@hapi/protocol/accounts";
import type { ClaudeRemoteLauncherKind } from "@hapi/protocol/launcherResolver";
import type { StoredApiKey } from "@hapi/protocol/schemas";
import type { EffortLevel } from "@hapi/protocol";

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
} as const satisfies Record<keyof Settings, "public" | "secret">;

const defaultSettings: Settings = {};

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state
 */
export interface DaemonLocallyPersistedState {
  pid: number;
  httpPort: number;
  /** Daemon control-server bearer token (issue #1738). Local-only — never sent
   * to the server/federation. The same-machine control client reads it here.
   * Secret — redacted in `hapi doctor` (#4155). */
  controlToken: string;
  startTime: string;
  startedWithCliVersion: string;
  startedWithCliMtimeMs?: number;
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
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    const content = await readFile(configuration.daemonStateFile, "utf-8");
    return JSON.parse(content) as DaemonLocallyPersistedState;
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
    content = readFileSync(configuration.daemonStateFile, "utf-8");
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
  const target = configuration.daemonStateFile;
  const tmp = `${target}.tmp-${process.pid}`;
  // The write sits inside the cleanup `try` too: a write that fails after
  // creating the temp (ENOSPC, EIO) must not leave a partial, token-bearing
  // `.tmp-<pid>` behind — no later daemon ever reuses this pid's name.
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
    // Ruling D3 (2026-08-23): the chmod covers a stale temp left by a crashed
    // same-pid process (the `mode` option only applies on create), so a failure
    // must be LOGGED — never silently swallowed — but must NOT throw (it must
    // never crash the daemon startup/heartbeat path).
    try {
      chmodSync(tmp, 0o600);
    } catch (err) {
      console.warn(
        `[persistence] chmod 0600 on daemon.state.json failed: ${err}`
      );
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

/**
 * Issue #4161 (D17 A(2), required): the lock's identity sidecar
 * `daemon.state.json.lock.id` ({pid, bootId, pidNs, pidStartTime}, the lock file
 * it was written beside (lockIno, lockMtimeMs), and lockHeld; 0600, no secret).
 * It gives a lock with no state record (every failed boot leaves one) an identity
 * and its pid namespace, and only that lock (`boundSidecar`). The lock body itself
 * stays a bare pid (E7: mixed versions).
 */
function daemonLockIdPath(): string {
  return `${configuration.daemonLockFile}.id`;
}

/** The sidecar as recorded: an identity and the lock file it was written beside. */
type DaemonLockSidecar = RecordedIdentity & {
  lockIno?: unknown;
  lockMtimeMs?: unknown;
  /** True only when its daemon took the kernel's lock on the lock file. */
  lockHeld?: unknown;
};

/** The sidecar as recorded, or null when absent or not a JSON object. */
function readDaemonLockSidecar(): DaemonLockSidecar | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(daemonLockIdPath(), "utf-8")
    );
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as DaemonLockSidecar)
      : null;
  } catch {
    return null;
  }
}

/** Sync a directory so a rename in it survives a power cut; best effort. */
function syncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems refuse a directory fsync; the rename itself stands.
  }
}

/**
 * Write the sidecar by temp file, fsync, rename and a sync of the folder (Lead
 * PM 2026-12-17: without it a power cut soon after a start can leave a lock with
 * neither sidecar nor record), bound to `lock`, the file it describes. Off Linux
 * there is no identity and nothing is written. Returns the error code of a
 * failed write, for the caller's report.
 */
function writeDaemonLockSidecar(
  lock: FileIdentity,
  lockHeld: boolean
): string | undefined {
  const identity = readSelfIdentity();
  if (identity === null) return undefined;
  const target = daemonLockIdPath();
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          ...identity,
          lockIno: lock.ino,
          lockMtimeMs: lock.mtimeMs,
          ...(lockHeld ? { lockHeld } : {}),
        })
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    syncDirectory(dirname(target));
    return undefined;
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Never created, or already renamed.
    }
    return describeErrorKind(error);
  }
}

/**
 * Remove the sidecar before its lock is removed (#4161): only one naming the
 * lock's pid, so a sidecar a successor just wrote for its own lock is kept.
 */
function removeDaemonLockSidecar(lockPid: number | undefined): void {
  const sidecar = readDaemonLockSidecar();
  if (sidecar === null) return;
  if (lockPid !== undefined && sidecar.pid !== lockPid) return;
  try {
    unlinkSync(daemonLockIdPath());
  } catch {
    // Gone already, or not removable: a later owner replaces it by rename.
  }
}

/**
 * #4161 (rule 5): the sidecar, when it names the lock's pid AND was written beside
 * this same lock file. A reboot keeps a file's inode and modification time, not
 * always its device number; a new lock can get the old inode, not the old time.
 */
function boundSidecar(
  lockPid: number,
  lockNow: FileIdentity
): DaemonLockSidecar | null {
  const sidecar = readDaemonLockSidecar();
  return sidecar !== null &&
    sidecar.pid === lockPid &&
    sidecar.lockIno === lockNow.ino &&
    sidecar.lockMtimeMs === lockNow.mtimeMs
    ? sidecar
    : null;
}

/**
 * #4161 (R7, D17 A(1)): the identity a lock body borrows. The state record lends
 * its identity when it names the lock's pid AND the lock is still the file it
 * was when the record was read; else the lock's own sidecar (`boundSidecar`);
 * else none (the legacy rule, EPERM reads unknown).
 */
function lockRecordedIdentity(
  lockPid: number,
  lockNow: FileIdentity,
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): RecordedIdentity {
  const fields =
    record !== null && typeof record === "object" && !Array.isArray(record)
      ? (record as RecordedIdentity)
      : undefined;
  const sameLock =
    lockAtRecordRead !== undefined &&
    lockAtRecordRead.dev === lockNow.dev &&
    lockAtRecordRead.ino === lockNow.ino &&
    lockAtRecordRead.mtimeMs === lockNow.mtimeMs;
  const lender =
    fields !== undefined &&
    sameLock &&
    fields.pid === lockPid &&
    carriesIdentity(fields)
      ? fields
      : boundSidecar(lockPid, lockNow);
  if (lender === null) return { pid: lockPid };
  return {
    pid: lockPid,
    bootId: lender.bootId,
    pidNs: lender.pidNs,
    pidStartTime: lender.pidStartTime,
  };
}

/**
 * #4161 (rules 3, 4): is the daemon behind this lock alive? The identity the lock
 * borrows answers first; anything but alive is put to the kernel.
 */
function probeDaemonLock(
  lockPid: number,
  lockNow: FileIdentity,
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): ReturnType<typeof probeDaemonIdentity> {
  const probed = probeDaemonIdentity(
    lockRecordedIdentity(lockPid, lockNow, record, lockAtRecordRead)
  );
  // This process's own held lock is no OTHER daemon's: its shutdown removes it.
  if (probed.verdict === "alive" || daemonLockIsMine()) return probed;
  return withLockHolder(
    probed,
    askLockHolder(configuration.daemonLockFile, lockNow),
    boundSidecar(lockPid, lockNow)?.lockHeld === true
  );
}

/**
 * The lock handle this process holds (#4161 R9), set by `acquireDaemonLock`. A
 * handle nobody references is closed, and the kernel's lock goes with it.
 */
let heldDaemonLock: FileHandle | null = null;

/**
 * Issue #4161 (R9, D18): is the lock file provably the one this process holds?
 * The lock path's dev/ino must equal the held handle's (never a bare pid, which
 * a reused pid can match). Only when `fstat` of the handle fails: the lock body
 * is this pid AND the sidecar names this process's boot id, pid namespace and
 * start time. No held lock, an lstat error or any mismatch reads not-mine.
 */
export function daemonLockIsMine(): boolean {
  const held = heldDaemonLock;
  if (held === null) return false;
  const lockPath = configuration.daemonLockFile;
  let onPath: { dev: number; ino: number };
  try {
    onPath = lstatSync(lockPath);
  } catch {
    return false;
  }
  try {
    const own = fstatSync(held.fd);
    return own.dev === onPath.dev && own.ino === onPath.ino;
  } catch {
    try {
      if (readFileSync(lockPath, "utf-8").trim() !== String(process.pid)) {
        return false;
      }
    } catch {
      return false;
    }
    const sidecar = readDaemonLockSidecar();
    const self = readSelfIdentity();
    return (
      sidecar !== null &&
      self !== null &&
      sidecar.pid === process.pid &&
      sidecar.bootId === self.bootId &&
      sidecar.pidNs === self.pidNs &&
      sidecar.pidStartTime === self.pidStartTime
    );
  }
}

/** Issue #4155 (R8): an empty/garbage lock is only stale after this long. */
const EMPTY_LOCK_STALE_MS = 10_000;

/** Issue #4196 (R2): why a daemon state or lock file was left in place. */
export type DaemonFileKeptReason =
  | "live-owner"
  | "unreadable"
  | "fresh-empty-lock"
  | "re-created"
  | "unverifiable";

/** Issue #4196 (R2): what `clearDaemonState` actually did. */
export interface ClearDaemonStateResult {
  stateRemoved: boolean;
  lockRemoved: boolean;
  /** The live pid that a kept file names. */
  keptForPid?: number;
  /** Why the first kept file (state, then lock) was left in place. */
  keptReason?: DaemonFileKeptReason;
  /**
   * One line per file left in place or not removable, for the caller to log:
   * the path and a pid or error code, never file content (#4196 R2/R4).
   */
  notes: string[];
  /**
   * Paths where `unlinkIfStillStale` lost a three-way race (`"left"`): two
   * daemons may now each hold a lock. The caller reports `daemon-lock-race`.
   */
  raceLeft: string[];
}

/**
 * Issue #4196 (R6, R4): who hears what `acquireDaemonLock` cannot fix: a lost
 * three-way lock race (`error`), and a lock or stranded stale file it cannot
 * read or remove (`warn`). The shape of the daemon's logger, which
 * persistence.ts cannot import (ui/logger.ts imports this module).
 */
export interface DaemonFileRaceReporter {
  warn(message: string): void;
  error(message: string): void;
  reportCaught(
    error: unknown,
    options: { category: string; severity: "error" }
  ): void;
}

function reportLockRace(
  reporter: DaemonFileRaceReporter | undefined,
  path: string
): void {
  const message = `Daemon lock race: a concurrent starter's lock was left under a stale name next to ${path}; two daemons may each hold a lock (#4196)`;
  if (!reporter) {
    console.error(`[persistence] ${message}`);
    return;
  }
  reporter.error(`[DAEMON RUN] ${message}`);
  reporter.reportCaught(new Error(message), {
    category: "daemon-lock-race",
    severity: "error",
  });
}

/**
 * Issue #4196 (R4): a lock or stranded stale file `acquireDaemonLock` cannot
 * read or remove. `hapi daemon start` and `hapi claude` start the daemon with
 * its output discarded, so the line goes to the reporter (the daemon's log
 * file) when one is given, as the race report does. Path and code only.
 */
function warnLockProblem(
  reporter: DaemonFileRaceReporter | undefined,
  message: string
): void {
  if (!reporter) {
    console.warn(`[persistence] ${message}`);
    return;
  }
  reporter.warn(`[DAEMON RUN] ${message}`);
}

/** Issue #4196 (R2): what `releaseDaemonLock` actually did. */
export interface ReleaseDaemonLockResult {
  lockRemoved: boolean;
  keptForPid?: number;
  notes: string[];
}

/** A file's identity, taken before its content is judged (#4196 R6). */
interface FileIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
}

type IdentityRead =
  | { kind: "ok"; identity: FileIdentity }
  | { kind: "missing" }
  | { kind: "io-error"; errorKind: string };

function readIdentity(path: string): IdentityRead {
  try {
    const st = lstatSync(path);
    return {
      kind: "ok",
      identity: { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs },
    };
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "ENOENT"
      ? { kind: "missing" }
      : { kind: "io-error", errorKind };
  }
}

/** The pid a lock body or a state record names, if any. */
function recordedPid(content: string): number | undefined {
  const text = content.trim();
  if (/^\d+$/.test(text)) return Number(text);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === "object") {
      const pid = (parsed as { pid?: unknown }).pid;
      return typeof pid === "number" ? pid : undefined;
    }
  } catch {
    // Not a record: no pid.
  }
  return undefined;
}

/**
 * Issue #4196 (R6): delete `path` only if it is still the file the caller
 * judged stale. Two starters that both read a dead pid used to race: the second
 * one's unlink removed the fresh file the first had just created. Here the file
 * is renamed aside atomically, and its inode is compared with the one the
 * caller observed before judging it:
 * - same inode (and, when `observed.pid` is given, the same recorded pid):
 *   the renamed file is unlinked, `"unlinked"`;
 * - another inode: a concurrent starter re-created the path, so the file is
 *   linked back (atomic, never replaces) and the renamed name unlinked,
 *   `"restored"`;
 * - the link back fails with EEXIST: a THIRD starter took the path, and the
 *   second starter's file is now reachable only under the renamed name; it is
 *   left there for the caller to report (`daemon-lock-race`), `"left"`;
 * - the path is already gone: `"missing"`.
 * Any other error is thrown for the caller to log as path + code. A process
 * that dies between the rename and the final unlink strands the renamed file;
 * `sweepStrandedStaleFiles` removes it once that process is gone.
 */
export async function unlinkIfStillStale(
  path: string,
  observed: { dev: number; ino: number; pid?: number }
): Promise<"unlinked" | "restored" | "left" | "missing"> {
  const renamed = `${path}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(path, renamed);
  } catch (error) {
    if (describeErrorKind(error) === "ENOENT") return "missing";
    throw error;
  }
  const taken = await lstat(renamed);
  let same = taken.dev === observed.dev && taken.ino === observed.ino;
  if (same && observed.pid !== undefined) {
    const content = await readFile(renamed, "utf-8").catch(() => undefined);
    if (content !== undefined) same = recordedPid(content) === observed.pid;
  }
  if (same) {
    await unlink(renamed);
    return "unlinked";
  }
  try {
    linkSync(renamed, path);
  } catch (error) {
    if (describeErrorKind(error) === "EEXIST") return "left";
    // No hard links on this filesystem: move it back by name instead
    // (Fallback Preservation: never strand the concurrent starter's file).
    renameSync(renamed, path);
    return "restored";
  }
  await unlink(renamed);
  return "restored";
}

/**
 * #4161 (rule 6): remove a lock judged dead, its sidecar first, never another
 * starter's. This daemon's own lock, or no answer: `unlinkIfStillStale`.
 */
async function removeStaleLock(
  judged: FileIdentity,
  pid?: number
): ReturnType<typeof unlinkIfStillStale> {
  const lockPath = configuration.daemonLockFile;
  const dropSidecar = (): void => removeDaemonLockSidecar(pid);
  if (!daemonLockIsMine()) {
    const outcome = removeFreeLockFile(lockPath, judged, dropSidecar);
    if (outcome !== "unasked") return outcome;
  }
  dropSidecar();
  const { dev, ino } = judged;
  return unlinkIfStillStale(lockPath, { dev, ino, pid });
}

/**
 * Issue #4196 (R6): remove `<file>.stale-<pid>-<hex>` files that a process
 * died holding (between `unlinkIfStillStale`'s rename and unlink). A state
 * file's renamed copy holds the controlToken, so it must not stay behind. Only
 * a dead renamer's file is removed: a live one may still restore it. Returns
 * "path (CODE)" for each one that could not be removed.
 */
export function sweepStrandedStaleFiles(): string[] {
  const problems: string[] = [];
  const dir = dirname(configuration.daemonStateFile);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const errorKind = describeErrorKind(error);
    return errorKind === "ENOENT" ? [] : [`${dir} (${errorKind})`];
  }
  const prefixes = [
    `${basename(configuration.daemonStateFile)}.stale-`,
    `${basename(configuration.daemonLockFile)}.stale-`,
  ];
  for (const name of names) {
    const prefix = prefixes.find(p => name.startsWith(p));
    if (!prefix) continue;
    const match = /^(\d+)-[0-9a-f]+$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || isProcessAlive(pid)) continue;
    const path = join(dir, name);
    try {
      unlinkSync(path);
    } catch (error) {
      const errorKind = describeErrorKind(error);
      if (errorKind !== "ENOENT") problems.push(`${path} (${errorKind})`);
    }
  }
  return problems;
}

type LockVerdict =
  | { kind: "absent" }
  | { kind: "delete"; identity: FileIdentity; pid?: number }
  | {
      kind: "keep";
      reason: DaemonFileKeptReason;
      pid?: number;
      errorKind?: string;
      detail?: string;
    };

/**
 * Issue #4155 (R8) / #4196 (R1): may the daemon lock file be deleted by this
 * process? A lock naming another LIVE process is never deleted (it may be a
 * successor daemon). An empty or unparseable lock is deleted only once it is
 * ≥10 s old, because `acquireDaemonLock` creates the file empty and writes the
 * pid afterwards — a fresh empty lock is a daemon mid-acquisition. A lock that
 * cannot be read or stat'ed for any reason but ENOENT is kept.
 */
function judgeLock(
  record?: unknown,
  lockAtRecordRead?: FileIdentity
): LockVerdict {
  const path = configuration.daemonLockFile;
  const id = readIdentity(path);
  if (id.kind === "missing") return { kind: "absent" };
  if (id.kind === "io-error") {
    return { kind: "keep", reason: "unreadable", errorKind: id.errorKind };
  }
  let content: string;
  try {
    content = readFileSync(path, "utf-8").trim();
  } catch (error) {
    const errorKind = describeErrorKind(error);
    if (errorKind === "ENOENT") return { kind: "absent" };
    return { kind: "keep", reason: "unreadable", errorKind };
  }
  const pid = Number(content);
  if (content.length > 0 && Number.isInteger(pid) && pid > 0) {
    // #4161 (R3, R7): judged by identity; only `dead` lets it go.
    const probed = probeDaemonLock(pid, id.identity, record, lockAtRecordRead);
    if (probed.verdict === "alive") {
      return { kind: "keep", reason: "live-owner", pid };
    }
    if (probed.verdict === "unknown") {
      return {
        kind: "keep",
        reason: "unverifiable",
        pid,
        detail: probed.reason,
      };
    }
    return { kind: "delete", identity: id.identity, pid };
  }
  return Date.now() - id.identity.mtimeMs >= EMPTY_LOCK_STALE_MS
    ? { kind: "delete", identity: id.identity }
    : { kind: "keep", reason: "fresh-empty-lock" };
}

/** The "kept" line for a file left in place: path + pid or code only. */
function keptNote(
  label: string,
  path: string,
  verdict: {
    reason: DaemonFileKeptReason;
    pid?: number;
    errorKind?: string;
    detail?: string;
  }
): string {
  switch (verdict.reason) {
    case "live-owner":
      return `${label} kept (left in place): ${path} names live pid ${verdict.pid}`;
    case "unreadable":
      return `${label} kept (left in place): ${path} is unreadable (${verdict.errorKind})`;
    case "fresh-empty-lock":
      return `${label} kept (left in place): ${path} is empty and under ${EMPTY_LOCK_STALE_MS / 1000} s old (a daemon mid-acquisition)`;
    case "re-created":
      return `${label} kept (left in place): ${path} was re-created by another process`;
    case "unverifiable":
      return `${label} kept (left in place): ${path} names pid ${verdict.pid}, which cannot be verified (${verdict.detail})`;
  }
}

/**
 * Clean up the daemon state file and lock file, and report what was done.
 *
 * Issue #4155 (R8): never delete a state or lock file that names another LIVE
 * process. Both callers used to delete unconditionally: a replaced daemon's
 * shutdown (run.ts cleanupAndShutdown) deleted its live successor's record and
 * lock, and the CLI stale cleanup (controlClient.ts) deleted a live daemon's
 * lock whenever the state file named a dead pid — letting a second daemon start.
 * Stale (dead / own pid) and garbage files are still cleaned.
 *
 * Issue #4196: a file that cannot be read (any error but ENOENT) is kept; every
 * stale unlink goes through `unlinkIfStillStale`; a lost race on the state
 * unlink never skips the lock; and the result says what actually happened.
 * The state record is read ONCE, up front, and stays in scope for the lock
 * branch (#4161 judges the lock with it, K2 D17 A(1)).
 */
export async function clearDaemonState(): Promise<ClearDaemonStateResult> {
  const result: ClearDaemonStateResult = {
    stateRemoved: false,
    lockRemoved: false,
    notes: [],
    raceLeft: [],
  };
  const keep = (
    verdict: { reason: DaemonFileKeptReason; pid?: number },
    note: string
  ): void => {
    result.notes.push(note);
    if (result.keptReason === undefined) {
      result.keptReason = verdict.reason;
      if (verdict.pid !== undefined) result.keptForPid = verdict.pid;
    }
  };
  const statePath = configuration.daemonStateFile;
  const lockPath = configuration.daemonLockFile;

  const removeStale = async (
    label: string,
    path: string,
    identity: FileIdentity,
    pid: number | undefined,
    setRemoved: (removed: boolean) => void
  ): Promise<void> => {
    try {
      const { dev, ino } = identity;
      const outcome = await (path === lockPath
        ? removeStaleLock(identity, pid)
        : unlinkIfStillStale(path, { dev, ino, pid }));
      if (outcome === "unlinked") setRemoved(true);
      if (outcome === "restored") {
        const verdict = { reason: "re-created" as const };
        keep(verdict, keptNote(label, path, verdict));
      }
      if (outcome === "left") result.raceLeft.push(path);
    } catch (error) {
      result.notes.push(
        `${label} could not be removed: ${path} (${describeErrorKind(error)})`
      );
    }
  };

  // The identity first, then the content: a record replaced in between is
  // judged with the old inode, so the unlink below restores it, never deletes it.
  const stateId = readIdentity(statePath);
  const stateRead: DaemonStateReadResult =
    stateId.kind === "missing"
      ? { kind: "missing" }
      : stateId.kind === "io-error"
        ? { kind: "io-error", errorKind: stateId.errorKind }
        : readDaemonStateResultSync();
  // #4161 (D17 A(1)): the lock's file identity in the same step as the record,
  // so the record lends the lock its identity only while the lock is unchanged.
  const lockAtRecordRead = readIdentity(lockPath);
  const statePid =
    stateRead.kind === "ok" &&
    stateRead.record !== null &&
    typeof stateRead.record === "object"
      ? (stateRead.record as { pid?: unknown }).pid
      : undefined;
  // #4161 (R3): a record naming a daemon that is alive OR cannot be verified
  // is kept; only `dead` is removed. Its own pid in its own namespace is dead
  // (R8), so a daemon's own shutdown still removes its record.
  const stateProbe =
    statePid !== undefined
      ? probeDaemonIdentity(
          stateRead.kind === "ok"
            ? (stateRead.record as RecordedIdentity)
            : { pid: statePid }
        )
      : undefined;

  if (stateRead.kind === "io-error") {
    const verdict = {
      reason: "unreadable" as const,
      errorKind: stateRead.errorKind,
    };
    keep(verdict, keptNote("Daemon state file", statePath, verdict));
  } else if (stateProbe !== undefined && stateProbe.verdict !== "dead") {
    const verdict =
      stateProbe.verdict === "alive"
        ? { reason: "live-owner" as const, pid: statePid as number }
        : {
            reason: "unverifiable" as const,
            pid: statePid as number,
            detail: stateProbe.reason,
          };
    keep(verdict, keptNote("Daemon state file", statePath, verdict));
  } else if (stateRead.kind !== "missing" && stateId.kind === "ok") {
    await removeStale(
      "Daemon state file",
      statePath,
      stateId.identity,
      typeof statePid === "number" ? statePid : undefined,
      removed => {
        result.stateRemoved = removed;
      }
    );
  }

  const lock = judgeLock(
    stateRead.kind === "ok" ? stateRead.record : undefined,
    lockAtRecordRead.kind === "ok" ? lockAtRecordRead.identity : undefined
  );
  if (lock.kind === "keep") {
    keep(lock, keptNote("Daemon lock file", lockPath, lock));
  } else if (lock.kind === "delete") {
    await removeStale(
      "Daemon lock file",
      lockPath,
      lock.identity,
      lock.pid,
      removed => {
        result.lockRemoved = removed;
      }
    );
  }

  for (const problem of sweepStrandedStaleFiles()) {
    result.notes.push(`Could not remove a stranded stale file: ${problem}`);
  }
  return result;
}

/**
 * Acquire an exclusive lock file for the daemon.
 * The lock file proves the daemon is running and prevents multiple instances.
 * Returns the file handle to hold for the daemon's lifetime, or null if locked.
 *
 * Issue #4196 (R6): a stale lock (dead pid) is removed with `removeStaleLock`,
 * so a starter never deletes the fresh lock a concurrent starter just created. `reporter` (the daemon passes its logger; this module
 * cannot import it) hears what this function cannot fix: a third starter took
 * the path (two daemons may each hold a lock now), and a lock or stranded
 * stale file it cannot read or remove. Path and code only; without a reporter
 * these lines go to the console.
 *
 * #4161: the daemon holds the kernel's lock on this file while it lives, from
 * before the pid is written, so a lock that names one is held.
 */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200,
  reporter?: DaemonFileRaceReporter
): Promise<FileHandle | null> {
  const lockPath = configuration.daemonLockFile;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let fileHandle: FileHandle | undefined;
    try {
      // 'wx' ensures we only create if it doesn't exist (atomic lock acquisition)
      fileHandle = await open(lockPath, "wx");
      const notHeld = holdLockFile(fileHandle.fd);
      if (notHeld !== undefined && process.platform === "linux") {
        warnLockProblem(
          reporter,
          `Daemon lock not held by the kernel: ${lockPath} (${notHeld}); a start in another pid namespace cannot tell whether this daemon lives`
        );
      }
      // The pid, fsynced, then the #4161 identity sidecar (temp, fsync,
      // rename): a power cut must not leave a lock with neither (Lead PM).
      await fileHandle.writeFile(String(process.pid));
      await fileHandle.sync();
      // The sidecar is bound to this lock file (F1): its fstat, after the body.
      const sidecarError = await fileHandle.stat().then(
        st => writeDaemonLockSidecar(st, notHeld === undefined),
        (error: unknown) => describeErrorKind(error)
      );
      if (sidecarError !== undefined) {
        warnLockProblem(
          reporter,
          `Daemon lock identity sidecar not written: ${daemonLockIdPath()} (${sidecarError})`
        );
      }
      heldDaemonLock = fileHandle;
      for (const problem of sweepStrandedStaleFiles()) {
        warnLockProblem(
          reporter,
          `Could not remove a stranded stale daemon file: ${problem}`
        );
      }
      return fileHandle;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        // Lock file exists, check if process is still running
        const id = readIdentity(lockPath);
        try {
          const lockPid = readFileSync(lockPath, "utf-8").trim();
          if (id.kind === "ok" && lockPid && !isNaN(Number(lockPid))) {
            // #4161 (R7, NEW-4161-1): judged by identity, the state record
            // lending its identity while the lock is unchanged, else the
            // sidecar. This process's own pid in its own namespace is stale.
            const record = readDaemonStateResultSync();
            const lockNow = readIdentity(lockPath);
            const probed = probeDaemonLock(
              Number(lockPid),
              lockNow.kind === "ok" ? lockNow.identity : id.identity,
              record.kind === "ok" ? record.record : undefined,
              lockNow.kind === "ok" ? id.identity : undefined
            );
            if (probed.verdict === "unknown" && attempt === maxAttempts) {
              warnLockProblem(
                reporter,
                `Daemon lock file kept: ${lockPath} names pid ${lockPid}, which cannot be verified (${probed.reason})`
              );
            }
            if (probed.verdict === "dead") {
              // Not running: try again, at once unless another starter has it.
              const outcome = await removeStaleLock(
                id.identity,
                Number(lockPid)
              );
              if (outcome === "left") reportLockRace(reporter, lockPath);
              if (outcome !== "restored") continue;
            }
          }
        } catch (readError) {
          // Gone already (a concurrent starter) is normal; anything else is
          // logged as path + code; the lock is never treated as deletable.
          const errorKind = describeErrorKind(readError);
          if (errorKind !== "ENOENT") {
            warnLockProblem(
              reporter,
              `Daemon lock file unreadable or not removable: ${lockPath} (${errorKind})`
            );
          }
        }
      } else {
        // #4161 (E2): a disk fault, not another daemon: leave no half-made lock.
        if (fileHandle !== undefined) await dropHalfMadeLock(fileHandle);
        if (attempt === maxAttempts) {
          warnLockProblem(
            reporter,
            `Daemon lock not acquired: ${lockPath} (${describeErrorKind(error)})`
          );
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/** Remove the lock file this handle just created, if it is still there; close. */
async function dropHalfMadeLock(fileHandle: FileHandle): Promise<void> {
  // Best effort at each step: the caller reports the fault that matters.
  const own = await fileHandle.stat().catch(() => undefined);
  const path = configuration.daemonLockFile;
  if (own) await unlinkIfStillStale(path, own).catch(() => undefined);
  await fileHandle.close().catch(() => undefined);
}

/**
 * Release daemon lock by deleting the lock file and closing its handle, and
 * report what was done (#4196 R2). The lock it judges names this daemon, so no
 * other starter can re-create it before the unlink (the file must be gone first
 * under `O_EXCL`): a plain unlink is enough here. The handle, with the kernel's
 * lock, goes last (#4161), so no start finds this file there and free.
 */
export async function releaseDaemonLock(
  lockHandle: FileHandle
): Promise<ReleaseDaemonLockResult> {
  const result: ReleaseDaemonLockResult = { lockRemoved: false, notes: [] };

  // Issue #4155 (R8): the handle's inode may already have been unlinked and the
  // path re-created by a successor daemon — never delete a lock naming it.
  const lockPath = configuration.daemonLockFile;
  const lock = judgeLock();
  if (lock.kind === "keep") {
    if (lock.pid !== undefined) result.keptForPid = lock.pid;
    result.notes.push(keptNote("Daemon lock file", lockPath, lock));
  } else if (lock.kind === "delete") {
    removeDaemonLockSidecar(lock.pid);
    try {
      await unlink(lockPath);
      result.lockRemoved = true;
    } catch (error) {
      const errorKind = describeErrorKind(error);
      if (errorKind !== "ENOENT") {
        result.notes.push(
          `Daemon lock file could not be removed: ${lockPath} (${errorKind})`
        );
      }
    }
  }
  if (heldDaemonLock === lockHandle) heldDaemonLock = null;
  try {
    await lockHandle.close();
  } catch {
    // The handle may already be closed; the file decision above is what counts.
  }
  return result;
}
