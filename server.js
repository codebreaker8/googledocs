import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const COOKIE_NAME = 'cb_device';
const PAIR_TTL_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 20 * 1000;

const DATA_DIR = path.resolve(__dirname, 'data');
const IMAGES_DIR = path.resolve(DATA_DIR, 'images');
const AUTH_FILE = path.resolve(DATA_DIR, 'auth.json');
const WORKSPACE_FILE = path.resolve(DATA_DIR, 'workspace.json');

const ENV_PIN = /^\d{4}$/.test(String(process.env.WORKSPACE_PIN || '').trim())
  ? String(process.env.WORKSPACE_PIN).trim()
  : '';

const BLOCKED_PATHS = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/bun.lock',
  '/metadata.json',
  '/.env',
  '/.env.example',
  '/vercel.json',
]);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const DATA_URL_IMG_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

// Ensure private server storage directories exist
fs.mkdirSync(IMAGES_DIR, { recursive: true });

// ---------- Utility Helpers ----------

function safeId(val) {
  return typeof val === 'string' && SAFE_ID_RE.test(val) ? val : '';
}

function pageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function hashPin(pin, saltHex = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return { salt: saltHex, hash: derived.toString('hex') };
}

function verifyPinScrypt(pin, saltHex, hashHex) {
  if (!saltHex || !hashHex || !/^\d{4}$/.test(String(pin || ''))) return false;
  try {
    const derived = crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), 32, {
      N: 16384,
      r: 8,
      p: 1,
    });
    const expected = Buffer.from(hashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

function verifyActivePin(pin) {
  if (!/^\d{4}$/.test(String(pin || ''))) return false;
  if (ENV_PIN) {
    const a = Buffer.from(sha256Hex(pin), 'hex');
    const b = Buffer.from(sha256Hex(ENV_PIN), 'hex');
    return crypto.timingSafeEqual(a, b);
  }
  return verifyPinScrypt(pin, authState.pinSalt, authState.pinHash);
}

function resolveImageFile(docId, pageId) {
  const d = safeId(docId);
  const p = safeId(pageId);
  if (!d || !p) return null;
  const resolved = path.resolve(IMAGES_DIR, `${d}__${p}.json`);
  if (!resolved.startsWith(IMAGES_DIR + path.sep)) return null;
  return resolved;
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fs.promises.rename(tmp, filePath);
}

function readJsonSync(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function getRequestHost(req) {
  const xf = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  return (xf || String(req.headers.host || '')).toLowerCase();
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const reqHost = getRequestHost(req);
    return !!reqHost && originHost === reqHost;
  } catch (_) {
    return false;
  }
}

function setDeviceCookie(req, res, rawToken) {
  const https = isHttpsRequest(req);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'Max-Age=31536000',
    'HttpOnly',
  ];
  if (https) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearDeviceCookie(req, res) {
  const https = isHttpsRequest(req);
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
  ];
  if (https) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getClientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket?.remoteAddress || 'unknown';
}

function deriveDeviceLabel(req, explicitLabel) {
  const cleaned = String(explicitLabel || '').trim().slice(0, 48);
  if (cleaned) return cleaned;
  const ua = String(req.headers['user-agent'] || '');
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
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
    : isMobile
    ? 'Phone'
    : 'Computer';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
    ? 'Chrome'
    : /Firefox\//i.test(ua)
    ? 'Firefox'
    : /Safari\//i.test(ua)
    ? 'Safari'
    : 'Browser';
  return `${os} · ${browser}`;
}

function randomPairCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[crypto.randomInt(chars.length)];
  }
  return out;
}

// ---------- Persistent State ----------

const authState = readJsonSync(AUTH_FILE, {
  pinHash: '',
  pinSalt: '',
  devices: [], // { id, label, tokenHash, createdAt, lastSeen }
});
if (!Array.isArray(authState.devices)) authState.devices = [];

const workspace = readJsonSync(WORKSPACE_FILE, {
  folders: {}, // id -> { id, name, createdAt, updatedAt }
  docs: {}, // id -> { id, name, folderId, createdAt, updatedAt, zoom, zoomLocked, pageOrder }
  pages: {}, // docId::pageId -> { docId, id, width, height, blankImage, annotationsHidden, starred, tag, pageElement, updatedAt }
  elements: {}, // docId::pageId -> { docId, pageId, items, updatedAt }
  images: {}, // docId::pageId -> { docId, pageId, size, hash, width, height, updatedAt }
  tombstones: {
    folders: {}, // id -> deletedAt
    docs: {}, // id -> deletedAt
    pages: {}, // docId::pageId -> deletedAt
  },
});
if (!workspace.folders) workspace.folders = {};
if (!workspace.docs) workspace.docs = {};
if (!workspace.pages) workspace.pages = {};
if (!workspace.elements) workspace.elements = {};
if (!workspace.images) workspace.images = {};
if (!workspace.tombstones) workspace.tombstones = { folders: {}, docs: {}, pages: {} };
if (!workspace.tombstones.folders) workspace.tombstones.folders = {};
if (!workspace.tombstones.docs) workspace.tombstones.docs = {};
if (!workspace.tombstones.pages) workspace.tombstones.pages = {};

