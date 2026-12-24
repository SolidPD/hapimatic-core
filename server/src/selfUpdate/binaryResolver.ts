// SPDX-License-Identifier: AGPL-3.0-only
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { InstallFlavor } from "@hapi/protocol";
import { rejectionLogger, resolveBinary } from "@hapi/protocol/agentBinary";
import { getProcessClaudePath } from "../federation/capabilityDetector";

/**
 * Harness-binary resolution + install-flavor detection for the self-update
 * executor (issue #1774, Sub E of epic #1769, Task 1).
 *
 * The SERVER process runs the descriptor's `install_flavors[flavor].update.cmd`
 * via argv-form `execFile` (see `updateOrchestrator.ts`). Under the minimal
 * systemd PATH, a bare `claude` is NOT resolvable — so the binary is resolved
 * multi-tier here and the child's PATH is augmented with `~/.local/bin` via
 * `buildExecEnv()` so a native `claude install` finds its own helpers (OR-1,
 * the #1 runtime failure risk).
 *
 * The multi-tier resolution itself is the shared resolver
 * (`@hapi/protocol/agentBinary`, #5216), the one the launcher, the capability
 * detectors, `mcpPoller.ts` `findClaudePath` and the About page use.
 */

/**
 * Resolve a harness binary (e.g. `"claude"`) to an absolute path, or `null`
 * when it cannot be found. Multi-tier, through the shared resolver:
 *   0. This node's federation `claudePath` (`getProcessClaudePath`), for
 *      `claude` only: Harness detection tries it first, so the update runs on
 *      the binary detection reports (#5216).
 *   1. `HAPI_CLAUDE_PATH` env (absolute + executable) — for `claude` only.
 *   2. PATH.
 *   3. Well-known install locations (systemd daemons have a minimal PATH):
 *      `~/.local/bin/<name>`, `~/.npm-global/bin/<name>`,
 *      `/usr/local/bin/<name>`, `/usr/bin/<name>`. Kept for EVERY name: the
 *      updater also resolves `npm` here (`updateOrchestrator.ts`).
 * Only an executable file counts (#5216); a skipped candidate is logged once
 * per process.
 */
export function resolveHarnessBinary(name: string): string | null {
  const envVar = name === "claude" ? "HAPI_CLAUDE_PATH" : undefined;
  return (
    resolveBinary(name, {
      configuredPath: name === "claude" ? getProcessClaudePath() : undefined,
      envVar,
      wellKnown: true,
      onRejected: rejectionLogger(
        name,
        message => console.warn(message),
        envVar
      ),
    })?.path ?? null
  );
}

/**
 * Classify an ALREADY-real (symlink-followed) path as a native vs npm install.
 * Pure — no filesystem access, so it is directly unit-testable.
 *
 *   - native: the vendor installer layout — the real binary lives under a
 *     `.../share/claude/versions/<v>/...` tree (`~/.local/bin/claude` symlinks
 *     into `~/.local/share/claude/versions/<v>`).
 *   - npm: an npm global / node_modules layout.
 *   - ambiguous: default `native`. The verified fleet is native (research
 *     2026-06-20), and an npm-template run on a native host is a SILENT no-op
 *     while a native-template run is the correct action — so native is the safer
 *     default. The residual misclassification risk (OR-2) is caught end-to-end
 *     by V6 (`readlink ~/.local/bin/claude` must move after an update).
 */
export function classifyInstallFlavor(realPath: string): InstallFlavor {
  const norm = realPath.replace(/\\/g, "/");
  if (/\/(?:\.local\/)?share\/claude\/versions\//.test(norm)) {
    return "native";
  }
  if (/\/node_modules\//.test(norm) || /\/\.npm-global\//.test(norm)) {
    return "npm";
  }
  return "native";
}

/**
 * Detect the install flavor of a resolved harness binary. Follows the symlink
 * to the real target (a native `~/.local/bin/claude` symlinks into
 * `~/.local/share/claude/versions/<v>`), then classifies the REAL path. The
 * `realpath` fn is injectable so tests exercise classification without a real
 * filesystem symlink; it defaults to `realpathSync`.
 */
export function detectInstallFlavor(
  resolvedPath: string,
  realpath: (p: string) => string = realpathSync
): InstallFlavor {
  let real = resolvedPath;
  try {
    real = realpath(resolvedPath);
  } catch {
    // Symlink resolution failed (e.g. a dangling link, or a plain file that is
    // not a symlink and realpath still returns it) — classify the raw path.
  }
  return classifyInstallFlavor(real);
}

/** A plain version number: the only name looked up in the versions folder. */
const PLAIN_VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * The file a native Claude Code install keeps for one version, at the exact
 * path `~/.local/share/claude/versions/<x.y.z>`, or null (#6553). The second
 * road back: when the installed program is gone or does not start, the noted
 * version's own file runs `install <x.y.z>`. Only an executable regular file
 * counts (no link, no folder), and only a plain `x.y.z` is looked up.
 */
export function versionsFile(
  version: string,
  home: string = homedir()
): string | null {
  if (!PLAIN_VERSION_RE.test(version)) return null;
  const file = join(home, ".local", "share", "claude", "versions", version);
  try {
    if (!lstatSync(file).isFile()) return null;
    accessSync(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

/**
 * Build the child-process env for the update `execFile`. Augments `PATH` with
 * `~/.local/bin` (prepended if absent) so a native `claude install` resolves its
 * own helpers under the server's minimal systemd PATH (OR-1). Everything else is
 * inherited verbatim.
 */
export function buildExecEnv(): NodeJS.ProcessEnv {
  const localBin = join(homedir(), ".local", "bin");
  const currentPath = process.env.PATH ?? "";
  const segments = currentPath.split(":").filter(Boolean);
  const augmentedPath = segments.includes(localBin)
    ? currentPath
    : [localBin, ...segments].join(":");
  return { ...process.env, PATH: augmentedPath };
}
