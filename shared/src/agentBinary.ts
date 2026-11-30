// SPDX-License-Identifier: AGPL-3.0-only
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { AgentFlavor } from "./modes";

/**
 * The ONE place an agent binary is resolved (issue #5216). Before it, detection
 * asked `Bun.which` (PATH only) while the claude launcher also looked in
 * `~/.local/bin` and two more directories, so a node whose `claude` lives off
 * its systemd unit PATH advertised no `agent:claude` although a spawn would
 * start it. Now detection and launch answer from the same tiers:
 *
 * - the federation detector (`server/src/federation/capabilityDetector.ts`, which
 *   also passes the node's federation `claudePath`) and the machine-record twin
 *   (`cli/src/utils/agentCapabilities.ts`) call {@link resolveAgentBinary};
 * - the launcher (`cli/src/claude/sdk/utils.ts` `getDefaultClaudeCodePath`,
 *   which the daemon's spawn-env resolver calls too), the About page
 *   (`server/src/metrics/aboutInfo.ts`), the MCP poller, the plugin installer,
 *   the Harness page (`server/src/harness/detection.ts`) and self-update
 *   (`server/src/selfUpdate/binaryResolver.ts`) call it as well.
 *
 * A change to the tiers, the well-known list or their order here is a change
 * to detection AND launch on every node.
 *
 * Every passed-over candidate (a bad `HAPI_CLAUDE_PATH` or configured path, a
 * non-executable file at a well-known path) reaches the caller's `onRejected`;
 * callers report it with {@link rejectionLogger}, the launcher with its own
 * logger, so a skipped binary is never silent.
 *
 * Node-only (it imports `node:fs`): import it as `@hapi/protocol/agentBinary`,
 * never from the package root, because the barrel ships to the browser.
 * It never throws.
 */

/** Which tier found the binary. */
export type BinarySource = "configured" | "env" | "path" | "well-known";

export interface BinaryResolution {
  /** The path as found: absolute, symlinks NOT resolved. */
  path: string;
  source: BinarySource;
}

/** Why a candidate was passed over. */
export type BinaryRejectReason = "not-absolute" | "not-executable";

/**
 * Which tier's candidate was passed over: a configured or environment value,
 * or a well-known path where something exists that is not an executable file.
 */
export type BinaryRejectTier = "configured" | "env" | "well-known";

/** Injectable inputs; every default reads the real process and filesystem. */
export interface BinaryLookupDeps {
  /** Environment to read the env-var tier, `PATH` and `PATHEXT` from. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The user's home for `~/` and the home-relative well-known paths. Default `os.homedir()`. */
  homeDir?: string;
  /** Path rules to apply. Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Is this path a regular file (symlinks followed) the process may execute? */
  isExecutable?: (candidate: string) => boolean;
  /**
   * Is there anything at this path (a file, a directory, a symlink, even a
   * dangling one)? Asked only of a well-known path that failed
   * `isExecutable`, to report it. Default {@link pathEntryExists}.
   */
  exists?: (candidate: string) => boolean;
  /** PATH walk; default {@link whichOnPath} over `pathEnv` with `isExecutable`. */
  which?: (bin: string, pathEnv: string) => string | null;
}

export type BinaryRejectionHandler = (
  candidate: string,
  tier: BinaryRejectTier,
  reason: BinaryRejectReason
) => void;

export interface ResolveBinaryOptions extends BinaryLookupDeps {
  /** An explicitly configured absolute path (the node's federation `claudePath`). */
  configuredPath?: string | null;
  /** Environment variable naming an override path (`HAPI_CLAUDE_PATH` for claude). */
  envVar?: string;
  /** Also try {@link wellKnownBinaryPaths} after PATH (never on win32). */
  wellKnown: boolean;
  /**
   * Called once per passed-over candidate, then resolution continues: a
   * configured or environment value that is not absolute or not executable,
   * and a well-known path where something exists that is not an executable
   * file (a 0644 file, a directory, a dangling symlink).
   */
  onRejected?: BinaryRejectionHandler;
}

export interface AgentBinaryPolicy {
  envVar?: string;
  wellKnown: boolean;
}

