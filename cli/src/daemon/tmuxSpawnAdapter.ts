// SPDX-License-Identifier: AGPL-3.0-only
/* eslint-disable max-lines -- Grandfathered god-file (Epic 0, #2077); decomposition verdict tracked in claudedocs/architecture-hotspot-review.md. */
/**
 * tmux Spawn Adapter for Daemon
 *
 * Spawns Claude sessions in tmux windows (via TmuxManager) within the daemon's
 * spawnSession flow, instead of as direct child processes.
 */

import fs from "fs/promises";
import { realpathSync } from "fs";
import os from "os";
import {
  join,
  resolve as resolvePath,
  relative,
  sep,
  dirname,
  isAbsolute,
} from "path";

import { configuration } from "@/configuration";
import { TmuxManager } from "@/tmux";
import {
  TMUX_REMOTE_WINDOW_PREFIX,
  TMUX_ARCHIVE_USER_OPTION,
} from "@/tmux/types";
import type { TmuxWindow } from "@/tmux/types";
import {
  describeOwnershipFailure,
  reaperWindowTarget,
  remoteLauncherWindowTarget,
  resolveOwnedWindow,
  spawnedWindowTarget,
} from "@/tmux/windowOwnership";
import type {
  OwnedWindowTarget,
  OwnershipResult,
} from "@/tmux/windowOwnership";
import { readWindowState } from "@/tmux/ownWindowState";
import { isTmuxNameOf } from "@/tmux/tmuxArgEscape";
import { sessionRunsBelowTmux } from "@/tmux/sessionProcess";
import { createSessionStore } from "@/sessionPersistence";
import type { PersistedSession } from "@/sessionPersistence";
import { generateSessionId, generateShortId } from "@/utils/id";
import { shellEscape } from "@/utils/shellEscape";
import { logger } from "@/ui/logger";
import { isProcessAlive } from "@/utils/process";
import { killProcessTree } from "@/utils/processTree";
import { getProjectPath } from "@/claude/utils/path";
import { buildSystemPrompt } from "@/claude/utils/systemPrompt";
import { getDefaultClaudeCodePath } from "@/claude/sdk/utils";
import { MAX_RETRY_BUDGET } from "@/claude/claudeTmuxRemoteLauncher";
import {
  buildTmuxEnvFileCommand,
  isInheritedOwnWindow,
  UNKNOWN_MODEL_WINDOW_BACKSTOP_ENV,
  UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV,
} from "@/claude/launcherShared";
import { ACCOUNT_DIALOG_ENV } from "@/claude/testInstanceConfigDir";
import {
  TMUX_READ_TIMEOUT_MS,
  buildPaneEnvFilter,
  describeTmuxFailure,
  isAbsentTmuxSessionError,
  type PaneState,
} from "@/tmux/TmuxManager";
import {
  buildSessionScopeSnippet,
  instanceSliceFor,
  probeSliceProvisionedCached,
  resolveSessionMemoryCeilingPct,
  resolveSessionSliceConfig,
  resolveSessionTaskLimit,
  sessionMemoryCeiling,
  TASKS_SLICE,
  type SliceProbe,
} from "@/tmux/sessionSlice";
import { isTenantVm } from "@/accounts/tenantMode";
import {
  placeHasMemoryLimit,
  resolveSessionSliceLimit,
  type SessionSliceLimit,
} from "./sessionCapacity";
import { getActiveEgressBrokerPort } from "@/sandbox/egressBroker";
import { buildCodexCommand } from "@/extensions/agent-codex/codex/codexTmuxLauncher";
import {
  CLAUDE_AUTO_COMPACT_WINDOW_ENV,
  CLAUDE_DISABLE_1M_CONTEXT_ENV,
  HAPI_MODEL_WINDOW_PLAN_ENV,
  resolveHarnessManifest,
  resolveHostJailAxis,
  type AgentFlavor,
} from "@hapi/protocol";
import { SIGN_IN_MARKER_FILE } from "@hapi/protocol/accounts";
import { HAPI_INSTANCE_KIND_ENV } from "@hapi/protocol/instanceKind";
import {
  NotOwnPlaceError,
  openOwnFolder,
  removeOwnEntryInTurns,
} from "@hapi/protocol/ownFolder";
import { PENDING_WRITE_BACK_FILE } from "@/accounts/accountConfigDir";
import { nodeAccountFoldersOffLimits } from "@/utils/testInstanceProcess";

// K1 (#4218): `windowOwnedBy` is DEFINED in windowOwnership.ts (one definition)
// and re-exported here so #4038 / #4080 keep the pinned import path.
export { windowOwnedBy } from "@/tmux/windowOwnership";

export interface TmuxSpawnOptions {
  /** Working directory for the session */
  directory: string;

  /**
   * Agent type. #1082 widened tmux persistence to Codex (Tier 2). The union
   * also admits gemini/opencode so the R7 runtime guard in spawnSessionInTmux
   * can reject them with a STRUCTURED error rather than a throw — the daemon's
   * gate at sessionSpawner.ts:742 already routes non-claude/codex to the
   * direct-spawn path, so this is defense-in-depth.
   */
  agent?: "claude" | "codex" | "gemini" | "opencode";

  /** Enable YOLO mode. Omitted = NOT YOLO (#6218). */
  yolo?: boolean;

  /** Issue #6218: the starting permission mode (a non-default, non-YOLO mode of
   *  a harness with runtime modes), threaded as --hapi-permission-mode. */
  permissionMode?: string;

  /** Issue #1633: launch the claude child with --safe-mode (scaffolding disabled) */
  safeMode?: boolean;

  /** Issue #1633: explicit model mode ("sonnet" | "opus" | "fable") — threaded
   *  as --hapi-model-mode so a model-switch respawn preserves the selection */
  modelMode?: string;

  /** Issue #2456: reasoning-effort level — threaded as --hapi-effort so a
   *  model/effort-switch respawn preserves the selection. */
  effort?: string;

  /** Issue #6070: the pre-fit node default effort this session follows —
   *  threaded as --hapi-node-default-effort so runClaude records
   *  metadata.nodeDefaultEffort. Absent for an explicit (body) effort. */
  nodeDefaultEffort?: string;

  /** Issue #2456: a specific pinned raw Claude model id ("More models") —
   *  threaded as --hapi-raw-model; takes precedence over modelMode. */
  rawModel?: string;

  /** Issue #2155: role-scoped `@`-include profile — threaded as
   *  --hapi-session-role so runClaude merges the role's claudeMdExcludes into
   *  the hook-settings file, AND injected as HAPI_SESSION_ROLE for in-session
   *  telemetry. Typed as string (mirrors modelMode) — validated upstream by
   *  SessionRoleSchema. */
  sessionRole?: string;

  /** Issue #2626 (D): per-session output style name ("default" | "Explanatory"
   *  | "Learning" or a custom style) — threaded as --hapi-output-style so
   *  runClaude injects it into the generated --settings file (the choke point
   *  every launcher delivers) and a model/account-switch respawn preserves it. */
  outputStyle?: string;

  /** Issue #6171: the encoded `--hapi-mcp-set` JSON (`encodeMcpSetLaunchArg`). */
  mcpSetArg?: string;

  /** Issue #6458: the owning server's Pins gate (see SpawnSessionOptions).
   *  `true` adds the Pins block to the daemon's `--append-system-prompt`. */
  pinsEnabled?: boolean;

  /** OAuth token for authentication */
  token?: string;

  /** Issue #1082: OpenRouter gateway model id ("provider/model", #1733) for a
   *  codex session — threaded into buildCodexCommand as --hapi-model. Undefined
   *  for claude (which uses modelMode). */
  model?: string;

  /** Issue #7281: the codex native model and reasoning effort chosen at spawn,
   *  threaded into buildCodexCommand as --hapi-native-model and
   *  --hapi-reasoning-effort on every branch. Undefined for claude. */
  nativeModel?: string;
  nativeReasoningEffort?: string;

  /** Issue #1082 (ruling D4): durable session-scoped CODEX_HOME for a codex
   *  tmux session — set as the CODEX_HOME env var AND persisted on the
   *  PersistedSession so cleanup/GC can find it. Undefined for claude. */
  codexHome?: string;

  /**
   * Session ID to resume. For claude → threaded as `--resume`. For codex → the
   * codex session id, threaded as CODEX_TMUX_RESUME_FLAG (remote mode ignores
   * `--resume`, resume happens via findCodexResumeFile; #1082 finding 1082-1).
   */
  resumeSessionId?: string;

  /** HAPI session ID to reuse (for reconnecting within the same session instance) */
  hapiSessionId?: string;

  /** Additional environment variables to pass to the spawned process (e.g., worktree vars) */
  extraEnv?: Record<string, string>;
  /** Session display name — used as tmux window name instead of random ID */
  name?: string;
  /** Fork the Claude session (create new session ID with full conversation history) */
  forkSession?: boolean;

  /**
   * Issue #1661: when reusing an EXISTING tmux window (reconnect / switch /
   * token-refresh / model-restart), whether `respawn-pane -k` may kill whatever
   * occupies the pane. Default `true` preserves the #1555 always-respawn
   * behavior for switch/refresh/restart (they intentionally replace a live
   * process). reconnectSession passes `false` ONLY when the daemon-authoritative
   * liveness RPC was uncertain (null) — in that case the adapter consults
   * `isWrapperAlive` for a fresh daemon-local re-check before killing.
   */
  killLivePane?: boolean;

  /**
   * Issue #1661: daemon-local liveness checker injected by run.ts (it closes
   * over the live `pidToTrackedSession` map, which this module cannot reach
   * directly). Consulted ONLY when `killLivePane === false`. Returns true iff
   * the window's wrapper is tracked AND its pane is not dead → the adapter
   * re-attaches (skips respawn). On false / absent the adapter respawns
   * (Fallback Preservation Rule).
   */
  isWrapperAlive?: (windowName: string) => Promise<boolean>;
}

export interface TmuxSpawnResult {
  type: "success" | "error";
  sessionId?: string;
  hapiSessionId?: string;
  tmuxWindow?: string;
  /**
   * Window index captured race-free from `new-window -P -F` (#945).
   * Surfaced so `run.ts`'s post-spawn PID lookup can use index-based targeting
   * (`getWindowPidByIndex`) instead of `getTmuxSessionPid` (which goes through
   * the broken-on-tmux-3.4 `list-windows -F` path). See issue #1315.
   * Null on reconnect (reused-existing-window) or on parse failure.
   */
  tmuxWindowIndex?: number | null;
  /**
   * Issue #3734: the session-unique tmux window id (`@N`) captured race-free at
   * create (or resolved for a reused window on reconnect). The collision-safe
   * 1:1 lifecycle key persisted as `PersistedSession.tmuxWindowId` /
   * `TrackedSession.tmuxWindowId`. Null when the id could not be captured/resolved
   * (parse fault, or a legacy reused window with neither an id nor an identity
   * row) — consumers then fall back to the identity query, then the name.
   */
  tmuxWindowId?: string | null;
  /**
   * Issue #1661: set true when a reconnect into a reused window found the
   * wrapper genuinely alive and SKIPPED the respawn (re-attach). Signals run.ts
   * to short-circuit success BEFORE the child-detect/webhook flow — a re-attach
   * spawns no fresh process and emits no webhook, so the 60s webhook timeout
   * (which calls stopTmuxSession) must not run against the live session.
   */
  reattached?: boolean;
  /**
   * Issue #7392 (R9): true only on the success of a spawn whose create branch
   * ran (the tag's window was missing, so this spawn created `tmuxWindowId`);
   * absent on a reused window and on a re-attach. Returned, never stored.
   */
  createdWindow?: boolean;
  errorMessage?: string;
  /**
   * Which refusal an error is: for a caller that shows its text (#7522), and so
   * that the hub does not take {@link WindowUnreadError} for a failed session
   * (#4453). `account_folders_not_kept`: the sandbox could not keep something it
   * keeps (the account folders; since #7607 the hidden file too).
   */
  code?: string;
}

/**
 * Resolve a unique tmux window name by appending an incremental suffix
 * if the desired name is already taken. Follows OS-style deduplication:
 * "test" → "test 1" → "test 2" (finds lowest available number).
 *
 * Checks against one listing — avoids the repeated tmux subprocess calls that
 * windowExists() would incur in a loop. tmux can hold a title changed, so a
 * listed name counts as taken when it is what tmux makes of the title
 * (`isTmuxNameOf`, #4313).
 *
 * `reserved` (#4443) holds names that in-flight spawns have claimed but not
 * yet created; they count as taken. The listing is strict: a tmux fault is
 * retried within the same 5 attempts and rethrown after the last, never read
 * as "no windows" (a fault read as empty would hand out a name a live window
 * holds).
 */
export async function resolveUniqueWindowName(
  tmux: TmuxManager,
  baseName: string,
  reserved: ReadonlySet<string> = new Set()
): Promise<string> {
  return dedupWindowName(tmux, baseName, reserved, null);
}

/**
 * The dedup loop. When `claim` is given, the picked name is added to it in the
 * same synchronous segment as the pick (#4443): an `await` between the two
 * would let a concurrent caller pick the same name.
 */
async function dedupWindowName(
  tmux: TmuxManager,
  baseName: string,
  reserved: ReadonlySet<string>,
  claim: Set<string> | null
): Promise<string> {
  // Retry to handle tmux versions (e.g. 3.4) where list-windows may not
  // immediately reflect a just-created window. 100ms × 5 covers the
  // observed race on GitHub Actions CI where 50ms × 3 was insufficient.
  // (#945, #959)
  let listedNames: string[] | null = null;
  const isTaken = (name: string): boolean =>
    reserved.has(name) ||
    (listedNames ?? []).some(held => isTmuxNameOf(held, name));
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const windows = await tmux.listWindows(true);
      listedNames = windows.map(w => w.name);
    } catch (error) {
      if (attempt === 4) throw error;
      logger.warn(
        `[TmuxSpawnAdapter] Window listing failed during name dedup (attempt ${attempt + 1}/5): ${error}`
      );
    }
    // Only a successful listing may end the loop: after a fault `listedNames`
    // is null, and a pick from `reserved` alone ignores live windows.
    if (listedNames !== null && isTaken(baseName)) break;
    if (attempt < 4) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  const name = pickUniqueWindowName(baseName, isTaken);
  claim?.add(name);
  return name;
}

/** Lowest name ("x", "x 1", "x 2", …) that is not taken. */
function pickUniqueWindowName(
  baseName: string,
  isTaken: (name: string) => boolean
): string {
  if (!isTaken(baseName)) {
    return baseName;
  }

  let suffix = 1;
  while (isTaken(`${baseName} ${suffix}`)) {
    suffix++;
  }

  const resolvedName = `${baseName} ${suffix}`;
  logger.info(
    `[TmuxSpawnAdapter] Window name "${baseName}" already exists, using "${resolvedName}"`
  );
  return resolvedName;
}

/**
 * #4443: names claimed by in-flight named spawns, keyed by tmux socket +
 * session. A claim lives from dedup until the spawn returns — for a created
 * window that is after the post-create pane check, at least ~1.5 s after
 * `new-window` — so two concurrent spawns of the same base name in one daemon
 * never pick the same name. (Visibility to `list-windows` after release is
 * assumed from that delay, not checked; on tmux 3.4 a lagging listing can
 * still yield a duplicate NAME, never a kill.)
 */
const reservedWindowNames = new Map<string, Set<string>>();

export interface WindowNameReservation {
  name: string;
  /** Drop the claim. Idempotent. */
  release(): void;
}

/**
 * Resolve a unique window name AND claim it for this process (#4443).
 *
 * The free name is picked and added to the reservation set with no `await`
 * in between, so in single-threaded JS no concurrent caller can pick the same
 * name. The caller must `release()` once its window exists or its spawn has
 * failed.
 */
export async function reserveUniqueWindowName(
  tmux: TmuxManager,
  baseName: string
): Promise<WindowNameReservation> {
  const key = `${tmux.socket ?? ""}\0${tmux.session}`;
  const reserved = reservedWindowNames.get(key) ?? new Set<string>();
  reservedWindowNames.set(key, reserved);

  // The pick reads `reserved` after the last listing await and claims the
  // name before yielding, so it sees every claim made while it was listing.
  const name = await dedupWindowName(tmux, baseName, reserved, reserved);

  let released = false;
  return {
    name,
    release(): void {
      if (released) return;
      released = true;
      // The set itself is never dropped from the map: a concurrent reserve
      // may hold it across its listing await and must claim into the live set.
      reserved.delete(name);
    },
  };
}

/**
 * Issue #1575: forward the account-config-isolation kill-switch from the
 * daemon's env into the tmux-persisted worker's spawn env.
 *
 * Under tmux persistence the worker inherits the persistent `tmux -L hapimatic-*`
 * server's env (which survives daemon restarts via KillMode=process and predates
 * any systemd drop-in), NOT the daemon's env. So a
 * `Environment=HAPI_ACCOUNT_CONFIG_ISOLATION=0` drop-in reaches the daemon MainPID
 * but never the worker, where the gate (accountTokenInjection.ts
 * `resolveAccountConfigDirForSession`) reads it. Forwarding it explicitly here —
 * the same channel as HAPI_HOME / HAPI_ACCOUNT_UUID — makes the documented
 * activation method (daemon Environment= + daemon restart) actually engage the
 * env-token path.
 *
 * Issue #1643: ALSO forwards the SHARED-dir kill-switch
 * `HAPI_ACCOUNT_CONFIG_SHARED` on the SAME channel and for the SAME reason —
 * `configuration.accountConfigsDir` is computed once at the worker process's
 * construction, and the worker inherits the persistent tmux server's env (not
 * the daemon's), so a daemon `Environment=HAPI_ACCOUNT_CONFIG_SHARED=0` reaches
 * the worker (where `configuration` reads it) ONLY via this forward. Without it,
 * the shared-dir kill-switch would silently fail to engage under tmux persistence
 * exactly as the isolation kill-switch did pre-#1575.
 *
 * Each var is forwarded ONLY when present, so the default behavior is
 * byte-identical when neither kill-switch is configured. Values are forwarded
 * verbatim — `configuration` / the resolver own the falsy parse (0/false/no/off).
 */
export function buildAccountConfigIsolationEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const out: Record<string, string> = {};
  const isolation = env.HAPI_ACCOUNT_CONFIG_ISOLATION;
  if (isolation !== undefined) out.HAPI_ACCOUNT_CONFIG_ISOLATION = isolation;
  const shared = env.HAPI_ACCOUNT_CONFIG_SHARED;
  if (shared !== undefined) out.HAPI_ACCOUNT_CONFIG_SHARED = shared;
  return out;
}

/**
 * Issue #6617 (Matt D5-1, R8): forward the "a narrowing holds" switch into the
 * tmux-persisted worker, which inherits the tmux server's frozen environment,
 * not the daemon's, so a daemon `Environment=HAPI_PERMISSION_NARROWING_HOLDS=0`
 * reaches the worker through this forward and no other way (#1575). Unlike the
 * siblings above it ALWAYS writes a value, `"1"` when the daemon has none,
 * because the tmux server keeps the environment it was created with
 * (`TmuxManager`): with no forward, a `=0` frozen there when the server started
 * would outlive the operator's removal of the line (finding S-5). A present
 * value is forwarded verbatim; the wrapper's `permissionNarrowingHolds` owns
 * the parse. The daemon records this value in `daemon.state.json`, which
 * `hapi daemon status` prints.
 */
export function buildPermissionNarrowingEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return {
    HAPI_PERMISSION_NARROWING_HOLDS: env.HAPI_PERMISSION_NARROWING_HOLDS ?? "1",
  };
}

/**
 * Issue #7942: forward its switch (`personAsksOn` owns the parse) on the same
 * channel and for the same reason as {@link buildPermissionNarrowingEnv}: always
 * with a value, `"1"` when the daemon has none.
 */
export function buildPersonAsksEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return { HAPI_YOLO_PERSON_ASKS: env.HAPI_YOLO_PERSON_ASKS ?? "1" };
}

/**
 * Issue #6547 (R4): forward the unknown-model window switch, and the operator's
 * own value of the Claude variable, into the tmux-persisted worker, which
 * inherits the tmux server's frozen environment, not the daemon's (#1575). The
 * switch ({@link UNKNOWN_MODEL_WINDOW_BACKSTOP_ENV}) ALWAYS carries a value, `"1"`
 * when the daemon has none, for the reason {@link buildPermissionNarrowingEnv}
 * gives (finding S-5): a `=0` frozen in the tmux server would otherwise outlive
 * the operator's removal of the line. The Claude variable
 * ({@link UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV}) is forwarded verbatim, the empty
 * string included, only when the daemon's own environment holds it; the pane's
 * `unset` (the `extraUnsetNames` of the env-file call) removes a copy frozen in
 * the tmux server, so the wrapper never treats that copy as an operator value.
 * The switch also reaches the Claude child env as an ordinary `HAPI_*` key, like
 * `HAPI_PERMISSION_NARROWING_HOLDS`; the wrapper's builders own the parse
 * (`unknownModelWindowBackstopOn`). The person's own value of the account question's
 * variable ({@link ACCOUNT_DIALOG_ENV}, #7988) is forwarded the same way.
 */
export function buildUnknownModelWindowEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const out: Record<string, string> = {
    [UNKNOWN_MODEL_WINDOW_BACKSTOP_ENV]:
      env[UNKNOWN_MODEL_WINDOW_BACKSTOP_ENV] ?? "1",
  };
  const value = env[UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV];
  if (value !== undefined) out[UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV] = value;
  const dialog = env[ACCOUNT_DIALOG_ENV]; // #7988: his own value, the same way
  if (dialog !== undefined) out[ACCOUNT_DIALOG_ENV] = dialog;
  return out;
}

/**
 * Issue #7428: forward the window plan's switch, the operator's own compaction
 * window and `CLAUDE_CODE_DISABLE_1M_CONTEXT` into the tmux-persisted worker, on
 * the channel and for the reasons {@link buildUnknownModelWindowEnv} gives. The
 * switch ALWAYS carries a value. The other two are forwarded verbatim, only when
 * the daemon's own environment holds them; the pane unsets both names first
 * (`paneEnvUnsetNames`, {@link buildSpawnExtraUnsetNames}). A window that is
 * Hapimatic's (a daemon started from inside a session) stays behind.
 */
export function buildModelWindowEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const out: Record<string, string> = {
    [HAPI_MODEL_WINDOW_PLAN_ENV]: env[HAPI_MODEL_WINDOW_PLAN_ENV] ?? "1",
  };
  const own = env[CLAUDE_AUTO_COMPACT_WINDOW_ENV];
  if (own !== undefined && !isInheritedOwnWindow(env)) {
    out[CLAUDE_AUTO_COMPACT_WINDOW_ENV] = own;
  }
  const disabled = env[CLAUDE_DISABLE_1M_CONTEXT_ENV];
  if (disabled !== undefined) out[CLAUDE_DISABLE_1M_CONTEXT_ENV] = disabled;
  return out;
}

/**
 * The names the daemon-to-wrapper pane unsets before it sources the spawn env
 * file (the `extraUnsetNames` of `buildTmuxEnvFileCommand`).
 *
 * {@link UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV} is always unset (#6547 R4); the
 * env file re-exports the daemon's own value when it has one. So are
 * `CLAUDE_CODE_DISABLE_1M_CONTEXT` (#7428) and {@link ACCOUNT_DIALOG_ENV} (#7988).
 *
 * Issue #7251 (R10, ruling XR-7251-A2): `HAPI_ACCOUNT_CONFIG_SHARED` is unset
 * when the daemon's own env lacks it. {@link buildAccountConfigIsolationEnv}
 * forwards it only when present, so without this a `=0` frozen in the tmux
 * server (the env it was started with) keeps reaching new workers after the
 * line is removed from the daemon unit: the worker reads the per-instance
 * folder while the daemon reports the machine-wide layout, and the hub writes
 * a sign-in only where that worker does not read. A value the daemon does hold
 * is left alone here and still forwarded unchanged.
 */
export function buildSpawnExtraUnsetNames(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const names = [
    UNKNOWN_MODEL_WINDOW_ENFORCEMENT_ENV,
    CLAUDE_DISABLE_1M_CONTEXT_ENV,
    ACCOUNT_DIALOG_ENV,
  ];
  if (env.HAPI_ACCOUNT_CONFIG_SHARED === undefined) {
    names.push("HAPI_ACCOUNT_CONFIG_SHARED");
  }
  return names;
}

/**
 * Issue #3632: convert the OWNING SERVER's message-hook stage snapshot (threaded
 * to the daemon in the spawn RPC) into the child-env marker the rp1-home mint
 * fallback reads. This is a PURE builder (mirrors {@link buildAccountConfigIsolationEnv})
 * applied UNCONDITIONALLY at each spawn-env site — the fail-closed OMIT semantics
 * live HERE, not at the call site:
 *
 * - `undefined` → `{}` (OMIT): the server did not stamp a value (daemon-local
 *   `POST /spawn-session`, or a rolling-deploy window where an old server talks
 *   to a new daemon). The marker is absent from the child env → the rp1-home
 *   client (`user-approval-mint-fallback.py`) DEFERS. NEVER default to `"0"`.
 * - `true`  → `{ HAPI_MESSAGE_HOOKS: "1" }` (server stage ON).
 * - `false` → `{ HAPI_MESSAGE_HOOKS: "0" }` (server stage OFF — written EXPLICITLY,
 *   because the client accepts ONLY the literal `"0"` as OFF; a line-absent OFF
 *   reads as ambiguous → DEFER, so the fallback would never unlock).
 *
 * Emitted as the literal `"1"`/`"0"` ONLY — never `true`/`false`/`on`/`off`.
 */
