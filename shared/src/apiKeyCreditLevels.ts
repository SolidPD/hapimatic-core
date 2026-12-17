// SPDX-License-Identifier: AGPL-3.0-only
import type { ApiKeyBudgetStatus } from "./schemas";

/**
 * API key credit levels, shared by the key card's meter (web) and the
 * low-credit notice (server, issue #6978 Task 9), so the meter's colour and
 * the notice can never disagree. The server computes the estimate
 * (`budgetStatus`); these turn it into a fraction, a colour and a level.
 */

/** At or above this share of the period's start balance the meter is mint. */
export const API_KEY_CREDIT_AMBER_FRACTION = 0.3;

/** At or above this share (and under amber) the meter is amber; below it, red. */
export const API_KEY_CREDIT_RED_FRACTION = 0.1;

/** Share of the period's starting balance still left, clamped to [0, 1]. */
export function budgetFraction(
  status: Pick<ApiKeyBudgetStatus, "remainingUsd" | "periodStartBalanceUsd">
): number {
  if (!(status.periodStartBalanceUsd > 0)) return 0;
  return Math.min(
    1,
    Math.max(0, status.remainingUsd / status.periodStartBalanceUsd)
  );
}

export type BudgetLevel = "mint" | "amber" | "red";

/** The meter colour: 30 % and up is healthy, under 10 % is nearly gone. */
export function budgetLevel(fraction: number): BudgetLevel {
  if (fraction >= API_KEY_CREDIT_AMBER_FRACTION) return "mint";
  if (fraction >= API_KEY_CREDIT_RED_FRACTION) return "amber";
  return "red";
}

/** The low-credit notice's levels: the meter's amber and red. */
export type ApiKeyCreditLowLevel = "low-30" | "low-10";

/**
 * The notice's level for an estimate, from the meter's own colour (amber →
 * `low-30`, red → `low-10`, mint → null). Null when there is no reading: a start
 * balance of 0 or less (the meter shows red there, the notice sends nothing,
 * #6978 R-18) or a value that is not a number.
 */
export function apiKeyCreditLowLevel(
  remainingUsd: number,
  periodStartBalanceUsd: number
): ApiKeyCreditLowLevel | null {
  if (!Number.isFinite(remainingUsd) || !Number.isFinite(periodStartBalanceUsd))
    return null;
  if (periodStartBalanceUsd <= 0) return null;
  const level = budgetLevel(
    budgetFraction({ remainingUsd, periodStartBalanceUsd })
  );
  if (level === "amber") return "low-30";
  if (level === "red") return "low-10";
  return null;
}

/** "$71.20"; a negative estimate reads "-$2.25". */
export function formatUsd(usd: number): string {
  const sign = usd < 0 ? "-" : "";
  return `${sign}$${Math.abs(usd).toFixed(2)}`;
}
