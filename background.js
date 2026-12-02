// background.js

// Cross-browser handle
const B = typeof browser !== 'undefined' ? browser : chrome;

// ---- Settings (overridable via storage) ----
const FINAL_SIZE = 2000;            // canvas size = 2000x2000
const SAFE_BOX = 1236;              // Canva-like safe box for longest side (61.8% of FINAL_SIZE)
const JPEG_QUALITY = 1.0;           // export quality
const DOWNLOAD_DELAY_MS = 400;      // sequential download delay

// Allowed extensions for *sources*
const ALLOWED_EXT = ["jpg","jpeg","png","webp","avif","tiff","tif","heic","gif"]; // Utökad lista

// crude blocklist (lowercased substrings)
const URL_BLOCKLIST = [
  'klarna', 'trygg', 'trustly', 'facebook', 'google', 'doubleclick',
  'avatar', 'icon', 'logo', 'placeholder', 'sprite', 'analytics',
  'badge', 'tracking'
];

function baseDomain(host) {
  if (!host) return '';
  const parts = host.split('.');
  return parts.length <= 2 ? host : parts.slice(-2).join('.');
}

// Some CDNs (e.g. Dustin's cf-images.dustin.eu) live on a completely separate
// origin from the product page and send no CORS headers at all, so neither
// the same-origin content-script relay (fetchBlobViaTab) nor a direct
// background fetch/XHR (fetchBlobDirect) can read the response - there's no
// origin left to piggyback on. This injects a permissive
// Access-Control-Allow-Origin onto responses before the browser's CORS check
// runs, but ONLY for requests with no associated tab (tabId === -1) - that's
// how the browser marks requests made by the extension's own background page,
// as opposed to a real page's own fetch/XHR traffic (tabId >= 0). Regular
// browsing is never touched; this only ever affects our own image downloads,
// and only as a fallback after the content-script relay has already failed.
if (B.webRequest && B.webRequest.onHeadersReceived) {
  B.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId !== -1) return {};
      const headers = details.responseHeaders || [];
      const hasCors = headers.some(h => h.name.toLowerCase() === 'access-control-allow-origin');
      if (hasCors) return {};
      const next = headers.slice();
      next.push({ name: 'Access-Control-Allow-Origin', value: '*' });
      return { responseHeaders: next };
    },
    { urls: ['<all_urls>'] },
    ['blocking', 'responseHeaders']
  );
} else {
  console.warn('[CORS-bypass] browser.webRequest.onHeadersReceived is not available in this context');
}

// -------- Utilities --------
function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }

