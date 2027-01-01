'use strict';

import { icon } from './icons.js';
import { showToast, promptModal, confirmModal, choiceModal } from './ui-modals.js';
import {
  loadAllLocal,
  getMeta,
  putMeta,
  putFolder,
  deleteFolderLocal,
  putDocMeta,
  deleteDocLocal,
  putPageMeta,
  putPageElements,
  putPageImage,
  deletePageLocal,
  saveFullSnapshotLocal,
  getPageImage,
} from './storage.js';
import {
  CLIENT_ID,
  ALLOWED_EMAIL,
  hasActiveCloud,
  getSyncInfo,
  getLocalTombstones,
  initFirebaseSync,
  signInWithGoogle,
  signOutCloud,
  reconcileWithCloud,
  pushFolder,
  deleteFolderRemote,
  pushDocMeta,
  deleteDocRemote,
  pushPageMeta,
  deletePageRemote,
  pushPageElements,
  pushPageImage,
  requestPageImageCloud,
  prioritizePageImageCloud,
  setAutoSyncNewPages,
} from './firebase-sync.js';
import {
  PageInstance,
  buildPageBlock,
  applyPageViewportFit,
  drawElement,
  getBounds,
  make1x1White,
  PAD_TOP,
  PAD_BOTTOM,
  PAD_LEFT,
  PAD_RIGHT_MIN,
} from './canvas-engine.js';
import { processImageFileOffThread } from './db-sync.js';
import {
  initJeeEngine,
  isSelectiveNightInvert,
  isAutoTrimEnabled,
  syncViewerSlideUI,
  resetViewerCurtainsSession,
  resetQuickCompare,
  applyThemeById,
  normalizeTheme,
  openThemeStudioModal,
  openRevPackPdfModal,
  openBlankTemplateModal,
  THEMES,
} from './jee-engine.js';
import { initObsidianTools } from './obsidian-tools.js';
import {
  initStudySuite,
  clearAllOverlayLasers,
  clearActiveLaserWithToast,
  onDocumentChanged,
  onToolOrModeChanged,
  onScreenChanged,
  toggleViewLayout,
  togglePalmRejection,
  toggleAllClozeTapes,
  syncInlineLaserUI,
} from './study-suite.js';

if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