/**
 * Per-agent tiers. Only claude gets the env override and the well-known
 * fallback: its native installer targets `~/.local/bin`, and its launcher reads
 * `HAPI_CLAUDE_PATH`. The other launchers spawn a bare name from PATH (codex
 * also reads `HAPI_CODEX_BIN` / `settings.codexBin`, follow-up #7027), so a
 * wider fallback would advertise a harness its launcher cannot start. Typed over
 * `AgentFlavor`, so a new flavor does not compile until its policy is chosen.
 */
export const AGENT_BINARY_POLICY: Readonly<
  Record<AgentFlavor, Readonly<AgentBinaryPolicy>>
> = Object.freeze({
  claude: Object.freeze({ envVar: "HAPI_CLAUDE_PATH", wellKnown: true }),
  codex: Object.freeze({ wellKnown: false }),
  gemini: Object.freeze({ wellKnown: false }),
  opencode: Object.freeze({ wellKnown: false }),
});

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * True when `candidate` is a regular file (symlinks followed) this process may
 * execute. A directory, a dangling symlink, a missing path and a file without
 * execute permission are all false; any I/O error is false. Uses `access(X_OK)`
 * rather than mode bits, so the check also works on Windows.
 */
export function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when anything (a file, a directory, a symlink, even a dangling one) is at `candidate`. */
export function pathEntryExists(candidate: string): boolean {
  try {
    lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function pathApi(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * Walk `pathEnv` for `bin`. Only absolute entries are searched, so an empty or
 * relative entry never resolves a binary from the current directory. On win32
 * each entry is also tried with every `PATHEXT` extension. Returns the first
 * executable hit, as found, or null.
 */
export function whichOnPath(
  bin: string,
  pathEnv: string,
  opts: {
    platform?: NodeJS.Platform;
    pathExt?: string;
    isExecutable?: (candidate: string) => boolean;
  } = {}
): string | null {
  const platform = opts.platform ?? process.platform;
  const isExecutable = opts.isExecutable ?? isExecutableFile;
  const api = pathApi(platform);
  if (!bin) return null;
  const names =
    platform === "win32"
      ? [
          ...(opts.pathExt ?? DEFAULT_PATHEXT)
            .split(";")
            .filter(ext => ext.length > 0)
            .map(ext => bin + ext),
          bin,
        ]
      : [bin];
  for (const dir of pathEnv.split(api.delimiter)) {
    if (!dir || !api.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = api.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The well-known install locations, in order. Exactly these four: the refusing
 * test environments check exactly these for an absent claude, so a fifth would
 * be a path they never check. The two home-relative paths are left out when
 * `homeDir` is not absolute.
 */
export function wellKnownBinaryPaths(bin: string, homeDir: string): string[] {
  const home = posix.isAbsolute(homeDir)
    ? [
        posix.join(homeDir, ".local", "bin", bin),
        posix.join(homeDir, ".npm-global", "bin", bin),
      ]
    : [];
  return [...home, `/usr/local/bin/${bin}`, `/usr/bin/${bin}`];
}

function safeHomedir(): string {
  try {
    return homedir();
  } catch {
    return "";
  }
}

/**
 * Resolve `bin`, tier by tier: the configured path, then `env[envVar]`, then
 * PATH, then the well-known paths. A leading `~/` in a configured or
 * environment value is expanded against the home, as the launcher does for
 * `HAPI_CLAUDE_PATH`. Such a value counts only when it is absolute and
 * executable; otherwise `onRejected` is called and resolution continues. A
 * well-known path where something exists that is not an executable file is
 * reported the same way. Returns null when no tier finds an executable file.
 * Never throws.
 */
export function resolveBinary(
  bin: string,
  opts: ResolveBinaryOptions
): BinaryResolution | null {
  try {
    const env = opts.env ?? process.env;
    const platform = opts.platform ?? process.platform;
    const isExecutable = opts.isExecutable ?? isExecutableFile;
    const exists = opts.exists ?? pathEntryExists;
    const homeDir = opts.homeDir ?? safeHomedir();
    const api = pathApi(platform);
    const which =
      opts.which ??
      ((name: string, pathEnv: string): string | null =>
        whichOnPath(name, pathEnv, {
          platform,
          pathExt: env.PATHEXT,
          isExecutable,
        }));
    const reject: BinaryRejectionHandler = (candidate, tier, reason) => {
      try {
        opts.onRejected?.(candidate, tier, reason);
      } catch {
        // A failing logger must not change the answer.
      }
    };
    const accept = (
      raw: string,
      tier: "configured" | "env"
    ): BinaryResolution | null => {
      const candidate =
        raw.startsWith("~/") && api.isAbsolute(homeDir)
          ? api.join(homeDir, raw.slice(2))
          : raw;
      if (!api.isAbsolute(candidate)) {
        reject(candidate, tier, "not-absolute");
        return null;
      }
      if (!isExecutable(candidate)) {
        reject(candidate, tier, "not-executable");
        return null;
      }
      return { path: candidate, source: tier };
    };

    if (opts.configuredPath) {
      const hit = accept(opts.configuredPath, "configured");
      if (hit) return hit;
    }

    const raw = opts.envVar ? env[opts.envVar] : undefined;
    if (raw) {
      const hit = accept(raw, "env");
      if (hit) return hit;
    }

    const fromPath = which(bin, env.PATH ?? "");
    if (fromPath && isExecutable(fromPath)) {
      return { path: fromPath, source: "path" };
    }

    if (opts.wellKnown && platform !== "win32") {
      for (const candidate of wellKnownBinaryPaths(bin, homeDir)) {
        if (isExecutable(candidate)) {
          return { path: candidate, source: "well-known" };
        }
        if (exists(candidate)) {
          reject(candidate, "well-known", "not-executable");
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** {@link resolveBinary} with the agent's {@link AGENT_BINARY_POLICY}. */
export function resolveAgentBinary(
  agent: AgentFlavor,
  opts: Omit<ResolveBinaryOptions, "envVar" | "wellKnown"> = {}
): BinaryResolution | null {
  return resolveBinary(agent, { ...opts, ...AGENT_BINARY_POLICY[agent] });
}

/**
 * One rejection in words, the same for every caller: `HAPI_CLAUDE_PATH "x" is
 * not an absolute path`, `configured path "x" is not an executable file`,
 * `"x" exists but is not an executable file`. `envVar` names the environment
 * tier; without it the tier reads "environment override".
 */
export function describeBinaryRejection(
  candidate: string,
  tier: BinaryRejectTier,
  reason: BinaryRejectReason,
  envVar?: string
): string {
  if (tier === "well-known") {
    return `"${candidate}" exists but is not an executable file`;
  }
  const what =
    tier === "env" ? (envVar ?? "environment override") : "configured path";
  const why =
    reason === "not-absolute"
      ? "is not an absolute path"
      : "is not an executable file";
  return `${what} "${candidate}" ${why}`;
}

/** Messages {@link rejectionLogger} has already reported in this process. */
const reportedRejections = new Set<string>();

/**
 * An `onRejected` handler that reports each distinct rejection ONCE per process
 * to `sink`, as `[agent-binary] <bin>: <rejection>; trying the next location`,
 * because the detectors, the About page, the MCP poller and the updater all
 * resolve claude in the same process, and one bad `HAPI_CLAUDE_PATH` should
 * read as one line, not one per caller and poll. `envVar` defaults to the
 * agent's policy (`HAPI_CLAUDE_PATH` for claude). The set holds one entry per
 * distinct candidate, which the configuration and the four well-known paths
 * bound. A throwing sink is caught by {@link resolveBinary}.
 */
export function rejectionLogger(
  bin: string,
  sink: (message: string) => void,
  envVar: string | undefined = (
    AGENT_BINARY_POLICY as Readonly<
      Record<string, Readonly<AgentBinaryPolicy> | undefined>
    >
  )[bin]?.envVar
): BinaryRejectionHandler {
  return (candidate, tier, reason) => {
    const message = `[agent-binary] ${bin}: ${describeBinaryRejection(candidate, tier, reason, envVar)}; trying the next location`;
    if (reportedRejections.has(message)) return;
    reportedRejections.add(message);
    sink(message);
  };
}

/** Test seam: forget every reported rejection, so the next one is reported again. */
export function _resetRejectionLogForTests(): void {
  reportedRejections.clear();
}
