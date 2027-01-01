'use strict';

import { icon } from './icons.js';
import { showToast } from './ui-modals.js';
import { putPageMeta } from './storage.js';
import { drawElement, drawBlankTemplate } from './canvas-engine.js';
import { loadActivePageNote } from './obsidian-tools.js';

const LS_PALM = 'cb_palm_rejection';
const LS_LAYOUT = 'cb_view_layout';
const LS_SPLIT_RATIO = 'cb_split_ratio';
const LS_SPLIT_SWAP = 'cb_split_swap';
const LS_DOCK_COLLAPSED = 'cb_tools_dock_collapsed';

const LASER_PRESETS = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b'];
const PAD_COLORS = ['#f8fafc', '#facc15', '#60a5fa', '#f87171', '#34d399'];

let _ctx = null;
let _zenMode = false;
let _zenIdleTimer = null;
let _viewLayout = 'scroll'; // 'scroll' | 'flip'
let _flipIndex = 0;
let _palmRejection = false;
let _tapesRevealed = false;
let _dockCollapsed = false;
let _moreOpen = false;
let _splitOpen = false;
let _splitRatio = 55; // default: Page left 55% / Note right 45%
let _splitSwapped = false;
let _mobileSplitTab = 'page'; // 'page' | 'note'
let _edgeSwipeLock = false;
let _edgeNavTimer = null;
let _pageObserver = null;

// Slide-Out Rough Sheet state
let _padOpen = false;
let _padDrawing = false;
let _padEraser = false;
let _padColor = '#f8fafc';
let _padWidth = 3;
let _padLastPt = null;
let _padHasInk = false;

// Per-Page Question Timer state
let _timerOpen = false;
let _timerMode = 'sw'; // 'sw' | 'cd'
let _timerRunning = false;
let _timerInterval = null;
let _timerPageId = null;
let _timerElapsedByPage = new Map(); // pageId -> seconds elapsed
let _timerCountdownSec = 120;
let _timerRemainingByPage = new Map(); // pageId -> seconds remaining

// Opt-In Starred SRS Deck state
let _srsQueue = [];
let _srsIdx = 0;
let _srsRevealedIds = new Set();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function haptic(ms = 8) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch (_) {}
}

function isDocScreenActive() {
  return !!document.getElementById('screenDoc')?.classList.contains('active');
}

function isAnyModalBlocking() {
  const ids = [
    'dialogModal',
    'obsidianPaletteModal',
    'themeStudioModal',
    'syncModal',
    'shortcutsModal',
    'blankTemplateModal',
    'shareImportModal',
    'revPdfModal',
    'iosInstallModal',
    'srsDeckModal',
  ];
  return ids.some((id) => document.getElementById(id)?.classList.contains('open'));
}

// ---------- Collapsible Floating Tools Dock ----------

export function setToolsDockCollapsed(collapsed, { persist = true, notify = false } = {}) {
  _dockCollapsed = !!collapsed;
  document.body.classList.toggle('tools-dock-collapsed', _dockCollapsed);
  const btn = document.getElementById('btnToolsDockToggle');
  if (btn) {
    btn.classList.toggle('active', !_dockCollapsed);
    btn.setAttribute('aria-pressed', !_dockCollapsed ? 'true' : 'false');
    btn.title = _dockCollapsed ? 'Show Drawing Tools Dock' : 'Hide Drawing Tools Dock';
  }
  if (persist) {
    try {
      localStorage.setItem(LS_DOCK_COLLAPSED, _dockCollapsed ? '1' : '0');
    } catch (_) {}
  }
  if (notify) {
    showToast(_dockCollapsed ? 'Tools dock hidden' : 'Tools dock shown');
  }
}

export function toggleToolsDock() {
  haptic(6);
  setToolsDockCollapsed(!_dockCollapsed, { persist: true, notify: false });
}

// ---------- Overflow Menu (#btnDocMoreMenu -> #docMorePopover) ----------

export function setDocMoreMenuOpen(open) {
  const pop = document.getElementById('docMorePopover');
  const btn = document.getElementById('btnDocMoreMenu');
  if (!pop || !btn) return;
  _moreOpen = !!open;
  pop.hidden = !_moreOpen;
  pop.classList.toggle('open', _moreOpen);
  btn.classList.toggle('active', _moreOpen);
  btn.setAttribute('aria-expanded', _moreOpen ? 'true' : 'false');
}

function bindDocMoreMenu() {
  const btn = document.getElementById('btnDocMoreMenu');
  const pop = document.getElementById('docMorePopover');
  if (!btn || !pop) return;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    setDocMoreMenuOpen(!_moreOpen);
    haptic(5);
  });

  // Auto-close after clicking action items (except zoom cluster buttons)
  pop.addEventListener('click', (e) => {
    const item = e.target.closest('button.dmpItem');
    if (item) {
      setTimeout(() => setDocMoreMenuOpen(false), 30);
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!_moreOpen) return;
    if (!pop.contains(e.target) && !btn.contains(e.target)) {
      setDocMoreMenuOpen(false);
    }
  });
}

// ---------- Per-Page Question Timer (Alt + T) ----------