// Coalesced async disk writers
let _authSaveTimer = null;
let _authSavePromise = Promise.resolve();
function scheduleAuthSave() {
  clearTimeout(_authSaveTimer);
  _authSaveTimer = setTimeout(() => {
    _authSavePromise = _authSavePromise
      .then(() => atomicWriteJson(AUTH_FILE, authState))
      .catch((err) => console.error('Auth save error:', err));
  }, 60);
}
async function flushAuthSave() {
  clearTimeout(_authSaveTimer);
  _authSavePromise = _authSavePromise
    .then(() => atomicWriteJson(AUTH_FILE, authState))
    .catch((err) => console.error('Auth save error:', err));
  return _authSavePromise;
}

let _wsSaveTimer = null;
let _wsSavePromise = Promise.resolve();
function scheduleWorkspaceSave() {
  clearTimeout(_wsSaveTimer);
  _wsSaveTimer = setTimeout(() => {
    _wsSavePromise = _wsSavePromise
      .then(() => atomicWriteJson(WORKSPACE_FILE, workspace))
      .catch((err) => console.error('Workspace save error:', err));
  }, 120);
}

// Brute-force protection (per-IP failed attempt tracker)
const failedAttempts = new Map(); // key -> { count, lockedUntil }
function checkLockout(key) {
  const rec = failedAttempts.get(key);
  if (!rec) return 0;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
    return rec.lockedUntil;
  }
  return 0;
}
function recordFailure(key) {
  const rec = failedAttempts.get(key) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= 10) rec.lockedUntil = Date.now() + 5 * 60 * 1000;
  else if (rec.count >= 7) rec.lockedUntil = Date.now() + 2 * 60 * 1000;
  else if (rec.count >= 5) rec.lockedUntil = Date.now() + 30 * 1000;
  failedAttempts.set(key, rec);
  return rec.lockedUntil;
}
function clearFailures(key) {
  failedAttempts.delete(key);
}

// Single-use in-memory QR pairing tokens (5 min TTL)
const pairingTokens = new Map(); // code -> { code, token, expiresAt, createdBy }
function pruneExpiredPairingTokens() {
  const now = Date.now();
  for (const [k, v] of pairingTokens.entries()) {
    if (!v || v.expiresAt <= now) pairingTokens.delete(k);
  }
}

// Device auth lookup
function authenticateRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[COOKIE_NAME];
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 20) return null;
  const candidateHash = sha256Hex(rawToken);
  const candidateBuf = Buffer.from(candidateHash, 'hex');
  for (const dev of authState.devices) {
    if (!dev || !dev.tokenHash) continue;
    const storedBuf = Buffer.from(dev.tokenHash, 'hex');
    if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(storedBuf, candidateBuf)) {
      return dev;
    }
  }
  return null;
}

function registerTrustedDevice(req, res, label) {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const device = {
    id: 'dev_' + crypto.randomBytes(8).toString('hex'),
    label: deriveDeviceLabel(req, label),
    tokenHash: sha256Hex(rawToken),
    createdAt: Date.now(),
    lastSeen: Date.now(),
  };
  authState.devices.push(device);
  setDeviceCookie(req, res, rawToken);
  return device;
}

function isPinConfigured() {
  return !!ENV_PIN || (!!authState.pinHash && !!authState.pinSalt);
}

// ---------- Idempotent Workspace Mutation Helpers ----------

function sanitizeElements(items) {
  if (!Array.isArray(items)) return [];
  return items.map((el) => {
    if (!el || typeof el !== 'object') return null;
    const copy = { ...el };
    delete copy._img;
    return copy;
  }).filter(Boolean);
}