const $ = (id) => document.getElementById(id);
const $$ = (sel, ctx = document) => Array.from((ctx || document).querySelectorAll(sel));
const IS_MOBILE =
  (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  window.innerWidth < 768;

let app = {
  theme: 'dark',
  folders: [],
  documents: [],
  toolState: null,
};

let currentFolderId = null;
let currentDocId = null;
let activePageId = null;
let pageInstances = {};
let mode = 'edit';
let singlePageIdx = 0;
let shiftHeld = false;
let annotationClipboard = [];
let pageImageClipboard = null;
let _zoomLockToastT = 0;
let selectedPages = new Set();
let selectedPagesAnchor = -1;
let pageDeleteHistory = [];
let homeFilter = 'all';
let homeSearch = '';
let _mobileGesture = null;
let _spacePrevTool = null;
let _saveStatusTimer = null;
let mobileFitMode = 'smart'; // 'smart' (zero-crop auto-fit content) | 'full' (full canonical PC canvas)
let mobileReadLayout = 'scroll'; // 'scroll' (continuous vertical) | 'swipe' (one-page horizontal snap)
let mobileCompactMode = false; // edge-to-edge zero-margin feed hiding Page labels
let _resizeFitRAF = null;
let _gpdfObserver = null;
let _gpdfAnnotObserver = null;
let _gpdfZoom = 1;
let _gpdfLastWidth = 0;
let _gpdfCanvases = new Map();
let _gpdfScrollHandler = null;
let _gpdfSwipeEl = null;
let _gpdfFeedEl = null;
let _gpdfZoomWrapEl = null;
let _gpdfChromeHidden = false;
let _renderedAsMobile = null;
let mobileStarredOnly = false;
let sidebarStarredOnly = false;
let nightInvert = false;
let lastPages = {};
let _lastPageSaveTimer = null;
let _restoreLastPageForDoc = null;
let _gpdfActivePageNum = 1;

// Fullscreen edge-to-edge revision viewer state
let _rvOpen = false;
let _rvPages = []; // [{ pg, idx }]
let _rvIndex = 0;
let _rvScale = 1;
let _rvPanX = 0;
let _rvPanY = 0;
let _rvChromeHidden = true;
let _rvChromeAutoHideTimer = null;
let _rvRotated = false;
let _rvNativeFs = false;
let _rvSlides = new Map(); // pageId -> { slide, inner, media, img, annotCanvas, crop }
let _rvGesture = null;
let _rvLastTap = null;
let _rvSingleTapTimer = null;
let _rvJustClosedAt = 0;

// Wake Lock state
let _wakeLockSentinel = null;
let _wakeLockWanted = false;

// PWA Install state
let _deferredInstallPrompt = null;
let _pwaIsInstalled = false;
let _pwaIsIOS = false;

function isMobileReaderViewport() {
  if (window.innerWidth <= 900) return true;
  const isCoarse = window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  return !!(isCoarse && window.innerHeight <= 560);
}

const toolState = {
  tool: 'pan',
  color: '#ff6b6b',
  fillColor: '#3b82f6',
  fill: false,
  strokeWidth: 3,
  strokeStyle: 'solid',
  locked: false,
  laserColor: '#ef4444',
  laserSize: 4,
  laserFade: 700,
  laserMode: 'trail',
  spotlightShape: 'circle',
  spotlightSize: 110,
  eraserMode: 'full',
  stickyTheme: 'yellow',
};

if (IS_MOBILE) document.body.classList.add('is-mobile');

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function getCurrentDoc() {
  return app.documents.find((d) => d.id === currentDocId) || null;
}

function formatRelative(ts) {
  if (!ts) return 'Just now';
  const diff = Math.max(0, Date.now() - ts);
  const s = Math.floor(diff / 1000);
  if (s < 45) return 'Just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}

function showSaveStatus(label, state = '') {
  const el = $('saveStatus');
  if (!el) return;
  el.textContent = label;
  el.style.color =
    state === 'ok'
      ? 'var(--success)'
      : state === 'err'
      ? 'var(--danger)'
      : 'var(--text-dim)';
  if (state === 'ok') {
    clearTimeout(_saveStatusTimer);
    _saveStatusTimer = setTimeout(() => {
      el.textContent = '';
    }, 1800);
  }
}

function renderStaticIcons() {
  const themeIcon = app.theme === 'dark' ? icon('sun') : icon('moon');
  ['homeThemeBtn', 'folderThemeBtn'].forEach((id) => {
    const el = $(id);
    if (el) el.innerHTML = themeIcon;
  });
  const docThemeBtn = $('docThemeBtn');
  if (docThemeBtn) docThemeBtn.innerHTML = themeIcon;
  ['homeShortcutsBtn', 'folderShortcutsBtn', 'docShortcutsBtn'].forEach((id) => {
    const el = $(id);
    if (el) el.innerHTML = icon('keyboard');
  });
  $('searchIconSlot').innerHTML = icon('search', 'ic-sm');
  $('btnExportBackup').innerHTML = `${icon('download', 'ic-sm')}<span>Export</span>`;
  $('btnImportBackup').innerHTML = `${icon('upload', 'ic-sm')}<span>Import</span>`;
  $('btnNewFolder').innerHTML = `${icon('folderPlus', 'ic-sm')}<span>New Folder</span>`;
  $('btnNewDocHome').innerHTML = `${icon('filePlus', 'ic-sm')}<span>New Document</span>`;
  $('btnNewDocFolder').innerHTML = `${icon('filePlus', 'ic-sm')}<span>New Document</span>`;
  $('folderBackBtn').innerHTML = icon('back');
  $('docBackBtn').innerHTML = icon('back');
  $('zoomOutBtn').innerHTML = icon('minus', 'ic-sm');
  $('zoomInBtn').innerHTML = icon('plus', 'ic-sm');
  $('zoomResetBtn').innerHTML = icon('reset', 'ic-sm');
  $('zoomLockBtn').innerHTML = icon('unlock', 'ic-sm');
  $('btnUploadDoc').innerHTML = `${icon('upload', 'ic-sm')}<span>Upload</span>`;
  $('btnExportPdf').innerHTML = `${icon('download', 'ic-sm')}<span>PDF</span>`;
  updateFitModeUI();
  const tbTog = $('toolbarToggle');
  if (tbTog) tbTog.innerHTML = icon('sliders', 'ic-sm');
  $('btnPresent').innerHTML = `${icon('play', 'ic-sm')}<span>Present</span>`;
  $('btnViewMode').innerHTML = `${icon('eye', 'ic-sm')}<span>View</span>`;
  $('sidebarToggle').innerHTML = icon('sidebar');

  // Toolbar tool icons
  const toolIcons = {
    select: 'cursor',
    pan: 'hand',
    pen: 'pen',
    highlighter: 'highlighter',
    eraser: 'eraser',
    laser: 'laser',
    rect: 'rect',
    line: 'line',
    arrow: 'arrow',
    sticky: 'sticky',
    image: 'image',
  };
  Object.entries(toolIcons).forEach(([tool, icName]) => {
    const btn = document.querySelector(`.toolBtn[data-tool="${tool}"]`);
    if (btn) btn.innerHTML = icon(icName);
  });
  $('lockBtn').innerHTML = toolState.locked ? icon('lock') : icon('unlock');
  $('fillToggle').innerHTML = icon('fill');
  $('btnUndo').innerHTML = icon('undo');
  $('btnRedo').innerHTML = icon('redo');
  $('btnClearPage').innerHTML = icon('trash');
  $('btnPrevSingle').innerHTML = icon('back');
  $('btnNextSingle').innerHTML = icon('next');
  $('btnExitSingle').innerHTML = icon('close');
  $('syncModalClose').innerHTML = icon('close');
  $('shortcutsCloseBtn').innerHTML = icon('close');
  const iosClose = $('iosInstallClose');
  if (iosClose) iosClose.innerHTML = icon('close');
  const iosSlot = $('iosShareIconSlot');
  if (iosSlot) iosSlot.innerHTML = icon('shareIos', 'ic-sm');
  const offSlot = $('offlineIconSlot');
  if (offSlot) offSlot.innerHTML = icon('wifiOff', 'ic-sm');
  const rvClose = $('rvCloseBtn');
  if (rvClose) rvClose.innerHTML = icon('close');
  const rvPrev = $('rvPrevBtn');
  if (rvPrev) rvPrev.innerHTML = icon('back');
  const rvNext = $('rvNextBtn');
  if (rvNext) rvNext.innerHTML = icon('next');
  const rvNav = $('rvNavBtn');
  if (rvNav) rvNav.innerHTML = `${icon('scrollView', 'ic-sm')}<span class="rvLabel">Pages</span>`;
  updateInstallUI();
  updateWakeLockUI();
  updateViewerRotateUI();
}

function updateThemeUI() {
  app.theme = applyThemeById(app.theme, { persist: false, notify: false });
}

function toggleTheme() {
  openThemeStudioModal();
}

function persistToolState() {
  putMeta('toolState', {
    color: toolState.color,
    fillColor: toolState.fillColor,
    fill: toolState.fill,
    strokeWidth: toolState.strokeWidth,
    strokeStyle: toolState.strokeStyle,
    locked: toolState.locked,
    laserColor: toolState.laserColor,
    laserSize: toolState.laserSize,
    laserFade: toolState.laserFade,
    laserMode: toolState.laserMode,
    spotlightShape: toolState.spotlightShape,
    spotlightSize: toolState.spotlightSize,
    eraserMode: toolState.eraserMode,
    stickyTheme: toolState.stickyTheme || 'yellow',
  }).catch(() => {});
}

// ---------- Firebase Google Cloud Sync & Single-Account Gate ----------

function setGoogleGateError(msg) {
  const el = $('googleGateError');
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
}

function showGoogleGate(errorMsg = '') {
  closeSyncModal();
  const gate = $('googleGate');
  if (gate) {
    gate.classList.add('open');
    gate.setAttribute('aria-hidden', 'false');
  }
  setGoogleGateError(errorMsg);
}

function hideGoogleGate() {
  const gate = $('googleGate');
  if (gate) {
    gate.classList.remove('open');
    gate.setAttribute('aria-hidden', 'true');
  }
  setGoogleGateError('');
}

function updateAccountUI(user) {
  const accRow = $('cloudAccountRow');
  const signedOutBox = $('cloudSignedOutBox');
  const syncBtn = $('btnVerifySync');
  const deltaPrefs = $('syncDeltaPrefs');
  if (user) {
    if (accRow) accRow.style.display = 'flex';
    if (deltaPrefs) deltaPrefs.style.display = 'flex';
    if (signedOutBox) signedOutBox.style.display = 'none';
    if (syncBtn) syncBtn.style.display = 'inline-flex';
    const nameEl = $('cloudUserName');
    const emailEl = $('cloudUserEmail');
    const avEl = $('cloudAvatar');
    if (nameEl) nameEl.textContent = user.displayName || 'CODE BREAKER';
    if (emailEl) emailEl.textContent = user.email || 'Authorized account';
    if (avEl) {
      avEl.textContent = '';
      if (user.photoURL) {
        const img = document.createElement('img');
        img.src = user.photoURL;
        img.alt = user.displayName || 'Account';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
          avEl.textContent = (user.displayName || user.email || 'A').charAt(0).toUpperCase();
        };
        avEl.appendChild(img);
      } else {
        avEl.textContent = (user.displayName || user.email || 'A').charAt(0).toUpperCase();
      }
    }
  } else {
    if (accRow) accRow.style.display = 'none';
    if (deltaPrefs) deltaPrefs.style.display = 'none';
    if (signedOutBox) signedOutBox.style.display = 'flex';
    if (syncBtn) syncBtn.style.display = 'none';
  }
}

function updateSyncUI(info = getSyncInfo()) {
  const state = info?.state || 'signed_out';
  const error = info?.error || '';
  const queued = Number(info?.queuedCount) || 0;
  const progTotal = info?.progress?.total || 0;
  const progDone = info?.progress?.done || 0;
  const lastVerifiedSummary = info?.lastVerifiedSummary || null;
  const lastSyncAt = Number(info?.lastSyncAt) || 0;

  let shortLabel = 'Local';
  if (state === 'syncing') {
    shortLabel = progTotal > 0 ? `${progDone}/${progTotal}` : 'Syncing';
  } else if (state === 'online') {
    shortLabel = queued > 0 ? `Sync (${queued})` : 'Synced';
  } else if (state === 'connecting') {
    shortLabel = 'Connecting';
  } else if (state === 'offline') {
    shortLabel = queued > 0 ? `Offline (${queued})` : 'Offline';
  } else if (state === 'error') {
    shortLabel = 'Retry';
  }

  [
    ['homeSyncBtn', 'homeSyncLabel'],
    ['folderSyncBtn', 'folderSyncLabel'],
    ['docSyncBtn', 'docSyncLabel'],
  ].forEach(([btnId, lblId]) => {
    const btn = $(btnId);
    const lbl = $(lblId);
    if (btn) btn.dataset.state = state;
    if (lbl) lbl.textContent = shortLabel;
  });

  const chkAuto = $('chkAutoSyncNew');
  if (chkAuto) chkAuto.checked = info?.autoSyncNewPages !== false;
  const pendingEl = $('syncPendingBadge');
  if (pendingEl) pendingEl.textContent = `${queued} pending change${queued === 1 ? '' : 's'}`;
  const lastAtEl = $('syncLastAt');
  if (lastAtEl) lastAtEl.textContent = lastSyncAt > 0 ? `Last synced ${formatRelative(lastSyncAt)}` : 'Delta sync ready';

  updateAccountUI(info?.user || null);

  const banner = $('syncBanner');
  const title = $('syncBannerTitle');
  const desc = $('syncBannerDesc');
  const progWrap = $('syncProgressWrap');
  const progFill = $('syncProgressFill');
  const progLabel = $('syncProgressLabel');

  if (banner && title && desc) {
    banner.dataset.state = state;
    if (state === 'online') {
      title.textContent = queued > 0 ? `${queued} new change${queued === 1 ? '' : 's'} ready` : 'Cloud Sync Ready';
      if (lastVerifiedSummary) {
        const localTotal = lastVerifiedSummary.totalImages || 0;
        const remoteTotal = lastVerifiedSummary.remoteImages ?? localTotal;
        if (lastVerifiedSummary.failed > 0) {
          desc.textContent = `Synced ${localTotal} screenshot${localTotal === 1 ? '' : 's'} · ${lastVerifiedSummary.failed} failed — tap Sync Now.`;
        } else if (lastVerifiedSummary.missing > 0) {
          desc.textContent = `Synced ${localTotal} screenshot${localTotal === 1 ? '' : 's'} · ${lastVerifiedSummary.missing} not uploaded from PC yet.`;
        } else if (remoteTotal === 0 && localTotal === 0) {
          desc.textContent = 'Connected — new pages sync on demand without reloading old files.';
        } else {
          desc.textContent = `${localTotal} screenshot${localTotal === 1 ? '' : 's'} stored locally. Only new & edited pages sync.`;
        }
      } else {
        desc.textContent = 'Local-first active. No full downloads on reload — only new pages sync.';
      }
    } else if (state === 'syncing') {
      title.textContent = 'Syncing changes…';
      desc.textContent = 'Uploading & downloading missing pages only.';
    } else if (state === 'connecting') {
      title.textContent = 'Connecting to Firebase…';
      desc.textContent = error || 'Reconnecting automatically in background.';
    } else if (state === 'offline') {
      title.textContent = queued > 0 ? `Offline · ${queued} change${queued === 1 ? '' : 's'} queued` : 'Offline — saved locally';
      desc.textContent = error || 'Edits save on this device and wait until you sync.';
    } else if (state === 'error') {
      title.textContent = 'Action needed';
      desc.textContent = error || 'Tap Sync Now to retry.';
    } else {
      title.textContent = 'Local-first storage active';
      desc.textContent = 'All pages open instantly from this device. Sign in with Google only when you want cloud backup.';
    }
  }

  if (progWrap && progFill && progLabel) {
    if (state === 'syncing' && (progTotal > 0 || info?.progress?.label)) {
      progWrap.style.display = 'block';
      const pct = progTotal > 0 ? Math.min(100, Math.round((progDone / progTotal) * 100)) : 20;
      progFill.style.width = `${Math.max(8, pct)}%`;
      progLabel.textContent = info?.progress?.label || `${progDone} / ${progTotal} (${pct}%)`;
    } else {
      progWrap.style.display = 'none';
    }
  }
}

function openSyncModal() {
  updateSyncUI(getSyncInfo());
  $('syncModal').classList.add('open');
}

function closeSyncModal() {
  $('syncModal').classList.remove('open');
}

// ---------- Bidirectional Merge & Local Reconciliation Callbacks ----------

function buildLocalMergePayload() {
  const folders = app.folders.map((f) => ({
    id: f.id,
    name: f.name,
    createdAt: f.createdAt || Date.now(),
    updatedAt: f.updatedAt || f.createdAt || Date.now(),
  }));
  const docs = [];
  const pages = [];
  const elements = [];

  for (const doc of app.documents) {
    docs.push({
      id: doc.id,
      name: doc.name,
      folderId: doc.folderId || null,
      createdAt: doc.createdAt || Date.now(),
      updatedAt: doc.updatedAt || doc.createdAt || Date.now(),
      zoom: doc.zoom || 1,
      zoomLocked: !!doc.zoomLocked,
      pageOrder: (doc.pages || []).map((p) => p.id),
    });
    for (const pg of doc.pages || []) {
      pages.push({
        docId: doc.id,
        id: pg.id,
        width: pg.width || 800,
        height: pg.height || 1131,
        blankImage: !!pg.blankImage,
        annotationsHidden: !!pg.annotationsHidden,
        starred: !!pg.starred,
        tag: pg.tag || '',
        note: typeof pg.note === 'string' ? pg.note : '',
        pageElement: pg.pageElement || null,
        updatedAt: pg.updatedAt || doc.updatedAt || 0,
      });
      const inst = pageInstances[pg.id];
      const items = inst ? inst.elements : pg.elements || [];
      if (items.length > 0 || pg.elementsUpdatedAt) {
        elements.push({
          docId: doc.id,
          pageId: pg.id,
          items: items.map((el) => {
            const c = { ...el };
            delete c._img;
            return c;
          }),
          updatedAt: pg.elementsUpdatedAt || pg.updatedAt || 0,
        });
      }
    }
  }
  return { folders, docs, pages, elements };
}

function getLocalImageStatusList() {
  const out = [];
  for (const doc of app.documents) {
    for (const pg of doc.pages || []) {
      out.push({
        docId: doc.id,
        pageId: pg.id,
        blankImage: !!pg.blankImage,
        hasLocalImage: !!pg.baseDataUrl,
        imageHash: pg.imageHash || '',
        width: pg.width || 800,
        height: pg.height || 1131,
        updatedAt: pg.updatedAt || Date.now(),
      });
    }
  }
  return out;
}

async function getLocalImageDataUrl(docId, pageId) {
  const doc = app.documents.find((d) => d.id === docId);
  const pg = doc?.pages?.find((p) => p.id === pageId);
  if (pg && pg.baseDataUrl) return pg.baseDataUrl;
  const localIm = await getPageImage(docId, pageId).catch(() => null);
  if (localIm && localIm.baseDataUrl) {
    if (pg) {
      pg.baseDataUrl = localIm.baseDataUrl;
      if (localIm.hash) pg.imageHash = localIm.hash;
    }
    return localIm.baseDataUrl;
  }
  return null;
}

function updateLocalImageHash(docId, pageId, hash) {
  const doc = app.documents.find((d) => d.id === docId);
  const pg = doc?.pages?.find((p) => p.id === pageId);
  if (!pg || !hash) return;
  pg.imageHash = hash;
  if (pg.baseDataUrl) {
    putPageImage(docId, pageId, pg.baseDataUrl, pg.width, pg.height, hash).catch(() => {});
  }
}

async function applyServerManifest(manifest) {
  if (!manifest) return;
  const tombs = manifest.tombstones || { folders: {}, docs: {}, pages: {} };

  // Remove locally deleted items that have newer tombstones
  for (const [fid, ts] of Object.entries(tombs.folders || {})) {
    const f = app.folders.find((x) => x.id === fid);
    if (f && ts > (f.updatedAt || f.createdAt || 0)) {
      handleRemoteFolderDel(fid);
    }
  }
  for (const [did, ts] of Object.entries(tombs.docs || {})) {
    const d = app.documents.find((x) => x.id === did);
    if (d && ts > (d.updatedAt || 0)) {
      handleRemoteDocDel(did);
    }
  }

  mergeRemoteFolders(manifest.folders || []);
  mergeRemoteDocs(manifest.docs || []);

  // Build pagesTree keyed by docId
  const pagesTree = {};
  for (const pm of manifest.pages || []) {
    if (!pm || !pm.docId || !pm.id) continue;
    if (!pagesTree[pm.docId]) pagesTree[pm.docId] = {};
    pagesTree[pm.docId][pm.id] = pm;
  }
  await mergeRemotePagesTree(pagesTree);

  // Remove pages deleted on server
  for (const [k, ts] of Object.entries(tombs.pages || {})) {
    const parts = String(k).split('::');
    if (parts.length !== 2) continue;
    const [did, pid] = parts;
    const doc = app.documents.find((x) => x.id === did);
    const pg = doc?.pages?.find((p) => p.id === pid);
    if (pg && ts > (pg.updatedAt || 0)) {
      handleRemotePageDel(did, pid);
    }
  }

  // Merge elements per doc
  const elsByDoc = {};
  for (const em of manifest.elements || []) {
    if (!em || !em.docId || !em.pageId) continue;
    if (!elsByDoc[em.docId]) elsByDoc[em.docId] = {};
    elsByDoc[em.docId][em.pageId] = { items: em.items || [], updatedAt: em.updatedAt || 0 };
  }
  for (const [docId, map] of Object.entries(elsByDoc)) {
    mergeRemoteDocElements(docId, map);
  }
}

let _dashRefreshTimer = null;
function scheduleDashboardRefresh(delay = 120) {
  if (_dashRefreshTimer) return;
  _dashRefreshTimer = setTimeout(() => {
    _dashRefreshTimer = null;
    if ($('screenHome').classList.contains('active')) renderHome();
    else if ($('screenFolder').classList.contains('active')) renderFolder();
  }, delay);
}

async function applyRemoteImage(docId, pageId, baseDataUrl, width, height, hash = '') {
  if (!baseDataUrl) return false;
  const doc = app.documents.find((d) => d.id === docId);
  const pg = doc ? (doc.pages || []).find((p) => p.id === pageId) : null;
  const w = width || pg?.width || 800;
  const h = height || pg?.height || 1131;

  // Always persist to IndexedDB even if doc/page metadata hasn't merged yet
  let savedOk = true;
  try {
    await putPageImage(docId, pageId, baseDataUrl, w, h, hash);
  } catch (_) {
    savedOk = false;
  }

  if (!pg) return savedOk;
  pg.baseDataUrl = baseDataUrl;
  if (hash) pg.imageHash = hash;
  pg.width = w;
  pg.height = h;
  const inst = pageInstances[pageId];
  if (inst) inst.updatePageImage(baseDataUrl);
  setMobilePageImage(pageId, baseDataUrl);
  scheduleDashboardRefresh(120);
  return savedOk;
}

function mergeRemoteFolders(remoteFolders) {
  let changed = false;
  const localMap = new Map(app.folders.map((f) => [f.id, f]));
  const tombs = getLocalTombstones().folders || {};
  for (const rf of remoteFolders || []) {
    if (!rf || !rf.id || rf._by === CLIENT_ID) continue;
    const ts = rf.updatedAt || rf.createdAt || 0;
    if ((tombs[rf.id] || 0) > ts) continue;
    const existing = localMap.get(rf.id);
    if (!existing || existing.name !== rf.name || ts > (existing.updatedAt || 0)) {
      const clean = { id: rf.id, name: rf.name, createdAt: rf.createdAt || Date.now(), updatedAt: ts || Date.now() };
      localMap.set(rf.id, clean);
      putFolder(clean).catch(() => {});
      changed = true;
    }
  }
  if (changed) {
    app.folders = Array.from(localMap.values()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if ($('screenHome').classList.contains('active')) renderHome();
  }
}

function handleRemoteFolderDel(folderId) {
  if (!folderId) return;
  const before = app.folders.length;
  app.folders = app.folders.filter((f) => f.id !== folderId);
  if (app.folders.length === before) return;
  deleteFolderLocal(folderId).catch(() => {});
  for (const d of app.documents) {
    if (d.folderId === folderId) {
      d.folderId = null;
      putDocMeta({
        id: d.id,
        name: d.name,
        folderId: null,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        zoom: d.zoom,
        zoomLocked: !!d.zoomLocked,
        pageOrder: (d.pages || []).map((p) => p.id),
      }).catch(() => {});
    }
  }
  if (currentFolderId === folderId) goHome();
  else if ($('screenHome').classList.contains('active')) renderHome();
}

function mergeRemoteDocs(remoteDocs) {
  let changed = false;
  const localMap = new Map(app.documents.map((d) => [d.id, d]));
  const tombs = getLocalTombstones().docs || {};

  for (const rd of remoteDocs || []) {
    if (!rd || !rd.id || rd._by === CLIENT_ID) continue;
    const remoteUpdated = rd.updatedAt || 0;
    if ((tombs[rd.id] || 0) > remoteUpdated) continue;
    const existing = localMap.get(rd.id);
    if (!existing) {
      const doc = {
        id: rd.id,
        name: rd.name,
        folderId: rd.folderId || null,
        createdAt: rd.createdAt || Date.now(),
        updatedAt: remoteUpdated || Date.now(),
        zoom: rd.zoom || 1,
        zoomLocked: !!rd.zoomLocked,
        pageOrder: Array.isArray(rd.pageOrder) ? rd.pageOrder : [],
        pages: [],
      };
      localMap.set(rd.id, doc);
      putDocMeta({
        id: doc.id,
        name: doc.name,
        folderId: doc.folderId,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        zoom: doc.zoom,
        zoomLocked: doc.zoomLocked,
        pageOrder: doc.pageOrder,
      }).catch(() => {});
      changed = true;
    } else {
      const existingOrder = Array.isArray(existing.pageOrder) ? existing.pageOrder : [];
      const remoteOrder = Array.isArray(rd.pageOrder) ? rd.pageOrder : [];
      const unionOrder = [];
      const seenOrder = new Set();
      for (const pid of remoteOrder) {
        if (pid && !seenOrder.has(pid)) { seenOrder.add(pid); unionOrder.push(pid); }
      }
      for (const pid of existingOrder) {
        if (pid && !seenOrder.has(pid)) { seenOrder.add(pid); unionOrder.push(pid); }
      }
      if (remoteUpdated > (existing.updatedAt || 0) || unionOrder.length > existingOrder.length) {
        if (remoteUpdated > (existing.updatedAt || 0)) {
          existing.name = rd.name;
          existing.folderId = rd.folderId || null;
          existing.updatedAt = remoteUpdated;
          existing.zoom = rd.zoom || existing.zoom || 1;
          existing.zoomLocked = !!rd.zoomLocked;
        }
        existing.pageOrder = unionOrder;
        putDocMeta({
          id: existing.id,
          name: existing.name,
          folderId: existing.folderId,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
          zoom: existing.zoom,
          zoomLocked: existing.zoomLocked,
          pageOrder: existing.pageOrder,
        }).catch(() => {});
        changed = true;
      }
    }
  }

  if (changed) {
    app.documents = Array.from(localMap.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if ($('screenHome').classList.contains('active')) renderHome();
    else if ($('screenFolder').classList.contains('active')) renderFolder();
    else if (currentDocId) {
      const cur = getCurrentDoc();
      if (cur) $('docTitle').textContent = cur.name;
    }
  }
}

function handleRemoteDocDel(docId) {
  if (!docId) return;
  const target = app.documents.find((d) => d.id === docId);
  if (!target) return;
  const pids = (target.pages || []).map((p) => p.id);
  app.documents = app.documents.filter((d) => d.id !== docId);
  deleteDocLocal(docId, pids).catch(() => {});
  if (currentDocId === docId) closeDoc();
  else if ($('screenHome').classList.contains('active')) renderHome();
  else if ($('screenFolder').classList.contains('active')) renderFolder();
}

async function mergeRemotePagesTree(pagesTree) {
  if (!pagesTree || typeof pagesTree !== 'object') return;
  let currentDocChanged = false;
  const tombs = getLocalTombstones().pages || {};

  for (const [docId, pagesObj] of Object.entries(pagesTree)) {
    const doc = app.documents.find((d) => d.id === docId);
    if (!doc || !pagesObj || typeof pagesObj !== 'object') continue;
    const existingMap = new Map((doc.pages || []).map((p) => [p.id, p]));

    const metaWrites = [];
    const missingEntries = [];
    for (const [pageId, pm] of Object.entries(pagesObj)) {
      if (!pm || pm._by === CLIENT_ID) continue;
      if ((tombs[`${docId}::${pageId}`] || 0) > (pm.updatedAt || 0)) continue;
      const ex = existingMap.get(pageId);
      if (!ex) {
        missingEntries.push([pageId, pm]);
      } else if ((pm.updatedAt || 0) > (ex.updatedAt || 0)) {
        ex.width = pm.width || ex.width;
        ex.height = pm.height || ex.height;
        ex.blankImage = !!pm.blankImage;
        ex.annotationsHidden = !!pm.annotationsHidden;
        ex.starred = !!pm.starred;
        ex.tag = pm.tag || '';
        if (typeof pm.note === 'string') ex.note = pm.note;
        ex.pageElement = pm.pageElement || ex.pageElement;
        ex.updatedAt = pm.updatedAt || ex.updatedAt;
        metaWrites.push(putPageMeta(docId, ex).catch(() => {}));
        const inst = pageInstances[pageId];
        if (inst) {
          if (pm.pageElement) inst.pageElement = { ...pm.pageElement };
          inst.invalidateCache();
          inst.scheduleRender();
          inst.updateThumbnail();
        }
        if (docId === currentDocId) currentDocChanged = true;
      }
    }

    if (missingEntries.length > 0) {
      // Hydrate all new pages' cached IndexedDB images in parallel (10× faster!)
      const cachedResults = await Promise.all(
        missingEntries.map(([pageId, pm]) =>
          !pm.blankImage ? getPageImage(docId, pageId).catch(() => null) : Promise.resolve(null)
        )
      );
      for (let i = 0; i < missingEntries.length; i++) {
        const [pageId, pm] = missingEntries[i];
        const cachedIm = cachedResults[i];
        const np = {
          id: pageId,
          width: pm.width || cachedIm?.width || 800,
          height: pm.height || cachedIm?.height || 1131,
          blankImage: !!pm.blankImage,
          annotationsHidden: !!pm.annotationsHidden,
          starred: !!pm.starred,
          tag: pm.tag || '',
          note: typeof pm.note === 'string' ? pm.note : '',
          pageElement: pm.pageElement || null,
          updatedAt: pm.updatedAt || 0,
          elementsUpdatedAt: 0,
          elements: [],
          baseDataUrl: cachedIm?.baseDataUrl || null,
          imageHash: cachedIm?.hash || '',
        };
        existingMap.set(pageId, np);
        metaWrites.push(putPageMeta(docId, np).catch(() => {}));
        if (docId === currentDocId) currentDocChanged = true;
      }
    }
    if (metaWrites.length > 0) {
      await Promise.all(metaWrites);
    }

    const order = Array.isArray(doc.pageOrder) ? doc.pageOrder : [];
    const ordered = [];
    for (const pid of order) {
      if (existingMap.has(pid)) {
        ordered.push(existingMap.get(pid));
        existingMap.delete(pid);
      }
    }
    let appendedOrder = false;
    for (const leftover of existingMap.values()) {
      ordered.push(leftover);
      appendedOrder = true;
    }
    doc.pages = ordered;
    const nextOrder = ordered.map((p) => p.id);
    if (appendedOrder || nextOrder.length !== order.length) {
      doc.pageOrder = nextOrder;
      await putDocMeta({
        id: doc.id,
        name: doc.name,
        folderId: doc.folderId || null,
        createdAt: doc.createdAt || Date.now(),
        updatedAt: doc.updatedAt || Date.now(),
        zoom: doc.zoom || 1,
        zoomLocked: !!doc.zoomLocked,
        pageOrder: nextOrder,
      }).catch(() => {});
    }
  }

  if (currentDocChanged && currentDocId) {
    renderDocument();
  } else if ($('screenHome').classList.contains('active')) {
    renderHome();
  } else if ($('screenFolder').classList.contains('active')) {
    renderFolder();
  }
}

function handleRemotePageDel(docId, pageId) {
  const doc = app.documents.find((d) => d.id === docId);
  if (!doc) return;
  const before = (doc.pages || []).length;
  doc.pages = (doc.pages || []).filter((p) => p.id !== pageId);
  if (doc.pages.length === before) return;
  deletePageLocal(docId, pageId).catch(() => {});
  if (docId === currentDocId) renderDocument();
}

function mergeRemoteDocElements(docId, elsMap) {
  if (!elsMap) return;
  const doc = app.documents.find((d) => d.id === docId);
  if (!doc) return;
  let needsMobileRefit = false;

  for (const [pageId, payload] of Object.entries(elsMap)) {
    if (!payload || payload._by === CLIENT_ID) continue;
    const pg = (doc.pages || []).find((p) => p.id === pageId);
    if (!pg) continue;
    const items = Array.isArray(payload.items) ? payload.items : [];
    const incomingTs = Number(payload.updatedAt) || 0;
    const localTs = Number(pg.elementsUpdatedAt) || 0;
    const localEmpty = !Array.isArray(pg.elements) || pg.elements.length === 0;
    if (!(localEmpty && localTs === 0 && items.length > 0)) {
      if (incomingTs < localTs) continue;
      if (incomingTs === localTs && !localEmpty) continue;
    }

    const prevMargin = _renderedAsMobile ? JSON.stringify(computeSmartPageCrop(pg)) : '';
    pg.elements = items;
    pg.elementsUpdatedAt = incomingTs || Date.now();
    putPageElements(docId, pageId, items, pg.elementsUpdatedAt).catch(() => {});
    if (docId === currentDocId) {
      const inst = pageInstances[pageId];
      if (inst) inst.applyRemoteElements(items);
      if (_renderedAsMobile) {
        const nextMargin = JSON.stringify(computeSmartPageCrop(pg));
        if (prevMargin !== nextMargin) needsMobileRefit = true;
        else updateMobilePageAnnotations(pg);
      }
    }
  }

  if (needsMobileRefit && docId === currentDocId && _renderedAsMobile) {
    _restoreLastPageForDoc = doc.id;
    renderDocument();
  }
}

const syncCallbacks = {
  onStateChange: updateSyncUI,
  onAuthChanged: (user) => {
    updateAccountUI(user);
    // Local-first: NEVER force a login gate on startup or sign-out!
    hideGoogleGate();
  },
  onAuthError: (msg) => {
    showToast(msg || 'Cloud auth error', 'error');
  },
  buildLocalMergePayload,
  getPriorityDocId: () => currentDocId,
  getLocalImageStatusList,
  getLocalImageDataUrl,
  onLocalImageHashUpdated: updateLocalImageHash,
  applyRemoteManifest: applyServerManifest,
  onRemoteFolderPut: (folder) => mergeRemoteFolders([folder]),
  onRemoteFolderDel: handleRemoteFolderDel,
  onRemoteDocPut: (docMeta) => mergeRemoteDocs([docMeta]),
  onRemoteDocDel: handleRemoteDocDel,
  onRemotePagePut: (docId, pageMeta) => {
    if (docId && pageMeta && pageMeta.id) {
      mergeRemotePagesTree({ [docId]: { [pageMeta.id]: pageMeta } });
    }
  },
  onRemotePageDel: handleRemotePageDel,
  onRemoteElementsPut: (docId, pageId, items, updatedAt) => {
    mergeRemoteDocElements(docId, {
      [pageId]: { items, updatedAt, _by: 'remote' },
    });
  },
  onRemoteImagePut: (docId, pageId, baseDataUrl, width, height, hash) => {
    return applyRemoteImage(docId, pageId, baseDataUrl, width, height, hash);
  },
  onRemoteImageMissing: (_docId, pageId) => {
    const rec = _gpdfCanvases.get(pageId);
    if (rec && rec.sheet) rec.sheet.classList.remove('loading');
  },
};

// ---------- Persistence Helpers ----------

function saveDocMeta(doc) {
  doc.updatedAt = Date.now();
  const meta = {
    id: doc.id,
    name: doc.name,
    folderId: doc.folderId || null,
    createdAt: doc.createdAt || Date.now(),
    updatedAt: doc.updatedAt,
    zoom: doc.zoom || 1,
    zoomLocked: !!doc.zoomLocked,
    pageOrder: (doc.pages || []).map((p) => p.id),
  };
  showSaveStatus('Saving…');
  putDocMeta(meta)
    .then(() => showSaveStatus('Saved', 'ok'))
    .catch(() => showSaveStatus('Error', 'err'));
  pushDocMeta(meta);
}

const canvasHooks = {
  getToolState: () => toolState,
  getMode: () => mode,
  isMobile: () => IS_MOBILE,
  isShiftHeld: () => shiftHeld,
  isGestureActive: () => !!(_mobileGesture && _mobileGesture.kind),
  onFocusPage: (pageId, block) => {
    $$('.pageBlock').forEach((b) => b.classList.remove('focused'));
    block.classList.add('focused');
    activePageId = pageId;
    updateSidebarActive();
    updateHistoryButtons();
  },
  onClearPageSelection: () => clearPageSelection(),
  onReturnToDefault: () => returnToDefault(),
  onToast: (msg, type) => showToast(msg, type),
  onHistoryChange: () => updateHistoryButtons(),
  onThumbnailDirty: (pg) => {
    const thumb = document.querySelector(`.pgThumb[data-page-id="${pg.id}"] .thumbCanvas`);
    if (thumb) renderPageThumbnail(pg, thumb);
  },
  onInsertImage: (inst, x, y) => insertImageAt(inst, x, y),
  onPromptTapeLabel: (currentLabel) => promptModal({
    title: 'Cloze Tape Label',
    message: 'Optional cue shown on the tape before revealing:',
    defaultValue: currentLabel || '',
    placeholder: 'e.g. Formula / Final Answer',
  }),
  onSaveElements: (pg, elements, updatedAt) => {
    const doc = getCurrentDoc();
    if (!doc) return;
    pg.elementsUpdatedAt = updatedAt;
    showSaveStatus('Saving…');
    putPageElements(doc.id, pg.id, elements, updatedAt)
      .then(() => showSaveStatus('Saved', 'ok'))
      .catch(() => showSaveStatus('Error', 'err'));
    pushPageElements(doc.id, pg.id, elements, updatedAt);
    doc.updatedAt = updatedAt;
    putDocMeta({
      id: doc.id,
      name: doc.name,
      folderId: doc.folderId || null,
      createdAt: doc.createdAt || Date.now(),
      updatedAt,
      zoom: doc.zoom || 1,
      zoomLocked: !!doc.zoomLocked,
      pageOrder: doc.pages.map((p) => p.id),
    }).catch(() => {});
  },
  onSavePageMeta: (pg) => {
    const doc = getCurrentDoc();
    if (!doc) return;
    pg.updatedAt = Date.now();
    showSaveStatus('Saving…');
    putPageMeta(doc.id, pg)
      .then(() => showSaveStatus('Saved', 'ok'))
      .catch(() => showSaveStatus('Error', 'err'));
    pushPageMeta(doc.id, pg);
  },
  onSavePageImage: (pg) => {
    const doc = getCurrentDoc();
    if (!doc) return;
    putPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height).catch(() => {});
    if (pg.baseDataUrl) pushPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height);
  },
};

// ---------- Tool State ----------

function setActiveTool(n) {
  if (mode === 'view' && n !== 'laser') return;
  toolState.tool = n;
  $$('.toolBtn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === n));
  updateCursor();
  updateLaserBar();
  onToolOrModeChanged();
}

function returnToDefault() {
  if (toolState.tool === 'select' || toolState.tool === 'pan' || toolState.tool === 'laser') return;
  if (toolState.locked) return;
  setActiveTool('pan');
}

function updateCursor() {
  const cur =
    {
      pan: 'grab',
      select: 'default',
      pen: 'crosshair',
      highlighter: 'crosshair',
      eraser: 'crosshair',
      rect: 'crosshair',
      line: 'crosshair',
      arrow: 'crosshair',
      text: 'text',
      sticky: 'copy',
      image: 'copy',
      laser: 'crosshair',
    }[toolState.tool] || 'default';
  // Allow native 1-finger vertical/horizontal scrolling when in Read/Pan mode on touch devices
  const touchMode =
    toolState.tool === 'pan' && mode !== 'view'
      ? (mobileFitMode === 'full' ? 'pan-x pan-y pinch-zoom' : 'pan-y pinch-zoom')
      : 'none';
  $$('.pageCanvas').forEach((c) => {
    c.style.cursor = cur;
    c.style.touchAction = touchMode;
  });
}

function setMobileChromeHidden(hidden) {
  const next = !!hidden;
  if (_gpdfChromeHidden === next) return;
  _gpdfChromeHidden = next;
  const sc = $('screenDoc');
  if (sc) sc.classList.toggle('chrome-hidden', next);
}

function updateZoomResetUI() {
  const btn = $('dockZoomResetBtn');
  if (!btn) return;
  const show = _gpdfZoom > 1.05;
  btn.hidden = !show;
  if (show) btn.textContent = `${_gpdfZoom.toFixed(1).replace(/\.0$/, '')}×`;
  if (_gpdfFeedEl) _gpdfFeedEl.classList.toggle('is-zoomed', show);
}

function resetMobileZoom() {
  _gpdfZoom = 1;
  if (_gpdfZoomWrapEl) {
    _gpdfZoomWrapEl.style.width = '100%';
  }
  const scroll = $('docScroll');
  if (scroll && mobileReadLayout === 'scroll') {
    scroll.scrollLeft = 0;
  }
  if (mobileReadLayout === 'swipe' && _gpdfCanvases.size > 0) {
    const rec = _gpdfCanvases.get(activePageId);
    if (rec && rec.zoomInner) rec.zoomInner.style.width = '100%';
    if (rec && rec.pane) rec.pane.scrollLeft = 0;
  }
  updateZoomResetUI();
}

function updateReaderDockUI() {
  const layoutBtn = $('dockLayoutBtn');
  if (layoutBtn) {
    const isSwipe = mobileReadLayout === 'swipe';
    layoutBtn.innerHTML = `${icon(isSwipe ? 'swipeView' : 'scrollView', 'ic-sm')}<span>${isSwipe ? 'Swipe' : 'Scroll'}</span>`;
    layoutBtn.classList.toggle('active', isSwipe);
    layoutBtn.title = isSwipe ? 'Switch to continuous vertical scroll' : 'Switch to one-page swipe mode';
  }
  const compactBtn = $('dockCompactBtn');
  if (compactBtn) {
    compactBtn.innerHTML = icon('compact', 'ic-sm');
    compactBtn.classList.toggle('active', mobileCompactMode);
    compactBtn.title = mobileCompactMode ? 'Compact mode ON (tap for spacing)' : 'Compact edge-to-edge feed';
  }
  const fsBtn = $('dockFullscreenBtn');
  if (fsBtn) {
    fsBtn.innerHTML = icon('maximize', 'ic-sm');
    fsBtn.title = 'Open fullscreen revision viewer';
  }
  const fitBtn = $('dockFitBtn');
  if (fitBtn) {
    const isFull = mobileFitMode === 'full';
    fitBtn.innerHTML = icon(isFull ? 'fullCanvas' : 'fitSmart', 'ic-sm');
    fitBtn.classList.toggle('active', isFull);
    fitBtn.title = isFull ? 'Switch to Smart Auto-Fit (zero crop)' : 'Switch to Full PC Canvas';
  }
  updateZoomResetUI();
}

function toggleMobileCompactMode() {
  mobileCompactMode = !mobileCompactMode;
  putMeta('mobileCompactMode', mobileCompactMode).catch(() => {});
  if (_gpdfFeedEl) _gpdfFeedEl.classList.toggle('is-compact', mobileCompactMode);
  updateReaderDockUI();
  refreshPageNavSheet();
  showToast(mobileCompactMode ? 'Compact edge-to-edge ON' : 'Standard spacing ON', 'success');
}

function updateFitModeUI() {
  updateReaderDockUI();
  const btn = $('btnFitMode');
  if (!btn) return;
  if (mobileFitMode === 'full') {
    btn.textContent = 'Fit';
    btn.classList.add('active-fit');
    btn.title = 'Tap to switch to Smart Auto-Fit';
  } else {
    btn.textContent = 'Full';
    btn.classList.remove('active-fit');
    btn.title = 'Tap to show full PC canvas';
  }
}

function toggleMobileFitMode() {
  const doc = getCurrentDoc();
  mobileFitMode = mobileFitMode === 'full' ? 'smart' : 'full';
  _gpdfZoom = 1;
  putMeta('mobileFitMode', mobileFitMode).catch(() => {});
  updateFitModeUI();
  if (doc) _restoreLastPageForDoc = doc.id;
  renderDocument();
  showToast(mobileFitMode === 'full' ? 'Full PC canvas' : 'Smart Auto-Fit', 'success');
}

function toggleMobileReadLayout() {
  const doc = getCurrentDoc();
  mobileReadLayout = mobileReadLayout === 'swipe' ? 'scroll' : 'swipe';
  _gpdfZoom = 1;
  putMeta('mobileReadLayout', mobileReadLayout).catch(() => {});
  setMobileChromeHidden(false);
  updateReaderDockUI();
  if (doc) _restoreLastPageForDoc = doc.id;
  renderDocument();
  showToast(mobileReadLayout === 'swipe' ? 'Swipe mode' : 'Scroll mode', 'success');
}

// ---------- PWA Install, Offline Banner & Wake Lock ----------

function updateInstallUI() {
  const showInstall = !_pwaIsInstalled && (!!_deferredInstallPrompt || _pwaIsIOS);
  const homeBtn = $('homeInstallBtn');
  if (homeBtn) {
    homeBtn.hidden = !showInstall;
    if (showInstall) {
      homeBtn.innerHTML = `${icon('install', 'ic-sm')}<span>Install</span>`;
    }
  }
  const navBtn = $('navInstallBtn');
  if (navBtn) {
    navBtn.hidden = !showInstall;
    if (showInstall) {
      navBtn.innerHTML = `${icon('install', 'ic-sm')}<span>Install</span>`;
    }
  }
}

function openIOSInstallModal() {
  const modal = $('iosInstallModal');
  if (!modal) return;
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeIOSInstallModal() {
  const modal = $('iosInstallModal');
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
}

async function triggerPWAInstall() {
  if (_deferredInstallPrompt) {
    try {
      await _deferredInstallPrompt.prompt();
      const { outcome } = await _deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        _pwaIsInstalled = true;
        _deferredInstallPrompt = null;
        showToast('CODE BREAKER installed!', 'success');
      }
    } catch (_) {}
    updateInstallUI();
    return;
  }
  if (_pwaIsIOS) {
    closePageNavSheet();
    openIOSInstallModal();
  }
}

function updateOfflineBanner() {
  const banner = $('offlineBanner');
  if (!banner) return;
  banner.hidden = navigator.onLine !== false;
}

function initPWA() {
  const ua = (navigator.userAgent || '').toLowerCase();
  _pwaIsIOS = /iphone|ipad|ipod/.test(ua) && !window.MSStream;
  _pwaIsInstalled =
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    navigator.standalone === true;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    _deferredInstallPrompt = e;
    updateInstallUI();
  });

  window.addEventListener('appinstalled', () => {
    _pwaIsInstalled = true;
    _deferredInstallPrompt = null;
    updateInstallUI();
    showToast('App installed on home screen', 'success');
  });

  window.addEventListener('online', updateOfflineBanner);
  window.addEventListener('offline', updateOfflineBanner);
  updateOfflineBanner();
  updateInstallUI();

  if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
}