export function buildMessageHooksEnv(
  enabled: boolean | undefined
): Record<string, string> {
  if (enabled === undefined) return {};
  return { HAPI_MESSAGE_HOOKS: enabled ? "1" : "0" };
}

/**
 * Issue #1734 (OmniBox Phase 0b): forward the sandbox kill-switch into the
 * tmux-persisted worker AND, when the sandbox is on with a live broker, inject
 * the loopback egress-proxy vars.
 *
 * - `HAPI_OMNIBOX_SANDBOX` is forwarded for the SAME reason
 *   {@link buildAccountConfigIsolationEnv} forwards its kill-switches (#1575):
 *   `configuration.omniboxSandboxEnabled` is read once at the worker process's
 *   construction, and the worker inherits the FROZEN tmux-server env (not the
 *   daemon's), so a daemon `Environment=HAPI_OMNIBOX_SANDBOX=1` reaches the
 *   worker — where `buildLauncherEnv` / the sdk strip read it — ONLY via this
 *   forward.
 * - `HTTP(S)_PROXY` point the agent's outbound traffic at the daemon-owned
 *   loopback broker. `NO_PROXY` exempts loopback so the `hapi` MCP server +
 *   wrapper↔server channel bypass the broker (R5, no false-block). These three
 *   are in none of the launcher strip sets, so they pass through to the claude
 *   child on all three launchers.
 *
 * Gated: with the sandbox OFF — or the broker failed to start (`brokerPort` null,
 * fail-open per OR-3) — only the (absent) kill-switch forward applies, so the
 * spawn env is byte-identical to pre-#1734 (R6).
 */
export function buildSandboxEnv(
  env: NodeJS.ProcessEnv = process.env,
  brokerPort: number | null = getActiveEgressBrokerPort()
): Record<string, string> {
  const out: Record<string, string> = {};
  const sandbox = env.HAPI_OMNIBOX_SANDBOX;
  if (sandbox !== undefined) out.HAPI_OMNIBOX_SANDBOX = sandbox;
  // #3748 (Sub H, R8): forward the Tier-0 kill-switch the SAME way. The
  // tmux-persisted Claude worker calls buildSystemPrompt in its OWN process and
  // inherits the FROZEN tmux-server env, not the daemon's, so a daemon
  // `Environment=HAPI_CAPABILITY_TIER0=0` reaches the worker only via this forward.
  const capabilityTier0 = env.HAPI_CAPABILITY_TIER0;
  if (capabilityTier0 !== undefined)
    out.HAPI_CAPABILITY_TIER0 = capabilityTier0;
  // #6219: the docs pointer's off switch rides the same forward, for the same
  // reason (the worker builds its system prompt in its own process).
  const docsPointer = env.HAPI_DOCS_POINTER;
  if (docsPointer !== undefined) out.HAPI_DOCS_POINTER = docsPointer;
  if (configuration.omniboxSandboxEnabled && brokerPort) {
    const proxyUrl = `http://127.0.0.1:${brokerPort}`;
    out.HTTP_PROXY = proxyUrl;
    out.HTTPS_PROXY = proxyUrl;
    out.NO_PROXY = "127.0.0.1,localhost,::1";
  }
  return out;
}

/** Issue #6263: the daemon env switches a tmux-persisted Codex wrapper reads. */
export const CODEX_SWITCH_ENV_VARS = [
  "HAPI_CODEX_TRANSPORT",
  "HAPI_CODEX_BIN",
] as const;

/**
 * Issue #6263 (R16): forward the Codex transport switches into the
 * tmux-persisted worker. The worker inherits the FROZEN tmux-server env, not
 * the daemon's, so a daemon `Environment=HAPI_CODEX_TRANSPORT=…` reaches the
 * Codex wrapper (which resolves the transport at start) only via this forward
 * — the same reason {@link buildSandboxEnv} forwards its kill-switches. With
 * neither variable set the result is empty and the spawn env is unchanged.
 * `settings.json` needs no forward: the worker gets `HAPI_HOME` and reads it.
 */
export function buildCodexSwitchEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CODEX_SWITCH_ENV_VARS) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * Issue #3179 (K7): stable deployed-fix marker. #3184 greps the deployed
 * sl7 binary and the daemon log for it — do NOT reword.
 */
export const OMNIBOX_CWD_MASK_WARNING =
  "[OMNIBOX] cwd covers the $HOME mask — cwd bind skipped, session cwd is an ephemeral tmpfs (#3179)";

/** The daemon's sign-in file, which the jail hides (#3179). */
function hiddenSignInFile(homeDir: string): string {
  return join(resolvePath(homeDir), ".config", "hapimatic", "env");
}

/**
 * Issue #3179: true when binding `cwd` AFTER `--tmpfs $HOME` would re-expose
 * the at-rest credential file, i.e. `cwd` is an ancestor-or-equal of
 * `<home>/.config/hapimatic/env` ($HOME, `/home`, `/`, `~/.config`,
 * `~/.config/hapimatic`). Lexical only (normalises `/home/x/`, `.`, `..`);
 * symlinks are resolved by `resolveCwdCoversHomeMask` at the call site.
 */
export function cwdCoversHomeMask(cwd: string, homeDir: string): boolean {
  const credential = hiddenSignInFile(homeDir);
  const c = resolvePath(cwd);
  return (
    credential === c ||
    credential.startsWith(c.endsWith(sep) ? c : `${c}${sep}`)
  );
}

/** Call-site variant: realpath BOTH sides (symlinked cwd or $HOME). */
export async function resolveCwdCoversHomeMask(
  cwd: string,
  homeDir: string
): Promise<boolean> {
  const real = (p: string): Promise<string> =>
    fs.realpath(p).catch(() => resolvePath(p));
  const [realCwd, realHome] = await Promise.all([real(cwd), real(homeDir)]);
  return (
    cwdCoversHomeMask(cwd, homeDir) || cwdCoversHomeMask(realCwd, realHome)
  );
}

/** The options {@link jailShownPaths} reads. */
export interface JailPathOptions {
  cwd: string;
  homeDir: string;
  hapiHome: string;
  accountConfigsDir: string;
  /** #7030: mount the account folders read-only (a test instance: they are the node's logins). */
  accountConfigsReadOnly?: boolean;
  // Issue #3179: precomputed at the call site (realpaths both sides). When
  // omitted, the list recomputes lexically via `cwdCoversHomeMask`.
  cwdCoversMask?: boolean;
  // Issue #3813 — per-flavor host-jail re-exposes (all narrow, never widen):
  //  - `reexposeHomeDirs`: home-relative dirs RW-bound over the $HOME mask, IN
  //    ADDITION to the always-bound `~/.claude` (codex → `[".codex"]`). Deduped
  //    against `.claude` so claude's declared `[".claude"]` is a no-op.
  //  - `codexHome`: the session's OWN CODEX_HOME to RW-bind (K-CODEX-HOME forward
  //    contract for #3808's per-account dir); bind ONLY this dir, never a broader
  //    tree.
  reexposeHomeDirs?: readonly string[];
  codexHome?: string;
  claudePath?: string;
  execPath: string;
  // Issue #3813: an install prefix (nvm node version dir) RO-bound so a
  // non-self-contained flavor binary (codex + its `node`) resolves in the jail.
  harnessBinPrefix?: string;
}

/**
 * Every path the jail mounts read-write, in the order it mounts them. The builder
 * mounts this list and {@link guardAccountFolders} checks it (#7522), so a path added
 * here is under both.
 */
export function jailWritablePaths(opts: JailPathOptions): string[] {
  return [
    // Session worktree/cwd — RW (the agent edits code). Issue #3179: when the
    // cwd covers the $HOME mask ($HOME in any spelling, an ancestor of it,
    // ~/.config, ~/.config/hapimatic) the bind would re-mount the real dir over
    // the builder's tmpfs mask and re-expose ~/.config/hapimatic/env (V8 /
    // ADR-0004) — so skip it; the session then runs on the ephemeral tmpfs.
    ...(opts.cwdCoversMask || cwdCoversHomeMask(opts.cwd, opts.homeDir)
      ? []
      : [opts.cwd]),
    // HAPI_HOME state dir — RW (worker logs/state; also covers a per-instance
    // <HAPI_HOME>/account-configs/<uuid> when the shared-dir kill-switch is set).
    opts.hapiHome,
    // Default ~/.claude — RW. Holds Claude Code's own config/projects AND (on
    // rp1-home) the absolute-path hooks/skills every in-session hook invokes, so
    // masking it would break hook execution. Re-exposes the host-credential
    // set (the identity an unbound session reads, per R1). #3813: `~/.claude` is ALWAYS
    // bound (every tmux-path session — claude AND codex — runs hooks); the flavor's
    // `reexposeHomeDirs` ADD its own home(s) (codex → `~/.codex`). Deduped via a Set
    // so claude's declared `[".claude"]` is a no-op — the claude argv stays
    // byte-identical (the #3179/Task 0 golden), and codex gains exactly `.codex`.
    ...[...new Set([".claude", ...(opts.reexposeHomeDirs ?? [])])].map(d =>
      join(opts.homeDir, d)
    ),
    // #3813 (K-CODEX-HOME): the session's OWN CODEX_HOME. Placed AFTER both tmpfs
    // masks (/tmp and $HOME) so it re-exposes correctly whether the dir is
    // under $HOME or /tmp; bind ONLY this dir — never a broader tree. The whole
    // HAPI_HOME + account-configs are already RW-bound (the pre-existing
    // NEW-3813-16 exposure) — narrow, never widen.
    ...(opts.codexHome ? [opts.codexHome] : []),
    // Shared account-config dirs — RW so the worker's per-account
    // CLAUDE_CONFIG_DIR resolution + rotated-token persistence works. The
    // credential FILE (~/.config/hapimatic/env) is a SIBLING of account-configs/
    // and stays masked. Phase-2 tightening: this re-exposes ALL account config
    // dirs on the node; narrowing to the session's own <uuid> requires the daemon
    // to resolve/pre-create it pre-wrap (deferred — see runbook §8).
    // #7030: not in this list on a test instance, where the builder mounts them read-only.
    ...(opts.accountConfigsReadOnly ? [] : [opts.accountConfigsDir]),
  ];
}

/**
 * The host's system folders, which the jail mounts first, read-only. Only `/usr` has to be
 * there: a usrmerge layout (Ubuntu 24 / Debian 12: /bin,/lib → /usr/*) or a missing /lib64
 * (arm64) never hard-fails the jail.
 */
export const JAIL_SYSTEM_PATHS: readonly string[] = [
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt",
];

/**
 * Every other host path the jail mounts read-only, in the order it mounts them. Without the
 * mounts of the account guard, whose sources stand in {@link jailWritablePaths}.
 */
export function jailReadOnlyPaths(opts: JailPathOptions): string[] {
  return [
    // #7030: read-only on a test instance, where they are the node's logins and a session
    // writes nothing in them. Not masked: the wrapper runs in here and compares its record
    // with the folder's login.
    ...(opts.accountConfigsReadOnly ? [opts.accountConfigsDir] : []),
    // Git identity.
    join(opts.homeDir, ".gitconfig"),
    join(opts.homeDir, ".ssh"),
    // #3813: on nvm hosts a non-self-contained flavor binary (codex + its `node`
    // runtime + lib/node_modules) lives under ~/.nvm/... — masked by --tmpfs $HOME.
    // RO-bind the resolved install prefix so `codex`/`node` resolve inside the jail.
    // /usr-layout hosts resolve outside $HOME (already covered by --ro-bind /usr,…)
    // and pass nothing (undefined). Claude is self-contained → its claudePath below
    // suffices; no prefix.
    ...(opts.harnessBinPrefix ? [opts.harnessBinPrefix] : []),
    // The claude + hapi binaries must be reachable inside the jail. A node's own setting for
    // claude may be no absolute path (`~/...`): bwrap found nothing there, so it is left out.
    ...(opts.claudePath && isAbsolute(opts.claudePath)
      ? [opts.claudePath]
      : []),
    opts.execPath,
  ];
}

/** Every host path the jail shows, by how it shows it. */
export interface JailShownPaths {
  system: readonly string[];
  writable: readonly string[];
  readOnly: readonly string[];
}

/**
 * Issue #7607: the one list of what the jail shows. The builder mounts it and
 * {@link guardHiddenFile} checks it, so a path added to one of the three is under both.
 */
export function jailShownPaths(opts: JailPathOptions): JailShownPaths {
  return {
    system: JAIL_SYSTEM_PATHS,
    writable: jailWritablePaths(opts),
    readOnly: jailReadOnlyPaths(opts),
  };
}

/** One mount of the jail: the host path it shows, and where the jail shows it. */
export interface JailMount {
  source: string;
  dest: string;
}

/** Issue #7522: what {@link guardAccountFolders} adds to the jail: read-only mounts of account data. */
export interface AccountGuard {
  readOnly: JailMount[];
}

/** The sign-in files of an account folder, by their names in it. */
const SIGN_IN_FILES = [
  ".credentials.json",
  PENDING_WRITE_BACK_FILE,
  ".claude.json",
  SIGN_IN_MARKER_FILE,
  join("codex", "auth.json"),
];

/** Whether `path` is `folder` or lies in it, by name. Both are absolute and normalised. */
function isAtOrBelow(path: string, folder: string): boolean {
  return (
    path === folder ||
    path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)
  );
}

/** What a read of the file system gives, or null when nothing is there. Any other error stays one. */
async function ifThere<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Where a name leads on the host, read with names, links and file status only. */
interface NameWalk {
  /** The real place of everything on the way, in order: each folder and link, then the file or the missing name. */
  passed: string[];
  /** The real folder it ends in, if it ends in one. */
  folder?: string;
  /** The real file it ends at, when that file has a second name. */
  secondName?: string;
}

/** As many links as Linux follows in one path. */
const MAX_LINKS = 40;

/** Follow `name` part by part from the top. */
async function walkName(name: string): Promise<NameWalk> {
  const passed: string[] = [];
  let parts = name.split(sep);
  let links = 0;
  let at: string = sep;
  while (parts.length > 0) {
    const [part, ...rest] = parts;
    parts = rest;
    // `at` is a real folder, so a link's `..` is its parent.
    const here = join(at, part);
    if (part === "" || part === "." || part === "..") {
      at = here;
      continue;
    }
    passed.push(here);
    const stats = await ifThere(fs.lstat(here));
    if (stats?.isDirectory()) {
      at = here;
      continue;
    }
    if (!stats?.isSymbolicLink()) {
      return parts.length === 0 && stats?.isFile() && stats.nlink > 1
        ? { passed, secondName: here }
        : { passed };
    }
    links += 1;
    if (links > MAX_LINKS) {
      throw new Error(`Too many links on the way to ${name}`);
    }
    const target = await fs.readlink(here);
    if (isAbsolute(target)) at = sep;
    parts = [...target.split(sep), ...parts];
  }
  return { passed, folder: at };
}

/**
 * Issue #7522: keep the account folders under `root` read-only at every path the jail
 * shows them, not only at their own. Called only when the root is mounted read-only.
 *
 * A writable place that is account data itself is shown read-only. A writable place that
 * has account data anywhere below it, by name or by a link on the way, is a refusal, in
 * words for the person who started the session, and so is a sign-in file with a second
 * name. With the ordinary layout the list is empty and the jail's command is unchanged.
 *
 * It opens no file. An error other than a missing name is thrown, so the spawn fails.
 */
export async function guardAccountFolders(
  writable: readonly string[],
  root: string
): Promise<AccountGuard | { refusal: string }> {
  const rootPath = resolvePath(root);
  const accounts = ((await ifThere(fs.readdir(rootPath))) ?? []).map(name =>
    join(rootPath, name)
  );
  const folderWalks = await Promise.all(
    [
      rootPath,
      ...accounts,
      ...accounts.map(account => join(account, "codex")),
    ].map(walkName)
  );
  const fileWalks = await Promise.all(
    accounts
      .flatMap(account => SIGN_IN_FILES.map(file => join(account, file)))
      .map(walkName)
  );
  const twice = fileWalks.find(walk => walk.secondName !== undefined);
  if (twice) {
    return {
      refusal: `Session cannot start with the sandbox on: ${twice.secondName} has a second name on this machine, so it could not be kept read-only. Replace it with a copy of its own (#7522).`,
    };
  }

  // The mounts the jail ends up showing: those that exist and that no later mount covers.
  // The root's own mount is the last one.
  const existing: JailMount[] = [];
  for (const path of writable) {
    const source = await ifThere(fs.realpath(path));
    if (source !== null) existing.push({ source, dest: resolvePath(path) });
  }
  const shown = existing.filter(
    ({ dest }, index) =>
      ![...existing.slice(index + 1).map(later => later.dest), rootPath].some(
        later => isAtOrBelow(dest, later)
      )
  );

  const accountData = folderWalks.flatMap(walk => walk.folder ?? []);
  const readOnly: JailMount[] = [];
  for (const mount of shown) {
    if (accountData.some(folder => isAtOrBelow(mount.source, folder))) {
      readOnly.push(mount);
      continue;
    }
    for (const { passed } of [...folderWalks, ...fileWalks]) {
      const kept = passed
        .filter(place => isAtOrBelow(place, mount.source))
        .at(-1);
      if (kept !== undefined) {
        return {
          refusal: `Session cannot start with the sandbox on: this node's account folders could not be kept read-only, because ${kept} lies in a folder the session can write. Start the session in another folder, or move that path out of it (#7522).`,
        };
      }
    }
  }
  return { readOnly };
}

/**
 * Issue #7607: keep `file`, which the jail hides by the empty folder over the home, hidden
 * at every path the jail shows. The answer is a refusal, in words for the person who started
 * the session, or null.
 *
 * It refuses when a shown path holds the file, when a path the session writes holds anything
 * on the way to it, and when the file has a second name, because that name cannot be looked
 * up. It reads names, links and file status, and opens nothing. An error other than a missing
 * name is thrown, so the spawn fails, and so is a relative path: the jail would start from
 * another folder than this look.
 */
export async function guardHiddenFile(
  shown: JailShownPaths,
  homeDir: string,
  file: string
): Promise<string | null> {
  const { passed, secondName } = await walkName(file);
  if (secondName !== undefined) {
    return `Session cannot start with the sandbox on: ${secondName} has a second name on this machine, so it could not be kept hidden. Replace it with a copy of its own (#7607).`;
  }
  // A link in a read-only place stays as it is, so only the last place counts there.
  const last = passed.slice(-1);
  for (const [paths, places] of [
    [shown.system, last],
    [shown.writable, passed],
    [shown.readOnly, last],
  ] as const) {
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Not an absolute path: ${path}`);
      const source = await ifThere(fs.realpath(path));
      if (source === null) continue;
      const kept = places.filter(place => isAtOrBelow(place, source)).at(-1);
      if (kept === undefined) continue;
      // The empty folder comes after the system folders, so it covers what they show there.
      const inside = join(resolvePath(path), relative(source, kept));
      if (paths === shown.system && isAtOrBelow(inside, resolvePath(homeDir))) {
        continue;
      }
      return `Session cannot start with the sandbox on: ${file} could not be kept hidden, because ${kept} lies in ${path}, which the sandbox shows to the session. Start the session in another folder, or move one of the two (#7607).`;
    }
  }
  return null;
}

// The parts of a seccomp filter that TERMINAL_FILTER is made of.
const LOAD = 0x20;
const IF_EQUAL = 0x15;
const ANSWER = 0x06;
const ALLOW = 0x7fff0000;
const REFUSE_EPERM = 0x00050001;

/**
 * Issue #7607: the filter a jailed session runs under. It refuses one call with EPERM, the
 * one that puts input into a terminal (`ioctl` with TIOCSTI), and allows every other one, so
 * a session keeps its window's size, Ctrl-C, job control and /dev/tty (`--new-session` takes
 * all four). The kernel has a setting for the same call, which differs from machine to
 * machine; this holds whatever it says. Before 5.4 a kernel built with x32 took the numbers
 * of x86_64 and x32 with and without the bit that tells them apart, so all four are named.
 *
 * One instruction a row: `[code, rows to skip if equal, rows to skip if not, value]`.
 */
const TERMINAL_FILTER: readonly (readonly [number, number, number, number])[] =
  [
    [LOAD, 0, 0, 4], //                 0: the call table
    [IF_EQUAL, 4, 0, 0xc000003e], //    1: x86_64, to 6
    [IF_EQUAL, 8, 0, 0xc00000b7], //    2: aarch64, to 11
    [IF_EQUAL, 9, 0, 0x40000003], //    3: i386, to 13
    [IF_EQUAL, 8, 0, 0x40000028], //    4: arm, to 13
    [ANSWER, 0, 0, ALLOW], //           5: no table of the machines we run on
    [LOAD, 0, 0, 0], //                 6: the call's number (x86_64)
    [IF_EQUAL, 7, 0, 16], //            7: ioctl, to 15
    [IF_EQUAL, 6, 0, 0x40000202], //    8: ioctl of x32, to 15
    [IF_EQUAL, 5, 0, 0x40000010], //    9: the first with x32's bit, to 15
    [IF_EQUAL, 4, 7, 0x202], //        10: the second without it, to 15; else to 18
    [LOAD, 0, 0, 0], //                11: the call's number (aarch64)
    [IF_EQUAL, 2, 5, 29], //           12: ioctl, to 15; else to 18
    [LOAD, 0, 0, 0], //                13: the call's number (32 bit)
    [IF_EQUAL, 0, 3, 54], //           14: ioctl, to 15; else to 18
    [LOAD, 0, 0, 24], //               15: the request's low half, all the kernel reads
    [IF_EQUAL, 0, 1, 0x5412], //       16: TIOCSTI, to 17; else to 18
    [ANSWER, 0, 0, REFUSE_EPERM], //   17
    [ANSWER, 0, 0, ALLOW], //          18
  ];

/** The filter's bytes, 8 a row and little-endian, in the form bash's `printf` writes them. */
function terminalFilterForPrintf(): string {
  const program = Buffer.alloc(TERMINAL_FILTER.length * 8);
  TERMINAL_FILTER.forEach(([code, ifEqual, ifNot, value], row) => {
    program.writeUInt16LE(code, row * 8);
    program.writeUInt8(ifEqual, row * 8 + 2);
    program.writeUInt8(ifNot, row * 8 + 3);
    program.writeUInt32LE(value, row * 8 + 4);
  });
  return [...program]
    .map(byte => `\\${byte.toString(8).padStart(3, "0")}`)
    .join("");
}

/**
 * Issue #2646 (OmniBox Phase-1): wrap the inner agent-launch command in a
 * bubblewrap (`bwrap`) filesystem + PID-namespace jail, closing the two at-rest
 * credential read paths ADR-0004 ratified against:
 *   - Path 1 (R1): a `--tmpfs $HOME` mask hides `~/.config/hapimatic/env` (the
 *     daemon's at-rest credential file), re-exposing ONLY the session's
 *     legitimate `$HOME` paths (cwd, HAPI_HOME, account-configs, `~/.claude`,
 *     git identity). The credential `env` file is a SIBLING of `account-configs/`,
 *     so re-exposing the config dirs never re-exposes it.
 *   - Path 2 (R2): `--unshare-pid --proc /proc` gives the agent a fresh PID
 *     namespace + fresh `/proc`, so the daemon's `/proc/<pid>/environ` is
 *     unreachable from inside the jail.
 *
 * 🔴 R8 (liveness invariant — load-bearing): this wraps ONLY the inner
 * `spawnCommand` (the `hapi claude` launch). The CALLER keeps the env-file
 * `cd`/source/`rm -f` prelude AND the trailing `; exec bash` (`initialProcessCmd`)
 * OUTSIDE the jail. That placement keeps the pane's host-side process tree
 * readable: `decideWrapperAlive`, `computeEffectiveCount` and the heartbeat's
 * idle check ask it for children (`hasActiveChildren(panePid)`), and the #2683
 * reaper `reconcileOrphanWindows` for a known shell at its prompt with none
 * (`readWindowState`, #4453):
 * while the jailed agent runs, `bwrap` is a live host-side child of the pane
 * shell (children present → alive); when the agent exits, `bwrap` exits (its
 * `--unshare-pid` child is PID 1 in the ns), the pane shell runs `; exec bash`
 * and becomes CHILDLESS → respawn + orphan-reap fire correctly. An OUTER wrap
 * (enclosing `; exec bash`) would keep `bwrap` alive forever after the agent
 * exits — the #1661/#1682 zombie-session regression class. See the "#2646
 * CONTRACT" block on `reconcileOrphanWindows`.
 *
 * Fresh-`/tmp` note: the 0600 env file + the tmpScript both live in `os.tmpdir()`
 * and are sourced + `rm -f`'d host-side BEFORE `bwrap` starts, so the jail's
 * fresh-tmpfs `/tmp` never has to contain them (Task 2).
 *
 * Credential DELIVERY is unaffected: the env file is sourced into the pane shell
 * (outside the jail) and `bwrap` inherits that env (no `--clearenv`), so the
 * jailed agent still receives `CLI_API_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN` via
 * env. The jail closes only the AT-REST file/proc read paths — orthogonal to the
 * in-env delivery channel.
 *
 * Pure + exported for unit testing (mirrors `buildSandboxEnv` /
 * `buildTmuxSpawnEnv`). `innerCommand` MUST already be shell-escaped by the
 * caller; every path here is escaped via `escapeShellArg`.
 */
