// service worker для bellvo
// bump SW_VERSION при каждом обновлении index.html, чтобы клиент подхватил новую версию

const SW_VERSION = 'v1.2.2';
const APP_CACHE = `bellvo-app-${SW_VERSION}`;
const RUNTIME_CACHE = `bellvo-runtime-${SW_VERSION}`;
const CDN_CACHE = `bellvo-cdn-${SW_VERSION}`;

const PRECACHE_URLS = [
  './',
  './index.html',
  './offline.html',
  './manifest.json',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png'
];

// --- Никогда не кешируем: API и auth, иначе можно получить stale-данные ---
const NEVER_CACHE_PATTERNS = [
  'supabase.co/rest',
  'supabase.co/auth',
  'supabase.co/functions',
  'supabase.co/realtime',
  'supabase.co/storage/v1/object/authenticated'
];

// --- CDN: stale-while-revalidate (быстро отдаём кеш, фоново обновляем) ---
const CDN_PATTERNS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdn.jsdelivr.net',
  'cdnjs.cloudflare.com',
  'unpkg.com'
];

// --- INSTALL ---
self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      const precacheRequests = PRECACHE_URLS.map(url => new Request(url, { cache: 'reload' }));
      try {
        await cache.addAll(precacheRequests);
      } catch (err) {
        console.warn('[SW] precache partial fail:', err);
        // кешируем по одному, чтобы не упасть из-за одного 404
        for (const req of precacheRequests) {
          try { await cache.add(req); } catch {}
        }
      }
      await self.skipWaiting();
    })()
  );
});

// --- ACTIVATE: чистим старые кеши + берём контроль над всеми вкладками ---
self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(key => key.startsWith('studyflow-') || (key.startsWith('bellvo-') && !key.endsWith(SW_VERSION)))
          .map(key => caches.delete(key))
      );
      await self.clients.claim();

      // уведомляем уже открытые вкладки: можно показать «перезагрузить»
      const clients = await self.clients.matchAll({ type: 'window' });
      clients.forEach(client => {
        client.postMessage({ type: 'SW_UPDATED', version: SW_VERSION });
      });
    })()
  );
});

// --- PUSH: показываем уведомление даже когда вкладка закрыта ---
self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let payload = {};
    try {
      if (event.data) payload = event.data.json() || {};
    } catch (err) {
      try { payload = { body: event.data ? event.data.text() : '' }; } catch {}
    }

    const title = typeof payload.title === 'string' && payload.title.trim()
      ? payload.title
      : 'bellvo';
    const options = {
      body: typeof payload.body === 'string' ? payload.body : 'напоминание по расписанию',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: typeof payload.tag === 'string' ? payload.tag : undefined,
      timestamp: Number.isFinite(payload.timestamp) ? payload.timestamp : Date.now(),
      data: payload.data && typeof payload.data === 'object' ? payload.data : { url: './' },
      renotify: false
    };

    await self.registration.showNotification(title, options);
  })());
});

// --- NOTIFICATION CLICK: открываем Bellvo и переводим вкладку на переданный URL ---
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const scopeUrl = new URL(self.registration.scope);
    let targetUrl = new URL('./', scopeUrl);
    const requestedUrl = event.notification.data && event.notification.data.url;
    if (typeof requestedUrl === 'string') {
      try {
        const candidate = new URL(requestedUrl, scopeUrl);
        // Не позволяем уведомлению открывать внешний сайт или путь вне приложения.
        if (candidate.origin === scopeUrl.origin && candidate.href.startsWith(scopeUrl.href)) {
          targetUrl = candidate;
        }
      } catch {}
    }

    const hasCustomDeepLink = typeof requestedUrl === 'string' &&
      requestedUrl.trim() !== '' &&
      requestedUrl.trim() !== './' &&
      requestedUrl.trim() !== '/';
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      try {
        const clientUrl = new URL(client.url);
        if (clientUrl.origin === targetUrl.origin && clientUrl.href.startsWith(scopeUrl.href)) {
          if (hasCustomDeepLink && client.url !== targetUrl.href && 'navigate' in client) {
            await client.navigate(targetUrl.href);
          }
          await client.focus();
          return;
        }
      } catch {}
    }

    if (self.clients.openWindow) await self.clients.openWindow(targetUrl.href);
  })());
});

// --- FETCH: роутинг по стратегиям ---
self.addEventListener('fetch', event => {
  const req = event.request;

  // Только GET — POST/PUT к Supabase идут напрямую
  if (req.method !== 'GET') return;

  // Только http(s) — отсекаем chrome-extension://, data:, blob: и т.д.
  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Supabase API — не перехватываем вообще
  if (NEVER_CACHE_PATTERNS.some(p => req.url.includes(p))) return;

  // Запросы с явным запретом кэша (например, проверка связи из offline.html) не берём из кэша
  if (req.cache === 'no-store') {
    event.respondWith(fetch(req));
    return;
  }

  // HTML-навигация (открытие страницы, переход по ссылке)
  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNavigate(req));
    return;
  }

  // CDN (шрифты, supabase-js, xlsx) — stale-while-revalidate
  if (CDN_PATTERNS.some(p => req.url.includes(p))) {
    event.respondWith(staleWhileRevalidate(req, CDN_CACHE));
    return;
  }

  // Всё остальное (иконки, manifest, локальные картинки) — cache-first
  event.respondWith(cacheFirst(req, RUNTIME_CACHE));
});

// --- MESSAGE: принудительный skipWaiting по запросу клиента ---
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// ======================================================================
// Стратегии
// ======================================================================

// Network-first: свежий HTML, при офлайне — кеш, при полном провале — offline.html
async function networkFirstNavigate(req) {
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      const cache = await caches.open(APP_CACHE);
      cache.put(req, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch {
    const cached = (await caches.match(req, { ignoreSearch: true }))
      || (await caches.match('./index.html'))
      || (await caches.match('./'));
    if (cached) return cached;
    const offline = await caches.match('./offline.html');
    if (offline) return offline;
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>офлайн</title>' +
      '<body style="background:#090b14;color:#f0f3fa;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0">' +
      '<p>нет подключения</p></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

// Stale-while-revalidate: моментально отдаём кеш, параллельно обновляем
async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);

  const networkPromise = fetch(req)
    .then(res => {
      // opaque-ответы (no-cors к fonts.gstatic) тоже валидны
      if (res && (res.ok || res.type === 'opaque')) {
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    })
    .catch(() => null);

  return cached || (await networkPromise) || new Response('', { status: 504 });
}

// Cache-first: сначала ищем в кеше, если нет — сеть + кладём в кеш
async function cacheFirst(req, cacheName) {
  const cached = await caches.match(req);
  if (cached) return cached;

  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      const cache = await caches.open(cacheName);
      cache.put(req, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch {
    return new Response('', { status: 504 });
  }
}