function updateWakeLockUI() {
  const active = !!_wakeLockSentinel || _wakeLockWanted;
  const rvBtn = $('rvWakeBtn');
  if (rvBtn) {
    rvBtn.innerHTML = `${icon(active ? 'wakeOn' : 'wakeOff', 'ic-sm')}<span class="rvLabel">${active ? 'Awake' : 'Sleep OK'}</span>`;
    rvBtn.classList.toggle('wake-active', active);
  }
  const navBtn = $('navWakeBtn');
  if (navBtn) {
    navBtn.innerHTML = `${icon(active ? 'wakeOn' : 'wakeOff', 'ic-sm')}<span>${active ? 'Awake ON' : 'Keep Awake'}</span>`;
    navBtn.classList.toggle('active', active);
  }
}

async function acquireWakeLock(silent = true) {
  if (!('wakeLock' in navigator) || !navigator.wakeLock) {
    if (!silent) showToast('Screen Wake Lock not supported on this browser', 'error');
    return false;
  }
  try {
    if (_wakeLockSentinel) return true;
    const sentinel = await navigator.wakeLock.request('screen');
    _wakeLockSentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (_wakeLockSentinel === sentinel) {
        _wakeLockSentinel = null;
        updateWakeLockUI();
      }
    });
    updateWakeLockUI();
    return true;
  } catch (_) {
    if (!silent) showToast('Could not keep screen awake', 'error');
    updateWakeLockUI();
    return false;
  }
}

async function releaseWakeLock() {
  const sentinel = _wakeLockSentinel;
  _wakeLockSentinel = null;
  if (sentinel) {
    try { await sentinel.release(); } catch (_) {}
  }
  updateWakeLockUI();
}

async function toggleWakeLock() {
  if (_wakeLockWanted || _wakeLockSentinel) {
    _wakeLockWanted = false;
    putMeta('wakeLockPreferred', false).catch(() => {});
    await releaseWakeLock();
    showToast('Screen sleep normal', 'success');
  } else {
    _wakeLockWanted = true;
    putMeta('wakeLockPreferred', true).catch(() => {});
    const ok = await acquireWakeLock(false);
    if (ok) showToast('Screen will stay awake', 'success');
    else {
      _wakeLockWanted = false;
      putMeta('wakeLockPreferred', false).catch(() => {});
      updateWakeLockUI();
    }
  }
}

// ---------- Edge-to-Edge Fullscreen Revision Viewer ----------

function updateViewerRotateUI() {
  const btn = $('rvRotateBtn');
  if (!btn) return;
  const active = _rvRotated || _rvNativeFs;
  btn.innerHTML = `${icon('rotateLandscape', 'ic-sm')}<span class="rvLabel">${_rvRotated ? 'Portrait' : 'Landscape'}</span>`;
  btn.classList.toggle('active', active);
}

function scheduleViewerChromeAutoHide() {
  clearTimeout(_rvChromeAutoHideTimer);
  if (!_rvOpen || _rvChromeHidden) return;
  _rvChromeAutoHideTimer = setTimeout(() => {
    if (_rvOpen && !_rvChromeHidden) {
      _rvChromeHidden = true;
      updateViewerChromeUI();
    }
  }, 3500);
}

function updateViewerChromeUI() {
  const overlay = $('revisionViewer');
  if (!overlay) return;
  overlay.classList.toggle('chrome-hidden', _rvChromeHidden);
  overlay.classList.toggle('controls-hidden', _rvChromeHidden);
  overlay.classList.toggle('is-rotated', _rvRotated);
  overlay.classList.toggle('night-invert', nightInvert);
  if (_rvChromeHidden) {
    clearTimeout(_rvChromeAutoHideTimer);
  } else {
    scheduleViewerChromeAutoHide();
  }
}

function updateViewerZoomUI() {
  const btn = $('rvZoomResetBtn');
  if (!btn) return;
  const zoomed = _rvScale > 1.05;
  btn.hidden = !zoomed;
  if (zoomed) btn.textContent = `${_rvScale.toFixed(1).replace(/\.0$/, '')}×`;
}

function updateViewerHeaderUI() {
  const entry = _rvPages[_rvIndex];
  const doc = getCurrentDoc();
  if (!entry || !doc) return;
  const pg = entry.pg;
  const counter = $('rvPageCounter');
  if (counter) counter.textContent = `${entry.idx + 1} / ${doc.pages.length}`;
  const starBtn = $('rvStarBtn');
  if (starBtn) {
    starBtn.innerHTML = icon(pg.starred ? 'starFilled' : 'star', 'ic-sm');
    starBtn.classList.toggle('starred', !!pg.starred);
  }
  const prevBtn = $('rvPrevBtn');
  if (prevBtn) prevBtn.disabled = _rvIndex <= 0;
  const nextBtn = $('rvNextBtn');
  if (nextBtn) nextBtn.disabled = _rvIndex >= _rvPages.length - 1;
}

function getViewerStageSize() {
  const stage = $('rvStage');
  if (stage && stage.clientWidth > 0 && stage.clientHeight > 0) {
    return { w: stage.clientWidth, h: stage.clientHeight };
  }
  return _rvRotated
    ? { w: window.innerHeight, h: window.innerWidth }
    : { w: window.innerWidth, h: window.innerHeight };
}

function layoutViewerSlides() {
  if (!_rvOpen) return;
  const { w, h } = getViewerStageSize();
  for (const rec of _rvSlides.values()) {
    const { srcW, srcH } = rec.crop;
    const scale = Math.min(w / Math.max(1, srcW), h / Math.max(1, srcH));
    const dispW = Math.max(1, Math.round(srcW * scale));
    const dispH = Math.max(1, Math.round(srcH * scale));
    rec.media.style.width = `${dispW}px`;
    rec.media.style.height = `${dispH}px`;
    if (rec.annotCanvas && rec.annotPainted) {
      paintViewerAnnotCanvas(rec.pg, rec.crop, rec.annotCanvas, dispW, dispH);
    }
  }
  applyViewerTrackPosition(false);
  applyViewerSlideTransform();
}

function paintViewerAnnotCanvas(pg, crop, canvas, cssW, cssH) {
  if (!canvas || !pageHasVisibleAnnotations(pg)) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const { srcX, srcY, srcW, srcH } = crop;
  const scale = cssW / Math.max(1, srcW);
  const pxW = Math.max(1, Math.round(cssW * dpr));
  const pxH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr * scale, 0, 0, dpr * scale, -srcX * dpr * scale, -srcY * dpr * scale);
  ctx.clearRect(srcX, srcY, srcW, srcH);
  for (const el of pg.elements) {
    drawElement(ctx, el, false, () => {
      paintViewerAnnotCanvas(pg, crop, canvas, cssW, cssH);
    });
  }
}

function clampViewerPan() {
  const entry = _rvPages[_rvIndex];
  const rec = entry ? _rvSlides.get(entry.pg.id) : null;
  if (!rec || _rvScale <= 1.01) {
    _rvPanX = 0;
    _rvPanY = 0;
    return;
  }
  const { w, h } = getViewerStageSize();
  const baseW = parseFloat(rec.media.style.width) || w;
  const baseH = parseFloat(rec.media.style.height) || h;
  const maxX = Math.max(0, (baseW * _rvScale - w) / 2);
  const maxY = Math.max(0, (baseH * _rvScale - h) / 2);
  _rvPanX = Math.max(-maxX, Math.min(maxX, _rvPanX));
  _rvPanY = Math.max(-maxY, Math.min(maxY, _rvPanY));
}

function applyViewerSlideTransform() {
  const entry = _rvPages[_rvIndex];
  if (!entry) return;
  const rec = _rvSlides.get(entry.pg.id);
  if (!rec) return;
  clampViewerPan();
  rec.inner.style.transform = `translate3d(${_rvPanX}px, ${_rvPanY}px, 0) scale(${_rvScale})`;
  updateViewerZoomUI();
}

function resetViewerZoom(withAnim = true) {
  const entry = _rvPages[_rvIndex];
  const rec = entry ? _rvSlides.get(entry.pg.id) : null;
  _rvScale = 1;
  _rvPanX = 0;
  _rvPanY = 0;
  if (rec) {
    rec.inner.style.transition = withAnim ? 'transform 180ms cubic-bezier(0.16, 1, 0.3, 1)' : '';
    rec.inner.style.transform = 'translate3d(0, 0, 0) scale(1)';
    if (withAnim) {
      setTimeout(() => { if (rec.inner) rec.inner.style.transition = ''; }, 200);
    }
  }
  updateViewerZoomUI();
}

function applyViewerTrackPosition(animate = false, extraPx = 0) {
  const track = $('rvTrack');
  if (!track) return;
  const { w } = getViewerStageSize();
  track.classList.toggle('is-animating', animate);
  const tx = -(_rvIndex * w) + extraPx;
  track.style.transform = `translate3d(${tx}px, 0, 0)`;
}

function hydrateViewerAround(centerIdx) {
  const doc = getCurrentDoc();
  if (!doc) return;
  for (let i = Math.max(0, centerIdx - 2); i <= Math.min(_rvPages.length - 1, centerIdx + 2); i++) {
    const { pg } = _rvPages[i];
    const rec = _rvSlides.get(pg.id);
    if (!rec) continue;
    if (!pg.blankImage && rec.img && !rec.img.src) {
      if (pg.baseDataUrl) {
        rec.img.src = pg.baseDataUrl;
      } else {
        getPageImage(doc.id, pg.id).then((localIm) => {
          if (localIm && localIm.baseDataUrl) {
            pg.baseDataUrl = localIm.baseDataUrl;
            if (localIm.hash) pg.imageHash = localIm.hash;
            if (rec.img) rec.img.src = localIm.baseDataUrl;
            setMobilePageImage(pg.id, localIm.baseDataUrl);
          } else {
            requestPageImageCloud(doc.id, pg.id);
          }
        }).catch(() => {});
      }
    }
    if (rec.annotCanvas && !rec.annotPainted && i >= centerIdx - 1 && i <= centerIdx + 1) {
      const dispW = parseFloat(rec.media.style.width) || 300;
      const dispH = parseFloat(rec.media.style.height) || 200;
      rec.annotPainted = true;
      paintViewerAnnotCanvas(pg, rec.crop, rec.annotCanvas, dispW, dispH);
    }
  }
}

function goToViewerIndex(nextIdx, animate = true) {
  if (!_rvOpen || _rvPages.length === 0) return;
  const clamped = Math.max(0, Math.min(_rvPages.length - 1, nextIdx));
  if (clamped !== _rvIndex) {
    resetViewerZoom(false);
    clearAllOverlayLasers();
  }
  _rvIndex = clamped;
  const entry = _rvPages[_rvIndex];
  const doc = getCurrentDoc();
  if (entry && doc) {
    activePageId = entry.pg.id;
    saveLastReadPage(doc.id, entry.pg.id);
    showMobilePageChip(entry.idx + 1, doc.pages.length);
  }
  applyViewerTrackPosition(animate);
  updateViewerHeaderUI();
  hydrateViewerAround(_rvIndex);
  syncViewerSlideUI({ doc, pages: _rvPages, index: _rvIndex, slidesMap: _rvSlides });
}

function openRevisionViewer(pageId = null) {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return;
  const visible = mobileStarredOnly
    ? doc.pages.map((pg, idx) => ({ pg, idx })).filter((x) => x.pg.starred)
    : doc.pages.map((pg, idx) => ({ pg, idx }));
  if (visible.length === 0) return;

  resetViewerCurtainsSession();
  resetQuickCompare();
  clearTimeout(_rvChromeAutoHideTimer);
  _rvPages = visible;
  const targetId = pageId || activePageId || visible[0].pg.id;
  const foundIdx = visible.findIndex((x) => x.pg.id === targetId);
  _rvIndex = foundIdx >= 0 ? foundIdx : 0;
  _rvScale = 1;
  _rvPanX = 0;
  _rvPanY = 0;
  _rvChromeHidden = true;
  _rvSlides.clear();

  const track = $('rvTrack');
  track.innerHTML = '';

  visible.forEach(({ pg, idx }) => {
    const crop = computeSmartPageCrop(pg);
    const { pe, srcX, srcY, srcW, srcH, isFullCanvas } = crop;

    const slide = document.createElement('div');
    slide.className = 'rvSlide';
    slide.dataset.pageId = pg.id;

    const inner = document.createElement('div');
    inner.className = 'rvSlideInner';

    const media = document.createElement('div');
    media.className = 'rvSlideMedia';

    const pctLeft = `${((pe.x1 - srcX) / srcW) * 100}%`;
    const pctTop = `${((pe.y1 - srcY) / srcH) * 100}%`;
    const pctWidth = `${((pe.x2 - pe.x1) / srcW) * 100}%`;
    const pctHeight = `${((pe.y2 - pe.y1) / srcH) * 100}%`;

    if (!pg.blankImage && isFullCanvas) {
      const bg = document.createElement('div');
      bg.className = 'rvSheetBg';
      bg.style.left = pctLeft;
      bg.style.top = pctTop;
      bg.style.width = pctWidth;
      bg.style.height = pctHeight;
      media.appendChild(bg);
    }

    let img = null;
    if (!pg.blankImage) {
      img = document.createElement('img');
      img.className = 'rvSlideImg' + (isSelectiveNightInvert() ? ' is-night-invert' : '');
      img.alt = `Page ${idx + 1}`;
      img.draggable = false;
      img.decoding = 'async';
      img.style.left = pctLeft;
      img.style.top = pctTop;
      img.style.width = pctWidth;
      img.style.height = pctHeight;
      if (pg.baseDataUrl) img.src = pg.baseDataUrl;
      media.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'rvSlidePlaceholder';
      ph.textContent = `Blank Page ${idx + 1}`;
      media.appendChild(ph);
    }

    let annotCanvas = null;
    if (pageHasVisibleAnnotations(pg)) {
      annotCanvas = document.createElement('canvas');
      annotCanvas.className = 'rvAnnotCanvas';
      media.appendChild(annotCanvas);
    }

    inner.appendChild(media);
    slide.appendChild(inner);
    track.appendChild(slide);

    _rvSlides.set(pg.id, { pg, crop, slide, inner, media, img, annotCanvas, annotPainted: false });
  });

  const overlay = $('revisionViewer');
  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
  _rvOpen = true;
  document.body.style.overflow = 'hidden';

  updateViewerChromeUI();
  updateViewerRotateUI();
  updateViewerHeaderUI();
  updateViewerZoomUI();
  layoutViewerSlides();
  hydrateViewerAround(_rvIndex);
  syncViewerSlideUI({ doc, pages: _rvPages, index: _rvIndex, slidesMap: _rvSlides });

  if (_wakeLockWanted) acquireWakeLock(true);
  else updateWakeLockUI();
}

async function closeRevisionViewer() {
  if (!_rvOpen) return;
  clearTimeout(_rvChromeAutoHideTimer);
  resetQuickCompare();
  const lastEntry = _rvPages[_rvIndex];
  const lastId = lastEntry ? lastEntry.pg.id : activePageId;

  _rvOpen = false;
  _rvRotated = false;
  _rvScale = 1;
  _rvPanX = 0;
  _rvPanY = 0;
  _rvGesture = null;
  _rvJustClosedAt = Date.now();
  clearTimeout(_rvSingleTapTimer);

  const overlay = $('revisionViewer');
  overlay.classList.remove('open', 'is-rotated', 'chrome-hidden', 'controls-hidden');
  overlay.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';

  try {
    if (screen.orientation && typeof screen.orientation.unlock === 'function') {
      screen.orientation.unlock();
    }
  } catch (_) {}
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch (_) {}
  }
  _rvNativeFs = false;
  updateViewerRotateUI();
  await releaseWakeLock();

  const doc = getCurrentDoc();
  if (doc && lastId) {
    activePageId = lastId;
    const idx = doc.pages.findIndex((p) => p.id === lastId);
    if (idx >= 0) showMobilePageChip(idx + 1, doc.pages.length);
    const rec = _gpdfCanvases.get(lastId);
    requestAnimationFrame(() => {
      if (mobileReadLayout === 'swipe' && rec && rec.pane && _gpdfFeedEl) {
        _gpdfFeedEl.scrollTo({ left: rec.pane.offsetLeft, behavior: 'auto' });
      } else if (rec && rec.card) {
        rec.card.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
    });
  }
}

async function toggleViewerLandscape() {
  if (!_rvOpen) return;
  const overlay = $('revisionViewer');
  const alreadyLandscape = _rvRotated || _rvNativeFs;

  if (alreadyLandscape) {
    _rvRotated = false;
    try {
      if (screen.orientation && typeof screen.orientation.unlock === 'function') {
        screen.orientation.unlock();
      }
    } catch (_) {}
    if (document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch (_) {}
    }
    _rvNativeFs = false;
    overlay.classList.remove('is-rotated');
    updateViewerRotateUI();
    resetViewerZoom(false);
    requestAnimationFrame(() => layoutViewerSlides());
    return;
  }

  let lockedNative = false;
  if (overlay.requestFullscreen) {
    try {
      await overlay.requestFullscreen({ navigationUI: 'hide' });
      _rvNativeFs = true;
      if (screen.orientation && typeof screen.orientation.lock === 'function') {
        await screen.orientation.lock('landscape');
        lockedNative = true;
      }
    } catch (_) {
      lockedNative = false;
    }
  }

  if (!lockedNative) {
    const isAlreadyWide = window.innerWidth > window.innerHeight;
    if (!isAlreadyWide) {
      _rvRotated = true;
      overlay.classList.add('is-rotated');
    } else if (!_rvNativeFs) {
      showToast('Already in landscape', 'success');
    }
  }
  updateViewerRotateUI();
  resetViewerZoom(false);
  requestAnimationFrame(() => layoutViewerSlides());
}

function bindRevisionViewerEvents() {
  const viewport = $('rvViewport');
  if (!viewport) return;

  const mapDelta = (dx, dy) => (_rvRotated ? { dx: dy, dy: -dx } : { dx, dy });

  const toStageCoords = (clientX, clientY) => {
    const stage = $('rvStage');
    const r = stage.getBoundingClientRect();
    const cx = clientX - (r.left + r.width / 2);
    const cy = clientY - (r.top + r.height / 2);
    return _rvRotated ? { x: cy, y: -cx } : { x: cx, y: cy };
  };

  viewport.addEventListener('touchstart', (e) => {
    if (!_rvOpen) return;
    if (e.touches.length === 2) {
      const [a, b] = e.touches;
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      const p = toStageCoords(midX, midY);
      _rvGesture = {
        type: 'pinch',
        startDist: Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
        startScale: _rvScale,
        startPanX: _rvPanX,
        startPanY: _rvPanY,
        startMid: p,
      };
      clearTimeout(_rvSingleTapTimer);
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      _rvGesture = {
        type: _rvScale > 1.02 ? 'pan' : 'swipe',
        startX: t.clientX,
        startY: t.clientY,
        startPanX: _rvPanX,
        startPanY: _rvPanY,
        startTime: Date.now(),
        moved: false,
        lastDx: 0,
      };
    }
  }, { passive: true });

  viewport.addEventListener('touchmove', (e) => {
    if (!_rvOpen || !_rvGesture) return;
    e.preventDefault();
    if (_rvGesture.type === 'pinch' && e.touches.length === 2) {
      const [a, b] = e.touches;
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const nextScale = Math.max(1, Math.min(4, _rvGesture.startScale * (dist / _rvGesture.startDist)));
      const mid = toStageCoords((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
      const ratio = nextScale / _rvGesture.startScale;
      _rvScale = nextScale;
      _rvPanX = mid.x - (_rvGesture.startMid.x - _rvGesture.startPanX) * ratio;
      _rvPanY = mid.y - (_rvGesture.startMid.y - _rvGesture.startPanY) * ratio;
      applyViewerSlideTransform();
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      const mapped = mapDelta(t.clientX - _rvGesture.startX, t.clientY - _rvGesture.startY);
      if (Math.hypot(mapped.dx, mapped.dy) > 8) _rvGesture.moved = true;
      if (_rvGesture.type === 'pan') {
        _rvPanX = _rvGesture.startPanX + mapped.dx;
        _rvPanY = _rvGesture.startPanY + mapped.dy;
        applyViewerSlideTransform();
      } else if (_rvGesture.type === 'swipe') {
        _rvGesture.lastDx = mapped.dx;
        const atStart = _rvIndex === 0 && mapped.dx > 0;
        const atEnd = _rvIndex === _rvPages.length - 1 && mapped.dx < 0;
        const damped = atStart || atEnd ? mapped.dx * 0.3 : mapped.dx;
        applyViewerTrackPosition(false, damped);
      }
    }
  }, { passive: false });

  viewport.addEventListener('touchend', (e) => {
    if (!_rvOpen || !_rvGesture) return;
    if (e.touches.length > 0) return;
    const g = _rvGesture;
    _rvGesture = null;

    if (g.type === 'pinch') {
      if (_rvScale < 1.05) resetViewerZoom(true);
      return;
    }

    if (!g.moved && Date.now() - g.startTime < 260) {
      const now = Date.now();
      if (_rvLastTap && now - _rvLastTap.t < 290 && Math.hypot(g.startX - _rvLastTap.x, g.startY - _rvLastTap.y) < 34) {
        clearTimeout(_rvSingleTapTimer);
        _rvLastTap = null;
        if (_rvScale > 1.2) {
          resetViewerZoom(true);
        } else {
          const p = toStageCoords(g.startX, g.startY);
          const nextScale = 2.2;
          _rvScale = nextScale;
          _rvPanX = -p.x * (nextScale - 1);
          _rvPanY = -p.y * (nextScale - 1);
          const entry = _rvPages[_rvIndex];
          const rec = entry ? _rvSlides.get(entry.pg.id) : null;
          if (rec) {
            rec.inner.style.transition = 'transform 180ms cubic-bezier(0.16, 1, 0.3, 1)';
            applyViewerSlideTransform();
            setTimeout(() => { if (rec.inner) rec.inner.style.transition = ''; }, 200);
          }
        }
      } else {
        _rvLastTap = { x: g.startX, y: g.startY, t: now };
        clearTimeout(_rvSingleTapTimer);
        _rvSingleTapTimer = setTimeout(() => {
          _rvChromeHidden = !_rvChromeHidden;
          updateViewerChromeUI();
        }, 240);
      }
      return;
    }

    if (g.type === 'swipe') {
      const { w } = getViewerStageSize();
      const dt = Math.max(1, Date.now() - g.startTime);
      const velocity = Math.abs(g.lastDx) / dt;
      const threshold = Math.min(90, w * 0.18);
      if (g.lastDx < -threshold || (g.lastDx < -35 && velocity > 0.45)) {
        goToViewerIndex(_rvIndex + 1, true);
      } else if (g.lastDx > threshold || (g.lastDx > 35 && velocity > 0.45)) {
        goToViewerIndex(_rvIndex - 1, true);
      } else {
        applyViewerTrackPosition(true, 0);
      }
    }
  }, { passive: true });

  viewport.addEventListener('touchcancel', () => {
    _rvGesture = null;
    if (_rvOpen) applyViewerTrackPosition(true, 0);
  }, { passive: true });

  viewport.addEventListener('click', (e) => {
    if (IS_MOBILE || !_rvOpen) return;
    if (e.detail === 1) {
      clearTimeout(_rvSingleTapTimer);
      _rvSingleTapTimer = setTimeout(() => {
        _rvChromeHidden = !_rvChromeHidden;
        updateViewerChromeUI();
      }, 220);
    } else if (e.detail === 2) {
      clearTimeout(_rvSingleTapTimer);
      if (_rvScale > 1.2) resetViewerZoom(true);
      else {
        const p = toStageCoords(e.clientX, e.clientY);
        _rvScale = 2.2;
        _rvPanX = -p.x * 1.2;
        _rvPanY = -p.y * 1.2;
        applyViewerSlideTransform();
      }
    }
  });

  $('rvCloseBtn').onclick = () => closeRevisionViewer();
  $('rvPrevBtn').onclick = () => goToViewerIndex(_rvIndex - 1, true);
  $('rvNextBtn').onclick = () => goToViewerIndex(_rvIndex + 1, true);
  $('rvRotateBtn').onclick = () => toggleViewerLandscape();
  $('rvWakeBtn').onclick = () => toggleWakeLock();
  $('rvZoomResetBtn').onclick = () => resetViewerZoom(true);
  $('rvStarBtn').onclick = () => {
    const entry = _rvPages[_rvIndex];
    if (entry) togglePageStar(entry.pg.id);
  };
  $('rvNavBtn').onclick = () => openPageNavSheet();

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && _rvNativeFs) {
      _rvNativeFs = false;
      updateViewerRotateUI();
      if (_rvOpen) requestAnimationFrame(() => layoutViewerSlides());
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && _wakeLockWanted && _rvOpen) {
      acquireWakeLock(true);
    }
  });
}

function updateLaserBar() {
  const legacyBar = $('laserOptionsBar');
  if (legacyBar) legacyBar.classList.toggle('show', toolState.tool === 'laser' || mode === 'view');
  syncInlineLaserUI();
  onToolOrModeChanged();
}