export function buildBwrapJailCommand(
  innerCommand: string,
  opts: JailPathOptions & {
    /** #7522: with the account folders read-only, the mounts that keep them so. */
    accountGuard?: AccountGuard;
    /**
     * #7607: run the session under {@link TERMINAL_FILTER}. The command then needs bash,
     * which runs the pane's script; Debian's /bin/sh has no process substitution. When the
     * filter cannot be read or loaded, bwrap stops and the session does not start.
     */
    terminalFilter?: boolean;
  }
): string {
  const q = escapeShellArg;
  const roBind = (p: string) => `--ro-bind-try ${q(p)} ${q(p)}`;
  const rwBind = (p: string) => `--bind-try ${q(p)} ${q(p)}`;
  const shown = jailShownPaths(opts);
  const args = [
    // Read-only OS. `--ro-bind /usr` is required; the rest are `-try`.
    ...shown.system.map(path =>
      path === "/usr" ? `--ro-bind ${q(path)} ${q(path)}` : roBind(path)
    ),
    // Fresh /dev + fresh /proc (R2) + fresh /tmp (delivery files already
    // consumed host-side, so the jail never needs them).
    "--dev /dev",
    "--proc /proc",
    "--tmpfs /tmp",
    // R1: mask $HOME (hides ~/.config/hapimatic/env), then re-expose the
    // session's legitimate $HOME paths. Order matters — the tmpfs mask must
    // precede the re-expose binds so the later binds win.
    `--tmpfs ${q(opts.homeDir)}`,
    // The paths the session writes: each one's reason stands in `jailWritablePaths`.
    ...shown.writable.map(rwBind),
    // #7522: after every writable mount, because a later mount covers an earlier one below
    // it. Not `-try`: when a source is gone by now, bwrap stops and the session does not start.
    ...(opts.accountGuard?.readOnly ?? []).map(
      mount => `--ro-bind ${q(mount.source)} ${q(mount.dest)}`
    ),
    // The paths it only reads: each one's reason stands in `jailReadOnlyPaths`.
    ...shown.readOnly.map(roBind),
    ...(opts.terminalFilter ? ["--seccomp 9"] : []),
    // Start in the session cwd; propagate signals; unshare a PID namespace (R2).
    `--chdir ${q(opts.cwd)}`,
    "--die-with-parent",
    "--unshare-pid",
  ];
  // The filter comes on a descriptor of its own. Its bytes stand in the pane's script, in
  // /tmp, which the jail covers. `builtin`: an exported function may be called printf too.
  const filter = opts.terminalFilter
    ? ` 9< <(builtin printf '${terminalFilterForPrintf()}')`
    : "";
  return `bwrap ${args.join(" ")} -- ${innerCommand}${filter}`;
}

/**
 * Issues #5919, #5942, #5943: the command a daemon session's pane runs
 * (`new-window` and the reconnect `respawn-pane`):
 * `env -u <names> bash <script> ; rm -f <script> ; exec env -u <names> bash`.
 *
 * The pane's shell starts from the tmux server's global table. When
 * `TmuxManager.scrubServerGlobalEnv` fails to remove a variable there (it logs the
 * name and goes on), the filter still keeps that variable out of the two shells
 * the pane starts: `bash <script>`, and the idle `bash` left after the wrapper
 * exits, which a user may attach to and start a `claude` or `hapi` in. The
 * `rm -f` between them is a third program, started unfiltered from the outer
 * shell; it reads no credential.
 *
 * The names are {@link paneEnvScrubNames}: the wrapper's own per-pane list first,
 * then the rest of the active scrub set, so with the sandbox on they include
 * `SECRET_ENV_VARS` (#5942). The wrapper reads its own values from its env file,
 * which the script sources after the filter, so its environment is unchanged. No
 * `subscriptionClaudePane`: this pane starts every session kind's wrapper, and a
 * key session's wrapper keeps `ANTHROPIC_BASE_URL` (#4884).
 *
 * `env -u`, not `unset` (#5943): tmux runs this string through the operator's
 * `default-shell -c`, and `unset` does nothing to the environment under fish or
 * tcsh. `env` is an external command looked up on the pane's `PATH`, so no shell
 * can skip it the way fish skips `unset`, and `env -u` of a fixed name cannot
 * fail; the filter and the program are one exec, so the launch never depends on
 * a separate removal step. If `env` itself cannot run (a non-executable `env`
 * earlier on `PATH`), the pane dies rather than start an unfiltered shell.
 * Not covered here: the outer shell's own
 * `/proc/<pid>/environ` still shows the table's values until its final `exec`,
 * and the tmux server's own environ keeps its creator's values until that server
 * restarts (a scrub never changes it).
 *
 * #2646 R8 still holds: `env` execs `bash` in the same process, so a dead Claude
 * leaves a childless idle-bash pane, and the bwrap jail wraps only the inner
 * launch command inside the script. The script path keeps the `hapi-spawn-`
 * signature that `reconcileOrphanWindows` matches with `includes`.
 */
export function buildPaneInitialCommand(
  scriptPath: string,
  sandboxOn: boolean = configuration.omniboxSandboxEnabled
): string {
  const filter = buildPaneEnvFilter(sandboxOn);
  const script = escapeShellArg(scriptPath);
  return `${filter} bash ${script} ; rm -f ${script} ; exec ${filter} bash`;
}

/**
 * Issue #3813: resolve the RO-bind install prefix for a jail-eligible flavor whose
 * binary is NOT self-contained. Claude is a self-contained binary (its `claudePath`
 * is RO-bound directly) → no prefix. Codex is a shim needing `node` + its
 * `lib/node_modules/@openai/codex` beside it; on nvm hosts
 * (`~/.nvm/versions/node/<v>/bin/codex`) the whole version prefix is masked by
 * `--tmpfs $HOME`, so RO-bind it. On a /usr-layout host the binary is outside $HOME
 * (the jail already ro-binds /usr,/bin,/lib,/opt) → no bind needed.
 *
 * Returns undefined when no bind is needed OR the binary cannot be resolved
 * (defensive — a genuinely unresolved codex surfaces as ENOENT in the live V-check,
 * per the runbook harness-binary prerequisite, rather than a spawn-time throw).
 * `Bun.which` is Bun-runtime only; under vitest the pure `buildBwrapJailCommand` is
 * exercised with an explicit `harnessBinPrefix` opt, so this is never called there.
 */
function resolveHarnessBinPrefix(
  agent: AgentFlavor,
  homeDir: string
): string | undefined {
  if (agent !== "codex") return undefined;
  if (typeof Bun === "undefined") return undefined;
  const which = Bun.which("codex");
  if (!which) return undefined;
  let real: string;
  try {
    real = realpathSync(which);
  } catch {
    real = which;
  }
  const homePrefix = homeDir.endsWith(sep) ? homeDir : `${homeDir}${sep}`;
  // Only bind when the binary lives under $HOME (masked); /usr-layout: no bind.
  if (!which.startsWith(homePrefix) && !real.startsWith(homePrefix)) {
    return undefined;
  }
  // nvm layout: `which` = ~/.nvm/versions/node/<v>/bin/codex → the node version dir
  // is the PATH location's grandparent, holding bin/{codex,node} +
  // lib/node_modules. Derive from `which` (the PATH shim), NOT `real` (which may
  // resolve into node_modules and miss `node`).
  return dirname(dirname(which));
}

/**
 * Spawn a session in a tmux window
 *
 * This is designed to work alongside the daemon's tracking system.
 * Unlike direct child process spawning, tmux sessions persist independently.
 */
/**
 * Issue #1661: pure decision for the reused-window respawn-vs-reattach branch.
 *
 * Returns `"reattach"` iff the caller explicitly opted OUT of killing a live
 * pane (`killLivePane === false`) AND a daemon-local liveness check confirmed
 * the wrapper is alive. Every other case — `killLivePane` true/undefined
 * (switch / token-refresh / model-restart / dead-session reconnect), OR an
 * uncertain/dead `wrapperAlive` — returns `"respawn"` (the #1555 default +
 * Fallback Preservation Rule).
 *
 * 🔴 `wrapperAlive` MUST couple pane non-death with `pidToTrackedSession`
 * membership (the `isTmuxWindowWrapperAlive` helper in run.ts), NOT a bare
 * `!isPaneDead`: the launch command ends in `; exec bash`, so a vacated pane
 * reports `pane_dead=0` while holding only an idle shell. A bash-occupied,
 * Claude-dead pane is therefore `wrapperAlive=false` → `"respawn"` — the
 * regression case this guard exists for.
 *
 * Extracted as a pure function so the branch is unit-testable without a live
 * tmux server (the I/O — `respawnPane` / `store.get` — is verified live in the
 * worktree instance, matching this file's #1349/#1575/#1600 convention).
 */
export function decideReusedWindowAction(
  killLivePane: boolean | undefined,
  wrapperAlive: boolean
): "respawn" | "reattach" {
  if (killLivePane === false && wrapperAlive) return "reattach";
  return "respawn";
}

/**
 * Issue #1682: pure liveness decision for `isTmuxWindowWrapperAlive`.
 *
 * Tightens the #1661 base predicate (`tracked AND !paneDead`) with an
 * active-children check so a just-dead Claude (idle `exec bash` pane,
 * `pane_dead=0`) reports NOT alive immediately — without waiting for the 60s
 * orphan-cleanup heartbeat that is the only other thing that untracks it.
 *
 * Why the children signal is correct: panes launch as `claude …; exec bash`
 * (NOT `exec claude`). While Claude runs it is a child of the pane shell →
 * `hasActiveChildren` true. After Claude exits, `exec bash` replaces the shell
 * (same pid, no children) → `hasActiveChildren` false. Same signal the
 * orphan-cleanup idle-shell check uses at `run.ts` (`windowPid && !hasChildren`,
 * Issue #633).
 *
 * 🔴 Null-tolerant fault path (load-bearing): a falsy `windowPid`
 * (`getWindowPid` fault/0) preserves the prior `!paneDead` verdict (alive).
 * The tightening only fires on a POSITIVE empty-children read with a truthy
 * pid — mirroring the orphan-cleanup `windowPid && !hasActiveChildren` shape.
 * `hasActiveChildren` returns `false` on ANY proc-read fault, so without the
 * `windowPid &&` guard a transient fault on a LIVE Claude would route both
 * callers (the `is-session-alive` RPC and the re-attach guard) to "respawn" —
 * reintroducing the #1661 live-session-kill class. Do not loosen this.
 */
export function decideWrapperAlive(
  tracked: boolean,
  paneDead: boolean,
  windowPid: number | null,
  hasChildren: boolean
): boolean {
  if (!tracked) return false;
  if (paneDead) return false;
  if (windowPid && !hasChildren) return false; // idle bash, Claude dead
  return true; // alive, or fault → preserve prior !paneDead verdict
}

/**
 * Issue #3732/#3734 (ruling D1, Option C′): resolve the window to REUSE on
 * reconnect by IDENTITY, never by the collision-prone name. Returns
 * `{ name, id, target }` for the session's OWN window, or null when no window
 * belongs to this session (→ the caller creates fresh; a same-titled sibling is
 * never cross-adopted).
 *
 * #4218 (F4): every tier requires OWNERSHIP via `resolveOwnedWindow`
 * (`@hapi_identity === hapiSessionId`, or the pane tree's `HAPI_SESSION_ID`
 * for an identity-less window). An `@N` is unique only within one tmux-server
 * lifetime, so after a server restart the persisted id can address ANOTHER
 * session's live window, and a name can be held by a same-titled one; neither
 * is reused, and its `@hapi_identity` is never overwritten. Tiers, in order,
 * each tried only when the previous one found no owned window:
 *
 *  (1) the persisted `@N` (`existingSession.tmuxWindowId`), probed directly.
 *      An absent id reads as `window-gone`, a foreign one as
 *      `foreign-identity` (logged) — both fall through.
 *  (2) the `@hapi_identity == hapiSessionId` row of a fresh listing — a legacy
 *      record with no persisted id, or a stale one.
 *  (3) the stored NAME, resolved to the `@N` of the window holding it — owned
 *      only when that window carries this session's identity (or, for an
 *      identity-less window, its pane tree's `HAPI_SESSION_ID`).
 *
 * #4453: a tmux fault in a tier does not end the search, but null means that
 * every tier answered: a fresh window would open a second Claude beside the
 * session's own, or replace it. So when no tier found one and a tier faulted, the
 * tiers run once more after 2 s (unless the first round took 10 s or longer), and
 * then this THROWS a {@link WindowUnreadError}: the spawn answers an error with its
 * code, and no window is opened or ended. The same when every tier answered "none"
 * and the session runs all the same ({@link runsUnseen}).
 * The returned `target` is the owned window's `@N`, minted for the reused
 * branch's mutators; it lives only for this spawn.
 */
export async function resolveReusableWindow(
  tmux: TmuxManager,
  existingSession: Pick<PersistedSession, "tmuxWindowId" | "tmuxWindow"> | null,
  hapiSessionId: string,
  { retryDelayMs = 2_000 }: { retryDelayMs?: number } = {}
): Promise<{ name: string; id: string; target: OwnedWindowTarget } | null> {
  if (!existingSession) return null;
  const startedAt = performance.now();
  let round = await findReusableWindow(tmux, existingSession, hapiSessionId);
  if (
    round.fault !== null &&
    performance.now() - startedAt < TMUX_READ_TIMEOUT_MS
  ) {
    await sleep(retryDelayMs);
    round = await findReusableWindow(tmux, existingSession, hapiSessionId);
  }
  if (round.fault === null) return round.window;
  logger.warn(
    `[TmuxSpawnAdapter] #4453: reconnect of ${hapiSessionId} refused, its window (${existingSession.tmuxWindowId ?? "no stored id"}, "${existingSession.tmuxWindow}") could not be read: ${round.fault}`
  );
  throw new WindowUnreadError();
}

/**
 * Issue #4453: a Reconnect refused because tmux did not answer, or showed no window
 * of a session that runs all the same. The session may still run in its window, so
 * its `code` travels to the hub with the refusal: a caller that takes it for a
 * session that failed starts a fresh one beside it.
 */
class WindowUnreadError extends Error {
  readonly code = "window_unread";
  constructor() {
    super(
      "Could not read this session's tmux window, so no window was opened or ended. Try again in a moment."
    );
  }
}

type ReusableWindow = NonNullable<
  Awaited<ReturnType<typeof resolveReusableWindow>>
>;

/**
 * One round of {@link resolveReusableWindow}'s tiers. `fault` is set only when no
 * tier found the session's window, and either one of them got no answer or the
 * session still runs.
 */
async function findReusableWindow(
  tmux: TmuxManager,
  existingSession: Pick<PersistedSession, "tmuxWindowId" | "tmuxWindow">,
  hapiSessionId: string
): Promise<
  | { window: ReusableWindow | null; fault: null }
  | { window: null; fault: string }
> {
  let fault: string | null = null;
  const accept = (
    result: OwnershipResult,
    name: string
  ): { window: ReusableWindow; fault: null } | null => {
    if (result.kind === "owned") {
      const target = result.target;
      return { window: { name, id: String(target), target }, fault: null };
    }
    fault ??= windowReadFault(result);
    return null;
  };

  // (1) persisted @N fast path — exists AND owned
  if (existingSession.tmuxWindowId) {
    const byId = await resolveOwnedWindow(
      tmux,
      existingSession.tmuxWindowId,
      hapiSessionId
    );
    const hit = accept(
      byId,
      existingSession.tmuxWindow || existingSession.tmuxWindowId
    );
    if (hit) return hit;
    if (byId.kind === "not-owned" && byId.reason === "foreign-identity") {
      logger.warn(
        `[TmuxSpawnAdapter] #4218: reconnect of ${hapiSessionId} — persisted window id ${existingSession.tmuxWindowId} now belongs to ${byId.identity ?? "another session"} (tmux server restarted?) — not reusing it`
      );
    }
  }
  // (2) @hapi_identity dedicated-query fallback (legacy record / stale id)
  try {
    const rows = await tmux.listWindowsWithIdentity();
    const match = rows.find(r => r.identity === hapiSessionId);
    if (match) {
      const hit = accept(
        await resolveOwnedWindow(tmux, match.id, hapiSessionId),
        existingSession.tmuxWindow || match.id
      );
      if (hit) return hit;
    }
  } catch (error) {
    fault ??= describeOwnershipFailure({ kind: "fault", error });
  }
  // (3) legacy NAME tier — only a window this session owns, resolved to its @N
  if (existingSession.tmuxWindow) {
    const hit = accept(
      await resolveOwnedWindow(tmux, existingSession.tmuxWindow, hapiSessionId),
      existingSession.tmuxWindow
    );
    if (hit) return hit;
  }
  fault ??= runsUnseen(hapiSessionId);
  return { window: null, fault };
}

/**
 * Issue #4453: why a session may still run although tmux shows no window of it, or
 * null when it does not. "No window" is not "ended": a tmux server whose socket
 * file is lost runs on and answers nobody (#4204), and a tmux that ends in the
 * middle of an answer says nothing, with exit code 0. The session's processes are
 * there in both cases, so /proc is asked (`sessionRunsBelowTmux`, #7546).
 */
