// SPDX-License-Identifier: AGPL-3.0-only
import { lstatSync } from "node:fs";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { defineCapability } from "@hapi/protocol";
import { readVmTier, vmTierMarkerPath } from "@hapi/protocol/tenantMode";
import { cataloged, markClosedGate } from "../../capabilities/cataloged";
import { configuration } from "../../configuration";
import type { ErrorLogger } from "../../logging/errorLogger";
import { DEFAULT_NAMESPACE, parseAccessToken } from "../../utils/accessToken";
import { constantTimeEquals } from "../../utils/crypto";
import { clientAddrKey } from "../clientAddress";
import type { LoginLinkStore } from "../loginLinks/loginLinkStore";
import type { WebAppEnv } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import type { CliEnv } from "./cli";
import { loginLinkPageHtml } from "./loginLinkPage";

/**
 * Issue #4491: the single-use login link.
 *
 * - `POST /cli/auth/login-link` (instance bearer) mints a code and answers
 *   `{path: "/api/auth/link#code=<code>", expiresAt, ttlSeconds}`; the caller
 *   puts its own host in front (the server cannot know its reachable host).
 * - `GET /api/auth/link` serves the sign-in page (`loginLinkPage.ts`), which
 *   reads the code from the fragment and POSTs it only on a button press.
 * - `POST /api/auth/link` spends the code once and answers the browser's
 *   credential (`issueBrowserCredential`).
 *
 * The store (`loginLinks/loginLinkStore.ts`) is per process: a code redeems only
 * on the process that minted it, a restart voids every code, and no route of
 * this family is proxied over federation. No route of the family passes a code,
 * a link path with a code or a code digest to `ErrorLogger` (which does not
 * scrub); request-log lines are masked by `scrubString` (R16).
 */

/** The 401 body every failed redeem gets, byte for byte (no oracle, R7). */
const REJECT_MESSAGE =
  "This sign-in link is invalid, expired, or already used. Ask for a fresh one.";

const ON_VALUES = new Set(["1", "true", "yes", "on"]);
const OFF_VALUES = new Set(["0", "false", "no", "off"]);

/**
 * R11: read `HAPI_LOGIN_LINK`. On and off values are case-insensitive and
 * trimmed; unset (or blank) uses the default, which is on only where
 * `onCloudVm` is false (D-4491-9 A); any other value uses the default and
 * returns one warning for the boot log.
 */
export function resolveLoginLinkEnabled(
  raw: string | undefined,
  onCloudVm: boolean
): { enabled: boolean; warning?: string } {
  const fallback = !onCloudVm;
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return { enabled: fallback };
  if (ON_VALUES.has(value)) return { enabled: true };
  if (OFF_VALUES.has(value)) return { enabled: false };
  return {
    enabled: fallback,
    warning: `HAPI_LOGIN_LINK=${JSON.stringify(raw?.slice(0, 40))} is not recognised (use on or off); using the default, ${fallback ? "on" : "off"}`,
  };
}

/**
 * The family's ONE home-node predicate (R11's default, R19's address): true on
 * a cloud VM. True when `HAPI_VM_TIER` is set or the tier marker holds a value;
 * otherwise true unless `lstat` of the marker path fails with ENOENT. So a
 * marker file that exists but is empty or cannot be read, a dangling link at
 * that path, and any other `lstat` error count as a cloud VM (fail closed),
 * where `readVmTier()` alone reads the first two as no marker. The one named
 * limit: a cloud VM whose marker file is absent altogether reads as a home
 * node, as everywhere in the product. `markerPath` is a test seam; production
 * callers pass nothing.
 */