function updateHistoryButtons() {
  const inst = activePageId && pageInstances[activePageId];
  const undoBtn = $('btnUndo');
  const redoBtn = $('btnRedo');
  if (undoBtn) undoBtn.disabled = !(inst && inst.undoStack.length > 1) && pageDeleteHistory.length === 0;
  if (redoBtn) redoBtn.disabled = !(inst && inst.redoStack.length > 0);
}

function undoActive() {
  if (mode === 'view') return false;
  const inst = activePageId && pageInstances[activePageId];
  if (inst && inst.undo()) return true;
  return false;
}

function redoActive() {
  if (mode === 'view') return;
  const inst = activePageId && pageInstances[activePageId];
  if (inst) inst.redo();
}

async function clearActive() {
  if (mode === 'view') return;
  const inst = activePageId && pageInstances[activePageId];
  if (!inst) return;
  const ok = await confirmModal({
    title: 'Clear annotations?',
    message: 'Remove all drawings, text, shapes, and sticky notes on this page?',
    confirmText: 'Clear Page',
    danger: true,
  });
  if (ok) inst.clear();
}

function toggleToolbar() {
  const bar = $('toolbarBar');
  if (!bar) return;
  const hidden = bar.classList.toggle('hidden');
  document.body.classList.toggle('toolbar-hidden', hidden);
}

// ---------- Zoom ----------

function canZoomFromUI() {
  const doc = getCurrentDoc();
  if (!doc) return false;
  if (doc.zoomLocked) {
    const now = Date.now();
    if (now - _zoomLockToastT > 1500) {
      showToast('Zoom locked', 'error');
      _zoomLockToastT = now;
    }
    return false;
  }
  return true;
}
function zoomIn(force) {
  if (!force && !canZoomFromUI()) return;
  const d = getCurrentDoc();
  if (!d) return;
  d.zoom = Math.min(3, (d.zoom || 1) * 1.18);
  applyZoom();
}
function zoomOut(force) {
  if (!force && !canZoomFromUI()) return;
  const d = getCurrentDoc();
  if (!d) return;
  d.zoom = Math.max(0.3, (d.zoom || 1) / 1.18);
  applyZoom();
}
function zoomReset(force) {
  if (!force && !canZoomFromUI()) return;
  const d = getCurrentDoc();
  if (!d) return;
  d.zoom = 1;
  applyZoom();
}
function toggleZoomLock() {
  const d = getCurrentDoc();
  if (!d) return;
  d.zoomLocked = !d.zoomLocked;
  updateZoomLockUI();
  showToast(d.zoomLocked ? 'Zoom locked' : 'Zoom unlocked', 'success');
  saveDocMeta(d);
}
function updateZoomLockUI() {
  const d = getCurrentDoc();
  const locked = !!(d && d.zoomLocked);
  const b = $('zoomLockBtn');
  if (b) {
    b.innerHTML = locked ? icon('lock', 'ic-sm') : icon('unlock', 'ic-sm');
    b.classList.toggle('locked', locked);
  }
  ['zoomInBtn', 'zoomOutBtn', 'zoomResetBtn'].forEach((id) => {
    const el = $(id);
    if (el) el.style.opacity = locked ? '0.4' : '';
  });
}
function applyZoom(skipSave = false) {
  const d = getCurrentDoc();
  if (!d) return;
  if (isMobileReaderViewport()) {
    // Ignore mobile URL-bar height changes; only repaint lazy annotation overlays when width changes
    const curW = Math.round(window.innerWidth);
    if (d.pages.length > 0 && _gpdfCanvases.size > 0 && Math.abs(curW - _gpdfLastWidth) > 2) {
      _gpdfLastWidth = curW;
      d.pages.forEach((pg) => {
        const rec = _gpdfCanvases.get(pg.id);
        if (rec && rec.annotCanvas && rec.annotPainted) {
          paintMobileAnnotCanvas(pg, rec.annotCanvas);
        }
      });
    }
    return;
  }
  const z = d.zoom || 1;
  $$('.pageViewport').forEach((vp) => {
    const pid = vp.dataset.pageId;
    const block = vp.querySelector('.pageBlock');
    const pg = d.pages.find((p) => p.id === pid);
    applyPageViewportFit(vp, block, pg, z, mobileFitMode);
  });
  const zl = $('zoomLevel');
  if (zl) zl.textContent = Math.round(z * 100) + '%';
  if (!skipSave) saveDocMeta(d);
}

// ---------- Screens & Dashboard ----------

function goScreen(id) {
  $$('.screen').forEach((s) => s.classList.remove('active'));
  $(id).classList.add('active');
  const pasteFab = $('mobilePasteFab');
  if (pasteFab) pasteFab.hidden = id !== 'screenDoc';
  onScreenChanged(id);
}

function goHome() {
  clearAllOverlayLasers();
  currentFolderId = null;
  currentDocId = null;
  renderHome();
  goScreen('screenHome');
}

function openFolder(id) {
  currentFolderId = id;
  const f = app.folders.find((x) => x.id === id);
  const name = f ? f.name : 'Folder';
  $('folderTitle').textContent = name;
  $('folderHeaderName').textContent = name;
  $('folderBreadcrumbName').textContent = name;
  renderFolder();
  goScreen('screenFolder');
}

function destroyMobilePdfViewer() {
  if (_gpdfObserver) {
    _gpdfObserver.disconnect();
    _gpdfObserver = null;
  }
  if (_gpdfAnnotObserver) {
    _gpdfAnnotObserver.disconnect();
    _gpdfAnnotObserver = null;
  }
  _gpdfCanvases.clear();
  _gpdfZoom = 1;
  _gpdfLastWidth = 0;
  _gpdfFeedEl = null;
  _gpdfZoomWrapEl = null;
  if (_gpdfScrollHandler && _gpdfSwipeEl) {
    _gpdfSwipeEl.removeEventListener('scroll', _gpdfScrollHandler);
  }
  if (_gpdfScrollHandler) {
    const sc = $('docScroll');
    if (sc) sc.removeEventListener('scroll', _gpdfScrollHandler);
    _gpdfScrollHandler = null;
  }
  _gpdfSwipeEl = null;
  const sc = $('docScroll');
  if (sc) sc.classList.remove('is-swipe-host');
  setMobileChromeHidden(false);
  updateZoomResetUI();
}

function closeDoc() {
  if (_rvOpen) closeRevisionViewer();
  if (mode !== 'edit') exitSinglePage();
  closePageNavSheet();
  clearAllOverlayLasers();
  destroyMobilePdfViewer();
  Object.values(pageInstances).forEach((inst) => inst.destroy());
  pageInstances = {};
  activePageId = null;
  currentDocId = null;
  annotationClipboard = [];
  pageImageClipboard = null;
  selectedPages.clear();
  selectedPagesAnchor = -1;
  if (currentFolderId) openFolder(currentFolderId);
  else goHome();
}

function makeFolderCard(f) {
  const el = document.createElement('div');
  el.className = 'card cardFolder';
  el.onclick = () => openFolder(f.id);

  const icWrap = document.createElement('div');
  icWrap.className = 'cardFolderIcon';
  icWrap.innerHTML = icon('folder', 'ic-lg');

  const info = document.createElement('div');
  info.className = 'cardInfo';
  const nameEl = document.createElement('div');
  nameEl.className = 'cardName';
  nameEl.textContent = f.name;
  const count = app.documents.filter((d) => d.folderId === f.id).length;
  const metaEl = document.createElement('div');
  metaEl.className = 'cardMeta';
  metaEl.textContent = `${count} document${count !== 1 ? 's' : ''}`;
  info.append(nameEl, metaEl);

  const actions = document.createElement('div');
  actions.className = 'cardActions';
  const ren = document.createElement('button');
  ren.className = 'cardActBtn';
  ren.type = 'button';
  ren.title = 'Rename folder';
  ren.innerHTML = icon('edit', 'ic-sm');
  ren.onclick = (e) => {
    e.stopPropagation();
    renameFolder(f.id);
  };
  const del = document.createElement('button');
  del.className = 'cardActBtn danger';
  del.type = 'button';
  del.title = 'Delete folder';
  del.innerHTML = icon('trash', 'ic-sm');
  del.onclick = (e) => {
    e.stopPropagation();
    deleteFolder(f.id);
  };
  actions.append(ren, del);

  el.append(icWrap, info, actions);
  return el;
}

function makeDocCard(d) {
  const el = document.createElement('div');
  el.className = 'card';
  el.onclick = () => openDocument(d.id);

  const preview = document.createElement('div');
  preview.className = 'cardDocPreview';
  const firstPage = (d.pages || []).find((p) => p.baseDataUrl && !p.blankImage);
  if (firstPage && firstPage.baseDataUrl) {
    const img = document.createElement('img');
    img.src = firstPage.baseDataUrl;
    img.alt = d.name;
    img.loading = 'lazy';
    img.onerror = () => {
      img.remove();
      preview.appendChild(makeDocPlaceholder());
    };
    preview.appendChild(img);
  } else {
    preview.appendChild(makeDocPlaceholder());
  }

  const body = document.createElement('div');
  body.className = 'cardDocBody';
  const info = document.createElement('div');
  info.className = 'cardInfo';
  const nameEl = document.createElement('div');
  nameEl.className = 'cardName';
  nameEl.textContent = d.name;
  const pageCount = (d.pages || []).length;
  const starredCount = (d.pages || []).filter((p) => p.starred).length;
  const metaEl = document.createElement('div');
  metaEl.className = 'cardMeta';
  metaEl.textContent = `${pageCount} page${pageCount !== 1 ? 's' : ''} · ${formatRelative(d.updatedAt || d.createdAt)}`;
  if (starredCount > 0) {
    const sp = document.createElement('span');
    sp.className = 'cardStarBadge';
    sp.textContent = ` · ★ ${starredCount}`;
    metaEl.appendChild(sp);
  }
  const savedPageId = lastPages && d.id ? lastPages[d.id] : null;
  if (savedPageId && pageCount > 1) {
    const savedIdx = (d.pages || []).findIndex((p) => p.id === savedPageId);
    if (savedIdx >= 0) {
      const rh = document.createElement('span');
      rh.className = 'docResumeHint';
      rh.textContent = `Page ${savedIdx + 1} / ${pageCount}`;
      metaEl.appendChild(rh);
    }
  }
  info.append(nameEl, metaEl);
  body.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'cardActions';
  const ren = document.createElement('button');
  ren.className = 'cardActBtn';
  ren.type = 'button';
  ren.title = 'Rename document';
  ren.innerHTML = icon('edit', 'ic-sm');
  ren.onclick = (e) => {
    e.stopPropagation();
    renameDocument(d.id);
  };
  const del = document.createElement('button');
  del.className = 'cardActBtn danger';
  del.type = 'button';
  del.title = 'Delete document';
  del.innerHTML = icon('trash', 'ic-sm');
  del.onclick = (e) => {
    e.stopPropagation();
    deleteDocument(d.id);
  };
  actions.append(ren, del);

  el.append(preview, body, actions);
  return el;
}

function makeDocPlaceholder() {
  const ph = document.createElement('div');
  ph.className = 'cardDocPlaceholder';
  ph.innerHTML = '<span></span><span></span><span></span>';
  return ph;
}

function renderHome() {
  const container = $('homeGrid');
  container.innerHTML = '';

  const q = homeSearch.trim().toLowerCase();
  const totalFolders = app.folders.length;
  const totalDocs = app.documents.length;
  $('homeStatsMeta').textContent = `${totalFolders} folder${totalFolders !== 1 ? 's' : ''} · ${totalDocs} document${totalDocs !== 1 ? 's' : ''}`;

  const matchedFolders =
    homeFilter === 'docs'
      ? []
      : app.folders.filter((f) => !q || f.name.toLowerCase().includes(q));

  const rootDocs = q
    ? app.documents.filter((d) => d.name.toLowerCase().includes(q))
    : app.documents.filter((d) => !d.folderId);
  const matchedDocs = homeFilter === 'folders' ? [] : rootDocs;

  if (matchedFolders.length === 0 && matchedDocs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'emptyState';
    empty.innerHTML = `
      <div class="emptyIconWrap">${icon('folder', 'ic-xl')}</div>
      <h3>${q ? 'No matches found' : 'Start your workspace'}</h3>
      <p>${q ? 'Try a different search keyword or switch filters.' : 'Create a document to upload PDFs, sketch diagrams, add sticky notes, and export cleanly.'}</p>
      <div class="emptyActions">
        ${q ? '' : `<button class="btn-primary" id="emptyCreateDoc" type="button">${icon('filePlus', 'ic-sm')}<span>New Document</span></button><button id="emptyCreateFolder" type="button">${icon('folderPlus', 'ic-sm')}<span>New Folder</span></button>`}
      </div>
    `;
    container.appendChild(empty);
    const ecDoc = $('emptyCreateDoc');
    if (ecDoc) ecDoc.onclick = () => newDocument(null);
    const ecFol = $('emptyCreateFolder');
    if (ecFol) ecFol.onclick = () => newFolder();
    return;
  }

  if (matchedFolders.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'gridSectionLabel';
    lbl.textContent = `Folders · ${matchedFolders.length}`;
    container.appendChild(lbl);
    const grid = document.createElement('div');
    grid.className = 'homeGrid';
    matchedFolders.forEach((f) => grid.appendChild(makeFolderCard(f)));
    container.appendChild(grid);
  }

  if (matchedDocs.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'gridSectionLabel';
    lbl.textContent = `${q ? 'Matching Documents' : 'Documents'} · ${matchedDocs.length}`;
    container.appendChild(lbl);
    const grid = document.createElement('div');
    grid.className = 'homeGrid';
    matchedDocs.forEach((d) => grid.appendChild(makeDocCard(d)));
    container.appendChild(grid);
  }
}

function renderFolder() {
  const grid = $('folderGrid');
  grid.innerHTML = '';
  const docs = app.documents.filter((d) => d.folderId === currentFolderId);
  $('folderStatsMeta').textContent = `${docs.length} document${docs.length !== 1 ? 's' : ''}`;
  if (docs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'emptyState';
    empty.style.gridColumn = '1 / -1';
    empty.innerHTML = `
      <div class="emptyIconWrap">${icon('file', 'ic-xl')}</div>
      <h3>This folder is empty</h3>
      <p>Create a document inside this folder to organize your PDFs and annotations.</p>
      <div class="emptyActions">
        <button class="btn-primary" id="emptyFolderCreateDoc" type="button">${icon('filePlus', 'ic-sm')}<span>New Document</span></button>
      </div>
    `;
    grid.appendChild(empty);
    $('emptyFolderCreateDoc').onclick = () => newDocument(currentFolderId);
    return;
  }
  docs.forEach((d) => grid.appendChild(makeDocCard(d)));
}

async function newFolder() {
  const name = await promptModal({
    title: 'New Folder',
    label: 'Folder name',
    placeholder: 'e.g. Lecture Notes, Design Specs',
    confirmText: 'Create Folder',
  });
  if (!name) return;
  const folder = { id: uid(), name, createdAt: Date.now() };
  app.folders.push(folder);
  await putFolder(folder);
  pushFolder(folder);
  renderHome();
  showToast('Folder created', 'success');
}

async function renameFolder(id) {
  const f = app.folders.find((x) => x.id === id);
  if (!f) return;
  const name = await promptModal({
    title: 'Rename Folder',
    label: 'Folder name',
    defaultValue: f.name,
    confirmText: 'Save',
  });
  if (!name || name === f.name) return;
  f.name = name;
  await putFolder(f);
  pushFolder(f);
  renderHome();
  showToast('Folder renamed', 'success');
}

async function deleteFolder(id) {
  const f = app.folders.find((x) => x.id === id);
  if (!f) return;
  const ok = await confirmModal({
    title: `Delete "${f.name}"?`,
    message: 'This will permanently delete the folder and all documents inside it.',
    confirmText: 'Delete Folder',
    danger: true,
  });
  if (!ok) return;
  const childDocs = app.documents.filter((d) => d.folderId === id);
  for (const d of childDocs) {
    await deleteDocLocal(d.id, (d.pages || []).map((p) => p.id));
    deleteDocRemote(d.id);
  }
  app.documents = app.documents.filter((d) => d.folderId !== id);
  app.folders = app.folders.filter((x) => x.id !== id);
  await deleteFolderLocal(id);
  deleteFolderRemote(id);
  renderHome();
  showToast('Folder deleted', 'success');
}

async function newDocument(folderId) {
  const name = await promptModal({
    title: 'New Document',
    label: 'Document name',
    placeholder: 'e.g. Project Proposal, Math Review',
    confirmText: 'Create Document',
  });
  if (!name) return;
  const now = Date.now();
  const doc = {
    id: uid(),
    name,
    folderId: folderId || null,
    createdAt: now,
    updatedAt: now,
    pages: [],
    pageOrder: [],
    zoom: 1,
    zoomLocked: false,
  };
  app.documents.unshift(doc);
  saveDocMeta(doc);
  if (folderId) renderFolder();
  else renderHome();
  openDocument(doc.id);
}

async function renameDocument(id) {
  const d = app.documents.find((x) => x.id === id);
  if (!d) return;
  const name = await promptModal({
    title: 'Rename Document',
    label: 'Document name',
    defaultValue: d.name,
    confirmText: 'Save',
  });
  if (!name || name === d.name) return;
  d.name = name;
  saveDocMeta(d);
  if (currentDocId === id) $('docTitle').textContent = name;
  if ($('screenFolder').classList.contains('active')) renderFolder();
  else renderHome();
  showToast('Document renamed', 'success');
}

async function deleteDocument(id) {
  const d = app.documents.find((x) => x.id === id);
  if (!d) return;
  const ok = await confirmModal({
    title: `Delete "${d.name}"?`,
    message: 'This document and all its pages and annotations will be removed.',
    confirmText: 'Delete',
    danger: true,
  });
  if (!ok) return;
  app.documents = app.documents.filter((x) => x.id !== id);
  await deleteDocLocal(id, (d.pages || []).map((p) => p.id));
  deleteDocRemote(id);
  if (currentFolderId) renderFolder();
  else renderHome();
  showToast('Document deleted', 'success');
}

async function openDocument(id) {
  const doc = app.documents.find((d) => d.id === id);
  if (!doc) return;
  currentDocId = id;
  $('docTitle').textContent = doc.name;
  goScreen('screenDoc');
  // On mobile: open in Drawboard-style reader using saved Fit/Layout preferences (default Smart Auto-Fit + Scroll)
  if (isMobileReaderViewport()) {
    setMobileChromeHidden(false);
    updateFitModeUI();
    setActiveTool('pan');
  } else if (!toolState.locked) {
    setActiveTool('pan');
  } else {
    updateCursor();
  }
  selectedPages.clear();
  selectedPagesAnchor = -1;
  mobileStarredOnly = false;
  const savedPid = lastPages[id];
  const hasSaved = savedPid && doc.pages.some((p) => p.id === savedPid);
  activePageId = hasSaved ? savedPid : (doc.pages.length > 0 ? doc.pages[0].id : null);
  _restoreLastPageForDoc = hasSaved ? id : null;
  renderDocument();
  // Silently prioritize uncached screenshots of the opened document so they load first
  if (hasActiveCloud() && Array.isArray(doc.pages) && doc.pages.length > 0) {
    const missing = doc.pages.filter((p) => !p.blankImage && !p.baseDataUrl);
    for (let i = Math.min(missing.length, 10) - 1; i >= 0; i--) {
      prioritizePageImageCloud(doc.id, missing[i].id);
    }
  }
  updateZoomLockUI();
  updateHistoryButtons();
  updateSyncUI(getSyncInfo());
}

async function openDocPage(docId, pageIdx = 0) {
  const doc = app.documents.find((d) => d.id === docId);
  if (!doc) return;
  if (currentDocId !== docId) {
    await openDocument(docId);
  } else {
    goScreen('screenDoc');
  }
  const idx = Math.max(0, Math.min((doc.pages || []).length - 1, Number(pageIdx) || 0));
  const targetPg = doc.pages?.[idx];
  if (!targetPg) return;
  clearAllOverlayLasers();
  activePageId = targetPg.id;
  updateSidebarActive();
  onDocumentChanged();
  requestAnimationFrame(() => {
    const vp = document.querySelector(`.pageViewport[data-page-id="${targetPg.id}"]`) || document.querySelector(`.gpdfPage[data-page-id="${targetPg.id}"]`);
    if (vp) {
      vp.scrollIntoView({ behavior: 'smooth', block: 'center' });
      vp.classList.remove('pagePulseHighlight');
      void vp.offsetWidth;
      vp.classList.add('pagePulseHighlight');
      setTimeout(() => vp.classList.remove('pagePulseHighlight'), 1700);
    }
  });
}

// ---------- Document Rendering ----------

function getCanonicalPageLayout(pg) {
  const maxPageW = Math.min(720, Math.max(300, 1024 - 260));
  const maxPageH = 960;
  let PW = Math.min(maxPageW, (pg.width || 800) / 1.8);
  let PH = PW * ((pg.height || 1131) / (pg.width || 800));
  if (PH > maxPageH) {
    PH = maxPageH;
    PW = PH * ((pg.width || 800) / (pg.height || 1131));
  }
  const PAD = {
    top: PAD_TOP,
    right: Math.max(Math.round(PW * 0.45), PAD_RIGHT_MIN),
    bottom: PAD_BOTTOM,
    left: PAD_LEFT,
  };
  const CW = Math.round(PAD.left + PW + PAD.right);
  const CH = Math.round(PAD.top + PH + PAD.bottom);
  const pe = pg.pageElement
    ? pg.pageElement
    : { type: 'page', x1: PAD.left, y1: PAD.top, x2: PAD.left + PW, y2: PAD.top + PH };
  return { PW, PH, PAD, CW, CH, pe };
}

function showMobilePageChip(pageNum, total) {
  const chip = $('gpdfPageChip');
  const topCounter = $('topPageCounter');
  if (total <= 0) return;
  _gpdfActivePageNum = pageNum;
  if (topCounter) topCounter.textContent = `${pageNum} / ${total}`;
  if (!chip) return;
  const doc = getCurrentDoc();
  const pg = doc && doc.pages.find((p) => p.id === activePageId);
  const starHtml = pg && pg.starred ? '<span class="chipStar">★</span>' : '';
  const suffix = mobileStarredOnly ? ' · ★' : '';
  chip.innerHTML = `${starHtml}${pageNum} / ${total}${suffix}`;
}

function saveLastReadPage(docId, pageId) {
  if (!docId || !pageId) return;
  if (lastPages[docId] === pageId) return;
  lastPages[docId] = pageId;
  clearTimeout(_lastPageSaveTimer);
  _lastPageSaveTimer = setTimeout(() => {
    putMeta('lastPages', lastPages).catch(() => {});
  }, 450);
}

function getActivePageObj() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return null;
  return doc.pages.find((p) => p.id === activePageId) || doc.pages[0];
}

async function togglePageStar(pageId) {
  const doc = getCurrentDoc();
  if (!doc) return;
  const pg = doc.pages.find((p) => p.id === pageId);
  if (!pg) return;
  pg.starred = !pg.starred;
  pg.updatedAt = Date.now();
  await putPageMeta(doc.id, pg).catch(() => {});
  pushPageMeta(doc.id, pg);
  showToast(pg.starred ? 'Starred for revision' : 'Star removed', 'success');
  updateTopPageControls();
  if (isMobileReaderViewport()) {
    showMobilePageChip(_gpdfActivePageNum, doc.pages.length);
    if (_rvOpen) updateViewerHeaderUI();
    if (mobileStarredOnly && !pg.starred) {
      renderMobilePdfViewer(doc);
      if (_rvOpen) closeRevisionViewer();
    }
    refreshPageNavSheet();
  } else {
    renderSidebar();
  }
}

