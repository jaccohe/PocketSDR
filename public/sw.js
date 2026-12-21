// Network-first service worker: always fetch fresh files (bypassing the
// browser's HTTP cache), and fall back to the cached copy only when offline.
// The build fills in a hash of its contents (vite.config.js): never edit this by hand.
const CACHE = 'pocketsdr-__BUILD_HASH__';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  ),
);

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});

// A tap on the alert of a satellite pass: show the app on that satellite.
self.addEventListener('notificationclick', (e) => {
  const space = e.notification.data?.space;
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (all) => {
      if (!all.length) return self.clients.openWindow('./');
      all[0].postMessage({ openSpace: space });
      return all[0].focus();
    }),
  );
});
