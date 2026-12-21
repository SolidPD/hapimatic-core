// SPDX-License-Identifier: AGPL-3.0-only
/**
 * EditSessionParamsModal (issue #2149) — the Session Details "Edit → relaunch"
 * surface. A portal modal opened from the SessionHeader action row that lets a
 * user edit a running session's launch parameters and apply them, routing each
 * changed field to the correct plane:
 *
 *  - **Live-plane** params (modelMode / effort / rawModel / permission mode, and
 *    the MCP toggles of a session WITHOUT a chosen MCP set) apply IN PLACE via
 *    their existing mutations — no teardown, no cache bust beyond the field's own
 *    (KD-2).
 *  - **The MCP set** of a session started with one (issue #6171, `mcpSet.mode ===
 *    "only"`): Claude Code reads the session's deny list at start, so a change is
 *    the `mcpSet` field, applied LAST through the relaunch route. With an account
 *    switch also staged it is saved first (`persistOnly`) and the switch's
 *    restart applies it — one restart, not two; a disconnected session saves it
 *    the same way and applies it on reconnect.
 *  - **Spawn-frozen** flags (launcher / safeMode) are NOT on this surface (E9,
 *    epic #3285, operator ruling 2026-09-06): they are spawn-time flags that the
 *    earlier modal "applied" by tearing the session down and respawning it, so
 *    they were never settings. They stay on the Create page; "Copy params"
 *    still emits the session's CURRENT launcher and safe-mode flags.
 *
 * Layout (E9 `claudedocs/design-mockups/e9/settings-modal.html`):
 *   Row 1 — Account | Permission Mode · Row 2 — Model | Effort. The right column
 *   is ONE fixed width (`NARROW_COL_PX`) sized for the wider of its two
 *   worst-case labels ("safe-YOLO" / "Extra High"), so Permission Mode and Effort
 *   share a left edge; Account and Model take everything to their left. Between
 *   the two rows, a full-width block shows the shown account's usage meters
 *   (#4523, D-4523-1 A — inside neither row, so the grid is untouched). Then
 *   MCP Servers, and a footer row with "Copy params" at the lower-left and
 *   Cancel / Save-or-Apply at the right (round 12).
 *
 * A prompt-cache-impact estimate (R8) updates as the draft diverges from the
 * session's current params, keyed off WHICH fields changed (a live MCP toggle
 * busts the cache; an effort-only change does not).
 *
 * Host: the shared Radix `Dialog` (`ui/dialog.tsx`) since epic #3285 round 14 —
 * see the note on `EditSessionParamsModal` below (nested-dialog stacking when
 * opened from inside the fullscreen prompt editor). Before that it was a raw
 * `createPortal` overlay like the MCP-detail modal in `AssistantChat/StatusBar.tsx`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  EFFORT_LEVEL_LABELS,
  formatModelName,
  isYoloEquivalentMode,
  LOCAL_NODE_ID,
  sameApiKeyRef,
  SESSION_API_KEY_SWITCH_CAPABILITY,
  MODEL_MODE_LABELS,
  resolveModelFamily,
  stripModelTierSuffix,
  takesLiveCodexNativeChange,
  tryResolveHarnessManifest,
  type AccountExhaustion,
  type AuthBinding,
  type EffortLevel,
  type McpSet,
  type ModelMode,
  type PermissionMode,
} from "@hapi/protocol";
import type { ClaudeRemoteLauncherKind } from "@hapi/protocol/launcherResolver";
import type { Session } from "@/types/api";
import { ApiError, type ApiClient } from "@/api/client";
import { apiErrorServerMessage } from "@/lib/apiErrorMessage";
import { exhaustedLimitText, readAccountExhausted } from "@/lib/accountLimit";
import type { AgentType } from "@/components/NewSession/types";
import type { SpawnInput } from "@/hooks/mutations/useSpawnSession";
import { effortLevelsForCurrent } from "@/components/AssistantChat/ModelModePicker";
import { UiSelect } from "@/components/NewSession/controls";
import { useClaudeModels } from "@/hooks/queries/useClaudeModels";
import {
  useAccountLabel,
  useAccountMonogram,
} from "@/hooks/queries/useAccountLabels";
import { AccountChip } from "@/components/session/AccountChip";
import { SessionCredentialRow } from "@/components/session/SessionCredentialRow";
import {
  CodexLiveModelRows,
  type CodexNativeDraft,
  useRecordedCodexNative,
} from "@/components/session/CodexLiveModelRows";
import { useAppContext } from "@/lib/app-context";
import { PermissionModeSelector } from "@/components/NewSession/PermissionModeSelector";
import { deriveFormState } from "@/components/NewSession/formState";
import {
  assembleSpawnCommand,
  type SpawnDisplayContext,
} from "@/components/NewSession/spawnCommand";
import { estimateCacheImpact, type EditableField } from "@/lib/cacheImpact";
import { useSessionActions } from "@/hooks/mutations/useSessionActions";
import { useProtectedApply } from "./useProtectedApply";
import { useMcpCatalog } from "@/hooks/queries/useMcpCatalog";
import { useSessionTokenStats } from "@/hooks/queries/useSessionTokenStats";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";
import { Spinner } from "@/components/Spinner";
import { Button } from "@/components/ui/button";
import { BareButton } from "@/components/ui/BareButton";
import { ChevronIcon } from "@/components/icons";
import { FormField } from "@/components/NewSession/FormField";
import { AccountSelectorModal } from "@/components/AccountSelectorModal";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { McpServersSection } from "@/components/session/McpServersSection";
import {
  SessionAccountUsageMeters,
  findAccountUsage,
} from "@/components/session/SessionAccountUsageMeters";
import {
  API_KEY_CHIP_IDENTITY,
  apiKeyCredentialLabel,
  isClaudeFlavor,
  useSessionAccountEmail,
} from "@/hooks/queries/useSessionAccountEmail";
import { useAccounts } from "@/hooks/queries/useAccounts";
import { useAccountUsage } from "@/hooks/queries/useAccountUsage";
import { useAccountsUsageView } from "@/hooks/useAccountsUsageView";
import {
  unknownSwitchOutcomeText,
  useAccountActions,
} from "@/hooks/mutations/useAccountActions";
import { useAvailableApiKeys } from "@/hooks/queries/useAvailableApiKeys";
import { useFederationLocalNode } from "@/hooks/queries/useFederatedSessions";
import {
  apiKeyBindingName,
  sharedKeysUnavailableHint,
} from "@/lib/apiKeyStatus";

/**
 * Issue #4823: the session's payment method — a subscription account or an
 * Anthropic API key by reference (#6542: a bare vault id, or the `bindingRef`
 * of a key another node shares). The Account row stages one of these; "Apply
 * changes" switches the session onto it.
 */
type PaymentMethod =
  | { kind: "account"; accountUuid: string }
  | { kind: "api-key"; apiKeyId: string };

/** #6740: two key refs are compared as the session's node records them, so
 *  `<id>` and `<id>@<that node>` are one key. */
function samePaymentMethod(
  a: PaymentMethod | null,
  b: PaymentMethod | null,
  sessionNodeId: string | null
): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "account" && b.kind === "account") {
    return a.accountUuid === b.accountUuid;
  }
  if (a.kind === "api-key" && b.kind === "api-key") {
    return sameApiKeyRef(a.apiKeyId, b.apiKeyId, sessionNodeId);
  }
  return false;
}

/**
 * E9 `.col.narrow { width: 118px }` — the fixed right column (Permission Mode on
 * Row 1, Effort on Row 2), sized for the wider worst-case label ("safe-YOLO" /
 * "Extra High") so the two drop-downs share one left edge. Inline `style` — an
 * exact component dimension with no named spacing token.
 */
const NARROW_COL_PX = 118;

