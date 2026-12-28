'use strict';

// Hardened zero-backend PeerJS WebRTC QR Live Sync.
// Works identically on Vercel, GitHub Pages, localhost, and AI Studio preview.
// Features:
//  - Persistent 6-char device code + trusted peer memory
//  - Optional 4-digit pairing PIN verified via salted SHA-256 challenge-response handshake
//  - Bidirectional manifest reconciliation with deletion tombstones (merges 100% of both devices)
//  - Paced 24KB chunk queue with WebRTC bufferedAmount backpressure, receiver img_ack, hash check & 3x retries
//  - Durable offline outbox queue persisted in IndexedDB
//  - 10s keepalive ping/pong heartbeat + infinite capped-backoff auto-reconnect + wake listeners

import { getMeta, putMeta } from './storage.js';

const PEER_PREFIX = 'cb-sync-v3-';
const CHUNK_SIZE = 24 * 1024;
const BUFFER_HIGH_WATER = 256 * 1024;
const IMG_ACK_TIMEOUT_MS = 18000;
const HEARTBEAT_MS = 10000;
const STALE_PEER_MS = 32000;
const MIN_RECONNECT_MS = 1200;
const MAX_RECONNECT_MS = 15000;

const HOST_CODE_KEY = 'p2p_hostCode_v2';
const PAIRED_CODE_KEY = 'p2p_pairedHostCode_v2';
const PIN_HASH_KEY = 'p2p_pairPinHash_v2';
const PIN_SALT_KEY = 'p2p_pairPinSalt_v2';
const OUTBOX_KEY = 'p2p_outbox_v2';
const TOMBSTONE_KEY = 'p2p_tombstones_v2';
const TRUSTED_PEERS_KEY = 'p2p_trustedPeers_v2';

const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

export let CLIENT_ID = 'dev_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

let peer = null;
let myCode = '';
let pairedHostCode = '';
let myDeviceLabel = detectDeviceLabel();
let myPinHash = '';
let myPinSalt = '';
let trustedPeers = []; // [{ code, label, lastSeen }]

let syncState = 'idle'; // idle | ready | connecting | online | syncing | offline | error
let lastError = '';
let handlers = {};
let connections = new Map(); // peerId -> { conn, code, label, authed, lastPong, isOutgoing }
let trustedAuthSessions = new Set(); // peerIds verified via PIN handshake (or open if no PIN)
let pendingChallenges = new Map(); // peerId -> nonce
let incomingTransfers = new Map(); // txId -> { meta, parts, received, total, conn }
let pendingImgAcks = new Map(); // txId -> { resolve, reject, timer }
let activeImageTransfers = new Set(); // docId::pageId currently in flight
let pendingPinRequest = null; // { peerId, code, salt, nonce, label }

let progress = { done: 0, total: 0, label: '' };
let lastVerifiedSummary = null;

let outbox = new Map(); // dedupeKey -> mutation action
let tombstones = { folders: {}, docs: {}, pages: {} };
let _persistOutboxTimer = null;
let _persistTombstoneTimer = null;
let _heartbeatTimer = null;
let _reconnectTimer = null;
let _reconnectAttempt = 0;
let _manualUnpair = false;
let _lifecycleBound = false;
let _txCounter = 0;
let _isReconciling = false;
let _queueRunning = false;
let _transferQueue = []; // [{ kind: 'upload'|'download', docId, pageId, peerId, width, height, updatedAt, hash }]
let _transferStats = { done: 0, total: 0, uploaded: 0, downloaded: 0, failed: 0 };

// ---------- Utilities ----------

function detectDeviceLabel() {
  const ua = navigator.userAgent || '';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
    ? 'iPad'
    : /Windows/i.test(ua)
    ? 'Windows PC'
    : /Mac OS X|Macintosh/i.test(ua)
    ? 'Mac'
    : /Linux/i.test(ua)
    ? 'Linux PC'
    : 'Device';
  const br = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
    ? 'Chrome'
    : /Firefox\//i.test(ua)
    ? 'Firefox'
    : /Safari\//i.test(ua)
    ? 'Safari'
    : 'Browser';
  return `${os} · ${br}`;
}

function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint8Array(6);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < 6; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < 6; i++) out += chars[arr[i] % chars.length];
  return out;
}

