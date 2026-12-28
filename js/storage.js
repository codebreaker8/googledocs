'use strict';

const V2_DB_NAME = 'codebreaker_db_v2';
const V2_VERSION = 1;
const LEGACY_DB_NAME = 'annotator_pro';

let _dbPromise = null;

function openV2() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(V2_DB_NAME, V2_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('elements')) db.createObjectStore('elements', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      _dbPromise = null;
      reject(req.error);
    };
  });
  return _dbPromise;
}

function pageKey(docId, pageId) {
  return `${docId}::${pageId}`;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getMeta(key) {
  const db = await openV2();
  const tx = db.transaction('meta', 'readonly');
  return reqPromise(tx.objectStore('meta').get(key));
}

export async function putMeta(key, value) {
  const db = await openV2();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put(value, key);
  return txDone(tx);
}

export async function putFolder(folder) {
  const db = await openV2();
  const tx = db.transaction('folders', 'readwrite');
  tx.objectStore('folders').put(folder);
  return txDone(tx);
}

export async function deleteFolderLocal(folderId) {
  const db = await openV2();
  const tx = db.transaction('folders', 'readwrite');
  tx.objectStore('folders').delete(folderId);
  return txDone(tx);
}

export async function putDocMeta(docMeta) {
  const db = await openV2();
  const tx = db.transaction('docs', 'readwrite');
  tx.objectStore('docs').put(docMeta);
  return txDone(tx);
}

export async function deleteDocLocal(docId, pageIds = []) {
  const db = await openV2();
  const tx = db.transaction(['docs', 'pages', 'elements', 'images'], 'readwrite');
  tx.objectStore('docs').delete(docId);
  for (const pid of pageIds) {
    const k = pageKey(docId, pid);
    tx.objectStore('pages').delete(k);
    tx.objectStore('elements').delete(k);
    tx.objectStore('images').delete(k);
  }
  return txDone(tx);
}

export async function putPageMeta(docId, pageMeta) {
  const db = await openV2();
  const tx = db.transaction('pages', 'readwrite');
  tx.objectStore('pages').put({ key: pageKey(docId, pageMeta.id), docId, ...pageMeta });
  return txDone(tx);
}

export async function putPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  const db = await openV2();
  const tx = db.transaction('elements', 'readwrite');
  const clean = (elements || []).map((el) => {
    const copy = { ...el };
    delete copy._img;
    return copy;
  });
  tx.objectStore('elements').put({
    key: pageKey(docId, pageId),
    docId,
    pageId,
    elements: clean,
    updatedAt,
  });
  return txDone(tx);
}

export async function putPageImage(docId, pageId, baseDataUrl, width, height, hash = '') {
  const db = await openV2();
  const k = pageKey(docId, pageId);
  let resolvedHash = hash;
  if (!resolvedHash && baseDataUrl) {
    try {
      const readTx = db.transaction('images', 'readonly');
      const existing = await reqPromise(readTx.objectStore('images').get(k));
      if (existing && existing.hash && existing.baseDataUrl === baseDataUrl) {
        resolvedHash = existing.hash;
      }
    } catch (_) {}
  }
  const tx = db.transaction('images', 'readwrite');
  tx.objectStore('images').put({
    key: k,
    docId,
    pageId,
    baseDataUrl: baseDataUrl || null,
    width: width || 800,
    height: height || 1131,
    hash: resolvedHash || '',
  });
  return txDone(tx);
}

export async function deletePageLocal(docId, pageId) {
  const db = await openV2();
  const k = pageKey(docId, pageId);
  const tx = db.transaction(['pages', 'elements', 'images'], 'readwrite');
  tx.objectStore('pages').delete(k);
  tx.objectStore('elements').delete(k);
  tx.objectStore('images').delete(k);
  return txDone(tx);
}

export async function getPageImage(docId, pageId) {
  const db = await openV2();
  const tx = db.transaction('images', 'readonly');
  return reqPromise(tx.objectStore('images').get(pageKey(docId, pageId)));
}

