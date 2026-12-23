// ISRĀR app service worker.
// Pages: always from the network (fresh prices, orders, account), the saved copy only when offline.
// Images: from the cache for speed. /api and /admin: never cached.
const V = 'israr-v2';
const STATIC = ['/', '/manifest.webmanifest', '/img/icon-192.png', '/img/logo-k.svg', '/img/cap-original.webp'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(STATIC)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET') return;
  const same = u.origin === location.origin;
  if (same && (u.pathname.startsWith('/api') || u.pathname.startsWith('/admin') || u.pathname.startsWith('/pay') || u.pathname === '/unsubscribe')) return;
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then(res => { const c = res.clone(); caches.open(V).then(x => x.put('/', c)); return res; })
      .catch(() => caches.match('/')));
    return;
  }
  if (same && /\.(png|jpe?g|webp|svg|ico|woff2)$/.test(u.pathname)) {
    e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => {
      if (res.status === 200) { const c = res.clone(); caches.open(V).then(x => x.put(r, c)); }
      return res;
    })));
  }
});
