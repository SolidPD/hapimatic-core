// SPDX-License-Identifier: AGPL-3.0-only
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { ApiClient } from "@/api/client";
import type { SessionSummary } from "@/types/api";
import { BareButton } from "@/components/ui/BareButton";
import { Spinner } from "@/components/Spinner";
import { useToast } from "@/components/Toast";
import { useFederatedSessions } from "@/hooks/queries/useFederatedSessions";
import { useSessions } from "@/hooks/queries/useSessions";
import {
  useUpdateStatus,
  useStageUpdate,
  useTriggerUpdate,
  useCancelDeferral,
  requestUpdateCheck,
  type UpdateMode,
  type UpdateStatus,
} from "@/hooks/useUpdateStatus";
import { useVersion } from "@/hooks/useVersion";
import { useOptionalAppContext } from "@/lib/app-context";
import {
  getClientVersion,
  getVersionMismatch,
  versionPairKey,
} from "@/lib/app-version";
import { errorReporter } from "@/lib/error-reporter";
import { queryKeys } from "@/lib/query-keys";
import { reloadWhenVisible } from "@/lib/safe-reload";
import {
  activateSwUpdate,
  autoActivateSwUpdateForMismatch,
  hasMismatchAutoAttempted,
  isReloadHeldForPins,
  isSwUpdatePending,
  onSwUpdateAvailable,
  reportClientVersionMismatch,
  requestSwUpdateCheck,
  subscribeReloadHeldForPins,
} from "@/lib/sw-update";

/**
 * #7310 (F1): what the banner row and its toast say while a reload waits for
 * staged Pins answers this device could not save. Neutral, because a failed
 * chunk load alone can start the wait, with no update behind it.
 */
export const PINS_HOLD_TEXT =
  "The app needs to reload, but this device could not save your staged Pins answers: Submit or clear them first. A refresh now loses them.";

/** #7310 (F1): whether a reload waits for unsaved Pins answers. */
function useReloadHeldForPins(): boolean {
  return useSyncExternalStore(
    subscribeReloadHeldForPins,
    isReloadHeldForPins,
    isReloadHeldForPins
  );
}

/**
 * The update-availability flow (issue #3057, relocated by #3277) — ONE truthful,
 * phase-aware flow for both the VM binary-update pipeline (#1006/#2589) and the
 * service-worker asset refresh (#1793). Until #3277 it was a single mint bar below
 * the title bar; it is now three mounts that share one phase:
 *
 *  - {@link UpdateReloadEngine} — headless, mounted in BrandedFrame for as long as
 *    the app chrome is up. It owns the always-on effects: the first-seen server
 *    version, the once-guarded terminal reload, its stall timer, and the SW
 *    activation. They run whether or not the settings drawer is open (#3277 R5).
 *  - the gear count — {@link useUpdateAlertCount} feeds the shared `CountBadge`
 *    on the header's settings gear, shown whenever the banner has a row. Signed
 *    out, BrandedFrame shows no count: the drawer only mounts after sign-in.
 *  - {@link UpdateDrawerBanner} — the tap-to-update banner and its confirm dialog,
 *    inside the settings drawer under its "Settings" heading.
 *
 * The flow itself is exported in two parts (#6215): {@link useHapimaticUpdatePhase}
 * (phase, label, icon and spinner; no mutations) for a surface that only shows the
 * update, and {@link useHapimaticUpdateFlow} with {@link HapimaticUpdateDialog}
 * for the one component that owns the confirm dialog (today the banner).
 *
 * All three take their phase from {@link derivePhase}, fed by the shared
 * `updateStatus` query and a page-scoped store (the terminal-reload flags and the
 * acknowledged failure), so the badge and the banner never disagree.
 *
 * ## Lifecycle (durable two-phase updater)
 *
 * The phase comes from `/api/update-status`'s durable `job` record — NOT
 * from a resolved mutation, since an HTTP 202 is launch acceptance, not
 * completion (expert-review S-1). The flow:
 *
 *   available → [click: stage] → staging (spinner) → ready → [dialog: confirm]
 *     → applying (spinner, tolerant of the self-restart) → succeeded
 *     → SW check → guarded reload
 *
 *  - **available:** versioned copy; the first click starts the non-disruptive
 *    download (`useStageUpdate`) — it does NOT open the confirm dialog yet (R2).
 *  - **staging:** a spinner rides the banner for the whole durable staging phase;
 *    duplicate starts are disabled (R2).
 *  - **ready:** the existing #2589 restart/session dialog opens — automatically
 *    if this click initiated the stage, or on a later click if the update was
 *    already staged (R3). "Later" closes it without applying; the ready update
 *    remains offered (R4).
 *  - **applying:** the dialog closes; one "Updating…" state shows and tolerates
 *    the server disappearing as it restarts itself (R5). "Update when idle"
 *    keeps its pending/cancel UI and never reloads on deferral acceptance (R4).
 *  - **succeeded:** the terminal reload waits for the target server to be healthy,
 *    then asks the SW to check for the new worker and activates it through the
 *    visibility-guarded path (R5/R8). A persisted "reloaded-for" flag makes this
 *    fire once per update target — the post-reload page stays quiet (no reload
 *    loop) — and a per-mount latch keyed to the target keeps a same-page double
 *    fire out while still letting a second update applied in the same open page
 *    reload (#5651). It fires only in a page that first saw the server on an
 *    older version, and a stalled reload turns into a tappable "reload to
 *    finish" row (#4924).
 *  - **failed / timeout:** one actionable row with retry/error copy; the update
 *    is never silently hidden nor falsely reported complete (R7).
 *
 * A standalone SW-only refresh (fresh static assets, no pipeline update) renders
 * the SAME banner with truthful GENERIC copy (never the old version number) and a
 * single click that activates safely (R1/R8).
 *
 * ## Version mismatch (#3491)
 *
 * The bundle carries its own version (`__APP_VERSION__`). When it differs from
 * the server's AND a new worker is waiting, this page is running a previous
 * deploy's precached bundle: the phase is `mismatch` (the gear badge and the
 * drawer banner), and the engine activates the waiting worker by itself once no
 * session — local or federated — is responding, through the same
 * SKIP_WAITING → controllerchange → reloadWhenVisible chain a tap uses. While a
 * session is responding, a single toast says the reload is waiting. A per-tab,
 * per-pair guard in sessionStorage allows one automatic attempt; after it the
 * phase degrades to the tap-only `sw-only` row. A same-version waiting worker
 * never auto-activates: it keeps the #1793 tap.
 */