/** Model-select value prefix for a mode-only selection (see `modelSelectValue`). */
const MODE_OPTION_PREFIX = "mode:";

/**
 * #3288: the exact fields `EditSessionParamsForm` reads. Both the full `Session`
 * (instance header) and the list card's lighter `SessionSummary` are assignable —
 * the full-Session-only fields (`effort` / `rawModel` / `metadata.safeMode`) are
 * OPTIONAL, so a summary-sourced open degrades to the modal's built-in defaults
 * for them. The apply path is changed-fields-only (`applyLivePlaneChanges`), so an
 * un-touched degraded field is never sent — degradation is lossless, not a reset.
 */
export type EditSessionParamsInput = {
  id: string;
  modelMode?: Session["modelMode"];
  effort?: Session["effort"];
  rawModel?: Session["rawModel"];
  permissionMode?: Session["permissionMode"];
  resolvedModel?: Session["resolvedModel"];
  thinking?: Session["thinking"];
  /** #3290: disconnected → Apply disabled with "reconnect to apply" copy (R6). */
  active?: Session["active"];
  /** Round 15: the session's federation node (rows enriched by
   *  useFederatedSessions carry it) — the node whose ACTIVE account names a
   *  session that recorded none. Absent → the LOCAL_NODE_ID sentinel. */
  nodeId?: string;
  /** Issue #4823: local mode (`controlledByUser`) — a local-mode session cannot
   *  switch to an API key. Only the full `Session` carries it; a list-row
   *  `SessionSummary` does not, and the server refusal still applies there. */
  agentState?: { controlledByUser?: boolean | null } | null;
  metadata?: {
    flavor?: string | null;
    path?: string;
    launcherKind?: string;
    safeMode?: boolean;
    /** Round 14 (item 7): the bound account uuid (`metadata.accountUuid`) —
     *  the baseline the staged Account row diffs against. */
    accountUuid?: string;
    /** Issue #4823: the bound API key's reference (`metadata.apiKeyId`, a bare
     *  vault id or a shared key's `<uuid>@<home>`, #6542; the list row's
     *  `SessionSummary` projects it too) — the current key, if any. */
    apiKeyId?: string;
    /** #3290: the session's Claude account (for the Account row + selector). */
    claudeAccount?: { email?: string } | null;
    /** #7282: the spawn-time credential binding, read by the read-only row. */
    authBinding?: AuthBinding;
    /** Round 11: the durable pins — what a DISCONNECTED session's save wrote
     *  (and what the CLI stamps on a live change). The draft seeds from the
     *  live runtime field first, then from these, so a reopened modal shows the
     *  saved values while the session is still disconnected. */
    modelMode?: Session["modelMode"];
    effort?: Session["effort"];
    rawModel?: Session["rawModel"];
    permissionMode?: Session["permissionMode"];
    /** #3348: the non-claude native model recorded at spawn — the display source
     *  for the gemini/codex active-model row. */
    nativeModel?: string;
    /** #3962: the Codex reasoning effort the session records. */
    nativeReasoningEffort?: string;
    /** Issue #6171: the MCP set the session started with, if any. */
    mcpSet?: McpSet;
  } | null;
};

type EditSessionParamsModalProps = {
  isOpen: boolean;
  onClose: () => void;
  session: EditSessionParamsInput;
  api: ApiClient | null;
  /** Federation node label — rendered in the copied `--on` line when present. */
  nodeLabel?: string;
  /** Issue #4823: the mount's federation node id (the header / chat know it;
   *  a full `Session` carries `nodeId` only via federation fallback). Decides
   *  whether the session is remote, which disables the API-key group. */
  nodeId?: string;
};

/** Narrow the free-form flavor to the AgentType union (defaulting to claude). */
function toAgentType(flavor: string | null | undefined): AgentType {
  return flavor === "codex" || flavor === "gemini" || flavor === "opencode"
    ? flavor
    : "claude";
}

