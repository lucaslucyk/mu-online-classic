/**
 * MU Online Solo Classic - Offline PWA Service Worker
 * Caches the WebAssembly client, server worker, and ~220 MB game asset pack
 * for zero-network browser/PWA launches.
 */

const CACHE_VERSION = 'login125';
const CACHE_NAME = 'mu-solo-offline-' + CACHE_VERSION;

// Core shell + WASM binaries (~3.5 MB). The large ~220 MB shell_login.data pack
// is cached seamlessly on fetch and/or via ENSURE_OFFLINE_PACK after first load.
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest?v=' + CACHE_VERSION,
  './style.css?v=' + CACHE_VERSION,
  './bg_timer.js?v=' + CACHE_VERSION,
  './preloader.js?v=' + CACHE_VERSION,
  './app.js?v=' + CACHE_VERSION,
  './server_worker.js?v=' + CACHE_VERSION,
  './muserver.js?v=' + CACHE_VERSION,
  './muserver.wasm?v=' + CACHE_VERSION,
  './muserver.data?v=' + CACHE_VERSION,
  './shell_login.js?t=' + CACHE_VERSION,
  './shell_login.wasm?t=' + CACHE_VERSION,
  './preloader_screen_bg.jpg',
  './preloader_panel_bg.jpg',
  './favicon.ico?v=2',
  './favicon-32x32.png?v=2',
  './favicon-16x16.png?v=2',
  './apple-touch-icon.png?v=2',
  './icon-192.png',
  './favicon.png'
];

const DATA_PACK_URL = './shell_login.data?t=' + CACHE_VERSION;

// Multiplayer gateway with MU_ASSET_BASE_URL: the page loads the pack from a CDN
// at .../assets/<sha256>/shell_login.data (web/app.js section 4w). That URL
// changes with the content, so a cached copy never goes stale: it is served
// cache-first from its own cache, which outlives CACHE_VERSION bumps; only the
// newest pack is kept. A page this worker does not control yet stores its own
// download here (app.js storePack). The solo build never requests such a URL.
const PACK_CACHE = 'mu-asset-pack';
const PACK_PATH_RE = /\/assets\/[0-9a-f]{64}\/shell_login\.data$/;

function isPackUrl(url) {
  return url.protocol === 'https:' && !url.search && PACK_PATH_RE.test(url.pathname);
}

const PACK_FETCH_INIT = { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' };

// Stores a complete (200) pack response and drops older packs.
async function putPack(cache, url, resp) {
  if (!resp || resp.status !== 200) return false;
  await cache.put(url, resp);
  for (const req of await cache.keys()) {
    if (req.url !== url) await cache.delete(req);
  }
  return true;
}

// Pack writes still in progress, by URL: ENSURE_OFFLINE_PACK waits for them
// instead of downloading the pack a second time.
const pendingPacks = new Map();

function trackPack(url, put) {
  const done = put.catch(() => false);
  pendingPacks.set(url, done);
  done.then(() => {
    if (pendingPacks.get(url) === done) pendingPacks.delete(url);
  });
  return put;
}

async function handlePack(request, event) {
  const cache = await caches.open(PACK_CACHE);
  const cached = await cache.match(request.url);
  if (cached) return cached;
  const resp = await fetch(request);
  if (resp.status === 200) {
    // Keep the worker alive until the background write finishes.
    const write = trackPack(request.url, putPack(cache, request.url, resp.clone())).catch(() => {});
    if (event) event.waitUntil(write);
  }
  return resp;
}

// Responses marked no-store are per-user (the multiplayer gateway's injected
// index.html, its login and API responses) and must never be cached.
function isNoStore(resp) {
  return /(^|,)\s*no-store\b/i.test((resp && resp.headers.get('Cache-Control')) || '');
}

// Paths answered live by the multiplayer gateway (or by Cloudflare in front of
// it: /cdn-cgi/, e.g. the Access login); never served from the cache.
function isGatewayPath(pathname) {
  return pathname.startsWith('/api/') || pathname === '/ws' || pathname === '/login.html' || pathname === '/login.js' ||
    pathname === '/account.html' || pathname === '/account.js' || pathname.startsWith('/cdn-cgi/');
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  // All-or-nothing like cache.addAll, but skips no-store responses.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => Promise.all(CORE_ASSETS.map(async (asset) => {
      const resp = await fetch(asset);
      if (!resp.ok) throw new Error('Failed to precache ' + asset + ': ' + resp.status);
      if (!isNoStore(resp)) await cache.put(asset, resp);
    })))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('mu-solo-offline-') && k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