/** How long to wait for the new SW after apply before offering a manual Reload (R5). */
const SW_ACTIVATE_TIMEOUT_MS = 8000;

/** Port-scoped flag: the target version this browser has already reloaded onto. */
const RELOADED_KEY = `hapi:update-reloaded-for::${
  typeof window !== "undefined" ? window.location.origin : ""
}`;

function readReloadedFor(): string | null {
  try {
    return localStorage.getItem(RELOADED_KEY);
  } catch {
    return null;
  }
}
function markReloadedFor(version: string): void {
  try {
    localStorage.setItem(RELOADED_KEY, version);
  } catch {
    // A disabled/full store just means the once-guard degrades to per-mount; the
    // terminalFiredForRef still prevents a same-mount double reload of one target.
  }
}

/**
 * The first real server version this PAGE saw (#4924). Module scope, not a ref:
 * the app remounts BrandedFrame during its auth bootstrap, and a per-mount ref would
 * forget what the page loaded against. It resets on reload, the only point at
 * which the page can pick up new assets. A page that first saw the server already
 * on a job's target loaded after that update, so it starts no reload flow; if it
 * still runs an older precached shell, the banner's sw-only row offers the new worker.
 */
let firstServerVersion: string | null = null;
const REAL_VERSION = /^\d+\.\d+\.\d+/;

function noteServerVersion(version: string | undefined): void {
  if (firstServerVersion === null && version && REAL_VERSION.test(version)) {
    firstServerVersion = version;
  }
}

/**
 * Page-scoped UI state (#3277). It lived in the single bar's `useState` until the
 * bar was split: the engine writes it, and the badge and the banner read it, but
 * they mount in different places (the banner only while the drawer is open), so it
 * moved to module scope like `firstServerVersion`. It resets on reload, which is
 * where the terminal-reload flow ends.
 */
interface UpdateUiState {
  /** The terminal reload started: the engine asked for the new worker. */
  reloadInFlight: boolean;
  /** The new worker did not arrive within SW_ACTIVATE_TIMEOUT_MS. */
  reloadStalled: boolean;
  /** The user acknowledged a rolled-back failure that left nothing to re-stage. */
  failureDismissed: boolean;
  /**
   * #3491: this bundle's version and the server's, set by the engine while they
   * differ (both null otherwise). The engine reads `/api/version`; the badge and
   * the banner read these, so they need no query of their own.
   */
  mismatchClient: string | null;
  mismatchServer: string | null;
  /** #3491: the client|server pair the engine auto-activated for in this page. */
  mismatchAutoFiredFor: string | null;
}

const INITIAL_UI_STATE: UpdateUiState = {
  reloadInFlight: false,
  reloadStalled: false,
  failureDismissed: false,
  mismatchClient: null,
  mismatchServer: null,
  mismatchAutoFiredFor: null,
};
let uiState: UpdateUiState = INITIAL_UI_STATE;
const uiListeners = new Set<() => void>();

function setUiState(patch: Partial<UpdateUiState>): void {
  const keys = Object.keys(patch) as (keyof UpdateUiState)[];
  if (keys.every(key => uiState[key] === patch[key])) return;
  uiState = { ...uiState, ...patch };
  for (const listener of uiListeners) listener();
}

function subscribeUiState(listener: () => void): () => void {
  uiListeners.add(listener);
  return () => {
    uiListeners.delete(listener);
  };
}

function getUiState(): UpdateUiState {
  return uiState;
}

/** Reactive read of the page-scoped update UI state (#3277). */
export function useUpdateUiState(): UpdateUiState {
  return useSyncExternalStore(subscribeUiState, getUiState, getUiState);
}

/** Test-only reset of the page-scoped state (mirrors resetSwUpdateForTests). */
export function resetUpdateBadgeStateForTests(): void {
  firstServerVersion = null;
  uiState = INITIAL_UI_STATE;
  deferredToastShownFor.clear();
  for (const listener of uiListeners) listener();
  for (const t of handoffTimers) clearTimeout(t);
  handoffTimers = [];
  try {
    sessionStorage.removeItem(REFRESH_HANDOFF_KEY);
  } catch {
    // no store, nothing to clear
  }
}

/**
 * Whether a new service worker is waiting. The signal is one-shot and can fire
 * before a surface mounts, so read the latch on mount AND subscribe (R9).
 */
function useSwPending(): boolean {
  const [swPending, setSwPending] = useState(isSwUpdatePending);
  useEffect(() => {
    if (isSwUpdatePending()) setSwPending(true);
    return onSwUpdateAvailable(() => setSwPending(true));
  }, []);
  return swPending;
}

export type BarPhase =
  | "held-for-pins"
  | "pending"
  | "available"
  | "staging"
  | "ready"
  | "applying"
  | "reloading"
  | "failed"
  | "sw-only"
  | "mismatch"
  | null;