function sanitizeName(name){
  const fallback = 'produkt';
  const s = (name||fallback).trim().replace(/[\/:*?"<>|\n\r\t]+/g, '_').slice(0, 100);
  return s || fallback;
}

// Sanitizes a user-configurable subfolder path (may contain "/" for nesting).
// Strips ".." / "." segments to prevent escaping the downloads root, and
// invalid filename characters within each segment.
function sanitizeFolderPath(path){
  if (!path) return '';
  return String(path)
    .split('/')
    .map(seg => seg.trim().replace(/[\\:*?"<>|\n\r\t]+/g, '_'))
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .join('/');
}

function stripQueryHash(u){
  try { const url = new URL(u); url.hash=''; url.search=''; return url.toString(); }
  catch { return (u||'').split('#')[0].split('?')[0]; }
}

function extOf(u){
  const clean = stripQueryHash(u);
  const m = /\.([a-zA-Z0-9]{2,5})$/.exec(clean);
  return m ? m[1].toLowerCase() : '';
}

function isAllowedUrl(u){
  const e = extOf(u);
  if (!ALLOWED_EXT.includes(e)) return false;
  const lower = u.toLowerCase();
  if (URL_BLOCKLIST.some(s => lower.includes(s))) return false;
  return true;
}

// ---- FÖRBÄTTRAD: Smartare dubblettfiltrering ----
// Denna funktion förstår att ?v=1 och ?v=2 KAN vara olika bilder.
// Den jämför HELA URL:en (inkl. query) men prioriterar filtyper enligt din spec.
function choosePreferredByPath(urls) {
    // Prioritetsordning: TIFF (högst), PNG, HEIC/AVIF, JPEG, GIF (lägst)
    const rank = { 
        tiff: 10, 
        tif: 10,
        png: 9, 
        heic: 8,
        avif: 8, 
        jpeg: 7, 
        jpg: 7,
        webp: 6,
        gif: 5
    };
    
    const byBase = new Map();

    for (const u of urls) {
        // ÄNDRING: Använd HELA URL:en utan endast hash som bas
        // Detta betyder att ?v=1 och ?v=2 behandlas som OLIKA bilder
        let basePath;
        try {
            const url = new URL(u);
            url.hash = ''; // Ta bara bort hash
            basePath = url.toString();
        } catch {
            basePath = u.split('#')[0]; // Fallback
        }

        const e = extOf(u);
        const r = rank[e] || 0;

        const prev = byBase.get(basePath);
        
        // Behåll endast om:
        // 1. Vi inte sett denna exakta URL förut, ELLER
        // 2. Den nya filtypen har högre prioritet
        if (!prev || r > prev.rank) {
            byBase.set(basePath, { url: u, rank: r });
        }
    }
    
    return Array.from(byBase.values()).map(x => x.url);
}


// Neither fetch() nor XMLHttpRequest from this background/event page reliably
// get the cross-origin exemption host_permissions is supposed to grant in
// Firefox - sites that don't send CORS headers on their images (e.g.
// proshop.se) get blocked with "Same Origin Policy disallows reading the
// remote resource" regardless. Most gallery image URLs are same-origin to the
// product page itself though (e.g. "/Images/1600x1200/...jpg"), so fetching
// through the content script - which runs injected into that page's own
// origin - sidesteps CORS entirely for those. Fall back to XHR/fetch from the
// background page for anything the tab relay can't handle (tab closed, or a
// genuinely cross-origin CDN that even the page itself couldn't fetch).
function fetchBlobViaTab(tabId, url, cacheMode){
  return new Promise((resolve, reject) => {
    if (typeof tabId !== 'number') return reject(new Error('No source tab for relay fetch'));
    try {
      B.tabs.sendMessage(tabId, { type: 'fetchImageBlob', url, cache: cacheMode }, (resp) => {
        const le = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) ? chrome.runtime.lastError : null;
        if (le) return reject(le);
        if (!resp) return reject(new Error('Content script did not respond'));
        if (!resp.ok) return reject(new Error(resp.error || 'Content script fetch failed'));
        resolve(resp.blob);
      });
    } catch (e) { reject(e); }
  });
}

function fetchBlobViaXHR(url){
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'blob';
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response) resolve(xhr.response);
      else reject(new Error('HTTP ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('XHR network error'));
    xhr.send();
  });
}

async function fetchBlobViaFetch(url){
  const res = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-cache' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.blob();
}

async function fetchBlobDirect(url){
  const useXHR = typeof XMLHttpRequest !== 'undefined';
  return useXHR ? await fetchBlobViaXHR(url) : await fetchBlobViaFetch(url);
}

// One retry on failure since transient network hiccups shouldn't silently drop an image.
// cacheMode is passed to the content-script relay; downloads use its default
// ('no-cache'), while duplicate fingerprints accept a cached copy.
async function fetchBlob(url, tabId, cacheMode){
  for (let attempt = 0; attempt < 2; attempt++){
    try {
      if (typeof tabId === 'number') {
        try { return await fetchBlobViaTab(tabId, url, cacheMode); }
        catch (e) { return await fetchBlobDirect(url); }
      }
      return await fetchBlobDirect(url);
    } catch (e) {
      if (attempt === 1) throw e;
      await sleep(300);
    }
  }
}

// MV3/event-page background scripts can be torn down after ~30s of no recognized
// activity. Plain fetch()/setTimeout calls in the download loop below don't reset
// that idle timer (only real extension API calls do), so a multi-image batch can
// get killed mid-loop, silently dropping whatever was still queued. This heartbeat
// makes a trivial extension API call periodically to keep the background alive
// for the whole batch.
function startKeepAlive(){
  const iv = setInterval(() => {
    try { B.runtime.getPlatformInfo(() => {}); } catch {}
  }, 15000);
  return () => clearInterval(iv);
}

// Simple SHA-1 of an ArrayBuffer
async function sha1(arrayBuffer){
  const buf = await crypto.subtle.digest('SHA-1', arrayBuffer);
  const view = new DataView(buf);
  let hex = '';
  for (let i=0; i<view.byteLength; i++){
    const b = view.getUint8(i).toString(16).padStart(2, '0');
    hex += b;
  }
  return hex;
}

// Decode a blob into ImageBitmap
async function toBitmap(blob){
  return await createImageBitmap(blob);
}

// Optional background removal
function maybeRemoveBgToAlpha(ctx, w, h){
  const sample = (x, y) => ctx.getImageData(x, y, 1, 1).data;
  const c = [sample(0,0), sample(w-1,0), sample(0,h-1), sample(w-1,h-1)];
  const isWhiteish = (p) => p[0]>245 && p[1]>245 && p[2]>245;
  const whiteCorners = c.filter(isWhiteish).length;
  if (whiteCorners < 3) return;

  const img = ctx.getImageData(0,0,w,h);
  const d = img.data;
  for (let i=0; i<d.length; i+=4){
    if (d[i]>245 && d[i+1]>245 && d[i+2]>245){
      d[i+3] = 0;
    }
  }
  ctx.putImageData(img, 0, 0);
}

// Render into 1000x1000 with white background and SAFE_BOX scaling
async function renderToJpeg(blob, removeBg){
  const bmp = await toBitmap(blob);
  const srcW = bmp.width, srcH = bmp.height;

  const scale = Math.min(SAFE_BOX / srcW, SAFE_BOX / srcH);
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const off = new OffscreenCanvas(FINAL_SIZE, FINAL_SIZE);
  const ctx = off.getContext('2d', { alpha: true });

  const temp = new OffscreenCanvas(srcW, srcH);
  const tctx = temp.getContext('2d', { alpha: true });
  tctx.drawImage(bmp, 0, 0);
  if (removeBg) {
    try { maybeRemoveBgToAlpha(tctx, srcW, srcH); } catch {}
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, FINAL_SIZE, FINAL_SIZE);

  const dx = Math.floor((FINAL_SIZE - dstW) / 2);
  const dy = Math.floor((FINAL_SIZE - dstH) / 2);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(temp, 0, 0, srcW, srcH, dx, dy, dstW, dstH);

  const blobOut = await off.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const ab = await blobOut.arrayBuffer();
  const hash = await sha1(ab);
  return { blob: blobOut, hash };
}

async function downloadBlob(blob, filename, saveAs, conflictAction='uniquify'){
  const url = URL.createObjectURL(blob);
  try {
    const id = await new Promise((resolve, reject) => {
      try {
        B.downloads.download({ url, filename, saveAs: !!saveAs, conflictAction }, (downloadId) => {
          const le = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) ? chrome.runtime.lastError : null;
          if (le) return reject(le);
          resolve(downloadId);
        });
      } catch (e) { reject(e); }
    });
    return id;
  } finally {
    setTimeout(()=>URL.revokeObjectURL(url), 15000);
  }
}

async function handleDownloadImages(msg){
  const { urls = [], productName = 'produkt', tabId } = msg || {};
  if (!urls.length) return;

  // Hämta alla inställningar, inklusive den nya "allowNoExtension"
  const st = await new Promise((res)=>{
    const defaults = { askWhere:false, removeBgHeuristic:true, allowNoExtension: false, downloadSubfolder: 'product-images' };
    try { B.storage.local.get(defaults, (o)=>res(o||{})); }
    catch { B.storage.local.get(defaults).then(res); }
  });
  const { askWhere: saveAs, removeBgHeuristic: removeBg, allowNoExtension, downloadSubfolder } = st;

  // KRITISK FIX: Använd urls-arrayen DIREKT i den ordning användaren valde
  // URLs kommer redan i rätt ordning från popup (SELECTION_ORDER)
  const safeBase = sanitizeName(productName);
  const folderPrefix = sanitizeFolderPath(downloadSubfolder);
  const pathPrefix = folderPrefix ? `${folderPrefix}/` : '';
  const pad = (n, width) => String(n).padStart(width, '0');
  const digits = String(urls.length).length || 1;
  const seenHashes = new Set();
  let fileCounter = 0;

  const stopKeepAlive = startKeepAlive();
  try {
    // Iterera genom URLs i exakt den ordning de skickades
    for (const u of urls){
      try {
        const srcBlob = await fetchBlob(u, tabId);
        const { blob: outBlob, hash } = await renderToJpeg(srcBlob, removeBg);

        // Hoppa över dubbletter baserat på bildinnehåll (hash)
        if (seenHashes.has(hash)) {
          await sleep(40);
          continue;
        }
        seenHashes.add(hash);

        fileCounter++;
        const fname = `${pathPrefix}${safeBase}/${pad(fileCounter, digits)}_${safeBase}.jpg`;

        await downloadBlob(outBlob, fname, saveAs, 'uniquify');
        await sleep(DOWNLOAD_DELAY_MS);
      } catch (e) {
        console.warn('Failed for', u, e);
        await sleep(120);
      }
    }
  } finally {
    stopKeepAlive();
  }
}

// -------- Fånga bilder när de laddas --------
// Många gallerier laddar den stora bilden först när man klickar på en miniatyr.
// Den finns då aldrig i sidans HTML när popupen öppnas, men webbläsaren hämtar
// den - så vi noterar varje bild som en flik laddar (bara på aktiverade domäner)
// och låter content-skriptet ta med dem i listan.
//
// Listan sparas i storage.session (bara i minnet, rensas när webbläsaren
// stängs) eftersom MV3-bakgrundsskriptet kan stängas av mellan att bilderna
// laddas och att popupen öppnas.
const CAPTURE_MAX_PER_TAB = 400;
const captureKey = (tabId) => `pisCapture:${tabId}`;
const captureState = new Map();   // tabId -> Promise<{ path, urls }>
const captureDirty = new Set();
let captureFlushTimer = null;
let allowedDomainsCache = null;

function sessionStore(){
  return (B.storage && B.storage.session) ? B.storage.session : null;
}

function storageLocalGet(defaults){
  return new Promise((res) => {
    try {
      const p = B.storage.local.get(defaults, (o) => res(o || defaults));
      if (p && typeof p.then === 'function') p.then((o) => res(o || defaults), () => res(defaults));
    } catch {
      B.storage.local.get(defaults).then((o) => res(o || defaults), () => res(defaults));
    }
  });
}

async function getAllowedDomains(){
  if (!allowedDomainsCache) {
    const st = await storageLocalGet({ allowedDomains: {} });
    allowedDomainsCache = st.allowedDomains || {};
  }
  return allowedDomainsCache;
}

if (B.storage && B.storage.onChanged) {
  B.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.allowedDomains) allowedDomainsCache = changes.allowedDomains.newValue || {};
  });
}

