// China PlateDex Offline-Capable Service Worker (Network-First with Cache Fallback)
const CACHE_NAME = 'china-platedex-v2.1';
const PRECACHE_ASSETS = [
    './',
    './index.html',
    './style.css',
    './data.js',
    './app.js',
    './manifest.json',
    './china-cities.json',
    './vendor/echarts.min.js',
    './icons/icon.svg',
    './icons/icon-192.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(PRECACHE_ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
            )
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;

    // 对体积较大的地图与引擎资源使用 Cache-First 提速，对业务代码使用 Network-First 保证热更新
    const isStaticHeavy = url.pathname.endsWith('china-cities.json') || url.pathname.endsWith('echarts.min.js');

    if (isStaticHeavy) {
        event.respondWith(
            caches.match(event.request).then((cached) => {
                if (cached) return cached;
                return fetch(event.request).then((resp) => {
                    const copy = resp.clone();
                    caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
                    return resp;
                });
            })
        );
        return;
    }

    event.respondWith(
        fetch(event.request)
            .then((resp) => {
                if (resp && resp.status === 200) {
                    const copy = resp.clone();
                    caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
                }
                return resp;
            })
            .catch(() => caches.match(event.request).then((cached) => cached || caches.match('./index.html')))
    );
});
