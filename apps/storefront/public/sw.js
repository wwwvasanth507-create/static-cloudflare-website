const CACHE_NAME = 'vkshop-shell-v3';
const SHELL_ASSETS = ['/', '/manifest.webmanifest', '/vkshop-logo.jpg', '/cluster-nodes.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') {
    return;
  }
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/') || url.pathname.endsWith('.apk')) {
    return;
  }

  // Immutable hashed bundles & category SVGs: Cache-First (instant 0ms repeat load!)
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/admin/assets/') ||
    url.pathname.startsWith('/verifier/assets/') ||
    url.pathname.startsWith('/categories/') ||
    url.pathname === '/vkshop-logo.jpg'
  ) {
    event.respondWith(
      caches.match(event.request).then(
        (cached) =>
          cached ||
          fetch(event.request).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              void caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
            }
            return res;
          })
      )
    );
    return;
  }

  // App HTML & manifests: Network-First with fast cached fallback
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          void caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
