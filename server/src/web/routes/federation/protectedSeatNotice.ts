// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import {
  defineCapability,
  PROTECTED_SEAT_NOTICE_KINDS,
  ProtectedSeatNoticeBodySchema,
} from "@hapi/protocol";

import type { WebAppEnv } from "../../middleware/auth";
import { cataloged } from "../../../capabilities/cataloged";
import type { ErrorLogger } from "../../../logging/errorLogger";
import {
  protectedSeatNoticePayload,
  protectedSeatNoticePush,
  type NoticePush,
} from "../../../push/protectedSeatNotice";
import { checkFederationToken, type FederationDeps } from "./shared";

/**
 * The peer-incoming receiver of a protected-seat notice (#7405 Task 17, N8).
 *
 * The seat's owner posts each notice to every online peer that advertises the
 * notice tag, because only the node that holds a push subscription can push to
 * it. This receiver pushes the notice to its OWN subscribers in the caller's
 * namespace and answers the counts. It changes no session and reads no token,
 * and it never forwards (server/CLAUDE.md, "SessionService Audience Boundary").
 *
 * Two auth layers (#1097): the federation token authenticates the peer, and
 * `X-Hapi-Caller-Namespace` (strict: a receiver added after #6224) names the
 * end user. A repeated `noticeId` within {@link SEEN_MS} pushes nothing, and a
 * session gets at most one push of each notice kind here per
 * {@link SESSION_GAP_MS} (named limit L9: a holder of the federation token can
 * make a node push a made-up notice). Fix round 2 (A-2): the limit counts per
 * session AND kind, so it never drops a notice of another kind, and every
 * answer that pushed nothing says why (`repeated`, `limited`, `noPush`); the
 * owner's one line names the node and the reason.
 */

const SEEN_MS = 10 * 60_000;
const SEEN_MAX = 1_000;
const SESSION_GAP_MS = 60_000;

export type ProtectedSeatNoticeReceiverDeps = {
  apiToken: string | null;
  errorLogger?: ErrorLogger | null;
  /** Default: the push service `index.ts` wired. */
  getPush?: () => NoticePush | null;
  now?: () => number;
};

// Capability entries are inline literals: `bun run gen:capabilities` reads them
// syntactically and rejects any computed value.
export function createFederationProtectedSeatNoticeRoutes(
  deps: ProtectedSeatNoticeReceiverDeps
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();
  const now = deps.now ?? (() => Date.now());
  const seen = new Map<string, number>();
  const lastPush = new Map<string, number>();

  function forget(at: number): void {
    for (const [id, when] of seen) {
      if (at - when >= SEEN_MS) seen.delete(id);
    }
    while (seen.size >= SEEN_MAX) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
    for (const [key, when] of lastPush) {
      if (at - when >= SESSION_GAP_MS) lastPush.delete(key);
    }
  }

  app.post(
    "/federation/protected-seat/notices",
    cataloged(
      defineCapability({
        id: "notifications.federation-protected-seat-notice",
        domain: "notifications",
        surface: "rest",
        description:
          "Push a protected session's notice from its owning node to this node's own subscribers in the caller namespace, answering the counts.",
        whenToUse:
          "When the node that owns a protected session sends a notice about it to every node the operator subscribed at.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/protected-seat/notices",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    async c => {
      if (
        !checkFederationToken(
          { apiToken: deps.apiToken } as FederationDeps,
          c.req.header("authorization")
        )
      ) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      const namespace = c.req.header("x-hapi-caller-namespace");
      if (!namespace) return c.json({ error: "Not found" }, 404);
      const parsed = ProtectedSeatNoticeBodySchema.safeParse(
        await c.req.json().catch(() => null)
      );
      if (!parsed.success) return c.json({ error: "Invalid request" }, 400);
      const notice = parsed.data;
      const at = now();
      forget(at);
      const none = { subscriptions: 0, sent: 0, failed: 0 };
      if (seen.has(notice.noticeId)) {
        return c.json({ ...none, repeated: true });
      }
      seen.set(notice.noticeId, at);
      // Round 3 (the second tester's R-1): every kind this node does not
      // know shares ONE limit and is pushed as the generic line.
      const kind = (PROTECTED_SEAT_NOTICE_KINDS as readonly string[]).includes(
        notice.kind
      )
        ? notice.kind
        : "\u0000unknown";
      const key = `${namespace}\u0000${notice.sessionId}\u0000${kind}`;
      if (lastPush.has(key)) return c.json({ ...none, limited: true });
      lastPush.set(key, at);
      const push = (deps.getPush ?? protectedSeatNoticePush)();
      if (!push) return c.json({ ...none, noPush: true });
      try {
        return c.json(
          await push.sendToNamespaceCounted(
            namespace,
            protectedSeatNoticePayload(notice)
          )
        );
      } catch (err) {
        deps.errorLogger?.warn(
          `protected-seat notice from ${notice.ownerNodeId} could not be pushed here: ${err instanceof Error ? err.message : String(err)}`,
          {
            category: "protected-seat",
            sessionId: notice.sessionId,
            context: { noticeId: notice.noticeId },
          }
        );
        return c.json({ error: "Push failed" }, 500);
      }
    }
  );

  return app;
}
