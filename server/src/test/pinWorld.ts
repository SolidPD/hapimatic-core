// SPDX-License-Identifier: AGPL-3.0-only
import {
  parsePinUpsert,
  type PinContent,
  type SyncEvent,
} from "@hapi/protocol";

import { Store } from "../store";
import { MessageService, type SendMessageResult } from "../sync/messageService";
import { PinFollow } from "../sync/pinFollow";
import { PinService } from "../sync/pinService";
import {
  managedPeerCheck,
  openPinInNamespace,
  PinTurnCheck,
} from "../sync/pinTurnCheck";
import type { MessageOrigin } from "../sync/sentFrom";
import type { Session, SyncEngine } from "../sync/syncEngine";

/** A pin as a session posts it: the request body, with the key in the URL. */
export function pinBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    kind: "decision",
    title: "Go?",
    plainText: "Go? A yes, B no.",
    stakes: "reversible",
    risk: "low",
    blocking: false,
    options: [{ id: "A", label: "Yes" }],
    ...overrides,
  };
}

export function pinContent(
  key: string,
  overrides: Record<string, unknown> = {}
): PinContent {
  const parsed = parsePinUpsert(key, pinBody(overrides));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.content;
}

/**
 * The pin routes' view of a node: a real `Store` and `PinService` behind only the
 * engine lookups the routes make, so each route test exercises real SQL and the
 * real events. Sessions are added by namespace, because the cross-namespace rules
 * are what these tests prove.
 */
export function makePinWorld(dbPath = ":memory:") {
  const store = new Store(dbPath);
  const events: SyncEvent[] = [];
  let following = false;
  const pins = new PinService(
    store.pins,
    {
      emit: event => {
        events.push(event);
        if (following) pinFollow.onEvent(event);
      },
    },
    id => store.messages.getMaxSeq(id),
    store.pinUnsentMarks
  );
  const sessions: Session[] = [];
  // #7198: the real follow service over this world's store, because the withdraw
  // route reads it. It hears no event until `followPins()`: a dozen test files and
  // the pin-order search share this world, and it would close pins under them.
  const pinFollow: PinFollow = new PinFollow({
    pins,
    getSessionNamespace: id =>
      sessions.find(s => s.id === id)?.namespace ?? null,
    isFolderMissing: id =>
      sessions.find(s => s.id === id)?.workingFolderMissing != null,
    pinsEnabled: true,
  });
  const addSession = (tag: string, namespace: string): Session => {
    const row = store.sessions.getOrCreateSession(
      tag,
      { path: "/tmp" },
      null,
      namespace
    );
    const session = {
      id: row.id,
      tag,
      namespace,
      metadata: null,
    } as unknown as Session;
    sessions.push(session);
    return session;
  };
  const engine = {
    pins,
    pinFollow,
    // #6455: the real turn check over this world's store.
    pinTurns: new PinTurnCheck({
      pins,
      getRecentMessages: (sid, options) =>
        store.messages.getRecentMessagesBounded(sid, options),
      resolveOpenPinNamespace: openPinInNamespace({
        getByPinId: pinId => pins.getByPinId(pinId),
        getSessionByNamespace: (id, namespace) =>
          sessions.find(s => s.id === id && s.namespace === namespace),
      }),
      // #6738 (R12): the same rule as the engine's, over this world's sessions.
      isManagedPeer: managedPeerCheck({
        getSession: id => sessions.find(s => s.id === id),
        getParent: id => {
          const parent = sessions.find(s => s.id === id);
          return parent
            ? {
                active: parent.active,
                lifecycleState: parent.metadata?.lifecycleState ?? null,
              }
            : null;
        },
        // #7225 (R3): the engine's bounded opener walk over this world's store.
        getTurnOpener: (sid, options) =>
          store.messages.getTurnOpener(sid, options),
      }),
    }),
    getSession: (id: string) => sessions.find(s => s.id === id),
    getSessionByNamespace: (id: string, namespace: string) =>
      sessions.find(s => s.id === id && s.namespace === namespace),
    getSessionByTagAndNamespace: (tag: string, namespace: string) =>
      sessions.find(s => s.tag === tag && s.namespace === namespace),
    getSessionsByNamespace: (namespace: string) =>
      sessions.filter(s => s.namespace === namespace),
    // #6454: the engine's two turn-store readers, over this world's store.
    getSessionWorkflowBadge: (id: string) => {
      const issue = sessions.find(s => s.id === id)?.linkedIssue;
      return issue ? store.turns.getWorkflowBadge(id, issue.number) : null;
    },
    getSessionTotals: (id: string) => store.turns.getSessionTotals(id),
    hasMessageLocalId: (id: string, localId: string) =>
      store.messages.hasLocalId(id, localId),
    // #7440: the text an earlier attempt of a Submit stored.
    messageTextByLocalId: (id: string, localId: string) =>
      store.messages.textByLocalId(id, localId),
    // #7754: this world's sessions run a program that keeps a message that
    // waits. A test of the other programs sets it to false.
    keepsWaitingMessages: () => true,
  } as unknown as SyncEngine;
  /** #7198: from now on a pin's close reaches the copies of it, as on a node. */
  const followPins = (): void => {
    following = true;
  };
  return { store, events, pins, engine, addSession, followPins };
}

