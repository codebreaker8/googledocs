'use strict';

import { icon } from './icons.js';
import { showToast } from './ui-modals.js';
import {
  processImageFileOffThread,
  getPendingShares,
  clearPendingShares,
  sortPagesWeakFirst,
  putMetaV3,
  getMetaV3,
} from './db-sync.js';
import { putPageMeta, putPageImage } from './storage.js';
import { drawElement, drawBlankTemplate } from './canvas-engine.js';

let _ctx = null;
let _recallSeconds = 0;
let _recallTimerId = null;
let _rvWeakMode = false;
let _rvSplitMode = 0; // 0 = Full, 1 = Left Half, 2 = Right Half
let _rvFilmstripOpen = false;
let _drawLocked = false;
let _autoTrimEnabled = true;
let _eyeComfortLevel = 0; // 0 off, 1 warm, 2 warmer, 3 dim
let _nightInvertSelective = false;
let _pendingShares = [];
let _revPdfFilter = 'weak';
let _revealedViewerCurtains = new Map(); // pageId -> Set<curtainId>

function haptic(ms = 10) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch (_) {}
}

function formatTimer(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function isWeakQueueActive() {
  return _rvWeakMode;
}

export function getSortedViewerPages(rawPages) {
  if (!_rvWeakMode) return rawPages;
  const sorted = sortPagesWeakFirst(rawPages.map((x) => x.pg));
  const map = new Map(rawPages.map((x) => [x.pg.id, x]));
  return sorted.map((pg) => map.get(pg.id)).filter(Boolean);
}

export function isSelectiveNightInvert() {
  return _nightInvertSelective;
}

export function isAutoTrimEnabled() {
  return _autoTrimEnabled;
}

export function isDrawLocked() {
  return _drawLocked;
}

// ---------- Selective Night Invert (ONLY on image layer, NEVER on ink/strokes) ----------

export function applySelectiveNightInvert(enabled) {
  _nightInvertSelective = !!enabled;
  putMetaV3('nightInvert', _nightInvertSelective).catch(() => {});
  document.querySelectorAll('.pageBgCanvas, .rvSlideImg, .gpdfPageImg').forEach((el) => {
    el.classList.toggle('is-night-invert', _nightInvertSelective);
  });
  const btn = document.getElementById('rvNightBtn');
  if (btn) btn.classList.toggle('active', _nightInvertSelective);
}

// ---------- Eye Comfort Warmth & Dimmer Overlay ----------

export function applyEyeComfort(level) {
  _eyeComfortLevel = Math.max(0, Math.min(3, Number(level) || 0));
  const ov = document.getElementById('eyeComfortOverlay');
  if (ov) ov.dataset.level = String(_eyeComfortLevel);
  putMetaV3('eyeComfortLevel', _eyeComfortLevel).catch(() => {});
  const labels = ['Eye: Off', 'Warm 1', 'Warm 2', 'Dim'];
  const btn = document.getElementById('navEyeComfortBtn');
  if (btn) {
    btn.classList.toggle('active', _eyeComfortLevel > 0);
    btn.innerHTML = `${icon('eyeWarm', 'ic-sm')}<span>${labels[_eyeComfortLevel]}</span>`;
  }
}

export function cycleEyeComfort() {
  applyEyeComfort((_eyeComfortLevel + 1) % 4);
  const msgs = ['Eye comfort off', 'Warm tint level 1', 'Warm tint level 2', 'Late-night dimmer on'];
  showToast(msgs[_eyeComfortLevel]);
  haptic(8);
}

// ---------- Draw-Lock & Palm Rejection ----------

export function applyDrawLock(locked) {
  _drawLocked = !!locked;
  const screenDoc = document.getElementById('screenDoc');
  if (screenDoc) screenDoc.classList.toggle('is-draw-locked', _drawLocked);
  const btn = document.getElementById('drawLockBtn');
  if (btn) btn.classList.toggle('draw-lock-on', _drawLocked);
  const instances = _ctx?.getPageInstances?.() || {};
  Object.values(instances).forEach((inst) => {
    if (inst && typeof inst.setDrawLock === 'function') inst.setDrawLock(_drawLocked);
  });
}

// ---------- Elapsed Recall Timer (turns amber at 120s) ----------

export function resetRecallTimer() {
  _recallSeconds = 0;
  updateRecallTimerUI();
}

export function startRecallTimer() {
  stopRecallTimer();
  _recallSeconds = 0;
  updateRecallTimerUI();
  _recallTimerId = setInterval(() => {
    if (!document.getElementById('revisionViewer')?.classList.contains('open')) return;
    if (document.hidden) return;
    _recallSeconds++;
    updateRecallTimerUI();
  }, 1000);
}

export function stopRecallTimer() {
  if (_recallTimerId) {
    clearInterval(_recallTimerId);
    _recallTimerId = null;
  }
}

function updateRecallTimerUI() {
  const el = document.getElementById('rvTimerBadge');
  if (!el) return;
  el.textContent = formatTimer(_recallSeconds);
  el.classList.toggle('is-amber', _recallSeconds >= 120);
}

// ---------- Sprint Deck Slide Enhancements ----------

export function syncViewerSlideUI({ doc, pages, index, slidesMap }) {
  const entry = pages[index];
  if (!entry) return;
  const pg = entry.pg;

  // Progress hairline bar
  const bar = document.getElementById('rvProgressBar');
  if (bar) {
    const pct = pages.length > 0 ? ((index + 1) / pages.length) * 100 : 0;
    bar.style.width = `${pct.toFixed(1)}%`;
  }

  // Round badge (R0 -> R5)
  const rBadge = document.getElementById('rvRoundBadge');
  if (rBadge) rBadge.textContent = `R${Math.min(5, pg.revCount || 0)}`;

  // Confidence active state
  document.querySelectorAll('.rvConfBtn').forEach((btn) => {
    const c = Number(btn.dataset.conf);
    btn.classList.toggle('selected', (pg.confidence || 0) === c);
  });

  // Weak queue button
  const weakBtn = document.getElementById('rvWeakToggleBtn');
  if (weakBtn) weakBtn.classList.toggle('active', _rvWeakMode);

  // Night invert button
  const nightBtn = document.getElementById('rvNightBtn');
  if (nightBtn) nightBtn.classList.toggle('active', _nightInvertSelective);

  // Apply selective night invert only on slide images
  slidesMap.forEach((rec) => {
    if (rec.img) rec.img.classList.toggle('is-night-invert', _nightInvertSelective);
  });

  // Pre-decode ±3 neighboring screenshots for zero-jank swiping
  for (let offset = -3; offset <= 3; offset++) {
    const neighbor = pages[index + offset];
    if (!neighbor) continue;
    const rec = slidesMap.get(neighbor.pg.id);
    if (rec && rec.img && rec.img.src && typeof rec.img.decode === 'function') {
      rec.img.decode().catch(() => {});
    }
  }

  // Render Solution Curtain overlays on active slide
  renderViewerCurtainsForSlide(doc, pg, slidesMap.get(pg.id));

  // Highlight active thumb in filmstrip
  if (_rvFilmstripOpen) {
    renderFilmstrip(pages, index);
  }

  // Reset split zoom on slide change
  if (_rvSplitMode !== 0) {
    _rvSplitMode = 0;
    applySplitZoomTransform(slidesMap.get(pg.id));
  }

  resetRecallTimer();
}

function renderViewerCurtainsForSlide(doc, pg, rec) {
  if (!rec || !rec.media) return;
  let layer = rec.media.querySelector('.rvCurtainLayer');
  const curtains = Array.isArray(pg.curtains) ? pg.curtains : [];
  if (curtains.length === 0) {
    if (layer) layer.remove();
    return;
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'rvCurtainLayer';
    rec.media.appendChild(layer);
  }
  layer.innerHTML = '';

  let revealedSet = _revealedViewerCurtains.get(pg.id);
  if (!revealedSet) {
    revealedSet = new Set();
    _revealedViewerCurtains.set(pg.id, revealedSet);
  }

  for (const c of curtains) {
    const rect = document.createElement('div');
    const isRev = revealedSet.has(c.id);
    rect.className = 'rvCurtainRect' + (isRev ? ' revealed' : '');
    rect.style.left = `${(c.x * 100).toFixed(2)}%`;
    rect.style.top = `${(c.y * 100).toFixed(2)}%`;
    rect.style.width = `${(c.w * 100).toFixed(2)}%`;
    rect.style.height = `${(c.h * 100).toFixed(2)}%`;
    rect.textContent = 'Tap to Reveal Solution';
    rect.addEventListener('click', (e) => {
      e.stopPropagation();
      haptic(8);
      if (revealedSet.has(c.id)) {
        revealedSet.delete(c.id);
        rect.classList.remove('revealed');
      } else {
        revealedSet.add(c.id);
        rect.classList.add('revealed');
        pg.curtainRevealedCount = (pg.curtainRevealedCount || 0) + 1;
        pg.updatedAt = Date.now();
        putPageMeta(doc.id, pg, 'TOGGLE_CURTAIN').catch(() => {});
        _ctx?.pushPageMeta?.(doc.id, pg);
      }
    });
    layer.appendChild(rect);
  }
}

export function resetViewerCurtainsSession() {
  _revealedViewerCurtains.clear();
}

function applySplitZoomTransform(rec) {
  const btn = document.getElementById('rvSplitZoomBtn');
  if (btn) btn.classList.toggle('active', _rvSplitMode !== 0);
  if (!rec || !rec.media) return;
  if (_rvSplitMode === 0) {
    rec.media.style.transform = '';
    rec.media.style.transformOrigin = '';
  } else if (_rvSplitMode === 1) {
    rec.media.style.transformOrigin = 'left center';
    rec.media.style.transform = 'scale(1.88)';
  } else {
    rec.media.style.transformOrigin = 'right center';
    rec.media.style.transform = 'scale(1.88)';
  }
}

export function renderFilmstrip(pages, activeIndex) {
  const strip = document.getElementById('rvFilmstrip');
  if (!strip) return;
  strip.innerHTML = '';
  pages.forEach(({ pg }, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rvThumbBtn' + (i === activeIndex ? ' active' : '');
    btn.title = `Page ${i + 1}`;
    if (pg.baseDataUrl) {
      const im = document.createElement('img');
      im.src = pg.baseDataUrl;
      im.loading = 'lazy';
      im.alt = `Thumb ${i + 1}`;
      btn.appendChild(im);
    }
    if (pg.confidence) {
      const dot = document.createElement('span');
      dot.className = `rvThumbConf c${pg.confidence}`;
      btn.appendChild(dot);
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      haptic(8);
      _ctx?.goToViewerIndex?.(i, true);
    });
    strip.appendChild(btn);
  });
  const activeBtn = strip.children[activeIndex];
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }
}