interface PhaseInputs {
  data: UpdateStatus | undefined;
  swPending: boolean;
  reloadInFlight: boolean;
  failureDismissed: boolean;
  /**
   * #3491: this bundle is not the server's version and the automatic activation
   * has not been spent for the pair. It only changes what a waiting worker shows
   * (`mismatch` instead of `sw-only`); without one it shows nothing.
   */
  mismatch?: boolean;
  /**
   * #7310 (F1): a reload waits for staged Pins answers that exist only in
   * memory. It outranks every other phase: it is the one thing to act on.
   */
  heldForPins?: boolean;
  /**
   * #7566: false for a person the hub does not let update it. The rows that ask
   * for an update are then left out, and a row behind them is not hidden by them.
   */
  mayUpdate?: boolean;
}

/** Whether the durable job record is for the version the server offers now. */
function isJobForLatest(data: UpdateStatus | undefined): boolean {
  return (
    data?.job?.phase !== undefined &&
    data.job.targetVersion === data.latestVersion
  );
}

/**
 * The single effective phase, priority-ordered. The gear badge and the drawer
 * banner both reach it through {@link useUpdatePhase}, so the badge shows exactly
 * when the banner has a row.
 */
export function derivePhase({
  data,
  swPending,
  reloadInFlight,
  failureDismissed,
  mismatch = false,
  heldForPins = false,
  mayUpdate = true,
}: PhaseInputs): BarPhase {
  if (heldForPins) return "held-for-pins";
  const jobPhase = data?.job?.phase;
  const available = data?.updateAvailable === true;
  const jobIsForLatest = isJobForLatest(data);
  // #3491: a waiting worker on a mismatched bundle says so; same-version is sw-only.
  const waitingPhase: BarPhase = mismatch ? "mismatch" : "sw-only";
  if (mayUpdate && data?.deferred?.pending === true) return "pending";
  // #3737 defect #4: guard `applying` the same way the `failed` branch below is guarded
  // (`jobIsForLatest || !available`) so a stale/foreign-target applying job never masks a
  // genuinely-newer available update. During a real apply `target === latest`, so
  // `jobIsForLatest` holds and the healthy "Updating…" flow is unchanged; a leftover applying
  // for an older target falls through to `available` instead of pinning a permanent spinner.
  if (jobPhase === "applying" && (jobIsForLatest || !available))
    return "applying";
  // #4924: a waiting worker must still surface here — after a stalled tap the
  // page reloads onto the same old worker with `reloaded-for` already set.
  if (jobPhase === "succeeded" && jobIsForLatest)
    return reloadInFlight ? "reloading" : swPending ? waitingPhase : null;
  if (mayUpdate) {
    if (
      jobPhase === "failed" &&
      !failureDismissed &&
      (jobIsForLatest || !available)
    )
      return "failed";
    if (jobPhase === "staging" && jobIsForLatest) return "staging";
    if (available && jobPhase === "ready" && jobIsForLatest) return "ready";
    if (available) return "available";
  }
  if (reloadInFlight) return "reloading";
  if (swPending) return waitingPhase;
  return null;
}

/**
 * The client|server pair the engine published, or null when this bundle is the
 * server's version (#3491).
 */
function mismatchPairOf(state: UpdateUiState): string | null {
  return state.mismatchClient && state.mismatchServer
    ? versionPairKey(state.mismatchClient, state.mismatchServer)
    : null;
}

/**
 * Whether the automatic activation is still available for this page's pair
 * (#3491): a mismatch exists and neither this page nor an earlier page in this
 * tab has used it. Once spent, the phase degrades to the tap-only `sw-only`.
 */
function isMismatchAutoArmed(state: UpdateUiState): boolean {
  const pair = mismatchPairOf(state);
  return (
    pair !== null &&
    state.mismatchAutoFiredFor !== pair &&
    !hasMismatchAutoAttempted(pair)
  );
}

/**
 * The phase for `data`, from the same SW latch and page-scoped store every
 * surface reads. The badge and the banner both call this, so they cannot feed
 * {@link derivePhase} different inputs.
 */
function useUpdatePhase(data: UpdateStatus | undefined): BarPhase {
  const swPending = useSwPending();
  const uiState = useUpdateUiState();
  const heldForPins = useReloadHeldForPins();
  // Only a plain "no" from the hub takes the rows away: no answer, no sign-in yet
  // or an older hub leaves them, and the hub itself refuses what it must (#7566).
  const mayUpdate = useOptionalAppContext()?.user?.owner !== false;
  return derivePhase({
    data,
    swPending,
    reloadInFlight: uiState.reloadInFlight,
    failureDismissed: uiState.failureDismissed,
    mismatch: isMismatchAutoArmed(uiState),
    heldForPins,
    mayUpdate,
  });
}

/**
 * The gear badge's count (#3277): 1 whenever the banner has a row (to tap, or
 * spinning while an update stages, applies or reloads), else 0.
 * The status is single-instance today; a fleet view would sum here.
 */
export function useUpdateAlertCount(): number {
  const { data } = useUpdateStatus();
  return useUpdatePhase(data) === null ? 0 : 1;
}

/**
 * Headless (#3277 R5): the update flow's always-on effects. Mount it once, in a
 * place that stays mounted while the app chrome is up (BrandedFrame), never in
 * the drawer, or an applied update would only finish reloading with the drawer open.
 */
