// SPDX-License-Identifier: AGPL-3.0-only
/**
 * SessionCredentialRow (#7282): the Session Configuration modal's Account row
 * for a session whose account cannot be switched there. That is every
 * non-Claude flavor today (the server refuses a non-Anthropic account target,
 * server/src/sync/accountRestart.ts); #3962 PR-2 adds the Codex switch.
 *
 * Read-only by design: a plain field, never a button, with no chevron, no
 * hover state and no click handler, so tapping it opens nothing.
 *
 * What it names, in order:
 * 1. A session whose binding came from its bound OpenAI record (a Codex
 *    spawn, cli/src/daemon/sessionSpawnerHelpers.ts) names that record as the
 *    Accounts page does: the operator's nickname, else the record's label,
 *    with its email when one is recorded.
 * 2. Otherwise the binding's own text, the same text the session header's
 *    auth-binding badge shows (`describeAuthBinding`).
 * 3. With neither, "No account recorded".
 *
 * Labels only, by construction: `AuthBinding` and the redacted account record
 * carry no key material.
 */
import type { AccountMonogram, AuthBinding } from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { AccountChip } from "@/components/session/AccountChip";
import { describeAuthBinding } from "@/components/session/SessionAuthBindingBadge";
import {
  type AccountLabelSource,
  useAccountLabelsByUuid,
} from "@/hooks/queries/useAccountLabels";

export type SessionCredentialInput = {
  metadata?: {
    flavor?: string | null;
    accountUuid?: string;
    authBinding?: AuthBinding;
  } | null;
};

export type SessionCredential =
  | {
      source: "record";
      name: string;
      secondary?: string;
      email: string;
      colorSeed: string;
      monogram?: AccountMonogram;
      title: string;
    }
  | { source: "binding"; text: string; title: string }
  | { source: "none"; text: string; title: string };

const EMPTY_LABELS = new Map<string, AccountLabelSource>();

/**
 * True when the bound record can name the session's credential: only a Codex
 * session's OpenAI binding is derived from the bound record itself
 * (cli/src/daemon/sessionSpawnerHelpers.ts, the codex bound arm). A Gemini key
 * may come from an unbound vault entry, and an OpenCode session keeps whatever
 * uuid its caller pinned while it bills its own vault key, even when routed
 * natively to OpenAI (an "openai" api-key binding), so their records are never
 * read here.
 */
export function credentialLookupEnabled(
  input: SessionCredentialInput
): boolean {
  const meta = input.metadata;
  return (
    meta?.flavor === "codex" &&
    meta.authBinding?.providerId === "openai" &&
    Boolean(meta.accountUuid?.trim())
  );
}

/** The record login kind each binding kind comes from (null: none). */
function authModeForKind(kind: AuthBinding["kind"]): string | null {
  if (kind === "subscription-account") return "chatgpt";
  if (kind === "api-key") return "api-key";
  return null;
}

/** The hover title for a row that shows the binding's text. */
function bindingTitle(binding: AuthBinding, text: string): string {
  switch (binding.kind) {
    case "subscription-account":
      return `${text}: the sign-in this session runs on. It cannot be changed here.`;
    case "api-key":
      return `${text}: the API key this session runs on (the key itself is never shown). It cannot be changed here.`;
    case "gateway-key":
      return `${text}: the OpenRouter key this session runs on (the key itself is never shown). It cannot be changed here.`;
    case "inherited":
    default:
      return "Host default: this session runs on its node's own credentials. It cannot be changed here.";
  }
}

export function resolveSessionCredential(
  input: SessionCredentialInput,
  labels: Map<string, AccountLabelSource>
): SessionCredential {
  const binding = input.metadata?.authBinding;
  const flavor = input.metadata?.flavor ?? null;
  const uuid = input.metadata?.accountUuid?.trim();

  if (binding && uuid && credentialLookupEnabled(input)) {
    const rec = labels.get(uuid);
    const kindMode = authModeForKind(binding.kind);
    const modeMatches =
      rec?.authMode === undefined || rec.authMode === kindMode;
    if (rec?.provider === "openai" && modeMatches) {
      const nickname = rec.nickname?.trim();
      const displayName = rec.displayName?.trim();
      const name = nickname || displayName;
      if (name) {
        const email = rec.emailAddress ?? "";
        const kindPhrase =
          binding.kind === "api-key" ? "OpenAI API key" : "ChatGPT sign-in";
        return {
          source: "record",
          name,
          secondary:
            email ||
            (nickname && displayName && displayName !== name
              ? displayName
              : undefined),
          email,
          colorSeed: uuid,
          monogram: rec.monogram,
          title: `${name}: the ${kindPhrase} this session runs on. It cannot be changed here.`,
        };
      }
    }
  }

  if (binding) {
    const text = describeAuthBinding(binding, flavor).text;
    return { source: "binding", text, title: bindingTitle(binding, text) };
  }

  return {
    source: "none",
    text: "No account recorded",
    title: "This session recorded no sign-in or key when it started.",
  };
}

export function SessionCredentialRow({
  api,
  session,
}: {
  api: ApiClient | null;
  session: SessionCredentialInput;
}) {
  const enabled = credentialLookupEnabled(session);
  // Called on every render (rules of hooks); a disabled query still returns
  // cached rows, so the lookup itself is gated on `enabled` too.
  const labels = useAccountLabelsByUuid(api, enabled);
  const cred = resolveSessionCredential(
    session,
    enabled ? labels : EMPTY_LABELS
  );

  // design-system exception: a native `title`, not ui/tooltip.tsx, because
  // HoverTooltip opens a tap-to-reveal popover on touch and a tap on this row
  // must open nothing (#7282 KD4, ruled by the board-26 PM).
  return (
    <div
      data-testid="config-account-readonly"
      data-credential-source={cred.source}
      title={cred.title}
      className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-dashed border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2 text-xs text-[var(--app-fg)]"
    >
      {cred.source === "record" ? (
        <>
          {/* The chip stops at 60% only when a second text follows it; alone it
              may take the row's whole width, cut only when it truly does not fit. */}
          <span
            data-testid="config-account-readonly-chip"
            className={
              cred.secondary
                ? "flex min-w-0 max-w-[60%] shrink-0"
                : "flex min-w-0 max-w-full"
            }
          >
            <AccountChip
              email={cred.email}
              label={cred.name}
              monogram={cred.monogram}
              colorSeed={cred.colorSeed}
              nativeTitle={false}
            />
          </span>
          {cred.secondary ? (
            <span
              data-testid="config-account-readonly-secondary"
              className="min-w-0 truncate text-[var(--app-hint)]"
            >
              {cred.secondary}
            </span>
          ) : null}
        </>
      ) : (
        <span
          data-testid="config-account-readonly-value"
          className="truncate text-[var(--app-hint)]"
        >
          {cred.text}
        </span>
      )}
    </div>
  );
}
