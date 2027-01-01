'use strict';

import { icon } from './icons.js';
import { showToast } from './ui-modals.js';
import { getMetaV3, putMetaV3 } from './db-sync.js';

const STORAGE_KEY = 'obsidian_notes_v1';

const NOTE_TEMPLATES = {
  daily: (dateStr) => `# ${dateStr}\n\n> [!NOTE] Focus for Today\n> Write down your top 3 priorities here.\n\n## Tasks\n- [ ] Review saved screenshots\n- [ ] Clean up key notes\n- [ ] Update linked formulas\n\n## Quick Log\n- \n\n#daily`,
  formula: () => `# Formula Sheet\n\n> [!IMPORTANT] Core Principle\n> State the law or identity clearly.\n\n## Equations\n| Quantity | Formula | Units / Condition |\n| --- | --- | --- |\n| Example | \`F = ma\` | SI |\n\n## Traps to Avoid\n- Check sign conventions\n- \n\n#formula`,
  mistake: () => `# Mistake Analysis\n\n> [!WARNING] What Went Wrong\n> Briefly describe the misstep so it never repeats.\n\n- **Source:** [[Document Name]]\n- **Type:** Conceptual / Calculation / Reading\n- **Fix:** \n\n## Checklist\n- [ ] Re-solved cleanly without peeking\n\n#mistake`,
  chapter: () => `# Chapter Summary\n\n## Key Concepts\n- \n\n## Must-Remember Links\n- \n\n## Open Questions\n- [ ] \n\n#summary`,
};

let _ctx = null;
let _notes = [];
let _activeNoteId = null;
let _activeTagFilter = '';
let _noteSearchQuery = '';
let _editorMode = 'split'; // 'edit' | 'split' | 'preview'
let _saveTimer = null;

// Command Palette state
let _palItems = [];
let _palIdx = 0;

// Wikilink autocomplete state
let _suggestItems = [];
let _suggestIdx = 0;
let _suggestStartPos = -1;

// Graph View state
let _graphRaf = null;
let _graphNodes = [];
let _graphEdges = [];
let _graphFilters = { folder: true, doc: true, note: true, tag: true };
let _graphCam = { x: 0, y: 0, zoom: 1 };
let _graphHoverNode = null;
let _graphDragNode = null;
let _graphPanning = false;
let _graphPanStart = { x: 0, y: 0, cx: 0, cy: 0 };
let _graphPointerMoved = false;

