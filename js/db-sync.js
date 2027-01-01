'use strict';

// Normalized Local-First Storage Engine (IndexedDB v3)
// - Partitioned object stores: meta, folders, docs, pages, blobs, outbox_ops
// - Content-addressable SHA-256 blob deduplication (zero duplicate image storage)
// - Off-thread WebP compression + auto-trim via dedicated Web Worker (OffscreenCanvas)
// - Append-only Op-Log with deviceId + updatedAt for Last-Write-Wins (LWW) delta sync
// - Hardened Auth digest verification helper + full local state purge on unauthorized user

export const V3_DB_NAME = 'codebreaker_db_v3';
export const V3_DB_VERSION = 1;
const LEGACY_V2_DB_NAME = 'codebreaker_db_v2';
const LEGACY_V1_DB_NAME = 'annotator_pro';

// SHA-256 digest of authorized owner email (never expose plaintext email in public DOM)
const AUTHORIZED_EMAIL_HASH = '5648572c12863e443eae7097c825d38feaa8b6c81c7e3d166ba2319b7c3724c4';

let _dbPromise = null;
let _deviceIdCache = null;
let _worker = null;
let _workerSeq = 0;
const _workerPending = new Map();

export function pageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

export function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function openV3() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(V3_DB_NAME, V3_DB_VERSION);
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
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs', { keyPath: 'blobHash' });
      }
      if (!db.objectStoreNames.contains('outbox_ops')) {
        const ops = db.createObjectStore('outbox_ops', { keyPath: 'opId' });
        ops.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      _dbPromise = null;
      reject(req.error);
    };
  });
  return _dbPromise;
}

export async function sha256Hex(input) {
  let buffer;
  if (typeof input === 'string') {
    buffer = new TextEncoder().encode(input);
  } else if (input instanceof ArrayBuffer) {
    buffer = input;
  } else if (ArrayBuffer.isView(input)) {
    buffer = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  } else {
    buffer = new Uint8Array(0);
  }
  if (globalThis.crypto && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const bytes = new Uint8Array(buffer);
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + bytes.length.toString(16);
}

export async function isAuthorizedEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  const hash = await sha256Hex(normalized);
  return hash === AUTHORIZED_EMAIL_HASH;
}

export async function getDeviceId() {
  if (_deviceIdCache) return _deviceIdCache;
  try {
    const db = await openV3();
    const tx = db.transaction('meta', 'readonly');
    const saved = await reqPromise(tx.objectStore('meta').get('deviceId'));
    if (saved) {
      _deviceIdCache = saved;
      return saved;
    }
    const id = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    const wtx = db.transaction('meta', 'readwrite');
    wtx.objectStore('meta').put(id, 'deviceId');
    await txDone(wtx);
    _deviceIdCache = id;
    return id;
  } catch (_) {
    _deviceIdCache = 'dev_' + Math.random().toString(36).slice(2, 10);
    return _deviceIdCache;
  }
}

export async function getMetaV3(key) {
  const db = await openV3();
  const tx = db.transaction('meta', 'readonly');
  return reqPromise(tx.objectStore('meta').get(key));
}

export async function putMetaV3(key, value) {
  const db = await openV3();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put(value, key);
  return txDone(tx);
}

// ---------- Content-Addressable Blob Storage (SHA-256 Deduplication) ----------

export function dataUrlToBytes(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return { bytes: new Uint8Array(0), mimeType: 'image/png' };
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return { bytes: new Uint8Array(0), mimeType: 'image/png' };
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+);/i);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, mimeType };
}