function formatTimer(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function getTimerCurrentValue() {
  const pid = _ctx?.getActivePageId?.() || '__none__';
  if (_timerMode === 'cd') {
    if (!_timerRemainingByPage.has(pid)) {
      _timerRemainingByPage.set(pid, _timerCountdownSec);
    }
    return _timerRemainingByPage.get(pid);
  }
  return _timerElapsedByPage.get(pid) || 0;
}

function updateTimerUI() {
  const pill = document.getElementById('pageTimerPill');
  const disp = document.getElementById('timerDisplay');
  const modeBtn = document.getElementById('timerModeBtn');
  const preset = document.getElementById('timerPresetSel');
  const toggleBtn = document.getElementById('timerToggleBtn');
  const topBtn = document.getElementById('btnPageTimer');

  if (pill) {
    pill.hidden = !_timerOpen || !isDocScreenActive();
    const val = getTimerCurrentValue();
    const isDone = _timerMode === 'cd' && val <= 0;
    pill.classList.toggle('is-running', _timerRunning);
    pill.classList.toggle('is-done', isDone);
  }
  if (disp) disp.textContent = formatTimer(getTimerCurrentValue());
  if (modeBtn) modeBtn.textContent = _timerMode === 'cd' ? 'CD' : 'SW';
  if (preset) {
    preset.hidden = _timerMode !== 'cd';
    preset.value = String(_timerCountdownSec);
  }
  if (toggleBtn) toggleBtn.textContent = _timerRunning ? '❚❚' : '▶';
  if (topBtn) {
    topBtn.classList.toggle('active', _timerOpen);
    topBtn.setAttribute('aria-pressed', _timerOpen ? 'true' : 'false');
  }
}

function stopTimerInterval() {
  if (_timerInterval) {
    clearInterval(_timerInterval);
    _timerInterval = null;
  }
  _timerRunning = false;
}

function toggleTimerRun() {
  if (_timerRunning) {
    stopTimerInterval();
    updateTimerUI();
    return;
  }
  const pid = _ctx?.getActivePageId?.() || '__none__';
  _timerPageId = pid;
  if (_timerMode === 'cd' && (_timerRemainingByPage.get(pid) ?? _timerCountdownSec) <= 0) {
    _timerRemainingByPage.set(pid, _timerCountdownSec);
  }
  _timerRunning = true;
  clearInterval(_timerInterval);
  _timerInterval = setInterval(() => {
    const activePid = _ctx?.getActivePageId?.() || '__none__';
    if (_timerMode === 'sw') {
      const next = (_timerElapsedByPage.get(activePid) || 0) + 1;
      _timerElapsedByPage.set(activePid, next);
    } else {
      const cur = _timerRemainingByPage.has(activePid)
        ? _timerRemainingByPage.get(activePid)
        : _timerCountdownSec;
      const next = Math.max(0, cur - 1);
      _timerRemainingByPage.set(activePid, next);
      if (next <= 0) {
        stopTimerInterval();
        haptic(40);
        showToast('Time up!', 'error');
      }
    }
    updateTimerUI();
  }, 1000);
  updateTimerUI();
}

function resetActivePageTimer() {
  stopTimerInterval();
  const pid = _ctx?.getActivePageId?.() || '__none__';
  if (_timerMode === 'sw') _timerElapsedByPage.set(pid, 0);
  else _timerRemainingByPage.set(pid, _timerCountdownSec);
  updateTimerUI();
}

export function setPageTimerOpen(open) {
  _timerOpen = !!open;
  if (!_timerOpen) stopTimerInterval();
  updateTimerUI();
}

export function togglePageTimer() {
  if (!isDocScreenActive()) {
    showToast('Open a document first');
    return;
  }
  haptic(6);
  setPageTimerOpen(!_timerOpen);
}

function syncTimerToActivePage() {
  const pid = _ctx?.getActivePageId?.() || '__none__';
  if (_timerPageId !== pid) {
    _timerPageId = pid;
    // Pause automatically when switching pages so per-page solving speed stays accurate
    if (_timerRunning) stopTimerInterval();
  }
  updateTimerUI();
}

function bindPageTimer() {
  document.getElementById('btnPageTimer')?.addEventListener('click', togglePageTimer);
  document.getElementById('timerCloseBtn')?.addEventListener('click', () => setPageTimerOpen(false));
  document.getElementById('timerToggleBtn')?.addEventListener('click', () => {
    haptic(6);
    toggleTimerRun();
  });
  document.getElementById('timerResetBtn')?.addEventListener('click', () => {
    haptic(6);
    resetActivePageTimer();
  });
  document.getElementById('timerModeBtn')?.addEventListener('click', () => {
    stopTimerInterval();
    _timerMode = _timerMode === 'sw' ? 'cd' : 'sw';
    haptic(6);
    updateTimerUI();
  });
  document.getElementById('timerPresetSel')?.addEventListener('change', (e) => {
    stopTimerInterval();
    _timerCountdownSec = Number(e.target.value) || 120;
    const pid = _ctx?.getActivePageId?.() || '__none__';
    _timerRemainingByPage.set(pid, _timerCountdownSec);
    updateTimerUI();
  });
}

// ---------- Laser Suite Overlay Cleanup ----------

export function clearAllOverlayLasers() {
  const instances = _ctx?.getPageInstances?.() || {};
  Object.values(instances).forEach((inst) => {
    if (inst && typeof inst.clearOverlayLaser === 'function') {
      inst.clearOverlayLaser();
    }
  });
}

export function clearActiveLaserWithToast() {
  clearAllOverlayLasers();
  showToast('Laser cleared');
}

// ---------- True Tablet Stylus-First Palm Rejection ----------

export function applyPalmRejection(enabled, { persist = true, notify = false } = {}) {
  _palmRejection = !!enabled;
  document.body.classList.toggle('palm-rejection-on', _palmRejection);
  const btn = document.getElementById('btnPalmReject');
  if (btn) {
    btn.classList.toggle('active', _palmRejection);
    btn.setAttribute('aria-pressed', _palmRejection ? 'true' : 'false');
    btn.title = _palmRejection
      ? 'Stylus Lock ON — ignoring finger drawing, 2-finger pinch/zoom allowed'
      : 'Stylus Lock (Palm Rejection — ignore touch drawing)';
  }
  const instances = _ctx?.getPageInstances?.() || {};
  Object.values(instances).forEach((inst) => {
    if (inst && typeof inst.setPalmRejection === 'function') {
      inst.setPalmRejection(_palmRejection);
    }
  });
  if (persist) {
    try {
      localStorage.setItem(LS_PALM, _palmRejection ? '1' : '0');
    } catch (_) {}
  }
  if (notify) {
    showToast(_palmRejection ? 'Stylus Lock ON — finger drawing blocked' : 'Stylus Lock OFF');
  }
}

export function togglePalmRejection() {
  haptic(8);
  applyPalmRejection(!_palmRejection, { persist: true, notify: true });
}

export function syncPalmRejectionToInstances() {
  const instances = _ctx?.getPageInstances?.() || {};
  Object.values(instances).forEach((inst) => {
    if (inst && typeof inst.setPalmRejection === 'function') {
      inst.setPalmRejection(_palmRejection);
    }
  });
}

// ---------- Zen Reader Mode (Alt + R) ----------

function bumpZenMiniPill() {
  if (!_zenMode) return;
  const pill = document.getElementById('zenMiniPill');
  if (!pill) return;
  pill.classList.remove('is-faded');
  clearTimeout(_zenIdleTimer);
  _zenIdleTimer = setTimeout(() => {
    if (_zenMode) pill.classList.add('is-faded');
  }, 2000);
}

export function updateZenMiniPill() {
  const doc = _ctx?.getCurrentDoc?.();
  const pageEl = document.getElementById('zenPillPage');
  const zoomEl = document.getElementById('zenPillZoom');
  if (pageEl && doc && Array.isArray(doc.pages) && doc.pages.length > 0) {
    const activeId = _ctx?.getActivePageId?.();
    const idx = Math.max(0, doc.pages.findIndex((p) => p.id === activeId));
    pageEl.textContent = `Page ${idx + 1} / ${doc.pages.length}`;
  } else if (pageEl) {
    pageEl.textContent = 'Page 0 / 0';
  }
  if (zoomEl) {
    const z = doc?.zoom || 1;
    zoomEl.textContent = `${Math.round(z * 100)}%`;
  }
}

export function setZenMode(enabled) {
  const next = !!enabled;
  if (_zenMode === next) return;
  _zenMode = next;
  document.body.classList.toggle('zen-reader', _zenMode);
  const btn = document.getElementById('btnZenMode');
  if (btn) {
    btn.classList.toggle('active', _zenMode);
    btn.setAttribute('aria-pressed', _zenMode ? 'true' : 'false');
  }
  const pill = document.getElementById('zenMiniPill');
  if (pill) {
    pill.hidden = !_zenMode;
    pill.classList.remove('is-faded');
  }
  if (_zenMode) {
    setDocMoreMenuOpen(false);
    updateZenMiniPill();
    bumpZenMiniPill();
    showToast('Zen Reader ON (Alt+R to exit)');
  } else {
    clearTimeout(_zenIdleTimer);
    showToast('Zen Reader OFF');
  }
  updateEdgeNavState();
}

export function toggleZenMode() {
  if (!isDocScreenActive()) {
    showToast('Open a document first');
    return;
  }
  haptic(8);
  setZenMode(!_zenMode);
}

// ---------- View Layout Switcher (Single-Page Flip vs Continuous Scroll) ----------

function setupScrollPageObserver() {
  if (_pageObserver) {
    _pageObserver.disconnect();
    _pageObserver = null;
  }
  if (_viewLayout !== 'scroll' || !isDocScreenActive()) return;
  const scrollRoot = document.getElementById('docScroll');
  if (!scrollRoot || typeof IntersectionObserver !== 'function') return;
  const viewports = scrollRoot.querySelectorAll('.pageViewport');
  if (!viewports.length) return;

  _pageObserver = new IntersectionObserver(
    (entries) => {
      if (_viewLayout !== 'scroll') return;
      let best = null;
      for (const e of entries) {
        if (e.isIntersecting && (!best || e.intersectionRatio > best.intersectionRatio)) {
          best = e;
        }
      }
      if (best && best.target?.dataset?.pageId) {
        const pid = best.target.dataset.pageId;
        const doc = _ctx?.getCurrentDoc?.();
        if (doc && pid !== _ctx?.getActivePageId?.()) {
          _ctx?.setActivePageId?.(pid, { silentScroll: true });
          updateZenMiniPill();
          syncTimerToActivePage();
          if (_splitOpen) loadActivePageNote();
        }
      }
    },
    { root: scrollRoot, threshold: [0.35, 0.55, 0.75] }
  );
  viewports.forEach((vp) => _pageObserver.observe(vp));
}

export function applyFlipViewVisibility(animateDir = 0) {
  const scroll = document.getElementById('docScroll');
  if (!scroll) return;
  const viewports = Array.from(scroll.querySelectorAll('.pageViewport'));
  const doc = _ctx?.getCurrentDoc?.();
  if (!doc || viewports.length === 0) return;

  if (_viewLayout !== 'flip') {
    scroll.classList.remove('layout-flip');
    viewports.forEach((vp) => {
      vp.style.display = '';
      vp.classList.remove('flip-enter-left', 'flip-enter-right');
    });
    setupScrollPageObserver();
    return;
  }

  scroll.classList.add('layout-flip');
  const activeId = _ctx?.getActivePageId?.();
  const idx = Math.max(0, doc.pages.findIndex((p) => p.id === activeId));
  _flipIndex = Math.min(viewports.length - 1, Math.max(0, idx));

  viewports.forEach((vp, i) => {
    const isActive = i === _flipIndex;
    vp.style.display = isActive ? 'flex' : 'none';
    vp.classList.remove('flip-enter-left', 'flip-enter-right');
    if (isActive && animateDir !== 0) {
      void vp.offsetWidth;
      vp.classList.add(animateDir > 0 ? 'flip-enter-right' : 'flip-enter-left');
    }
  });
  scroll.scrollTop = 0;
  updateZenMiniPill();
}

export function setViewLayout(nextLayout, { persist = true, notify = false } = {}) {
  _viewLayout = nextLayout === 'flip' ? 'flip' : 'scroll';
  const btn = document.getElementById('btnViewLayout');
  if (btn) {
    const isFlip = _viewLayout === 'flip';
    btn.classList.toggle('active', isFlip);
    btn.innerHTML = `${icon(isFlip ? 'swipeView' : 'scrollView', 'ic-sm')}<span>${isFlip ? 'Layout: Flip' : 'Layout: Scroll'}</span>`;
    btn.title = isFlip ? 'Layout: Single-Page Flip (click for Scroll)' : 'Layout: Continuous Scroll (click for Flip)';
  }
  applyFlipViewVisibility(0);
  if (persist) {
    try {
      localStorage.setItem(LS_LAYOUT, _viewLayout);
    } catch (_) {}
  }
  if (notify) {
    showToast(_viewLayout === 'flip' ? 'Single-Page Flip mode' : 'Continuous Vertical Scroll');
  }
}

export function toggleViewLayout() {
  if (!isDocScreenActive()) {
    showToast('Open a document first');
    return;
  }
  haptic(8);
  setViewLayout(_viewLayout === 'flip' ? 'scroll' : 'flip', { persist: true, notify: true });
}

export function stepDocumentPage(delta) {
  const doc = _ctx?.getCurrentDoc?.();
  if (!doc || !Array.isArray(doc.pages) || doc.pages.length === 0) return;
  const activeId = _ctx?.getActivePageId?.();
  const curIdx = Math.max(0, doc.pages.findIndex((p) => p.id === activeId));
  const nextIdx = Math.max(0, Math.min(doc.pages.length - 1, curIdx + delta));
  if (nextIdx === curIdx) return;

  clearAllOverlayLasers();
  const targetPg = doc.pages[nextIdx];
  _ctx?.setActivePageId?.(targetPg.id);
  _flipIndex = nextIdx;

  if (_viewLayout === 'flip' || document.body.classList.contains('single-page')) {
    if (document.body.classList.contains('single-page')) {
      if (delta > 0) _ctx?.nextSinglePage?.();
      else _ctx?.prevSinglePage?.();
    } else {
      applyFlipViewVisibility(delta > 0 ? 1 : -1);
    }
  } else {
    const vp = document.querySelector(`.pageViewport[data-page-id="${targetPg.id}"]`);
    if (vp) vp.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  updateZenMiniPill();
  syncTimerToActivePage();
  if (_splitOpen) loadActivePageNote();
  if (document.getElementById('pageInfoDrawer')?.classList.contains('open')) {
    renderPageInfoDrawer();
  }
}

// ---------- Mobile & Desktop Edge-Tap Navigation (Outer 15% Left / 15% Right) ----------

function isEdgeNavAllowed() {
  if (!isDocScreenActive()) return false;
  if (_ctx?.isViewerOpen?.()) return false;
  if (isAnyModalBlocking()) return false;
  const tool = _ctx?.getToolState?.()?.tool || 'select';
  const mode = _ctx?.getMode?.() || 'edit';
  return _zenMode || mode === 'present' || tool === 'select' || tool === 'pan';
}

export function updateEdgeNavState() {
  const left = document.getElementById('edgeNavLeft');
  const right = document.getElementById('edgeNavRight');
  const active = isEdgeNavAllowed();
  if (left) left.classList.toggle('is-enabled', active);
  if (right) right.classList.toggle('is-enabled', active);
}

function bindEdgeNavZones() {
  const bindZone = (id, delta) => {
    const el = document.getElementById(id);
    if (!el) return;
    let downPt = null;
    let downTime = 0;

    el.addEventListener('pointerdown', (e) => {
      if (!isEdgeNavAllowed()) return;
      downPt = { x: e.clientX, y: e.clientY };
      downTime = Date.now();
    });
    el.addEventListener('pointerup', (e) => {
      if (!downPt || !isEdgeNavAllowed()) {
        downPt = null;
        return;
      }
      const dt = Date.now() - downTime;
      const dist = Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y);
      downPt = null;
      if (dt < 260 && dist < 10) {
        haptic(6);
        stepDocumentPage(delta);
      }
    });
    el.addEventListener('pointercancel', () => { downPt = null; });
  };
  bindZone('edgeNavLeft', -1);
  bindZone('edgeNavRight', 1);

  // 2-finger horizontal trackpad swipe (wheel deltaX) with debounce lock
  const sc = document.getElementById('docScroll');
  if (sc) {
    sc.addEventListener('wheel', (e) => {
      if (!isEdgeNavAllowed()) return;
      if (_viewLayout !== 'flip' && !_zenMode && !document.body.classList.contains('single-page')) return;
      if (Math.abs(e.deltaX) > 48 && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.4) {
        if (_edgeSwipeLock) return;
        _edgeSwipeLock = true;
        stepDocumentPage(e.deltaX > 0 ? 1 : -1);
        clearTimeout(_edgeNavTimer);
        _edgeNavTimer = setTimeout(() => { _edgeSwipeLock = false; }, 380);
      }
    }, { passive: true });
  }
}

// ---------- 3-Mode Contextual Laser Sub-Toolbar ----------

export function syncLaserSuiteBar() {
  const bar = document.getElementById('laserSuiteBar');
  if (!bar) return;
  const ts = _ctx?.getToolState?.();
  if (!ts) return;
  const show = isDocScreenActive() && (ts.tool === 'laser' || _ctx?.getMode?.() === 'view');
  bar.classList.toggle('open', show);

  const curMode = ts.laserMode || 'trail';
  bar.querySelectorAll('[data-lmode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.lmode === curMode);
  });
  bar.querySelectorAll('[data-lcolor]').forEach((b) => {
    b.classList.toggle('active', (ts.laserColor || '').toLowerCase() === b.dataset.lcolor.toLowerCase());
  });
  const fadeWrap = document.getElementById('laserFadeWrap');
  if (fadeWrap) fadeWrap.hidden = curMode !== 'trail';
  const spotWrap = document.getElementById('laserSpotWrap');
  if (spotWrap) spotWrap.hidden = curMode !== 'spotlight';
  const fadeVal = document.getElementById('laserSuiteFadeVal');
  if (fadeVal) fadeVal.textContent = `${ts.laserFade || 700}ms`;
  const fadeInput = document.getElementById('laserSuiteFade');
  if (fadeInput) fadeInput.value = String(ts.laserFade || 700);
  const spotInput = document.getElementById('laserSpotSize');
  if (spotInput) spotInput.value = String(ts.spotlightSize || 110);
  bar.querySelectorAll('[data-spotshape]').forEach((b) => {
    b.classList.toggle('active', b.dataset.spotshape === (ts.spotlightShape || 'circle'));
  });
}

