/*
 * 作業道NAVI Service Worker
 *  アプリ本体をキャッシュしてオフラインでも起動できるようにする。
 *  更新時は CACHE の版数を上げること（古いキャッシュは自動削除）。
 *  背景地図（地理院タイル）など外部への通信はキャッシュせずそのまま通す。
 */
const CACHE = 'sagyodo-navi-v47';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/crs.js',
  './js/engine.js',
  './js/profile.js',
  './js/vector.js',
  './js/viewer.js',
  './js/view3d.js',
  './js/xsview.js',
  './js/worker.js',
  './lib/geotiff.js',
  './lib/proj4.js',
  './lib/three.min.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 同一オリジン: ネットワーク優先（最新版を取得しつつキャッシュ更新）→ 失敗時はキャッシュ
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
