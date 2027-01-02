'use strict';

import { icon } from './icons.js';
import { showToast } from './ui-modals.js';

let _ctx = null;
let _topBarIdleTimer = null;
let _topBarPointerNear = false;
let _edgeSwipeLock = false;
let _edgeNavTimer = null;

function haptic(ms = 6) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch (_) {}
}

function isDocScreenActive() {
  return !!document.getElementById('screenDoc')?.classList.contains('active');
}

function isAnyModalBlocking() {
  return ['dialogModal', 'syncModal', 'iosInstallModal', 'googleGate'].some((id) =>
    document.getElementById(id)?.classList.contains('open')
  );
}

// ---------- Single Top-Bar Auto-Hide (desktop & mobile friendly) ----------

function canTopBarAutoHide() {
  if (!isDocScreenActive()) return false;
  if (isAnyModalBlocking()) return false;
  if (_topBarPointerNear) return false;
  const tool = _ctx?.getToolState?.()?.tool || 'select';
  const mode = _ctx?.getMode?.() || 'edit';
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
  topBar?.addEventListener('pointerleave', leaveTop);
  wakeZone?.addEventListener('pointerleave', leaveTop);

  document.addEventListener('pointermove', (e) => {
    if (!isDocScreenActive() || window.innerWidth <= 900) return;
    if (e.clientY <= 60) {
      _topBarPointerNear = true;
      wakeTopBar();
    } else if (_topBarPointerNear) {
      _topBarPointerNear = false;
      wakeTopBar({ delay: 2200 });
    }
  }, { passive: true });

  document.addEventListener('pointerdown', (e) => {
    if (!isDocScreenActive()) return;
    if (e.target.closest?.('#topBar')) {
      wakeTopBar({ delay: 3200 });
      return;
    }
    if (document.body.classList.contains('topbar-autohide') && e.clientY <= 68) {
      wakeTopBar({ delay: 3200 });
    }
  }, { passive: true });
}

// ---------- Contextual Inline Controls (Laser / Sticky / Ink Color) ----------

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

  const mode = _ctx?.getMode?.() || 'edit';
  const tool = ts.tool || 'select';
  const activeDoc = isDocScreenActive();

  const colorWrap = document.getElementById('inlineColorWrap');
  const laserCtrl = document.getElementById('inlineLaserCtrl');
  const stickyCtrl = document.getElementById('inlineStickyCtrl');

  const showLaser = activeDoc && (tool === 'laser' || mode === 'view' || mode === 'present');
  const showSticky = activeDoc && mode === 'edit' && tool === 'sticky';
  const showInkColor = activeDoc && mode === 'edit' && ['pen', 'highlighter', 'arrow', 'rect'].includes(tool);

  if (laserCtrl) laserCtrl.hidden = !showLaser;
  if (stickyCtrl) stickyCtrl.hidden = !showSticky;
  if (colorWrap) colorWrap.hidden = !showInkColor;

  // Toggle View / Present / Exit visibility cleanly in the single top bar
  const inSingle = mode === 'view' || mode === 'present';
  const btnPresent = document.getElementById('btnPresent');
  const btnView = document.getElementById('btnViewMode');
  const btnExit = document.getElementById('btnExitSingle');
  if (btnPresent) btnPresent.hidden = inSingle;
  if (btnView) btnView.hidden = inSingle;
  if (btnExit) btnExit.hidden = !inSingle;

  const curMode = ts.laserMode === 'persistent' || ts.laserMode === 'trail' ? ts.laserMode : 'pointer';
  const curColor = (ts.laserColor || '#ef4444').toLowerCase();

  document.querySelectorAll('#inlineLaserCtrl [data-lmode]').forEach((b) => {
    const active = b.dataset.lmode === curMode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  document.querySelectorAll('#inlineLaserCtrl [data-lcolor]').forEach((b) => {
    b.classList.toggle('active', curColor === (b.dataset.lcolor || '').toLowerCase());
  });
}

function setLaserModeAndSync(nextMode) {
  const ts = _ctx?.getToolState?.();
  if (!ts) return;
  ts.laserMode = nextMode === 'persistent' ? 'persistent' : nextMode === 'trail' ? 'trail' : 'pointer';
  _ctx?.persistToolState?.();
  syncInlineLaserUI();
  haptic(5);
}

function setLaserColorAndSync(hex) {
  const ts = _ctx?.getToolState?.();
  if (!ts) return;
  ts.laserColor = hex || '#ef4444';
  _ctx?.persistToolState?.();
  syncInlineLaserUI();
  haptic(5);
}

function bindLaserControls() {
  document.querySelectorAll('#inlineLaserCtrl [data-lmode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLaserModeAndSync(btn.dataset.lmode);
    });
  });

  document.querySelectorAll('#inlineLaserCtrl [data-lcolor]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setLaserColorAndSync(btn.dataset.lcolor);
    });
  });

  document.getElementById('btnClearLaser')?.addEventListener('click', (e) => {
    e.stopPropagation();
    clearActiveLaserWithToast();
  });
}

