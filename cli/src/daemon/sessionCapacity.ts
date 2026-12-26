// SPDX-License-Identifier: AGPL-3.0-only
/**
 * sessionCapacity — the pure RAM/CPU → session-count capacity module (#4417, Task 3).
 *
 * Produces a node's `{ recommended, max }` open-session counts from either a per-tier
 * JSON entry (the `~/.config/hapimatic/vm-tier` marker) or, failing that, a formula over
 * the machine's usable RAM and CPU. Core v1 runs on any OS, so a tier name alone is not
 * enough — the derived formula is the OS-independent fallback.
 *
 * Phase 1 shipped this module inert (`CAPACITY_COEFFICIENTS` null, no tier session fields).
 * Phase 2 filled the ONE coefficient constant from the measured load-test record
 * (docs/internal/research/issue-4417-machine-spec-load-test.md) and the per-tier
 * `recommended_sessions` / `max_sessions` fields, so a node with no env or Preferences cap
 * now resolves from its tier marker (capped at the formula on its real inputs, #4754) or,
 * without one, from the formula below.
 *
 * This module does only cheap reads (os.totalmem / constrainedMemory /
 * availableParallelism, the cgroupfs limits of this instance's child sessions slice —
 * cached once that slice is seen) plus a tiny marker file read; it holds no daemon state.
 */
import * as os from "node:os";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { logger } from "@/ui/logger";
import { DEFAULT_TMUX_SESSION_NAME } from "@/tmux/types";
import { MAX_CONCURRENCY_DEFAULT } from "@hapi/protocol/schemas";
import { trimTrailingChars } from "@hapi/protocol/trimChars";
import {
  instanceSliceFor,
  parseCgroupV2Path,
  resolveSessionSliceConfig,
  sliceCgroupSegment,
} from "@/tmux/sessionSlice";
// Build-time import of the tier menu (cli tsconfig `rootDir: ".."` + resolveJsonModule).
// `shared/` cannot import it (rootDir), which is why this lives in cli/daemon.
import vmTiersJson from "../../../scripts/lib/vm-tiers.json";

/**
 * A tier row from scripts/lib/vm-tiers.json. `recommended_sessions` / `max_sessions`
 * are OPTIONAL until Task 2 (phase 2) fills them from the measured record — so in phase
 * 1 every tier yields `null` from {@link tierSessionCounts}.
 */
export interface VmTierShape {
  label?: string;
  ocpus: number;
  memory_gb: number;
  boot_volume_gb?: number;
  est_monthly_usd?: number;
  recommended_sessions?: number;
  max_sessions?: number;
  /** Per-tier memory limits in MiB (#4471): the sessions slice, the daemon unit, and the system floor. */
  session_slice_memory_high_mib?: number;
  session_slice_memory_max_mib?: number;
  session_slice_swap_max_mib?: number;
  daemon_memory_high_mib?: number;
  daemon_memory_max_mib?: number;
  system_floor_mib?: number;
}

/** Which resolver layer decided the live cap (wire vocabulary, shared with the server). */
export type CapSource = "env" | "settings" | "tier" | "derived" | "default";

/** A node's recommended (warn-at) and max (refuse-at) open-session counts. */
export interface SessionCounts {
  recommended: number;
  max: number;
}

/**
 * The fitted formula coefficients. Two `R0` constants because the memory input is a
 * cgroup limit on a limited host:
 * - `r0CgroupBytes` — when the memory input IS a cgroup limit. Since #4743 that is the
 *   sessions slice's limit wherever the slice exists (#4785, ruling D2 = A): the slice
 *   holds each instance's tmux server and every tmux-persisted session, not the daemon or
 *   the Hapimatic server. On a node without the slice it is the daemon's own cgroup
 *   (`process.constrainedMemory()`), whose budget the daemon, its direct-spawn agents
 *   and the tmux server share. #4785 refit this value to the slice (64 MiB, ruling G2-3); a
 *   node without the slice whose daemon unit is limited now uses the same 64 MiB.
 * - `r0MachineBytes` — when the input is whole-machine memory, `R0` covers the server,
 *   the daemon, MCP servers and the OS baseline.
 */
