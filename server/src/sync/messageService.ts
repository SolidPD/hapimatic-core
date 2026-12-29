// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto";
import { CONTEXT_RESET_META_KEY, PASTE_NOTE_META_KEY } from "@hapi/protocol";
import type { DecryptedMessage } from "@hapi/protocol/types";
import type { SpendLimitVariant } from "@hapi/protocol/apiErrorClasses";
import type {
  GateDenialOutcome,
  HookCoverageRecord,
  Metadata,
  PasteNote,
  PasteNoteClaim,
} from "@hapi/protocol";
import {
  parsePasteNoteClaim,
  resolveDenialOutcome,
  scrubSecretTokens,
  storedPasteNote,
  tryResolveHarnessManifest,
} from "@hapi/protocol";
import type { Server } from "socket.io";
import type { Store, StoredMessage } from "../store";
import { EventPublisher } from "./eventPublisher";
import type { MessageOrigin, SentFrom } from "./sentFrom";
import {
  getRegisteredMessageHooks,
  messageHooksEnabled,
  runMessageHooks,
} from "./messageHooks";
import {
  promptBlockedNotification,
  type ProducerNotification,
} from "../notifications/producerNotifications";

/** #7749: a notice beside a delivered message: its code and the stored words. */
export interface SendNotice {
  code: string;
  outcome: GateDenialOutcome;
}

/**
 * Result of {@link MessageService.sendMessage} (#3124). A gate-class message hook
 * can DENY delivery — surfaced as a TYPED result, NEVER a thrown error (a throw
 * is caught by the #1362 queue-drain send-failure paths and re-enqueued forever)
 * and NEVER a silent drop. With the hook stage OFF, delivery always returns
 * `{delivered: true}` and behavior is byte-identical to pre-#3124 (R6).
 */
export type SendMessageResult =
  | {
      delivered: true;
      // #2357: persisted-message metadata surfaced on the accepted arm so the
      // POST /sessions/:id/messages route can return {id,seq} to the caller.
      // Purely additive — the {delivered:false} arm and all four
      // `.delivered === false` narrowings (routes/messages.ts,
      // routes/federation/sessionData.ts, sync/queueDrainObserver.ts,
      // syncEngine.ts#drainQueueHead) are untouched.
      message: {
        id: string;
        seq: number;
        createdAt: number;
        localId: string | null;
      };
      /**
       * #6453: a `record` send whose `localId` was already stored: the old row
       * came back and the record step did not run (see `persistWithRecord`).
       */
      replayed?: true;
      /** #7749: what the hook stage has to tell the sender beside the delivery. */
      notice?: SendNotice;
    }
  | {
      delivered: false;
      reason: string;
      hookId: string;
      // #3579: the server-resolved, ready-to-render outcome (Key Decision:
      // resolve server-side; the web stays thin, ISO→locale is the only
      // client-side formatting). Rides the {ok:false, denied} response body.
      outcome: GateDenialOutcome;
      // #3579: the copy-template params the hook attached (forwarded so a client
      // could re-render, though it consumes the pre-resolved `outcome`).
      params?: Record<string, string | number>;
    };

/**
 * Thrown by {@link MessageService.sendMessage} when the caller's `record` step
 * declines (#6452): nothing was persisted or delivered. Only a caller that passes
 * `record` can see it, so the `delivered === false` narrowings above never do.
 */
export class RecordVetoError extends Error {
  constructor(message = "The record step declined; nothing was sent") {
    super(message);
    this.name = "RecordVetoError";
  }
}

/** The `sendMessage` payload's optional in-transaction record step (#6452). */
export type MessageRecordStep = () => boolean;

/** #7440: a message stored right after the one being sent, in its transaction. */
export type FollowingMessage = {
  text: string;
  localId: string;
  origin?: MessageOrigin;
  /** The caller's last look, after the hooks: `record` then acts on it. */
  lastLook: () => Promise<void>;
};