// ---------- Full Screen Toggle ----------

function syncFullScreenButton() {
  const btn = document.getElementById('btnFullScreen');
  if (!btn) return;
  const active = !!document.fullscreenElement;
  btn.classList.toggle('active', active);
  btn.innerHTML = icon(active ? 'minimize' : 'maximize', 'ic-sm');
  btn.title = active ? 'Exit Full Screen (Esc)' : 'Full Screen';
}

function toggleFullScreen() {
  const docEl = document.documentElement;
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else if (docEl.requestFullscreen) {
    docEl.requestFullscreen().catch(() => {
      showToast('Full screen unavailable in this window');
    });
  } else {
    showToast('Full screen unavailable in this browser');
  }
}

// ---------- Outer Edge-Tap Page Navigation ----------

export function updateEdgeNavState() {
  const left = document.getElementById('edgeNavLeft');
  const right = document.getElementById('edgeNavRight');
  if (!left || !right) return;
  const mode = _ctx?.getMode?.() || 'edit';
  const tool = _ctx?.getToolState?.()?.tool || 'select';
  const enabled = isDocScreenActive() && (mode === 'view' || mode === 'present') && tool !== 'laser';
  left.classList.toggle('enabled', enabled);
  right.classList.toggle('enabled', enabled);
}

function stepPage(delta) {
  if (_edgeSwipeLock) return;
  _edgeSwipeLock = true;
  clearTimeout(_edgeNavTimer);
  _edgeNavTimer = setTimeout(() => { _edgeSwipeLock = false; }, 220);
  clearAllOverlayLasers();
  if (delta < 0) _ctx?.prevSinglePage?.();
  else _ctx?.nextSinglePage?.();
}

function bindEdgeNavZones() {
  const setupZone = (id, delta) => {
    const el = document.getElementById(id);
    if (!el) return;
    let downT = 0;
    let downX = 0;
    let downY = 0;
    el.addEventListener('pointerdown', (e) => {
      downT = Date.now();
      downX = e.clientX;
      downY = e.clientY;
    });
    el.addEventListener('pointerup', (e) => {
      if (Date.now() - downT < 280 && Math.hypot(e.clientX - downX, e.clientY - downY) < 10) {
        stepPage(delta);
      }
    });
  };
  setupZone('edgeNavLeft', -1);
  setupZone('edgeNavRight', 1);
}

// ---------- Compatibility stubs (kept clean so app.js imports never break) ----------

export function syncPalmRejectionToInstances() {}
export function applyFlipViewVisibility() {}
export function setDocMoreMenuOpen() {}
export function applyPalmRejection() {}
export function setViewLayout() {}

export function onDocumentChanged() {
  clearAllOverlayLasers();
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
    document.body.classList.remove('topbar-autohide');
    clearTimeout(_topBarIdleTimer);
  }
  syncInlineLaserUI();
  updateEdgeNavState();
  if (screenId === 'screenDoc') wakeTopBar({ delay: 2600 });
}

export function initStudySuite(ctx) {
  _ctx = ctx;

  // Ensure default laser mode starts on glowing Pointer when user picks Laser first time
  const ts = _ctx?.getToolState?.();
  if (ts && !['pointer', 'trail', 'persistent'].includes(ts.laserMode)) {
    ts.laserMode = 'pointer';
  }

  bindTopBarAutoHide();
  bindLaserControls();
  bindEdgeNavZones();

  document.getElementById('btnFullScreen')?.addEventListener('click', toggleFullScreen);
  document.addEventListener('fullscreenchange', syncFullScreenButton);
  syncFullScreenButton();

  syncInlineLaserUI();
  updateEdgeNavState();

  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (inField || !isDocScreenActive()) return;
    if (e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      clearActiveLaserWithToast();
    }
  });
}
