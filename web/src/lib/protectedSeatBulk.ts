// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The bulk sites' one helper for protected sessions (#7405 PR-2, Task 19;
 * OD6, N11). Every bulk site ("Disconnect all" in the project header and the
 * connect popover, "Delete disconnected", Select mode, FanOut's "disconnect
 * others" and the delete cascade) leaves a protected row out BEFORE it sends
 * and before any optimistic row removal, names the left-out seats in its
 * existing confirm, and names any seat the server refused anyway (a flag set
 * after the list was read) in its result. A bulk tap never opens the
 * per-seat confirm: the looping sites archive through
 * {@link archiveLeavingProtected}, so a refusal comes back to the site as a
 * named failure.
 */
import { isProtectedSeat } from "@hapi/protocol";
import { ApiError, type ApiClient } from "@/api/client";

/** A row as the helper reads it: its id, its flag and its name. */
export type ProtectedBulkRow = {
  id: string;
  protectedSeat?: boolean | null;
  metadata?: { name?: string | null } | null;
};

/** The rows a bulk site sends, and the protected rows it leaves out. */
export function splitProtected<T extends ProtectedBulkRow>(
  rows: readonly T[]
): { send: T[]; skipped: T[] } {
  const send: T[] = [];
  const skipped: T[] = [];
  for (const row of rows) (isProtectedSeat(row) ? skipped : send).push(row);
  return { send, skipped };
}

function rowName(row: ProtectedBulkRow): string {
  const name = row.metadata?.name;
  return typeof name === "string" && name.trim() ? name : row.id.slice(0, 8);
}

/**
 * The line a bulk confirm shows for the rows it leaves out:
 * `1 protected session left out: "Lead PM".`, naming two and then "+N";
 * null when none was left out.
 */
export function protectedSkipNote(
  skipped: readonly ProtectedBulkRow[]
): string | null {
  if (skipped.length === 0) return null;
  const named = skipped
    .slice(0, 2)
    .map(row => `"${rowName(row)}"`)
    .join(", ");
  const more = skipped.length > 2 ? ` +${skipped.length - 2}` : "";
  const noun =
    skipped.length === 1 ? "protected session" : "protected sessions";
  return `${skipped.length} ${noun} left out: ${named}${more}.`;
}

/**
 * The delete cascade's line for a protected root it kept (Task 12 as
 * refreshed): the root goes only through its own delete, which asks first.
 */
export function protectedRootKeptNote(root: ProtectedBulkRow): string {
  return `"${rowName(root)}" was kept: delete it alone, with its own confirm`;
}

/** One bulk result as the sites hold it. */
export type ProtectedBulkResult = {
  id: string;
  code?: string | null;
  error?: unknown;
};

/** R7's words, as a code-less bulk item carries them. */
const R7_TEXT =
  / is a protected session: .+ needs the operator's confirm in the web app\./;
/**
 * The bulk delete's failure label for that item: R7's text from its start,
 * shortened to 60 characters (`bulkFailureLabel`), after "disconnect failed: "
 * when Select mode's delete was refused at its disconnect step.
 */
const R7_LABEL = /^(?:disconnect failed: )?".+" is a protected session: .+…$/;

function isProtectedRefusal(result: ProtectedBulkResult): boolean {
  if (result.code === "protected_seat_refused") return true;
  const { error } = result;
  if (error instanceof ApiError) return error.code === "protected_seat_refused";
  return (
    !result.code &&
    typeof error === "string" &&
    (R7_TEXT.test(error) || R7_LABEL.test(error))
  );
}

/**
 * Each failure the server refused as a protected seat, whatever the row's
 * flag (it may have been set after the list was read), as
 * `refused (protected): <name>`.
 */
export function protectedRefused(
  results: readonly ProtectedBulkResult[],
  rows: readonly ProtectedBulkRow[]
): string[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  return results.filter(isProtectedRefusal).map(result => {
    const row = byId.get(result.id);
    return `refused (protected): ${row ? rowName(row) : result.id}`;
  });
}

/**
 * The end of a bulk toast: "; skipped N protected" and each refused seat's
 * name, or "" when neither applies (an unprotected list's toast is as before).
 */
export function protectedToastSuffix(
  skippedCount: number,
  refused: readonly string[]
): string {
  const parts: string[] = [];
  if (skippedCount > 0) parts.push(`skipped ${skippedCount} protected`);
  if (refused.length > 0) parts.push(refused.join(", "));
  return parts.map(part => `; ${part}`).join("");
}

/**
 * The looping sites' archive: a protected seat's refusal throws back to the
 * site, never opening the per-seat confirm (one habitual tap must not
 * disconnect the Lead PM).
 */
export function archiveLeavingProtected(
  api: ApiClient,
  sessionId: string
): Promise<void> {
  return api.archiveSession(sessionId, undefined, { protectedPrompt: false });
}
