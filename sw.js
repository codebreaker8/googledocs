'use strict';

const CACHE_VERSION = 'codebreaker-shell-v1';
const FONT_CACHE = 'codebreaker-fonts-v1';
const LIB_CACHE = 'codebreaker-libs-v1';

const APP_SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/css/styles.css',
  '/js/app.js',
  '/js/canvas-engine.js',
  '/js/firebase-sync.js',
  '/js/icons.js',
  '/js/storage.js',
  '/js/ui-modals.js',
  '/imagess.jpg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
];

// Never intercept Firebase Auth / Realtime Database live requests or Google OAuth endpoints
function shouldBypassCache(url) {
  const host = url.hostname;
  return (
    host.endsWith('firebaseio.com') ||
    host.endsWith('firebasedatabase.app') ||
    host.endsWith('firebaseapp.com') ||
    host.endsWith('googleapis.com') && !host.startsWith('fonts.') ||
    host.endsWith('identitytoolkit.googleapis.com') ||
    host.endsWith('securetoken.googleapis.com') ||
    host.includes('accounts.google.com')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      // Cache each asset individually so one hiccup never blocks SW install
      await Promise.allSettled(
        APP_SHELL_ASSETS.map((asset) =>
          cache.add(new Request(asset, { cache: 'reload' })).catch(() => {})
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set([CACHE_VERSION, FONT_CACHE, LIB_CACHE]);
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !validCaches.has(k)).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (shouldBypassCache(url)) return;

  // Google Fonts: CacheFirst (long-lived immutable font assets)
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(req, FONT_CACHE));
    return;
  }

  // Static CDN libraries (PDF.js, jsPDF): CacheFirst with safe fallback
  if (url.hostname === 'cdnjs.cloudflare.com') {
    event.respondWith(cacheFirst(req, LIB_CACHE));
    return;
  }

  // Skip cross-origin requests like Firebase ESM SDK from gstatic so updates stay fresh
  if (url.origin !== self.location.origin) return;

  // HTML navigations: NetworkFirst with cached /index.html offline fallback
  if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
    event.respondWith(networkFirstNavigation(req));
    return;
  }

  // Same-origin static assets (CSS, JS, icons): StaleWhileRevalidate
  event.respondWith(staleWhileRevalidate(req, CACHE_VERSION));
});

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      cache.put(req, res.clone()).catch(() => {});
    }
    return res;
  } catch (_) {
    return cached || new Response('', { status: 504 });
  }
}

async function networkFirstNavigation(req) {
  const cache = await caches.open(CACHE_VERSION);
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      cache.put('/index.html', res.clone()).catch(() => {});
    }
    return res;
  } catch (_) {
    return (await cache.match(req)) || (await cache.match('/index.html')) || new Response('Offline', { status: 503 });
  }
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  const fetchPromise = fetch(req)
    .then((res) => {
      if (res && res.ok) {
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    })
    .catch(() => null);

  if (cached) return cached;
  const fresh = await fetchPromise;
  return fresh || new Response('', { status: 504 });
}
