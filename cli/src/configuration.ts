// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Global configuration for HAPI CLI
 *
 * Centralizes all configuration including environment variables and paths
 * Environment files should be loaded using Node's --env-file flag
 */

import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountConfigsSharedFromEnvValue } from "@hapi/protocol/accountConfigLayout";
import { getCliArgs } from "@/utils/cliArgs";
import { DEFAULT_TMUX_SESSION_NAME } from "@/tmux/types";

/**
 * Issue #1643: resolve the per-account isolated-config base dir AND whether the
 * machine-global SHARED layout is active, from env + this instance's HAPI_HOME.
 *
 * DEFAULT (shared): `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs` —
 * ONE dir per account OUTSIDE every per-instance HAPI_HOME (collapses the #1635
 * multi-rotator race to one structural owner). KILL-SWITCH (R5):
 * `HAPI_ACCOUNT_CONFIG_SHARED` ∈ {0,false,no,off} (case-insensitive — falsy-parse
 * mirrors HAPI_ACCOUNT_CONFIG_ISOLATION) reverts to the exact legacy per-instance
 * `<HAPI_HOME>/account-configs` path WITHOUT disabling isolation.
 *
 * Extracted as a pure function so the default-path + kill-switch logic is
 * unit-testable without re-instantiating the {@link Configuration} singleton
 * (whose constructor reads `process.env` once at module load).
 */
