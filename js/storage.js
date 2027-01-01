'use strict';

import {
  openV3,
  pageKey,
  reqPromise,
  txDone,
  getMetaV3,
  putMetaV3,
  putBlobDeduplicated,
  getBlobByHash,
  appendOutboxOp,
  migrateToV3IfNeeded,
} from './db-sync.js';

export async function getMeta(key) {
  return getMetaV3(key);
}

export async function putMeta(key, value) {
  return putMetaV3(key, value);
}

export async function putFolder(folder) {
  const db = await openV3();
  const tx = db.transaction('folders', 'readwrite');
  tx.objectStore('folders').put(folder);
  await txDone(tx);
  appendOutboxOp({ type: 'PUT_FOLDER', entityId: folder.id, payload: folder, updatedAt: folder.updatedAt || Date.now() });
}

export async function deleteFolderLocal(folderId) {
  const db = await openV3();
  const tx = db.transaction('folders', 'readwrite');
  tx.objectStore('folders').delete(folderId);
  await txDone(tx);
  appendOutboxOp({ type: 'DELETE_FOLDER', entityId: folderId, payload: { folderId } });
}

export async function putDocMeta(docMeta) {
  const db = await openV3();
  const tx = db.transaction('docs', 'readwrite');
  tx.objectStore('docs').put(docMeta);
  await txDone(tx);
  appendOutboxOp({ type: 'PUT_DOC', entityId: docMeta.id, docId: docMeta.id, payload: docMeta, updatedAt: docMeta.updatedAt || Date.now() });
}

export async function deleteDocLocal(docId, pageIds = []) {
  const db = await openV3();
  const tx = db.transaction(['docs', 'pages'], 'readwrite');
  tx.objectStore('docs').delete(docId);
  for (const pid of pageIds) {
    tx.objectStore('pages').delete(pageKey(docId, pid));
  }
  await txDone(tx);
  appendOutboxOp({ type: 'DELETE_DOC', entityId: docId, docId, payload: { docId } });
}

export async function putPageMeta(docId, pageMeta, opType = 'UPDATE_PAGE_META') {
  const db = await openV3();
  const k = pageKey(docId, pageMeta.id);
  const tx = db.transaction('pages', 'readwrite');
  const store = tx.objectStore('pages');
  const existing = (await reqPromise(store.get(k))) || {};
  const merged = {
    ...existing,
    key: k,
    docId,
    id: pageMeta.id,
    width: pageMeta.width ?? existing.width ?? 800,
    height: pageMeta.height ?? existing.height ?? 1131,
    blobHash: pageMeta.blobHash ?? pageMeta.imageHash ?? existing.blobHash ?? '',
    blankImage: pageMeta.blankImage !== undefined ? !!pageMeta.blankImage : !!existing.blankImage,
    blankTemplate: pageMeta.blankTemplate !== undefined ? pageMeta.blankTemplate : existing.blankTemplate || '',
    cropRect: pageMeta.cropRect !== undefined ? pageMeta.cropRect : existing.cropRect || null,
    annotationsHidden:
      pageMeta.annotationsHidden !== undefined ? !!pageMeta.annotationsHidden : !!existing.annotationsHidden,
    starred: pageMeta.starred !== undefined ? !!pageMeta.starred : !!existing.starred,
    tag: pageMeta.tag !== undefined ? pageMeta.tag : existing.tag || '',
    note: pageMeta.note !== undefined ? String(pageMeta.note || '') : String(existing.note || ''),
    pageElement: pageMeta.pageElement !== undefined ? pageMeta.pageElement : existing.pageElement || null,
    curtains: Array.isArray(pageMeta.curtains) ? pageMeta.curtains : Array.isArray(existing.curtains) ? existing.curtains : [],
    revCount: pageMeta.revCount !== undefined ? Number(pageMeta.revCount) || 0 : Number(existing.revCount) || 0,
    confidence: pageMeta.confidence !== undefined ? Number(pageMeta.confidence) || 0 : Number(existing.confidence) || 0,
    lastReviewedAt:
      pageMeta.lastReviewedAt !== undefined ? Number(pageMeta.lastReviewedAt) || 0 : Number(existing.lastReviewedAt) || 0,
    curtainRevealedCount:
      pageMeta.curtainRevealedCount !== undefined
        ? Number(pageMeta.curtainRevealedCount) || 0
        : Number(existing.curtainRevealedCount) || 0,
    elements: Array.isArray(existing.elements) ? existing.elements : [],
    elementsUpdatedAt: existing.elementsUpdatedAt || 0,
    updatedAt: pageMeta.updatedAt || Date.now(),
  };
  store.put(merged);
  await txDone(tx);
  appendOutboxOp({
    type: opType,
    entityId: k,
    docId,
    pageId: pageMeta.id,
    payload: {
      starred: merged.starred,
      tag: merged.tag,
      note: merged.note,
      blankTemplate: merged.blankTemplate,
      cropRect: merged.cropRect,
      curtains: merged.curtains,
      revCount: merged.revCount,
      confidence: merged.confidence,
      lastReviewedAt: merged.lastReviewedAt,
      curtainRevealedCount: merged.curtainRevealedCount,
      annotationsHidden: merged.annotationsHidden,
      pageElement: merged.pageElement,
    },
    updatedAt: merged.updatedAt,
  });
}