function runsUnseen(tag: string): string | null {
  try {
    const names = {
      daemon: configuration.tmuxSessionName,
      launcher: configuration.tmuxRemoteSessionName,
    };
    return sessionRunsBelowTmux(tag, names)
      ? "it runs below a tmux server, and tmux shows no window of it"
      : null;
  } catch (error) {
    return `/proc does not say: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Issue #4453: why an ownership read says nothing about the window, or null when
 * it does. Two errors are answers. An absent tmux server or session has no window.
 * And {@link isUnreadableProcess}: nothing proves that the window is the session's.
 */
function windowReadFault(result: OwnershipResult): string | null {
  return result.kind === "fault" &&
    !isAbsentTmuxSessionError(result.error) &&
    !isUnreadableProcess(result.error)
    ? describeOwnershipFailure(result)
    : null;
}

/**
 * Issue #4453: no permission to read a process under /proc. tmux did answer, and
 * the window carries no identity (only then is a process read at all). It stays so
 * for as long as that process runs, a person's `sudo` in a window that got the
 * session's old `@N`: read as a fault, it would put a delete off at every try.
 */
function isUnreadableProcess(error: unknown): boolean {
  const { code, path } = (error ?? {}) as { code?: unknown; path?: unknown };
  return (
    (code === "EACCES" || code === "EPERM") &&
    typeof path === "string" &&
    path.startsWith("/proc/")
  );
}

/**
 * Why a limit of the per-session scope was skipped while it is on, logged once each until
 * that limit is next applied (so the same skip returning days later is logged again). The
 * two limits keep their own lists: a machine without the sessions slice applies the task
 * limit at every spawn, which must not make the memory reason news again.
 */
const memorySkipWarned = new Set<string>();
const taskSkipWarned = new Set<string>();

function warnSkipOnce(warned: Set<string>, reason: string, line: string): void {
  if (warned.has(reason)) return;
  warned.add(reason);
  logger.warn(`[TMUX SPAWN] ${line}`);
}

function warnMemorySkip(reason: string): void {
  warnSkipOnce(
    memorySkipWarned,
    reason,
    `Per-session memory ceiling skipped: ${reason}. New sessions start without their own memory cap (#6156)`
  );
}

function warnTaskSkip(reason: string): void {
  warnSkipOnce(
    taskSkipWarned,
    reason,
    `Per-session task limit skipped: ${reason}. New sessions start without their own limit on processes and threads (#7623)`
  );
}

/** Test seam: forget the logged skips. */
export function resetScopeSkipWarningsForTest(): void {
  memorySkipWarned.clear();
  taskSkipWarned.clear();
}

/**
 * The shell block that moves a new session into a scope of its own
 * (`buildSessionScopeSnippet`) with a memory ceiling (#6156), a limit on its tasks
 * (#7623), or both. `null`, which leaves the launch command byte-identical, when neither
 * applies. The two are worked out side by side and switch off one by one:
 * `HAPI_SESSION_MEMORY_CEILING_PCT=off`, `HAPI_SESSION_TASKS_MAX=off`.
 *
 * - The memory ceiling needs this instance's sessions slice with a limit; a skip is logged
 *   once per reason.
 * - The task limit needs no slice. Without this instance's slice the scope stands in the
 *   tasks slice, unless the place the session is born in has a memory limit: the tasks
 *   slice has none, so the session would lose the one it has.
 * - When systemd could not be asked, there is no scope: on a machine that has the slice,
 *   any other place would take the session out of its memory limit.
 */
export async function buildSessionScopePrefix(
  sessionTag: string,
  deps: {
    env?: NodeJS.ProcessEnv;
    probe?: (slice: string) => Promise<SliceProbe>;
    limit?: () => SessionSliceLimit;
    nonce?: () => string;
    tenant?: () => boolean;
    totalMemMiB?: number;
    /** The process the session is born under: the tmux server, or the daemon itself. */
    placePid?: () => Promise<number | null>;
    placeLimited?: () => Promise<boolean>;
  } = {}
): Promise<string | null> {
  const env = deps.env ?? process.env;
  const tasksMax = resolveTaskLimit(deps);
  const config = resolveSessionSliceConfig(env);
  const pct = config.enabled ? resolveSessionMemoryCeilingPct(env) : null;
  if (pct === null && tasksMax === null) return null;

  const socketName =
    env.HAPI_TMUX_SESSION_NAME || configuration.tmuxSessionName;
  let slice: string | null = null;
  let memory: ReturnType<typeof sessionMemoryCeiling> | undefined;
  let noSlice = "the sessions slice is switched off";
  // Without a limit on this instance's slice (or without the slice) a scope elsewhere than
  // where the session is born could take it out of a memory limit.
  let asksPlace = true;
  if (config.enabled) {
    const probe = await (deps.probe ?? probeSliceProvisionedCached)(
      config.slice
    );
    if (!probe.ok) {
      noSlice = `${config.slice} is not provisioned (${probe.reason ?? "no reason given"})`;
      if (!probe.missing) {
        if (pct === null) warnTaskSkip(noSlice);
        else if (tasksMax === null) warnMemorySkip(noSlice);
        else {
          // On the task limit's list: without the slice the memory list is never cleared,
          // and a later start without any limit would pass unseen.
          warnSkipOnce(
            taskSkipWarned,
            noSlice,
            `Per-session memory ceiling skipped, and the task limit with it: ${noSlice}. New sessions start without either (#6156, #7623)`
          );
        }
        return null;
      }
    } else {
      const limit = (deps.limit ?? (() => resolveSessionSliceLimit({ env })))();
      if (!limit.present) {
        noSlice = "this instance's slice does not exist yet";
      } else {
        slice = instanceSliceFor(socketName, config.slice);
        asksPlace = limit.limitBytes === null;
        if (asksPlace) noSlice = "this instance's slice has no memory limit";
        if (pct !== null && limit.limitBytes === null) {
          warnMemorySkip(noSlice);
        } else if (pct !== null && limit.limitBytes !== null) {
          memorySkipWarned.clear();
          memory = sessionMemoryCeiling(limit.limitBytes, pct);
        }
      }
    }
    if (slice === null && pct !== null) warnMemorySkip(noSlice);
  }

  if (tasksMax !== null) {
    if (
      asksPlace &&
      (await (deps.placeLimited ?? (() => placeLimited(deps.placePid)))())
    ) {
      warnTaskSkip(
        `${noSlice}, and the place the session starts in has a memory limit (or one that could not be read), which a scope of its own would take it out of`
      );
      return null;
    }
    slice ??= instanceSliceFor(socketName, TASKS_SLICE);
    taskSkipWarned.clear();
  }
  if (slice === null || (memory === undefined && tasksMax === null)) {
    return null;
  }
  return buildSessionScopeSnippet({
    slice,
    sessionTag,
    nonce: (deps.nonce ?? (() => generateShortId().slice(0, 8)))(),
    memory,
    tasksMax: tasksMax ?? undefined,
  });
}

/**
 * {@link buildSessionScopePrefix} for a session the daemon starts directly, without tmux
 * (#7623): it is born under the daemon itself. `null` without a task number (switched off,
 * or a customer's machine), so that such a start stays exactly as it was; the memory
 * ceiling goes along only where this instance's sessions slice exists.
 */
export async function buildDirectSessionScope(
  sessionTag: string,
  deps: Parameters<typeof buildSessionScopePrefix>[1] = {}
): Promise<string | null> {
  if (resolveTaskLimit(deps) === null) return null;
  return buildSessionScopePrefix(sessionTag, {
    placePid: async () => process.pid,
    ...deps,
  });
}

/** This machine's task limit for a new session, or `null` for none. */
function resolveTaskLimit(
  deps: NonNullable<Parameters<typeof buildSessionScopePrefix>[1]>
): number | null {
  return resolveSessionTaskLimit({
    env: deps.env ?? process.env,
    totalMemMiB: deps.totalMemMiB ?? os.totalmem() / (1024 * 1024),
    tenant: (deps.tenant ?? isTenantVm)(),
  });
}

/** {@link placeHasMemoryLimit} for the process `placePid` names; true when it names none. */
async function placeLimited(
  placePid: (() => Promise<number | null>) | undefined
): Promise<boolean> {
  try {
    return placeHasMemoryLimit(placePid ? await placePid() : null);
  } catch (error) {
    logger.debug(`[TMUX SPAWN] could not read the session's place: ${error}`);
    return true;
  }
}

export async function spawnSessionInTmux(
  options: TmuxSpawnOptions
): Promise<TmuxSpawnResult> {
  const {
    directory,
    agent = "claude",
    // Issue #6218: an omitted yolo is NOT YOLO (the only caller,
    // sessionSpawner, always passes the resolved value).
    yolo = false,
    permissionMode,
    safeMode = false,
    modelMode,
    effort,
    nodeDefaultEffort,
    rawModel,
    sessionRole,
    outputStyle,
    mcpSetArg,
    pinsEnabled,
    token,
    model,
    nativeModel,
    nativeReasoningEffort,
    codexHome,
    resumeSessionId,
    hapiSessionId: providedHapiSessionId,
    extraEnv,
    name,
    forkSession,
    killLivePane,
    isWrapperAlive,
  } = options;

  // Debug logging for reconnect investigation
  logger.info(
    `[TmuxSpawnAdapter] spawnSessionInTmux called with agent: ${agent}, resumeSessionId: ${resumeSessionId ?? "NOT PROVIDED"}, hapiSessionId: ${providedHapiSessionId ?? "NOT PROVIDED"}`
  );

  // Issue #1082 (R7): defense-in-depth. #1081 narrowed the type to "claude";
  // #1082 widened it to include codex for tmux persistence. The daemon gate at
  // sessionSpawner.ts:742 already routes only claude/codex here, but guard at
  // runtime so a future caller passing gemini/opencode/unknown gets a
  // STRUCTURED error rather than falling through the claude-shaped body.
  const isCodex = agent === "codex";
  if (agent !== "claude" && !isCodex) {
    logger.warn(
      `[TmuxSpawnAdapter] Unsupported agent for tmux persistence: ${String(agent)}`
    );
    return {
      type: "error",
      errorMessage: `Unsupported agent for tmux persistence: ${String(agent)}`,
    };
  }

  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
    defaultCwd: directory,
    readTimeoutMs: TMUX_READ_TIMEOUT_MS,
  });

  const store = createSessionStore(configuration.happyHomeDir);

  // Check tmux is available
  if (!(await tmux.isTmuxAvailable())) {
    logger.warn("[TmuxSpawnAdapter] tmux is not available on this system");
    return {
      type: "error",
      errorMessage:
        "tmux is not available on this system. Install tmux or disable HAPI_TMUX_PERSISTENCE.",
    };
  }

  // #4443: a named spawn's claim on its window name, held until this function
  // returns (released in the `finally` below).
  let nameReservation: WindowNameReservation | null = null;
  // #6139: the hop's env file and script, once written, so a throw that lands
  // in the generic catch removes them as every explicit failure return does.
  let writtenEnvFile: string | null = null;
  let writtenScript: string | null = null;

  try {
    // Use provided session ID (for reconnect) or generate a new one
    const hapiSessionId = providedHapiSessionId ?? generateSessionId();
    const isReconnect = !!providedHapiSessionId;

    // For reconnects, try to reuse the existing tmux window
    let tmuxWindowName: string;
    // #3734/#3732 (ruling D1): the persisted @N of the window being reused on
    // reconnect. Every reused-branch op targets THIS id, never the (collision-
    // prone) name — so a same-title collision can never reuse / respawn-pane -k
    // INTO another session's live window (the #3732/#3734 hijack class).
    let reusedWindowId: string | null = null;
    // #4218: the reused window as an OWNED target (minted by
    // resolveReusableWindow) — the only value the reused branch's mutators
    // accept. Null when a fresh window is created.
    let reusedTarget: OwnedWindowTarget | null = null;
    let reusingExistingWindow = false;

    if (isReconnect) {
      // Look up existing session to get its tmux window
      const existingSession = await store.get(hapiSessionId);
      // #3732 Task 3 / #4218: resolve the reused window by IDENTITY and
      // OWNERSHIP, never by name. (1) the persisted @N, only if this session
      // owns it — after a tmux-server restart the same id can name another
      // session's live window, which is never adopted; (2) the
      // @hapi_identity == hapiSessionId row; (3) the legacy name, only for an
      // owned window. No owned window → create fresh.
      const resolved = await resolveReusableWindow(
        tmux,
        existingSession,
        hapiSessionId
      );
      if (resolved) {
        tmuxWindowName = resolved.name;
        reusedWindowId = resolved.id;
        reusedTarget = resolved.target;
        reusingExistingWindow = true;
        logger.info(
          `[TmuxSpawnAdapter] Reconnect: reusing existing tmux window: ${tmuxWindowName} (id=${reusedWindowId})`
        );
      } else {
        // Existing window doesn't exist — use provided name (e.g., branch
        // label from the branch dialog) before falling back to hapiSessionId.
        // Note: run.ts always pre-generates a hapiSessionId before calling
        // here, so isReconnect is true even for brand-new sessions (branch,
        // create).  The store lookup above distinguishes true reconnects
        // (existing window found) from new sessions with pre-assigned IDs.
        tmuxWindowName = name ?? hapiSessionId;
        logger.info(
          `[TmuxSpawnAdapter] Reconnect: existing window not found, creating new: ${tmuxWindowName}`
        );
      }
    } else {
      // New session (no hapiSessionId provided at all — defensive fallback)
      tmuxWindowName = name ?? hapiSessionId;
    }

    // Auto-increment name on conflict (issue #816)
    // Only for new windows with user-provided names. Session IDs are globally
    // unique and don't need deduplication.
    // #4443: the name is reserved, not just deduped, so a concurrent spawn of
    // the same base name in this daemon picks the next suffix. A dedup listing
    // fault throws to the catch below instead of reading as "no windows".
    if (!reusingExistingWindow && name) {
      const originalName = tmuxWindowName;
      nameReservation = await reserveUniqueWindowName(tmux, tmuxWindowName);
      tmuxWindowName = nameReservation.name;

      // If name was adjusted, record the deduplication to prevent server→tmux
      // rename from undoing it before the CLI reports the adjusted name.
      if (tmuxWindowName !== originalName) {
        recordDeduplication(hapiSessionId);
      }
    }

    logger.debug(
      `[TmuxSpawnAdapter] ${isReconnect ? "Reconnecting to" : "Creating"} session: ${hapiSessionId}`
    );
    logger.debug(
      `[TmuxSpawnAdapter] tmux window: ${tmuxWindowName} (reusing: ${reusingExistingWindow})`
    );
    logger.debug(`[TmuxSpawnAdapter] Working directory: ${directory}`);

    // Defense-in-depth: verify CWD exists before building the tmux command.
    // Without this, the `cd` in the shell script fails silently inside tmux. (#956)
    try {
      await fs.access(directory);
    } catch {
      logger.warn(
        `[TmuxSpawnAdapter] Working directory does not exist: ${directory}`
      );
      return {
        type: "error",
        errorMessage: `Working directory does not exist: ${directory}`,
      };
    }

    // Ensure project directory exists. Issue #6980: it is the host's, so on a test
    // instance (the daemon's own reading, forwarded) it is not made here; each launcher
    // makes one in the config folder its child runs on.
    const projectDir = getProjectPath(directory);
    if (extraEnv?.[HAPI_INSTANCE_KIND_ENV] !== "test") {
      await fs.mkdir(projectDir, { recursive: true });
    }

    // Ensure tmux session exists
    await tmux.ensureSession();

    // Issue #3179: when the sandbox is ON and the session cwd covers the $HOME
    // mask, buildBwrapJailCommand skips the cwd bind so ~/.config/hapimatic/env
    // stays masked; the session then runs on the empty, ephemeral --tmpfs $HOME.
    // Compute once (realpaths both sides, matching the jail's os.homedir() mask),
    // warn loudly (K7 marker — #3184 greps the daemon log for it), and thread the
    // notice into the session's appended system prompt below.
    const jailCwdCoversMask = configuration.omniboxSandboxEnabled
      ? await resolveCwdCoversHomeMask(directory, os.homedir())
      : false;
    if (jailCwdCoversMask) {
      logger.warn(OMNIBOX_CWD_MASK_WARNING);
      logger.debug(
        `[TmuxSpawnAdapter] #3179: cwd '${directory}' covers the $HOME mask; skipping the cwd bind`
      );
    }

    // Build the HAPI-wrapper command. #1082: codex uses buildCodexCommand
    // (remote mode; resume is threaded as CODEX_TMUX_RESUME_FLAG and resolved
    // via findCodexResumeFile, NOT `--resume` which remote mode ignores). The
    // claude branch is byte-identical to pre-#1082 (R6). The variable name
    // stays `claudeArgs` because it feeds the shared spawn flow + the
    // PersistedSession.claudeArgs field (the persisted respawn argv) for both.
    const claudeArgs = isCodex
      ? buildCodexCommand({
          yolo,
          permissionMode,
          model,
          // Issue #7281: the native selection on every branch (#1262 trap).
          nativeModel,
          nativeReasoningEffort,
          codexResumeSessionId: resumeSessionId,
        })
      : buildClaudeCommand({
          yolo,
          permissionMode,
          safeMode,
          modelMode,
          effort,
          nodeDefaultEffort,
          rawModel,
          sessionRole,
          outputStyle,
          mcpSetArg,
          pinsEnabled,
          projectDir,
          directory,
          resumeSessionId,
          forkSession,
          // Issue #3179: surface the ephemeral-cwd consequence to the session
          // (one extra appended-system-prompt paragraph) when the cwd bind was
          // skipped. undefined ⇒ byte-identical appended prompt.
          sandboxCwdNotice: jailCwdCoversMask
            ? OMNIBOX_CWD_MASK_WARNING
            : undefined,
        });
    logger.info(
      `[TmuxSpawnAdapter] ${isCodex ? "Codex" : "Claude"} args: ${claudeArgs.join(" ")}`
    );

    // Build environment variables
    const envVars: Record<string, string> = {
      DISABLE_AUTOUPDATER: "1",
      // Pass the server URL so spawned CLI connects to the correct instance
      HAPI_SERVER_URL: configuration.serverUrl,
      // CRITICAL: Pass HAPI_HOME so spawned process uses the same home directory
      // Without this, the spawned process defaults to ~/.hapi and sends the
      // session-started webhook to the wrong daemon
      HAPI_HOME: configuration.happyHomeDir,
      // Pass session ID for reconnect scenarios - the spawned CLI will use this
      // as its tag to reuse the existing session instead of creating a new one
      HAPI_SESSION_ID: hapiSessionId,
      // Pass tmux window name so spawned CLI can use it as the default session name
      // This enables name synchronization between Hapimatic sessions and tmux windows
      // #4313: the session's own name, not the form tmux holds after a rename.
      HAPI_TMUX_WINDOW:
        name && isTmuxNameOf(tmuxWindowName, name) ? name : tmuxWindowName,
      // Resolve the path to the vanilla claude CLI binary and pass it so the
      // spawned process can find claude without relying on PATH (which may be
      // incomplete if bash hasn't finished sourcing .bashrc).
      // Note: This must be the vanilla claude binary, NOT the Hapimatic wrapper,
      // because the SDK spawns it as a child process with claude-specific args.
      // Uses try/catch because the daemon itself may have minimal PATH.
      ...resolveClaudePath(),
      // Issue #2155: expose the spawn-time role to in-session hooks (the
      // rp1-home telemetry_logger.py reads it, like HAPI_SESSION_ID) so each
      // telemetry event carries the real session_role (#2154's nullable column).
      ...(sessionRole ? { HAPI_SESSION_ROLE: sessionRole } : {}),
      // Issue #1082: tag the pane's process env so RecoveryService and the
      // /proc/<pid>/environ walk can identify a codex window (R4), and deliver
      // the durable per-session CODEX_HOME (ruling D4) when the caller supplies
      // one. Any provider secret (OPENROUTER_API_KEY) arrives via `extraEnv`
      // from the Task 6 helper and is merged below. Claude sets neither.
      ...(isCodex ? { HAPI_AGENT: "codex" } : {}),
      ...(isCodex && codexHome ? { CODEX_HOME: codexHome } : {}),
    };

    // Add CLI_API_TOKEN for Hapimatic authentication
    if (configuration.cliApiToken) {
      envVars.CLI_API_TOKEN = configuration.cliApiToken;
    }

    // Add OAuth token if provided
    if (token) {
      envVars.CLAUDE_CODE_OAUTH_TOKEN = token;
    }

    // Issue #1575: forward the account-config-isolation kill-switch (read from
    // the daemon's own env) so it reaches the worker under tmux persistence.
    // Without this, a systemd Environment= drop-in on the daemon never reaches
    // the worker (it inherits the stale persistent tmux server's env), and the
    // gate in accountTokenInjection.ts keeps isolation default-ON.
    Object.assign(envVars, buildAccountConfigIsolationEnv());

    // Issue #1734 (OmniBox Phase 0b): forward the sandbox kill-switch + inject
    // the loopback egress-proxy vars (gated on the sandbox + a live broker).
    Object.assign(envVars, buildSandboxEnv());

    // Issue #6263 (R16): forward the Codex transport switches (unset → nothing).
    Object.assign(envVars, buildCodexSwitchEnv());

    // Merge additional environment variables (e.g., worktree vars)
    if (extraEnv) {
      Object.assign(envVars, extraEnv);
    }

    // Issue #6617 (R8): the narrowing switch, ALWAYS with a value, applied after
    // the extraEnv merge so nothing a caller passes overrides it. The env file
    // below is sourced in the pane before the wrapper starts, so this value wins
    // over the tmux server's frozen one.
    Object.assign(envVars, buildPermissionNarrowingEnv());

    // Issue #7942: its switch, ALWAYS with a value, for the same reason.
    Object.assign(envVars, buildPersonAsksEnv());

    // Issue #6547 (R4): the unknown-model window switch, ALWAYS with a value, and
    // the daemon's own value of the Claude variable when it has one; after the
    // extraEnv merge for the same reason as the narrowing switch above.
    Object.assign(envVars, buildUnknownModelWindowEnv());

    // Issue #7428: the window plan's switch and the operator's own window.
    Object.assign(envVars, buildModelWindowEnv());

    // #1734 (OmniBox Phase 0a — in-path security fix, UNGATED): deliver the
    // spawn env — including CLI_API_TOKEN and CLAUDE_CODE_OAUTH_TOKEN —
    // OUT-OF-BAND via a 0600 env file that the launch shell sources + `rm -f`s
    // BEFORE exec, instead of interpolating the secrets as a cleartext env-prefix
    // into the spawn-script body.
    //
    // The old `envPrefix` embedded both tokens into the `0700` tmpScript BODY,
    // and because `bash <tmpScript>` blocks for the entire session, that script
    // (with the cleartext tokens) survived on disk — readable by the same-uid
    // YOLO agent via `cat /tmp/hapi-spawn-*.sh` — for the WHOLE session, not just
    // the spawn window (`0o700` is owner-only, but the agent IS the owner uid).
    // Routing through `buildTmuxEnvFileCommand` (the same helper the tmux
    // launchers use — `claudeTmuxRemote.ts`) keeps the secrets on disk only
    // until the pane's shell has started and its chain reaches the pre-exec
    // `rm -f`. If the chain stops before then (a failed `cd`, say), the
    // daemon's stale env-file sweep removes the file once it is 10 minutes old
    // (#5994). The persistent tmpScript now carries NO token value.
    let spawnCommand = `${escapeShellArg(process.execPath)} ${claudeArgs.join(" ")}`;
    // Issue #2646 (OmniBox Phase-1): when the sandbox gate is ON, wrap ONLY the
    // inner agent-launch command in a bwrap fs+PID jail (buildBwrapJailCommand).
    // The env-file `cd`/source/`rm -f` prelude below and the trailing
    // `; exec bash` (initialProcessCmd) stay OUTSIDE the jail — the R8 liveness
    // invariant (see buildBwrapJailCommand's docstring). Gate OFF ⇒ spawnCommand
    // is byte-identical to pre-#2646 (R6).
    if (configuration.omniboxSandboxEnabled) {
      // Issue #3813: thread the spawned flavor's host-jail axis into the builder.
      // The tmux path admits only claude + codex (guarded above), both `native`.
      const hostJail = resolveHostJailAxis(resolveHarnessManifest(agent));
      const jailPaths: JailPathOptions = {
        cwd: directory,
        homeDir: os.homedir(),
        hapiHome: configuration.happyHomeDir,
        accountConfigsDir: configuration.accountConfigsDir,
        // Issue #7030: by the daemon's own reading of the kind, as for the project dir above.
        accountConfigsReadOnly: nodeAccountFoldersOffLimits(
          extraEnv?.[HAPI_INSTANCE_KIND_ENV] === "test"
        ),
        // Issue #3179: reuse the call-site predicate (realpaths both sides)
        // rather than the builder's lexical fallback.
        cwdCoversMask: jailCwdCoversMask,
        // Issue #3813: per-flavor re-exposes (claude → `.claude` no-op; codex →
        // `.codex`) and the session's own CODEX_HOME (set only for codex, :829).
        reexposeHomeDirs: hostJail.reexposeHomeDirs,
        codexHome: envVars.CODEX_HOME,
        claudePath: envVars.HAPI_CLAUDE_PATH,
        execPath: process.execPath,
        // Issue #3813: the nvm install prefix, so `codex`/`node` resolve inside the jail.
        harnessBinPrefix: resolveHarnessBinPrefix(agent, os.homedir()),
      };
      const notKept = (text: string): TmuxSpawnResult => {
        // A session may have chosen a name in it, and this goes into the log: one line.
        const refusal = text.replace(/\p{Cc}/gu, "?");
        logger.warn(`[OMNIBOX] ${refusal}`);
        return {
          type: "error",
          code: "account_folders_not_kept",
          errorMessage: refusal,
        };
      };
      // Issue #7522: the root's read-only mount holds at its own path; this keeps the
      // account folders read-only at every other path the jail shows them, or refuses.
      const accountGuard = jailPaths.accountConfigsReadOnly
        ? await guardAccountFolders(
            jailWritablePaths(jailPaths),
            jailPaths.accountConfigsDir
          )
        : undefined;
      if (accountGuard && "refusal" in accountGuard) {
        return notKept(accountGuard.refusal);
      }
      // Issue #7607: on every kind of instance, because the file is hidden on every kind.
      const notHidden = await guardHiddenFile(
        jailShownPaths(jailPaths),
        jailPaths.homeDir,
        hiddenSignInFile(jailPaths.homeDir)
      );
      if (notHidden !== null) return notKept(notHidden);
      spawnCommand = buildBwrapJailCommand(spawnCommand, {
        ...jailPaths,
        accountGuard,
        terminalFilter: true,
      });
    }
    // Issues #6156 (S3), #7623: run the session in its own scope, with a memory ceiling
    // and a limit on its tasks. Wraps the jail (never the reverse); fails open, and with
    // neither limit the command is byte-identical (buildSessionScopePrefix returns null).
    const scopePrefix = await buildSessionScopePrefix(hapiSessionId, {
      placePid: () => tmux.readServerPid(),
    });
    if (scopePrefix !== null) {
      spawnCommand = `${scopePrefix} && ${spawnCommand}`;
    }
    const envFilePath = join(
      os.tmpdir(),
      `hapi-spawn-env-${generateShortId()}.sh`
    );
    const { fullCommand, envFileBody } = buildTmuxEnvFileCommand({
      launcherEnv: envVars,
      cwd: directory,
      spawnCommand,
      envFilePath,
      // Issue #6547 (R4): the unset runs before the env file is sourced, so a copy
      // of the Claude variable frozen in the tmux server never reaches the wrapper;
      // the daemon's own value, when it has one, is re-exported by the env file.
      // Issue #7251 (R10): also HAPI_ACCOUNT_CONFIG_SHARED when the daemon lacks it.
      extraUnsetNames: buildSpawnExtraUnsetNames(),
    });
    // `flag: "wx"` (O_EXCL) refuses to follow a pre-existing symlink — a
    // symlink-redirect attack fails closed; `0o600` is owner read/write only.
    await fs.writeFile(envFilePath, envFileBody, { mode: 0o600, flag: "wx" });
    writtenEnvFile = envFilePath;

    logger.debug(`[TmuxSpawnAdapter] Full command: ${fullCommand}`);

    // Write the command to a temp script to avoid tmux send-keys newline
    // issues.  The --append-system-prompt argument contains literal newlines
    // (paragraph breaks).  When sent character-by-character through tmux
    // send-keys, those newlines are interpreted as Enter keypresses by the
    // terminal, breaking the single-quoted argument into separate commands.
    // In a script file, bash correctly handles multi-line single-quoted
    // strings. The script no longer carries any secret (those moved to the
    // 0600 env file above); `flag: "wx"` closes the TOCTOU/symlink window and
    // `bash <file>` needs no exec bit, so `0o600` (no +x) suffices.
    const tmpScript = join(os.tmpdir(), `hapi-spawn-${generateShortId()}.sh`);
    await fs.writeFile(tmpScript, `#!/bin/bash\n${fullCommand}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    writtenScript = tmpScript;
    logger.debug(`[TmuxSpawnAdapter] Temp script: ${tmpScript}`);

    // When used as a window's initial process (new-window or respawn-pane),
    // run the script, then drop into an interactive shell after the hapi
    // process exits.  This gives a visible command prompt as a visual indicator
    // that the session is disconnected; a reconnect respawns the pane (#1555).
    // #5919/#5943: both shells start under an `env -u` filter, so neither the
    // wrapper's shell nor that idle shell inherits what a failed global-table
    // scrub left behind, whatever the default shell is.
    const initialProcessCmd = buildPaneInitialCommand(tmpScript);

    // Captured index from new-window -P -F. Surfaced in the return value so
    // run.ts's post-spawn PID lookup can bypass the broken-on-tmux-3.4
    // `list-windows -F` path. See #1315 + Task 4 of issue-1315 directive.
    let capturedWindowIndex: number | null = null;
    // #3734: the session-unique @N — captured at create, or the resolved id of
    // the reused window on reconnect. Persisted as tmuxWindowId (the 1:1 key).
    let capturedWindowId: string | null = reusedWindowId;
    // #4218: the window THIS spawn created, as an owned target (null when
    // reusing). Every mutation of the fresh window goes through it.
    let createdTarget: OwnedWindowTarget | null = null;

    if (!reusingExistingWindow) {
      // For NEW windows: pass the launch command directly to tmux
      // new-window.  This runs the script as the window's initial process,
      // bypassing interactive shell initialization entirely.  Avoids the
      // race condition where send-keys fires before bash's readline is
      // ready (manifests as `-bash: Not: command not found` on slow Pi
      // nodes where .bashrc takes >1.5s to load).
      // #1585: an UNNAMED spawn (window name = its unique hapiSessionId)
      // replaces a stale same-named survivor instead of erroring — that window
      // can only be an orphan of this session (live reconnects use respawnPane,
      // #1555). #4443: a NAMED spawn never replaces. Its name came from a dedup,
      // so a same-named window here is another live window (a concurrent spawn
      // outside this daemon, or a server→tmux rename that landed in the gap),
      // and killing it by name would kill that session. The error-return
      // fallback below is preserved for a genuine, unresolvable failure.
      const createResult = await tmux.createOrReplaceWindow(
        {
          name: tmuxWindowName,
          cwd: directory,
          command: initialProcessCmd,
        },
        { onNameConflict: nameReservation ? "fail" : "replace" }
      );

      if (!createResult.created) {
        await fs.unlink(tmpScript).catch(() => {});
        await fs.unlink(envFilePath).catch(() => {});
        // Do not re-dedup and retry: HAPI_TMUX_WINDOW already carries this name
        // in the env file the launch script reads.
        const nameTaken =
          nameReservation !== null &&
          (await tmux.listWindows()).some(w => w.name === tmuxWindowName);
        return {
          type: "error",
          errorMessage: nameTaken
            ? `Failed to create tmux window: name "${tmuxWindowName}" was taken concurrently`
            : `Failed to create tmux window: ${tmuxWindowName}`,
        };
      }

      capturedWindowIndex = createResult.index;
      capturedWindowId = createResult.id; // #3734: persist the @N (1:1 key)
      createdTarget = spawnedWindowTarget(createResult, tmuxWindowName);

      // #3732 Task 2: tag the window with the session identity so the 1:N
      // paths (delete kill-all, reconnect dedupe, heartbeat reaper, recovery
      // fallback) can find every window belonging to this session by exact TAG.
      // Set on the captured @N, else the captured INDEX — both are addressed
      // WITHOUT listWindows() (resolveDualTarget returns an @N verbatim and an
      // index as <session>:<index>); passing the NAME would ride listWindows()
      // → [] on tmux 3.4 and silently no-op (the whole point of C′). The name
      // is the last resort (Fallback Preservation Rule). Best-effort —
      // setWindowIdentity never throws.
      await tmux.setWindowIdentity(createdTarget, hapiSessionId);

      // Defense-in-depth: createWindow() already sets automatic-rename off
      // using the captured window index (#945), but this redundant call
      // guards against edge cases where the index capture might fail.
      await tmux.setWindowOption(createdTarget, "automatic-rename", "off");
    } else if (reusedTarget !== null && reusedWindowId !== null) {
      // For REUSED windows (reconnect / account-switch / token-refresh restart):
      // ALWAYS respawn the pane — never send-keys into it. (#1555)
      //
      // The previous logic only respawned when isPaneDead was true and otherwise
      // typed the launch command into the pane via send-keys. That was unreliable
      // for a respawn on a session whose old claude is still alive in the pane —
      // exactly the account-switch and token-refresh-restart cases:
      // switchAccount() / restartBoundSession() call archiveSession() → killSession,
      // which is fire-and-forget/async (registerKillSessionHandler does
      // `void killThisHappy()`), so the OLD claude is frequently still running when
      // this respawn fires. isPaneDead is then false — and in fact the pane is
      // almost never "dead", because the launch script ends in `; exec bash`, so a
      // vacated pane becomes an interactive shell rather than a dead pane. The code
      // therefore took the send-keys arm and typed the launch command straight into
      // the live/dying claude's TUI, where it was swallowed as keystrokes. The new
      // claude never started, so waitForAnyChild (run.ts) either timed out
      // (45s → switchAccount R4 rollback → HTTP 409) or latched onto the stale
      // dying child under the same pane PID (awaitWebhook:false fast-return → a
      // FALSE success that left the session dead). Either way the first-attempt
      // switch failed.
      //
      // respawn-pane -k deterministically replaces WHATEVER occupies the pane (dead
      // pane, idle shell, or a live/dying claude) with the fresh launch command, so
      // the new claude reliably starts in the reused window. This is safe even
      // though the new claude shares the pane PID with the old one: killSession
      // terminates the OLD wrapper's OWN process tree (lifecycle.cleanupAndExit),
      // not the pane, so it cannot reach the freshly-respawned wrapper. respawn-pane
      // was already the trusted path here (used directly for dead panes and as the
      // send-keys-failure fallback), so this promotes it to the sole path and drops
      // only the fragile "alive pane ⇒ send-keys" fast-path. Preserved unchanged:
      // switchAccount's R4 rollback (a genuine respawn failure still returns an
      // error from here, which the rollback handles) and run.ts's awaitWebhook:false
      // fast-return (which now returns on a REAL new child instead of a stale one).
      // Issue #1661: gate the respawn-kill on caller intent (the defense-in-depth
      // chokepoint for the respawn-kill-on-reconnect bug). Only a reconnect whose
      // daemon-authoritative liveness RPC was UNCERTAIN (null) sets
      // `killLivePane === false`; there we do a fresh daemon-local re-check and,
      // if the wrapper is genuinely alive, RE-ATTACH (skip the respawn) so an
      // in-flight Claude turn is never SIGTERM-killed. Everything else (switch /
      // token-refresh / model-restart / server-confirmed-dead reconnect) keeps the
      // #1555 always-respawn behavior. The respawn-vs-reattach decision is the
      // pure, unit-tested `decideReusedWindowAction` predicate.
      //
      // #2245 [2245-5]: a window reused for a live session must NOT keep a stale
      // `@hapi_archive` tag. If this window was previously archived-for-reconnect
      // (#2683 tagged it), reusing it now for a fresh/resumed live session means it
      // is no longer an archived-idle window — clear the tag so a LATER crash of
      // THIS session is classified `needs-reconnect` by RecoveryService, not
      // mistaken for an archived window and left offline. Idempotent no-op when
      // the tag is absent (account-switch / token-refresh restart never tag it).
      // Runs before the reattach/respawn decision so both paths clear it.
      // #3734/#4218: target the reused window by its OWNED @N (reusedTarget),
      // never the ambiguous name — clearing the tag on the wrong window would
      // mis-classify a sibling on a later crash.
      await tmux.setWindowOption(reusedTarget, TMUX_ARCHIVE_USER_OPTION, "0");

      // #3732 Task 3: (re-)assert @hapi_identity on the reused window (by @N) so
      // a window whose identity was never set (legacy) or lost regains it before
      // the respawn / dedupe / recovery paths rely on exact-TAG resolution.
      // Best-effort — never throws.
      await tmux.setWindowIdentity(reusedTarget, hapiSessionId);

      let wrapperAlive = false;
      if (killLivePane === false) {
        // Only probe daemon-local liveness when the caller opted out of killing
        // a live pane (avoids an extra tmux round-trip on the default path).
        // #3734: probe by the reused window's @N, not the name.
        wrapperAlive = isWrapperAlive
          ? await isWrapperAlive(reusedWindowId).catch(() => false)
          : false;
      }
      if (decideReusedWindowAction(killLivePane, wrapperAlive) === "reattach") {
        // Re-attach: the live launcher wrapper keeps relaying pane output via its
        // FIFO regardless of web-client connection, and SSE is decoupled from any
        // respawn — the re-subscribing client resumes the in-flight stream with no
        // process spawn. Return reattached:true so run.ts short-circuits BEFORE
        // the child-detect/webhook flow (whose 60s timeout would otherwise
        // stopTmuxSession this very live session).
        await fs.unlink(tmpScript).catch(() => {});
        await fs.unlink(envFilePath).catch(() => {});
        const existing = await store.get(hapiSessionId);
        logger.info(
          `[TmuxSpawnAdapter] #1661 re-attach: window "${tmuxWindowName}" wrapper is alive — skipping respawn, reusing the live pane`
        );
        return {
          type: "success",
          sessionId: hapiSessionId,
          hapiSessionId,
          tmuxWindow: tmuxWindowName,
          tmuxWindowIndex: existing?.tmuxWindowIndex ?? null,
          // #3734: carry the reused window's @N so run.ts seeds the tracking
          // map (and later lifecycle ops) with the collision-safe id.
          tmuxWindowId: reusedWindowId,
          reattached: true,
        };
      }
      if (killLivePane === false) {
        logger.info(
          `[TmuxSpawnAdapter] #1661: killLivePane=false but window "${tmuxWindowName}" wrapper is NOT alive (dead / untracked / uncertain) — falling back to respawn (Fallback Preservation Rule)`
        );
      }

      // #3734: probe and respawn the reused window by its @N (reusedTarget),
      // never the ambiguous name — this is the site of the #3732/#3734 hijack
      // (respawn-pane -k INTO another session's live pane under a title collision).
      const paneDead = await tmux.isPaneDead(reusedWindowId);
      logger.info(
        `[TmuxSpawnAdapter] Reconnect respawn for window "${tmuxWindowName}" (id=${reusedWindowId}, paneDead=${paneDead}) — using respawn-pane to guarantee a clean launch (#1555/#1661)`
      );
      const respawned = await tmux.respawnPane(
        reusedTarget,
        initialProcessCmd,
        directory
      );

      if (!respawned) {
        await fs.unlink(tmpScript).catch(() => {});
        await fs.unlink(envFilePath).catch(() => {});
        return {
          type: "error",
          errorMessage: `Failed to respawn pane in tmux window: ${tmuxWindowName}`,
        };
      }
    } else {
      // Unreachable: resolveReusableWindow returns an id AND an owned target
      // together. Fail closed rather than run with no window.
      await fs.unlink(tmpScript).catch(() => {});
      await fs.unlink(envFilePath).catch(() => {});
      return {
        type: "error",
        errorMessage: `Reconnect resolved no owned window for: ${tmuxWindowName}`,
      };
    }

    // Poll for early-exit detection: if the pane dies quickly, the spawn
    // failed.  On slow nodes (WSL2/SL7), Claude Code may take several
    // seconds to initialize.  We don't check whether Claude is *running*
    // (that's the webhook's job) — only whether the launch script exited
    // immediately, which signals a hard failure (binary not found,
    // permission denied, etc.).
    //
    // Why isPaneDead instead of isWindowAlive:
    //   isWindowAlive checks pane_pid via process.kill(pid, 0), but the
    //   initialProcessCmd ends with "; exec bash" — so the pane PID is
    //   always alive (bash shell), even after Claude exits.  isPaneDead
    //   queries tmux's own #{pane_dead} flag, which is authoritative.
    const POLL_INTERVAL_MS = 500;

    // Initial wait — give the process a moment to start before polling
    await sleep(1000);

    // #3734: probe/kill by the captured @N (create) or reused @N (reconnect),
    // falling back to the name only for a legacy reused window with no id.
    const spawnTarget: string = capturedWindowId ?? tmuxWindowName;
    let paneDied = false;
    for (let i = 0; i < 2; i++) {
      const dead = await tmux.isPaneDead(spawnTarget);
      if (dead) {
        paneDied = true;
        break;
      }
      // Pane is alive — launch script is still running (good sign).
      // After the first successful check, the process has survived 1s +
      // one poll interval — no need to keep polling.  The webhook /
      // session-started mechanism confirms actual Claude startup later.
      if (i >= 1) {
        break;
      }
      await sleep(POLL_INTERVAL_MS);
    }

    if (paneDied) {
      await fs.unlink(tmpScript).catch(() => {});
      await fs.unlink(envFilePath).catch(() => {});
      logger.warn(
        `[TmuxSpawnAdapter] Launch script exited immediately in window ${tmuxWindowName}`
      );
      // Only cleanup the window if we created it (not if reusing). #3734: kill
      // by the captured @N so a failed fresh spawn can never kill a same-named
      // sibling.
      if (createdTarget !== null) {
        await tmux.killWindow(createdTarget);
      }
      return {
        type: "error",
        errorMessage: "Claude process failed to start in tmux window",
      };
    }

    // Persist session to store
    const persistedSession: PersistedSession = {
      hapiSessionId,
      claudeSessionId: null, // Will be updated when Claude reports via webhook
      // Issue #1082: tag the agent so RecoveryService routes per-agent logic
      // (R4). codexSessionId seeds from resumeSessionId (present on a respawn,
      // null on a fresh spawn — codex reports its id later, opportunistically
      // persisted by sessionTracker). codexHome is persisted so cleanup/GC can
      // find the durable dir (ruling D4). Claude omits all three (undefined),
      // preserving byte-identical legacy records (R6).
      ...(isCodex
        ? {
            agent: "codex" as const,
            codexSessionId: resumeSessionId ?? null,
            ...(codexHome ? { codexHome } : {}),
          }
        : {}),
      cwd: directory,
      tmuxWindow: tmuxWindowName,
      tmuxWindowIndex: capturedWindowIndex, // #1316
      tmuxWindowId: capturedWindowId, // #3734: collision-safe 1:1 key
      createdAt: new Date().toISOString(),
      claudeArgs: claudeArgs,
      status: "active",
      namespace: "default",
    };

    await store.save(persistedSession);

    logger.info(
      `[TmuxSpawnAdapter] Session ${isReconnect ? "reconnected" : "created"}: ${hapiSessionId} in window ${tmuxWindowName}`
    );

    return {
      type: "success",
      sessionId: hapiSessionId,
      hapiSessionId,
      tmuxWindow: tmuxWindowName,
      tmuxWindowIndex: capturedWindowIndex,
      tmuxWindowId: capturedWindowId, // #3734
      ...(createdTarget !== null ? { createdWindow: true } : {}), // #7392 R9
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn(`[TmuxSpawnAdapter] Failed to spawn session: ${errorMessage}`);
    // #6139: no pane runs, so no chain's `rm -f` removes the token file; the
    // original error is still the one returned.
    if (writtenScript !== null) {
      await fs.unlink(writtenScript).catch(() => {});
    }
    if (writtenEnvFile !== null) {
      await fs.unlink(writtenEnvFile).catch(() => {});
    }
    if (error instanceof WindowUnreadError) {
      return { type: "error", errorMessage, code: error.code };
    }
    return {
      type: "error",
      errorMessage: `Failed to spawn tmux session: ${errorMessage}`,
    };
  } finally {
    // #4443: by now the window exists (the post-create pane check ran) or the
    // spawn failed — either way the claim is no longer needed.
    nameReservation?.release();
  }
}

