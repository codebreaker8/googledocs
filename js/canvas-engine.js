'use strict';

export const PAGE_GAP = 20;
export const PAD_TOP = 54;
export const PAD_BOTTOM = 54;
export const PAD_LEFT = 90;
export const PAD_RIGHT_MIN = 280;

export function hexToRgb(h) {
  const m = String(h || '').match(/^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i);
  return m
    ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) }
    : { r: 239, g: 68, b: 68 };
}

export function make1x1White() {
  const cv = document.createElement('canvas');
  cv.width = 1;
  cv.height = 1;
  const c = cv.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(0, 0, 1, 1);
  return cv.toDataURL('image/png');
}

export const STICKY_THEMES = {
  yellow: { id: 'yellow', label: 'Concept', bg: '#fef08a', header: '#fde047', border: '#ca8a04', pin: '#eab308', ink: '#1e293b' },
  pink:   { id: 'pink',   label: 'Trap',    bg: '#fecdd3', header: '#fda4af', border: '#e11d48', pin: '#f43f5e', ink: '#3f1120' },
  blue:   { id: 'blue',   label: 'Formula', bg: '#bfdbfe', header: '#93c5fd', border: '#2563eb', pin: '#3b82f6', ink: '#0f2544' },
  green:  { id: 'green',  label: 'Trick',   bg: '#bbf7d0', header: '#86efac', border: '#16a34a', pin: '#22c55e', ink: '#0d311c' },
};

const STICKY_PIN_SIZE = 30;
const STICKY_SYMBOLS = ['→', 'Δ', 'θ', 'π', '√', '²', '³', '≠', '≈'];

export function getStickyTheme(el) {
  if (el?.theme && STICKY_THEMES[el.theme]) return STICKY_THEMES[el.theme];
  const bg = String(el?.bgColor || '').toLowerCase();
  if (bg.includes('fec') || bg.includes('fda') || bg.includes('f43')) return STICKY_THEMES.pink;
  if (bg.includes('bfd') || bg.includes('93c') || bg.includes('3b8')) return STICKY_THEMES.blue;
  if (bg.includes('bbf') || bg.includes('86e') || bg.includes('22c')) return STICKY_THEMES.green;
  return STICKY_THEMES.yellow;
}

export function getBounds(el) {
  if (el.type === 'sticky' && el.collapsed) {
    return {
      x1: el.x1,
      y1: el.y1,
      x2: el.x1 + STICKY_PIN_SIZE,
      y2: el.y1 + STICKY_PIN_SIZE,
    };
  }
  if (el.type === 'pen' || el.type === 'highlighter') {
    const pts = el.points || [];
    if (pts.length === 0) return { x1: 0, y1: 0, x2: 0, y2: 0 };
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.x < x1) x1 = p.x;
      if (p.y < y1) y1 = p.y;
      if (p.x > x2) x2 = p.x;
      if (p.y > y2) y2 = p.y;
    }
    return { x1, y1, x2, y2 };
  }
  return {
    x1: Math.min(el.x1, el.x2),
    y1: Math.min(el.y1, el.y2),
    x2: Math.max(el.x1, el.x2),
    y2: Math.max(el.y1, el.y2),
  };
}

export function hitTest(el, x, y) {
  const b = getBounds(el);
  const pad = 10;
  if (x < b.x1 - pad - 8 || x > b.x2 + pad + 8 || y < b.y1 - pad - 8 || y > b.y2 + pad + 8) {
    return false;
  }
  if (el.type === 'pen' || el.type === 'highlighter') {
    const pts = el.points || [];
    const hitR = Math.max(12, (el.width || 3) * 0.9 + 8);
    const hitR2 = hitR * hitR;
    for (let i = 0; i < pts.length; i++) {
      const dx = pts[i].x - x;
      const dy = pts[i].y - y;
      if (dx * dx + dy * dy < hitR2) return true;
    }
    return false;
  }
  return x >= b.x1 - pad && x <= b.x2 + pad && y >= b.y1 - pad && y <= b.y2 + pad;
}

export function isResizable(el) {
  if (el.type === 'sticky' && el.collapsed) return false;
  return ['rect', 'line', 'arrow', 'sticky', 'image', 'text', 'page'].includes(el.type);
}

function wrapText(ctx, text, maxW) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let cur = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = cur ? cur + ' ' + w : w;
    if (ctx.measureText(t).width > maxW && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = t;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export function drawBlankTemplate(ctx, x, y, w, h, template = '') {
  if (!template) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  if (template === 'dotted-dark') {
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = 'rgba(148, 163, 184, 0.24)';
    const step = 20;
    for (let gy = y + step; gy < y + h; gy += step) {
      for (let gx = x + step; gx < x + w; gx += step) {
        ctx.beginPath();
        ctx.arc(gx, gy, 1.05, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (template === 'grid') {
    ctx.fillStyle = '#0f1621';
    ctx.fillRect(x, y, w, h);
    const minor = 16;
    const major = 80;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let gx = x + minor; gx < x + w; gx += minor) {
      ctx.moveTo(gx, y);
      ctx.lineTo(gx, y + h);
    }
    for (let gy = y + minor; gy < y + h; gy += minor) {
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(59, 130, 246, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = x + major; gx < x + w; gx += major) {
      ctx.moveTo(gx, y);
      ctx.lineTo(gx, y + h);
    }
    for (let gy = y + major; gy < y + h; gy += major) {
      ctx.moveTo(x, gy);
      ctx.lineTo(x + w, gy);
    }
    ctx.stroke();
  } else if (template === 'cornell') {
    ctx.fillStyle = '#fcfbf7';
    ctx.fillRect(x, y, w, h);
    const cueX = x + Math.max(96, Math.round(w * 0.26));
    const headY = y + Math.max(52, Math.round(h * 0.08));
    const sumY = y + h - Math.max(82, Math.round(h * 0.14));

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let gy = headY + 26; gy < sumY; gy += 26) {
      ctx.moveTo(x + 12, gy);
      ctx.lineTo(x + w - 12, gy);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cueX, headY);
    ctx.lineTo(cueX, sumY);
    ctx.moveTo(x, headY);
    ctx.lineTo(x + w, headY);
    ctx.moveTo(x, sumY);
    ctx.lineTo(x + w, sumY);
    ctx.stroke();
  } else {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
  }
  ctx.restore();
}

function drawCatmullRomStroke(ctx, pts, baseWidth, color, useVelocityThin = true) {
  const n = pts.length;
  if (n === 0) return;
  if (n === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, Math.max(0.75, baseWidth * 0.5), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    return;
  }
  if (n === 2) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineWidth = baseWidth;
    ctx.stroke();
    return;
  }

  // Velocity-modulated Catmull-Rom cubic Bezier segments
  if (!useVelocityThin) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(n - 1, i + 2)];
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;
      ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
    }
    ctx.lineWidth = baseWidth;
    ctx.stroke();
    return;
  }

  let prevW = baseWidth;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(n - 1, i + 2)];
    const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const dt = p2.t && p1.t ? Math.max(4, p2.t - p1.t) : 16;
    const velocity = dist / dt; // px/ms
    // True stylus pressure curve: baseWidth * (0.4 + 0.8 * pressure), plus subtle calligraphy tilt factor
    let factor;
    if (p2.p) {
      const tiltBoost = p2.tl ? Math.min(0.32, p2.tl * 0.008) : 0;
      factor = 0.4 + 0.8 * p2.p + tiltBoost;
    } else {
      factor = Math.max(0.62, Math.min(1.14, 1.12 - velocity * 0.24));
    }
    const targetW = Math.max(0.8, baseWidth * factor);
    const segW = prevW * 0.65 + targetW * 0.35;
    prevW = segW;

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;

    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
    ctx.lineWidth = segW;
    ctx.stroke();
  }
}