export interface CapacityCoefficients {
  r0CgroupBytes: number;
  r0MachineBytes: number;
  /** Bytes per open session at the hard max (`P_open`). */
  pOpenBytes: number;
  /** Bytes per session at the recommended mix (`P_mix`). */
  pMixBytes: number;
  /** Recommended sessions per CPU (`k_rec`). */
  kRec: number;
  /** Max sessions per CPU (`k_max`). */
  kMax: number;
}

const MiB = 1024 * 1024;

/**
 * The measured coefficients (#4785, operator ruling G2 of 2026-10-15; #4417 phase 2 before
 * it; the record is docs/internal/research/issue-4417-machine-spec-load-test.md §11). This is
 * the SINGLE place a coefficient lives; nothing else hardcodes one.
 *
 * They describe the MCP-only session (G2-1 = A): Playwright and sequential-thinking MCP
 * servers, no LSP server — the profile the fleet's sessions run. An LSP server adds to this:
 * tsserver held about 1.1 GiB per session on the Hapimatic repository (#4785 §11).
 *
 * - `pOpenBytes` 512 MiB: memory (MemTotal - MemAvailable) per open idle session — 366 MiB on
 *   the pro VM, 394 MiB on the standard VM (least-squares slopes before swap, R² ≥ 0.993),
 *   457 MiB on pro's aged leg; rounded up past the aged slope.
 * - `pMixBytes` 768 MiB: the same slope when sessions rotate idle / tool work / builds
 *   (631 MiB pro, 733 MiB standard).
 * - `r0MachineBytes` 1.5 GiB: the fixed cost before any session (OS, server, daemon).
 * - `r0CgroupBytes` 64 MiB (G2-3; D2 = A): the sessions slice's own fixed cost — it holds
 *   only the tmux server at 0 sessions (8–58 MiB in the observe legs of both runs), not the
 *   daemon or the server.
 * - `kRec` 3: the #4417 pro VM held 12 sessions on 4 CPUs under the mix before step latency
 *   doubled; #4785's pro mix held 13 (unchanged).
 * - `kMax` 17: no idle ramp was CPU-bound (unchanged).
 */
export const CAPACITY_COEFFICIENTS: CapacityCoefficients | null = {
  r0CgroupBytes: 64 * MiB,
  r0MachineBytes: 1536 * MiB,
  pOpenBytes: 512 * MiB,
  pMixBytes: 768 * MiB,
  kRec: 3,
  kMax: 17,
};

/**
 * Marker-sanity tolerance: ignore the vm-tier marker (fall through to the derived layer)
 * when the tier's `memory_gb` exceeds the MACHINE's total memory by more than this. A
 * marker one tier too high always differs by far more (8 vs 4, 16 vs 8, 24 vs 16 GB), so
 * 25% cleanly rejects a stale/wrong marker while trusting a correct one. Re-checked in
 * phase 2 against each shape's recorded `MemTotal`.
 */
export const MARKER_MEMORY_TOLERANCE_PCT = 25;

/**
 * Tier-guard memory tolerance (#4754): a trusted marker's counts are capped at the formula
 * on the machine's real inputs, with the memory input raised by this percentage. MemTotal
 * drifts by megabytes across boots and images (lite read 3,991,068 kB before its reboot
 * and 3,988,960 kB after), while the fit leaves lite's 12 and standard's 33 only 81.5 and
 * 109 MiB above the point where the formula drops a session — and those maxima were
 * I/O-limited, not memory-limited (research record §4.2, §5). With 5%, lite keeps 12 down
 * to 3,635 MiB and standard keeps 33 down to 7,435 MiB.
 */
export const TIER_GUARD_MEMORY_TOLERANCE_PCT = 5;

const VM_TIER_MARKER = join(homedir(), ".config", "hapimatic", "vm-tier");
const BYTES_PER_GIB = 1024 * 1024 * 1024;

/** Hard ceiling for any resolved count — mirrors the daemon clamp (#1805 KD-3). */
export function resolveCeiling(): number {
  const n = parseInt(process.env.HAPI_MAX_CONCURRENT_CEILING || "50", 10);
  return Number.isFinite(n) && n >= 1 ? n : 50;
}

/** Clamp a count to `[1, ceiling]`; a non-finite value falls back to the default. */
export function clampCount(
  n: number,
  ceiling: number = resolveCeiling()
): number {
  if (!Number.isFinite(n)) return MAX_CONCURRENCY_DEFAULT;
  return Math.min(Math.max(1, ceiling), Math.max(1, Math.floor(n)));
}

