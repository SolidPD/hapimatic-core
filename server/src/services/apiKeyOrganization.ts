// SPDX-License-Identifier: AGPL-3.0-only
import {
  ApiKeyOrganizationChangeSchema,
  ApiKeyOrganizationIdSchema,
  ApiKeyOrganizationSchema,
  ApiKeyReplacedOrganizationSchema,
  type ApiKeyOrganization,
  type ApiKeyOrganizationChange,
  type ApiKeyReplacedOrganization,
  type RedactedApiKeyOrganization,
  type StoredApiKey,
} from "@hapi/protocol/schemas";
import type { z } from "zod";

/**
 * The organization rules of a stored API key (issue #6790). Pure functions: no
 * I/O, no clock, no logging. An organization or workspace ID is non-secret but
 * never logged, so nothing here writes a line anywhere.
 *
 * Anthropic answers every authenticated request with `anthropic-organization-id`
 * (and `anthropic-workspace-id`) headers. The validation probe reads them
 * ({@link readAnthropicOrganization}), the writers merge the report into the
 * stored entry ({@link withOrganizationReport}), a default add that replaces an
 * entry carries its state ({@link carryIntoReplacement}), and the route's
 * redaction, `toRedactedApiKey`, builds the client view through
 * {@link redactOrganization}.
 *
 * Every stored value is re-checked with `safeParse` before it is read: a
 * malformed one (a hand edit) counts as absent. No writer creates a `null`:
 * a write with no accepted report keeps the entry as stored, malformed field
 * included, and the next accepted report drops it.
 */

/** What one provider answer reported. Both fields absent: no new information. */
export interface OrganizationReport {
  organizationId?: string;
  workspaceId?: string;
}

/** The parsed value, or undefined when it is absent or malformed. */
function parsed<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  if (value === undefined) return undefined;
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

/** A header value, when it passes the ID rule; otherwise undefined. */
function acceptedId(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return ApiKeyOrganizationIdSchema.safeParse(value).success
    ? value
    : undefined;
}

/**
 * Read the organization and workspace IDs from one Anthropic answer's headers,
 * whatever its status. A value that fails the ID rule (a repeated header joins
 * as `"a, b"`, a control character, over 128 characters) is ignored; a
 * workspace ID without an accepted organization ID is ignored too.
 */
export function readAnthropicOrganization(
  headers: Headers
): OrganizationReport {
  const organizationId = acceptedId(headers.get("anthropic-organization-id"));
  if (organizationId === undefined) return {};
  const workspaceId = acceptedId(headers.get("anthropic-workspace-id"));
  return workspaceId === undefined
    ? { organizationId }
    : { organizationId, workspaceId };
}

/**
 * Merge one report into a stored entry. Returns `entry` itself when the key is
 * not Anthropic's or the report has no organization ID: an answer without the
 * header never erases or changes a stored field.
 *
 * Otherwise `organization` becomes the reported one, confirmed at `nowIso`; the
 * workspace is the reported one, or the stored one when the organization is
 * unchanged. The mismatch signal `organizationChange`:
 * - an unresolved change is kept as is (its FIRST `previousId`), and removed
 *   when the report equals that `previousId`;
 * - with none, a report that differs from the baseline (the stored
 *   organization, else the replaced key's) records one. `changedAt` is now
 *   against a stored organization, or the replacement time against a carried
 *   one.
 * `replacedKeyOrganization` is always removed: the key has now reported.
 */
export function withOrganizationReport(
  entry: StoredApiKey,
  report: OrganizationReport,
  nowIso: string
): StoredApiKey {
  if (entry.provider !== "anthropic") return entry;
  const id = acceptedId(report.organizationId);
  if (id === undefined) return entry;

  const current = parsed(ApiKeyOrganizationSchema, entry.organization);
  const carried = parsed(
    ApiKeyReplacedOrganizationSchema,
    entry.replacedKeyOrganization
  );
  const change = parsed(
    ApiKeyOrganizationChangeSchema,
    entry.organizationChange
  );

  const workspaceId =
    acceptedId(report.workspaceId) ??
    (current?.id === id ? current.workspaceId : undefined);
  const organization: ApiKeyOrganization = {
    id,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    confirmedAt: nowIso,
  };

  let nextChange: ApiKeyOrganizationChange | undefined;
  if (change) {
    nextChange = id === change.previousId ? undefined : change;
  } else if (current) {
    if (current.id !== id) {
      nextChange = { previousId: current.id, changedAt: nowIso };
    }
  } else if (carried && carried.id !== id) {
    nextChange = { previousId: carried.id, changedAt: carried.replacedAt };
  }

  const {
    organization: _organization,
    organizationChange: _organizationChange,
    replacedKeyOrganization: _replacedKeyOrganization,
    ...rest
  } = entry;
  return {
    ...rest,
    organization,
    ...(nextChange ? { organizationChange: nextChange } : {}),
  };
}

/**
 * Build the entry a default (upsert) add writes in place of `target`. The
 * replaced key's organization becomes the new entry's baseline
 * (`replacedKeyOrganization`, or the target's own carried one when it never
 * reported), and an unresolved `organizationChange` is carried over. When the
 * target holds the same secret, its organization is carried as is: the same
 * key belongs to the same organization.
 */
export function carryIntoReplacement(
  target: StoredApiKey,
  replacement: StoredApiKey,
  nowIso: string
): StoredApiKey {
  const organization = parsed(ApiKeyOrganizationSchema, target.organization);
  const carried = parsed(
    ApiKeyReplacedOrganizationSchema,
    target.replacedKeyOrganization
  );
  const change = parsed(
    ApiKeyOrganizationChangeSchema,
    target.organizationChange
  );
  const replaced: ApiKeyReplacedOrganization | undefined = organization
    ? { id: organization.id, replacedAt: nowIso }
    : carried;
  const sameKey = target.key.trim() === replacement.key.trim();
  return {
    ...replacement,
    ...(sameKey && organization ? { organization } : {}),
    ...(change ? { organizationChange: change } : {}),
    ...(replaced ? { replacedKeyOrganization: replaced } : {}),
  };
}

/**
 * The organization view a client sees, built field by field. `mismatchSince`
 * is the unresolved change's `changedAt`; `previousId` and the replaced key's
 * organization never leave the node. Undefined when the key has no readable
 * organization, so a carried change alone redacts to nothing.
 */
export function redactOrganization(
  entry: StoredApiKey
): RedactedApiKeyOrganization | undefined {
  const organization = parsed(ApiKeyOrganizationSchema, entry.organization);
  if (!organization) return undefined;
  const change = parsed(
    ApiKeyOrganizationChangeSchema,
    entry.organizationChange
  );
  return {
    id: organization.id,
    ...(organization.workspaceId !== undefined
      ? { workspaceId: organization.workspaceId }
      : {}),
    confirmedAt: organization.confirmedAt,
    ...(change ? { mismatchSince: change.changedAt } : {}),
  };
}
