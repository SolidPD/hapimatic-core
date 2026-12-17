// SPDX-License-Identifier: AGPL-3.0-only
import {
  apiKeyCreditLowLevel,
  type NotifyInput,
  type StoredNotification,
} from "@hapi/protocol";
import type { RedactedApiKey } from "@hapi/protocol/schemas";

import {
  apiKeyCreditNotification,
  apiKeyCreditPushText,
  type ApiKeyCreditLevel,
  type ProducerNotification,
} from "../notifications/producerNotifications";
import type { PushPayload } from "../push/pushService";
import type { UsageAlertStore } from "../store/usageAlertStore";

/** The `usage_alert_state` limit key of every API key credit row. */
export const API_KEY_CREDIT_LIMIT_KEY = "api-key-credit";

/**
 * How long a check waits for its one push before it goes on (#6978, tester
 * A5). The check runs inside the loop's serializer, so a push that never
 * settles would otherwise hold every later check; past the bound it costs that
 * push only, and the inbox row it carried is already stored.
 */
export const API_KEY_CREDIT_PUSH_TIMEOUT_MS = 30_000;

/** One vault key as the user sees it, plus its stored stamp (server only). */
export type ApiKeyCreditAlertInput = {
  view: RedactedApiKey;
  /** The key's stored `outOfCreditAt`; never sent on the wire. */
  outOfCreditAt?: string;
};

