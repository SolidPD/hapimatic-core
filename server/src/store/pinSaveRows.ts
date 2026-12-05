// SPDX-License-Identifier: AGPL-3.0-only
import { PIN_SAVE_NOT_SAVED_MAX, type PinNotSavedFile } from "@hapi/protocol";
import type { PinRow } from "./pinStore";

/**
 * The Save columns of a pin row, read for `PinStore.rowToPin` (#6453, #6540).
 * Moved out of `pinStore.ts` unchanged (#6994 round 10), to keep that file
 * under the #2077 line limit.
 */

/** A Save the agent has not yet been told about (#6453). */
export function isSaveReportPending(
  row: Pick<PinRow, "saved_at" | "save_reported_at">
): boolean {
  const savedAt = row.saved_at ?? null;
  if (savedAt === null) return false;
  const reportedAt = row.save_reported_at ?? null;
  return reportedAt === null || reportedAt < savedAt;
}

/**
 * #6540 S-4: the not-saved list, read only for the Save that wrote it (its
 * `savedAt` equals `saved_at`), so a later Save by an older binary never reports
 * an earlier Save's files. Never throws: a bad row reads as no list.
 */
export function parseNotSaved(
  json: string | null | undefined,
  savedAt: number | null | undefined
): PinNotSavedFile[] | null {
  try {
    if (typeof json !== "string" || !json || typeof savedAt !== "number") {
      return null;
    }
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const { savedAt: at, files } = parsed as Record<string, unknown>;
    if (at !== savedAt || !Array.isArray(files) || files.length === 0) {
      return null;
    }
    const kept: PinNotSavedFile[] = [];
    for (const file of files as unknown[]) {
      const { path, reason } = (file ?? {}) as Record<string, unknown>;
      if (typeof path !== "string" || typeof reason !== "string") return null;
      if (kept.length < PIN_SAVE_NOT_SAVED_MAX) kept.push({ path, reason });
    }
    return kept;
  } catch {
    return null;
  }
}
