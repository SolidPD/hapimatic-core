// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `hapi api sessions folder-gone [--all-nodes]` (issue #7083, R7): every session
 * whose working folder is gone, read from the cached session summaries. It lives
 * beside `api.ts` because that file is at its 1,500-line limit (ruling ML-1 of
 * 2026-12-03, the `apiSessionsBillable.ts` pattern); `api.ts` only dispatches to
 * it, and `api.test.ts` imports the two pure readers from here.
 */
import axios from "axios";
import { configuration } from "@/configuration";
import { writeStdout } from "@/utils/stdout";
import { authenticateCli } from "./cliAuth";

/** Issue #7083 (R7): one folder-gone session as `sessions folder-gone` prints it. */
export type FolderGoneRow = {
  id: string;
  tag: string | null;
  name: string | null;
  active: boolean;
  /** The session's own `metadata.host` (the CLI's host is not the server's). */
  host: string | null;
  path: string;
  /** Epoch ms the owning node first read the folder missing ("observed since"). */
  observedSince: number;
};

/** A listed source: `reported` is judged on real rows only (no placeholders). */
export type FolderGoneSource = {
  /** true: real rows carry the field; false: real rows exist and none does (an older server); null: no real rows. */
  reported: boolean | null;
  sessions: FolderGoneRow[];
};

type SummaryLike = {
  id?: unknown;
  tag?: unknown;
  active?: unknown;
  nodeId?: unknown;
  lifecycleState?: unknown;
  metadata?: {
    name?: unknown;
    host?: unknown;
    spawnCorrelationId?: unknown;
  } | null;
  workingFolderMissing?: { path?: unknown; since?: unknown } | null;
};

/**
 * Issue #7083: a pending or failed spawn's placeholder row (server
 * `pendingSpawns.ts`), merged into both lists; it never carries the field, so
 * it must not decide `reported`.
 */
function isPlaceholderRow(row: SummaryLike): boolean {
  return (
    typeof row.metadata?.spawnCorrelationId === "string" ||
    row.lifecycleState === "pending" ||
    row.lifecycleState === "failed"
  );
}

/** Issue #7083 (R7): the folder-gone rows of one session list, with `reported`. */
export function folderGoneSource(rows: readonly unknown[]): FolderGoneSource {
  const real = (rows as SummaryLike[]).filter(
    r => r && typeof r === "object" && !isPlaceholderRow(r)
  );
  const reported =
    real.length === 0 ? null : real.some(r => "workingFolderMissing" in r);
  const sessions: FolderGoneRow[] = [];
  for (const r of real) {
    const gone = r.workingFolderMissing;
    if (!gone || typeof gone.path !== "string") continue;
    sessions.push({
      id: String(r.id),
      tag: typeof r.tag === "string" ? r.tag : null,
      name: typeof r.metadata?.name === "string" ? r.metadata.name : null,
      active: r.active === true,
      host: typeof r.metadata?.host === "string" ? r.metadata.host : null,
      path: gone.path,
      observedSince: typeof gone.since === "number" ? gone.since : 0,
    });
  }
  return { reported, sessions };
}

/**
 * Issue #7083 (R7): group the federation list's folder-gone rows by its `nodes`
 * array, so a peer with none (or an offline peer's cached rows) still appears
 * with its status.
 */
export function folderGoneRemote(data: {
  sessions?: readonly unknown[];
  nodes?: readonly unknown[];
}): Array<
  {
    nodeId: string;
    nodeLabel: string | null;
    status: string | null;
  } & FolderGoneSource
> {
  const rows = (data.sessions ?? []) as SummaryLike[];
  return ((data.nodes ?? []) as Array<Record<string, unknown>>).map(node => {
    const nodeId = String(node.nodeId ?? node.id ?? "");
    return {
      nodeId,
      nodeLabel:
        typeof node.nodeLabel === "string"
          ? node.nodeLabel
          : typeof node.label === "string"
            ? node.label
            : null,
      status: typeof node.status === "string" ? node.status : null,
      ...folderGoneSource(rows.filter(r => r?.nodeId === nodeId)),
    };
  });
}

/**
 * The `hapi api sessions folder-gone` action; `args` are the words after
 * `folder-gone`.
 */
export async function handleSessionsFolderGone(args: string[]): Promise<void> {
  // Issue #7083 (R7): every folder-gone session the caller can see, read from
  // the cached summaries (no disk read, no new route, K7). A failed read is
  // never shown as empty: unlike `list`, neither read is caught into [].
  const allNodes = args.includes("--all-nodes");
  const jwt = await authenticateCli();
  const headers = {
    Authorization: `Bearer ${jwt}`,
    "Content-Type": "application/json",
  };
  const url = configuration.serverUrl;
  const namespace = (() => {
    try {
      const payload = JSON.parse(
        Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")
      ) as { ns?: unknown; namespace?: unknown };
      const ns = payload.ns ?? payload.namespace;
      return typeof ns === "string" ? ns : null;
    } catch {
      return null;
    }
  })();
  const out: Record<string, unknown> = {
    server: url,
    namespace,
    note: "local lists this node's sessions in the caller's namespace; peers return every namespace",
  };
  try {
    const localResp = await axios.get(`${url}/api/sessions`, {
      headers,
      timeout: 10_000,
    });
    out.local = folderGoneSource(localResp.data?.sessions ?? []);
  } catch (error) {
    console.error(
      `Failed to read this node's sessions: ${error instanceof Error ? error.message : String(error)}`
    );
    out.local = { reported: false, error: String(error), sessions: [] };
    writeStdout(JSON.stringify(out, null, 2));
    process.exit(1);
  }
  let failed = false;
  if (allNodes) {
    try {
      const remoteResp = await axios.get(`${url}/api/federation/all-sessions`, {
        headers,
        timeout: 10_000,
      });
      out.remote = folderGoneRemote(remoteResp.data ?? {});
    } catch (error) {
      out.remote = {
        reported: false,
        error: error instanceof Error ? error.message : String(error),
      };
      failed = true;
    }
  }
  writeStdout(JSON.stringify(out, null, 2));
  if (failed) process.exit(1);
}
