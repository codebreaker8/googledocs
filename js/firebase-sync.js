'use strict';

import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  remove,
  onValue,
  off,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-database.js';
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';

// Client Firebase configuration provided by the project owner
export const firebaseConfig = {
  apiKey: 'AIzaSyCInBv3nuNYblL_Yw7-rM2g-nlQ-9_EBW4',
  authDomain: 'sync-app-7a7b8.firebaseapp.com',
  databaseURL: 'https://sync-app-7a7b8-default-rtdb.firebaseio.com',
  projectId: 'sync-app-7a7b8',
  storageBucket: 'sync-app-7a7b8.firebasestorage.app',
  messagingSenderId: '654073080180',
  appId: '1:654073080180:web:67b010bf64541b4b4b6421',
};

export const RECOMMENDED_RTDB_RULES = `{
  "rules": {
    "cb": {
      "$room": {
        ".read": true,
        ".write": true
      }
    }
  }
}`;

export const CLIENT_ID = 'cb_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

let fbApp = null;
let db = null;
let auth = null;
let currentRoom = 'public';
let syncState = 'connecting'; // connecting | online | syncing | local | error
let lastError = '';
let activeListeners = [];
let handlers = {};
let inFlightWrites = 0;

function sanitizeRoom(room) {
  const cleaned = String(room || 'public')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || 'public';
}

function roomBase(room = currentRoom) {
  return `cb/${sanitizeRoom(room)}`;
}

function setState(state, error = '') {
  syncState = state;
  lastError = error;
  if (handlers.onStateChange) {
    handlers.onStateChange({ state, error, room: currentRoom });
  }
}

function beginWrite() {
  inFlightWrites++;
  if (syncState === 'online') setState('syncing');
}

function endWrite(err = null) {
  inFlightWrites = Math.max(0, inFlightWrites - 1);
  if (err) {
    if (isPermissionError(err)) {
      setState('local', 'Database rules block public access. Update Realtime Database rules to enable live cloud sync.');
    } else {
      setState('error', err.message || 'Cloud sync failed');
    }
    return;
  }
  if (inFlightWrites === 0 && (syncState === 'syncing' || syncState === 'connecting')) {
    setState('online');
  }
}

function isPermissionError(err) {
  const msg = String((err && (err.code || err.message)) || '').toLowerCase();
  return msg.includes('permission_denied') || msg.includes('permission denied') || msg.includes('unauthorized');
}

function detachListeners() {
  for (const r of activeListeners) {
    try { off(r); } catch (_) {}
  }
  activeListeners = [];
}

export function getSyncInfo() {
  return {
    state: syncState,
    error: lastError,
    room: currentRoom,
    projectId: firebaseConfig.projectId,
    databaseURL: firebaseConfig.databaseURL,
    clientId: CLIENT_ID,
  };
}

export async function initFirebaseSync(room = 'public', callbacks = {}) {
  currentRoom = sanitizeRoom(room);
  handlers = callbacks || {};
  setState('connecting');

  try {
    fbApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
    db = getDatabase(fbApp);
    auth = getAuth(fbApp);
    onAuthStateChanged(auth, () => {});
  } catch (err) {
    setState('error', err.message || 'Failed to initialize Firebase');
    return false;
  }

  return connectToRoom(currentRoom);
}

export async function connectToRoom(room) {
  currentRoom = sanitizeRoom(room);
  detachListeners();
  setState('connecting');

  if (!db) {
    setState('error', 'Firebase not initialized');
    return false;
  }

  // First try direct read (works if RTDB rules allow public access on cb/$room)
  let accessOk = await probeRoomAccess();

  // If denied, attempt anonymous auth automatically (works if Anonymous Auth is enabled)
  if (!accessOk && auth && !auth.currentUser) {
    try {
      await signInAnonymously(auth);
      accessOk = await probeRoomAccess();
    } catch (_) {
      // Anonymous Auth not enabled — stay gracefully in local mode
    }
  }

  if (!accessOk) {
    setState(
      'local',
      'Saved locally on this device. Enable public rules (or Anonymous Auth) in Firebase Console to turn on live sync for everyone.'
    );
    return false;
  }

  setState('online');
  attachRealtimeListeners();
  return true;
}

