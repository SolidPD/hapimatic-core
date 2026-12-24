// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import { logger } from "@/ui/logger";

/**
 * Issue #6559 (Task 2): what a queue item asks of the launcher besides its text.
 * `"reset"` ends the conversation and starts a fresh one with the item's text as
 * its first prompt (one item, so a reset can never arrive without its text).
 */
export type QueueControl = "reset";

/**
 * Issue #4194 (Task 1): the stored message an item came from, its id and its
 * seq at receipt. Only an item that carries one is ever reported consumed; a
 * terminal message, a control item or a frame without both fields has none.
 */
export interface MessageIdentity {
  id: string;
  seq: number;
}

interface QueueItem<T> {
  message: string;
  mode: T;
  modeHash: string;
  isolate?: boolean; // If true, this message must be processed alone
  control?: QueueControl;
  identity?: MessageIdentity;
  handedBack?: true;
}

/** #4194: how many consumed messages a watermark remembers its prior for. */
export const CONSUMED_PRIOR_CAP = 500;

/** What a {@link ConsumedWatermark} holds at one moment (never mutated). */
interface WatermarkState {
  /** The message the watermark names. */
  value: MessageIdentity | null;
  /** #7442: messages taken above the value, held back by one that waits. */
  held: readonly MessageIdentity[];
}

/**
 * Issue #4194 (Task 2): the consumed-message watermark of one wrapper process,
 * kept across launcher iterations. It names the consumed message with the
 * highest seq at receipt, so an older message consumed after a newer one (after
 * a failed backfill pass) never moves it back. Only a hand-back lowers it (three
 * empty results, or #7449 the hub's interrupt before its kill), to the value held
 * just before the first handed-back message was consumed.
 *
 * Issue #7442: the hub reads the value as "everything up to here was taken" and
 * starts a new wrapper after it. A `/compact` runs ahead of older messages, so
 * while one of those waits the value stays below it, and moves up once nothing
 * below a taken message waits any more. After a respawn in that time the
 * `/compact` runs once more; no message is lost.
 *
 * Pure state; the session sends what it reads.
 */
export class ConsumedWatermark {
  private state: WatermarkState = { value: null, held: [] };
  private readonly priorById = new Map<string, WatermarkState>();

  constructor(private readonly cap: number = CONSUMED_PRIOR_CAP) {}

  /** The watermark's message id; `null` when nothing was consumed. */
  get id(): string | null {
    return this.state.value?.id ?? null;
  }

  /**
   * Records one consumed message; returns the watermark id after it.
   * `waitingSeqs`: the seqs still in the queue ({@link MessageQueue2.waitingSeqs}).
   * One at or below the value cannot be protected any more and holds nothing.
   */
  consume(
    identity: MessageIdentity,
    waitingSeqs: readonly number[] = []
  ): string | null {
    this.priorById.delete(identity.id);
    this.priorById.set(identity.id, this.state);
    if (this.priorById.size > this.cap) {
      const oldest = this.priorById.keys().next().value;
      if (oldest !== undefined) this.priorById.delete(oldest);
    }

    let { value } = this.state;
    const floor = value?.seq ?? -Infinity;
    const lowestWaiting = Math.min(...waitingSeqs.filter(seq => seq > floor));
    const taken = [...this.state.held, identity];
    for (const message of taken) {
      if (message.seq >= lowestWaiting) continue;
      if (value === null || message.seq > value.seq) value = message;
    }
    const reached = value?.seq ?? -Infinity;
    this.state = { value, held: taken.filter(m => m.seq > reached) };
    return this.id;
  }

  /**
   * Lowers the watermark to the value held before `first` was consumed and
   * returns the new id; `undefined` (nothing changed) when `first` is unknown.
   */
  rewindBefore(first: MessageIdentity): string | null | undefined {
    const prior = this.priorById.get(first.id);
    if (!prior) return undefined;
    this.state = prior;
    return this.id;
  }
}

/** #4194: the identity as an optional spread (absent stays absent). */
function identityField(identity: MessageIdentity | undefined): {
  identity?: MessageIdentity;
} {
  return identity ? { identity } : {};
}

/** One message as {@link MessageQueue2.waitForSingleMessage} hands it out. */
export interface QueuedMessage<T> {
  message: string;
  mode: T;
  hash: string;
  isolate: boolean;
  /** Present only on an item pushed or put back with a control (#6559). */
  control?: QueueControl;
  /** Present only on an item that came from a stored message (#4194). */
  identity?: MessageIdentity;
  /**
   * Issue #7449: present only on a message that got no answer in an earlier
   * conversation and was put back. It is put back once; without an answer the
   * second time the chat names it, so handing back always ends.
   */
  handedBack?: true;
}

