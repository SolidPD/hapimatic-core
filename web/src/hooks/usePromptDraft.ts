// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "@/api/client";

const STORAGE_KEY = "hapi:promptDrafts";
const DRAFT_SYNC_EVENT = "hapi:draftSync";
const DEBOUNCE_MS = 500;
const STALE_DAYS = 7;

/**
 * #7310 Task 7 (R11, PP-2): the draft sent at page hide, kept per tab for
 * {@link PAGE_HIDE_DRAFT_MAX_AGE_MS}. A reload's hydration prefers it once over
 * the server's draft, so the order in which the page-hide PUT and the reloaded
 * page's session read reach the server does not matter. Per tab, so a second
 * device's draft is never overridden (#1261 stands).
 */
export const PAGE_HIDE_DRAFT_KEY = "hapi:promptDraftPageHide:v1";
const PAGE_HIDE_DRAFT_MAX_AGE_MS = 60_000;

type PageHideRecord = Record<string, { text: string; at: number }>;

function readPageHideRecord(): PageHideRecord {
  try {
    const raw = sessionStorage.getItem(PAGE_HIDE_DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as PageHideRecord)
      : {};
  } catch {
    return {};
  }
}

function writePageHideRecord(record: PageHideRecord): void {
  try {
    if (Object.keys(record).length === 0) {
      sessionStorage.removeItem(PAGE_HIDE_DRAFT_KEY);
    } else {
      sessionStorage.setItem(PAGE_HIDE_DRAFT_KEY, JSON.stringify(record));
    }
  } catch {
    // no store: the localStorage copy and the server PUT still carry the draft
  }
}

function setPageHideDraft(sessionId: string, text: string): void {
  writePageHideRecord({
    ...readPageHideRecord(),
    [sessionId]: { text, at: Date.now() },
  });
}

function removePageHideDraft(sessionId: string): void {
  const record = readPageHideRecord();
  if (!(sessionId in record)) return;
  delete record[sessionId];
  writePageHideRecord(record);
}

/** The draft text as the server stores it: blank text is no draft. */
function normalizeDraft(text: string | null | undefined): string {
  return text && text.trim() ? text : "";
}

/** The drafts store with this session's text set (or removed when blank). */
function draftsWith(
  drafts: PromptDraftsStore,
  sessionId: string,
  text: string
): PromptDraftsStore {
  const next = { ...drafts };
  if (text.trim()) {
    next[sessionId] = { text, updatedAt: Date.now() };
  } else {
    delete next[sessionId];
  }
  return next;
}

/**
 * Draft data stored per session
 */
interface PromptDraft {
  text: string;
  updatedAt: number;
}

/**
 * All session drafts stored in localStorage
 */
type PromptDraftsStore = Record<string, PromptDraft>;

/**
 * Get all drafts from localStorage, pruning stale entries (older than STALE_DAYS)
 */
export function getStoredDrafts(): PromptDraftsStore {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return {};
    const parsed: PromptDraftsStore = JSON.parse(stored);
    // Prune stale drafts older than STALE_DAYS
    const cutoff = Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000;
    let pruned = false;
    const result: PromptDraftsStore = {};
    for (const [id, draft] of Object.entries(parsed)) {
      if (draft.updatedAt >= cutoff) {
        result[id] = draft;
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(result));
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Save all drafts to localStorage and notify all hook instances in same tab
 */
function setStoredDrafts(drafts: PromptDraftsStore): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
    window.dispatchEvent(new CustomEvent(DRAFT_SYNC_EVENT, { detail: drafts }));
  } catch {
    // Ignore storage errors (quota exceeded, etc.)
  }
}

/**
 * Hook to persist unsent prompt drafts across navigation, with cross-device sync
 * via server-side persistence (issue #1261).
 *
 * Architecture: server is source of truth; localStorage is a transient cache for
 * offline resilience and instant load. A `hydrated` flag gates autosave until the
 * server's value has been consumed — this prevents Device B (which opens with no
 * local cache) from blanking Device A's typed draft.
 *
 * @param sessionId   The session ID to track drafts for
 * @param api         ApiClient for server PUT (pass null to disable server sync — local-only mode)
 * @param serverDraft The server-side draft text for this session (from `session.promptDraft`).
 *                    `undefined` = "not loaded yet" (autosave gated);
 *                    `null` or `string` (including empty) = "loaded" (autosave enabled).
 * @returns { draft, saveDraft, clearDraft, hydrated }
 */
