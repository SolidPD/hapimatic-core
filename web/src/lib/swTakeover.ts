// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #7310: when a new service worker may take over open tabs by itself.
 *
 * Since #1793 a new worker waits for the update tap (or #3491's automatic
 * activation) before it takes over. That wait leaves a tab on the older bundle
 * for as long as the operator does not tap, and #6994 PR-C round 24 found
 * losses that need exactly such a tab. So a worker takes over AT ONCE (it calls
 * `skipWaiting()` in its own install event) when the worker it replaces is of a
 * different takeover generation; otherwise it waits, as today.
 *
 * The new worker cannot see the old page, and older workers answer no
 * messages, so the signal is the older worker's own data: a marker each worker
 * of this change writes into Cache Storage at activate, naming its takeover
 * generation and its own precache key for `index.html`. At install the next
 * worker reads it:
 *  - no predecessor (a first install): wait; it activates by itself anyway;
 *  - no marker, or one it cannot read: at once (cannot tell means at once);
 *  - a marker of another generation (newer, or older in a rollback): at once;
 *  - a marker naming this build's own key (a roll forward with the same
 *    binary after a rollback): at once;
 *  - a marker naming a key the precache no longer holds (a build without this
 *    code activated in between and its precache cleanup deleted the key): at
 *    once;
 *  - otherwise (the same generation, its key still held): wait.
 *
 * The page does every reload (its one `controllerchange` listener and
 * `reloadWhenVisible`, web/src/lib/sw-update.ts); the worker only calls
 * `skipWaiting()`.
 *
 * Pure and window-free: this module is bundled into the service worker. It
 * imports nothing from `workbox-core`, which is not a dependency of `web/`.
 */
import { getCacheNameForServiceWorker } from "@/lib/storage-keys";

/**
 * Bump this in any release that changes how open tabs share what they store
 * (the Pins staging record: web/src/lib/pins/staging.ts and stagingMerge.ts),
 * or what they must send with a save, so that release's update takes over every
 * open tab at once. #7297 (the lasting cure, which changes what is stored) is the
 * next expected bump. Any generation that differs takes over at once, so a
 * rollback to an older generation takes over at once too.
 *
 * 1: #7310. 2: #3636, the hub refuses to remove notes a page has not seen; an
 * older page names no version with its saves, so its words would be refused.
 */
export const TAKEOVER_GENERATION = 2;

/** The instance-scoped cache holding the marker (like the preferences cache). */
export const TAKEOVER_MARKER_CACHE =
  getCacheNameForServiceWorker("sw-takeover");

/** The marker's request key inside {@link TAKEOVER_MARKER_CACHE}. */
export const TAKEOVER_MARKER_KEY = "/sw-takeover.json";

/** How long a marker read or write may take before it is given up. */
export const TAKEOVER_TIMEOUT_MS = 3000;

export type TakeoverMarker = {
  generation: number;
  /** The precache key of `index.html` of the build that wrote the marker. */
  indexKey: string;
  /** Diagnostic only; nothing reads it. */
  writtenAt: number;
};

export type TakeoverDecision = "at-once" | "wait";

export type TakeoverInput = {
  hasPredecessor: boolean;
  marker: TakeoverMarker | null | "unreadable";
  /** Whether any cache of the origin still holds `marker.indexKey`. */
  indexKeyHeld: boolean;
  /** This build's own precache key of `index.html`, or null if unknown. */
  ownIndexKey: string | null;
};

/** The part of `CacheStorage` this module uses. */
export type TakeoverCacheStorage = Pick<CacheStorage, "match" | "open">;

/** Decide whether the installing worker takes over at once or waits. */
export function decideTakeover(input: TakeoverInput): TakeoverDecision {
  if (!input.hasPredecessor) return "wait";
  const { marker } = input;
  if (marker === null || marker === "unreadable") return "at-once";
  if (marker.generation !== TAKEOVER_GENERATION) return "at-once";
  if (input.ownIndexKey !== null && marker.indexKey === input.ownIndexKey) {
    return "at-once";
  }
  if (!input.indexKeyHeld) return "at-once";
  return "wait";
}

