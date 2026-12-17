// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7083: read whether a session's working folder still exists, and decide
 * which other sessions use a folder (the delete teardown's containment rule).
 *
 * The read is bounded because a folder on a hung NAS mount can block `stat`
 * forever, and Bun's async fs pool equals the CPU count (measured on ms2, Bun
 * 1.4.4): a few blocked reads would stall every async file call in the server.
 * So at most ONE raw `stat` is in flight per server, its slot is released only
 * when that `stat` settles (never when a caller's timer fires), a second caller
 * for the same path shares the pending read, and each caller waits at most
 * `timeoutMs` (2 s) before reading `unknown`.
 */
import { stat } from "node:fs/promises";
import * as os from "node:os";
import { isAbsolute, resolve, sep } from "node:path";

import type { Session } from "@hapi/protocol/types";

/** The outcome of one folder read. `unknown` never sets or clears the field. */
export type FolderRead =
  | { state: "present" }
  | { state: "missing" }
  | { state: "unknown"; cause: "timeout" | "over-cap" | `error:${string}` };

export const FOLDER_READ_TIMEOUT_MS = 2_000;

type FolderMetadata = {
  path?: string | null;
  host?: string | null;
  worktree?: { worktreePath?: string | null } | null;
} | null;

/**
 * The folder Claude is spawned in: `metadata.path`, and the worktree root only
 * when `path` is empty. An empty string reads as no folder.
 */
export function sessionWorkingFolder(
  metadata: FolderMetadata | undefined
): string | null {
  return metadata?.path || metadata?.worktree?.worktreePath || null;
}

/**
 * Whether this server may read the session's folder on its own disk: the record
 * was registered from this host. A record whose metadata failed the schema has
 * `metadata: null` and is never read.
 */
export function isThisHostSession(
  session: Pick<Session, "metadata">,
  host: string = os.hostname()
): boolean {
  const recorded = (session.metadata as FolderMetadata | undefined)?.host;
  return typeof recorded === "string" && recorded === host;
}

/** ENOENT or ENOTDIR read missing; any other error is unknown with its code. */
export function classifyFolderError(err: unknown): FolderRead {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing" };
  return { state: "unknown", cause: `error:${code ?? "unknown"}` };
}

type StatLike = (path: string) => Promise<{ isDirectory(): boolean }>;

/** The raw read per path, shared by every caller until it settles. */
const inFlight = new Map<string, Promise<FolderRead>>();

/** Test seam: replace the stat function (and reset the in-flight state). */
let statImpl: StatLike = stat;
export function setFolderStatForTest(impl: StatLike | null): void {
  statImpl = impl ?? stat;
  inFlight.clear();
}

/** The paths whose raw `stat` has not settled yet (for the sweep's log). */
export function heldFolderReads(): string[] {
  return [...inFlight.keys()];
}

function startRead(path: string): Promise<FolderRead> {
  const read = (async (): Promise<FolderRead> => {
    try {
      const st = await statImpl(path);
      return st.isDirectory() ? { state: "present" } : { state: "missing" };
    } catch (err) {
      return classifyFolderError(err);
    }
  })();
  inFlight.set(path, read);
  // Release the slot only when the raw read settles, never on a caller's
  // timeout: a released slot under a hung mount would let every tick and every
  // prompt start another read that never returns.
  void read.finally(() => {
    if (inFlight.get(path) === read) inFlight.delete(path);
  });
  return read;
}

/**
 * Read `path`. A second caller for a path already being read shares that read;
 * a read of another path while the one slot is held reads `unknown`
 * (`over-cap`); each caller races its own timer (`unknown`, `timeout`).
 */
export async function probeWorkingFolder(
  path: string,
  opts: { timeoutMs?: number } = {}
): Promise<FolderRead> {
  let read = inFlight.get(path);
  if (!read) {
    if (inFlight.size > 0) return { state: "unknown", cause: "over-cap" };
    read = startRead(path);
  }
  const timeoutMs = opts.timeoutMs ?? FOLDER_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<FolderRead>(resolveTimeout => {
    timer = setTimeout(
      () => resolveTimeout({ state: "unknown", cause: "timeout" }),
      timeoutMs
    );
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Every OTHER session whose working folder (`metadata.path` or
 * `metadata.worktree.worktreePath`) is `folder` or lies inside it. A recorded
 * path that is empty or not absolute is skipped, because `path.resolve("")` is
 * the server's own working folder.
 */
export function sessionsUsingFolder(
  sessions: readonly Session[],
  folder: string,
  excludeId: string
): Session[] {
  if (!folder || !isAbsolute(folder)) return [];
  const target = resolve(folder);
  const inside = (p: unknown): boolean => {
    if (typeof p !== "string" || p === "" || !isAbsolute(p)) return false;
    const candidate = resolve(p);
    return candidate === target || candidate.startsWith(`${target}${sep}`);
  };
  return sessions.filter(s => {
    if (s.id === excludeId) return false;
    const m = s.metadata as FolderMetadata | undefined;
    return inside(m?.path) || inside(m?.worktree?.worktreePath);
  });
}