/**
 * #7908: what a sender says about the pasted parts of `text`, or undefined ("not
 * known") when it does not fit the text, or when the sender shows no browser:
 * only the page's own message box can know. For a send from another node that is
 * the first hub's verdict, in `via`. The evidence is a hint and no proof
 * (`callerOrigin.ts`). Both send routes ask here, and {@link MessageService} looks
 * at both conditions again when it stores. A note that is not taken never costs the
 * message.
 */
export function takePasteNoteClaim(
  value: unknown,
  text: string,
  origin: MessageOrigin | undefined
): PasteNoteClaim | undefined {
  if (!sentByBrowser(origin)) return undefined;
  return parsePasteNoteClaim(value, text) ?? undefined;
}

function sentByBrowser(origin: MessageOrigin | undefined): boolean {
  const sender = origin?.class === "federation" ? origin.via : origin;
  return sender?.class === "web-user" && sender.evidence === "browser";
}

const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Dependencies the #3124 message-hook stage needs from the engine. Injected
 * optionally so tests (and any construction that predates the stage) work
 * without it; when absent, the stage is skipped and delivery is unchanged.
 */
export interface MessageHookDeps {
  /** Resolve a session's metadata (for `flavor` → manifest + `hookCoverage`). */
  getSessionMetadata: (sessionId: string) => Metadata | undefined;
  /** Optional breadcrumb logger for the manifest-fallback path (KD4). */
  log?: (message: string, context?: Record<string, unknown>) => void;
  /**
   * Issue #4914: raise a user notification for a gate denial
   * (`SyncEngine.notifyUser`, which resolves the namespace from the session).
   */
  notifyUser?: (input: ProducerNotification) => void;
}

type SendPayload = Parameters<MessageService["sendMessage"]>[1];

export class MessageService {
  constructor(
    private readonly store: Store,
    private readonly io: Server,
    private readonly publisher: EventPublisher,
    private readonly hookDeps?: MessageHookDeps
  ) {}

  getMessagesPage(
    sessionId: string,
    options: { limit: number; beforeSeq: number | null }
  ): {
    messages: DecryptedMessage[];
    page: {
      limit: number;
      beforeSeq: number | null;
      nextBeforeSeq: number | null;
      hasMore: boolean;
    };
  } {
    const stored = this.store.messages.getMessages(
      sessionId,
      options.limit,
      options.beforeSeq ?? undefined
    );
    const messages: DecryptedMessage[] = stored.map(message => ({
      id: message.id,
      seq: message.seq,
      localId: message.localId,
      content: message.content,
      createdAt: message.createdAt,
    }));

    let oldestSeq: number | null = null;
    for (const message of messages) {
      if (typeof message.seq !== "number") continue;
      if (oldestSeq === null || message.seq < oldestSeq) {
        oldestSeq = message.seq;
      }
    }

    const nextBeforeSeq = oldestSeq;
    const hasMore =
      nextBeforeSeq !== null &&
      this.store.messages.getMessages(sessionId, 1, nextBeforeSeq).length > 0;

    return {
      messages,
      page: {
        limit: options.limit,
        beforeSeq: options.beforeSeq,
        nextBeforeSeq,
        hasMore,
      },
    };
  }

  getMessagesAfter(
    sessionId: string,
    options: { afterSeq: number; limit: number }
  ): DecryptedMessage[] {
    const stored = this.store.messages.getMessagesAfter(
      sessionId,
      options.afterSeq,
      options.limit
    );
    return stored.map(message => ({
      id: message.id,
      seq: message.seq,
      localId: message.localId,
      content: message.content,
      createdAt: message.createdAt,
    }));
  }