function randomHex(bytes = 12) {
  const arr = new Uint8Array(bytes);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < bytes; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function normalizePairCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function peerIdFromCode(code) {
  return `${PEER_PREFIX}${normalizePairCode(code)}`;
}

function codeFromPeerId(pid) {
  return String(pid || '').startsWith(PEER_PREFIX) ? String(pid).slice(PEER_PREFIX.length) : '';
}

function pageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

async function sha256Hex(text) {
  const str = String(text || '');
  if (window.crypto && window.crypto.subtle) {
    const buf = new TextEncoder().encode(str);
    const digest = await window.crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Minimal deterministic fallback (only if non-secure context)
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export async function computeImageHash(dataUrl) {
  if (!dataUrl) return '';
  const sample = dataUrl.length > 65536
    ? dataUrl.length + ':' + dataUrl.slice(0, 16384) + dataUrl.slice(Math.floor(dataUrl.length / 2), Math.floor(dataUrl.length / 2) + 8192) + dataUrl.slice(-16384)
    : dataUrl;
  return (await sha256Hex(sample)).slice(0, 16);
}

function waitForPeerJS(timeoutMs = 7000) {
  if (window.Peer) return Promise.resolve(true);
  return new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (window.Peer) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 100);
  });
}

// ---------- State & Persistence ----------

function getAuthedConnections() {
  return Array.from(connections.values()).filter((rec) => rec && rec.conn && rec.conn.open && rec.authed);
}

export function hasActivePeers() {
  return getAuthedConnections().length > 0;
}