/**
 * Pure predicate for the #1600 remote-launcher reap: decide whether a window in
 * the `hapimatic-remote` tmux session belongs to the session being torn down.
 *
 * A window is reaped iff its name carries the launcher prefix AND its pane's
 * `HAPI_SESSION_ID` (resolved via `getWindowHapiSessionId`, passed here as
 * `windowTag`) equals the DELETE path's session tag. The tag — NOT the window
 * name — is the discriminator: the name embeds the SERVER session id (so a name
 * match would miss), while every per-attempt-suffixed variant (`-r1`, ...) shares
 * the same tag. A `null` `windowTag` (e.g. a `remain-on-exit` dead pane whose env
 * is unreadable) never matches — see the reap function's "Known edge" note.
 *
 * Extracted as a pure function so the matching logic is unit-testable without a
 * live tmux server (the I/O wrapper `reapRemoteLauncherWindows` is verified
 * end-to-end against a real worktree instance, matching this file's #1349/#1575
 * test convention).
 */
export function shouldReapRemoteWindow(
  windowName: string,
  windowTag: string | null,
  sessionTag: string
): boolean {
  return (
    windowName.startsWith(TMUX_REMOTE_WINDOW_PREFIX) && windowTag === sessionTag
  );
}

/**
 * Candidate window names for a session's remote-launcher window (#1628).
 *
 * The launcher names window B `hapi-remote-<serverSessionId>` on attempt 0
 * and appends `-r1`..`-r<budget>` on burst-load retries
 * (claudeTmuxRemote.ts R14/#1429). The ACTUAL retry budget is resolved
 * launcher-side (`--retries` / `HAPI_TMUX_LAUNCHER_RETRIES`) and is not
 * visible at the kill site, so the probe set is bounded by the exported hard
 * clamp `MAX_RETRY_BUDGET` — correct for every configuration (no window can
 * ever carry a higher suffix), at ≤ 1 + MAX_RETRY_BUDGET O(1) server-side
 * probes, teardown path only. Pure function — unit-tested without tmux.
 */
export function buildRemoteWindowCandidateNames(
  serverSessionId: string
): string[] {
  const base = `${TMUX_REMOTE_WINDOW_PREFIX}${serverSessionId}`;
  const names = [base];
  for (let i = 1; i <= MAX_RETRY_BUDGET; i++) {
    names.push(`${base}-r${i}`);
  }
  return names;
}

/**
 * Reap the tmux-LAUNCHER's remote window for a session tag (issue #1600).
 *
 * Under `HAPI_CLAUDE_LAUNCHER=tmux` the real `claude` runs in a SEPARATE tmux
 * session (`configuration.tmuxRemoteSessionName`, default `hapimatic-remote`),
 * in a window named `hapi-remote-<serverSessionId>` with `remain-on-exit` ON.
 * That window's claude is parented by the remote tmux server — NOT the
 * `hapi claude` wrapper — so neither archiveSession's fire-and-forget killSession
 * (which kills the wrapper's own descendant tree) nor the DELETE path's window-A
 * teardown below (which operates on `configuration.tmuxSessionName`) reaps it.
 * The periodic reconciliation (`detectTmuxNameChanges` / `cleanupGhostWindows`)
 * also only scans `configuration.tmuxSessionName`, and the sole other reaper —
 * `reapOrphanedSessions` (`hapi launcher reap`, #1428) — no-ops while the daemon
 * is alive. So an archive->delete of a tmux-launcher session left the real claude
 * PID + its window orphaned with no automatic backstop, draining the bound
 * account's credits over time.
 *
 * Matching is by the pane's `HAPI_SESSION_ID` env (via `getWindowHapiSessionId`,
 * which walks the pane process tree) — NOT by window NAME, because the window
 * name embeds the SERVER session id while the DELETE path only carries the
 * session TAG (`HAPI_SESSION_ID`). This also matches every per-attempt-suffixed
 * variant (`-r1`, `-r2`, ...) that carries the same tag. The pane process tree
 * is killed BEFORE the window (the #849 rationale: `tmux kill-window` only
 * SIGHUPs the foreground process; MCP children in other groups survive).
 *
 * Best-effort: every tmux failure is logged and swallowed so a remote-reap
 * failure can never abort the broader DELETE teardown. Purely additive — it does
 * NOT touch `cleanupGhostWindows` / `detectTmuxNameChanges` (whose claim-set
 * filter was reverted after the #1349 archive+restart regression).
 *
 * Known edge (documented, out of scope per #1600 D1 / tracked by #1603): a window
 * whose claude has ALREADY exited is a `remain-on-exit` dead pane with no readable
 * `HAPI_SESSION_ID`, so it cannot be tag-matched here. This is window-only (no live
 * process / no credit drain) and is NOT produced by the archive->delete path —
 * window B's claude is reliably alive at delete time (the wrapper kill cannot reach
 * it). It remains covered by `hapi launcher reap` — and, when the caller can
 * supply `serverSessionId`, by the #1628 direct path below (exact-name kill
 * never reads the pane env, so dead panes ARE reapable there).
 *
 * #1628: when `serverSessionId` is provided (threaded from the server through
 * the `cleanup-tmux-session` / `reap-remote-window` RPCs — the server is where
 * the window-name-embedded UUID originates), a DIRECT exact-name kill path
 * runs BEFORE the enumeration sweep. The sweep itself stays UNCONDITIONAL: it
 * is the only path for callers without a UUID — the two daemon-internal
 * `stopTmuxSession` callers (run.ts worktree-rollback and daemon-stop)
 * INTENTIONALLY omit `serverSessionId` because the daemon holds no server
 * UUID at those points; do not invent a UUID lookup for them. Old-server →
 * new-daemon version skew likewise degrades safely (param absent →
 * enumeration-only → pre-#1628 behavior).
 */
export async function reapRemoteLauncherWindows(
  hapiSessionId: string,
  serverSessionId?: string
): Promise<number> {
  const remoteTmux = new TmuxManager({
    sessionName: configuration.tmuxRemoteSessionName,
    socketName: configuration.tmuxRemoteSessionName,
  });

  let reaped = 0;
  try {
    if (!(await remoteTmux.sessionExists())) {
      return 0;
    }

    // #1628 DIRECT PATH (runs FIRST when the caller supplied the server
    // session UUID): kill the deterministically-named window(s) via tmux
    // server-side exact-name resolution (`<session>:=<name>`), bypassing the
    // client-side list-windows output that is blind to fresh windows in the
    // daemon process context on tmux 3.4+ (SL7/WSL2 — the #1628 root cause).
    // Safety invariant: only per-session launcher windows live in
    // `hapimatic-remote`, and every candidate name embeds the TARGET
    // session's own UUID — an exact-name kill cannot resolve to another
    // session's window, so tag verification is deliberately skipped (it
    // would re-add the /proc walk AND make remain-on-exit dead panes
    // unreapable here). Probe ALL candidates without breaking on first hit:
    // a dead -r1 pane and a live -r2 can momentarily coexist during
    // burst-load retries. Any error falls through to the enumeration sweep
    // below (Fallback Preservation Rule) — never return early.
    if (serverSessionId) {
      try {
        for (const name of buildRemoteWindowCandidateNames(serverSessionId)) {
          // Null for a dead pane too (#4453): then only the window is ended.
          const panePid = await remoteTmux.getWindowPidByExactName(name);
          if (panePid) {
            try {
              const result = await killProcessTree(panePid);
              if (result.killed.length > 0) {
                logger.info(
                  `[TmuxSpawnAdapter] #1628: killed ${result.killed.length} descendant process(es) of remote-launcher pane PID ${panePid} for window "${name}" (direct path)`
                );
              }
              if (result.survived.length > 0) {
                logger.warn(
                  `[TmuxSpawnAdapter] #1628: ${result.survived.length} remote-launcher process(es) survived kill: ${result.survived.join(", ")}`
                );
              }
            } catch (error) {
              logger.debug(
                `[TmuxSpawnAdapter] #1628: error killing remote-launcher process tree for PID ${panePid}:`,
                error
              );
            }
          }
          const killed = await remoteTmux.killWindowByExactName(
            remoteLauncherWindowTarget(remoteTmux, name)
          );
          if (killed) {
            reaped++;
            logger.info(
              `[TmuxSpawnAdapter] #1628: reaped orphan remote-launcher window "${name}" for session ${hapiSessionId} (direct path)`
            );
          }
        }
      } catch (error) {
        logger.warn(
          `[TmuxSpawnAdapter] #1628: direct-path reap for ${serverSessionId} hit an error (falling through to enumeration):`,
          error
        );
      }
    }

    const windows = await remoteTmux.listWindows();
    for (const window of windows) {
      if (!window.name.startsWith(TMUX_REMOTE_WINDOW_PREFIX)) continue;

      // The window NAME embeds the server session id; the canonical tag lives in
      // the pane's HAPI_SESSION_ID env — match on that (what the DELETE path has).
      // #1609: per-window ops use the row's own INDEX, not its name — name-based
      // lookups re-run list-windows, which is stale on tmux 3.4+ from the daemon
      // process context (the same root cause as the SL7 spawn failure).
      const windowTag = await remoteTmux.getWindowHapiSessionId(window.index);
      if (!shouldReapRemoteWindow(window.name, windowTag, hapiSessionId))
        continue;

      // Kill the pane process tree (real claude + MCP children) BEFORE the
      // window. Never a dead pane's pid (#4453): it may be another process now.
      const panePid = await remoteTmux.getLivePanePid(window.index);
      if (panePid) {
        try {
          const result = await killProcessTree(panePid);
          if (result.killed.length > 0) {
            logger.info(
              `[TmuxSpawnAdapter] #1600: killed ${result.killed.length} descendant process(es) of remote-launcher pane PID ${panePid} for ${hapiSessionId}`
            );
          }
          if (result.survived.length > 0) {
            logger.warn(
              `[TmuxSpawnAdapter] #1600: ${result.survived.length} remote-launcher process(es) survived kill: ${result.survived.join(", ")}`
            );
          }
        } catch (error) {
          logger.debug(
            `[TmuxSpawnAdapter] #1600: error killing remote-launcher process tree for PID ${panePid}:`,
            error
          );
        }
      }

      const killed = await remoteTmux.killWindow(
        remoteLauncherWindowTarget(remoteTmux, window.index)
      );
      if (killed) {
        reaped++;
        logger.info(
          `[TmuxSpawnAdapter] #1600: reaped orphan remote-launcher window "${window.name}" for session ${hapiSessionId}`
        );
      } else {
        logger.warn(
          `[TmuxSpawnAdapter] #1600: failed to kill remote-launcher window "${window.name}" for session ${hapiSessionId} (window may already be gone)`
        );
      }
    }
  } catch (error) {
    // Best-effort: a remote-reap failure must never abort the DELETE teardown.
    logger.warn(
      `[TmuxSpawnAdapter] #1600: remote-launcher reap for ${hapiSessionId} hit an error (continuing):`,
      error
    );
  }

  return reaped;
}

/**
 * Issue #1731: reap a genuinely-dead (paneDead) daemon-tracked tmux window.
 *
 * Called from the orphan-cleanup heartbeat's `paneDead` branch
 * (`daemon/run.ts`) AFTER the session is removed from `pidToTrackedSession`.
 * Returns `true` iff a window was killed.
 *
 * SAFE-BY-SCOPE (KD2): callers invoke this ONLY when `isPaneDead` is already
 * `true`, so it never touches a live-child window (R2) or an idle-shell
 * archive-for-reconnect window (R3, pane NOT dead). `archiveSession`
 * deliberately leaves window A as an idle `; exec bash` shell (`pane_dead=0`),
 * which is the idle-shell branch — never this one.
 *
 * The tmux server tests the pane again in the same command that ends the window
 * (#4453), so a session that respawned into it after the caller's read is kept.
 *
 * Best-effort: `TmuxManager.killWindowIf` never throws, but the try/catch here is
 * defense-in-depth so a change of that contract can never abort the daemon's 60s
 * heartbeat loop.
 *
 * Scope boundary (R4): this only reaps the per-instance daemon tmux window
 * inventory — it does NOT change the record-based count surfaces
 * (`sessions list`, web UI, `/federation/info`). See issue #1731 KD-A.
 */
export async function reapDeadPaneWindow(
  tmux: TmuxManager,
  // #4218 R13: an OWNED target only — the caller mints it with
  // resolveOwnedWindow(tmux, session.tmuxWindowId ?? session.tmuxWindow, tag).
  // A persisted @N is not enough: after a tmux-server restart it can name
  // another session's window.
  windowTarget: OwnedWindowTarget
): Promise<boolean> {
  try {
    return (await tmux.killWindowIf(windowTarget, "pane-dead")) === "killed";
  } catch (error) {
    logger.debug(
      `[TmuxSpawnAdapter] #1731: reapDeadPaneWindow("${windowTarget}") error:`,
      error
    );
    return false;
  }
}

/**
 * Issue #2683: set the `@hapi_archive` window user-option on a session's window,
 * marking it a DELIBERATE archive-for-reconnect so the orphan reconciliation
 * reaper (`reconcileOrphanWindows`) preserves it. Mirrors `renameTmuxWindow`'s
 * sessionId→window resolution via the persisted session store. Called by the
 * server BEFORE `killSession` for a live-session archive (see
 * sessionLifecycleOps.archiveSession `preserveForReconnect`). Best-effort +
 * idempotent (re-applying the option is a ms-scale no-op).
 */
