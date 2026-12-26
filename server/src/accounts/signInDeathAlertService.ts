// SPDX-License-Identifier: AGPL-3.0-only
import type {
  AccountHealthEntry,
  NotifyInput,
  StoredNotification,
} from "@hapi/protocol";
import type { PushPayload } from "../push/pushService";
import { signInDiedNotification } from "../notifications/producerNotifications";
import type { SignInDeathAlertRow } from "../store/signInDeathAlertStore";
import { reloginUrl } from "./signInDeadlineAlertService";

/**
 * Issue #6162 (R7): a death older than this at first sight is shown on the page
 * (row 1's alert and the node rows) but not notified: a node that comes back
 * after a long outage, or an instance that first boots with this build, must
 * not push a stack of old deaths.
 */
export const SIGN_IN_DEATH_NOTIFY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** One of THIS node's account-health entries, with the node it was read on. */
export type SignInDeathAlertInput = {
  entry: AccountHealthEntry;
  nodeId: string;
  nodeLabel: string;
};

export interface SignInDeathAlertDeps {
  store: {
    get(accountUuid: string): SignInDeathAlertRow | null;
    recordAlerted(accountUuid: string, diedAt: number, alertedAt: number): void;
  };
  /** `NotificationService.notify`: never throws by contract. */
  notify: (input: NotifyInput) => StoredNotification | null;
  /** `PushService.sendToNamespace`, or null when push is not configured. */
  push: ((namespace: string, payload: PushPayload) => Promise<void>) | null;
  /** The node owner's namespace (from `cliApiToken`, as the deadline loop does). */
  namespace: string;
  /** One line per event; the account is named by its uuid prefix only. */
  log?: (line: string) => void;
}

/**
 * The trusted death time of an entry this producer notifies for, or null: an
 * Anthropic `oauth` record that needs a re-login, carries a trusted
 * `unrefreshableAt` (#6801: a node sends it only when trusted) and is not a
 * quarantine (#6800's `host-chain-shared` hold, which is not a death and never
 * notifies).
 */
