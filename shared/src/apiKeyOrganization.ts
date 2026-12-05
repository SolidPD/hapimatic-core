// SPDX-License-Identifier: AGPL-3.0-only

/**
 * API-key organizations (#6790): a credit balance belongs to an Anthropic
 * organization, not to a key, so several keys of one organization share one
 * reading. This module holds the one grouping rule the server (Sub-Issue G)
 * and the web client (Sub-Issue H) both use. It works on the redacted shapes
 * (`RedactedApiKey`, `AvailableApiKey`), which carry the organization view
 * built by the server's redaction, and it never sees a secret.
 */

/** The part of a redacted key the grouping reads. */
export interface ApiKeyWithOrganization {
  organization?: { id: string; mismatchSince?: string };
}

/** Keys of one organization, in the order they were first seen. */
export interface ApiKeyOrganizationGroup<T> {
  organizationId: string;
  keys: T[];
}

/** The result of {@link groupApiKeysByOrganization}. Every input key appears
 *  in exactly one of the three lists. */
export interface ApiKeysByOrganization<T> {
  /** One entry per organization, in first-seen order. */
  groups: Array<ApiKeyOrganizationGroup<T>>;
  /** Keys whose organization differs from their baseline (`mismatchSince`).
   *  Never grouped: which organization they belong to is Sub-Issue D's call. */
  mismatched: T[];
  /** Keys with no organization reported yet. */
  withoutOrganization: T[];
}

/**
 * Group keys by the organization Anthropic reports for them. Pure: the input
 * is not changed, and every list keeps the input order.
 */
export function groupApiKeysByOrganization<T extends ApiKeyWithOrganization>(
  keys: readonly T[]
): ApiKeysByOrganization<T> {
  const groups: Array<ApiKeyOrganizationGroup<T>> = [];
  const byId = new Map<string, ApiKeyOrganizationGroup<T>>();
  const mismatched: T[] = [];
  const withoutOrganization: T[] = [];
  for (const key of keys) {
    const organization = key.organization;
    if (!organization) {
      withoutOrganization.push(key);
      continue;
    }
    if (organization.mismatchSince !== undefined) {
      mismatched.push(key);
      continue;
    }
    let group = byId.get(organization.id);
    if (!group) {
      group = { organizationId: organization.id, keys: [] };
      byId.set(organization.id, group);
      groups.push(group);
    }
    group.keys.push(key);
  }
  return { groups, mismatched, withoutOrganization };
}
