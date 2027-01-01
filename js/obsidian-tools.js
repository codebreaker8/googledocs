'use strict';

import { icon } from './icons.js';
import { putPageMeta } from './storage.js';

let _ctx = null;
let _palItems = [];
let _palIdx = 0;
let _pageNoteMode = 'split'; // 'edit' | 'split' | 'preview'
let _pageNoteSaveTimer = null;
let _boundPageKey = '';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fuzzyScore(text, query) {
  if (!query) return 1;
  const t = String(text || '').toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 1;
  if (t === q) return 120;
  if (t.startsWith(q)) return 90;
  const sub = t.indexOf(q);
  if (sub >= 0) return 60 - Math.min(20, sub);
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      streak++;
      score += 2 + streak;
      qi++;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : 0;
}

// ---------- Safe Markdown + Cached KaTeX Renderer for Per-Page Notes ----------

function renderLatex(tex, displayMode = false) {
  const clean = String(tex || '').trim();
  if (!clean) return '';
  if (window.katex && typeof window.katex.renderToString === 'function') {
    try {
      return window.katex.renderToString(clean, {
        displayMode,
        throwOnError: false,
        strict: false,
      });
    } catch (_) {}
  }
  return displayMode
    ? `<pre class="obsMathFallback">${escapeHtml(clean)}</pre>`
    : `<code class="obsMathFallback">$${escapeHtml(clean)}$</code>`;
}