export function loginLinkOnCloudVm(
  markerPath: string = vmTierMarkerPath()
): boolean {
  if (readVmTier(markerPath) !== undefined) return true;
  try {
    lstatSync(markerPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
  return true;
}

/**
 * The credential a redeemed link deposits in the browser (D-4491-7 A): the
 * instance token, with `:ns` when the namespace is not the default, exactly as
 * signing in by hand stores it today. The one place it is built, so a
 * per-device credential can replace it later.
 */
export function issueBrowserCredential(namespace: string): string {
  return (
    configuration.cliApiToken +
    (namespace === DEFAULT_NAMESPACE ? "" : ":" + namespace)
  );
}

/**
 * The family's closed gate (built like `pinsGate`): pass it as a route argument
 * after `cataloged(...)`. Closed answers 404, and the mark removes the route
 * from the served catalog. Only a literal `true` opens.
 */
export function loginLinkGate(enabled: boolean): MiddlewareHandler<WebAppEnv> {
  if (enabled !== true) return markClosedGate(async c => c.notFound());
  return async (_c, next) => next();
}

/** R6: revoke every `code` query parameter (all values, not only the first). */
function revokeQueryCodes(
  store: LoginLinkStore,
  codes: string[] | undefined
): void {
  for (const code of codes ?? []) store.revoke(code);
}

// The lint-clean form cliPins.ts uses (no super-linear backtracking).
const bearerSchema = z.string().regex(/^Bearer\s+\S.*$/i);
const mintBodySchema = z.object({ ttlSeconds: z.number().optional() });
const redeemBodySchema = z.object({ code: z.string() });

/**
 * `POST /cli/auth/login-link`: any holder of the instance token mints
 * (D-4491-6 A), 30 per 60 s for the whole `cli` class (window pinned), at most
 * 500 live `cli` codes. The namespace comes only from the bearer (R15).
 */
export function createLoginLinkMintRoutes(
  store: LoginLinkStore,
  opts: { errorLogger?: ErrorLogger | null; enabled: boolean }
): Hono<CliEnv> {
  const app = new Hono<CliEnv>();

  // Bearer auth, DELIBERATELY replicated from createCliRoutes (cli.ts), as
  // impactArtifact.ts does, so this factory is safe wherever it is mounted and
  // its own tests exercise auth. A JWT, an `hcp_` or an `hhr_` token is not the
  // instance token, so each answers 401 here.
  app.use("*", async (c, next) => {
    const raw = c.req.header("authorization");
    if (!raw) return c.json({ error: "Missing Authorization header" }, 401);
    const parsed = bearerSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid Authorization header" }, 401);
    }
    const token = parsed.data.replace(/^Bearer\s+/i, "");
    const parsedToken = parseAccessToken(token);
    if (
      !parsedToken ||
      !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)
    ) {
      return c.json({ error: "Invalid token" }, 401);
    }
    c.set("namespace", parsedToken.namespace);
    return await next();
  });

  // One bucket for the whole `cli` minter class: the caller picks its own
  // namespace, so a namespace-keyed bucket would not bound it (R4).
  const limiter = createRateLimiter({
    name: "login-link-mint",
    limit: 30,
    windowMs: 60_000,
    keyFn: () => "cli",
  });

  app.post(
    "/auth/login-link",
    cataloged(
      defineCapability({
        id: "accounts.login-link-mint",
        domain: "accounts",
        surface: "rest",
        description:
          "Mint a single-use, short-lived login link (path and expiry) for this instance; the code is redeemable once at /api/auth/link.",
        whenToUse:
          "When an agent presents this instance to the operator or signs a test browser in without showing the long-lived token.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/cli/auth/login-link",
        },
        auth: "cli-token",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    loginLinkGate(opts.enabled),
    limiter,
    async c => {
      const raw: unknown = await c.req.json().catch(() => ({}));
      const parsed = mintBodySchema.safeParse(raw);
      if (!parsed.success) {
        return c.json(
          { error: "Invalid body: ttlSeconds must be a number" },
          400
        );
      }
      const namespace = c.get("namespace");
      const minted = store.mint({
        namespace,
        minter: "cli",
        ttlSeconds: parsed.data.ttlSeconds,
      });
      if (!minted) {
        return c.json({ error: "Too many live login links" }, 429);
      }
      opts.errorLogger?.info("Login link minted", {
        category: "login-link",
        context: { minter: "cli", namespace, ttlSeconds: minted.ttlSeconds },
      });
      c.header("Cache-Control", "no-store");
      return c.json({
        path: "/api/auth/link#code=" + minted.code,
        expiresAt: new Date(minted.expiresAt).toISOString(),
        ttlSeconds: minted.ttlSeconds,
      });
    }
  );

  return app;
}

/**
 * `GET` and `POST /api/auth/link`: the sign-in page and the redeem. Mounted
 * BEFORE the JWT gate (the single-use code is the auth). `isCloudVm` is a test
 * seam in the shape of `apiKeys.ts`'s `isTenantVm`; `buildWebApp` passes the
 * value it read once for the switch, so the switch and the address read one
 * value. It is evaluated once, when the factory is built.
 */
export function createLoginLinkExchangeRoutes(
  store: LoginLinkStore,
  opts: {
    errorLogger?: ErrorLogger | null;
    enabled: boolean;
    isCloudVm?: () => boolean;
  }
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const gate = loginLinkGate(opts.enabled);
  // R19 (D-4491-10 A): the redeem row records the redeemer's address only on a
  // home node, whatever the switch says, and never on a cloud VM.
  const recordAddress = !(opts.isCloudVm ?? (() => loginLinkOnCloudVm()))();
  // R14: per client address, registered after the tag and the gate and before
  // the handler, so a 429 never touches the store.
  const redeemLimiter = createRateLimiter({
    name: "login-link-redeem",
    limit: 30,
    windowMs: 60_000,
    keyFn: clientAddrKey,
  });

  app.get(
    "/auth/link",
    cataloged(
      defineCapability({
        id: "accounts.login-link-page",
        domain: "accounts",
        surface: "rest",
        description:
          "Serve the single-use login-link sign-in page, which reads the code from the URL fragment and posts it back only when the person presses its sign-in button.",
        whenToUse:
          "When a person opens a login link this instance minted, to sign that browser in.",
        invocation: { kind: "rest", method: "GET", path: "/api/auth/link" },
        auth: "none",
        // An auth-flow surface, never safe to auto-invoke (the never-readonly
        // class, like accounts.google-handoff-page).
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "safe",
      })
    ),
    gate,
    c => {
      revokeQueryCodes(store, c.req.queries("code"));
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Frame-Options", "DENY");
      c.header("Content-Security-Policy", "frame-ancestors 'none'");
      return c.html(loginLinkPageHtml());
    }
  );

  app.post(
    "/auth/link",
    cataloged(
      defineCapability({
        id: "accounts.login-link-exchange",
        domain: "accounts",
        surface: "rest",
        description:
          "Spend a single-use login-link code and return this instance's browser credential; an unknown, used, expired or malformed code answers one identical 401.",
        whenToUse:
          "When the login-link sign-in page posts its code after the person presses the sign-in button.",
        invocation: { kind: "rest", method: "POST", path: "/api/auth/link" },
        auth: "none",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    gate,
    redeemLimiter,
    async c => {
      revokeQueryCodes(store, c.req.queries("code"));
      const json: unknown = await c.req.json().catch(() => null);
      const parsed = redeemBodySchema.safeParse(json);
      // Synchronous from here: no `await` between the lookup and the delete.
      const hit = parsed.success ? store.redeem(parsed.data.code) : null;
      c.header("Cache-Control", "no-store");
      if (!hit) {
        opts.errorLogger?.warn("Login link rejected", {
          category: "login-link",
          statusCode: 401,
        });
        return c.json({ error: REJECT_MESSAGE }, 401);
      }
      const context: Record<string, unknown> = {
        minter: hit.minter,
        namespace: hit.namespace,
      };
      if (recordAddress) context.clientAddress = clientAddrKey(c);
      opts.errorLogger?.info("Login link redeemed", {
        category: "login-link-redeem",
        context,
      });
      return c.json({ accessToken: issueBrowserCredential(hit.namespace) });
    }
  );

  return app;
}