/**
 * A mode-aware message queue that stores messages with their modes.
 * Returns consistent batches of messages with the same mode.
 */
export class MessageQueue2<T> {
  public queue: QueueItem<T>[] = []; // Made public for testing
  private waiter: ((hasMessages: boolean) => void) | null = null;
  private closed = false;
  private onMessageHandler: ((message: string, mode: T) => void) | null = null;
  modeHasher: (mode: T) => string;

  constructor(
    modeHasher: (mode: T) => string,
    onMessageHandler: ((message: string, mode: T) => void) | null = null
  ) {
    this.modeHasher = modeHasher;
    this.onMessageHandler = onMessageHandler;
    logger.debug(`[MessageQueue2] Initialized`);
  }

  /**
   * Set a handler that will be called when a message arrives
   */
  setOnMessage(handler: ((message: string, mode: T) => void) | null): void {
    this.onMessageHandler = handler;
  }

  /**
   * Push a message to the queue with a mode.
   */
  push(
    message: string,
    mode: T,
    opts: { identity?: MessageIdentity } = {}
  ): void {
    if (this.closed) {
      throw new Error("Cannot push to closed queue");
    }

    const modeHash = this.modeHasher(mode);
    logger.debug(`[MessageQueue2] push() called with mode hash: ${modeHash}`);

    this.queue.push({
      message,
      mode,
      modeHash,
      isolate: false,
      ...identityField(opts.identity),
    });

    // Trigger message handler if set
    if (this.onMessageHandler) {
      this.onMessageHandler(message, mode);
    }

    // Notify waiter if any
    if (this.waiter) {
      logger.debug(`[MessageQueue2] Notifying waiter`);
      const waiter = this.waiter;
      this.waiter = null;
      waiter(true);
    }

    logger.debug(
      `[MessageQueue2] push() completed. Queue size: ${this.queue.length}`
    );
  }

  /**
   * Push a message immediately without batching delay.
   * Does not clear the queue or enforce isolation.
   */
  pushImmediate(message: string, mode: T): void {
    if (this.closed) {
      throw new Error("Cannot push to closed queue");
    }

    const modeHash = this.modeHasher(mode);
    logger.debug(
      `[MessageQueue2] pushImmediate() called with mode hash: ${modeHash}`
    );

    this.queue.push({
      message,
      mode,
      modeHash,
      isolate: false,
    });

    // Trigger message handler if set
    if (this.onMessageHandler) {
      this.onMessageHandler(message, mode);
    }

    // Notify waiter if any
    if (this.waiter) {
      logger.debug(`[MessageQueue2] Notifying waiter for immediate message`);
      const waiter = this.waiter;
      this.waiter = null;
      waiter(true);
    }

    logger.debug(
      `[MessageQueue2] pushImmediate() completed. Queue size: ${this.queue.length}`
    );
  }

  /**
   * Push one isolated item (it is processed alone, never batched). The queue is
   * never cleared (#6559, #7442): the messages queued before it keep their
   * order. With `control: "reset"` the launcher ends the conversation and
   * starts a fresh one with this text.
   *
   * Issue #7442: with `ahead` the item goes in front of the waiting messages,
   * for a command that keeps the conversation (`/compact`). While another item
   * that runs alone waits (a `/clear`, a reset, an earlier `/compact`), it goes
   * to the end instead, so it never moves across a point where the
   * conversation changes. {@link ConsumedWatermark} is the other half: without
   * it a respawn would lose the messages the item went ahead of.
   */
  pushIsolate(
    message: string,
    mode: T,
    opts: {
      control?: QueueControl;
      identity?: MessageIdentity;
      ahead?: boolean;
    } = {}
  ): void {
    if (this.closed) {
      throw new Error("Cannot push to closed queue");
    }

    const modeHash = this.modeHasher(mode);
    logger.debug(
      `[MessageQueue2] pushIsolate() called with mode hash: ${modeHash}, control: ${opts.control ?? "none"}, ahead: ${opts.ahead ?? false}, waiting: ${this.queue.length}`
    );

    const item: QueueItem<T> = {
      message,
      mode,
      modeHash,
      isolate: true,
      ...(opts.control ? { control: opts.control } : {}),
      ...identityField(opts.identity),
    };
    const goesFirst =
      opts.ahead === true &&
      !this.queue.some(i => i.isolate || i.control !== undefined);
    if (goesFirst) {
      this.queue.unshift(item);
    } else {
      this.queue.push(item);
    }

    if (this.onMessageHandler) {
      this.onMessageHandler(message, mode);
    }

    if (this.waiter) {
      logger.debug(`[MessageQueue2] Notifying waiter for isolated message`);
      const waiter = this.waiter;
      this.waiter = null;
      waiter(true);
    }
  }

