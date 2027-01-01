'use strict';

// Fast Serverless Firebase Realtime Database Live Sync
// Locked to a single authorized Google account (verified via SHA-256 digest inside auth observer).
// Works natively on Vercel, GitHub Pages, AI Studio preview, Wi-Fi, and 4G/5G —
// even when the PC is completely turned off.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getDatabase,
  ref,
  get,
  set,
  remove,
  update,
  onValue,
  onChildAdded,
  onChildChanged,
  onChildRemoved,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';
import { getMeta, putMeta } from './storage.js';
import {
  isAuthorizedEmail,
  purgeAllLocalStateForSecurity,
  getPendingOutboxOps,
  removeOutboxOps,
} from './db-sync.js';

export const ALLOWED_EMAIL = '';

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCInBv3nuNYblL_Yw7-rM2g-nlQ-9_EBW4',
  authDomain: 'sync-app-7a7b8.firebaseapp.com',
  databaseURL: 'https://sync-app-7a7b8-default-rtdb.firebaseio.com',
  projectId: 'sync-app-7a7b8',
  storageBucket: 'sync-app-7a7b8.firebasestorage.app',
  messagingSenderId: '654073080180',
  appId: '1:654073080180:web:67b010bf64541b4b4b6421',
};

const ROOT_PATH = 'users/owner';
const OUTBOX_KEY = 'fb_outbox_v1';
const TOMBSTONE_KEY = 'fb_tombstones_v1';
const CLIENT_ID_KEY = 'fb_client_id_v1';
const AUTO_SYNC_KEY = 'fb_auto_sync_new_v1';
const LAST_SYNC_AT_KEY = 'fb_last_sync_at_v1';

const DOWNLOAD_CONCURRENCY = 10;
const UPLOAD_CONCURRENCY = 6;
const MAX_NODE_DATAURL_BYTES = 750 * 1024; // Compress above ~750KB for blazing 4G+ loads
const DB_URL = FIREBASE_CONFIG.databaseURL.replace(/\/+$/, '');
const READ_META_TIMEOUT_MS = 7000;
const READ_HEAVY_TIMEOUT_MS = 14000;
const WRITE_TIMEOUT_MS = 12000;

export let CLIENT_ID = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

let fbApp = null;
let auth = null;
let db = null;
let googleProvider = null;

let currentUser = null;
let syncState = 'signed_out'; // signed_out | connecting | online | syncing | offline | error
let lastError = '';
let isConnected = false;
let handlers = {};
let _unsubscribers = [];
let _listenersAttached = false;
let _initialSynced = false;
let _isSyncing = false;
let _activeReconcilePromise = null;
let _flushingOutbox = false;
let _retryTimer = null;
let _retryAttempt = 0;
let _activeOps = 0;
let _syncPhase = '';

let progress = { done: 0, total: 0, label: '' };
let lastVerifiedSummary = null;
let autoSyncNewPages = true;
let lastSyncAt = 0;

let outbox = new Map(); // dedupeKey -> mutation
let tombstones = { folders: {}, docs: {}, pages: {} };
let _persistOutboxTimer = null;
let _persistTombstoneTimer = null;

let _downloadQueue = []; // [{ docId, pageId, key, priority }]
let _activeDownloads = new Set();
let _uploadQueue = []; // [{ docId, pageId, key, width, height, updatedAt, dataUrl, priority }]
let _activeUploads = new Set();
let _dlWorkers = 0;
let _ulWorkers = 0;
let _stats = { done: 0, total: 0, uploaded: 0, downloaded: 0, failed: 0, missing: 0 };
let _lastRemoteImageCount = 0;

// ---------- Utilities ----------