export async function setArchiveTag(
  hapiSessionId: string
): Promise<{ success: boolean; message?: string }> {
  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
  });
  const store = createSessionStore(configuration.happyHomeDir);
  const session = await store.get(hapiSessionId);
  const windowName = session?.tmuxWindow;
  if (!windowName) {
    logger.debug(
      `[TmuxSpawnAdapter] #2683 setArchiveTag: no tmux window for session ${hapiSessionId}`
    );
    return { success: false, message: "Session has no tmux window" };
  }
  // #3734/#4218: tag only a window this session OWNS — tagging another
  // session's window (a same-named sibling, or the holder of a recycled @N
  // after a tmux-server restart) would let it survive an orphan reap it should
  // not, and mis-classify it on a later crash.
  const owned = await resolveOwnedWindow(
    tmux,
    session?.tmuxWindowId ?? windowName,
    hapiSessionId
  );
  if (owned.kind !== "owned") {
    const why = describeOwnershipFailure(owned);
    logger.warn(
      `[TmuxSpawnAdapter] #2683 setArchiveTag: window "${windowName}" is not provably session ${hapiSessionId}'s (${why}) — not tagging`
    );
    return {
      success: false,
      message: `Session window is not owned by this session (${why})`,
    };
  }
  const ok = await tmux.setWindowOption(
    owned.target,
    TMUX_ARCHIVE_USER_OPTION,
    "1"
  );
  if (ok) {
    logger.info(
      `[TmuxSpawnAdapter] #2683 tagged archive-for-reconnect window "${windowName}" (session ${hapiSessionId})`
    );
  } else {
    logger.warn(
      `[TmuxSpawnAdapter] #2683 setArchiveTag failed to tag window "${windowName}" (session ${hapiSessionId})`
    );
  }
  return { success: ok };
}

/**
 * Issue #2683: signature the pane-start-command of a daemon-spawned SESSION
 * window carries (`env -u … bash '/tmp/hapi-spawn-<id>.sh' ; … ; exec env -u …
 * bash`, built by `buildPaneInitialCommand`). It survives the trailing exec, so
 * it positively distinguishes a leaked session window from the `ensureSession`
 * placeholder / any non-session window.
 */
export const HAPI_SPAWN_PANE_SIGNATURE = "hapi-spawn-";

/**
 * Issue #2683: consecutive maintenance-loop ticks (~60s each) a window must be
 * observed as a death-orphan before it is reaped. The debounce gives a just-
 * archived window time for its `@hapi_archive` tag write to land and absorbs a
 * window that is idle for a moment only.
 */
export const ORPHAN_REAP_DEBOUNCE_TICKS = 2;

/**
 * Issue #4453: the kinds of doubt {@link reconcileOrphanWindows} has logged for
 * a window it keeps, by `@N`. The loop runs once a minute and a session can sit
 * in such a window for days, so each kind is logged once. A kind is the window's
 * session and the doubt without its numbers: one that names a process can meet a
 * new one on every look, and a new tmux server gives the same `@N` to another
 * session's window. Emptied of the windows that are gone.
 */
const loggedOrphanDoubts = new Map<string, Set<string>>();

/** Test-only: forget which doubts were logged. */
export function resetOrphanDoubtLogForTest(): void {
  loggedOrphanDoubts.clear();
}

/**
 * Issue #2683: the LEAK FIX. Reconcile the FULL daemon tmux inventory against the
 * set of active tracked windows + the `@hapi_archive` tag, reaping death-orphan
 * idle-shell windows the `pidToTrackedSession`-only maintenance loop can never
 * see (they were untracked by the idle-shell branch WITHOUT being reaped, or
 * leaked by a failed `cleanup-tmux-session` delete — #2683 findings 1/6).
 *
 * SAFETY (load-bearing — this runs on prod):
 *  - Only touches windows POSITIVELY identified as leaked session panes via the
 *    `hapi-spawn-` `pane_start_command` signature — NEVER the placeholder window.
 *  - Ends a window only when it is PROVEN that nothing runs in it (#4453):
 *    `readWindowState`, the same reading a daemon start uses, on the window's
 *    `@N`. "No child" alone is no proof: a session typed as `exec hapi claude`
 *    takes the shell's place and has no child until Claude starts. A process
 *    that carries a session's tag, something nothing names, a fault, half an
 *    answer or another process than the one `windows` names keeps the window,
 *    and each kind of doubt is logged once.
 *  - Ends a DEAD pane only when its window carries no session's identity, tested
 *    by tmux in the command that ends it (#4453, D-4453-3 A).
 *  - Never ends a window with more than one pane (#4453): somebody split it, and
 *    only its active pane was read. tmux tests that in the command that ends it.
 *  - Preserves deliberate archive-for-reconnect windows via `@hapi_archive`.
 *  - Preserves active sessions via `activeWindowIndexes` (by INDEX, not name —
 *    #3734 Task 2(d): a same-named leaked duplicate has a different index, so
 *    name-keying would spare it; and it kills by `@N`, never a name first-match).
 *  - Requires ORPHAN_REAP_DEBOUNCE_TICKS consecutive observations before reaping.
 *  - Does NOT touch `decideWrapperAlive` / the `!paneDead` predicate.
 *
 * #2646 CONTRACT (childless-shell invariant): this reaper — like
 * `decideWrapperAlive` and `computeEffectiveCount` — depends on the pane running
 * `bash <script> ; … ; exec … bash` (`buildPaneInitialCommand`) so a dead Claude
 * leaves a childless pane PID. #2646's bwrap jail MUST wrap only the launch inside
 * the script and keep the trailing `exec … bash` host-side, else a
 * dead session's pane keeps the jail child forever and this predicate never
 * matches. #2683's churn test MUST run with HAPI_OMNIBOX_SANDBOX=1 to guard it.
 *
 * Returns the names of reaped windows. Mutates `debounce` in place. Best-effort:
 * a failed end never throws (mirrors reapDeadPaneWindow #1731).
 */
export async function reconcileOrphanWindows(
  tmux: Pick<
    TmuxManager,
    | "listWindowIdentities"
    | "probePaneState"
    | "isWindowAlive"
    | "getWindowHapiSessionId"
    | "windowIsIdleShell"
    | "killWindowIf"
  >,
  windows: TmuxWindow[],
  activeWindowIndexes: Set<number>,
  debounce: Map<number, number>
): Promise<string[]> {
  const reaped: string[] = [];
  const candidatesThisTick = new Set<number>();
  // `windows` has no `@N`. A failed listing reads as [], so it ends nothing.
  let identities: TmuxWindow[] | null = null;

  for (const w of windows) {
    // Positive session-window identification (excludes placeholder / control).
    if (!w.paneStartCommand?.includes(HAPI_SPAWN_PANE_SIGNATURE)) continue;
    // #3734 Task 2(d): preserve the active tracked windows by INDEX, not name.
    // A leaked duplicate that shares a tracked session's NAME has a DIFFERENT
    // index, so name-keying would wrongly SPARE it (leak); index-keying reaps
    // it. Index is stable per window (renumber-windows off) and collision-free.
    if (activeWindowIndexes.has(w.index)) continue;
    // Deliberate archive-for-reconnect — positively tagged, preserve.
    if (w.archiveTag) continue;
    // A falsy pane PID is a tmux fault → preserve.
    if (!w.panePid && !w.paneDead) continue;
    identities ??= await tmux.listWindowIdentities();
    const row = identities.find(r => r.index === w.index);
    if (!row?.id) continue;
    // #4453: a dead pane whose window carries no identity belongs to no session
    // that could end it, so it is ended here. One with an identity waits for its
    // delete or the next daemon start, which end it by ownership.
    if (w.paneDead && row.identity) continue;
    // #4453: the proof is made on the `@N` the kill below names, and only while
    // that window holds the process `w` names: the checks above were made on `w`,
    // and its index can lead to another window by now.
    try {
      const state = await readWindowState(tmux, row.id, w.panePid);
      if (state !== (w.paneDead ? "dead" : "idle")) continue;
    } catch (error) {
      const doubt = error instanceof Error ? error.message : String(error);
      const kind = `${row.identity} ${doubt.replace(/\d+/g, "#")}`;
      const logged = loggedOrphanDoubts.get(row.id) ?? new Set<string>();
      if (!logged.has(kind)) {
        loggedOrphanDoubts.set(row.id, logged.add(kind));
        logger.info(
          `[TmuxSpawnAdapter] #4453 keeping window ${row.id} "${w.name}" (session ${row.identity ?? "unknown"}, not tracked): ${doubt}`
        );
      }
      continue;
    }
    // Death-orphan candidate. Require sustained observation before reaping.
    candidatesThisTick.add(w.index);
    const ticks = (debounce.get(w.index) ?? 0) + 1;
    if (ticks < ORPHAN_REAP_DEBOUNCE_TICKS) {
      debounce.set(w.index, ticks);
      continue;
    }
    debounce.delete(w.index);
    try {
      // #3734 Task 2(d): never by name, which resolves by first-match and could
      // name a DIFFERENT same-named window. The `@N` is the window just proven,
      // and the server tests it once more as it ends it (#4453): a pane that was
      // respawned since the listing has another pid, and is kept.
      const end = await tmux.killWindowIf(
        reaperWindowTarget({ index: w.index, id: row.id }),
        w.paneDead
          ? "dead-unowned"
          : { panePid: w.panePid as number, onlyPane: true }
      );
      if (end === "killed") {
        reaped.push(w.name);
        logger.info(
          `[TmuxSpawnAdapter] #2683 reaped orphan ${w.paneDead ? "dead-pane" : "idle-shell"} window "${w.name}" (${row.id}, index ${w.index}, untagged, no active session, ${ORPHAN_REAP_DEBOUNCE_TICKS} ticks)`
        );
      }
    } catch (error) {
      // Best-effort — a reap failure must never abort the maintenance loop.
      logger.debug(
        `[TmuxSpawnAdapter] #2683 reconcileOrphanWindows killWindowIf(${row.id}) error:`,
        error
      );
    }
  }

  // Reset the debounce for windows that stopped being candidates (recovered,
  // vanished, or gained children) so a reused index starts fresh next time.
  for (const idx of Array.from(debounce.keys())) {
    if (!candidatesThisTick.has(idx)) debounce.delete(idx);
  }
  if (identities && identities.length > 0) {
    const listed = new Set(identities.map(r => r.id));
    for (const id of Array.from(loggedOrphanDoubts.keys())) {
      if (!listed.has(id)) loggedOrphanDoubts.delete(id);
    }
  }

  return reaped;
}

/** Why the delete path refused to kill a window (#4218 Task 2). */
export type DeleteRefusalReason =
  | "window-gone-with-id"
  | "window-gone"
  | `foreign-identity:${string}`
  | "ambiguous"
  | "unverifiable"
  /** #4453: tmux or /proc did not answer, so the session's own window may run. */
  | "fault";

/**
 * Issue #4218 (pure, CI): the NAME tier of the delete resolver — reached only
 * for a legacy record with no persisted `@N`. `matches` are the windows whose
 * name equals the record's `tmuxWindow`; `procTag` is the `HAPI_SESSION_ID` in
 * the single match's pane tree (read only when its identity is empty). Accepts
 * exactly one match that `tag` owns; everything else refuses with a reason.
 */
export function decideNameKillOwnership(input: {
  matches: ReadonlyArray<{ id: string; identity: string | null }>;
  tag: string;
  procTag: string | null;
}): { accept: string } | { refuse: DeleteRefusalReason } {
  if (input.matches.length === 0) return { refuse: "window-gone" };
  if (input.matches.length > 1) return { refuse: "ambiguous" };
  const only = input.matches[0]!;
  if (only.identity) {
    return only.identity === input.tag
      ? { accept: only.id }
      : { refuse: `foreign-identity:${only.identity}` };
  }
  if (input.procTag === input.tag) return { accept: only.id };
  return input.procTag
    ? { refuse: `foreign-identity:${input.procTag}` }
    : { refuse: "unverifiable" };
}

function refusalFromResult(
  result: Exclude<OwnershipResult, { kind: "owned" }>,
  hadId: boolean
): DeleteRefusalReason {
  if (windowReadFault(result)) return "fault";
  if (result.kind === "fault" && isUnreadableProcess(result.error)) {
    return "unverifiable";
  }
  if (result.kind === "fault" || result.reason === "window-gone") {
    return hadId ? "window-gone-with-id" : "window-gone";
  }
  if (result.reason === "foreign-identity") {
    return `foreign-identity:${result.identity ?? "unknown"}`;
  }
  return "unverifiable";
}

/**
 * Issue #3734/#4218: resolve the window a DELETE may kill — only a window the
 * session OWNS (`@hapi_identity === tag`, or for an identity-less window the
 * pane tree's `HAPI_SESSION_ID === tag`). Tiers, in order:
 *
 *  1. the persisted `@N` — accepted only if it exists AND is owned. An `@N` is
 *     an address within ONE tmux-server lifetime: after a server restart the
 *     same id can name another session's live window (#4238), so existence
 *     alone proves nothing. A stale or recycled id falls through to tier 2.
 *  2. the `@hapi_identity === tag` row (unchanged from #3732).
 *  3. the record's window NAME — only when no `@N` was ever persisted (a
 *     legacy record), and only for exactly one match that is owned
 *     ({@link decideNameKillOwnership}). Never reached for a record that had an
 *     id, so a stale record cannot reach a same-titled live window by name.
 *
 * Anything else refuses with a reason. ⚠️ Legacy windows: ownership of an
 * identity-less window is provable only while Claude (or bwrap) still runs
 * under the pane — an idle `exec bash` pane has no `HAPI_SESSION_ID`, so the
 * common legacy delete REFUSES and `reconcileOrphanWindows` reclaims the window
 * after its debounce. Never kills, never mutates. A tmux or /proc fault in any
 * tier refuses as `fault`, never as one of the other reasons, because those
 * remove the record (#4453).
 */
export async function resolveOwnedWindowForDelete(
  tmux: TmuxManager,
  session: Pick<PersistedSession, "tmuxWindowId" | "tmuxWindow">,
  tag: string
): Promise<{ id: OwnedWindowTarget } | { refuse: DeleteRefusalReason }> {
  const refuseFault = (why: string): { refuse: DeleteRefusalReason } => {
    logger.warn(
      `[TmuxSpawnAdapter] #4453: looking for ${tag}'s window (${session.tmuxWindowId ?? "no stored id"}, "${session.tmuxWindow}") failed, not killing: ${why}`
    );
    return { refuse: "fault" };
  };
  let idTierRefusal: DeleteRefusalReason | null = null;
  if (session.tmuxWindowId) {
    const byId = await resolveOwnedWindow(tmux, session.tmuxWindowId, tag);
    if (byId.kind === "owned") return { id: byId.target };
    const why = windowReadFault(byId);
    if (why) return refuseFault(why);
    idTierRefusal = refusalFromResult(byId, true);
    if (idTierRefusal !== "window-gone-with-id") {
      logger.warn(
        `[TmuxSpawnAdapter] #4218: persisted window id ${session.tmuxWindowId} for ${tag} is not this session's window (${idTierRefusal}) — stale id from an earlier tmux-server lifetime?`
      );
    }
  }

  // One listing serves the identity tier and the name tier.
  let decision: ReturnType<typeof decideNameKillOwnership>;
  try {
    const rows = await tmux.listWindowsWithIdentity();
    const own = rows.find(r => r.identity === tag);
    if (own) {
      const byIdentity = await resolveOwnedWindow(tmux, own.id, tag);
      if (byIdentity.kind === "owned") return { id: byIdentity.target };
      const why = windowReadFault(byIdentity);
      if (why) return refuseFault(why);
    }

    if (idTierRefusal) return { refuse: idTierRefusal };
    if (!session.tmuxWindow) return { refuse: "window-gone" };

    const matches = rows.filter(w => w.name === session.tmuxWindow);
    const single = matches.length === 1 ? matches[0] : undefined;
    const procTag =
      single && !single.identity
        ? await tmux.probeWindowHapiSessionId(single.id).catch(error => {
            if (isUnreadableProcess(error)) return null;
            throw error;
          })
        : null;
    decision = decideNameKillOwnership({ matches, tag, procTag });
  } catch (error) {
    return refuseFault(describeOwnershipFailure({ kind: "fault", error }));
  }
  if ("refuse" in decision) return decision;
  const byName = await resolveOwnedWindow(tmux, decision.accept, tag);
  if (byName.kind === "owned") return { id: byName.target };
  return { refuse: refusalFromResult(byName, false) };
}

/**
 * Issue #849/#3734/#4218: kill a window AND its full process tree. The choke
 * point every daemon-socket kill-with-tree goes through: it RE-CHECKS
 * ownership first (`resolveOwnedWindow` on the `@N`), so a stale `@N` that now
 * names another session's window is never killed — the window of exposure
 * shrinks to a tmux-server restart between this check and the kill. Any result
 * but `owned` refuses; a tmux fault is logged as a fault, never as a stale id
 * (the refusal is the same, the diagnosis is not). killProcessTree runs
 * BEFORE kill-window because kill-window only SIGHUPs the pane's foreground
 * process — MCP servers in other process groups survive (#849).
 *
 * #4453: the pane is read before anything is ended. A read that fails is a
 * `fault` and ends nothing, so a retry still finds the whole process tree. A dead
 * pane's pid is never tree-killed: any process can have it by now. tmux ends the
 * window only while it still holds that pane, so this end keeps a respawn that
 * landed meanwhile, which is a `fault` too. The identity reap of the same stop or
 * first delete can still end that respawn, as before. `killed` says that the
 * window was ended or that tmux shows none, which an empty answer says too.
 * Best-effort throughout (never throws).
 *
 * `onlyIts`, for a delete that was put off (#4453): the window may be another
 * session's by now, so it is asked right before anything is ended
 * ({@link whyNotOnlyIts}), and a window with a second pane is never ended.
 *
 * DAEMON socket only — never call it for a `hapimatic-remote` window, where
 * `@hapi_identity` is a display name (`reapRemoteLauncherWindows` matches those
 * by `HAPI_SESSION_ID` instead).
 */
export async function killWindowWithTreeOutcome(
  tmux: TmuxManager,
  target: OwnedWindowTarget,
  tag: string,
  onlyIts = false
): Promise<"killed" | "not-owned" | "fault" | { left: string }> {
  const owned =
    typeof target === "string"
      ? await resolveOwnedWindow(tmux, target, tag)
      : null;
  if (owned?.kind !== "owned") {
    let why: string;
    if (owned === null) {
      why = "a numeric target cannot be ownership-checked";
    } else if (
      owned.kind === "not-owned" &&
      owned.reason === "foreign-identity"
    ) {
      why = `${describeOwnershipFailure(owned)} — stale id from an earlier tmux-server lifetime`;
    } else {
      why = describeOwnershipFailure(owned);
    }
    logger.warn(
      `[TmuxSpawnAdapter] #4218: window ${target} is not provably ${tag}'s (${why}) — not killing`
    );
    return owned && windowReadFault(owned) ? "fault" : "not-owned";
  }
  // Act on the window that was CHECKED: the verified `@N`, never the original
  // target (a name would re-resolve to the FIRST same-named window, which can
  // be a sibling's).
  const verified = owned.target;
  let pane: PaneState;
  try {
    pane = await tmux.probePaneState(verified);
  } catch (error) {
    if (isAbsentTmuxSessionError(error)) return "killed";
    logger.warn(
      `[TmuxSpawnAdapter] #4453: the pane of ${tag}'s window ${verified} could not be read, ending nothing: ${error instanceof Error ? error.message : String(error)}`
    );
    return "fault";
  }
  if (!pane.exists) return "killed";
  const panePid = pane.panePid;
  if (panePid === null) {
    logger.warn(
      `[TmuxSpawnAdapter] #4453: tmux gave no pid for the pane of ${tag}'s window ${verified}, ending nothing`
    );
    return "fault";
  }
  if (!pane.paneDead) {
    const left = onlyIts ? await whyNotOnlyIts(tmux, verified, tag) : null;
    if (left) {
      logger.warn(
        `[TmuxSpawnAdapter] #4453: ${tag}'s window ${verified} is left as it is: ${left}`
      );
      return { left };
    }
    try {
      const result = await killProcessTree(panePid);
      if (result.killed.length > 0) {
        logger.info(
          `[TmuxSpawnAdapter] Killed ${result.killed.length} descendant processes of PID ${panePid}`
        );
      }
      if (result.survived.length > 0) {
        logger.warn(
          `[TmuxSpawnAdapter] ${result.survived.length} processes survived kill: ${result.survived.join(", ")}`
        );
      }
    } catch (error) {
      logger.debug(
        `[TmuxSpawnAdapter] Error killing process tree for PID ${panePid}:`,
        error
      );
    }
  }
  await tmux.resetWindowTerminal(verified);
  await sleep(100);
  const end = await tmux.killWindowIf(
    verified,
    onlyIts ? { panePid, onlyPane: true } : { panePid }
  );
  if (end === "kept") {
    logger.warn(
      `[TmuxSpawnAdapter] #4453: ${tag}'s window ${verified} has another pane than the one that was ended, leaving it`
    );
    if (onlyIts) return { left: "it has another pane" };
  }
  return end === "killed" || end === "gone" ? "killed" : "fault";
}

/**
 * Issue #4453: why the living pane of `id` is not shown to hold only the session
 * `tag`, or null when it does: nothing but its own processes, or an empty shell. A
 * window keeps the identity of the session that ended in it, and a person can begin
 * another one in the shell it left, or beside it. A read that fails is a reason too.
 * Without a /proc there is nothing to ask, and what tmux says stands, as in
 * `sessionRunsBelowTmux`.
 */
async function whyNotOnlyIts(
  tmux: TmuxManager,
  id: OwnedWindowTarget,
  tag: string
): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    const other = await tmux.othersInWindow(String(id), tag);
    if (other === null || (await tmux.windowIsIdleShell(String(id))))
      return null;
    return other
      ? `session ${other} runs in it`
      : "something runs in it, and nothing shows whose it is";
  } catch (error) {
    return `what runs in it could not be read (${describeTmuxFailure(error)})`;
  }
}

/** {@link killWindowWithTreeOutcome} as a boolean: true when the window is gone. */
export async function killWindowWithTree(
  tmux: TmuxManager,
  target: OwnedWindowTarget,
  tag: string
): Promise<boolean> {
  return (await killWindowWithTreeOutcome(tmux, target, tag)) === "killed";
}

/** Issue #7392 (R9): what `endOwnStartupWindow` did. */
export type OwnStartupWindowOutcome =
  | "ended"
  | "not-owned"
  | "pane-replaced"
  | "fault";

/**
 * Issue #7392 (R9, Lead PM ruling D-A): a failed startup attempt that created
 * its own window and skipped the tag cleanup ends exactly that window, by its
 * own `@N` and never by the tag, and only while the pane is still the shell the
 * attempt launched (`expectedPanePid`): a newer attempt that respawned into
 * the window has replaced it, and then nothing is killed. The tmux server makes
 * that last test in the command that ends the window (#4453), so a respawn that
 * lands after the process tree was ended is kept. A dead pane's pid is never
 * tree-killed. Never touches the store record, another window, the tag's identity
 * duplicates or the remote socket. DAEMON socket only. Best-effort: never throws.
 */
export async function endOwnStartupWindow(
  windowId: string,
  tag: string,
  expectedPanePid: number,
  deps: {
    tmux?: TmuxManager;
    killTree?: (pid: number) => Promise<unknown>;
    isAlive?: (pid: number) => boolean;
  } = {}
): Promise<OwnStartupWindowOutcome> {
  // #4453: "no such window" can be an empty answer of tmux, so the attempt's own
  // shell is asked. Not `runsUnseen`: a newer attempt of the tag may well run.
  const saidGone = (): OwnStartupWindowOutcome =>
    (deps.isAlive ?? isProcessAlive)(expectedPanePid) ? "fault" : "ended";
  try {
    const tmux =
      deps.tmux ??
      new TmuxManager({
        sessionName: configuration.tmuxSessionName,
        socketName: configuration.tmuxSessionName,
        readTimeoutMs: TMUX_READ_TIMEOUT_MS,
      });
    const owned = await resolveOwnedWindow(tmux, windowId, tag);
    if (owned.kind === "fault") return "fault";
    if (owned.kind !== "owned") return "not-owned";
    const verified = owned.target;
    const pane = await tmux.probePaneState(verified);
    if (!pane.exists) return saidGone();
    if (pane.panePid !== expectedPanePid) return "pane-replaced";
    if (!pane.paneDead) {
      await (deps.killTree ?? killProcessTree)(expectedPanePid);
    }
    const end = await tmux.killWindowIf(verified, { panePid: expectedPanePid });
    if (end === "kept") return "pane-replaced";
    if (end === "gone") return saidGone();
    return end === "killed" ? "ended" : "fault";
  } catch (error) {
    logger.warn(
      `[TmuxSpawnAdapter] #7392: ending ${tag}'s own startup window ${windowId} failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return "fault";
  }
}

/**
 * Issue #3732 Task 4: reap EVERY window carrying this session's `@hapi_identity`
 * (leaked duplicates whose kill RPC missed — the ms1 6-window case), EXCEPT the
 * window already handled (`exceptId`). Exact-TAG equality only — never touches
 * another session's window. Each target is minted by `resolveOwnedWindow` and
 * killed via {@link killWindowWithTreeOutcome} (which re-checks ownership).
 *
 * `found`: how many windows of the session the listing had. `reaped`: the `@N` of
 * each one ended. `fault` (#4453): why a window of the session can still be there,
 * or null when the listing and every row were answered. `onlyIts`: as for
 * {@link killWindowWithTreeOutcome}.
 */
async function reapWindowsByIdentity(
  tmux: TmuxManager,
  hapiSessionId: string,
  exceptId: string | null,
  onlyIts: boolean
): Promise<{ found: number; reaped: string[]; fault: string | null }> {
  const reaped: string[] = [];
  let found = 0;
  let fault: string | null = null;
  let rows: Array<{ id: string; identity: string | null }>;
  try {
    rows = await tmux.listWindowsWithIdentity();
  } catch (error) {
    const why = describeOwnershipFailure({ kind: "fault", error });
    logger.warn(
      `[TmuxSpawnAdapter] #4453: the windows of ${hapiSessionId} could not be listed (${why})`
    );
    return { found, reaped, fault: `listing its windows failed (${why})` };
  }
  for (const row of rows) {
    if (row.identity !== hapiSessionId || row.id === exceptId) continue;
    found++;
    const owned = await resolveOwnedWindow(tmux, row.id, hapiSessionId);
    if (owned.kind !== "owned") {
      const why = describeOwnershipFailure(owned);
      logger.warn(
        `[TmuxSpawnAdapter] #4218: identity reap skipped window ${row.id} for ${hapiSessionId} (${why})`
      );
      if (windowReadFault(owned)) {
        fault ??= `reading window ${row.id} failed (${why})`;
      }
      continue;
    }
    logger.info(
      `[TmuxSpawnAdapter] #3732 delete-dedupe: reaping leaked duplicate window ${row.id} for session ${hapiSessionId}`
    );
    const end = await killWindowWithTreeOutcome(
      tmux,
      owned.target,
      hapiSessionId,
      onlyIts
    );
    if (end === "killed") reaped.push(row.id);
    fault ??= whyStillThere(row.id, end);
  }
  return { found, reaped, fault };
}

