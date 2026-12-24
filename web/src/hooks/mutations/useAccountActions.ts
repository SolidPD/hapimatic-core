// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, RequestTimeoutError, type ApiClient } from "@/api/client";
import type {
  AccountLoginStartResponse,
  AccountsResponse,
  AccountUsageResponse,
  RedactedAccount,
  InVmLoginStartResponse,
  NodeActiveAccountResponse,
  SetSessionPaymentMethodRequest,
  InVmLoginCancelResponse,
  ReSignIdentityChange,
} from "@/types/api";
import type { AccountExhaustion, ProviderId } from "@hapi/protocol";
import { exhaustedLimitText, readAccountExhausted } from "@/lib/accountLimit";
import { apiErrorServerMessage } from "@/lib/apiErrorMessage";
import { queryKeys } from "@/lib/query-keys";
import { useToast } from "@/components/Toast";
import {
  cachedProtectedSeat,
  guardedProtectedChange,
  protectedConfirmArg,
} from "@/hooks/useProtectedSeatGuard";
import { reloginToastFromError } from "@/lib/reloginLink";
import {
  markActionPending,
  clearActionPending,
} from "@/lib/session-action-pending";

/**
 * Mutations backing the AccountSelectorModal (epic #1446, Sub-Issue H).
 *
 * `selectAccount` branches on scope:
 *   - per-session → `POST /api/sessions/:id/account` (Sub-Issue J #1456)
 *   - per-node    → `POST /api/nodes/:nodeId/active-account` (Sub-Issue F #1452)
 * `removeAccount` → `DELETE /api/accounts/:uuid` (Sub-Issue E #1451).
 *
 * A 409 `last_account` rejection is deliberately left to propagate so the
 * calling `ConfirmDialog` surfaces it and stays open (R7).
 *
 * Issue #6742: a session switch picked through an at-limit confirm passes
 * `forceAccount`, so the server binds the account past its 409
 * `account_exhausted` refusal. A caller that shows its own confirm for that
 * refusal (the Session Configuration modal) sets `callerConfirmsExhausted`,
 * and the hook then shows no toast for it; the rejection still reaches it.
 */
/**
 * One (account × node) removal outcome from the multi-account mutation (issue
 * #2131 — generalized from the #2054 single-account shape by tagging each result
 * with its `accountUuid` so the aggregated toast + per-account optimistic restore
 * can attribute failures correctly).
 */
export type RemoveFromNodesResult =
  | { accountUuid: string; nodeId: string; ok: true }
  | {
      accountUuid: string;
      nodeId: string;
      ok: false;
      code?: string;
      message: string;
    };

/** Variables for the multi-account, multi-node removal mutation (issue #2131). */
export type RemoveAccountsFromNodesVars = {
  /** The (account → checked nodes) pairs the user selected in the modal. */
  removals: { accountUuid: string; nodeIds: string[] }[];
  /** The currently-viewed node — drives optimistic card removal (R7). */
  currentNodeId: string | null;
  /** nodeId → label, so the partial-success toast can name nodes (R7). */
  nodeLabels?: Record<string, string>;
};

/**
 * Issue #2300 (Task 1, R1): map an account-SWITCH failure to an actionable toast
 * instead of the hardcoded generic string. Switches on the server's
 * `ApiError.code` (a code LITERAL since #2300 Task 6's parseErrorCode fix). The
 * default falls back to the server's human `error` message from the JSON body —
 * NOT `err.message`, which is the transport `HTTP <status>: <raw body>` composite.
 */
export function mapSwitchError(err: unknown): {
  message: string;
  action?: { label: string; onClick: () => void };
} {
  const code = err instanceof ApiError ? err.code : undefined;
  if (code === "account_unrefreshable") {
    // Issue #4461 (R8): name the node whose store refused and offer the re-login
    // for THAT node. A pre-#4461 peer's body carries no node — keep today's text.
    return (
      reloginToastFromError(err) ?? {
        message: "Re-login required for this account before it can be used.",
      }
    );
  }
  return { message: mapSwitchErrorText(err, code) };
}

/**
 * Issue #6742: an at-limit refusal with no confirm left to ask (the Session
 * Configuration modal closed before the server answered): the limit in the
 * shared words, then what happened and how to use the account anyway.
 */
function exhaustedToastText(exhaustion: AccountExhaustion | null): string {
  return `${exhaustedLimitText(exhaustion)} The session stays on its account; reopen Session Configuration to use it anyway.`;
}

