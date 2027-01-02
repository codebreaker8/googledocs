'use strict';

import { icon } from './icons.js';
import { showToast } from './ui-modals.js';

const LS_PALM = 'cb_palm_rejection';
const LS_LAYOUT = 'cb_view_layout';

let _ctx = null;
let _viewLayout = 'scroll'; // 'scroll' | 'flip'
let _flipIndex = 0;
let _palmRejection = false;
let _tapesRevealed = false;
let _moreOpen = false;
let _edgeSwipeLock = false;
let _edgeNavTimer = null;
let _pageObserver = null;
let _topBarIdleTimer = null;
let _topBarPointerNear = false;
let _lastScrollPageId = null;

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
  ];
  return ids.some((id) => document.getElementById(id)?.classList.contains('open'));
}

// ---------- Classic Two-Row Auto-Hiding Laptop Bar ----------

function canTopBarAutoHide() {
  if (!isDocScreenActive()) return false;
  if (window.innerWidth <= 900) return false;
  if (_moreOpen || isAnyModalBlocking() || _ctx?.isViewerOpen?.()) return false;
  if (document.getElementById('pageSidebar')?.classList.contains('open')) return false;
  if (_topBarPointerNear) return false;
  const tool = _ctx?.getToolState?.()?.tool || 'pan';
  const mode = _ctx?.getMode?.() || 'edit';
  // Smoothly auto-hide in Read/Pan mode or View/Presentation mode; stay pinned while actively drawing!
  return mode === 'view' || mode === 'present' || tool === 'pan';
}

export function wakeTopBar({ delay = 2600 } = {}) {
  document.body.classList.remove('topbar-autohide');
  clearTimeout(_topBarIdleTimer);
  if (!canTopBarAutoHide()) return;
  _topBarIdleTimer = setTimeout(() => {
    if (canTopBarAutoHide()) {
      document.body.classList.add('topbar-autohide');
    }
  }, delay);
}

function bindTopBarAutoHide() {
  const wakeZone = document.getElementById('topBarWakeZone');
  const topBar = document.getElementById('topBar');
  const toolbarBar = document.getElementById('toolbarBar');

  const enterTop = () => {
    _topBarPointerNear = true;
    wakeTopBar();
  };
  const leaveTop = () => {
    _topBarPointerNear = false;
    wakeTopBar({ delay: 1900 });
  };

  wakeZone?.addEventListener('pointerenter', enterTop);
  topBar?.addEventListener('pointerenter', enterTop);
  toolbarBar?.addEventListener('pointerenter', enterTop);
  topBar?.addEventListener('pointerleave', leaveTop);
  toolbarBar?.addEventListener('pointerleave', leaveTop);
  wakeZone?.addEventListener('pointerleave', leaveTop);

  document.addEventListener('pointermove', (e) => {
    if (!isDocScreenActive() || window.innerWidth <= 900) return;
    if (e.clientY <= 92) {
      if (!_topBarPointerNear) {
        _topBarPointerNear = true;
      }
      wakeTopBar();
    } else if (_topBarPointerNear) {
      _topBarPointerNear = false;
      wakeTopBar({ delay: 2200 });
    }
  }, { passive: true });

  document.addEventListener('pointerdown', (e) => {
    if (!isDocScreenActive()) return;
    if (e.target.closest?.('#topBar, #toolbarBar, #docMorePopover, #mobileToolPopover, #gpdfDock, #singlePageControls')) {
      wakeTopBar({ delay: 3200 });
      return;
    }
    if (document.body.classList.contains('topbar-autohide') && e.clientY <= 104) {
      wakeTopBar({ delay: 3200 });
    }
  }, { passive: true });
}

// ---------- Mobile Overflow Menu (#btnDocMoreMenu -> #docMorePopover) ----------