// Origin + sökväg för fliken. Byts den (ny produkt, även i en SPA) börjar listan om.
function pageKey(u){
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return ''; }
}

// URL för flikens toppdokument, även när bilden laddas i en iframe (Firefox-fält).
function topDocumentUrl(details){
  const anc = details.frameAncestors;
  if (Array.isArray(anc) && anc.length) return anc[anc.length - 1].url || '';
  return details.documentUrl || details.originUrl || details.initiator || '';
}

function loadCapture(tabId){
  if (!captureState.has(tabId)) {
    captureState.set(tabId, (async () => {
      const ss = sessionStore();
      if (!ss) return { path: '', urls: [] };
      try {
        const o = await ss.get(captureKey(tabId));
        const rec = o && o[captureKey(tabId)];
        return (rec && Array.isArray(rec.urls)) ? rec : { path: '', urls: [] };
      } catch { return { path: '', urls: [] }; }
    })());
  }
  return captureState.get(tabId);
}

async function flushCaptures(){
  captureFlushTimer = null;
  const ss = sessionStore();
  const ids = Array.from(captureDirty);
  captureDirty.clear();
  if (!ss || !ids.length) return;
  const obj = {};
  for (const id of ids) obj[captureKey(id)] = await captureState.get(id);
  try { await ss.set(obj); } catch (e) { console.warn('[capture] could not save', e); }
}