  async sendMessage(
    sessionId: string,
    payload: {
      text: string;
      localId?: string | null;
      // Programmatic-sender signal (#1234) using the canonical sentFrom
      // taxonomy (#2205, `./sentFrom`). Stamped into content.meta.sentFrom so
      // the AutoRecoveryService R3 predicate can exclude ALL programmatic
      // senders (auto-recovery / watchdog / heartbeat), not just its own prompt.
      sentFrom?: SentFrom;
      // #3331: origin-class provenance (R2, ruling D6(a)) — a companion to
      // sentFrom carrying the channel class + uid/sessionId. Stamped into
      // content.meta.origin and forwarded to the message-hook stage so the
      // token gate can verify provenance + self-send.
      origin?: MessageOrigin;
      // #6715 (R7): a server-only mark for a message the server composed (the
      // Pins answers message), forwarded to the hook stage. Not in `sentFrom`.
      kind?: "pin-answers";
      // #6715 (R11): a drained message's queue record, stamped as
      // `meta.queuedOrigin`. Never forwarded to the hook stage.
      queuedOrigin?: MessageOrigin;
      // #7669: when a drained message's words were queued or last edited (ms),
      // stamped as `meta.queuedAt`. A record only; never forwarded to the hook
      // stage, and never the row's own time.
      queuedAt?: number;
      // #6452: run this in the SAME transaction as the message insert, after the
      // hook stage: the message and what `record` writes commit together or not
      // at all, and nothing is emitted until the commit. Returning false (or
      // throwing) persists nothing; false throws `RecordVetoError`.
      record?: MessageRecordStep;
      // #6559: the flag that asks the wrapper to reset the conversation before
      // it delivers this text, written to `content.meta.contextReset` only when
      // given. Only the context-reset service passes it (R9); the CLI socket's
      // `message` path strips it from socket-written content.
      contextReset?: { armId: string };
      // #7908: which parts of `text` were pasted, as the page says it. Checked
      // again here and stored as `meta.pasteNote`; it only tells, and is never
      // forwarded to the hook stage.
      pasteNote?: PasteNoteClaim;
      // #7440: the message that follows this one, in its transaction.
      followedBy?: FollowingMessage;
    }
  ): Promise<SendMessageResult> {
    const next = payload.followedBy;
    let addNext: (() => StoredMessage) | undefined;
    if (next) {
      const its = await this.passHooks(sessionId, next);
      if ("delivered" in its) return its;
      const content = this.contentOf(next, its.text);
      addNext = () =>
        this.store.messages.addMessage(sessionId, content, next.localId);
    }
    // With the hooks off an ordinary send still meets no await before its insert.
    const passed = messageHooksEnabled()
      ? await this.passHooks(sessionId, payload)
      : { text: payload.text };
    if ("delivered" in passed) return passed;
    if (next) await next.lastLook();
    const sent = this.storeAndEmit(sessionId, payload, passed.text, addNext);
    return passed.notice ? { ...sent, notice: passed.notice } : sent;
  }