export async function rateActiveViewerConfidence(confValue) {
  const state = _ctx?.getViewerState?.();
  if (!state || !state.open || !state.pages[state.index]) return;
  const doc = _ctx.getCurrentDoc();
  const pg = state.pages[state.index].pg;
  if (!doc || !pg) return;

  pg.confidence = confValue;
  pg.revCount = Math.min(5, (pg.revCount || 0) + 1);
  pg.lastReviewedAt = Date.now();
  pg.updatedAt = Date.now();

  haptic(confValue === 3 ? 14 : 10);
  await putPageMeta(doc.id, pg, 'SET_CONFIDENCE').catch(() => {});
  _ctx.pushPageMeta?.(doc.id, pg);

  const label = confValue === 1 ? 'Forgot · R' : confValue === 2 ? 'Shaky · R' : 'Mastered · R';
  showToast(`${label}${pg.revCount}`, confValue === 3 ? 'success' : '');

  syncViewerSlideUI({ doc, pages: state.pages, index: state.index, slidesMap: state.slidesMap });

  // Advance to next card smoothly after rating for sprint speed
  if (state.index < state.pages.length - 1) {
    setTimeout(() => {
      const cur = _ctx?.getViewerState?.();
      if (cur && cur.open && cur.index === state.index) {
        _ctx.goToViewerIndex?.(state.index + 1, true);
      }
    }, 260);
  }
}