function bindLaserSuiteBar() {
  const bar = document.getElementById('laserSuiteBar');
  if (!bar) return;

  bar.querySelectorAll('[data-lmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.laserMode = btn.dataset.lmode || 'trail';
      if (ts.laserMode !== 'spotlight') {
        Object.values(_ctx?.getPageInstances?.() || {}).forEach((inst) => {
          inst.spotlightPos = null;
          inst.renderLaser?.();
        });
      }
      _ctx?.persistToolState?.();
      syncLaserSuiteBar();
      haptic(6);
    });
  });

  bar.querySelectorAll('[data-lcolor]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.laserColor = btn.dataset.lcolor || '#ef4444';
      const oldInput = document.getElementById('laserColor');
      if (oldInput) oldInput.value = ts.laserColor;
      _ctx?.persistToolState?.();
      syncLaserSuiteBar();
      haptic(6);
    });
  });

  const fadeInput = document.getElementById('laserSuiteFade');
  if (fadeInput) {
    fadeInput.addEventListener('input', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.laserFade = Number(fadeInput.value) || 700;
      const val = document.getElementById('laserSuiteFadeVal');
      if (val) val.textContent = `${ts.laserFade}ms`;
      _ctx?.persistToolState?.();
    });
  }

  bar.querySelectorAll('[data-spotshape]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.spotlightShape = btn.dataset.spotshape || 'circle';
      _ctx?.persistToolState?.();
      syncLaserSuiteBar();
    });
  });

  const spotSize = document.getElementById('laserSpotSize');
  if (spotSize) {
    spotSize.addEventListener('input', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.spotlightSize = Number(spotSize.value) || 110;
      _ctx?.persistToolState?.();
    });
  }

  document.getElementById('btnClearLaser')?.addEventListener('click', () => {
    clearActiveLaserWithToast();
  });
}