export function setDocMoreMenuOpen(open) {
  const pop = document.getElementById('docMorePopover');
  const btn = document.getElementById('btnDocMoreMenu');
  if (!pop || !btn) return;
  _moreOpen = !!open;
  pop.hidden = !_moreOpen;
  pop.classList.toggle('open', _moreOpen);
  btn.classList.toggle('active', _moreOpen);
  btn.setAttribute('aria-expanded', _moreOpen ? 'true' : 'false');
  document.body.classList.toggle('mobile-menu-open', _moreOpen);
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

  pop.addEventListener('click', (e) => {
    const closeable = e.target.closest('button.dmpItem, button.dmpTile');
    if (closeable) {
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

// ---------- Unified Ephemeral Laser Suite (Toolbar + View Pill + Mobile Popover) ----------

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

export function syncInlineLaserUI() {
  const ts = _ctx?.getToolState?.();
  if (!ts) return;

  const ctrl = document.getElementById('inlineLaserCtrl');
  const isLaserActive = isDocScreenActive() && (ts.tool === 'laser' || _ctx?.getMode?.() === 'view');
  if (ctrl) ctrl.hidden = !isLaserActive;

  const curMode = ts.laserMode === 'persistent' ? 'persistent' : 'trail';
  const curColor = (ts.laserColor || '#ef4444').toLowerCase();

  document.querySelectorAll('[data-lmode], [data-mlmode]').forEach((b) => {
    const target = b.dataset.lmode || b.dataset.mlmode;
    const active = target === curMode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-lcolor]').forEach((b) => {
    b.classList.toggle('active', curColor === (b.dataset.lcolor || '').toLowerCase());
  });
}

function setLaserModeAndSync(nextMode) {
  const ts = _ctx?.getToolState?.();
  if (!ts) return;
  ts.laserMode = nextMode === 'persistent' ? 'persistent' : 'trail';
  const legacySel = document.getElementById('laserMode');
  if (legacySel) legacySel.value = ts.laserMode;
  if (ts.laserMode === 'trail') {
    Object.values(_ctx?.getPageInstances?.() || {}).forEach((inst) => {
      inst.spotlightPos = null;
      inst.renderLaser?.();
    });
  }
  _ctx?.persistToolState?.();
  syncInlineLaserUI();
  haptic(5);
}

function setLaserColorAndSync(hex) {
  const ts = _ctx?.getToolState?.();
  if (!ts) return;
  ts.laserColor = hex || '#ef4444';
  const oldInput = document.getElementById('laserColor');
  if (oldInput) oldInput.value = ts.laserColor;
  _ctx?.persistToolState?.();
  syncInlineLaserUI();
  haptic(5);
}

function bindLaserControls() {
  document.querySelectorAll('#inlineLaserCtrl [data-lmode], #viewLaserModeWrap [data-lmode], #mobileToolPopover [data-mlmode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLaserModeAndSync(btn.dataset.lmode || btn.dataset.mlmode);
    });
  });

  document.querySelectorAll('#inlineLaserCtrl [data-lcolor], #viewLaserModeWrap [data-lcolor]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLaserColorAndSync(btn.dataset.lcolor);
    });
  });

  document.getElementById('btnClearLaser')?.addEventListener('click', clearActiveLaserWithToast);
  document.getElementById('viewClearLaserBtn')?.addEventListener('click', clearActiveLaserWithToast);
  document.getElementById('mobPopClearLaser')?.addEventListener('click', clearActiveLaserWithToast);
  document.getElementById('mobClearLaserBtn')?.addEventListener('click', clearActiveLaserWithToast);
}

// ---------- Stylus Lock / True Tablet Palm Rejection ----------