// ---------- Blank Page Procedural Template Modal ----------

export function openBlankTemplateModal() {
  const modal = document.getElementById('blankTemplateModal');
  if (modal) {
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }
}

export function closeBlankTemplateModal() {
  const modal = document.getElementById('blankTemplateModal');
  if (modal) {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }
}

// ---------- Share Target Intake Modal (POST /share-target → IDB) ----------

export async function checkPendingShareTarget() {
  const params = new URLSearchParams(window.location.search);
  const items = await getPendingShares();
  if (!items || items.length === 0) {
    if (params.has('share-target')) {
      history.replaceState({}, '', window.location.pathname);
    }
    return;
  }
  _pendingShares = items;
  openShareImportModal();
  if (params.has('share-target')) {
    history.replaceState({}, '', window.location.pathname);
  }
}

function openShareImportModal() {
  const modal = document.getElementById('shareImportModal');
  const preview = document.getElementById('shareImportPreview');
  const select = document.getElementById('shareTargetDocSelect');
  if (!modal || !preview || !select) return;

  preview.innerHTML = '';
  for (const item of _pendingShares) {
    const wrap = document.createElement('div');
    wrap.className = 'shareThumbWrap';
    const im = document.createElement('img');
    im.src = item.dataUrl;
    im.alt = item.name || 'Shared';
    wrap.appendChild(im);
    if (item.isDuplicate) {
      const b = document.createElement('span');
      b.className = 'shareDupBadge';
      b.textContent = 'Deduped';
      wrap.appendChild(b);
    }
    preview.appendChild(wrap);
  }

  const docs = _ctx?.getDocuments?.() || [];
  select.innerHTML = '';
  if (docs.length === 0) {
    const opt = document.createElement('option');
    opt.value = '__new__';
    opt.textContent = 'Create new "Shared Screenshots" doc';
    select.appendChild(opt);
  } else {
    const cur = _ctx?.getCurrentDoc?.();
    docs.forEach((d) => {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = d.name || 'Untitled';
      if (cur && cur.id === d.id) opt.selected = true;
      select.appendChild(opt);
    });
    const newOpt = document.createElement('option');
    newOpt.value = '__new__';
    newOpt.textContent = '+ New "Shared Screenshots" document';
    select.appendChild(newOpt);
  }

  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeShareImportModal() {
  const modal = document.getElementById('shareImportModal');
  if (modal) {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }
}

async function confirmShareImport() {
  const select = document.getElementById('shareTargetDocSelect');
  const chosenId = select?.value;
  if (_pendingShares.length === 0) {
    closeShareImportModal();
    return;
  }
  const files = [];
  for (const item of _pendingShares) {
    try {
      const res = await fetch(item.dataUrl);
      const blob = await res.blob();
      files.push(new File([blob], item.name || 'shared-screenshot.png', { type: item.mimeType || 'image/png' }));
    } catch (_) {}
  }
  await clearPendingShares();
  _pendingShares = [];
  closeShareImportModal();
  if (files.length > 0) {
    await _ctx?.importSharedFiles?.(chosenId, files);
  }
}

// ---------- Floating 1-Tap Mobile Clipboard Paste (navigator.clipboard.read) ----------

async function handleMobileClipboardPaste() {
  const doc = _ctx?.getCurrentDoc?.();
  if (!doc) {
    showToast('Open a document first', 'error');
    return;
  }
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    showToast('Clipboard read not supported — use upload button', 'error');
    return;
  }
  try {
    const items = await navigator.clipboard.read();
    const imgFiles = [];
    for (const item of items) {
      const imgType = item.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        const blob = await item.getType(imgType);
        imgFiles.push(blob);
      }
    }
    if (imgFiles.length === 0) {
      showToast('No screenshot found in clipboard', 'error');
      return;
    }
    showToast(`Processing ${imgFiles.length} screenshot(s)…`);
    let added = 0;
    let dupes = 0;
    for (const blob of imgFiles) {
      const processed = await processImageFileOffThread(blob, { maxDim: 1600, quality: 0.80, autoTrim: _autoTrimEnabled });
      if (processed.isDuplicate) dupes++;
      await _ctx.appendProcessedImagePage(doc, processed);
      added++;
    }
    haptic(12);
    showToast(dupes > 0 ? `Added ${added} (${dupes} deduplicated)` : `Pasted ${added} screenshot(s)`, 'success');
  } catch (err) {
    showToast('Clipboard permission denied — tap inside page or use Upload', 'error');
  }
}