// ---------- Per-Page Note / Split-Screen Workspace (Ctrl + \) ----------

function applySplitLayoutCSS() {
  const ws = document.getElementById('docWorkspace');
  if (!ws) return;
  ws.style.setProperty('--split-ratio', `${_splitRatio}%`);
  ws.classList.toggle('is-split', _splitOpen);
  ws.classList.toggle('is-swapped', _splitSwapped);
  ws.dataset.mobileTab = _mobileSplitTab;

  const div = document.getElementById('splitDivider');
  const notePane = document.getElementById('splitNotePane');
  const mobileBar = document.getElementById('mobileSplitTabs');
  if (div) div.hidden = !_splitOpen;
  if (notePane) notePane.hidden = !_splitOpen;
  if (mobileBar) mobileBar.hidden = !_splitOpen;

  document.querySelectorAll('#mobileSplitTabs [data-mstab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mstab === _mobileSplitTab);
  });

  const btn = document.getElementById('btnSplitWorkspace');
  if (btn) {
    btn.classList.toggle('active', _splitOpen);
    btn.setAttribute('aria-pressed', _splitOpen ? 'true' : 'false');
  }
}

export function closeSplitWorkspace() {
  if (!_splitOpen) return;
  _splitOpen = false;
  applySplitLayoutCSS();
  setTimeout(() => _ctx?.applyZoom?.(true), 60);
}

