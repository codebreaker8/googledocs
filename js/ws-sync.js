'use strict';

// Always-on server-authoritative WebSocket sync engine with durable offline outbox,
// paced screenshot transfer queue, manifest reconciliation, and trusted device cookies.

import { getMeta, putMeta } from './storage.js';

const OUTBOX_KEY = 'syncOutbox_v1';
const TOMBSTONE_KEY = 'syncTombstones_v1';
const HEARTBEAT_MS = 20000;
const MIN_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 15000;
const IMAGE_CONCURRENCY = 2;

export let CLIENT_ID = 'dev_local';

let ws = null;
let handlers = {};
let syncState = 'idle'; // idle | connecting | online | syncing | offline | error | locked
let lastError = '';
let deviceInfo = { id: null, label: null };
let onlineDeviceIds = new Set();
let progress = { done: 0, total: 0, label: '' };
let lastVerifiedSummary = null;

let reconnectAttempt = 0;
let reconnectTimer = null;
let pingTimer = null;
let manualClose = false;
let lifecycleBound = false;
let isReconciling = false;
let _reqCounter = 0;

// Durable offline outbox & deletion tombstones
let outbox = new Map(); // dedupeKey -> action object
let tombstones = { folders: {}, docs: {}, pages: {} };
let _persistOutboxTimer = null;
let _persistTombstoneTimer = null;
let _flushingOutbox = false;

async function apiFetch(url, options = {}) {
  const headers = {
    'X-Requested-With': 'CodeBreaker',
    ...(options.headers || {}),
  };
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function pageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

function setState(state, error = '') {
  syncState = state;
  lastError = error;
  emitState();
}

function emitState() {
  if (handlers.onStateChange) {
    handlers.onStateChange(getSyncInfo());
  }
}

export function getSyncInfo() {
  return {
    state: syncState,
    error: lastError,
    deviceId: deviceInfo.id,
    deviceLabel: deviceInfo.label,
    onlineCount: onlineDeviceIds.size,
    onlineDeviceIds: Array.from(onlineDeviceIds),
    queuedCount: outbox.size,
    progress: { ...progress },
    lastVerifiedSummary,
  };
}

// ---------- Persistence for Outbox & Tombstones ----------

async function loadSyncMeta() {
  try {
    const savedOutbox = await getMeta(OUTBOX_KEY);
    if (Array.isArray(savedOutbox)) {
      outbox = new Map(savedOutbox.filter((entry) => Array.isArray(entry) && entry.length === 2));
    }
  } catch (_) {}
  try {
    const savedTombs = await getMeta(TOMBSTONE_KEY);
    if (savedTombs && typeof savedTombs === 'object') {
      tombstones = {
        folders: savedTombs.folders || {},
        docs: savedTombs.docs || {},
        pages: savedTombs.pages || {},
      };
    }
  } catch (_) {}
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

export function mergeServerTombstones(serverTombs) {
  if (!serverTombs || typeof serverTombs !== 'object') return;
  let changed = false;
  for (const kind of ['folders', 'docs', 'pages']) {
    const src = serverTombs[kind] || {};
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

function enqueueMutation(key, action) {
  outbox.set(key, action);
  scheduleSaveOutbox();
  emitState();
  flushOutbox();
}

async function flushOutbox() {
  if (_flushingOutbox || outbox.size === 0 || syncState === 'locked') return;
  if (!navigator.onLine) return;
  _flushingOutbox = true;
  try {
    const entries = Array.from(outbox.entries());
    for (const [key, action] of entries) {
      try {
        if (action.type === 'image:put') {
          const url = await handlers.getLocalImageDataUrl?.(action.docId, action.pageId);
          if (!url) {
            outbox.delete(key);
            scheduleSaveOutbox();
            continue;
          }
          await apiFetch(`/api/images/${encodeURIComponent(action.docId)}/${encodeURIComponent(action.pageId)}`, {
            method: 'PUT',
            body: {
              baseDataUrl: url,
              width: action.width || 800,
              height: action.height || 1131,
              updatedAt: action.updatedAt || Date.now(),
            },
          });
          outbox.delete(key);
          scheduleSaveOutbox();
        } else if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ ...action, reqId: `r_${++_reqCounter}` }));
          outbox.delete(key);
          scheduleSaveOutbox();
        } else {
          await apiFetch('/api/workspace/mutation', { method: 'POST', body: action });
          outbox.delete(key);
          scheduleSaveOutbox();
        }
      } catch (err) {
        if (err && err.status === 401) {
          setState('locked', 'Session locked. Please unlock again.');
          handlers.onAuthRequired?.();
          break;
        }
        // Keep in outbox for retry on reconnect
        break;
      }
    }
  } finally {
    _flushingOutbox = false;
    emitState();
  }
}