  /** The message-hook stage over one message: the text to store, with the notice
   *  its sender gets (#7749), or the denial. */
  private async passHooks(
    sessionId: string,
    payload: Pick<SendPayload, "text" | "sentFrom" | "origin" | "kind">
  ): Promise<
    | { text: string; notice?: SendNotice }
    | Extract<SendMessageResult, { delivered: false }>
  > {
    const sentFrom = payload.sentFrom ?? "webapp";
    const origin = payload.origin;

    // #3124: message-layer hook stage (epic #3117 Sub I). Runs UserPromptSubmit-
    // class hooks BEFORE persist so their injected context reaches the model this
    // turn. Opt-in + default-OFF (KD5): with the flag off — or no hookDeps, or an
    // empty registry — this block is skipped and delivery is byte-identical to
    // pre-#3124 (R6). Every hook is `Promise.race`d against its timeout inside
    // runMessageHooks, so this adds NO unbounded await to the delivery path (the
    // #962 desync class — OR1).
    let text = payload.text;
    let notice: SendNotice | undefined;
    if (messageHooksEnabled() && this.hookDeps) {
      const hooks = getRegisteredMessageHooks();
      if (hooks.length > 0) {
        const metadata = this.hookDeps.getSessionMetadata(sessionId);
        const flavor =
          typeof metadata?.flavor === "string" ? metadata.flavor : undefined;
        const harnessManifest = flavor
          ? tryResolveHarnessManifest(flavor)
          : undefined;
        const coverage = metadata?.hookCoverage as
          | HookCoverageRecord[]
          | undefined;
        const stage = await runMessageHooks({
          text,
          sessionId,
          sentFrom,
          origin,
          ...(payload.kind ? { kind: payload.kind } : {}),
          harnessManifest,
          coverage,
          hooks,
          log: this.hookDeps.log,
        });
        if (stage.denied) {
          const at = new Date().toISOString();
          // The resolver keys on `code ?? reason` — a runner failure (timeout /
          // error) carries a code-shaped `code`; a hook's own reason is
          // code-shaped itself (`nonce-mismatch`, `state-indeterminate: …`).
          const resolveKey = stage.denied.code ?? stage.denied.reason;
          const outcome = resolveDenialOutcome(
            stage.denied.hookId,
            resolveKey,
            stage.denied.params ?? {}
          );
          // R3: persist a DURABLE in-thread notice (survives reload, fans out to
          // every client via the normal stream). The denied user TEXT is never
          // persisted or delivered (R8) — only this agent+event record.
          this.persistGateNotice(sessionId, {
            hookId: stage.denied.hookId,
            code: resolveKey,
            params: stage.denied.params,
            at,
          });
          // R4: keep the transient #1348 prompt-blocked toast — a message-layer
          // gate IS a UserPromptSubmit-class block. `blockedReason` stays
          // byte-identical (grep-able hookId + reason); the catalogue title +
          // ISO instant ride the new OPTIONAL fields (client formats `at`, R6).
          const blockedReason =
            `Message blocked by hook "${stage.denied.hookId}": ${stage.denied.reason}`.slice(
              0,
              2000
            );
          // TODO(#4912): legacy prompt-blocked SyncEvent, kept for one release
          // so a pre-#4915 web client still toasts. Remove its SSE/web delivery
          // once Sub C (#4915) has shipped for a release.
          this.publisher.emit({
            type: "prompt-blocked",
            sessionId,
            data: {
              hookEvent: "UserPromptSubmit",
              blockedReason,
              originalPrompt: payload.text.slice(0, 500),
              title: outcome.title,
              at,
            },
          });
          // #4914: the persisted notification never carries the denied text
          // (R3/R8 above — the notifications table keeps rows for 48 hours, and
          // the text can hold a USER-APPROVAL token).
          this.hookDeps.notifyUser?.(
            promptBlockedNotification({
              sessionId,
              blockedReason,
              title: outcome.title,
              hookId: stage.denied.hookId,
              code: resolveKey,
              at,
            })
          );
          return {
            delivered: false,
            reason: stage.denied.reason,
            hookId: stage.denied.hookId,
            outcome,
            ...(stage.denied.params ? { params: stage.denied.params } : {}),
          };
        }
        // #3579: a NON-blocking notice (#3559 already-granted, #3563
        // grant-orphaned) — persist beside delivery; delivery still proceeds.
        if (stage.notice) {
          const outcome = this.persistGateNotice(sessionId, {
            hookId: stage.notice.hookId,
            code: stage.notice.code,
            params: stage.notice.params,
          });
          notice = { code: stage.notice.code, outcome };
        }
        text = stage.text;
      }
    }
    return { text, ...(notice ? { notice } : {}) };
  }