async function rotatePage90(pageId) {
  const doc = getCurrentDoc();
  if (!doc) return;
  const pg = doc.pages.find((p) => p.id === pageId);
  if (!pg || pg.blankImage) return showToast('Blank page cannot be rotated', 'error');
  if (!pg.baseDataUrl) {
    const localIm = await getPageImage(doc.id, pg.id).catch(() => null);
    if (localIm && localIm.baseDataUrl) pg.baseDataUrl = localIm.baseDataUrl;
  }
  if (!pg.baseDataUrl) return showToast('Image not loaded yet', 'error');

  const im = await loadImageElement(pg.baseDataUrl);
  if (!im) return showToast('Rotate failed', 'error');

  const cv = document.createElement('canvas');
  cv.width = im.naturalHeight || pg.height || 1131;
  cv.height = im.naturalWidth || pg.width || 800;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.translate(cv.width / 2, cv.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(im, -im.naturalWidth / 2, -im.naturalHeight / 2);
  const rotatedUrl = cv.toDataURL('image/jpeg', 0.88);

  pg.baseDataUrl = rotatedUrl;
  pg.width = cv.width;
  pg.height = cv.height;
  pg.pageElement = null;
  pg.updatedAt = Date.now();
  await putPageImage(doc.id, pg.id, rotatedUrl, pg.width, pg.height).catch(() => {});
  await putPageMeta(doc.id, pg).catch(() => {});
  pushPageImage(doc.id, pg.id, rotatedUrl, pg.width, pg.height);
  pushPageMeta(doc.id, pg);
  saveDocMeta(doc);

  const keepId = pg.id;
  renderDocument();
  if (isMobileReaderViewport()) {
    requestAnimationFrame(() => {
      document.querySelector(`.gpdfCard[data-page-id="${keepId}"]`)?.scrollIntoView({ behavior: 'auto', block: 'start' });
    });
    refreshPageNavSheet();
  }
  showToast('Rotated 90°', 'success');
}

function toggleNightInvert() {
  nightInvert = !nightInvert;
  putMeta('nightInvert', nightInvert).catch(() => {});
  const feed = document.querySelector('.gpdfFeed');
  if (feed) feed.classList.toggle('night-invert', nightInvert);
  const rv = $('revisionViewer');
  if (rv) rv.classList.toggle('night-invert', nightInvert);
  refreshPageNavSheet();
  showToast(nightInvert ? 'Night comfort ON' : 'Night comfort OFF', 'success');
}

async function downloadSinglePageImage(pg) {
  if (!pg || pg.blankImage) return showToast('Page is blank', 'error');
  let url = pg.baseDataUrl;
  if (!url) {
    const doc = getCurrentDoc();
    if (doc) {
      const localIm = await getPageImage(doc.id, pg.id).catch(() => null);
      if (localIm && localIm.baseDataUrl) url = localIm.baseDataUrl;
    }
  }
  if (!url) return showToast('Image not available', 'error');
  const a = document.createElement('a');
  const doc = getCurrentDoc();
  const idx = doc ? doc.pages.findIndex((p) => p.id === pg.id) + 1 : 1;
  a.href = url;
  a.download = `${(doc?.name || 'page').replace(/[^\w\s-]/g, '')}-p${idx}.jpg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast(`Saved page ${idx}`, 'success');
}

function jumpToPageIndex(idx) {
  const doc = getCurrentDoc();
  if (!doc || !doc.pages[idx]) return;
  const target = doc.pages[idx];
  activePageId = target.id;
  saveLastReadPage(doc.id, target.id);
  if (mobileStarredOnly && !target.starred) {
    mobileStarredOnly = false;
    renderMobilePdfViewer(doc);
  }
  if (_rvOpen) {
    const rvIdx = _rvPages.findIndex((x) => x.pg.id === target.id);
    if (rvIdx >= 0) goToViewerIndex(rvIdx, true);
    else {
      closeRevisionViewer();
      openRevisionViewer(target.id);
    }
    closePageNavSheet();
    return;
  }
  requestAnimationFrame(() => {
    const rec = _gpdfCanvases.get(target.id);
    if (mobileReadLayout === 'swipe' && rec && rec.pane && _gpdfFeedEl) {
      _gpdfFeedEl.scrollTo({ left: rec.pane.offsetLeft, behavior: 'smooth' });
    } else if (rec && rec.card) {
      rec.card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (rec && rec.sheet) {
      rec.sheet.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    showMobilePageChip(idx + 1, doc.pages.length);
  });
  closePageNavSheet();
}

function refreshPageNavSheet() {
  const sheet = $('gpdfNavSheet');
  if (!sheet || !sheet.classList.contains('open')) return;
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return closePageNavSheet();

  const pg = getActivePageObj();
  const curIdx = doc.pages.findIndex((p) => p.id === pg.id);
  const starredTotal = doc.pages.filter((p) => p.starred).length;

  $('navSheetPageLabel').textContent = `Page ${curIdx + 1} of ${doc.pages.length}`;
  $('navSheetStarCount').textContent = `${starredTotal} starred`;
  $('navJumpInput').max = String(doc.pages.length);
  $('navJumpInput').value = '';

  const starBtn = $('navStarBtn');
  starBtn.innerHTML = `${icon(pg.starred ? 'starFilled' : 'star', 'ic-sm')}<span>${pg.starred ? 'Starred' : 'Star'}</span>`;
  starBtn.classList.toggle('starred', !!pg.starred);

  $('navRotateBtn').innerHTML = `${icon('rotateCw', 'ic-sm')}<span>Rotate</span>`;
  const nightBtn = $('navNightBtn');
  nightBtn.innerHTML = `${icon('contrast', 'ic-sm')}<span>Night</span>`;
  nightBtn.classList.toggle('active', nightInvert);

  $('navSaveImgBtn').innerHTML = `${icon('download', 'ic-sm')}<span>Save</span>`;
  $('navDeleteBtn').innerHTML = `${icon('trash', 'ic-sm')}<span>Delete</span>`;

  const navFs = $('navFullscreenBtn');
  if (navFs) navFs.innerHTML = `${icon('maximize', 'ic-sm')}<span>Fullscreen</span>`;
  const navCompact = $('navCompactBtn');
  if (navCompact) {
    navCompact.innerHTML = `${icon('compact', 'ic-sm')}<span>${mobileCompactMode ? 'Compact ON' : 'Compact'}</span>`;
    navCompact.classList.toggle('active', mobileCompactMode);
  }
  updateWakeLockUI();
  updateInstallUI();

  const filtBtn = $('navFilterToggle');
  filtBtn.textContent = mobileStarredOnly ? `★ Starred (${starredTotal})` : `All Pages (${doc.pages.length})`;
  filtBtn.classList.toggle('active', mobileStarredOnly);

  const grid = $('navJumpGrid');
  grid.innerHTML = '';
  const list = mobileStarredOnly
    ? doc.pages.map((p, i) => ({ p, i })).filter((x) => x.p.starred)
    : doc.pages.map((p, i) => ({ p, i }));
  if (list.length === 0) {
    grid.innerHTML = '<span class="sheetSub" style="grid-column:1/-1;padding:12px 0;text-align:center;">No starred screenshots yet</span>';
    return;
  }
  list.forEach(({ p, i }) => {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'sheetJumpTile' + (p.id === pg.id ? ' current' : '') + (p.starred ? ' is-starred' : '');
    tile.textContent = String(i + 1);
    tile.onclick = () => jumpToPageIndex(i);
    grid.appendChild(tile);
  });
}

function openPageNavSheet() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return;
  const sheet = $('gpdfNavSheet');
  sheet.classList.add('open');
  sheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('mobile-sheet-open');
  refreshPageNavSheet();
}

function closePageNavSheet() {
  const sheet = $('gpdfNavSheet');
  if (!sheet) return;
  sheet.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('mobile-sheet-open');
}

function setMobilePageImage(pageId, dataUrl) {
  const rec = _gpdfCanvases.get(pageId);
  if (rec && rec.img && dataUrl) {
    if (rec.img.src !== dataUrl) rec.img.src = dataUrl;
    rec.sheet.classList.remove('loading');
  }
  const rvRec = _rvSlides.get(pageId);
  if (rvRec && rvRec.img && dataUrl && rvRec.img.src !== dataUrl) {
    rvRec.img.src = dataUrl;
  }
}

function pageHasVisibleAnnotations(pg) {
  return !pg.annotationsHidden && Array.isArray(pg.elements) && pg.elements.length > 0;
}

function computeElementBounds(el) {
  if (!el || el.type === 'page') return null;
  if (el.type === 'pen' || el.type === 'highlighter') {
    const pts = el.points;
    if (!Array.isArray(pts) || pts.length === 0) return null;
    const pad = Math.max(4, (Number(el.width) || 3) * 0.75);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!p) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) return null;
    return { x1: minX - pad, y1: minY - pad, x2: maxX + pad, y2: maxY + pad };
  }
  if (el.type === 'text') {
    const sz = Number(el.size) || 18;
    const lines = String(el.text || '').split('\n');
    const longest = lines.reduce((m, s) => Math.max(m, s.length), 1);
    const estW = Math.max(40, longest * sz * 0.58 + 12);
    const estH = Math.max(sz * 1.4, lines.length * sz * 1.4 + 8);
    const x1 = Number(el.x1) || 0;
    const y1 = Number(el.y1) || 0;
    return {
      x1,
      y1,
      x2: Math.max(x1 + estW, Number(el.x2) || 0),
      y2: Math.max(y1 + estH, Number(el.y2) || 0),
    };
  }
  if (typeof el.x1 === 'number' && typeof el.x2 === 'number') {
    const pad = el.type === 'arrow' ? Math.max(12, (Number(el.width) || 2) * 3) : Math.max(4, (Number(el.width) || 2) * 0.6);
    const minX = Math.min(el.x1, el.x2) - pad;
    const maxX = Math.max(el.x1, el.x2) + pad;
    const minY = Math.min(Number(el.y1) || 0, Number(el.y2) || 0) - pad;
    const maxY = Math.max(Number(el.y1) || 0, Number(el.y2) || 0) + pad;
    return { x1: minX, y1: minY, x2: maxX, y2: maxY };
  }
  return null;
}

// Computes exact zero-crop viewport rectangle covering screenshot + every PC note/drawing/arrow/image
function computeSmartPageCrop(pg) {
  const { CW, CH, pe } = getCanonicalPageLayout(pg);
  if (mobileFitMode === 'full') {
    // Check if there are annotations outside the page bounds; if not, keep balanced symmetric padding so page sits centered!
    let hasRightInk = false;
    if (!pg.annotationsHidden && Array.isArray(pg.elements)) {
      for (let i = 0; i < pg.elements.length; i++) {
        const b = computeElementBounds(pg.elements[i]);
        if (b && b.x2 > pe.x2 + 12) { hasRightInk = true; break; }
      }
    }
    if (hasRightInk || pg.blankImage) {
      return { CW, CH, pe, srcX: 0, srcY: 0, srcW: CW, srcH: CH, isFullCanvas: true };
    }
    const symPad = 24;
    const srcX = Math.max(0, pe.x1 - symPad);
    const srcY = Math.max(0, pe.y1 - symPad);
    const srcW = Math.min(CW, pe.x2 + symPad) - srcX;
    const srcH = Math.min(CH, pe.y2 + symPad) - srcY;
    return { CW, CH, pe, srcX, srcY, srcW: Math.max(1, srcW), srcH: Math.max(1, srcH), isFullCanvas: false };
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let hasContent = false;
  let hasBeyondPe = false;

  if (!pg.blankImage) {
    minX = pe.x1;
    minY = pe.y1;
    maxX = pe.x2;
    maxY = pe.y2;
    hasContent = true;
  }

  if (!pg.annotationsHidden && Array.isArray(pg.elements)) {
    for (let i = 0; i < pg.elements.length; i++) {
      const b = computeElementBounds(pg.elements[i]);
      if (!b) continue;
      if (b.x1 < pe.x1 - 4 || b.x2 > pe.x2 + 4 || b.y1 < pe.y1 - 4 || b.y2 > pe.y2 + 4) {
        hasBeyondPe = true;
      }
      if (b.x1 < minX) minX = b.x1;
      if (b.y1 < minY) minY = b.y1;
      if (b.x2 > maxX) maxX = b.x2;
      if (b.y2 > maxY) maxY = b.y2;
      hasContent = true;
    }
  }

  if (!hasContent || !Number.isFinite(minX)) {
    return { CW, CH, pe, srcX: pe.x1, srcY: pe.y1, srcW: Math.max(1, pe.x2 - pe.x1), srcH: Math.max(1, pe.y2 - pe.y1), isFullCanvas: false };
  }

  // Generous symmetric breathing room so no character or arrow tip ever touches a card edge
  const pad = hasBeyondPe || pg.blankImage ? 18 : 2;
  const srcX = Math.max(-24, minX - pad);
  const srcY = Math.max(-24, minY - pad);
  const srcMaxX = Math.min(CW + 24, maxX + pad);
  const srcMaxY = Math.min(CH + 24, maxY + pad);
  return {
    CW,
    CH,
    pe,
    srcX,
    srcY,
    srcW: Math.max(1, srcMaxX - srcX),
    srcH: Math.max(1, srcMaxY - srcY),
    isFullCanvas: hasBeyondPe || !!pg.blankImage,
  };
}

function paintMobileAnnotCanvas(pg, canvas) {
  if (!canvas || !canvas.isConnected) return;
  const token = (canvas._paintToken || 0) + 1;
  canvas._paintToken = token;

  const crop = computeSmartPageCrop(pg);
  const cssW = Math.max(240, window.innerWidth - 20);
  const DPR = Math.min(window.devicePixelRatio || 2, 2.5);
  const targetScale = cssW / crop.srcW;
  const cssH = Math.round(crop.srcH * targetScale);

  const w = Math.round(cssW * DPR);
  const h = Math.round(cssH * DPR);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  if (!pageHasVisibleAnnotations(pg)) return;

  ctx.save();
  ctx.scale(targetScale, targetScale);
  ctx.translate(-crop.srcX, -crop.srcY);
  for (let i = 0; i < pg.elements.length; i++) {
    const el = pg.elements[i];
    if (el.type === 'image' && el.src && (!el._img || el._img.src !== el.src || !el._img.complete)) {
      if (!el._img || el._img.src !== el.src) {
        const im = new Image();
        im.onload = () => {
          if (canvas.isConnected && canvas._paintToken === token) {
            paintMobileAnnotCanvas(pg, canvas);
          }
        };
        im.src = el.src;
        el._img = im;
      }
    }
    try { drawElement(ctx, el); } catch (_) {}
  }
  ctx.restore();
}

function updateMobilePageAnnotations(pg) {
  const rec = _gpdfCanvases.get(pg.id);
  if (!rec) return;
  const hasAnn = pageHasVisibleAnnotations(pg);
  if (!hasAnn) {
    if (rec.annotCanvas) {
      rec.annotCanvas.remove();
      rec.annotCanvas = null;
      rec.annotPainted = false;
    }
    return;
  }
  if (!rec.annotCanvas) {
    const ac = document.createElement('canvas');
    ac.className = 'gpdfAnnotCanvas';
    rec.sheet.appendChild(ac);
    rec.annotCanvas = ac;
  }
  rec.annotPainted = true;
  paintMobileAnnotCanvas(pg, rec.annotCanvas);
}

function buildMobilePageCard(doc, pg, idx, visPos, isSwipe) {
  const crop = computeSmartPageCrop(pg);
  const { pe, srcX, srcY, srcW, srcH, isFullCanvas } = crop;

  const card = document.createElement('div');
  card.className = 'gpdfCard';
  card.dataset.pageId = pg.id;

  // Quiet unboxed metadata header separating every screenshot cleanly
  const meta = document.createElement('div');
  meta.className = 'gpdfCardMeta';
  const numSpan = document.createElement('span');
  numSpan.textContent = `Page ${idx + 1}`;
  meta.appendChild(numSpan);
  if (pg.starred) {
    const dot = document.createElement('span');
    dot.className = 'gpdfCardDot';
    dot.textContent = '·';
    const starSpan = document.createElement('span');
    starSpan.className = 'gpdfCardStar';
    starSpan.textContent = '★';
    meta.append(dot, starSpan);
  }
  card.appendChild(meta);

  const sheet = document.createElement('div');
  sheet.className = 'gpdfPage' + (isFullCanvas ? ' is-full' : '');
  sheet.style.aspectRatio = `${srcW} / ${srcH}`;
  sheet.dataset.pageId = pg.id;
  sheet.dataset.pageIndex = String(idx + 1);

  const pctLeft = `${((pe.x1 - srcX) / srcW) * 100}%`;
  const pctTop = `${((pe.y1 - srcY) / srcH) * 100}%`;
  const pctWidth = `${((pe.x2 - pe.x1) / srcW) * 100}%`;
  const pctHeight = `${((pe.y2 - pe.y1) / srcH) * 100}%`;

  if (!pg.blankImage && isFullCanvas) {
    const sheetBg = document.createElement('div');
    sheetBg.className = 'gpdfSheetBg';
    sheetBg.style.left = pctLeft;
    sheetBg.style.top = pctTop;
    sheetBg.style.width = pctWidth;
    sheetBg.style.height = pctHeight;
    sheet.appendChild(sheetBg);
  }

  let img = null;
  if (!pg.blankImage) {
    img = document.createElement('img');
    img.className = 'gpdfBaseImg';
    img.alt = `Page ${idx + 1}`;
    img.decoding = 'async';
    img.loading = visPos < 3 ? 'eager' : 'lazy';
    img.draggable = false;
    img.style.left = pctLeft;
    img.style.top = pctTop;
    img.style.width = pctWidth;
    img.style.height = pctHeight;
    if (pg.baseDataUrl) {
      img.src = pg.baseDataUrl;
    } else {
      sheet.classList.add('loading');
    }
    img.onload = () => sheet.classList.remove('loading');
    img.onerror = () => sheet.classList.remove('loading');
    sheet.appendChild(img);
  }

  let annotCanvas = null;
  if (pageHasVisibleAnnotations(pg)) {
    annotCanvas = document.createElement('canvas');
    annotCanvas.className = 'gpdfAnnotCanvas';
    sheet.appendChild(annotCanvas);
  }

  card.appendChild(sheet);

  let pane = null;
  let zoomInner = null;
  if (isSwipe) {
    pane = document.createElement('div');
    pane.className = 'gpdfSwipePane';
    pane.dataset.pageId = pg.id;
    zoomInner = document.createElement('div');
    zoomInner.className = 'gpdfZoomWrap';
    zoomInner.appendChild(card);
    pane.appendChild(zoomInner);
  }

  return { card, sheet, img, annotCanvas, pane, zoomInner };
}

function renderMobilePdfViewer(doc) {
  destroyMobilePdfViewer();
  const scroll = $('docScroll');
  scroll.innerHTML = '';
  scroll.scrollTop = 0;
  scroll.scrollLeft = 0;
  _gpdfLastWidth = Math.round(window.innerWidth);
  updateReaderDockUI();

  if (doc.pages.length === 0) {
    scroll.innerHTML = `
      <div class="noPages">
        <div class="emptyIconWrap">${icon('upload', 'ic-xl')}</div>
        <h3>Add a PDF or image</h3>
        <p>Uploaded images and PDF pages appear here in crisp Drawboard-style full-width view.</p>
        <div class="emptyActions">
          <button class="btn-primary" id="noPagesUpload" type="button">${icon('upload', 'ic-sm')}<span>Upload Image / PDF</span></button>
        </div>
      </div>
    `;
    $('noPagesUpload').onclick = () => triggerUpload();
    return;
  }

  const visiblePages = mobileStarredOnly
    ? doc.pages.map((pg, idx) => ({ pg, idx })).filter((x) => x.pg.starred)
    : doc.pages.map((pg, idx) => ({ pg, idx }));

  if (mobileStarredOnly && visiblePages.length === 0) {
    scroll.innerHTML = `
      <div class="noPages">
        <div class="emptyIconWrap">${icon('star', 'ic-xl')}</div>
        <h3>No starred screenshots</h3>
        <p>Tap the page counter in the bottom dock and hit Star on important PYQs or formulas.</p>
        <div class="emptyActions">
          <button class="btn-primary" id="showAllPagesBtn" type="button">Show All Pages</button>
        </div>
      </div>
    `;
    $('showAllPagesBtn').onclick = () => {
      mobileStarredOnly = false;
      renderMobilePdfViewer(doc);
    };
    return;
  }

  const isSwipe = mobileReadLayout === 'swipe';
  const total = doc.pages.length;
  scroll.classList.toggle('is-swipe-host', isSwipe);

  const zoomWrap = document.createElement('div');
  zoomWrap.className = 'gpdfZoomWrap' + (isSwipe ? ' is-swipe' : '');
  _gpdfZoomWrapEl = zoomWrap;

  const feed = document.createElement('div');
  feed.className = 'gpdfFeed' + (isSwipe ? ' is-swipe' : '') + (mobileCompactMode ? ' is-compact' : '') + (nightInvert ? ' night-invert' : '');
  _gpdfFeedEl = feed;

  const obsRoot = isSwipe ? feed : scroll;

  _gpdfAnnotObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const pid = entry.target.dataset.pageId;
        const rec = _gpdfCanvases.get(pid);
        if (rec && rec.annotCanvas && !rec.annotPainted) {
          const pg = doc.pages.find((p) => p.id === pid);
          if (pg) {
            rec.annotPainted = true;
            paintMobileAnnotCanvas(pg, rec.annotCanvas);
          }
        }
      }
    },
    { root: obsRoot, rootMargin: isSwipe ? '0px 800px' : '1200px 0px', threshold: 0.01 }
  );

  visiblePages.forEach(({ pg, idx }, visPos) => {
    const built = buildMobilePageCard(doc, pg, idx, visPos, isSwipe);
    feed.appendChild(isSwipe ? built.pane : built.card);
    _gpdfCanvases.set(pg.id, {
      card: built.card,
      sheet: built.sheet,
      img: built.img,
      annotCanvas: built.annotCanvas,
      pane: built.pane,
      zoomInner: built.zoomInner,
      annotPainted: false,
    });

    if (built.annotCanvas) {
      if (visPos < 2) {
        _gpdfCanvases.get(pg.id).annotPainted = true;
        paintMobileAnnotCanvas(pg, built.annotCanvas);
      } else {
        _gpdfAnnotObserver.observe(built.sheet);
      }
    }

    if (!pg.blankImage && !pg.baseDataUrl) {
      getPageImage(doc.id, pg.id).then((localIm) => {
        if (localIm && localIm.baseDataUrl) {
          pg.baseDataUrl = localIm.baseDataUrl;
          if (localIm.hash) pg.imageHash = localIm.hash;
          setMobilePageImage(pg.id, localIm.baseDataUrl);
        } else {
          const requested = requestPageImageCloud(doc.id, pg.id);
          if (!requested) built.sheet.classList.remove('loading');
        }
      });
    }
  });

  // Single-tap toggles auto-hiding top bar; double-tap toggles crisp 1x <-> 2.2x zoom with reset pill
  let activePageNum = 1;
  let tapStart = null;
  let lastTap = null;
  let singleTapTimer = null;

  feed.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) {
      tapStart = null;
      return;
    }
    const targetPageEl = e.target && e.target.closest ? e.target.closest('.gpdfPage') : null;
    const t = e.touches[0];
    tapStart = { x: t.clientX, y: t.clientY, t: Date.now(), moved: false, pageId: targetPageEl ? targetPageEl.dataset.pageId : null };
  }, { passive: true });
  feed.addEventListener('touchmove', (e) => {
    if (!tapStart || e.touches.length !== 1) {
      tapStart = null;
      return;
    }
    const t = e.touches[0];
    if (Math.hypot(t.clientX - tapStart.x, t.clientY - tapStart.y) > 10) {
      tapStart.moved = true;
    }
  }, { passive: true });
  feed.addEventListener('touchend', (e) => {
    if (!tapStart || tapStart.moved || e.touches.length > 0) {
      tapStart = null;
      return;
    }
    if (Date.now() - _rvJustClosedAt < 350) {
      tapStart = null;
      return;
    }
    const now = Date.now();
    const dtDown = now - tapStart.t;
    const endX = tapStart.x;
    const endY = tapStart.y;
    const tappedPageId = tapStart.pageId;
    tapStart = null;
    if (dtDown > 240) return;

    if (lastTap && now - lastTap.t < 290 && Math.hypot(endX - lastTap.x, endY - lastTap.y) < 30) {
      clearTimeout(singleTapTimer);
      lastTap = null;
      const prevZoom = _gpdfZoom;
      const nextZoom = prevZoom > 1.2 ? 1 : 2.2;
      _gpdfZoom = nextZoom;

      if (isSwipe) {
        const rec = _gpdfCanvases.get(activePageId);
        if (rec && rec.zoomInner && rec.pane) {
          rec.zoomInner.style.width = nextZoom === 1 ? '100%' : `${nextZoom * 100}%`;
          if (nextZoom === 1) {
            rec.pane.scrollLeft = 0;
          } else {
            const rect = rec.pane.getBoundingClientRect();
            const relX = endX - rect.left;
            const relY = endY - rect.top;
            const ratio = nextZoom / prevZoom;
            rec.pane.scrollLeft = Math.max(0, (rec.pane.scrollLeft + relX) * ratio - relX);
            rec.pane.scrollTop = Math.max(0, (rec.pane.scrollTop + relY) * ratio - relY);
          }
        }
      } else {
        const rect = scroll.getBoundingClientRect();
        const relX = endX - rect.left;
        const relY = endY - rect.top;
        const contentX = scroll.scrollLeft + relX;
        const contentY = scroll.scrollTop + relY;
        const ratio = nextZoom / prevZoom;
        zoomWrap.style.width = nextZoom === 1 ? '100%' : `${nextZoom * 100}%`;
        if (nextZoom === 1) {
          scroll.scrollLeft = 0;
          scroll.scrollTop = Math.max(0, contentY * ratio - relY);
        } else {
          scroll.scrollLeft = Math.max(0, contentX * ratio - relX);
          scroll.scrollTop = Math.max(0, contentY * ratio - relY);
        }
      }
      updateZoomResetUI();
    } else {
      lastTap = { x: endX, y: endY, t: now };
      clearTimeout(singleTapTimer);
      singleTapTimer = setTimeout(() => {
        if (tappedPageId && _gpdfZoom <= 1.05) {
          openRevisionViewer(tappedPageId);
        } else {
          setMobileChromeHidden(!_gpdfChromeHidden);
        }
      }, 260);
    }
  }, { passive: true });

  zoomWrap.appendChild(feed);
  scroll.appendChild(zoomWrap);

  // Track active page accurately in both Scroll and Swipe modes
  const ratios = new Map();
  _gpdfObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const pid = entry.target.dataset.pageId;
        if (entry.isIntersecting) ratios.set(pid, entry.intersectionRatio);
        else ratios.delete(pid);
      }
      let bestPid = null;
      let bestRatio = 0;
      for (const [pid, r] of ratios.entries()) {
        if (r > bestRatio) {
          bestRatio = r;
          bestPid = pid;
        }
      }
      if (bestPid) {
        const el = _gpdfCanvases.get(bestPid)?.sheet;
        if (el) {
          activePageNum = Number(el.dataset.pageIndex) || 1;
          activePageId = bestPid;
          saveLastReadPage(doc.id, bestPid);
          showMobilePageChip(activePageNum, total);
        }
      }
    },
    { root: obsRoot, threshold: [0, 0.25, 0.5, 0.75] }
  );
  feed.querySelectorAll('.gpdfPage').forEach((el) => _gpdfObserver.observe(el));

  // Auto-hide top bar on downward scroll in Scroll mode (dead-zone prevents jitter)
  if (!isSwipe) {
    let lastScrollY = 0;
    let scrollRAF = null;
    _gpdfScrollHandler = () => {
      if (scrollRAF) return;
      scrollRAF = requestAnimationFrame(() => {
        scrollRAF = null;
        const curY = scroll.scrollTop;
        const delta = curY - lastScrollY;
        if (curY < 48) {
          setMobileChromeHidden(false);
        } else if (delta > 14) {
          setMobileChromeHidden(true);
        } else if (delta < -14) {
          setMobileChromeHidden(false);
        }
        lastScrollY = curY;
      });
    };
    scroll.addEventListener('scroll', _gpdfScrollHandler, { passive: true });
  } else {
    _gpdfSwipeEl = feed;
    let swipeRAF = null;
    _gpdfScrollHandler = () => {
      if (swipeRAF) return;
      swipeRAF = requestAnimationFrame(() => {
        swipeRAF = null;
        const pageW = Math.max(1, feed.clientWidth);
        const visIdx = Math.max(0, Math.min(visiblePages.length - 1, Math.round(feed.scrollLeft / pageW)));
        const hit = visiblePages[visIdx];
        if (hit && hit.pg.id !== activePageId) {
          activePageId = hit.pg.id;
          activePageNum = hit.idx + 1;
          saveLastReadPage(doc.id, hit.pg.id);
          showMobilePageChip(activePageNum, total);
        }
      });
    };
    feed.addEventListener('scroll', _gpdfScrollHandler, { passive: true });
  }

  // Resume right at active/last-read page when reopening or switching Scroll <-> Swipe / Fit <-> Full
  const restoreId =
    (_restoreLastPageForDoc === doc.id && (activePageId || lastPages[doc.id])) ||
    null;
  if (restoreId) {
    _restoreLastPageForDoc = null;
    const rec = _gpdfCanvases.get(restoreId);
    if (rec) {
      activePageNum = Number(rec.sheet.dataset.pageIndex) || 1;
      activePageId = restoreId;
      requestAnimationFrame(() => {
        if (isSwipe && rec.pane) {
          feed.scrollTo({ left: rec.pane.offsetLeft, behavior: 'auto' });
        } else if (rec.card) {
          rec.card.scrollIntoView({ behavior: 'auto', block: 'start' });
        }
        showMobilePageChip(activePageNum, total);
      });
      return;
    }
  }
  const initialNum = visiblePages[0] ? visiblePages[0].idx + 1 : 1;
  activePageNum = initialNum;
  if (visiblePages[0]) activePageId = visiblePages[0].pg.id;
  showMobilePageChip(initialNum, total);
}

function renderDocument() {
  Object.values(pageInstances).forEach((inst) => inst.destroy());
  pageInstances = {};
  destroyMobilePdfViewer();

  const doc = getCurrentDoc();
  if (!doc) return;

  // Mobile: clean Google Drive / Google PDF Viewer experience (covers wide landscape phones)
  _renderedAsMobile = isMobileReaderViewport();
  if (_renderedAsMobile) {
    renderMobilePdfViewer(doc);
    return;
  }

  const scroll = $('docScroll');
  scroll.innerHTML = '';

  if (doc.pages.length === 0) {
    scroll.innerHTML = `
      <div class="noPages">
        <div class="emptyIconWrap">${icon('upload', 'ic-xl')}</div>
        <h3>Add your first page</h3>
        <p>Upload a PDF or images, drop files anywhere on this canvas, or start with a blank page.</p>
        <div class="emptyActions">
          <button class="btn-primary" id="noPagesUpload" type="button">${icon('upload', 'ic-sm')}<span>Upload PDF / Image</span></button>
          <button id="noPagesBlank" type="button">${icon('plus', 'ic-sm')}<span>Blank Page</span></button>
        </div>
      </div>
    `;
    $('noPagesUpload').onclick = () => triggerUpload();
    $('noPagesBlank').onclick = () => addBlankPage();
    renderSidebar();
    updateHistoryButtons();
    return;
  }

  const frag = document.createDocumentFragment();
  doc.pages.forEach((pg, idx) => {
    const { viewport, block } = buildPageBlock(pg, idx);
    frag.appendChild(viewport);
    pageInstances[pg.id] = new PageInstance(pg, block, canvasHooks);

    // Ensure lazy image hydration from local IDB or server
    if (!pg.blankImage && !pg.baseDataUrl) {
      getPageImage(doc.id, pg.id).then((localIm) => {
        if (localIm && localIm.baseDataUrl) {
          pg.baseDataUrl = localIm.baseDataUrl;
          if (localIm.hash) pg.imageHash = localIm.hash;
          pageInstances[pg.id]?.updatePageImage(localIm.baseDataUrl);
        } else {
          requestPageImageCloud(doc.id, pg.id);
        }
      });
    }
  });
  scroll.appendChild(frag);
  renderSidebar();
  updateCursor();
  applyZoom(true);
  updateHistoryButtons();
  onDocumentChanged();
}

function renderPageThumbnail(pg, canvas) {
  if (!canvas) return;
  const W = 134, H = 184;
  const aspect = pg.width && pg.height ? pg.width / pg.height : 0.707;
  let tw, th;
  if (aspect > W / H) {
    tw = W;
    th = Math.round(W / aspect);
  } else {
    th = H;
    tw = Math.round(H * aspect);
  }
  tw = Math.max(12, tw);
  th = Math.max(12, th);
  const DPR = 2;
  canvas.width = tw * DPR;
  canvas.height = th * DPR;
  canvas.style.width = tw + 'px';
  canvas.style.height = th + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, tw, th);

  const inst = pageInstances[pg.id];
  if (inst) {
    const pe = inst.pageElement;
    const pageW = pe.x2 - pe.x1;
    const pageH = pe.y2 - pe.y1;
    if (pageW <= 0 || pageH <= 0) return;
    const scale = Math.min(tw / pageW, th / pageH);
    const ox = (tw - pageW * scale) / 2;
    const oy = (th - pageH * scale) / 2;
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);
    ctx.translate(-pe.x1, -pe.y1);
    ctx.fillStyle = '#fff';
    ctx.fillRect(pe.x1, pe.y1, pageW, pageH);
    if (!pg.blankImage && inst.pageImg && inst.pageImg.complete && inst.pageImg.naturalWidth > 0) {
      ctx.drawImage(inst.pageImg, pe.x1, pe.y1, pageW, pageH);
    }
    if (!pg.annotationsHidden) {
      for (let i = 0; i < inst.elements.length; i++) {
        try { drawElement(ctx, inst.elements[i]); } catch (_) {}
      }
    }
    ctx.restore();
  }
}

// ---------- Sidebar ----------

function toggleSidebar() {
  const sb = $('pageSidebar');
  const t = $('sidebarToggle');
  sb.classList.toggle('open');
  if (t) t.style.display = sb.classList.contains('open') ? 'none' : '';
}

function updateTopPageControls() {
  const doc = getCurrentDoc();
  const counter = $('topPageCounter');
  const starBtn = $('topStarBtn');
  if (!doc || !Array.isArray(doc.pages) || doc.pages.length === 0) {
    if (counter) counter.textContent = '0 / 0';
    if (starBtn) {
      starBtn.innerHTML = icon('star', 'ic-sm');
      starBtn.classList.remove('active');
    }
    return;
  }
  const idx = Math.max(0, doc.pages.findIndex((p) => p.id === activePageId));
  const pg = doc.pages[idx];
  if (counter) counter.textContent = `${idx + 1} / ${doc.pages.length}`;
  if (starBtn) {
    starBtn.innerHTML = icon(pg?.starred ? 'starFilled' : 'star', 'ic-sm');
    starBtn.classList.toggle('active', !!pg?.starred);
    starBtn.title = pg?.starred ? 'Remove star from this page' : 'Star this page for revision';
  }
}

function updateSidebarActive() {
  $$('.pageSidebar .pgThumb').forEach((el) => {
    el.classList.toggle('active', el.dataset.pageId === activePageId);
    el.classList.toggle('selected', selectedPages.has(el.dataset.pageId));
  });
  updateTopPageControls();
  updateSelBar();
}

function updateSelBar() {
  const bar = $('sbSelBar');
  const cnt = $('sbSelCount');
  if (!bar || !cnt) return;
  if (selectedPages.size > 0) {
    bar.classList.add('show');
    cnt.textContent = `${selectedPages.size} selected`;
  } else {
    bar.classList.remove('show');
  }
}

function renderSidebar() {
  const sb = $('pageSidebar');
  if (!sb) return;
  sb.innerHTML = '';
  const doc = getCurrentDoc();
  if (!doc) return;

  const header = document.createElement('div');
  header.className = 'sbHeader';
  header.innerHTML = `
    <button class="btn-ghost btn-icon" id="sbCloseBtn" title="Close" type="button">${icon('close', 'ic-sm')}</button>
    <span class="sbTitle">Pages (${doc.pages.length})</span>
    <button class="sbAddBtn" id="sbAddBtn" title="Add page" type="button">${icon('plus', 'ic-sm')}</button>
  `;
  header.querySelector('#sbCloseBtn').onclick = toggleSidebar;
  header.querySelector('#sbAddBtn').onclick = (e) => {
    e.stopPropagation();
    toggleAddMenu();
  };
  sb.appendChild(header);

  const addMenu = document.createElement('div');
  addMenu.className = 'addMenu';
  addMenu.id = 'addMenu';
  addMenu.innerHTML = `
    <button class="addMenuItem" data-action="upload" type="button">${icon('upload', 'ic-sm')}<span>Upload File</span></button>
    <button class="addMenuItem" data-action="blank" type="button">${icon('plus', 'ic-sm')}<span>Add Blank Page</span></button>
  `;
  addMenu.querySelectorAll('.addMenuItem').forEach((btn) => {
    btn.onclick = () => {
      closeAddMenu();
      if (btn.dataset.action === 'upload') triggerUpload();
      else addBlankPage();
    };
  });
  sb.appendChild(addMenu);

  const selBar = document.createElement('div');
  selBar.className = 'sbSelBar';
  selBar.id = 'sbSelBar';
  selBar.innerHTML = `<span id="sbSelCount">0 selected</span><button type="button">Delete</button>`;
  selBar.querySelector('button').onclick = () => deleteSelectedPages();
  sb.appendChild(selBar);
  updateSelBar();

  const starredCount = doc.pages.filter((p) => p.starred).length;
  const filterBar = document.createElement('div');
  filterBar.className = 'sbFilterBar';
  filterBar.innerHTML = `
    <button class="sbFilterBtn${!sidebarStarredOnly ? ' active' : ''}" data-sf="all" type="button">All (${doc.pages.length})</button>
    <button class="sbFilterBtn${sidebarStarredOnly ? ' active' : ''}" data-sf="starred" type="button">★ ${starredCount}</button>
  `;
  filterBar.querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      sidebarStarredOnly = b.dataset.sf === 'starred';
      renderSidebar();
    };
  });
  sb.appendChild(filterBar);

  const list = document.createElement('div');
  list.className = 'sbThumbList';
  sb.appendChild(list);

  doc.pages.forEach((pg, idx) => {
    if (sidebarStarredOnly && !pg.starred) return;
    const thumb = document.createElement('div');
    thumb.className = 'pgThumb';
    thumb.dataset.pageId = pg.id;
    thumb.dataset.idx = idx;
    if (pg.id === activePageId) thumb.classList.add('active');
    if (selectedPages.has(pg.id)) thumb.classList.add('selected');

    const frame = document.createElement('div');
    frame.className = 'thumbFrame';
    const isEmpty = pg.blankImage && (!pg.elements || pg.elements.length === 0);
    if (isEmpty) {
      const aspect = pg.width && pg.height ? pg.width / pg.height : 0.707;
      let w = 130, h = w / aspect;
      if (h > 180) { h = 180; w = h * aspect; }
      const shape = document.createElement('div');
      shape.className = 'blankPageShape';
      shape.style.width = w + 'px';
      shape.style.height = h + 'px';
      frame.appendChild(shape);
    } else {
      const tc = document.createElement('canvas');
      tc.className = 'thumbCanvas';
      frame.appendChild(tc);
      requestAnimationFrame(() => renderPageThumbnail(pg, tc));
    }
    thumb.appendChild(frame);

    const metaRow = document.createElement('div');
    metaRow.className = 'thumbMetaRow';
    const num = document.createElement('div');
    num.className = 'thumbNum';
    num.textContent = String(idx + 1);
    metaRow.appendChild(num);
    if (pg.starred) {
      const st = document.createElement('span');
      st.className = 'thumbStarDot';
      st.textContent = '★';
      metaRow.appendChild(st);
    }
    thumb.appendChild(metaRow);

    const actions = document.createElement('div');
    actions.className = 'thumbActions';
    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    if (pg.starred) starBtn.classList.add('starred');
    starBtn.innerHTML = icon(pg.starred ? 'starFilled' : 'star', 'ic-sm');
    starBtn.title = pg.starred ? 'Remove star' : 'Star for revision';
    starBtn.onclick = (e) => {
      e.stopPropagation();
      togglePageStar(pg.id);
    };
    const rotBtn = document.createElement('button');
    rotBtn.type = 'button';
    rotBtn.innerHTML = icon('rotateCw', 'ic-sm');
    rotBtn.title = 'Rotate 90°';
    rotBtn.onclick = (e) => {
      e.stopPropagation();
      rotatePage90(pg.id);
    };
    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.innerHTML = pg.annotationsHidden ? icon('eyeOff', 'ic-sm') : icon('eye', 'ic-sm');
    hideBtn.title = 'Toggle annotations';
    hideBtn.onclick = (e) => {
      e.stopPropagation();
      togglePageAnnotations(pg.id);
    };
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.innerHTML = icon('trash', 'ic-sm');
    delBtn.title = 'Delete page';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      if (selectedPages.has(pg.id) && selectedPages.size > 1) deleteSelectedPages();
      else deleteSinglePage(pg.id);
    };
    actions.append(starBtn, rotBtn, hideBtn, delBtn);
    thumb.appendChild(actions);

    thumb.addEventListener('click', (e) => {
      if (thumb._suppressClick) {
        thumb._suppressClick = false;
        return;
      }
      if (e.target.closest('input, button')) return;
      handleThumbClick(pg.id, idx, e);
    });
    thumb.addEventListener('pointerdown', (e) => {
      if (sidebarStarredOnly || e.button !== 0 || e.target.closest('button, input')) return;
      startThumbDrag(thumb, e, doc, idx);
    });
    list.appendChild(thumb);
  });
}

function handleThumbClick(pageId, idx, e) {
  const doc = getCurrentDoc();
  if (!doc) return;
  if (e.ctrlKey || e.metaKey) {
    if (selectedPages.has(pageId)) selectedPages.delete(pageId);
    else selectedPages.add(pageId);
    selectedPagesAnchor = idx;
  } else if (e.shiftKey && selectedPagesAnchor >= 0) {
    selectedPages.clear();
    const start = Math.min(selectedPagesAnchor, idx);
    const end = Math.max(selectedPagesAnchor, idx);
    for (let i = start; i <= end; i++) selectedPages.add(doc.pages[i].id);
  } else {
    selectedPages.clear();
    selectedPages.add(pageId);
    selectedPagesAnchor = idx;
  }
  activePageId = pageId;
  updateSidebarActive();
  const b = document.querySelector(`.pageBlock[data-page-id="${pageId}"]`);
  if (b) b.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function clearPageSelection() {
  if (selectedPages.size === 0) return;
  selectedPages.clear();
  selectedPagesAnchor = -1;
  updateSidebarActive();
}

function selectAllPages() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return;
  selectedPages.clear();
  doc.pages.forEach((pg) => selectedPages.add(pg.id));
  updateSidebarActive();
  showToast(`${doc.pages.length} page(s) selected`, 'success');
}

function toggleAddMenu() {
  const m = $('addMenu');
  if (m) m.classList.toggle('open');
}
function closeAddMenu() {
  const m = $('addMenu');
  if (m) m.classList.remove('open');
}
document.addEventListener('click', (e) => {
  const m = $('addMenu');
  if (!m || !m.classList.contains('open')) return;
  if (!e.target.closest('.addMenu') && !e.target.closest('#sbAddBtn')) closeAddMenu();
});

async function addBlankPage() {
  const doc = getCurrentDoc();
  if (!doc) return showToast('Open a document first', 'error');
  let W = 800, H = 1131;
  if (doc.pages.length > 0) {
    const last = doc.pages[doc.pages.length - 1];
    if (last.width && last.height) { W = last.width; H = last.height; }
  }
  const newPage = {
    id: uid(),
    baseDataUrl: make1x1White(),
    width: W,
    height: H,
    elements: [],
    pageElement: null,
    blankImage: true,
    annotationsHidden: false,
    updatedAt: Date.now(),
  };
  doc.pages.push(newPage);
  activePageId = newPage.id;
  selectedPages.clear();
  selectedPages.add(newPage.id);
  selectedPagesAnchor = doc.pages.length - 1;
  await putPageMeta(doc.id, newPage);
  await putPageImage(doc.id, newPage.id, newPage.baseDataUrl, W, H);
  pushPageMeta(doc.id, newPage);
  saveDocMeta(doc);
  renderDocument();
  setTimeout(() => {
    const b = document.querySelector(`.pageBlock[data-page-id="${newPage.id}"]`);
    if (b) b.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 80);
  showToast('Blank page added', 'success');
}

function deepClonePage(pg) {
  return JSON.parse(JSON.stringify(pg, (k, v) => (k === '_img' ? undefined : v)));
}

async function deleteSinglePage(pageId) {
  const ok = await confirmModal({
    title: 'Delete page?',
    message: 'You can restore it right away with Ctrl+Z.',
    confirmText: 'Delete Page',
    danger: true,
  });
  if (!ok) return;
  const doc = getCurrentDoc();
  if (!doc) return;
  const idx = doc.pages.findIndex((p) => p.id === pageId);
  if (idx < 0) return;
  pageDeleteHistory.push({ docId: doc.id, page: deepClonePage(doc.pages[idx]), index: idx });
  if (pageDeleteHistory.length > 50) pageDeleteHistory.shift();
  pageInstances[pageId]?.destroy();
  delete pageInstances[pageId];
  doc.pages.splice(idx, 1);
  if (activePageId === pageId) activePageId = doc.pages[0]?.id || null;
  selectedPages.delete(pageId);
  await deletePageLocal(doc.id, pageId);
  deletePageRemote(doc.id, pageId);
  saveDocMeta(doc);
  renderDocument();
  showToast('Page deleted (Ctrl+Z to restore)', 'success');
}

async function deleteSelectedPages() {
  const doc = getCurrentDoc();
  if (!doc || selectedPages.size === 0) return;
  const count = selectedPages.size;
  const ok = await confirmModal({
    title: `Delete ${count} selected page${count !== 1 ? 's' : ''}?`,
    message: 'You can restore deleted pages with Ctrl+Z.',
    confirmText: 'Delete',
    danger: true,
  });
  if (!ok) return;
  const ids = new Set(selectedPages);
  const snaps = [];
  doc.pages.forEach((pg, i) => {
    if (ids.has(pg.id)) snaps.push({ page: deepClonePage(pg), index: i });
  });
  snaps.sort((a, b) => b.index - a.index);
  snaps.forEach((s) => pageDeleteHistory.push({ docId: doc.id, page: s.page, index: s.index }));
  for (const id of ids) {
    pageInstances[id]?.destroy();
    delete pageInstances[id];
    await deletePageLocal(doc.id, id);
    deletePageRemote(doc.id, id);
  }
  doc.pages = doc.pages.filter((pg) => !ids.has(pg.id));
  if (activePageId && ids.has(activePageId)) activePageId = doc.pages[0]?.id || null;
  selectedPages.clear();
  selectedPagesAnchor = -1;
  saveDocMeta(doc);
  renderDocument();
  showToast(`${count} page${count !== 1 ? 's' : ''} deleted`, 'success');
}

async function restoreLastDeletedPage() {
  if (pageDeleteHistory.length === 0) return false;
  const last = pageDeleteHistory[pageDeleteHistory.length - 1];
  if (last.docId !== currentDocId) return false;
  const doc = getCurrentDoc();
  if (!doc) return false;
  const pg = last.page;
  const insertAt = Math.min(last.index, doc.pages.length);
  doc.pages.splice(insertAt, 0, pg);
  pageDeleteHistory.pop();
  await putPageMeta(doc.id, pg);
  await putPageElements(doc.id, pg.id, pg.elements || [], pg.updatedAt || Date.now());
  await putPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height);
  pushPageMeta(doc.id, pg);
  pushPageElements(doc.id, pg.id, pg.elements || [], pg.updatedAt || Date.now());
  if (pg.baseDataUrl) pushPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height);
  saveDocMeta(doc);
  renderDocument();
  activePageId = pg.id;
  updateSidebarActive();
  showToast('Page restored', 'success');
  return true;
}

function togglePageAnnotations(pageId) {
  const doc = getCurrentDoc();
  if (!doc) return;
  const pg = doc.pages.find((p) => p.id === pageId);
  if (!pg) return;
  pg.annotationsHidden = !pg.annotationsHidden;
  pg.updatedAt = Date.now();
  const inst = pageInstances[pageId];
  if (inst) {
    inst.invalidateCache();
    inst.scheduleRender();
    inst.saveMeta();
  }
  renderSidebar();
}

function startThumbDrag(thumb, e, doc, startIdx) {
  const startX = e.clientX, startY = e.clientY;
  let isDragging = false, ghost = null, dropLine = null, targetIdx = startIdx;

  const onMove = (ev) => {
    const dx = ev.clientX - startX, dy = ev.clientY - startY;
    if (!isDragging && Math.hypot(dx, dy) > 6) {
      isDragging = true;
      thumb.classList.add('dragging');
      thumb._suppressClick = true;
      ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      const pg = doc.pages[startIdx];
      if (pg && pg.baseDataUrl && !pg.blankImage) {
        const im = document.createElement('img');
        im.src = pg.baseDataUrl;
        im.alt = '';
        ghost.appendChild(im);
      }
      const sp = document.createElement('span');
      sp.textContent = `Page ${startIdx + 1}`;
      ghost.appendChild(sp);
      document.body.appendChild(ghost);

      dropLine = document.createElement('div');
      dropLine.className = 'drop-line';
      dropLine.style.opacity = '0';
      document.body.appendChild(dropLine);
      document.body.style.cursor = 'grabbing';
    }
    if (!isDragging) return;
    ghost.style.left = ev.clientX + 14 + 'px';
    ghost.style.top = ev.clientY - 14 + 'px';
    const items = Array.from(document.querySelectorAll('.sbThumbList .pgThumb'));
    targetIdx = items.length;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (ev.clientY < r.top + r.height / 2) {
        targetIdx = i;
        break;
      }
    }
    let refRect;
    if (targetIdx < items.length) {
      refRect = items[targetIdx].getBoundingClientRect();
      dropLine.style.top = refRect.top - 2 + 'px';
    } else if (items.length) {
      refRect = items[items.length - 1].getBoundingClientRect();
      dropLine.style.top = refRect.bottom + 'px';
    } else return;
    dropLine.style.left = refRect.left + 'px';
    dropLine.style.width = refRect.width + 'px';
    dropLine.style.opacity = '1';
  };

  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.body.style.cursor = '';
    if (!isDragging) return;
    thumb.classList.remove('dragging');
    ghost?.remove();
    dropLine?.remove();
    if (targetIdx === startIdx || targetIdx === startIdx + 1) return;
    const [moved] = doc.pages.splice(startIdx, 1);
    const insertAt = targetIdx > startIdx ? targetIdx - 1 : targetIdx;
    doc.pages.splice(insertAt, 0, moved);
    saveDocMeta(doc);
    renderDocument();
    showToast('Page reordered', 'success');
  };

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

// ---------- File Upload, PDF & Image Compression ----------

function readFileAsDataURL(f) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = rej;
    fr.readAsDataURL(f);
  });
}

function blobToDataURL(b) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = rej;
    fr.readAsDataURL(b);
  });
}

async function compressImageDataUrl(dataUrl, maxDim = 2200, quality = 0.86) {
  const img = new Image();
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = rej;
    img.src = dataUrl;
  });
  let w = img.naturalWidth || 800;
  let h = img.naturalHeight || 1131;
  const maxSide = Math.max(w, h);
  if (maxSide > maxDim) {
    const s = maxDim / maxSide;
    w = Math.round(w * s);
    h = Math.round(h * s);
  }
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return { dataUrl: cv.toDataURL('image/jpeg', quality), width: w, height: h };
}

function triggerUpload() {
  const inp = $('fileUpload');
  inp.value = '';
  inp.onchange = async () => {
    await handleUploadFiles(Array.from(inp.files || []));
  };
  inp.click();
}

async function handleUploadFiles(files) {
  const doc = getCurrentDoc();
  if (!doc) return showToast('Open a document first', 'error');
  let count = 0;
  for (const file of files) {
    if (file.type === 'application/pdf') {
      count += await loadPDF(file, doc);
    } else if (file.type.startsWith('image/')) {
      await loadImagePage(file, doc);
      count++;
    }
  }
  if (count > 0) {
    saveDocMeta(doc);
    renderDocument();
    showToast(`Added ${count} page${count !== 1 ? 's' : ''}`, 'success');
    // On mobile Google PDF viewer, scroll straight to the newly uploaded page
    if (isMobileReaderViewport() && doc.pages.length > 0) {
      const targetId = doc.pages[doc.pages.length - count]?.id || doc.pages[doc.pages.length - 1].id;
      requestAnimationFrame(() => {
        document.querySelector(`.gpdfPage[data-page-id="${targetId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }
}

async function loadPDF(file, doc) {
  if (!window.pdfjsLib) {
    showToast('PDF engine still loading, please retry', 'error');
    return 0;
  }
  const buf = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
  for (let i = 1; i <= pdf.numPages; i++) {
    if (pdf.numPages > 1) showToast(`Importing page ${i} of ${pdf.numPages}…`);
    const page = await pdf.getPage(i);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(2.0, 2200 / Math.max(1, baseVp.width, baseVp.height));
    const vp = page.getViewport({ scale: Math.max(1.25, scale) });
    const cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    const pctx = cv.getContext('2d');
    pctx.fillStyle = '#fff';
    pctx.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: pctx, viewport: vp }).promise;
    const dataUrl = cv.toDataURL('image/jpeg', 0.86);
    const pg = {
      id: uid(),
      baseDataUrl: dataUrl,
      width: cv.width,
      height: cv.height,
      elements: [],
      pageElement: null,
      blankImage: false,
      annotationsHidden: false,
      updatedAt: Date.now(),
    };
    doc.pages.push(pg);
    await putPageMeta(doc.id, pg);
    await putPageImage(doc.id, pg.id, dataUrl, pg.width, pg.height);
    pushPageMeta(doc.id, pg);
    pushPageImage(doc.id, pg.id, dataUrl, pg.width, pg.height);
    // Yield to keep UI smooth during large multi-page PDF imports
    await new Promise((r) => requestAnimationFrame(r));
  }
  return pdf.numPages;
}

