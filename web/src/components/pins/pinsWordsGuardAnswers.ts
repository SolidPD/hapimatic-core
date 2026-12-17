// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #6994 (PR-C): how the words guard reads a node's answers, moved unchanged
 * from usePinsWordsGuard.ts (round 23) to keep that file under its line cap.
 */
import type { Pin, PinMutationResponse } from "@hapi/protocol";
import { ApiError } from "@/api/client";

export function isPinFor(value: unknown, key: string): value is Pin {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { key?: unknown }).key === key &&
    typeof (value as { status?: unknown }).status === "string"
  );
}

/**
 * Round 6 (ilv-F3): the pin ID of the newer pin that superseded this one, while
 * the closure counts (`countedClosure`, copied: the guard stays Zod-free).
 */
export function supersededBy(pin: Pin): string | undefined {
  const closure = pin.closure;
  return pin.status === "withdrawn" &&
    !pin.reopenedAt &&
    closure?.how === "superseded" &&
    typeof closure.ref === "string"
    ? closure.ref
    : undefined;
}

export function refusedFor(error: unknown, code: string): boolean {
  return (
    error instanceof ApiError && error.status === 409 && error.code === code
  );
}

/** The answered pin's status, when the node's answer names one. */
export function answerStatus(res: PinMutationResponse): string | undefined {
  const status = (res as { pin?: { status?: unknown } } | undefined)?.pin
    ?.status;
  return typeof status === "string" ? status : undefined;
}

/**
 * Round 7 (A1, W1): the open pins re-asking a pin that its off reached
 * (`reAsks`; closed pins in round 7, any pin since round 8), with the running
 * time each had, read loosely: the guard stays Zod-free, and a node without
 * round 7 names none.
 */
export function reAsksOf(
  res: PinMutationResponse
): Array<{ key: string; at?: number; revision?: number }> {
  const list = (res as { reAsks?: unknown } | undefined)?.reAsks;
  if (!Array.isArray(list)) return [];
  const out: Array<{ key: string; at?: number; revision?: number }> = [];
  for (const item of list as Array<Record<string, unknown> | null>) {
    if (typeof item?.key !== "string") continue;
    const at =
      typeof item.replacedDeadlineAt === "string"
        ? Date.parse(item.replacedDeadlineAt)
        : NaN;
    const revision = item.revision;
    out.push({
      key: item.key,
      ...(Number.isFinite(at) ? { at } : {}),
      ...(typeof revision === "number" && Number.isFinite(revision)
        ? { revision }
        : {}),
    });
  }
  return out;
}

/** The pin's revision in a node's answer, when it names one. */
export function answerRevision(res: PinMutationResponse): number | undefined {
  const revision = (res as { pin?: { revision?: unknown } } | undefined)?.pin
    ?.revision;
  return typeof revision === "number" && Number.isFinite(revision)
    ? revision
    : undefined;
}