  /**
   * #7908: the paste note to store beside `text`, or undefined ("not known"). It
   * is bound to the exact text the row will hold: none when a message hook
   * changed the text, and none when the store will mask a word of it. The mask
   * runs over the row's JSON (`store/messages.ts`), so the same form is asked.
   */
  private pasteNoteOf(
    payload: Pick<SendPayload, "text" | "origin" | "pasteNote">,
    text: string
  ): PasteNote | undefined {
    if (payload.pasteNote === undefined || text !== payload.text) {
      return undefined;
    }
    if (!sentByBrowser(payload.origin)) return undefined;
    const json = JSON.stringify(text);
    if (scrubSecretTokens(json) !== json) return undefined;
    return storedPasteNote(payload.pasteNote, text, sha256Hex) ?? undefined;
  }

  /** The row of `payload`, with `text` as the hook stage gave it back. */
  private contentOf(payload: SendPayload, text: string) {
    const origin = payload.origin;
    const pasteNote = this.pasteNoteOf(payload, text);
    return {
      role: "user",
      content: {
        type: "text",
        text,
      },
      meta: {
        sentFrom: payload.sentFrom ?? "webapp",
        // #3331: origin-class provenance (R2). Stamped alongside sentFrom; absent
        // when the sender supplied none (programmatic / drained sends).
        ...(origin ? { origin } : {}),
        ...(payload.queuedOrigin ? { queuedOrigin: payload.queuedOrigin } : {}),
        ...(payload.queuedAt !== undefined
          ? { queuedAt: payload.queuedAt }
          : {}),
        ...(payload.contextReset
          ? { [CONTEXT_RESET_META_KEY]: { armId: payload.contextReset.armId } }
          : {}),
        ...(pasteNote ? { [PASTE_NOTE_META_KEY]: pasteNote } : {}),
      },
    };
  }

  /** Never async (#7440): nothing waits between the last look and the commit. */
  private storeAndEmit(
    sessionId: string,
    payload: SendPayload,
    text: string,
    addNext?: () => StoredMessage
  ): Extract<SendMessageResult, { delivered: true }> {
    const content = this.contentOf(payload, text);
    const record = payload.record ?? (addNext && (() => true));
    const persisted = record
      ? this.persistWithRecord(
          sessionId,
          content,
          payload.localId ?? undefined,
          record,
          addNext
        )
      : {
          msg: this.store.messages.addMessage(
            sessionId,
            content,
            payload.localId ?? undefined
          ),
          replayed: false,
        };
    const msg = persisted.msg;

    this.emitNewMessage(sessionId, msg);
    if (persisted.next) this.emitNewMessage(sessionId, persisted.next);

    // #2357: surface the persisted-message metadata so the send route can report
    // {id,seq} plus a delivered-vs-queued signal. The message is already
    // persisted (addMessage above) and emitted on the /cli socket (emitNewMessage
    // above); this return carries only facts known at response time.
    return {
      delivered: true,
      message: {
        id: msg.id,
        seq: msg.seq,
        createdAt: msg.createdAt,
        localId: msg.localId,
      },
      ...(persisted.replayed ? { replayed: true as const } : {}),
    };
  }

  /**
   * #3579: persist a durable gate NOTICE into the session stream — the R3 half.
   * Publicly callable from a NON-send call site (#3563 posts `grant-orphaned`
   * from a turn-lifecycle step; #3559 posts `already-granted`). The record is
   * the EXISTING agent+event envelope (the only server-authored non-user shape
   * the web normalizer round-trips) with `data.type:"gate-denied"` — which keeps
   * it OUT of the CLI enqueue (role:"user" only), the R8 property. Returns the
   * words it stored, so an answer to a send says the same (#7749).
   */
  persistGateNotice(
    sessionId: string,
    opts: {
      hookId: string;
      code: string;
      params?: Record<string, string | number>;
      at?: string;
    }
  ): GateDenialOutcome {
    // Millisecond precision (3579-1): `data.at` is the block's ONLY byte-distinct
    // field, and web `dedupeAgentEvents` keys agent-event blocks on
    // JSON.stringify(content.data) — three identical `replayed` refusals in a row
    // would otherwise collapse into ONE notice.
    const at = opts.at ?? new Date().toISOString();
    const outcome = resolveDenialOutcome(
      opts.hookId,
      opts.code,
      opts.params ?? {}
    );
    const content = {
      role: "agent",
      content: {
        id: randomUUID(),
        type: "event",
        data: {
          type: "gate-denied",
          hookId: opts.hookId,
          reason: opts.code,
          outcome,
          at,
        },
      },
    };
    // localId MUST be UNSET (3579-5): reusing the send's localId lets
    // mergeMessages drop the "blocked" bubble, and the store returns the existing
    // (sessionId, localId) row instead of inserting — a queued-drain/retry would
    // then return this notice row as if the message were delivered.
    const msg = this.store.messages.addMessage(sessionId, content);
    this.emitNewMessage(sessionId, msg);
    return outcome;
  }