/** Issue #4453: why a window can still be there after a try to end it, or null. */
function whyStillThere(
  id: string,
  end: Awaited<ReturnType<typeof killWindowWithTreeOutcome>>
): string | null {
  if (typeof end === "object") return `window ${id} is left: ${end.left}`;
  return end === "fault" ? `ending window ${id} failed` : null;
}

/** Issue #4453: what a delete did. `reason` says why a kill was deferred. */
export interface StopTmuxSessionResult {
  outcome: "removed" | "not-found" | "kill-deferred";
  reason?: string;
}

/**
 * Remove the session's own Codex home, `<HAPI_HOME>/codex-homes/<hapiSessionId>`, as
 * part of its delete. Never throws.
 *
 * Issue #7606: `recorded`, the path in the session's record, is never what is removed,
 * because the record lies in a folder that sandboxed sessions write. Every spawn records
 * the session's own home, so any other path there is left alone, with one line.
 */
async function removeSessionCodexHome(
  hapiSessionId: string,
  recorded: unknown
): Promise<void> {
  const own = resolvePath(
    configuration.happyHomeDir,
    "codex-homes",
    hapiSessionId
  );
  if (typeof recorded !== "string" || resolvePath(recorded) !== own) {
    logger.warn(
      `[TmuxSpawnAdapter] #7606: the record of session ${hapiSessionId} names a Codex home other than ${own}; that place is left alone`
    );
  }
  try {
    const codexHomes = openOwnFolder(configuration.happyHomeDir, [
      "codex-homes",
    ]);
    try {
      await removeOwnEntryInTurns(codexHomes, hapiSessionId);
    } finally {
      codexHomes.close();
    }
  } catch (err) {
    if (err instanceof NotOwnPlaceError) {
      logger.warn(
        `[TmuxSpawnAdapter] #7606: the Codex home of session ${hapiSessionId} was not removed: ${err.message}`
      );
    } else if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.debug(
        `[TmuxSpawnAdapter] Failed to remove codexHome ${own}: ${err}`
      );
    }
  }
}

/**
 * What `cleanup-tmux-session` tells the hub for each outcome (#4453). The hub's row
 * is gone before it asks (#6656; an older hub drops it afterwards, whatever it
 * hears), and it logs one error row when the outcome is not "removed"; after
 * "kill-deferred" this daemon keeps its own record and tries again.
 */
export const STOP_TEXTS: Record<StopTmuxSessionResult["outcome"], string> = {
  removed: "Tmux session cleaned up",
  "not-found": "Session not found in tmux store (may already be cleaned up)",
  "kill-deferred": "tmux fault: window kill deferred; daemon retries",
};

/**
 * Stop a tmux-backed session: false only when no record of it was found. A window
 * end that a tmux fault stopped reads as true here, and the record is still there
 * ({@link stopTmuxSessionWithOutcome} tells the two apart).
 */
export async function stopTmuxSession(
  hapiSessionId: string,
  serverSessionId?: string
): Promise<boolean> {
  const { outcome } = await stopTmuxSessionWithOutcome(
    hapiSessionId,
    serverSessionId
  );
  return outcome !== "not-found";
}

/**
 * End a session's windows and remove its record.
 *
 * `kill-deferred` (#4453): tmux did not answer for a window of this session, or
 * did not end it, or shows none while the session runs on ({@link runsUnseen}), so
 * its Claude may still run. The record and its codex home then stay, because
 * without them nothing finds that window again. Not covered: a fault inside
 * `reapRemoteLauncherWindows`, which reads as nothing to reap.
 *
 * `mode`: a `"delete"`, which the hub asked for, also marks such a record
 * (`pendingKill`), and the daemon's minute loop then tries again. A `"stop"` (a
 * stop, or the clean-up of a failed startup) does not: the hub can still hold that
 * session, so a later try could end one that somebody uses. `"retry"` is that
 * later try: it acts only on a record that is still marked, and leaves the remote
 * socket, whose reads have no bound, to the delete that came first. The mark
 * belongs to one session: whatever `mode`, a window of a marked record is ended
 * only when nothing but that session is shown to run in it.
 */
export async function stopTmuxSessionWithOutcome(
  hapiSessionId: string,
  serverSessionId?: string,
  mode: "stop" | "delete" | "retry" = "stop"
): Promise<StopTmuxSessionResult> {
  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
    readTimeoutMs: TMUX_READ_TIMEOUT_MS,
  });
  const store = createSessionStore(configuration.happyHomeDir);

  // #1600: reap the tmux-LAUNCHER's remote window FIRST — unconditionally,
  // BEFORE the window-A store-record early-return below. Under
  // HAPI_CLAUDE_LAUNCHER=tmux the real claude lives in a separate
  // `hapimatic-remote` window that the window-A teardown never touches; this
  // is the only DELETE-path reaper for it. Running it before the `!session`
  // guard guarantees the remote window is reaped even when the window-A store
  // record is already gone (e.g. a prior partial cleanup).
  if (mode !== "retry") {
    await reapRemoteLauncherWindows(hapiSessionId, serverSessionId);
  }

  const session = await store.get(hapiSessionId);
  if (!session || (mode === "retry" && !session.pendingKill)) {
    logger.debug(`[TmuxSpawnAdapter] Session not found: ${hapiSessionId}`);
    return { outcome: "not-found" };
  }

  // #3734/#3732/#4218: kill only a window this session OWNS — never one found
  // by the collision-prone name, and never a persisted `@N` that a tmux-server
  // restart handed to another session (the bug #4218 fixes). Kill the window's
  // process tree BEFORE the window (kill-window only SIGHUPs the foreground —
  // MCP servers in other process groups survive, #849), then reap EVERY leaked
  // duplicate carrying this session's @hapi_identity (#3732 Task 4a).
  //
  // Refuse-path contract (#4218 R1): a GENUINE refusal (the window is gone, or it
  // is another session's) skips ONLY the kill. The identity reap below, the
  // codexHome cleanup and the store removal still run. A refusal for a tmux fault
  // is no answer about the window, so it defers (#4453). No early return here:
  // the identity reap runs either way.
  const resolved = await resolveOwnedWindowForDelete(
    tmux,
    session,
    hapiSessionId
  );
  // Set when the window was ended or tmux shows none (an empty answer says that
  // too, so /proc is asked below). After any other answer the identity reap looks.
  let handledId: string | null = null;
  let endFault: string | null = null;
  const onlyIts = Boolean(session.pendingKill);
  if ("id" in resolved) {
    const end = await killWindowWithTreeOutcome(
      tmux,
      resolved.id,
      hapiSessionId,
      onlyIts
    );
    if (end === "killed") handledId = String(resolved.id);
    endFault = whyStillThere(String(resolved.id), end);
    logger.debug(
      `[TmuxSpawnAdapter] ${end === "killed" ? "Reset and killed" : "Could not kill"} tmux window ${resolved.id} (session ${hapiSessionId})`
    );
  } else if (resolved.refuse !== "fault") {
    logger.warn(
      `[TmuxSpawnAdapter] #4218: delete of ${hapiSessionId} refused to kill a window (${resolved.refuse}) — the refused window is not killed by this delete`
    );
  }

  // #3732 Task 4a: reap any REMAINING windows carrying this session's identity
  // (leaked duplicates whose kill RPC missed). Skips the window already handled
  // above (handledId). Exact-TAG equality — never another session's window.
  const reap = await reapWindowsByIdentity(
    tmux,
    hapiSessionId,
    handledId,
    onlyIts
  );
  if (reap.reaped.length > 0) {
    logger.info(
      `[TmuxSpawnAdapter] #3732 delete-dedupe: reaped ${reap.reaped.length} leaked duplicate window(s) for session ${hapiSessionId}`
    );
  }

  // #4453: what is still open after the reap, which is the second try.
  let pending = reap.fault;
  if ("id" in resolved) {
    if (!reap.reaped.includes(String(resolved.id))) pending ??= endFault;
  } else if (resolved.refuse === "fault" && reap.found === 0) {
    pending ??= "its window could not be read";
  }
  // Last, right before the record goes: every "gone" above is tmux's word. Twice,
  // because a process that was just ended can still be on its way out.
  if (pending === null && runsUnseen(hapiSessionId) !== null) {
    await sleep(1_000);
    pending = runsUnseen(hapiSessionId);
  }
  if (pending !== null) {
    const window = session.tmuxWindowId ?? `"${session.tmuxWindow}"`;
    logger.warn(
      `[TmuxSpawnAdapter] #4453: ${hapiSessionId} is not removed: its window ${window} may still run (${pending})`
    );
    const reason = `window ${window}: ${pending}`;
    if (mode === "delete") {
      const marked = await store
        .markPendingKill(hapiSessionId, reason)
        .catch((error: unknown) => {
          logger.debug(`[TmuxSpawnAdapter] #4453: marking failed: ${error}`);
          return false;
        });
      if (!marked) {
        logger.warn(
          `[TmuxSpawnAdapter] #4453: ${hapiSessionId} could not be marked, so its window is not tried again`
        );
      }
    }
    return { outcome: "kill-deferred", reason };
  }

  // Issue #1082 (ruling D4): remove the durable per-session CODEX_HOME on
  // delete (holds auth.json/config.toml + the sessions/ resume JSONL). This is
  // the counterpart to #1733's delete-on-exit for the direct-spawn path — for
  // tmux the dir is SESSION-lifetime, so it's reclaimed here (and orphan-GC'd
  // by recovery for crash cases). Best-effort — must not block teardown.
  if (session.codexHome) {
    await removeSessionCodexHome(hapiSessionId, session.codexHome);
  }

  // Remove from store
  await store.remove(hapiSessionId);
  logger.info(
    `[TmuxSpawnAdapter] Session stopped and removed: ${hapiSessionId}`
  );

  return { outcome: "removed" };
}

// ==================== Window ownership routing (issue #4038) ====================
//
// A persisted `@N` is unique only within ONE tmux-server lifetime: after a
// server restart tmux numbers windows from `@0` again, so an old record's `@N`
// can address ANOTHER session's live window. The rename detector used to read
// that window's title and push it onto the old session (the cross-write), the
// rename sync renamed the other session's window (the reverse cross-write), and
// the detector's stale-kill could end it (that kill is gone since #7373). The
// remaining sites check ownership with `resolveOwnedWindow` (K1); the read,
// rename and rehabilitate paths route through the pure decisions below.
//
// A not-owned id is KEPT, never cleared (operator ruling on the #4218 close):
// a cleared id makes the record look id-less, so the next daemon start
// (`markAllOffline` resets the status) would let `RecoveryService` reach the
// NAME tier — a same-titled live window. The identity row, when one exists, is
// the only replacement for the persisted id.

/** The K1 outcome of one `resolveOwnedWindow` call, flattened for the pure deciders. */
export type OwnershipKind =
  | "owned"
  | "window-gone"
  | "foreign-identity"
  | "unverifiable"
  | "fault";

export function ownershipKind(result: OwnershipResult): OwnershipKind {
  if (result.kind === "not-owned") return result.reason;
  return result.kind;
}

/**
 * How to reach an id-tracked session's OWN window (the rename detector's id
 * branch and `renameTmuxWindow`).
 *
 *  - `use`: the persisted `@N` is owned (`adoptId` null), or it is not but a
 *    fresh listing has this session's `@hapi_identity` row (`adoptId` = that
 *    row's `@N`, persisted by the caller — `RecoveryService` tier 2 does the
 *    same). Never by name.
 *  - `stale-kept`: no owned window. Push no rename, rename nothing, keep the
 *    id. `log` is false for `window-gone` (an absent window is a disappearance
 *    for recovery, not a recycle).
 *  - `fault`: the ownership read on the persisted `@N` failed, or the identity
 *    listing failed while that `@N` was not owned — do nothing this pass (the
 *    next one retries), and never call it a stale id.
 */
export type TrackedWindowRoute =
  | { kind: "use"; adoptId: string | null }
  | { kind: "stale-kept"; log: boolean }
  | { kind: "fault" };

export function decideTrackedWindowRoute(input: {
  byId: OwnershipKind;
  /** `@N` of the listing row whose `@hapi_identity` is this tag; null when none. */
  identityRowId: string | null;
  /** The identity listing was needed and faulted (so "no row" proves nothing). */
  listingFaulted?: boolean;
}): TrackedWindowRoute {
  if (input.byId === "owned") return { kind: "use", adoptId: null };
  if (input.byId === "fault") return { kind: "fault" };
  if (input.identityRowId) return { kind: "use", adoptId: input.identityRowId };
  if (input.listingFaulted) return { kind: "fault" };
  return { kind: "stale-kept", log: input.byId !== "window-gone" };
}

/**
 * The rename detector's verdict for one id-tracked session: a rename is pushed
 * ONLY for a window the session owns whose name is not the stored one, as tmux
 * writes it (`isTmuxNameOf`, #4313).
 * Anything else (stale, foreign, faulted) pushes nothing.
 */
export function decideDetectorAction(input: {
  route: TrackedWindowRoute;
  currentName: string | null;
  storedName: string;
}): "rename" | "none" {
  if (input.route.kind !== "use") return "none";
  return input.currentName && !isTmuxNameOf(input.currentName, input.storedName)
    ? "rename"
    : "none";
}

/**
 * Issue #1351 rehabilitation (`error` → `active`), gated on OWNERSHIP: server
 * presence alone is not enough, because an old record can be on the server
 * while its window is long gone and its `@N` now names another session's
 * window. `rows` is the sweep's shared `listWindowsWithIdentity()` snapshot
 * (null when it faulted → keep `error`; the next sweep retries).
 *
 *  - an `@hapi_identity === tag` row → rehabilitate (adopting its `@N`);
 *  - otherwise an identity-less candidate window (legacy, pre-identity) →
 *    `probe` it with `resolveOwnedWindow` (the pane env arm); the candidate is
 *    the persisted `@N`, or — only for a record that never had an `@N` — the
 *    single window holding the stored name (#4218 F2: a record whose id went
 *    stale never reaches a window by name);
 *  - anything else stays `error`.
 */
export type RehabilitationDecision =
  | { kind: "rehabilitate"; adoptId: string }
  | { kind: "probe"; target: string }
  | { kind: "keep-error" };

export function decideRehabilitation(input: {
  tag: string;
  tmuxWindowId?: string | null;
  tmuxWindow?: string;
  rows: ReadonlyArray<{
    id: string;
    identity: string | null;
    name: string;
  }> | null;
}): RehabilitationDecision {
  const { rows, tag } = input;
  if (!rows) return { kind: "keep-error" };
  const own = rows.find(r => r.identity === tag && r.id);
  if (own) return { kind: "rehabilitate", adoptId: own.id };
  let candidate: { id: string; identity: string | null } | undefined;
  if (input.tmuxWindowId) {
    candidate = rows.find(r => r.id === input.tmuxWindowId);
  } else if (input.tmuxWindow) {
    const named = rows.filter(r => r.name === input.tmuxWindow && r.id);
    candidate = named.length === 1 ? named[0] : undefined;
  }
  if (candidate && !candidate.identity) {
    return { kind: "probe", target: candidate.id };
  }
  return { kind: "keep-error" };
}

/**
 * `stale window id` warnings already logged, keyed `<tag> <@N>`. The detector
 * runs every 60 s and a kept stale id stays stale, so it warns ONCE per
 * (session, id) — the same wording as `RecoveryService`'s line, so
 * `grep -F "stale window id"` finds both.
 */
const loggedStaleWindowIds = new Set<string>();

function warnStaleWindowIdOnce(tag: string, windowId: string): void {
  const key = `${tag} ${windowId}`;
  if (loggedStaleWindowIds.has(key)) return;
  loggedStaleWindowIds.add(key);
  logger.warn(
    `[TmuxSpawnAdapter] stale window id ${windowId} for ${tag} (tmux server restarted?) — kept; identity tier only`
  );
}

/**
 * A tmux fault on a tracked id's ownership read leaves that session's renames
 * unsynced until tmux recovers — warn once per (session, id), so a persistent
 * fault is visible without a line every 60 s.
 */
function warnOwnershipFaultOnce(
  tag: string,
  windowId: string,
  reason: string
): void {
  const key = `fault ${tag} ${windowId}`;
  if (loggedStaleWindowIds.has(key)) return;
  loggedStaleWindowIds.add(key);
  logger.warn(
    `[TmuxSpawnAdapter] ownership read failed for window ${windowId} of ${tag} — skipping rename sync until it succeeds (${reason})`
  );
}

/** Test-only: forget which stale ids / faults were already logged. */
export function resetStaleWindowIdLogForTest(): void {
  loggedStaleWindowIds.clear();
}

/**
 * The `@N` of this tag's `@hapi_identity` row in a listing, or null.
 */
function identityRowIdFor(
  rows: ReadonlyArray<{ id: string; identity: string | null }> | null,
  tag: string
): string | null {
  return rows?.find(r => r.identity === tag && r.id)?.id ?? null;
}

type IdentityRows = Array<{
  id: string;
  identity: string | null;
  name: string;
}>;

/** One identity listing; a tmux fault reads as null (every caller then takes its safe branch). */
async function listIdentityRowsSafe(
  tmux: TmuxManager,
  site: string
): Promise<IdentityRows | null> {
  try {
    return await tmux.listWindowsWithIdentity();
  } catch (error) {
    logger.warn(
      `[TmuxSpawnAdapter] ${site}: identity listing failed: ${error}`
    );
    return null;
  }
}

/**
 * Route an id-tracked session to its OWN window — the one ownership sequence
 * the rename detector and `renameTmuxWindow` share: K1 on the persisted `@N`,
 * then (only when it is not owned) the `@hapi_identity` row, never the name.
 * Warns once when the id is kept stale. `getRows` lets the detector reuse its
 * per-sweep listing.
 */
async function routeTrackedWindow(
  tmux: TmuxManager,
  windowId: string,
  tag: string,
  getRows: () => Promise<IdentityRows | null>
): Promise<{ byId: OwnershipResult; route: TrackedWindowRoute }> {
  const byId = await resolveOwnedWindow(tmux, windowId, tag);
  const rows = byId.kind === "not-owned" ? await getRows() : undefined;
  const route = decideTrackedWindowRoute({
    byId: ownershipKind(byId),
    identityRowId: rows ? identityRowIdFor(rows, tag) : null,
    listingFaulted: rows === null,
  });
  if (route.kind === "stale-kept" && route.log) {
    warnStaleWindowIdOnce(tag, windowId);
  } else if (route.kind === "fault" && byId.kind === "fault") {
    // The listing-fault case is already warned by listIdentityRowsSafe.
    warnOwnershipFaultOnce(tag, windowId, describeOwnershipFailure(byId));
  }
  return { byId, route };
}

/**
 * Rename a tmux window associated with a session
 */
export async function renameTmuxWindow(
  hapiSessionId: string,
  newName: string
): Promise<{ success: boolean; message?: string }> {
  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
  });
  const store = createSessionStore(configuration.happyHomeDir);

  // Skip server→tmux renames for sessions that were recently deduplicated.
  // The server may push its original name (e.g., "test") before the CLI
  // reports the adjusted name (e.g., "test 1"), which would undo deduplication.
  if (wasRecentlyDeduplicated(hapiSessionId)) {
    logger.info(
      `[TmuxSpawnAdapter] Skipping server→tmux rename for recently-deduplicated session ${hapiSessionId}`
    );
    return {
      success: true,
      message: "Skipped — recently deduplicated (dedup protection)",
    };
  }

  const session = await store.get(hapiSessionId);
  if (!session) {
    logger.debug(
      `[TmuxSpawnAdapter] Session not found for rename: ${hapiSessionId}`
    );
    return { success: false, message: "Session not found in tmux store" };
  }

  const oldName = session.tmuxWindow;
  if (!oldName) {
    logger.debug(
      `[TmuxSpawnAdapter] Session has no tmux window: ${hapiSessionId}`
    );
    return { success: false, message: "Session has no tmux window" };
  }

  // #3734 + #4038: rename only the session's OWN window. An id-tracked record
  // is checked on its @N, then — if that id is stale (a tmux-server restart
  // recycled it onto another session's window) — on its `@hapi_identity` row;
  // never by name, because a cross-written record's name is the live holder's
  // title (the reverse cross-write). A record that never had an @N resolves its
  // stored name to the single window holding it — or, among several
  // same-named windows, the one whose identity is this session — else refused.
  let owned: OwnershipResult;
  let adoptId: string | null = null;
  if (session.tmuxWindowId) {
    const { byId, route } = await routeTrackedWindow(
      tmux,
      session.tmuxWindowId,
      hapiSessionId,
      () => listIdentityRowsSafe(tmux, `rename sync for ${hapiSessionId}`)
    );
    // Mint the brand on the adopted id; every other route keeps byId, which is
    // `owned` only on the owned-@N route (a stale or faulted id refuses below).
    adoptId = route.kind === "use" ? route.adoptId : null;
    owned = adoptId
      ? await resolveOwnedWindow(tmux, adoptId, hapiSessionId)
      : byId;
  } else {
    owned = await resolveOwnedWindow(tmux, oldName, hapiSessionId);
  }
  if (owned.kind !== "owned") {
    logger.warn(
      `[TmuxSpawnAdapter] Not renaming tmux window "${oldName}" (${session.tmuxWindowId ?? "no @N"}) for session ${hapiSessionId}: no owned window (${describeOwnershipFailure(owned)})`
    );
    return {
      success: false,
      message: `Session owns no tmux window to rename (${describeOwnershipFailure(owned)})`,
    };
  }

  const success = await tmux.renameWindow(owned.target, newName);
  if (success) {
    // Update the session store with the new window name (and the adopted @N
    // when the persisted one was stale).
    // #4313: as tmux holds it (a rename stores a `\` doubled), so that the record
    // still finds the window and the rename poll sees no change.
    session.tmuxWindow = (await tmux.getWindowName(owned.target)) ?? newName;
    if (adoptId) session.tmuxWindowId = adoptId;
    // #4453: the record was read before the tmux calls above, so it may have been
    // removed or marked since: never put it back, never drop the mark.
    await store.updateExisting([session]);

    // Record this rename to prevent bi-directional sync loop
    // Phase 2: When polling detects this change, it will skip syncing it back
    recordHapimaticRename(hapiSessionId);

    logger.info(
      `[TmuxSpawnAdapter] Renamed tmux window "${oldName}" to "${newName}" for session ${hapiSessionId}`
    );
    return { success: true };
  }

  return { success: false, message: "Failed to rename tmux window" };
}

/**
 * Check if a session ID is a tmux-backed session
 */
export async function isTmuxSession(sessionId: string): Promise<boolean> {
  const store = createSessionStore(configuration.happyHomeDir);
  const session = await store.get(sessionId);
  return session !== null;
}

// ==================== Bi-directional Sync (Phase 2) ====================

/**
 * Track when Hapimatic renamed a tmux window to prevent sync loops.
 * Key: hapiSessionId, Value: timestamp of last rename by Hapimatic
 */
const lastRenamedByHapimatic: Map<string, number> = new Map();

/**
 * Debounce time in ms - if Hapimatic renamed within this window, skip sync
 * Set to 60 seconds to be safe (allows for network delays)
 */
const RENAME_DEBOUNCE_MS = 60_000;

/**
 * Track sessions whose tmux window name was deduplicated during spawn.
 * The server initially has the user-provided name and may push it to tmux
 * via rename-tmux-window RPC before the CLI reports the adjusted name.
 * This debounce prevents that server→tmux rename from undoing deduplication.
 * Key: hapiSessionId, Value: timestamp of deduplication
 */
const recentlyDeduplicatedSessions: Map<string, number> = new Map();
const DEDUP_DEBOUNCE_MS = 30_000; // 30 seconds

