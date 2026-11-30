// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Utility functions for Claude Code SDK integration
 * Provides helper functions for path resolution and logging
 */

import { execSync } from "node:child_process";
import { homedir } from "node:os";
import {
  describeBinaryRejection,
  resolveAgentBinary,
} from "@hapi/protocol/agentBinary";
import { logger } from "@/ui/logger";

/**
 * Windows only: bare "claude" is acceptable there because spawn() uses
 * shell: true on Windows (query.ts:499). Runs from the home directory to avoid
 * local cwd side effects. Uses execSync with a hardcoded command string (not
 * user input), so shell injection is not a concern.
 */
function findWindowsBareClaude(): string | null {
  try {
    execSync("claude --version", {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      cwd: homedir(),
    });
    logger.debug("[Claude SDK] Global claude command available (Windows)");
    return "claude";
  } catch {
    return null;
  }
}

/**
 * Get default path to Claude Code executable.
 *
 * Resolution is the shared one (`@hapi/protocol/agentBinary`, issue #5216), the
 * same tiers the capability detectors use, so a binary this function would
 * start is the one a node advertises: `HAPI_CLAUDE_PATH` (absolute and
 * executable; a leading `~/` expands to the home), then PATH, then
 * `~/.local/bin`, `~/.npm-global/bin`, `/usr/local/bin` and `/usr/bin`, because
 * systemd daemons inherit a minimal PATH that excludes ~/.local/bin. Only an
 * executable regular file counts; a skipped candidate (a bad HAPI_CLAUDE_PATH,
 * or a non-executable file at a well-known path) is logged, so "not found" is
 * never the only clue. Not cached: a native update can move the path.
 *
 * On Windows a PATH hit returns the bare "claude", as before #5216: the spawns
 * there use `shell: true` (`query.ts`, `claudeLocal.ts`), which re-splits an
 * absolute path that holds a space. A bare "claude" also stays the last tier.
 *
 * Environment variables:
 * - HAPI_CLAUDE_PATH: Force a specific path to claude executable
 */
export function getDefaultClaudeCodePath(): string {
  const resolved = resolveAgentBinary("claude", {
    onRejected: (candidate, tier, reason) => {
      logger.warn(
        `[Claude SDK] ${describeBinaryRejection(candidate, tier, reason, "HAPI_CLAUDE_PATH")}, falling through`
      );
    },
  });
  if (resolved) {
    logger.debug(
      `[Claude SDK] Resolved claude (${resolved.source}): ${resolved.path}`
    );
    if (process.platform === "win32" && resolved.source === "path") {
      return "claude";
    }
    return resolved.path;
  }

  if (process.platform === "win32") {
    const bare = findWindowsBareClaude();
    if (bare) return bare;
  }

  throw new Error(
    "Claude Code CLI not found on PATH. Install Claude Code or set HAPI_CLAUDE_PATH."
  );
}

/**
 * Log debug message
 */
export function logDebug(message: string): void {
  if (process.env.DEBUG) {
    logger.debug(message);
    console.log(message);
  }
}

/**
 * Stream async messages to stdin with error handling and backpressure
 */
export async function streamToStdin(
  stream: AsyncIterable<unknown>,
  stdin: NodeJS.WritableStream,
  abort?: AbortSignal
): Promise<void> {
  const handleError = (err: Error) => {
    logger.debug(`[streamToStdin] stdin error: ${err.message}`);
  };
  stdin.on("error", handleError);
  try {
    for await (const message of stream) {
      if (abort?.aborted) break;
      const ok = stdin.write(JSON.stringify(message) + "\n");
      if (!ok) {
        await new Promise<void>(resolve => stdin.once("drain", resolve));
      }
    }
    stdin.end();
  } finally {
    stdin.removeListener("error", handleError);
  }
}