async function loadImagePage(file, doc) {
  const processed = await processImageFileOffThread(file, {
    maxDim: 1600,
    quality: 0.80,
    autoTrim: isAutoTrimEnabled(),
  });
  const pg = {
    id: uid(),
    baseDataUrl: processed.dataUrl,
    blobHash: processed.blobHash,
    imageHash: processed.blobHash,
    cropRect: processed.cropRect || null,
    width: processed.width || 1200,
    height: processed.height || 800,
    elements: [],
    curtains: [],
    revCount: 0,
    confidence: 0,
    lastReviewedAt: 0,
    pageElement: null,
    blankImage: false,
    annotationsHidden: false,
    updatedAt: Date.now(),
  };
  doc.pages.push(pg);
  await putPageMeta(doc.id, pg, 'ADD_PAGE');
  await putPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height, pg.blobHash);
  pushPageMeta(doc.id, pg);
  pushPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height);
  if (processed.isDuplicate) {
    showToast('Duplicate screenshot reused from cache (0 KB extra)', 'success');
  }
}

async function insertImageAt(inst, x, y) {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.multiple = true;
  inp.onchange = async () => {
    const files = Array.from(inp.files || []);
    if (files.length === 0) {
      returnToDefault();
      return;
    }
    const { CW, CH, PW } = inst.layout;
    const CASCADE = 28;
    const added = [];
    for (let idx = 0; idx < files.length; idx++) {
      const raw = await readFileAsDataURL(files[idx]);
      const { dataUrl, width, height } = await compressImageDataUrl(raw, 1200, 0.85);
      const im = new Image();
      await new Promise((r) => { im.onload = r; im.src = dataUrl; });
      const s = Math.min(1, (PW * 0.8) / width);
      const w = width * s;
      const h = height * s;
      const px = Math.min(Math.max(0, x + idx * CASCADE), Math.max(0, CW - w));
      const py = Math.min(Math.max(0, y + idx * CASCADE), Math.max(0, CH - h));
      const el = { type: 'image', x1: px, y1: py, x2: px + w, y2: py + h, src: dataUrl, _img: im };
      inst.elements.push(el);
      added.push(el);
    }
    if (added.length) inst.setSelection(added);
    inst.pushUndo();
    inst.saveElements();
    inst.invalidateCache();
    inst.scheduleRender();
    showToast(`${files.length} image(s) added`, 'success');
    returnToDefault();
  };
  inp.click();
}