export function resolveAccountConfigsDir(opts: {
  happyHomeDir: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): { dir: string; shared: boolean } {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  // #7251 R5: the one parser the server's sign-in also uses.
  const shared = accountConfigsSharedFromEnvValue(
    env.HAPI_ACCOUNT_CONFIG_SHARED
  );
  if (shared) {
    const xdgConfigBase = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    return {
      dir: join(xdgConfigBase, "hapimatic", "account-configs"),
      shared: true,
    };
  }
  return { dir: join(opts.happyHomeDir, "account-configs"), shared: false };
}

/**
 * Issue #1724: resolve the tmux remote-launcher socket/session name.
 *
 * Derives the remote name from the (already per-instance) local socket name by
 * appending `-remote`, so prod / dev / every worktree get a DISTINCT `tmux -L`
 * server rather than all sharing one global `hapimatic-remote` server. A single
 * shared remote server hosts every instance's `claude` panes in ONE OS process,
 * which is cgroup-captured by whichever instance's daemon started it (the #1724
 * cross-instance wedge); per-instance servers each live in their own cgroup.
 *
 * The default is byte-identical to the historical constant: with the default
 * local name `"hapimatic"`, this returns `"hapimatic-remote"`. An explicit
 * `HAPI_TMUX_REMOTE_SESSION_NAME` override is honored verbatim.
 *
 * The `-remote` suffix is a contract shared with `scripts/hapi-worktree.sh`
 * (whose `stop_instance` kills `hapimatic-wt-<port>-remote` to empty the daemon
 * cgroup) — keep the two in sync.
 *
 * Extracted as a pure function (mirrors {@link resolveAccountConfigsDir}) so the
 * derivation is unit-testable without re-instantiating the {@link Configuration}
 * singleton.
 */
export function resolveTmuxRemoteSessionName(opts: {
  localSessionName: string;
  envOverride?: string;
}): string {
  return opts.envOverride || `${opts.localSessionName}-remote`;
}

/**
 * Issue #4679: parse a millisecond env knob that accepts `0`. A finite value
 * ≥ 0 wins; unset, non-numeric, or negative keeps `fallback`.
 */
export function parseNonNegativeMsEnv(
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

class Configuration {
  public readonly serverUrl: string;
  private _cliApiToken: string;
  public readonly isDaemonProcess: boolean;

  // Directories and paths (from persistence)
  public readonly happyHomeDir: string;
  public readonly logsDir: string;
  public readonly accountsDir: string;
  public readonly accountConfigsDir: string;
  /**
   * Issue #1643: true when {@link accountConfigsDir} is the machine-global
   * SHARED base (the default), false when the `HAPI_ACCOUNT_CONFIG_SHARED`
   * kill-switch reverts it to the per-instance `<HAPI_HOME>/account-configs`
   * layout. Consumers that must behave differently across the two layouts —
   * notably `legacyConfigDirMigration`, which only migrates INTO a shared dir —
   * read this flag rather than re-parsing the env var.
   */
  public readonly accountConfigsShared: boolean;
  public readonly settingsFile: string;
  public readonly privateKeyFile: string;
  public readonly daemonStateFile: string;
  public readonly daemonLockFile: string;

  /**
   * Issue #1644: cross-machine rotation-lease feature gate (HAPI_ROTATION_LEASE).
   * Default OFF for the first ship (KD-F) — flip ON after the rp1↔sl7 soak. When
   * off, the daemon's rotationLeaseClient makes ZERO HTTP calls and rotation is
   * byte-equivalent to #1635 (R6).
   */
  public readonly rotationLeaseEnabled: boolean;

  /**
   * Issue #5021: release the rotation lease when each lease-gated rotation
   * completes (HAPI_ROTATION_LEASE_RELEASE_AFTER_ROTATION), so the lease covers
   * only the rotation critical section and another node's idle backstop can
   * rotate its own copy of the account; an account whose chain #3784 has proven
   * independent skips the lease entirely. Default ON (inverted parse, mirroring
   * {@link idleRotateAnywayEnabled}). Set to a falsy value ({0,false,no,off},
   * case-insensitive) to restore the #1644 standing lease (KD-D) exactly, with
   * no redeploy. Has no effect while {@link rotationLeaseEnabled} is off.
   */
  public readonly rotationLeaseReleaseAfterRotation: boolean;

  /**
   * Issue #1806: idle non-host token-refresh backstop gate (HAPI_IDLE_REFRESH).
   * Default ON — it is the fix for the idle-decay incident (an idle non-host
   * isolated account has no rotator: the scheduler defers it to native, native
   * only rotates while a live session runs). Set to a falsy value
   * ({0,false,no,off}, case-insensitive) for an instant kill-switch with NO
   * redeploy. The daemon's 60s maintenance loop calls
   * {@link TokenRefreshService.refreshIdleIsolatedAccounts} only when this is true.
   * Issue #4423: the switch gates the backstop's ROTATION only — the stale-flag
   * clear ({@link TokenRefreshService.clearStaleUnrefreshableFlags}) runs on
   * every daemon regardless; it is also how a dev daemon opts out of the
   * machine-rotator role (its permanent drop-in sets it off).
   */
  public readonly idleRefreshEnabled: boolean;

  /**
   * Issue #3541: rotate-anyway sub-path gate for the idle-refresh backstop
   * (HAPI_IDLE_ROTATE_ANYWAY). When ON, a near-expiry isolated account with a
   * LOCALLY-bound, non-inferring, heartbeating session is rotated (and its bound
   * session restarted via `restartBoundSessions`) instead of being left to decay
   * to expiry by the #1645 P-REVOKE guard — the fix for the live-but-idle
   * deadlock. Default ON (inverted parse, mirroring {@link idleRefreshEnabled}):
   * it is the fix for an active production incident (a 57-min P-REVOKE deadlock
   * that killed a work account's token). Set to a falsy value
   * ({0,false,no,off}, case-insensitive) for an instant kill-switch with NO
   * redeploy — the backstop falls back to the pre-#3541 P-REVOKE skip. Nested
   * under {@link idleRefreshEnabled}: HAPI_IDLE_REFRESH=off disables the whole
   * backstop (including this sub-path). Passed to the service as the
   * `rotateBoundAtExpiry` option; the SERVICE-level default stays `false` so an
   * unconfigured service (tests / no daemon) is byte-equivalent to pre-#3541.
   */
  public readonly idleRotateAnywayEnabled: boolean;

  /**
   * Issue #3784 + #6997: cross-node chain-independence rotation kill-switch
   * (HAPI_IDLE_ROTATE_REMOTE_INDEPENDENT). When ON, the idle-refresh backstop's
   * MIXED (local AND remote) near-expiry case may rotate THIS node's own chain +
   * restart its own idle sessions, and its REMOTE-ONLY case (held only on
   * another node) may rotate this node's own chain, restarting nothing, once
   * {@link TokenRefreshService} proves this node's refresh-token chain is a
   * DISTINCT grant from every remote holder's, instead of the unconditional
   * P-REVOKE skip. Default **ON** since #6997 PR 2 (inverted parse, mirroring
   * {@link idleRefreshEnabled}); `0`/`false`/`no`/`off` restores the pre-#3784
   * skip. Read by the daemon only.
   */
  public readonly idleRotateWhenRemoteIndependentEnabled: boolean;

  /**
   * Issue #4679: rotation lead for LOCALLY-bound accounts, in ms
   * (HAPI_BOUND_ROTATION_LEAD_MS, default 1_800_000 = 30 min). From this long
   * before access-token expiry, the token-refresh service rotates a
   * locally-bound account at the first maintenance pass where none of its local
   * sessions is busy, instead of waiting for the 5-minute buffer, where a busy
   * session's in-flight work is cut off. `0` (or any value at or below the
   * buffer) restores the pre-#4679 buffer-only timing with no redeploy; a
   * non-numeric or negative value falls back to the default.
   */
  public readonly boundRotationLeadMs: number;

  /**
   * Issue #4679: how long a post-rotation restart may stay deferred by a busy
   * session before the daemon forces it, in ms
   * (HAPI_TOKEN_RESTART_FORCE_AFTER_MS, default 600_000 = 10 min). After a
   * rotation the session's token is revoked, so its turn cannot complete; the
   * ceiling also covers a frozen `thinking:true` session or a stuck background
   * count. `0` disables forcing (the restart then waits for idle indefinitely);
   * a non-numeric or negative value falls back to the default.
   */
  public readonly tokenRestartForceAfterMs: number;

  /**
   * Issue #1734: OmniBox sandbox kill-switch (HAPI_OMNIBOX_SANDBOX). Default
   * **OFF** (KD-5) — ship gated; flip ON only after the runbook validation. When
   * OFF, behavior is **byte-identical** to pre-#1734: no agent-env secret strip
   * ({@link buildLauncherEnv} / SDK spawn env), no egress broker started, no
   * `HTTPS_PROXY`/`NO_PROXY` injected. Truthy-enable (mirror
   * {@link rotationLeaseEnabled}), NOT inverted — an absent/unset env keeps the
   * sandbox OFF so existing sessions are unaffected until explicitly enabled.
   *
   * The switch is forwarded into the tmux-persisted worker by `buildSandboxEnv()`
   * (`daemon/tmuxSpawnAdapter.ts`) — the worker inherits the FROZEN tmux-server
   * env, not the daemon env (#1575), so the forward is required for the switch to
   * engage inside a persisted worker.
   */
  public readonly omniboxSandboxEnabled: boolean;

  /**
   * Issue #3748 (Sub H): Tier-0 capability-catalog injection kill-switch
   * (`HAPI_CAPABILITY_TIER0`). Default **ON** — the MIRROR IMAGE of
   * {@link omniboxSandboxEnabled}, which is truthy-enable / default-OFF. Here an
   * absent/unset env leaves Tier-0 injection ENABLED; only `0`/`false`/`no`
   * disables it, restoring pre-H prompts byte-for-byte from
   * `LEGACY_BASE_SYSTEM_PROMPT` (Claude) / the folded-out block (every harness).
   * Do NOT "fix" the inverted default to match the omnibox precedent — the
   * inversion is deliberate (R8).
   *
   * Forwarded into the tmux-persisted Claude worker by `buildSandboxEnv()`
   * (`daemon/tmuxSpawnAdapter.ts`) exactly as `HAPI_OMNIBOX_SANDBOX` is — the
   * worker inherits the FROZEN tmux-server env, not the daemon env (#1575).
   */
  public readonly capabilityTier0Enabled: boolean;

  /**
   * Issue #6219: the docs pointer's own off switch (`HAPI_DOCS_POINTER`),
   * independent of {@link capabilityTier0Enabled}: the pointer is appended with
   * or without Tier-0, so turning Tier-0 off leaves it on. Default **ON**, parsed
   * the same inverted way: only `0`/`false`/`no` disables it, and every harness
   * then starts without the pointer (`utils/hapimaticDocsPointer.ts`). Forwarded
   * into the tmux-persisted worker by `buildSandboxEnv()` exactly as
   * `HAPI_CAPABILITY_TIER0` is (#1575).
   */
  public readonly docsPointerEnabled: boolean;

  // tmux session persistence configuration
  public readonly tmuxPersistenceEnabled: boolean;
  public readonly tmuxSessionName: string;
  /**
   * Session name for the tmux remote launcher (issue #1310). Distinct from
   * `tmuxSessionName` to isolate the remote-mode tmux server from the
   * existing local-mode persistence server. Without this isolation, orphan
   * scans in `claudeTmuxLauncher` / `tmuxSpawnAdapter` would touch
   * remote-launcher windows, and the reaper (deferred sibling) would touch
   * local-mode windows. Architect Q5.
   *
   * Issue #1724: derived PER-INSTANCE from `tmuxSessionName` (via
   * {@link resolveTmuxRemoteSessionName} — `${tmuxSessionName}-remote`) so prod /
   * dev / every worktree get their OWN remote tmux server instead of all sharing
   * one global `hapimatic-remote` process (the shared server caused
   * cross-instance cgroup capture). The default stays `hapimatic-remote`
   * (byte-identical), and an explicit `HAPI_TMUX_REMOTE_SESSION_NAME` still wins.
   */
  public readonly tmuxRemoteSessionName: string;

  constructor() {
    // Server configuration
    this.serverUrl = process.env.HAPI_SERVER_URL || "http://localhost:3006";
    this._cliApiToken = process.env.CLI_API_TOKEN || "";

    // Check if we're running as daemon based on process args
    const args = getCliArgs();
    this.isDaemonProcess =
      args.length >= 2 && args[0] === "daemon" && args[1] === "start-sync";

    // Directory configuration - Priority: HAPI_HOME env > default home dir
    if (process.env.HAPI_HOME) {
      // Expand ~ to home directory if present
      const expandedPath = process.env.HAPI_HOME.replace(/^~/, homedir());
      this.happyHomeDir = expandedPath;
    } else {
      this.happyHomeDir = join(homedir(), ".hapi");
    }

    this.logsDir = join(this.happyHomeDir, "logs");
    // Per-instance accounts directory (issue #1447). Inherits prod/dev/worktree
    // isolation from happyHomeDir (HAPI_HOME) for free — mirrors logsDir. The
    // dir is created lazily by AccountStore at mode 0700, not here.
    this.accountsDir = join(this.happyHomeDir, "accounts");
    // Per-account isolated config dirs (issue #1551). Each non-host bound session
    // spawns native `claude` with CLAUDE_CONFIG_DIR=<accountConfigsDir>/<uuid>, so
    // native Claude Code owns and rotates that account's OAuth token in isolation
    // (the #1546 Path A true-fix). Per-account dirs are created lazily at mode 0700
    // by seedAccountConfigDir / snapshot recovery — never here.
    //
    // Issue #1643 — DEFAULT is now a MACHINE-GLOBAL SHARED base, ONE dir per
    // account OUTSIDE every per-instance HAPI_HOME, shared by prod/dev/all
    // worktrees. This collapses the N per-instance isolated dirs (each holding a
    // copy for the SAME server-side refresh-token family — the #1635 multi-rotator
    // race) down to a single structural owner, mirroring how the host ~/.claude dir
    // already serves multiple concurrent native sessions. Location:
    // `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs` (XDG-respecting; the
    // server already uses ~/.config/systemd, so the convention is not net-new).
    //
    // KILL-SWITCH (R5): `HAPI_ACCOUNT_CONFIG_SHARED` ∈ {0,false,no,off}
    // (case-insensitive — falsy-parse mirrors HAPI_ACCOUNT_CONFIG_ISOLATION in
    // accountTokenInjection.ts) reverts to the exact legacy per-instance
    // `<HAPI_HOME>/account-configs` path WITHOUT disabling isolation. Because the
    // spawn worker inherits the persistent tmux server's env (not the daemon's),
    // the daemon forwards this var into the worker spawn env (#1575 pattern —
    // tmuxSpawnAdapter `buildAccountConfigIsolationEnv`).
    const acctCfg = resolveAccountConfigsDir({
      happyHomeDir: this.happyHomeDir,
    });
    this.accountConfigsShared = acctCfg.shared;
    this.accountConfigsDir = acctCfg.dir;
    this.settingsFile = join(this.happyHomeDir, "settings.json");
    this.privateKeyFile = join(this.happyHomeDir, "access.key");
    this.daemonStateFile = join(this.happyHomeDir, "daemon.state.json");
    this.daemonLockFile = join(this.happyHomeDir, "daemon.state.json.lock");

    // Issue #1644: cross-machine rotation-lease feature gate (default OFF — KD-F).
    this.rotationLeaseEnabled = ["true", "1", "yes"].includes(
      process.env.HAPI_ROTATION_LEASE?.toLowerCase() || ""
    );

    // Issue #5021: release-after-rotation lease lifetime (default ON). Inverted
    // parse mirroring idleRotateAnywayEnabled: enabled UNLESS explicitly falsy,
    // so HAPI_ROTATION_LEASE_RELEASE_AFTER_ROTATION={0,false,no,off} restores
    // the #1644 standing lease with no redeploy.
    this.rotationLeaseReleaseAfterRotation = ![
      "false",
      "0",
      "no",
      "off",
    ].includes(
      process.env.HAPI_ROTATION_LEASE_RELEASE_AFTER_ROTATION?.toLowerCase() ||
        ""
    );

    // Issue #1806: idle-refresh backstop gate (default ON — it is the fix).
    // Inverted parse vs rotationLeaseEnabled: enabled UNLESS explicitly set to a
    // falsy value, so a bare/unset env keeps the backstop running (instant
    // kill-switch via HAPI_IDLE_REFRESH={0,false,no,off}, no redeploy).
    this.idleRefreshEnabled = !["false", "0", "no", "off"].includes(
      process.env.HAPI_IDLE_REFRESH?.toLowerCase() || ""
    );

    // Issue #3541: rotate-anyway sub-path gate (default ON — it is the fix for
    // the live-but-idle P-REVOKE deadlock). Inverted parse mirroring
    // idleRefreshEnabled: enabled UNLESS explicitly set falsy, so a bare/unset
    // env keeps the fix on (instant kill-switch via
    // HAPI_IDLE_ROTATE_ANYWAY={0,false,no,off}, no redeploy).
    this.idleRotateAnywayEnabled = !["false", "0", "no", "off"].includes(
      process.env.HAPI_IDLE_ROTATE_ANYWAY?.toLowerCase() || ""
    );

    // Issue #3784 + #6997: cross-node chain-independence rotation, for the
    // MIXED and the REMOTE-ONLY case. PR 1 shipped it truthy-enable (OFF when
    // unset), with RP1 and MS1 as the canary; its soak passed (2026-11-28), so
    // PR 2 (Matt's D1 = R1) inverts the parse, mirroring idleRefreshEnabled: ON
    // unless explicitly set falsy, so a bare/unset env turns it on and
    // HAPI_IDLE_ROTATE_REMOTE_INDEPENDENT={0,false,no,off} is the kill switch (no
    // redeploy; a daemon restart applies it). ON means a proven MIXED account
    // rotates this node's chain and RESTARTS this node's idle bound sessions (a
    // visible restart; the daemon's startup line says so).
    this.idleRotateWhenRemoteIndependentEnabled = ![
      "false",
      "0",
      "no",
      "off",
    ].includes(
      process.env.HAPI_IDLE_ROTATE_REMOTE_INDEPENDENT?.toLowerCase() || ""
    );

    // Issue #4679: busy-session-safe rotation knobs (read once, here).
    this.boundRotationLeadMs = parseNonNegativeMsEnv(
      process.env.HAPI_BOUND_ROTATION_LEAD_MS,
      30 * 60 * 1000
    );
    this.tokenRestartForceAfterMs = parseNonNegativeMsEnv(
      process.env.HAPI_TOKEN_RESTART_FORCE_AFTER_MS,
      10 * 60 * 1000
    );

    // Issue #1734: OmniBox sandbox kill-switch (default OFF — KD-5). Ship gated;
    // flip ON after the runbook validation. Truthy-enable (mirror
    // rotationLeaseEnabled), NOT inverted — an absent/unset env keeps the sandbox
    // OFF so existing sessions are byte-identical to pre-#1734 until enabled.
    this.omniboxSandboxEnabled = ["true", "1", "yes"].includes(
      process.env.HAPI_OMNIBOX_SANDBOX?.toLowerCase() || ""
    );

    // Issue #3748 (Sub H): Tier-0 injection kill-switch (default ON). INVERTED
    // vs the omnibox precedent above — an absent/unset env keeps Tier-0 ENABLED;
    // only `0`/`false`/`no` disables it (R8 byte-for-byte restore). Do NOT
    // "normalize" this to truthy-enable.
    this.capabilityTier0Enabled = !["false", "0", "no"].includes(
      process.env.HAPI_CAPABILITY_TIER0?.toLowerCase() || ""
    );

    // Issue #6219: the docs pointer's off switch, parsed like the Tier-0 one
    // above (default ON; only `0`/`false`/`no` disables it).
    this.docsPointerEnabled = !["false", "0", "no"].includes(
      process.env.HAPI_DOCS_POINTER?.toLowerCase() || ""
    );

    // tmux session persistence - enabled via environment variable
    this.tmuxPersistenceEnabled = ["true", "1", "yes"].includes(
      process.env.HAPI_TMUX_PERSISTENCE?.toLowerCase() || ""
    );
    this.tmuxSessionName =
      process.env.HAPI_TMUX_SESSION_NAME || DEFAULT_TMUX_SESSION_NAME;
    this.tmuxRemoteSessionName = resolveTmuxRemoteSessionName({
      localSessionName: this.tmuxSessionName,
      envOverride: process.env.HAPI_TMUX_REMOTE_SESSION_NAME,
    });

    if (!existsSync(this.happyHomeDir)) {
      mkdirSync(this.happyHomeDir, { recursive: true });
    }
    // Ensure directories exist
    makeLogsFolder(this.logsDir);
  }

  get cliApiToken(): string {
    return this._cliApiToken;
  }

  _setCliApiToken(token: string): void {
    this._cliApiToken = token;
  }
}

/**
 * Make the logs folder. Something else at its place, a link that leads nowhere or a file,
 * ends no start (#7627): it is left alone and named once, and this run writes no log file.
 * A missing right or a full disk is thrown, as ever.
 */
function makeLogsFolder(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
  } catch (error) {
    const there = lstatSync(path, { throwIfNoEntry: false });
    const { code } = error as NodeJS.ErrnoException;
    if (there === undefined && code !== "EEXIST") throw error;
    if (there?.isDirectory()) return;
    console.error(
      `[CONFIG] ${path} is no folder, or a link that leads to none; left alone. This run writes no log file.`
    );
  }
}

export const configuration: Configuration = new Configuration();