// ---------- All-Mistakes / Starred Revision Pack PDF Export (1-up & 2-up) ----------

function getMatchingRevisionPackPages() {
  const scope = document.getElementById('revPdfScope')?.value || 'doc';
  const curDoc = _ctx?.getCurrentDoc?.();
  const curFolderId = _ctx?.getCurrentFolderId?.();
  const allDocs = _ctx?.getDocuments?.() || [];

  let targetDocs = [];
  if (scope === 'doc' && curDoc) targetDocs = [curDoc];
  else if (scope === 'folder' && curFolderId) targetDocs = allDocs.filter((d) => d.folderId === curFolderId);
  else targetDocs = allDocs;

  const matched = [];
  for (const d of targetDocs) {
    for (const pg of d.pages || []) {
      let ok = false;
      if (_revPdfFilter === 'all') ok = true;
      else if (_revPdfFilter === 'starred') ok = !!pg.starred;
      else if (_revPdfFilter === 'weak') ok = pg.confidence === 1 || pg.confidence === 2 || pg.tag === 'Mistake' || pg.tag === 'Doubt';
      else ok = pg.tag === _revPdfFilter;
      if (ok && (!pg.blankImage || (pg.elements && pg.elements.length > 0))) {
        matched.push({ doc: d, pg });
      }
    }
  }
  return matched;
}

