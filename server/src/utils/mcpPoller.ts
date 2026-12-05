// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { McpStatusUpdate, McpServerStatus } from "@hapi/protocol";
import {
  parseMcpList,
  classifyHostedServers,
  fieldMcpServerStatuses,
} from "@hapi/protocol";
import {
  rejectionLogger,
  resolveAgentBinary,
} from "@hapi/protocol/agentBinary";
import { findCanonicalGitRoot } from "@hapi/protocol/gitRoot";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import {
  describeServerInstanceKind,
  getServerInstanceKind,
} from "../services/serverInstanceKind";

const MCP_REFRESH_TIMEOUT_MS = parseInt(
  process.env.HAPI_MCP_REFRESH_TIMEOUT || "60000",
  10
);

/** #2142: needs-auth cache TTL backstop (24h default) — see the CLI poller for
 *  the full rationale. Same env knob so both pollers share one value. */
const AUTH_CACHE_TTL_MS = parseInt(
  process.env.HAPI_MCP_AUTH_CACHE_TTL_MS || String(24 * 60 * 60 * 1000),
  10
);

let pollInProgress = false;

interface AuthCacheEntry {
  timestamp?: number;
}
type AuthCacheFile = Record<string, AuthCacheEntry>;

// The server process is never account-bound (no HAPI_ACCOUNT_UUID), so it always
// reads the HOME config/cache — correct by construction because the toggle +
// spawn scrub keep the home and isolated `disabledMcpServers` in sync.
const HOME_CONFIG_PATH = join(homedir(), ".claude.json");
const HOME_CACHE_PATH = join(homedir(), ".claude", "mcp-needs-auth-cache.json");

/** Active (non-TTL-expired) needs-auth server names from the home cache. */
function readAuthNeedsCache(now: number = Date.now()): Set<string> {
  try {
    const raw = readFileSync(HOME_CACHE_PATH, "utf-8");
    const cache = JSON.parse(raw);
    if (!cache || typeof cache !== "object") return new Set();
    const active = new Set<string>();
    for (const [name, entry] of Object.entries(cache as AuthCacheFile)) {
      const ts = typeof entry?.timestamp === "number" ? entry.timestamp : null;
      if (ts === null || now - ts <= AUTH_CACHE_TTL_MS) active.add(name);
    }
    return active;
  } catch {
    return new Set();
  }
}

/** Prune the home needs-auth cache: delete-on-connected + TTL. Atomic, fail-soft,
 *  frozen `{timestamp}` shape preserved (only DELETE keys). */