export async function loadAllLocal() {
  await migrateLegacyIfNeeded();
  const db = await openV2();
  const tx = db.transaction(['meta', 'folders', 'docs', 'pages', 'elements', 'images'], 'readonly');

  const [theme, toolState, room, folders, docs, pages, elements, images] = await Promise.all([
    reqPromise(tx.objectStore('meta').get('theme')),
    reqPromise(tx.objectStore('meta').get('toolState')),
    reqPromise(tx.objectStore('meta').get('room')),
    reqPromise(tx.objectStore('folders').getAll()),
    reqPromise(tx.objectStore('docs').getAll()),
    reqPromise(tx.objectStore('pages').getAll()),
    reqPromise(tx.objectStore('elements').getAll()),
    reqPromise(tx.objectStore('images').getAll()),
  ]);

  const pageMap = new Map();
  for (const p of pages || []) pageMap.set(p.key, p);

  const elMap = new Map();
  const elTsMap = new Map();
  for (const e of elements || []) {
    elMap.set(e.key, e.elements || []);
    elTsMap.set(e.key, e.updatedAt || 0);
  }

  const imgMap = new Map();
  for (const im of images || []) imgMap.set(im.key, im);

  const hydratedDocs = (docs || []).map((doc) => {
    const order = Array.isArray(doc.pageOrder) ? doc.pageOrder : [];
    const seen = new Set();
    const hydrateOne = (pm) => {
      const k = pageKey(doc.id, pm.id);
      const im = imgMap.get(k);
      return {
        id: pm.id,
        width: pm.width || (im && im.width) || 800,
        height: pm.height || (im && im.height) || 1131,
        blankImage: !!pm.blankImage,
        annotationsHidden: !!pm.annotationsHidden,
        starred: !!pm.starred,
        tag: pm.tag || '',
        pageElement: pm.pageElement || null,
        updatedAt: pm.updatedAt || 0,
        elementsUpdatedAt: elTsMap.get(k) || 0,
        elements: Array.isArray(elMap.get(k)) ? elMap.get(k) : [],
        baseDataUrl: im ? im.baseDataUrl : null,
        imageHash: im ? im.hash || '' : '',
      };
    };
    const hydratedPages = [];
    for (const pid of order) {
      if (seen.has(pid)) continue;
      const pm = pageMap.get(pageKey(doc.id, pid));
      if (!pm) continue;
      seen.add(pid);
      hydratedPages.push(hydrateOne(pm));
    }
    // Recover any pages stored for this doc that arrived out-of-order before doc.pageOrder updated
    for (const pm of pages || []) {
      if (pm && pm.docId === doc.id && !seen.has(pm.id)) {
        seen.add(pm.id);
        hydratedPages.push(hydrateOne(pm));
      }
    }
    return {
      ...doc,
      pageOrder: hydratedPages.map((p) => p.id),
      pages: hydratedPages,
    };
  });

  return {
    theme: theme || 'dark',
    toolState: toolState || null,
    room: room || 'public',
    folders: folders || [],
    documents: hydratedDocs,
  };
}

export async function clearAllLocalData() {
  const db = await openV2();
  const tx = db.transaction(['folders', 'docs', 'pages', 'elements', 'images'], 'readwrite');
  tx.objectStore('folders').clear();
  tx.objectStore('docs').clear();
  tx.objectStore('pages').clear();
  tx.objectStore('elements').clear();
  tx.objectStore('images').clear();
  return txDone(tx);
}

export async function saveFullSnapshotLocal(data) {
  await clearAllLocalData();
  const db = await openV2();
  const tx = db.transaction(['meta', 'folders', 'docs', 'pages', 'elements', 'images'], 'readwrite');
  if (data.theme) tx.objectStore('meta').put(data.theme, 'theme');
  if (data.toolState) tx.objectStore('meta').put(data.toolState, 'toolState');
  for (const f of data.folders || []) {
    tx.objectStore('folders').put(f);
  }
  for (const d of data.documents || []) {
    const pages = d.pages || [];
    tx.objectStore('docs').put({
      id: d.id,
      name: d.name,
      folderId: d.folderId || null,
      createdAt: d.createdAt || Date.now(),
      updatedAt: d.updatedAt || d.createdAt || Date.now(),
      zoom: d.zoom || 1,
      zoomLocked: !!d.zoomLocked,
      pageOrder: pages.map((p) => p.id),
    });
    for (const p of pages) {
      const k = pageKey(d.id, p.id);
      tx.objectStore('pages').put({
        key: k,
        docId: d.id,
        id: p.id,
        width: p.width || 800,
        height: p.height || 1131,
        blankImage: !!p.blankImage,
        annotationsHidden: !!p.annotationsHidden,
        starred: !!p.starred,
        tag: p.tag || '',
        pageElement: p.pageElement || null,
        updatedAt: p.updatedAt || Date.now(),
      });
      const cleanEls = (p.elements || []).map((el) => {
        const copy = { ...el };
        delete copy._img;
        return copy;
      });
      tx.objectStore('elements').put({
        key: k,
        docId: d.id,
        pageId: p.id,
        elements: cleanEls,
        updatedAt: p.updatedAt || Date.now(),
      });
      tx.objectStore('images').put({
        key: k,
        docId: d.id,
        pageId: p.id,
        baseDataUrl: p.baseDataUrl || null,
        width: p.width || 800,
        height: p.height || 1131,
      });
    }
  }
  return txDone(tx);
}

async function migrateLegacyIfNeeded() {
  const already = await getMeta('migrated_v1');
  if (already) return;

  try {
    const legacyDb = await new Promise((resolve, reject) => {
      const req = indexedDB.open(LEGACY_DB_NAME, 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onupgradeneeded = () => {
        // Fresh DB — no legacy data existed
        req.result.createObjectStore('data');
      };
    });

    if (!legacyDb.objectStoreNames.contains('data')) {
      legacyDb.close();
      await putMeta('migrated_v1', true);
      return;
    }

    const tx = legacyDb.transaction('data', 'readonly');
    const raw = await reqPromise(tx.objectStore('data').get('app'));
    legacyDb.close();

    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.documents)) {
        await saveFullSnapshotLocal(parsed);
      }
    }
    await putMeta('migrated_v1', true);
  } catch (err) {
    console.warn('Legacy migration skipped:', err);
    await putMeta('migrated_v1', true);
  }
}