  /**
   * Push a message to the beginning of the queue with a mode.
   *
   * Issue #2346: `opts.isolate` (default false) marks the message as an isolate
   * boundary — the relaunch fence (`claudeRemoteLauncher.ts`,
   * `... || msg.isolate`) always re-spawns the query for it, independent of the
   * mode hash. PLAN_FAKE_RESTART uses this so the ExitPlanMode approve→execute
   * flow keeps relaunching out of plan mode after `isPlan` was dropped from the
   * mode hasher (removing the hasher's isPlan flip that previously forced it).
   * Issue #6559: `opts.control` goes back with the item, so a reset handed back
   * to the queue still resets. Issue #4194: `opts.identity` goes back with the
   * item too, so a handed-back message is reported consumed when it is pushed.
   * Issue #7449: so does `opts.handedBack` ({@link QueuedMessage.handedBack}).
   */
  unshift(
    message: string,
    mode: T,
    opts?: {
      isolate?: boolean;
      control?: QueueControl;
      identity?: MessageIdentity;
      handedBack?: true;
    }
  ): void {
    if (this.closed) {
      throw new Error("Cannot unshift to closed queue");
    }

    const modeHash = this.modeHasher(mode);
    logger.debug(
      `[MessageQueue2] unshift() called with mode hash: ${modeHash}`
    );

    this.queue.unshift({
      message,
      mode,
      modeHash,
      isolate: opts?.isolate ?? false,
      ...(opts?.control ? { control: opts.control } : {}),
      ...identityField(opts?.identity),
      ...(opts?.handedBack ? { handedBack: opts.handedBack } : {}),
    });

    // Trigger message handler if set
    if (this.onMessageHandler) {
      this.onMessageHandler(message, mode);
    }

    // Notify waiter if any
    if (this.waiter) {
      logger.debug(`[MessageQueue2] Notifying waiter`);
      const waiter = this.waiter;
      this.waiter = null;
      waiter(true);
    }

    logger.debug(
      `[MessageQueue2] unshift() completed. Queue size: ${this.queue.length}`
    );
  }