export function trustedDeathTime(entry: AccountHealthEntry): number | null {
  if (entry.provider !== "anthropic" || entry.authKind !== "oauth") return null;
  if (!entry.needsRelogin || entry.quarantined === true) return null;
  const at = entry.unrefreshableAt;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * Issue #6162 (R7): the login-death producer. For each local entry whose login
 * died with a trusted death time it creates ONE `account-unrefreshable`
 * notification (`context.source: "sign-in-died"`) per (account, node, death),
 * de-duplicated by one store row per account holding the death time it was
 * last notified for: it notifies when there is no row or the row's death is
 * older, and only while the death is at most
 * {@link SIGN_IN_DEATH_NOTIFY_MAX_AGE_MS} old. So a restart or a repeated tick
 * never notifies twice, and a re-login that dies again notifies once more. The
 * per-session refusal rows (`accountUnrefreshableNotification`) are separate and
 * unchanged.
 *
 * Order (the #6161 deadline producer's): notify, then record, and record only
 * when the returned row persisted (an `ephemeral` row is never recorded). A
 * per-process record of the last death attempted per account backs the store
 * up, so a store that keeps failing costs at most one attempt per death per
 * process.
 *
 * Always `mirror: false`: the kind's severity is `error`, so the service would
 * otherwise mirror it into `error_logs`, a second row per death (M-11). Log
 * lines carry the uuid prefix only; titles carry the node, never an email. One
 * push per tick after the rows persist, gated on the device by the kind's
 * `accountUnrefreshable` toggle (`data.type: "account-unrefreshable"`), deep
 * linking to the re-login of that account on that node, or to Provider Accounts
 * when several died. Never throws.
 */
export class SignInDeathAlertService {
  private readonly deps: SignInDeathAlertDeps;
  /** The last death attempted per account in this process. */
  private readonly attempted = new Map<string, SignInDeathAlertRow>();

  constructor(deps: SignInDeathAlertDeps) {
    this.deps = deps;
  }

  /** Returns how many notifications persisted this tick. */
  async checkAndNotify(
    inputs: SignInDeathAlertInput[],
    nowMs: number
  ): Promise<number> {
    const persisted: Array<{ input: SignInDeathAlertInput; title: string }> =
      [];
    for (const input of inputs) {
      try {
        const title = this.checkOne(input, nowMs);
        if (title) persisted.push({ input, title });
      } catch (err) {
        this.log(
          `[sign-in-death] check failed for ${input.entry.accountUuid.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (persisted.length > 0) await this.sendPush(persisted, nowMs);
    return persisted.length;
  }

  /** The persisted notification's title, or null when nothing persisted. */
  private checkOne(input: SignInDeathAlertInput, nowMs: number): string | null {
    const { entry } = input;
    const uuid = entry.accountUuid;
    const diedAt = trustedDeathTime(entry);
    if (diedAt === null) return null;
    let row: SignInDeathAlertRow | null = null;
    try {
      row = this.deps.store.get(uuid);
    } catch (err) {
      this.log(
        `[sign-in-death] store read failed for ${uuid.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const memo = this.attempted.get(uuid) ?? null;
    const last =
      memo !== null && (row === null || memo.diedAt > row.diedAt) ? memo : row;
    if (last !== null && last.diedAt >= diedAt) return null;
    if (nowMs - diedAt > SIGN_IN_DEATH_NOTIFY_MAX_AGE_MS) {
      // Shown on the page, not pushed. Remember it so the line logs once.
      if (memo?.diedAt !== diedAt) {
        this.attempted.set(uuid, { diedAt, alertedAt: nowMs });
        this.log(
          `[sign-in-death] ${uuid.slice(0, 8)} on ${input.nodeId}: died ${new Date(diedAt).toISOString()}, over 24 h ago at first sight; not notified`
        );
      }
      return null;
    }

    const notification = signInDiedNotification({
      accountUuid: uuid,
      nodeId: input.nodeId,
      nodeLabel: input.nodeLabel,
      diedAt,
    });
    this.attempted.set(uuid, { diedAt, alertedAt: nowMs });
    const stored = this.deps.notify({
      ...notification,
      namespace: this.deps.namespace,
      mirror: false,
    });
    if (!stored || stored.ephemeral === true) {
      this.log(
        `[sign-in-death] ${uuid.slice(0, 8)}: notification not persisted; not recorded`
      );
      return null;
    }
    try {
      this.deps.store.recordAlerted(uuid, diedAt, nowMs);
    } catch (err) {
      this.log(
        `[sign-in-death] record failed for ${uuid.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    this.log(
      `[sign-in-death] notified ${uuid.slice(0, 8)} on ${input.nodeId} (died ${new Date(diedAt).toISOString()})`
    );
    return notification.title;
  }

  /** One push per tick: the death itself, or a count when several died. */
  private async sendPush(
    rows: Array<{ input: SignInDeathAlertInput; title: string }>,
    nowMs: number
  ): Promise<void> {
    const push = this.deps.push;
    if (!push) return;
    const first = rows[0]!;
    const payload: PushPayload =
      rows.length === 1
        ? {
            title: first.title,
            body: "A login stopped refreshing. Tap to sign in again on that node.",
            tag: `sign-in-died-${first.input.nodeId}-${nowMs}`,
            data: {
              type: "account-unrefreshable",
              url: reloginUrl(
                first.input.nodeId,
                first.input.entry.accountUuid
              ),
            },
          }
        : {
            title: `${rows.length} logins need a re-login on ${first.input.nodeLabel}`,
            body: "Open Provider Accounts to sign in again.",
            tag: `sign-in-died-${first.input.nodeId}-${nowMs}`,
            data: {
              type: "account-unrefreshable",
              url: "/settings/account-usage",
            },
          };
    try {
      await push(this.deps.namespace, payload);
    } catch (err) {
      // Logged, never retried: the inbox row and the page still carry it.
      this.log(
        `[sign-in-death] push failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private log(line: string): void {
    (this.deps.log ?? console.log)(line);
  }
}
