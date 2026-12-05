// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { utf8ByteLength } from "./throughput";

/**
 * Hapimatic's own release notes (issue #6215).
 *
 * This file is the SINGLE SOURCE OF TRUTH for both shapes the notes take, the
 * same one-owner rule `harnessChangelog.ts` states for the harness changelog:
 *
 *   1. `MarkerReleaseNotesSchema`: the publisher contract. The update
 *      publisher (`scripts/push-update-to-vms.sh`) writes this object under the
 *      `releaseNotes` key of the update bucket's `marker.json`; each VM's updater
 *      copies the marker key for key into its local `staged-update/marker.json`,
 *      where the server reads it. camelCase, like the rest of the marker, with
 *      `.passthrough()` because it comes from outside the server. The
 *      publisher validates its output against the same limits with `jq -e`
 *      (keep the two in step).
 *
 *   2. `HapimaticReleaseNotesSchema`: the wire type of the JWT-authenticated
 *      `GET /api/update-notes` route. snake_case on the wire, like
 *      `ChangelogSpan`, with `.passthrough()` so a later field does not break an
 *      older client.
 *
 * The notes never decide whether an update is available: the server reads the
 * marker's availability fields apart from this object, and an absent,
 * malformed or oversized notes object only changes what the notes route says.
 *
 * ── Reason taxonomy (wire `reason`) ──
 *   "ok"                — the marker carried valid notes; `versions` holds the
 *                         selected entries (it may be empty, e.g. a downgrade
 *                         marker, in which case `releases_url` is the fallback).
 *   "no-marker"         — no local marker exists (no check has staged one yet).
 *   "marker-unreadable" — a marker file exists but cannot be read as a marker
 *                         (empty, cut off by the updater's non-atomic write,
 *                         unparsable). Not the same as "no-marker".
 *   "no-notes"          — the marker carries no `releaseNotes` key.
 *   "invalid-notes"     — the marker's `releaseNotes` fails the publisher
 *                         contract below.
 */

/** The `schemaVersion` the publisher writes. */
export const RELEASE_NOTES_SCHEMA_VERSION = 1;

/** Most releases one marker carries. */
export const RELEASE_NOTES_MAX_ENTRIES = 20;

/** Largest release body, in UTF-8 bytes (not UTF-16 code units). */
export const RELEASE_NOTES_MAX_BODY_BYTES = 12_288;

/** Largest whole `marker.json` the publisher writes once notes are merged in. */
export const RELEASE_NOTES_MAX_MARKER_BYTES = 131_072;

/** A bare semver release version: no `v` prefix, no pre-release suffix. */
export const RELEASE_NOTES_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

const ReleaseVersionSchema = z.string().regex(RELEASE_NOTES_VERSION_PATTERN, {
  message: "version must be a bare semver such as 1.5.33",
});

/** One release as the publisher writes it into the marker. */
export const MarkerReleaseNoteEntrySchema = z
  .object({
    version: ReleaseVersionSchema,
    publishedAt: z.string(),
    body: z
      .string()
      .refine(body => utf8ByteLength(body) <= RELEASE_NOTES_MAX_BODY_BYTES, {
        message: `body exceeds ${RELEASE_NOTES_MAX_BODY_BYTES} UTF-8 bytes`,
      }),
  })
  .passthrough();

export type MarkerReleaseNoteEntry = z.infer<
  typeof MarkerReleaseNoteEntrySchema
>;

/** The marker's `releaseNotes` object (the publisher contract). */
export const MarkerReleaseNotesSchema = z
  .object({
    schemaVersion: z.literal(RELEASE_NOTES_SCHEMA_VERSION),
    /** The newest release older than every entry, when the list stops short
     *  of the full history; null only when the list reaches the first
     *  release. */
    coversSince: ReleaseVersionSchema.nullable(),
    entries: z
      .array(MarkerReleaseNoteEntrySchema)
      .max(RELEASE_NOTES_MAX_ENTRIES),
  })
  .passthrough();

export type MarkerReleaseNotes = z.infer<typeof MarkerReleaseNotesSchema>;

export const HapimaticReleaseNotesReasonSchema = z.enum([
  "ok",
  "no-marker",
  "marker-unreadable",
  "no-notes",
  "invalid-notes",
]);

export type HapimaticReleaseNotesReason = z.infer<
  typeof HapimaticReleaseNotesReasonSchema
>;

/** One release on the wire. */
export const HapimaticReleaseNoteVersionSchema = z
  .object({
    version: z.string(),
    published_at: z.string(),
    body: z.string(),
  })
  .passthrough();

export type HapimaticReleaseNoteVersion = z.infer<
  typeof HapimaticReleaseNoteVersionSchema
>;

/** The `GET /api/update-notes` response (the wire type). */
export const HapimaticReleaseNotesSchema = z
  .object({
    /** Whether valid notes are being served, as `ChangelogSpan.available`
     *  means for the harness changelog: true for every "ok" response, even
     *  when the selection is empty (up to date, or a downgrade marker), and
     *  false for every degraded reason. */
    available: z.boolean(),
    /** The running server's version. */
    installed: z.string(),
    /** The marker's version, or `installed` when no readable marker exists. */
    latest: z.string(),
    /** Whether an update is available, computed apart from the notes. */
    update_available: z.boolean(),
    /** Whether this node has an update channel (its updater script exists). */
    update_channel: z.boolean(),
    /** The releases in (installed, latest], newest first; the installed
     *  version's own entry when installed == latest. */
    versions: z.array(HapimaticReleaseNoteVersionSchema),
    /** True when the marker's notes stop short of the installed version, so
     *  `versions` may miss releases. */
    truncated: z.boolean(),
    reason: HapimaticReleaseNotesReasonSchema,
    /** The public releases page, the fallback whenever `versions` is empty or
     *  incomplete; null when this build names no public core repository. */
    releases_url: z.string().nullable(),
  })
  .passthrough();

export type HapimaticReleaseNotes = z.infer<typeof HapimaticReleaseNotesSchema>;