export function getSyncInfo() {
  const authed = getAuthedConnections();
  let effectiveState = syncState;
  if (_isReconciling || _queueRunning) {
    effectiveState = 'syncing';
  } else if (authed.length > 0) {
    effectiveState = 'online';
  } else if (syncState === 'online' || syncState === 'syncing') {
    effectiveState = peer && peer.open ? 'ready' : 'connecting';
  }
  return {
    state: effectiveState,
    error: lastError,
    myCode,
    pairedHostCode,
    peerCount: authed.length,
    hasPin: !!(myPinHash && myPinSalt),
    queuedCount: outbox.size,
    connectedPeers: authed.map((r) => ({
      code: r.code,
      label: r.label || r.code,
      online: true,
      lastSeen: Date.now(),
    })),
    trustedPeers,
    progress: { ...progress },
    lastVerifiedSummary,
    pendingPin: pendingPinRequest ? { code: pendingPinRequest.code, label: pendingPinRequest.label } : null,
  };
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

async function loadPersistedMeta() {
  const [savedHost, savedPaired, savedPinHash, savedPinSalt, savedOutbox, savedTombs, savedTrusted] =
    await Promise.all([
      getMeta(HOST_CODE_KEY).catch(() => ''),
      getMeta(PAIRED_CODE_KEY).catch(() => ''),
      getMeta(PIN_HASH_KEY).catch(() => ''),
      getMeta(PIN_SALT_KEY).catch(() => ''),
      getMeta(OUTBOX_KEY).catch(() => []),
      getMeta(TOMBSTONE_KEY).catch(() => null),
      getMeta(TRUSTED_PEERS_KEY).catch(() => []),
    ]);

  myCode = normalizePairCode(savedHost) || randomCode();
  if (!savedHost) putMeta(HOST_CODE_KEY, myCode).catch(() => {});
  pairedHostCode = normalizePairCode(savedPaired);
  myPinHash = typeof savedPinHash === 'string' ? savedPinHash : '';
  myPinSalt = typeof savedPinSalt === 'string' ? savedPinSalt : '';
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
  if (Array.isArray(savedTrusted)) trustedPeers = savedTrusted;
  CLIENT_ID = `dev_${myCode}`;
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

function rememberTrustedPeer(code, label) {
  const clean = normalizePairCode(code);
  if (!clean) return;
  const idx = trustedPeers.findIndex((p) => p.code === clean);
  const entry = { code: clean, label: String(label || clean).slice(0, 48), lastSeen: Date.now() };
  if (idx >= 0) trustedPeers[idx] = entry;
  else trustedPeers.unshift(entry);
  trustedPeers = trustedPeers.slice(0, 12);
  putMeta(TRUSTED_PEERS_KEY, trustedPeers).catch(() => {});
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

// ---------- Pairing PIN Management (Salted WebCrypto SHA-256) ----------

export async function setPairingPin(pin) {
  const cleaned = String(pin || '').trim();
  if (!cleaned) {
    myPinHash = '';
    myPinSalt = '';
    await Promise.all([putMeta(PIN_HASH_KEY, ''), putMeta(PIN_SALT_KEY, '')]);
    emitState();
    return { ok: true, enabled: false };
  }
  if (!/^\d{4}$/.test(cleaned)) {
    return { ok: false, error: 'PIN must be exactly 4 digits' };
  }
  const salt = randomHex(12);
  const hash = await sha256Hex(`${salt}:${cleaned}`);
  myPinSalt = salt;
  myPinHash = hash;
  await Promise.all([putMeta(PIN_HASH_KEY, hash), putMeta(PIN_SALT_KEY, salt)]);
  emitState();
  return { ok: true, enabled: true };
}

export async function submitPairingPinResponse(pin) {
  const req = pendingPinRequest;
  if (!req) return { ok: false, error: 'No PIN prompt active' };
  const cleaned = String(pin || '').trim();
  if (!/^\d{4}$/.test(cleaned)) return { ok: false, error: 'Enter 4 digits' };
  const rec = connections.get(req.peerId);
  if (!rec || !rec.conn || !rec.conn.open) {
    pendingPinRequest = null;
    emitState();
    return { ok: false, error: 'Connection closed. Try linking again.' };
  }
  const innerHash = await sha256Hex(`${req.salt}:${cleaned}`);
  const proof = await sha256Hex(`${innerHash}:${req.nonce}`);
  sendJson(rec.conn, { type: 'pin_response', proof, label: myDeviceLabel, code: myCode });
  return { ok: true };
}

export function cancelPendingPin() {
  if (pendingPinRequest) {
    const rec = connections.get(pendingPinRequest.peerId);
    if (rec && rec.conn) {
      try { rec.conn.close(); } catch (_) {}
    }
    pendingPinRequest = null;
    emitState();
  }
}

export function regenerateMyCode() {
  myCode = randomCode();
  CLIENT_ID = `dev_${myCode}`;
  putMeta(HOST_CODE_KEY, myCode).catch(() => {});
  if (peer) {
    try { peer.destroy(); } catch (_) {}
    peer = null;
  }
  connections.clear();
  createHostPeer(myCode);
  emitState();
  return myCode;
}

// ---------- Low-Level Paced DataChannel Send ----------

async function waitForBufferDrain(conn, maxWaitMs = 8000) {
  const dc = conn?.dataChannel;
  if (!dc || typeof dc.bufferedAmount !== 'number') return;
  const start = Date.now();
  while (dc.bufferedAmount > BUFFER_HIGH_WATER && conn.open && Date.now() - start < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

function sendJson(conn, obj) {
  if (!conn || !conn.open) return false;
  try {
    conn.send(JSON.stringify(obj));
    return true;
  } catch (err) {
    return false;
  }
}

async function sendLargeJson(conn, obj) {
  if (!conn || !conn.open) return false;
  const str = JSON.stringify(obj);
  if (str.length <= CHUNK_SIZE) {
    await waitForBufferDrain(conn);
    return sendJson(conn, obj);
  }
  const txId = `${myCode}_${++_txCounter}`;
  const total = Math.ceil(str.length / CHUNK_SIZE);
  await waitForBufferDrain(conn);
  if (!sendJson(conn, { _metaChunk: 'start', txId, total })) return false;
  for (let i = 0; i < total; i++) {
    if (!conn.open) return false;
    await waitForBufferDrain(conn);
    if (!sendJson(conn, { _metaChunk: 'part', txId, idx: i, data: str.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) })) {
      return false;
    }
  }
  return sendJson(conn, { _metaChunk: 'end', txId });
}

function broadcast(obj, excludePeerId = null) {
  let sent = 0;
  for (const rec of getAuthedConnections()) {
    if (excludePeerId && rec.conn.peer === excludePeerId) continue;
    if (sendJson(rec.conn, obj)) sent++;
  }
  return sent;
}

// ---------- Paced ACK-Verified Image Transfer Queue ----------

async function sendImageWithAck(conn, docId, pageId, dataUrl, width, height, hash, updatedAt) {
  if (!conn || !conn.open || !dataUrl) return false;
  const txId = `img_${myCode}_${++_txCounter}`;
  const total = Math.ceil(dataUrl.length / CHUNK_SIZE);

  const ackPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingImgAcks.delete(txId);
      reject(new Error('Image ACK timed out'));
    }, IMG_ACK_TIMEOUT_MS);
    pendingImgAcks.set(txId, { resolve, reject, timer });
  });

  await waitForBufferDrain(conn);
  const started = sendJson(conn, {
    type: 'img_start',
    txId,
    docId,
    pageId,
    width: width || 800,
    height: height || 1131,
    hash: hash || '',
    updatedAt: updatedAt || Date.now(),
    total,
    size: dataUrl.length,
  });
  if (!started) {
    const p = pendingImgAcks.get(txId);
    if (p) { clearTimeout(p.timer); pendingImgAcks.delete(txId); }
    return false;
  }

  for (let i = 0; i < total; i++) {
    if (!conn.open) {
      const p = pendingImgAcks.get(txId);
      if (p) { clearTimeout(p.timer); pendingImgAcks.delete(txId); }
      return false;
    }
    await waitForBufferDrain(conn);
    const ok = sendJson(conn, {
      type: 'img_part',
      txId,
      idx: i,
      data: dataUrl.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
    });
    if (!ok) {
      const p = pendingImgAcks.get(txId);
      if (p) { clearTimeout(p.timer); pendingImgAcks.delete(txId); }
      return false;
    }
  }

  sendJson(conn, { type: 'img_end', txId });

  try {
    const ack = await ackPromise;
    return !!(ack && ack.ok);
  } catch (_) {
    return false;
  }
}