export async function putBlobDeduplicated({ dataUrl, blobHash = '', width = 0, height = 0, mimeType = 'image/webp', byteSize = 0 }) {
  if (!dataUrl) return { blobHash: '', isDuplicate: false, byteSize: 0 };
  const db = await openV3();
  let hash = blobHash;
  let resolvedBytes = byteSize;
  let resolvedMime = mimeType;
  if (!hash) {
    const parsed = dataUrlToBytes(dataUrl);
    hash = await sha256Hex(parsed.bytes.buffer);
    resolvedBytes = resolvedBytes || parsed.bytes.byteLength;
    resolvedMime = resolvedMime || parsed.mimeType;
  }

  const tx = db.transaction('blobs', 'readwrite');
  const store = tx.objectStore('blobs');
  const existing = await reqPromise(store.get(hash));
  if (existing) {
    store.put({
      ...existing,
      dataUrl: existing.dataUrl || dataUrl,
      width: existing.width || width,
      height: existing.height || height,
      refCount: (existing.refCount || 0) + 1,
    });
    await txDone(tx);
    return {
      blobHash: hash,
      isDuplicate: true,
      dataUrl: existing.dataUrl || dataUrl,
      width: existing.width || width,
      height: existing.height || height,
      byteSize: existing.byteSize || resolvedBytes,
      mimeType: existing.mimeType || resolvedMime,
    };
  }

  const record = {
    blobHash: hash,
    dataUrl,
    mimeType: resolvedMime,
    width: width || 0,
    height: height || 0,
    byteSize: resolvedBytes || Math.round((dataUrl.length * 3) / 4),
    refCount: 1,
    createdAt: Date.now(),
  };
  store.put(record);
  await txDone(tx);
  return {
    blobHash: hash,
    isDuplicate: false,
    dataUrl,
    width: record.width,
    height: record.height,
    byteSize: record.byteSize,
    mimeType: record.mimeType,
  };
}

export async function getBlobByHash(blobHash) {
  if (!blobHash) return null;
  const db = await openV3();
  const tx = db.transaction('blobs', 'readonly');
  return reqPromise(tx.objectStore('blobs').get(blobHash));
}

export async function getBlobStorageStats() {
  const db = await openV3();
  const tx = db.transaction(['blobs', 'pages', 'outbox_ops'], 'readonly');
  const [blobs, pages, ops] = await Promise.all([
    reqPromise(tx.objectStore('blobs').getAll()),
    reqPromise(tx.objectStore('pages').getAll()),
    reqPromise(tx.objectStore('outbox_ops').getAll()),
  ]);
  let totalBytes = 0;
  for (const b of blobs || []) totalBytes += b.byteSize || 0;
  return {
    blobCount: (blobs || []).length,
    pageCount: (pages || []).length,
    pendingOps: (ops || []).length,
    totalBytes,
  };
}

// ---------- Dedicated WebP Web Worker Pipeline ----------

function getWebpWorker() {
  if (_worker) return _worker;
  if (typeof Worker === 'undefined') return null;
  try {
    _worker = new Worker('/js/webp-worker.js');
    _worker.onmessage = (event) => {
      const msg = event.data || {};
      const entry = _workerPending.get(msg.id);
      if (!entry) return;
      _workerPending.delete(msg.id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error || 'Worker error'));
    };
    _worker.onerror = () => {
      for (const [, entry] of _workerPending.entries()) {
        entry.reject(new Error('WebP worker crashed'));
      }
      _workerPending.clear();
      try { _worker.terminate(); } catch (_) {}
      _worker = null;
    };
    return _worker;
  } catch (_) {
    return null;
  }
}