export function openSplitWorkspace() {
  if (!isDocScreenActive()) {
    showToast('Open a document first');
    return;
  }
  _splitOpen = true;
  _mobileSplitTab = 'note';
  applySplitLayoutCSS();
  loadActivePageNote();
  setTimeout(() => _ctx?.applyZoom?.(true), 60);
}

export function toggleSplitWorkspace() {
  haptic(8);
  if (_splitOpen) {
    closeSplitWorkspace();
    showToast('Page Note closed');
  } else {
    openSplitWorkspace();
    showToast('Page Note open (55/45 split)');
  }
}

function bindSplitWorkspace() {
  document.getElementById('btnSplitWorkspace')?.addEventListener('click', toggleSplitWorkspace);
  document.getElementById('btnSplitClose')?.addEventListener('click', () => closeSplitWorkspace());
  document.getElementById('btnSplitSwap')?.addEventListener('click', () => {
    _splitSwapped = !_splitSwapped;
    try { localStorage.setItem(LS_SPLIT_SWAP, _splitSwapped ? '1' : '0'); } catch (_) {}
    applySplitLayoutCSS();
    haptic(6);
  });

  document.querySelectorAll('#mobileSplitTabs [data-mstab]').forEach((b) => {
    b.addEventListener('click', () => {
      _mobileSplitTab = b.dataset.mstab === 'note' ? 'note' : 'page';
      applySplitLayoutCSS();
      if (_mobileSplitTab === 'note') loadActivePageNote();
      haptic(6);
    });
  });

  const divider = document.getElementById('splitDivider');
  const ws = document.getElementById('docWorkspace');
  if (divider && ws) {
    let dragging = false;
    divider.addEventListener('pointerdown', (e) => {
      dragging = true;
      divider.setPointerCapture?.(e.pointerId);
      divider.classList.add('is-dragging');
      e.preventDefault();
    });
    divider.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const r = ws.getBoundingClientRect();
      if (r.width <= 0) return;
      let pct = ((e.clientX - r.left) / r.width) * 100;
      if (_splitSwapped) pct = 100 - pct;
      _splitRatio = Math.max(30, Math.min(70, Math.round(pct * 10) / 10));
      ws.style.setProperty('--split-ratio', `${_splitRatio}%`);
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      divider.classList.remove('is-dragging');
      try { localStorage.setItem(LS_SPLIT_RATIO, String(_splitRatio)); } catch (_) {}
      _ctx?.applyZoom?.(true);
    };
    divider.addEventListener('pointerup', endDrag);
    divider.addEventListener('pointercancel', endDrag);
  }
}

// ---------- Cloze Tapes (Reveal All / Hide All) ----------

export function toggleAllClozeTapes() {
  const activeId = _ctx?.getActivePageId?.();
  const inst = activeId ? _ctx?.getPageInstances?.()?.[activeId] : null;
  if (!inst) {
    showToast('Open a page first');
    return;
  }
  const tapes = Array.isArray(inst.pg?.curtains) ? inst.pg.curtains : [];
  if (tapes.length === 0) {
    showToast('No Cloze Tapes on this page');
    return;
  }
  _tapesRevealed = !_tapesRevealed;
  if (_tapesRevealed) inst.revealAllCurtains?.();
  else inst.hideAllCurtains?.();
  const btn = document.getElementById('btnRevealAllTapes');
  if (btn) {
    btn.classList.toggle('active', _tapesRevealed);
    btn.title = _tapesRevealed ? 'Hide All Cloze Tapes' : 'Reveal All Cloze Tapes';
  }
  showToast(_tapesRevealed ? 'All Cloze Tapes revealed' : 'All Cloze Tapes hidden');
}

// ---------- Page Info Drawer (No Tags / No Backlinks) ----------

export function renderPageInfoDrawer() {
  const body = document.getElementById('pageInfoBody');
  if (!body) return;
  const doc = _ctx?.getCurrentDoc?.();
  const activeId = _ctx?.getActivePageId?.();
  if (!doc) {
    body.innerHTML = '<div class="piEmpty">Open a document to see page details.</div>';
    return;
  }
  const idx = Math.max(0, (doc.pages || []).findIndex((p) => p.id === activeId));
  const pg = doc.pages?.[idx];
  if (!pg) {
    body.innerHTML = '<div class="piEmpty">No page selected.</div>';
    return;
  }
  const tapes = Array.isArray(pg.curtains) ? pg.curtains.length : 0;
  const srs = pg.srsState || null;
  const dueText = srs?.dueDate
    ? (srs.dueDate <= Date.now() ? 'Due now' : `Due ${new Date(srs.dueDate).toLocaleDateString()}`)
    : 'Not scheduled';
  const noteLen = String(pg.note || '').trim().length;

  body.innerHTML = `
    <div class="piSection">
      <div class="piLabel">Active Page</div>
      <div class="piValue">${escapeHtml(doc.name)} · Page ${idx + 1}</div>
      <div class="piMetaRow">
        <span>${pg.starred ? '★ Starred' : 'Not starred'}</span>
        <span>Cloze Tapes: ${tapes}</span>
        <span>SRS: ${escapeHtml(dueText)}</span>
        <span>Page Note: ${noteLen > 0 ? `${noteLen} chars` : 'Empty'}</span>
      </div>
    </div>
    <div class="piActions">
      <button type="button" class="btn-primary" id="piOpenPageNoteBtn">${icon('notePage', 'ic-sm')}<span>Open Page Note</span></button>
    </div>
  `;

  document.getElementById('piOpenPageNoteBtn')?.addEventListener('click', () => {
    closePageInfoDrawer();
    openSplitWorkspace();
  });
}

export function closePageInfoDrawer() {
  const drawer = document.getElementById('pageInfoDrawer');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  document.getElementById('btnPageInfo')?.classList.remove('active');
}

export function togglePageInfoDrawer() {
  const drawer = document.getElementById('pageInfoDrawer');
  if (!drawer) return;
  const open = !drawer.classList.contains('open');
  if (open) {
    renderPageInfoDrawer();
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    document.getElementById('btnPageInfo')?.classList.add('active');
  } else {
    closePageInfoDrawer();
  }
}

// ---------- Slide-Out Rough Sheet (Eduniti Dark Dotted, Right Side) ----------

function clearScratchpadCanvas() {
  const cv = document.getElementById('scratchpadCanvas');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  _padHasInk = false;
}