function applyFolderPut(raw) {
  const id = safeId(raw?.id);
  if (!id) return null;
  const updatedAt = Number(raw.updatedAt) || Number(raw.createdAt) || Date.now();
  const deletedAt = workspace.tombstones.folders[id] || 0;
  if (deletedAt > updatedAt) return null;
  const existing = workspace.folders[id];
  if (existing && (existing.updatedAt || 0) > updatedAt) return null;
  const clean = {
    id,
    name: String(raw.name || 'Untitled Folder').slice(0, 140),
    createdAt: Number(raw.createdAt) || existing?.createdAt || updatedAt,
    updatedAt,
  };
  workspace.folders[id] = clean;
  delete workspace.tombstones.folders[id];
  return clean;
}

function applyFolderDel(folderId, deletedAt = Date.now()) {
  const id = safeId(folderId);
  if (!id) return null;
  const ts = Number(deletedAt) || Date.now();
  const prev = workspace.tombstones.folders[id] || 0;
  if (ts < prev) return null;
  workspace.tombstones.folders[id] = ts;
  delete workspace.folders[id];
  // Unassign docs from deleted folder
  for (const d of Object.values(workspace.docs)) {
    if (d && d.folderId === id) {
      d.folderId = null;
      d.updatedAt = Math.max(d.updatedAt || 0, ts);
    }
  }
  return { id, deletedAt: ts };
}

function applyDocPut(raw) {
  const id = safeId(raw?.id);
  if (!id) return null;
  const updatedAt = Number(raw.updatedAt) || Number(raw.createdAt) || Date.now();
  const deletedAt = workspace.tombstones.docs[id] || 0;
  if (deletedAt > updatedAt) return null;
  const existing = workspace.docs[id];
  if (existing && (existing.updatedAt || 0) > updatedAt) return null;
  const folderId = raw.folderId ? safeId(raw.folderId) || null : null;
  const incomingOrder = Array.isArray(raw.pageOrder) ? raw.pageOrder.map(safeId).filter(Boolean) : [];
  const mergedOrder = existing && Array.isArray(existing.pageOrder) && incomingOrder.length === 0
    ? existing.pageOrder
    : incomingOrder;
  const clean = {
    id,
    name: String(raw.name || 'Untitled Document').slice(0, 160),
    folderId,
    createdAt: Number(raw.createdAt) || existing?.createdAt || updatedAt,
    updatedAt,
    zoom: Number(raw.zoom) || existing?.zoom || 1,
    zoomLocked: !!raw.zoomLocked,
    pageOrder: mergedOrder,
  };
  workspace.docs[id] = clean;
  delete workspace.tombstones.docs[id];
  return clean;
}

function applyDocDel(docId, deletedAt = Date.now()) {
  const id = safeId(docId);
  if (!id) return null;
  const ts = Number(deletedAt) || Date.now();
  const prev = workspace.tombstones.docs[id] || 0;
  if (ts < prev) return null;
  workspace.tombstones.docs[id] = ts;
  delete workspace.docs[id];
  const prefix = `${id}::`;
  for (const k of Object.keys(workspace.pages)) {
    if (k.startsWith(prefix)) delete workspace.pages[k];
  }
  for (const k of Object.keys(workspace.elements)) {
    if (k.startsWith(prefix)) delete workspace.elements[k];
  }
  for (const k of Object.keys(workspace.images)) {
    if (k.startsWith(prefix)) {
      const pid = k.slice(prefix.length);
      const fp = resolveImageFile(id, pid);
      if (fp) fs.promises.unlink(fp).catch(() => {});
      delete workspace.images[k];
    }
  }
  return { id, deletedAt: ts };
}

function applyPagePut(docIdRaw, raw) {
  const docId = safeId(docIdRaw);
  const id = safeId(raw?.id);
  if (!docId || !id) return null;
  const k = pageKey(docId, id);
  const updatedAt = Number(raw.updatedAt) || Date.now();
  if ((workspace.tombstones.docs[docId] || 0) > updatedAt) return null;
  if ((workspace.tombstones.pages[k] || 0) > updatedAt) return null;
  const existing = workspace.pages[k];
  if (existing && (existing.updatedAt || 0) > updatedAt) return null;
  const clean = {
    docId,
    id,
    width: Math.max(1, Number(raw.width) || existing?.width || 800),
    height: Math.max(1, Number(raw.height) || existing?.height || 1131),
    blankImage: !!raw.blankImage,
    annotationsHidden: !!raw.annotationsHidden,
    starred: !!raw.starred,
    tag: String(raw.tag || '').slice(0, 32),
    pageElement: raw.pageElement && typeof raw.pageElement === 'object' ? raw.pageElement : existing?.pageElement || null,
    updatedAt,
  };
  workspace.pages[k] = clean;
  delete workspace.tombstones.pages[k];
  // Ensure page ID appears in doc.pageOrder if doc exists
  const doc = workspace.docs[docId];
  if (doc) {
    if (!Array.isArray(doc.pageOrder)) doc.pageOrder = [];
    if (!doc.pageOrder.includes(id)) doc.pageOrder.push(id);
  }
  return clean;
}