function enqueueImageTransfer(task) {
  const k = `${task.kind}:${task.peerId}:${pageKey(task.docId, task.pageId)}`;
  if (activeImageTransfers.has(k)) return;
  if (_transferQueue.some((t) => `${t.kind}:${t.peerId}:${pageKey(t.docId, t.pageId)}` === k)) return;
  _transferQueue.push(task);
  _transferStats.total++;
  updateProgressLabel();
  pumpTransferQueue();
}

function updateProgressLabel() {
  if (_transferStats.total > 0 && (_queueRunning || _transferQueue.length > 0)) {
    progress = {
      done: _transferStats.done,
      total: _transferStats.total,
      label: `Syncing ${_transferStats.done} / ${_transferStats.total} screenshots`,
    };
  } else {
    progress = { done: 0, total: 0, label: '' };
  }
  emitState();
}

async function pumpTransferQueue() {
  if (_queueRunning) return;
  _queueRunning = true;
  emitState();

  try {
    while (_transferQueue.length > 0) {
      const task = _transferQueue.shift();
      const k = `${task.kind}:${task.peerId}:${pageKey(task.docId, task.pageId)}`;
      const rec = connections.get(task.peerId) || getAuthedConnections()[0];
      if (!rec || !rec.conn || !rec.conn.open || !rec.authed) {
        _transferStats.failed++;
        _transferStats.done++;
        updateProgressLabel();
        continue;
      }

      activeImageTransfers.add(k);
      try {
        if (task.kind === 'upload') {
          const url = await handlers.getLocalImageDataUrl?.(task.docId, task.pageId);
          if (url) {
            const hash = task.hash || (await computeImageHash(url));
            handlers.onLocalImageHashUpdated?.(task.docId, task.pageId, hash);
            let ok = false;
            for (let attempt = 0; attempt < 3 && !ok && rec.conn.open; attempt++) {
              ok = await sendImageWithAck(rec.conn, task.docId, task.pageId, url, task.width, task.height, hash, task.updatedAt);
              if (!ok) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            }
            if (ok) {
              _transferStats.uploaded++;
              outbox.delete(`img:${pageKey(task.docId, task.pageId)}`);
              scheduleSaveOutbox();
            } else {
              _transferStats.failed++;
            }
          }
        } else if (task.kind === 'download') {
          sendJson(rec.conn, { type: 'req_image', docId: task.docId, pageId: task.pageId });
          // Mark done when receiver gets img_end (or give modest spacing so we don't flood peer)
          await new Promise((r) => setTimeout(r, 80));
        }
      } finally {
        activeImageTransfers.delete(k);
        if (task.kind === 'upload') {
          _transferStats.done++;
          updateProgressLabel();
        }
      }
    }

    if (_transferStats.total > 0) {
      const counts = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
      const totalLocalWithImg = counts.filter((p) => !p.blankImage && p.hasLocalImage).length;
      lastVerifiedSummary = {
        at: Date.now(),
        totalImages: totalLocalWithImg,
        uploaded: _transferStats.uploaded,
        downloaded: _transferStats.downloaded,
        failed: _transferStats.failed,
      };
    }
  } finally {
    _queueRunning = false;
    // Wait briefly if downloads are still streaming back from peer before clearing bar
    if (_transferStats.done >= _transferStats.total) {
      _transferStats = { done: 0, total: 0, uploaded: 0, downloaded: 0, failed: 0 };
      progress = { done: 0, total: 0, label: '' };
    }
    emitState();
  }
}

// ---------- Incoming Message Handling ----------