/** Resolve to `fallback` if `work` has not settled within `ms`. */
function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    work.then(
      value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

function parseMarker(raw: unknown): TakeoverMarker | "unreadable" {
  if (typeof raw !== "object" || raw === null) return "unreadable";
  const { generation, indexKey, writtenAt } = raw as Record<string, unknown>;
  if (typeof generation !== "number" || !Number.isFinite(generation)) {
    return "unreadable";
  }
  if (typeof indexKey !== "string" || indexKey.length === 0) {
    return "unreadable";
  }
  if (typeof writtenAt !== "number" || !Number.isFinite(writtenAt)) {
    return "unreadable";
  }
  return { generation, indexKey, writtenAt };
}

async function readMarkerAndKey(
  cacheStorage: TakeoverCacheStorage
): Promise<Pick<TakeoverInput, "marker" | "indexKeyHeld">> {
  const cache = await cacheStorage.open(TAKEOVER_MARKER_CACHE);
  const response = await cache.match(TAKEOVER_MARKER_KEY);
  if (!response) return { marker: null, indexKeyHeld: false };
  let marker: TakeoverMarker | "unreadable";
  try {
    marker = parseMarker(await response.json());
  } catch {
    marker = "unreadable";
  }
  if (marker === "unreadable") return { marker, indexKeyHeld: false };
  // Across every cache of the origin: no precache name and no workbox-core.
  const held = await cacheStorage.match(marker.indexKey);
  return { marker, indexKeyHeld: held !== undefined };
}

/**
 * Read what {@link decideTakeover} needs. With no predecessor it reads nothing.
 * A failure, a malformed marker or a read slower than `timeoutMs` gives
 * `"unreadable"` (cannot tell means at once).
 */
export async function readTakeoverInput(
  cacheStorage: TakeoverCacheStorage,
  hasPredecessor: boolean,
  ownIndexKey: string | null,
  timeoutMs: number = TAKEOVER_TIMEOUT_MS
): Promise<TakeoverInput> {
  if (!hasPredecessor) {
    return { hasPredecessor, marker: null, indexKeyHeld: false, ownIndexKey };
  }
  const unreadable: Pick<TakeoverInput, "marker" | "indexKeyHeld"> = {
    marker: "unreadable",
    indexKeyHeld: false,
  };
  let read: Promise<Pick<TakeoverInput, "marker" | "indexKeyHeld">>;
  try {
    read = readMarkerAndKey(cacheStorage);
  } catch {
    read = Promise.resolve(unreadable);
  }
  const found = await withTimeout(read, timeoutMs, unreadable);
  return { hasPredecessor, ownIndexKey, ...found };
}

/**
 * Write this worker's marker. Best effort: errors are swallowed, and a write
 * slower than `timeoutMs` is given up, so a hung Cache Storage never holds the
 * worker in `activating` (a lost marker only means the next update takes over
 * at once).
 */
export async function writeTakeoverMarker(
  cacheStorage: TakeoverCacheStorage,
  marker: TakeoverMarker,
  timeoutMs: number = TAKEOVER_TIMEOUT_MS
): Promise<void> {
  let write: Promise<void>;
  try {
    write = (async () => {
      const cache = await cacheStorage.open(TAKEOVER_MARKER_CACHE);
      await cache.put(
        TAKEOVER_MARKER_KEY,
        new Response(JSON.stringify(marker), {
          headers: { "Content-Type": "application/json" },
        })
      );
    })();
  } catch {
    return;
  }
  await withTimeout(write, timeoutMs, undefined);
}

export type InstallDeps = {
  cacheStorage: TakeoverCacheStorage;
  /** Whether an active worker exists (the one this worker would replace). */
  hasPredecessor: boolean;
  ownIndexKey: string | null;
  skipWaiting: () => Promise<void> | void;
  timeoutMs?: number;
};

function callSkipWaiting(skipWaiting: InstallDeps["skipWaiting"]): void {
  try {
    void Promise.resolve(skipWaiting()).catch(() => {});
  } catch {
    // a throwing skipWaiting must not fail the install
  }
}

/**
 * The worker's install handler body. On "at-once" it calls `skipWaiting()`
 * without awaiting it, so its promise never enters the install's `waitUntil`.
 * It never rejects: a rejected install fails the update, and every later check
 * would fail the same way. Any error ends in `skipWaiting()` (cannot tell
 * means at once).
 */
export async function handleInstall(deps: InstallDeps): Promise<void> {
  try {
    const input = await readTakeoverInput(
      deps.cacheStorage,
      deps.hasPredecessor,
      deps.ownIndexKey,
      deps.timeoutMs
    );
    if (decideTakeover(input) === "at-once") callSkipWaiting(deps.skipWaiting);
  } catch {
    callSkipWaiting(deps.skipWaiting);
  }
}

export type ActivateDeps = {
  cacheStorage: TakeoverCacheStorage;
  ownIndexKey: string | null;
  clientsClaim: () => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * The worker's activate handler body: claim the open pages and write this
 * build's marker, the write bounded so it never holds the activation. A
 * missing own key writes no marker (the next update then takes over at once).
 */
export async function handleActivate(deps: ActivateDeps): Promise<void> {
  const write =
    deps.ownIndexKey === null
      ? Promise.resolve()
      : writeTakeoverMarker(
          deps.cacheStorage,
          {
            generation: TAKEOVER_GENERATION,
            indexKey: deps.ownIndexKey,
            writtenAt: (deps.now ?? Date.now)(),
          },
          deps.timeoutMs
        );
  await Promise.all([deps.clientsClaim(), write]);
}
