'use strict';

const CACHE_VERSION = 'codebreaker-shell-v12';
const FONT_CACHE = 'codebreaker-fonts-v1';
const LIB_CACHE = 'codebreaker-libs-v1';

const APP_SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/css/styles.css',
  '/js/app.js',
  '/js/canvas-engine.js',
  '/js/db-sync.js',
  '/js/firebase-sync.js',
  '/js/icons.js',
  '/js/jee-engine.js',
  '/js/obsidian-tools.js',
  '/js/study-suite.js',
  '/js/storage.js',
  '/js/ui-modals.js',
  '/js/webp-worker.js',
  '/imagess.jpg',
  '/favicon-32x32.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
];

const IDB_NAME = 'codebreaker_db_v3';
const IDB_VERSION = 1;

function openShareIDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pages')) {
        const s = db.createObjectStore('pages', { keyPath: 'key' });
        s.createIndex('docId', 'docId', { unique: false });
        s.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'blobHash' });
      if (!db.objectStoreNames.contains('outbox_ops')) {
        const ops = db.createObjectStore('outbox_ops', { keyPath: 'opId' });
        ops.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTxDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function sha256Hex(buffer) {
  if (self.crypto && self.crypto.subtle) {
    const digest = await self.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const bytes = new Uint8Array(buffer);
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  for (let i = 0; i < bytes.length; i += Math.max(1, Math.floor(bytes.length / 4096))) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + bytes.length.toString(16);
}

function bufferToDataUrl(buffer, mimeType) {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType || 'image/png'};base64,${btoa(binary)}`;
}

async function handleShareTarget(event) {
  try {
    const formData = await event.request.formData();
    const files = formData.getAll('images').filter((f) => f && typeof f === 'object' && f.size > 0);
    const title = String(formData.get('title') || '').trim();
    const text = String(formData.get('text') || '').trim();
    const shareUrl = String(formData.get('url') || '').trim();

    if (files.length > 0) {
      const db = await openShareIDB();
      const metaTx = db.transaction('meta', 'readonly');
      const existingPending = (await idbReq(metaTx.objectStore('meta').get('pending_shares'))) || [];
      const newItems = [];
      const now = Date.now();

      for (const file of files) {
        const buffer = await file.arrayBuffer();
        const blobHash = await sha256Hex(buffer);
        const mimeType = file.type || 'image/png';
        const dataUrl = bufferToDataUrl(buffer, mimeType);

        const rw = db.transaction(['blobs', 'outbox_ops'], 'readwrite');
        const blobsStore = rw.objectStore('blobs');
        const existingBlob = await idbReq(blobsStore.get(blobHash));
        const isDuplicate = !!existingBlob;

        if (!existingBlob) {
          blobsStore.put({
            blobHash,
            dataUrl,
            mimeType,
            width: 0,
            height: 0,
            byteSize: buffer.byteLength,
            refCount: 0,
            createdAt: now,
          });
        }

        const opId = `share_${now}_${Math.random().toString(36).slice(2, 8)}`;
        rw.objectStore('outbox_ops').put({
          opId,
          type: 'SHARE_INTAKE',
          entityId: blobHash,
          docId: null,
          pageId: null,
          payload: { blobHash, name: file.name || 'shared-screenshot', mimeType, byteSize: buffer.byteLength, isDuplicate },
          updatedAt: now,
          deviceId: 'sw',
          retries: 0,
        });
        await idbTxDone(rw);

        newItems.push({
          id: opId,
          blobHash,
          name: file.name || 'Shared Screenshot',
          mimeType,
          byteSize: buffer.byteLength,
          isDuplicate,
          title,
          text,
          url: shareUrl,
          createdAt: now,
        });
      }

      const saveMeta = db.transaction('meta', 'readwrite');
      saveMeta.objectStore('meta').put([...existingPending, ...newItems], 'pending_shares');
      await idbTxDone(saveMeta);
      db.close();
    }
  } catch (err) {
    console.warn('[SW] Share target error:', err);
  }
  return Response.redirect('/?share-target=1', 303);
}

// Never intercept Firebase Auth / Realtime Database live requests or Google OAuth endpoints
function shouldBypassCache(url) {
  const host = url.hostname;
  return (
    host.endsWith('firebaseio.com') ||
    host.endsWith('firebasedatabase.app') ||
    host.endsWith('firebaseapp.com') ||
    (host.endsWith('googleapis.com') && !host.startsWith('fonts.')) ||
    host.endsWith('identitytoolkit.googleapis.com') ||
    host.endsWith('securetoken.googleapis.com') ||
    host.includes('accounts.google.com')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then(async (cache) => {
        await Promise.allSettled(
          APP_SHELL_ASSETS.map((asset) =>
            cache.add(new Request(asset, { cache: 'reload' })).catch(() => {})
          )
        );
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set([CACHE_VERSION, FONT_CACHE, LIB_CACHE]);
  event.waitUntil(
    (async () => {
      if (self.registration && self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.enable();
        } catch (_) {}
      }
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => !validCaches.has(k)).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Web Share Target POST interceptor — pipe directly into IndexedDB blobs + outbox_ops
  if (req.method === 'POST' && url.origin === self.location.origin && url.pathname === '/share-target') {
    event.respondWith(handleShareTarget(event));
    return;
  }

  if (req.method !== 'GET') return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (shouldBypassCache(url)) return;

  // Google Fonts: CacheFirst
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(cacheFirst(req, FONT_CACHE));
    return;
  }

  // Static CDN libraries (PDF.js, jsPDF, KaTeX CSS/JS/fonts): CacheFirst
  if (url.hostname === 'cdnjs.cloudflare.com' || url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith(cacheFirst(req, LIB_CACHE));
    return;
  }

  // Skip cross-origin runtime SDK imports (e.g. Firebase ESM from gstatic)
  if (url.origin !== self.location.origin) return;

  // HTML navigations: Navigation Preload + Stale-While-Revalidate / instant cached fallback
  if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
    event.respondWith(navigationPreloadSWR(event));
    return;
  }

  // Same-origin static assets: Stale-While-Revalidate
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

async function navigationPreloadSWR(event) {
  const req = event.request;
  const cache = await caches.open(CACHE_VERSION);
  const cachedShell = (await cache.match('/index.html')) || (await cache.match(req));

  const networkPromise = (async () => {
    try {
      const preload = await event.preloadResponse;
      if (preload && preload.ok) {
        cache.put('/index.html', preload.clone()).catch(() => {});
        return preload;
      }
      const res = await fetch(req);
      if (res && res.ok) {
        cache.put('/index.html', res.clone()).catch(() => {});
      }
      return res;
    } catch (_) {
      return null;
    }
  })();

  if (cachedShell) {
    event.waitUntil(networkPromise);
    return cachedShell;
  }
  const fresh = await networkPromise;
  return fresh || new Response('Offline', { status: 503 });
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