function applyPageDel(docIdRaw, pageIdRaw, deletedAt = Date.now()) {
  const docId = safeId(docIdRaw);
  const id = safeId(pageIdRaw);
  if (!docId || !id) return null;
  const k = pageKey(docId, id);
  const ts = Number(deletedAt) || Date.now();
  if (ts < (workspace.tombstones.pages[k] || 0)) return null;
  workspace.tombstones.pages[k] = ts;
  delete workspace.pages[k];
  delete workspace.elements[k];
  if (workspace.images[k]) {
    delete workspace.images[k];
    const fp = resolveImageFile(docId, id);
    if (fp) fs.promises.unlink(fp).catch(() => {});
  }
  const doc = workspace.docs[docId];
  if (doc && Array.isArray(doc.pageOrder)) {
    doc.pageOrder = doc.pageOrder.filter((pid) => pid !== id);
  }
  return { docId, pageId: id, deletedAt: ts };
}

function applyElementsPut(docIdRaw, pageIdRaw, rawItems, updatedAtRaw) {
  const docId = safeId(docIdRaw);
  const pageId = safeId(pageIdRaw);
  if (!docId || !pageId) return null;
  const k = pageKey(docId, pageId);
  const updatedAt = Number(updatedAtRaw) || Date.now();
  if ((workspace.tombstones.docs[docId] || 0) > updatedAt) return null;
  if ((workspace.tombstones.pages[k] || 0) > updatedAt) return null;
  const existing = workspace.elements[k];
  if (existing && (existing.updatedAt || 0) > updatedAt) return null;
  const items = sanitizeElements(rawItems);
  const clean = { docId, pageId, items, updatedAt };
  workspace.elements[k] = clean;
  return clean;
}

function buildManifest() {
  return {
    folders: Object.values(workspace.folders),
    docs: Object.values(workspace.docs),
    pages: Object.values(workspace.pages),
    elements: Object.values(workspace.elements),
    images: workspace.images,
    tombstones: workspace.tombstones,
    serverTime: Date.now(),
  };
}

// ---------- WebSocket Live Hub ----------

const wss = new WebSocketServer({ noServer: true });
const clients = new Set(); // active WebSocket instances

function getOnlineDeviceIds() {
  const ids = new Set();
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN && ws.deviceId) ids.add(ws.deviceId);
  }
  return ids;
}

function publicDeviceList(currentDeviceId = '') {
  const onlineIds = getOnlineDeviceIds();
  return authState.devices.map((d) => ({
    id: d.id,
    label: d.label,
    createdAt: d.createdAt,
    lastSeen: d.lastSeen,
    online: onlineIds.has(d.id),
    isCurrent: d.id === currentDeviceId,
  }));
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

function broadcast(obj, excludeWs = null) {
  const raw = JSON.stringify(obj);
  for (const ws of clients) {
    if (ws === excludeWs) continue;
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(raw);
      } catch (_) {}
    }
  }
}

function broadcastPresence() {
  const onlineIds = Array.from(getOnlineDeviceIds());
  broadcast({ type: 'presence:update', onlineDeviceIds: onlineIds, count: onlineIds.length });
}

function disconnectDeviceSockets(deviceId, code = 4001, reason = 'revoked') {
  for (const ws of Array.from(clients)) {
    if (ws.deviceId === deviceId) {
      try {
        ws.close(code, reason);
      } catch (_) {
        try { ws.terminate(); } catch (__) {}
      }
      clients.delete(ws);
    }
  }
  broadcastPresence();
}