// ---------- Auth & Device Management API ----------

export async function fetchAuthStatus() {
  return apiFetch('/api/auth/status');
}

export async function setupPin(pin, deviceLabel = '') {
  const data = await apiFetch('/api/auth/setup', {
    method: 'POST',
    body: { pin, deviceLabel },
  });
  if (data.device) {
    deviceInfo = { id: data.device.id, label: data.device.label };
    CLIENT_ID = data.device.id;
  }
  return data;
}

export async function unlockWithPin(pin, deviceLabel = '') {
  const data = await apiFetch('/api/auth/unlock', {
    method: 'POST',
    body: { pin, deviceLabel },
  });
  if (data.device) {
    deviceInfo = { id: data.device.id, label: data.device.label };
    CLIENT_ID = data.device.id;
  }
  return data;
}

export async function changePin(currentPin, newPin) {
  return apiFetch('/api/auth/change-pin', {
    method: 'POST',
    body: { currentPin, newPin },
  });
}

export async function logoutCurrentDevice() {
  manualClose = true;
  clearReconnect();
  stopPing();
  if (ws) {
    try { ws.close(1000, 'logout'); } catch (_) {}
    ws = null;
  }
  try {
    await apiFetch('/api/auth/logout', { method: 'POST', body: {} });
  } catch (_) {}
  deviceInfo = { id: null, label: null };
  onlineDeviceIds.clear();
  setState('locked');
}

export async function fetchDevices() {
  return apiFetch('/api/devices');
}

export async function createPairCode() {
  return apiFetch('/api/devices/pair-code', { method: 'POST', body: {} });
}

export async function redeemPair({ token = '', code = '', deviceLabel = '' }) {
  const data = await apiFetch('/api/devices/pair', {
    method: 'POST',
    body: { token, code, deviceLabel },
  });
  if (data.device) {
    deviceInfo = { id: data.device.id, label: data.device.label };
    CLIENT_ID = data.device.id;
  }
  return data;
}

