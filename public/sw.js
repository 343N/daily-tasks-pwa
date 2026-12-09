// Network-first for the app shell so updates show up immediately when online,
// with a cached copy for offline use. API calls are never cached here; the app
// keeps its own offline copy of the data and an outbox of pending changes.

const CACHE = 'daily-tasks-v2';
const SHELL = [
  '/',
  '/index.html',
  '/css/styles.css',
  '/js/app.js',
  '/js/ops.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith(networkFirst(event, request));
});

// ---------------------------------------------------------------------------
// Reminder notifications (sent by the server via Web Push)

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data?.json() ?? {};
  } catch {}
  const options = {
    body: data.body || '',
    tag: data.tag || 'daily-reminder',
    renotify: true,
    icon: '/icons/icon-192.png',
    data: { day: data.day || null },
  };
  if (data.day) options.actions = [{ action: 'nothing', title: 'I did nothing today' }];
  event.waitUntil(self.registration.showNotification(data.title || 'Daily Tasks', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const day = event.notification.data?.day;
  const nothingToday = event.action === 'nothing' && day;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const client = windows[0];
      if (client) {
        await client.focus().catch(() => {});
        if (nothingToday) client.postMessage({ type: 'nothing-today', day });
        return;
      }
      await self.clients.openWindow(nothingToday ? `/?nothing-today=${encodeURIComponent(day)}` : '/');
    })(),
  );
});

// ---------------------------------------------------------------------------

async function networkFirst(event, request) {
  const cache = await caches.open(CACHE);
  const network = fetch(request).then((response) => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  });
  event.waitUntil(network.catch(() => {}));

  const cached = await cache.match(request, { ignoreSearch: true });
  try {
    // On a slow connection, fall back to the cache after a short wait.
    const timeout = new Promise((_, reject) =>
      setTimeout(() => (cached ? reject(new Error('timeout')) : null), NETWORK_TIMEOUT_MS),
    );
    return await Promise.race([network, timeout]);
  } catch {
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match('/index.html');
      if (shell) return shell;
    }
    return Response.error();
  }
}