function initDragDrop() {
  const scroll = $('docScroll');
  const overlay = $('dropOverlay');
  let dragCounter = 0;
  scroll.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragCounter++;
    overlay.style.display = 'flex';
  });
  scroll.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
  });
  scroll.addEventListener('dragleave', () => {
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      overlay.style.display = 'none';
    }
  });
  scroll.addEventListener('drop', async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    dragCounter = 0;
    overlay.style.display = 'none';
    await handleUploadFiles(Array.from(e.dataTransfer.files));
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());
}

// ---------- Clipboard ----------

function ensureActiveInstance() {
  const doc = getCurrentDoc();
  if (!doc) return null;
  let inst = activePageId && pageInstances[activePageId];
  if (!inst && doc.pages.length > 0) {
    activePageId = doc.pages[0].id;
    inst = pageInstances[activePageId];
    if (inst) updateSidebarActive();
  }
  return inst;
}

function copySelection() {
  const inst = ensureActiveInstance();
  if (!inst) return false;
  const pageSelected = inst.selection.includes(inst.pageElement);
  const otherEls = inst.selection.filter((el) => el !== inst.pageElement);
  const forgiving = !pageSelected && otherEls.length === 0 && inst.pg.baseDataUrl && !inst.pg.blankImage;
  pageImageClipboard = null;
  annotationClipboard = [];
  let didCopy = false;

  if ((pageSelected || forgiving) && inst.pg.baseDataUrl && !inst.pg.blankImage) {
    pageImageClipboard = { dataUrl: inst.pg.baseDataUrl, width: inst.pg.width, height: inst.pg.height };
    didCopy = true;
  }
  if (otherEls.length > 0) {
    annotationClipboard = otherEls.map((el) => {
      const c = { ...el };
      delete c._img;
      if (c.points) c.points = c.points.map((p) => ({ ...p }));
      return c;
    });
    didCopy = true;
  }
  if (!didCopy) {
    showToast(inst.pg.blankImage ? 'Page is blank' : 'Nothing to copy', 'error');
    return false;
  }
  const parts = [];
  if (pageImageClipboard) parts.push('page image');
  if (annotationClipboard.length > 0) parts.push(`${annotationClipboard.length} annotation(s)`);
  showToast(`${parts.join(' + ')} copied`, 'success');
  return true;
}

function pasteClipboard() {
  const inst = ensureActiveInstance();
  if (!inst) return false;
  const willImg = !!pageImageClipboard;
  const willEls = annotationClipboard.length > 0;
  if (!willImg && !willEls) return false;
  if (willImg) {
    inst.pg.blankImage = false;
    inst.updatePageImage(pageImageClipboard.dataUrl);
    inst.saveImage();
    inst.saveMeta();
  }
  if (willEls) {
    const OFF = 20;
    const newEls = annotationClipboard.map((el) => {
      const c = { ...el };
      if (c.points) c.points = c.points.map((p) => ({ x: p.x + OFF, y: p.y + OFF }));
      else { c.x1 += OFF; c.y1 += OFF; c.x2 += OFF; c.y2 += OFF; }
      if (c.type === 'image' && c.src) {
        const im = new Image();
        im.onload = () => { inst.invalidateCache(); inst.scheduleRender(); };
        im.src = c.src;
        c._img = im;
      }
      return c;
    });
    inst.elements.push(...newEls);
    inst.setSelection(newEls);
    inst.saveElements();
  }
  inst.pushUndo();
  inst.invalidateCache();
  inst.scheduleRender();
  showToast('Pasted', 'success');
  return true;
}

function duplicateSelection() {
  const inst = ensureActiveInstance();
  if (!inst || inst.selection.length === 0) return;
  const els = inst.selection.filter((el) => el !== inst.pageElement);
  if (els.length === 0) return showToast('Page image cannot be duplicated', 'error');
  const OFF = 16;
  const newEls = els.map((el) => {
    const c = { ...el };
    delete c._img;
    if (c.points) c.points = c.points.map((p) => ({ x: p.x + OFF, y: p.y + OFF }));
    else { c.x1 += OFF; c.y1 += OFF; c.x2 += OFF; c.y2 += OFF; }
    if (el._img) c._img = el._img;
    return c;
  });
  inst.elements.push(...newEls);
  inst.setSelection(newEls);
  inst.pushUndo();
  inst.saveElements();
  inst.invalidateCache();
  inst.scheduleRender();
  showToast(`${newEls.length} duplicated`, 'success');
}

async function handleSystemImagePaste(dataUrl) {
  const doc = getCurrentDoc();
  if (!doc) return false;
  const { dataUrl: compressed, width, height } = await compressImageDataUrl(dataUrl, 1200, 0.85);
  const inst = ensureActiveInstance();
  if (inst) {
    const im = new Image();
    await new Promise((r) => { im.onload = r; im.onerror = r; im.src = compressed; });
    const { PW, PH, PAD } = inst.layout;
    const s = Math.min(1, (PW * 0.8) / width, (PH * 0.8) / height);
    const w = width * s, h = height * s;
    const px = PAD.left + (PW - w) / 2;
    const py = PAD.top + (PH - h) / 2;
    const el = { type: 'image', x1: px, y1: py, x2: px + w, y2: py + h, src: compressed, _img: im };
    inst.elements.push(el);
    inst.setSelection([el]);
    inst.pushUndo();
    inst.saveElements();
    inst.invalidateCache();
    inst.scheduleRender();
    showToast('Image pasted', 'success');
    return true;
  }
  const pg = {
    id: uid(),
    baseDataUrl: compressed,
    width,
    height,
    elements: [],
    pageElement: null,
    blankImage: false,
    annotationsHidden: false,
    updatedAt: Date.now(),
  };
  doc.pages.push(pg);
  activePageId = pg.id;
  await putPageMeta(doc.id, pg);
  await putPageImage(doc.id, pg.id, compressed, width, height);
  pushPageMeta(doc.id, pg);
  pushPageImage(doc.id, pg.id, compressed, width, height);
  saveDocMeta(doc);
  renderDocument();
  showToast('Image added as new page', 'success');
  return true;
}

// ---------- Presentation / View Modes ----------

function enterPresentation() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return showToast('No pages to present', 'error');
  mode = 'present';
  singlePageIdx = 0;
  document.body.classList.add('single-page');
  $('presentationBadge').textContent = 'Presentation';
  setActiveTool('select');
  showSinglePage();
}

function enterView() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return showToast('No pages to view', 'error');
  mode = 'view';
  const curIdx = doc.pages.findIndex((p) => p.id === activePageId);
  singlePageIdx = curIdx >= 0 ? curIdx : 0;
  document.body.classList.add('single-page', 'view-only');
  $('presentationBadge').textContent = 'View — Laser Ready';
  setActiveTool('laser');
  showSinglePage();
  syncInlineLaserUI();
}

function exitSinglePage() {
  mode = 'edit';
  document.body.classList.remove('single-page', 'view-only');
  $$('.pageViewport').forEach((vp) => (vp.style.display = 'block'));
  setActiveTool('pan');
  updateLaserBar();
}

function showSinglePage() {
  const viewports = $$('.pageViewport');
  if (viewports.length === 0) return;
  singlePageIdx = Math.max(0, Math.min(singlePageIdx, viewports.length - 1));
  viewports.forEach((vp, i) => (vp.style.display = i === singlePageIdx ? 'flex' : 'none'));
  const doc = getCurrentDoc();
  if (doc && doc.pages[singlePageIdx]) {
    activePageId = doc.pages[singlePageIdx].id;
    updateTopPageControls();
  }
  $('singlePageIndicator').textContent = `${singlePageIdx + 1} / ${viewports.length}`;
}

function nextSinglePage() {
  const total = $$('.pageViewport').length;
  if (singlePageIdx < total - 1) { clearAllOverlayLasers(); singlePageIdx++; showSinglePage(); }
}

function prevSinglePage() {
  if (singlePageIdx > 0) { clearAllOverlayLasers(); singlePageIdx--; showSinglePage(); }
}

// ---------- Export / Import ----------

async function loadImageElement(src) {
  if (!src) return null;
  return new Promise((resolve) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => resolve(null);
    im.src = src;
    if (im.complete && im.naturalWidth > 0) resolve(im);
  });
}

async function exportPDF() {
  const doc = getCurrentDoc();
  if (!doc || doc.pages.length === 0) return showToast('No pages to export', 'error');
  if (!window.jspdf) return showToast('PDF exporter still loading', 'error');
  showToast('Exporting PDF…');
  const { jsPDF } = window.jspdf;
  let pdf = null;
  const paddingBg = app.theme === 'dark' ? '#0f1522' : '#f5f7fa';

  for (let i = 0; i < doc.pages.length; i++) {
    const pg = doc.pages[i];
    const inst = pageInstances[pg.id];
    const pe = inst ? inst.pageElement : getCanonicalPageLayout(pg).pe;
    const elements = inst ? inst.elements : (Array.isArray(pg.elements) ? pg.elements : []);

    let pageImg = inst ? inst.pageImg : null;
    if (!pg.blankImage && (!pageImg || !pageImg.complete || pageImg.naturalWidth === 0)) {
      if (!pg.baseDataUrl) {
        const localIm = await getPageImage(doc.id, pg.id).catch(() => null);
        if (localIm && localIm.baseDataUrl) {
          pg.baseDataUrl = localIm.baseDataUrl;
        } else {
          requestPageImageCloud(doc.id, pg.id);
        }
      }
      if (pg.baseDataUrl) {
        pageImg = await loadImageElement(pg.baseDataUrl);
      }
    }

    if (!pg.annotationsHidden) {
      for (const el of elements) {
        if (el.type === 'image' && el.src && (!el._img || !el._img.complete || el._img.naturalWidth === 0)) {
          el._img = await loadImageElement(el.src);
        }
      }
    }

    let minLeft = pe.x1, minTop = pe.y1, maxRight = pe.x2, maxBottom = pe.y2;
    if (!pg.annotationsHidden) {
      for (const el of elements) {
        const b = getBounds(el);
        if (b.x1 < minLeft) minLeft = b.x1;
        if (b.y1 < minTop) minTop = b.y1;
        if (b.x2 > maxRight) maxRight = b.x2;
        if (b.y2 > maxBottom) maxBottom = b.y2;
      }
    }
    const exportW = Math.max(1, Math.ceil(maxRight - minLeft));
    const exportH = Math.max(1, Math.ceil(maxBottom - minTop));
    const out = document.createElement('canvas');
    out.width = exportW * 2;
    out.height = exportH * 2;
    const octx = out.getContext('2d');
    octx.scale(2, 2);
    octx.fillStyle = paddingBg;
    octx.fillRect(0, 0, exportW, exportH);
    octx.fillStyle = '#fff';
    octx.fillRect(pe.x1 - minLeft, pe.y1 - minTop, pe.x2 - pe.x1, pe.y2 - pe.y1);
    if (!pg.blankImage && pageImg && pageImg.complete && pageImg.naturalWidth > 0) {
      octx.drawImage(pageImg, pe.x1 - minLeft, pe.y1 - minTop, pe.x2 - pe.x1, pe.y2 - pe.y1);
    }
    if (!pg.annotationsHidden) {
      octx.save();
      octx.translate(-minLeft, -minTop);
      for (const el of elements) drawElement(octx, el);
      octx.restore();
    }
    const dataUrl = out.toDataURL('image/jpeg', 0.9);
    const isLandscape = exportW / exportH > 1;
    const fmt = [exportW * 1.5, exportH * 1.5];
    if (!pdf) pdf = new jsPDF({ orientation: isLandscape ? 'l' : 'p', unit: 'px', format: fmt, hotfixes: ['px_scaling'] });
    else pdf.addPage(fmt, isLandscape ? 'l' : 'p');
    pdf.addImage(dataUrl, 'JPEG', 0, 0, fmt[0], fmt[1]);
  }
  if (pdf) {
    pdf.save((doc.name || 'document').replace(/[^\w\s-]/g, '') + '.pdf');
    showToast('PDF exported', 'success');
  }
}