export type PinWorld = ReturnType<typeof makePinWorld>;

/** A Project Manager dashboard pin with these lanes (#6454). */
export function dashboardContent(
  key: string,
  lanes: unknown[],
  overrides: Record<string, unknown> = {}
): PinContent {
  return pinContent(key, {
    kind: "dashboard",
    options: undefined,
    lanes,
    ...overrides,
  });
}

/** Make `engine.pins` throw on `method`, for the error-mapping tests. */
export function breakPins(world: PinWorld, method: string, error: Error): void {
  (world.pins as unknown as Record<string, unknown>)[method] = () => {
    throw error;
  };
}

/** An error shaped like a lost SQLite write lock. */
export function sqliteBusy(): Error {
  return Object.assign(new Error("database is locked"), {
    code: "SQLITE_BUSY",
  });
}

export type SentMessage = {
  sessionId: string;
  text: string;
  localId?: string | null;
  origin?: MessageOrigin;
  /** #6452: `pin-deadline` for an automatic pick, else the operator's `webapp`. */
  sentFrom?: string;
  /** #6715 (R7): the server-only mark on a Pins answers message. */
  kind?: "pin-answers";
};

type SendPayload = Parameters<MessageService["sendMessage"]>[1];

/** The real message service over a world's store, telling nobody. */
function quietMessageService(world: PinWorld): MessageService {
  return new MessageService(
    world.store,
    {
      of: () => ({ to: () => ({ emit: () => {} }) }),
    } as unknown as ConstructorParameters<typeof MessageService>[1],
    { emit: () => {} } as unknown as ConstructorParameters<
      typeof MessageService
    >[2]
  );
}

/**
 * Give the world's engine a `sendMessage` that is the real message service's,
 * so the transaction, the record step and `localId` de-duplication are the
 * hub's own (#6450, #6452, #7440). `sent` holds what was asked for, and the
 * message that follows it once both are stored. `deny` makes the next sends
 * answer as a gate-class message hook would.
 */
export function attachSendMessage(
  world: PinWorld,
  service = quietMessageService(world)
): {
  sent: SentMessage[];
  deny: (result: SendMessageResult | null) => void;
} {
  const sent: SentMessage[] = [];
  let denial: SendMessageResult | null = null;
  const sendMessage = async (
    sessionId: string,
    payload: SendPayload
  ): Promise<SendMessageResult> => {
    const { record: _record, followedBy, ...shown } = payload;
    sent.push({ sessionId, ...shown });
    if (denial) return denial;
    const result = await service.sendMessage(sessionId, payload);
    if (followedBy && result.delivered && !result.replayed) {
      const { lastLook: _look, ...next } = followedBy;
      sent.push({ sessionId, sentFrom: "webapp", ...next });
    }
    return result;
  };
  (world.engine as unknown as { sendMessage: typeof sendMessage }).sendMessage =
    sendMessage;
  return { sent, deny: result => (denial = result) };
}

/** Mark a world's session live, as a Submit requires. */
export function activate(session: Session): Session {
  (session as { active: boolean }).active = true;
  return session;
}
