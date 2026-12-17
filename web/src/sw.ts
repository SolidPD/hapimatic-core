// SPDX-License-Identifier: AGPL-3.0-only
/// <reference lib="webworker" />
import { getCacheKeyForURL, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, NetworkFirst } from "workbox-strategies";
import { ExpirationPlugin } from "workbox-expiration";
import { getCacheNameForServiceWorker } from "@/lib/storage-keys";
import { decidePushAction } from "@/lib/pushDisplayGate";
import { PUSH_BADGE, applyBadge } from "@/lib/pushBadge";
import { withoutWebManifest } from "@/lib/precacheEntries";
import {
  boundedFetchPlugin,
  unlessReplacementWaiting,
} from "@/lib/swRouteGuards";
import { handleActivate, handleInstall } from "@/lib/swTakeover";
// Type-only (erased at build): the app module itself is window-bound and must
// never be bundled into the service worker — see pushDisplayGate.ts.
import type { NotificationPreferences } from "@/lib/notificationPreferences";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<string | { url: string; revision?: string }>;
};

// Issue #1793 and #7310: when a new worker takes over. A freshly deployed
// worker (when a controller already exists) waits in the "waiting" state for
// the update tap (the update banner in the settings drawer and the gear badge,
// #3057/#3277, which posts { type: "SKIP_WAITING" } below) or #3491's automatic
// activation, UNLESS the worker it replaces is of a different takeover
// generation, names this build's own index.html key, names a key the precache
// no longer holds, or cannot be read: then it takes over at once, calling
// skipWaiting() in its own install event (web/src/lib/swTakeover.ts). Either way
// the page reloads each tab through its one controllerchange listener and
// reloadWhenVisible (web/src/lib/sw-update.ts). A first install (no existing
// controller) activates by itself, as before.
//
// precacheAndRoute() installs its own workbox install handler for precaching;
// the install listener below only decides the takeover and never rejects.
const ownIndexKey = (): string | null =>
  getCacheKeyForURL(new URL("index.html", self.registration.scope).href) ??
  null;

self.addEventListener("install", event => {
  event.waitUntil(
    handleInstall({
      cacheStorage: caches,
      hasPredecessor: self.registration.active !== null,
      ownIndexKey: ownIndexKey(),
      skipWaiting: () => self.skipWaiting(),
    })
  );
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", event => {
  event.waitUntil(
    handleActivate({
      cacheStorage: caches,
      ownIndexKey: ownIndexKey(),
      clientsClaim: () => self.clients.claim(),
    })
  );
});

type PushPayload = {
  title: string;
  body?: string;
  icon?: string;
  badge?: string;
  tag?: string;
  data?: {
    type?: string;
    sessionId?: string;
    url?: string;
  };
};

// Instance-specific cache name to prevent cross-contamination between instances
const PREFERENCES_CACHE_NAME = getCacheNameForServiceWorker(
  "notification-preferences"
);
// Issue #4836: root-relative so it resolves to the same entry the page writes
// from any route; must stay identical to PREFERENCES_KEY in
// @/lib/notificationPreferences (see the comment there).
const PREFERENCES_KEY = "/preferences.json";

async function getNotificationPreferences(): Promise<NotificationPreferences> {
  const defaultPrefs: NotificationPreferences = {
    permissions: true,
    questions: true,
    ready: true,
    errors: true,
    stalls: true,
    usage: true,
    // Issue #4915: the pop-up switch and the per-kind toggles default on, so an
    // older cached snapshot that lacks them never silences a push.
    showPopups: true,
    toolErrors: true,
    promptBlocked: true,
    apiErrors: true,
    accountUnrefreshable: true,
    sessionRestartFailed: true,
    spawnFailed: true,
    waitingForSlot: true,
    loopsResuming: true,
    modelReverted: true,
    signInEnding: true,
    apiKeyCredit: true,
    trackingNotApplied: true,
    modelErrors: true,
    compactionStorms: true,
    mutedSessions: [],
    globalOptOut: false,
  };

  try {
    const cache = await caches.open(PREFERENCES_CACHE_NAME);
    const response = await cache.match(PREFERENCES_KEY);
    if (!response) {
      return defaultPrefs;
    }
    const prefs = await response.json();
    return { ...defaultPrefs, ...prefs };
  } catch {
    return defaultPrefs;
  }
}