export function usePromptDraft(
  sessionId: string,
  api: ApiClient | null = null,
  serverDraft: string | null | undefined = undefined
) {
  const [drafts, setDraftsState] = useState<PromptDraftsStore>(getStoredDrafts);
  const [hydrated, setHydrated] = useState<boolean>(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track which sessionId we've already hydrated so a re-render of the same session
  // (with an unchanged serverDraft) does not re-hydrate.
  const hydratedSessionRef = useRef<string | null>(null);
  // #2766: latest value handed to a currently-pending debounced save (null once no
  // save is pending). Read by the unmount flush so navigating away inside the 500 ms
  // debounce window (iOS swipe-back with no blur) doesn't drop BOTH the localStorage
  // and server writes.
  const pendingDraftRef = useRef<string | null>(null);
  // #2766: current sessionId/api/hydrated snapshot for the []-deps unmount flush.
  // A ref (not effect deps) so the flush stays registered once yet always sees live
  // values — deps would re-run cleanup on every hydrated flip.
  const latestRef = useRef({ sessionId, api, hydrated });
  latestRef.current = { sessionId, api, hydrated };
  // #7310 Task 7: the field's latest text this hook knows (the last saveDraft,
  // the hydrated draft, or "" after clearDraft), the text the last resolved PUT
  // carried, and the text last sent with keepalive at a page hide. A page hide
  // flushes when the latest differs from both, which also covers a save still
  // in flight (a reload cancels its plain PUT).
  const latestTextRef = useRef<string | null>(null);
  const confirmedTextRef = useRef<string | null>(null);
  const keepaliveTextRef = useRef<string | null>(null);
  const putSentRef = useRef(false); // #7464: this page has sent a save

  const putDraft = useCallback(
    (
      client: ApiClient,
      sid: string,
      text: string,
      opts?: { keepalive: boolean }
    ) => {
      const payload = text.trim() ? text : null;
      putSentRef.current = true;
      const sent = opts
        ? client.updateSessionPromptDraft(sid, payload, opts)
        : client.updateSessionPromptDraft(sid, payload);
      sent
        .then(() => {
          if (latestRef.current.sessionId === sid) {
            confirmedTextRef.current = normalizeDraft(text);
          }
        })
        .catch(() => {
          // Swallow: offline / 404 / server error; the local copy keeps it.
        });
    },
    []
  );

  // Subscribe to cross-tab storage events and same-tab sync events
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) {
        setDraftsState(getStoredDrafts());
      }
    };
    const handleSync = (e: Event) => {
      const customEvent = e as CustomEvent<PromptDraftsStore>;
      setDraftsState(customEvent.detail);
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(DRAFT_SYNC_EVENT, handleSync);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(DRAFT_SYNC_EVENT, handleSync);
    };
  }, []);

  // Flush any pending debounced draft on unmount / session change (#2766).
  // The debounce writes BOTH localStorage and the server PUT; cancelling it with no
  // flush drops both when navigation happens inside the 500 ms window (symmetric to
  // the SessionNotes flush). Replays the debounce body's dual-write once, directly —
  // no setDraftsState (setState on an unmounting component warns). Gated on `hydrated`
  // so a pre-hydration flush can't reintroduce the #1261 Device-B-blanks-Device-A race
  // (in practice `debounceRef.current` is already null pre-hydration, since saveDraft
  // early-returns before scheduling — this is defense in depth).
  useEffect(() => {
    return () => {
      if (!debounceRef.current) return;
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
      const text = pendingDraftRef.current;
      const {
        sessionId: sid,
        api: client,
        hydrated: isHydrated,
      } = latestRef.current;
      if (!isHydrated || text === null || !sid) return;
      // #7464: a page that was only looked at has nothing to save. The hub's
      // draft it shows may be out of date, and the hub's own then newer.
      // Limit: a copy that useKeptWords put in the field is sent, also an older one.
      if (
        !putSentRef.current &&
        normalizeDraft(text) === confirmedTextRef.current
      )
        return;
      const next = draftsWith(getStoredDrafts(), sid, text);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors (quota, etc.) — the server PUT below still runs.
      }
      if (client) {
        client
          .updateSessionPromptDraft(sid, text.trim() ? text : null)
          .catch(() => {
            // Best-effort flush during teardown; nothing to recover to.
          });
      }
    };
  }, []);

  // #7310 Task 7 (R6, FX-15): a page reload never unmounts the component, so
  // the flush above never runs for it. At `pagehide`, and when the page becomes
  // hidden, a hydrated draft that differs from what the server last confirmed
  // is written locally (through setStoredDrafts, so every hook instance sees
  // it), sent with keepalive (Task 6), and kept in the per-tab record (R11).
  // The pending debounce is cancelled: this flush replaces it, and the later
  // unmount then has nothing to send twice.
  useEffect(() => {
    const flush = () => {
      const {
        sessionId: sid,
        api: client,
        hydrated: isHydrated,
      } = latestRef.current;
      if (!isHydrated || !sid) return;
      const text = latestTextRef.current;
      if (text === null) return;
      const normalized = normalizeDraft(text);
      if (normalized === confirmedTextRef.current) return;
      if (normalized === keepaliveTextRef.current) return;
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
        pendingDraftRef.current = null;
      }
      setStoredDrafts(draftsWith(getStoredDrafts(), sid, text));
      keepaliveTextRef.current = normalized;
      if (client) {
        setPageHideDraft(sid, normalized);
        putDraft(client, sid, text, { keepalive: true });
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [putDraft]);

  // Reset hydration state when sessionId changes (Device B opens a new session).
  // Local-only mode (api === null) skips the hydration wait — no server to load from.
  useEffect(() => {
    if (hydratedSessionRef.current !== sessionId) {
      latestTextRef.current = null;
      confirmedTextRef.current = null;
      keepaliveTextRef.current = null;
      if (api === null) {
        // No server sync: hydration is instant. Local cache IS the source of truth.
        hydratedSessionRef.current = sessionId;
        setHydrated(true);
      } else {
        setHydrated(false);
        hydratedSessionRef.current = null;
      }
    }
  }, [sessionId, api]);

  // Hydrate from serverDraft when it arrives (string, possibly empty = valid signal).
  // `undefined` = "not loaded yet" → keep hydrated=false (autosave gated).
  useEffect(() => {
    if (!sessionId) return;
    if (hydratedSessionRef.current === sessionId) return;
    if (api === null) return; // Already handled by the sessionId-change effect above
    if (serverDraft === undefined) return;
    // #7310 Task 7 (R11, PP-2): a draft this tab sent at a page hide in the
    // last 60 s is preferred once over the server's draft (the reload may have
    // read the session before that PUT arrived). It is deleted at once.
    const serverText = normalizeDraft(serverDraft);
    const record = readPageHideRecord()[sessionId];
    if (record) removePageHideDraft(sessionId);
    const preferRecord =
      record !== undefined &&
      typeof record.text === "string" &&
      typeof record.at === "number" &&
      Date.now() - record.at < PAGE_HIDE_DRAFT_MAX_AGE_MS &&
      normalizeDraft(record.text) !== serverText;
    const initialText = preferRecord ? normalizeDraft(record.text) : serverText;
    latestTextRef.current = initialText;
    confirmedTextRef.current = serverText;
    keepaliveTextRef.current = null;
    if (preferRecord) putDraft(api, sessionId, initialText);
    // Server value is the authoritative initial state (or this tab's page-hide
    // draft, above). Write into local cache so the `draft` accessor below sees
    // it on this render.
    setDraftsState(() => {
      // #7464: read again. The page before this one saved after this one was built.
      const next = draftsWith(getStoredDrafts(), sessionId, initialText);
      // Note: do NOT call setStoredDrafts here — initial hydration should not
      // dispatch the cross-tab sync event (avoids feedback loops with other tabs).
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
    hydratedSessionRef.current = sessionId;
    setHydrated(true);
  }, [sessionId, serverDraft, putDraft]);

  // Get draft text for this session (empty string if none)
  const draft = drafts[sessionId]?.text ?? "";

  /**
   * Save draft text (debounced to avoid excessive localStorage + server writes).
   * Empty text removes the draft entry.
   *
   * No-op while `hydrated === false` — protects against the Device-B-blanks-Device-A
   * race where the local empty state would otherwise overwrite the server's draft.
   */
  const saveDraft = useCallback(
    (text: string) => {
      if (!hydrated) return;
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
      // #2766: record the value now scheduled, so an unmount inside the debounce
      // window can flush it.
      pendingDraftRef.current = text;
      latestTextRef.current = text;
      // #7310 (fix round 1): an edit makes the next page hide send again, even
      // when the text returns to what an earlier hide sent.
      keepaliveTextRef.current = null;
      debounceRef.current = setTimeout(() => {
        setDraftsState(prev => {
          const next = draftsWith(prev, sessionId, text);
          setStoredDrafts(next);
          return next;
        });
        // Server write — fire-and-forget. The local cache is the user-visible
        // source of truth between debounce cycles; the server PUT only matters
        // for cross-device / refresh-survival paths. A later save replaces the
        // page-hide record of this session (#7310 R11).
        if (api && sessionId) {
          removePageHideDraft(sessionId);
          putDraft(api, sessionId, text);
        }
        // #2766: the scheduled save has landed — clear the pending markers so a
        // later unmount does not re-flush an already-persisted value.
        debounceRef.current = null;
        pendingDraftRef.current = null;
      }, DEBOUNCE_MS);
    },
    [sessionId, api, hydrated, putDraft]
  );

  /**
   * Immediately clear draft for this session (call on successful send).
   * Fires an IMMEDIATE (non-debounced) server PUT with null so other devices
   * observe the cleared state within the normal SSE window.
   */
  const clearDraft = useCallback(() => {
    // Cancel any pending debounced save, and forget its text (#7310 FX-16: a
    // send then a hide must not save the sent message back).
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    pendingDraftRef.current = null;
    latestTextRef.current = "";
    keepaliveTextRef.current = null;
    removePageHideDraft(sessionId);
    setDraftsState(prev => {
      if (!prev[sessionId]) return prev;
      const next = { ...prev };
      delete next[sessionId];
      setStoredDrafts(next);
      return next;
    });
    // Server clear — immediate, non-debounced. Sending a message is an explicit
    // action; the cross-device propagation shouldn't wait on a stale typing timer.
    if (api && sessionId && hydrated) {
      // Swallowed inside: clear-on-send should never block message delivery.
      putDraft(api, sessionId, "");
    }
  }, [sessionId, api, hydrated, putDraft]);

  return { draft, saveDraft, clearDraft, hydrated };
}

/**
 * Drop a session's stored draft when it holds exactly `text`, here and on the
 * server. For words that were delivered while no prompt field was mounted to
 * clear them (sent with pin answers, then the operator left the chat): the
 * field's own `clearDraft` never ran, so without this the sent words came back
 * as a draft on return, and could be sent a second time (#7266 review).
 * A draft the operator has changed since is left alone. This tab's page-hide
 * copy of the same words goes too (#7310 fix round 2), or a reload inside its
 * minute would put them back in the field and on the server; a copy holding
 * other words stays.
 */
export function clearPromptDraftIfEquals(
  sessionId: string,
  text: string,
  api: ApiClient | null
): boolean {
  const drafts = getStoredDrafts();
  const stored = drafts[sessionId];
  if (!stored || stored.text.trim() !== text.trim()) return false;
  const next = { ...drafts };
  delete next[sessionId];
  setStoredDrafts(next);
  const hidden = readPageHideRecord()[sessionId];
  if (
    hidden !== undefined &&
    typeof hidden.text === "string" &&
    hidden.text.trim() === text.trim()
  ) {
    removePageHideDraft(sessionId);
  }
  api?.updateSessionPromptDraft(sessionId, null).catch(() => {
    // The stored copy is gone here; another device clears on its next sync.
  });
  return true;
}

/**
 * Drop drafts untouched for STALE_DAYS; the session list calls it. #6253: never
 * by a session's absence from the list, which is no proof that it was deleted.
 */
export function pruneStalePromptDrafts(): void {
  getStoredDrafts();
}
