'use strict';
// Keeps a copy of the app on the phone so it opens with no signal, or while the
// server is still waking up. Game data is never cached here (app.js handles that).
const CACHE = 'assassin-__VERSION__';
const FILES = ['/', '/style.css?v=__VERSION__', '/app.js?v=__VERSION__', '/qrcode.js?v=__VERSION__', '/icon.svg', '/icon-180.png', '/app.webmanifest',
  '/doto.woff2', '/sometype-400.woff2', '/sometype-700.woff2', '/jersey-10.woff2'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));

async function page(req) {
  const c = await caches.open(CACHE);
  const net = fetch(req).then((r) => { if (!r.ok || !r.headers.get('X-Assassin')) throw new Error('not the game'); return r; });
  net.catch(() => {});
  const slow = new Promise((_, no) => setTimeout(() => no(new Error('slow')), 2000));
  try { return await Promise.race([net, slow]); } catch { return (await c.match('/')) || net; }
}
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname === '/healthz') return;
  if (e.request.mode === 'navigate') return e.respondWith(page(e.request));
  e.respondWith(caches.open(CACHE).then((c) => c.match(e.request)).then((hit) => hit || fetch(e.request)));
});