wss.on('connection', (ws, req, device) => {
  ws.deviceId = device.id;
  ws.isAlive = true;
  device.lastSeen = Date.now();
  clients.add(ws);
  scheduleAuthSave();

  sendJson(ws, {
    type: 'welcome',
    deviceId: device.id,
    deviceLabel: device.label,
    onlineDeviceIds: Array.from(getOnlineDeviceIds()),
    serverTime: Date.now(),
  });
  broadcastPresence();

  ws.on('pong', () => {
    ws.isAlive = true;
    device.lastSeen = Date.now();
  });

  ws.on('message', (raw) => {
    let msg = null;
    try {
      msg = JSON.parse(String(raw));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    ws.isAlive = true;
    device.lastSeen = Date.now();

    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'manifest:request') {
      sendJson(ws, { type: 'manifest', manifest: buildManifest(), reqId: msg.reqId || null });
      return;
    }

    let applied = null;
    let eventPayload = null;

    switch (msg.type) {
      case 'folder:put':
        applied = applyFolderPut(msg.folder);
        if (applied) eventPayload = { type: 'folder:put', folder: applied, _by: device.id };
        break;
      case 'folder:del':
        applied = applyFolderDel(msg.folderId, msg.deletedAt);
        if (applied) eventPayload = { type: 'folder:del', folderId: applied.id, deletedAt: applied.deletedAt, _by: device.id };
        break;
      case 'doc:put':
        applied = applyDocPut(msg.docMeta);
        if (applied) eventPayload = { type: 'doc:put', docMeta: applied, _by: device.id };
        break;
      case 'doc:del':
        applied = applyDocDel(msg.docId, msg.deletedAt);
        if (applied) eventPayload = { type: 'doc:del', docId: applied.id, deletedAt: applied.deletedAt, _by: device.id };
        break;
      case 'page:put':
        applied = applyPagePut(msg.docId, msg.pageMeta);
        if (applied) eventPayload = { type: 'page:put', docId: applied.docId, pageMeta: applied, _by: device.id };
        break;
      case 'page:del':
        applied = applyPageDel(msg.docId, msg.pageId, msg.deletedAt);
        if (applied) eventPayload = { type: 'page:del', docId: applied.docId, pageId: applied.pageId, deletedAt: applied.deletedAt, _by: device.id };
        break;
      case 'elements:put':
        applied = applyElementsPut(msg.docId, msg.pageId, msg.items, msg.updatedAt);
        if (applied) {
          eventPayload = {
            type: 'elements:put',
            docId: applied.docId,
            pageId: applied.pageId,
            items: applied.items,
            updatedAt: applied.updatedAt,
            _by: device.id,
          };
        }
        break;
      default:
        return;
    }

    if (eventPayload) {
      scheduleWorkspaceSave();
      broadcast(eventPayload, ws);
    }
    if (msg.reqId) {
      sendJson(ws, { type: 'ack', reqId: msg.reqId, ok: true });
    }
  });

  const onClose = () => {
    clients.delete(ws);
    device.lastSeen = Date.now();
    scheduleAuthSave();
    broadcastPresence();
  };
  ws.on('close', onClose);
  ws.on('error', onClose);
});