function exportBackup() {
  try {
    const cleanDocs = app.documents.map((d) => ({
      ...d,
      pages: (d.pages || []).map((p) => ({
        ...p,
        elements: (p.elements || []).map((el) => {
          const c = { ...el };
          delete c._img;
          return c;
        }),
      })),
    }));
    const payload = {
      theme: app.theme,
      folders: app.folders,
      documents: cleanDocs,
      toolState,
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `codebreaker-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 200);
    showToast('Backup downloaded', 'success');
  } catch (e) {
    showToast('Export failed: ' + e.message, 'error');
  }
}

function importBackup() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json,application/json';
  inp.onchange = async () => {
    const f = inp.files?.[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!data || !Array.isArray(data.documents)) throw new Error('Invalid backup file');
      const modeChoice = await choiceModal({
        title: 'Import Backup',
        message: `Found ${data.documents.length} document(s). Merge keeps your existing screenshots safely; Replace overwrites everything.`,
        choices: [
          { label: 'Cancel', value: null },
          { label: 'Replace All', value: 'replace', variant: 'danger' },
          { label: 'Merge (Keep Existing)', value: 'merge', variant: 'primary' },
        ],
      });
      if (!modeChoice) return;
      if (modeChoice === 'replace') {
        app.folders = data.folders || [];
        app.documents = data.documents || [];
        app.theme = data.theme || app.theme;
        if (data.toolState) Object.assign(toolState, data.toolState);
      } else {
        const folderIds = new Set(app.folders.map((x) => x.id));
        for (const fol of data.folders || []) {
          if (fol && fol.id && !folderIds.has(fol.id)) {
            app.folders.push(fol);
            folderIds.add(fol.id);
          }
        }
        const docIds = new Set(app.documents.map((x) => x.id));
        for (const doc of data.documents || []) {
          if (!doc || !doc.id) continue;
          if (!docIds.has(doc.id)) {
            app.documents.unshift(doc);
            docIds.add(doc.id);
          } else {
            // Avoid overwriting existing doc with same ID: save as fresh copy
            const copy = { ...doc, id: uid(), name: `${doc.name} (Imported)`, updatedAt: Date.now() };
            app.documents.unshift(copy);
          }
        }
      }
      await saveFullSnapshotLocal({ theme: app.theme, folders: app.folders, documents: app.documents, toolState });
      updateThemeUI();
      syncToolControlsUI();
      goHome();
      showToast(modeChoice === 'merge' ? 'Merged backup safely — syncing…' : 'Backup replaced — syncing…', 'success');
      reconcileWithCloud().catch(() => {});
    } catch (e) {
      showToast('Import failed: ' + e.message, 'error');
    }
  };
  inp.click();
}

function toggleShortcuts() {
  $('shortcutsModal').classList.toggle('open');
}

function syncToolControlsUI() {
  $('colorStroke').value = toolState.color;
  $('colorFill').value = toolState.fillColor;
  $('strokeWidth').value = String(toolState.strokeWidth);
  $('strokeStyle').value = toolState.strokeStyle;
  if ($('laserColor')) $('laserColor').value = toolState.laserColor;
  if ($('laserSize')) $('laserSize').value = String(toolState.laserSize);
  if ($('laserFade')) $('laserFade').value = String(toolState.laserFade);
  if ($('laserSizeVal')) $('laserSizeVal').textContent = String(toolState.laserSize);
  if ($('laserFadeVal')) $('laserFadeVal').textContent = toolState.laserFade + 'ms';
  if ($('laserMode')) $('laserMode').value = toolState.laserMode;
  $('eraserMode').value = toolState.eraserMode;
  $('fillToggle').classList.toggle('active', !!toolState.fill);
  const stTheme = toolState.stickyTheme || 'yellow';
  $$('.stDockDot').forEach((dot) => {
    dot.classList.toggle('active', dot.dataset.stdot === stTheme);
  });
  const lb = $('lockBtn');
  lb.innerHTML = toolState.locked ? icon('lock') : icon('unlock');
  lb.classList.toggle('locked', !!toolState.locked);
}

// ---------- Wire Events ----------

function bindUI() {
  // Home & Folder header
  ['homeThemeBtn', 'folderThemeBtn', 'docThemeBtn'].forEach((id) => {
    $(id).onclick = toggleTheme;
  });
  ['homeShortcutsBtn', 'folderShortcutsBtn', 'docShortcutsBtn', 'shortcutsCloseBtn'].forEach((id) => {
    $(id).onclick = toggleShortcuts;
  });
  $('shortcutsModal').onclick = (e) => {
    if (e.target === $('shortcutsModal')) toggleShortcuts();
  };
  ['homeSyncBtn', 'folderSyncBtn', 'docSyncBtn'].forEach((id) => {
    $(id).onclick = openSyncModal;
  });
  $('syncModalClose').onclick = closeSyncModal;
  $('syncModal').onclick = (e) => {
    if (e.target === $('syncModal')) closeSyncModal();
  };

  const handleGoogleSignIn = async () => {
    setGoogleGateError('');
    const res = await signInWithGoogle();
    if (!res.ok) {
      setGoogleGateError(res.error || 'Could not sign in');
      showToast(res.error || 'Could not sign in', 'error');
    } else if (!res.redirecting) {
      showToast('Signed in · syncing everything live!', 'success');
    }
  };
  $('btnGateGoogleSignIn').onclick = handleGoogleSignIn;
  $('btnModalGoogleSignIn').onclick = handleGoogleSignIn;

  $('btnCloudSignOut').onclick = async () => {
    const ok = await confirmModal({
      title: 'Sign out of Cloud Sync?',
      message: 'Your local files stay right here on this device. Sign in again anytime from Cloud Sync.',
      confirmText: 'Sign Out',
      danger: true,
    });
    if (!ok) return;
    await signOutCloud();
    hideGoogleGate();
    showToast('Signed out — local-first mode active', 'success');
  };

  const chkAutoSync = $('chkAutoSyncNew');
  if (chkAutoSync) {
    chkAutoSync.onchange = (e) => {
      setAutoSyncNewPages(!!e.target.checked);
      showToast(e.target.checked ? 'Auto-sync new pages ON' : 'Manual sync only');
    };
  }

  // Mobile Overflow Menu bindings
  $('mobUploadBtn')?.addEventListener('click', triggerUpload);
  $('mobBlankBtn')?.addEventListener('click', () => openBlankTemplateModal?.());
  $('mobRevPackBtn')?.addEventListener('click', () => openRevPackPdfModal?.());
  $('mobViewBtn')?.addEventListener('click', () => openRevisionViewer(activePageId));
  $('mobSyncBtn')?.addEventListener('click', openSyncModal);
  $('mobThemeBtn')?.addEventListener('click', toggleTheme);
  $('mobCmdBtn')?.addEventListener('click', () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
  });

  $('btnVerifySync').onclick = async () => {
    if (!hasActiveCloud()) {
      showToast('Sign in with Google first', 'error');
      return;
    }
    if (!navigator.onLine) {
      showToast('You are offline — edits saved locally', '');
      return;
    }
    showToast('Syncing workspace…');
    const summary = await reconcileWithCloud();
    const info = getSyncInfo();
    if (!summary) {
      if (info.state === 'error' && info.error) {
        showToast(info.error, 'error');
      } else {
        showToast('Reconnecting — retrying automatically', '');
      }
    } else if (summary.inBackground) {
      showToast('Workspace live — screenshots loading in background', 'success');
    } else if (summary.failed > 0) {
      showToast(`Synced ${summary.downloaded + summary.uploaded}, ${summary.failed} failed — tap Retry`, 'error');
    } else if (summary.missing > 0) {
      showToast(`${summary.missing} screenshot${summary.missing === 1 ? '' : 's'} not uploaded from PC yet`, '');
    } else if ((summary.remoteImages ?? summary.totalImages) === 0 && summary.totalImages === 0) {
      showToast('Connected — open PC once to upload your files', '');
    } else {
      showToast(`100% synced · ${summary.totalImages} screenshot${summary.totalImages === 1 ? '' : 's'} verified`, 'success');
    }
  };

  // Dashboard actions
  $('btnNewFolder').onclick = newFolder;
  $('btnNewDocHome').onclick = () => newDocument(null);
  $('btnNewDocFolder').onclick = () => newDocument(currentFolderId);
  $('btnExportBackup').onclick = exportBackup;
  $('btnImportBackup').onclick = importBackup;
  $('folderBackBtn').onclick = goHome;
  $('folderBreadcrumbHome').onclick = goHome;

  $('homeSearchInput').addEventListener('input', (e) => {
    homeSearch = e.target.value;
    renderHome();
  });
  $$('.filterTab').forEach((tab) => {
    tab.onclick = () => {
      $$('.filterTab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      homeFilter = tab.dataset.filter;
      renderHome();
    };
  });

  // Document topBar
  $('docBackBtn').onclick = closeDoc;
  $('docTitle').onclick = () => currentDocId && renameDocument(currentDocId);
  $('zoomOutBtn').onclick = () => zoomOut();
  $('zoomInBtn').onclick = () => zoomIn();
  $('zoomResetBtn').onclick = () => zoomReset();
  $('zoomLockBtn').onclick = toggleZoomLock;
  $('btnFitMode').onclick = toggleMobileFitMode;
  $('btnUploadDoc').onclick = triggerUpload;
  $('btnExportPdf').onclick = exportPDF;
  $('toolbarToggle').onclick = toggleToolbar;
  $('btnPresent').onclick = enterPresentation;
  $('btnViewMode').onclick = enterView;
  $('sidebarToggle').onclick = toggleSidebar;
  $('btnPrevSingle').onclick = prevSinglePage;
  $('btnNextSingle').onclick = nextSinglePage;
  $('btnExitSingle').onclick = exitSinglePage;

  window.addEventListener('resize', () => {
    if (_resizeFitRAF) cancelAnimationFrame(_resizeFitRAF);
    _resizeFitRAF = requestAnimationFrame(() => {
      _resizeFitRAF = null;
      if (_rvOpen) {
        layoutViewerSlides();
      }
      if (!currentDocId) return;
      const isMobileNow = isMobileReaderViewport();
      if (_renderedAsMobile !== null && isMobileNow !== _renderedAsMobile) {
        renderDocument();
        return;
      }
      applyZoom(true);
    });
  });

  // Toolbar controls
  $$('.toolBtn[data-tool]').forEach((b) => {
    b.onclick = () => {
      if (mode === 'view') return showToast('View mode — laser pointer only', 'error');
      setActiveTool(b.dataset.tool);
    };
  });
  $('lockBtn').onclick = (e) => {
    toolState.locked = !toolState.locked;
    const b = e.currentTarget;
    b.innerHTML = toolState.locked ? icon('lock') : icon('unlock');
    b.classList.toggle('locked', toolState.locked);
    showToast(toolState.locked ? 'Tool locked' : 'Tool unlocked', 'success');
    persistToolState();
  };
  $('colorStroke').oninput = (e) => { toolState.color = e.target.value; persistToolState(); };
  $('colorFill').oninput = (e) => { toolState.fillColor = e.target.value; persistToolState(); };
  $('strokeWidth').onchange = (e) => { toolState.strokeWidth = +e.target.value; persistToolState(); };
  $('strokeStyle').onchange = (e) => { toolState.strokeStyle = e.target.value; persistToolState(); };
  $('fillToggle').onclick = (e) => {
    toolState.fill = !toolState.fill;
    e.currentTarget.classList.toggle('active', toolState.fill);
    persistToolState();
  };
  if ($('laserColor')) $('laserColor').oninput = (e) => { toolState.laserColor = e.target.value; persistToolState(); };
  if ($('laserSize')) {
    $('laserSize').oninput = (e) => {
      toolState.laserSize = +e.target.value;
      if ($('laserSizeVal')) $('laserSizeVal').textContent = e.target.value;
      persistToolState();
    };
  }
  if ($('laserFade')) {
    $('laserFade').oninput = (e) => {
      toolState.laserFade = +e.target.value;
      if ($('laserFadeVal')) $('laserFadeVal').textContent = e.target.value + 'ms';
      persistToolState();
    };
  }
  if ($('laserMode')) {
    $('laserMode').onchange = (e) => {
      toolState.laserMode = e.target.value;
      Object.values(pageInstances).forEach((inst) => {
        const c = inst.laserCtx;
        const { DPR, CW, CH } = inst.layout;
        c.setTransform(DPR, 0, 0, DPR, 0, 0);
        c.clearRect(0, 0, CW, CH);
        inst.laserPoints = null;
        inst.laserPointerPos = null;
      });
      persistToolState();
    };
  }
  $$('.stDockDot').forEach((dot) => {
    dot.onclick = () => {
      const theme = dot.dataset.stdot || 'yellow';
      toolState.stickyTheme = theme;
      $$('.stDockDot').forEach((d) => d.classList.toggle('active', d.dataset.stdot === theme));
      persistToolState();
      if (mode === 'edit') setActiveTool('sticky');
      showToast(`Sticky: ${theme.charAt(0).toUpperCase() + theme.slice(1)}`);
    };
  });
  const topStarBtn = $('topStarBtn');
  if (topStarBtn) {
    topStarBtn.onclick = () => {
      const pg = getActivePageObj();
      if (pg) togglePageStar(pg.id);
    };
  }
  $('eraserMode').onchange = (e) => { toolState.eraserMode = e.target.value; persistToolState(); };
  $('btnUndo').onclick = () => { if (!undoActive()) restoreLastDeletedPage(); };
  $('btnRedo').onclick = redoActive;
  $('btnClearPage').onclick = clearActive;

  // Mobile Drawboard-style reader dock & navigator sheet bindings
  $('gpdfPageChip').onclick = openPageNavSheet;
  const dockLayout = $('dockLayoutBtn');
  if (dockLayout) dockLayout.onclick = toggleMobileReadLayout;
  const dockCompact = $('dockCompactBtn');
  if (dockCompact) dockCompact.onclick = toggleMobileCompactMode;
  const dockFs = $('dockFullscreenBtn');
  if (dockFs) dockFs.onclick = () => openRevisionViewer(activePageId);
  const dockFit = $('dockFitBtn');
  if (dockFit) dockFit.onclick = toggleMobileFitMode;
  const dockReset = $('dockZoomResetBtn');
  if (dockReset) dockReset.onclick = resetMobileZoom;
  const navFsBtn = $('navFullscreenBtn');
  if (navFsBtn) navFsBtn.onclick = () => { closePageNavSheet(); openRevisionViewer(activePageId); };
  const navCompactBtn = $('navCompactBtn');
  if (navCompactBtn) navCompactBtn.onclick = toggleMobileCompactMode;
  const navWakeBtn = $('navWakeBtn');
  if (navWakeBtn) navWakeBtn.onclick = toggleWakeLock;
  const navInstallBtn = $('navInstallBtn');
  if (navInstallBtn) navInstallBtn.onclick = triggerPWAInstall;
  const homeInstallBtn = $('homeInstallBtn');
  if (homeInstallBtn) homeInstallBtn.onclick = triggerPWAInstall;
  const iosCloseBtn = $('iosInstallClose');
  if (iosCloseBtn) iosCloseBtn.onclick = closeIOSInstallModal;
  const iosDoneBtn = $('iosInstallDone');
  if (iosDoneBtn) iosDoneBtn.onclick = closeIOSInstallModal;
  const iosModal = $('iosInstallModal');
  if (iosModal) iosModal.onclick = (e) => { if (e.target === iosModal) closeIOSInstallModal(); };
  bindRevisionViewerEvents();
  $('navSheetClose').innerHTML = icon('close');
  $('navSheetClose').onclick = closePageNavSheet;
  $('gpdfNavSheet').onclick = (e) => {
    if (e.target === $('gpdfNavSheet')) closePageNavSheet();
  };
  const doNavJump = () => {
    const doc = getCurrentDoc();
    if (!doc) return;
    const n = parseInt($('navJumpInput').value, 10);
    if (!Number.isFinite(n) || n < 1 || n > doc.pages.length) {
      return showToast(`Enter page 1–${doc.pages.length}`, 'error');
    }
    jumpToPageIndex(n - 1);
  };
  $('navJumpBtn').onclick = doNavJump;
  $('navJumpInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doNavJump();
  });
  $('navStarBtn').onclick = () => {
    const pg = getActivePageObj();
    if (pg) togglePageStar(pg.id);
  };
  $('navRotateBtn').onclick = () => {
    const pg = getActivePageObj();
    if (pg) rotatePage90(pg.id);
  };
  $('navNightBtn').onclick = toggleNightInvert;
  $('navSaveImgBtn').onclick = () => {
    const pg = getActivePageObj();
    if (pg) downloadSinglePageImage(pg);
  };
  $('navDeleteBtn').onclick = async () => {
    const pg = getActivePageObj();
    if (!pg) return;
    closePageNavSheet();
    await deleteSinglePage(pg.id);
  };
  $('navFilterToggle').onclick = () => {
    const doc = getCurrentDoc();
    if (!doc) return;
    mobileStarredOnly = !mobileStarredOnly;
    renderMobilePdfViewer(doc);
    refreshPageNavSheet();
  };

  // Clipboard paste (works inside doc AND on Home/Folder to capture JEE screenshots in 1 Ctrl+V!)
  document.addEventListener('paste', async (e) => {
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return;
    const inDoc = $('screenDoc').classList.contains('active');
    if (inDoc && mode === 'view') return;
    if (inDoc && (pageImageClipboard || annotationClipboard.length > 0)) {
      e.preventDefault();
      pasteClipboard();
      return;
    }
    let file = null;
    const cb = e.clipboardData;
    if (cb?.files?.length) {
      for (const f of cb.files) if (f.type.startsWith('image/')) { file = f; break; }
    }
    if (!file && cb?.items) {
      for (const item of cb.items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) { file = item.getAsFile(); break; }
      }
    }
    if (file) {
      e.preventDefault();
      try {
        const dataUrl = await blobToDataURL(file);
        if (inDoc) {
          await handleSystemImagePaste(dataUrl);
        } else {
          const { dataUrl: compressed, width, height } = await compressImageDataUrl(dataUrl);
          const now = Date.now();
          const label = 'Screenshot ' + new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const doc = {
            id: uid(),
            name: label,
            folderId: $('screenFolder').classList.contains('active') ? currentFolderId : null,
            createdAt: now,
            updatedAt: now,
            pages: [],
            pageOrder: [],
            zoom: 1,
            zoomLocked: false,
          };
          const pg = {
            id: uid(),
            baseDataUrl: compressed,
            width,
            height,
            elements: [],
            pageElement: null,
            blankImage: false,
            annotationsHidden: false,
            starred: false,
            tag: '',
            updatedAt: now,
          };
          doc.pages.push(pg);
          app.documents.unshift(doc);
          await putPageMeta(doc.id, pg);
          await putPageImage(doc.id, pg.id, compressed, width, height);
          pushPageMeta(doc.id, pg);
          pushPageImage(doc.id, pg.id, compressed, width, height);
          saveDocMeta(doc);
          openDocument(doc.id);
          showToast('Screenshot saved as new doc', 'success');
        }
      } catch (_) {
        showToast('Paste failed', 'error');
      }
    }
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', async (e) => {
    if (e.key === 'Shift') shiftHeld = true;
    const tag = e.target.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if ($('dialogModal').classList.contains('open')) return;
    if (
      $('obsidianPaletteModal')?.classList.contains('open') ||
      $('themeStudioModal')?.classList.contains('open')
    ) {
      return;
    }
    if ($('iosInstallModal')?.classList.contains('open')) {
      if (e.key === 'Escape') closeIOSInstallModal();
      return;
    }
    if ($('gpdfNavSheet')?.classList.contains('open')) {
      if (e.key === 'Escape') closePageNavSheet();
      return;
    }
    if (_rvOpen) {
      if (e.key === 'Escape') { e.preventDefault(); closeRevisionViewer(); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); goToViewerIndex(_rvIndex + 1, true); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); goToViewerIndex(_rvIndex - 1, true); return; }
      if (e.key === 'r' || e.key === 'R') { e.preventDefault(); toggleViewerLandscape(); return; }
      if (e.key === 's' || e.key === 'S') {
        const entry = _rvPages[_rvIndex];
        if (entry) togglePageStar(entry.pg.id);
        return;
      }
      return;
    }
    if ($('syncModal').classList.contains('open')) {
      if (e.key === 'Escape') closeSyncModal();
      return;
    }
    if (!inField && (e.key === '?' || e.key === 'F1' || (e.ctrlKey && e.key === '/'))) {
      e.preventDefault();
      toggleShortcuts();
      return;
    }
    if (e.key === 'Escape' && $('shortcutsModal').classList.contains('open')) {
      toggleShortcuts();
      e.preventDefault();
      return;
    }
    if (inField || !$('screenDoc').classList.contains('active')) return;

    if (mode === 'present' || mode === 'view') {
      if (e.key === 'Escape') { exitSinglePage(); return; }
      if (e.key === 'ArrowRight') { nextSinglePage(); return; }
      if (e.key === 'ArrowLeft') { prevSinglePage(); return; }
    }

    const inst = activePageId && pageInstances[activePageId];
    const k = e.key.toLowerCase();

    if (e.ctrlKey || e.metaKey) {
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) { redoActive(); return; }
        if (undoActive()) return;
        await restoreLastDeletedPage();
        return;
      }
      if (k === 'y') { e.preventDefault(); redoActive(); return; }
      if (k === 'c') { if (copySelection()) e.preventDefault(); return; }
      if (k === 'v') { if (pageImageClipboard || annotationClipboard.length) { e.preventDefault(); pasteClipboard(); } return; }
      if (k === 'd') { e.preventDefault(); duplicateSelection(); return; }
      if (k === 's') { e.preventDefault(); const d = getCurrentDoc(); if (d) saveDocMeta(d); showToast('Saved', 'success'); return; }
      if (k === 'a') { e.preventDefault(); selectAllPages(); return; }
      if (k === '=' || k === '+') { e.preventDefault(); zoomIn(true); return; }
      if (k === '-') { e.preventDefault(); zoomOut(true); return; }
      if (k === '0') { e.preventDefault(); zoomReset(true); return; }
      return;
    }

    if (e.code === 'Space') {
      e.preventDefault();
      if (!_spacePrevTool) { _spacePrevTool = toolState.tool; setActiveTool('pan'); }
      return;
    }
    if (e.key === 'Escape') {
      if (inst) { inst.setSelection([]); inst.invalidateCache(); inst.scheduleRender(); }
      clearPageSelection();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedPages.size > 0) { e.preventDefault(); deleteSelectedPages(); return; }
      if (inst && inst.selection.length > 0) {
        e.preventDefault();
        const hasPage = inst.selection.includes(inst.pageElement);
        const others = inst.selection.filter((el) => el !== inst.pageElement);
        if (others.length) {
          inst.elements = inst.elements.filter((el) => !inst.selection.includes(el));
          inst.saveElements();
          showToast(`${others.length} annotation(s) deleted`, 'success');
        }
        if (hasPage) {
          inst.pg.blankImage = true;
          inst.saveMeta();
          showToast('Page image cleared', 'success');
        }
        inst.setSelection([]);
        inst.pushUndo();
        inst.invalidateCache();
        inst.scheduleRender();
      }
      return;
    }
    if (/^[1-9]$/.test(e.key)) {
      const doc = getCurrentDoc();
      const target = doc && doc.pages[+e.key - 1];
      if (target) {
        activePageId = target.id;
        selectedPages.clear();
        selectedPages.add(target.id);
        selectedPagesAnchor = +e.key - 1;
        updateSidebarActive();
        document.querySelector(`.pageBlock[data-page-id="${target.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }
    if (k === 'z') { toggleZoomLock(); return; }
    if (k === 'c') { $('lockBtn').click(); return; }
    if (k === 'x') return; // Handled by study-suite.js (Cloze Tape)
    const toolKeys = { v: 'select', g: 'pan', p: 'pen', h: 'highlighter', e: 'eraser', k: 'laser', r: 'rect', l: 'line', a: 'arrow', t: 'text', n: 'sticky' };
    if (toolKeys[k] && mode === 'edit' && !e.shiftKey && !e.altKey) setActiveTool(toolKeys[k]);
  });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift') shiftHeld = false;
    if (e.code === 'Space' && _spacePrevTool) {
      setActiveTool(_spacePrevTool);
      _spacePrevTool = null;
    }
  });

  // Mobile gestures (2-finger swipe = page change, pinch = zoom)
  if (IS_MOBILE) {
    const sc = $('docScroll');
    sc.addEventListener('touchstart', (e) => {
      if (mode === 'edit') return;
      if (e.touches.length === 2) {
        const [a, b] = e.touches;
        _mobileGesture = {
          cx: (a.clientX + b.clientX) / 2,
          cy: (a.clientY + b.clientY) / 2,
          d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
          z: (getCurrentDoc() || {}).zoom || 1,
          kind: null,
        };
      }
    }, { passive: true });
    sc.addEventListener('touchmove', (e) => {
      if (!_mobileGesture || e.touches.length !== 2 || mode === 'edit') return;
      e.preventDefault();
      const [a, b] = e.touches;
      const cx = (a.clientX + b.clientX) / 2;
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const dx = cx - _mobileGesture.cx;
      const dd = d - _mobileGesture.d;
      if (!_mobileGesture.kind) {
        if (Math.abs(dd) > 10 && Math.abs(dd) > Math.abs(dx) * 0.6) _mobileGesture.kind = 'zoom';
        else if (Math.abs(dx) > 25) _mobileGesture.kind = 'swipe';
      }
      if (_mobileGesture.kind === 'zoom') {
        const doc = getCurrentDoc();
        if (!doc) return;
        doc.zoom = Math.max(0.5, Math.min(3, _mobileGesture.z * (d / _mobileGesture.d)));
        applyZoom(true);
      }
    }, { passive: false });
    sc.addEventListener('touchend', (e) => {
      if (!_mobileGesture || e.touches.length > 0) return;
      const g = _mobileGesture;
      _mobileGesture = null;
      if (g.kind === 'swipe') {
        const dx = e.changedTouches[0].clientX - g.cx;
        if (Math.abs(dx) > 50) { if (dx < 0) nextSinglePage(); else prevSinglePage(); }
      } else if (g.kind === 'zoom') {
        const doc = getCurrentDoc();
        if (doc) saveDocMeta(doc);
      }
    }, { passive: true });
    sc.addEventListener('touchcancel', () => { _mobileGesture = null; }, { passive: true });
  }
}

// ---------- Boot ----------

(async function boot() {
  renderStaticIcons();
  bindUI();
  initDragDrop();

  const local = await loadAllLocal();
  app.theme = normalizeTheme(local.theme || 'obsidian');
  app.folders = local.folders || [];
  app.documents = (local.documents || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (local.toolState) Object.assign(toolState, local.toolState);

  const [savedNight, savedLastPages, savedReadLayout, savedFitMode, savedCompactMode, savedWakeLock] = await Promise.all([
    getMeta('nightInvert').catch(() => false),
    getMeta('lastPages').catch(() => ({})),
    getMeta('mobileReadLayout').catch(() => 'scroll'),
    getMeta('mobileFitMode').catch(() => 'smart'),
    getMeta('mobileCompactMode').catch(() => false),
    getMeta('wakeLockPreferred').catch(() => false),
  ]);
  nightInvert = !!savedNight;
  lastPages = savedLastPages && typeof savedLastPages === 'object' ? savedLastPages : {};
  mobileReadLayout = savedReadLayout === 'swipe' ? 'swipe' : 'scroll';
  mobileFitMode = savedFitMode === 'full' ? 'full' : 'smart';
  mobileCompactMode = !!savedCompactMode;
  _wakeLockWanted = !!savedWakeLock;

  updateThemeUI();
  updateReaderDockUI();
  updateWakeLockUI();
  syncToolControlsUI();
  renderHome();
  initPWA();

  await initJeeEngine({
    getCurrentDoc,
    getCurrentFolderId: () => currentFolderId,
    getDocuments: () => app.documents,
    getPageInstances: () => pageInstances,
    getViewerState: () => ({ open: _rvOpen, pages: _rvPages, index: _rvIndex, scale: _rvScale, slidesMap: _rvSlides }),
    goToViewerIndex,
    closeRevisionViewer,
    rebuildViewerQueue: () => {
      if (!_rvOpen) return;
      const curId = _rvPages[_rvIndex]?.pg.id;
      openRevisionViewer(curId);
    },
    closeNavSheet: closePageNavSheet,
    selectTool: setActiveTool,
    pushPageMeta,
    onThemeChange: (id) => { app.theme = id; },
    insertBlankTemplatePage: async (template) => {
      const doc = getCurrentDoc();
      if (!doc) return showToast('Open a document first', 'error');
      let W = 800, H = 1131;
      if (doc.pages.length > 0) {
        const last = doc.pages[doc.pages.length - 1];
        if (last.width && last.height) { W = last.width; H = last.height; }
      }
      const newPage = {
        id: uid(),
        baseDataUrl: make1x1White(),
        width: W,
        height: H,
        elements: [],
        curtains: [],
        revCount: 0,
        confidence: 0,
        lastReviewedAt: 0,
        pageElement: null,
        blankImage: true,
        blankTemplate: template || '',
        annotationsHidden: false,
        updatedAt: Date.now(),
      };
      doc.pages.push(newPage);
      activePageId = newPage.id;
      await putPageMeta(doc.id, newPage, 'ADD_PAGE');
      await putPageImage(doc.id, newPage.id, newPage.baseDataUrl, W, H);
      pushPageMeta(doc.id, newPage);
      saveDocMeta(doc);
      renderDocument();
      showToast(template ? `Added ${template} blank page` : 'Blank page added', 'success');
    },
    appendProcessedImagePage: async (doc, processed) => {
      const pg = {
        id: uid(),
        baseDataUrl: processed.dataUrl,
        blobHash: processed.blobHash,
        imageHash: processed.blobHash,
        cropRect: processed.cropRect || null,
        width: processed.width || 1200,
        height: processed.height || 800,
        elements: [],
        curtains: [],
        revCount: 0,
        confidence: 0,
        lastReviewedAt: 0,
        pageElement: null,
        blankImage: false,
        annotationsHidden: false,
        updatedAt: Date.now(),
      };
      doc.pages.push(pg);
      await putPageMeta(doc.id, pg, 'ADD_PAGE');
      await putPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height, pg.blobHash);
      pushPageMeta(doc.id, pg);
      pushPageImage(doc.id, pg.id, pg.baseDataUrl, pg.width, pg.height);
      saveDocMeta(doc);
      if (currentDocId === doc.id) renderDocument();
    },
    importSharedFiles: async (docId, files) => {
      let targetDoc = docId && docId !== '__new__' ? app.documents.find((d) => d.id === docId) : null;
      if (!targetDoc) {
        targetDoc = {
          id: uid(),
          name: 'Shared Screenshots',
          folderId: currentFolderId || null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          zoom: 1,
          zoomLocked: false,
          pages: [],
        };
        app.documents.unshift(targetDoc);
        saveDocMeta(targetDoc);
      }
      for (const file of files) {
        await loadImagePage(file, targetDoc);
      }
      saveDocMeta(targetDoc);
      await openDocument(targetDoc.id);
      showToast(`Imported ${files.length} shared screenshot(s)`, 'success');
    },
  });

  await initObsidianTools({
    getCurrentDoc,
    getFolders: () => app.folders,
    getDocuments: () => app.documents,
    getThemes: () => THEMES,
    openDocument,
    openFolder,
    newDocument: () => newDocument(currentFolderId || null),
    newFolder,
    openThemeStudio: openThemeStudioModal,
    openRevPackPdf: openRevPackPdfModal,
    toggleViewLayout,
    togglePalmRejection,
    selectClozeTool: () => setActiveTool('curtain'),
    toggleAllClozeTapes,
    clearOverlayLaser: clearActiveLaserWithToast,
    setLaserMode: (lm) => {
      toolState.laserMode = lm === 'persistent' ? 'persistent' : 'trail';
      persistToolState();
      setActiveTool('laser');
      syncInlineLaserUI();
      showToast(toolState.laserMode === 'persistent' ? 'Laser: Hold (clears on page turn)' : 'Laser: Fade');
    },
    applyTheme: (id) => {
      app.theme = applyThemeById(id, { persist: true, notify: true });
    },
  });

  initStudySuite({
    getCurrentDoc,
    getActivePageId: () => activePageId,
    setActivePageId: (pid, opts = {}) => {
      activePageId = pid;
      updateSidebarActive();
      if (!opts.silentScroll) saveLastReadPage(currentDocId, pid);
    },
    getPageInstances: () => pageInstances,
    getToolState: () => toolState,
    getMode: () => mode,
    isViewerOpen: () => _rvOpen,
    persistToolState,
    selectTool: setActiveTool,
    nextSinglePage,
    prevSinglePage,
  });

  // Start Firebase Google Auth & instant Realtime Database sync
  await initFirebaseSync(syncCallbacks);
})();
