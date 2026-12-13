/* Winnie. の Service Worker
 * HTML/CSS/JSはネットワーク優先で取得し、再読み込み1回で最新版を表示します。
 * 画像だけキャッシュ優先、チャットの内容（/api/）はキャッシュしません。
 */
const CACHE = 'winnie-shell-v6';
const SHELL = [
  './',
  './index.html',
  './style.css?v=20261213-tab6',
  './app.js?v=20261213-tab6',
  './manifest.json',
  './splash.jpg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'no-store' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    const hadPreviousCache = keys.some((key) => key !== CACHE);
    await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();

    // 旧版を表示中の画面は、新版へ1回だけ自動で切り替える。
    // 初回インストール時は再読み込みしない。
    if (hadPreviousCache) {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      await Promise.all(clients.map((client) => client.navigate(client.url).catch(() => null)));
    }
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;

  const isAppShell =
    e.request.mode === 'navigate' ||
    /\.(?:html|css|js|json)$/.test(url.pathname);

  if (isAppShell) {
    // 画面とコードは常に最新版を優先。通信できない時だけキャッシュを使う。
    e.respondWith((async () => {
      try {
        const response = await fetch(e.request, { cache: 'no-store' });
        if (response && response.status === 200) {
          const cache = await caches.open(CACHE);
          await cache.put(e.request, response.clone());
        }
        return response;
      } catch (error) {
        const cached = await caches.match(e.request);
        if (cached) return cached;
        if (e.request.mode === 'navigate') {
          const shell = await caches.match('./index.html');
          if (shell) return shell;
        }
        throw error;
      }
    })());
    return;
  }

  // 画像などはキャッシュ優先で速く表示し、裏で更新する。
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const fetchPromise = fetch(e.request).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(e.request, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || fetchPromise;
    })
  );
});
