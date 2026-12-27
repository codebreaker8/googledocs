'use strict';

// PeerJS WebRTC DataChannel live sync (PC <-> Mobile via QR code).
// Zero Firebase, zero login, zero backend required — works on GitHub Pages, Vercel, and localhost.

const PEER_PREFIX = 'codebreaker-sync-';
const CHUNK_SIZE = 28 * 1024;
const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

export const CLIENT_ID = 'cb_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

let peer = null;
let myCode = '';
let pairedHostCode = '';
let syncState = 'idle'; // idle | ready | connecting | online | error
let lastError = '';
let handlers = {};
let connections = new Map(); // peerId -> DataConnection
let incomingChunks = new Map(); // transferId -> { parts, total, received, conn }
let _txCounter = 0;

function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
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

function setState(state, error = '') {
  syncState = state;
  lastError = error;
  if (handlers.onStateChange) {
    handlers.onStateChange(getSyncInfo());
  }
}

export function getSyncInfo() {
  const activePeers = Array.from(connections.values()).filter((c) => c && c.open).length;
  return {
    state: activePeers > 0 ? 'online' : syncState,
    error: lastError,
    myCode,
    pairedHostCode,
    peerCount: activePeers,
    clientId: CLIENT_ID,
  };
}

function waitForPeerJS(timeoutMs = 6000) {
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

function sendRaw(conn, obj) {
  if (!conn || !conn.open) return false;
  try {
    const str = JSON.stringify(obj);
    if (str.length <= CHUNK_SIZE) {
      conn.send(str);
      return true;
    }
    const txId = `${CLIENT_ID}_${++_txCounter}`;
    const total = Math.ceil(str.length / CHUNK_SIZE);
    conn.send(JSON.stringify({ _chunk: 'start', txId, total }));
    for (let i = 0; i < total; i++) {
      conn.send(
        JSON.stringify({
          _chunk: 'part',
          txId,
          idx: i,
          data: str.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
        })
      );
    }
    conn.send(JSON.stringify({ _chunk: 'end', txId }));
    return true;
  } catch (err) {
    console.warn('P2P send failed:', err);
    return false;
  }
}

function broadcast(obj, excludePeerId = null) {
  let sent = 0;
  for (const [pid, conn] of connections.entries()) {
    if (excludePeerId && pid === excludePeerId) continue;
    if (conn && conn.open && sendRaw(conn, obj)) sent++;
  }
  return sent;
}

function handleIncomingRaw(conn, raw) {
  let msg = null;
  try {
    msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  // Reassemble chunked large payloads (high-res screenshots, full workspaces)
  if (msg._chunk === 'start') {
    incomingChunks.set(msg.txId, {
      parts: new Array(msg.total),
      total: msg.total,
      received: 0,
    });
    return;
  }
  if (msg._chunk === 'part') {
    const rec = incomingChunks.get(msg.txId);
    if (!rec) return;
    if (rec.parts[msg.idx] === undefined) rec.received++;
    rec.parts[msg.idx] = msg.data;
    return;
  }
  if (msg._chunk === 'end') {
    const rec = incomingChunks.get(msg.txId);
    incomingChunks.delete(msg.txId);
    if (!rec || rec.received < rec.total) return;
    try {
      const full = JSON.parse(rec.parts.join(''));
      dispatchMessage(conn, full);
    } catch (_) {}
    return;
  }

  dispatchMessage(conn, msg);
}

function dispatchMessage(conn, msg) {
  if (!msg || msg._by === CLIENT_ID) return;
  const fromPeer = conn.peer;

  switch (msg.type) {
    case 'workspace_index':
      if (handlers.onRemoteIndex) handlers.onRemoteIndex(msg.folders || [], msg.docs || [], msg.pages || {}, conn);
      break;
    case 'req_workspace':
      if (handlers.onWorkspaceRequested) {
        const snap = handlers.onWorkspaceRequested();
        if (snap) sendRaw(conn, { type: 'workspace_index', ...snap, _by: CLIENT_ID });
      }
      break;
    case 'req_all_images':
      if (handlers.onAllImagesRequested) handlers.onAllImagesRequested(conn);
      break;
    case 'req_image':
      if (handlers.onImageRequested) handlers.onImageRequested(msg.docId, msg.pageId, conn);
      break;
    case 'req_doc_elements':
      if (handlers.onDocElementsRequested) handlers.onDocElementsRequested(msg.docId, conn);
      break;
    case 'folder_put':
      if (handlers.onRemoteFolderPut) handlers.onRemoteFolderPut(msg.folder);
      broadcast(msg, fromPeer);
      break;
    case 'folder_del':
      if (handlers.onRemoteFolderDel) handlers.onRemoteFolderDel(msg.folderId);
      broadcast(msg, fromPeer);
      break;
    case 'doc_put':
      if (handlers.onRemoteDocPut) handlers.onRemoteDocPut(msg.docMeta);
      broadcast(msg, fromPeer);
      break;
    case 'doc_del':
      if (handlers.onRemoteDocDel) handlers.onRemoteDocDel(msg.docId);
      broadcast(msg, fromPeer);
      break;
    case 'page_put':
      if (handlers.onRemotePagePut) handlers.onRemotePagePut(msg.docId, msg.pageMeta);
      broadcast(msg, fromPeer);
      break;
    case 'page_del':
      if (handlers.onRemotePageDel) handlers.onRemotePageDel(msg.docId, msg.pageId);
      broadcast(msg, fromPeer);
      break;
    case 'elements_put':
      if (handlers.onRemoteElementsPut) handlers.onRemoteElementsPut(msg.docId, msg.pageId, msg.items, msg.updatedAt);
      broadcast(msg, fromPeer);
      break;
    case 'doc_elements_batch':
      if (handlers.onRemoteDocElementsBatch) handlers.onRemoteDocElementsBatch(msg.docId, msg.elsMap);
      break;
    case 'image_put':
      if (handlers.onRemoteImagePut) handlers.onRemoteImagePut(msg.docId, msg.pageId, msg.baseDataUrl, msg.width, msg.height);
      broadcast(msg, fromPeer);
      break;
    default:
      break;
  }
}

function wireConnection(conn, isOutgoing = false) {
  if (!conn) return;
  const pid = conn.peer;

  conn.on('open', () => {
    connections.set(pid, conn);
    setState('online');
    if (handlers.onPeerConnected) handlers.onPeerConnected({ peerId: pid, isOutgoing });

    // Send our index so both devices immediately see folders/docs/pages!
    if (handlers.onWorkspaceRequested) {
      const snap = handlers.onWorkspaceRequested();
      if (snap) sendRaw(conn, { type: 'workspace_index', ...snap, _by: CLIENT_ID });
    }
    // If we just connected to a host PC, also request the PC's index and missing images
    if (isOutgoing) {
      sendRaw(conn, { type: 'req_workspace', _by: CLIENT_ID });
    }
  });

  conn.on('data', (data) => handleIncomingRaw(conn, data));

  const onDrop = () => {
    connections.delete(pid);
    const remaining = Array.from(connections.values()).filter((c) => c && c.open).length;
    setState(remaining > 0 ? 'online' : (peer && peer.open ? 'ready' : 'idle'));
  };
  conn.on('close', onDrop);
  conn.on('error', onDrop);
}

export async function initP2PSync(savedHostCode = '', callbacks = {}) {
  handlers = callbacks || {};
  myCode = normalizePairCode(savedHostCode) || randomCode();
  setState('idle');

  const ok = await waitForPeerJS();
  if (!ok) {
    setState('error', 'P2P engine failed to load. Check internet connection.');
    return myCode;
  }

  createHostPeer(myCode);
  return myCode;
}

function createHostPeer(code, retried = false) {
  if (peer) {
    try { peer.destroy(); } catch (_) {}
    peer = null;
  }

  try {
    peer = new window.Peer(peerIdFromCode(code), {
      config: ICE_CONFIG,
      debug: 0,
    });
  } catch (err) {
    setState('error', err.message || 'Unable to initialize P2P link');
    return;
  }

  peer.on('open', () => {
    setState(connections.size > 0 ? 'online' : 'ready');
    if (handlers.onReady) handlers.onReady(myCode);
  });

  peer.on('connection', (conn) => {
    wireConnection(conn, false);
  });

  peer.on('error', (err) => {
    if (err && err.type === 'unavailable-id' && !retried) {
      // Another tab/session already owns that code; generate a fresh unique code
      myCode = randomCode();
      createHostPeer(myCode, true);
      return;
    }
    if (err && err.type === 'peer-unavailable') {
      setState(peer && peer.open ? 'ready' : 'idle', 'PC not found online. Make sure the app is open on your PC.');
      return;
    }
    setState('error', (err && err.message) || 'P2P connection error');
  });

  peer.on('disconnected', () => {
    if (peer && !peer.destroyed) {
      try { peer.reconnect(); } catch (_) {}
    }
  });
}

export async function connectToPairCode(rawCode) {
  const code = normalizePairCode(rawCode);
  if (code.length !== 6) {
    return { ok: false, error: 'Enter a valid 6-character code' };
  }
  if (code === myCode) {
    return { ok: false, error: 'That is this device’s own code' };
  }
  pairedHostCode = code;

  const ready = await waitForPeerJS();
  if (!ready) return { ok: false, error: 'P2P engine not loaded' };
  if (!peer || peer.destroyed) {
    createHostPeer(myCode);
    await new Promise((r) => setTimeout(r, 800));
  }
  if (!peer) return { ok: false, error: 'Peer unavailable' };

  setState('connecting');
  try {
    const conn = peer.connect(peerIdFromCode(code), { reliable: true });
    wireConnection(conn, true);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (!conn.open) setState(peer && peer.open ? 'ready' : 'idle', 'Connection timed out. Keep PC screen open.');
          resolve({ ok: conn.open, error: conn.open ? '' : 'Connection timed out' });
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
    setState(peer && peer.open ? 'ready' : 'idle', err.message || 'Connection failed');
    return { ok: false, error: err.message || 'Connection failed' };
  }
}

export function disconnectAllPeers() {
  for (const conn of connections.values()) {
    try { conn.close(); } catch (_) {}
  }
  connections.clear();
  pairedHostCode = '';
  setState(peer && peer.open ? 'ready' : 'idle');
}

export function hasActivePeers() {
  for (const conn of connections.values()) {
    if (conn && conn.open) return true;
  }
  return false;
}

export function sendImageToConn(conn, docId, pageId, baseDataUrl, width, height) {
  return sendRaw(conn, { type: 'image_put', docId, pageId, baseDataUrl, width, height, _by: CLIENT_ID });
}

export function sendDocElementsBatch(conn, docId, elsMap) {
  return sendRaw(conn, { type: 'doc_elements_batch', docId, elsMap, _by: CLIENT_ID });
}

export function requestPageImageP2P(docId, pageId) {
  return broadcast({ type: 'req_image', docId, pageId, _by: CLIENT_ID }) > 0;
}

export function requestDocElementsP2P(docId) {
  return broadcast({ type: 'req_doc_elements', docId, _by: CLIENT_ID }) > 0;
}

export function requestAllImagesP2P() {
  return broadcast({ type: 'req_all_images', _by: CLIENT_ID }) > 0;
}

// Live mutation broadcasts
export function pushFolder(folder) {
  broadcast({ type: 'folder_put', folder: { ...folder, _by: CLIENT_ID }, _by: CLIENT_ID });
}
export function deleteFolderRemote(folderId) {
  broadcast({ type: 'folder_del', folderId, _by: CLIENT_ID });
}
export function pushDocMeta(docMeta) {
  broadcast({ type: 'doc_put', docMeta: { ...docMeta, _by: CLIENT_ID }, _by: CLIENT_ID });
}
export function deleteDocRemote(docId) {
  broadcast({ type: 'doc_del', docId, _by: CLIENT_ID });
}
export function pushPageMeta(docId, pageMeta) {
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
    _by: CLIENT_ID,
  };
  broadcast({ type: 'page_put', docId, pageMeta: clean, _by: CLIENT_ID });
}
export function deletePageRemote(docId, pageId) {
  broadcast({ type: 'page_del', docId, pageId, _by: CLIENT_ID });
}
export function pushPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  const clean = (elements || []).map((el) => {
    const c = { ...el };
    delete c._img;
    return c;
  });
  broadcast({ type: 'elements_put', docId, pageId, items: clean, updatedAt, _by: CLIENT_ID });
}
export function pushPageImage(docId, pageId, baseDataUrl, width, height) {
  if (!baseDataUrl) return;
  broadcast({ type: 'image_put', docId, pageId, baseDataUrl, width, height, _by: CLIENT_ID });
}

export function pushWorkspaceSnapshot(snap) {
  return broadcast({ type: 'workspace_index', ...snap, _by: CLIENT_ID }) > 0;
}