export function UpdateReloadEngine(): ReactElement | null {
  const { data } = useUpdateStatus();
  const swPending = useSwPending();
  const uiState = useUpdateUiState();
  const { reloadInFlight } = uiState;
  const api = useOptionalAppContext()?.api ?? null;
  // #3491: this bundle's version against the server's. `/api/version` is read
  // once per page (staleTime Infinity), so this is the server this page loaded
  // against — which is exactly when a stale precached bundle is detectable.
  const { data: versionInfo } = useVersion();
  const mismatch = getVersionMismatch(getClientVersion(), versionInfo?.version);
  const mismatchClient = mismatch?.client ?? null;
  const mismatchServer = mismatch?.server ?? null;
  // The target the terminal effect last acted on (#5651). Keyed to the target, not
  // a boolean: the load-time early returns use it up for update T, and a later
  // update T2 in the same mount must still start its reload flow.
  const terminalFiredForRef = useRef<string | null>(null);
  // #7310 (F1): one toast each time a reload starts to wait for staged Pins
  // answers this device could not save.
  const heldForPins = useReloadHeldForPins();
  const { showToast } = useToast();
  useEffect(() => {
    if (heldForPins) showToast(PINS_HOLD_TEXT, { type: "warning" });
  }, [heldForPins, showToast]);

  const jobPhase = data?.job?.phase;
  const target = data?.job?.targetVersion;
  const current = data?.currentVersion;

  // Declared BEFORE the terminal effect so the first data render records the
  // version before the terminal check reads it (effects run in order).
  useEffect(() => {
    noteServerVersion(current);
  }, [current]);

  // Completion → drive the terminal reload once per target (R5/R6/R8, #5651). We
  // only reload when the browser is actually stale: the server now runs the job's
  // target AND this page first saw it on another version (#4924 — `job.json` is
  // never deleted, so a `succeeded` record outlives its update and must not start
  // a reload in a page that loaded afterwards). A persisted "reloaded-for" flag also
  // records that this browser already started the reload flow for the target, so
  // it never re-fires; a page still on the old worker gets the sw-only row instead.
  useEffect(() => {
    const completed =
      !!target &&
      current === target &&
      (jobPhase === "succeeded" || jobPhase === "applying");
    if (!completed || terminalFiredForRef.current === target) return;
    terminalFiredForRef.current = target;
    if (firstServerVersion === target) {
      // This page loaded after the update, so it starts no reload flow. It may
      // still run an older shell from the outgoing worker's precache (a reload
      // during the restart), so look for the new worker once: if one installs,
      // the banner's manual sw-only row offers it.
      requestSwUpdateCheck();
      return;
    }
    if (readReloadedFor() === target) {
      // Steady state: this browser already ran the reload flow for this target.
      return;
    }
    markReloadedFor(target); // mark BEFORE reloading so the reloaded page is quiet
    setUiState({ reloadInFlight: true });
    requestSwUpdateCheck(); // ask the SW machinery for the new worker (self-clearing)
  }, [jobPhase, target, current]);

  // The stall timer lives in its own effect (#4924): inside the terminal effect it
  // was cleared by that effect's cleanup when the phase moved from `applying` to
  // `succeeded`, and the early return on the terminal latch never re-armed it, so
  // the bar spun on "Update complete — reloading…" with no way out. An engine
  // that remounts mid-reload re-arms it, since the flag is page-scoped (#3277).
  useEffect(() => {
    if (!reloadInFlight) return;
    const t = setTimeout(
      () => setUiState({ reloadStalled: true }),
      SW_ACTIVATE_TIMEOUT_MS
    );
    return () => clearTimeout(t);
  }, [reloadInFlight]);

  // A waiting SW appeared during the terminal flow → activate it through the
  // visibility-guarded path (never a raw location.reload — R8, #1793/#3053).
  // The engine subscribes for itself: the banner may not be mounted when it lands.
  useEffect(() => {
    if (reloadInFlight && swPending) activateSwUpdate();
  }, [reloadInFlight, swPending]);

  // #3491: publish the mismatch for the badge and the banner (they read the
  // store, not the query), and record it once per pair. Telemetry waits for
  // sign-in: the error reporter drops rows until App initializes it, and the
  // per-pair latch would otherwise swallow the row for the rest of the page.
  useEffect(() => {
    setUiState({ mismatchClient, mismatchServer });
  }, [mismatchClient, mismatchServer]);
  const signedIn = api !== null;
  useEffect(() => {
    if (signedIn && mismatchClient && mismatchServer) {
      reportClientVersionMismatch(mismatchClient, mismatchServer);
    }
  }, [signedIn, mismatchClient, mismatchServer]);

  // #3491: the automatic activation needs a real mismatch (published above, so
  // the phase already reads `mismatch`), a waiting worker, an unspent guard for
  // the pair, and a signed-in page: the busy check reads the session lists,
  // which need the API. Signed out (and during the auth bootstrap, before the
  // API exists) it waits; the footer still shows both versions, and the first
  // signed-in render arms it.
  const pair = mismatchPairOf(uiState);
  if (pair !== null && swPending && api && isMismatchAutoArmed(uiState)) {
    return <MismatchAutoActivator api={api} pair={pair} />;
  }
  return null;
}

/** #3491: the pairs whose "reload waits for this turn" toast this page showed. */
const deferredToastShownFor = new Set<string>();

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

function isDocumentVisible(): boolean {
  return document.visibilityState === "visible";
}

/** Reactive `document.visibilityState === "visible"` (#3491). */
function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    isDocumentVisible,
    () => true
  );
}

/**
 * #6184 S1: the server's `isBlockingThinking` (server/src/update/deferredApply.ts)
 * on the client. A session counts as responding only while it is active and
 * neither rate-limited nor blocked on a TUI prompt, because those can keep a
 * stale `thinking` flag for hours (an offline peer's session is cached with
 * `active: false`).
 */
export function isBlockingSession(s: SessionSummary): boolean {
  return (
    s.thinking === true &&
    (s.active ?? true) &&
    !s.blockedOnTuiPrompt &&
    !s.rateLimited
  );
}