const UNKNOWN_SWITCH_OUTCOME_TEXT =
  "The switch is taking longer than expected and may still complete. Check the session before trying again.";

/**
 * Issue #6740 (ER-7): the text for a switch whose outcome nobody knows yet — this
 * browser gave up waiting, or the hub lost the session's node after sending it the
 * switch. Null for every other error. It may still complete, so it never reads as
 * a failure: a second switch on top of the first is what "try again" would start.
 */
export function unknownSwitchOutcomeText(err: unknown): string | null {
  if (err instanceof RequestTimeoutError) return UNKNOWN_SWITCH_OUTCOME_TEXT;
  if (err instanceof ApiError && err.code === "switch_outcome_unknown") {
    return apiErrorServerMessage(err) ?? UNKNOWN_SWITCH_OUTCOME_TEXT;
  }
  return null;
}

function mapSwitchErrorText(err: unknown, code: string | undefined): string {
  const unknownOutcome = unknownSwitchOutcomeText(err);
  if (unknownOutcome) return unknownOutcome;
  switch (code) {
    case "at_capacity":
      return "This node is full — free a session (disconnect or delete one) and retry the switch.";
    case "insufficient_memory":
      return "This node is low on free memory — stop an idle session or wait for a job to finish, then retry the switch.";
    case "switch_failed_rollback_failed":
      return "Switch failed and the session is disconnected — reconnect it.";
    // Issue #4823: a key target the session cannot take (refused before any kill —
    // the session is still running on its old binding).
    case "api_key_launcher_unsupported":
      return "API-key billing requires the SDK launcher — start a new session on an API key.";
    case "api_key_local_mode_unsupported":
      return "Return the session to remote mode to switch it to an API key.";
    case "api_key_agent_unsupported":
      return "API-key billing is available for Claude Code sessions only.";
    // Issue #5879 → #6742: a rebind onto an account at its usage cap. The
    // server's own text tells an API client to send forceAccount, so a web user
    // gets the limit in the Session Configuration confirm's words instead.
    case "account_exhausted":
      return exhaustedToastText(readAccountExhausted(err)?.exhaustion ?? null);
    // Issue #6542: a key that is not found (it names where keys live and how to
    // reach one on another node) and a peer-owned session whose owner cannot take
    // a key (#6740: it names the owner) show the server's message, so
    // `api_key_not_found` and `api_key_remote_unsupported` fall through to the
    // body read below.
    default: {
      let text =
        err instanceof Error ? err.message : "Failed to switch account";
      if (err instanceof ApiError && err.body) {
        try {
          const parsed = JSON.parse(err.body) as { error?: unknown };
          if (typeof parsed.error === "string" && parsed.error) {
            text = parsed.error;
          }
        } catch {
          // Non-JSON body — fall back to the error's own message.
        }
      }
      // Issue #6742: a server sentence that tells a client to send
      // forceAccount never reaches a web user, whatever its code.
      return text.includes("forceAccount") ? exhaustedToastText(null) : text;
    }
  }
}