export function applyPalmRejection(enabled, { persist = true, notify = false } = {}) {
  _palmRejection = !!enabled;
  document.body.classList.toggle('palm-rejection-on', _palmRejection);
  const btn = document.getElementById('btnPalmReject');
  if (btn) {
    btn.classList.toggle('active', _palmRejection);
    btn.setAttribute('aria-pressed', _palmRejection ? 'true' : 'false');
    btn.innerHTML = `${icon('stylus', 'ic-sm')}<span>${_palmRejection ? 'Stylus ON' : 'Stylus'}</span>`;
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

// ---------- View Layout Switcher (Continuous Scroll vs Single-Page Flip) ----------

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
          if (_lastScrollPageId && _lastScrollPageId !== pid) {
            clearAllOverlayLasers();
          }
          _lastScrollPageId = pid;
          _ctx?.setActivePageId?.(pid, { silentScroll: true });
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
}

export function setViewLayout(nextLayout, { persist = true, notify = false } = {}) {
  _viewLayout = nextLayout === 'flip' ? 'flip' : 'scroll';
  const btn = document.getElementById('btnViewLayout');
  if (btn) {
    const isFlip = _viewLayout === 'flip';
    btn.classList.toggle('active', isFlip);
    btn.innerHTML = `${icon(isFlip ? 'swipeView' : 'scrollView', 'ic-sm')}<span>${isFlip ? 'Flip' : 'Scroll'}</span>`;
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
  _lastScrollPageId = targetPg.id;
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
}

// ---------- Edge-Tap Navigation (Outer 15% Left / 15% Right) ----------

function isEdgeNavAllowed() {
  if (!isDocScreenActive()) return false;
  if (_ctx?.isViewerOpen?.()) return false;
  if (isAnyModalBlocking()) return false;
  const tool = _ctx?.getToolState?.()?.tool || 'pan';
  const mode = _ctx?.getMode?.() || 'edit';
  return mode === 'present' || tool === 'select' || tool === 'pan';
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

  const sc = document.getElementById('docScroll');
  if (sc) {
    sc.addEventListener('wheel', (e) => {
      if (!isEdgeNavAllowed()) return;
      if (_viewLayout !== 'flip' && !document.body.classList.contains('single-page')) return;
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

// ---------- Mobile Bottom Quick Tools Popover (auto-hides Paste FAB!) ----------

function setMobileToolPopoverOpen(open) {
  const toggleBtn = document.getElementById('dockToolsBtn');
  const pop = document.getElementById('mobileToolPopover');
  if (!toggleBtn || !pop) return;
  const show = !!open;
  pop.hidden = !show;
  toggleBtn.classList.toggle('active', show);
  document.body.classList.toggle('mobile-popover-open', show);
}

function bindMobileToolPopover() {
  const toggleBtn = document.getElementById('dockToolsBtn');
  const pop = document.getElementById('mobileToolPopover');
  if (!toggleBtn || !pop) return;

  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const show = pop.hidden;
    setMobileToolPopoverOpen(show);
    syncInlineLaserUI();
    haptic(6);
  });

  document.addEventListener('pointerdown', (e) => {
    if (pop.hidden) return;
    if (!pop.contains(e.target) && !toggleBtn.contains(e.target)) {
      setMobileToolPopoverOpen(false);
    }
  });

  pop.querySelectorAll('[data-mtool]').forEach((b) => {
    b.addEventListener('click', () => {
      const t = b.dataset.mtool;
      if (t === 'palm') togglePalmRejection();
      else if (t) _ctx?.selectTool?.(t);
      setMobileToolPopoverOpen(false);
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
      syncInlineLaserUI();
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
  _lastScrollPageId = _ctx?.getActivePageId?.() || null;
  syncPalmRejectionToInstances();
  applyFlipViewVisibility(0);
  syncInlineLaserUI();
  updateEdgeNavState();
  wakeTopBar({ delay: 2400 });
}

export function onToolOrModeChanged() {
  syncInlineLaserUI();
  updateEdgeNavState();
  wakeTopBar({ delay: 2400 });
}

export function onScreenChanged(screenId) {
  if (screenId !== 'screenDoc') {
    clearAllOverlayLasers();
    setDocMoreMenuOpen(false);
    setMobileToolPopoverOpen(false);
    document.body.classList.remove('topbar-autohide');
    clearTimeout(_topBarIdleTimer);
  }
  syncInlineLaserUI();
  updateEdgeNavState();
  if (screenId === 'screenDoc') wakeTopBar({ delay: 2600 });
}

export function initStudySuite(ctx) {
  _ctx = ctx;

  try {
    _palmRejection = localStorage.getItem(LS_PALM) === '1';
    const savedLayout = localStorage.getItem(LS_LAYOUT);
    _viewLayout = savedLayout === 'flip' ? 'flip' : 'scroll';
  } catch (_) {}

  const setHtml = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };
  setHtml('btnDocMoreMenu', icon('more', 'ic-sm'));
  setHtml('btnRevealAllTapes', icon('eye', 'ic-sm'));
  setHtml('dockToolsBtn', icon('pen', 'ic-sm'));

  document.getElementById('btnPalmReject')?.addEventListener('click', togglePalmRejection);
  document.getElementById('btnViewLayout')?.addEventListener('click', toggleViewLayout);
  document.getElementById('btnRevealAllTapes')?.addEventListener('click', toggleAllClozeTapes);

  bindTopBarAutoHide();
  bindDocMoreMenu();
  bindLaserControls();
  bindEdgeNavZones();
  bindMobileToolPopover();

  applyPalmRejection(_palmRejection, { persist: false });
  setViewLayout(_viewLayout, { persist: false });
  syncInlineLaserUI();
  updateEdgeNavState();

  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (e.key === 'Escape') {
      if (_moreOpen) { setDocMoreMenuOpen(false); return; }
      const mpop = document.getElementById('mobileToolPopover');
      if (mpop && !mpop.hidden) { setMobileToolPopoverOpen(false); return; }
    }

    if (inField || isAnyModalBlocking() || _ctx?.isViewerOpen?.()) return;

    // Shift+K -> Clear Laser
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
    }
  });
}
