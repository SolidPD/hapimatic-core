// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { defineCapability } from "@hapi/protocol";
import { cataloged } from "../../capabilities/cataloged";
import type { WebAppEnv } from "../middleware/auth";
import { ownerOnly } from "../middleware/ownerOnly";
import { createRateLimiter } from "../middleware/rateLimit";
import { logAndJson } from "./routeErrorHelper";
import type { ErrorLogger } from "../../logging/errorLogger";
import type { HarnessPollService } from "../../harness/harnessPollService";
import {
  GateOffError,
  type HarnessModelSupportService,
} from "../../harness/modelSupportService";
import {
  MIN_HARNESS_POLL_INTERVAL_MS,
  MAX_HARNESS_POLL_INTERVAL_MS,
} from "../../config/harnessPollConfig";

/**
 * Harness self-update detection routes (issue #1770, epic #1769).
 *
 *   GET  /api/harness/status — the local node's harness detection state. Each
 *        descriptor is REDACTED (no `detect` / `install_flavors` command
 *        templates) and no `changelog_text` rides on the wire (R6). Read-only
 *        capability; since #6549 the read re-detects a harness whose binary
 *        changed or whose reading is past its bound before it answers (writing
 *        the fresh reading through to the store), and falls back to the
 *        stored row if that refresh throws.
 *   POST /api/harness/check — rate-limited "check now": re-runs detection on
 *        demand (reusing the poll's `detectNow` core) and returns the refreshed
 *        status. Works even when the daily poll is disabled (R7).
 *   GET  /api/harness/model-support (#6546): which catalog models the Claude
 *        Code installed here recognizes. A read probes what is missing or stale
 *        and waits at most 12 s for it, then answers from the cache.
 *   POST /api/harness/model-support/refresh (#6546): rate-limited; forgets every
 *        verdict and probes again. 409 while the model gate is off.
 *
 * Mounted under `/api` AFTER the global JWT middleware in `server.ts` (R6/R7):
 * an unauthenticated request is rejected by that middleware before reaching
 * here — the mount position IS the auth mechanism (cf. the jobs route's
 * v1.0.644 pre-gate-mount security fix). The redaction lives in the service's
 * `getStatus()` (server-side, next to the registry), so this route cannot
 * construct an unredacted payload.
 *
 * The three changing routes answer the hub's owner (#7566, which closes #7547);
 * the reading ones answer everybody who is signed in.
 */
/** Said to anybody but the hub's owner, by every changing route of the agent
 *  programs' page: here, in harnessUpdate.ts and in harnessAnalysis.ts (#7566). */
export const PROGRAMS_OWNER_ONLY =
  "Only the owner of this hub can check or update its agent programs.";

/** The 503 a handler returns when its service getter yields null (should not
 *  happen: both services are always constructed at boot). */
const serviceUnavailable = (
  c: Context<WebAppEnv>,
  service = "harness poll service"
) =>
  c.json(
    {
      ok: false,
      error: `${service} unavailable`,
      code: "service_unavailable",
    },
    503
  );

/**
 * #1775: `PUT /harness/poll-config` body. `.strict()` rejects unknown keys; the
 * bounded integer `pollIntervalMs` REJECTS NaN, floats, numeric strings ("6h"),
 * and out-of-range values with 400 BEFORE any clamp runs — a bare object-check +
 * `Math.max` would persist `Math.max(MIN, NaN)` = NaN as `null` and return a
 * silently-wrong 200. Both fields optional so a `{ pollIntervalMs }`-only body
 * (the v1 UI's shape) is valid.
 */
const harnessPollConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    pollIntervalMs: z
      .number()
      .int()
      .min(MIN_HARNESS_POLL_INTERVAL_MS)
      .max(MAX_HARNESS_POLL_INTERVAL_MS)
      .optional(),
  })
  .strict();

