// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one sender of every notice about a protected seat (#7405 R14, Task 17).
 *
 * Push subscriptions are rows in each node's own store, and each node pushes
 * with its own keys, so only the node that holds a subscription can push to
 * it. The owner of the seat therefore pushes to its own subscribers and posts
 * the notice to every online peer that advertises
 * {@link PROTECTED_SEAT_NOTICE_CAPABILITY}; each peer pushes to its own
 * (`web/routes/federation/protectedSeatNotice.ts`). One `protected-seat` line
 * names the counts per node (with the pushes that did not go out) and every
 * node skipped, a peer that dropped the notice by its own answer included,
 * with why (fix round 2, A-2); it is a warn when no push service took the
 * notice. A notice is a kind from the closed list in shared,
 * and every node writes its sentence itself (`protectedSeatNoticeText`); the
 * session's name is the only text that crosses, cut to
 * {@link PROTECTED_SEAT_NOTICE_NAME_MAX}.
 *
 * Lives outside `web/` because the sync side sends notices too, and `sync/`
 * does not import `web/`.
 */
import { randomUUID } from "node:crypto";
import {
  PROTECTED_SEAT_NOTICE_CAPABILITY,
  PROTECTED_SEAT_NOTICE_NAME_MAX,
  protectedSeatNoticeText,
  type FederationNodeState,
  type ProtectedSeatNotice,
  type ProtectedSeatNoticeBody,
} from "@hapi/protocol";
import type { Session } from "@hapi/protocol/types";
import type { ErrorLogger } from "../logging/errorLogger";
import { getSessionName } from "../notifications/sessionInfo";
import { logProtectedSeat } from "../sync/protectedSeat";
import type { PushPayload, PushService } from "./pushService";
import { buildSessionPushPayload } from "./sessionPushPayload";

/** The receiver every peer serves. */
export const PROTECTED_SEAT_NOTICE_PATH =
  "/api/federation/protected-seat/notices";

/** Per peer, as the notification fan-out's proxies (`nodeRegistry.ts`). */
const PEER_TIMEOUT_MS = 3_000;

/** What one node's push service did with a notice. */
export type PushCounts = {
  subscriptions: number;
  sent: number;
  failed: number;
};

export type NoticePush = Pick<PushService, "sendToNamespaceCounted">;

let noticePush: NoticePush | null = null;

/** This node's push service, wired once at server start (`index.ts`). */
export function setProtectedSeatNoticePush(push: NoticePush | null): void {
  noticePush = push;
}

/** The push service the sender and this node's receiver use; `null` before start. */
export function protectedSeatNoticePush(): NoticePush | null {
  return noticePush;
}

/**
 * Fix round 2 (A-3): the session's name cut to
 * {@link PROTECTED_SEAT_NOTICE_NAME_MAX} whole characters (code points), so no
 * half of a character (a lone surrogate) ends the banner. The owner's cut and
 * each receiver's cut are this one.
 */
export function cutNoticeName(name: string): string {
  return Array.from(name).slice(0, PROTECTED_SEAT_NOTICE_NAME_MAX).join("");
}

/** The push of one protected-seat notice, written here from its kind, the same on the owner and on each peer. */
export function protectedSeatNoticePayload(notice: {
  sessionId: string;
  sessionName: string;
  kind: string;
  action: string;
  minutes?: number;
}): PushPayload {
  return buildSessionPushPayload({
    kind: "protected-seat",
    type: "protected-seat",
    sessionId: notice.sessionId,
    sessionTitle: cutNoticeName(notice.sessionName),
    body: protectedSeatNoticeText(notice),
  });
}

export type ProtectedSeatNoticeDeps = {
  /** This node's federation id (`"standalone"` without federation). */
  ownerNodeId: () => string;
  /** The federation peers (the NodeRegistry's states); empty without one. */
  getPeers: () => FederationNodeState[];
  /**
   * The federation token the NodeRegistry posts with (`index.ts` passes the
   * same `federationApiToken`, read once by `getFederationApiToken`). It never
   * enters a line or an error text.
   */
  federationToken: string | null;
  errorLogger?: ErrorLogger | null;
  fetchImpl?: typeof fetch;
  newNoticeId?: () => string;
};

/** One node's part of a notice: its counts, or why it was skipped. */
export type NoticeNodeOutcome =
  | { node: string; counts: PushCounts }
  | { node: string; skipped: string; dropped?: true };

function isCounts(value: unknown): value is PushCounts {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return ["subscriptions", "sent", "failed"].every(
    k => typeof v[k] === "number" && Number.isInteger(v[k]) && Number(v[k]) >= 0
  );
}

/**
 * Fix round 2 (A-2): why a peer's answer says it dropped the notice, in this
 * node's own words (no text of the peer's crosses into the line).
 */