/**
 * Resolve the CPU count the formula keys on. ALWAYS `os.availableParallelism()`, never
 * `os.cpus().length` (Node docs: `cpus()` may be empty and must not be used for
 * parallelism — https://nodejs.org/api/os.html). Never returns < 1.
 */
export function resolveCpus(): number {
  const fn = (os as { availableParallelism?: () => number })
    .availableParallelism;
  const n = typeof fn === "function" ? fn() : 0;
  return n >= 1 ? n : 1;
}

/** Where the formula's memory input came from (#4785). */
export type MemInputSource = "session-slice" | "process-cgroup" | "machine";

/** Machine inputs for the formula — process-stable, so computed once and cached. */
export interface MachineInputs {
  /**
   * The memory the formula keys on: the sessions slice's limit when the slice exists
   * (capped at `totalmem`), else `min(totalmem, constrainedMemory || ∞)`.
   */
  memBytes: number;
  /** `os.availableParallelism()`. */
  cpus: number;
  /** `os.totalmem()` — used by the marker-sanity check (NOT the cgroup-limited value). */
  machineMemBytes: number;
  /** True when `memBytes` is a cgroup limit below `totalmem`. */
  memInputIsCgroupLimited: boolean;
  /** Which source decided `memBytes`. */
  memInputSource: MemInputSource;
}

/** The sessions slice as seen from this instance (#4785). */
export interface SessionSliceLimit {
  /**
   * True when THIS instance's child sessions slice exists as a cgroup (its tmux server or
   * pane scopes run there). The node slice alone does not count (#5155).
   */
  present: boolean;
  /** Its effective limit — the smallest `memory.high` / `memory.max` on it or an ancestor — or `null` for none. */
  limitBytes: number | null;
}

/** Injectable reads for {@link resolveSessionSliceLimit} (tests pass fixtures). */
export interface SessionSliceLimitDeps {
  env?: NodeJS.ProcessEnv;
  /** The user id whose systemd user manager holds the slice; `null` = unknown. */
  uid?: number | null;
  cgroupRoot?: string;
  readText?: (path: string) => string | null;
}

const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
const NO_SESSION_SLICE: SessionSliceLimit = {
  present: false,
  limitBytes: null,
};

/** #5202 (U3): paths already warned about, so a persistent fault logs once. */
const warnedUnreadablePaths = new Set<string>();

/**
 * Read a cgroupfs file, or `null` when it does not exist. Only ENOENT means
 * "absent" (#5202 U3): any other error (EACCES, EIO) also yields `null`, so a
 * fault still cannot throw out of the capacity reader, but it warns once per
 * path, because a silent `null` changes the spawn cap's memory input (a failed
 * `memory.max` read) or over-states capacity (a failed ancestor read). The
 * readers of a session's place and of its refused starts use it too (#7623).
 */