function refreshRevPdfCount() {
  const el = document.getElementById('revPdfMatchCount');
  if (!el) return;
  const list = getMatchingRevisionPackPages();
  el.textContent = `${list.length} screenshot(s) ready for export`;
}

export function openRevPackPdfModal() {
  const modal = document.getElementById('revPdfModal');
  if (!modal) return;
  const curDoc = _ctx?.getCurrentDoc?.();
  const scopeSel = document.getElementById('revPdfScope');
  if (scopeSel && !curDoc) scopeSel.value = 'all';
  refreshRevPdfCount();
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeRevPackPdfModal() {
  const modal = document.getElementById('revPdfModal');
  if (modal) {
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }
}

async function renderPageToDataUrl(pg) {
  const w = Math.min(1400, pg.width || 1200);
  const h = Math.round(w * ((pg.height || 800) / Math.max(1, pg.width || 1200)));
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
      const cr = !pg.cropDisabled && pg.cropRect;
      if (cr && cr.w > 0.2 && cr.h > 0.2) {
        ctx.drawImage(im, cr.x * im.naturalWidth, cr.y * im.naturalHeight, cr.w * im.naturalWidth, cr.h * im.naturalHeight, 0, 0, w, h);
      } else {
        ctx.drawImage(im, 0, 0, w, h);
      }
    } catch (_) {}
  }
  if (!pg.annotationsHidden && Array.isArray(pg.elements) && pg.elements.length > 0 && pg.pageElement) {
    const pe = pg.pageElement;
    const sx = w / Math.max(1, pe.x2 - pe.x1);
    const sy = h / Math.max(1, pe.y2 - pe.y1);
    ctx.save();
    ctx.scale(sx, sy);
    ctx.translate(-pe.x1, -pe.y1);
    for (const el of pg.elements) drawElement(ctx, el);
    ctx.restore();
  }
  return { dataUrl: cv.toDataURL('image/jpeg', 0.86), w, h };
}