/**
 * Record that a session's tmux window name was deduplicated during spawn.
 */
function recordDeduplication(hapiSessionId: string): void {
  recentlyDeduplicatedSessions.set(hapiSessionId, Date.now());
  logger.debug(
    `[TmuxSpawnAdapter] Recorded deduplication for session ${hapiSessionId}`
  );
}

/**
 * Check if a session was recently deduplicated (within debounce window).
 * If true, server→tmux renames should be skipped to preserve the dedup name.
 */
function wasRecentlyDeduplicated(hapiSessionId: string): boolean {
  const timestamp = recentlyDeduplicatedSessions.get(hapiSessionId);
  if (!timestamp) return false;

  const elapsed = Date.now() - timestamp;
  if (elapsed < DEDUP_DEBOUNCE_MS) {
    return true;
  }

  recentlyDeduplicatedSessions.delete(hapiSessionId);
  return false;
}

/**
 * Record that Hapimatic just renamed a session's tmux window.
 * Call this after a successful Hapimatic → Tmux rename to prevent loop.
 */
export function recordHapimaticRename(hapiSessionId: string): void {
  lastRenamedByHapimatic.set(hapiSessionId, Date.now());
  logger.debug(
    `[TmuxSpawnAdapter] Recorded Hapimatic rename for session ${hapiSessionId}`
  );
}

/**
 * Check if a rename was recently initiated by Hapimatic (within debounce window).
 * If true, we should NOT sync back to prevent infinite loops.
 */
function wasRecentlyRenamedByHapimatic(hapiSessionId: string): boolean {
  const timestamp = lastRenamedByHapimatic.get(hapiSessionId);
  if (!timestamp) return false;

  const elapsed = Date.now() - timestamp;
  if (elapsed < RENAME_DEBOUNCE_MS) {
    logger.debug(
      `[TmuxSpawnAdapter] Session ${hapiSessionId} was renamed by Hapimatic ${elapsed}ms ago, skipping sync`
    );
    return true;
  }

  // Cleanup old entry
  lastRenamedByHapimatic.delete(hapiSessionId);
  return false;
}

/**
 * Check all tmux sessions for name changes and return list of changes to sync.
 * This is the core of bi-directional sync: detect if user renamed via tmux CLI.
 */
export async function detectTmuxNameChanges(
  serverSessionTags?: Set<string>
): Promise<
  Array<{
    hapiSessionId: string;
    oldName: string;
    newName: string;
  }>
> {
  const store = createSessionStore(configuration.happyHomeDir);
  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
  });

  const changes: Array<{
    hapiSessionId: string;
    oldName: string;
    newName: string;
  }> = [];

  // #7373: an empty list names no session at all, so it skips the whole sweep:
  // it would mark every record on this node, and a rename found now would be
  // saved here while the caller finds no hub session to send it to.
  if (serverSessionTags?.size === 0) {
    return changes;
  }

  // Check if tmux session exists
  if (!(await tmux.sessionExists())) {
    return changes;
  }

  // Get all windows in the tmux session
  const windows = await tmux.listWindows();
  const windowNames = new Set(windows.map(w => w.name));

  // #4038: ONE identity listing per sweep (not one per session), fetched only
  // when a session needs it. null = the listing faulted → every decision that
  // depends on it takes its safe branch (no rehabilitation, no adoption).
  let identityRows: IdentityRows | null | undefined;
  const getIdentityRows = async (): Promise<IdentityRows | null> => {
    if (identityRows === undefined) {
      identityRows = await listIdentityRowsSafe(tmux, "rename detector");
    }
    return identityRows;
  };

  // Get all persisted sessions
  let sessions = await store.getAll();

  // First pass:
  //   - Stale-mark active/recovering sessions whose tags are NOT on the server.
  //   - Rehabilitate error sessions whose tags ARE on the server (issue #1351).
  // The two branches operate on disjoint statuses AND a single tag-membership
  // check, so a single sweep can never both stale-mark and rehabilitate the
  // same session.
  const updatedSessions: PersistedSession[] = [];
  const SPAWN_GRACE_PERIOD_MS = 30_000; // 30 seconds — matches webhook timeout
  if (serverSessionTags) {
    for (const session of sessions) {
      const tagOnServer = serverSessionTags.has(session.hapiSessionId);

      if (session.status === "active" || session.status === "recovering") {
        // Skip sessions created within the grace period — the server may not have
        // received the webhook yet (spawn takes ~2s, webhook timeout is 30s)
        const sessionAge = Date.now() - new Date(session.createdAt).getTime();
        if (sessionAge < SPAWN_GRACE_PERIOD_MS) {
          logger.debug(
            `[TmuxSpawnAdapter] Skipping stale check for recently-spawned session: ${session.hapiSessionId} (age: ${Math.round(sessionAge / 1000)}s)`
          );
          continue;
        }

        // #4453: the minute loop ends the window of a marked record and removes it.
        if (!tagOnServer && !session.pendingKill) {
          // #7373: mark the record only. A missing tag is not proof that the
          // session was deleted, so its window is never ended here.
          logger.info(
            `[TmuxSpawnAdapter] Session ${session.hapiSessionId} is not on the hub's list: marked error, its tmux window (if any) left alone (#7373)`
          );
          session.status = "error";
          updatedSessions.push(session);
        }
      } else if (session.status === "error" && tagOnServer) {
        // Issue #1351: rehabilitate error sessions whose tags are on the server.
        // Sessions whose server row is genuinely gone (e.g. #1349 silent-delete
        // victims) stay error because tagOnServer is false.
        // #4038: server presence alone is not enough — an old record is on the
        // server long after its window died, and rehabilitating it put its
        // (possibly recycled) @N into the rename poll below. Rehabilitate only
        // with a window this session OWNS; otherwise it stays error (which
        // also keeps it out of RecoveryService.recoverAllSessions).
        const decision = decideRehabilitation({
          tag: session.hapiSessionId,
          tmuxWindowId: session.tmuxWindowId,
          tmuxWindow: session.tmuxWindow,
          rows: await getIdentityRows(),
        });
        let adoptId: string | null = null;
        let faultReason: string | null = null;
        if (decision.kind === "rehabilitate") {
          adoptId = decision.adoptId;
        } else if (decision.kind === "probe") {
          const probed = await resolveOwnedWindow(
            tmux,
            decision.target,
            session.hapiSessionId
          );
          if (probed.kind === "owned") {
            adoptId = decision.target;
          } else if (probed.kind === "fault") {
            faultReason = `ownership probe of ${decision.target} failed (${describeOwnershipFailure(probed)})`;
          }
        } else if (identityRows === null) {
          faultReason = "identity listing failed";
        }
        if (!adoptId) {
          if (faultReason) {
            logger.warn(
              `[TmuxSpawnAdapter] Not rehabilitating error session ${session.hapiSessionId}: ${faultReason} — retrying next sweep`
            );
          } else {
            logger.debug(
              `[TmuxSpawnAdapter] Not rehabilitating error session ${session.hapiSessionId}: on the server but owns no tmux window`
            );
          }
          continue;
        }
        logger.info(
          `[TmuxSpawnAdapter] Rehabilitating error session to active (server confirms presence, owns window ${adoptId}): ${session.hapiSessionId}`
        );
        session.status = "active";
        session.tmuxWindowId = adoptId;
        updatedSessions.push(session);
      }
      // Other statuses (offline, needs-reconnect) are owned by their own
      // state-machine paths and left untouched here.
    }
    if (updatedSessions.length > 0) {
      // #4320 R4: update-only. The snapshot above was read unlocked, so a
      // record another writer removed meanwhile is skipped, never re-inserted.
      const skipped = await store.updateExisting(updatedSessions);
      for (const id of skipped) {
        logger.debug(
          `[TmuxSpawnAdapter] Not writing back ${id}: removed from the store during the sweep`
        );
      }
      // Refresh sessions list after first pass for the second pass
      sessions = await store.getAll();
    }
  }

  // Second pass: Detect renames for active sessions
  const sessionsToUpdate: PersistedSession[] = [];
  for (const session of sessions) {
    if (session.status !== "active" && session.status !== "recovering") {
      continue; // Only check active sessions
    }

    const storedName = session.tmuxWindow;

    // Skip if Hapimatic recently renamed this session
    if (wasRecentlyRenamedByHapimatic(session.hapiSessionId)) {
      continue;
    }

    // #3734 (secondary Task-3 site): for an id-tracked session, resolve the
    // rename against THIS window by its @N — never by the stored name, which can
    // first-match a same-titled sibling. Read the window's CURRENT name: if it
    // is not the stored one (`isTmuxNameOf`) it was renamed out-of-band → sync it; if the
    // window is gone (@N absent → null) leave it to recovery, don't misclassify
    // a disappearance as a rename.
    //
    // #4038: the @N must be OWNED by this session. A tmux-server restart
    // recycles @N onto a new window, and reading that window's name here is
    // what copied a new session's title onto an old, unrelated session. A
    // stale id falls to this session's `@hapi_identity` row (adopted), never
    // to the name; with no owned window nothing is pushed and the id is kept.
    if (session.tmuxWindowId) {
      const tag = session.hapiSessionId;
      const { route } = await routeTrackedWindow(
        tmux,
        session.tmuxWindowId,
        tag,
        getIdentityRows
      );
      const windowId =
        route.kind === "use" ? (route.adoptId ?? session.tmuxWindowId) : null;
      const currentName = windowId ? await tmux.getWindowName(windowId) : null;
      if (
        decideDetectorAction({ route, currentName, storedName }) === "rename"
      ) {
        changes.push({
          hapiSessionId: tag,
          oldName: storedName,
          newName: currentName!,
        });
        logger.info(
          `[TmuxSpawnAdapter] Detected tmux rename (by @N ${windowId}): "${storedName}" → "${currentName}" for session ${tag}`
        );
        session.tmuxWindow = currentName!;
      }
      if (route.kind === "use" && route.adoptId) {
        logger.info(
          `[TmuxSpawnAdapter] Adopted window ${route.adoptId} for ${tag} by @hapi_identity (stale id ${session.tmuxWindowId})`
        );
        session.tmuxWindowId = route.adoptId;
      }
      if (
        session.tmuxWindow !== storedName ||
        (route.kind === "use" && route.adoptId)
      ) {
        sessionsToUpdate.push(session);
      }
      continue;
    }

    // Legacy session (no persisted @N): name-based detection.
    // Check if the stored window name still exists in tmux
    if (windowNames.has(storedName)) {
      // Window still exists with same name - no change
      continue;
    }

    // Window with stored name doesn't exist - find the window by verifying
    // HAPI_SESSION_ID in the process environment (prevents cross-contamination
    // from tmux-resurrect ghost windows or non-deterministic matching)
    let foundWindowName: string | null = null;

    for (const window of windows) {
      if (window.name === "control") continue;
      const windowSessionId = await tmux.getWindowHapiSessionId(window.name);
      if (windowSessionId === session.hapiSessionId) {
        foundWindowName = window.name;
        break;
      }
    }

    if (foundWindowName) {
      // #4313: the name as tmux writes it is no rename, so the hub is not told.
      if (!isTmuxNameOf(foundWindowName, storedName)) {
        // Record the change
        changes.push({
          hapiSessionId: session.hapiSessionId,
          oldName: storedName,
          newName: foundWindowName,
        });

        logger.info(
          `[TmuxSpawnAdapter] Detected tmux rename: "${storedName}" → "${foundWindowName}" for session ${session.hapiSessionId}`
        );
      }

      // Update the local session store immediately: without an `@N`, the window
      // is looked up by the name that tmux holds.
      session.tmuxWindow = foundWindowName;
      sessionsToUpdate.push(session);
    }
  }

  if (sessionsToUpdate.length > 0) {
    // #4320 R4: update-only, as in the first pass.
    const skipped = await store.updateExisting(sessionsToUpdate);
    for (const id of skipped) {
      logger.debug(
        `[TmuxSpawnAdapter] Not writing back ${id}: removed from the store during the sweep`
      );
    }
  }

  return changes;
}

/**
 * Get tmux window PID for a session
 */
export async function getTmuxSessionPid(
  hapiSessionId: string
): Promise<number | null> {
  const store = createSessionStore(configuration.happyHomeDir);
  const session = await store.get(hapiSessionId);

  if (!session) {
    return null;
  }

  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
  });

  // #3734: prefer the persisted @N so a same-named collision returns THIS
  // session's pane pid, not a sibling's first-name-match.
  return tmux.getWindowPid(session.tmuxWindowId ?? session.tmuxWindow);
}

/**
 * Clean up ghost tmux windows (e.g. from tmux-resurrect) that don't belong
 * to any known session. Kills windows where the process is dead or where
 * HAPI_SESSION_ID doesn't match any persisted session.
 */
export async function cleanupGhostWindows(): Promise<number> {
  const store = createSessionStore(configuration.happyHomeDir);
  const tmux = new TmuxManager({
    sessionName: configuration.tmuxSessionName,
    socketName: configuration.tmuxSessionName,
  });

  if (!(await tmux.sessionExists())) {
    return 0;
  }

  const windows = await tmux.listWindows();
  const sessions = await store.getAll();
  const knownSessionIds = new Set(sessions.map(s => s.hapiSessionId));
  // #3734 Task 2(e): spare claimed windows by INDEX (precise) for modern
  // sessions, falling back to NAME only for legacy sessions with no captured
  // index. A ghost that shares a modern session's NAME has a different index, so
  // index-keying no longer wrongly spares it (the spare-direction leak); a
  // legacy session (no index) is still spared by name — no regression, no
  // wrong-kill.
  const claimedWindowIndexes = new Set<number>();
  const legacyClaimedNames = new Set<string>();
  for (const s of sessions) {
    if (typeof s.tmuxWindowIndex === "number") {
      claimedWindowIndexes.add(s.tmuxWindowIndex);
    } else if (s.tmuxWindow) {
      legacyClaimedNames.add(s.tmuxWindow);
    }
  }
  // #4313: a record can hold the title as it was given, and tmux holds it changed.
  const isClaimedByName = (held: string): boolean =>
    [...legacyClaimedNames].some(name => isTmuxNameOf(held, name));

  // #4320 R9: spare a window whose `@hapi_identity` names a record still in
  // the store, and every `@hapi_archive` window. Until now a dead record's
  // stale index claim spared such windows by coincidence; after a prune those
  // claims are gone, and the pane env read below reads a tmux fault as "no
  // session". ONE identity listing per cleanup; a fault kills nothing. Its rows
  // carry `@N` but no index and `listWindows()` rows the reverse, so the two
  // are joined by name: a name held by exactly one identity row takes its
  // identity, and a name held by none or several cannot be joined and spares
  // its window. This only removes kills; it adds none.
  const identityRows = await listIdentityRowsSafe(tmux, "ghost-window cleanup");
  if (identityRows === null) return 0; // warned by listIdentityRowsSafe
  const identityRowsByName = new Map<string, IdentityRows>();
  for (const row of identityRows) {
    const same = identityRowsByName.get(row.name);
    if (same) same.push(row);
    else identityRowsByName.set(row.name, [row]);
  }

  let cleaned = 0;

  for (const window of windows) {
    if (window.name === "control") continue;

    // Skip windows that are claimed by a persisted session (by index; legacy
    // sessions without an index are spared by name).
    if (claimedWindowIndexes.has(window.index)) continue;
    if (isClaimedByName(window.name)) continue;

    // #4320 R9: an archive-for-reconnect window is never a ghost.
    if (window.archiveTag) {
      logger.debug(
        `[TmuxSpawnAdapter] Sparing tmux window "${window.name}" (index ${window.index}): tagged @hapi_archive`
      );
      continue;
    }
    const joined = identityRowsByName.get(window.name) ?? [];
    if (joined.length !== 1) {
      logger.debug(
        `[TmuxSpawnAdapter] Sparing tmux window "${window.name}" (index ${window.index}): its name matches ${joined.length} identity rows, so its identity is unknown`
      );
      continue;
    }
    const identity = joined[0].identity;
    if (identity && knownSessionIds.has(identity)) {
      logger.debug(
        `[TmuxSpawnAdapter] Sparing tmux window "${window.name}" (index ${window.index}): its @hapi_identity ${identity} is a stored session`
      );
      continue;
    }

    // Unclaimed window — check if it has a live process with a valid session ID.
    // #3734: address the SPECIFIC window by its index, not a name first-match.
    const windowSessionId = await tmux.getWindowHapiSessionId(window.index);
    if (windowSessionId && knownSessionIds.has(windowSessionId)) {
      // Valid process for a known session — don't kill
      continue;
    }

    // Ghost window: either dead process or unknown session ID. #3734: kill the
    // SPECIFIC window by index, never a name first-match (which could hit a
    // same-named claimed window).
    logger.info(
      `[TmuxSpawnAdapter] Cleaning up ghost tmux window "${window.name}" (index ${window.index}, sessionId=${windowSessionId ?? "none"})`
    );
    await tmux.killWindow(reaperWindowTarget(window));
    cleaned++;
  }

  if (cleaned > 0) {
    logger.info(
      `[TmuxSpawnAdapter] Cleaned up ${cleaned} ghost tmux window(s)`
    );
  }

  return cleaned;
}

// ==================== Helper Functions ====================

export interface BuildCommandOptions {
  yolo: boolean;
  /** Issue #6218: starting permission mode → --hapi-permission-mode. */
  permissionMode?: string;
  safeMode?: boolean;
  modelMode?: string;
  effort?: string;
  /** Issue #6070: see TmuxSpawnOptions.nodeDefaultEffort. */
  nodeDefaultEffort?: string;
  rawModel?: string;
  sessionRole?: string;
  outputStyle?: string;
  /** Issue #6171: see TmuxSpawnOptions.mcpSetArg. */
  mcpSetArg?: string;
  /** Issue #6458: see TmuxSpawnOptions.pinsEnabled. */
  pinsEnabled?: boolean;
  projectDir: string;
  directory: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  // Issue #3179: when set, appended as one extra paragraph to the session's
  // system prompt (the ephemeral-cwd notice). undefined ⇒ byte-identical argv.
  sandboxCwdNotice?: string;
}

export function buildClaudeCommand(options: BuildCommandOptions): string[] {
  const args: string[] = [];

  // Starting mode and source
  args.push("--hapi-starting-mode", "remote");
  args.push("--started-by", "daemon");

  // YOLO mode (skip permissions)
  if (options.yolo) {
    args.push("--yolo");
  }

  // Issue #6218: the starting permission mode (e.g. acceptEdits). A
  // Hapimatic-internal flag commands/claude.ts consumes; persisted in claudeArgs
  // so a daemon recovery relaunches with it (a saved posture still wins).
  if (options.permissionMode) {
    args.push("--hapi-permission-mode", options.permissionMode);
  }

  // Issue #1633: Safe Mode — the claude child launches with --safe-mode and
  // the launchers suppress Hapimatic's own injections (hapi MCP, hook
  // settings, allowedTools, append-system-prompt). Persisted via claudeArgs
  // so daemon recovery preserves it.
  if (options.safeMode) {
    args.push("--safe-mode");
  }

  // Issue #1633: explicit model mode (validated against the enum in run.ts) —
  // runClaude seeds its model state from this so the selection survives a
  // model-switch respawn / recovery.
  if (options.modelMode) {
    args.push("--hapi-model-mode", options.modelMode);
  }

  // Issue #2456: reasoning-effort level. Hapimatic-internal flag — commands/
  // claude.ts consumes it and seeds runClaude's effort state (which reaches the
  // claude child as --effort). Threaded like --hapi-model-mode so a respawn
  // preserves the selection.
  if (options.effort) {
    args.push("--hapi-effort", options.effort);
  }

  // Issue #6070: the pre-fit node default this session's effort follows — runClaude
  // records it as metadata.nodeDefaultEffort so a model switch can re-fit the effort.
  // Sent even when the fit gave no --hapi-effort (a model that takes no effort). An
  // EffortLevel literal from the daemon's own resolver, so no shell escaping is needed.
  if (options.nodeDefaultEffort) {
    args.push("--hapi-node-default-effort", options.nodeDefaultEffort);
  }

  // Issue #2456: specific pinned raw Claude model id ("More models"). Hapimatic-
  // internal — commands/claude.ts seeds runClaude's currentModel (precedence over
  // modelMode). Threaded like --hapi-model-mode so a respawn preserves the pin.
  if (options.rawModel) {
    // Issue #2626 security: escaped — this arg is `.join(" ")`-ed into a shell
    // string and run via bash, so an unescaped value would inject shell commands.
    args.push("--hapi-raw-model", escapeShellArg(options.rawModel));
  }

  // Issue #2155: role-scoped `@`-include profile. Hapimatic-internal flag —
  // commands/claude.ts consumes it (validating against SessionRoleSchema) and
  // does NOT forward it to the claude child; runClaude merges the role's
  // claudeMdExcludes into the hook-settings file. Threaded like
  // --hapi-model-mode so a model/account-switch respawn preserves the role.
  if (options.sessionRole) {
    args.push("--hapi-session-role", options.sessionRole);
  }

  // Issue #2626 (D): per-session output style. Hapimatic-internal flag —
  // commands/claude.ts consumes it and seeds runClaude's outputStyle, which is
  // injected into the generated --settings file. Threaded like
  // --hapi-session-role so a model/account-switch respawn preserves the style.
  if (options.outputStyle) {
    // Issue #2626 security: escaped — this arg is `.join(" ")`-ed into a shell
    // string and run via bash, so an unescaped value would inject shell commands.
    args.push("--hapi-output-style", escapeShellArg(options.outputStyle));
  }

  // Issue #6171: the MCP set. Escaped — names hold spaces, colons and quotes, and
  // this arg is `.join(" ")`-ed into a shell string run by bash.
  if (options.mcpSetArg) {
    args.push("--hapi-mcp-set", escapeShellArg(options.mcpSetArg));
  }

  // Resume existing session
  if (options.resumeSessionId) {
    args.push("--resume", escapeShellArg(options.resumeSessionId));
  }

  // Fork session (create new Claude session ID with inherited history)
  if (options.forkSession) {
    args.push("--fork-session");
  }

  // System prompt (with repo-aware default branch detection).
  // Issue #1633: suppressed under Safe Mode — the hapi tool instructions
  // would reference MCP tools that --safe-mode disables, and these args pass
  // through commands/claude.ts into the child argv VERBATIM (the launcher
  // suppression only gates the launcher's own buildSystemPrompt addition).
  if (!options.safeMode) {
    // Issue #6458: the Pins block only on the server's stamped `true`; this
    // flag comes after the launcher's own (claudeCommandArgs), so it is the one
    // the model sees (Claude Code keeps the LAST --append-system-prompt).
    const systemPrompt = buildSystemPrompt(options.directory, {
      pinsEnabled: options.pinsEnabled === true,
    });
    args.push(
      "--append-system-prompt",
      escapeShellArg(
        // Issue #3179: append the ephemeral-cwd notice as one extra paragraph
        // when the cwd bind was skipped; unset ⇒ byte-identical to pre-#3179.
        options.sandboxCwdNotice
          ? `${systemPrompt}\n\n${options.sandboxCwdNotice}`
          : systemPrompt
      )
    );
  }

  return args;
}

/**
 * Resolve the claude CLI path for env propagation to spawned sessions.
 * Returns an object to spread into envVars — either { HAPI_CLAUDE_PATH: path }
 * or {} if the path can't be resolved (daemon may have minimal PATH).
 *
 * Issue #5216: the `~/.local/bin/claude` fallback that used to follow here now
 * lives in the shared resolver `getDefaultClaudeCodePath()` calls
 * (`@hapi/protocol/agentBinary`), which checks that path first among its
 * well-known paths and requires an executable file. The fallback is moved, not
 * removed (Fallback Preservation Rule); `cli/src/claude/sdk/utils.test.ts`
 * proves a `~/.local/bin`-only claude still yields `HAPI_CLAUDE_PATH`.
 */
function resolveClaudePath(): Record<string, string> {
  try {
    const claudePath = getDefaultClaudeCodePath();

    // Defense-in-depth: only propagate absolute paths to spawned sessions.
    // Bare commands (e.g., "claude") cause ENOENT when the child process's
    // PATH doesn't include the binary's directory (#862).
    if (!claudePath.startsWith("/") && process.platform !== "win32") {
      logger.warn(
        `[TmuxSpawnAdapter] getDefaultClaudeCodePath() returned non-absolute "${claudePath}", not propagating`
      );
      // Fall through: rely on PATH
    } else {
      logger.debug(
        `[TmuxSpawnAdapter] Resolved claude path for spawned sessions: ${claudePath}`
      );
      return { HAPI_CLAUDE_PATH: claudePath };
    }
  } catch {
    // getDefaultClaudeCodePath() threw — daemon may have minimal PATH
  }

  logger.warn(
    "[TmuxSpawnAdapter] Could not resolve claude path — spawned sessions will rely on PATH"
  );
  return {};
}

/** Test seam (#5216): the spawn-env claude resolution, unexported otherwise. */
export const _resolveClaudePathForTests = resolveClaudePath;

// Consolidated single-quote escaper (issue #3748, Sub H). The local alias keeps
// the 7 call sites (:349/:724/:773/:2030/:2049/:2054/:2070) unchanged while
// routing them through the one shared implementation in @/utils/shellEscape.
const escapeShellArg = shellEscape;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