function resizeScratchpadCanvas() {
  const cv = document.getElementById('scratchpadCanvas');
  if (!cv) return;
  const r = cv.getBoundingClientRect();
  if (r.width < 40 || r.height < 40) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(r.width * dpr);
  const h = Math.round(r.height * dpr);
  if (cv.width === w && cv.height === h) return;

  const snapshot = document.createElement('canvas');
  snapshot.width = cv.width;
  snapshot.height = cv.height;
  if (cv.width > 0 && cv.height > 0) {
    snapshot.getContext('2d').drawImage(cv, 0, 0);
  }
  cv.width = w;
  cv.height = h;
  if (snapshot.width > 0 && snapshot.height > 0) {
    cv.getContext('2d').drawImage(snapshot, 0, 0, w, h);
  }
}

export function setScratchpadOpen(open) {
  const pad = document.getElementById('roughScratchpad');
  if (!pad) return;
  _padOpen = !!open;
  pad.classList.toggle('open', _padOpen);
  pad.setAttribute('aria-hidden', _padOpen ? 'false' : 'true');
  const btn = document.getElementById('btnScratchpad');
  if (btn) {
    btn.classList.toggle('active', _padOpen);
    btn.setAttribute('aria-pressed', _padOpen ? 'true' : 'false');
  }
  if (_padOpen) {
    requestAnimationFrame(() => resizeScratchpadCanvas());
  }
}

export function toggleScratchpad() {
  if (!isDocScreenActive()) {
    showToast('Open a document first');
    return;
  }
  haptic(6);
  setScratchpadOpen(!_padOpen);
}

function bindScratchpad() {
  const pad = document.getElementById('roughScratchpad');
  const cv = document.getElementById('scratchpadCanvas');
  if (!pad || !cv) return;

  const colorsEl = document.getElementById('scratchpadColors');
  const eraserBtn = document.getElementById('btnPadEraser');

  if (colorsEl) {
    colorsEl.innerHTML = '';
    PAD_COLORS.forEach((hex) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'padSwatch' + (hex === _padColor && !_padEraser ? ' active' : '');
      b.style.background = hex;
      b.title = hex;
      b.addEventListener('click', () => {
        _padColor = hex;
        _padEraser = false;
        eraserBtn?.classList.remove('active');
        colorsEl.querySelectorAll('.padSwatch').forEach((s) => s.classList.remove('active'));
        b.classList.add('active');
      });
      colorsEl.appendChild(b);
    });
  }

  eraserBtn?.addEventListener('click', () => {
    _padEraser = !_padEraser;
    eraserBtn.classList.toggle('active', _padEraser);
    colorsEl?.querySelectorAll('.padSwatch').forEach((s) => {
      s.classList.toggle('active', !_padEraser && s.title === _padColor);
    });
  });

  document.getElementById('btnPadClear')?.addEventListener('click', clearScratchpadCanvas);
  document.getElementById('btnPadClose')?.addEventListener('click', () => setScratchpadOpen(false));

  document.getElementById('btnPadPin')?.addEventListener('click', () => {
    const activeId = _ctx?.getActivePageId?.();
    const inst = activeId ? _ctx?.getPageInstances?.()?.[activeId] : null;
    if (!inst) {
      showToast('Open a document page first', 'error');
      return;
    }
    if (!_padHasInk) {
      showToast('Write something on the rough sheet first');
      return;
    }
    const dataUrl = cv.toDataURL('image/png');
    inst.pinImageOverlay(dataUrl, 300, Math.round(300 * (cv.height / Math.max(1, cv.width))));
    showToast('Pinned rough work to page', 'success');
    clearScratchpadCanvas();
  });

  const getPadPt = (e) => {
    const r = cv.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / Math.max(1, r.width)) * cv.width,
      y: ((e.clientY - r.top) / Math.max(1, r.height)) * cv.height,
      p: e.pressure || 0.5,
    };
  };
  cv.addEventListener('pointerdown', (e) => {
    if (_palmRejection && e.pointerType === 'touch') return;
    _padDrawing = true;
    _padLastPt = getPadPt(e);
    cv.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  cv.addEventListener('pointermove', (e) => {
    if (!_padDrawing || !_padLastPt) return;
    if (_palmRejection && e.pointerType === 'touch') return;
    const pt = getPadPt(e);
    const ctx = cv.getContext('2d');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    ctx.save();
    ctx.globalCompositeOperation = _padEraser ? 'destination-out' : 'source-over';
    ctx.strokeStyle = _padEraser ? 'rgba(0,0,0,1)' : _padColor;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = (_padEraser ? 16 : _padWidth) * dpr * (_padEraser ? 1 : 0.45 + 0.75 * pt.p);
    ctx.beginPath();
    ctx.moveTo(_padLastPt.x, _padLastPt.y);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    ctx.restore();
    _padLastPt = pt;
    if (!_padEraser) _padHasInk = true;
    e.preventDefault();
  });
  const endPad = () => { _padDrawing = false; _padLastPt = null; };
  cv.addEventListener('pointerup', endPad);
  cv.addEventListener('pointercancel', endPad);

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (_padOpen) resizeScratchpadCanvas();
    });
    ro.observe(pad);
  }
}

// ---------- Opt-In Starred Revision Deck ----------

function buildSrsQueue() {
  const docs = _ctx?.getDocuments?.() || [];
  const items = [];
  for (const d of docs) {
    (d.pages || []).forEach((pg, idx) => {
      if (pg.starred) {
        items.push({ doc: d, pg, pageNum: idx + 1 });
      }
    });
  }
  const now = Date.now();
  items.sort((a, b) => {
    const da = a.pg.srsState?.dueDate || 0;
    const db = b.pg.srsState?.dueDate || 0;
    const aDue = da <= now ? 0 : 1;
    const bDue = db <= now ? 0 : 1;
    if (aDue !== bDue) return aDue - bDue;
    return da - db;
  });
  return items;
}