async function generateRevisionPackPDF() {
  const list = getMatchingRevisionPackPages();
  if (list.length === 0) {
    showToast('No matching pages found for this filter', 'error');
    return;
  }
  if (!window.jspdf || !window.jspdf.jsPDF) {
    showToast('PDF engine unavailable offline', 'error');
    return;
  }
  const layout = document.getElementById('revPdfLayout')?.value || '2up';
  const btn = document.getElementById('revPdfExportBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Building PDF…';
  }
  try {
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageW = 210;
    const pageH = 297;
    const margin = 8;
    const usableW = pageW - margin * 2;
    const slotH = layout === '2up' ? (pageH - margin * 3 - 10) / 2 : pageH - margin * 2 - 8;

    for (let i = 0; i < list.length; i++) {
      const { doc, pg } = list[i];
      const slotIdx = layout === '2up' ? i % 2 : 0;
      if (i > 0 && slotIdx === 0) pdf.addPage();
      const topY = layout === '2up' ? margin + slotIdx * (slotH + margin + 5) : margin;
      const rendered = await renderPageToDataUrl(pg);
      const aspect = rendered.w / Math.max(1, rendered.h);
      let drawW = usableW;
      let drawH = drawW / aspect;
      if (drawH > slotH - 6) {
        drawH = slotH - 6;
        drawW = drawH * aspect;
      }
      const x = margin + (usableW - drawW) / 2;
      pdf.setFontSize(8);
      pdf.setTextColor(100, 116, 139);
      const metaLabel = `${doc.name || 'Doc'} · R${pg.revCount || 0}${pg.tag ? ' · ' + pg.tag : ''}${pg.starred ? ' ★' : ''}`;
      pdf.text(metaLabel, margin, topY + 3);
      pdf.addImage(rendered.dataUrl, 'JPEG', x, topY + 5, drawW, drawH);
    }

    const fileName = `CODEBREAKER-Revision-Pack-${_revPdfFilter}.pdf`;
    const blob = pdf.output('blob');
    // Use Web Share sheet on mobile if supported for instant WhatsApp / print sharing
    if (navigator.canShare && typeof File === 'function') {
      const shareFile = new File([blob], fileName, { type: 'application/pdf' });
      if (navigator.canShare({ files: [shareFile] })) {
        closeRevPackPdfModal();
        await navigator.share({ title: fileName, files: [shareFile] }).catch(() => {
          pdf.save(fileName);
        });
        showToast('Revision Pack PDF ready', 'success');
        return;
      }
    }
    pdf.save(fileName);
    closeRevPackPdfModal();
    showToast(`Exported ${list.length} page(s) to PDF`, 'success');
  } catch (err) {
    showToast('PDF export failed: ' + (err?.message || 'Error'), 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Generate PDF';
    }
  }
}

// ---------- Initialize All Event Listeners & visualViewport Stability ----------

