/* Winnie. の Service Worker
 * スマホで速く開けるよう、版付きCSS/JS（?v=…）と画像はキャッシュ優先、
 * HTMLは最新を優先しつつ、遅い回線では一定時間でキャッシュ表示に切り替えます。
 * チャットの内容（/api/）はキャッシュしません（QR・アイコン画像は除く）。
 */
const CACHE = 'winnie-shell-v53';
const SHELL = [
  './style.css?v=20261213-tab53',
  './app.js?v=20261213-tab53',
  './manifest.json',
  './splash-828.webp?v=29',
  './icons/icon-192.webp?v=29',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 版付きファイルと画像はHTTPキャッシュを活かして軽く取り込む。
    await cache.addAll(SHELL);
    // HTMLだけは最新版を確実に取り込む。
    try { await cache.add(new Request('./index.html', { cache: 'no-store' })); } catch {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
    // 強制再読み込みはしません（開いた直後に読み直し＋起動画像で遅く見えるため）。
    // HTMLは最新優先なので、新版は次回表示から自然に切り替わります。
  })());
});

/* ブラウザ通知をタップしたら、開いている画面を前に出してそのチャットを開く。
   画面が無ければ、開く場所付きで新しく開く。 */
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus();
        client.postMessage({ type: 'winnie-open-notice', ev: data.ev || null });
        return;
      }
    }
    await self.clients.openWindow(data.url || './');
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // APIは原則キャッシュしない。ただし中身が決まっているQR・アイコン画像は除く。
  if (url.pathname.includes('/api/') &&
      !url.pathname.endsWith('/api/qr.svg') && !url.pathname.includes('/api/icon/')) return;

  const isHtml = e.request.mode === 'navigate' || /\.html$/.test(url.pathname);
  if (isHtml) {
    // 最新HTMLを優先。900ms待っても来なければキャッシュで先に表示し、
    // 裏で取得した最新版を次回用に保存する（低速回線・起床待ち対策）。
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match('./index.html');
      const network = fetch(e.request, { cache: 'no-store' }).then(async (res) => {
        if (res && res.status === 200) await cache.put('./index.html', res.clone());
        return res;
      });
      e.waitUntil(network.catch(() => {}));
      if (!cached) return network;
      const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 900));
      const winner = await Promise.race([network.catch(() => null), timeout]);
      /* サーバーがエラーを返した時は、キャッシュの画面を出す */
      return (winner && winner.status === 200) ? winner : (cached || winner);
    })());
    return;
  }

  // 版付きCSS/JS・画像・QR読み取り部品はキャッシュ優先（裏で更新）。
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request);
    const network = fetch(e.request).then(async (res) => {
      if (res && res.status === 200) await cache.put(e.request, res.clone());
      return res;
    }).catch(() => hit);
    return hit || network;
  })());
});