/**
 * #3491: activate the waiting worker for a version mismatch the moment no
 * session is responding. Mounted by the engine only while that activation is
 * armed, so the session lists are read only then.
 *
 * SKIP_WAITING reloads EVERY tab of this origin (sw.ts clients.claim() fires
 * controllerchange in each), so the gate is global — any local or federated
 * session `thinking` — not the session this tab shows. It fails closed: until
 * both lists have loaded, and after either fails, nothing fires (useSessions
 * returns an empty list while it loads, which would otherwise read as idle).
 * While busy, one toast explains the wait; the effect re-runs when the lists
 * report no session thinking. `thinking` can drop between tool calls, so a
 * reload may land there — bounded by the one-shot guard, and a session keeps
 * running server-side and reconnects.
 *
 * It also waits for this tab to be visible. A worker activated from a hidden
 * tab hands its reload to reloadWhenVisible, which runs it on resume without
 * looking at the sessions again — and a turn may have started meanwhile. So the
 * decision is taken (or re-taken) when the tab comes back, with the lists as
 * they are then.
 */
function MismatchAutoActivator({
  api,
  pair,
}: {
  api: ApiClient;
  pair: string;
}): null {
  const local = useSessions(api);
  const federated = useFederatedSessions(api);
  const { showToast } = useToast();
  const known =
    local.isSuccess &&
    local.error === null &&
    federated.isSuccess &&
    federated.error === null;
  const busy =
    local.sessions.some(isBlockingSession) ||
    federated.remoteSessions.some(isBlockingSession);
  const visible = useDocumentVisible();

  useEffect(() => {
    if (!known) return;
    if (busy) {
      if (!deferredToastShownFor.has(pair)) {
        deferredToastShownFor.add(pair);
        showToast(
          "App update ready — it reloads when no session is responding.",
          { type: "info" }
        );
      }
      return;
    }
    if (!visible) return;
    if (autoActivateSwUpdateForMismatch(pair)) {
      setUiState({ mismatchAutoFiredFor: pair });
    }
  }, [known, busy, visible, pair, showToast]);

  return null;
}

/** The instance name the update copy uses (an older server may send none). */
function machineNameOf(data: UpdateStatus | undefined): string {
  return data?.machineName?.trim() || "this instance";
}

/**
 * A job record's identity (#6215): the flow records it when a stage begins, so
 * a job that reaches `failed` after that is told apart from a failed record that
 * was already there (the retry case, which must still auto-open on `ready`).
 */
function jobKeyOf(data: UpdateStatus | undefined): string | null {
  const job = data?.job;
  return job
    ? `${job.phase}|${job.targetVersion}|${job.jobId ?? ""}|${job.updatedAt}`
    : null;
}

/** What a Hapimatic-update surface shows for the current phase (#6215). */
export interface HapimaticUpdatePhaseView {
  phase: BarPhase;
  label: string;
  icon: string;
  /** Staging, applying, or reloading before the stall: the row is inert. */
  spinning: boolean;
}

function usePhaseView(
  data: UpdateStatus | undefined
): HapimaticUpdatePhaseView {
  const phase = useUpdatePhase(data);
  const { reloadStalled, mismatchClient, mismatchServer } = useUpdateUiState();
  const target = data?.job?.targetVersion;
  const machine = machineNameOf(data);

  // #4924: once the terminal reload has stalled, the row says "reload to finish"
  // and must take the tap (a spinning row is disabled and its click handler
  // returns early).
  const spinning =
    phase === "staging" ||
    phase === "applying" ||
    (phase === "reloading" && !reloadStalled);

  const label = ((): string => {
    switch (phase) {
      case "pending":
        return `Update v${data?.latestVersion} pending — waiting for sessions to finish responding`;
      case "available":
        return `Update v${data?.latestVersion} is now available. Click to update.`;
      case "staging":
        return `Downloading update v${target ?? data?.latestVersion}…`;
      case "ready":
        return `Update v${data?.latestVersion} is ready — review & apply`;
      case "applying":
        return `Updating ${machine}…`;
      case "reloading":
        return reloadStalled
          ? "Update installed — reload to finish"
          : "Update complete — reloading…";
      case "failed":
        return `Update to v${target ?? data?.latestVersion} failed${
          data?.job?.rollback ? " and was rolled back" : ""
        } — tap to retry`;
      case "held-for-pins":
        return PINS_HOLD_TEXT;
      case "sw-only":
        return "A new version of the app is ready. Tap to reload.";
      case "mismatch":
        // #3491: the page runs a previous deploy's bundle. The engine reloads it
        // by itself once no session is responding; a tap does it now.
        return `This app is out of date (v${mismatchClient}; server v${mismatchServer}). It reloads when no session is responding — tap to reload now.`;
      default:
        return "Update available";
    }
  })();

  const icon = ((): string => {
    if (spinning) return "";
    if (phase === "pending") return "⏳";
    if (phase === "failed" || phase === "held-for-pins") return "⚠";
    return "⬆";
  })();

  return { phase, label, icon, spinning };
}

/**
 * The Hapimatic update's phase, label, icon and spinner (#6215 Task 6), for a
 * surface that shows the update without owning its dialog. It reads only the
 * shared status and the page-scoped store: no mutation and no query client of its
 * own, so it renders where no query provider is mounted (the drawer test). It
 * runs no always-on effect; those stay in {@link UpdateReloadEngine}.
 */
export function useHapimaticUpdatePhase(): HapimaticUpdatePhaseView {
  const { data } = useUpdateStatus();
  return usePhaseView(data);
}

type StageMutation = ReturnType<typeof useStageUpdate>;
type TriggerMutation = ReturnType<typeof useTriggerUpdate>;
type CancelMutation = ReturnType<typeof useCancelDeferral>;

