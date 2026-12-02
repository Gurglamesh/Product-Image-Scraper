// shared/dedupe.js
//
// Dubblettgruppering som delas av popupen (gruppering) och bakgrundsskriptet
// (bild-fingeravtryck). Inga extension-API:er används här, så filen kan även
// laddas på en vanlig testsida.
//
// Två lager:
//  1. URL-nyckel: samma bild i olika storlekar/format har ofta nästan samma URL
//     (_300x300, -thumb, ?w=800, /cdn-cgi/image/width=828/, .jpg/.webp ...).
//     canonicalImageKey() tar bort sådana delar så att varianterna får samma nyckel.
//  2. Bildinnehåll: ett litet fingeravtryck (dHash + grov färgprofil) som
//     känner igen samma motiv även när URL:erna är helt olika.
// I varje grupp behålls den största bilden.

(function (root) {
  'use strict';

  const EXT_RANK = { tiff: 10, tif: 10, png: 9, heic: 8, avif: 8, jpeg: 7, jpg: 7, webp: 6, gif: 5 };

  // Query-parametrar som bara ändrar storlek/kvalitet/format på samma bild.
  const SIZE_PARAMS = new Set([
    'w', 'width', 'h', 'height', 'q', 'quality', 'fit', 'crop', 'auto', 'fm', 'format', 'dpr',
    'resize', 'size', 'imwidth', 'imheight', 'wid', 'hei', 'qlt', 'fmt', 'sw', 'sh',
    'maxwidth', 'maxheight', 'mw', 'mh', 'scale', 'sharpen', 'trim', 'compress', 'ixlib',
    'bg', 'bgcolor', 'cs', 'op_sharpen', 'op_usm', 'resmode', 'align'
  ]);

  // Mappnamn som bara anger storleksvariant av samma bild.
  const VARIANT_DIR_RE = /\/(?:thumbs?|thumbnails?|small|medium|large|xlarge|original|originals|zoom|big|full|fullsize|hires|preview)\//gi;

  function stripQueryHash(u) {
    try { const url = new URL(u); url.hash = ''; url.search = ''; return url.toString(); }
    catch { return String(u || '').split('#')[0].split('?')[0]; }
  }

  function extOf(u) {
    const m = /\.([a-zA-Z0-9]{2,5})$/.exec(stripQueryHash(u));
    return m ? m[1].toLowerCase() : '';
  }

  function canonicalImageKey(url) {
    let u;
    try { u = new URL(url); } catch { return String(url || ''); }

    let path = u.pathname;
    // Cloudflare Image Resizing: /cdn-cgi/image/<inställningar>/<källa>
    path = path.replace(/\/cdn-cgi\/image\/[^/]+\//i, '/cdn-cgi/image/');
    // Storleksmappar: /1600x1200/, /product/112x63/
    path = path.replace(/\/\d{2,5}x\d{2,5}\//gi, '/{size}/');
    path = path.replace(VARIANT_DIR_RE, '/{variant}/');

    const slash = path.lastIndexOf('/');
    const dir = path.slice(0, slash + 1);
    let file = path.slice(slash + 1);
    file = file.replace(/\.[a-z0-9]{2,5}$/i, '');                       // .jpg/.png/.webp av samma bild
    file = file.replace(/@\d(?:\.\d)?x$/i, '');                          // @2x
    file = file.replace(/_(?:\d+x\d*|x\d+)(?:_crop_[a-z]+)?$/i, '');     // Shopify _800x, _800x800, _x800, generiskt _100x100
    file = file.replace(/-\d{2,5}x\d{2,5}$/i, '');                       // WordPress -300x200
    file = file.replace(/[-_](?:small|thumb|thumbnail|medium|large|xl|xxl|big|zoom|full|original|hires|\d{2,4}w)$/i, '');

    const params = [];
    u.searchParams.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (SIZE_PARAMS.has(lk)) return;
      if (/^\$.*\$$/.test(k)) return; // Samsung ?$684_547_PNG$
      params.push(lk + '=' + v);
    });
    params.sort();

    return u.hostname.toLowerCase() + dir + file + (params.length ? '?' + params.join('&') : '');
  }

  // ---- Fingeravtryck ----

  const FP_W = 72, FP_H = 64;      // 9x8 celler à 8x8 px
  const DHASH_MIN_DIFF = 2;        // gråskaleskillnad som krävs för en 1-bit (stabilt på vita ytor)
  const SAME_MAX_BITS = 6;         // max antal olika bitar (av 64) för "samma bild"
  const SAME_MAX_COLOR = 28;       // max färgskillnad per region/kanal (0-255)
  const SAME_MAX_ASPECT = 0.06;    // max relativ skillnad i bildformat

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  // source: ImageBitmap, HTMLImageElement eller canvas. Returnerar
  // { d: 16 hex-tecken dHash, c: 27 färgvärden (3x3 regioner x RGB), ar: bredd/höjd }.
  function fingerprintFromImage(source, width, height) {
    let src = source;
    // Skala ner i två steg från stora bilder för att undvika aliasing.
    if (width > FP_W * 8 || height > FP_H * 8) {
      const mid = makeCanvas(FP_W * 8, FP_H * 8);
      const mctx = mid.getContext('2d');
      mctx.fillStyle = '#ffffff';
      mctx.fillRect(0, 0, mid.width, mid.height);
      mctx.imageSmoothingEnabled = true;
      mctx.imageSmoothingQuality = 'high';
      mctx.drawImage(source, 0, 0, mid.width, mid.height);
      src = mid;
    }

    const canvas = makeCanvas(FP_W, FP_H);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';                    // genomskinligt = vitt, så PNG och JPG av samma bild matchar
    ctx.fillRect(0, 0, FP_W, FP_H);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, FP_W, FP_H);
    const data = ctx.getImageData(0, 0, FP_W, FP_H).data;

    const cells = new Float64Array(72);   // 9 kolumner x 8 rader, gråskala
    const color = new Float64Array(27);   // 3x3 regioner x RGB
    const colorN = new Float64Array(9);
    for (let y = 0; y < FP_H; y++) {
      for (let x = 0; x < FP_W; x++) {
        const i = (y * FP_W + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        cells[(y >> 3) * 9 + (x >> 3)] += 0.299 * r + 0.587 * g + 0.114 * b;
        const reg = Math.floor(y * 3 / FP_H) * 3 + Math.floor(x * 3 / FP_W);
        color[reg * 3] += r; color[reg * 3 + 1] += g; color[reg * 3 + 2] += b;
        colorN[reg]++;
      }
    }
    for (let i = 0; i < 72; i++) cells[i] /= 64;
    for (let r = 0; r < 9; r++) for (let k = 0; k < 3; k++) color[r * 3 + k] /= colorN[r] || 1;

    let lo = 0, hi = 0;
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        if (cells[row * 9 + col] - cells[row * 9 + col + 1] > DHASH_MIN_DIFF) {
          const bit = row * 8 + col;
          if (bit < 32) lo = (lo | (1 << bit)) >>> 0;
          else hi = (hi | (1 << (bit - 32))) >>> 0;
        }
      }
    }
    const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
    return {
      d: hex(hi) + hex(lo),
      c: Array.from(color, (v) => Math.round(v)),
      ar: (width > 0 && height > 0) ? width / height : 0
    };
  }

  function popcount32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return Math.imul((x + (x >>> 4)) & 0x0F0F0F0F, 0x01010101) >>> 24;
  }

  function hammingHex(a, b) {
    if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
    return popcount32(parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) +
           popcount32(parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16));
  }

  function colorDistance(a, b) {
    if (!a || !b || a.length !== b.length) return 255;
    let max = 0;
    for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
    return max;
  }

  function aspectClose(ar1, ar2) {
    if (!ar1 || !ar2) return true;
    return Math.abs(ar1 - ar2) / Math.max(ar1, ar2) <= SAME_MAX_ASPECT;
  }

  function isSamePicture(a, b) {
    if (!a || !b) return false;
    return aspectClose(a.ar, b.ar) &&
           hammingHex(a.d, b.d) <= SAME_MAX_BITS &&
           colorDistance(a.c, b.c) <= SAME_MAX_COLOR;
  }

  // ---- Gruppering ----

  function getFp(fingerprints, url) {
    if (!fingerprints) return null;
    if (typeof fingerprints.get === 'function') return fingerprints.get(url) || null;
    return fingerprints[url] || null;
  }

  function isBetter(a, b) {
    const areaA = (+a.w || 0) * (+a.h || 0), areaB = (+b.w || 0) * (+b.h || 0);
    if (areaA !== areaB) return areaA > areaB;
    const rA = EXT_RANK[extOf(a.url)] || 0, rB = EXT_RANK[extOf(b.url)] || 0;
    if (rA !== rB) return rA > rB;
    const pA = typeof a.prio === 'number' ? a.prio : 3, pB = typeof b.prio === 'number' ? b.prio : 3;
    if (pA !== pB) return pA < pB;
    const oA = typeof a.ord === 'number' ? a.ord : Infinity, oB = typeof b.ord === 'number' ? b.ord : Infinity;
    return oA < oB;
  }

  // items: [{ url, w, h, prio, ord, ... }]
  // fingerprints: Map eller objekt url -> fingeravtryck (valfritt)
  // Returnerar { items: en per bild (största), hidden: bortfiltrerade, repOf: Map url -> vald url }.
  // Den valda bilden ärver gruppens bästa prio/ordning så den hamnar där galleriet visar den.
  function dedupeItems(items, fingerprints) {
    const n = items.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };

    const byKey = new Map();
    items.forEach((it, i) => {
      const k = canonicalImageKey(it.url);
      if (byKey.has(k)) union(byKey.get(k), i); else byKey.set(k, i);
    });

    if (fingerprints) {
      const fps = items.map((it) => getFp(fingerprints, it.url));
      for (let i = 0; i < n; i++) {
        if (!fps[i]) continue;
        for (let j = i + 1; j < n; j++) {
          if (fps[j] && find(i) !== find(j) && isSamePicture(fps[i], fps[j])) union(i, j);
        }
      }
    }

    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(i);
    }

    const out = [], hidden = [], repOf = new Map();
    for (const idxs of groups.values()) {   // Map behåller ordningen för första förekomst
      let best = idxs[0];
      for (const i of idxs) if (isBetter(items[i], items[best])) best = i;
      let prio = Infinity, ord = Infinity;
      for (const i of idxs) {
        const p = items[i].prio, o = items[i].ord;
        if (typeof p === 'number' && p < prio) prio = p;
        if (typeof o === 'number' && o < ord) ord = o;
      }
      const rep = Object.assign({}, items[best], { dupes: idxs.length - 1 });
      if (prio !== Infinity) rep.prio = prio;
      if (ord !== Infinity) rep.ord = ord;
      out.push(rep);
      for (const i of idxs) {
        repOf.set(items[i].url, rep.url);
        if (i !== best) hidden.push(items[i]);
      }
    }
    return { items: out, hidden, repOf };
  }

  root.PISDedupe = {
    EXT_RANK, extOf, canonicalImageKey,
    fingerprintFromImage, hammingHex, colorDistance, isSamePicture,
    dedupeItems
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