function handleRawMessage(conn, raw) {
  let msg = null;
  try {
    msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  const rec = connections.get(conn.peer);
  if (rec) rec.lastPong = Date.now();

  // Reassemble chunked JSON manifests
  if (msg._metaChunk === 'start') {
    incomingTransfers.set(msg.txId, { kind: 'json', parts: new Array(msg.total), received: 0, total: msg.total });
    return;
  }
  if (msg._metaChunk === 'part') {
    const tr = incomingTransfers.get(msg.txId);
    if (!tr) return;
    if (tr.parts[msg.idx] === undefined) tr.received++;
    tr.parts[msg.idx] = msg.data;
    return;
  }
  if (msg._metaChunk === 'end') {
    const tr = incomingTransfers.get(msg.txId);
    incomingTransfers.delete(msg.txId);
    if (!tr || tr.received < tr.total) return;
    try {
      const full = JSON.parse(tr.parts.join(''));
      dispatchMessage(conn, full);
    } catch (_) {}
    return;
  }

  dispatchMessage(conn, msg);
}

async function dispatchMessage(conn, msg) {
  const pid = conn.peer;
  const rec = connections.get(pid);
  if (!rec) return;

  // Keepalive ping/pong
  if (msg.type === 'ping') {
    sendJson(conn, { type: 'pong', ts: Date.now() });
    return;
  }
  if (msg.type === 'pong') return;

  // Auth handshake before exchanging ANY workspace data
  if (msg.type === 'hello') {
    rec.code = normalizePairCode(msg.code) || codeFromPeerId(pid);
    rec.label = String(msg.label || rec.code || 'Device').slice(0, 48);

    // If this device has a 4-digit pairing PIN configured, issue a salted challenge
    if (myPinHash && myPinSalt && !trustedAuthSessions.has(pid)) {
      const nonce = randomHex(12);
      pendingChallenges.set(pid, nonce);
      sendJson(conn, { type: 'pin_challenge', salt: myPinSalt, nonce, code: myCode, label: myDeviceLabel });
      return;
    }
    completeAuth(rec, true);
    sendJson(conn, { type: 'auth_ok', code: myCode, label: myDeviceLabel });
    return;
  }

  if (msg.type === 'pin_challenge') {
    rec.code = normalizePairCode(msg.code) || codeFromPeerId(pid);
    rec.label = String(msg.label || rec.code || 'PC').slice(0, 48);
    pendingPinRequest = { peerId: pid, code: rec.code, salt: msg.salt, nonce: msg.nonce, label: rec.label };
    emitState();
    handlers.onPinRequired?.({ code: rec.code, label: rec.label });
    return;
  }

  if (msg.type === 'pin_response') {
    const nonce = pendingChallenges.get(pid);
    if (!nonce || !myPinHash) {
      sendJson(conn, { type: 'auth_fail', error: 'Challenge expired. Retry linking.' });
      return;
    }
    const expected = await sha256Hex(`${myPinHash}:${nonce}`);
    if (String(msg.proof || '') !== expected) {
      sendJson(conn, { type: 'auth_fail', error: 'Wrong 4-digit PIN' });
      return;
    }
    pendingChallenges.delete(pid);
    rec.code = normalizePairCode(msg.code) || rec.code;
    rec.label = String(msg.label || rec.label || rec.code).slice(0, 48);
    completeAuth(rec, true);
    sendJson(conn, { type: 'auth_ok', code: myCode, label: myDeviceLabel });
    return;
  }

  if (msg.type === 'auth_ok') {
    pendingPinRequest = null;
    rec.code = normalizePairCode(msg.code) || codeFromPeerId(pid);
    rec.label = String(msg.label || rec.code || 'PC').slice(0, 48);
    completeAuth(rec, false);
    if (rec.isOutgoing && rec.code) {
      pairedHostCode = rec.code;
      putMeta(PAIRED_CODE_KEY, pairedHostCode).catch(() => {});
    }
    handlers.onAuthAccepted?.({ code: rec.code, label: rec.label });
    return;
  }

  if (msg.type === 'auth_fail') {
    handlers.onPinError?.(msg.error || 'Wrong 4-digit PIN');
    return;
  }

  // Reject any workspace message until authenticated
  if (!rec.authed) return;

  // Image transfer ACK
  if (msg.type === 'img_ack') {
    const p = pendingImgAcks.get(msg.txId);
    if (p) {
      clearTimeout(p.timer);
      pendingImgAcks.delete(msg.txId);
      p.resolve(msg);
    }
    return;
  }

  // Chunked image receive with SHA-256 verification + ACK
  if (msg.type === 'img_start') {
    incomingTransfers.set(msg.txId, {
      kind: 'img',
      meta: msg,
      parts: new Array(msg.total),
      received: 0,
      total: msg.total,
    });
    return;
  }
  if (msg.type === 'img_part') {
    const tr = incomingTransfers.get(msg.txId);
    if (!tr) return;
    if (tr.parts[msg.idx] === undefined) tr.received++;
    tr.parts[msg.idx] = msg.data;
    return;
  }
  if (msg.type === 'img_end') {
    const tr = incomingTransfers.get(msg.txId);
    incomingTransfers.delete(msg.txId);
    if (!tr || tr.received < tr.total) {
      sendJson(conn, { type: 'img_ack', txId: msg.txId, ok: false });
      return;
    }
    const dataUrl = tr.parts.join('');
    const computed = await computeImageHash(dataUrl);
    if (tr.meta.hash && computed && tr.meta.hash !== computed) {
      sendJson(conn, { type: 'img_ack', txId: msg.txId, ok: false });
      return;
    }
    if (handlers.onRemoteImagePut) {
      await handlers.onRemoteImagePut(tr.meta.docId, tr.meta.pageId, dataUrl, tr.meta.width, tr.meta.height, computed);
    }
    sendJson(conn, { type: 'img_ack', txId: msg.txId, ok: true, hash: computed });
    if (_transferStats.total > 0) {
      _transferStats.downloaded++;
      _transferStats.done++;
      if (_transferStats.done >= _transferStats.total) {
        const counts = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
        lastVerifiedSummary = {
          at: Date.now(),
          totalImages: counts.filter((p) => !p.blankImage && p.hasLocalImage).length,
          uploaded: _transferStats.uploaded,
          downloaded: _transferStats.downloaded,
          failed: _transferStats.failed,
        };
        _transferStats = { done: 0, total: 0, uploaded: 0, downloaded: 0, failed: 0 };
      }
      updateProgressLabel();
    }
    return;
  }

  // Request a single image from our side
  if (msg.type === 'req_image') {
    const url = await handlers.getLocalImageDataUrl?.(msg.docId, msg.pageId);
    if (!url) return;
    const hash = await computeImageHash(url);
    const metaList = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
    const info = metaList.find((x) => x.docId === msg.docId && x.pageId === msg.pageId);
    enqueueImageTransfer({
      kind: 'upload',
      peerId: pid,
      docId: msg.docId,
      pageId: msg.pageId,
      width: info?.width || 800,
      height: info?.height || 1131,
      updatedAt: info?.updatedAt || Date.now(),
      hash,
    });
    return;
  }

  // Full bidirectional manifest reconciliation
  if (msg.type === 'manifest_sync' || msg.type === 'manifest_reply') {
    mergeServerTombstones(msg.tombstones);
    if (handlers.applyRemoteManifest) {
      await handlers.applyRemoteManifest(msg);
    }
    // Diff image manifests both ways!
    await diffAndQueueImages(pid, msg.images || []);

    if (msg.type === 'manifest_sync') {
      const localSnap = await buildManifestPayload();
      await sendLargeJson(conn, { type: 'manifest_reply', ...localSnap });
    }
    return;
  }

  // Live delta mutations
  switch (msg.type) {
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
    default:
      break;
  }
}

function completeAuth(rec, sendManifestNow) {
  rec.authed = true;
  trustedAuthSessions.add(rec.conn.peer);
  rememberTrustedPeer(rec.code, rec.label);
  setState('online');
  flushOutbox();
  if (sendManifestNow) {
    sendManifestToPeer(rec.conn).catch(() => {});
  }
  handlers.onPeerConnected?.({ code: rec.code, label: rec.label, isOutgoing: rec.isOutgoing });
}

async function buildManifestPayload() {
  const localSnap = handlers.buildLocalMergePayload ? handlers.buildLocalMergePayload() : {};
  const imgList = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
  const images = [];
  for (const p of imgList) {
    if (p.blankImage || !p.hasLocalImage) continue;
    let h = p.imageHash || '';
    if (!h) {
      const url = await handlers.getLocalImageDataUrl?.(p.docId, p.pageId);
      if (url) {
        h = await computeImageHash(url);
        handlers.onLocalImageHashUpdated?.(p.docId, p.pageId, h);
      }
    }
    images.push({
      docId: p.docId,
      pageId: p.pageId,
      width: p.width || 800,
      height: p.height || 1131,
      hash: h,
      updatedAt: p.updatedAt || 0,
    });
  }
  return {
    folders: localSnap.folders || [],
    docs: localSnap.docs || [],
    pages: localSnap.pages || [],
    elements: localSnap.elements || [],
    images,
    tombstones,
  };
}

async function sendManifestToPeer(conn) {
  if (!conn || !conn.open) return;
  const payload = await buildManifestPayload();
  await sendLargeJson(conn, { type: 'manifest_sync', ...payload });
}

async function diffAndQueueImages(peerId, remoteImages) {
  const localList = handlers.getLocalImageStatusList ? handlers.getLocalImageStatusList() : [];
  const localMap = new Map(localList.map((x) => [pageKey(x.docId, x.pageId), x]));
  const remoteMap = new Map((remoteImages || []).map((x) => [pageKey(x.docId, x.pageId), x]));

  let queued = 0;
  // 1. Download images present on peer that are missing locally (or different hash)
  for (const [k, rm] of remoteMap.entries()) {
    const lp = localMap.get(k);
    if (!lp || !lp.hasLocalImage || (rm.hash && lp.imageHash && rm.hash !== lp.imageHash)) {
      enqueueImageTransfer({
        kind: 'download',
        peerId,
        docId: rm.docId,
        pageId: rm.pageId,
        width: rm.width,
        height: rm.height,
        hash: rm.hash,
      });
      queued++;
    }
  }
  // 2. Upload images present locally that peer does not have yet
  for (const [k, lp] of localMap.entries()) {
    if (lp.blankImage || !lp.hasLocalImage) continue;
    if (!remoteMap.has(k)) {
      enqueueImageTransfer({
        kind: 'upload',
        peerId,
        docId: lp.docId,
        pageId: lp.pageId,
        width: lp.width,
        height: lp.height,
        updatedAt: lp.updatedAt,
        hash: lp.imageHash,
      });
      queued++;
    }
  }
  if (queued === 0) {
    lastVerifiedSummary = {
      at: Date.now(),
      totalImages: localList.filter((p) => !p.blankImage && p.hasLocalImage).length,
      uploaded: 0,
      downloaded: 0,
      failed: 0,
    };
    emitState();
  }
}

export async function reconcileWithPeers() {
  const authed = getAuthedConnections();
  if (authed.length === 0) return null;
  _isReconciling = true;
  progress = { done: 0, total: 0, label: 'Comparing manifests…' };
  emitState();
  try {
    await flushOutbox();
    for (const rec of authed) {
      await sendManifestToPeer(rec.conn);
    }
    await new Promise((r) => setTimeout(r, 600));
    return lastVerifiedSummary;
  } finally {
    _isReconciling = false;
    emitState();
  }
}

// ---------- Connection Wiring, Keepalive & Infinite Reconnect ----------

function wireConnection(conn, isOutgoing = false) {
  if (!conn) return;
  const pid = conn.peer;
  const rec = {
    conn,
    code: codeFromPeerId(pid),
    label: codeFromPeerId(pid) || 'Device',
    authed: false,
    lastPong: Date.now(),
    isOutgoing,
  };
  connections.set(pid, rec);

  conn.on('open', () => {
    _reconnectAttempt = 0;
    clearTimeout(_reconnectTimer);
    rec.lastPong = Date.now();
    sendJson(conn, { type: 'hello', code: myCode, label: myDeviceLabel });
  });

  conn.on('data', (data) => handleRawMessage(conn, data));

  const onDrop = () => {
    if (connections.get(pid)?.conn !== conn) return;
    connections.delete(pid);
    pendingChallenges.delete(pid);
    if (pendingPinRequest && pendingPinRequest.peerId === pid) pendingPinRequest = null;
    const remaining = getAuthedConnections().length;
    setState(remaining > 0 ? 'online' : peer && peer.open ? 'ready' : 'connecting');
    if (isOutgoing && pairedHostCode && !_manualUnpair) {
      scheduleAutoReconnect();
    }
  };
  conn.on('close', onDrop);
  conn.on('error', onDrop);
}

function startHeartbeat() {
  clearInterval(_heartbeatTimer);
  _heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const [pid, rec] of Array.from(connections.entries())) {
      if (!rec.conn || !rec.conn.open) continue;
      if (now - rec.lastPong > STALE_PEER_MS) {
        try { rec.conn.close(); } catch (_) {}
        connections.delete(pid);
        continue;
      }
      sendJson(rec.conn, { type: 'ping', ts: now });
    }
    if (pairedHostCode && !_manualUnpair && getAuthedConnections().length === 0) {
      scheduleAutoReconnect();
    }
  }, HEARTBEAT_MS);
}