  /**
   * Reset the queue - clears all messages and resets to empty state
   */
  reset(): void {
    logger.debug(
      `[MessageQueue2] reset() called. Clearing ${this.queue.length} messages`
    );
    this.queue = [];
    this.closed = false;

    // Resolve any in-flight waiter to prevent zombie promises
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(false);
    }
  }

  /**
   * Close the queue - no more messages can be pushed
   */
  close(): void {
    logger.debug(`[MessageQueue2] close() called`);
    this.closed = true;

    // Notify any waiting caller
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(false);
    }
  }

  /**
   * Check if the queue is closed
   */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * Get the current queue size
   */
  size(): number {
    return this.queue.length;
  }

  /**
   * Issue #7442: the seqs of the stored messages that wait here. The consumed
   * report stays below the lowest one above its value
   * ({@link ConsumedWatermark.consume}).
   */
  waitingSeqs(): number[] {
    return this.queue.flatMap(item =>
      item.identity ? [item.identity.seq] : []
    );
  }

  /**
   * #1701: Remove and return ALL currently-queued items in FIFO order, leaving
   * the queue empty. Used by the push-driven launchers (tmux/pty) to flush
   * messages buffered before Claude's TUI became ready — the readiness gate
   * holds delivery until SessionStart, then drains here. Synchronous and
   * non-blocking (distinct from the waitFor* pull methods, which block for a
   * batch). Does NOT fire the onMessage handler — the caller submits each item.
   */
  drainAll(): { message: string; mode: T; identity?: MessageIdentity }[] {
    const items = this.queue.map(i => ({
      message: i.message,
      mode: i.mode,
      ...identityField(i.identity),
    }));
    this.queue = [];
    return items;
  }

  /**
   * Wait for messages and return all messages with the same mode as a single string
   * Returns { message: string, mode: T } or null if aborted/closed
   * @deprecated Use waitForSingleMessage() instead — batching violates queue semantics
   */
  async waitForMessagesAndGetAsString(abortSignal?: AbortSignal): Promise<{
    message: string;
    mode: T;
    isolate: boolean;
    hash: string;
  } | null> {
    // If we have messages, return them immediately
    if (this.queue.length > 0) {
      return this.collectBatch();
    }

    // If closed or already aborted, return null
    if (this.closed || abortSignal?.aborted) {
      return null;
    }

    // Wait for messages to arrive
    const hasMessages = await this.waitForMessages(abortSignal);

    if (!hasMessages) {
      return null;
    }

    return this.collectBatch();
  }

  /**
   * Wait for a single message and return it without batching.
   * Each queued message becomes its own Claude turn, preserving queue semantics.
   * Returns { message: string, mode: T } or null if aborted/closed
   */
  async waitForSingleMessage(
    abortSignal?: AbortSignal,
    onWaitStarted?: () => void
  ): Promise<QueuedMessage<T> | null> {
    // If we have messages, return the first one immediately
    if (this.queue.length > 0) {
      return this.shiftOne();
    }

    // If closed or already aborted, return null
    if (this.closed || abortSignal?.aborted) {
      return null;
    }

    // Queue is empty — notify caller that we're about to block
    if (onWaitStarted) {
      onWaitStarted();
    }

    // Wait for messages to arrive
    const hasMessages = await this.waitForMessages(abortSignal);

    if (!hasMessages) {
      return null;
    }

    return this.shiftOne();
  }

  /**
   * Shift exactly one message from the front of the queue
   */
  private shiftOne(): QueuedMessage<T> | null {
    if (this.queue.length === 0) {
      return null;
    }

    const item = this.queue.shift()!;
    logger.debug(
      `[MessageQueue2] shiftOne() returned 1 message with mode hash: ${item.modeHash}, remaining: ${this.queue.length}`
    );

    return {
      message: item.message,
      mode: item.mode,
      hash: item.modeHash,
      isolate: item.isolate ?? false,
      ...(item.control ? { control: item.control } : {}),
      ...identityField(item.identity),
      ...(item.handedBack ? { handedBack: item.handedBack } : {}),
    };
  }

  /**
   * Collect a batch of messages with the same mode, respecting isolation requirements
   */
  private collectBatch(): {
    message: string;
    mode: T;
    hash: string;
    isolate: boolean;
  } | null {
    if (this.queue.length === 0) {
      return null;
    }

    const firstItem = this.queue[0];
    const sameModeMessages: string[] = [];
    let mode = firstItem.mode;
    let isolate = firstItem.isolate ?? false;
    const targetModeHash = firstItem.modeHash;

    // If the first message requires isolation, only process it alone
    if (firstItem.isolate) {
      const item = this.queue.shift()!;
      sameModeMessages.push(item.message);
      logger.debug(
        `[MessageQueue2] Collected isolated message with mode hash: ${targetModeHash}`
      );
    } else {
      // Collect all messages with the same mode until we hit an isolated message
      while (
        this.queue.length > 0 &&
        this.queue[0].modeHash === targetModeHash &&
        !this.queue[0].isolate
      ) {
        const item = this.queue.shift()!;
        sameModeMessages.push(item.message);
      }
      logger.debug(
        `[MessageQueue2] Collected batch of ${sameModeMessages.length} messages with mode hash: ${targetModeHash}`
      );
    }

    // Join all messages with newlines
    const combinedMessage = sameModeMessages.join("\n");

    return {
      message: combinedMessage,
      mode,
      hash: targetModeHash,
      isolate,
    };
  }

  /**
   * Wait for messages to arrive
   */
  private waitForMessages(abortSignal?: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      let settled = false;
      let abortHandler: (() => void) | null = null;
      let waiterFunc: (hasMessages: boolean) => void;

      const finish = (hasMessages: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.waiter === waiterFunc) {
          this.waiter = null;
        }
        // Clean up abort handler
        if (abortHandler && abortSignal) {
          abortSignal.removeEventListener("abort", abortHandler);
        }
        resolve(hasMessages);
      };

      waiterFunc = (hasMessages: boolean) => {
        finish(hasMessages);
      };

      // Set up abort handler
      if (abortSignal) {
        abortHandler = () => {
          logger.debug("[MessageQueue2] Wait aborted");
          finish(false);
        };
        abortSignal.addEventListener("abort", abortHandler);
      }

      // Set the waiter before checking the queue to avoid missed notifications
      this.waiter = waiterFunc;

      // Check again in case messages arrived or queue closed while setting up
      if (this.queue.length > 0) {
        finish(true);
        return;
      }

      if (this.closed || abortSignal?.aborted) {
        finish(false);
        return;
      }

      logger.debug("[MessageQueue2] Waiting for messages...");
    });
  }
}
