// SPDX-License-Identifier: AGPL-3.0-only
import type { Hono } from "hono";
import { defineCapability, HarnessSignalSchema } from "@hapi/protocol";
import type { SyncEngine } from "../../sync/syncEngine";
import { cataloged } from "../../capabilities/cataloged";
import { FixedWindowCounter } from "../../utils/rateLimitCounter";
import { resolveSessionForNamespace, type CliEnv } from "./cli";

/** #6550 R12: per-session and per-namespace bounds, counted after resolution. */
export const HARNESS_SIGNAL_SESSION_LIMIT = 30;
export const HARNESS_SIGNAL_NAMESPACE_LIMIT = 120;
export const HARNESS_SIGNAL_WINDOW_MS = 60_000;
/** FR-1 (F1): the 503 code when the engine's notice write failed. */
export const HARNESS_SIGNAL_FAILED_CODE = "harness_signal_failed";

/**
 * Issue #6550: `POST /cli/sessions/:id/harness-signals`: a launcher reports that
 * Claude Code does not recognize the session's model, started on another model,
 * or compacted. The session is resolved in the CLI token's namespace BEFORE any
 * rate-limit count, and any session the caller cannot see answers 404
 * `{"code":"session_not_found"}` (never 403, R9). `SyncEngine.handleHarnessSignal`
 * is the one authority; this route answers 202 even when a detector is off,
 * and 503 `harness_signal_failed` only when the engine's write threw, so the
 * CLI retries a notice the engine could not show (FR-1, F1).
 * Registered on the CLI-token app by `createCliRoutes`.
 */
export function registerCliHarnessSignalsRoute(
  app: Hono<CliEnv>,
  getSyncEngine: () => SyncEngine | null,
  options?: { getNow?: () => number }
): void {
  const getNow = options?.getNow ?? (() => Date.now());
  const perSession = new FixedWindowCounter({
    limit: HARNESS_SIGNAL_SESSION_LIMIT,
    windowMs: HARNESS_SIGNAL_WINDOW_MS,
    getNow,
  });
  const perNamespace = new FixedWindowCounter({
    limit: HARNESS_SIGNAL_NAMESPACE_LIMIT,
    windowMs: HARNESS_SIGNAL_WINDOW_MS,
    getNow,
  });
  app.post(
    "/sessions/:id/harness-signals",
    cataloged(
      defineCapability({
        id: "session-lifecycle.cli-harness-signal",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Report a harness signal (an unrecognized model, a model mismatch or a compaction) for a session over the CLI-token surface.",
        whenToUse:
          "When a launcher sees Claude Code report an unknown model, start on another model, or compact the session.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/cli/sessions/:id/harness-signals",
        },
        auth: "cli-token",
        riskTier: "mutating",
        availability: { scope: "user" },
      })
    ),
    async c => {
      const engine = getSyncEngine();
      if (!engine) return c.json({ error: "Not ready" }, 503);
      const parsed = HarnessSignalSchema.safeParse(
        await c.req.json().catch(() => null)
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid harness signal" }, 400);
      }
      const namespace = c.get("namespace");
      const resolved = resolveSessionForNamespace(
        engine,
        c.req.param("id"),
        namespace
      );
      if (!resolved.ok) {
        return c.json(
          { error: "Session not found", code: "session_not_found" },
          404
        );
      }
      const sessionId = resolved.session.id;
      perSession.pruneOlderThan(2 * HARNESS_SIGNAL_WINDOW_MS);
      perNamespace.pruneOlderThan(2 * HARNESS_SIGNAL_WINDOW_MS);
      if (
        perNamespace.check(namespace).action !== "forward" ||
        perSession.check(`${namespace}\u0000${sessionId}`).action !== "forward"
      ) {
        return c.json({ error: "Rate limit exceeded" }, 429);
      }
      const result = engine.handleHarnessSignal(
        sessionId,
        namespace,
        parsed.data
      );
      // FR-1 (F1): an engine fault (the notice write threw) marked nothing, so a
      // 5xx makes the CLI retry it; a 202 would make it count the body as sent.
      if (result.reason === "error") {
        return c.json(
          {
            error: "Harness signal failed",
            code: HARNESS_SIGNAL_FAILED_CODE,
          },
          503
        );
      }
      return c.json({ ok: true }, 202);
    }
  );
}
