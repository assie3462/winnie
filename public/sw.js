/* Winnie. の Service Worker
 * アプリの外枠（HTML/CSS/JS/画像）だけをキャッシュします。
 * チャットの内容（/api/）はキャッシュせず、常に通信して取得します。
 */
const CACHE = 'winnie-shell-v4';
const SHELL = [
  './',
  './index.html',
  './style.css?v=20261213-tab4',
  './app.js?v=20261213-tab4',
  './manifest.json',
  './splash.jpg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // チャットなどの通信はキャッシュしない
  if (url.pathname.includes('/api/')) return;
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const fetchPromise = fetch(e.request).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || fetchPromise;
    })
  );
});