export function useAccountActions(
  api: ApiClient | null,
  // #3973: `nodeLabel` names the node in the per-node set-active toast.
  // #6742: `callerConfirmsExhausted` leaves a 409 account_exhausted to the caller.
  opts?: {
    sessionId?: string;
    nodeId?: string;
    nodeLabel?: string;
    // A function is read when the refusal arrives, so a caller that has
    // closed by then (it returns false) gets the toast after all.
    callerConfirmsExhausted?: boolean | (() => boolean);
  }
): {
  /** #3982: `provider` sets that provider's per-node default (node scope only);
   *  absent ⇒ the Anthropic default, byte-identical to before. #6742:
   *  `forceAccount` binds a session onto an account at its usage limit
   *  (session scope only; a node default has no headroom check). */
  selectAccount: (
    accountUuid: string,
    opts?: { provider?: ProviderId; forceAccount?: boolean }
  ) => Promise<void>;
  /** Issue #4823: switch the SESSION onto an Anthropic API key by reference (a
   *  bare vault id, or a shared key's bindingRef, #6542). Session scope only —
   *  rejects for a node-scoped instance. */
  selectApiKey: (apiKeyId: string) => Promise<void>;
  removeAccount: (accountUuid: string) => Promise<void>;
  /**
   * Multi-account, multi-node credential removal (issue #2131, generalized from
   * #2054). Fires one DELETE per (account × node) pair in parallel (non-blocking)
   * and reports partial failures via an aggregated toast. Optimistically removes
   * each targeted account's card from the accountUsage cache when the current
   * node is one of its targets (R7).
   */
  removeAccountsFromNodes: (vars: RemoveAccountsFromNodesVars) => void;
  /** True while a bulk removal is in flight — drives the modal's pending state. */
  isRemovingFromNodes: boolean;
  isPending: boolean;
} {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const sessionId = opts?.sessionId;
  const nodeId = opts?.nodeId;
  const nodeLabel = opts?.nodeLabel;
  const callerConfirmsOpt = opts?.callerConfirmsExhausted;
  const callerConfirmsExhausted = (): boolean =>
    typeof callerConfirmsOpt === "function"
      ? callerConfirmsOpt()
      : callerConfirmsOpt === true;

  const selectMutation = useMutation({
    // Issue #4823: the target is a payment method — an account (every existing
    // scope) or an Anthropic API key (session scope only: a key binds ONE
    // session, never a node default).
    mutationFn: async (
      target: SetSessionPaymentMethodRequest & { provider?: ProviderId }
    ) => {
      if (!api) {
        throw new Error("API unavailable");
      }
      if (sessionId) {
        // #7405 PR-2: inside a confirmed change, its confirm rides along.
        const confirm = protectedConfirmArg(sessionId);
        if ("apiKeyId" in target) {
          await api.setSessionPaymentMethod(sessionId, target, ...confirm);
        } else if (target.forceAccount) {
          // #6742: the operator confirmed an account at its usage limit.
          await api.setSessionPaymentMethod(
            sessionId,
            { accountUuid: target.accountUuid, forceAccount: true },
            ...confirm
          );
        } else {
          await api.setSessionAccount(
            sessionId,
            target.accountUuid,
            ...confirm
          );
        }
      } else if (nodeId) {
        if ("apiKeyId" in target) {
          throw new Error("An API key binds a session, not a node default");
        }
        // #3982: a provider sets that provider's default; the Anthropic call
        // keeps its exact 2-argument shape (R7).
        if (target.provider) {
          await api.setNodeActiveAccount(
            nodeId,
            target.accountUuid,
            target.provider
          );
        } else {
          await api.setNodeActiveAccount(nodeId, target.accountUuid);
        }
      } else {
        throw new Error("No session or node target for account selection");
      }
    },
    // Issue #1902: account SWITCH is non-blocking — the modal closes immediately,
    // and a spinner appears near the account badge (per-session scope) while the
    // switch runs in the background. Cleared on settle, or by the 90s TTL.
    onMutate: () => {
      if (sessionId) markActionPending(sessionId, "switch");
    },
    onError: (err: unknown) => {
      if (sessionId) clearActionPending(sessionId, "switch");
      // #6742: the caller asks its own at-limit confirm for this refusal.
      if (
        err instanceof ApiError &&
        err.code === "account_exhausted" &&
        callerConfirmsExhausted()
      ) {
        return;
      }
      // #6740: the unknown-outcome text is about a session; a node default that
      // timed out keeps its own.
      const { message, action } =
        !sessionId && err instanceof RequestTimeoutError
          ? { message: err.message, action: undefined }
          : mapSwitchError(err);
      showToast(message, { type: "error", action });
    },
    onSettled: () => {
      if (sessionId) clearActionPending(sessionId, "switch");
    },
    onSuccess: async (_data, target) => {
      // #7563: a machine's very first account read has no data yet, so the
      // refresh below would keep it running and take its old answer for the
      // fresh one. End it first, before the account list is read, so the old
      // account is never drawn. Only here: a refused switch must keep its read.
      if (!sessionId && nodeId) {
        await queryClient.cancelQueries({
          queryKey: queryKeys.nodeActiveAccount(nodeId),
        });
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.accounts });
      if (sessionId) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.session(sessionId),
        });
      } else if (nodeId) {
        // #3982: the 2-element key is a prefix of every per-provider key
        // (query-keys.ts), so this one call refreshes the provider defaults too.
        await queryClient.invalidateQueries({
          queryKey: queryKeys.nodeActiveAccount(nodeId),
        });
        // #3973: acknowledge the write. The node default may be an account
        // that is unrefreshable there (the server allows it), so read the
        // default under the same provider key the observing component uses
        // (AccountNodeRow, AccountSelectorModal); the Anthropic default lives under
        // the 2-element key. The invalidation above refetches it only while
        // something watches it, so an unwatched or failed read falls back to
        // the plain success toast, which is still true.
        const readProvider =
          target.provider === "anthropic" ? undefined : target.provider;
        const active = queryClient.getQueryData<NodeActiveAccountResponse>(
          queryKeys.nodeActiveAccount(nodeId, readProvider)
        )?.activeAccount;
        const where = nodeLabel ?? "the selected node";
        if (
          "accountUuid" in target &&
          active?.accountUuid === target.accountUuid &&
          active.unrefreshable === true
        ) {
          showToast(
            `Default account set for ${where} — re-login required there before new sessions can use it`,
            { type: "warning" }
          );
        } else {
          showToast(`Default account set for ${where}`, { type: "success" });
        }
      }
    },
  });

  // R6 (Sub-Issue K #1457): optimistic removal — the account row vanishes
  // immediately on confirm and is restored if the DELETE rejects. Mirrors the
  // TanStack optimistic idiom used by useSessionActions + federation overrides.
  const removeMutation = useMutation({
    mutationFn: async (accountUuid: string) => {
      if (!api) {
        throw new Error("API unavailable");
      }
      await api.deleteAccount(accountUuid);
    },
    onMutate: async (accountUuid: string) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.accounts });
      const previous = queryClient.getQueryData<AccountsResponse>(
        queryKeys.accounts
      );
      queryClient.setQueryData<AccountsResponse>(queryKeys.accounts, old =>
        old
          ? {
              accounts: old.accounts.filter(a => a.accountUuid !== accountUuid),
            }
          : old
      );
      return { previous };
    },
    onError: (_err, _accountUuid, context) => {
      // Roll the optimistic removal back. The rejection still propagates so the
      // calling dialog surfaces the error (R5 — e.g. 409 last_account).
      if (context?.previous) {
        queryClient.setQueryData(queryKeys.accounts, context.previous);
      }
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.accounts });
    },
  });

  // Issue #2131: multi-account, federation-aware credential removal for the
  // Account Usage page's bulk "Remove Accounts" flow (generalized from #2054's
  // single-account fan-out). ADDITIVE — leaves removeMutation (the modal path
  // targeting queryKeys.accounts) untouched. This one targets
  // queryKeys.accountUsage (the page's cache) and fans out one DELETE per
  // (account × node) pair the user selected.
  const removeAccountsFromNodesMutation = useMutation({
    mutationFn: async (
      vars: RemoveAccountsFromNodesVars
    ): Promise<RemoveFromNodesResult[]> => {
      if (!api) {
        throw new Error("API unavailable");
      }
      // Flatten the (account → nodes) selection into (account, node) pairs and
      // fire them all in parallel — a per-pair failure never blocks the rest.
      const pairs = vars.removals.flatMap(r =>
        r.nodeIds.map(nodeId => ({ accountUuid: r.accountUuid, nodeId }))
      );
      const settled = await Promise.allSettled(
        pairs.map(p => api.removeAccountOnNode(p.nodeId, p.accountUuid))
      );
      return pairs.map((p, i) => {
        const res = settled[i];
        if (res.status === "fulfilled") {
          return { accountUuid: p.accountUuid, nodeId: p.nodeId, ok: true };
        }
        const err = res.reason;
        return {
          accountUuid: p.accountUuid,
          nodeId: p.nodeId,
          ok: false,
          code: err instanceof ApiError ? err.code : undefined,
          message: err instanceof Error ? err.message : "Removal failed",
        };
      });
    },
    onMutate: async (vars: RemoveAccountsFromNodesVars) => {
      // R7 / D3: optimistically drop from the accountUsage cache EVERY account
      // whose removal set includes the currently-viewed node. Per-account restore
      // below if that node's removal turns out to have failed for an account.
      await queryClient.cancelQueries({ queryKey: queryKeys.accountUsage });
      const previous = queryClient.getQueryData<AccountUsageResponse>(
        queryKeys.accountUsage
      );
      const { currentNodeId } = vars;
      const optimisticUuids = new Set(
        currentNodeId != null
          ? vars.removals
              .filter(r => r.nodeIds.includes(currentNodeId))
              .map(r => r.accountUuid)
          : []
      );
      if (optimisticUuids.size > 0) {
        // #3982: spread the cached object so the sibling providerUsage[] rows
        // survive, and drop a removed provider account from it too.
        queryClient.setQueryData<AccountUsageResponse>(
          queryKeys.accountUsage,
          old =>
            old
              ? {
                  ...old,
                  usage: old.usage.filter(
                    a => !optimisticUuids.has(a.accountUuid)
                  ),
                  ...(old.providerUsage
                    ? {
                        providerUsage: old.providerUsage.filter(
                          p => !optimisticUuids.has(p.accountUuid)
                        ),
                      }
                    : {}),
                }
              : old
        );
      }
      return { previous };
    },
    onError: (_err, _vars, context) => {
      // Whole mutation threw (e.g. API unavailable) — restore + surface.
      if (context?.previous) {
        queryClient.setQueryData(queryKeys.accountUsage, context.previous);
      }
      showToast("Failed to remove accounts", { type: "error" });
    },
    onSuccess: (results, vars, context) => {
      const failed = results.filter(
        (r): r is Extract<RemoveFromNodesResult, { ok: false }> => !r.ok
      );
      if (failed.length === 0) {
        return; // clean full success — cards already gone, no toast
      }
      // R7 / OR2 (highest-value correctness surface): for each account whose
      // CURRENT-node removal failed, undo its optimistic card removal so the user
      // isn't misled into thinking its creds were removed there. Restore
      // per-account (a full snapshot restore would wrongly resurrect the accounts
      // that DID succeed on the current node); onSettled's refetch reconciles.
      const { currentNodeId } = vars;
      const currentFailedUuids = new Set(
        currentNodeId != null
          ? failed
              .filter(f => f.nodeId === currentNodeId)
              .map(f => f.accountUuid)
          : []
      );
      const previous = context?.previous;
      if (currentFailedUuids.size > 0 && previous) {
        queryClient.setQueryData<AccountUsageResponse>(
          queryKeys.accountUsage,
          old => {
            if (!old) return old;
            const present = new Set(old.usage.map(a => a.accountUuid));
            const restore = previous.usage.filter(
              a =>
                currentFailedUuids.has(a.accountUuid) &&
                !present.has(a.accountUuid)
            );
            // #3982: restore a failed provider account's providerUsage row too.
            const presentProvider = new Set(
              (old.providerUsage ?? []).map(p => p.accountUuid)
            );
            const restoreProvider = (previous.providerUsage ?? []).filter(
              p =>
                currentFailedUuids.has(p.accountUuid) &&
                !presentProvider.has(p.accountUuid)
            );
            if (restore.length === 0 && restoreProvider.length === 0) {
              return old;
            }
            return {
              ...old,
              usage: [...old.usage, ...restore],
              ...(restoreProvider.length > 0
                ? {
                    providerUsage: [
                      ...(old.providerUsage ?? []),
                      ...restoreProvider,
                    ],
                  }
                : {}),
            };
          }
        );
      }
      const label = (id: string) => vars.nodeLabels?.[id] ?? id;
      const failList = failed
        .map(
          f =>
            label(f.nodeId) +
            (f.code === "last_account" ? " (only account)" : "")
        )
        .join(", ");
      const succeeded = results.length - failed.length;
      showToast(
        succeeded > 0
          ? `Removed ${succeeded} of ${results.length} credential(s). Failed: ${failList}`
          : `Removal failed on ${failList}`,
        { type: "error" }
      );
    },
    onSettled: async () => {
      // Reconcile ground truth. This refetch reflects the deletion only because
      // the server clears the usage snapshot on delete (ruling D1); without it,
      // getCachedOrRefresh() would serve the stale TTL snapshot and the card
      // would resurrect until the next 2-min sampler tick. An account that still
      // lives on unselected nodes reappears here (D3, expected).
      // #4466: the card's node row and re-login alert read the account-health
      // query too, so refresh it as well, or a removed node keeps its pill and
      // red ring until the 60 s poll. The OpenAI section reads the auth state
      // to tell the host login from a store record, and a removal can change
      // which one a node uses.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.accountUsage }),
        queryClient.invalidateQueries({ queryKey: queryKeys.accountHealth }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.providerAuthState,
        }),
      ]);
    },
  });

  // #7405 PR-2 (Task 12, R8): a protected session's billing change asks
  // first: a switch when it runs, a stage when it has stopped. A node scope
  // is no session change and sends as before.
  const select = async (
    target: SetSessionPaymentMethodRequest & { provider?: ProviderId }
  ): Promise<void> => {
    if (!sessionId) return selectMutation.mutateAsync(target);
    const seat = cachedProtectedSeat(queryClient, sessionId);
    await guardedProtectedChange(
      { id: sessionId, protectedSeat: seat?.protectedSeat },
      seat?.active === false ? "payment-stage" : "payment-switch",
      () => selectMutation.mutateAsync(target),
      { sessionName: seat?.name ?? "" }
    );
  };

  return {
    selectAccount: (
      accountUuid: string,
      opts?: { provider?: ProviderId; forceAccount?: boolean }
    ) =>
      select({
        accountUuid,
        ...(opts?.provider ? { provider: opts.provider } : {}),
        ...(opts?.forceAccount ? { forceAccount: true } : {}),
      }),
    selectApiKey: (apiKeyId: string) => select({ apiKeyId }),
    removeAccount: removeMutation.mutateAsync,
    removeAccountsFromNodes: removeAccountsFromNodesMutation.mutate,
    isRemovingFromNodes: removeAccountsFromNodesMutation.isPending,
    isPending: selectMutation.isPending || removeMutation.isPending,
  };
}