// #4797: the manifest always goes to the network — the server picks its identity
// per instance, and a precached copy would pin an existing client to production.
// #4924: the precache route is NOT wrapped in `whileCurrent` below. It answers
// from Cache Storage (nothing for the swap to wait on), and it is the only place
// the running bundle's lazily loaded chunks still exist once the server has
// moved on to a newer build.
precacheAndRoute(withoutWebManifest(self.__WB_MANIFEST));

// #4924: while a newer worker waits, this (outgoing) worker hands every runtime
// request straight to the network. Chromium swaps workers only once the outgoing
// one has no event in flight (or after 5 minutes), so without this a busy hub
// kept the "A new version of the app is ready" bar on screen for 5 minutes after
// the tap. Separately, and at all times, every API-route fetch gives up after
// 30 s (the page's own ApiClient timeout), so an API request already in flight
// when the replacement installed still finishes first, within the bound. The
// asset routes (CDN, /ext-assets/) take only the guard: the bound also cuts the
// response body, and nothing on the page gives up on a slow asset at 30 s.
// Every registerRoute below must use `whileCurrent`, and every /api/ route must
// also carry `boundedFetch` (src/lib/swRouteGuards.test.ts checks this file).
const whileCurrent = <A>(match: (arg: A) => boolean) =>
  unlessReplacementWaiting(match, () => self.registration);
const boundedFetch = boundedFetchPlugin();

registerRoute(
  whileCurrent(({ url }: { url: URL }) => url.pathname === "/api/sessions"),
  new NetworkFirst({
    cacheName: "api-sessions",
    networkTimeoutSeconds: 10,
    plugins: [
      boundedFetch,
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 5,
      }),
    ],
  })
);

/**
 * Session detail waits longer than the other API routes before falling back to
 * its own cache (#5410). For a session on a hung federation peer the hub gives
 * up after its 25 s read budget (`FEDERATION_READ_TIMEOUT_MS`,
 * server/src/federation/proxyFetchSignal.ts) and falls back to its own cached
 * session summary (`GET /api/sessions/:id` in server/src/web/routes/
 * sessions.ts). A shorter timeout served this worker's older (up to 5 min)
 * copy before the hub's answer could arrive. 28 s stays below the browser's
 * 30 s request timeout (`ApiClient` `DEFAULT_TIMEOUT_MS`,
 * web/src/api/client.ts). Offline use still gets the cache: an offline fetch
 * fails at once, without waiting for this timeout.
 */
const SESSION_DETAIL_NETWORK_TIMEOUT_SECONDS = 28;

registerRoute(
  whileCurrent(({ url }: { url: URL }) =>
    /^\/api\/sessions\/[^/]+$/.test(url.pathname)
  ),
  new NetworkFirst({
    cacheName: "api-session-detail",
    networkTimeoutSeconds: SESSION_DETAIL_NETWORK_TIMEOUT_SECONDS,
    plugins: [
      boundedFetch,
      new ExpirationPlugin({
        maxEntries: 20,
        maxAgeSeconds: 60 * 5,
      }),
    ],
  })
);

registerRoute(
  whileCurrent(({ url }: { url: URL }) => url.pathname === "/api/machines"),
  new NetworkFirst({
    cacheName: "api-machines",
    networkTimeoutSeconds: 10,
    plugins: [
      boundedFetch,
      new ExpirationPlugin({
        maxEntries: 5,
        maxAgeSeconds: 60 * 10,
      }),
    ],
  })
);

// The two CDN routes were `RegExp` captures. Workbox matches a cross-origin URL
// against a RegExp only from index 0; the `^` anchors keep that semantics in the
// function form the guard needs.
registerRoute(
  whileCurrent(({ url }: { url: URL }) =>
    /^https:\/\/cdn\.socket\.io\//.test(url.href)
  ),
  new CacheFirst({
    cacheName: "cdn-socketio",
    plugins: [
      new ExpirationPlugin({
        maxEntries: 5,
        maxAgeSeconds: 60 * 60 * 24 * 30,
      }),
    ],
  })
);

registerRoute(
  whileCurrent(({ url }: { url: URL }) =>
    /^https:\/\/telegram\.org\//.test(url.href)
  ),
  new CacheFirst({
    cacheName: "cdn-telegram",
    plugins: [
      new ExpirationPlugin({
        maxEntries: 5,
        maxAgeSeconds: 60 * 60 * 24 * 7,
      }),
    ],
  })
);

