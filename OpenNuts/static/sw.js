// OpenNuts service worker.
//
// Sole job: satisfy Chrome's PWA install gate. The install criteria
// require a service worker that is *registered* with a `fetch` event
// handler -- the handler is allowed to be a no-op as long as it exists
// (see https://web.dev/install-criteria/). We deliberately do not
// pre-cache the Theia bundle:
//
//   * bundle.js currently weighs ~27 MB and rolls forward on nearly
//     every build, so caching it would make rollouts feel sticky
//     instead of helpful;
//   * the WASM kernels (gmk_wasm.{js,wasm}, schemlang_wasm.{js,wasm})
//     are pulled in via <script> injection from kernel/wasm-loader.ts
//     and re-fetched on every page load anyway;
//   * the IDE's persistent state lives in OPFS / IndexedDB / cloud,
//     not in the HTTP cache.
//
// If we ever want true offline support, swap the fetch handler below
// for a Workbox-style precache of the lib/frontend/ manifest produced
// by webpack and bump `SW_VERSION` to invalidate the old cache. Until
// then the network round-trip is doing the right thing and the only
// observable effect of this worker is the `installable` PWA flag.

const SW_VERSION = '2026-05-18a';

self.addEventListener('install', () => {
  // Activate immediately so the install prompt becomes available on the
  // first navigation rather than waiting for all old clients to unload.
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  // Pass-through. We have to register a fetch listener for the
  // installability check to pass, but we do not want to intercept the
  // network request -- the browser's own HTTP cache + CloudFront
  // already does the right thing for our static bundle.
  //
  // Note: simply attaching this listener is enough; calling
  // respondWith() would force every request through us even though we
  // immediately delegate back to fetch(), so we just return.
  void event;
  void SW_VERSION;
});