/**
 * Issue #1720 / #2300 / #4462: rethrow a login failure as an `ApiError` whose
 * `.message` is the server's clean `error` text (not the raw `HTTP <status>:
 * <json>` transport string the wizard would otherwise print) while keeping the
 * `status`, `code` and `body`, so callers (the wizard, #4464) can branch on the
 * code — `login_session_lost`, `node_offline`, `login_outcome_unknown`, …. An
 * `ApiError` without a body (the client's own timeout answer) passes unchanged.
 */
function cleanLoginError(err: unknown): unknown {
  if (!(err instanceof ApiError) || !err.body) return err;
  let message = err.message;
  try {
    const parsed = JSON.parse(err.body) as { error?: unknown };
    if (typeof parsed.error === "string") message = parsed.error;
  } catch {
    // Non-JSON body — keep the transport-message fallback.
  }
  return new ApiError(message, err.status, err.code, err.body);
}

/**
 * Web-initiated OAuth login mutations (issue #1263), backing the Anthropic step
 * of the "+ Add" modal (`NodeLoginList`, #4464).
 * `start` requests the Anthropic authorize URL; `complete` exchanges the pasted
 * code and, on success, invalidates the account queries so the new account
 * appears. Both reject with an `ApiError` carrying the server's clean message
 * and its `code` (see {@link cleanLoginError}).
 *
 * #4462: `nodeId` stores the login on that federation node; `complete` needs no
 * node, because the token returned by `start` routes it.
 */