export function EditSessionParamsModal(props: EditSessionParamsModalProps) {
  if (!props.isOpen) return null;
  // The form's hooks (MCP status, token stats, mutations) run only while open —
  // mounting a fresh child on each open also re-seeds the draft from the session.
  // Epic #3285 round 14 (item 2): hosted in the shared Radix Dialog (was a raw
  // createPortal overlay). A raw portal opened from INSIDE another Radix modal
  // dialog — the fullscreen prompt editor, whose config cluster opens this — is
  // unusable: the outer dialog's body `pointer-events: none` and focus trap
  // still govern it (measured on wt :3010 — Apply not clickable, selects lose
  // focus). Nested Radix dialogs stack by open order and hand focus to the top
  // one, so this is the fix; it also gives the modal Escape-to-close for free.
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent
        hideCloseButton
        description="Edit this session's live parameters"
        // Radix auto-focuses the first focusable (the header ✕), which paints a
        // focus ring on every open — keep focus on the container instead.
        onOpenAutoFocus={e => e.preventDefault()}
        // A transparent, padding-less shell: the form below keeps its own card
        // chrome (width, border, background, 85vh cap) unchanged.
        className="w-auto max-w-none border-0 bg-transparent p-0 shadow-none"
      >
        <EditSessionParamsForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

/** The editable (live-plane) draft. Launcher / safeMode are deliberately absent
 *  (E9) — read from `current` only, for field gating + the copied command.
 *  Issue #5660: every field holds ONLY the user's own pick in this modal — an
 *  absent field (or an absent MCP key) means "no pick", and the form shows the
 *  session's LIVE value instead (`shown`). Nothing is seeded from the session,
 *  so a change made outside the open modal (another tab, the CLI, a rate-limit
 *  auto-switch) never reads as staged and Apply never reverts it. */
type Draft = {
  modelMode?: ModelMode;
  /** `undefined` is a real pick ("Default"); "no pick" is the key being absent. */
  effort?: EffortLevel | undefined;
  rawModel?: string;
  permissionMode?: PermissionMode;
  /** name → enabled, for the servers the user toggled here only. */
  mcpDesired: Record<string, boolean>;
  /** Epic #3285 round 14 (item 7) → issue #4823: the STAGED payment method — an
   *  account or an API key the user picked in this modal; "Apply changes"
   *  performs the switch. One field, so an account and a key can never be
   *  staged together. Issue #5660: `null` until a pick — it is NOT seeded from
   *  the session, so a switch made outside the open modal (e.g.
   *  autoSwitchOnRateLimit) never reads as staged and Apply never reverts it. */
  paymentMethod: PaymentMethod | null;
  /** Issue #6742: true only while the staged account came through the picker's
   *  at-limit confirm, so Apply sends forceAccount; any other pick clears it. */
  accountForced?: boolean;
};

/** Issue #6742: the at-limit confirm's text for a switch the server refused. */
function exhaustedRefusalText(exhaustion: AccountExhaustion | null): string {
  return `${exhaustedLimitText(exhaustion)} This session's turns fail until ${exhaustion ? "then" : "it resets"}. Use it anyway?`;
}

function EditSessionParamsForm({
  onClose,
  session,
  api,
  nodeLabel,
  nodeId,
}: EditSessionParamsModalProps) {
  const flavor = session.metadata?.flavor ?? null;
  const agent = toAgentType(flavor);
  // Issue #5660: the modal's Claude-only gating (the Claude model/effort row,
  // its catalog query, the API-key group) follows the Account row's resolver,
  // NOT `agent` — `toAgentType` reads an unknown flavor (e.g. a tier-2 CLI) as
  // claude, while the resolver and the server's relaunch rule read it as not
  // Claude. `agent` stays the AgentType union for `deriveFormState` and the
  // copied command.
  const claudeSession = isClaudeFlavor(flavor);
  // #7282: only a Claude session's account can be switched here (the server
  // refuses a non-Anthropic account target, server/src/sync/accountRestart.ts);
  // #3962 PR-2 widens this predicate when the Codex account switch exists.
  const accountSwitchable = claudeSession;
  // #3962 (R2): a Codex session whose manifest is live on the codex-native
  // catalog changes its model and effort here, in place (CodexLiveModelRows).
  const liveCodex = takesLiveCodexNativeChange(
    tryResolveHarnessManifest(flavor ?? "claude")?.modelSelection,
    session.metadata?.authBinding?.kind
  );
  const { draft: recordedCodex, status: codexStatus } = useRecordedCodexNative(
    api,
    session,
    liveCodex
  );
  const [codexDraft, setCodexDraft] = useState<CodexNativeDraft | null>(null);
  const shownCodex = codexDraft ?? recordedCodex;
  const codexChange =
    liveCodex &&
    ((shownCodex.model && shownCodex.model !== recordedCodex.model) ||
      (shownCodex.effort && shownCodex.effort !== recordedCodex.effort))
      ? {
          ...(shownCodex.model !== recordedCodex.model && shownCodex.model
            ? { nativeModel: shownCodex.model }
            : {}),
          ...(shownCodex.effort !== recordedCodex.effort && shownCodex.effort
            ? { nativeReasoningEffort: shownCodex.effort }
            : {}),
        }
      : null;
  const projectDir = session.metadata?.path;

  const actions = useSessionActions(api, session.id, flavor);

  // Issue #4823 / #6171: the session's node. A remote session's MCP list and
  // API keys live on THAT node (the hub's own would be the wrong list).
  // #6542: `localNodeSettled` — until the nodes read answers, `localNode` is null
  // and a peer-owned session would read as local; `nodes` names its owner.
  const { localNode, localNodeSettled, nodes } = useFederationLocalNode(api);
  const effectiveNodeId = nodeId ?? session.nodeId;
  const isRemoteSession =
    effectiveNodeId != null &&
    effectiveNodeId !== LOCAL_NODE_ID &&
    localNode != null &&
    effectiveNodeId !== localNode.nodeId;

  // #6740: the owner of a peer-owned session, as this node tracks it. A key homed
  // on the owner is recorded there by its bare id, so refs are compared with the
  // owner's OWN node id (`info.nodeId`), never this node's name for it; null (not
  // answered yet) compares vault ids alone. Peer info is cast, not parsed.
  const ownerNode = isRemoteSession
    ? nodes.find(n => n.config.id === effectiveNodeId)
    : undefined;
  const sessionNodeIdentity =
    (isRemoteSession ? ownerNode?.info?.nodeId : localNode?.nodeId) ?? null;
  const ownerTakesKeys =
    ownerNode?.info?.capabilities?.includes(
      SESSION_API_KEY_SWITCH_CAPABILITY
    ) ?? false;

  // Issue #6171: the MCP servers known for the session's project on its node.
  const mcpCatalog = useMcpCatalog({
    api,
    directory: projectDir ?? "",
    nodeId: isRemoteSession ? effectiveNodeId : undefined,
  });
  const catalog = mcpCatalog.catalog;
  // A session started with a chosen set changes servers by relaunch only.
  const sessionMcpSet = session.metadata?.mcpSet;
  const setSessionServers =
    sessionMcpSet?.mode === "only" ? sessionMcpSet.servers : null;
  const { data: tokenStats } = useSessionTokenStats(api, session.id);
  const { copied, copy } = useCopyToClipboard();

  // Current (session) values — the diff baseline.
  const current = useMemo(
    () => ({
      // Round 11: live runtime field first (a connected session's truth), else
      // the durable pin (what a disconnected session's save wrote / what the
      // respawn will apply), else the default.
      modelMode: (session.modelMode ??
        session.metadata?.modelMode ??
        "default") as ModelMode,
      effort: session.effort ?? session.metadata?.effort,
      rawModel: session.rawModel ?? session.metadata?.rawModel ?? "",
      permissionMode: (session.permissionMode ??
        session.metadata?.permissionMode ??
        "default") as PermissionMode,
      launcher: (session.metadata?.launcherKind ??
        "sdk") as ClaudeRemoteLauncherKind,
      safeMode: session.metadata?.safeMode ?? false,
      // Round 14 → #4823: the payment method this session is bound to — an API
      // key first (a key session binds no account), else an account (absent →
      // host fallback).
      paymentMethod: (session.metadata?.apiKeyId
        ? { kind: "api-key", apiKeyId: session.metadata.apiKeyId }
        : session.metadata?.accountUuid
          ? { kind: "account", accountUuid: session.metadata.accountUuid }
          : null) as PaymentMethod | null,
    }),
    [session]
  );

  // The current MCP desired set (name → enabled) — the diff baseline. A set
  // session's server is on when its set names it; any other session's is on
  // unless it is off for the project. Either way a server off for the project is
  // off: a set (e.g. stamped from a default) can name one that never started,
  // and showing it on would turn it on project-wide at the next unrelated Apply
  // (#6171 review W3).
  // A set saved for the next start (persistOnly, or a disconnected save) keeps
  // its `enableForProject`: those servers turn on at that start, so they count
  // as on here (#6171 delta review DW-2).
  const pendingEnable = useMemo(
    () =>
      new Set(
        sessionMcpSet?.mode === "only"
          ? (sessionMcpSet.enableForProject ?? [])
          : []
      ),
    [sessionMcpSet]
  );
  const currentMcp = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const s of catalog?.servers ?? []) {
      map[s.name] =
        (!s.projectDisabled || pendingEnable.has(s.name)) &&
        (setSessionServers ? setSessionServers.includes(s.name) : true);
    }
    return map;
  }, [catalog, setSessionServers, pendingEnable]);

  const [draft, setDraft] = useState<Draft>({
    mcpDesired: {},
    paymentMethod: null,
  });
  // What the form shows and Apply diffs: the user's pick, else the live value.
  const shown = useMemo(
    () => ({
      modelMode: draft.modelMode ?? current.modelMode,
      rawModel: draft.rawModel ?? current.rawModel,
      effort: "effort" in draft ? draft.effort : current.effort,
      permissionMode: draft.permissionMode ?? current.permissionMode,
      mcpDesired: { ...currentMcp, ...draft.mcpDesired },
      // The binding the row, the picker marker and the meters follow.
      paymentMethod: draft.paymentMethod ?? current.paymentMethod,
    }),
    [draft, current, currentMcp]
  );
  // The servers whose shown state differs from the live status — what Apply
  // sends (setMcpDesired merges into the existing set).
  const mcpDelta = useMemo(() => {
    const delta: Record<string, boolean> = {};
    for (const [name, enabled] of Object.entries(shown.mcpDesired)) {
      if (currentMcp[name] !== undefined && currentMcp[name] !== enabled) {
        delta[name] = enabled;
      }
    }
    return delta;
  }, [shown, currentMcp]);

  const [error, setError] = useState<string | null>(null);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  // Issue #6742: a switch the server refused at the usage limit, shown as the
  // at-limit confirm instead of the red refusal box.
  const [exhaustedRefusal, setExhaustedRefusal] = useState<{
    exhaustion: AccountExhaustion | null;
  } | null>(null);

  // R6 → round 11 (epic #3285, 2026-09-07): a disconnected session keeps every
  // control LIVE and the primary action becomes "Save changes" — the server
  // stages each change on the session's durable pins and applies them on the
  // respawn (staged-apply, the follow-up expert-review D4(a) deferred).
  const isDisconnected = session.active === false;

  // R4 → round 15 (epic #3285, operator ruling 2026-09-08): the Account row
  // names the LITERAL account, never "default". A Claude session records its
  // bound account at spawn; one that recorded none runs on the node's active
  // account, which the shared resolver names by email (source "node"). Non-
  // Claude sessions have no switchable account (undefined); #7282: their row
  // names the credential they use, read-only, through SessionCredentialRow.
  const resolvedAccount = useSessionAccountEmail(api, session);
  const accountEmail = resolvedAccount.email;

  // Epic #3285 round 14 (item 7): the Account row is STAGED like every other
  // field. The selector (scope="stage") only records the pick in the draft;
  // "Apply changes" performs the switch — which restarts the session, a fact
  // the R8 impact copy states ("account" is in FORCES_RELAUNCH). The row and
  // the selector's "Current" marker both show the STAGED account while one is
  // pending, so what the user sees is what Apply will do.
  // Issue #6742: a 409 account_exhausted on Apply opens this modal's own
  // at-limit confirm, so the hook shows no toast for it — only while this form
  // is mounted: closed mid-Apply, the refusal falls back to the hook's toast.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const accountActions = useAccountActions(api, {
    sessionId: session.id,
    callerConfirmsExhausted: () => mountedRef.current,
  });
  // Issue #4823: a staged change of payment method — another account, a key, or
  // a key → account move. Staging is selection-only; Apply performs the switch.
  const accountStaged =
    draft.paymentMethod != null &&
    !samePaymentMethod(
      draft.paymentMethod,
      current.paymentMethod,
      sessionNodeIdentity
    );
  const stagedKind = accountStaged ? draft.paymentMethod?.kind : undefined;
  // The pick, else the session's LIVE binding (#5660 — not the binding at open).
  const shownAccountUuid =
    shown.paymentMethod?.kind === "account"
      ? shown.paymentMethod.accountUuid
      : undefined;
  const shownApiKeyId =
    shown.paymentMethod?.kind === "api-key"
      ? shown.paymentMethod.apiKeyId
      : undefined;
  const { accounts } = useAccounts(
    api,
    accountModalOpen || stagedKind === "account"
  );
  const stagedAccount =
    stagedKind === "account"
      ? accounts.find(a => a.accountUuid === shownAccountUuid)
      : undefined;

  // Issue #4823 / #6542: the Anthropic keys a session this node owns can bill —
  // this node's own and the keys other nodes share (`GET /api/api-keys/available`,
  // no target), each with the `bindingRef` the switch sends. A session before the
  // nodes read has said which node owns it lists none. A successful read always
  // names this node (#2332), so a settled read with no `localNode` FAILED: a
  // session that names a node then has an unknown owner, not this one.
  // #6740: a session another node owns lists the keys THAT node can be given, by
  // the qualified ref it resolves, once the owner advertises that it takes one.
  const ownsSession =
    localNodeSettled &&
    !isRemoteSession &&
    (localNode != null ||
      effectiveNodeId == null ||
      effectiveNodeId === LOCAL_NODE_ID);
  const listsKeys = ownsSession || (isRemoteSession && ownerTakesKeys);
  const { data: keysData } = useAvailableApiKeys(
    api,
    isRemoteSession ? effectiveNodeId : null,
    {
      enabled:
        claudeSession &&
        listsKeys &&
        (accountModalOpen || stagedKind === "api-key"),
    }
  );
  // A disabled query still returns cached rows, so the LOOKUP is gated too.
  const availableKeys = listsKeys ? keysData : undefined;
  const anthropicKeys = useMemo(
    () => (availableKeys?.keys ?? []).filter(k => k.provider === "anthropic"),
    [availableKeys]
  );
  // #5127: one hint line per node whose shared keys could not be listed.
  const apiKeysUnavailableHints = useMemo(
    () =>
      (availableKeys?.unavailableNodes ?? []).map(sharedKeysUnavailableHint),
    [availableKeys]
  );
  // #6542 (ruling D2): a row is matched by the string the switch sends.
  const stagedKey =
    stagedKind === "api-key"
      ? anthropicKeys.find(k => (k.bindingRef ?? k.id) === shownApiKeyId)
      : undefined;
  // #6771 (F3): the staged key's name as the Account row reads it after Apply.
  const stagedKeyName = stagedKey
    ? apiKeyBindingName(stagedKey, isRemoteSession ? sessionNodeIdentity : null)
    : "";
  // #6740: the picker marks the row that IS the shown key, in whatever form the
  // session's record holds it: the exact ref first, then the same key.
  const keyRefs = anthropicKeys.map(k => k.bindingRef ?? k.id);
  const selectedKeyRef =
    shownApiKeyId === undefined
      ? null
      : (keyRefs.find(ref => ref === shownApiKeyId) ??
        keyRefs.find(ref =>
          sameApiKeyRef(ref, shownApiKeyId, sessionNodeIdentity)
        ) ??
        shownApiKeyId);
  // The row names the STAGED binding while one is pending: a staged key shows
  // no email (an account switch's email must not linger beside it).
  const shownEmail =
    stagedKind === "api-key"
      ? undefined
      : (stagedAccount?.emailAddress ?? accountEmail);

  // Issue #4523 (D-4523-4): the usage meters follow the binding the Account row
  // SHOWS — the staged one while a change is pending, else the session's own. A
  // key binds no account (#4568 / #4823), so a shown key gets no meters and no
  // usage query (R8). Gate on the resolver (the rule `claudeSession` also
  // follows, #5660), and the CLI stamps `metadata.accountUuid` for every
  // flavor — a disabled query still returns cached rows, so the LOOKUP is gated
  // too. `shownAccountUuid` is the current account's uuid until a pick is
  // staged; the email follows the staged kind (NOT `shownEmail`, which falls
  // back to the current account while a staged account is still loading). An
  // errored usage query renders no block (R5): TanStack keeps the last rows
  // after a failed refetch, so the rows alone would show stale meters as live.
  const keySession =
    resolvedAccount.source === "api-key" ||
    current.paymentMethod?.kind === "api-key";
  const keyShown = stagedKind ? stagedKind === "api-key" : keySession;
  const meterTarget = resolvedAccount.source !== "not-claude" && !keyShown;
  const { usage, error: usageError } = useAccountUsage(api, meterTarget);
  const accountUsage =
    meterTarget && usageError == null
      ? findAccountUsage(
          usage,
          shownAccountUuid,
          stagedKind === "account" ? stagedAccount?.emailAddress : accountEmail
        )
      : undefined;
  // Issue #4600: the block renders the Anthropic usage view the Accounts page
  // chose (the federation setting, re-read on focus). The hook runs on every
  // open (rules of hooks); the meter gate goes into its client, so a non-Claude
  // session or a shown key reads no preference. The view reaches the block only
  // as a prop: a usage-view context provider here would also reach the staged
  // account picker below, which must stay Bars (#4467 R8).
  const { viewFor: usageViewFor } = useAccountsUsageView(
    meterTarget ? api : null
  );

  // Issue #4823 (R6): the keys group is disabled — with the reason — when the
  // server would refuse a key target. Launcher: the RAW recorded kind (a missing
  // kind is refused: the respawn would use the node's default launcher; NOT
  // `current.launcher`, which defaults it to "sdk"). Remote (#6740): an owner this
  // node does not track, one that has not answered yet, and one that does not
  // advertise the switch. Local mode: a live session the terminal controls (a
  // stopped session stages).
  const ownerLabel = ownerNode?.config.label;
  const keysDisabledReason =
    session.metadata?.launcherKind !== "sdk"
      ? "API-key billing requires the SDK launcher — start a new session on an API key."
      : isRemoteSession && !ownerNode
        ? "Open this session on the node that owns it to switch it to an API key."
        : ownerNode && !ownerNode.info
          ? `${ownerLabel} has not answered yet. Try again in a moment.`
          : isRemoteSession && !ownerTakesKeys
            ? `${ownerLabel} needs updating before its sessions can switch to an API key from another node.`
            : session.active !== false &&
                session.agentState?.controlledByUser === true
              ? "Return to remote mode to switch to an API key."
              : undefined;

  // Field gating reuses the Create-page engine in edit mode (R10) — no fork.
  const fields = deriveFormState({
    agent,
    sessionType: "simple",
    isRemoteTarget: false,
    isFormDisabled: actions.isPending,
    directoryHasGitRepo: false,
    directoryIsGitRepo: undefined,
    sessionTypeUserSelected: false,
    permissionMode: shown.permissionMode,
    // E9: launcher / safeMode are not editable here — gate on the session's own.
    safeMode: current.safeMode,
    launcher: current.launcher,
    worktreeName: "",
    accountUuid: null,
    accountsCount: 0,
    agentSupportsOpenRouter: false,
    selectedModel: "",
    selectedModelMode: shown.modelMode,
    selectedEffort: shown.effort ?? "",
    selectedRawModel: shown.rawModel,
    // #3348: this derivation never re-selects a gemini/codex native model: a live
    // native-catalog Codex session edits it in CodexLiveModelRows (#3962), and the
    // rest DISPLAY the active model. Pass empty so the `fields.{gemini,codex}Model`
    // gate purely on the flavor axis (used only to know whether to show the
    // active-model row), never carrying a staged selection here.
    selectedGeminiModel: "",
    selectedCodexModel: "",
    selectedCodexEffort: "",
    // #3349: same as the gemini/codex native fields above — the edit modal does
    // not re-select an opencode native provider/model (empty → the derivation's
    // opencodeNativeModel gate reads the flavor axis only, no staged selection).
    selectedOpencodeProvider: "",
    selectedOpencodeModel: "",
    isEditMode: true,
  }).fields;

  // Which editable fields diverge from the session's current params.
  const changedFields = useMemo(() => {
    const s = new Set<EditableField>();
    if (shown.modelMode !== current.modelMode) s.add("modelMode");
    if (shown.rawModel !== current.rawModel) s.add("rawModel");
    if (shown.effort !== current.effort) s.add("effort");
    if (shown.permissionMode !== current.permissionMode)
      s.add("permissionMode");
    // #6171: a set session's change is the relaunch-only `mcpSet` field.
    if (Object.keys(mcpDelta).length > 0)
      s.add(setSessionServers ? "mcpSet" : "mcp");
    if (accountStaged) s.add("account");
    return s;
  }, [shown, current, mcpDelta, accountStaged, setSessionServers]);

  const hasChanges = changedFields.size > 0 || codexChange !== null;
  const pApply = useProtectedApply(session, changedFields, isRemoteSession);

  // Prompt-cache impact (R8). Context ≈ the last turn's prompt tokens (input +
  // cache read + cache write); the model comes from the last turn or the session.
  const lastTurn = tokenStats?.turns?.[tokenStats.turns.length - 1];
  const contextUsedTokens = lastTurn
    ? (lastTurn.tokIn ?? 0) +
      (lastTurn.tokCacheRead ?? 0) +
      (lastTurn.tokCacheWrite ?? 0)
    : 0;
  const pricingModel =
    tokenStats?.totals?.lastModelId ??
    session.resolvedModel ??
    (session.rawModel || undefined);
  const impact = estimateCacheImpact({
    changedFields,
    contextUsedTokens,
    model: pricingModel,
  });

  // R3 (pass 2): the Effort select lists the levels the EFFECTIVE model supports
  // — live catalog when available, the shared static heuristic otherwise — via
  // the same resolver the ModelModePicker's effort submenu uses.
  const { api: appApi } = useAppContext();
  const claudeModelRow = fields.modelMode.visible && claudeSession;
  const { models: claudeModels } = useClaudeModels(appApi, {
    enabled: claudeModelRow,
  });
  const effortLevels = effortLevelsForCurrent(
    shown.modelMode,
    session.resolvedModel,
    shown.rawModel || undefined,
    claudeModels
  );
  // R4 (pass 2, E6 `settings-modal.html`): the Account row shows the shared
  // entity chip (nickname monogram + label) beside the email.
  const accountLabel = useAccountLabel(appApi, shownEmail);
  const accountMonogram = useAccountMonogram(appApi, shownEmail);

  // Round 10 (2026-09-07): the Model control is the Create page's flat catalog
  // select. Its value is the draft's raw model id; a mode-only session (set via
  // the in-chat picker, no raw id) selects its mode entry; "" is Default (mode
  // default + no raw id).
  const modelSelectValue = shown.rawModel
    ? shown.rawModel
    : shown.modelMode !== "default"
      ? `${MODE_OPTION_PREFIX}${shown.modelMode}`
      : "";
  // The session's pin can carry a context-tier suffix ("claude-opus-5-5[1m]")
  // that catalog ids never have, so it matched no catalog entry and showed up
  // twice ("Opus 5.5" + "Claude Opus 5.5"). The catalog entry for the pinned
  // model takes the exact pin as its value instead: the select shows one
  // entry, an untouched select is not a change, and re-picking it keeps [1m].
  const pinnedCatalogId = stripModelTierSuffix(current.rawModel);
  const catalogOptionValue = (id: string) =>
    current.rawModel && id === pinnedCatalogId ? current.rawModel : id;
  const onModelSelect = (value: string) =>
    setDraft(d =>
      value === ""
        ? { ...d, modelMode: "default", rawModel: "" }
        : value.startsWith(MODE_OPTION_PREFIX)
          ? {
              ...d,
              modelMode: value.slice(MODE_OPTION_PREFIX.length) as ModelMode,
              rawModel: "",
            }
          : { ...d, rawModel: value }
    );

  function buildCopyText(): string {
    const spawnInput: SpawnInput = {
      machineId: "local",
      directory: projectDir ?? "",
      agent,
      yolo: isYoloEquivalentMode(shown.permissionMode),
      // #6218: a non-YOLO mode is part of the launch params too.
      permissionMode: isYoloEquivalentMode(shown.permissionMode)
        ? undefined
        : shown.permissionMode,
      // E9: the copied command still carries the session's launcher + safe-mode
      // flags — read from the session, since they are no longer editable here.
      safeMode: current.safeMode || undefined,
      launcher: current.launcher,
      modelMode: shown.modelMode !== "default" ? shown.modelMode : undefined,
      effort: shown.effort || undefined,
      rawModel: shown.rawModel || undefined,
      // #6171 review W5: the shown servers as a real set, so the copied command
      // keeps `--mcp-none` and `--mcp-enable-for-project`; with no list yet, a
      // set session's own set. Claude only: a spawn refuses a set for any other
      // agent (delta review DW-3).
      mcpSet:
        agent !== "claude"
          ? undefined
          : catalog
            ? nextMcpSet()
            : setSessionServers
              ? sessionMcpSet
              : undefined,
    };
    const display: SpawnDisplayContext = {
      machineLabel: nodeLabel ?? "this machine",
    };
    const enabledMcp =
      agent === "claude"
        ? Object.entries(shown.mcpDesired)
            .filter(([, enabled]) => enabled)
            .map(([name]) => name)
            .sort()
        : [];
    return assembleSpawnCommand(spawnInput, display, enabledMcp);
  }

  /**
   * Issue #6742: `accountOnly` re-sends only the account step (with its set
   * save and restore) after the at-limit confirm — the fields above it already
   * applied, and re-sending a raw model can relaunch a PTY or tmux session.
   */
  async function applyLivePlaneChanges(opts?: {
    accountOnly?: boolean;
    forceAccount?: boolean;
  }) {
    // #3962 (L1, R14): the applied pair, with any effort the runner re-fitted.
    let codexApplied: Awaited<
      ReturnType<typeof actions.setCodexNativeSelection>
    >;
    if (!opts?.accountOnly) {
      if (changedFields.has("modelMode"))
        await actions.setModelMode(shown.modelMode);
      if (changedFields.has("rawModel"))
        await actions.setSessionRawModel(shown.rawModel);
      if (changedFields.has("effort") && shown.effort)
        await actions.setSessionEffort(shown.effort);
      if (codexChange)
        codexApplied = await actions.setCodexNativeSelection(codexChange);
      if (changedFields.has("permissionMode"))
        await actions.setPermissionMode(shown.permissionMode);
      if (changedFields.has("mcp")) await actions.setMcpDesired(mcpDelta);
    }
    // Issue #6171: a set session's new set. Saved without a restart when an
    // account switch (which restarts anyway) or a reconnect will apply it;
    // otherwise relaunched LAST, after everything above is on the record.
    const nextSet = changedFields.has("mcpSet") ? nextMcpSet() : null;
    const saveSetOnly =
      nextSet !== null && (changedFields.has("account") || isDisconnected);
    if (nextSet && saveSetOnly)
      await actions.relaunchSession({ mcpSet: nextSet, persistOnly: true });
    // Round 14: the account switch goes LAST — it restarts the session, and the
    // live-plane fields above must already be persisted on the record first.
    // Issue #4823: the staged payment method may be an account OR an API key.
    // Issue #6742: an account staged through the at-limit confirm, or confirmed
    // after a refusal, goes with forceAccount; any other switch goes without.
    const forceAccount =
      opts?.forceAccount === true || draft.accountForced === true;
    try {
      if (changedFields.has("account") && shownAccountUuid)
        await (forceAccount
          ? accountActions.selectAccount(shownAccountUuid, {
              forceAccount: true,
            })
          : accountActions.selectAccount(shownAccountUuid));
      else if (changedFields.has("account") && shownApiKeyId)
        await accountActions.selectApiKey(shownApiKeyId);
    } catch (e) {
      // #6740 (ER-7): nobody knows yet whether this switch happened, and the
      // session may be respawning on the set saved above, so the set stays.
      const unknownOutcome = unknownSwitchOutcomeText(e);
      if (unknownOutcome) throw new Error(unknownOutcome);
      // #6171 review SS-2: a switch refused before the server stopped the
      // session leaves it running its old set, so the set saved above must not
      // stay on the record. Not after the stop (delta review DW-1): a rollback
      // respawn already started the saved set, and a session left disconnected
      // starts it at its reconnect. Not for a disconnected session either: its
      // set was saved for the reconnect on its own merits.
      const code = e instanceof ApiError ? e.code : undefined;
      const stopped =
        code === "switch_failed_rolled_back" ||
        code === "switch_failed_rollback_failed";
      // #6771 (R6): another payment-method change for this session is still
      // running and may apply the set this Apply saved, so it stays. Kept apart
      // from `stopped` (the server stopped THIS session, XR-17); a
      // session_reconnected refusal comes before any kill and restores.
      const keepsSavedSet = stopped || code === "switch_in_progress";
      if (nextSet && saveSetOnly && !isDisconnected && !keepsSavedSet) {
        await actions
          .relaunchSession({
            mcpSet: restorableSessionSet(),
            persistOnly: true,
          })
          .catch(() => undefined);
      }
      throw e;
    }
    if (nextSet && !saveSetOnly)
      await actions.relaunchSession({ mcpSet: nextSet });
    return codexApplied;
  }

  /**
   * Issue #6171: the session's own set, as the relaunch route accepts it: a
   * server off for the project only with its pending enable, which the route
   * otherwise refuses (and which never started without one).
   */
  function restorableSessionSet(): McpSet | undefined {
    if (sessionMcpSet?.mode !== "only") return sessionMcpSet;
    const offForProject = new Set(
      (catalog?.servers ?? [])
        .filter(server => server.projectDisabled)
        .map(server => server.name)
    );
    const servers = sessionMcpSet.servers.filter(
      name => !offForProject.has(name) || pendingEnable.has(name)
    );
    const enableForProject = servers.filter(name => pendingEnable.has(name));
    return {
      mode: "only",
      servers,
      ...(enableForProject.length > 0 ? { enableForProject } : {}),
    };
  }

  /** Issue #6171: the set a changed set session moves to. */
  function nextMcpSet(): Extract<McpSet, { mode: "only" }> {
    const servers = (catalog?.servers ?? [])
      .filter(s => shown.mcpDesired[s.name])
      .map(s => s.name)
      .sort();
    const enableForProject = (catalog?.servers ?? [])
      .filter(s => shown.mcpDesired[s.name] && s.projectDisabled)
      .map(s => s.name)
      .sort();
    return {
      mode: "only",
      servers,
      ...(enableForProject.length > 0 ? { enableForProject } : {}),
    };
  }

  async function handleApply(opts?: {
    accountOnly?: boolean;
    forceAccount?: boolean;
  }) {
    setError(null);
    try {
      // Live-plane fields apply in place; a set session's MCP set relaunches
      // (issue #6171), last.
      const codexApplied = await applyLivePlaneChanges(opts);
      // #3962 (L1, R14): the runner re-fitted an effort that was not sent, so
      // the dialog stays open and names it in the re-fit line.
      const refit = codexApplied?.nativeEffortRefit;
      if (refit) {
        setCodexDraft({
          model: codexApplied?.nativeModel ?? shownCodex.model,
          effort: refit.to ?? "",
          refit: { from: refit.from, to: refit.to ?? "" },
        });
        return;
      }
      onClose();
    } catch (e) {
      // Issue #6742: a switch refused at the usage limit asks for confirmation
      // instead of showing the refusal. A forced request is never refused there
      // (the server binds it, accountHeadroom.ts); this guard stops a loop.
      const refusal = readAccountExhausted(e);
      if (
        refusal &&
        stagedKind === "account" &&
        !opts?.forceAccount &&
        draft.accountForced !== true
      ) {
        setExhaustedRefusal(refusal);
        return;
      }
      // Issue #6742: an at-limit refusal the confirm does not take (a forced
      // switch the server still refused) names the limit in the same words,
      // never the server's text, which tells an API client to send forceAccount.
      if (refusal) {
        setError(
          `${exhaustedLimitText(refusal.exhaustion)} The switch was refused, so the session stays on its account.`
        );
        return;
      }
      // Issue #6617 (D7-1): a refused mode change (a running tmux or pty
      // session) carries a message saying how to make it; show it as is.
      setError(
        apiErrorServerMessage(e) ??
          (e instanceof Error ? e.message : "Failed to apply changes")
      );
    }
  }

  // R5: MCP toggle handlers passed to the extracted McpServersSection — the
  // draft records only the servers the user toggled (#5660); `shown` overlays
  // them on the live MCP status.
  const setMcpServer = (name: string, enabled: boolean) =>
    setDraft(d => ({
      ...d,
      mcpDesired: { ...d.mcpDesired, [name]: enabled },
    }));
  const setAllMcpServers = (enabled: boolean) =>
    setDraft(d => {
      const next = { ...d.mcpDesired };
      for (const s of catalog?.servers ?? []) next[s.name] = enabled;
      return { ...d, mcpDesired: next };
    });

  return (
    <>
      <div
        className="flex w-[min(32rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-2xl"
        style={{ maxHeight: "85vh" }}
      >
        {/* Header */}
        <div className="flex items-center gap-2 border-b border-[var(--app-border)] px-4 py-3">
          {/* Round 14: a real DialogTitle (the Radix host labels the dialog by it). */}
          <DialogTitle className="text-sm font-semibold text-[var(--app-fg)]">
            Session Configuration
          </DialogTitle>
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            aria-label="Close"
            className="ml-auto h-auto rounded-full p-1 font-normal"
          >
            ✕
          </Button>
        </div>

        {/* Body */}
        <div className="flex flex-col gap-3 overflow-y-auto px-4 py-3">
          {/* Row 1 (E9) — Account | Permission Mode. Account takes everything
            to the left; Permission Mode is the fixed narrow right column. */}
          <div className="flex items-start gap-2" data-testid="config-row-1">
            {/* Account (R4) — a Create-page-style row opening the shared
              AccountSelectorModal in `stage` scope (round 14: selection only —
              the pick lands in the draft and Apply performs the switch),
              filtered by the session's CLI. E9 `.ddl`: entity chip · email
              (ellipsized) · `›`. Shows the STAGED account while one is pending.
              #7282: a Claude session only; any other session gets the
              read-only SessionCredentialRow (no button, nothing to choose). */}
            <div className="min-w-0 flex-1">
              <FormField label="Account">
                {accountSwitchable ? (
                  <BareButton
                    type="button"
                    onClick={() => setAccountModalOpen(true)}
                    data-testid="config-account-trigger"
                    className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2 text-xs text-[var(--app-fg)] hover:bg-[var(--app-hover)]"
                  >
                    {shownEmail ? (
                      <>
                        {/* E9 `.ddl`: the entity chip keeps its full nickname
                        (shrink-0); the EMAIL is the element that ellipsizes.
                        #6449: with no character cap, the chip stops at 60% so
                        the email keeps room (a wrapper, because the chip's own
                        max-w-full would race a max-width class). */}
                        <span className="flex min-w-0 max-w-[60%] shrink-0">
                          <AccountChip
                            email={shownEmail}
                            label={accountLabel}
                            monogram={accountMonogram}
                          />
                        </span>
                        <span className="min-w-0 truncate text-[var(--app-hint)]">
                          {shownEmail}
                        </span>
                      </>
                    ) : stagedKey ? (
                      <>
                        {/* #4823: a STAGED key names itself the way a bound key
                        does — "Anthropic API · <label>" (label, else masked).
                        #6771 (F3): a key stored on another node than the
                        session's owner adds its home, "<label> (<home>)", as
                        the row reads after Apply; the owner's own id is passed
                        only for a session another node owns (XR-9). */}
                        <span className="flex min-w-0 max-w-[60%] shrink-0">
                          <AccountChip
                            email={API_KEY_CHIP_IDENTITY}
                            label={stagedKeyName}
                          />
                        </span>
                        <span
                          data-testid="config-account-api-key"
                          className="min-w-0 truncate text-[var(--app-hint)]"
                        >
                          {apiKeyCredentialLabel(stagedKeyName)}
                        </span>
                      </>
                    ) : resolvedAccount.source === "api-key" &&
                      resolvedAccount.label ? (
                      <>
                        {/* #4568: an API-key session names its KEY: it binds no
                        account (a staged account switch above still wins). */}
                        <span className="flex min-w-0 max-w-[60%] shrink-0">
                          <AccountChip
                            email={API_KEY_CHIP_IDENTITY}
                            label={resolvedAccount.keyName}
                          />
                        </span>
                        <span
                          data-testid="config-account-api-key"
                          className="min-w-0 truncate text-[var(--app-hint)]"
                        >
                          {resolvedAccount.label}
                        </span>
                      </>
                    ) : (
                      <span className="truncate text-[var(--app-hint)]">
                        {resolvedAccount.source === "pending"
                          ? "Resolving account…"
                          : "No account recorded"}
                      </span>
                    )}
                    <ChevronIcon
                      className="ml-auto h-3 w-3 shrink-0 text-[var(--app-hint)]"
                      collapsed
                    />
                  </BareButton>
                ) : (
                  <SessionCredentialRow api={api} session={session} />
                )}
              </FormField>
            </div>
            {/* Permission Mode — LIVE plane (#3350 Task 5). `plane="live"` sources
              options from the IN-SESSION-switchable set: claude/codex render their
              full mode dropdown; gemini/opencode expose no in-session modes, so the
              picker renders one grayed-out "default" instead of a spawn pair. This
              closes the live incoherence where the modal offered gemini a YOLO that
              threw client-side / 400'd server-side (useSessionActions flavor gate). */}
            <div
              className="shrink-0"
              style={{ width: NARROW_COL_PX }}
              data-testid="config-narrow-col-1"
            >
              {/* `compactLabel` (round 10): "Permission Mode" stays on ONE line
                inside the 118px column, info icon pinned to the column's right. */}
              <PermissionModeSelector
                permissionMode={shown.permissionMode}
                flavor={agent}
                isDisabled={fields.permissionMode.disabled}
                compactLabel
                plane="live"
                onChange={mode =>
                  setDraft(d => ({ ...d, permissionMode: mode }))
                }
              />
            </div>
          </div>

          {/* Issue #4523 (D-4523-1 A): the shown account's usage meters — a
            full-width sibling between Row 1 and Row 2, inside neither row, so
            the E9 grid and its fixed right column are untouched. Account-global
            usage, the same envelope as the Account Usage page; nothing renders
            without an envelope, for a non-Claude session or a shown key. */}
          {accountUsage && (
            <SessionAccountUsageMeters
              usage={accountUsage}
              view={usageViewFor("anthropic")}
            />
          )}

          {/* Row 2 (E9 → round 10) — Model | Effort (Claude only). TWO native
            drop-downs, each under its OWN heading. Model = the Create page's
            catalog select (`ModelEffortRow`'s `UiSelect` over `useClaudeModels`:
            "Default" + every live Anthropic model, one flat list — operator
            ruling 2026-09-07: NOT the in-chat ModelModePicker menu, which
            buried older models under "More models" and duplicated the Effort
            control). Effort = a native select over the levels the effective
            model supports (live catalog, static fallback). Effort sits in the
            SAME fixed narrow column as Permission Mode above, so the two share
            a left edge. */}
          {claudeModelRow && (
            <div className="flex items-start gap-2" data-testid="config-row-2">
              <div className="min-w-0 flex-1">
                <FormField label="Model">
                  <UiSelect
                    value={modelSelectValue}
                    disabled={fields.modelMode.disabled}
                    data-testid="config-model-select"
                    onChange={e => onModelSelect(e.target.value)}
                  >
                    {/* Issue #2506 (2026-09-08 addendum AC1): when the session
                      is genuinely on the default (no mode/raw pin), NAME the
                      running model here instead of a bare "Default", so this
                      select agrees with the composer chip (which shows
                      resolvedModel). Only in the genuine-default case does
                      resolvedModel represent what "" resolves to — a mode/raw
                      pin resolves elsewhere, so those keep the generic label. */}
                    <option value="">
                      {current.modelMode === "default" &&
                      !current.rawModel &&
                      session.resolvedModel
                        ? formatModelName(session.resolvedModel)
                        : "Default"}
                    </option>
                    {/* A session running on a MODE (set via the in-chat picker,
                      no raw id) keeps that as a selectable current entry. */}
                    {current.modelMode !== "default" && (
                      <option
                        value={`${MODE_OPTION_PREFIX}${current.modelMode}`}
                      >
                        {MODEL_MODE_LABELS[current.modelMode]}
                      </option>
                    )}
                    {/* A raw id the live catalog does not list (custom /
                      retired) stays selectable so the select never shows a
                      wrong value. */}
                    {shown.rawModel &&
                      !claudeModels.some(
                        m => catalogOptionValue(m.id) === shown.rawModel
                      ) && (
                        <option value={shown.rawModel}>
                          {formatModelName(shown.rawModel)}
                        </option>
                      )}
                    {claudeModels.map(m => (
                      <option key={m.id} value={catalogOptionValue(m.id)}>
                        {m.displayName}
                      </option>
                    ))}
                  </UiSelect>
                </FormField>
              </div>
              <div
                className="shrink-0"
                style={{ width: NARROW_COL_PX }}
                data-testid="config-narrow-col-2"
              >
                <FormField label="Effort">
                  <UiSelect
                    value={shown.effort ?? ""}
                    disabled={fields.modelMode.disabled}
                    data-testid="config-effort-select"
                    onChange={e =>
                      setDraft(d => ({
                        ...d,
                        effort: (e.target.value || undefined) as
                          | EffortLevel
                          | undefined,
                      }))
                    }
                  >
                    <option value="">Default</option>
                    {effortLevels.map(level => (
                      <option key={level} value={level}>
                        {EFFORT_LEVEL_LABELS[level]}
                      </option>
                    ))}
                  </UiSelect>
                </FormField>
              </div>
            </div>
          )}

          {/* #3348: non-claude ACTIVE-model display (read-only). The claude Row 2
            above is gated by claudeModelRow (the claude-modes catalog, Claude flavor);
            gemini and opencode show their model here, read-only, from the spawn
            selection recorded on metadata.nativeModel. #3962 PR-1: a Codex session
            whose manifest is live on the codex-native catalog gets editable Model
            and Effort rows instead (CodexLiveModelRows), applied in place from the
            next turn.
            TODO(follow-up-issue): the account part. A Codex account switch needs a
            per-flavor respawn base (server/src/sync/respawnBase.ts hardcodes
            agent:"claude") and a resume across Codex homes; #3962 PR-2 delivers
            it, and until then the Account row stays read-only (#7282). */}
          {!claudeSession && liveCodex && (
            <CodexLiveModelRows
              recordedModel={recordedCodex.model || undefined}
              draft={shownCodex}
              disabled={actions.isPending}
              status={codexStatus}
              onChange={setCodexDraft}
            />
          )}
          {!claudeSession && !liveCodex && (
            <div
              className="flex flex-col gap-1"
              data-testid="config-native-model"
            >
              <FormField label="Model">
                <div
                  className="flex h-9 items-center rounded-md border border-dashed border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2.5 text-sm text-[var(--app-hint)]"
                  data-testid="config-native-model-value"
                >
                  {session.metadata?.nativeModel ??
                    session.resolvedModel ??
                    "Default"}
                </div>
              </FormField>
              {agent === "codex" && (
                <p className="text-xs text-[var(--app-hint)]">
                  Changing the model recreates the session — create a new Codex
                  session with the model you want.
                </p>
              )}
            </div>
          )}

          {/* MCP Servers — collapsible subsection (R5): the subheading IS the
            header, Enable/Disable-All only when expanded. Live toggles for a
            session without a chosen set; a set session relaunches (#6171). */}
          {fields.mcpServers.visible && (
            <McpServersSection
              servers={catalog?.servers ?? []}
              isLoading={mcpCatalog.isLoading}
              desired={shown.mcpDesired}
              disabled={fields.mcpServers.disabled}
              onToggleServer={setMcpServer}
              onSetAll={setAllMcpServers}
              projectEnableNote={
                setSessionServers
                  ? "Applying this also turns these on for this project."
                  : "Turning these on also turns them on for this project."
              }
              note={
                setSessionServers
                  ? "This session started with a chosen set of MCP servers, which Claude Code reads at start, so applying a change relaunches it."
                  : undefined
              }
            />
          )}

          {/* Cache-impact estimate (R8) — heuristic, shown BEFORE applying. */}
          {hasChanges && impact.bustsCache && (
            <div className="rounded-md border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2 text-xs text-[var(--app-fg)]">
              <span className="font-medium text-amber-500">
                ⚠ Prompt-cache impact
              </span>
              <p className="mt-1 text-[var(--app-hint)]">{impact.reason}</p>
              {impact.estimatedUsd != null && (
                <p className="mt-0.5 text-[var(--app-hint)]">
                  Est. ≈ ${impact.estimatedUsd.toFixed(2)} on the next turn
                  (heuristic).
                </p>
              )}
            </div>
          )}

          {error && (
            <div className="rounded-md border border-[var(--app-badge-error-text)] bg-[var(--app-secondary-bg)] px-3 py-2 text-xs text-[var(--app-badge-error-text)]">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col gap-2 border-t border-[var(--app-border)] px-4 py-3">
          {isDisconnected && (
            <div
              className="rounded-md border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-3 py-2 text-xs text-[var(--app-hint)]"
              data-testid="config-disconnected-note"
            >
              This session is disconnected — saved changes apply automatically
              when it reconnects.
            </div>
          )}
          <div className="flex items-center gap-2">
            {/* Copy params (R7) — footer lower-left (operator round 12,
                2026-09-07: "move the 'copy launch params' button down to the
                lower left corner … change the text to just 'Copy params'").
                `mr-auto` pins it left; Cancel / Save-or-Apply keep the right. */}
            <Button
              type="button"
              variant="outline"
              onClick={() => void copy(buildCopyText())}
              data-testid="config-copy-params"
              className="mr-auto h-auto rounded-md px-2 py-1 text-xs font-normal text-[var(--app-hint)] hover:bg-[var(--app-hover)] hover:text-[var(--app-fg)]"
            >
              {copied ? "Copied ✓" : "Copy params"}
            </Button>
            <Button
              type="button"
              variant="ghostStatic"
              onClick={onClose}
              className="h-auto rounded-md px-3 py-1.5 text-xs font-normal hover:text-[var(--app-fg)]"
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="accent"
              onClick={() => void pApply.apply(handleApply)}
              disabled={!hasChanges || pApply.blocked(actions, accountActions)}
              data-testid="config-apply"
              className="inline-flex h-auto items-center gap-1.5 rounded-md px-3 py-1.5 text-xs text-[var(--app-accent-fg)] hover:opacity-100"
            >
              {(actions.isPending || accountActions.isPending) && (
                <Spinner
                  size="sm"
                  label={isDisconnected ? "Saving" : "Applying"}
                  className="h-3 w-3"
                />
              )}
              {isDisconnected ? "Save changes" : "Apply changes"}
            </Button>
          </div>
        </div>
      </div>
      <AccountSelectorModal
        isOpen={accountModalOpen}
        onClose={() => setAccountModalOpen(false)}
        api={api}
        // Round 14 (item 7): stage the pick; `handleApply` performs the switch.
        scope="stage"
        sessionId={session.id}
        // #4464: an add from the picker stores the login on the session's node.
        addTargetNodeId={effectiveNodeId ?? undefined}
        currentAccountEmail={shownEmail}
        sessionFlavor={flavor}
        selectedAccountUuid={shownAccountUuid}
        // Issue #6742: lock rows on the model the session runs after Apply.
        modelFamily={
          claudeSession
            ? resolveModelFamily(shown.rawModel || shown.modelMode)
            : null
        }
        onSelect={(uuid, opts) =>
          setDraft(d => ({
            ...d,
            paymentMethod: { kind: "account", accountUuid: uuid },
            accountForced: opts?.forceAccount === true,
          }))
        }
        // Issue #4823 / #6542: the Anthropic keys a session this node owns can
        // bill, shared ones included (Claude sessions only). A pick stages the
        // row's bindingRef; Apply performs the switch.
        apiKeys={claudeSession ? anthropicKeys : undefined}
        apiKeysUnavailableHints={
          claudeSession ? apiKeysUnavailableHints : undefined
        }
        selectedApiKeyId={selectedKeyRef}
        onSelectApiKey={
          claudeSession
            ? apiKeyId =>
                setDraft(d => ({
                  ...d,
                  paymentMethod: { kind: "api-key", apiKeyId },
                  accountForced: false,
                }))
            : undefined
        }
        apiKeysDisabledReason={keysDisabledReason}
      />
      {/* Issue #6742: Apply was refused at the usage limit — warn, never block. */}
      <ConfirmDialog
        isOpen={exhaustedRefusal !== null}
        onClose={() => setExhaustedRefusal(null)}
        title="This account is at its usage limit"
        description={
          exhaustedRefusal
            ? exhaustedRefusalText(exhaustedRefusal.exhaustion)
            : ""
        }
        confirmLabel="Use anyway"
        confirmingLabel="Switching…"
        isPending={accountActions.isPending}
        onConfirm={async () => {
          setExhaustedRefusal(null);
          await handleApply({ accountOnly: true, forceAccount: true });
        }}
      />
    </>
  );
}
