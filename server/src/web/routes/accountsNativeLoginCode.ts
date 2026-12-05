// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from "hono";
import { defineCapability } from "@hapi/protocol";
import { cataloged } from "../../capabilities/cataloged";
import type {
  AccountLoginService,
  InVmLoginCompleteResult,
} from "../../services/accountLoginService";
import type { UsageService } from "../../accounts/usageService";
import type { WebAppEnv } from "../middleware/auth";
import { createRateLimiter } from "../middleware/rateLimit";
import { reSignOffer } from "../../services/nativeSignInState";

/** Longer than a resolved code needs: the service waits up to 20 s per submit. */
const SUBMIT_LIMIT_PER_MINUTE = 20;

const STATUS_BY_CODE = {
  invalid_code: 400,
  expired_state: 400,
  signing_in: 202,
  already_added: 409,
  exchange_failed: 422,
} as const;

type SignedIn = Extract<InVmLoginCompleteResult, { ok: true }>;

/**
 * #5354: a sign-in's success answer, built field by field: the redacted account and, after a
 * re-sign that landed as another identity, what changed (D3). Never a spread of the result.
 */
function signedInAnswer(result: SignedIn) {
  const changed = result.identityChanged;
  return {
    ok: true as const,
    account: result.account,
    ...(changed
      ? {
          identityChanged: {
            from: changed.from,
            to: changed.to,
            listedTwice: changed.listedTwice,
          },
        }
      : {}),
  };
}

/**
 * The tenant-VM in-VM sign-in routes that finish a sign-in (`start` lives in `routes/accounts.ts`,
 * which sits near its `max-lines` ceiling):
 *
 * - `POST /accounts/native-login/code` (#6211): the body's code goes to the stdin of the
 *   unmodified `claude auth login` running for this sign-in, and nowhere else: never to a log, the
 *   error table or a response. It travels only in the POST body because the request logger prints
 *   URLs. Answers 200 `{ok, account}`; 202 `signing_in` (the client keeps polling
 *   `native-login/complete`); 400 `invalid_code` (the flow is still alive) or `expired_state`; 409
 *   `already_added`; 422 `exchange_failed` (the flow is spent, so the client offers a new link).
 * - `POST /accounts/native-login/complete` (#4349): registers the account once the binary has
 *   written its identity, or (#5354) finishes a re-sign once its folder landed. 202 `not_signed_in`
 *   is the normal "keep waiting" answer.
 * - `POST /accounts/native-login/cancel` (#4349): abandons a started sign-in, or answers with the
 *   account when it had already finished.
 *
 * No token reaches these routes or their answers. Mounted after the global JWT gate in
 * `buildWebApp.ts`.
 */