/** The #3277 update flow, as {@link useHapimaticUpdateFlow} returns it (#6215). */
export interface HapimaticUpdateFlow {
  /** The same phase view {@link useHapimaticUpdatePhase} returns. */
  view: HapimaticUpdatePhaseView;
  data: UpdateStatus | undefined;
  stage: StageMutation;
  trigger: TriggerMutation;
  cancelDeferral: CancelMutation;
  dialogOpen: boolean;
  closeDialog: () => void;
  /** The last stage, trigger, cancel or retry error, or null. */
  error: string | null;
  /** A stage this flow began is waiting for `ready` to open the dialog (R3). */
  awaitingReady: boolean;
  /** A stage, trigger or cancel call is in flight. */
  busy: boolean;
  beginStage: () => Promise<void>;
  retry: () => Promise<void>;
  /** POST /api/update-trigger. Only {@link HapimaticUpdateDialog}'s buttons call it (R4). */
  runUpdate: (mode: UpdateMode) => Promise<void>;
  runCancel: () => Promise<void>;
  /**
   * The tap: open the dialog for `ready` and `pending` (with a fresh status read),
   * retry a failure, start a stage, or reload for an app-asset refresh. Inert
   * while busy or spinning (the duplicate-start guard). It never navigates and
   * never applies.
   */
  activate: () => void;
}

/**
 * The #3277 update flow (#6215 Task 6): the stage, trigger and cancel mutations,
 * the confirm dialog's open state, the error, and the auto-open once a stage this
 * flow began reaches `ready`. Use it once, in the component that renders
 * {@link HapimaticUpdateDialog} for it. `dialogOpen` and `awaitingReady` are this
 * component's own state, never module state, so a second mount (another surface,
 * another tab) can never win the auto-open and open a dialog it does not render.
 * It runs no always-on effect; those stay in {@link UpdateReloadEngine}.
 */