async function renderSrsCard() {
  const stage = document.getElementById('srsCardStage');
  const countEl = document.getElementById('srsQueueCount');
  const metaEl = document.getElementById('srsCardMeta');
  const actionsEl = document.getElementById('srsRateActions');
  if (!stage || !countEl || !metaEl || !actionsEl) return;

  if (_srsQueue.length === 0 || _srsIdx >= _srsQueue.length) {
    countEl.textContent = '0 remaining';
    metaEl.textContent = _srsQueue.length === 0 ? 'Star any screenshot to populate this revision deck.' : 'Session complete!';
    stage.innerHTML = `<div class="srsEmpty">${icon('cards', 'ic-xl')}<h3>${_srsQueue.length === 0 ? 'No starred cards yet' : 'All caught up'}</h3><p>${_srsQueue.length === 0 ? 'Tap the star icon on any page to queue it for spaced repetition.' : 'Every queued card has been scheduled for future revision.'}</p></div>`;
    actionsEl.hidden = true;
    return;
  }

  actionsEl.hidden = false;
  const item = _srsQueue[_srsIdx];
  const { doc, pg, pageNum } = item;
  countEl.textContent = `${_srsIdx + 1} / ${_srsQueue.length}`;
  metaEl.textContent = `${doc.name || 'Document'} · Page ${pageNum} · ★ Starred`;

  const w = Math.min(1200, pg.width || 1000);
  const h = Math.round(w * ((pg.height || 750) / Math.max(1, pg.width || 1000)));
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  drawBlankTemplate(ctx, 0, 0, w, h, pg.blankImage ? pg.blankTemplate || '' : '');
  if (!pg.blankImage && pg.baseDataUrl) {
    try {
      const im = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = pg.baseDataUrl;
      });
      ctx.drawImage(im, 0, 0, w, h);
    } catch (_) {}
  }
  if (!pg.annotationsHidden && Array.isArray(pg.elements) && pg.pageElement) {
    const pe = pg.pageElement;
    ctx.save();
    ctx.scale(w / Math.max(1, pe.x2 - pe.x1), h / Math.max(1, pe.y2 - pe.y1));
    ctx.translate(-pe.x1, -pe.y1);
    for (const el of pg.elements) drawElement(ctx, el);
    ctx.restore();
  }

  stage.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'srsMediaWrap';
  cv.className = 'srsCanvas';
  wrap.appendChild(cv);

  const tapes = Array.isArray(pg.curtains) ? pg.curtains : [];
  tapes.forEach((c) => {
    const tape = document.createElement('button');
    tape.type = 'button';
    const key = `${pg.id}:${c.id}`;
    tape.className = 'srsClozeTape' + (_srsRevealedIds.has(key) ? ' revealed' : '');
    tape.style.left = `${(c.x * 100).toFixed(2)}%`;
    tape.style.top = `${(c.y * 100).toFixed(2)}%`;
    tape.style.width = `${(c.w * 100).toFixed(2)}%`;
    tape.style.height = `${(c.h * 100).toFixed(2)}%`;
    tape.textContent = c.label || 'Tap to reveal';
    tape.addEventListener('click', () => {
      if (_srsRevealedIds.has(key)) _srsRevealedIds.delete(key);
      else _srsRevealedIds.add(key);
      tape.classList.toggle('revealed', _srsRevealedIds.has(key));
    });
    wrap.appendChild(tape);
  });

  stage.appendChild(wrap);
}

function rateCurrentSrsCard(choice) {
  const item = _srsQueue[_srsIdx];
  if (!item) return;
  const { doc, pg } = item;
  const prevEase = Number(pg.srsState?.ease) || 2.5;
  let interval = 1;
  let ease = prevEase;
  if (choice === 'again') {
    interval = 1;
    ease = Math.max(1.3, prevEase - 0.2);
  } else if (choice === 'good') {
    interval = 3;
    ease = prevEase;
  } else {
    interval = 7;
    ease = Math.min(3.2, prevEase + 0.15);
  }
  const dueDate = Date.now() + interval * 24 * 60 * 60 * 1000;
  pg.srsState = { interval, ease: Number(ease.toFixed(2)), dueDate };
  pg.updatedAt = Date.now();
  putPageMeta(doc.id, pg).catch(() => {});
  _ctx?.pushPageMeta?.(doc.id, pg);
  haptic(8);
  _srsIdx++;
  renderSrsCard();
}

export function openSrsDeck() {
  const modal = document.getElementById('srsDeckModal');
  if (!modal) return;
  _srsQueue = buildSrsQueue();
  _srsIdx = 0;
  _srsRevealedIds.clear();
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  renderSrsCard();
}

export function closeSrsDeck() {
  const modal = document.getElementById('srsDeckModal');
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
}

function bindSrsDeck() {
  document.getElementById('btnSrsDeckHome')?.addEventListener('click', openSrsDeck);
  document.getElementById('srsDeckClose')?.addEventListener('click', closeSrsDeck);
  document.getElementById('srsDeckModal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSrsDeck();
  });
  document.getElementById('srsAgainBtn')?.addEventListener('click', () => rateCurrentSrsCard('again'));
  document.getElementById('srsGoodBtn')?.addEventListener('click', () => rateCurrentSrsCard('good'));
  document.getElementById('srsEasyBtn')?.addEventListener('click', () => rateCurrentSrsCard('easy'));
  document.getElementById('srsOpenDocBtn')?.addEventListener('click', () => {
    const item = _srsQueue[_srsIdx];
    if (!item) return;
    closeSrsDeck();
    _ctx?.openDocPage?.(item.doc.id, item.pageNum - 1);
  });
}

// ---------- Mobile Bottom Tool Popover (< 768px) ----------

function bindMobileToolPopover() {
  const toggleBtn = document.getElementById('dockToolsBtn');
  const pop = document.getElementById('mobileToolPopover');
  if (!toggleBtn || !pop) return;

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const show = pop.hidden;
    pop.hidden = !show;
    toggleBtn.classList.toggle('active', show);
    haptic(6);
  });

  document.addEventListener('pointerdown', (e) => {
    if (pop.hidden) return;
    if (!pop.contains(e.target) && !toggleBtn.contains(e.target)) {
      pop.hidden = true;
      toggleBtn.classList.remove('active');
    }
  });

  pop.querySelectorAll('[data-mtool]').forEach((b) => {
    b.addEventListener('click', () => {
      const t = b.dataset.mtool;
      if (t === 'scratchpad') toggleScratchpad();
      else if (t === 'palm') togglePalmRejection();
      else if (t === 'split') toggleSplitWorkspace();
      else if (t === 'zen') toggleZenMode();
      else if (t) _ctx?.selectTool?.(t);
      pop.hidden = true;
      toggleBtn.classList.remove('active');
    });
  });

  pop.querySelectorAll('[data-mlcolor]').forEach((b) => {
    b.addEventListener('click', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.color = b.dataset.mlcolor;
      ts.laserColor = b.dataset.mlcolor;
      const cs = document.getElementById('colorStroke');
      if (cs) cs.value = ts.color;
      _ctx?.persistToolState?.();
      showToast('Color updated');
    });
  });

  const mw = document.getElementById('mobileStrokeWidth');
  if (mw) {
    mw.addEventListener('input', () => {
      const ts = _ctx?.getToolState?.();
      if (!ts) return;
      ts.strokeWidth = Number(mw.value) || 3;
      const sel = document.getElementById('strokeWidth');
      if (sel) sel.value = String(ts.strokeWidth);
      _ctx?.persistToolState?.();
    });
  }
}

// ---------- Lifecycle Hooks & Initialization ----------