  /**
   * #4936: persist the durable in-thread STOP notice for an API spend cap / a
   * user-set spend limit. Same agent+event envelope as `persistGateNotice` —
   * never a `role:"user"` record, so it is never enqueued to Claude and never
   * wakes or re-prompts the session. `keyLabel` is display-safe (a vault label
   * or a masked key, resolved by the caller from session metadata); `resumesAt`
   * is the epoch ms the API reported, or null.
   */
  persistSpendLimitNotice(
    sessionId: string,
    opts: {
      variant: SpendLimitVariant;
      keyLabel: string | null;
      resumesAt: number | null;
      requestId?: string;
      at?: string;
    }
  ): void {
    // Millisecond precision keeps consecutive notices byte-distinct for the web
    // dedupe (the #3579-1 rule); `localId` stays UNSET (#3579-5).
    const at = opts.at ?? new Date().toISOString();
    const content = {
      role: "agent",
      content: {
        id: randomUUID(),
        type: "event",
        data: {
          type: "spend-limit-reached",
          variant: opts.variant,
          keyLabel: opts.keyLabel,
          resumesAt: opts.resumesAt,
          ...(opts.requestId !== undefined
            ? { requestId: opts.requestId }
            : {}),
          at,
        },
      },
    };
    const msg = this.store.messages.addMessage(sessionId, content);
    this.emitNewMessage(sessionId, msg);
  }

  /**
   * #6550: persist a harness notice: Claude Code does not recognize the
   * session's model, started on another model than the one asked for, or the
   * session is in a compaction storm. Same agent+event envelope as
   * `persistSpendLimitNotice`: never a `role:"user"` record, so it is never
   * enqueued to Claude and never wakes or re-prompts the session (R8). `text`
   * is the formatted wording from `@hapi/protocol` (or the storm builder), so the
   * web card shows one wording kept in one place.
   */
  persistHarnessNotice(
    sessionId: string,
    notice: {
      variant: "unrecognized-model" | "model-mismatch" | "compaction-storm";
      text: string;
      model?: string;
      launchedModel?: string;
      reportedModel?: string;
      querySource?: string;
      compactions?: {
        at: number;
        preTokens: number | null;
        postTokens: number | null;
      }[];
      windowMs?: number;
      at?: string;
    }
  ): void {
    // Millisecond precision keeps consecutive notices byte-distinct for the web
    // dedupe (the #3579-1 rule); `localId` stays UNSET (#3579-5).
    const at = notice.at ?? new Date().toISOString();
    const optional: Record<string, unknown> = {};
    for (const key of [
      "model",
      "launchedModel",
      "reportedModel",
      "querySource",
      "compactions",
      "windowMs",
    ] as const) {
      if (notice[key] !== undefined) optional[key] = notice[key];
    }
    const content = {
      role: "agent",
      content: {
        id: randomUUID(),
        type: "event",
        data: {
          type: "harness-notice",
          variant: notice.variant,
          text: notice.text,
          ...optional,
          at,
        },
      },
    };
    const msg = this.store.messages.addMessage(sessionId, content);
    this.emitNewMessage(sessionId, msg);
  }