function scheduleAutoReconnect() {
  if (_manualUnpair || !pairedHostCode || _reconnectTimer) return;
  const delay = Math.min(MAX_RECONNECT_MS, MIN_RECONNECT_MS * Math.pow(1.5, _reconnectAttempt));
  _reconnectAttempt = Math.min(_reconnectAttempt + 1, 10);
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = null;
    if (!_manualUnpair && pairedHostCode && getAuthedConnections().length === 0) {
      connectToPairCode(pairedHostCode, true).catch(() => {});
    }
  }, delay);
}

function bindLifecycleListeners() {
  if (_lifecycleBound) return;
  _lifecycleBound = true;
  const wake = () => {
    if (_manualUnpair) return;
    if (!peer || peer.destroyed) {
      createHostPeer(myCode);
    } else if (peer.disconnected) {
      try { peer.reconnect(); } catch (_) {}
    }
    if (pairedHostCode && getAuthedConnections().length === 0) {
      _reconnectAttempt = 0;
      connectToPairCode(pairedHostCode, true).catch(() => {});
    } else {
      for (const rec of getAuthedConnections()) {
        sendJson(rec.conn, { type: 'ping', ts: Date.now() });
      }
      flushOutbox();
    }
  };
  window.addEventListener('online', wake);
  window.addEventListener('offline', () => setState('offline', 'Offline — edits saved locally and queued.'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake();
  });
  window.addEventListener('pageshow', wake);
}