function scheduleCaptureFlush(tabId){
  captureDirty.add(tabId);
  if (!captureFlushTimer) captureFlushTimer = setTimeout(flushCaptures, 400);
}

async function recordLoadedImage(details){
  if (typeof details.tabId !== 'number' || details.tabId < 0) return;
  const code = details.statusCode || 0;
  if (!((code >= 200 && code < 300) || code === 304)) return;
  const url = details.url || '';
  if (!/^https?:/i.test(url)) return;

  const top = topDocumentUrl(details);
  let host;
  try { host = new URL(top).hostname; } catch { return; }
  const allowed = await getAllowedDomains();
  if (!allowed[baseDomain(host)]) return;

  const rec = await loadCapture(details.tabId);
  const key = pageKey(top);
  if (rec.path !== key) { rec.path = key; rec.urls = []; }
  if (rec.urls.includes(url)) return;
  rec.urls.push(url);
  if (rec.urls.length > CAPTURE_MAX_PER_TAB) rec.urls.splice(0, rec.urls.length - CAPTURE_MAX_PER_TAB);
  scheduleCaptureFlush(details.tabId);
}

if (B.webRequest && B.webRequest.onCompleted) {
  const onImageLoaded = (details) => { recordLoadedImage(details).catch(() => {}); };
  try {
    // 'imageset' = bilder valda ur srcset/<picture> (Firefox)
    B.webRequest.onCompleted.addListener(onImageLoaded, { urls: ['<all_urls>'], types: ['image', 'imageset'] });
  } catch {
    try { B.webRequest.onCompleted.addListener(onImageLoaded, { urls: ['<all_urls>'], types: ['image'] }); }
    catch (e) { console.warn('[capture] webRequest.onCompleted unavailable', e); }
  }
}

