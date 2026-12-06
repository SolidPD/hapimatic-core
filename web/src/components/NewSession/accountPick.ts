// SPDX-License-Identifier: AGPL-3.0-only
import { findUsageRowHardLock } from "@hapi/protocol";
import type { AccountUsage } from "@hapi/protocol";
import type { RedactedAccount } from "@/types/api";
import { selectOptimalAccountUuid } from "@/lib/selectOptimalAccount";

/** Issue #5879: whether a known usage row holds the account at a usage cap
 *  (the server's refusal predicate; an unread or degraded row is not locked).
 *  `modelFamily` adds that model's `weekly_scoped` window, as the server does. */
function isAccountLocked(
  usage: AccountUsage[],
  accountUuid: string,
  modelFamily: string | null
): boolean {
  return (
    findUsageRowHardLock(
      usage.find(u => u.accountUuid === accountUuid),
      { modelFamily }
    ) !== null
  );
}

/** The account the New Session form should hold in place of `accountUuid`.
 *
 *  Issue #5879: an account at a usage cap is swapped for the lowest-score free
 *  account, else the first free account that is not ended and whose probe is
 *  healthy. Issue #7130: an account whose sign-in has ended
 *  (`unrefreshable === true`, the flag the server refuses a pinned spawn on) is
 *  swapped the same way, and, failing those, for the first free account that is
 *  not ended whatever its probe says (an expired probe is a soft signal, and the
 *  server refuses only the ended flag). A live capped account is never swapped
 *  for one with an expired probe. When nothing usable exists the given account
 *  stays, so Create meets the server's refusal, which names the way out (the
 *  in-app sign-in for an ended account, the reset time for a cap). An account
 *  missing from `scopedAccounts` reads as not ended. */
export function freeAccountFor(
  accountUuid: string,
  scopedAccounts: RedactedAccount[],
  usage: AccountUsage[],
  modelFamily: string | null
): string {
  const isFree = (uuid: string) => !isAccountLocked(usage, uuid, modelFamily);
  const givenEnded =
    scopedAccounts.find(a => a.accountUuid === accountUuid)?.unrefreshable ===
    true;
  if (isFree(accountUuid) && !givenEnded) return accountUuid;
  // The served score ignores a model's own weekly window, so the lowest-score
  // pick is taken from the free accounts only (the server's alternative). It
  // already leaves out an ended account.
  const optimal = selectOptimalAccountUuid(
    scopedAccounts.filter(a => isFree(a.accountUuid)),
    usage
  );
  if (optimal) return optimal;
  const live = (a: RedactedAccount) =>
    a.unrefreshable !== true && isFree(a.accountUuid);
  // Otherwise the first free account whose token is not known dead: an unread
  // row is fine (fail-open), an expired or errored one is not.
  const healthy = (uuid: string) => {
    const status = usage.find(u => u.accountUuid === uuid)?.status;
    return status === undefined || status === "ok" || status === "rate_limited";
  };
  const healthyPick = scopedAccounts.find(
    a => live(a) && healthy(a.accountUuid)
  )?.accountUuid;
  if (healthyPick) return healthyPick;
  // Only for an ended account: any free account that is not ended beats one
  // the server will refuse.
  if (givenEnded) {
    const anyLive = scopedAccounts.find(live)?.accountUuid;
    if (anyLive) return anyLive;
  }
  return accountUuid;
}