export async function putPageElements(docId, pageId, elements, updatedAt = Date.now()) {
  const db = await openV3();
  const k = pageKey(docId, pageId);
  const clean = (elements || []).map((el) => {
    const copy = { ...el };
    delete copy._img;
    return copy;
  });
  const tx = db.transaction('pages', 'readwrite');
  const store = tx.objectStore('pages');
  const existing = (await reqPromise(store.get(k))) || { key: k, docId, id: pageId };
  store.put({
    ...existing,
    elements: clean,
    elementsUpdatedAt: updatedAt,
    updatedAt: Math.max(existing.updatedAt || 0, updatedAt),
  });
  await txDone(tx);
  appendOutboxOp({
    type: 'ADD_STROKE',
    entityId: k,
    docId,
    pageId,
    payload: { count: clean.length },
    updatedAt,
  });
}

export async function putPageImage(docId, pageId, baseDataUrl, width, height, hash = '') {
  const db = await openV3();
  const k = pageKey(docId, pageId);
  let blobHash = hash && hash.length >= 32 ? hash : '';
  if (baseDataUrl) {
    const stored = await putBlobDeduplicated({
      dataUrl: baseDataUrl,
      blobHash,
      width: width || 800,
      height: height || 1131,
    });
    blobHash = stored.blobHash;
  }
  const tx = db.transaction('pages', 'readwrite');
  const store = tx.objectStore('pages');
  const existing = (await reqPromise(store.get(k))) || { key: k, docId, id: pageId };
  const now = Date.now();
  store.put({
    ...existing,
    blobHash,
    width: width || existing.width || 800,
    height: height || existing.height || 1131,
    updatedAt: Math.max(existing.updatedAt || 0, now),
  });
  await txDone(tx);
  if (blobHash) {
    appendOutboxOp({
      type: 'ADD_PAGE',
      entityId: k,
      docId,
      pageId,
      payload: { blobHash, width: width || 800, height: height || 1131 },
      updatedAt: now,
    });
  }
  return blobHash;
}

export async function deletePageLocal(docId, pageId) {
  const db = await openV3();
  const k = pageKey(docId, pageId);
  const tx = db.transaction('pages', 'readwrite');
  tx.objectStore('pages').delete(k);
  await txDone(tx);
  appendOutboxOp({ type: 'DELETE_PAGE', entityId: k, docId, pageId, payload: { docId, pageId } });
}

export async function getPageImage(docId, pageId) {
  const db = await openV3();
  const tx = db.transaction('pages', 'readonly');
  const pg = await reqPromise(tx.objectStore('pages').get(pageKey(docId, pageId)));
  if (!pg || !pg.blobHash) return null;
  const blob = await getBlobByHash(pg.blobHash);
  if (!blob) return null;
  return {
    key: pg.key,
    docId,
    pageId,
    baseDataUrl: blob.dataUrl || null,
    width: pg.width || blob.width || 800,
    height: pg.height || blob.height || 1131,
    hash: pg.blobHash,
  };
}