function pruneAuthNeedsCache(
  connectedNames: Set<string>,
  now: number = Date.now()
): void {
  try {
    let raw: string;
    try {
      raw = readFileSync(HOME_CACHE_PATH, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    let cache: AuthCacheFile;
    try {
      cache = JSON.parse(raw);
    } catch {
      return;
    }
    if (!cache || typeof cache !== "object") return;
    let changed = false;
    for (const [name, entry] of Object.entries(cache)) {
      const ts = typeof entry?.timestamp === "number" ? entry.timestamp : null;
      const expired = ts !== null && now - ts > AUTH_CACHE_TTL_MS;
      if (connectedNames.has(name) || expired) {
        delete cache[name];
        changed = true;
      }
    }
    if (!changed) return;
    const tmpPath = `${HOME_CACHE_PATH}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmpPath, JSON.stringify(cache, null, 2));
    renameSync(tmpPath, HOME_CACHE_PATH);
  } catch {
    // Non-fatal — the cache is advisory.
  }
}

function applyAuthCacheOverrides(
  servers: McpServerStatus[],
  authCache: Set<string>
): McpServerStatus[] {
  if (authCache.size === 0) return servers;
  return servers.map(s =>
    s.status === "failed" && authCache.has(s.name)
      ? { ...s, status: "needs_auth" as const }
      : s
  );
}

/**
 * Disabled servers for `projectDir`, keyed by CANONICAL GIT ROOT (#2142 — a
 * worktree cwd has no `projects[cwd]` key; Claude Code stores the list under the
 * main-repo root).
 */
function readDisabledServers(projectDir: string): string[] {
  try {
    const raw = readFileSync(HOME_CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw);
    const key = findCanonicalGitRoot(projectDir) ?? projectDir;
    const projectConfig = config?.projects?.[key];
    const disabled = projectConfig?.disabledMcpServers;
    if (Array.isArray(disabled)) {
      return disabled.filter(
        (s: unknown): s is string => typeof s === "string"
      );
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Locate the `claude` binary through the shared resolver (#5216) the launcher
 * and the capability detectors use: `HAPI_CLAUDE_PATH`, then PATH, then the
 * four well-known install paths (systemd daemons have a minimal PATH). Only an
 * executable file counts; a skipped candidate is logged once per process.
 */
export function findClaudePath(): string | null {
  return (
    resolveAgentBinary("claude", {
      onRejected: rejectionLogger("claude", message => console.warn(message)),
    })?.path ?? null
  );
}

/** Shared post-`claude mcp list` pipeline (mirrors the CLI poller's, REM-4c). */
function buildMcpStatus(
  stdout: string,
  cwd?: string
): { servers: McpServerStatus[]; disabledServers: string[] } {
  const { servers: parsed } = parseMcpList(stdout);
  let servers = classifyHostedServers(parsed);

  const authCache = readAuthNeedsCache();
  servers = applyAuthCacheOverrides(servers, authCache);

  const disabledServers = cwd ? readDisabledServers(cwd) : [];
  if (disabledServers.length > 0) {
    const disabledSet = new Set(disabledServers);
    servers = servers.filter(s => !disabledSet.has(s.name));
  }

  const connectedNames = new Set(
    servers
      .filter(s => s.status === "connected" || s.status === "hosted")
      .map(s => s.name)
  );
  pruneAuthNeedsCache(connectedNames);

  // #7011 R15: the field pass ends the pipeline, after the auth-cache override
  // and the disabled filter, so `statusText` matches the final `status`. The
  // refresh route answers with these rows before ingest.
  return { servers: fieldMcpServerStatuses(servers), disabledServers };
}

let testInstanceLogged = false;

/** One line per process (#6977). Its fixed text stays one literal: a per-node check greps for it. */
function logOffOnTestInstance(): void {
  if (testInstanceLogged) return;
  testInstanceLogged = true;
  console.log(
    `[mcp-poll] claude mcp list is off on a test instance (#6977): ${describeServerInstanceKind() ?? "kind=test"}. If this is a real instance, write "real" in <data dir>/instance-kind.`
  );
}

/**
 * Run `claude mcp list` and parse it; `null` when there is nothing to report.
 *
 * Issue #6977: on a TEST instance it starts nothing and returns `null`, whatever `cwd` (or,
 * later, account) it is given. The child would run on the node's own `~/.claude` login, and
 * the poll itself reads and prunes host files, so the gate comes before any of them.
 */
export async function pollMcpStatusOnDemand(
  cwd?: string,
  opts: { getInstanceKind?: () => InstanceKind } = {}
): Promise<McpStatusUpdate | null> {
  if ((opts.getInstanceKind ?? getServerInstanceKind)() === "test") {
    logOffOnTestInstance();
    return null;
  }

  if (pollInProgress) return null;

  const claudePath = findClaudePath();
  if (!claudePath) return null;

  pollInProgress = true;

  try {
    return await new Promise<McpStatusUpdate | null>(resolve => {
      let resolved = false;
      const safeResolve = (value: McpStatusUpdate | null) => {
        if (!resolved) {
          resolved = true;
          resolve(value);
        }
      };

      const child = execFile(
        claudePath,
        ["mcp", "list"],
        { timeout: MCP_REFRESH_TIMEOUT_MS, encoding: "utf-8", cwd },
        (error, stdout, stderr) => {
          if (error) {
            // Salvage partial output on timeout — same pipeline (REM-4c).
            if (error.killed && stdout) {
              const { servers, disabledServers } = buildMcpStatus(stdout, cwd);
              if (servers.length > 0) {
                safeResolve({
                  servers,
                  checkedAt: new Date().toISOString(),
                  projectDir: cwd,
                  disabledServers:
                    disabledServers.length > 0 ? disabledServers : undefined,
                });
                return;
              }
            }
            void stderr;
            safeResolve(null);
            return;
          }

          const { servers, disabledServers } = buildMcpStatus(stdout, cwd);

          safeResolve({
            servers,
            checkedAt: new Date().toISOString(),
            projectDir: cwd,
            disabledServers:
              disabledServers.length > 0 ? disabledServers : undefined,
          });
        }
      );

      child.on("error", () => {
        safeResolve(null);
      });
    });
  } finally {
    pollInProgress = false;
  }
}