export function createHarnessRoutes(
  getHarnessPollService: () => HarnessPollService | null,
  opts: {
    errorLogger?: ErrorLogger | null;
    /** #6546: this node's model verdicts. Absent or null: both routes answer 503. */
    getModelSupportService?: () => HarnessModelSupportService | null;
  } = {}
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const errorLogger = opts.errorLogger ?? null;
  const checkLimiter = createRateLimiter({ name: "harness-check" });
  const modelSupport = () => opts.getModelSupportService?.() ?? null;
  // One refresh runs a probe per catalog model, so it is pinned well below the default.
  const modelRefreshLimiter = createRateLimiter({
    name: "harness-model-support-refresh",
    limit: 6,
  });

  app.get(
    "/harness/status",
    cataloged(
      defineCapability({
        id: "harness-admin.status",
        domain: "harness-admin",
        surface: "rest",
        description:
          "Return the harness detection status. The read re-detects a harness whose binary changed or whose reading is stale before it answers.",
        whenToUse: "When the operator inspects harness health.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/harness/status",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      const svc = getHarnessPollService();
      if (!svc) return serviceUnavailable(c);
      try {
        // #6549: the fresh read. Fallback Preservation: should it throw (it is
        // built not to), log it and answer the stored snapshot with 200.
        try {
          return c.json(await svc.getFreshStatus());
        } catch (freshError) {
          const message =
            freshError instanceof Error
              ? freshError.message
              : String(freshError);
          if (errorLogger) {
            errorLogger.error(
              `[harness] fresh status read failed, answering the stored row: ${message}`,
              { category: "harness" }
            );
          } else {
            console.error(
              `[harness] fresh status read failed, answering the stored row: ${message}`
            );
          }
          return c.json(svc.getStatus());
        }
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to read harness status",
        });
      }
    }
  );

  app.post(
    "/harness/check",
    cataloged(
      defineCapability({
        id: "harness-admin.check",
        domain: "harness-admin",
        surface: "rest",
        description: "Trigger an on-demand harness update check.",
        whenToUse: "When the operator forces a harness update check.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/harness/check",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    ownerOnly(PROGRAMS_OWNER_ONLY),
    checkLimiter,
    async c => {
      const svc = getHarnessPollService();
      if (!svc) return serviceUnavailable(c);
      try {
        // #1775 R4: surface whether the manual check coalesced onto an in-flight
        // detection, so the panel can say "a check is already running" instead of
        // implying a fresh result with an unchanged last-checked timestamp.
        const { coalesced } = await svc.detectNow();
        return c.json({ ...svc.getStatus(), coalesced });
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to run harness check",
        });
      }
    }
  );

  // #6546: the shape of GET /harness/status, on the model-support service.
  app.get(
    "/harness/model-support",
    cataloged(
      defineCapability({
        id: "harness-admin.model-support",
        domain: "harness-admin",
        surface: "rest",
        description:
          "Return, for every model in the live catalog, whether the Claude Code installed on this node recognizes it, with its version and the check time.",
        whenToUse:
          "Before starting or switching a session onto an explicit model id on this node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/harness/model-support",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "user" },
      })
    ),
    async c => {
      const svc = modelSupport();
      if (!svc) return serviceUnavailable(c, "model support service");
      try {
        // Fallback Preservation: should the read throw (it is built not to), log
        // it and answer from the cache with 200.
        try {
          return c.json(await svc.snapshot());
        } catch (readError) {
          const message =
            readError instanceof Error ? readError.message : String(readError);
          const line = `[harness] model support read failed, answering from the cache: ${message}`;
          if (errorLogger) errorLogger.error(line, { category: "harness" });
          else console.error(line);
          return c.json(svc.cachedSnapshot());
        }
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to read model support",
        });
      }
    }
  );

  // A failed refresh answers 500, never the old verdicts with 200: that would say
  // a re-probe ran.
  app.post(
    "/harness/model-support/refresh",
    cataloged(
      defineCapability({
        id: "harness-admin.model-support-refresh",
        domain: "harness-admin",
        surface: "rest",
        description:
          "Forget this node's model verdicts and ask its Claude Code about every catalog model again.",
        whenToUse:
          "After Claude Code was updated or repaired on this node and its verdicts look old.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/harness/model-support/refresh",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    ownerOnly(PROGRAMS_OWNER_ONLY),
    modelRefreshLimiter,
    async c => {
      const svc = modelSupport();
      if (!svc) return serviceUnavailable(c, "model support service");
      try {
        return c.json(await svc.refresh());
      } catch (error) {
        if (error instanceof GateOffError) {
          return c.json({ error: error.message, code: "gate_off" }, 409);
        }
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to refresh model support",
        });
      }
    }
  );

  // #1775: read the current poll cadence (R5). Returns the live in-memory config,
  // which tracks the on-disk truth because updateConfig re-reads on every change.
  app.get(
    "/harness/poll-config",
    cataloged(
      defineCapability({
        id: "harness-admin.get-poll-config",
        domain: "harness-admin",
        surface: "rest",
        description: "Return the harness update-poll configuration.",
        whenToUse: "When the operator views the harness poll settings.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/harness/poll-config",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "operator" },
      })
    ),
    c => {
      const svc = getHarnessPollService();
      if (!svc) return serviceUnavailable(c);
      try {
        return c.json({ config: svc.getConfig() });
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to read harness poll config",
        });
      }
    }
  );

  // #1775: update the poll cadence (R2/R3). Validate → persist → apply live
  // (save-then-read-back). The change takes effect on the next poll cycle with NO
  // server restart (the service re-arms the loop). Under the same JWT gate as the
  // other harness routes — the mount position IS the auth mechanism (R6).
  app.put(
    "/harness/poll-config",
    cataloged(
      defineCapability({
        id: "harness-admin.set-poll-config",
        domain: "harness-admin",
        surface: "rest",
        description: "Update the harness update-poll configuration.",
        whenToUse: "When the operator changes the harness poll cadence.",
        invocation: {
          kind: "rest",
          method: "PUT",
          path: "/api/harness/poll-config",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    ownerOnly(PROGRAMS_OWNER_ONLY),
    async c => {
      const svc = getHarnessPollService();
      if (!svc) return serviceUnavailable(c);

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const parsed = harnessPollConfigPatchSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid poll config", details: parsed.error.issues },
          400
        );
      }

      try {
        const config = await svc.setPollConfig(parsed.data);
        return c.json({ config });
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger,
          category: "harness",
          fallbackMessage: "Failed to update harness poll config",
        });
      }
    }
  );

  return app;
}
