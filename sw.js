// Saves the app on the phone so it opens without internet.
// Change VERSION (and the version shown in Options) whenever you change any file.
const VERSION = 'v6';
const NEEDED = ['./', 'stations.js', 'engine.js'];                       // it cannot run without these
const NICE = ['index.html', 'anek.woff2', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];  // font and icons: fine if one is missing
const fresh = f => new Request(f, { cache: 'reload' });

self.addEventListener('install', e => e.waitUntil((async () => {
  const c = await caches.open(VERSION);
  await c.addAll(NEEDED.map(fresh));
  // Never let a missing or slow extra hold up the save.
  const extra = async f => { const r = await fetch(fresh(f)); if (r.ok) await c.put(f, r); else await r.body?.cancel(); };
  await Promise.race([Promise.allSettled(NICE.map(extra)), new Promise(k => setTimeout(k, 8000))]);
  await self.skipWaiting();
})()));

self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== VERSION && /^v\d+$/.test(k)) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener('fetch', e => {
  const r = e.request, scope = new URL(self.registration.scope);
  if (r.method !== 'GET' || !r.url.startsWith(scope.href)) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    const hit = await c.match(r, { ignoreSearch: true }) || (r.mode === 'navigate' && await c.match('./'));
    if (hit) return hit;
    const res = await fetch(r);
    if (res.ok) c.put(r, res.clone()).catch(() => {});
    return res;
  })());
});