export function readTextOrNull(
  path: string,
  readFile: (path: string) => string = p => readFileSync(p, "utf8")
): string | null {
  try {
    return readFile(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (!warnedUnreadablePaths.has(path)) {
      warnedUnreadablePaths.add(path);
      logger.warn(
        `[capacity] could not read ${path} (${code ?? String(err)}); treating it as absent, so a session cap or a session's limit may rest on a wrong input (#5202)`
      );
    }
    return null;
  }
}

/** Parse a cgroup v2 `memory.high` / `memory.max` value: bytes, or `null` for `max` or anything unreadable. */
export function parseCgroupMemoryLimit(text: string | null): number | null {
  if (text === null) return null;
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * The smallest `memory.high` / `memory.max` from a cgroup up to (not including) the cgroup
 * root, which has neither file. `unknown` is true when a level may hold a limit that could
 * not be read: a file is missing although the level has the memory controller, or holds
 * neither `max` nor a number. A level whose `cgroup.controllers` lacks `memory` cannot hold
 * one (a kernel booted with `cgroup_disable=memory` has it nowhere).
 */
function walkMemoryLimits(
  start: string,
  root: string,
  read: (path: string) => string | null
): { limitBytes: number | null; unknown: boolean } {
  let limitBytes: number | null = null;
  let unknown = false;
  // The `dirname(dir) !== dir` guard ends the walk at `/` whatever root a caller passes.
  for (
    let dir = start;
    dir.startsWith(`${root}/`) && dirname(dir) !== dir;
    dir = dirname(dir)
  ) {
    for (const key of ["memory.high", "memory.max"]) {
      const text = read(`${dir}/${key}`);
      const v = parseCgroupMemoryLimit(text);
      if (v !== null) {
        if (limitBytes === null || v < limitBytes) limitBytes = v;
      } else if (text === null) {
        const controllers = read(`${dir}/cgroup.controllers`);
        if (controllers === null || /\bmemory\b/.test(controllers)) {
          unknown = true;
        }
      } else if (text.trim() !== "max") {
        unknown = true;
      }
    }
  }
  return { limitBytes, unknown };
}

/**
 * Whether the cgroup a process stands in has a memory limit, its own or an ancestor's
 * (#7623). A session is born beside its tmux server, or as a child of the daemon; where
 * that place has a limit, a scope elsewhere would take the session out of it. What cannot
 * be read counts as a limit.
 */
export function placeHasMemoryLimit(
  pid: number | null,
  deps: Pick<SessionSliceLimitDeps, "cgroupRoot" | "readText"> = {}
): boolean {
  if (pid === null) return true;
  const root = trimTrailingChars(deps.cgroupRoot ?? DEFAULT_CGROUP_ROOT, "/");
  const read = deps.readText ?? readTextOrNull;
  const path = parseCgroupV2Path(read(`/proc/${pid}/cgroup`) ?? "");
  if (path === null || path === "/") return true;
  const { limitBytes, unknown } = walkMemoryLimits(
    `${root}${path}`,
    root,
    read
  );
  return limitBytes !== null || unknown;
}

/**
 * The slice that bounds this instance's tmux-persisted sessions, and its effective limit
 * (#4785, ruling D2 = A). Since #4743 every such session runs in the node's sessions
 * slice (`hapimatic-sessions.slice`, which carries the limits) under a per-instance child
 * slice — not in the daemon unit, whose limit `process.constrainedMemory()` reports.
 *
 * Only this instance's child slice counts (#5155). Both the scoped server start
 * (`--slice=<instance slice>`) and the adoption (`Slice=<instance slice>`) in
 * `cli/src/tmux/sessionSlice.ts` put the server there, so a node slice without this
 * instance's child slice means another instance created it while this instance's sessions
 * run elsewhere — in the daemon unit, before the first spawn or after `ensureTmuxServerContained`
 * returned `failed` / `unprovisioned`. The walk from the child slice still reaches the node
 * slice's limits as an ancestor.
 *
 * Absent (`present: false`) when containment is off (`HAPI_SESSION_SLICE`), this instance's
 * child slice has no cgroup (RP1 until rp1-home#1477; SL7; before this instance's tmux server
 * is in the slice), or the user id is unknown — the caller then keeps the
 * `constrainedMemory()` path. Sync and cheap: a few small cgroupfs reads. Never throws.
 */
export function resolveSessionSliceLimit(
  deps: SessionSliceLimitDeps = {}
): SessionSliceLimit {
  const env = deps.env ?? process.env;
  const config = resolveSessionSliceConfig(env);
  if (!config.enabled) return NO_SESSION_SLICE;
  const uid =
    deps.uid !== undefined
      ? deps.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
  if (uid === null) return NO_SESSION_SLICE;
  const root = trimTrailingChars(deps.cgroupRoot ?? DEFAULT_CGROUP_ROOT, "/");
  const read = deps.readText ?? readTextOrNull;
  // The daemon's tmux socket — the same default as `configuration.tmuxSessionName`,
  // shared through the dependency-free tmux/types module (#5202 U30).
  const socketName = env.HAPI_TMUX_SESSION_NAME || DEFAULT_TMUX_SESSION_NAME;
  const userManager = `${root}/user.slice/user-${uid}.slice/user@${uid}.service`;
  const start = `${userManager}/${sliceCgroupSegment(instanceSliceFor(socketName, config.slice))}`;
  if (read(`${start}/memory.max`) === null) return NO_SESSION_SLICE;
  const { limitBytes } = walkMemoryLimits(start, root, read);
  return { present: true, limitBytes };
}

/**
 * Choose the formula's memory input (#4785, ruling D2 = A). Where the sessions slice
 * exists it decides — capped at `totalmem`, because a slice limit above the machine's
 * memory does not bind — and the daemon's own cgroup is ignored, since it no longer holds
 * the sessions. Otherwise the pre-#4785 rule: `min(totalmem, constrainedMemory || ∞)`.
 */
export function selectMemoryInput(
  totalmem: number,
  constrained: number,
  slice: SessionSliceLimit
): Pick<
  MachineInputs,
  "memBytes" | "memInputIsCgroupLimited" | "memInputSource"
> {
  if (slice.present) {
    if (slice.limitBytes !== null && slice.limitBytes < totalmem) {
      return {
        memBytes: slice.limitBytes,
        memInputIsCgroupLimited: true,
        memInputSource: "session-slice",
      };
    }
    return {
      memBytes: totalmem,
      memInputIsCgroupLimited: false,
      memInputSource: "machine",
    };
  }
  if (constrained > 0 && constrained < totalmem) {
    return {
      memBytes: constrained,
      memInputIsCgroupLimited: true,
      memInputSource: "process-cgroup",
    };
  }
  return {
    memBytes: totalmem,
    memInputIsCgroupLimited: false,
    memInputSource: "machine",
  };
}

let machineInputsCache: MachineInputs | null = null;

/** Injectable reads for {@link computeMachineInputs} (tests pass fixtures). */
export interface MachineInputDeps {
  /** `os.totalmem()` override. */
  totalmem?: number;
  /** `process.constrainedMemory()` override. */
  constrained?: number;
  /** Reads for {@link resolveSessionSliceLimit}. */
  slice?: SessionSliceLimitDeps;
}

/**
 * Read the machine's formula inputs. `process.constrainedMemory()` returns
 * `min(memory.high, memory.max)` of the daemon's own cgroup on Bun (verified 1.4.0), or
 * `os.totalmem()` with no limit; this instance's sessions slice, where it exists, replaces
 * it ({@link selectMemoryInput}). Cached once this instance's slice has been seen; while it
 * is absent (a node slice alone does not count, #5155) the inputs are re-read on each call,
 * so an instance slice whose cgroup appears after the daemon started (its tmux server starts
 * or is adopted there on the first spawn) is picked up. A cache hit ignores `deps`.
 */
export function computeMachineInputs(
  deps: MachineInputDeps = {}
): MachineInputs {
  if (machineInputsCache) return machineInputsCache;
  const totalmem = deps.totalmem ?? os.totalmem();
  const constrainedFn = (process as { constrainedMemory?: () => number })
    .constrainedMemory;
  const constrained =
    deps.constrained ??
    (typeof constrainedFn === "function" ? constrainedFn() : 0);
  const slice = resolveSessionSliceLimit(deps.slice);
  const inputs: MachineInputs = {
    ...selectMemoryInput(totalmem, constrained, slice),
    cpus: resolveCpus(),
    machineMemBytes: totalmem,
  };
  if (slice.present) machineInputsCache = inputs;
  return inputs;
}

/** Test-only: drop the cached machine inputs so a test can re-stub `os`/`process`. */
export function resetMachineInputsCache(): void {
  machineInputsCache = null;
}

/** The parsed tier menu (`{ tiers: { <name>: VmTierShape } }`). */
const VM_TIERS = vmTiersJson as unknown as {
  tiers: Record<string, VmTierShape>;
};

/** Read the VM tier name: `HAPI_VM_TIER` env wins, else the marker file, else undefined.
 *  Mirrors `server/src/web/desktopProxy.ts` `readVmTier()` exactly. */
export function readVmTierName(): string | undefined {
  const env = process.env.HAPI_VM_TIER?.trim().toLowerCase();
  if (env) return env;
  try {
    const t = readFileSync(VM_TIER_MARKER, "utf8").trim().toLowerCase();
    return t || undefined;
  } catch {
    return undefined;
  }
}

/** Look up a tier row by name from the build-time menu; `null` when unknown/absent. */
export function lookupVmTier(name: string | undefined): VmTierShape | null {
  if (!name) return null;
  return VM_TIERS.tiers[name] ?? null;
}

/**
 * The TIER layer: a tier's own `recommended_sessions` / `max_sessions`, when BOTH are
 * present (`null` for a tier row without them). Clamped, with `recommended ≤ max` enforced.
 */
export function tierSessionCounts(
  tier: VmTierShape | null | undefined,
  ceiling: number = resolveCeiling()
): SessionCounts | null {
  if (!tier) return null;
  const rec = tier.recommended_sessions;
  const max = tier.max_sessions;
  if (typeof rec !== "number" || typeof max !== "number") return null;
  const clampedMax = clampCount(max, ceiling);
  const clampedRec = Math.min(clampCount(rec, ceiling), clampedMax);
  return { recommended: clampedRec, max: clampedMax };
}

/**
 * True when the tier marker is sane to trust: its `memory_gb` does not exceed the
 * MACHINE's total memory beyond the tolerance. When `machineMemBytes` is unknown
 * (`≤ 0`) the check is skipped (trust — defensive; a machine with unknown memory should
 * not silently discard its marker).
 */
export function markerTierIsSane(
  tier: VmTierShape | null | undefined,
  machineMemBytes: number,
  tolerancePct: number = MARKER_MEMORY_TOLERANCE_PCT
): boolean {
  if (!tier || typeof tier.memory_gb !== "number") return false;
  if (!(machineMemBytes > 0)) return true;
  const tierBytes = tier.memory_gb * BYTES_PER_GIB;
  return tierBytes <= machineMemBytes * (1 + tolerancePct / 100);
}

/**
 * The DERIVED layer: the pure RAM/CPU formula. `null` only when the formula cannot be
 * evaluated: no or broken coefficients, an unknown memory input (`memBytes ≤ 0` or not
 * finite) or no CPU — the resolver then falls back to the default. A known machine whose
 * memory is at or below the reserve `R0` yields one session, never `null` (#4754 S2): the
 * cap must not rise as memory falls, and a 2 GiB machine already resolves to a max of 2.
 */
export function deriveFromFormula(
  memBytes: number,
  cpus: number,
  memInputIsCgroupLimited: boolean,
  coeffs: CapacityCoefficients | null,
  ceiling: number = resolveCeiling()
): SessionCounts | null {
  if (!coeffs) return null;
  if (
    !(memBytes > 0) ||
    !Number.isFinite(memBytes) ||
    !(cpus >= 1) ||
    !(coeffs.pOpenBytes > 0) ||
    !(coeffs.pMixBytes > 0)
  ) {
    return null;
  }
  const r0 = memInputIsCgroupLimited
    ? coeffs.r0CgroupBytes
    : coeffs.r0MachineBytes;
  const usable = memBytes - r0;
  if (usable <= 0) {
    // Below the reserve one session fits — never the flat default (#4754 S2).
    const one = clampCount(1, ceiling);
    return { recommended: one, max: one };
  }
  const maxMem = Math.floor(usable / coeffs.pOpenBytes);
  const recMem = Math.floor(usable / coeffs.pMixBytes);
  const recCpu = Math.floor(cpus * coeffs.kRec);
  const maxCpu = Math.floor(cpus * coeffs.kMax);
  const recommended = clampCount(Math.min(recMem, recCpu), ceiling);
  const max = clampCount(
    Math.max(Math.min(maxMem, maxCpu), recommended),
    ceiling
  );
  return { recommended, max };
}

/** Inputs to {@link deriveCapacity} / {@link resolveTierOrDerived}. */
export interface DeriveCapacityInput {
  memBytes: number;
  cpus: number;
  /** The resolved tier row (from the marker), if any. */
  tier?: VmTierShape | null;
  /** `os.totalmem()` — for the marker-sanity check. Omit to skip the check (trust). */
  machineMemBytes?: number;
  /** True when `memBytes` is a cgroup limit → selects `r0CgroupBytes`. */
  memInputIsCgroupLimited?: boolean;
  ceiling?: number;
  tolerancePct?: number;
}

/**
 * Resolve the tier-or-derived capacity AND report which layer produced it. A sane tier
 * with session fields wins, capped field by field at the formula on the machine's real
 * inputs (#4754); otherwise the formula; otherwise `null`. Source `"derived"` therefore
 * means the formula decided at least one count — either no trusted marker, or a marker
 * lowered by the real inputs. This is what the daemon resolver (Task 4) composes between
 * `settings` and `default`.
 */
export function resolveTierOrDerived(
  input: DeriveCapacityInput,
  coeffs: CapacityCoefficients | null = CAPACITY_COEFFICIENTS
): { counts: SessionCounts; source: "tier" | "derived" } | null {
  const ceiling = input.ceiling ?? resolveCeiling();
  const memInputIsCgroupLimited = !!input.memInputIsCgroupLimited;
  const tierTrusted =
    input.tier != null &&
    markerTierIsSane(
      input.tier,
      input.machineMemBytes ?? 0,
      input.tolerancePct ?? MARKER_MEMORY_TOLERANCE_PCT
    );
  const tierCounts = tierTrusted
    ? tierSessionCounts(input.tier, ceiling)
    : null;
  if (tierCounts) {
    // The drift invariant (tier max ≤ formula), enforced at runtime on the real inputs: a
    // VM provisioned with fewer CPUs or a lower unit limit than its tier cannot advertise
    // the tier's counts. Same ceiling on both sides, so a lowered ceiling clamps both alike.
    const guard = deriveFromFormula(
      input.memBytes * (1 + TIER_GUARD_MEMORY_TOLERANCE_PCT / 100),
      input.cpus,
      memInputIsCgroupLimited,
      coeffs,
      ceiling
    );
    if (!guard) return { counts: tierCounts, source: "tier" };
    const counts: SessionCounts = {
      recommended: Math.min(tierCounts.recommended, guard.recommended),
      max: Math.min(tierCounts.max, guard.max),
    };
    const lowered =
      counts.recommended < tierCounts.recommended ||
      counts.max < tierCounts.max;
    return { counts, source: lowered ? "derived" : "tier" };
  }
  const derived = deriveFromFormula(
    input.memBytes,
    input.cpus,
    memInputIsCgroupLimited,
    coeffs,
    ceiling
  );
  if (derived) return { counts: derived, source: "derived" };
  return null;
}

/**
 * Directive-named convenience entry: the tier-or-derived counts only (no source).
 * `null` only when neither a sane tier row nor the formula yields.
 */
export function deriveCapacity(
  input: DeriveCapacityInput,
  coeffs: CapacityCoefficients | null = CAPACITY_COEFFICIENTS
): SessionCounts | null {
  return resolveTierOrDerived(input, coeffs)?.counts ?? null;
}

/**
 * The daemon-facing resolver step: read the live marker + cached machine inputs and
 * return the tier-or-derived capacity with its source. When it returns `null` (no
 * coefficients, or an unknown memory input — a machine below the reserve yields one
 * session, #4754), the Task 4 resolver falls through to `MAX_CONCURRENCY_DEFAULT`. The
 * marker is sanity-checked against `os.totalmem()`.
 */
export function resolveDerivedCapacity(
  coeffs: CapacityCoefficients | null = CAPACITY_COEFFICIENTS
): { counts: SessionCounts; source: "tier" | "derived" } | null {
  const inputs = computeMachineInputs();
  const tier = lookupVmTier(readVmTierName());
  return resolveTierOrDerived(
    {
      memBytes: inputs.memBytes,
      cpus: inputs.cpus,
      tier,
      machineMemBytes: inputs.machineMemBytes,
      memInputIsCgroupLimited: inputs.memInputIsCgroupLimited,
    },
    coeffs
  );
}

/** Parse a systemd byte value (`10G`, `512M`, `1073741824`) to bytes; `null` if unparseable.
 *  Used by the Task 3 drift test to read the shipped daemon unit's `MemoryHigh`. */
export function parseSystemdBytes(value: string): number | null {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2].toUpperCase();
  const mult: Record<string, number> = {
    "": 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
  };
  return n * (mult[unit] ?? 1);
}

/** Read `MemoryHigh` (bytes) from a systemd unit or slice file — the daemon unit, or the
 *  sessions slice (`hapimatic-sessions.slice.example`); `null` when the file or key is
 *  absent. The drift test clamps a tier's `max` against `formula(min(tier memory, this))`
 *  because a provisioned Pro/Ultra VM's formula input is the sessions slice's limit
 *  (#4785; the daemon unit's via `constrainedMemory()` before it), not its 16/24 GB shape. */
export function readDaemonUnitMemoryHigh(unitFilePath: string): number | null {
  try {
    const text = readFileSync(unitFilePath, "utf8");
    const m = text.match(/^\s*MemoryHigh\s*=\s*(\S+)\s*$/m);
    return m ? parseSystemdBytes(m[1]) : null;
  } catch {
    return null;
  }
}