export function useAccountLogin(
  api: ApiClient | null,
  opts?: { nodeId?: string }
): {
  /** #6161 R19: the full answer, so the step reads `olderSiblingDaemons`. */
  start: () => Promise<AccountLoginStartResponse>;
  complete: (args: {
    loginToken: string;
    code: string;
  }) => Promise<RedactedAccount>;
  isStarting: boolean;
  isCompleting: boolean;
} {
  const queryClient = useQueryClient();
  const nodeId = opts?.nodeId;

  const startMutation = useMutation({
    mutationFn: async () => {
      if (!api) {
        throw new Error("API unavailable");
      }
      try {
        return await api.startAccountLogin(nodeId);
      } catch (err) {
        throw cleanLoginError(err);
      }
    },
  });

  const completeMutation = useMutation({
    mutationFn: async ({
      loginToken,
      code,
    }: {
      loginToken: string;
      code: string;
    }) => {
      if (!api) {
        throw new Error("API unavailable");
      }
      try {
        const { account } = await api.completeAccountLogin(loginToken, code);
        return account;
      } catch (err) {
        throw cleanLoginError(err);
      }
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.accounts }),
        queryClient.invalidateQueries({ queryKey: queryKeys.accountUsage }),
        queryClient.invalidateQueries({ queryKey: queryKeys.accountHealth }),
      ]);
    },
  });

  return {
    start: startMutation.mutateAsync,
    complete: completeMutation.mutateAsync,
    isStarting: startMutation.isPending,
    isCompleting: completeMutation.isPending,
  };
}