async function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function handleNavigate(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const networkResp = await fetchWithTimeout(request, 2500);
    // A redirect (e.g. the gateway sending a logged-out user to /login.html) is followed as is.
    if (networkResp && networkResp.type === 'opaqueredirect') return networkResp;
    if (networkResp && networkResp.ok) {
      if (!isNoStore(networkResp)) cache.put('./index.html', networkResp.clone()).catch(() => {});
      return networkResp;
    }
  } catch (err) {
    // Offline or timed out -> serve cached shell
  }
  const cached = (await cache.match('./index.html')) || (await cache.match('./'));
  if (cached) return cached;
  return fetch(request);
}

async function handleAsset(request, url) {
  const cache = await caches.open(CACHE_NAME);

  let cached = await cache.match(request);
  if (!cached && url.pathname.endsWith('/server_worker.js')) {
    cached = await cache.match('./server_worker.js?v=' + CACHE_VERSION);
  }
  if (!cached && url.pathname.endsWith('/shell_login.data')) {
    cached = await cache.match(DATA_PACK_URL);
  }
  if (cached) {
    return cached;
  }

  const networkResp = await fetch(request);
  if (networkResp && networkResp.ok && networkResp.type === 'basic' && !isNoStore(networkResp)) {
    cache.put(request, networkResp.clone()).catch(() => {});
  }
  return networkResp;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    if (isPackUrl(url)) event.respondWith(handlePack(request, event));
    return;
  }
  if (url.pathname.endsWith('/sw.js')) return;
  if (isGatewayPath(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request));
    return;
  }

  event.respondWith(handleAsset(request, url));
});

async function ensureOfflineDataPack(packUrl) {
  if (packUrl) {
    // Gateway with a CDN copy: never fetch the gateway's 220 MB copy here.
    let url;
    try {
      url = new URL(packUrl);
    } catch (err) {
      url = null;
    }
    if (!url || !isPackUrl(url)) throw new Error('Not a pack URL: ' + packUrl);
    const packs = await caches.open(PACK_CACHE);
    await pendingPacks.get(url.href);
    if (await packs.match(url.href)) return true;
    const resp = await fetch(url.href, PACK_FETCH_INIT);
    if (!(await trackPack(url.href, putPack(packs, url.href, resp)))) {
      throw new Error('Failed to cache data pack: ' + resp.status);
    }
    return true;
  }
  const cache = await caches.open(CACHE_NAME);
  const existing = await cache.match(DATA_PACK_URL);
  if (existing) {
    return true;
  }
  const resp = await fetch(DATA_PACK_URL, { cache: 'default' });
  if (!resp || !resp.ok) {
    throw new Error('Failed to cache data pack: ' + (resp ? resp.status : 'no response'));
  }
  await cache.put(DATA_PACK_URL, resp);
  return true;
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'ENSURE_OFFLINE_PACK') {
    event.waitUntil((async () => {
      try {
        await ensureOfflineDataPack(typeof data.url === 'string' ? data.url : '');
        const clients = await self.clients.matchAll({ includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({ type: 'OFFLINE_READY', cached: true, version: CACHE_VERSION });
        }
      } catch (err) {
        const clients = await self.clients.matchAll({ includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({ type: 'OFFLINE_READY', cached: false, error: err.message });
        }
      }
    })());
  } else if (data.type === 'CHECK_OFFLINE_STATUS') {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE_NAME);
      const hasData = !!(await cache.match(DATA_PACK_URL));
      if (event.source) {
        event.source.postMessage({ type: 'OFFLINE_STATUS', cached: hasData, version: CACHE_VERSION });
      }
    })());
  }
});
