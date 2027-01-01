/*
 * 作業道NAVI Service Worker
 *  アプリ本体をキャッシュしてオフラインでも起動できるようにする。
 *  更新時は CACHE の版数を上げること（古いキャッシュは自動削除）。
 *  背景地図（地理院タイル）など外部への通信はキャッシュせずそのまま通す。
 *
 *  キャッシュの置き場所は、同じ yagu-lab.github.io にあるほかのアプリ（YGIS・KIDORU など）と共用。
 *  名前が PREFIX で始まるものだけを自分のものとして扱い、ほかのアプリのキャッシュは消さない・読まない。
 */
const PREFIX = 'sagyodo-navi-';
const CACHE = PREFIX + 'v60';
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
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// このアプリのフォルダの中だけ: ネットワーク優先（最新版を取得しつつキャッシュ更新）→ 失敗時は自分のキャッシュ
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || !req.url.startsWith(self.registration.scope)) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.open(CACHE).then((c) =>
        c.match(req, { ignoreSearch: true }).then((r) => r || c.match('./index.html'))))
  );
});