  /**
   * #6448: persist a chat notice that a `hapi_pin` block was not saved, because
   * the fence path has no tool result to carry the reason. The agent `event`
   * record with `data.type: "message"` the web already renders as a line of
   * text — never a `role: "user"` record, so it never wakes or re-prompts the
   * session. A pin's notice leaves `localId` UNSET (#3579-5); only
   * `persistNoticeOnce` passes one. Millisecond `at` keeps two notices
   * byte-distinct for the web dedupe (#3579-1).
   */
  persistPinFenceNotice(
    sessionId: string,
    message: string,
    localId?: string
  ): void {
    const content = {
      role: "agent",
      content: {
        id: randomUUID(),
        type: "event",
        data: { type: "message", message, at: new Date().toISOString() },
      },
    };
    const msg = this.store.messages.addMessage(sessionId, content, localId);
    this.emitNewMessage(sessionId, msg);
  }

  /** #7623: the same line, once for each `localId`, which is its own and never a send's. */
  persistNoticeOnce(sessionId: string, localId: string, message: string): void {
    if (this.store.messages.hasLocalId(sessionId, localId)) return;
    this.persistPinFenceNotice(sessionId, message, localId);
  }

  /**
   * #6452: the caller's record step and the message insert in ONE `BEGIN
   * IMMEDIATE` transaction (`addMessage`'s own `.immediate()` nests as a
   * savepoint), so a pins message and its recorded answers are never split: a
   * crash or a busy store leaves neither, and a retry with the same `localId`
   * finds nothing half-done. The record step runs first, so a veto writes nothing.
   *
   * #6453 (IR-3): when a message with this `localId` is already stored, the
   * record step already ran with it, so it does not run again: the retry's own
   * record step describes a message that will never be stored (the insert
   * de-duplicates to the old row), and running it would mark state the agent
   * never hears about. The caller sees `replayed: true`.
   *
   * #7440: `addNext` runs after the insert. A row stored in the record step gets
   * the lower `seq`, and the wrapper drops a live frame below the last one.
   */
  private persistWithRecord(
    sessionId: string,
    content: unknown,
    localId: string | undefined,
    record: MessageRecordStep,
    addNext?: () => StoredMessage
  ): {
    msg: ReturnType<Store["messages"]["addMessage"]>;
    replayed: boolean;
    next?: StoredMessage;
  } {
    const txn = this.store.getRawDb().transaction(() => {
      const replayed =
        localId !== undefined &&
        this.store.messages.hasLocalId(sessionId, localId);
      if (!replayed && !record()) throw new RecordVetoError();
      return {
        msg: this.store.messages.addMessage(sessionId, content, localId),
        replayed,
        next: replayed ? undefined : addNext?.(),
      };
    });
    return txn.immediate();
  }

  /**
   * Fan a newly-persisted record out to the CLI (`/cli` io `update`) and every
   * web client (`message-received` SyncEvent → useSSE cache upsert). Reload comes
   * free via getMessagesPage. Shared by sendMessage and persistGateNotice so the
   * two fan-out paths cannot drift.
   */
  private emitNewMessage(
    sessionId: string,
    msg: ReturnType<Store["messages"]["addMessage"]>
  ): void {
    const update = {
      id: msg.id,
      seq: Date.now(),
      createdAt: msg.createdAt,
      body: {
        t: "new-message" as const,
        sid: sessionId,
        message: {
          id: msg.id,
          seq: msg.seq,
          createdAt: msg.createdAt,
          localId: msg.localId,
          content: msg.content,
        },
      },
    };
    this.io.of("/cli").to(`session:${sessionId}`).emit("update", update);

    this.publisher.emit({
      type: "message-received",
      sessionId,
      message: {
        id: msg.id,
        seq: msg.seq,
        localId: msg.localId,
        content: msg.content,
        createdAt: msg.createdAt,
      },
    });
  }
}