export function onDocumentChanged() {
  clearAllOverlayLasers();
  _tapesRevealed = false;
  syncPalmRejectionToInstances();
  applyFlipViewVisibility(0);
  updateEdgeNavState();
  updateZenMiniPill();
  syncTimerToActivePage();
  if (_splitOpen) loadActivePageNote();
  if (document.getElementById('pageInfoDrawer')?.classList.contains('open')) {
    renderPageInfoDrawer();
  }
}

export function onToolOrModeChanged() {
  syncLaserSuiteBar();
  updateEdgeNavState();
}

export function onScreenChanged(screenId) {
  if (screenId !== 'screenDoc') {
    clearAllOverlayLasers();
    setDocMoreMenuOpen(false);
    if (_zenMode) setZenMode(false);
    if (_splitOpen) closeSplitWorkspace();
    if (_padOpen) setScratchpadOpen(false);
    if (_timerRunning) stopTimerInterval();
    closePageInfoDrawer();
  }
  updateTimerUI();
  syncLaserSuiteBar();
  updateEdgeNavState();
}

export function initStudySuite(ctx) {
  _ctx = ctx;

  try {
    _palmRejection = localStorage.getItem(LS_PALM) === '1';
    const savedLayout = localStorage.getItem(LS_LAYOUT);
    _viewLayout = savedLayout === 'flip' ? 'flip' : 'scroll';
    const savedRatio = Number(localStorage.getItem(LS_SPLIT_RATIO));
    if (savedRatio >= 30 && savedRatio <= 70) _splitRatio = savedRatio;
    _splitSwapped = localStorage.getItem(LS_SPLIT_SWAP) === '1';
    _dockCollapsed = localStorage.getItem(LS_DOCK_COLLAPSED) === '1';
  } catch (_) {}

  const setHtml = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };
  setHtml('btnToolsDockToggle', `${icon('tools', 'ic-sm')}<span class="only-desktop">Tools</span>`);
  setHtml('btnPalmReject', icon('stylus', 'ic-sm'));
  setHtml('btnPageTimer', icon('timer', 'ic-sm'));
  setHtml('btnScratchpad', icon('roughSheet', 'ic-sm'));
  setHtml('btnSplitWorkspace', icon('notePage', 'ic-sm'));
  setHtml('btnDocMoreMenu', icon('more', 'ic-sm'));
  setHtml('btnZenMode', `${icon('zen', 'ic-sm')}<span>Zen Reader</span>`);
  setHtml('btnPageInfo', `${icon('info', 'ic-sm')}<span>Page Info</span>`);
  setHtml('btnRevealAllTapes', icon('eye', 'ic-sm'));
  setHtml('btnSplitSwap', icon('swap', 'ic-sm'));
  setHtml('btnSplitClose', icon('close', 'ic-sm'));
  setHtml('btnPageInfoClose', icon('close', 'ic-sm'));
  setHtml('btnPadClose', icon('close', 'ic-sm'));
  setHtml('srsDeckClose', icon('close', 'ic-sm'));
  setHtml('btnSrsDeckHome', `${icon('cards', 'ic-sm')}<span>SRS Deck</span>`);
  setHtml('dockToolsBtn', icon('pen', 'ic-sm'));

  const swatchRow = document.getElementById('laserSuiteColors');
  if (swatchRow) {
    swatchRow.innerHTML = '';
    LASER_PRESETS.forEach((hex) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'laserSwatch';
      b.dataset.lcolor = hex;
      b.style.background = hex;
      b.title = hex;
      swatchRow.appendChild(b);
    });
  }

  document.getElementById('btnToolsDockToggle')?.addEventListener('click', toggleToolsDock);
  document.getElementById('btnPalmReject')?.addEventListener('click', togglePalmRejection);
  document.getElementById('btnZenMode')?.addEventListener('click', toggleZenMode);
  document.getElementById('btnViewLayout')?.addEventListener('click', toggleViewLayout);
  document.getElementById('btnScratchpad')?.addEventListener('click', toggleScratchpad);
  document.getElementById('btnPageInfo')?.addEventListener('click', togglePageInfoDrawer);
  document.getElementById('btnPageInfoClose')?.addEventListener('click', closePageInfoDrawer);
  document.getElementById('btnRevealAllTapes')?.addEventListener('click', toggleAllClozeTapes);
  document.getElementById('zenExitBtn')?.addEventListener('click', () => setZenMode(false));

  document.addEventListener('pointermove', () => {
    if (_zenMode) bumpZenMiniPill();
  }, { passive: true });
  document.addEventListener('pointerdown', () => {
    if (_zenMode) bumpZenMiniPill();
  }, { passive: true });

  bindDocMoreMenu();
  bindPageTimer();
  bindEdgeNavZones();
  bindLaserSuiteBar();
  bindSplitWorkspace();
  bindScratchpad();
  bindSrsDeck();
  bindMobileToolPopover();

  setToolsDockCollapsed(_dockCollapsed, { persist: false });
  applyPalmRejection(_palmRejection, { persist: false });
  setViewLayout(_viewLayout, { persist: false });
  applySplitLayoutCSS();
  updateTimerUI();
  syncLaserSuiteBar();
  updateEdgeNavState();

  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (e.key === 'Escape') {
      if (_moreOpen) {
        setDocMoreMenuOpen(false);
        return;
      }
      if (document.getElementById('srsDeckModal')?.classList.contains('open')) {
        closeSrsDeck();
        return;
      }
      if (document.getElementById('pageInfoDrawer')?.classList.contains('open')) {
        closePageInfoDrawer();
        return;
      }
      if (_padOpen) {
        setScratchpadOpen(false);
        return;
      }
      if (_zenMode) {
        setZenMode(false);
        return;
      }
    }

    // Ctrl+\ -> Toggle Page Note / Split Workspace
    if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
      e.preventDefault();
      toggleSplitWorkspace();
      return;
    }

    // Alt+R -> Toggle Zen Reader Mode
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      toggleZenMode();
      return;
    }

    // Alt+T -> Toggle Per-Page Question Timer
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 't') {
      e.preventDefault();
      togglePageTimer();
      return;
    }

    if (inField || isAnyModalBlocking() || _ctx?.isViewerOpen?.()) return;

    // Shift+K -> Clear Persistent Laser
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'k') {
      if (isDocScreenActive()) {
        e.preventDefault();
        clearActiveLaserWithToast();
      }
      return;
    }

    // X -> Cloze Tape
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'x') {
      if (isDocScreenActive() && _ctx?.getMode?.() === 'edit') {
        e.preventDefault();
        _ctx?.selectTool?.('curtain');
        showToast('Cloze Tape active — drag to mask, dbl-click to label');
      }
      return;
    }

    // S -> Slide-Out Rough Sheet in editor ONLY (inside Cinema Reader, S stays Star)
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 's') {
      if (isDocScreenActive() && _ctx?.getMode?.() === 'edit') {
        e.preventDefault();
        toggleScratchpad();
      }
    }
  });
}
