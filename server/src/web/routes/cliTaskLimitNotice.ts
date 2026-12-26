// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7623: one line in the chat of a session that reached its task limit. The daemon
 * reports what the kernel counted (cli/src/daemon/sessionTaskRefusals.ts) and the hub
 * writes the line, so it is there even when the session's own program is gone.
 */
import { z } from "zod";
import { safeJsonParse } from "../../store/json";
import type { SyncEngine } from "../../sync/syncEngine";

/**
 * The kernel's numbers. Without them there is no line: nothing is guessed. A highest count
 * below the limit means that a limit ABOVE the session refused: before kernel 6.11 that
 * counts in the session too.
 */
const refusalSchema = z.object({
  scope: z.string().min(1),
  limit: z.coerce.number().int().positive(),
  peak: z.coerce.number(),
  refused: z.number().int().positive(),
});

export function postTaskLimitNotice(opts: {
  engine: SyncEngine | null;
  namespace: string;
  report: {
    category: string;
    sessionId?: string | null;
    context?: string | null;
  };
  resolveSession: (
    engine: SyncEngine,
    idOrTag: string,
    namespace: string
  ) => { ok: true; session: { id: string } } | { ok: false; status: number };
}): void {
  const { engine, namespace, report } = opts;
  if (report.category !== "session-task-limit" || !report.sessionId) return;
  const read = refusalSchema.safeParse(safeJsonParse(report.context ?? null));
  if (!read.success || read.data.peak < read.data.limit) return;
  const found =
    engine && opts.resolveSession(engine, report.sessionId, namespace);
  if (!engine || !found?.ok) {
    console.warn(
      `[cli/error-reports] no chat line for a session at its task limit: ${engine ? "it is not in the caller's namespace" : "sync engine unavailable"}`,
      { sessionId: report.sessionId, namespace }
    );
    return;
  }
  const { scope, limit, refused } = read.data;
  const count = (n: number): string => n.toLocaleString("en-US");
  // The scope is new at each start of a session, so a report that comes again after a
  // new start of the daemon finds its line there.
  engine.persistNoticeOnce(
    found.session.id,
    `session-task-limit:${scope}`,
    `This session started too many programs at once. Its limit is ${count(limit)}, so this machine refused ${count(refused)} more, and some of its programs may have ended. If it no longer answers, disconnect it and then reconnect it with the chain button. If you do not see it, first press the arrow at the right end of the title row.`
  );
}