B.tabs.onRemoved.addListener((tabId) => {
  captureState.delete(tabId);
  captureDirty.delete(tabId);
  const ss = sessionStore();
  if (ss) { try { const p = ss.remove(captureKey(tabId)); if (p && p.catch) p.catch(() => {}); } catch {} }
});

async function getCapturedForSender(sender){
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== 'number') return [];
  const rec = await loadCapture(tabId);
  const current = pageKey((sender.tab && sender.tab.url) || sender.url || '');
  return (rec.path && rec.path === current) ? rec.urls.slice() : [];
}

// -------- Fingeravtryck för dubblettgruppering --------
// Hämtas här (inte i popupen) eftersom bakgrundsskriptet kan läsa bilder från
// CDN:er utan CORS-huvuden via relä/CORS-tillägget ovan.
const FP_CACHE = new Map();  // url -> fingeravtryck | null
const FP_CACHE_MAX = 1500;
const FP_CONCURRENCY = 4;
const FP_TIMEOUT_MS = 10000;

function withTimeout(promise, ms){
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function fingerprintUrl(url, tabId){
  if (FP_CACHE.has(url)) return FP_CACHE.get(url);
  let fp = null;
  try {
    const blob = await withTimeout(fetchBlob(url, tabId, 'default'), FP_TIMEOUT_MS);
    const bmp = await createImageBitmap(blob);
    try { fp = PISDedupe.fingerprintFromImage(bmp, bmp.width, bmp.height); }
    finally { if (bmp.close) bmp.close(); }
  } catch (e) {
    fp = null;
  }
  FP_CACHE.set(url, fp);
  if (FP_CACHE.size > FP_CACHE_MAX) FP_CACHE.delete(FP_CACHE.keys().next().value);
  return fp;
}

async function handleFingerprints(msg){
  const urls = Array.isArray(msg.urls) ? msg.urls.slice(0, 300) : [];
  const out = {};
  let next = 0;
  const stopKeepAlive = startKeepAlive();
  try {
    const worker = async () => {
      while (next < urls.length) {
        const u = urls[next++];
        out[u] = await fingerprintUrl(u, msg.tabId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(FP_CONCURRENCY, urls.length) }, worker));
  } finally {
    stopKeepAlive();
  }
  return out;
}

B.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'downloadImages'){
    (async()=>{ await handleDownloadImages(msg); })();
    sendResponse && sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'getCapturedImages'){
    getCapturedForSender(sender).then(
      (urls) => sendResponse({ urls }),
      () => sendResponse({ urls: [] })
    );
    return true;
  }
  if (msg.type === 'getImageFingerprints'){
    handleFingerprints(msg).then(
      (fingerprints) => sendResponse({ ok: true, fingerprints }),
      (e) => sendResponse({ ok: false, error: String((e && e.message) || e), fingerprints: {} })
    );
    return true;
  }
});

// Lyssnare som öppnar popup automatiskt
B.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Kör bara när sidan är helt färdigladdad och har en http/https-URL
  if (changeInfo.status === 'complete' && tab.url && tab.url.startsWith('http')) {
    
    // Använd hjälpfunktionen för att få basdomänen
    const url = new URL(tab.url);
    const bdom = baseDomain(url.hostname);

    // Hämta listan över tillåtna domäner från storage
    B.storage.local.get({ allowedDomains: {}, autoOpenEnabled: false }, (storage) => {
      // Om ett fel uppstod, avbryt
      if (B.runtime.lastError) {
        console.warn("Kunde inte läsa storage:", B.runtime.lastError.message);
        return;
      }
      
      // Kontrollera om auto-öppning är aktiverad globalt OCH att domänen är aktiverad.
      // OBS: autoOpenEnabled är false som standard — Firefox stöder nu openPopup() från
      // bakgrundsskript (FF 128+), vilket gör att popup öppnas automatiskt om detta
      // inte är aktivt inaktiverat.
      if (storage.autoOpenEnabled && storage.allowedDomains && storage.allowedDomains[bdom]) {
        
        // Öppna popup automatiskt
        if (B.action && B.action.openPopup) {
          B.action.openPopup();
        }

      }
    });
  }
});