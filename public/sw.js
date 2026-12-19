const CACHE = 'pocketsdr-v1';
const ASSETS = ['../', '../index.html', '../src/main.js', '../src/sdr/rtlsdr.js', '../src/dsp/fm.js'];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS))));
self.addEventListener('fetch', (e) => e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request))));
