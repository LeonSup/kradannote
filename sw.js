const CACHE = 'notes-v1';      // เมื่อแก้โค้ด ให้เปลี่ยนเลขเวอร์ชันนี้
const IMG = 'notes-img';
const SHELL = ['./', './index.html', './styles.css', './app.js', './config.js', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(SHELL.map(u => c.add(u)))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== IMG).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (/\/(rest|auth|realtime)\/v1\//.test(url.pathname)) return;           // ข้อมูลสด ไม่แคช
  if (url.pathname.includes('/storage/v1/object/public/')) {                // รูป: cache-first
    e.respondWith(caches.open(IMG).then(async c => (await c.match(req)) ||
      fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; })));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async c => {                       // stale-while-revalidate
    const hit = await c.match(req);
    const net = fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || './';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) { c.navigate?.(url); return c.focus(); }
    return clients.openWindow(url);
  }));
});