async function processImageMainThreadFallback(buffer, mimeType, maxDim = 1600, quality = 0.80) {
  const blob = new Blob([buffer], { type: mimeType || 'image/png' });
  const hash = await sha256Hex(buffer);
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = url;
    });
    const w = img.naturalWidth || 1200;
    const h = img.naturalHeight || 800;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const cv = document.createElement('canvas');
    cv.width = tw;
    cv.height = th;
    cv.getContext('2d').drawImage(img, 0, 0, tw, th);
    let dataUrl = cv.toDataURL('image/webp', quality);
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = cv.toDataURL('image/jpeg', 0.84);
    }
    const parsed = dataUrlToBytes(dataUrl);
    const outHash = await sha256Hex(parsed.bytes.buffer);
    return {
      hash: outHash,
      rawHash: hash,
      dataUrl,
      mimeType: parsed.mimeType,
      width: tw,
      height: th,
      byteSize: parsed.bytes.byteLength,
      cropRect: null,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function processImageFileOffThread(fileOrBlob, opts = {}) {
  const maxDim = opts.maxDim || 1600;
  const quality = opts.quality ?? 0.80;
  const autoTrim = opts.autoTrim !== false;
  const mimeType = fileOrBlob.type || 'image/png';
  const buffer = await fileOrBlob.arrayBuffer();

  const worker = getWebpWorker();
  let res;
  if (worker) {
    try {
      const id = ++_workerSeq;
      const copyBuf = buffer.slice(0);
      res = await new Promise((resolve, reject) => {
        _workerPending.set(id, { resolve, reject });
        worker.postMessage({ id, buffer: copyBuf, mimeType, maxDim, quality, autoTrim }, [copyBuf]);
      });
      if (res.fallback) {
        res = await processImageMainThreadFallback(buffer, mimeType, maxDim, quality);
      }
    } catch (_) {
      res = await processImageMainThreadFallback(buffer, mimeType, maxDim, quality);
    }
  } else {
    res = await processImageMainThreadFallback(buffer, mimeType, maxDim, quality);
  }

  const stored = await putBlobDeduplicated({
    dataUrl: res.dataUrl,
    blobHash: res.hash,
    width: res.width,
    height: res.height,
    mimeType: res.mimeType,
    byteSize: res.byteSize,
  });

  return {
    ...stored,
    cropRect: res.cropRect || null,
  };
}

// ---------- Op-Log & LWW Delta Sync Queue ----------

export async function appendOutboxOp({ type, entityId, docId = null, pageId = null, payload = {}, updatedAt = Date.now() }) {
  try {
    const db = await openV3();
    const deviceId = await getDeviceId();
    const opId = `${type}_${entityId || pageId || docId || 'global'}_${updatedAt}_${Math.random().toString(36).slice(2, 7)}`;
    const op = {
      opId,
      type,
      entityId: entityId || pageKey(docId || '', pageId || ''),
      docId,
      pageId,
      payload,
      updatedAt,
      deviceId,
      retries: 0,
    };
    const tx = db.transaction('outbox_ops', 'readwrite');
    tx.objectStore('outbox_ops').put(op);
    await txDone(tx);
    return op;
  } catch (err) {
    console.warn('[DB] appendOutboxOp failed:', err);
    return null;
  }
}

export async function getPendingOutboxOps(limit = 200) {
  const db = await openV3();
  const tx = db.transaction('outbox_ops', 'readonly');
  const all = await reqPromise(tx.objectStore('outbox_ops').getAll());
  return (all || []).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0)).slice(0, limit);
}

export async function removeOutboxOps(opIds = []) {
  if (!opIds || opIds.length === 0) return;
  const db = await openV3();
  const tx = db.transaction('outbox_ops', 'readwrite');
  const store = tx.objectStore('outbox_ops');
  for (const id of opIds) store.delete(id);
  return txDone(tx);
}

export async function incrementOutboxRetry(opId) {
  const db = await openV3();
  const tx = db.transaction('outbox_ops', 'readwrite');
  const store = tx.objectStore('outbox_ops');
  const op = await reqPromise(store.get(opId));
  if (op) {
    op.retries = (op.retries || 0) + 1;
    store.put(op);
  }
  return txDone(tx);
}

// ---------- Share Target Intake ----------

export async function getPendingShares() {
  try {
    const items = await getMetaV3('pending_shares');
    if (!Array.isArray(items) || items.length === 0) return [];
    const hydrated = [];
    for (const item of items) {
      const blob = await getBlobByHash(item.blobHash);
      if (blob && blob.dataUrl) {
        hydrated.push({ ...item, dataUrl: blob.dataUrl });
      }
    }
    return hydrated;
  } catch (_) {
    return [];
  }
}

export async function clearPendingShares() {
  try {
    await putMetaV3('pending_shares', []);
  } catch (_) {}
}

// ---------- Smart Weak-First Queue Scoring ----------

export function computeWeakScore(page) {
  if (!page) return 0;
  // Confidence: 1 = Red/Forgot (highest urgency), 2 = Yellow/Shaky, 0 = Unrated, 3 = Green/Mastered
  const confWeight = page.confidence === 1 ? 1000 : page.confidence === 2 ? 650 : page.confidence === 3 ? 100 : 380;
  const revPenalty = Math.min(5, page.revCount || 0) * 40;
  const ageDays = page.lastReviewedAt ? Math.min(60, (Date.now() - page.lastReviewedAt) / 86400000) : 30;
  const tagBoost = page.tag === 'Mistake' ? 120 : page.tag === 'Doubt' ? 95 : page.starred ? 75 : 0;
  return confWeight + tagBoost + ageDays * 6 - revPenalty;
}

export function sortPagesWeakFirst(pages = []) {
  return [...pages].sort((a, b) => computeWeakScore(b) - computeWeakScore(a));
}

// ---------- Hardened Local State Wipe (Unauthorized Account) ----------