export interface ApiKeyCreditAlertDeps {
  /** `store.usageAlertState`: subject × limit × threshold → window. */
  store: Pick<UsageAlertStore, "shouldAlert" | "recordAlerted">;
  /** `NotificationService.notify`, never throws by contract. */
  notify: (input: NotifyInput) => StoredNotification | null;
  /** The push service itself (never its bare method, so `this` stays bound),
   *  or null when push is not configured. */
  push: {
    sendToNamespace(namespace: string, payload: PushPayload): Promise<void>;
  } | null;
  /** The node owner's namespace. */
  namespace: string;
  /** One line per event; a key is named by its vault id prefix only. */
  log?: (line: string) => void;
  /** Test seam: the push bound's timer (defaults to the global timers). */
  setTimeoutFn?: (
    handler: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

type CrossedLevel = {
  level: ApiKeyCreditLevel;
  threshold: number;
  window: string;
};

/** The window of an unbudgeted key's stamp: its UTC date. Null when unreadable. */
function stampDayWindow(outOfCreditAt: string | undefined): string | null {
  if (!outOfCreditAt) return null;
  const ms = Date.parse(outOfCreditAt);
  if (!Number.isFinite(ms)) return null;
  return `stamp-day:${new Date(ms).toISOString().slice(0, 10)}`;
}

/**
 * Issue #6978 (R7 to R9): the low-credit notice, run on the node that holds
 * the keys. For each vault key it finds the levels the key has crossed (out of
 * credit; under 10 %; under 30 % of the period's start balance, from the same
 * `apiKeyCreditLowLevel` the meter uses) and sends ONE `api-key-credit`
 * notification for the most severe level not yet sent in its window, then
 * records every crossed level, so a jump past two levels sends one.
 *
 * Windows (compared exactly, R-21): a budgeted key's window is its budget
 * period (`budgetStatus.periodStart`), and a budgeted key with no
 * `budgetStatus` this tick defers every level; an unbudgeted key has only the
 * out-of-credit level, whose window is the UTC date of its stamp. The low
 * levels never fire without a reading (`creditUnavailable`, no status, or a
 * start balance of 0 or less), nor while the key is out of credit.
 *
 * Order: notify, then record, and record only when the returned row persisted
 * (an `ephemeral` row is never recorded). A per-process memo of attempts backs
 * the store up (the #6161 review F1 rule), so a store that keeps failing costs
 * one attempt per window per process. One push per tick. A `running` flag makes
 * an overlapping call return 0 (a backstop; the loop's serializer is the kick
 * path). Never throws.
 */
export class ApiKeyCreditAlertService {
  private readonly deps: ApiKeyCreditAlertDeps;
  /** `${subject}|${threshold}` → the window last attempted in this process. */
  private readonly attempted = new Map<string, string>();
  private running = false;

  constructor(deps: ApiKeyCreditAlertDeps) {
    this.deps = deps;
  }

  /** Returns how many notifications persisted this tick. */
  async checkAndNotify(
    keys: readonly ApiKeyCreditAlertInput[],
    nodeId: string,
    nodeLabel: string,
    nowMs: number
  ): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const persisted: ProducerNotification[] = [];
      for (const input of keys) {
        try {
          const done = this.checkOne(input, nodeId, nodeLabel, nowMs);
          if (done) persisted.push(done);
        } catch (err) {
          this.log(
            `[api-key-credit-alert] check failed for ${this.idPrefix(input)}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      if (persisted.length > 0) await this.sendPush(persisted, nodeId, nowMs);
      return persisted.length;
    } finally {
      this.running = false;
    }
  }

  private idPrefix(input: ApiKeyCreditAlertInput): string {
    return String(input.view?.id ?? "?").slice(0, 8);
  }

  /** The levels this key has crossed, most severe first. */
  private crossedLevels(input: ApiKeyCreditAlertInput): CrossedLevel[] {
    const { view } = input;
    const budgeted =
      view.budget !== undefined || view.budgetRecurrence !== undefined;
    const status = view.budgetStatus;
    if (budgeted && !status) return [];
    if (view.outOfCredit === true) {
      const window = budgeted
        ? (status?.periodStart ?? null)
        : stampDayWindow(input.outOfCreditAt);
      return window ? [{ level: "out-of-credit", threshold: 0, window }] : [];
    }
    if (view.creditUnavailable === true || !status) return [];
    const low = apiKeyCreditLowLevel(
      status.remainingUsd,
      status.periodStartBalanceUsd
    );
    const window = status.periodStart;
    if (low === "low-10") {
      return [
        { level: "low-10", threshold: 10, window },
        { level: "low-30", threshold: 30, window },
      ];
    }
    if (low === "low-30") return [{ level: "low-30", threshold: 30, window }];
    return [];
  }

  private isDue(subject: string, c: CrossedLevel): boolean {
    if (this.attempted.get(`${subject}|${c.threshold}`) === c.window) {
      return false;
    }
    try {
      return this.deps.store.shouldAlert(
        subject,
        API_KEY_CREDIT_LIMIT_KEY,
        c.threshold,
        c.window,
        { exact: true }
      );
    } catch (err) {
      // The memo above still bounds a store that cannot be read.
      this.log(
        `[api-key-credit-alert] store read failed for ${subject.slice(4, 12)}: ${err instanceof Error ? err.message : String(err)}`
      );
      return true;
    }
  }

  /** The persisted notification, or null when nothing persisted. */
  private checkOne(
    input: ApiKeyCreditAlertInput,
    nodeId: string,
    nodeLabel: string,
    nowMs: number
  ): ProducerNotification | null {
    const crossed = this.crossedLevels(input);
    if (crossed.length === 0) return null;
    const id = input.view.id;
    const subject = `key:${id}`;
    const top = crossed.find(c => this.isDue(subject, c));
    if (!top) return null;

    const status = input.view.budgetStatus;
    const notification = apiKeyCreditNotification({
      level: top.level,
      keyId: id,
      ...(input.view.label ? { keyLabel: input.view.label } : {}),
      nodeId,
      nodeLabel,
      ...(top.level !== "out-of-credit" && status
        ? {
            remainingUsd: status.remainingUsd,
            periodStartBalanceUsd: status.periodStartBalanceUsd,
          }
        : {}),
    });
    for (const c of crossed) {
      this.attempted.set(`${subject}|${c.threshold}`, c.window);
    }
    const stored = this.deps.notify({
      ...notification,
      namespace: this.deps.namespace,
      mirror: false,
    });
    if (!stored || stored.ephemeral === true) {
      this.log(
        `[api-key-credit-alert] ${id.slice(0, 8)}: notification not persisted; not recorded`
      );
      return null;
    }
    for (const c of crossed) {
      try {
        this.deps.store.recordAlerted(
          subject,
          API_KEY_CREDIT_LIMIT_KEY,
          c.threshold,
          c.window,
          nowMs
        );
      } catch (err) {
        this.log(
          `[api-key-credit-alert] record failed for ${id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    this.log(
      `[api-key-credit-alert] notified ${id.slice(0, 8)} on ${nodeId} (${top.level})`
    );
    return notification;
  }

  private async sendPush(
    rows: ProducerNotification[],
    nodeId: string,
    nowMs: number
  ): Promise<void> {
    const push = this.deps.push;
    if (!push) return;
    const text = apiKeyCreditPushText(rows);
    try {
      const outcome = await this.withinPushBound(
        push.sendToNamespace(this.deps.namespace, {
          title: text.title,
          body: text.body,
          tag: `api-key-credit-${nodeId}-${nowMs}`,
          data: { type: "api-key-credit", url: "/settings/account-usage" },
        })
      );
      if (outcome === "timeout") {
        // Logged, never retried, as a failed push: the inbox row stands.
        this.log(
          `[api-key-credit-alert] push timed out after ${API_KEY_CREDIT_PUSH_TIMEOUT_MS} ms; going on`
        );
      }
    } catch (err) {
      // Logged, never retried: the inbox row still carries it.
      this.log(
        `[api-key-credit-alert] push failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * The push, raced against `API_KEY_CREDIT_PUSH_TIMEOUT_MS` (tester A5). The
   * timer is cleared when the push settles first; a push that rejects after
   * the bound is still handled by the race, so it is never unhandled.
   */
  private async withinPushBound(
    sending: Promise<void>
  ): Promise<"sent" | "timeout"> {
    const setTimer: NonNullable<ApiKeyCreditAlertDeps["setTimeoutFn"]> =
      this.deps.setTimeoutFn ??
      ((h, ms): ReturnType<typeof setTimeout> => setTimeout(h, ms));
    const clearTimer: NonNullable<ApiKeyCreditAlertDeps["clearTimeoutFn"]> =
      this.deps.clearTimeoutFn ?? ((handle): void => clearTimeout(handle));
    let onTimeout: () => void = () => undefined;
    const timedOut = new Promise<"timeout">(resolve => {
      onTimeout = () => resolve("timeout");
    });
    const timer = setTimer(() => onTimeout(), API_KEY_CREDIT_PUSH_TIMEOUT_MS);
    try {
      return await Promise.race([sending.then((): "sent" => "sent"), timedOut]);
    } finally {
      clearTimer(timer);
    }
  }

  private log(line: string): void {
    try {
      (this.deps.log ?? console.log)(line);
    } catch {
      // A logger that throws must not fail the tick.
    }
  }
}
