// SPDX-License-Identifier: AGPL-3.0-only
import {
  MarkerReleaseNotesSchema,
  type HapimaticReleaseNoteVersion,
  type MarkerReleaseNotes,
} from "@hapi/protocol";
import { compareVersions } from "./compareVersions";

/**
 * Hapimatic's own release notes, read from the staged-update marker (issue
 * #6215). The update publisher writes a `releaseNotes` object into the bucket's
 * `marker.json` (contract: `shared/src/hapimaticReleaseNotes.ts`); each VM's
 * updater copies the marker key for key, so the notes reach the local marker
 * with no change to the updater script.
 *
 * These helpers never decide whether an update is available: the marker's
 * availability fields are read apart from the notes, and a malformed notes
 * object only makes the notes route say "invalid-notes".
 */

export type ParsedMarkerReleaseNotes =
  | { ok: true; notes: MarkerReleaseNotes }
  | { ok: false };

/** Validate the marker's raw `releaseNotes` value. Never throws. */
export function parseMarkerReleaseNotes(
  raw: unknown
): ParsedMarkerReleaseNotes {
  try {
    const parsed = MarkerReleaseNotesSchema.safeParse(raw);
    return parsed.success ? { ok: true, notes: parsed.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export interface SelectedReleaseNotes {
  /** Newest first, in the wire shape. */
  versions: HapimaticReleaseNoteVersion[];
  /** True when the notes stop short of the installed version. */
  truncated: boolean;
}

function toWire(
  entry: MarkerReleaseNotes["entries"][number]
): HapimaticReleaseNoteVersion {
  return {
    version: entry.version,
    published_at: entry.publishedAt,
    body: entry.body,
  };
}

/**
 * Pick the releases to show for an install at `installed` with `latest`
 * available:
 *   - installed < latest: every entry with installed < v <= latest, newest
 *     first; `truncated` when the notes begin above the installed version
 *     (installed < coversSince), so releases in between are missing.
 *   - installed == latest: the installed version's own entry, when present.
 *   - latest < installed (a downgrade marker): nothing; the route then offers
 *     the releases link.
 */
export function selectReleaseNotes(
  notes: MarkerReleaseNotes,
  installed: string,
  latest: string
): SelectedReleaseNotes {
  const order = compareVersions(installed, latest);
  if (order > 0) {
    return { versions: [], truncated: false };
  }
  if (order === 0) {
    const own = notes.entries.find(
      entry => compareVersions(entry.version, installed) === 0
    );
    return { versions: own ? [toWire(own)] : [], truncated: false };
  }
  const versions = notes.entries
    .filter(
      entry =>
        compareVersions(entry.version, installed) > 0 &&
        compareVersions(entry.version, latest) <= 0
    )
    .sort((a, b) => compareVersions(b.version, a.version))
    .map(toWire);
  const truncated =
    notes.coversSince !== null &&
    compareVersions(installed, notes.coversSince) < 0;
  return { versions, truncated };
}
