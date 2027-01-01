'use strict';

// Dedicated Off-Thread WebP Compression, Auto-Trim Bounding Box & SHA-256 Hashing Worker
// Uses OffscreenCanvas so bulk screenshot drops never stall the main UI thread.

async function sha256Hex(buffer) {
  if (self.crypto && self.crypto.subtle) {
    const digest = await self.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const bytes = new Uint8Array(buffer);
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    h1 = Math.imul(h1 ^ bytes[i], 2654435761);
    h2 = Math.imul(h2 ^ bytes[i], 1597334677);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + bytes.length.toString(16);
}

function isRowUniform(data, w, y, refR, refG, refB, tol) {
  const step = Math.max(1, Math.floor(w / 64));
  let mismatched = 0;
  let sampled = 0;
  const rowOffset = y * w * 4;
  for (let x = 0; x < w; x += step) {
    const i = rowOffset + x * 4;
    const dr = Math.abs(data[i] - refR);
    const dg = Math.abs(data[i + 1] - refG);
    const db = Math.abs(data[i + 2] - refB);
    sampled++;
    if (dr > tol || dg > tol || db > tol) mismatched++;
  }
  return mismatched / Math.max(1, sampled) <= 0.04;
}

function isColUniform(data, w, h, x, yStart, yEnd, refR, refG, refB, tol) {
  const span = Math.max(1, yEnd - yStart);
  const step = Math.max(1, Math.floor(span / 64));
  let mismatched = 0;
  let sampled = 0;
  for (let y = yStart; y < yEnd; y += step) {
    const i = (y * w + x) * 4;
    const dr = Math.abs(data[i] - refR);
    const dg = Math.abs(data[i + 1] - refG);
    const db = Math.abs(data[i + 2] - refB);
    sampled++;
    if (dr > tol || dg > tol || db > tol) mismatched++;
  }
  return mismatched / Math.max(1, sampled) <= 0.04;
}

function computeAutoTrimRect(ctx, w, h) {
  // Only scan if image is reasonably sized
  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;
  const tol = 18;

  // Sample top-left & bottom-right corners to detect solid dark/light letterbox or status bar
  const topIdx = Math.min(data.length - 4, Math.floor(w * 0.5) * 4);
  const topR = data[topIdx], topG = data[topIdx + 1], topB = data[topIdx + 2];
  const topLum = 0.299 * topR + 0.587 * topG + 0.114 * topB;
  const topIsSolidEdge = topLum < 28 || topLum > 236;

  let y1 = 0;
  const maxTopScan = Math.floor(h * 0.22);
  if (topIsSolidEdge) {
    while (y1 < maxTopScan && isRowUniform(data, w, y1, topR, topG, topB, tol)) y1++;
  }

  const botIdx = Math.min(data.length - 4, ((h - 1) * w + Math.floor(w * 0.5)) * 4);
  const botR = data[botIdx], botG = data[botIdx + 1], botB = data[botIdx + 2];
  const botLum = 0.299 * botR + 0.587 * botG + 0.114 * botB;
  const botIsSolidEdge = botLum < 28 || botLum > 236;

  let y2 = h - 1;
  const minBotScan = Math.floor(h * 0.78);
  if (botIsSolidEdge) {
    while (y2 > minBotScan && isRowUniform(data, w, y2, botR, botG, botB, tol)) y2--;
  }

  const leftIdx = Math.floor((y1 + y2) * 0.5) * w * 4;
  const lR = data[leftIdx], lG = data[leftIdx + 1], lB = data[leftIdx + 2];
  const lLum = 0.299 * lR + 0.587 * lG + 0.114 * lB;
  let x1 = 0;
  if (lLum < 24 || lLum > 240) {
    const maxL = Math.floor(w * 0.15);
    while (x1 < maxL && isColUniform(data, w, h, x1, y1, y2, lR, lG, lB, tol)) x1++;
  }

  const rightIdx = (Math.floor((y1 + y2) * 0.5) * w + (w - 1)) * 4;
  const rR = data[rightIdx], rG = data[rightIdx + 1], rB = data[rightIdx + 2];
  const rLum = 0.299 * rR + 0.587 * rG + 0.114 * rB;
  let x2 = w - 1;
  if (rLum < 24 || rLum > 240) {
    const minR = Math.floor(w * 0.85);
    while (x2 > minR && isColUniform(data, w, h, x2, y1, y2, rR, rG, rB, tol)) x2--;
  }

  // Only propose a crop if it trims at least 3% from any dimension and retains >= 55% of image
  const cw = x2 - x1 + 1;
  const ch = y2 - y1 + 1;
  const trimmedRatio = 1 - (cw * ch) / Math.max(1, w * h);
  if (trimmedRatio < 0.035 || cw < w * 0.55 || ch < h * 0.55) {
    return null;
  }

  return {
    x: Number((x1 / w).toFixed(4)),
    y: Number((y1 / h).toFixed(4)),
    w: Number((cw / w).toFixed(4)),
    h: Number((ch / h).toFixed(4)),
  };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

self.onmessage = async (event) => {
  const { id, buffer, mimeType = 'image/png', maxDim = 1600, quality = 0.80, autoTrim = true } = event.data || {};
  try {
    const rawBlob = new Blob([buffer], { type: mimeType });
    const rawHash = await sha256Hex(buffer);

    if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
      const dataUrl = await blobToDataUrl(rawBlob);
      self.postMessage({
        id,
        ok: true,
        fallback: true,
        hash: rawHash,
        dataUrl,
        mimeType,
        width: 0,
        height: 0,
        byteSize: buffer.byteLength,
        cropRect: null,
      });
      return;
    }

    const bitmap = await createImageBitmap(rawBlob);
    let w = bitmap.width || 1200;
    let h = bitmap.height || 800;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));

    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext('2d', { willReadFrequently: autoTrim });
    ctx.drawImage(bitmap, 0, 0, tw, th);
    if (bitmap.close) bitmap.close();

    let cropRect = null;
    if (autoTrim && tw >= 120 && th >= 120) {
      // Sample on a small proxy canvas for <3ms auto-trim scan
      const scanScale = Math.min(1, 320 / Math.max(tw, th));
      const sw = Math.max(32, Math.round(tw * scanScale));
      const sh = Math.max(32, Math.round(th * scanScale));
      const scanCanvas = new OffscreenCanvas(sw, sh);
      const sctx = scanCanvas.getContext('2d', { willReadFrequently: true });
      sctx.drawImage(canvas, 0, 0, sw, sh);
      cropRect = computeAutoTrimRect(sctx, sw, sh);
    }

    let outBlob;
    try {
      outBlob = await canvas.convertToBlob({ type: 'image/webp', quality });
    } catch (_) {
      outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.84 });
    }

    const outBuffer = await outBlob.arrayBuffer();
    // Deduplicate against original raw hash or compressed content hash
    const hash = await sha256Hex(outBuffer);
    const dataUrl = await blobToDataUrl(outBlob);

    self.postMessage({
      id,
      ok: true,
      hash,
      rawHash,
      dataUrl,
      mimeType: outBlob.type || 'image/webp',
      width: tw,
      height: th,
      byteSize: outBuffer.byteLength,
      cropRect,
    });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : 'Worker processing failed',
    });
  }
};