export async function purgeAllLocalStateForSecurity() {
  try {
    const db = await openV3();
    const tx = db.transaction(['meta', 'folders', 'docs', 'pages', 'blobs', 'outbox_ops'], 'readwrite');
    tx.objectStore('meta').clear();
    tx.objectStore('folders').clear();
    tx.objectStore('docs').clear();
    tx.objectStore('pages').clear();
    tx.objectStore('blobs').clear();
    tx.objectStore('outbox_ops').clear();
    await txDone(tx);
  } catch (_) {}
  try {
    indexedDB.deleteDatabase(LEGACY_V2_DB_NAME);
    indexedDB.deleteDatabase(LEGACY_V1_DB_NAME);
  } catch (_) {}
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch (_) {}
}

// ---------- One-Time Automatic Migration (v2 → v3 & v1 → v3) ----------

export async function migrateToV3IfNeeded() {
  const already = await getMetaV3('migrated_v3');
  if (already) return;

  try {
    // 1. Check codebreaker_db_v2
    const existingDbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases().catch(() => []) : null;
    const hasV2 = !existingDbs || existingDbs.some((d) => d.name === LEGACY_V2_DB_NAME);
    let migratedFromV2 = false;

    if (hasV2) {
      const v2Db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(LEGACY_V2_DB_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).catch(() => null);

      if (v2Db && v2Db.objectStoreNames.contains('docs') && v2Db.objectStoreNames.contains('pages')) {
        const storeNames = ['meta', 'folders', 'docs', 'pages', 'elements', 'images'].filter((n) =>
          v2Db.objectStoreNames.contains(n)
        );
        const rtx = v2Db.transaction(storeNames, 'readonly');
        const read = (name, key) =>
          storeNames.includes(name)
            ? key !== undefined
              ? reqPromise(rtx.objectStore(name).get(key))
              : reqPromise(rtx.objectStore(name).getAll())
            : Promise.resolve(key !== undefined ? undefined : []);

        const [theme, toolState, room, folders, docs, pages, elements, images] = await Promise.all([
          read('meta', 'theme'),
          read('meta', 'toolState'),
          read('meta', 'room'),
          read('folders'),
          read('docs'),
          read('pages'),
          read('elements'),
          read('images'),
        ]);
        v2Db.close();

        const elMap = new Map();
        for (const e of elements || []) elMap.set(e.key, { elements: e.elements || [], updatedAt: e.updatedAt || 0 });
        const imgMap = new Map();
        for (const im of images || []) imgMap.set(im.key, im);

        const v3 = await openV3();
        const mtx = v3.transaction(['meta', 'folders', 'docs', 'pages'], 'readwrite');
        if (theme) mtx.objectStore('meta').put(theme, 'theme');
        if (toolState) mtx.objectStore('meta').put(toolState, 'toolState');
        if (room) mtx.objectStore('meta').put(room, 'room');
        for (const f of folders || []) mtx.objectStore('folders').put(f);
        for (const d of docs || []) mtx.objectStore('docs').put(d);
        await txDone(mtx);

        // Migrate blobs with SHA-256 deduplication and pages with embedded elements
        for (const pm of pages || []) {
          const im = imgMap.get(pm.key);
          const elRec = elMap.get(pm.key);
          let blobHash = '';
          if (im && im.baseDataUrl) {
            const stored = await putBlobDeduplicated({
              dataUrl: im.baseDataUrl,
              blobHash: im.hash && im.hash.length >= 32 ? im.hash : '',
              width: im.width || pm.width || 800,
              height: im.height || pm.height || 1131,
            });
            blobHash = stored.blobHash;
          }
          const wtx = v3.transaction('pages', 'readwrite');
          wtx.objectStore('pages').put({
            key: pm.key,
            docId: pm.docId,
            id: pm.id,
            width: pm.width || (im && im.width) || 800,
            height: pm.height || (im && im.height) || 1131,
            blobHash,
            blankImage: !!pm.blankImage,
            blankTemplate: pm.blankTemplate || '',
            cropRect: pm.cropRect || null,
            annotationsHidden: !!pm.annotationsHidden,
            starred: !!pm.starred,
            tag: pm.tag || '',
            pageElement: pm.pageElement || null,
            curtains: Array.isArray(pm.curtains) ? pm.curtains : Array.isArray(pm.occlusionTapes) ? pm.occlusionTapes : [],
            occlusionTapes: Array.isArray(pm.occlusionTapes) ? pm.occlusionTapes : Array.isArray(pm.curtains) ? pm.curtains : [],
            backlinks: Array.isArray(pm.backlinks) ? pm.backlinks : [],
            srsState: pm.srsState && typeof pm.srsState === 'object' ? pm.srsState : null,
            revCount: Number(pm.revCount) || 0,
            confidence: Number(pm.confidence) || 0,
            lastReviewedAt: Number(pm.lastReviewedAt) || 0,
            curtainRevealedCount: Number(pm.curtainRevealedCount) || 0,
            elements: Array.isArray(elRec?.elements) ? elRec.elements : [],
            elementsUpdatedAt: elRec?.updatedAt || 0,
            updatedAt: Math.max(pm.updatedAt || 0, elRec?.updatedAt || 0) || Date.now(),
          });
          await txDone(wtx);
        }
        migratedFromV2 = (docs || []).length > 0 || (folders || []).length > 0 || (pages || []).length > 0;
      } else if (v2Db) {
        v2Db.close();
      }
    }

    // 2. Fallback check annotator_pro v1 if v2 was empty
    if (!migratedFromV2) {
      const hasV1 = !existingDbs || existingDbs.some((d) => d.name === LEGACY_V1_DB_NAME);
      if (hasV1) {
        const legacyDb = await new Promise((resolve, reject) => {
          const req = indexedDB.open(LEGACY_V1_DB_NAME);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }).catch(() => null);

        if (legacyDb && legacyDb.objectStoreNames.contains('data')) {
          const tx = legacyDb.transaction('data', 'readonly');
          const raw = await reqPromise(tx.objectStore('data').get('app'));
          legacyDb.close();
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.documents)) {
              const v3 = await openV3();
              const mtx = v3.transaction(['meta', 'folders', 'docs'], 'readwrite');
              if (parsed.theme) mtx.objectStore('meta').put(parsed.theme, 'theme');
              if (parsed.toolState) mtx.objectStore('meta').put(parsed.toolState, 'toolState');
              for (const f of parsed.folders || []) mtx.objectStore('folders').put(f);
              for (const d of parsed.documents || []) {
                mtx.objectStore('docs').put({
                  id: d.id,
                  name: d.name,
                  folderId: d.folderId || null,
                  createdAt: d.createdAt || Date.now(),
                  updatedAt: d.updatedAt || Date.now(),
                  zoom: d.zoom || 1,
                  zoomLocked: !!d.zoomLocked,
                  pageOrder: (d.pages || []).map((p) => p.id),
                });
              }
              await txDone(mtx);
              for (const d of parsed.documents || []) {
                for (const p of d.pages || []) {
                  let blobHash = '';
                  if (p.baseDataUrl) {
                    const stored = await putBlobDeduplicated({
                      dataUrl: p.baseDataUrl,
                      width: p.width || 800,
                      height: p.height || 1131,
                    });
                    blobHash = stored.blobHash;
                  }
                  const wtx = v3.transaction('pages', 'readwrite');
                  wtx.objectStore('pages').put({
                    key: pageKey(d.id, p.id),
                    docId: d.id,
                    id: p.id,
                    width: p.width || 800,
                    height: p.height || 1131,
                    blobHash,
                    blankImage: !!p.blankImage,
                    blankTemplate: p.blankTemplate || '',
                    cropRect: p.cropRect || null,
                    annotationsHidden: !!p.annotationsHidden,
                    starred: !!p.starred,
                    tag: p.tag || '',
                    pageElement: p.pageElement || null,
                    curtains: Array.isArray(p.curtains) ? p.curtains : Array.isArray(p.occlusionTapes) ? p.occlusionTapes : [],
                    occlusionTapes: Array.isArray(p.occlusionTapes) ? p.occlusionTapes : Array.isArray(p.curtains) ? p.curtains : [],
                    backlinks: Array.isArray(p.backlinks) ? p.backlinks : [],
                    srsState: p.srsState && typeof p.srsState === 'object' ? p.srsState : null,
                    revCount: Number(p.revCount) || 0,
                    confidence: Number(p.confidence) || 0,
                    lastReviewedAt: Number(p.lastReviewedAt) || 0,
                    curtainRevealedCount: Number(p.curtainRevealedCount) || 0,
                    elements: Array.isArray(p.elements) ? p.elements : [],
                    elementsUpdatedAt: p.updatedAt || 0,
                    updatedAt: p.updatedAt || Date.now(),
                  });
                  await txDone(wtx);
                }
              }
            }
          }
        } else if (legacyDb) {
          legacyDb.close();
        }
      }
    }
  } catch (err) {
    console.warn('[DB] Migration v3 warning:', err);
  } finally {
    await putMetaV3('migrated_v3', true);
  }
}