function safeKey(raw) {
  return String(raw || '').replace(/[.$#[\]/]/g, '_');
}

function pageKey(docId, pageId) {
  return `${safeKey(docId)}__${safeKey(pageId)}`;
}

function tombPageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

function toArray(val) {
  if (Array.isArray(val)) return val.filter((v) => v !== undefined && v !== null);
  if (val && typeof val === 'object') {
    return Object.keys(val)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => val[k])
      .filter((v) => v !== undefined && v !== null);
  }
  return [];
}

function normalizeElementItem(el) {
  if (!el || typeof el !== 'object') return null;
  const copy = { ...el };
  delete copy._img;
  if (copy.points !== undefined) {
    copy.points = toArray(copy.points)
      .map((p) => (p && typeof p === 'object' ? { x: Number(p.x) || 0, y: Number(p.y) || 0 } : null))
      .filter(Boolean);
  }
  return copy;
}

function normalizeElementsArray(items) {
  return toArray(items).map(normalizeElementItem).filter(Boolean);
}

function stripUndefined(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (typeof obj === 'number' && !Number.isFinite(obj)) return 0;
  if (Array.isArray(obj)) return obj.filter((v) => v !== undefined).map(stripUndefined);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

export async function computeImageHash(dataUrl) {
  if (!dataUrl) return '';
  const sample = dataUrl.length > 65536
    ? dataUrl.length + ':' + dataUrl.slice(0, 16384) + dataUrl.slice(Math.floor(dataUrl.length / 2), Math.floor(dataUrl.length / 2) + 8192) + dataUrl.slice(-16384)
    : dataUrl;
  if (window.crypto && window.crypto.subtle) {
    const buf = new TextEncoder().encode(sample);
    const digest = await window.crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  }
  let h1 = 0xdeadbeef ^ sample.length;
  let h2 = 0x41c6ce57 ^ sample.length;
  for (let i = 0; i < sample.length; i++) {
    const ch = sample.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

// Fast client-side resize/compress only for very large screenshots so every page loads in <5-10s
async function compressForCloudIfNeeded(dataUrl, maxBytes = MAX_NODE_DATAURL_BYTES, maxDim = 1600) {
  if (!dataUrl || dataUrl.length <= maxBytes) return dataUrl;
  if (!/^data:image\//i.test(dataUrl)) return dataUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        let w = img.naturalWidth || img.width || 1200;
        let h = img.naturalHeight || img.height || 1600;
        if (w > maxDim || h > maxDim) {
          const scale = maxDim / Math.max(w, h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        let q = 0.78;
        let out = canvas.toDataURL('image/jpeg', q);
        while (out.length > maxBytes && q > 0.44) {
          q -= 0.1;
          out = canvas.toDataURL('image/jpeg', q);
        }
        resolve(out.length < dataUrl.length ? out : dataUrl);
      } catch (_) {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function prepareElementsForCloud(items) {
  const normalized = normalizeElementsArray(items);
  const out = [];
  for (const el of normalized) {
    if (el.type === 'image' && typeof el.src === 'string' && el.src.length > 420 * 1024) {
      const compressed = await compressForCloudIfNeeded(el.src, 420 * 1024, 1280);
      out.push({ ...el, src: compressed });
    } else {
      out.push(el);
    }
  }
  return stripUndefined(out);
}

function withTimeout(promise, ms, label = 'Request timed out') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(label);
        err.code = 'SYNC_TIMEOUT';
        reject(err);
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function getFreshIdToken() {
  if (!currentUser) return '';
  try {
    return await withTimeout(currentUser.getIdToken(false), 5000, 'Token timeout');
  } catch (_) {
    return '';
  }
}

async function restReadJson(relPath, timeoutMs = READ_META_TIMEOUT_MS) {
  const token = await getFreshIdToken();
  const q = token ? `?auth=${encodeURIComponent(token)}` : '';
  const url = `${DB_URL}/${ROOT_PATH}/${relPath}.json${q}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error) msg = String(body.error);
      } catch (_) {}
      const err = new Error(msg);
      if (res.status === 401 || res.status === 403 || /permission denied/i.test(msg)) {
        err.code = 'PERMISSION_DENIED';
      }
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err?.name === 'AbortError') {
      const tErr = new Error('Connection timed out');
      tErr.code = 'SYNC_TIMEOUT';
      throw tErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Fast dual-path reader: uses REST immediately when WebSocket isn't ready,
// otherwise SDK get() with hard timeout and instant REST fallback.
async function fastReadNode(relPath, timeoutMs = READ_META_TIMEOUT_MS) {
  if (!db || !currentUser) return null;
  if (!isConnected) {
    try {
      return await restReadJson(relPath, timeoutMs);
    } catch (restErr) {
      if (restErr?.code === 'PERMISSION_DENIED') throw restErr;
      // Last-ditch SDK read if REST failed transiently
      const snap = await withTimeout(get(ref(db, `${ROOT_PATH}/${relPath}`)), timeoutMs, 'Sync read timed out');
      return snap.exists() ? snap.val() : null;
    }
  }
  try {
    const snap = await withTimeout(get(ref(db, `${ROOT_PATH}/${relPath}`)), timeoutMs, 'Sync read timed out');
    return snap.exists() ? snap.val() : null;
  } catch (sdkErr) {
    if (sdkErr?.code === 'PERMISSION_DENIED' || /permission_denied/i.test(sdkErr?.message || '')) throw sdkErr;
    return await restReadJson(relPath, timeoutMs);
  }
}

async function restWriteJson(method, relPath, data, timeoutMs = WRITE_TIMEOUT_MS) {
  const token = await getFreshIdToken();
  const q = token ? `?auth=${encodeURIComponent(token)}` : '';
  const url = `${DB_URL}/${ROOT_PATH}/${relPath}.json${q}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error) msg = String(body.error);
      } catch (_) {}
      const err = new Error(msg);
      if (res.status === 401 || res.status === 403 || /permission denied/i.test(msg)) {
        err.code = 'PERMISSION_DENIED';
      }
      throw err;
    }
    return true;
  } catch (err) {
    if (err?.name === 'AbortError') {
      const tErr = new Error('Upload timed out');
      tErr.code = 'SYNC_TIMEOUT';
      throw tErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fastSetNode(relPath, data, timeoutMs = WRITE_TIMEOUT_MS) {
  if (!db || !currentUser) return;
  if (!isConnected) {
    await restWriteJson('PUT', relPath, data, timeoutMs);
    return;
  }
  try {
    await withTimeout(set(ref(db, `${ROOT_PATH}/${relPath}`), data), timeoutMs, 'Upload timed out');
  } catch (sdkErr) {
    if (sdkErr?.code === 'PERMISSION_DENIED' || /permission_denied/i.test(sdkErr?.message || '')) throw sdkErr;
    await restWriteJson('PUT', relPath, data, timeoutMs);
  }
}

async function fastPatchRoot(patchObj, timeoutMs = WRITE_TIMEOUT_MS) {
  if (!db || !currentUser) return;
  if (!isConnected) {
    await restWriteJson('PATCH', '', patchObj, timeoutMs);
    return;
  }
  try {
    await withTimeout(update(ref(db, ROOT_PATH), patchObj), timeoutMs, 'Sync update timed out');
  } catch (sdkErr) {
    if (sdkErr?.code === 'PERMISSION_DENIED' || /permission_denied/i.test(sdkErr?.message || '')) throw sdkErr;
    await restWriteJson('PATCH', '', patchObj, timeoutMs);
  }
}

function scheduleAutoRetry() {
  if (_retryTimer || !currentUser || !navigator.onLine) return;
  const delay = Math.min(30000, 1000 * Math.pow(2, _retryAttempt));
  _retryAttempt = Math.min(_retryAttempt + 1, 6);
  _retryTimer = setTimeout(() => {
    _retryTimer = null;
    if (currentUser && navigator.onLine && !_isSyncing) {
      reconcileWithCloud().catch(() => {});
    }
  }, delay);
}

function clearAutoRetry() {
  if (_retryTimer) {
    clearTimeout(_retryTimer);
    _retryTimer = null;
  }
  _retryAttempt = 0;
}

function normalizeFirebaseError(err) {
  const code = err?.code || '';
  if (code === 'auth/unauthorized-domain') {
    return `Add "${window.location.hostname}" in Firebase Console → Authentication → Settings → Authorized domains.`;
  }
  if (code === 'auth/popup-closed-by-user') return 'Sign-in cancelled.';
  if (code === 'auth/network-request-failed') return 'Network error — check internet connection.';
  if (code === 'SYNC_TIMEOUT') return 'Slow connection — retrying automatically.';
  if (code === 'PERMISSION_DENIED' || /permission_denied|permission denied/i.test(err?.message || '')) {
    return 'Database Rules blocked access — publish the Realtime Database rules shown in chat.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Enable Google Sign-In in Firebase Console → Authentication → Sign-in method.';
  }
  return err?.message || 'Sync error — retry in a moment.';
}

async function writeChunkedPatch(patchObj, chunkSize = 25) {
  const entries = Object.entries(patchObj);
  for (let i = 0; i < entries.length; i += chunkSize) {
    const chunk = Object.fromEntries(entries.slice(i, i + chunkSize));
    await fastPatchRoot(chunk, WRITE_TIMEOUT_MS);
  }
}

// ---------- State & Persistence ----------

export function hasActiveCloud() {
  return !!(currentUser && db);
}

export function getAutoSyncNewPages() {
  return !!autoSyncNewPages;
}

export function setAutoSyncNewPages(enabled) {
  autoSyncNewPages = !!enabled;
  putMeta(AUTO_SYNC_KEY, autoSyncNewPages).catch(() => {});
  emitState();
  if (autoSyncNewPages && currentUser && navigator.onLine && outbox.size > 0) {
    flushOutbox().catch(() => {});
  }
}

export function getSyncInfo() {
  let effectiveState = syncState;
  if (!currentUser) {
    effectiveState = syncState === 'error' ? 'error' : 'signed_out';
  } else if (!navigator.onLine) {
    effectiveState = 'offline';
  } else if (_isSyncing || _activeOps > 0 || _dlWorkers > 0 || _ulWorkers > 0) {
    effectiveState = 'syncing';
  } else if (syncState !== 'error') {
    effectiveState = 'online';
  }
  return {
    state: effectiveState,
    error: lastError,
    phase: _syncPhase,
    user: currentUser
      ? {
          email: currentUser.email || '',
          displayName: currentUser.displayName || '',
          photoURL: currentUser.photoURL || '',
        }
      : null,
    allowedEmail: ALLOWED_EMAIL,
    queuedCount: outbox.size,
    autoSyncNewPages,
    lastSyncAt,
    progress: { ...progress },
    lastVerifiedSummary,
    connected: !!currentUser && navigator.onLine,
  };
}

function setState(state, error = '') {
  syncState = state;
  lastError = error;
  emitState();
}

function emitState() {
  handlers.onStateChange?.(getSyncInfo());
}

async function loadPersistedMeta() {
  const [savedClientId, savedOutbox, savedTombs, savedAutoSync, savedLastSync] = await Promise.all([
    getMeta(CLIENT_ID_KEY).catch(() => ''),
    getMeta(OUTBOX_KEY).catch(() => []),
    getMeta(TOMBSTONE_KEY).catch(() => null),
    getMeta(AUTO_SYNC_KEY).catch(() => true),
    getMeta(LAST_SYNC_AT_KEY).catch(() => 0),
  ]);
  if (typeof savedClientId === 'string' && savedClientId.length > 3) {
    CLIENT_ID = savedClientId;
  } else {
    putMeta(CLIENT_ID_KEY, CLIENT_ID).catch(() => {});
  }
  if (Array.isArray(savedOutbox)) {
    outbox = new Map(savedOutbox.filter((e) => Array.isArray(e) && e.length === 2));
  }
  if (savedTombs && typeof savedTombs === 'object') {
    tombstones = {
      folders: savedTombs.folders || {},
      docs: savedTombs.docs || {},
      pages: savedTombs.pages || {},
    };
  }
  autoSyncNewPages = savedAutoSync !== false;
  lastSyncAt = Number(savedLastSync) || 0;
}

function scheduleSaveOutbox() {
  clearTimeout(_persistOutboxTimer);
  _persistOutboxTimer = setTimeout(() => {
    putMeta(OUTBOX_KEY, Array.from(outbox.entries())).catch(() => {});
  }, 80);
}

function scheduleSaveTombstones() {
  clearTimeout(_persistTombstoneTimer);
  _persistTombstoneTimer = setTimeout(() => {
    putMeta(TOMBSTONE_KEY, tombstones).catch(() => {});
  }, 80);
}

export function getLocalTombstones() {
  return tombstones;
}

export function mergeServerTombstones(remoteTombs) {
  if (!remoteTombs || typeof remoteTombs !== 'object') return;
  let changed = false;
  for (const kind of ['folders', 'docs', 'pages']) {
    const src = remoteTombs[kind] || {};
    for (const [k, ts] of Object.entries(src)) {
      const n = Number(ts) || 0;
      if (n > (tombstones[kind][k] || 0)) {
        tombstones[kind][k] = n;
        changed = true;
      }
    }
  }
  if (changed) scheduleSaveTombstones();
}

// ---------- Progress Tracking ----------

function updateProgress() {
  const busy = _dlWorkers > 0 || _ulWorkers > 0 || _downloadQueue.length > 0 || _uploadQueue.length > 0;
  if (busy && _stats.total > 0) {
    const done = Math.min(_stats.done, _stats.total);
    progress = {
      done,
      total: _stats.total,
      label: `Syncing ${done} / ${_stats.total} screenshots`,
    };
  } else if (!busy) {
    if (_stats.total > 0) {
      const list = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
      const localCount = list.filter((p) => !p.blankImage && p.hasLocalImage).length;
      lastVerifiedSummary = {
        at: Date.now(),
        totalImages: localCount,
        remoteImages: Math.max(_lastRemoteImageCount, localCount),
        uploaded: _stats.uploaded,
        downloaded: _stats.downloaded,
        failed: _stats.failed,
        missing: _stats.missing,
      };
    }
    _stats = { done: 0, total: 0, uploaded: 0, downloaded: 0, failed: 0, missing: 0 };
    progress = { done: 0, total: 0, label: '' };
  }
  emitState();
}

// ---------- Parallel Download & Upload Pools (Fast <5-10s Load) ----------

function enqueueDownload(docId, pageId, priority = false) {
  if (!db || !currentUser) return false;
  const k = pageKey(docId, pageId);
  if (_activeDownloads.has(k)) return true;
  const idx = _downloadQueue.findIndex((t) => t.key === k);
  if (idx >= 0) {
    if (priority && idx > 0) {
      const [item] = _downloadQueue.splice(idx, 1);
      _downloadQueue.unshift(item);
    }
    return true;
  }
  const task = { docId, pageId, key: k, priority: !!priority, retries: 0 };
  if (priority) _downloadQueue.unshift(task);
  else _downloadQueue.push(task);
  _stats.total++;
  updateProgress();
  pumpDownloadPool();
  return true;
}

function pumpDownloadPool() {
  if (!db || !currentUser) return;
  while (_dlWorkers < DOWNLOAD_CONCURRENCY && _downloadQueue.length > 0) {
    const task = _downloadQueue.shift();
    _dlWorkers++;
    _activeDownloads.add(task.key);
    (async () => {
      try {
        const val = await fastReadNode(`images/${task.key}`, READ_HEAVY_TIMEOUT_MS);
        if (val && val.dataUrl) {
          const ok = await handlers.onRemoteImagePut?.(
            val.docId || task.docId,
            val.pageId || task.pageId,
            val.dataUrl,
            val.width || 800,
            val.height || 1131,
            val.hash || ''
          );
          if (ok !== false) _stats.downloaded++;
          else _stats.failed++;
        } else {
          _stats.missing++;
          handlers.onRemoteImageMissing?.(task.docId, task.pageId);
        }
        _stats.done++;
      } catch (err) {
        if (task.retries < 2 && currentUser && navigator.onLine && err?.code !== 'PERMISSION_DENIED') {
          task.retries++;
          _downloadQueue.push(task);
        } else {
          _stats.failed++;
          _stats.done++;
          if (err?.code === 'PERMISSION_DENIED' || /permission_denied/i.test(err?.message || '')) {
            setState('error', normalizeFirebaseError(err));
          }
        }
      } finally {
        _activeDownloads.delete(task.key);
        _dlWorkers--;
        updateProgress();
        if (_downloadQueue.length > 0) pumpDownloadPool();
      }
    })();
  }
}

function enqueueUpload(docId, pageId, width, height, updatedAt, dataUrl = null, priority = false) {
  if (!db || !currentUser) return;
  const k = pageKey(docId, pageId);
  if (_activeUploads.has(k)) return;
  const idx = _uploadQueue.findIndex((t) => t.key === k);
  if (idx >= 0) {
    if (dataUrl) _uploadQueue[idx].dataUrl = dataUrl;
    if (priority && idx > 0) {
      const [item] = _uploadQueue.splice(idx, 1);
      _uploadQueue.unshift(item);
    }
    return;
  }
  const task = {
    docId,
    pageId,
    key: k,
    width: width || 800,
    height: height || 1131,
    updatedAt: updatedAt || Date.now(),
    dataUrl,
    priority: !!priority,
    retries: 0,
  };
  if (priority) _uploadQueue.unshift(task);
  else _uploadQueue.push(task);
  _stats.total++;
  updateProgress();
  pumpUploadPool();
}

function pumpUploadPool() {
  if (!db || !currentUser) return;
  while (_ulWorkers < UPLOAD_CONCURRENCY && _uploadQueue.length > 0) {
    const task = _uploadQueue.shift();
    _ulWorkers++;
    _activeUploads.add(task.key);
    (async () => {
      try {
        const rawUrl = task.dataUrl || (await handlers.getLocalImageDataUrl?.(task.docId, task.pageId));
        if (!rawUrl) {
          _stats.missing++;
          _stats.done++;
          return;
        }
        const finalUrl = await compressForCloudIfNeeded(rawUrl);
        const hash = await computeImageHash(finalUrl);
        const payload = {
          docId: task.docId,
          pageId: task.pageId,
          dataUrl: finalUrl,
          width: task.width || 800,
          height: task.height || 1131,
          hash,
          updatedAt: task.updatedAt || Date.now(),
          _by: CLIENT_ID,
        };
        const indexMeta = {
          docId: task.docId,
          pageId: task.pageId,
          width: task.width || 800,
          height: task.height || 1131,
          hash,
          size: finalUrl.length,
          updatedAt: payload.updatedAt,
          _by: CLIENT_ID,
        };
        // Single atomic patch writes both image blob and lightweight index in 1 round-trip!
        await fastPatchRoot(
          {
            [`images/${task.key}`]: payload,
            [`imageIndex/${task.key}`]: indexMeta,
          },
          WRITE_TIMEOUT_MS + 4000
        );
        _lastRemoteImageCount = Math.max(_lastRemoteImageCount, _stats.uploaded + 1);
        handlers.onLocalImageHashUpdated?.(task.docId, task.pageId, hash);
        outbox.delete(`img:${task.key}`);
        scheduleSaveOutbox();
        _stats.uploaded++;
        _stats.done++;
      } catch (err) {
        if (task.retries < 2 && currentUser && navigator.onLine && err?.code !== 'PERMISSION_DENIED') {
          task.retries++;
          _uploadQueue.push(task);
        } else {
          _stats.failed++;
          _stats.done++;
          setState('error', normalizeFirebaseError(err));
        }
      } finally {
        _activeUploads.delete(task.key);
        _ulWorkers--;
        updateProgress();
        if (_uploadQueue.length > 0) pumpUploadPool();
      }
    })();
  }
}

// ---------- Initial Fast Parallel Load & Merge ----------

function detachListeners() {
  while (_unsubscribers.length > 0) {
    const fn = _unsubscribers.pop();
    try { fn(); } catch (_) {}
  }
  _listenersAttached = false;
  _initialSynced = false;
}

function attachRealtimeListeners() {
  if (_listenersAttached || !db || !currentUser) return;
  _listenersAttached = true;

  // Connection state watcher
  const unsubConn = onValue(ref(db, '.info/connected'), (snap) => {
    isConnected = !!snap.val();
    if (isConnected) {
      if (syncState !== 'error') setState('online');
      flushOutbox();
      if (_downloadQueue.length > 0) pumpDownloadPool();
      if (_uploadQueue.length > 0) pumpUploadPool();
    } else if (currentUser && syncState !== 'error') {
      setState(navigator.onLine ? 'connecting' : 'offline');
    }
  });
  _unsubscribers.push(unsubConn);

  // Live folders
  const fRef = ref(db, `${ROOT_PATH}/folders`);
  _unsubscribers.push(
    onChildAdded(fRef, (snap) => {
      if (!_initialSynced) return;
      const v = snap.val();
      if (v && v._by !== CLIENT_ID) handlers.onRemoteFolderPut?.(v);
    }),
    onChildChanged(fRef, (snap) => {
      const v = snap.val();
      if (v && v._by !== CLIENT_ID) handlers.onRemoteFolderPut?.(v);
    }),
    onChildRemoved(fRef, (snap) => {
      if (!_initialSynced) return;
      handlers.onRemoteFolderDel?.(snap.key);
    })
  );

  // Live docs
  const dRef = ref(db, `${ROOT_PATH}/docs`);
  _unsubscribers.push(
    onChildAdded(dRef, (snap) => {
      if (!_initialSynced) return;
      const v = snap.val();
      if (v && v._by !== CLIENT_ID) handlers.onRemoteDocPut?.({ ...v, pageOrder: toArray(v.pageOrder) });
    }),
    onChildChanged(dRef, (snap) => {
      const v = snap.val();
      if (v && v._by !== CLIENT_ID) handlers.onRemoteDocPut?.({ ...v, pageOrder: toArray(v.pageOrder) });
    }),
    onChildRemoved(dRef, (snap) => {
      if (!_initialSynced) return;
      handlers.onRemoteDocDel?.(snap.key);
    })
  );

  // Live pages metadata
  const pRef = ref(db, `${ROOT_PATH}/pages`);
  _unsubscribers.push(
    onChildAdded(pRef, (snap) => {
      if (!_initialSynced) return;
      const v = snap.val();
      if (v && v.docId && v.id && v._by !== CLIENT_ID) handlers.onRemotePagePut?.(v.docId, v);
    }),
    onChildChanged(pRef, (snap) => {
      const v = snap.val();
      if (v && v.docId && v.id && v._by !== CLIENT_ID) handlers.onRemotePagePut?.(v.docId, v);
    }),
    onChildRemoved(pRef, (snap) => {
      if (!_initialSynced) return;
      const v = snap.val();
      if (v && v.docId && v.id) handlers.onRemotePageDel?.(v.docId, v.id);
    })
  );

  // Live annotations
  const elRef = ref(db, `${ROOT_PATH}/elements`);
  _unsubscribers.push(
    onChildAdded(elRef, (snap) => {
      if (!_initialSynced) return;
      const v = snap.val();
      if (v && v.docId && v.pageId && v._by !== CLIENT_ID) {
        handlers.onRemoteElementsPut?.(v.docId, v.pageId, normalizeElementsArray(v.items), v.updatedAt || Date.now());
      }
    }),
    onChildChanged(elRef, (snap) => {
      const v = snap.val();
      if (v && v.docId && v.pageId && v._by !== CLIENT_ID) {
        handlers.onRemoteElementsPut?.(v.docId, v.pageId, normalizeElementsArray(v.items), v.updatedAt || Date.now());
      }
    })
  );

  // Live image index -> immediately pulls any new/updated screenshot in background!
  const imgIdxRef = ref(db, `${ROOT_PATH}/imageIndex`);
  const onIdx = (snap) => {
    if (!_initialSynced) return;
    const v = snap.val();
    if (!v || !v.docId || !v.pageId || v._by === CLIENT_ID) return;
    const localList = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
    const lp = localList.find((x) => x.docId === v.docId && x.pageId === v.pageId);
    const needsDownload =
      !lp ||
      !lp.hasLocalImage ||
      (v.hash && v.hash !== lp.imageHash) ||
      (!v.hash && (v.updatedAt || 0) > (lp.updatedAt || 0));
    if (needsDownload) {
      enqueueDownload(v.docId, v.pageId, true);
    }
  };
  _unsubscribers.push(onChildAdded(imgIdxRef, onIdx), onChildChanged(imgIdxRef, onIdx));
}

export async function reconcileWithCloud() {
  if (!db || !currentUser) return null;
  if (_activeReconcilePromise) return _activeReconcilePromise;

  _activeReconcilePromise = (async () => {
    _isSyncing = true;
    _syncPhase = 'metadata';
    lastError = '';
    progress = { done: 0, total: 0, label: 'Fetching workspace…' };
    emitState();

    // Flush queued offline edits in parallel without ever blocking initial load!
    if (outbox.size > 0 && navigator.onLine) {
      flushOutbox().catch(() => {});
    }

    try {
      // PHASE 1 (< 0.5s): Fetch ONLY tiny metadata trees (no full images, no heavy pasted-image annotations!)
      const [rFoldersRaw, rDocsRaw, rPagesRaw, rImgIdxRaw, rTombsRaw] = await Promise.all([
        fastReadNode('folders', READ_META_TIMEOUT_MS),
        fastReadNode('docs', READ_META_TIMEOUT_MS),
        fastReadNode('pages', READ_META_TIMEOUT_MS),
        fastReadNode('imageIndex', READ_META_TIMEOUT_MS),
        fastReadNode('tombstones', READ_META_TIMEOUT_MS),
      ]);

      const rFoldersObj = rFoldersRaw || {};
      const rDocsObj = rDocsRaw || {};
      const rPagesObj = rPagesRaw || {};
      const rImgIdxObj = rImgIdxRaw || {};
      const rTombs = rTombsRaw || { folders: {}, docs: {}, pages: {} };
      _lastRemoteImageCount = Object.keys(rImgIdxObj).length;
      clearAutoRetry();

      mergeServerTombstones(rTombs);

      // Instantly show all folders, docs & pages on screen right now!
      await handlers.applyRemoteManifest?.({
        folders: Object.values(rFoldersObj),
        docs: Object.values(rDocsObj).map((d) => (d ? { ...d, pageOrder: toArray(d.pageOrder) } : d)),
        pages: Object.values(rPagesObj),
        elements: [],
        tombstones,
      });

      // PHASE 2 (Rocket Parallel): Kick off screenshot downloads/uploads IMMEDIATELY
      // while annotations & local metadata reconcile in parallel!
      const priorityDocId = handlers.getPriorityDocId ? handlers.getPriorityDocId() : null;
      const localImgs = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
      const localImgMap = new Map(localImgs.map((x) => [pageKey(x.docId, x.pageId), x]));
      const remoteImgKeys = new Set();

      const downloads = [];
      for (const [k, rm] of Object.entries(rImgIdxObj)) {
        if (!rm || !rm.docId || !rm.pageId) continue;
        remoteImgKeys.add(k);
        const lp = localImgMap.get(k);
        const needsDownload =
          !lp ||
          !lp.hasLocalImage ||
          (rm.hash && rm.hash !== lp.imageHash) ||
          (!rm.hash && (rm.updatedAt || 0) > (lp.updatedAt || 0));
        if (needsDownload) {
          downloads.push({ docId: rm.docId, pageId: rm.pageId, priority: !!(priorityDocId && rm.docId === priorityDocId) });
        }
      }
      // Priority doc screenshots go first!
      downloads.sort((a, b) => Number(b.priority) - Number(a.priority));
      for (const dl of downloads) {
        enqueueDownload(dl.docId, dl.pageId, dl.priority);
      }

      for (const lp of localImgs) {
        if (lp.blankImage || !lp.hasLocalImage) continue;
        const k = pageKey(lp.docId, lp.pageId);
        if (!remoteImgKeys.has(k)) {
          enqueueUpload(lp.docId, lp.pageId, lp.width, lp.height, lp.updatedAt, null, !!(priorityDocId && lp.docId === priorityDocId));
        }
      }

      // PHASE 3: Fetch annotations separately (with generous timeout so big pasted images never stall workspace!)
      _syncPhase = 'elements';
      if (_stats.total === 0) {
        progress = { done: 0, total: 0, label: 'Syncing notes & drawings…' };
        emitState();
      }
      let rElsObj = {};
      try {
        rElsObj = (await fastReadNode('elements', READ_HEAVY_TIMEOUT_MS)) || {};
        await handlers.applyRemoteManifest?.({
          folders: [],
          docs: [],
          pages: [],
          elements: Object.values(rElsObj).map((em) =>
            em ? { ...em, items: normalizeElementsArray(em.items) } : em
          ),
          tombstones,
        });
      } catch (elErr) {
        if (elErr?.code === 'PERMISSION_DENIED') throw elErr;
        // Keep workspace live even if annotations timed out on a slow connection
        scheduleAutoRetry();
      }

      // Upload newer local metadata in safe chunked batches
      const localSnap = handlers.buildLocalMergePayload ? handlers.buildLocalMergePayload() : {};
      const metaPatch = {};
      let hasMetaPatch = false;

      for (const f of localSnap.folders || []) {
        if ((tombstones.folders[f.id] || 0) > (f.updatedAt || f.createdAt || 0)) continue;
        const k = safeKey(f.id);
        const rf = rFoldersObj[k];
        if (!rf || (f.updatedAt || 0) > (rf.updatedAt || 0)) {
          metaPatch[`folders/${k}`] = stripUndefined({ ...f, _by: CLIENT_ID });
          hasMetaPatch = true;
        }
      }
      for (const d of localSnap.docs || []) {
        if ((tombstones.docs[d.id] || 0) > (d.updatedAt || 0)) continue;
        const k = safeKey(d.id);
        const rd = rDocsObj[k];
        if (!rd || (d.updatedAt || 0) > (rd.updatedAt || 0)) {
          metaPatch[`docs/${k}`] = stripUndefined({ ...d, pageOrder: toArray(d.pageOrder), _by: CLIENT_ID });
          hasMetaPatch = true;
        }
      }
      for (const p of localSnap.pages || []) {
        if ((tombstones.pages[tombPageKey(p.docId, p.id)] || 0) > (p.updatedAt || 0)) continue;
        const k = pageKey(p.docId, p.id);
        const rp = rPagesObj[k];
        if (!rp || (p.updatedAt || 0) > (rp.updatedAt || 0)) {
          metaPatch[`pages/${k}`] = stripUndefined({ ...p, _by: CLIENT_ID });
          hasMetaPatch = true;
        }
      }
      if (hasMetaPatch) {
        await writeChunkedPatch(metaPatch, 30);
      }

      // Upload newer local elements in fast parallel batches of 6
      const elTasks = [];
      for (const em of localSnap.elements || []) {
        if ((tombstones.pages[tombPageKey(em.docId, em.pageId)] || 0) > (em.updatedAt || 0)) continue;
        const k = pageKey(em.docId, em.pageId);
        const re = rElsObj[k];
        const remoteCount = re ? normalizeElementsArray(re.items).length : 0;
        const localCount = normalizeElementsArray(em.items).length;
        if (!re || (em.updatedAt || 0) > (re.updatedAt || 0) || (remoteCount === 0 && localCount > 0)) {
          elTasks.push({ k, em });
        }
      }
      let elementUploadErrors = 0;
      let firstElementError = null;
      for (let i = 0; i < elTasks.length; i += 6) {
        const slice = elTasks.slice(i, i + 6);
        await Promise.all(
          slice.map(async ({ k, em }) => {
            try {
              const prepared = await prepareElementsForCloud(em.items);
              await fastSetNode(
                `elements/${k}`,
                stripUndefined({
                  docId: em.docId,
                  pageId: em.pageId,
                  items: prepared,
                  updatedAt: em.updatedAt || Date.now(),
                  _by: CLIENT_ID,
                }),
                WRITE_TIMEOUT_MS
              );
            } catch (err) {
              elementUploadErrors++;
              if (!firstElementError) firstElementError = err;
            }
          })
        );
      }

      _initialSynced = true;
      _syncPhase = '';
      lastSyncAt = Date.now();
      putMeta(LAST_SYNC_AT_KEY, lastSyncAt).catch(() => {});

      if (elementUploadErrors > 0) {
        setState('error', normalizeFirebaseError(firstElementError));
      } else {
        setState(navigator.onLine ? 'online' : 'offline');
      }

      const localCount = localImgs.filter((p) => !p.blankImage && p.hasLocalImage).length;
      if (_downloadQueue.length === 0 && _uploadQueue.length === 0 && _dlWorkers === 0 && _ulWorkers === 0) {
        lastVerifiedSummary = {
          at: Date.now(),
          totalImages: localCount,
          remoteImages: Object.keys(rImgIdxObj).length,
          uploaded: 0,
          downloaded: 0,
          failed: elementUploadErrors,
          missing: 0,
        };
        progress = { done: 0, total: 0, label: '' };
        emitState();
      }
      return (
        lastVerifiedSummary || {
          at: Date.now(),
          totalImages: localCount,
          remoteImages: Object.keys(rImgIdxObj).length,
          uploaded: 0,
          downloaded: 0,
          failed: elementUploadErrors,
          missing: 0,
          inBackground: true,
        }
      );
    } catch (err) {
      _syncPhase = '';
      progress = { done: 0, total: 0, label: '' };
      const msg = normalizeFirebaseError(err);
      setState('error', msg);
      if (err?.code !== 'PERMISSION_DENIED') {
        scheduleAutoRetry();
      }
      return null;
    } finally {
      _isSyncing = false;
      _activeReconcilePromise = null;
      emitState();
    }
  })();

  return _activeReconcilePromise;
}

// ---------- Auth & Init ----------

export async function initFirebaseSync(callbacks = {}) {
  handlers = callbacks || {};
  await loadPersistedMeta();

  fbApp = initializeApp(FIREBASE_CONFIG);
  auth = getAuth(fbApp);
  db = getDatabase(fbApp);
  googleProvider = new GoogleAuthProvider();
  googleProvider.setCustomParameters({
    prompt: 'select_account',
  });

  await setPersistence(auth, browserLocalPersistence).catch(() => {});

  // Complete mobile redirect sign-in if returning from Google OAuth
  getRedirectResult(auth).catch((err) => {
    if (err && err.code !== 'auth/no-auth-event') {
      setState('error', normalizeFirebaseError(err));
    }
  });

  window.addEventListener('online', () => {
    if (currentUser && autoSyncNewPages && outbox.size > 0) {
      flushOutbox().catch(() => {});
    }
  });
  window.addEventListener('offline', () => {
    if (currentUser) setState('offline', 'Offline — changes saved locally & queued.');
  });

  onAuthStateChanged(auth, async (user) => {
    detachListeners();
    if (!user) {
      currentUser = null;
      isConnected = false;
      setState('signed_out');
      handlers.onAuthChanged?.(null);
      return;
    }

    const email = String(user.email || '').trim().toLowerCase();
    const ok = await isAuthorizedEmail(email);
    if (!ok) {
      try { await user.getIdToken(true); } catch (_) {}
      await signOut(auth).catch(() => {});
      await purgeAllLocalStateForSecurity();
      currentUser = null;
      isConnected = false;
      const msg = 'Access restricted. Unauthorized account signed out and local data cleared.';
      setState('error', msg);
      handlers.onAuthError?.(msg);
      handlers.onAuthChanged?.(null);
      return;
    }

    currentUser = user;
    isConnected = false;
    // Local-first: do NOT auto-download the entire RTDB tree on every cold load!
    // Only flush pending new/edited pages if auto-sync new pages is enabled.
    setState(navigator.onLine ? 'online' : 'offline');
    handlers.onAuthChanged?.(user);
    if (autoSyncNewPages && navigator.onLine && outbox.size > 0) {
      flushOutbox().catch(() => {});
    }
  });
}

export async function signInWithGoogle() {
  if (!auth || !googleProvider) return { ok: false, error: 'Firebase still initializing' };
  try {
    const res = await signInWithPopup(auth, googleProvider);
    const email = String(res.user?.email || '').trim().toLowerCase();
    const ok = await isAuthorizedEmail(email);
    if (!ok) {
      try { await res.user?.getIdToken(true); } catch (_) {}
      await signOut(auth).catch(() => {});
      await purgeAllLocalStateForSecurity();
      const msg = 'Access restricted.';
      setState('error', msg);
      return { ok: false, error: msg };
    }
    return { ok: true, user: res.user };
  } catch (err) {
    if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
      try {
        await signInWithRedirect(auth, googleProvider);
        return { ok: true, redirecting: true };
      } catch (redirErr) {
        const msg = normalizeFirebaseError(redirErr);
        setState('error', msg);
        return { ok: false, error: msg };
      }
    }
    const msg = normalizeFirebaseError(err);
    setState('error', msg);
    return { ok: false, error: msg };
  }
}

export async function signOutCloud() {
  clearAutoRetry();
  detachListeners();
  _downloadQueue = [];
  _uploadQueue = [];
  _activeReconcilePromise = null;
  _flushingOutbox = false;
  _syncPhase = '';
  if (auth) await signOut(auth).catch(() => {});
  currentUser = null;
  isConnected = false;
  setState('signed_out');
}

// ---------- Offline Outbox & Live Mutations ----------

function enqueueMutation(key, action) {
  outbox.set(key, action);
  scheduleSaveOutbox();
  emitState();
  // Push immediately only when signed in AND user enabled auto-sync for new/edited pages
  if (currentUser && autoSyncNewPages && navigator.onLine) {
    flushOutbox();
  }
}

async function flushOutbox() {
  if (!db || !currentUser || outbox.size === 0 || !navigator.onLine || _flushingOutbox) return;
  _flushingOutbox = true;
  const entries = Array.from(outbox.entries());
  const metaPatch = {};
  const metaKeys = [];
  const elEntries = [];

  for (const [key, action] of entries) {
    if (action.type === 'image:put') {
      enqueueUpload(action.docId, action.pageId, action.width, action.height, action.updatedAt, null, true);
      outbox.delete(key);
      scheduleSaveOutbox();
      continue;
    }
    switch (action.type) {
      case 'folder:put':
        metaPatch[`folders/${safeKey(action.folder.id)}`] = stripUndefined({ ...action.folder, _by: CLIENT_ID });
        metaKeys.push(key);
        break;
      case 'folder:del':
        metaPatch[`folders/${safeKey(action.folderId)}`] = null;
        metaPatch[`tombstones/folders/${safeKey(action.folderId)}`] = action.deletedAt;
        metaKeys.push(key);
        break;
      case 'doc:put':
        metaPatch[`docs/${safeKey(action.docMeta.id)}`] = stripUndefined({
          ...action.docMeta,
          pageOrder: toArray(action.docMeta.pageOrder),
          _by: CLIENT_ID,
        });
        metaKeys.push(key);
        break;
      case 'doc:del':
        metaPatch[`docs/${safeKey(action.docId)}`] = null;
        metaPatch[`tombstones/docs/${safeKey(action.docId)}`] = action.deletedAt;
        metaKeys.push(key);
        break;
      case 'page:put':
        metaPatch[`pages/${pageKey(action.docId, action.pageMeta.id)}`] = stripUndefined({
          ...action.pageMeta,
          docId: action.docId,
          _by: CLIENT_ID,
        });
        metaKeys.push(key);
        break;
      case 'page:del': {
        const pk = pageKey(action.docId, action.pageId);
        metaPatch[`pages/${pk}`] = null;
        metaPatch[`elements/${pk}`] = null;
        metaPatch[`images/${pk}`] = null;
        metaPatch[`imageIndex/${pk}`] = null;
        metaPatch[`tombstones/pages/${safeKey(tombPageKey(action.docId, action.pageId))}`] = action.deletedAt;
        metaKeys.push(key);
        break;
      }
      case 'elements:put':
        elEntries.push([key, action]);
        break;
      default:
        outbox.delete(key);
        break;
    }
  }

  if (metaKeys.length > 0 || elEntries.length > 0) {
    _activeOps++;
    emitState();
    try {
      if (metaKeys.length > 0) {
        await writeChunkedPatch(metaPatch, 30);
        for (const k of metaKeys) outbox.delete(k);
        scheduleSaveOutbox();
      }
      for (const [key, action] of elEntries) {
        try {
          const prepared = await prepareElementsForCloud(action.items);
          await fastSetNode(
            `elements/${pageKey(action.docId, action.pageId)}`,
            stripUndefined({
              docId: action.docId,
              pageId: action.pageId,
              items: prepared,
              updatedAt: action.updatedAt || Date.now(),
              _by: CLIENT_ID,
            }),
            WRITE_TIMEOUT_MS
          );
          outbox.delete(key);
          scheduleSaveOutbox();
        } catch (itemErr) {
          if (itemErr?.code === 'PERMISSION_DENIED') throw itemErr;
          scheduleAutoRetry();
        }
      }
    } catch (err) {
      setState('error', normalizeFirebaseError(err));
      if (err?.code !== 'PERMISSION_DENIED') scheduleAutoRetry();
    } finally {
      _activeOps = Math.max(0, _activeOps - 1);
      _flushingOutbox = false;
      if (outbox.size === 0) {
        getPendingOutboxOps(250)
          .then((ops) => {
            const ids = ops.filter((op) => op.type !== 'SHARE_INTAKE').map((op) => op.opId);
            if (ids.length > 0) return removeOutboxOps(ids);
          })
          .catch(() => {});
      }
      emitState();
    }
  } else {
    _flushingOutbox = false;
  }
}

export function pushFolder(folder) {
  if (!folder || !folder.id) return;
  const clean = { id: folder.id, name: folder.name, createdAt: folder.createdAt || Date.now(), updatedAt: folder.updatedAt || Date.now() };
  delete tombstones.folders[clean.id];
  scheduleSaveTombstones();
  enqueueMutation(`folder:${clean.id}`, { type: 'folder:put', folder: clean });
}

export function deleteFolderRemote(folderId) {
  if (!folderId) return;
  const deletedAt = Date.now();
  tombstones.folders[folderId] = deletedAt;
  scheduleSaveTombstones();
  enqueueMutation(`folder:${folderId}`, { type: 'folder:del', folderId, deletedAt });
}

export function pushDocMeta(docMeta) {
  if (!docMeta || !docMeta.id) return;
  const clean = {
    id: docMeta.id,
    name: docMeta.name,
    folderId: docMeta.folderId || null,
    createdAt: docMeta.createdAt || Date.now(),
    updatedAt: docMeta.updatedAt || Date.now(),
    zoom: docMeta.zoom || 1,
    zoomLocked: !!docMeta.zoomLocked,
    pageOrder: Array.isArray(docMeta.pageOrder) ? docMeta.pageOrder : [],
  };
  delete tombstones.docs[clean.id];
  scheduleSaveTombstones();
  enqueueMutation(`doc:${clean.id}`, { type: 'doc:put', docMeta: clean });
}

export function deleteDocRemote(docId) {
  if (!docId) return;
  const deletedAt = Date.now();
  tombstones.docs[docId] = deletedAt;
  scheduleSaveTombstones();
  enqueueMutation(`doc:${docId}`, { type: 'doc:del', docId, deletedAt });
}

export function pushPageMeta(docId, pageMeta) {
  if (!docId || !pageMeta || !pageMeta.id) return;
  const k = tombPageKey(docId, pageMeta.id);
  const clean = {
    id: pageMeta.id,
    width: pageMeta.width || 800,
    height: pageMeta.height || 1131,
    blankImage: !!pageMeta.blankImage,
    annotationsHidden: !!pageMeta.annotationsHidden,
    starred: !!pageMeta.starred,
    tag: pageMeta.tag || '',
    note: typeof pageMeta.note === 'string' ? pageMeta.note : '',
    blankTemplate: pageMeta.blankTemplate || '',
    cropRect: pageMeta.cropRect || null,
    blobHash: pageMeta.blobHash || pageMeta.imageHash || '',
    curtains: Array.isArray(pageMeta.curtains) ? pageMeta.curtains : Array.isArray(pageMeta.occlusionTapes) ? pageMeta.occlusionTapes : [],
    occlusionTapes: Array.isArray(pageMeta.occlusionTapes) ? pageMeta.occlusionTapes : Array.isArray(pageMeta.curtains) ? pageMeta.curtains : [],
    backlinks: Array.isArray(pageMeta.backlinks) ? pageMeta.backlinks : [],
    srsState: pageMeta.srsState && typeof pageMeta.srsState === 'object' ? pageMeta.srsState : null,
    revCount: Number(pageMeta.revCount) || 0,
    confidence: Number(pageMeta.confidence) || 0,
    lastReviewedAt: Number(pageMeta.lastReviewedAt) || 0,
    curtainRevealedCount: Number(pageMeta.curtainRevealedCount) || 0,
    pageElement: pageMeta.pageElement || null,
    updatedAt: pageMeta.updatedAt || Date.now(),
  };
  delete tombstones.pages[k];
  scheduleSaveTombstones();
  enqueueMutation(`page:${k}`, { type: 'page:put', docId, pageMeta: clean });
}

export function deletePageRemote(docId, pageId) {
  if (!docId || !pageId) return;
  const k = tombPageKey(docId, pageId);
  const deletedAt = Date.now();
  tombstones.pages[k] = deletedAt;
  scheduleSaveTombstones();
  outbox.delete(`img:${pageKey(docId, pageId)}`);
  outbox.delete(`els:${k}`);
  enqueueMutation(`page:${k}`, { type: 'page:del', docId, pageId, deletedAt });
}

export function pushPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  if (!docId || !pageId) return;
  const clean = normalizeElementsArray(elements);
  enqueueMutation(`els:${tombPageKey(docId, pageId)}`, { type: 'elements:put', docId, pageId, items: clean, updatedAt });
}

export function pushPageImage(docId, pageId, baseDataUrl, width, height, updatedAt = Date.now()) {
  if (!docId || !pageId || !baseDataUrl) return;
  if (db && currentUser && autoSyncNewPages && navigator.onLine) {
    enqueueUpload(docId, pageId, width, height, updatedAt, baseDataUrl, true);
  } else {
    enqueueMutation(`img:${pageKey(docId, pageId)}`, {
      type: 'image:put',
      docId,
      pageId,
      width: width || 800,
      height: height || 1131,
      updatedAt,
    });
  }
}

export function requestPageImageCloud(docId, pageId, priority = true) {
  return enqueueDownload(docId, pageId, priority);
}

export function prioritizePageImageCloud(docId, pageId) {
  return enqueueDownload(docId, pageId, true);
}
