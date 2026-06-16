const CACHE_VERSION = 'antigravity-bridge-v2';
const APP_SHELL_KEY = '/__app_shell__';
const STATIC_ASSETS = [
  '/app.js',
  '/manifest.webmanifest',
  '/assets/icon.svg'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_VERSION).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isStaticAsset = isSameOrigin && STATIC_ASSETS.includes(url.pathname);

  if (isSameOrigin && event.request.mode === 'navigate' && event.request.method === 'GET') {
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(APP_SHELL_KEY, copy));
          }
          return response;
        })
        .catch(() => caches.match(APP_SHELL_KEY).then(cached => cached || new Response(
          '<!doctype html><title>Antigravity Offline</title><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#0b0d10;color:#e2e8f0;padding:24px"><h1>Antigravity Bridge</h1><p>The app shell is offline and no cached page is available yet.</p></body>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        )))
    );
    return;
  }

  if (!isSameOrigin || !isStaticAsset || event.request.method !== 'GET') {
    return;
  }

  event.respondWith(
    caches.match(event.request).then(cached => {
      const network = fetch(event.request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