export async function revokeDevice(deviceId) {
  return apiFetch(`/api/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
  });
}

// ---------- WebSocket Connection (Always-On, Never Gives Up) ----------

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch (_) {}
    }
  }, HEARTBEAT_MS);
}

function scheduleReconnect() {
  if (manualClose || syncState === 'locked') return;
  clearReconnect();
  const delay = Math.min(MAX_RECONNECT_MS, MIN_RECONNECT_MS * Math.pow(1.6, reconnectAttempt));
  reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
  reconnectTimer = setTimeout(() => {
    connectWebSocket();
  }, delay);
}

function buildWsUrl() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

function connectWebSocket() {
  if (manualClose || syncState === 'locked') return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  if (!navigator.onLine) {
    setState('offline', 'No internet — changes saved locally and will sync automatically.');
    return;
  }

  setState(isReconciling ? 'syncing' : 'connecting');
  let socket = null;
  try {
    socket = new WebSocket(buildWsUrl());
  } catch (err) {
    setState('offline', 'Unable to reach sync server. Retrying…');
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectAttempt = 0;
    clearReconnect();
    startPing();
    setState('online');
    flushOutbox();
    // Run full manifest merge on every connect/reconnect so 100% parity is guaranteed
    reconcileWithServer().catch(() => {});
  };

  socket.onmessage = (event) => {
    let msg = null;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    handleServerMessage(msg);
  };

  socket.onclose = (ev) => {
    if (ws === socket) ws = null;
    stopPing();
    if (ev && ev.code === 4001) {
      manualClose = true;
      onlineDeviceIds.clear();
      setState('locked', 'This device was disconnected or revoked. Unlock again to reconnect.');
      handlers.onAuthRequired?.();
      return;
    }
    if (!manualClose) {
      setState('offline', 'Reconnecting automatically…');
      scheduleReconnect();
    }
  };

  socket.onerror = () => {
    // onclose fires right after and schedules retry
  };
}

function handleServerMessage(msg) {
  if (msg.type === 'welcome') {
    deviceInfo = { id: msg.deviceId, label: msg.deviceLabel };
    CLIENT_ID = msg.deviceId;
    onlineDeviceIds = new Set(msg.onlineDeviceIds || []);
    emitState();
    return;
  }
  if (msg.type === 'pong') return;
  if (msg.type === 'ack') return;

  if (msg.type === 'presence:update') {
    onlineDeviceIds = new Set(msg.onlineDeviceIds || []);
    emitState();
    handlers.onPresenceUpdate?.(Array.from(onlineDeviceIds));
    return;
  }

  if (msg._by && deviceInfo.id && msg._by === deviceInfo.id) {
    // Still let presence update through, skip echoing our own mutations
    return;
  }

  switch (msg.type) {
    case 'workspace:merged':
      handlers.onRemoteBatch?.(msg.changes);
      break;
    case 'folder:put':
      handlers.onRemoteFolderPut?.(msg.folder);
      break;
    case 'folder:del':
      mergeServerTombstones({ folders: { [msg.folderId]: msg.deletedAt || Date.now() } });
      handlers.onRemoteFolderDel?.(msg.folderId);
      break;
    case 'doc:put':
      handlers.onRemoteDocPut?.(msg.docMeta);
      break;
    case 'doc:del':
      mergeServerTombstones({ docs: { [msg.docId]: msg.deletedAt || Date.now() } });
      handlers.onRemoteDocDel?.(msg.docId);
      break;
    case 'page:put':
      handlers.onRemotePagePut?.(msg.docId, msg.pageMeta);
      break;
    case 'page:del':
      mergeServerTombstones({ pages: { [pageKey(msg.docId, msg.pageId)]: msg.deletedAt || Date.now() } });
      handlers.onRemotePageDel?.(msg.docId, msg.pageId);
      break;
    case 'elements:put':
      handlers.onRemoteElementsPut?.(msg.docId, msg.pageId, msg.items, msg.updatedAt);
      break;
    case 'image:updated':
      // Fetch updated image immediately so phone/PC displays live screenshot without manual refresh
      fetchSingleImage(msg.docId, msg.pageId)
        .then((im) => {
          if (im && im.baseDataUrl) {
            handlers.onRemoteImagePut?.(im.docId, im.pageId, im.baseDataUrl, im.width, im.height, im.hash);
          }
        })
        .catch(() => {});
      break;
    default:
      break;
  }
}

function bindLifecycleListeners() {
  if (lifecycleBound) return;
  lifecycleBound = true;

  const wake = () => {
    if (manualClose || syncState === 'locked') return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reconnectAttempt = 0;
      connectWebSocket();
    } else {
      try {
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch (_) {}
      flushOutbox();
    }
  };

  window.addEventListener('online', wake);
  window.addEventListener('offline', () => {
    if (syncState !== 'locked') setState('offline', 'Offline — changes queued locally.');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
  });
  window.addEventListener('pageshow', wake);
}

export async function initSyncEngine(callbacks = {}, knownDevice = null) {
  handlers = callbacks || {};
  manualClose = false;
  await loadSyncMeta();
  if (knownDevice && knownDevice.id) {
    deviceInfo = { id: knownDevice.id, label: knownDevice.label || '' };
    CLIENT_ID = knownDevice.id;
  }
  bindLifecycleListeners();
  connectWebSocket();
}

// ---------- Paced Image Fetch & 100% Manifest Reconciliation ----------

export async function fetchSingleImage(docId, pageId, retries = 2) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await apiFetch(`/api/images/${encodeURIComponent(docId)}/${encodeURIComponent(pageId)}`);
    } catch (err) {
      lastErr = err;
      if (err && (err.status === 404 || err.status === 401)) throw err;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

async function uploadSingleImage(docId, pageId, baseDataUrl, width, height, updatedAt, retries = 2) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await apiFetch(`/api/images/${encodeURIComponent(docId)}/${encodeURIComponent(pageId)}`, {
        method: 'PUT',
        body: { baseDataUrl, width, height, updatedAt },
      });
    } catch (err) {
      lastErr = err;
      if (err && err.status === 401) throw err;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  const runners = new Array(Math.min(concurrency, items.length)).fill(0).map(async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export async function reconcileWithServer({ showProgress = true } = {}) {
  if (isReconciling || syncState === 'locked') {
    return lastVerifiedSummary;
  }
  isReconciling = true;
  if (showProgress) {
    progress = { done: 0, total: 0, label: 'Checking workspace…' };
    setState('syncing');
  }

  try {
    // 1. Flush queued offline mutations first
    await flushOutbox();

    // 2. Build local snapshot & merge bidirectionally with server (keeps 100% from both devices!)
    const localSnap = handlers.buildLocalMergePayload ? handlers.buildLocalMergePayload() : {};
    const payload = {
      folders: localSnap.folders || [],
      docs: localSnap.docs || [],
      pages: localSnap.pages || [],
      elements: localSnap.elements || [],
      tombstones,
    };

    const mergeRes = await apiFetch('/api/workspace/merge', {
      method: 'POST',
      body: payload,
    });
    const manifest = mergeRes.manifest;
    mergeServerTombstones(manifest.tombstones);

    // 3. Apply merged authoritative metadata/folders/docs/pages/elements locally
    if (handlers.applyServerManifest) {
      await handlers.applyServerManifest(manifest);
    }

    // 4. Reconcile EVERY non-blank page image (upload missing local images + download missing server images)
    const serverImages = manifest.images || {};
    const localPages = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
    const localByKey = new Map(localPages.map((p) => [pageKey(p.docId, p.pageId), p]));

    const toUpload = [];
    for (const lp of localPages) {
      if (lp.blankImage || !lp.hasLocalImage) continue;
      const k = pageKey(lp.docId, lp.pageId);
      const sm = serverImages[k];
      if (!sm) {
        toUpload.push(lp);
      }
    }

    const toDownload = [];
    for (const [k, sm] of Object.entries(serverImages)) {
      if (!sm || !sm.docId || !sm.pageId) continue;
      const lp = localByKey.get(k);
      if (!lp || !lp.hasLocalImage || (sm.hash && lp.imageHash && sm.hash !== lp.imageHash)) {
        toDownload.push(sm);
      }
    }

    const totalTasks = toUpload.length + toDownload.length;
    let done = 0;
    let uploaded = 0;
    let downloaded = 0;
    let failed = 0;

    if (totalTasks > 0) {
      progress = { done: 0, total: totalTasks, label: `Syncing 0 / ${totalTasks} screenshots` };
      emitState();

      await runPool(toUpload, IMAGE_CONCURRENCY, async (lp) => {
        try {
          const url = await handlers.getLocalImageDataUrl?.(lp.docId, lp.pageId);
          if (url) {
            const res = await uploadSingleImage(lp.docId, lp.pageId, url, lp.width, lp.height, lp.updatedAt);
            handlers.onLocalImageHashUpdated?.(lp.docId, lp.pageId, res.hash);
            uploaded++;
          }
        } catch (err) {
          failed++;
          if (err && err.status === 401) throw err;
        } finally {
          done++;
          progress = { done, total: totalTasks, label: `Syncing ${done} / ${totalTasks} screenshots` };
          emitState();
        }
      });

      await runPool(toDownload, IMAGE_CONCURRENCY, async (sm) => {
        try {
          const im = await fetchSingleImage(sm.docId, sm.pageId);
          if (im && im.baseDataUrl) {
            await handlers.onRemoteImagePut?.(im.docId, im.pageId, im.baseDataUrl, im.width, im.height, im.hash);
            downloaded++;
          }
        } catch (err) {
          failed++;
          if (err && err.status === 401) throw err;
        } finally {
          done++;
          progress = { done, total: totalTasks, label: `Syncing ${done} / ${totalTasks} screenshots` };
          emitState();
        }
      });
    }

    const totalServerImages = Object.keys(serverImages).length + uploaded;
    lastVerifiedSummary = {
      at: Date.now(),
      totalServerImages,
      uploaded,
      downloaded,
      failed,
    };
    progress = { done: 0, total: 0, label: '' };
    setState(ws && ws.readyState === WebSocket.OPEN ? 'online' : 'offline');
    return lastVerifiedSummary;
  } catch (err) {
    progress = { done: 0, total: 0, label: '' };
    if (err && err.status === 401) {
      setState('locked', 'Session locked. Please unlock again.');
      handlers.onAuthRequired?.();
    } else {
      setState(ws && ws.readyState === WebSocket.OPEN ? 'online' : 'offline', err?.message || 'Sync interrupted — will retry.');
    }
    return null;
  } finally {
    isReconciling = false;
  }
}

// ---------- Live Mutation Broadcasts ----------

export function pushFolder(folder) {
  if (!folder || !folder.id) return;
  const clean = {
    id: folder.id,
    name: folder.name,
    createdAt: folder.createdAt || Date.now(),
    updatedAt: folder.updatedAt || Date.now(),
  };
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
  const k = pageKey(docId, pageMeta.id);
  const clean = {
    id: pageMeta.id,
    width: pageMeta.width || 800,
    height: pageMeta.height || 1131,
    blankImage: !!pageMeta.blankImage,
    annotationsHidden: !!pageMeta.annotationsHidden,
    starred: !!pageMeta.starred,
    tag: pageMeta.tag || '',
    pageElement: pageMeta.pageElement || null,
    updatedAt: pageMeta.updatedAt || Date.now(),
  };
  delete tombstones.pages[k];
  scheduleSaveTombstones();
  enqueueMutation(`page:${k}`, { type: 'page:put', docId, pageMeta: clean });
}

export function deletePageRemote(docId, pageId) {
  if (!docId || !pageId) return;
  const k = pageKey(docId, pageId);
  const deletedAt = Date.now();
  tombstones.pages[k] = deletedAt;
  scheduleSaveTombstones();
  outbox.delete(`img:${k}`);
  outbox.delete(`els:${k}`);
  enqueueMutation(`page:${k}`, { type: 'page:del', docId, pageId, deletedAt });
}

export function pushPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  if (!docId || !pageId) return;
  const clean = (elements || []).map((el) => {
    const c = { ...el };
    delete c._img;
    return c;
  });
  enqueueMutation(`els:${pageKey(docId, pageId)}`, {
    type: 'elements:put',
    docId,
    pageId,
    items: clean,
    updatedAt,
  });
}

export function pushPageImage(docId, pageId, baseDataUrl, width, height, updatedAt = Date.now()) {
  if (!docId || !pageId || !baseDataUrl) return;
  enqueueMutation(`img:${pageKey(docId, pageId)}`, {
    type: 'image:put',
    docId,
    pageId,
    width: width || 800,
    height: height || 1131,
    updatedAt,
  });
}