// #1294: runtime extension bundles served from /ext-assets/<id>/dist/. These are
// NOT in __WB_MANIFEST (they're runtime filesystem assets, not build output), so
// without this route they'd pass straight to network. NetworkFirst gives offline
// support while always preferring the freshest bundle; extension builds SHOULD
// content-hash their filenames so a version bump busts the cache. Inert unless a
// runtime extension is loaded (HAPI_FS_EXTENSIONS on) — no /ext-assets/* traffic
// otherwise.
registerRoute(
  whileCurrent(({ url }: { url: URL }) =>
    url.pathname.startsWith("/ext-assets/")
  ),
  new NetworkFirst({
    cacheName: "ext-assets",
    plugins: [
      new ExpirationPlugin({
        maxEntries: 60,
        maxAgeSeconds: 60 * 60 * 24 * 7,
      }),
    ],
  })
);

self.addEventListener("push", event => {
  const payload = event.data?.json() as PushPayload | undefined;
  if (!payload) {
    return;
  }

  event.waitUntil(
    (async () => {
      const prefs = await getNotificationPreferences();
      const action = decidePushAction(
        prefs,
        payload.data?.type,
        payload.data?.sessionId
      );

      // Show a notification ONLY on an explicit "display" — anything else
      // shows nothing, so a future edit that drops a branch fails safe.
      if (action !== "display") {
        // Issue #4836: the user disabled notifications on this origin. Remove
        // the push subscription; the push service then rejects the server's
        // next send with 404/410 and the server prunes the row
        // (pushService.ts). See decidePushAction for why dropping alone is not
        // enough.
        if (action === "unsubscribe") {
          try {
            const subscription =
              await self.registration.pushManager.getSubscription();
            await subscription?.unsubscribe();
          } catch {
            // Fail soft — the app reconciles on its next load (App.tsx).
          }
        }
        // "drop": per-type toggle off, or a muted session (issue #87).
        return;
      }

      // Detect dev instance based on hostname or port
      // Dev: hostname contains 'hapi-dev' (Tailscale Services) OR port 3009/8443
      const hostname = self.location.hostname;
      const port = self.location.port;
      const isDev =
        hostname.includes("hapi-dev") || port === "3009" || port === "8443";
      const iconsPath = isDev ? "/icons" : "/icons-production";
      const defaultTitle = isDev ? "Hapimatic DEV" : "Hapimatic";

      const title = payload.title || defaultTitle;
      const body = payload.body ?? "";
      const icon = payload.icon ?? `${iconsPath}/pwa-192x192.png`;
      // Issue #4798: Android draws the badge (the status-bar icon) from the
      // image's alpha channel alone, so it is the white H on a transparent
      // square, not the tile, which showed as a filled square. One file
      // serves both instances: the DEV badge cannot be read at 24 dp. Safari
      // ignores the badge option. The file comes from scripts/generate-icons.js.
      const badge = payload.badge ?? "/notification-badge-96x96.png";
      const data = payload.data;
      const tag = payload.tag;

      await self.registration.showNotification(title, {
        body,
        icon,
        badge,
        data,
        tag,
      });

      // Set the iOS home-screen badge (iOS 16.4+) to 1 (N1, 2026-10-29): the
      // badge means "something arrived since you last opened the app", not
      // the server's unread count (the payload's `unreadCount` is ignored).
      // Opening the app clears it (useClearNotificationsOnOpen).
      await applyBadge(self.navigator, PUSH_BADGE);
    })()
  );
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const data = event.notification.data as { url?: string } | undefined;
  const url = data?.url ?? "/";

  event.waitUntil(
    (async () => {
      // A tap clears the badge (N1). Opening the app clears it too, but a tap
      // that focuses an already-visible tab fires no visibilitychange.
      await applyBadge(self.navigator, { kind: "clear" });

      // Try to navigate an existing window instead of opening a new one
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: false,
      });

      // Find an existing visible client window to reuse
      for (const client of clients) {
        if ("navigate" in client) {
          await client.navigate(url);
          await client.focus();
          return;
        }
      }

      // No existing window found - open a new one
      await self.clients.openWindow(url);
    })()
  );
});