/** #5354: a finished in-VM sign-in: the account, and what changed after a re-sign (D3). */
export type InVmSignedIn = {
  account: RedactedAccount;
  identityChanged?: ReSignIdentityChange;
};

/** PR A close, SF1: a landed re-sign this VM cannot finish yet, with the server's message. */
export type InVmSavePending = { savePending: string };

function signedIn(res: {
  account: RedactedAccount;
  identityChanged?: ReSignIdentityChange;
}): InVmSignedIn {
  return res.identityChanged
    ? { account: res.account, identityChanged: res.identityChanged }
    : { account: res.account };
}

/**
 * #5354 (R15): the account an `already_added` refusal offers to sign in again, read from the
 * error's body (`reSignAccountUuid`), or undefined.
 */
export function reSignOfferFrom(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || !err.body) return undefined;
  try {
    const parsed = JSON.parse(err.body) as { reSignAccountUuid?: unknown };
    const uuid = parsed.reSignAccountUuid;
    return typeof uuid === "string" && uuid.length > 0 ? uuid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Issue #4349: the in-VM sign-in a tenant VM uses instead of the web OAuth login. `start` creates
 * an empty per-account config dir and returns the sign-in page of Claude Code running on the VM
 * (M-SIGNIN: the in-app page is the only user path, never a terminal); `check` asks the server
 * whether that sign-in has finished there. It resolves `null` while not yet signed in, and the
 * new account once registered (refreshing the account list). `submit` (#6211) passes a pasted
 * code to the binary signing in on the VM, resolving `null` while the exchange still runs.
 * #5354: `start({ accountUuid })` signs that native account in again, in its own folder, and
 * `check` and `submit` resolve the account with `identityChanged` when set. No token passes
 * through any of these calls, and all of them reject with an `ApiError` carrying the server's
 * clean message and its `code` (see {@link cleanLoginError}).
 */
export function useInVmAccountLogin(api: ApiClient | null): {
  start: (opts?: { accountUuid?: string }) => Promise<InVmLoginStartResponse>;
  check: (loginToken: string) => Promise<InVmSignedIn | InVmSavePending | null>;
  submit: (loginToken: string, code: string) => Promise<InVmSignedIn | null>;
  cancel: (loginToken: string) => Promise<InVmLoginCancelResponse | null>;
} {
  const queryClient = useQueryClient();
  // #5354: a re-sign changes an account's health, so the node rows refresh too.
  const refreshAccounts = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.accounts }),
      queryClient.invalidateQueries({ queryKey: queryKeys.accountHealth }),
    ]);
  return {
    start: async opts => {
      if (!api) throw new Error("API unavailable");
      try {
        return await api.startInVmAccountLogin(opts);
      } catch (err) {
        // #5354 RF1 (h): a re-sign refusal (404 not_found, 409 busy) reads as its clean message.
        throw cleanLoginError(err);
      }
    },
    check: async loginToken => {
      if (!api) throw new Error("API unavailable");
      try {
        const res = await api.completeInVmAccountLogin(loginToken);
        // not_signed_in (HTTP 202): keep waiting, quietly unless the server says it is stuck.
        if (!res.ok) return res.stuck ? { savePending: res.error } : null;
        await refreshAccounts();
        return signedIn(res);
      } catch (err) {
        // Surface the body's human `error` (e.g. already_added), not the transport string. A rate
        // limit or server error passes through unchanged so the dialog keeps waiting.
        if (err instanceof ApiError && err.status !== 429 && err.status < 500) {
          throw cleanLoginError(err);
        }
        throw err;
      }
    },
    submit: async (loginToken, code) => {
      if (!api) throw new Error("API unavailable");
      try {
        const res = await api.submitInVmAccountCode(loginToken, code);
        if (!res.ok) return null; // signing_in (HTTP 202): keep polling
        await refreshAccounts();
        return signedIn(res);
      } catch (err) {
        throw cleanLoginError(err);
      }
    },
    cancel: async loginToken => {
      if (!api) return null;
      try {
        const res = await api.cancelInVmAccountLogin(loginToken);
        if (res.account) await refreshAccounts();
        return res;
      } catch (err) {
        // Issue #6028: the server answers 200 even for an unknown token, so every
        // rejection is a real failure. Rethrow it with the body's human `error`
        // so Start over can stop instead of resuming the uncancelled sign-in.
        throw cleanLoginError(err);
      }
    },
  };
}
