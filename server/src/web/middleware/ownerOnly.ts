// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from "hono";
import { isOwnerNamespace } from "../routes/guards";
import type { WebAppEnv } from "./auth";

/** The one code of every refusal by {@link ownerOnly}; the pages know it. */
export const OWNER_ONLY_CODE = "owner_only";

/**
 * The hub owner's gate (#7566, first used by #7666): the route answers the
 * namespace the full token signs in with. Anybody else gets a 403 with
 * `sentence`, which the page shows as it is, and nothing behind the gate runs.
 *
 * Pass it as a route ARGUMENT, before any rate limiter and the handler, like
 * `operatorOnly`: a path guard would also close the route's reading side, and a
 * refusal behind the limiter would use up calls. It asks who signed in, never
 * the operator binding, so a customer on their own hub keeps every action.
 *
 * An unset namespace passes ({@link isOwnerNamespace}), so the route must be
 * mounted behind the sign-in. Each use has a 401 row, as in `ownerPages.test.ts`.
 */
export function ownerOnly(sentence: string): MiddlewareHandler<WebAppEnv> {
  return async (c, next) => {
    if (!isOwnerNamespace(c.get("namespace"))) {
      return c.json({ error: sentence, code: OWNER_ONLY_CODE }, 403);
    }
    return next();
  };
}