// Keepalive ping/pong so silent dropped mobile connections are pruned accurately
const heartbeatTimer = setInterval(() => {
  for (const ws of clients) {
    if (ws.isAlive === false) {
      clients.delete(ws);
      try { ws.terminate(); } catch (_) {}
      broadcastPresence();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);
heartbeatTimer.unref?.();

// ---------- Express App & Routes ----------

const app = express();
app.set('trust proxy', 1);

const authJsonParser = express.json({ limit: '64kb' });
const syncJsonParser = express.json({ limit: '10mb' });
const imageJsonParser = express.json({ limit: '18mb' });

function requireCsrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const hasHeader = String(req.headers['x-requested-with'] || '') === 'CodeBreaker';
  if (hasHeader || isSameOrigin(req)) return next();
  return res.status(403).json({ ok: false, error: 'Cross-origin request blocked' });
}

function requireAuth(req, res, next) {
  const device = authenticateRequest(req);
  if (!device) {
    return res.status(401).json({ ok: false, error: 'Device not unlocked', needsSetup: !isPinConfigured() });
  }
  device.lastSeen = Date.now();
  req.device = device;
  next();
}

// Block private files & data directory from static serving
app.use((req, res, next) => {
  const normalized = path.posix.normalize(req.path);
  if (
    BLOCKED_PATHS.has(normalized) ||
    normalized === '/data' ||
    normalized.startsWith('/data/') ||
    normalized.startsWith('/node_modules') ||
    normalized.startsWith('/.')
  ) {
    return res.status(404).end();
  }
  next();
});

// ----- Auth API -----

app.get('/api/auth/status', (req, res) => {
  const device = authenticateRequest(req);
  const ip = getClientIp(req);
  const lockoutUntil = checkLockout(ip);
  res.json({
    ok: true,
    needsSetup: !isPinConfigured(),
    envPinConfigured: !!ENV_PIN,
    authenticated: !!device,
    deviceId: device ? device.id : null,
    deviceLabel: device ? device.label : null,
    lockoutUntil: lockoutUntil || 0,
  });
});

app.post('/api/auth/setup', authJsonParser, requireCsrfGuard, async (req, res) => {
  if (isPinConfigured()) {
    return res.status(409).json({ ok: false, error: 'PIN is already configured. Please unlock instead.' });
  }
  const pin = String(req.body?.pin || '').trim();
  if (!/^\d{4}$/.test(pin)) {
    return res.status(400).json({ ok: false, error: 'Please choose a 4-digit numeric PIN.' });
  }
  const { salt, hash } = hashPin(pin);
  authState.pinSalt = salt;
  authState.pinHash = hash;
  const device = registerTrustedDevice(req, res, req.body?.deviceLabel);
  await flushAuthSave();
  res.json({
    ok: true,
    device: { id: device.id, label: device.label, createdAt: device.createdAt },
  });
});

app.post('/api/auth/unlock', authJsonParser, requireCsrfGuard, async (req, res) => {
  if (!isPinConfigured()) {
    return res.status(400).json({ ok: false, error: 'Create your 4-digit PIN first.', needsSetup: true });
  }
  const ip = getClientIp(req);
  const lockedUntil = checkLockout(ip);
  if (lockedUntil) {
    const secs = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
    return res.status(429).json({
      ok: false,
      error: `Too many tries. Wait ${secs}s and try again.`,
      lockoutUntil: lockedUntil,
    });
  }
  const pin = String(req.body?.pin || '').trim();
  if (!verifyActivePin(pin)) {
    const nextLock = recordFailure(ip);
    return res.status(401).json({
      ok: false,
      error: nextLock ? 'Wrong PIN. Temporarily locked.' : 'Wrong PIN. Try again.',
      lockoutUntil: nextLock || 0,
    });
  }
  clearFailures(ip);
  const device = registerTrustedDevice(req, res, req.body?.deviceLabel);
  await flushAuthSave();
  res.json({
    ok: true,
    device: { id: device.id, label: device.label, createdAt: device.createdAt },
  });
});

app.post('/api/auth/change-pin', authJsonParser, requireCsrfGuard, requireAuth, async (req, res) => {
  if (ENV_PIN) {
    return res.status(400).json({ ok: false, error: 'PIN is managed via server WORKSPACE_PIN setting.' });
  }
  const currentPin = String(req.body?.currentPin || '').trim();
  const newPin = String(req.body?.newPin || '').trim();
  if (!verifyActivePin(currentPin)) {
    return res.status(401).json({ ok: false, error: 'Current PIN is incorrect.' });
  }
  if (!/^\d{4}$/.test(newPin)) {
    return res.status(400).json({ ok: false, error: 'New PIN must be exactly 4 digits.' });
  }
  const { salt, hash } = hashPin(newPin);
  authState.pinSalt = salt;
  authState.pinHash = hash;
  await flushAuthSave();
  res.json({ ok: true });
});

app.post('/api/auth/logout', authJsonParser, requireCsrfGuard, requireAuth, async (req, res) => {
  const id = req.device.id;
  authState.devices = authState.devices.filter((d) => d.id !== id);
  await flushAuthSave();
  disconnectDeviceSockets(id, 4001, 'signed_out');
  clearDeviceCookie(req, res);
  res.json({ ok: true });
});

// ----- Devices & One-Time QR Pairing API -----

app.get('/api/devices', requireAuth, (req, res) => {
  res.json({ ok: true, devices: publicDeviceList(req.device.id) });
});

app.post('/api/devices/pair-code', authJsonParser, requireCsrfGuard, requireAuth, (req, res) => {
  pruneExpiredPairingTokens();
  let code = randomPairCode();
  while (pairingTokens.has(code)) code = randomPairCode();
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = Date.now() + PAIR_TTL_MS;
  pairingTokens.set(code, { code, token, expiresAt, createdBy: req.device.id });
  res.json({ ok: true, code, token, expiresAt });
});

app.post('/api/devices/pair', authJsonParser, requireCsrfGuard, async (req, res) => {
  pruneExpiredPairingTokens();
  const ip = getClientIp(req);
  const lockedUntil = checkLockout(`pair:${ip}`);
  if (lockedUntil) {
    const secs = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
    return res.status(429).json({ ok: false, error: `Too many pairing attempts. Wait ${secs}s.` });
  }

  const rawToken = String(req.body?.token || '').trim();
  const rawCode = String(req.body?.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

  let matched = null;
  if (rawToken) {
    const tb = Buffer.from(rawToken);
    for (const rec of pairingTokens.values()) {
      const rb = Buffer.from(rec.token);
      if (tb.length === rb.length && crypto.timingSafeEqual(tb, rb)) {
        matched = rec;
        break;
      }
    }
  } else if (rawCode.length === 6) {
    matched = pairingTokens.get(rawCode) || null;
  }

  if (!matched || matched.expiresAt <= Date.now()) {
    recordFailure(`pair:${ip}`);
    return res.status(401).json({ ok: false, error: 'QR/code expired or invalid. Refresh QR on your PC.' });
  }

  // Single-use pairing token: consume immediately
  pairingTokens.delete(matched.code);
  clearFailures(`pair:${ip}`);
  const device = registerTrustedDevice(req, res, req.body?.deviceLabel);
  await flushAuthSave();
  broadcastPresence();
  res.json({
    ok: true,
    device: { id: device.id, label: device.label, createdAt: device.createdAt },
  });
});

app.delete('/api/devices/:id', requireCsrfGuard, requireAuth, async (req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: 'Invalid device ID' });
  const exists = authState.devices.some((d) => d.id === id);
  if (!exists) return res.status(404).json({ ok: false, error: 'Device not found' });
  authState.devices = authState.devices.filter((d) => d.id !== id);
  await flushAuthSave();
  disconnectDeviceSockets(id, 4001, 'revoked');
  if (id === req.device.id) clearDeviceCookie(req, res);
  res.json({ ok: true, devices: publicDeviceList(req.device.id) });
});

// ----- Workspace & Manifest Sync API -----

app.get('/api/workspace/manifest', requireAuth, (req, res) => {
  res.json({ ok: true, manifest: buildManifest() });
});

app.post('/api/workspace/merge', syncJsonParser, requireCsrfGuard, requireAuth, (req, res) => {
  const body = req.body || {};
  const changes = {
    folders: [],
    docs: [],
    pages: [],
    elements: [],
    delFolders: [],
    delDocs: [],
    delPages: [],
  };

  // Apply incoming tombstones first (if valid)
  if (body.tombstones && typeof body.tombstones === 'object') {
    for (const [id, ts] of Object.entries(body.tombstones.folders || {})) {
      const r = applyFolderDel(id, ts);
      if (r) changes.delFolders.push(r);
    }
    for (const [id, ts] of Object.entries(body.tombstones.docs || {})) {
      const r = applyDocDel(id, ts);
      if (r) changes.delDocs.push(r);
    }
    for (const [k, ts] of Object.entries(body.tombstones.pages || {})) {
      const parts = String(k).split('::');
      if (parts.length === 2) {
        const r = applyPageDel(parts[0], parts[1], ts);
        if (r) changes.delPages.push(r);
      }
    }
  }

  for (const f of Array.isArray(body.folders) ? body.folders : []) {
    const r = applyFolderPut(f);
    if (r) changes.folders.push(r);
  }
  for (const d of Array.isArray(body.docs) ? body.docs : []) {
    const r = applyDocPut(d);
    if (r) changes.docs.push(r);
  }
  for (const p of Array.isArray(body.pages) ? body.pages : []) {
    const r = applyPagePut(p.docId, p);
    if (r) changes.pages.push(r);
  }
  for (const el of Array.isArray(body.elements) ? body.elements : []) {
    const r = applyElementsPut(el.docId, el.pageId, el.items, el.updatedAt);
    if (r) changes.elements.push(r);
  }

  const anyChange =
    changes.folders.length ||
    changes.docs.length ||
    changes.pages.length ||
    changes.elements.length ||
    changes.delFolders.length ||
    changes.delDocs.length ||
    changes.delPages.length;

  if (anyChange) {
    scheduleWorkspaceSave();
    broadcast({ type: 'workspace:merged', changes, _by: req.device.id });
  }

  res.json({ ok: true, manifest: buildManifest() });
});

app.post('/api/workspace/mutation', syncJsonParser, requireCsrfGuard, requireAuth, (req, res) => {
  const msg = req.body || {};
  let eventPayload = null;
  let applied = null;

  switch (msg.type) {
    case 'folder:put':
      applied = applyFolderPut(msg.folder);
      if (applied) eventPayload = { type: 'folder:put', folder: applied, _by: req.device.id };
      break;
    case 'folder:del':
      applied = applyFolderDel(msg.folderId, msg.deletedAt);
      if (applied) eventPayload = { type: 'folder:del', folderId: applied.id, deletedAt: applied.deletedAt, _by: req.device.id };
      break;
    case 'doc:put':
      applied = applyDocPut(msg.docMeta);
      if (applied) eventPayload = { type: 'doc:put', docMeta: applied, _by: req.device.id };
      break;
    case 'doc:del':
      applied = applyDocDel(msg.docId, msg.deletedAt);
      if (applied) eventPayload = { type: 'doc:del', docId: applied.id, deletedAt: applied.deletedAt, _by: req.device.id };
      break;
    case 'page:put':
      applied = applyPagePut(msg.docId, msg.pageMeta);
      if (applied) eventPayload = { type: 'page:put', docId: applied.docId, pageMeta: applied, _by: req.device.id };
      break;
    case 'page:del':
      applied = applyPageDel(msg.docId, msg.pageId, msg.deletedAt);
      if (applied) eventPayload = { type: 'page:del', docId: applied.docId, pageId: applied.pageId, deletedAt: applied.deletedAt, _by: req.device.id };
      break;
    case 'elements:put':
      applied = applyElementsPut(msg.docId, msg.pageId, msg.items, msg.updatedAt);
      if (applied) {
        eventPayload = {
          type: 'elements:put',
          docId: applied.docId,
          pageId: applied.pageId,
          items: applied.items,
          updatedAt: applied.updatedAt,
          _by: req.device.id,
        };
      }
      break;
    default:
      return res.status(400).json({ ok: false, error: 'Unknown mutation type' });
  }

  if (eventPayload) {
    scheduleWorkspaceSave();
    broadcast(eventPayload);
  }
  res.json({ ok: true });
});

// ----- Per-Page Image Storage API -----

app.get('/api/images/:docId/:pageId', requireAuth, async (req, res) => {
  const docId = safeId(req.params.docId);
  const pageId = safeId(req.params.pageId);
  const fp = resolveImageFile(docId, pageId);
  if (!fp) return res.status(400).json({ ok: false, error: 'Invalid image ID' });
  try {
    const raw = await fs.promises.readFile(fp, 'utf8');
    const data = JSON.parse(raw);
    return res.json({
      ok: true,
      docId,
      pageId,
      baseDataUrl: data.baseDataUrl,
      width: data.width || 800,
      height: data.height || 1131,
      size: data.size || data.baseDataUrl.length,
      hash: data.hash || '',
      updatedAt: data.updatedAt || 0,
    });
  } catch (_) {
    return res.status(404).json({ ok: false, error: 'Image not found on server' });
  }
});

app.put('/api/images/:docId/:pageId', imageJsonParser, requireCsrfGuard, requireAuth, async (req, res) => {
  const docId = safeId(req.params.docId);
  const pageId = safeId(req.params.pageId);
  const fp = resolveImageFile(docId, pageId);
  if (!fp) return res.status(400).json({ ok: false, error: 'Invalid image ID' });

  const baseDataUrl = String(req.body?.baseDataUrl || '');
  if (!DATA_URL_IMG_RE.test(baseDataUrl)) {
    return res.status(400).json({ ok: false, error: 'Invalid image format' });
  }

  const width = Math.max(1, Number(req.body?.width) || 800);
  const height = Math.max(1, Number(req.body?.height) || 1131);
  const updatedAt = Number(req.body?.updatedAt) || Date.now();
  const hash = sha256Hex(baseDataUrl).slice(0, 16);
  const size = baseDataUrl.length;

  await atomicWriteJson(fp, { docId, pageId, baseDataUrl, width, height, size, hash, updatedAt });

  const k = pageKey(docId, pageId);
  workspace.images[k] = { docId, pageId, size, hash, width, height, updatedAt };
  scheduleWorkspaceSave();

  broadcast({
    type: 'image:updated',
    docId,
    pageId,
    size,
    hash,
    width,
    height,
    updatedAt,
    _by: req.device.id,
  });

  res.json({ ok: true, docId, pageId, size, hash, width, height, updatedAt });
});

app.delete('/api/images/:docId/:pageId', requireCsrfGuard, requireAuth, async (req, res) => {
  const docId = safeId(req.params.docId);
  const pageId = safeId(req.params.pageId);
  const fp = resolveImageFile(docId, pageId);
  if (!fp) return res.status(400).json({ ok: false, error: 'Invalid image ID' });
  await fs.promises.unlink(fp).catch(() => {});
  delete workspace.images[pageKey(docId, pageId)];
  scheduleWorkspaceSave();
  res.json({ ok: true });
});

// Static assets & SPA fallback
app.use(express.static(__dirname, { index: 'index.html' }));

app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    return res.sendFile(path.join(__dirname, 'index.html'));
  }
  next();
});

// HTTP server + authenticated WebSocket upgrade
const server = http.createServer(app);

server.on('upgrade', (req, socket, head) => {
  try {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isSameOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const device = authenticateRequest(req);
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, device);
    });
  } catch (_) {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`CODE BREAKER server running at http://${HOST}:${PORT}`);
});
