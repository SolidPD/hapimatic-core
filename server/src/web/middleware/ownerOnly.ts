// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from "hono";
import { isOwnerNamespace } from "../routes/guards";
import type { WebAppEnv } from "./auth";

/** The one code of every refusal by {@link ownerOnly}; the pages know it. */
export const OWNER_ONLY_CODE = "owner_only";

/**
 * The way back for an owner who signed in under a name, behind the sentence of
 * every refusal (#7694): the token alone signs in as the owner, in Telegram's case
 * from a browser. That holds for a hub token set without a colon or with one (the
 * hub keeps what stands in front of it). Of a self-made token with two (`a:b:c`)
 * the hub keeps `a:b`: `a:b:c` is the name `c`, `a:b` fails, `a:b:default` opens.
 * A token in the settings file is cut once more at the next start, down to `a`.
 */
export const OWNER_WAY_BACK =
  "If this hub is yours: sign out, then sign in from a browser with the token alone, without a colon and what follows it.";

/**
 * The mark on every gate {@link ownerOnly} makes, so a test reads off the built
 * app which routes ask for the owner. Not the closed-gate mark: a marked route
 * stays in the catalogue.
 */
const OWNER_ONLY_TAG: unique symbol = Symbol("hapi.ownerOnly");

/** Whether `handler` is a gate made by {@link ownerOnly}. */
export function isOwnerOnly(handler: unknown): boolean {
  return typeof handler === "function" && OWNER_ONLY_TAG in handler;
}

/**
 * The hub owner's gate (#7566, first used by #7666): the route answers the
 * namespace the full token signs in with. Anybody else gets a 403 with
 * `sentence` and {@link OWNER_WAY_BACK}, which the page shows as they are, and
 * nothing behind the gate runs.
 *
 * Pass it as a route ARGUMENT, before any rate limiter and the handler, like
 * `operatorOnly`: a path guard would also close the route's reading side, and a
 * refusal behind the limiter would use up calls. It asks who signed in, never
 * the operator binding, so a customer on their own hub keeps every action.
 *
 * An unset namespace passes ({@link isOwnerNamespace}), so the route must be
 * mounted behind the sign-in. `ownerWays.test.ts` lists every use and proves that
 * for each.
 */
export function ownerOnly(sentence: string): MiddlewareHandler<WebAppEnv> {
  const gate: MiddlewareHandler<WebAppEnv> = async (c, next) => {
    if (!isOwnerNamespace(c.get("namespace"))) {
      return c.json(
        { error: `${sentence} ${OWNER_WAY_BACK}`, code: OWNER_ONLY_CODE },
        403
      );
    }
    return next();
  };
  return Object.assign(gate, { [OWNER_ONLY_TAG]: true });
}
