// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The commit's second look (#8050). A review is up to 30 minutes old when its import runs.
 * So the commit looks again, under its lock and before its first copy, and leaves alone what
 * changed since: an Overwrite was given for the older content, or nobody was asked at all.
 *
 * The plan is never changed here: a commit that was undone whole may run again, and then
 * compares with the same review.
 */
import { relative } from "node:path";
import type { Omission } from "@hapi/protocol/porter";
import {
  classifyConflict,
  existingFileHash,
  hashContent,
  stableStringify,
  type Conflict,
} from "./conflictDetection";
import type { ImportPlan, PlannedFileItem } from "./importArchive";

const CHANGED_SINCE_REVIEW =
  "not imported: it was made or changed after the review, so it was left as it is; " +
  "to decide about it, review the archive again";

/** The Overwrites that still count, and a "Not imported" row for each thing left alone. */
export interface SecondLook {
  overwrite: Set<string>;
  leftAlone: Omission[];
}

/** Leave `now` alone when it is neither what the review saw nor what the archive brings. */
function judge(
  look: SecondLook,
  seen: Conflict | null | undefined,
  now: Conflict | null,
  surface: string
): void {
  if (now?.kind !== "differs" || now.existingHash === seen?.existingHash)
    return;
  look.overwrite.delete(now.destPath);
  look.leftAlone.push({ surface, reason: CHANGED_SINCE_REVIEW });
}

/** The settings keys that the import would put its own value over. */
export function lookAtSettings(
  reviewed: readonly Conflict[],
  settingsNow: readonly Conflict[],
  look: SecondLook
): void {
  const byKey = new Map(reviewed.map(c => [c.destPath, c]));
  for (const now of settingsNow) {
    const seen = byKey.get(now.destPath);
    // Kept at the review: it stays as it is, and that is no news.
    if (seen?.kind === "differs" && !look.overwrite.has(now.destPath)) continue;
    const key = now.destPath.slice(now.destPath.lastIndexOf("#") + 1);
    judge(look, seen, now, `settings.json key ${key}`);
  }
}

const hashOf = (value: unknown): string => hashContent(stableStringify(value));

/** The archive's MCP servers, as they stand in the host's file. */
export function lookAtServers(
  plan: Pick<ImportPlan, "mcpItems" | "mcpServers">,
  isLeftOut: (name: string) => boolean,
  hostNow: Record<string, unknown>,
  look: SecondLook
): void {
  const reviewed = new Map(plan.mcpServers.map(s => [s.name, s.conflict]));
  for (const { name, config } of plan.mcpItems) {
    const seen = reviewed.get(name);
    // Kept at the review: no news. The merge itself keeps a server that differs (./mcpImport).
    if (seen?.kind === "differs" && !look.overwrite.has(name)) continue;
    if (isLeftOut(name) || hostNow[name] === undefined) continue; // gone: nothing to lose
    const now = classifyConflict(name, hashOf(config), hashOf(hostNow[name]));
    judge(look, seen, now, `MCP server ${name}`);
  }
}

/** The review's conflicts, with today's for each file that the commit would write. */
export async function lookAtFiles(
  plan: Pick<ImportPlan, "claudeDir" | "files" | "fileConflicts">,
  isLeftOut: (item: PlannedFileItem) => boolean,
  look: SecondLook
): Promise<Map<string, Conflict>> {
  const conflicts = new Map(plan.fileConflicts.map(c => [c.destPath, c]));
  for (const item of plan.files) {
    const { destPath } = item;
    const seen = conflicts.get(destPath);
    const wouldWrite =
      !seen || (seen.kind === "differs" && look.overwrite.has(destPath));
    if (!wouldWrite || isLeftOut(item)) continue;
    // The review read every destination or stopped: one that cannot be read now has changed.
    const hash = await existingFileHash(destPath).catch(() => "unreadable");
    const now = classifyConflict(destPath, item.incomingHash, hash);
    if (!now) continue; // gone: nothing to lose, written as chosen
    conflicts.set(destPath, now);
    judge(look, seen, now, `file ${relative(plan.claudeDir, destPath)}`);
  }
  return conflicts;
}