export function useHapimaticUpdateFlow(): HapimaticUpdateFlow {
  const { data, refetch } = useUpdateStatus();
  const stage = useStageUpdate();
  const trigger = useTriggerUpdate();
  const cancelDeferral = useCancelDeferral();
  const view = usePhaseView(data);
  const { phase, spinning } = view;

  const [dialogOpen, setDialogOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [awaitingReady, setAwaitingReady] = useState(false);
  // The job record when the awaited stage began (see jobKeyOf).
  const stageBaselineRef = useRef<string | null>(null);

  const jobPhase = data?.job?.phase;
  const available = data?.updateAvailable === true;
  const jobIsForLatest = isJobForLatest(data);
  const jobKey = jobKeyOf(data);

  // The initiating click opens the confirm dialog once staging reaches `ready` (R3).
  // Unmounting mid-staging (closing the drawer) drops the wait, so the dialog then
  // waits for a later tap on the `ready` row instead of opening by itself. A job
  // that reaches `failed` after the stage began ends the wait (#6215), so a later
  // `ready` from somewhere else never opens the dialog unasked.
  useEffect(() => {
    if (!awaitingReady || !jobIsForLatest) return;
    if (jobPhase === "ready") {
      setDialogOpen(true);
      setAwaitingReady(false);
    } else if (jobPhase === "failed" && jobKey !== stageBaselineRef.current) {
      setAwaitingReady(false);
    }
  }, [awaitingReady, jobPhase, jobIsForLatest, jobKey]);

  const busy = stage.isPending || trigger.isPending || cancelDeferral.isPending;

  const errMsg = (err: unknown, fallback: string): string =>
    err instanceof Error ? err.message : fallback;

  const beginStage = async (): Promise<void> => {
    setError(null);
    stageBaselineRef.current = jobKey;
    setAwaitingReady(true);
    try {
      await stage.mutateAsync();
      void refetch?.();
    } catch (err) {
      setAwaitingReady(false);
      setError(errMsg(err, "Couldn't start the update. Please try again."));
    }
  };

  const retry = async (): Promise<void> => {
    setError(null);
    setUiState({ failureDismissed: false });
    if (available) {
      // A staged/apply failure that left the marker → re-stage (the actionable path).
      await beginStage();
    } else {
      // An apply that rolled back and consumed the marker → nothing to re-stage.
      // Acknowledge the failure (the instance is safely on the prior version).
      // Page-scoped, so the gear badge clears too and reopening the drawer does
      // not bring the row back (#3277).
      setUiState({ failureDismissed: true });
    }
  };

  const activate = (): void => {
    if (busy || spinning) return; // duplicate-start guard
    // #7310 (F1): the row says what to do; a tap here would only reload away
    // the answers it is waiting for.
    if (phase === "held-for-pins") return;
    setError(null);
    if (phase === "pending" || phase === "ready") {
      setDialogOpen(true);
      void refetch?.(); // 2589-4: pull fresh session counts as the dialog opens
      return;
    }
    if (phase === "failed") {
      void retry();
      return;
    }
    if (phase === "sw-only" || phase === "mismatch" || phase === "reloading") {
      activateSwUpdate();
      return;
    }
    if (phase === "available") {
      void beginStage();
    }
  };

  const runUpdate = async (mode: UpdateMode): Promise<void> => {
    setError(null);
    try {
      await trigger.mutateAsync({ mode });
      setDialogOpen(false);
      void refetch?.();
    } catch (err) {
      setError(errMsg(err, "Update failed. Please try again."));
    }
  };

  const runCancel = async (): Promise<void> => {
    setError(null);
    try {
      await cancelDeferral.mutateAsync();
      setDialogOpen(false);
      void refetch?.();
    } catch (err) {
      setError(
        errMsg(err, "Couldn't cancel the deferred update. Please try again.")
      );
    }
  };

  const closeDialog = (): void => setDialogOpen(false);

  return {
    view,
    data,
    stage,
    trigger,
    cancelDeferral,
    dialogOpen,
    closeDialog,
    error,
    awaitingReady,
    busy,
    beginStage,
    retry,
    runUpdate,
    runCancel,
    activate,
  };
}

/**
 * The #2589 restart confirm dialog (#6215 Task 6), driven by
 * {@link useHapimaticUpdateFlow}. Its Update now, Update when idle and Apply
 * anyway buttons are the only callers of `runUpdate` (R4): nothing applies an
 * update without a click here.
 */
export function HapimaticUpdateDialog({
  flow,
}: {
  flow: HapimaticUpdateFlow;
}): ReactElement {
  const {
    data,
    dialogOpen,
    closeDialog,
    error,
    busy,
    trigger,
    cancelDeferral,
    runUpdate,
    runCancel,
  } = flow;
  const pendingDeferral = data?.deferred?.pending === true;
  const sessionImpact = data?.sessionImpact;
  const machine = machineNameOf(data);

  const honestCopy =
    `A new version (v${data?.latestVersion}) is available (currently v${data?.currentVersion}). ` +
    `Updating briefly restarts this instance of Hapimatic (${machine}); active Claude Code ` +
    `sessions running on ${machine} will be interrupted, then reconnect automatically. ` +
    `Update now?`;
  const pendingCopy =
    `An update to v${data?.latestVersion} is scheduled to apply automatically once every ` +
    `Claude Code session on ${machine} has finished responding. It survives closing this ` +
    `tab and a server restart. You can apply it now or cancel it below.`;

  return (
    <Dialog open={dialogOpen} onOpenChange={open => !open && closeDialog()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Update Hapimatic</DialogTitle>
          <DialogDescription className="mt-2">
            {pendingDeferral ? pendingCopy : honestCopy}
          </DialogDescription>
        </DialogHeader>

        {/* R1: live session impact (only when the server could read it). */}
        {!pendingDeferral && sessionImpact ? (
          <p className="mt-3 text-sm text-[var(--app-muted-fg)]">
            {sessionImpact.active} active session
            {sessionImpact.active === 1 ? "" : "s"} on {machine}
            {sessionImpact.thinking > 0
              ? `, ${sessionImpact.thinking} mid-response`
              : ""}
            .
          </p>
        ) : null}

        {/* #3735: while a deferral is pending, surface the count the gate is
            actually waiting on. `blocking` is the SAME predicate the server gate
            uses (excludes stuck-but-not-inferring sessions); fall back to `thinking`
            for an older/peer server that omits it. */}
        {pendingDeferral && sessionImpact
          ? (() => {
              const blocking = sessionImpact.blocking ?? sessionImpact.thinking;
              return (
                <p className="mt-3 text-sm text-[var(--app-muted-fg)]">
                  {blocking > 0
                    ? `${blocking} session${
                        blocking === 1 ? "" : "s"
                      } still responding on ${machine} — the update applies automatically when they finish, or apply it now below.`
                    : `No sessions are blocking on ${machine} — the update should apply momentarily.`}
                </p>
              );
            })()
          : null}

        {error ? (
          <div className="mt-3 rounded-md bg-red-900/20 p-3 text-sm text-red-400">
            {error}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          {pendingDeferral ? (
            <>
              <Button
                type="button"
                variant="secondary"
                onClick={closeDialog}
                disabled={busy}
              >
                Keep waiting
              </Button>
              {/* #3735: force path. Reuses the SAME apply as "Update now" —
                  runUpdate("now") → POST /update-trigger {mode:"now"} clears the
                  deferral and fires the apply, bypassing the wedged idle-gate.
                  Reachable WITHOUT cancelling first (R3). */}
              <Button
                type="button"
                variant="default"
                onClick={() => runUpdate("now")}
                disabled={busy}
              >
                {trigger.isPending ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Spinner size="sm" label={null} className="!text-inherit" />
                    Applying…
                  </span>
                ) : (
                  "Apply anyway"
                )}
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={runCancel}
                disabled={busy}
              >
                {cancelDeferral.isPending ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Spinner size="sm" label={null} className="!text-inherit" />
                    Cancelling…
                  </span>
                ) : (
                  "Cancel update"
                )}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="secondary"
                onClick={closeDialog}
                disabled={busy}
              >
                Later
              </Button>
              {/* R4 — the deferral choice only appears when the server can report
                  session state; without it we degrade to two choices (R6). */}
              {sessionImpact ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => runUpdate("when-idle")}
                  disabled={busy}
                >
                  Update when idle
                </Button>
              ) : null}
              <Button
                type="button"
                variant="default"
                onClick={() => runUpdate("now")}
                disabled={busy}
              >
                {trigger.isPending ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Spinner size="sm" label={null} className="!text-inherit" />
                    Starting update…
                  </span>
                ) : (
                  "Update now"
                )}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The tap-to-update banner (#3277 R3), rendered in the settings drawer below the
 * "Settings" heading. It owns the update flow and renders its dialog in place
 * (#6215 PR-B); it owns no terminal effect: the engine does.
 */
export function UpdateDrawerBanner(): ReactElement | null {
  const flow = useHapimaticUpdateFlow();
  const { phase, label, icon, spinning } = flow.view;

  if (phase === null) return null;

  return (
    <>
      {/* Placement (#3277): a rounded, full-width row inside the settings drawer,
          below its pinned "Settings" heading — it replaced the persistent band
          below the title bar. The drawer is a fixed 300px wide, so the copy wraps
          left-aligned. The mint comes from the theme-driven `bg-accent` token —
          never the hardcoded #5ae6ab / the old #f59e0b amber (design-token swap
          contract). `BareButton` keeps a spinning row focusable but inert (#3462). */}
      <BareButton
        type="button"
        onClick={flow.activate}
        disabled={spinning || phase === "held-for-pins"}
        title={label}
        aria-label={label}
        className="flex w-full items-center gap-2 whitespace-normal rounded-lg bg-accent px-3 py-2 text-left text-xs font-semibold text-[var(--palette-accent-fg)] shadow-sm disabled:opacity-90"
      >
        {spinning ? (
          <Spinner size="sm" label={null} className="!text-inherit" />
        ) : (
          <span aria-hidden="true">{icon}</span>
        )}
        <span>{label}</span>
      </BareButton>

      {/* #7566: the first tap opens no dialog, so its failure is said here, until the
          update goes on from this device or another. */}
      {flow.error &&
        !flow.dialogOpen &&
        (phase === "available" || phase === "failed") && (
          <p
            role="alert"
            data-testid="update-banner-error"
            className="px-3 pt-1 text-[length:var(--text-body-dense)] text-hot"
          >
            {flow.error}
          </p>
        )}

      <HapimaticUpdateDialog flow={flow} />
    </>
  );
}

/**
 * When the page reloaded by Refresh re-reads `/api/update-status`, in ms after it
 * mounts (#3277).
 */
export const REFRESH_RECHECK_DELAYS_MS = [3000, 8000] as const;

/** Longest Refresh waits for the server to accept the check before reloading anyway. */
export const REFRESH_CHECK_WAIT_MS = 4000;

/** A hand-off older than this belongs to an abandoned reload, not this page. */
const REFRESH_HANDOFF_MAX_AGE_MS = 60 * 1000;

/** Tab-scoped note from the Refresh click to the page it reloads into (#3277). */
const REFRESH_HANDOFF_KEY = `hapi:update-recheck::${
  typeof window !== "undefined" ? window.location.origin : ""
}`;

/**
 * The reload, behind an object so tests can observe it (jsdom cannot navigate).
 * It goes through `reloadWhenVisible` (#1793): Refresh can wait up to
 * {@link REFRESH_CHECK_WAIT_MS} for the server, and a PWA backgrounded in that
 * window must not reload while hidden (the blank-shell case).
 */
export const pageReload = {
  reload: (): void => reloadWhenVisible("app-refresh"),
};

/**
 * Re-read timers of the reloaded page. Module scope, not a ref: BrandedFrame
 * remounts during the auth bootstrap (#4924), and that remount must not cancel
 * them. They run on the app's one query client, which outlives the remount.
 */
let handoffTimers: ReturnType<typeof setTimeout>[] = [];

function writeRefreshHandoff(): void {
  try {
    sessionStorage.setItem(REFRESH_HANDOFF_KEY, String(Date.now()));
  } catch {
    // A disabled store only costs the follow-up re-reads; the next poll still runs.
  }
}

/** Read and clear the hand-off; true when a recent Refresh reloaded this page. */
function takeRefreshHandoff(): boolean {
  try {
    const raw = sessionStorage.getItem(REFRESH_HANDOFF_KEY);
    if (raw === null) return false;
    sessionStorage.removeItem(REFRESH_HANDOFF_KEY);
    const at = Number(raw);
    return Number.isFinite(at) && Date.now() - at <= REFRESH_HANDOFF_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/**
 * The app Refresh button (#3277 R4; Matt's ruling U1 keeps the reload). Signed in,
 * it asks the server to check the update bucket (`POST /api/update-check`) and waits
 * up to {@link REFRESH_CHECK_WAIT_MS} for the server to accept it; signed out it
 * skips that, since the route needs a JWT. Then it leaves a tab-scoped hand-off
 * and reloads the app. The reloaded page picks the hand-off up and, 3 s and 8 s
 * after it mounts, asks for a new service worker and re-reads `/api/update-status`:
 * the 202 only means the check launched, and the script takes a few seconds
 * (unmeasured) to fetch the bucket marker before it busts the server's status
 * cache, so the reloaded page's first read can still see the old answer. A pending update then surfaces on the
 * gear badge and in the drawer banner; if both re-reads miss, the next poll does.
 */
export function useAppRefreshUpdateCheck(signedIn: boolean): () => void {
  const queryClient = useQueryClient();
  const busyRef = useRef(false);

  useEffect(() => {
    if (!takeRefreshHandoff()) return;
    for (const t of handoffTimers) clearTimeout(t);
    handoffTimers = REFRESH_RECHECK_DELAYS_MS.map(delay =>
      setTimeout(() => {
        requestSwUpdateCheck();
        void queryClient.invalidateQueries({
          queryKey: queryKeys.updateStatus,
        });
      }, delay)
    );
  }, [queryClient]);

  return useCallback(() => {
    if (busyRef.current) return;
    busyRef.current = true;
    const reload = () => {
      writeRefreshHandoff();
      pageReload.reload();
    };
    if (!signedIn) {
      reload();
      return;
    }
    // The check must be launched before this page goes away, but a slow or
    // unreachable server must not hold the reload hostage, and a rejected check
    // (no credential, launch failure) still reloads. A rejected or still-pending
    // check is reported through the durable outbox, since the reload clears the
    // console; a 501 (no updater script off the primary) resolves and is
    // expected, so it is not reported.
    let settled = false;
    const accepted = requestUpdateCheck().then(
      () => {
        settled = true;
      },
      (err: unknown) => {
        settled = true;
        console.warn("[update-check] not started", err);
        errorReporter.reportBeforeReload({
          message: "Update check from Refresh did not start",
          category: "update-check",
          severity: "warn",
          context: err instanceof Error ? err.message : String(err),
        });
      }
    );
    const waited = new Promise<void>(resolve =>
      setTimeout(resolve, REFRESH_CHECK_WAIT_MS)
    );
    void Promise.race([accepted, waited]).then(() => {
      if (!settled) {
        errorReporter.reportBeforeReload({
          message: "Update check still pending at the Refresh wait cap",
          category: "update-check",
          severity: "info",
          context: `${REFRESH_CHECK_WAIT_MS} ms`,
        });
      }
      reload();
    });
  }, [signedIn]);
}