export async function loadAllLocal() {
  await migrateToV3IfNeeded();
  const db = await openV3();
  const tx = db.transaction(['meta', 'folders', 'docs', 'pages', 'blobs'], 'readonly');

  const [theme, toolState, room, folders, docs, pages, blobs] = await Promise.all([
    reqPromise(tx.objectStore('meta').get('theme')),
    reqPromise(tx.objectStore('meta').get('toolState')),
    reqPromise(tx.objectStore('meta').get('room')),
    reqPromise(tx.objectStore('folders').getAll()),
    reqPromise(tx.objectStore('docs').getAll()),
    reqPromise(tx.objectStore('pages').getAll()),
    reqPromise(tx.objectStore('blobs').getAll()),
  ]);

  const blobMap = new Map();
  for (const b of blobs || []) blobMap.set(b.blobHash, b);

  const pageMap = new Map();
  for (const p of pages || []) pageMap.set(p.key, p);

  const hydratedDocs = (docs || []).map((doc) => {
    const order = Array.isArray(doc.pageOrder) ? doc.pageOrder : [];
    const seen = new Set();
    const hydrateOne = (pm) => {
      const blob = pm.blobHash ? blobMap.get(pm.blobHash) : null;
      return {
        id: pm.id,
        width: pm.width || (blob && blob.width) || 800,
        height: pm.height || (blob && blob.height) || 1131,
        blankImage: !!pm.blankImage,
        blankTemplate: pm.blankTemplate || '',
        cropRect: pm.cropRect || null,
        annotationsHidden: !!pm.annotationsHidden,
        starred: !!pm.starred,
        tag: pm.tag || '',
        note: typeof pm.note === 'string' ? pm.note : '',
        pageElement: pm.pageElement || null,
        curtains: Array.isArray(pm.curtains) ? pm.curtains : [],
        revCount: Number(pm.revCount) || 0,
        confidence: Number(pm.confidence) || 0,
        lastReviewedAt: Number(pm.lastReviewedAt) || 0,
        curtainRevealedCount: Number(pm.curtainRevealedCount) || 0,
        updatedAt: pm.updatedAt || 0,
        elementsUpdatedAt: pm.elementsUpdatedAt || 0,
        elements: Array.isArray(pm.elements) ? pm.elements : [],
        baseDataUrl: blob ? blob.dataUrl : null,
        imageHash: pm.blobHash || '',
        blobHash: pm.blobHash || '',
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
  const db = await openV3();
  const tx = db.transaction(['folders', 'docs', 'pages', 'blobs', 'outbox_ops'], 'readwrite');
  tx.objectStore('folders').clear();
  tx.objectStore('docs').clear();
  tx.objectStore('pages').clear();
  tx.objectStore('blobs').clear();
  tx.objectStore('outbox_ops').clear();
  return txDone(tx);
}

export async function saveFullSnapshotLocal(data) {
  await clearAllLocalData();
  const db = await openV3();
  const mtx = db.transaction(['meta', 'folders', 'docs'], 'readwrite');
  if (data.theme) mtx.objectStore('meta').put(data.theme, 'theme');
  if (data.toolState) mtx.objectStore('meta').put(data.toolState, 'toolState');
  for (const f of data.folders || []) mtx.objectStore('folders').put(f);
  for (const d of data.documents || []) {
    const pages = d.pages || [];
    mtx.objectStore('docs').put({
      id: d.id,
      name: d.name,
      folderId: d.folderId || null,
      createdAt: d.createdAt || Date.now(),
      updatedAt: d.updatedAt || d.createdAt || Date.now(),
      zoom: d.zoom || 1,
      zoomLocked: !!d.zoomLocked,
      pageOrder: pages.map((p) => p.id),
    });
  }
  await txDone(mtx);

  for (const d of data.documents || []) {
    for (const p of d.pages || []) {
      let blobHash = p.blobHash || (p.imageHash && p.imageHash.length >= 32 ? p.imageHash : '');
      if (p.baseDataUrl) {
        const stored = await putBlobDeduplicated({
          dataUrl: p.baseDataUrl,
          blobHash,
          width: p.width || 800,
          height: p.height || 1131,
        });
        blobHash = stored.blobHash;
      }
      const cleanEls = (p.elements || []).map((el) => {
        const copy = { ...el };
        delete copy._img;
        return copy;
      });
      const wtx = db.transaction('pages', 'readwrite');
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
        note: typeof p.note === 'string' ? p.note : '',
        pageElement: p.pageElement || null,
        curtains: Array.isArray(p.curtains) ? p.curtains : [],
        revCount: Number(p.revCount) || 0,
        confidence: Number(p.confidence) || 0,
        lastReviewedAt: Number(p.lastReviewedAt) || 0,
        curtainRevealedCount: Number(p.curtainRevealedCount) || 0,
        elements: cleanEls,
        elementsUpdatedAt: p.elementsUpdatedAt || p.updatedAt || Date.now(),
        updatedAt: p.updatedAt || Date.now(),
      });
      await txDone(wtx);
    }
  }
}