async function probeRoomAccess() {
  try {
    const foldersRef = ref(db, `${roomBase()}/folders`);
    await get(foldersRef);
    return true;
  } catch (err) {
    if (isPermissionError(err)) {
      return false;
    }
    // Network / offline errors keep listener ready to retry
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      lastError = err.message || 'Unable to reach Firebase';
    }
    return false;
  }
}

function attachRealtimeListeners() {
  detachListeners();
  const base = roomBase();

  const foldersRef = ref(db, `${base}/folders`);
  const docsRef = ref(db, `${base}/docs`);
  const pagesRef = ref(db, `${base}/pages`);

  onValue(
    foldersRef,
    (snap) => {
      const val = snap.val() || {};
      const list = Object.values(val).filter(Boolean);
      if (handlers.onRemoteFolders) handlers.onRemoteFolders(list);
    },
    (err) => handleListenerError(err)
  );

  onValue(
    docsRef,
    (snap) => {
      const val = snap.val() || {};
      const list = Object.values(val).filter(Boolean);
      if (handlers.onRemoteDocs) handlers.onRemoteDocs(list);
    },
    (err) => handleListenerError(err)
  );

  onValue(
    pagesRef,
    (snap) => {
      const val = snap.val() || {};
      if (handlers.onRemotePagesTree) handlers.onRemotePagesTree(val);
    },
    (err) => handleListenerError(err)
  );

  activeListeners.push(foldersRef, docsRef, pagesRef);
}

let activeDocElListener = null;

export function watchDocumentElements(docId) {
  if (activeDocElListener) {
    try { off(activeDocElListener); } catch (_) {}
    activeDocElListener = null;
  }
  if (!db || !docId || syncState === 'local' || syncState === 'error') return;

  const elsRef = ref(db, `${roomBase()}/elements/${docId}`);
  onValue(
    elsRef,
    (snap) => {
      const val = snap.val() || {};
      if (handlers.onRemoteDocElements) handlers.onRemoteDocElements(docId, val);
    },
    (err) => handleListenerError(err)
  );
  activeDocElListener = elsRef;
}

export function unwatchDocumentElements() {
  if (activeDocElListener) {
    try { off(activeDocElListener); } catch (_) {}
    activeDocElListener = null;
  }
}

function handleListenerError(err) {
  if (isPermissionError(err)) {
    detachListeners();
    unwatchDocumentElements();
    setState(
      'local',
      'Saved locally on this device. Enable public rules in Firebase Console to turn on live sync for everyone.'
    );
  } else {
    setState('error', err.message || 'Connection lost');
  }
}

function canWrite() {
  return !!db && (syncState === 'online' || syncState === 'syncing');
}