function createHostPeer(code, retried = false) {
  if (peer) {
    try { peer.destroy(); } catch (_) {}
    peer = null;
  }
  if (!window.Peer) {
    setState('offline', 'Sync script loading… retry in a moment.');
    return;
  }
  try {
    peer = new window.Peer(peerIdFromCode(code), {
      config: ICE_CONFIG,
      debug: 0,
    });
  } catch (err) {
    setState('error', err.message || 'Unable to start live sync');
    return;
  }

  peer.on('open', () => {
    setState(getAuthedConnections().length > 0 ? 'online' : 'ready');
    if (handlers.onReady) handlers.onReady(myCode);
    if (pairedHostCode && !_manualUnpair && getAuthedConnections().length === 0) {
      connectToPairCode(pairedHostCode, true).catch(() => {});
    }
  });

  peer.on('connection', (conn) => wireConnection(conn, false));

  peer.on('error', (err) => {
    if (err && err.type === 'unavailable-id' && !retried) {
      myCode = randomCode();
      CLIENT_ID = `dev_${myCode}`;
      putMeta(HOST_CODE_KEY, myCode).catch(() => {});
      createHostPeer(myCode, true);
      return;
    }
    if (err && err.type === 'peer-unavailable') {
      if (!_manualUnpair && pairedHostCode) {
        setState('connecting', 'Waiting for your PC tab to come online…');
        scheduleAutoReconnect();
      } else {
        setState(peer && peer.open ? 'ready' : 'idle', 'PC not found online. Keep PC tab open.');
      }
      return;
    }
    setState(navigator.onLine ? 'connecting' : 'offline', (err && err.message) || 'Reconnecting…');
    if (!_manualUnpair && pairedHostCode) scheduleAutoReconnect();
  });

  peer.on('disconnected', () => {
    if (peer && !peer.destroyed) {
      try { peer.reconnect(); } catch (_) {}
    }
  });
}