export function drawElement(ctx, el) {
  if (!el || el.type === 'page') return;
  ctx.save();
  ctx.strokeStyle = el.color || '#000';
  ctx.fillStyle = el.fillColor || el.color || '#000';
  ctx.lineWidth = el.width || 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = el.opacity ?? 1;

  if (el.style === 'dashed') ctx.setLineDash([10, 6]);
  else if (el.style === 'dotted') ctx.setLineDash([2, 5]);
  else ctx.setLineDash([]);

  const t = el.type;
  if (t === 'pen' || t === 'highlighter') {
    const pts = el.points;
    if (!pts || pts.length === 0) {
      ctx.restore();
      return;
    }
    const useVel = t === 'pen' && el.style !== 'dashed' && el.style !== 'dotted';
    drawCatmullRomStroke(ctx, pts, el.width || 2, el.color || '#000', useVel);
  } else if (t === 'rect') {
    const b = getBounds(el);
    if (el.fill) ctx.fillRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
    ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
  } else if (t === 'ellipse') {
    const b = getBounds(el);
    const cx = (b.x1 + b.x2) * 0.5;
    const cy = (b.y1 + b.y2) * 0.5;
    const rx = Math.max(0.5, (b.x2 - b.x1) * 0.5);
    const ry = Math.max(0.5, (b.y2 - b.y1) * 0.5);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    if (el.fill) ctx.fill();
    ctx.stroke();
  } else if (t === 'line') {
    ctx.beginPath();
    ctx.moveTo(el.x1, el.y1);
    ctx.lineTo(el.x2, el.y2);
    ctx.stroke();
  } else if (t === 'arrow') {
    ctx.beginPath();
    ctx.moveTo(el.x1, el.y1);
    ctx.lineTo(el.x2, el.y2);
    ctx.stroke();
    const head = Math.max(11, (el.width || 2) * 4);
    const ang = Math.atan2(el.y2 - el.y1, el.x2 - el.x1);
    ctx.beginPath();
    ctx.moveTo(el.x2, el.y2);
    ctx.lineTo(el.x2 - head * Math.cos(ang - Math.PI / 6), el.y2 - head * Math.sin(ang - Math.PI / 6));
    ctx.lineTo(el.x2 - head * Math.cos(ang + Math.PI / 6), el.y2 - head * Math.sin(ang + Math.PI / 6));
    ctx.closePath();
    ctx.fillStyle = el.color || '#000';
    ctx.fill();
  } else if (t === 'text') {
    const sz = el.size || 18;
    ctx.font = `${sz}px 'Plus Jakarta Sans', sans-serif`;
    ctx.fillStyle = el.color || '#000';
    ctx.textBaseline = 'top';
    const lines = String(el.text || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], el.x1, el.y1 + i * sz * 1.35);
    }
  } else if (t === 'sticky') {
    const theme = getStickyTheme(el);
    if (el.collapsed) {
      // Compact floating pin badge (never blocks the question)
      const cx = el.x1 + STICKY_PIN_SIZE / 2;
      const cy = el.y1 + STICKY_PIN_SIZE / 2;
      ctx.save();
      ctx.shadowColor = 'rgba(15, 23, 42, 0.35)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = theme.pin;
      ctx.beginPath();
      ctx.arc(cx, cy, STICKY_PIN_SIZE / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, STICKY_PIN_SIZE / 2 - 1, 0, Math.PI * 2);
      ctx.stroke();
      // Pin needle & head glyph
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cx, cy - 3.5, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx, cy + 0.5);
      ctx.lineTo(cx, cy + 7.5);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const w = Math.max(96, el.x2 - el.x1);
    const h = Math.max(64, el.y2 - el.y1);
    const r = 8;
    const hdrH = 22;

    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.18)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = theme.bg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(el.x1, el.y1, w, h, r);
    else ctx.rect(el.x1, el.y1, w, h);
    ctx.fill();
    ctx.restore();

    // Tinted header strip
    ctx.save();
    ctx.fillStyle = theme.header;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(el.x1, el.y1, w, hdrH, [r, r, 0, 0]);
    else ctx.rect(el.x1, el.y1, w, hdrH);
    ctx.fill();
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(el.x1, el.y1, w, h, r);
    else ctx.rect(el.x1, el.y1, w, h);
    ctx.stroke();
    ctx.restore();

    // Theme label pill text
    ctx.fillStyle = theme.ink;
    ctx.globalAlpha = 0.72;
    ctx.font = `700 10px 'Plus Jakarta Sans', sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.fillText(theme.label.toUpperCase(), el.x1 + 9, el.y1 + hdrH / 2 + 0.5);
    ctx.globalAlpha = 1;

    // Pin / Collapse circular button on top-right
    const px = el.x1 + w - 13;
    const py = el.y1 + hdrH / 2;
    ctx.fillStyle = theme.pin;
    ctx.beginPath();
    ctx.arc(px, py, 7.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(px, py - 1.5, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(px, py + 0.6);
    ctx.lineTo(px, py + 4);
    ctx.stroke();

    // Corner resize grip lines (bottom-right)
    ctx.strokeStyle = theme.border;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(el.x1 + w - 11, el.y1 + h - 3);
    ctx.lineTo(el.x1 + w - 3, el.y1 + h - 11);
    ctx.moveTo(el.x1 + w - 7, el.y1 + h - 3);
    ctx.lineTo(el.x1 + w - 3, el.y1 + h - 7);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Rich inline **bold** multi-line rendering
    drawStickyBodyText(ctx, el.text || '', el.x1 + 10, el.y1 + hdrH + 7, Math.max(24, w - 20), el.y1 + h - 10, theme.ink);
  } else if (t === 'image' && el._img && el._img.complete && el._img.naturalWidth > 0) {
    ctx.drawImage(el._img, el.x1, el.y1, el.x2 - el.x1, el.y2 - el.y1);
  }

  ctx.restore();
}

function drawStickyBodyText(ctx, rawText, startX, startY, maxW, maxY, color) {
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  const fontSize = 13;
  const lineH = 18.5;
  let y = startY;
  const paragraphs = String(rawText || '').split('\n');

  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p];
    if (!para) {
      y += lineH * 0.7;
      if (y + fontSize > maxY) return;
      continue;
    }
    // Parse **bold** tokens cleanly
    const tokens = [];
    const re = /\*\*(.+?)\*\*/g;
    let lastIdx = 0;
    let m;
    while ((m = re.exec(para)) !== null) {
      if (m.index > lastIdx) {
        para.slice(lastIdx, m.index).split(/(\s+)/).forEach((w) => {
          if (w) tokens.push({ text: w, bold: false });
        });
      }
      m[1].split(/(\s+)/).forEach((w) => {
        if (w) tokens.push({ text: w, bold: true });
      });
      lastIdx = re.lastIndex;
    }
    if (lastIdx < para.length) {
      para.slice(lastIdx).split(/(\s+)/).forEach((w) => {
        if (w) tokens.push({ text: w, bold: false });
      });
    }

    let line = [];
    let lineW = 0;
    const flushLine = () => {
      let cx = startX;
      for (const seg of line) {
        ctx.font = `${seg.bold ? '700' : '400'} ${fontSize}px 'Plus Jakarta Sans', sans-serif`;
        ctx.fillText(seg.text, cx, y);
        cx += ctx.measureText(seg.text).width;
      }
      y += lineH;
      line = [];
      lineW = 0;
    };

    for (const tok of tokens) {
      ctx.font = `${tok.bold ? '700' : '400'} ${fontSize}px 'Plus Jakarta Sans', sans-serif`;
      const tw = ctx.measureText(tok.text).width;
      if (lineW + tw > maxW && line.length > 0 && !/^\s+$/.test(tok.text)) {
        flushLine();
        if (y + fontSize > maxY) return;
      }
      if (line.length === 0 && /^\s+$/.test(tok.text)) continue;
      line.push(tok);
      lineW += tw;
    }
    if (line.length > 0) {
      flushLine();
      if (y + fontSize > maxY) return;
    }
  }
}

export function buildPageBlock(pg, idx) {
  // Canonical coordinate space matches PC so annotations align identically on PC & Mobile
  const refW = Math.max(window.innerWidth, 1024);
  const maxPageW = Math.min(720, Math.max(300, refW - 260));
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
  const DPR = Math.min(window.devicePixelRatio || 1.5, 2);

  const viewport = document.createElement('div');
  viewport.className = 'pageViewport';
  viewport.dataset.pageId = pg.id;

  const block = document.createElement('div');
  block.className = 'pageBlock';
  block.dataset.pageId = pg.id;
  block.style.width = CW + 'px';
  block.style.height = CH + 'px';
  block.style.minWidth = CW + 'px';

  const num = document.createElement('div');
  num.className = 'pageNum';
  num.textContent = `Page ${idx + 1}`;
  num.style.left = PAD.left + 'px';
  num.style.top = PAD.top - 22 + 'px';
  block.appendChild(num);

  // Sibling background layer so Selective Night Invert CSS filter NEVER shifts pen/highlighter ink colors
  const bgCanvas = document.createElement('canvas');
  bgCanvas.className = 'pageBgCanvas';
  bgCanvas.width = Math.round(CW * DPR);
  bgCanvas.height = Math.round(CH * DPR);
  bgCanvas.style.width = CW + 'px';
  bgCanvas.style.height = CH + 'px';
  block.appendChild(bgCanvas);

  const canvas = document.createElement('canvas');
  canvas.className = 'pageCanvas';
  canvas.width = Math.round(CW * DPR);
  canvas.height = Math.round(CH * DPR);
  canvas.style.width = CW + 'px';
  canvas.style.height = CH + 'px';
  block.appendChild(canvas);

  const laser = document.createElement('canvas');
  laser.className = 'laserCanvas';
  laser.width = Math.round(CW * DPR);
  laser.height = Math.round(CH * DPR);
  laser.style.width = CW + 'px';
  laser.style.height = CH + 'px';
  block.appendChild(laser);

  block._layout = { PW, PH, PAD, CW, CH, DPR };
  viewport.appendChild(block);
  return { viewport, block };
}

export function applyPageViewportFit(viewport, block, pg, zoom, mobileFitMode) {
  if (!viewport || !block || !block._layout) return;
  const { CW, CH, PAD, PW, PH } = block._layout;
  const isCompact = window.innerWidth <= 900;

  if (!isCompact) {
    // Desktop / PC: keep exact original layout with JEE side margins
    viewport.classList.remove('pdf-cropped');
    viewport.style.width = '';
    viewport.style.height = '';
    viewport.style.marginBottom = PAGE_GAP + 'px';
    block.style.transform = '';
    block.style.transformOrigin = '';
    block.style.zoom = String(zoom || 1);
    block.style.margin = '0 auto';
    return;
  }

  // Mobile: crisp transform-based scaling (avoids CSS zoom bugs on mobile browsers)
  block.style.zoom = '';
  block.style.margin = '0';
  block.style.transformOrigin = 'top left';

  const availW = Math.max(240, window.innerWidth - 12);
  const z = Math.max(0.5, Math.min(3, zoom || 1));

  if (mobileFitMode === 'pdf') {
    // Crop neatly around the actual PDF page so text is large, crisp, and easy to read on phone
    const pe = pg && pg.pageElement
      ? pg.pageElement
      : { x1: PAD.left, y1: PAD.top, x2: PAD.left + PW, y2: PAD.top + PH };
    const cropPadX = 6;
    const cropPadTop = 26;
    const cropPadBottom = 8;
    const cropX = Math.max(0, pe.x1 - cropPadX);
    const cropY = Math.max(0, pe.y1 - cropPadTop);
    const cropW = Math.min(CW - cropX, (pe.x2 - pe.x1) + cropPadX * 2);
    const cropH = Math.min(CH - cropY, (pe.y2 - pe.y1) + cropPadTop + cropPadBottom);

    const scale = (availW / cropW) * z;
    viewport.classList.add('pdf-cropped');
    viewport.style.width = Math.round(cropW * scale) + 'px';
    viewport.style.height = Math.round(cropH * scale) + 'px';
    viewport.style.marginBottom = '12px';
    block.style.transform = `translate(${-cropX * scale}px, ${-cropY * scale}px) scale(${scale})`;
  } else {
    // Full Margins mode on mobile: shows the full canvas including JEE side-margin space
    const scale = (availW / CW) * z;
    viewport.classList.remove('pdf-cropped');
    viewport.style.width = Math.round(CW * scale) + 'px';
    viewport.style.height = Math.round(CH * scale) + 'px';
    viewport.style.marginBottom = '14px';
    block.style.transform = `scale(${scale})`;
  }
}

export class PageInstance {
  constructor(pg, block, hooks) {
    this.pg = pg;
    this.block = block;
    this.hooks = hooks;
    this.bgCanvas = block.querySelector('.pageBgCanvas');
    this.bgCtx = this.bgCanvas ? this.bgCanvas.getContext('2d', { alpha: true }) : null;
    this.canvas = block.querySelector('.pageCanvas');
    this.ctx = this.canvas.getContext('2d', { alpha: true });
    this.laserCanvas = block.querySelector('.laserCanvas');
    this.laserCtx = this.laserCanvas.getContext('2d', { alpha: true });
    this.layout = block._layout;
    this.DPR = this.layout.DPR;
    this._activePointers = new Map();
    this._penActive = false;
    this._palmRejection = false;
    this._drawLocked = false;
    this.gestureState = 'IDLE'; // IDLE | DRAWING | PANNING | PINCH_ZOOM | EDGE_NAV_CANDIDATE
    this._revealedCurtains = new Set();
    this._curtainPreview = null;
    this._curtainResize = null;
    this._curtainMove = null;
    // Backward-compatible schema normalization (unify curtains & occlusionTapes)
    const unifiedTapes = Array.isArray(pg.occlusionTapes) && pg.occlusionTapes.length > 0
      ? pg.occlusionTapes
      : Array.isArray(pg.curtains)
      ? pg.curtains
      : [];
    this.pg.curtains = unifiedTapes;
    this.pg.occlusionTapes = unifiedTapes;
    if (!Array.isArray(this.pg.backlinks)) this.pg.backlinks = [];
    if (this.pg.srsState === undefined) this.pg.srsState = null;

    // Offscreen cache canvas for ultra-fast GPU blitting while drawing/moving
    this._cacheCanvas = document.createElement('canvas');
    this._cacheCanvas.width = this.canvas.width;
    this._cacheCanvas.height = this.canvas.height;
    this._cacheCtx = this._cacheCanvas.getContext('2d');
    this._cacheDirty = true;
    this._cacheExclude = null;
    this._renderRAF = null;

    this.elements = Array.isArray(pg.elements) ? pg.elements : [];
    this.hydrateElementImages();

    const { PAD, PW, PH } = this.layout;
    this.pageElement = pg.pageElement
      ? { ...pg.pageElement }
      : { type: 'page', x1: PAD.left, y1: PAD.top, x2: PAD.left + PW, y2: PAD.top + PH };

    this.pageImg = new Image();
    this.pageImg.onload = () => {
      this.invalidateCache();
      this.scheduleRender();
      this.updateThumbnail();
    };
    this.pageImg.src = pg.baseDataUrl || make1x1White();

    this.selection = [];
    this.selected = null;
    this.mode = null;
    this.drawState = null;
    this.eraserPath = null;
    this.undoStack = [];
    this.redoStack = [];
    this.editOverlay = null;

    // Dual-layer ephemeral overlay state (NEVER saved to elements or PDF)
    this.laserPoints = null;
    this.persistentLaserStrokes = [];
    this.laserPointerPos = null;
    this.spotlightPos = null;
    this.brushCursorPos = null;
    this.lassoPoints = null;
    this._laserRAF = null;
    this._pointerRAF = null;
    this._currentTool = null;
    this._saveElTimer = null;
    this._saveMetaTimer = null;

    this.undoStack.push(this._snapshot());
    this.attachEvents();
    this.scheduleRender();
  }

  hydrateElementImages() {
    for (let i = 0; i < this.elements.length; i++) {
      const el = this.elements[i];
      if (el.type === 'image' && el.src && !el._img) {
        const im = new Image();
        im.onload = () => {
          this.invalidateCache();
          this.scheduleRender();
          this.updateThumbnail();
        };
        im.src = el.src;
        el._img = im;
      }
    }
  }

  updatePageImage(dataUrl) {
    this.pg.baseDataUrl = dataUrl;
    this.pageImg.src = dataUrl || make1x1White();
    this.invalidateCache();
    this.scheduleRender();
    this.updateThumbnail();
  }

  applyRemoteElements(elements) {
    if (this.mode === 'draw-pen' || this.mode === 'draw-shape' || this.mode === 'move' || this.mode === 'resize' || this.mode === 'erase') {
      return;
    }
    this.elements = Array.isArray(elements) ? elements : [];
    this.pg.elements = this.elements;
    this.hydrateElementImages();
    this.selection = [];
    this.selected = null;
    this.invalidateCache();
    this.scheduleRender();
    this.updateThumbnail();
  }

  invalidateCache(excludeSet = null) {
    this._cacheDirty = true;
    this._cacheExclude = excludeSet;
  }

  scheduleRender() {
    if (this._renderRAF) return;
    this._renderRAF = requestAnimationFrame(() => {
      this._renderRAF = null;
      this.render();
    });
  }

  setDrawLock(locked) {
    this._drawLocked = !!locked;
    this.canvas.style.touchAction = this._drawLocked ? 'none' : '';
    this.block.classList.toggle('is-draw-locked', this._drawLocked);
  }

  _rebuildCache() {
    const { CW, CH, DPR } = this.layout;
    // Draw screenshot / procedural blank page onto sibling background layer (safe for Selective Night Invert)
    if (this.bgCtx) {
      this.bgCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
      this.bgCtx.clearRect(0, 0, CW, CH);
      const excludePage = this._cacheExclude && this._cacheExclude.has(this.pageElement);
      if (!excludePage) {
        this.drawPageAndBorder(this.bgCtx);
      }
    }

    const ctx = this._cacheCtx;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, CW, CH);

    if (!this.bgCtx) {
      const excludePage = this._cacheExclude && this._cacheExclude.has(this.pageElement);
      if (!excludePage) {
        this.drawPageAndBorder(ctx);
      }
    }

    if (!this.pg.annotationsHidden) {
      for (let i = 0; i < this.elements.length; i++) {
        const el = this.elements[i];
        if (this._cacheExclude && this._cacheExclude.has(el)) continue;
        drawElement(ctx, el);
      }
    }
    this._cacheDirty = false;
  }

  drawCurtains(ctx) {
    const curtains = Array.isArray(this.pg.curtains) ? this.pg.curtains : [];
    if (curtains.length === 0 && !this._curtainPreview) return;
    const pe = this.pageElement;
    const pw = pe.x2 - pe.x1;
    const ph = pe.y2 - pe.y1;
    const isEditMode = this.hooks.getMode() !== 'view' && !document.body.classList.contains('zen-reader');
    const isCurtainTool = this.hooks.getToolState().tool === 'curtain';

    for (let i = 0; i < curtains.length; i++) {
      const c = curtains[i];
      const rx = pe.x1 + c.x * pw;
      const ry = pe.y1 + c.y * ph;
      const rw = c.w * pw;
      const rh = c.h * ph;
      const revealed = this._revealedCurtains.has(c.id);

      ctx.save();
      if (revealed && !isCurtainTool) {
        ctx.strokeStyle = 'rgba(59, 130, 246, 0.42)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(rx, ry, rw, rh);
      } else {
        // Edit mode: semi-translucent with handles; Zen/View mode: solid opaque
        ctx.fillStyle = isCurtainTool && isEditMode ? 'rgba(15, 23, 42, 0.68)' : 'rgba(11, 15, 24, 0.985)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = isCurtainTool && isEditMode ? 'rgba(96, 165, 250, 0.85)' : 'rgba(148, 163, 184, 0.34)';
        ctx.lineWidth = 1.4;
        ctx.strokeRect(rx + 0.7, ry + 0.7, rw - 1.4, rh - 1.4);

        const labelText = c.label
          ? c.label
          : isCurtainTool && isEditMode
          ? 'Cloze Tape · Dbl-click label'
          : 'Tap to reveal';
        if (rw > 56 && rh > 20) {
          ctx.fillStyle = '#e2e8f0';
          ctx.font = "600 12px 'Plus Jakarta Sans', sans-serif";
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(labelText, rx + rw * 0.5, ry + rh * 0.5);
        }

        // Resize corner handles & delete button in Cloze Edit Mode
        if (isCurtainTool && isEditMode) {
          const corners = [
            [rx, ry],
            [rx + rw, ry],
            [rx, ry + rh],
            [rx + rw, ry + rh],
          ];
          for (const [hx, hy] of corners) {
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = '#3b82f6';
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.arc(hx, hy, 5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          if (rw > 28 && rh > 24) {
            ctx.fillStyle = '#f43f5e';
            ctx.beginPath();
            ctx.arc(rx + rw - 11, ry + 11, 9, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.font = "700 11px 'Plus Jakarta Sans', sans-serif";
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('×', rx + rw - 11, ry + 11.5);
          }
        }
      }
      ctx.restore();
    }

    if (this._curtainPreview) {
      const p = this._curtainPreview;
      ctx.save();
      ctx.fillStyle = 'rgba(59, 130, 246, 0.20)';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      const x = Math.min(p.x1, p.x2);
      const y = Math.min(p.y1, p.y2);
      const w = Math.abs(p.x2 - p.x1);
      const h = Math.abs(p.y2 - p.y1);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
  }

  render() {
    if (this._cacheDirty) {
      this._rebuildCache();
    }
    const ctx = this.ctx;
    const { CW, CH, DPR } = this.layout;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    // Single GPU blit of cached static committed annotations
    ctx.drawImage(this._cacheCanvas, 0, 0);

    ctx.save();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    // Draw dynamically excluded selected elements on top while moving/resizing
    if (this._cacheExclude && this._cacheExclude.size > 0) {
      if (this._cacheExclude.has(this.pageElement) && !this.bgCtx) {
        this.drawPageAndBorder(ctx);
      }
      if (!this.pg.annotationsHidden) {
        for (const el of this._cacheExclude) {
          if (el !== this.pageElement) drawElement(ctx, el);
        }
      }
    }

    // Active stroke/shape preview (Catmull-Rom smooth rAF layer)
    if (this.drawState) {
      drawElement(ctx, this.drawState);
    }

    // Interactive Solution Curtains overlay
    this.drawCurtains(ctx);

    // Eraser trail feedback
    if (this.eraserPath && this.eraserPath.length > 1) {
      ctx.save();
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.55)';
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(this.eraserPath[0].x, this.eraserPath[0].y);
      for (let i = 1; i < this.eraserPath.length; i++) {
        ctx.lineTo(this.eraserPath[i].x, this.eraserPath[i].y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Selection overlay & handles
    if (this.selection.length === 1) {
      const el = this.selection[0];
      const b = getBounds(el);
      const isPage = el === this.pageElement;
      ctx.strokeStyle = isPage ? 'rgba(59, 130, 246, 0.9)' : '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
      ctx.setLineDash([]);
      const handles = this.getResizeHandles(el);
      for (let i = 0; i < handles.length; i++) {
        const h = handles[i];
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(h.x, h.y, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    } else if (this.selection.length > 1) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < this.selection.length; i++) {
        const b = getBounds(this.selection[i]);
        if (b.x1 < minX) minX = b.x1;
        if (b.y1 < minY) minY = b.y1;
        if (b.x2 > maxX) maxX = b.x2;
        if (b.y2 > maxY) maxY = b.y2;
      }
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(minX, minY, maxX - minX, maxY - minY);
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  drawPageAndBorder(ctx) {
    const pe = this.pageElement;
    const w = pe.x2 - pe.x1;
    const h = pe.y2 - pe.y1;
    if (w <= 0 || h <= 0) return;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.22)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    drawBlankTemplate(ctx, pe.x1, pe.y1, w, h, this.pg.blankImage ? this.pg.blankTemplate || '' : '');
    ctx.restore();

    if (!this.pg.blankImage && this.pageImg && this.pageImg.complete && this.pageImg.naturalWidth > 0) {
      const cr = !this.pg.cropDisabled && this.pg.cropRect;
      if (cr && cr.w > 0.2 && cr.h > 0.2) {
        const iw = this.pageImg.naturalWidth;
        const ih = this.pageImg.naturalHeight;
        ctx.drawImage(this.pageImg, cr.x * iw, cr.y * ih, cr.w * iw, cr.h * ih, pe.x1, pe.y1, w, h);
      } else {
        ctx.drawImage(this.pageImg, pe.x1, pe.y1, w, h);
      }
    }

    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(pe.x1 + 0.5, pe.y1 + 0.5, w - 1, h - 1);
    // Whisper-subtle divider inviting rough laser writing in the open right margin
    if (this.layout.CW - pe.x2 > 110) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(pe.x2 + 22, pe.y1 + 8);
      ctx.lineTo(pe.x2 + 22, pe.y2 - 8);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  updateThumbnail() {
    if (this.hooks.onThumbnailDirty) this.hooks.onThumbnailDirty(this.pg);
  }

  setSelection(arr) {
    this.selection = arr || [];
    this.selected = this.selection.length === 1 ? this.selection[0] : null;
  }

  _snapshot() {
    return {
      elementsJson: JSON.stringify(
        this.elements.map((el) => {
          const c = { ...el };
          delete c._img;
          return c;
        })
      ),
      pageElement: this.pageElement ? { ...this.pageElement } : null,
      blankImage: !!this.pg.blankImage,
      baseDataUrl: this.pg.baseDataUrl || null,
    };
  }

  getPt(e) {
    const r = this.canvas.getBoundingClientRect();
    const sx = this.layout.CW / r.width;
    const sy = this.layout.CH / r.height;
    return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
  }

  attachEvents() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      this.hooks.onFocusPage(this.pg.id, this.block);
      this.onDown(e);
    });
    c.addEventListener('pointermove', (e) => {
      const ts = this.hooks.getToolState();
      const mode = this.hooks.getMode();
      const p = this.getPt(e);

      // Update active brush cursor ring preview on overlayCanvas (non-destructive)
      if (!this.mode && (ts.tool === 'pen' || ts.tool === 'highlighter' || ts.tool === 'eraser') && mode !== 'view') {
        this.brushCursorPos = p;
        this.renderLaser();
      } else if (this.brushCursorPos) {
        this.brushCursorPos = null;
        this.renderLaser();
      }

      // Spotlight Focus Beam follows pointer/stylus live on overlayCanvas
      if (ts.laserMode === 'spotlight' && (ts.tool === 'laser' || mode === 'view')) {
        this.spotlightPos = p;
        this.renderLaser();
        return;
      }

      if (ts.laserMode === 'pointer' && (mode === 'view' || mode === 'present' || (ts.tool === 'laser' && mode === 'edit'))) {
        if (!this.mode || this.mode === 'laser-pointer') this._updateLaserPointer(p);
        return;
      }
      this.onMove(e);
    });
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e));
    c.addEventListener('pointerleave', (e) => {
      if (this.brushCursorPos || this.spotlightPos) {
        this.brushCursorPos = null;
        this.spotlightPos = null;
        this.renderLaser();
      }
      if (this.mode) this.onUp(e);
    });
    c.addEventListener('dblclick', (e) => {
      const ts = this.hooks.getToolState();
      const p = this.getPt(e);
      // Double-click Cloze Tape in curtain edit mode to set/edit label
      if (ts.tool === 'curtain' && this.hooks.getMode() !== 'view') {
        const pe = this.pageElement;
        const pw = Math.max(1, pe.x2 - pe.x1);
        const ph = Math.max(1, pe.y2 - pe.y1);
        const list = Array.isArray(this.pg.curtains) ? this.pg.curtains : [];
        for (let i = list.length - 1; i >= 0; i--) {
          const cur = list[i];
          const rx = pe.x1 + cur.x * pw;
          const ry = pe.y1 + cur.y * ph;
          if (p.x >= rx && p.x <= rx + cur.w * pw && p.y >= ry && p.y <= ry + cur.h * ph) {
            if (typeof this.hooks.onPromptTapeLabel === 'function') {
              this.hooks.onPromptTapeLabel(cur.label || '').then((lbl) => {
                if (lbl !== null) {
                  cur.label = String(lbl).trim().slice(0, 40);
                  this.syncOcclusionAlias();
                  this.saveMeta();
                  this.scheduleRender();
                }
              });
            }
            return;
          }
        }
      }
      if (ts.tool !== 'select' || this.hooks.getMode() === 'view') return;
      for (let i = this.elements.length - 1; i >= 0; i--) {
        if (hitTest(this.elements[i], p.x, p.y)) {
          const el = this.elements[i];
          if (el.type === 'text') {
            this._editTextElement(el);
            return;
          }
          if (el.type === 'sticky') {
            this._editStickyElement(el);
            return;
          }
        }
      }
      if (this.pageElement && hitTest(this.pageElement, p.x, p.y)) {
        this.resetPageSize();
      }
    });
  }

  resetPageSize() {
    const { PAD, PW, PH } = this.layout;
    this.pageElement = { type: 'page', x1: PAD.left, y1: PAD.top, x2: PAD.left + PW, y2: PAD.top + PH };
    this.setSelection([this.pageElement]);
    this.pushUndo();
    this.saveMeta();
    this.invalidateCache();
    this.scheduleRender();
    this.hooks.onToast('Page reset', 'success');
  }

  getResizeHandles(el) {
    if (!isResizable(el)) return [];
    const b = getBounds(el);
    const cx = (b.x1 + b.x2) * 0.5;
    const cy = (b.y1 + b.y2) * 0.5;
    return [
      { name: 'nw', x: b.x1, y: b.y1, cursor: 'nwse-resize' },
      { name: 'n', x: cx, y: b.y1, cursor: 'ns-resize' },
      { name: 'ne', x: b.x2, y: b.y1, cursor: 'nesw-resize' },
      { name: 'e', x: b.x2, y: cy, cursor: 'ew-resize' },
      { name: 'se', x: b.x2, y: b.y2, cursor: 'nwse-resize' },
      { name: 's', x: cx, y: b.y2, cursor: 'ns-resize' },
      { name: 'sw', x: b.x1, y: b.y2, cursor: 'nesw-resize' },
      { name: 'w', x: b.x1, y: cy, cursor: 'ew-resize' },
    ];
  }

  syncOcclusionAlias() {
    const arr = Array.isArray(this.pg.curtains) ? this.pg.curtains : [];
    this.pg.curtains = arr;
    this.pg.occlusionTapes = arr;
  }

  setPalmRejection(enabled) {
    this._palmRejection = !!enabled;
    this.canvas.style.touchAction = this._palmRejection ? 'pan-x pan-y pinch-zoom' : (this._drawLocked ? 'none' : '');
  }

  clearOverlayLaser() {
    this.laserPoints = null;
    this.persistentLaserStrokes = [];
    this.spotlightPos = null;
    this.laserPointerPos = null;
    this.lassoPoints = null;
    if (this._laserRAF) {
      cancelAnimationFrame(this._laserRAF);
      this._laserRAF = null;
    }
    this.renderLaser();
  }

  _pointInPolygon(x, y, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-6) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  _elementInLasso(el, poly) {
    if (!el || !poly || poly.length < 3) return false;
    const b = getBounds(el);
    const cx = (b.x1 + b.x2) * 0.5;
    const cy = (b.y1 + b.y2) * 0.5;
    if (this._pointInPolygon(cx, cy, poly)) return true;
    const corners = [
      { x: b.x1, y: b.y1 },
      { x: b.x2, y: b.y1 },
      { x: b.x2, y: b.y2 },
      { x: b.x1, y: b.y2 },
    ];
    if (corners.some((pt) => this._pointInPolygon(pt.x, pt.y, poly))) return true;
    if (Array.isArray(el.points) && el.points.length > 0) {
      const step = Math.max(1, Math.floor(el.points.length / 18));
      for (let i = 0; i < el.points.length; i += step) {
        if (this._pointInPolygon(el.points[i].x, el.points[i].y, poly)) return true;
      }
    }
    return false;
  }

  _hitSelectionGroupBox(x, y) {
    if (this.selection.length < 2) return false;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (let i = 0; i < this.selection.length; i++) {
      const b = getBounds(this.selection[i]);
      if (b.x1 < x1) x1 = b.x1;
      if (b.y1 < y1) y1 = b.y1;
      if (b.x2 > x2) x2 = b.x2;
      if (b.y2 > y2) y2 = b.y2;
    }
    return x >= x1 - 8 && x <= x2 + 8 && y >= y1 - 8 && y <= y2 + 8;
  }

  revealAllCurtains() {
    const list = Array.isArray(this.pg.curtains) ? this.pg.curtains : [];
    list.forEach((c) => this._revealedCurtains.add(c.id));
    this.scheduleRender();
  }

  hideAllCurtains() {
    this._revealedCurtains.clear();
    this.scheduleRender();
  }

  renderLaser() {
    const ctx = this.laserCtx;
    const { DPR, CW, CH } = this.layout;
    const ts = this.hooks.getToolState();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, CW, CH);

    const color = hexToRgb(ts.laserColor);
    const size = ts.laserSize || 4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 1. Spotlight Focus Beam mode (dark veil + destination-out feathered cutout)
    if (ts.laserMode === 'spotlight' && this.spotlightPos && (ts.tool === 'laser' || this.hooks.getMode() === 'view')) {
      const { x, y } = this.spotlightPos;
      const shape = ts.spotlightShape || 'circle';
      const radius = Math.max(48, Math.min(280, ts.spotlightSize || 110));
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
      ctx.fillRect(0, 0, CW, CH);
      ctx.globalCompositeOperation = 'destination-out';
      if (shape === 'rect') {
        const w = radius * 2.5;
        const h = radius * 1.15;
        ctx.fillStyle = 'rgba(0,0,0,1)';
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x - w / 2, y - h / 2, w, h, 14) : ctx.rect(x - w / 2, y - h / 2, w, h);
        ctx.fill();
      } else {
        const g = ctx.createRadialGradient(x, y, radius * 0.58, x, y, radius);
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. Persistent Page Laser strokes (Teach & Wipe Mode)
    if (this.persistentLaserStrokes && this.persistentLaserStrokes.length > 0) {
      for (let s = 0; s < this.persistentLaserStrokes.length; s++) {
        const st = this.persistentLaserStrokes[s];
        if (!st || st.points.length < 2) continue;
        const sc = hexToRgb(st.color || ts.laserColor);
        ctx.beginPath();
        ctx.moveTo(st.points[0].x, st.points[0].y);
        for (let i = 1; i < st.points.length; i++) {
          ctx.lineTo(st.points[i].x, st.points[i].y);
        }
        ctx.strokeStyle = `rgba(${sc.r},${sc.g},${sc.b},0.35)`;
        ctx.lineWidth = (st.size || size) * 2.2;
        ctx.stroke();
        ctx.strokeStyle = `rgba(${sc.r},${sc.g},${sc.b},0.94)`;
        ctx.lineWidth = st.size || size;
        ctx.stroke();
      }
    }

    // 3. Fading Trail Laser beam
    if (this.laserPoints && this.laserPoints.length >= 2) {
      const fadeMs = ts.laserFade || 700;
      const now = performance.now();
      for (let i = 1; i < this.laserPoints.length; i++) {
        const p1 = this.laserPoints[i - 1];
        const p2 = this.laserPoints[i];
        const a = Math.max(0, 1 - (now - p2.t) / fadeMs);
        if (a <= 0) continue;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.strokeStyle = `rgba(${color.r},${color.g},${color.b},${a * 0.35})`;
        ctx.lineWidth = size * 2.2;
        ctx.stroke();
        ctx.strokeStyle = `rgba(${color.r},${color.g},${color.b},${a})`;
        ctx.lineWidth = size;
        ctx.stroke();
      }
    }

    // 4. Active Brush Cursor ring preview (non-destructive overlay)
    if (this.brushCursorPos && !this.mode && this.hooks.getMode() !== 'view') {
      const bp = this.brushCursorPos;
      const r = ts.tool === 'eraser' ? 14 : ts.tool === 'highlighter' ? Math.max(6, ts.strokeWidth * 2.2) : Math.max(2.5, ts.strokeWidth * 0.65);
      ctx.save();
      ctx.beginPath();
      ctx.arc(bp.x, bp.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = ts.tool === 'eraser' ? 'rgba(244, 63, 94, 0.85)' : (ts.color || '#3b82f6');
      ctx.lineWidth = 1.4;
      ctx.globalAlpha = 0.72;
      ctx.stroke();
      ctx.restore();
    }

    // 5. Freehand Lasso loop outline (ephemeral overlay only)
    if (this.lassoPoints && this.lassoPoints.length >= 2) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(this.lassoPoints[0].x, this.lassoPoints[0].y);
      for (let i = 1; i < this.lassoPoints.length; i++) {
        ctx.lineTo(this.lassoPoints[i].x, this.lassoPoints[i].y);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(99, 102, 241, 0.10)';
      ctx.fill();
      ctx.strokeStyle = '#818cf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.stroke();
      ctx.restore();
    }
  }

  startLaserAnim() {
    if (this._laserRAF) return;
    const tick = () => {
      if (!this.laserPoints) {
        this._laserRAF = null;
        return;
      }
      const now = performance.now();
      const fadeMs = this.hooks.getToolState().laserFade || 700;
      this.laserPoints = this.laserPoints.filter((p) => now - p.t < fadeMs);
      this.renderLaser();
      if (this.laserPoints.length > 0) {
        this._laserRAF = requestAnimationFrame(tick);
      } else {
        this.laserPoints = null;
        this.renderLaser();
        this._laserRAF = null;
      }
    };
    this._laserRAF = requestAnimationFrame(tick);
  }

  _updateLaserPointer(p) {
    this.laserPointerPos = { x: p.x, y: p.y, t: performance.now() };
    if (!this._pointerRAF) {
      const tick = () => {
        this.renderLaserPointer();
        if (this.laserPointerPos) {
          const elapsed = performance.now() - this.laserPointerPos.t;
          if (elapsed < this.hooks.getToolState().laserFade) {
            this._pointerRAF = requestAnimationFrame(tick);
          } else {
            this.laserPointerPos = null;
            this.renderLaserPointer();
            this._pointerRAF = null;
          }
        } else {
          this._pointerRAF = null;
        }
      };
      this._pointerRAF = requestAnimationFrame(tick);
    }
  }

  renderLaserPointer() {
    const ctx = this.laserCtx;
    const { DPR, CW, CH } = this.layout;
    const ts = this.hooks.getToolState();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, CW, CH);
    if (!this.laserPointerPos) return;
    const { x, y, t } = this.laserPointerPos;
    const a = Math.max(0, 1 - (performance.now() - t) / ts.laserFade);
    if (a <= 0) return;

    const color = hexToRgb(ts.laserColor);
    const size = Math.max(10, ts.laserSize * 4);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, size);
    grad.addColorStop(0, `rgba(${color.r},${color.g},${color.b},${a})`);
    grad.addColorStop(0.45, `rgba(${color.r},${color.g},${color.b},${a * 0.5})`);
    grad.addColorStop(1, `rgba(${color.r},${color.g},${color.b},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = `rgba(255,255,255,${a})`;
    ctx.beginPath();
    ctx.arc(x, y, Math.max(2, ts.laserSize * 0.7), 0, Math.PI * 2);
    ctx.fill();
  }

  _freeEraseAt(x, y) {
    const r = 16;
    const r2 = r * r;
    let changed = false;
    const newEls = [];
    for (let i = 0; i < this.elements.length; i++) {
      const el = this.elements[i];
      if (el.type === 'pen' || el.type === 'highlighter') {
        const pts = el.points || [];
        let touched = false;
        for (let j = 0; j < pts.length; j++) {
          const dx = pts[j].x - x;
          const dy = pts[j].y - y;
          if (dx * dx + dy * dy < r2) {
            touched = true;
            break;
          }
        }
        if (!touched) {
          newEls.push(el);
          continue;
        }
        changed = true;
        let cur = [];
        for (let j = 0; j < pts.length; j++) {
          const dx = pts[j].x - x;
          const dy = pts[j].y - y;
          if (dx * dx + dy * dy < r2) {
            if (cur.length > 1) newEls.push({ ...el, points: cur });
            cur = [];
          } else {
            cur.push(pts[j]);
          }
        }
        if (cur.length > 1) newEls.push({ ...el, points: cur });
      } else {
        if (!hitTest(el, x, y)) newEls.push(el);
        else changed = true;
      }
    }
    if (changed) {
      this.elements = newEls;
      this.invalidateCache();
    }
  }

  onDown(e) {
    const mode = this.hooks.getMode();
    const ts = this.hooks.getToolState();
    const tool = ts.tool;

    // Unified Input & Gesture Arbitrator
    this._activePointers.set(e.pointerId, e.pointerType || 'mouse');
    if (e.pointerType === 'pen') {
      this._penActive = true;
    } else if (e.pointerType === 'touch') {
      // True Stylus-First Palm Rejection: when ON, route ALL touch strictly to pan/pinch-zoom
      if (this._palmRejection) {
        this.gestureState = 'PANNING';
        return;
      }
      if (this._penActive) return;
      let touchCount = 0;
      for (const type of this._activePointers.values()) {
        if (type === 'touch') touchCount++;
      }
      if (touchCount >= 2 && !this._drawLocked) {
        this.gestureState = 'PINCH_ZOOM';
        if (this.mode === 'draw-pen' || this.mode === 'draw-shape' || this.mode === 'curtain-draw') {
          this.drawState = null;
          this._curtainPreview = null;
          this.mode = null;
          this.scheduleRender();
        }
        return;
      }
    }

    // Allow native smooth 1-finger scrolling in pan mode on touch unless Draw-Locked
    if (tool === 'pan' && mode !== 'view' && e.pointerType === 'touch' && !this._drawLocked) {
      this.gestureState = 'PANNING';
      return;
    }
    this.gestureState = (tool === 'pen' || tool === 'highlighter' || tool === 'eraser' || tool === 'rect' || tool === 'line' || tool === 'arrow' || tool === 'curtain') ? 'DRAWING' : 'IDLE';

    e.preventDefault();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch (_) {}

    if (mode === 'view' && this.hooks.isMobile() && !e.isPrimary) return;

    this.hooks.onClearPageSelection();

    const p = this.getPt(e);
    this._currentTool = tool;

    // Interactive Solution Curtain tap-to-reveal check (Revision / View mode or non-curtain click)
    const curtains = Array.isArray(this.pg.curtains) ? this.pg.curtains : [];
    if (curtains.length > 0 && tool !== 'curtain' && (mode === 'view' || tool === 'select' || tool === 'pan')) {
      const pe = this.pageElement;
      const pw = Math.max(1, pe.x2 - pe.x1);
      const ph = Math.max(1, pe.y2 - pe.y1);
      for (let i = curtains.length - 1; i >= 0; i--) {
        const c = curtains[i];
        const rx = pe.x1 + c.x * pw;
        const ry = pe.y1 + c.y * ph;
        const rw = c.w * pw;
        const rh = c.h * ph;
        if (p.x >= rx && p.x <= rx + rw && p.y >= ry && p.y <= ry + rh) {
          if (this._revealedCurtains.has(c.id)) {
            this._revealedCurtains.delete(c.id);
          } else {
            this._revealedCurtains.add(c.id);
            this.pg.curtainRevealedCount = (this.pg.curtainRevealedCount || 0) + 1;
            this.saveMeta();
          }
          this.scheduleRender();
          return;
        }
      }
    }

    // Sticky Note Pin/Collapse button & Collapsed Pin click-to-expand check
    if (tool !== 'eraser' && tool !== 'pen' && tool !== 'highlighter' && tool !== 'curtain' && tool !== 'laser') {
      for (let i = this.elements.length - 1; i >= 0; i--) {
        const el = this.elements[i];
        if (el.type !== 'sticky') continue;
        if (el.collapsed) {
          const cx = el.x1 + STICKY_PIN_SIZE / 2;
          const cy = el.y1 + STICKY_PIN_SIZE / 2;
          if (Math.hypot(p.x - cx, p.y - cy) <= STICKY_PIN_SIZE / 2 + 6) {
            this._stickyPinTap = { el, x: p.x, y: p.y, t: Date.now() };
            this.selection = [el];
            this.selected = el;
            this.mode = 'move';
            this._moveStart = {
              x: p.x,
              y: p.y,
              snapshots: [{ el, x1: el.x1, y1: el.y1, x2: el.x2, y2: el.y2, points: null }],
            };
            this.invalidateCache(new Set([el]));
            this.scheduleRender();
            return;
          }
        } else if (mode !== 'view') {
          const w = Math.max(96, el.x2 - el.x1);
          const px = el.x1 + w - 13;
          const py = el.y1 + 11;
          if (Math.hypot(p.x - px, p.y - py) <= 13) {
            el.collapsed = true;
            this.setSelection([]);
            this.pushUndo();
            this.saveElements();
            this.invalidateCache();
            this.scheduleRender();
            this.hooks.onToast?.('Sticky note pinned', 'success');
            return;
          }
          // Bottom-right corner quick resize handle (even without prior selection)
          const h = Math.max(64, el.y2 - el.y1);
          if (Math.abs(p.x - (el.x1 + w)) < 16 && Math.abs(p.y - (el.y1 + h)) < 16) {
            this.selection = [el];
            this.selected = el;
            this.mode = 'resize';
            this._resizeHandle = 'se';
            this._resizeStart = {
              x: p.x,
              y: p.y,
              snap: { x1: el.x1, y1: el.y1, x2: el.x2, y2: el.y2, size: el.size },
            };
            this.invalidateCache(new Set([el]));
            return;
          }
        }
      }
    }

    if (mode === 'view') {
      if (ts.laserMode === 'pointer') {
        this.mode = 'laser-pointer';
        this._updateLaserPointer(p);
        return;
      }
      if (ts.laserMode === 'spotlight') {
        this.spotlightPos = p;
        this.renderLaser();
        return;
      }
      if (ts.laserMode === 'persistent') {
        this.mode = 'laser-persistent';
        this._activePersistentStroke = {
          color: ts.laserColor,
          size: ts.laserSize || 4,
          points: [{ x: p.x, y: p.y }],
        };
        this.persistentLaserStrokes.push(this._activePersistentStroke);
        this.renderLaser();
        return;
      }
      this.mode = 'laser';
      this.laserPoints = [{ x: p.x, y: p.y, t: performance.now() }];
      this.startLaserAnim();
      return;
    }

    if (tool === 'curtain') {
      const pe = this.pageElement;
      const pw = Math.max(1, pe.x2 - pe.x1);
      const ph = Math.max(1, pe.y2 - pe.y1);
      // Check delete (×) and corner resize handles on existing Cloze Tapes
      for (let i = curtains.length - 1; i >= 0; i--) {
        const c = curtains[i];
        const rx = pe.x1 + c.x * pw;
        const ry = pe.y1 + c.y * ph;
        const rw = c.w * pw;
        const rh = c.h * ph;
        if (Math.hypot(p.x - (rx + rw - 11), p.y - (ry + 11)) <= 14) {
          this.pg.curtains.splice(i, 1);
          this.syncOcclusionAlias();
          this._revealedCurtains.delete(c.id);
          this.saveMeta();
          this.scheduleRender();
          return;
        }
        const cornerMap = [
          ['nw', rx, ry],
          ['ne', rx + rw, ry],
          ['sw', rx, ry + rh],
          ['se', rx + rw, ry + rh],
        ];
        for (const [cname, hx, hy] of cornerMap) {
          if (Math.hypot(p.x - hx, p.y - hy) <= 13) {
            this.mode = 'curtain-resize';
            this._curtainResize = { idx: i, corner: cname, orig: { x: rx, y: ry, x2: rx + rw, y2: ry + rh } };
            return;
          }
        }
        if (p.x >= rx && p.x <= rx + rw && p.y >= ry && p.y <= ry + rh) {
          this.mode = 'curtain-move';
          this._curtainMove = { idx: i, sx: p.x, sy: p.y, ox: rx, oy: ry, rw, rh };
          return;
        }
      }
      this.mode = 'curtain-draw';
      this._curtainPreview = { x1: p.x, y1: p.y, x2: p.x, y2: p.y };
      this.scheduleRender();
      return;
    }

    if (tool === 'pan') {
      this.mode = 'pan';
      const sc = document.getElementById('docScroll');
      this._panStart = { x: e.clientX, y: e.clientY, sl: sc.scrollLeft, st: sc.scrollTop };
      return;
    }

    if (tool === 'select') {
      if (this.selection.length === 1) {
        const sel = this.selection[0];
        const handles = this.getResizeHandles(sel);
        for (let i = 0; i < handles.length; i++) {
          const h = handles[i];
          if (Math.abs(p.x - h.x) < 18 && Math.abs(p.y - h.y) < 18) {
            this.mode = 'resize';
            this._resizeHandle = h.name;
            this._resizeStart = {
              x: p.x,
              y: p.y,
              snap: { x1: sel.x1, y1: sel.y1, x2: sel.x2, y2: sel.y2, size: sel.size },
            };
            this.invalidateCache(new Set([sel]));
            return;
          }
        }
      }

      let hit = null;
      for (let i = this.elements.length - 1; i >= 0; i--) {
        if (hitTest(this.elements[i], p.x, p.y)) {
          hit = this.elements[i];
          break;
        }
      }

      if (hit || this._hitSelectionGroupBox(p.x, p.y)) {
        if (hit && e.shiftKey) {
          const idx = this.selection.indexOf(hit);
          if (idx >= 0) this.selection.splice(idx, 1);
          else this.selection.push(hit);
          this.selected = this.selection.length === 1 ? this.selection[0] : null;
        } else if (hit && !this.selection.includes(hit)) {
          this.selection = [hit];
          this.selected = hit;
        }
        if (this.selection.length > 0) {
          this.mode = 'move';
          this._moveStart = {
            x: p.x,
            y: p.y,
            snapshots: this.selection.map((el) => ({
              el,
              x1: el.x1,
              y1: el.y1,
              x2: el.x2,
              y2: el.y2,
              points: el.points ? el.points.map((pt) => ({ ...pt })) : null,
            })),
          };
          this.invalidateCache(new Set(this.selection));
          this.scheduleRender();
        }
        return;
      }

      // Dragging on empty space outside the page OR Shift+drag starts freehand Lasso multi-select
      if (!e.shiftKey && this.pageElement && hitTest(this.pageElement, p.x, p.y)) {
        this.selection = [this.pageElement];
        this.selected = this.pageElement;
        this.mode = 'move';
        this._moveStart = {
          x: p.x,
          y: p.y,
          snapshots: [{ el: this.pageElement, x1: this.pageElement.x1, y1: this.pageElement.y1, x2: this.pageElement.x2, y2: this.pageElement.y2, points: null }],
        };
        this.invalidateCache(new Set(this.selection));
        this.scheduleRender();
        return;
      }

      // Freehand Lasso loop on empty space (also clears selection on a simple tap)
      this.mode = 'lasso';
      this.lassoPoints = [{ x: p.x, y: p.y }];
      this.renderLaser();
      return;
    }

    if (tool === 'laser') {
      if (ts.laserMode === 'pointer') {
        this.mode = 'laser-pointer';
        this._updateLaserPointer(p);
        return;
      }
      if (ts.laserMode === 'spotlight') {
        this.spotlightPos = p;
        this.renderLaser();
        return;
      }
      if (ts.laserMode === 'persistent') {
        this.mode = 'laser-persistent';
        this._activePersistentStroke = {
          color: ts.laserColor,
          size: ts.laserSize || 4,
          points: [{ x: p.x, y: p.y }],
        };
        this.persistentLaserStrokes.push(this._activePersistentStroke);
        this.renderLaser();
        return;
      }
      this.mode = 'laser';
      this.laserPoints = [{ x: p.x, y: p.y, t: performance.now() }];
      this.startLaserAnim();
      return;
    }

    if (tool === 'pen' || tool === 'highlighter') {
      this.mode = 'draw-pen';
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0;
      const tiltMag = e.pointerType === 'pen' ? Math.hypot(e.tiltX || 0, e.tiltY || 0) : 0;
      this.drawState = {
        type: tool,
        points: [{
          x: Math.round(p.x * 10) / 10,
          y: Math.round(p.y * 10) / 10,
          t: Math.round(performance.now()),
          ...(pressure ? { p: Number(pressure.toFixed(2)) } : {}),
          ...(tiltMag > 2 ? { tl: Math.round(tiltMag) } : {}),
        }],
        color: ts.color,
        width: tool === 'highlighter' ? ts.strokeWidth * 5 : ts.strokeWidth,
        opacity: tool === 'highlighter' ? 0.38 : 1,
      };
      this.scheduleRender();
      return;
    }

    if (tool === 'rect' || tool === 'line' || tool === 'arrow') {
      this.mode = 'draw-shape';
      this.drawState = {
        type: tool,
        x1: p.x,
        y1: p.y,
        x2: p.x,
        y2: p.y,
        color: ts.color,
        fill: ts.fill,
        fillColor: ts.fillColor,
        width: ts.strokeWidth,
        style: ts.strokeStyle,
      };
      this.scheduleRender();
      return;
    }

    if (tool === 'eraser') {
      this.mode = 'erase';
      this.eraserPath = [{ x: p.x, y: p.y }];
      this._eraseChanged = false;
      this.scheduleRender();
      return;
    }

    if (tool === 'text') {
      this.openTextEditor(p.x, p.y);
      return;
    }

    if (tool === 'sticky') {
      this.createSticky(p.x, p.y);
      return;
    }

    if (tool === 'image') {
      this.hooks.onInsertImage(this, p.x, p.y);
    }
  }

  onMove(e) {
    if (this.hooks.isGestureActive()) return;
    const ts = this.hooks.getToolState();
    const mode = this.hooks.getMode();

    if (!this.mode && ts.tool === 'select' && mode !== 'view') {
      const p = this.getPt(e);
      let cur = 'default';
      if (this.selection.length === 1) {
        const handles = this.getResizeHandles(this.selection[0]);
        for (let i = 0; i < handles.length; i++) {
          if (Math.abs(p.x - handles[i].x) < 18 && Math.abs(p.y - handles[i].y) < 18) {
            cur = handles[i].cursor;
            break;
          }
        }
      }
      if (cur === 'default') {
        for (let i = this.elements.length - 1; i >= 0; i--) {
          if (hitTest(this.elements[i], p.x, p.y)) {
            cur = 'move';
            break;
          }
        }
      }
      if (cur === 'default' && this.pageElement && hitTest(this.pageElement, p.x, p.y)) {
        cur = 'move';
      }
      this.canvas.style.cursor = cur;
      return;
    }

    if (!this.mode) return;

    if (this.mode === 'pan') {
      const sc = document.getElementById('docScroll');
      sc.scrollLeft = this._panStart.sl - (e.clientX - this._panStart.x);
      sc.scrollTop = this._panStart.st - (e.clientY - this._panStart.y);
      return;
    }

    const p = this.getPt(e);

    if (this.mode === 'laser-pointer') {
      this._updateLaserPointer(p);
      return;
    }

    if (this.mode === 'lasso' && this.lassoPoints) {
      const last = this.lassoPoints[this.lassoPoints.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 3) {
        this.lassoPoints.push({ x: p.x, y: p.y });
        this.renderLaser();
      }
      return;
    }

    if (this.mode === 'laser') {
      this.laserPoints.push({ x: p.x, y: p.y, t: performance.now() });
      return;
    }

    if (this.mode === 'laser-persistent' && this._activePersistentStroke) {
      this._activePersistentStroke.points.push({ x: p.x, y: p.y });
      this.renderLaser();
      return;
    }

    if (this.mode === 'curtain-draw' && this._curtainPreview) {
      this._curtainPreview.x2 = p.x;
      this._curtainPreview.y2 = p.y;
      this.scheduleRender();
      return;
    }

    if (this.mode === 'curtain-resize' && this._curtainResize) {
      const { idx, corner, orig } = this._curtainResize;
      const cur = this.pg.curtains[idx];
      if (!cur) return;
      const pe = this.pageElement;
      const pw = Math.max(1, pe.x2 - pe.x1);
      const ph = Math.max(1, pe.y2 - pe.y1);
      let x1 = orig.x, y1 = orig.y, x2 = orig.x2, y2 = orig.y2;
      if (corner.includes('w')) x1 = Math.max(pe.x1, Math.min(orig.x2 - 20, p.x));
      if (corner.includes('e')) x2 = Math.min(pe.x2, Math.max(orig.x + 20, p.x));
      if (corner.includes('n')) y1 = Math.max(pe.y1, Math.min(orig.y2 - 16, p.y));
      if (corner.includes('s')) y2 = Math.min(pe.y2, Math.max(orig.y + 16, p.y));
      cur.x = Number(((x1 - pe.x1) / pw).toFixed(4));
      cur.y = Number(((y1 - pe.y1) / ph).toFixed(4));
      cur.w = Number(((x2 - x1) / pw).toFixed(4));
      cur.h = Number(((y2 - y1) / ph).toFixed(4));
      this.scheduleRender();
      return;
    }

    if (this.mode === 'curtain-move' && this._curtainMove) {
      const { idx, sx, sy, ox, oy, rw, rh } = this._curtainMove;
      const cur = this.pg.curtains[idx];
      if (!cur) return;
      const pe = this.pageElement;
      const pw = Math.max(1, pe.x2 - pe.x1);
      const ph = Math.max(1, pe.y2 - pe.y1);
      const nx = Math.max(pe.x1, Math.min(pe.x2 - rw, ox + (p.x - sx)));
      const ny = Math.max(pe.y1, Math.min(pe.y2 - rh, oy + (p.y - sy)));
      cur.x = Number(((nx - pe.x1) / pw).toFixed(4));
      cur.y = Number(((ny - pe.y1) / ph).toFixed(4));
      this.scheduleRender();
      return;
    }

    if (this.mode === 'draw-pen') {
      if ((this._penActive || this._palmRejection) && e.pointerType === 'touch') return;
      const pts = this.drawState.points;
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 1.4) {
        const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0;
        const tiltMag = e.pointerType === 'pen' ? Math.hypot(e.tiltX || 0, e.tiltY || 0) : 0;
        pts.push({
          x: Math.round(p.x * 10) / 10,
          y: Math.round(p.y * 10) / 10,
          t: Math.round(performance.now()),
          ...(pressure ? { p: Number(pressure.toFixed(2)) } : {}),
          ...(tiltMag > 2 ? { tl: Math.round(tiltMag) } : {}),
        });
        this.scheduleRender();
      }
      return;
    }

    if (this.mode === 'draw-shape') {
      this.drawState.x2 = p.x;
      this.drawState.y2 = p.y;
      this.scheduleRender();
      return;
    }

    if (this.mode === 'move' && this.selection.length > 0) {
      const dx = p.x - this._moveStart.x;
      const dy = p.y - this._moveStart.y;
      for (let i = 0; i < this._moveStart.snapshots.length; i++) {
        const s = this._moveStart.snapshots[i];
        const el = s.el;
        if (el.type === 'pen' || el.type === 'highlighter') {
          if (s.points) {
            el.points = s.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
          }
        } else {
          el.x1 = s.x1 + dx;
          el.y1 = s.y1 + dy;
          el.x2 = s.x2 + dx;
          el.y2 = s.y2 + dy;
        }
      }
      this.scheduleRender();
      return;
    }

    if (this.mode === 'resize' && this.selection.length === 1) {
      const s = this._resizeStart.snap;
      const el = this.selection[0];
      const h = this._resizeHandle;
      const keepAspect = (el.type === 'image' || el.type === 'page') && !this.hooks.isShiftHeld();
      const mL = h.includes('w'), mR = h.includes('e'), mT = h.includes('n'), mB = h.includes('s');
      const isCorner = (mL || mR) && (mT || mB);
      let x1 = s.x1, y1 = s.y1, x2 = s.x2, y2 = s.y2;
      if (mL) x1 = p.x;
      if (mR) x2 = p.x;
      if (mT) y1 = p.y;
      if (mB) y2 = p.y;
      let nX1 = Math.min(x1, x2), nY1 = Math.min(y1, y2), nX2 = Math.max(x1, x2), nY2 = Math.max(y1, y2);

      if (keepAspect) {
        const oW = Math.max(s.x2 - s.x1, 1);
        const oH = Math.max(s.y2 - s.y1, 1);
        const aspect = oW / oH;
        if (isCorner) {
          const nW = nX2 - nX1;
          const nH = nY2 - nY1;
          let fW, fH;
          if (nW / aspect > nH) {
            fW = nW;
            fH = nW / aspect;
          } else {
            fH = nH;
            fW = nH * aspect;
          }
          if (mL) { nX1 = s.x2 - fW; nX2 = s.x2; } else { nX1 = s.x1; nX2 = s.x1 + fW; }
          if (mT) { nY1 = s.y2 - fH; nY2 = s.y2; } else { nY1 = s.y1; nY2 = s.y1 + fH; }
        } else if (mL || mR) {
          const fW = nX2 - nX1;
          const fH = fW / aspect;
          if (mL) { nX1 = s.x2 - fW; nX2 = s.x2; } else { nX1 = s.x1; nX2 = s.x1 + fW; }
          const cy = (s.y1 + s.y2) * 0.5;
          nY1 = cy - fH * 0.5;
          nY2 = cy + fH * 0.5;
        } else {
          const fH = nY2 - nY1;
          const fW = fH * aspect;
          if (mT) { nY1 = s.y2 - fH; nY2 = s.y2; } else { nY1 = s.y1; nY2 = s.y1 + fH; }
          const cx = (s.x1 + s.x2) * 0.5;
          nX1 = cx - fW * 0.5;
          nX2 = cx + fW * 0.5;
        }
      } else if (el.type === 'text') {
        const oH = Math.max(s.y2 - s.y1, 20);
        const nH = Math.max(nY2 - nY1, 20);
        el.size = Math.max(10, Math.min(200, (s.size || 18) * (nH / oH)));
      }

      const { CW, CH } = this.layout;
      nX1 = Math.max(0, Math.min(nX1, CW - 20));
      nY1 = Math.max(0, Math.min(nY1, CH - 20));
      nX2 = Math.max(nX1 + 20, Math.min(nX2, CW));
      nY2 = Math.max(nY1 + 20, Math.min(nY2, CH));
      el.x1 = nX1;
      el.y1 = nY1;
      el.x2 = nX2;
      el.y2 = nY2;
      this.scheduleRender();
      return;
    }

    if (this.mode === 'erase') {
      this.eraserPath.push({ x: p.x, y: p.y });
      if (this.eraserPath.length > 24) this.eraserPath.shift();
      if (ts.eraserMode === 'full') {
        const before = this.elements.length;
        this.elements = this.elements.filter((el) => !hitTest(el, p.x, p.y));
        if (this.elements.length !== before) {
          this._eraseChanged = true;
          this.invalidateCache();
        }
      } else {
        this._freeEraseAt(p.x, p.y);
        this._eraseChanged = true;
      }
      this.scheduleRender();
    }
  }

  onUp(e) {
    this._activePointers.delete(e.pointerId);
    if (e.pointerType === 'pen') this._penActive = false;

    const m = this.mode;
    const tool = this._currentTool;
    this.mode = null;
    this._currentTool = null;
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch (_) {}

    if (m === 'pan' || m === 'laser' || m === 'laser-pointer') {
      this.gestureState = 'IDLE';
      return;
    }

    if (m === 'lasso') {
      const poly = this.lassoPoints || [];
      this.lassoPoints = null;
      this.gestureState = 'IDLE';
      if (poly.length >= 4) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (let i = 0; i < poly.length; i++) {
          if (poly[i].x < minX) minX = poly[i].x;
          if (poly[i].x > maxX) maxX = poly[i].x;
          if (poly[i].y < minY) minY = poly[i].y;
          if (poly[i].y > maxY) maxY = poly[i].y;
        }
        if (Math.hypot(maxX - minX, maxY - minY) >= 12) {
          const hits = this.elements.filter((el) => this._elementInLasso(el, poly));
          this.selection = hits;
          this.selected = hits.length === 1 ? hits[0] : null;
          if (hits.length > 0 && this.hooks.onToast) {
            this.hooks.onToast(`Selected ${hits.length} item${hits.length === 1 ? '' : 's'} — drag to move`);
          }
        } else {
          this.selection = [];
          this.selected = null;
        }
      } else {
        this.selection = [];
        this.selected = null;
      }
      this.renderLaser();
      this.invalidateCache();
      this.scheduleRender();
      return;
    }

    if (m === 'laser-persistent') {
      this._activePersistentStroke = null;
      this.gestureState = 'IDLE';
      return;
    }

    if (m === 'curtain-resize' || m === 'curtain-move') {
      this._curtainResize = null;
      this._curtainMove = null;
      this.gestureState = 'IDLE';
      this.syncOcclusionAlias();
      this.saveMeta();
      this.scheduleRender();
      return;
    }

    if (m === 'curtain-draw' && this._curtainPreview) {
      const cp = this._curtainPreview;
      this._curtainPreview = null;
      this.gestureState = 'IDLE';
      const pe = this.pageElement;
      const pw = Math.max(1, pe.x2 - pe.x1);
      const ph = Math.max(1, pe.y2 - pe.y1);
      const x1 = Math.max(pe.x1, Math.min(cp.x1, cp.x2));
      const y1 = Math.max(pe.y1, Math.min(cp.y1, cp.y2));
      const x2 = Math.min(pe.x2, Math.max(cp.x1, cp.x2));
      const y2 = Math.min(pe.y2, Math.max(cp.y1, cp.y2));
      if (x2 - x1 >= 18 && y2 - y1 >= 14) {
        if (!Array.isArray(this.pg.curtains)) this.pg.curtains = [];
        this.pg.curtains.push({
          id: 'cur_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          x: Number(((x1 - pe.x1) / pw).toFixed(4)),
          y: Number(((y1 - pe.y1) / ph).toFixed(4)),
          w: Number(((x2 - x1) / pw).toFixed(4)),
          h: Number(((y2 - y1) / ph).toFixed(4)),
          label: '',
        });
        this.syncOcclusionAlias();
        this.saveMeta();
        if (this.hooks.onToast) this.hooks.onToast('Cloze Tape added', 'success');
      }
      this.scheduleRender();
      return;
    }
    this.gestureState = 'IDLE';

    if (m === 'draw-pen' || m === 'draw-shape') {
      if (this.drawState) {
        const b = getBounds(this.drawState);
        const isDot = this.drawState.type === 'pen' && this.drawState.points.length === 1;
        if (isDot || Math.abs(b.x2 - b.x1) > 1.5 || Math.abs(b.y2 - b.y1) > 1.5) {
          this.elements.push(this.drawState);
          this.pushUndo();
          this.saveElements();
        }
      }
      this.drawState = null;
      this.invalidateCache();
      this.scheduleRender();
    } else if (m === 'erase') {
      this.eraserPath = null;
      if (this._eraseChanged) {
        this.pushUndo();
        this.saveElements();
      }
      this.invalidateCache();
      this.scheduleRender();
    } else if (m === 'move' || m === 'resize') {
      const movedPage = this.selection.includes(this.pageElement);
      this.invalidateCache();
      this.scheduleRender();
      this.pushUndo();
      if (movedPage) this.saveMeta();
      if (this.selection.some((el) => el !== this.pageElement)) this.saveElements();
    }

    // Collapsed Sticky Note Pin: tap (< 6px move) expands it; drag moves its pin position!
    if (this._stickyPinTap) {
      const tap = this._stickyPinTap;
      this._stickyPinTap = null;
      const pt = this.getPt(e);
      if (Math.hypot(pt.x - tap.x, pt.y - tap.y) < 7 && Date.now() - tap.t < 420) {
        tap.el.collapsed = false;
        this.pushUndo();
        this.saveElements();
        this.invalidateCache();
        this.scheduleRender();
      }
    }

    if (this.hooks.getMode() !== 'view' && tool && tool !== 'select' && tool !== 'pan') {
      this.hooks.onReturnToDefault();
    }
  }

  openTextEditor(x, y) {
    this._closeEditOverlay();
    const ts = this.hooks.getToolState();
    const ta = document.createElement('textarea');
    ta.className = 'inlineText';
    ta.style.left = x + 'px';
    ta.style.top = y + 'px';
    ta.style.fontSize = '16px';
    ta.style.color = ts.color;
    ta.rows = 1;
    this.block.appendChild(ta);
    ta.focus();
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 'px';
    });
    const finish = () => {
      if (ta.value.trim()) {
        this.elements.push({
          type: 'text',
          x1: x,
          y1: y,
          x2: x + Math.max(120, ta.scrollWidth),
          y2: y + Math.max(30, ta.scrollHeight),
          text: ta.value,
          color: ts.color,
          size: 18,
        });
        this.pushUndo();
        this.saveElements();
        this.invalidateCache();
        this.scheduleRender();
      }
      ta.remove();
      this.editOverlay = null;
      this.hooks.onReturnToDefault();
    };
    ta.addEventListener('blur', finish);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ta.value = '';
        ta.blur();
      }
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        ta.blur();
      }
    });
    this.editOverlay = ta;
  }

  _editTextElement(el) {
    this._closeEditOverlay();
    const ta = document.createElement('textarea');
    ta.className = 'inlineText';
    ta.style.left = el.x1 + 'px';
    ta.style.top = el.y1 + 'px';
    ta.style.fontSize = (el.size || 18) + 'px';
    ta.style.color = el.color;
    ta.value = el.text || '';
    this.block.appendChild(ta);
    ta.focus();
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 'px';
    });
    const finish = () => {
      if (ta.value.trim()) {
        el.text = ta.value;
        this.pushUndo();
        this.saveElements();
        this.invalidateCache();
        this.scheduleRender();
      }
      ta.remove();
      this.editOverlay = null;
    };
    ta.addEventListener('blur', finish);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') ta.blur();
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        ta.blur();
      }
    });
    this.editOverlay = ta;
  }

  createSticky(x, y) {
    const themeId = this.hooks.getToolState()?.stickyTheme || 'yellow';
    const theme = STICKY_THEMES[themeId] || STICKY_THEMES.yellow;
    const s = {
      type: 'sticky',
      x1: x,
      y1: y,
      x2: x + 220,
      y2: y + 148,
      text: '',
      theme: theme.id,
      bgColor: theme.bg,
      collapsed: false,
    };
    this.elements.push(s);
    this.setSelection([s]);
    this.invalidateCache();
    this.scheduleRender();
    this._editStickyElement(s);
  }

  _editStickyElement(el) {
    this._closeEditOverlay();
    const curTheme = getStickyTheme(el);
    if (!el.theme) el.theme = curTheme.id;
    el.collapsed = false;

    const card = document.createElement('div');
    card.className = 'stickyEditorCard';
    const w = Math.max(228, el.x2 - el.x1);
    const h = Math.max(152, el.y2 - el.y1);
    card.style.left = Math.max(4, Math.min(this.layout.CW - w - 4, el.x1)) + 'px';
    card.style.top = Math.max(4, Math.min(this.layout.CH - h - 4, el.y1)) + 'px';
    card.style.width = w + 'px';
    card.style.minHeight = h + 'px';

    const applyThemeStyles = (th) => {
      card.style.background = th.bg;
      card.style.borderColor = th.border;
      card.style.color = th.ink;
      hdr.style.background = th.header;
      ta.style.color = th.ink;
      lbl.textContent = th.label;
      dots.querySelectorAll('.stColorDot').forEach((d) => {
        d.classList.toggle('active', d.dataset.stheme === th.id);
      });
    };

    const hdr = document.createElement('div');
    hdr.className = 'stickyEditorHdr';
    const lbl = document.createElement('span');
    lbl.className = 'stickyEditorLbl';
    const dots = document.createElement('div');
    dots.className = 'stickyEditorColors';
    Object.values(STICKY_THEMES).forEach((th) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'stColorDot';
      btn.dataset.stheme = th.id;
      btn.style.background = th.pin;
      btn.title = th.label;
      btn.addEventListener('pointerdown', (ev) => ev.preventDefault());
      btn.addEventListener('click', () => {
        el.theme = th.id;
        el.bgColor = th.bg;
        applyThemeStyles(th);
        this.saveElements();
        this.invalidateCache();
        this.scheduleRender();
      });
      dots.appendChild(btn);
    });

    const hdrBtns = document.createElement('div');
    hdrBtns.className = 'stickyEditorActions';
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'stickyMiniAct';
    pinBtn.title = 'Collapse to Pin';
    pinBtn.textContent = 'Pin';
    pinBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    pinBtn.addEventListener('click', () => {
      el.collapsed = true;
      finish(false);
    });
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'stickyMiniAct done';
    doneBtn.textContent = 'Done';
    doneBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    doneBtn.addEventListener('click', () => finish(true));
    hdrBtns.append(pinBtn, doneBtn);
    hdr.append(lbl, dots, hdrBtns);

    // Quick-Symbol & Bold formatting bar
    const symBar = document.createElement('div');
    symBar.className = 'stickySymBar';
    const boldBtn = document.createElement('button');
    boldBtn.type = 'button';
    boldBtn.className = 'stickySymBtn bold';
    boldBtn.title = 'Bold (**text**)';
    boldBtn.textContent = 'B';
    boldBtn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    boldBtn.addEventListener('click', () => {
      const s = ta.selectionStart ?? ta.value.length;
      const e = ta.selectionEnd ?? ta.value.length;
      const sel = ta.value.slice(s, e);
      const insert = sel ? `**${sel}**` : '**bold**';
      ta.setRangeText(insert, s, e, 'end');
      if (!sel) ta.setSelectionRange(s + 2, s + 6);
      ta.focus();
    });
    symBar.appendChild(boldBtn);

    STICKY_SYMBOLS.forEach((sym) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'stickySymBtn';
      b.textContent = sym;
      b.title = `Insert ${sym}`;
      b.addEventListener('pointerdown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => {
        const s = ta.selectionStart ?? ta.value.length;
        const e = ta.selectionEnd ?? ta.value.length;
        ta.setRangeText(sym, s, e, 'end');
        ta.focus();
      });
      symBar.appendChild(b);
    });

    const ta = document.createElement('textarea');
    ta.className = 'stickyEditorTa';
    ta.placeholder = 'Write note… (use **bold** or tap symbols)';
    ta.value = el.text || '';

    card.append(hdr, symBar, ta);
    this.block.appendChild(card);
    applyThemeStyles(curTheme);
    ta.focus();

    let closed = false;
    const finish = (keepFocusReturn = true) => {
      if (closed) return;
      closed = true;
      el.text = ta.value;
      card.remove();
      this.pushUndo();
      this.saveElements();
      this.invalidateCache();
      this.scheduleRender();
      this.editOverlay = null;
      if (keepFocusReturn) this.hooks.onReturnToDefault();
    };

    ta.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') finish(true);
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'b') {
        ev.preventDefault();
        boldBtn.click();
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        finish(true);
      }
    });

    this.editOverlay = card;
    this._finishStickyEdit = () => finish(false);
  }

  _closeEditOverlay() {
    if (this.editOverlay) {
      this.editOverlay.remove();
      this.editOverlay = null;
    }
  }

  pushUndo() {
    this.undoStack.push(this._snapshot());
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
    if (this.hooks.onHistoryChange) this.hooks.onHistoryChange();
  }

  undo() {
    if (this.undoStack.length <= 1) return false;
    this.redoStack.push(this.undoStack.pop());
    this._loadSnap(this.undoStack[this.undoStack.length - 1]);
    if (this.hooks.onHistoryChange) this.hooks.onHistoryChange();
    return true;
  }

  redo() {
    if (this.redoStack.length === 0) return false;
    const n = this.redoStack.pop();
    this.undoStack.push(n);
    this._loadSnap(n);
    if (this.hooks.onHistoryChange) this.hooks.onHistoryChange();
    return true;
  }

  _loadSnap(snap) {
    const parsed = JSON.parse(snap.elementsJson);
    this.elements = parsed;
    this.hydrateElementImages();
    if (snap.pageElement) this.pageElement = { ...snap.pageElement };
    const imgChanged =
      snap.baseDataUrl !== this.pg.baseDataUrl || !!snap.blankImage !== !!this.pg.blankImage;
    this.pg.blankImage = !!snap.blankImage;
    if (imgChanged && snap.baseDataUrl) {
      this.pg.baseDataUrl = snap.baseDataUrl;
      if (this.pageImg.src !== snap.baseDataUrl) this.pageImg.src = snap.baseDataUrl;
      this.saveImage();
    }
    this.selection = [];
    this.selected = null;
    this.invalidateCache();
    this.scheduleRender();
    this.saveElements();
    this.saveMeta();
    this.updateThumbnail();
  }

  clear() {
    this.elements = [];
    this.selection = [];
    this.selected = null;
    this.pushUndo();
    this.invalidateCache();
    this.scheduleRender();
    this.saveElements();
    this.updateThumbnail();
  }

  pinImageOverlay(dataUrl, width = 320, height = 220) {
    if (!dataUrl || !this.pageElement) return;
    const pe = this.pageElement;
    const pw = Math.max(120, pe.x2 - pe.x1);
    const w = Math.min(width, pw * 0.55);
    const h = Math.round(w * (height / Math.max(1, width)));
    const x1 = pe.x2 - w - 18;
    const y1 = pe.y1 + 18;
    const el = {
      type: 'image',
      src: dataUrl,
      x1,
      y1,
      x2: x1 + w,
      y2: y1 + h,
    };
    this.elements.push(el);
    this.hydrateElementImages();
    this.pushUndo();
    this.invalidateCache();
    this.scheduleRender();
    this.saveElements();
  }

  saveElements() {
    const updatedAt = Date.now();
    this.pg.elements = this.elements.map((el) => {
      const c = { ...el };
      delete c._img;
      return c;
    });
    this.pg.updatedAt = updatedAt;
    clearTimeout(this._saveElTimer);
    this._saveElTimer = setTimeout(() => {
      this.hooks.onSaveElements(this.pg, this.pg.elements, updatedAt);
      this.updateThumbnail();
    }, 320);
  }

  saveMeta() {
    this.pg.pageElement = { ...this.pageElement };
    this.pg.updatedAt = Date.now();
    clearTimeout(this._saveMetaTimer);
    this._saveMetaTimer = setTimeout(() => {
      this.hooks.onSavePageMeta(this.pg);
      this.updateThumbnail();
    }, 300);
  }

  saveImage() {
    this.hooks.onSavePageImage(this.pg);
  }

  destroy() {
    if (this._renderRAF) cancelAnimationFrame(this._renderRAF);
    if (this._laserRAF) cancelAnimationFrame(this._laserRAF);
    if (this._pointerRAF) cancelAnimationFrame(this._pointerRAF);
    clearTimeout(this._saveElTimer);
    clearTimeout(this._saveMetaTimer);
    this._closeEditOverlay();
  }
}