export function createAccountsNativeLoginCodeRoutes(opts: {
  getLoginService: () => AccountLoginService | undefined;
  getUsageService?: () => UsageService | undefined;
}): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const limiter = createRateLimiter({
    name: "accounts-native-login-code",
    limit: SUBMIT_LIMIT_PER_MINUTE,
  });
  // #4349: the in-VM sign-in dialog polls native-login/complete every 4 s while the user
  // runs /login, so it needs its own bucket; 60/min still bounds a misbehaving client.
  const pollLimiter = createRateLimiter({
    name: "accounts-native-login-poll",
    limit: 60,
  });

  const refreshUsage = (): void => {
    void opts
      .getUsageService?.()
      ?.refresh()
      .catch(() => undefined);
  };
  const unavailable = (c: Context<WebAppEnv>) =>
    c.json({ error: "Account login service unavailable" }, 503);

  app.post(
    "/accounts/native-login/code",
    cataloged(
      defineCapability({
        id: "accounts.native-login-code",
        domain: "accounts",
        surface: "rest",
        description:
          "On a tenant VM, pass a pasted authorization code to the unmodified claude binary signing in here, and register the account if it finished. The code is not stored or logged.",
        whenToUse:
          "When a user adding a Claude account on a tenant VM has opened the sign-in page from native-login/start and pasted the code it showed.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/accounts/native-login/code",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    limiter,
    async c => {
      const login = opts.getLoginService();
      if (!login) return unavailable(c);
      const body = (await c.req.json().catch(() => null)) as {
        loginToken?: unknown;
        code?: unknown;
      } | null;
      if (
        typeof body?.loginToken !== "string" ||
        !body.loginToken ||
        typeof body.code !== "string" ||
        !body.code
      ) {
        return c.json(
          {
            ok: false,
            error: "loginToken and code are required",
            code: "invalid_request",
          },
          400
        );
      }
      const result = await login.submitInVmCode(
        body.loginToken,
        body.code,
        c.get("namespace") ?? ""
      );
      if (result.ok) {
        refreshUsage();
        return c.json(signedInAnswer(result));
      }
      return c.json(
        {
          ok: false,
          error: result.error,
          code: result.code,
          ...reSignOffer(result.reSignAccountUuid),
        },
        STATUS_BY_CODE[result.code]
      );
    }
  );

  app.post(
    "/accounts/native-login/complete",
    cataloged(
      defineCapability({
        id: "accounts.native-login-complete",
        domain: "accounts",
        surface: "rest",
        description:
          "Register an in-VM sign-in once the claude binary has written the account identity into its config dir; returns only the redacted account, or not_signed_in while the identity is absent.",
        whenToUse:
          "After the user runs the in-VM sign-in command and finishes /login on a tenant VM.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/accounts/native-login/complete",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    pollLimiter,
    async c => {
      const login = opts.getLoginService();
      if (!login) return unavailable(c);
      let body: { loginToken?: string };
      try {
        body = await c.req.json();
      } catch {
        return c.json(
          { ok: false, error: "Invalid JSON body", code: "invalid_request" },
          400
        );
      }
      const result = login.completeInVm(
        body?.loginToken ?? "",
        c.get("namespace") ?? ""
      );
      if (result.ok) {
        refreshUsage();
        return c.json(signedInAnswer(result));
      }
      // not_signed_in is the normal "keep waiting" answer, not a failure.
      const status =
        result.code === "not_signed_in"
          ? 202
          : result.code === "already_added"
            ? 409
            : result.code === "exchange_failed"
              ? 422
              : 400;
      return c.json(
        {
          ok: false,
          error: result.error,
          code: result.code,
          ...reSignOffer(result.reSignAccountUuid),
          // PR A close, SF1: a landed re-sign this VM cannot finish yet says why.
          ...(result.stuck ? { stuck: result.stuck } : {}),
        },
        status
      );
    }
  );

  app.post(
    "/accounts/native-login/cancel",
    cataloged(
      defineCapability({
        id: "accounts.native-login-cancel",
        domain: "accounts",
        surface: "rest",
        description:
          "Abandon a started in-VM sign-in; ends its claude child and removes its config dir, or registers the account when the sign-in had already finished and answers with it.",
        whenToUse:
          "When the user starts the in-VM sign-in over; closing the dialog keeps the sign-in so a reopened dialog resumes it.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/accounts/native-login/cancel",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "user" },
        probe: "skip",
      })
    ),
    async c => {
      const login = opts.getLoginService();
      if (!login) return unavailable(c);
      const body = (await c.req.json().catch(() => null)) as {
        loginToken?: unknown;
      } | null;
      const finished =
        typeof body?.loginToken === "string"
          ? await login.cancelInVm(body.loginToken, c.get("namespace") ?? "")
          : null;
      if (finished?.ok) {
        refreshUsage();
        return c.json(signedInAnswer(finished));
      }
      if (finished?.code === "already_added") {
        return c.json({
          ok: true,
          alreadyConnected: finished.error,
          ...reSignOffer(finished.reSignAccountUuid),
        });
      }
      return c.json({ ok: true });
    }
  );

  return app;
}