function uid() {
  return 'n_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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
  // Ordered subsequence match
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

// ---------- Persistence ----------

async function loadNotes() {
  try {
    const saved = await getMetaV3(STORAGE_KEY);
    if (Array.isArray(saved) && saved.length > 0) {
      _notes = saved;
      return;
    }
  } catch (_) {}
  _notes = [
    {
      id: uid(),
      title: 'Welcome to Vault Notes',
      content: `# Welcome to Vault Notes\n\nWrite fast Markdown notes linked directly to your documents, screenshots, and folders.\n\n> [!TIP] Quick Shortcuts\n> - Press **Ctrl+K** anywhere for the **Command Palette**\n> - Type \`[[\` to link any note or document\n> - Use \`#tags\` to organize and explore your **Knowledge Graph**\n\n## Try These\n- [ ] Open the **Knowledge Graph** to see connections\n- [ ] Create today's **Daily Note**\n- [x] Enjoy distraction-free reading\n\n#welcome #guide`,
      pinned: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ];
  await persistNotes();
}

async function persistNotes() {
  try {
    await putMetaV3(STORAGE_KEY, _notes);
  } catch (_) {}
}

function scheduleSave() {
  const hint = document.getElementById('obsSaveHint');
  if (hint) hint.textContent = 'Saving…';
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(async () => {
    await persistNotes();
    if (hint) hint.textContent = 'Saved locally';
  }, 220);
}

// ---------- Link & Tag Extraction ----------

function extractWikilinks(text) {
  const out = [];
  const seen = new Set();
  const re = /\[\[([^\]\n|#]+)(?:[|#][^\]\n]*)?\]\]/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const target = m[1].trim();
    if (target && !seen.has(target.toLowerCase())) {
      seen.add(target.toLowerCase());
      out.push(target);
    }
  }
  return out;
}

function extractTags(text) {
  const out = [];
  const seen = new Set();
  const cleaned = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  const re = /(^|[\s(])#([a-zA-Z][a-zA-Z0-9_-]{0,32})\b/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    const tag = m[2].toLowerCase();
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

function getAllVaultTags() {
  const counts = new Map();
  for (const n of _notes) {
    for (const tag of extractTags(n.content)) {
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function resolveWikilinkTarget(targetName) {
  const raw = String(targetName || '').trim();
  const lower = raw.toLowerCase();
  if (!lower) return null;
  // Support [[Doc Name - Page N]] or [[Doc Name - pN]]
  const pageMatch = raw.match(/^(.+?)\s*[-–—]\s*(?:page\s*|p\.?\s*)(\d+)$/i);
  if (pageMatch) {
    const docNameLower = pageMatch[1].trim().toLowerCase();
    const pageNum = Math.max(1, parseInt(pageMatch[2], 10));
    const docs = _ctx?.getDocuments?.() || [];
    const doc = docs.find((d) => (d.name || '').trim().toLowerCase() === docNameLower);
    if (doc) {
      const idx = Math.min((doc.pages || []).length - 1, pageNum - 1);
      if (idx >= 0) return { type: 'page', item: doc, pageIdx: idx, pageNum: idx + 1 };
    }
  }
  const note = _notes.find((n) => (n.title || '').trim().toLowerCase() === lower);
  if (note) return { type: 'note', item: note };
  const docs = _ctx?.getDocuments?.() || [];
  const doc = docs.find((d) => (d.name || '').trim().toLowerCase() === lower);
  if (doc) return { type: 'doc', item: doc };
  const folders = _ctx?.getFolders?.() || [];
  const folder = folders.find((f) => (f.name || '').trim().toLowerCase() === lower);
  if (folder) return { type: 'folder', item: folder };
  return null;
}

export function getBacklinksForDocPage(docName, pageNum) {
  const dLower = String(docName || '').trim().toLowerCase();
  if (!dLower) return [];
  const pageTarget = `${dLower} - page ${pageNum}`;
  const results = [];
  for (const n of _notes) {
    const links = extractWikilinks(n.content);
    const hit = links.some((l) => {
      const ll = l.toLowerCase();
      return ll === dLower || ll === pageTarget || ll === `${dLower} - p${pageNum}`;
    });
    if (hit) results.push(n);
  }
  return results;
}

export function getBacklinksForTitle(title) {
  const lower = String(title || '').trim().toLowerCase();
  if (!lower) return [];
  const results = [];
  for (const n of _notes) {
    if (n.id === _activeNoteId) continue;
    const links = extractWikilinks(n.content);
    if (links.some((l) => l.toLowerCase() === lower)) {
      results.push(n);
    }
  }
  return results;
}

export function getVaultMainElement() {
  return document.querySelector('#obsidianVaultModal .obsVaultMain');
}

export function restoreVaultMainElement() {
  const shell = document.querySelector('#obsidianVaultModal .obsVaultShell');
  const main = document.querySelector('.obsVaultMain');
  if (shell && main && main.parentElement !== shell) {
    shell.appendChild(main);
  }
}

export function prepareVaultForSplit(noteId = null) {
  if (noteId) {
    _activeNoteId = noteId;
  } else if (!_activeNoteId && _notes.length > 0) {
    _activeNoteId = _notes[0].id;
  }
  renderVaultSidebar();
  loadActiveNoteIntoEditor();
  return _activeNoteId;
}

// ---------- Safe Custom Markdown Renderer (HTML escaped first) ----------

function renderLatex(tex, displayMode = false) {
  const clean = String(tex || '').trim();
  if (!clean) return '';
  if (window.katex && typeof window.katex.renderToString === 'function') {
    try {
      return window.katex.renderToString(clean, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
      });
    } catch (_) {}
  }
  return displayMode
    ? `<pre class="obsCodeBlock obsLatexFallback"><code>${escapeHtml(clean)}</code></pre>`
    : `<code class="obsInlineCode obsLatexFallback">${escapeHtml(clean)}</code>`;
}

function renderInlineMarkdown(raw) {
  // Protect inline code & inline LaTeX ($...$) before escaping HTML
  const tokens = [];
  let src = String(raw || '');
  src = src.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = tokens.length;
    tokens.push(`<code class="obsInlineCode">${escapeHtml(code)}</code>`);
    return `\u0000TOK${idx}\u0000`;
  });
  src = src.replace(/(?<!\\)\$([^$\n]+?)\$/g, (_, tex) => {
    const idx = tokens.length;
    tokens.push(renderLatex(tex, false));
    return `\u0000TOK${idx}\u0000`;
  });

  let s = escapeHtml(src);
  // Wikilinks [[Target]] or [[Doc - Page N]] or [[Target|Alias]]
  s = s.replace(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g, (_, tgt, alias) => {
    const cleanTarget = tgt.trim();
    const label = (alias || tgt).trim();
    const resolved = resolveWikilinkTarget(cleanTarget);
    const cls = resolved ? 'obsWikiLink' : 'obsWikiLink unresolved';
    const iconHint = resolved?.type === 'page' ? '§ ' : resolved?.type === 'doc' ? '📄 ' : resolved?.type === 'folder' ? '📁 ' : '';
    return `<button type="button" class="${cls}" data-wikilink="${cleanTarget}">${iconHint}${label}</button>`;
  });
  // Bold / Italic / Strike
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  s = s.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  // Clickable #tags
  s = s.replace(/(^|[\s(])#([a-zA-Z][a-zA-Z0-9_-]{0,32})\b/g, '$1<button type="button" class="obsTagChip" data-tag="$2">#$2</button>');
  // Restore protected code & LaTeX tokens
  s = s.replace(/\u0000TOK(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
  return s;
}

function renderMarkdownToHtml(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  let checkboxIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim();
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        buf.push(escapeHtml(lines[i]));
        i++;
      }
      i++; // skip closing fence
      out.push(`<pre class="obsCodeBlock"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code>${buf.join('\n')}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_]){3,}\s*$/.test(line)) {
      out.push('<hr class="obsHr"/>');
      i++;
      continue;
    }

    // Headings
    const hm = line.match(/^(#{1,4})\s+(.*)$/);
    if (hm) {
      const lvl = hm[1].length;
      out.push(`<h${lvl} class="obsH${lvl}">${renderInlineMarkdown(hm[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Fenced LaTeX block: $$ ... $$
    if (line.trim().startsWith('$$')) {
      const rest = line.trim().slice(2);
      if (rest.endsWith('$$') && rest.length > 2) {
        out.push(`<div class="obsMathBlock">${renderLatex(rest.slice(0, -2), true)}</div>`);
        i++;
        continue;
      }
      const mathBuf = rest ? [rest] : [];
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('$$')) {
        mathBuf.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        const last = lines[i].trim().slice(0, -2);
        if (last) mathBuf.push(last);
        i++;
      }
      out.push(`<div class="obsMathBlock">${renderLatex(mathBuf.join('\n'), true)}</div>`);
      continue;
    }

    // Obsidian Callout: > [!TYPE] Title (supports formula, mistake, important, tip, note, warning, caution, info)
    const cm = line.match(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO|FORMULA|MISTAKE)\]\s*(.*)$/i);
    if (cm) {
      const type = cm[1].toUpperCase();
      const iconMap = {
        FORMULA: '∑',
        MISTAKE: '!',
        IMPORTANT: '★',
        TIP: '◆',
        WARNING: '▲',
        CAUTION: '▲',
        NOTE: '·',
        INFO: 'i',
      };
      const title = cm[2].trim() || type.charAt(0) + type.slice(1).toLowerCase();
      const bodyLines = [];
      i++;
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        bodyLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const bodyHtml = bodyLines.map((l) => (l.trim() ? `<p>${renderInlineMarkdown(l)}</p>` : '')).join('');
      out.push(
        `<div class="obsCallout callout-${type.toLowerCase()}"><div class="obsCalloutTitle"><span class="obsCalloutGlyph">${iconMap[type] || '·'}</span>${escapeHtml(title)}</div><div class="obsCalloutBody">${bodyHtml}</div></div>`
      );
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="obsQuote">${qLines.map((l) => renderInlineMarkdown(l)).join('<br/>')}</blockquote>`);
      continue;
    }

    // Markdown Table
    if (/^\|.+\|$/.test(line.trim()) && i + 1 < lines.length && /^\|[\s:-]+(?:\|[\s:-]+)+\|$/.test(lines[i + 1].trim())) {
      const parseRow = (r) => r.trim().slice(1, -1).split('|').map((c) => renderInlineMarkdown(c.trim()));
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|.+\|$/.test(lines[i].trim())) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      out.push(
        `<div class="obsTableWrap"><table class="obsTable"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      );
      continue;
    }

    // Task checklist / Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const curLineIdx = i;
        const tm = lines[i].match(/^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/);
        if (tm) {
          const checked = tm[1].toLowerCase() === 'x';
          const cid = checkboxIdx++;
          items.push(
            `<li class="obsTaskItem${checked ? ' done' : ''}"><label><input type="checkbox" class="obsTaskCheck" data-line="${curLineIdx}" data-cid="${cid}"${checked ? ' checked' : ''}/><span>${renderInlineMarkdown(
              tm[2]
            )}</span></label></li>`
          );
        } else {
          items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        }
        i++;
      }
      out.push(`<ul class="obsList">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="obsList obsOl">${items.join('')}</ol>`);
      continue;
    }

    // Empty line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph (combine consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s|```|>\s?|\s*[-*+]\s+|\s*\d+\.\s+|\s*([-*_]){3,}\s*$|\|.+\|$)/.test(lines[i])
    ) {
      pLines.push(renderInlineMarkdown(lines[i]));
      i++;
    }
    out.push(`<p class="obsP">${pLines.join('<br/>')}</p>`);
  }

  return out.join('\n') || '<p class="obsEmptyPreview">Nothing to preview yet. Switch to Write or Split to start typing.</p>';
}

// ---------- Vault Notes UI ----------

function getActiveNote() {
  return _notes.find((n) => n.id === _activeNoteId) || null;
}

function createNote({ title = 'Untitled', content = '', pinned = false, open = true } = {}) {
  const note = {
    id: uid(),
    title: title.trim() || 'Untitled',
    content,
    pinned,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  _notes.unshift(note);
  persistNotes();
  if (open) {
    _activeNoteId = note.id;
    renderVaultSidebar();
    loadActiveNoteIntoEditor();
    setTimeout(() => {
      const shell = document.querySelector('.obsVaultShell');
      if (shell) shell.classList.add('mobile-editing');
      document.getElementById('obsNoteTitle')?.focus();
    }, 30);
  }
  return note;
}

export function openDailyNote() {
  const dateTitle = todayStr();
  let note = _notes.find((n) => (n.title || '').trim() === dateTitle);
  if (!note) {
    note = createNote({
      title: dateTitle,
      content: NOTE_TEMPLATES.daily(dateTitle),
      open: false,
    });
    showToast(`Created daily note ${dateTitle}`);
  }
  openVaultModal(note.id);
}

export function openVaultModal(noteId = null) {
  closeCommandPalette();
  closeGraphModal();
  _ctx?.onVaultModalOpened?.();
  restoreVaultMainElement();
  const modal = document.getElementById('obsidianVaultModal');
  if (!modal) return;

  if (noteId) {
    _activeNoteId = noteId;
  } else if (!_activeNoteId && _notes.length > 0) {
    _activeNoteId = _notes[0].id;
  }

  renderVaultSidebar();
  loadActiveNoteIntoEditor();

  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
}

export function closeVaultModal() {
  const modal = document.getElementById('obsidianVaultModal');
  if (!modal) return;
  hideLinkSuggest();
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  persistNotes();
}

function setEditorMode(mode) {
  _editorMode = ['edit', 'split', 'preview'].includes(mode) ? mode : 'split';
  const body = document.getElementById('obsEditorBody');
  if (body) {
    body.classList.remove('mode-edit', 'mode-split', 'mode-preview');
    body.classList.add(`mode-${_editorMode}`);
  }
  document.querySelectorAll('#obsidianVaultModal .obsModeBtn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === _editorMode);
  });
  if (_editorMode !== 'edit') renderActivePreview();
}

function renderVaultSidebar() {
  const tagBar = document.getElementById('obsTagBar');
  const listEl = document.getElementById('obsNoteList');
  if (!tagBar || !listEl) return;

  // Render #tag filter bar
  const tags = getAllVaultTags();
  tagBar.innerHTML = '';
  if (tags.length > 0) {
    if (_activeTagFilter) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'obsFilterTag active';
      clearBtn.textContent = `✕ #${_activeTagFilter}`;
      clearBtn.onclick = () => {
        _activeTagFilter = '';
        renderVaultSidebar();
      };
      tagBar.appendChild(clearBtn);
    }
    tags.slice(0, 12).forEach(([tag, count]) => {
      if (tag === _activeTagFilter) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'obsFilterTag';
      btn.textContent = `#${tag} ${count}`;
      btn.onclick = () => {
        _activeTagFilter = tag;
        renderVaultSidebar();
      };
      tagBar.appendChild(btn);
    });
  }

  // Filter & sort notes (pinned first, then recently updated)
  const q = _noteSearchQuery.trim().toLowerCase();
  const filtered = _notes
    .filter((n) => {
      if (_activeTagFilter) {
        const nTags = extractTags(n.content);
        if (!nTags.includes(_activeTagFilter)) return false;
      }
      if (!q) return true;
      return (n.title || '').toLowerCase().includes(q) || (n.content || '').toLowerCase().includes(q);
    })
    .sort((a, b) => {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

  listEl.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'obsSideEmpty';
    empty.textContent = q || _activeTagFilter ? 'No matching notes.' : 'No notes yet.';
    listEl.appendChild(empty);
    return;
  }

  for (const n of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'obsNoteItem' + (n.id === _activeNoteId ? ' active' : '');
    const snippet = String(n.content || '')
      .replace(/^#+\s*/gm, '')
      .replace(/\n+/g, ' ')
      .trim()
      .slice(0, 68);
    const linkCount = extractWikilinks(n.content).length;
    btn.innerHTML = `
      <span class="obsNoteItemTitle">${n.pinned ? `<span class="obsPinDot">${icon('pin', 'ic-xs')}</span>` : ''}${escapeHtml(n.title || 'Untitled')}</span>
      <span class="obsNoteItemMeta">${escapeHtml(snippet || 'Empty note')}${linkCount > 0 ? ` · ${linkCount} link${linkCount !== 1 ? 's' : ''}` : ''}</span>
    `;
    btn.onclick = () => {
      _activeNoteId = n.id;
      document.querySelector('.obsVaultShell')?.classList.add('mobile-editing');
      renderVaultSidebar();
      loadActiveNoteIntoEditor();
    };
    listEl.appendChild(btn);
  }
}

function loadActiveNoteIntoEditor() {
  const note = getActiveNote();
  const titleEl = document.getElementById('obsNoteTitle');
  const ta = document.getElementById('obsNoteTextarea');
  const pinBtn = document.getElementById('obsPinNoteBtn');
  const delBtn = document.getElementById('obsDeleteNoteBtn');
  if (!titleEl || !ta) return;

  if (!note) {
    titleEl.value = '';
    titleEl.disabled = true;
    ta.value = '';
    ta.disabled = true;
    if (pinBtn) pinBtn.disabled = true;
    if (delBtn) delBtn.disabled = true;
    renderActivePreview();
    return;
  }

  titleEl.disabled = false;
  ta.disabled = false;
  if (pinBtn) {
    pinBtn.disabled = false;
    pinBtn.classList.toggle('active', !!note.pinned);
  }
  if (delBtn) delBtn.disabled = false;

  titleEl.value = note.title || '';
  ta.value = note.content || '';
  renderActivePreview();
  updateNoteStats(note);
  renderBacklinksPanel(note);
}

function renderActivePreview() {
  const pane = document.getElementById('obsPreviewPane');
  const note = getActiveNote();
  if (!pane) return;
  if (!note) {
    pane.innerHTML = '<p class="obsEmptyPreview">Select or create a note to begin.</p>';
    return;
  }
  pane.innerHTML = renderMarkdownToHtml(note.content);

  // Wire clickable wikilinks
  pane.querySelectorAll('.obsWikiLink').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.wikilink || '';
      const resolved = resolveWikilinkTarget(target);
      if (resolved?.type === 'note') {
        _activeNoteId = resolved.item.id;
        renderVaultSidebar();
        loadActiveNoteIntoEditor();
      } else if (resolved?.type === 'page') {
        closeVaultModal();
        _ctx?.openDocPage?.(resolved.item.id, resolved.pageIdx);
      } else if (resolved?.type === 'doc') {
        closeVaultModal();
        _ctx?.openDocument?.(resolved.item.id);
      } else if (resolved?.type === 'folder') {
        closeVaultModal();
        _ctx?.openFolder?.(resolved.item.id);
      } else if (target) {
        createNote({ title: target, content: `# ${target}\n\nLinked from [[${note.title || 'Untitled'}]].\n` });
        showToast(`Created note "${target}"`);
      }
    });
  });

  // Wire clickable #tags
  pane.querySelectorAll('.obsTagChip').forEach((btn) => {
    btn.addEventListener('click', () => {
      _activeTagFilter = (btn.dataset.tag || '').toLowerCase();
      renderVaultSidebar();
      document.querySelector('.obsVaultShell')?.classList.remove('mobile-editing');
    });
  });

  // Wire interactive checkboxes (updates raw markdown line directly!)
  pane.querySelectorAll('.obsTaskCheck').forEach((cb) => {
    cb.addEventListener('change', () => {
      const lineIdx = Number(cb.dataset.line);
      const lines = String(note.content || '').replace(/\r\n/g, '\n').split('\n');
      if (Number.isInteger(lineIdx) && lines[lineIdx] != null) {
        lines[lineIdx] = cb.checked
          ? lines[lineIdx].replace(/\[[ ]\]/, '[x]')
          : lines[lineIdx].replace(/\[[xX]\]/, '[ ]');
        note.content = lines.join('\n');
        note.updatedAt = Date.now();
        const ta = document.getElementById('obsNoteTextarea');
        if (ta) ta.value = note.content;
        scheduleSave();
        renderActivePreview();
        updateNoteStats(note);
      }
    });
  });
}

function updateNoteStats(note) {
  const wordsEl = document.getElementById('obsWordCount');
  const readEl = document.getElementById('obsReadTime');
  const linksEl = document.getElementById('obsLinkStats');
  if (!note) return;
  const words = String(note.content || '').trim().split(/\s+/).filter(Boolean).length;
  const mins = words === 0 ? 0 : Math.max(1, Math.round(words / 200));
  const outCount = extractWikilinks(note.content).length;
  const backCount = getBacklinksForTitle(note.title).length;
  if (wordsEl) wordsEl.textContent = `${words} word${words !== 1 ? 's' : ''}`;
  if (readEl) readEl.textContent = `${mins} min read`;
  if (linksEl) linksEl.textContent = `${outCount} out · ${backCount} back`;
}

function renderBacklinksPanel(note) {
  const panel = document.getElementById('obsBacklinksPanel');
  if (!panel || !note) return;
  const backlinks = getBacklinksForTitle(note.title);
  const outgoing = extractWikilinks(note.content);
  if (backlinks.length === 0 && outgoing.length === 0) {
    panel.innerHTML = '';
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  panel.innerHTML = '';

  const row = document.createElement('div');
  row.className = 'obsLinksRow';

  if (backlinks.length > 0) {
    const lbl = document.createElement('span');
    lbl.className = 'obsLinksLabel';
    lbl.textContent = `Backlinks (${backlinks.length})`;
    row.appendChild(lbl);
    for (const bn of backlinks) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'obsLinkPill';
      b.textContent = bn.title || 'Untitled';
      b.onclick = () => {
        _activeNoteId = bn.id;
        renderVaultSidebar();
        loadActiveNoteIntoEditor();
      };
      row.appendChild(b);
    }
  }

  if (outgoing.length > 0) {
    const lbl = document.createElement('span');
    lbl.className = 'obsLinksLabel';
    lbl.textContent = `Links (${outgoing.length})`;
    row.appendChild(lbl);
    for (const target of outgoing) {
      const res = resolveWikilinkTarget(target);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'obsLinkPill' + (res ? '' : ' unresolved');
      b.textContent = (res?.type === 'doc' ? '📄 ' : '') + target;
      b.onclick = () => {
        if (res?.type === 'note') {
          _activeNoteId = res.item.id;
          renderVaultSidebar();
          loadActiveNoteIntoEditor();
        } else if (res?.type === 'page') {
          closeVaultModal();
          _ctx?.openDocPage?.(res.item.id, res.pageIdx);
        } else if (res?.type === 'doc') {
          closeVaultModal();
          _ctx?.openDocument?.(res.item.id);
        } else if (res?.type === 'folder') {
          closeVaultModal();
          _ctx?.openFolder?.(res.item.id);
        } else {
          createNote({ title: target, content: `# ${target}\n\nLinked from [[${note.title || 'Untitled'}]].\n` });
        }
      };
      row.appendChild(b);
    }
  }
  panel.appendChild(row);
}

// ---------- Wikilink Autocomplete Popover ----------

function getLinkCandidates(query) {
  const candidates = [];
  for (const n of _notes) {
    if (n.id === _activeNoteId) continue;
    const score = fuzzyScore(n.title, query);
    if (score > 0) candidates.push({ type: 'Note', label: n.title || 'Untitled', score });
  }
  for (const d of _ctx?.getDocuments?.() || []) {
    const score = fuzzyScore(d.name, query);
    if (score > 0) candidates.push({ type: 'Doc', label: d.name || 'Untitled', score });
    const pages = d.pages || [];
    for (let i = 0; i < Math.min(pages.length, 40); i++) {
      const label = `${d.name || 'Untitled'} - Page ${i + 1}`;
      const pScore = fuzzyScore(label, query);
      if (pScore > 0 && (query.length >= 2 || pages.length <= 6)) {
        candidates.push({ type: 'Page', label, score: pScore - 4 });
      }
    }
  }
  for (const [tag] of getAllVaultTags()) {
    const tScore = fuzzyScore(`#${tag}`, query);
    if (tScore > 0 && query.startsWith('#')) {
      candidates.push({ type: 'Tag', label: `#${tag}`, score: tScore });
    }
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 9);
}

function updateLinkSuggest() {
  const ta = document.getElementById('obsNoteTextarea');
  const box = document.getElementById('obsLinkSuggest');
  if (!ta || !box) return;
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  const m = before.match(/\[\[([^\]\n]*)$/);
  if (!m) {
    hideLinkSuggest();
    return;
  }
  _suggestStartPos = pos - m[1].length;
  _suggestItems = getLinkCandidates(m[1]);
  if (_suggestItems.length === 0) {
    hideLinkSuggest();
    return;
  }
  _suggestIdx = 0;
  renderLinkSuggest();
  box.hidden = false;
}

function renderLinkSuggest() {
  const box = document.getElementById('obsLinkSuggest');
  if (!box) return;
  box.innerHTML = '';
  _suggestItems.forEach((item, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'obsSuggestItem' + (i === _suggestIdx ? ' active' : '');
    btn.innerHTML = `<span class="obsSuggestType">${item.type}</span><span>${escapeHtml(item.label)}</span>`;
    btn.onmousedown = (e) => {
      e.preventDefault();
      acceptLinkSuggest(i);
    };
    box.appendChild(btn);
  });
}

function acceptLinkSuggest(idx) {
  const ta = document.getElementById('obsNoteTextarea');
  const item = _suggestItems[idx];
  const note = getActiveNote();
  if (!ta || !item || !note || _suggestStartPos < 0) return;
  const pos = ta.selectionStart;
  const after = ta.value.slice(pos);
  const alreadyClosed = after.startsWith(']]');
  const insert = item.label + (alreadyClosed ? '' : ']]');
  ta.value = ta.value.slice(0, _suggestStartPos) + insert + after;
  const caret = _suggestStartPos + insert.length + (alreadyClosed ? 2 : 0);
  ta.setSelectionRange(caret, caret);
  note.content = ta.value;
  note.updatedAt = Date.now();
  hideLinkSuggest();
  scheduleSave();
  renderActivePreview();
  updateNoteStats(note);
  renderBacklinksPanel(note);
  ta.focus();
}

function hideLinkSuggest() {
  const box = document.getElementById('obsLinkSuggest');
  if (box) box.hidden = true;
  _suggestItems = [];
  _suggestStartPos = -1;
}

// ---------- Markdown Formatting Bar ----------

function applyFormat(kind) {
  const ta = document.getElementById('obsNoteTextarea');
  const note = getActiveNote();
  if (!ta || !note || ta.disabled) return;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const sel = ta.value.slice(start, end);
  let insert = '';
  let caretOffset = 0;

  if (kind === 'bold') {
    insert = `**${sel || 'bold text'}**`;
    caretOffset = sel ? insert.length : 2;
  } else if (kind === 'italic') {
    insert = `*${sel || 'italic text'}*`;
    caretOffset = sel ? insert.length : 1;
  } else if (kind === 'heading') {
    insert = `\n## ${sel || 'Heading'}\n`;
    caretOffset = insert.length - 1;
  } else if (kind === 'code') {
    insert = `\`${sel || 'code'}\``;
    caretOffset = sel ? insert.length : 1;
  } else if (kind === 'check') {
    insert = `\n- [ ] ${sel || 'Task item'}`;
    caretOffset = insert.length;
  } else if (kind === 'callout') {
    insert = `\n> [!NOTE] Title\n> ${sel || 'Key insight here.'}\n`;
    caretOffset = insert.length;
  } else if (kind === 'wikilink') {
    insert = `[[${sel || ''}`;
    caretOffset = insert.length;
  } else if (kind === 'table') {
    insert = `\n| Concept | Detail |\n| --- | --- |\n| Item | Value |\n`;
    caretOffset = insert.length;
  } else if (kind === 'hr') {
    insert = `\n---\n`;
    caretOffset = insert.length;
  }

  ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
  ta.setSelectionRange(start + caretOffset, start + caretOffset);
  note.content = ta.value;
  note.updatedAt = Date.now();
  scheduleSave();
  renderActivePreview();
  updateNoteStats(note);
  renderBacklinksPanel(note);
  ta.focus();
  if (kind === 'wikilink') updateLinkSuggest();
}

function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFileName(name) {
  return String(name || 'note').replace(/[^a-zA-Z0-9_\- ]+/g, '').trim().replace(/\s+/g, '-') || 'note';
}

// ---------- Obsidian Command Palette (Ctrl+K) ----------

function buildPaletteItems(query) {
  const q = query.trim();
  const items = [];

  const addAction = (group, label, sub, shortcut, iconName, run) => {
    const score = Math.max(fuzzyScore(label, q), fuzzyScore(sub, q) * 0.6);
    if (score > 0) items.push({ group, label, sub, shortcut, iconName, run, score });
  };

  addAction('Commands', 'New Markdown Note', 'Create a fresh note in Vault', '', 'note', () => {
    closeCommandPalette();
    openVaultModal();
    createNote({ title: 'Untitled', content: '# Untitled\n\n' });
  });
  addAction('Commands', "Open Today's Daily Note", todayStr(), '', 'calendar', () => openDailyNote());
  addAction('Commands', 'Open Vault Notes', 'Browse Markdown notes & backlinks', 'Ctrl+Shift+O', 'note', () => openVaultModal());
  addAction('Commands', 'Open Knowledge Graph', 'Interactive map of notes, docs & tags', 'Ctrl+Shift+G', 'graph', () => openGraphModal());
  addAction('Commands', 'Open Theme Studio', 'Choose from 8 curated themes', '', 'palette', () => {
    closeCommandPalette();
    _ctx?.openThemeStudio?.();
  });
  addAction('Commands', 'New Document', 'Create an annotated document / screenshot deck', '', 'filePlus', () => {
    closeCommandPalette();
    _ctx?.newDocument?.();
  });
  addAction('Commands', 'New Folder', 'Organize documents into a folder', '', 'folderPlus', () => {
    closeCommandPalette();
    _ctx?.newFolder?.();
  });
  addAction('Commands', 'Revision Pack PDF', 'Export starred or tagged pages to PDF', '', 'pdfPack', () => {
    closeCommandPalette();
    _ctx?.openRevPackPdf?.();
  });
  addAction('Commands', 'Toggle Zen Reader Mode', 'Hide bars with auto-fade mini-pill', 'Alt+R', 'zen', () => {
    closeCommandPalette();
    _ctx?.toggleZenMode?.();
  });
  addAction('Commands', 'Toggle Split-Screen Workspace', 'Active Page (55%) + Vault Note (45%)', 'Ctrl+\\', 'splitPane', () => {
    closeCommandPalette();
    _ctx?.toggleSplitWorkspace?.();
  });
  addAction('Commands', 'Toggle Flip / Scroll Layout', 'Switch Single-Page Flip vs Continuous Scroll', '', 'scrollView', () => {
    closeCommandPalette();
    _ctx?.toggleViewLayout?.();
  });
  addAction('Commands', 'Toggle Palm Rejection (Stylus Only)', 'Reject touch strokes, route touch to pan/zoom', '', 'stylus', () => {
    closeCommandPalette();
    _ctx?.togglePalmRejection?.();
  });
  addAction('Commands', 'Cloze Tape (Image Occlusion)', 'Draw labeled hide/reveal tapes on page', 'X', 'curtain', () => {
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
  addAction('Commands', 'Floating Rough Scratchpad', 'Glassmorphism rough-work pad over any page', 'S', 'scratchpad', () => {
    closeCommandPalette();
    _ctx?.toggleScratchpad?.();
  });
  addAction('Commands', 'Start Smart Revision Deck', 'Opt-in Mistake & Revise SRS queue (Again/Good/Easy)', '', 'cards', () => {
    closeCommandPalette();
    _ctx?.openSrsDeck?.();
  });
  addAction('Commands', 'Page Info & Linked Mentions', 'View notes linking to this page', '', 'info', () => {
    closeCommandPalette();
    _ctx?.togglePageInfoDrawer?.();
  });

  // Notes
  for (const n of _notes) {
    addAction('Notes', n.title || 'Untitled', `${extractWikilinks(n.content).length} links`, '', 'note', () => {
      openVaultModal(n.id);
    });
  }

  // Documents
  for (const d of _ctx?.getDocuments?.() || []) {
    const pc = (d.pages || []).length;
    addAction('Documents', d.name || 'Untitled', `${pc} page${pc !== 1 ? 's' : ''}`, '', 'file', () => {
      closeCommandPalette();
      _ctx?.openDocument?.(d.id);
    });
  }

  // Folders
  for (const f of _ctx?.getFolders?.() || []) {
    addAction('Folders', f.name || 'Folder', 'Folder', '', 'folder', () => {
      closeCommandPalette();
      _ctx?.openFolder?.(f.id);
    });
  }

  // Themes (8 Studio Themes)
  for (const t of _ctx?.getThemes?.() || []) {
    addAction('Themes', `Theme: ${t.name}`, t.desc, '', 'palette', () => {
      closeCommandPalette();
      _ctx?.applyTheme?.(t.id);
    });
  }

  // Vault #tags
  for (const [tag, count] of getAllVaultTags()) {
    addAction('Tags', `#${tag}`, `${count} note${count !== 1 ? 's' : ''}`, '', 'link', () => {
      _activeTagFilter = tag;
      openVaultModal();
    });
  }

  if (q) {
    items.sort((a, b) => b.score - a.score);
  }
  return items.slice(0, 32);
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
    if (isAct && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  });
}

// ---------- Interactive Knowledge Graph (HTML5 Canvas Force Simulation) ----------

function buildGraphData() {
  const nodes = [];
  const edges = [];
  const nodeMap = new Map();

  const addNode = (id, type, label, payload, r) => {
    if (nodeMap.has(id)) return nodeMap.get(id);
    const angle = Math.random() * Math.PI * 2;
    const dist = 60 + Math.random() * 140;
    const n = {
      id,
      type,
      label,
      payload,
      r,
      x: Math.cos(angle) * dist,
      y: Math.sin(angle) * dist,
      vx: 0,
      vy: 0,
      degree: 0,
    };
    nodes.push(n);
    nodeMap.set(id, n);
    return n;
  };

  const addEdge = (a, b) => {
    if (!a || !b || a.id === b.id) return;
    const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    if (edges.some((e) => e.key === key)) return;
    edges.push({ key, a, b });
    a.degree++;
    b.degree++;
  };

  // Folders
  if (_graphFilters.folder) {
    for (const f of _ctx?.getFolders?.() || []) {
      addNode(`folder:${f.id}`, 'folder', f.name || 'Folder', f, 10);
    }
  }

  // Documents
  const docs = _ctx?.getDocuments?.() || [];
  if (_graphFilters.doc) {
    for (const d of docs) {
      const dn = addNode(`doc:${d.id}`, 'doc', d.name || 'Untitled', d, 7.5);
      if (_graphFilters.folder && d.folderId) {
        addEdge(nodeMap.get(`folder:${d.folderId}`), dn);
      }
      if (_graphFilters.tag) {
        const docTags = new Set();
        for (const p of d.pages || []) {
          if (p.tag) docTags.add(String(p.tag).toLowerCase());
        }
        docTags.forEach((tag) => {
          const tn = addNode(`tag:${tag}`, 'tag', `#${tag}`, tag, 4.5);
          addEdge(dn, tn);
        });
      }
    }
  }

  // Notes & [[wikilinks]]
  if (_graphFilters.note) {
    for (const n of _notes) {
      addNode(`note:${n.id}`, 'note', n.title || 'Untitled', n, 8);
    }
    for (const n of _notes) {
      const srcNode = nodeMap.get(`note:${n.id}`);
      for (const link of extractWikilinks(n.content)) {
        const res = resolveWikilinkTarget(link);
        if (!res) continue;
        const targetNode = nodeMap.get(`${res.type}:${res.item.id}`);
        if (targetNode) addEdge(srcNode, targetNode);
      }
      if (_graphFilters.tag) {
        for (const tag of extractTags(n.content)) {
          const tn = addNode(`tag:${tag}`, 'tag', `#${tag}`, tag, 4.5);
          addEdge(srcNode, tn);
        }
      }
    }
  }

  _graphNodes = nodes;
  _graphEdges = edges;

  const counts = document.getElementById('obsGraphCounts');
  if (counts) counts.textContent = `${nodes.length} nodes · ${edges.length} links`;
}

function getThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  return {
    bg: cs.getPropertyValue('--bg').trim() || '#0a0a0d',
    text: cs.getPropertyValue('--text').trim() || '#f5f7fb',
    dim: cs.getPropertyValue('--text-dim').trim() || '#737985',
    accent: cs.getPropertyValue('--accent').trim() || '#60a5fa',
    success: cs.getPropertyValue('--success').trim() || '#34d399',
    warning: cs.getPropertyValue('--warning').trim() || '#fbbf24',
    border: cs.getPropertyValue('--border-strong').trim() || 'rgba(255,255,255,0.2)',
  };
}

function tickAndDrawGraph() {
  const canvas = document.getElementById('obsGraphCanvas');
  if (!canvas || !document.getElementById('obsidianGraphModal')?.classList.contains('open')) {
    _graphRaf = null;
    return;
  }

  const wrap = canvas.parentElement;
  const cw = wrap?.clientWidth || 800;
  const ch = wrap?.clientHeight || 560;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }

  const nodes = _graphNodes;
  const edges = _graphEdges;

  // Physics: repulsion + center gravity + spring links
  const nLen = nodes.length;
  for (let i = 0; i < nLen; i++) {
    const a = nodes[i];
    if (a === _graphDragNode) continue;
    // Gentle center pull
    a.vx += -a.x * 0.0022;
    a.vy += -a.y * 0.0022;
    for (let j = i + 1; j < nLen; j++) {
      const b = nodes[j];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const d2 = dx * dx + dy * dy + 25;
      const force = 520 / d2;
      const d = Math.sqrt(d2);
      const fx = (dx / d) * force;
      const fy = (dy / d) * force;
      a.vx += fx;
      a.vy += fy;
      if (b !== _graphDragNode) {
        b.vx -= fx;
        b.vy -= fy;
      }
    }
  }
  for (const e of edges) {
    const dx = e.b.x - e.a.x;
    const dy = e.b.y - e.a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const targetLen = 92;
    const pull = (d - targetLen) * 0.014;
    const fx = (dx / d) * pull;
    const fy = (dy / d) * pull;
    if (e.a !== _graphDragNode) { e.a.vx += fx; e.a.vy += fy; }
    if (e.b !== _graphDragNode) { e.b.vx -= fx; e.b.vy -= fy; }
  }
  for (const n of nodes) {
    if (n === _graphDragNode) continue;
    n.vx *= 0.84;
    n.vy *= 0.84;
    n.x += n.vx;
    n.y += n.vy;
  }

  // Compute neighbor set for hover dimming
  const connected = new Set();
  if (_graphHoverNode) {
    connected.add(_graphHoverNode.id);
    for (const e of edges) {
      if (e.a === _graphHoverNode) connected.add(e.b.id);
      if (e.b === _graphHoverNode) connected.add(e.a.id);
    }
  }

  // Draw
  const ctx = canvas.getContext('2d');
  const col = getThemeColors();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = col.bg;
  ctx.fillRect(0, 0, cw, ch);

  ctx.save();
  ctx.translate(cw / 2 + _graphCam.x, ch / 2 + _graphCam.y);
  ctx.scale(_graphCam.zoom, _graphCam.zoom);

  // Subtle edges
  for (const e of edges) {
    const active = !_graphHoverNode || e.a === _graphHoverNode || e.b === _graphHoverNode;
    ctx.strokeStyle = active && _graphHoverNode ? col.accent : col.border;
    ctx.globalAlpha = active ? (_graphHoverNode ? 0.85 : 0.45) : 0.09;
    ctx.lineWidth = (active && _graphHoverNode ? 1.5 : 1) / _graphCam.zoom;
    ctx.beginPath();
    ctx.moveTo(e.a.x, e.a.y);
    ctx.lineTo(e.b.x, e.b.y);
    ctx.stroke();
  }

  // Nodes
  for (const n of nodes) {
    const isConnected = !_graphHoverNode || connected.has(n.id);
    const radius = n.r + Math.min(5, n.degree * 0.7);
    ctx.globalAlpha = isConnected ? 1 : 0.16;

    const fill =
      n.type === 'note'
        ? col.accent
        : n.type === 'doc'
        ? col.success
        : n.type === 'folder'
        ? col.warning
        : col.dim;

    ctx.beginPath();
    ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();

    if (n === _graphHoverNode) {
      ctx.lineWidth = 2.2 / _graphCam.zoom;
      ctx.strokeStyle = col.text;
      ctx.stroke();
    }

    // Crisp node labels
    if (_graphCam.zoom > 0.55 || n === _graphHoverNode || n.type !== 'tag') {
      ctx.font = `${n === _graphHoverNode ? '600' : '500'} ${Math.max(10, 11.5 / Math.sqrt(_graphCam.zoom))}px "Plus Jakarta Sans", system-ui, sans-serif`;
      ctx.fillStyle = col.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.globalAlpha = isConnected ? (n === _graphHoverNode ? 1 : 0.82) : 0.14;
      const short = n.label.length > 22 ? n.label.slice(0, 20) + '…' : n.label;
      ctx.fillText(short, n.x, n.y + radius + 5);
    }
  }

  ctx.restore();
  ctx.globalAlpha = 1;
  _graphRaf = requestAnimationFrame(tickAndDrawGraph);
}

function screenToGraph(clientX, clientY) {
  const canvas = document.getElementById('obsGraphCanvas');
  if (!canvas) return { x: 0, y: 0 };
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left - rect.width / 2 - _graphCam.x;
  const sy = clientY - rect.top - rect.height / 2 - _graphCam.y;
  return { x: sx / _graphCam.zoom, y: sy / _graphCam.zoom };
}

function hitTestGraphNode(clientX, clientY) {
  const pt = screenToGraph(clientX, clientY);
  let best = null;
  let bestDist = Infinity;
  for (const n of _graphNodes) {
    const dx = pt.x - n.x;
    const dy = pt.y - n.y;
    const r = n.r + Math.min(5, n.degree * 0.7) + 8;
    const d = Math.hypot(dx, dy);
    if (d <= r && d < bestDist) {
      best = n;
      bestDist = d;
    }
  }
  return best;
}

export function openGraphModal() {
  closeCommandPalette();
  closeVaultModal();
  const modal = document.getElementById('obsidianGraphModal');
  if (!modal) return;
  _graphCam = { x: 0, y: 0, zoom: 1 };
  _graphHoverNode = null;
  buildGraphData();
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  if (!_graphRaf) _graphRaf = requestAnimationFrame(tickAndDrawGraph);
}

export function closeGraphModal() {
  const modal = document.getElementById('obsidianGraphModal');
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  if (_graphRaf) {
    cancelAnimationFrame(_graphRaf);
    _graphRaf = null;
  }
}

// ---------- Initialize ----------

export async function initObsidianTools(ctx) {
  _ctx = ctx;
  await loadNotes();

  // Icons on headers & modals
  const setIc = (id, name, cls = '') => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = icon(name, cls);
  };
  ['homeCmdBtn', 'folderCmdBtn', 'docCmdBtn'].forEach((id) => setIc(id, 'command'));
  ['homeVaultBtn', 'folderVaultBtn', 'docVaultBtn'].forEach((id) => setIc(id, 'note'));
  ['homeGraphBtn', 'folderGraphBtn', 'docGraphBtn'].forEach((id) => setIc(id, 'graph'));
  setIc('obsPaletteIcon', 'search', 'ic-sm');
  setIc('obsVaultBrandIcon', 'note', 'ic-sm');
  setIc('obsDailyNoteBtn', 'calendar', 'ic-sm');
  setIc('obsNewNoteBtn', 'plus', 'ic-sm');
  setIc('obsVaultGraphBtn', 'graph', 'ic-sm');
  setIc('obsVaultCloseSide', 'close', 'ic-sm');
  setIc('obsMobileBackBtn', 'back', 'ic-sm');
  setIc('obsPinNoteBtn', 'pin', 'ic-sm');
  setIc('obsExportMdBtn', 'download', 'ic-sm');
  setIc('obsDeleteNoteBtn', 'trash', 'ic-sm');
  setIc('obsVaultClose', 'close', 'ic-sm');
  setIc('obsGraphBrandIcon', 'graph', 'ic-sm');
  setIc('obsGraphClose', 'close', 'ic-sm');

  // Header triggers
  ['homeCmdBtn', 'folderCmdBtn', 'docCmdBtn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', openCommandPalette);
  });
  ['homeVaultBtn', 'folderVaultBtn', 'docVaultBtn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', () => openVaultModal());
  });
  ['homeGraphBtn', 'folderGraphBtn', 'docGraphBtn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', openGraphModal);
  });

  // Command Palette wiring
  document.getElementById('obsidianPaletteModal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeCommandPalette();
  });
  const palInput = document.getElementById('obsPaletteInput');
  if (palInput) {
    palInput.addEventListener('input', () => {
      _palIdx = 0;
      renderPaletteResults(palInput.value);
    });
    palInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (_palItems.length > 0) {
          _palIdx = (_palIdx + 1) % _palItems.length;
          updatePaletteActiveHighlight();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (_palItems.length > 0) {
          _palIdx = (_palIdx - 1 + _palItems.length) % _palItems.length;
          updatePaletteActiveHighlight();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (_palItems[_palIdx]) _palItems[_palIdx].run();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeCommandPalette();
      }
    });
  }

  // Vault Modal wiring
  document.getElementById('obsidianVaultModal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeVaultModal();
  });
  document.getElementById('obsVaultClose')?.addEventListener('click', closeVaultModal);
  document.getElementById('obsVaultCloseSide')?.addEventListener('click', closeVaultModal);
  document.getElementById('obsDailyNoteBtn')?.addEventListener('click', openDailyNote);
  document.getElementById('obsNewNoteBtn')?.addEventListener('click', () => {
    createNote({ title: 'Untitled', content: '# Untitled\n\n' });
  });
  document.getElementById('obsVaultGraphBtn')?.addEventListener('click', openGraphModal);
  document.getElementById('obsMobileBackBtn')?.addEventListener('click', () => {
    document.querySelector('.obsVaultShell')?.classList.remove('mobile-editing');
  });

  document.getElementById('obsNoteSearch')?.addEventListener('input', (e) => {
    _noteSearchQuery = e.target.value;
    renderVaultSidebar();
  });

  document.querySelectorAll('#obsidianVaultModal .obsModeBtn').forEach((btn) => {
    btn.addEventListener('click', () => setEditorMode(btn.dataset.mode));
  });

  document.getElementById('obsFormatBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-md]');
    if (btn) applyFormat(btn.dataset.md);
  });

  document.getElementById('obsTemplateSelect')?.addEventListener('change', (e) => {
    const key = e.target.value;
    e.target.value = '';
    const note = getActiveNote();
    if (!key || !note || !NOTE_TEMPLATES[key]) return;
    const tpl = NOTE_TEMPLATES[key](todayStr());
    note.content = note.content.trim() ? `${note.content}\n\n${tpl}` : tpl;
    note.updatedAt = Date.now();
    const ta = document.getElementById('obsNoteTextarea');
    if (ta) ta.value = note.content;
    scheduleSave();
    renderActivePreview();
    updateNoteStats(note);
    renderBacklinksPanel(note);
    showToast('Template inserted');
  });

  const titleInput = document.getElementById('obsNoteTitle');
  if (titleInput) {
    titleInput.addEventListener('input', () => {
      const note = getActiveNote();
      if (!note) return;
      note.title = titleInput.value;
      note.updatedAt = Date.now();
      scheduleSave();
      renderVaultSidebar();
      renderBacklinksPanel(note);
    });
  }

  const ta = document.getElementById('obsNoteTextarea');
  if (ta) {
    ta.addEventListener('input', () => {
      const note = getActiveNote();
      if (!note) return;
      note.content = ta.value;
      note.updatedAt = Date.now();
      scheduleSave();
      if (_editorMode !== 'edit') renderActivePreview();
      updateNoteStats(note);
      renderBacklinksPanel(note);
      updateLinkSuggest();
    });
    ta.addEventListener('keydown', (e) => {
      if (_suggestItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          _suggestIdx = (_suggestIdx + 1) % _suggestItems.length;
          renderLinkSuggest();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          _suggestIdx = (_suggestIdx - 1 + _suggestItems.length) % _suggestItems.length;
          renderLinkSuggest();
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          acceptLinkSuggest(_suggestIdx);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          hideLinkSuggest();
          return;
        }
      }
      // Tab inserts two spaces in Markdown editor
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = ta.selectionStart;
        ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(ta.selectionEnd);
        ta.setSelectionRange(s + 2, s + 2);
      }
    });
    ta.addEventListener('blur', () => {
      setTimeout(hideLinkSuggest, 140);
    });
  }

  document.getElementById('obsPinNoteBtn')?.addEventListener('click', () => {
    const note = getActiveNote();
    if (!note) return;
    note.pinned = !note.pinned;
    note.updatedAt = Date.now();
    document.getElementById('obsPinNoteBtn')?.classList.toggle('active', note.pinned);
    scheduleSave();
    renderVaultSidebar();
    showToast(note.pinned ? 'Pinned note' : 'Unpinned note');
  });

  document.getElementById('obsDeleteNoteBtn')?.addEventListener('click', () => {
    const note = getActiveNote();
    if (!note) return;
    const idx = _notes.findIndex((n) => n.id === note.id);
    if (idx >= 0) _notes.splice(idx, 1);
    _activeNoteId = _notes[0]?.id || null;
    persistNotes();
    renderVaultSidebar();
    loadActiveNoteIntoEditor();
    showToast('Note deleted');
  });

  document.getElementById('obsExportMdBtn')?.addEventListener('click', () => {
    const note = getActiveNote();
    if (!note) return;
    downloadTextFile(`${sanitizeFileName(note.title)}.md`, note.content || '');
    showToast('Downloaded .md file');
  });

  document.getElementById('obsExportAllMdBtn')?.addEventListener('click', () => {
    if (_notes.length === 0) return showToast('No notes to export');
    const combined = _notes
      .map((n) => `<!-- NOTE: ${n.title || 'Untitled'} -->\n${n.content || ''}`)
      .join('\n\n---\n\n');
    downloadTextFile(`CODEBREAKER-Vault-${todayStr()}.md`, combined);
    showToast(`Exported ${_notes.length} note(s)`);
  });

  document.getElementById('obsImportMdBtn')?.addEventListener('click', () => {
    document.getElementById('obsImportFileInput')?.click();
  });

  document.getElementById('obsImportFileInput')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    let imported = 0;
    for (const file of files) {
      try {
        const text = await file.text();
        const title = file.name.replace(/\.(md|markdown|txt)$/i, '') || 'Imported Note';
        createNote({ title, content: text, open: imported === 0 });
        imported++;
      } catch (_) {}
    }
    renderVaultSidebar();
    showToast(`Imported ${imported} Markdown file(s)`, 'success');
  });

  // Graph Modal wiring
  document.getElementById('obsidianGraphModal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeGraphModal();
  });
  document.getElementById('obsGraphClose')?.addEventListener('click', closeGraphModal);
  document.getElementById('obsGraphResetBtn')?.addEventListener('click', () => {
    _graphCam = { x: 0, y: 0, zoom: 1 };
    buildGraphData();
  });
  document.querySelectorAll('#obsidianGraphModal .obsGraphFilter').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.gtype;
      if (!t) return;
      _graphFilters[t] = !_graphFilters[t];
      btn.classList.toggle('active', _graphFilters[t]);
      buildGraphData();
    });
  });

  const canvas = document.getElementById('obsGraphCanvas');
  const tooltip = document.getElementById('obsGraphTooltip');
  if (canvas) {
    canvas.addEventListener('pointerdown', (e) => {
      _graphPointerMoved = false;
      const hit = hitTestGraphNode(e.clientX, e.clientY);
      if (hit) {
        _graphDragNode = hit;
        _graphPanning = false;
      } else {
        _graphPanning = true;
        _graphPanStart = { x: e.clientX, y: e.clientY, cx: _graphCam.x, cy: _graphCam.y };
      }
      canvas.setPointerCapture?.(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (_graphDragNode) {
        const pt = screenToGraph(e.clientX, e.clientY);
        _graphDragNode.x = pt.x;
        _graphDragNode.y = pt.y;
        _graphDragNode.vx = 0;
        _graphDragNode.vy = 0;
        _graphPointerMoved = true;
        return;
      }
      if (_graphPanning) {
        const dx = e.clientX - _graphPanStart.x;
        const dy = e.clientY - _graphPanStart.y;
        if (Math.hypot(dx, dy) > 4) _graphPointerMoved = true;
        _graphCam.x = _graphPanStart.cx + dx;
        _graphCam.y = _graphPanStart.cy + dy;
        return;
      }
      const hit = hitTestGraphNode(e.clientX, e.clientY);
      _graphHoverNode = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      if (tooltip) {
        if (hit) {
          const rect = canvas.getBoundingClientRect();
          tooltip.hidden = false;
          tooltip.textContent = `${hit.type.toUpperCase()} · ${hit.label} (${hit.degree})`;
          tooltip.style.left = `${Math.min(rect.width - 140, Math.max(8, e.clientX - rect.left + 12))}px`;
          tooltip.style.top = `${Math.max(8, e.clientY - rect.top - 28)}px`;
        } else {
          tooltip.hidden = true;
        }
      }
    });
    canvas.addEventListener('pointerup', (e) => {
      const wasClick = !_graphPointerMoved;
      const hit = _graphDragNode || (wasClick ? hitTestGraphNode(e.clientX, e.clientY) : null);
      _graphDragNode = null;
      _graphPanning = false;
      if (wasClick && hit) {
        if (hit.type === 'note') openVaultModal(hit.payload.id);
        else if (hit.type === 'doc') { closeGraphModal(); _ctx?.openDocument?.(hit.payload.id); }
        else if (hit.type === 'folder') { closeGraphModal(); _ctx?.openFolder?.(hit.payload.id); }
        else if (hit.type === 'tag') {
          _activeTagFilter = String(hit.payload || '').toLowerCase();
          openVaultModal();
        }
      }
    });
    canvas.addEventListener('pointerleave', () => {
      _graphHoverNode = null;
      _graphDragNode = null;
      _graphPanning = false;
      if (tooltip) tooltip.hidden = true;
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      _graphCam.zoom = Math.max(0.35, Math.min(2.8, _graphCam.zoom * factor));
    }, { passive: false });
  }

  // Global keyboard shortcuts (never interfere with K laser tool or Cinema Reader)
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      toggleCommandPalette();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      openVaultModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      openGraphModal();
      return;
    }
    if (e.key === 'Escape') {
      if (document.getElementById('obsidianPaletteModal')?.classList.contains('open')) {
        closeCommandPalette();
      } else if (document.getElementById('obsidianGraphModal')?.classList.contains('open')) {
        closeGraphModal();
      } else if (document.getElementById('obsidianVaultModal')?.classList.contains('open')) {
        closeVaultModal();
      }
    }
  });
}
