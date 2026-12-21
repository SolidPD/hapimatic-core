// SPDX-License-Identifier: AGPL-3.0-only
import type {
  AvailableApiKey,
  AvailableApiKeysUnavailableReason,
  RedactedApiKey,
} from "@hapi/protocol/schemas";

/**
 * B3 (#1956): per-key validation status → indicator color + label.
 * 🟢 valid / 🔴 invalid / 🟠 unverified / ⚪ none.
 *
 * The ONE copy (#4568, per #4466 Task 3's contract): moved verbatim from
 * `ApiKeysSection.tsx` so the Provider API Keys list and the spawn picker's
 * "API keys" rows color a key's status identically. Add no third copy.
 */
export const API_KEY_STATUS_META: Record<
  RedactedApiKey["status"],
  { label: string; color: string }
> = {
  valid: { label: "Valid", color: "var(--status-ok)" },
  invalid: { label: "Invalid", color: "var(--status-hot)" },
  unverified: { label: "Unverified", color: "var(--status-warn)" },
  none: { label: "Not validated", color: "var(--app-hint)" },
};

/**
 * Issue #4568: the ONE rule for naming a vault key on screen — its label, else
 * its masked form. The picker row, the create-page summary and the spawn
 * preview all call this, so a key reads the same on every surface (R7).
 * Label-only by construction: the redacted view carries no key material.
 */
export function apiKeyDisplayName(
  key: Pick<RedactedApiKey, "label" | "maskedKey">
): string {
  return key.label?.trim() || key.maskedKey;
}

/**
 * Issue #5127: a key's name with its home node when it is stored on another
 * node ("Work key · RP1"), so the picker, the summary and the preview say
 * where the key lives. A key on this node reads exactly as
 * {@link apiKeyDisplayName}.
 */
export function apiKeyDisplayNameWithHome(
  key: Pick<RedactedApiKey, "label" | "maskedKey"> & {
    local?: boolean;
    homeNodeLabel?: string;
  }
): string {
  const name = apiKeyDisplayName(key);
  return key.local === false && key.homeNodeLabel
    ? `${name} · ${key.homeNodeLabel}`
    : name;
}

/**
 * Issue #6771 (F3, ruling D5): a key's name as the session's Account row will
 * read it once applied: "<label> (<home>)" for a key stored on a node other than
 * the session's owner, else the label alone. It mirrors the owner's
 * `displayIdentity` rule (`server/src/sync/switchTarget.ts`
 * `resolveSharedKeyTarget`, and the daemon's for a new session), so the row
 * does not change form at Apply. "Another node": the key's `homeNodeId` against
 * `ownerNodeId` when the owner's id is known (a session another node owns),
 * else the key's `local` flag (the list is relative to this node, the owner).
 * The picker rows keep {@link apiKeyDisplayNameWithHome}'s "·" form.
 */
export function apiKeyBindingName(
  key: Pick<
    AvailableApiKey,
    "label" | "maskedKey" | "local" | "homeNodeId" | "homeNodeLabel"
  >,
  ownerNodeId: string | null
): string {
  const name = apiKeyDisplayName(key);
  const foreign =
    ownerNodeId !== null ? key.homeNodeId !== ownerNodeId : key.local === false;
  return foreign ? `${name} (${key.homeNodeLabel})` : name;
}

/** Issue #5127: one hint line for a node whose shared keys could not be listed. */
export function sharedKeysUnavailableHint(node: {
  nodeLabel: string;
  reason: AvailableApiKeysUnavailableReason;
}): string {
  switch (node.reason) {
    case "offline":
      return `${node.nodeLabel}'s shared keys are unavailable (offline)`;
    case "unsupported":
      return `${node.nodeLabel} needs updating before its keys can be shared`;
    case "transport":
      return `${node.nodeLabel}'s keys can be shared only over Tailscale`;
    default:
      return `${node.nodeLabel}'s shared keys are unavailable`;
  }
}