export async function pushFolder(folder) {
  if (!canWrite()) return;
  beginWrite();
  try {
    await set(ref(db, `${roomBase()}/folders/${folder.id}`), {
      id: folder.id,
      name: folder.name,
      createdAt: folder.createdAt || Date.now(),
      _by: CLIENT_ID,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function deleteFolderRemote(folderId) {
  if (!canWrite()) return;
  beginWrite();
  try {
    await remove(ref(db, `${roomBase()}/folders/${folderId}`));
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function pushDocMeta(docMeta) {
  if (!canWrite()) return;
  beginWrite();
  try {
    await set(ref(db, `${roomBase()}/docs/${docMeta.id}`), {
      id: docMeta.id,
      name: docMeta.name,
      folderId: docMeta.folderId || null,
      createdAt: docMeta.createdAt || Date.now(),
      updatedAt: docMeta.updatedAt || Date.now(),
      zoom: docMeta.zoom || 1,
      zoomLocked: !!docMeta.zoomLocked,
      pageOrder: Array.isArray(docMeta.pageOrder) ? docMeta.pageOrder : [],
      _by: CLIENT_ID,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function deleteDocRemote(docId) {
  if (!canWrite()) return;
  beginWrite();
  try {
    const base = roomBase();
    await update(ref(db, base), {
      [`docs/${docId}`]: null,
      [`pages/${docId}`]: null,
      [`elements/${docId}`]: null,
      [`images/${docId}`]: null,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function pushPageMeta(docId, pageMeta) {
  if (!canWrite()) return;
  beginWrite();
  try {
    await set(ref(db, `${roomBase()}/pages/${docId}/${pageMeta.id}`), {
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
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function pushPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  if (!canWrite()) return;
  beginWrite();
  try {
    const clean = (elements || []).map((el) => {
      const copy = { ...el };
      delete copy._img;
      return copy;
    });
    await set(ref(db, `${roomBase()}/elements/${docId}/${pageId}`), {
      items: clean,
      updatedAt,
      _by: CLIENT_ID,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function pushPageImage(docId, pageId, baseDataUrl, width, height) {
  if (!canWrite()) return;
  beginWrite();
  try {
    await set(ref(db, `${roomBase()}/images/${docId}/${pageId}`), {
      baseDataUrl: baseDataUrl || null,
      width: width || 800,
      height: height || 1131,
      updatedAt: Date.now(),
      _by: CLIENT_ID,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function fetchPageImageRemote(docId, pageId) {
  if (!canWrite()) return null;
  try {
    const snap = await get(ref(db, `${roomBase()}/images/${docId}/${pageId}`));
    return snap.val() || null;
  } catch (_) {
    return null;
  }
}

export async function fetchDocElementsRemote(docId) {
  if (!canWrite()) return null;
  try {
    const snap = await get(ref(db, `${roomBase()}/elements/${docId}`));
    return snap.val() || null;
  } catch (_) {
    return null;
  }
}

export async function deletePageRemote(docId, pageId) {
  if (!canWrite()) return;
  beginWrite();
  try {
    const base = roomBase();
    await update(ref(db, base), {
      [`pages/${docId}/${pageId}`]: null,
      [`elements/${docId}/${pageId}`]: null,
      [`images/${docId}/${pageId}`]: null,
    });
    endWrite();
  } catch (err) {
    endWrite(err);
  }
}

export async function pushEntireWorkspace(folders, documents) {
  if (!canWrite()) return false;
  beginWrite();
  try {
    const updates = {};
    for (const f of folders || []) {
      updates[`folders/${f.id}`] = {
        id: f.id,
        name: f.name,
        createdAt: f.createdAt || Date.now(),
        _by: CLIENT_ID,
      };
    }
    for (const d of documents || []) {
      const pages = d.pages || [];
      updates[`docs/${d.id}`] = {
        id: d.id,
        name: d.name,
        folderId: d.folderId || null,
        createdAt: d.createdAt || Date.now(),
        updatedAt: d.updatedAt || Date.now(),
        zoom: d.zoom || 1,
        zoomLocked: !!d.zoomLocked,
        pageOrder: pages.map((p) => p.id),
        _by: CLIENT_ID,
      };
      for (const p of pages) {
        updates[`pages/${d.id}/${p.id}`] = {
          id: p.id,
          width: p.width || 800,
          height: p.height || 1131,
          blankImage: !!p.blankImage,
          annotationsHidden: !!p.annotationsHidden,
          starred: !!p.starred,
          tag: p.tag || '',
          pageElement: p.pageElement || null,
          updatedAt: p.updatedAt || Date.now(),
          _by: CLIENT_ID,
        };
        const cleanEls = (p.elements || []).map((el) => {
          const copy = { ...el };
          delete copy._img;
          return copy;
        });
        updates[`elements/${d.id}/${p.id}`] = {
          items: cleanEls,
          updatedAt: p.updatedAt || Date.now(),
          _by: CLIENT_ID,
        };
        if (p.baseDataUrl) {
          updates[`images/${d.id}/${p.id}`] = {
            baseDataUrl: p.baseDataUrl,
            width: p.width || 800,
            height: p.height || 1131,
            updatedAt: Date.now(),
            _by: CLIENT_ID,
          };
        }
      }
    }
    if (Object.keys(updates).length > 0) {
      await update(ref(db, roomBase()), updates);
    }
    endWrite();
    return true;
  } catch (err) {
    endWrite(err);
    return false;
  }
}