function peerDropReason(answer: object, kind: string): string | null {
  const flags = answer as Record<string, unknown>;
  if (flags.limited === true) {
    return `its limit: one ${kind} notice per session a minute`;
  }
  if (flags.repeated === true) return "a repeated notice";
  if (flags.noPush === true) return "no push service";
  return null;
}

function describe(outcome: NoticeNodeOutcome): string {
  if (!("counts" in outcome))
    return `${outcome.node} skipped (${outcome.skipped})`;
  const { node, counts } = outcome;
  const failed = counts.failed > 0 ? ` (${counts.failed} failed)` : "";
  return `${node} ${counts.sent}/${counts.subscriptions}${failed}`;
}

/**
 * The sender `index.ts` sets with `setProtectedSeatNoticeSender`. It never
 * throws: every failure is a skipped node in its one line.
 */
export function createProtectedSeatNoticeSender(
  deps: ProtectedSeatNoticeDeps
): (
  session: Session,
  notice: ProtectedSeatNotice,
  route: string,
  evidence?: string
) => Promise<NoticeNodeOutcome[]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  /** An error's text with the federation token taken out. */
  const errorText = (err: unknown): string => {
    const text = err instanceof Error ? err.message : String(err);
    const token = deps.federationToken;
    return `error: ${token ? text.split(token).join("[redacted]") : text}`;
  };

  async function pushHere(
    node: string,
    namespace: string,
    payload: PushPayload
  ): Promise<NoticeNodeOutcome> {
    const push = noticePush;
    if (!push) return { node, skipped: "no push service" };
    try {
      return {
        node,
        counts: await push.sendToNamespaceCounted(namespace, payload),
      };
    } catch (err) {
      return { node, skipped: errorText(err) };
    }
  }

  async function postToPeer(
    peer: FederationNodeState,
    notice: ProtectedSeatNoticeBody,
    namespace: string
  ): Promise<NoticeNodeOutcome> {
    const node = peer.config.id;
    if (peer.status === "offline") return { node, skipped: "offline" };
    if (!peer.info?.capabilities?.includes(PROTECTED_SEAT_NOTICE_CAPABILITY)) {
      return { node, skipped: "no notice tag" };
    }
    try {
      const res = await fetchImpl(
        `${peer.config.url}${PROTECTED_SEAT_NOTICE_PATH}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Hapi-Caller-Namespace": namespace,
            ...(deps.federationToken
              ? { Authorization: `Bearer ${deps.federationToken}` }
              : {}),
          },
          body: JSON.stringify(notice),
          signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
        }
      );
      if (!res.ok) return { node, skipped: `error: HTTP ${res.status}` };
      const answer: unknown = await res.json();
      if (!isCounts(answer))
        return { node, skipped: "error: unreadable answer" };
      const dropped = peerDropReason(answer, notice.kind);
      if (dropped) return { node, skipped: dropped, dropped: true };
      return {
        node,
        counts: {
          subscriptions: answer.subscriptions,
          sent: answer.sent,
          failed: answer.failed,
        },
      };
    } catch (err) {
      return { node, skipped: errorText(err) };
    }
  }

  return async (session, said, route, evidence) => {
    const owner = deps.ownerNodeId();
    const notice: ProtectedSeatNoticeBody = {
      noticeId: (deps.newNoticeId ?? randomUUID)(),
      sessionId: session.id,
      sessionName: cutNoticeName(getSessionName(session)),
      kind: said.kind,
      action: said.action,
      ...(said.minutes === undefined ? {} : { minutes: said.minutes }),
      ownerNodeId: owner,
    };
    let peers: FederationNodeState[] = [];
    try {
      peers = deps.getPeers().filter(p => p.config.id !== owner);
    } catch {
      peers = [];
    }
    const outcomes = await Promise.all([
      pushHere(owner, session.namespace, protectedSeatNoticePayload(notice)),
      ...peers.map(peer => postToPeer(peer, notice, session.namespace)),
    ]);
    const sent = outcomes.reduce(
      (total, o) => total + ("counts" in o ? o.counts.sent : 0),
      0
    );
    // Round 3 (the worker's D4): when a peer dropped it by its own answer, no
    // push service was asked there, so the line says only that nothing went.
    const ending =
      sent > 0
        ? ""
        : outcomes.some(o => "dropped" in o)
          ? "; nothing was pushed"
          : "; no push service took it";
    logProtectedSeat(
      deps.errorLogger,
      session,
      `notice:${said.action}`,
      sent > 0 ? "info" : "warn",
      `${protectedSeatNoticeText(said)} (${route}; notice ${notice.noticeId}; evidence ${evidence ?? "none"}; sent ${sent}: ${outcomes
        .map(describe)
        .join(", ")}${ending})`
    );
    return outcomes;
  };
}
