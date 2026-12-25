// CookAIe offline support: the app page works with no connection once loaded.
// The page is served fresh when online and from the cache when offline. The photo reader files are cached the first time they are used.
// Sign-up and anything under /api/ always go to the network and are never cached.
const CACHE = 'cookaie-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (u.pathname.startsWith('/vendor/')) {
    e.respondWith(caches.open(CACHE).then(async c => (await c.match(e.request)) || fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; })));
    return;
  }
  e.respondWith(fetch(e.request).then(r => { if (r.ok) caches.open(CACHE).then(c => c.put(e.request, r.clone())); return r; })
    .catch(() => caches.match(e.request).then(m => m || caches.match('/'))));
});

// Owner alerts: the push itself is empty; ask the server what is waiting for this phone, then show it.
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let msgs = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch('/api/push/inbox', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: sub && sub.endpoint }) });
      msgs = (await r.json()).msgs || [];
    } catch (err) {}
    if (!msgs.length) msgs = [{ title: 'CookAIe', body: 'Something in your store needs a look.', tag: 'cookaie' }];
    for (const m of msgs) await self.registration.showNotification(m.title || 'CookAIe', { body: m.body || '', tag: m.tag || undefined, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: '/' } });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => { for (const w of ws) if ('focus' in w) return w.focus(); return self.clients.openWindow('/'); }));
});