export async function initP2PSync(callbacks = {}) {
  handlers = callbacks || {};
  await loadPersistedMeta();
  emitState();
  bindLifecycleListeners();
  startHeartbeat();

  const ok = await waitForPeerJS();
  if (!ok) {
    setState('offline', 'Unable to reach PeerJS signaling. Retrying when online.');
    return myCode;
  }
  createHostPeer(myCode);
  return myCode;
}

export async function connectToPairCode(rawCode, silent = false) {
  const code = normalizePairCode(rawCode);
  if (code.length !== 6) return { ok: false, error: 'Enter a valid 6-letter code' };
  if (code === myCode) return { ok: false, error: 'That is this device’s own code' };

  _manualUnpair = false;
  pairedHostCode = code;
  putMeta(PAIRED_CODE_KEY, code).catch(() => {});

  const ready = await waitForPeerJS();
  if (!ready) return { ok: false, error: 'Live sync script still loading' };
  if (!peer || peer.destroyed) {
    createHostPeer(myCode);
    await new Promise((r) => setTimeout(r, 700));
  }
  if (!peer) return { ok: false, error: 'Unable to start connection' };

  const targetPid = peerIdFromCode(code);
  const existing = connections.get(targetPid);
  if (existing && existing.conn && existing.conn.open) {
    return { ok: true, error: '' };
  }

  if (!silent) setState('connecting');
  try {
    const conn = peer.connect(targetPid, { reliable: true });
    wireConnection(conn, true);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (!conn.open) {
            if (!silent) setState('connecting', 'Waiting for PC… keep the PC tab open.');
            scheduleAutoReconnect();
          }
          resolve({ ok: conn.open, error: conn.open ? '' : 'Waiting for PC to respond' });
        }
      }, 9000);
      conn.on('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: true, error: '' });
        }
      });
      conn.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: (err && err.message) || 'Connection failed' });
        }
      });
    });
  } catch (err) {
    return { ok: false, error: err.message || 'Connection failed' };
  }
}

export function disconnectAllPeers() {
  _manualUnpair = true;
  clearTimeout(_reconnectTimer);
  _reconnectTimer = null;
  pairedHostCode = '';
  pendingPinRequest = null;
  putMeta(PAIRED_CODE_KEY, '').catch(() => {});
  for (const rec of connections.values()) {
    try { rec.conn.close(); } catch (_) {}
  }
  connections.clear();
  trustedAuthSessions.clear();
  setState(peer && peer.open ? 'ready' : 'idle');
}

// ---------- Offline Outbox & Live Mutations ----------

function enqueueMutation(key, action) {
  outbox.set(key, action);
  scheduleSaveOutbox();
  emitState();
  flushOutbox();
}

async function flushOutbox() {
  const authed = getAuthedConnections();
  if (authed.length === 0 || outbox.size === 0) return;

  const entries = Array.from(outbox.entries());
  for (const [key, action] of entries) {
    if (action.type === 'image:put') {
      for (const rec of authed) {
        enqueueImageTransfer({
          kind: 'upload',
          peerId: rec.conn.peer,
          docId: action.docId,
          pageId: action.pageId,
          width: action.width,
          height: action.height,
          updatedAt: action.updatedAt,
        });
      }
      // Remove once handed to transfer queue (queue retries 3x with ACK)
      outbox.delete(key);
      scheduleSaveOutbox();
    } else {
      const sent = broadcast(action);
      if (sent > 0) {
        outbox.delete(key);
        scheduleSaveOutbox();
      }
    }
  }
  emitState();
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
  enqueueMutation(`els:${pageKey(docId, pageId)}`, { type: 'elements:put', docId, pageId, items: clean, updatedAt });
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

export function requestPageImageP2P(docId, pageId) {
  return broadcast({ type: 'req_image', docId, pageId }) > 0;
}