export async function initJeeEngine(ctx) {
  _ctx = ctx;

  // Hydrate persisted preferences
  const [savedEye, savedNight, savedTrim] = await Promise.all([
    getMetaV3('eyeComfortLevel').catch(() => 0),
    getMetaV3('nightInvert').catch(() => false),
    getMetaV3('autoTrimEnabled').catch(() => true),
  ]);
  applyEyeComfort(savedEye || 0);
  applySelectiveNightInvert(!!savedNight);
  _autoTrimEnabled = savedTrim !== false;

  // Render icons on all newly added buttons
  const setHtml = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };
  setHtml('btnRevPackHome', `${icon('pdfPack', 'ic-sm')}<span>Revision PDF</span>`);
  setHtml('btnRevPackDoc', icon('pdfPack'));
  setHtml('btnBlankTemplateDoc', icon('grid'));
  setHtml('drawLockBtn', icon('drawLock'));
  const curtainTool = document.querySelector('.toolBtn[data-tool="curtain"]');
  if (curtainTool) curtainTool.innerHTML = icon('curtain');
  setHtml('mobilePasteFab', icon('clipboard', 'ic-lg'));
  setHtml('rvWeakToggleBtn', icon('bolt', 'ic-sm'));
  setHtml('rvNightBtn', icon('contrast', 'ic-sm'));
  setHtml('rvSplitZoomBtn', icon('splitZoom', 'ic-sm'));
  setHtml('rvFilmstripBtn', icon('layers', 'ic-sm'));
  setHtml('navRevPackBtn', `${icon('pdfPack', 'ic-sm')}<span>Rev PDF</span>`);
  setHtml('navBlankPageBtn', `${icon('grid', 'ic-sm')}<span>Blank</span>`);
  setHtml('navAutoTrimBtn', `${icon('crop', 'ic-sm')}<span>AutoTrim</span>`);
  setHtml('blankTplClose', icon('close'));
  setHtml('shareImportClose', icon('close'));
  setHtml('revPdfClose', icon('close'));

  const autoTrimBtn = document.getElementById('navAutoTrimBtn');
  if (autoTrimBtn) autoTrimBtn.classList.toggle('active', _autoTrimEnabled);

  // Bind Toolbar & Header Actions
  document.getElementById('drawLockBtn')?.addEventListener('click', () => {
    applyDrawLock(!_drawLocked);
    showToast(_drawLocked ? 'Draw-Lock ON (palm rejection & scroll lock)' : 'Draw-Lock OFF');
  });
  document.getElementById('btnBlankTemplateDoc')?.addEventListener('click', openBlankTemplateModal);
  document.getElementById('btnRevPackDoc')?.addEventListener('click', openRevPackPdfModal);
  document.getElementById('btnRevPackHome')?.addEventListener('click', openRevPackPdfModal);
  document.getElementById('mobilePasteFab')?.addEventListener('click', handleMobileClipboardPaste);

  // Bind Mobile Sheet Extra Row
  document.getElementById('navRevPackBtn')?.addEventListener('click', () => {
    _ctx.closeNavSheet?.();
    openRevPackPdfModal();
  });
  document.getElementById('navBlankPageBtn')?.addEventListener('click', () => {
    _ctx.closeNavSheet?.();
    openBlankTemplateModal();
  });
  document.getElementById('navAutoTrimBtn')?.addEventListener('click', async () => {
    _autoTrimEnabled = !_autoTrimEnabled;
    autoTrimBtn?.classList.toggle('active', _autoTrimEnabled);
    await putMetaV3('autoTrimEnabled', _autoTrimEnabled);
    showToast(_autoTrimEnabled ? 'Auto-Trim status bars ON' : 'Auto-Trim OFF');
  });
  document.getElementById('navEyeComfortBtn')?.addEventListener('click', cycleEyeComfort);

  // Bind Blank Template Picker Modal
  document.getElementById('blankTplClose')?.addEventListener('click', closeBlankTemplateModal);
  document.querySelectorAll('#blankTemplateModal .tplCard').forEach((card) => {
    card.addEventListener('click', async () => {
      const tpl = card.dataset.tpl || '';
      closeBlankTemplateModal();
      await _ctx.insertBlankTemplatePage?.(tpl);
    });
  });

  // Bind Share Intake Modal
  document.getElementById('shareImportClose')?.addEventListener('click', closeShareImportModal);
  document.getElementById('shareImportCancel')?.addEventListener('click', async () => {
    await clearPendingShares();
    _pendingShares = [];
    closeShareImportModal();
  });
  document.getElementById('shareImportConfirm')?.addEventListener('click', confirmShareImport);

  // Bind Revision Pack PDF Modal
  document.getElementById('revPdfClose')?.addEventListener('click', closeRevPackPdfModal);
  document.getElementById('revPdfCancel')?.addEventListener('click', closeRevPackPdfModal);
  document.getElementById('revPdfScope')?.addEventListener('change', refreshRevPdfCount);
  document.getElementById('revPdfExportBtn')?.addEventListener('click', generateRevisionPackPDF);
  document.querySelectorAll('#revPdfFilterChips .revChip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#revPdfFilterChips .revChip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      _revPdfFilter = chip.dataset.rfilter || 'weak';
      refreshRevPdfCount();
    });
  });

  // Bind Sprint Deck / Viewer Controls
  document.getElementById('rvNightBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    applySelectiveNightInvert(!_nightInvertSelective);
    showToast(_nightInvertSelective ? 'Selective Night Invert ON (ink stays true color)' : 'Night Invert OFF');
  });
  document.getElementById('rvWeakToggleBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _rvWeakMode = !_rvWeakMode;
    showToast(_rvWeakMode ? 'Smart Weak-First Queue ON' : 'Normal page order');
    _ctx.rebuildViewerQueue?.();
  });
  document.getElementById('rvSplitZoomBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const state = _ctx?.getViewerState?.();
    if (!state || !state.open) return;
    _rvSplitMode = (_rvSplitMode + 1) % 3;
    const rec = state.slidesMap.get(state.pages[state.index]?.pg.id);
    applySplitZoomTransform(rec);
    showToast(['Full 16:9 View', 'Split Zoom: Left Half', 'Split Zoom: Right Half'][_rvSplitMode]);
  });
  document.getElementById('rvFilmstripBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    _rvFilmstripOpen = !_rvFilmstripOpen;
    const strip = document.getElementById('rvFilmstrip');
    if (strip) strip.hidden = !_rvFilmstripOpen;
    document.getElementById('rvFilmstripBtn')?.classList.toggle('active', _rvFilmstripOpen);
    const state = _ctx?.getViewerState?.();
    if (_rvFilmstripOpen && state?.open) renderFilmstrip(state.pages, state.index);
  });
  document.querySelectorAll('.rvConfBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      rateActiveViewerConfidence(Number(btn.dataset.conf));
    });
  });

  // Keyboard shortcuts inside Sprint Deck: 1=Forgot, 2=Shaky, 3=Mastered, M=Curtain tool in editor
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) return;
    const state = _ctx?.getViewerState?.();
    if (state && state.open) {
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        rateActiveViewerConfidence(Number(e.key));
      } else if (e.key === 'n' || e.key === 'N') {
        applySelectiveNightInvert(!_nightInvertSelective);
      } else if (e.key === 'w' || e.key === 'W') {
        _rvWeakMode = !_rvWeakMode;
        _ctx.rebuildViewerQueue?.();
      }
      return;
    }
    if ((e.key === 'm' || e.key === 'M') && _ctx?.getCurrentDoc?.()) {
      _ctx.selectTool?.('curtain');
      showToast('Solution Curtain tool active — drag over answer');
    }
  });

  // Swipe-Down to Close & Tap-Edge Prev/Next inside Fullscreen Viewer
  const rvVp = document.getElementById('rvViewport');
  if (rvVp) {
    let startX = 0, startY = 0, startTime = 0, tracking = false;
    rvVp.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { tracking = false; return; }
      const st = _ctx?.getViewerState?.();
      if (!st || !st.open || st.scale > 1.05) { tracking = false; return; }
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTime = Date.now();
      tracking = true;
    }, { passive: true });
    rvVp.addEventListener('touchend', (e) => {
      if (!tracking || e.changedTouches.length === 0) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      const dt = Date.now() - startTime;
      // Axis-locked Swipe-Down to close
      if (dy > 95 && Math.abs(dy) > Math.abs(dx) * 1.6 && dt < 520) {
        haptic(8);
        _ctx?.closeRevisionViewer?.();
        return;
      }
      // Subtle Tap-Edge navigation (outer 16% on left/right)
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 280) {
        const st = _ctx?.getViewerState?.();
        if (!st || !st.open || st.scale > 1.05) return;
        const vw = window.innerWidth || 1;
        if (startX < vw * 0.16 && st.index > 0) {
          _ctx?.goToViewerIndex?.(st.index - 1, true);
        } else if (startX > vw * 0.84 && st.index < st.pages.length - 1) {
          _ctx?.goToViewerIndex?.(st.index + 1, true);
        }
      }
    }, { passive: true });
  }

  // visualViewport stability so virtual keyboards never overlap or shift floating toolbars
  if (window.visualViewport) {
    const onVV = () => {
      const kbOffset = Math.max(0, window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop);
      document.documentElement.style.setProperty('--kb-offset', `${Math.round(kbOffset)}px`);
      document.body.classList.toggle('kb-open', kbOffset > 120);
    };
    window.visualViewport.addEventListener('resize', onVV, { passive: true });
    window.visualViewport.addEventListener('scroll', onVV, { passive: true });
  }

  // Check incoming Android Share Target screenshots
  setTimeout(() => checkPendingShareTarget().catch(() => {}), 350);
}