function renderInlineMarkdown(raw) {
  const mathSlots = [];
  const withPlaceholders = String(raw || '').replace(/(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$(?!\$)/g, (_m, tex) => {
    const idx = mathSlots.push(renderLatex(tex, false)) - 1;
    return `\u0000MATH${idx}\u0000`;
  });

  let s = escapeHtml(withPlaceholders);
  s = s.replace(/`([^`]+)`/g, '<code class="obsInlineCode">$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  s = s.replace(/==([^=]+)==/g, '<mark class="obsMark">$1</mark>');
  s = s.replace(/\u0000MATH(\d+)\u0000/g, (_m, i) => mathSlots[Number(i)] || '');
  return s;
}

export function renderPageNoteMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 1 && !lines[0].trim()) {
    return '<div class="pnEmptyPreview">Write key formulas, concepts, or shortcuts for this page…</div>';
  }
  const out = [];
  let inList = false;
  let inMath = false;
  let mathBuf = [];

  const closeList = () => {
    if (inList) { out.push('</ul>'); inList = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith('$$')) {
      closeList();
      if (inMath) {
        out.push(`<div class="obsMathBlock">${renderLatex(mathBuf.join('\n'), true)}</div>`);
        mathBuf = [];
        inMath = false;
      } else {
        const single = line.trim().match(/^\$\$(.+)\$\$$/);
        if (single) {
          out.push(`<div class="obsMathBlock">${renderLatex(single[1], true)}</div>`);
        } else {
          inMath = true;
        }
      }
      continue;
    }
    if (inMath) { mathBuf.push(line); continue; }

    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      closeList();
      const lvl = h[1].length;
      out.push(`<h${lvl}>${renderInlineMarkdown(h[2])}</h${lvl}>`);
      continue;
    }

    const chk = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (chk) {
      if (!inList) { out.push('<ul class="obsList">'); inList = true; }
      const checked = chk[1].toLowerCase() === 'x';
      out.push(`<li class="obsTask${checked ? ' done' : ''}"><span class="obsTaskBox">${checked ? '☑' : '☐'}</span><span>${renderInlineMarkdown(chk[2])}</span></li>`);
      continue;
    }

    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) { out.push('<ul class="obsList">'); inList = true; }
      out.push(`<li>${renderInlineMarkdown(li[1])}</li>`);
      continue;
    }

    const bq = line.match(/^>\s?(.*)$/);
    if (bq) {
      closeList();
      out.push(`<blockquote class="obsCallout">${renderInlineMarkdown(bq[1])}</blockquote>`);
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }

    closeList();
    out.push(`<p>${renderInlineMarkdown(line)}</p>`);
  }
  closeList();
  if (inMath && mathBuf.length) {
    out.push(`<div class="obsMathBlock">${renderLatex(mathBuf.join('\n'), true)}</div>`);
  }
  return out.join('\n');
}

// ---------- Per-Page Note & Split Note Controller ----------

export function getActivePageNoteState() {
  const doc = _ctx?.getCurrentDoc?.();
  const pid = _ctx?.getActivePageId?.();
  if (!doc || !pid) return null;
  const idx = (doc.pages || []).findIndex((p) => p.id === pid);
  if (idx < 0) return null;
  return { doc, pg: doc.pages[idx], pageNum: idx + 1 };
}

export function loadActivePageNote() {
  const titleEl = document.getElementById('pageNoteTitle');
  const ta = document.getElementById('pageNoteTextarea');
  const prev = document.getElementById('pageNotePreview');
  const hint = document.getElementById('pageNoteSaveHint');
  const st = getActivePageNoteState();
  if (!ta || !prev) return;

  if (!st) {
    _boundPageKey = '';
    if (titleEl) titleEl.textContent = 'Page Note';
    ta.value = '';
    ta.disabled = true;
    prev.innerHTML = '<div class="pnEmptyPreview">Open a document page to take notes.</div>';
    if (hint) hint.textContent = '';
    return;
  }

  _boundPageKey = `${st.doc.id}::${st.pg.id}`;
  if (titleEl) titleEl.textContent = `${st.doc.name || 'Doc'} · Page ${st.pageNum}`;
  ta.disabled = false;
  ta.value = st.pg.note || '';
  prev.innerHTML = renderPageNoteMarkdown(ta.value);
  if (hint) hint.textContent = 'Synced per page';
}

function scheduleSavePageNote() {
  const ta = document.getElementById('pageNoteTextarea');
  const hint = document.getElementById('pageNoteSaveHint');
  const st = getActivePageNoteState();
  if (!ta || !st) return;

  const key = `${st.doc.id}::${st.pg.id}`;
  if (key !== _boundPageKey) return;

  st.pg.note = ta.value;
  st.pg.updatedAt = Date.now();
  if (hint) hint.textContent = 'Saving…';

  clearTimeout(_pageNoteSaveTimer);
  _pageNoteSaveTimer = setTimeout(() => {
    putPageMeta(st.doc.id, st.pg).catch(() => {});
    _ctx?.pushPageMeta?.(st.doc.id, st.pg);
    if (hint) hint.textContent = 'Saved';
  }, 350);
}

function setPageNoteMode(mode) {
  _pageNoteMode = ['edit', 'split', 'preview'].includes(mode) ? mode : 'split';
  const body = document.getElementById('pageNoteBody');
  if (body) {
    body.classList.remove('mode-edit', 'mode-split', 'mode-preview');
    body.classList.add(`mode-${_pageNoteMode}`);
  }
  document.querySelectorAll('#splitNotePane .pnModeBtn').forEach((b) => {
    b.classList.toggle('active', b.dataset.pnmode === _pageNoteMode);
  });
}

function insertSymbolOrFormat(token) {
  const ta = document.getElementById('pageNoteTextarea');
  if (!ta || ta.disabled) return;
  const s = ta.selectionStart ?? ta.value.length;
  const e = ta.selectionEnd ?? ta.value.length;
  const sel = ta.value.slice(s, e);
  if (token === 'bold') {
    ta.setRangeText(sel ? `**${sel}**` : '**bold**', s, e, 'end');
  } else if (token === 'math') {
    ta.setRangeText(sel ? `$${sel}$` : '$x^2$', s, e, 'end');
  } else if (token === 'check') {
    ta.setRangeText(`\n- [ ] ${sel}`, s, e, 'end');
  } else {
    ta.setRangeText(token, s, e, 'end');
  }
  ta.focus();
  const prev = document.getElementById('pageNotePreview');
  if (prev) prev.innerHTML = renderPageNoteMarkdown(ta.value);
  scheduleSavePageNote();
}

function bindPageNoteEditor() {
  const ta = document.getElementById('pageNoteTextarea');
  const prev = document.getElementById('pageNotePreview');
  if (ta) {
    ta.addEventListener('input', () => {
      if (prev) prev.innerHTML = renderPageNoteMarkdown(ta.value);
      scheduleSavePageNote();
    });
    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        insertSymbolOrFormat('bold');
      }
    });
  }
  document.querySelectorAll('#splitNotePane .pnModeBtn').forEach((b) => {
    b.addEventListener('click', () => setPageNoteMode(b.dataset.pnmode));
  });
  document.querySelectorAll('#splitNotePane [data-pnsym]').forEach((b) => {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => insertSymbolOrFormat(b.dataset.pnsym));
  });
  setPageNoteMode(_pageNoteMode);
}

// ---------- Command Palette (Ctrl + K) ----------

function buildPaletteItems(query) {
  const q = String(query || '').trim();
  const items = [];

  const addAction = (group, label, sub, shortcut, iconName, run) => {
    const score = q ? Math.max(fuzzyScore(label, q), fuzzyScore(sub, q) * 0.7) : 1;
    if (score > 0) items.push({ group, label, sub, shortcut, iconName, score, run });
  };

  addAction('Commands', 'New Document', 'Create a fresh document', '', 'filePlus', () => {
    closeCommandPalette();
    _ctx?.newDocument?.();
  });
  addAction('Commands', 'New Folder', 'Create a workspace folder', '', 'folderPlus', () => {
    closeCommandPalette();
    _ctx?.newFolder?.();
  });
  addAction('Commands', 'Toggle Page Note / Split Note', 'Side-by-side per-page notes (55/45)', 'Ctrl+\\', 'splitPane', () => {
    closeCommandPalette();
    _ctx?.toggleSplitWorkspace?.();
  });
  addAction('Commands', 'Toggle Slide-Out Rough Sheet', 'Eduniti dark dotted scratchpad', 'S', 'roughSheet', () => {
    closeCommandPalette();
    _ctx?.toggleScratchpad?.();
  });
  addAction('Commands', 'Toggle Question Timer', 'Per-page stopwatch / countdown pill', 'Alt+T', 'timer', () => {
    closeCommandPalette();
    _ctx?.togglePageTimer?.();
  });
  addAction('Commands', 'Toggle Floating Tools Dock', 'Show or hide drawing tools', '', 'tools', () => {
    closeCommandPalette();
    _ctx?.toggleToolsDock?.();
  });
  addAction('Commands', 'Toggle Stylus Lock (Palm Rejection)', 'Ignore finger drawing, keep 2-finger pinch/pan', '', 'stylus', () => {
    closeCommandPalette();
    _ctx?.togglePalmRejection?.();
  });
  addAction('Commands', 'Toggle Zen Reader Mode', 'Distraction-free full reading view', 'Alt+R', 'zen', () => {
    closeCommandPalette();
    _ctx?.toggleZenMode?.();
  });
  addAction('Commands', 'Toggle Flip / Scroll Layout', 'Switch Single-Page Flip vs Continuous Scroll', '', 'scrollView', () => {
    closeCommandPalette();
    _ctx?.toggleViewLayout?.();
  });
  addAction('Commands', 'Cloze Tape (Solution Mask)', 'Draw labeled hide/reveal tapes on page', 'X', 'curtain', () => {
    closeCommandPalette();
    _ctx?.selectClozeTool?.();
  });
  addAction('Commands', 'Reveal / Hide All Cloze Tapes', 'Toggle all tapes on current page', '', 'eye', () => {
    closeCommandPalette();
    _ctx?.toggleAllClozeTapes?.();
  });
  addAction('Commands', 'Clear Persistent Laser', 'Wipe overlay laser strokes on current page', 'Shift+K', 'laser', () => {
    closeCommandPalette();
    _ctx?.clearOverlayLaser?.();
  });
  addAction('Commands', 'Revision Pack PDF Export', 'Export Starred or All Pages to PDF', '', 'pdfPack', () => {
    closeCommandPalette();
    _ctx?.openRevPackPdf?.();
  });
  addAction('Commands', 'Open Theme Studio', 'Switch between 8 studio themes', '', 'palette', () => {
    closeCommandPalette();
    _ctx?.openThemeStudio?.();
  });

  for (const d of _ctx?.getDocuments?.() || []) {
    const pc = (d.pages || []).length;
    addAction('Documents', d.name || 'Untitled', `${pc} page${pc !== 1 ? 's' : ''}`, '', 'file', () => {
      closeCommandPalette();
      _ctx?.openDocument?.(d.id);
    });
  }

  for (const f of _ctx?.getFolders?.() || []) {
    addAction('Folders', f.name || 'Folder', 'Folder', '', 'folder', () => {
      closeCommandPalette();
      _ctx?.openFolder?.(f.id);
    });
  }

  for (const t of _ctx?.getThemes?.() || []) {
    addAction('Themes', `Theme: ${t.name}`, t.desc, '', 'palette', () => {
      closeCommandPalette();
      _ctx?.applyTheme?.(t.id);
    });
  }

  if (q) items.sort((a, b) => b.score - a.score);
  return items.slice(0, 30);
}

export function openCommandPalette() {
  const modal = document.getElementById('obsidianPaletteModal');
  const input = document.getElementById('obsPaletteInput');
  if (!modal || !input) return;
  input.value = '';
  _palIdx = 0;
  renderPaletteResults('');
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  setTimeout(() => input.focus(), 20);
}

export function closeCommandPalette() {
  const modal = document.getElementById('obsidianPaletteModal');
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
}

function toggleCommandPalette() {
  const modal = document.getElementById('obsidianPaletteModal');
  if (modal?.classList.contains('open')) closeCommandPalette();
  else openCommandPalette();
}

function renderPaletteResults(query) {
  const list = document.getElementById('obsPaletteList');
  if (!list) return;
  _palItems = buildPaletteItems(query);
  if (_palIdx >= _palItems.length) _palIdx = 0;
  list.innerHTML = '';

  if (_palItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'obsPaletteEmpty';
    empty.textContent = `No matches for "${query}"`;
    list.appendChild(empty);
    return;
  }

  let lastGroup = '';
  _palItems.forEach((item, i) => {
    if (!query.trim() && item.group !== lastGroup) {
      lastGroup = item.group;
      const gEl = document.createElement('div');
      gEl.className = 'obsPaletteGroup';
      gEl.textContent = lastGroup;
      list.appendChild(gEl);
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'obsPaletteRow' + (i === _palIdx ? ' active' : '');
    row.dataset.pidx = String(i);
    row.innerHTML = `
      <span class="obsPaletteRowIc">${icon(item.iconName, 'ic-sm')}</span>
      <span class="obsPaletteRowText">
        <span class="obsPaletteRowTitle">${escapeHtml(item.label)}</span>
        ${item.sub ? `<span class="obsPaletteRowSub">${escapeHtml(item.sub)}</span>` : ''}
      </span>
      ${item.shortcut ? `<kbd class="obsKbdHint">${escapeHtml(item.shortcut)}</kbd>` : ''}
    `;
    row.onmouseenter = () => {
      _palIdx = i;
      updatePaletteActiveHighlight();
    };
    row.onclick = () => item.run();
    list.appendChild(row);
  });
}

function updatePaletteActiveHighlight() {
  document.querySelectorAll('#obsPaletteList .obsPaletteRow').forEach((el) => {
    const isAct = Number(el.dataset.pidx) === _palIdx;
    el.classList.toggle('active', isAct);
    if (isAct && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  });
}

export async function initObsidianTools(ctx) {
  _ctx = ctx;

  ['homeCmdBtn', 'folderCmdBtn', 'docCmdBtn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML = icon('command');
      el.addEventListener('click', toggleCommandPalette);
    }
  });
  const palIc = document.getElementById('obsPaletteIcon');
  if (palIc) palIc.innerHTML = icon('search', 'ic-sm');

  const palModal = document.getElementById('obsidianPaletteModal');
  const palInput = document.getElementById('obsPaletteInput');
  palModal?.addEventListener('click', (e) => {
    if (e.target === palModal) closeCommandPalette();
  });
  palInput?.addEventListener('input', () => {
    _palIdx = 0;
    renderPaletteResults(palInput.value);
  });
  palInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeCommandPalette(); return; }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (_palItems.length > 0) {
        _palIdx = (_palIdx + 1) % _palItems.length;
        updatePaletteActiveHighlight();
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (_palItems.length > 0) {
        _palIdx = (_palIdx - 1 + _palItems.length) % _palItems.length;
        updatePaletteActiveHighlight();
      }
      return;
    }
    if (e.key === 'Enter' && _palItems[_palIdx]) {
      e.preventDefault();
      _palItems[_palIdx].run();
    }
  });

  bindPageNoteEditor();

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      toggleCommandPalette();
    }
  });
}
