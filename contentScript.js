// contentScript.js (Slutgiltig version med URL-omvandling och script-sökning)

(function(){
  const B = typeof browser !== 'undefined' ? browser : chrome;

  // domain activation cache (updated by popup via message)
  let ACTIVE_FOR_DOMAIN = null; // null => unknown; boolean when known

  // --- NYCKELN: REGLER FÖR URL-OMVANDLING ---
  // Varje regel försöker omvandla en lågupplöst URL till en högupplöst.
  const TRANSFORMATION_RULES = [
    // ---- NY SAMSUNG-REGEL ----
    // Ersätter Samsungs storleksparameter (t.ex. ?$684_547_PNG$) med den för högsta kvalitet.
    { search: /\?\$[^$]+\$$/, replace: '?$Q90_2052_1641_JPG$' },
    // ---- SLUT PÅ SAMSUNG-REGEL ----

    // För Inet.se: /product/112x63/ -> /product/1600x900/
    { search: /\/product\/\d+x\d+\//g, replace: '/product/1600x900/' },
    // För många andra sidor: /..._100x100.jpg -> /...jpg
    { search: /_\d+x\d+\.(jpe?g|png|webp|avif)/g, replace: '.$1' },
    // ...-small.jpg -> ...-large.jpg
    { search: /-(small|thumb|thumbnail|150w|300w)\.(jpe?g|png|webp|avif)/g, replace: '-large.$2' },
    // .../thumb/... -> .../original/...
    { search: /\/thumb\//g, replace: '/original/' },
    // Query-parametrar: ?w=150&h=150 -> (tas bort)
    { search: /[?&](w|width|h|height)=\d+/g, replace: '' },

    // ---- DUSTIN-REGEL ----
    // Dustins bilder går via en Cloudflare Image Resizing-proxy
    // (cf-images.dustin.eu/cdn-cgi/image/...,width=828,.../image/...) där
    // upplösningen sätts av "width=N" mitt i sökvägen. Standardvyn ber bara om
    // width=828 (eller mindre för miniatyrer); helskärmsgalleriet ber om
    // width=1920. Cloudflare skalar aldrig upp förbi källbildens verkliga
    // upplösning, så det är säkert att alltid be om ett stort värde - man
    // slipper öppna galleriet för att komma åt högupplösningen.
    { search: /(cf-images\.dustin\.eu\/cdn-cgi\/image\/[^/]*?)width=\d+/g, replace: '$1width=3840' },
    // ---- SLUT PÅ DUSTIN-REGEL ----
  ];
  const FINAL_QUERY_PARAMS = '?w=2000&h=2000&quality=100';
  // --- SLUT PÅ REGLER ---

  const DEFAULT_GALLERY_SELECTORS = [
    '#pd-header-gallery', // Specifik väljare för Samsungs produktgalleri
    '.product-gallery', '.gallery', '[role="main"]', 'main', '.pdp-image-gallery',
    'media-gallery', '[aria-label="Galleri"]', '[aria-label="Produktgalleri"]', '.c-imageslider', '#lightbox', '#ivImagesTab',
    '.carousel-container', '[data-testid="carousel-container"]', '.gallery-wrapper' // Dustin
  ];

  // Data-attribut som pekar på (ofta högupplösta) bilder utan att man behöver klicka.
  const LAZY_IMAGE_ATTRS = [
    'data-desktop-src', 'data-full-img', 'data-src', 'data-original', 'data-lazy', 'data-zoom', 'data-large', 'data-full', 'data-fancybox', 'data-image', 'data-img', 'data-photo',
    // Vanliga zoom-/lightbox-/lazyload-attribut (WooCommerce, WordPress, jQuery-zoom m.fl.)
    'data-zoom-image', 'data-zoom-src', 'data-large_image', 'data-large-image', 'data-src-large', 'data-hires', 'data-highres',
    'data-big', 'data-full-src', 'data-orig-file', 'data-large-file', 'data-original-src', 'data-lazy-src'
  ];
  const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset'];
  const CANDIDATE_SELECTOR = ['img', 'source', 'a', 'picture', 'figure', '[style*="background"]']
    .concat(LAZY_IMAGE_ATTRS.concat(LAZY_SRCSET_ATTRS).map(a => `[${a}]`))
    .join(', ');
  const OBSERVED_ATTRS = ['src', 'srcset', 'href', 'style'].concat(LAZY_IMAGE_ATTRS, LAZY_SRCSET_ATTRS);

  function baseDomain(host){
    if (!host) return '';
    const parts = host.split('.');
    return parts.length <= 2 ? host : parts.slice(-2).join('.');
  }

  function getElementPath(el) {
    if (!el || !el.tagName) return '';
    const path = [];
    let currentEl = el;
    while (currentEl && currentEl.tagName !== 'BODY') {
      let selector = currentEl.tagName.toLowerCase();
      if (currentEl.id) {
        selector += `#${currentEl.id}`;
      }
      if (currentEl.className && typeof currentEl.className === 'string') {
        const classes = currentEl.className.trim().split(/\s+/).join('.');
        if (classes) {
          selector += `.${classes}`;
        }
      }
      path.unshift(selector); // Lägg till i början av arrayen
      currentEl = currentEl.parentElement;
    }
    path.unshift('body');
    return path.join(' > ');
  }

  async function ensureActiveFlag(){
    if (ACTIVE_FOR_DOMAIN !== null) return ACTIVE_FOR_DOMAIN;
    const host = location.hostname;
    const bdom = baseDomain(host);
    const st = await new Promise((res)=>{
      try { B.storage.local.get({ allowedDomains: {} }, (o)=>res(o||{allowedDomains:{}})); }
      catch { B.storage.local.get({ allowedDomains: {} }).then(res); }
    });
    ACTIVE_FOR_DOMAIN = !!(st.allowedDomains && st.allowedDomains[bdom]);
    return ACTIVE_FOR_DOMAIN;
  }

  function ordWalk(root){
    const out = [];
    let ord = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null, false);
    while (walker.nextNode()){
      const el = walker.currentNode;
      el.__img_ord = ord++;
      out.push(el);
    }
    return out;
  }

  function parseSrcset(ss){
    if (!ss) return [];
    return ss.split(',').map(s=>s.trim().split(' ')[0]).filter(Boolean);
  }

  function collectCssBg(el){
    const urls = [];
    try {
      const cs = getComputedStyle(el);
      const bg = cs && cs.backgroundImage || '';
      const re = /url\(("([^"]+)"|'([^']+)'|([^\)]+))\)/g;
      let m;
      while ((m = re.exec(bg))){
        const u = (m[2]||m[3]||m[4]||'').trim();
        if (u && !u.startsWith('data:')) urls.push(new URL(u, location.href).toString());
      }
    } catch {}
    return urls;
  }

 // opts.computedBg = false hoppar över getComputedStyle (dyrt) och läser bara
 // inline-stilens bakgrund - används av MutationObserver nedan.
 function attrCandidates(el, opts){
    const computedBg = !opts || opts.computedBg !== false;
    const c = new Set();
    const push = (v)=>{ 
        if (v && typeof v === 'string' && !v.startsWith('data:')) { 
            try { 
                // Hanterar protokoll-lösa URL:er (som börjar med //) genom att lägga till https:
                let url = v.startsWith('//') ? `https:${v}` : v;
                c.add(new URL(url, location.href).toString()); 
            } catch {} 
        } 
    };

    // ---- NYTT FÖR SAMSUNG ----
    // Genomsöker en uttömmande lista av möjliga data-attribut, inklusive Samsungs 'data-desktop-src'
    LAZY_IMAGE_ATTRS.forEach(attr => {
        if (el.hasAttribute(attr)) {
            push(el.getAttribute(attr));
        }
    });
    LAZY_SRCSET_ATTRS.forEach(attr => {
        if (el.hasAttribute(attr)) parseSrcset(el.getAttribute(attr)).forEach(push);
    });

    if (el.tagName === 'IMG'){
      push(el.currentSrc || el.src);
      parseSrcset(el.srcset).forEach(push);
    }
    if (el.tagName === 'SOURCE'){
      parseSrcset(el.srcset).forEach(push);
      push(el.src);
    }
    if (el.tagName === 'A'){
      const href = el.getAttribute('href');
      if (href && /\.(?:jpe?g|png|webp|avif)(?:$|[?#])/.test(href)) push(href);
    }
    if (computedBg) {
      collectCssBg(el).forEach(push);
    } else if (el.style && el.style.backgroundImage) {
      const re = /url\(("([^"]+)"|'([^']+)'|([^\)]+))\)/g;
      let m;
      while ((m = re.exec(el.style.backgroundImage))) push((m[2]||m[3]||m[4]||'').trim());
    }
    if (el.tagName === 'PICTURE'){
      const img = el.querySelector('img');
      if (img) {
        push(img.currentSrc || img.src);
        parseSrcset(img.srcset).forEach(push);
      }
    }
    return Array.from(c);
  }

  function metaAndLinkedImages(){
    const out = new Set();
    const push = (v)=>{ if (v) { try{ out.add(new URL(v, location.href).toString()); }catch{} } };
    document.querySelectorAll('meta[property="og:image"], meta[name="og:image"], meta[name="twitter:image"], meta[property="twitter:image"], meta[itemprop="image"]').forEach(m=>push(m.getAttribute('content')));
    document.querySelectorAll('link[rel~="preload"][as="image"], link[rel~="image_src"]').forEach(l=>push(l.getAttribute('href')));
    document.querySelectorAll('noscript').forEach(ns=>{
      const html = ns.textContent || '';
      const m = html.match(/<img[^>]+src=["']([^"']+)["'][^>]*>/i);
      if (m) push(m[1]);
    });
    document.querySelectorAll('script[type="application/ld+json"]').forEach(s=>{
      try {
        const j = JSON.parse(s.textContent);
        const arr = Array.isArray(j) ? j : [j];
        arr.forEach(o=>{
          const img = o && (o.image || (o.offers && o.offers.image));
          if (typeof img === 'string') push(img);
          else if (Array.isArray(img)) img.forEach(push);
        });
      } catch {}
    });
    return Array.from(out);
  }

  function findImagesInScripts() {
      const urls = new Set();
      const push = (v) => { if (v) { try { urls.add(new URL(v, location.href).toString()); } catch {} } };
      // JSON i skript skriver ofta snedstreck som "\/" eller "/"
      // ("https:\/\/cdn...") - avkoda dem först, annars missas URL:en helt.
      // Matchar även protokoll-lösa "//cdn..." och behåller query-strängen.
      const urlRegex = /(?:https?:)?\/\/[^"'\s<>()\\]+?\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s<>()\\]*)?/gi;
      document.querySelectorAll('script').forEach(script => {
          const raw = script.textContent;
          if (raw.length > 100 && raw.length < 5000000) {
              const content = raw.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
              const matches = content.match(urlRegex);
              if (matches) {
                  matches.forEach(push);
              }
          }
      });
      return Array.from(urls);
  }

  // ---- Bilder i sidans egen data ----
  // Många butiker (Next.js, Magento, headless-butiker) skickar med hela
  // produktgalleriet som JSON, inklusive högupplösta varianter, och galleriet
  // visar bara en bild i taget. Genom att läsa datan direkt får vi alla bilder
  // utan att någon behöver klicka.
  const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|avif)(?:$|[?#])/i;
  const IMAGE_KEY_RE = /(?:image|img|photo|picture|zoom|hires|highres|original|full|large|media)/i;
  const PAGE_DATA_SELECTOR = 'script#__NEXT_DATA__, script[type="application/json"], script[type="application/ld+json"], script[type="text/x-magento-init"]';

  // Går igenom ett JSON-träd och anropar onUrl(url, loose) för varje bild-URL.
  // loose = URL utan filändelse som ligger under en nyckel som tydligt betyder bild.
  function walkJsonForImages(rootValue, onUrl) {
    const stack = [[rootValue, '']];
    let budget = 60000;
    while (stack.length && budget-- > 0) {
      const [v, hint] = stack.pop();
      if (typeof v === 'string') {
        if (v.length > 2048) continue;
        const absolute = /^(?:https?:)?\/\//i.test(v);
        if (!absolute && !v.startsWith('/')) continue;
        if (IMAGE_EXT_RE.test(v)) onUrl(v, false);
        else if (absolute && IMAGE_KEY_RE.test(hint)) onUrl(v, true);
      } else if (Array.isArray(v)) {
        for (let i = v.length - 1; i >= 0; i--) stack.push([v[i], hint]);
      } else if (v && typeof v === 'object') {
        for (const k in v) {
          // Behåll föräldernyckeln för generiska namn: images[].url -> "images.url"
          const parent = hint.split('.').pop();
          stack.push([v[k], parent ? `${parent}.${k}` : k]);
        }
      }
    }
  }

  function pageDataImages() {
    const strict = new Set(), loose = new Set();
    const toAbs = (v) => { try { return new URL(v.startsWith('//') ? `https:${v}` : v, location.href).toString(); } catch { return null; } };
    document.querySelectorAll(PAGE_DATA_SELECTOR).forEach(s => {
      const text = s.textContent || '';
      if (!text || text.length > 5000000) return;
      let data;
      try { data = JSON.parse(text); } catch { return; }
      walkJsonForImages(data, (u, isLoose) => {
        const abs = toAbs(u);
        if (!abs) return;
        (isLoose ? loose : strict).add(abs);
      });
    });
    strict.forEach(u => loose.delete(u));
    return { strict: Array.from(strict), loose: Array.from(loose) };
  }

  // Shopify: /products/<handle>.js returnerar alla produktbilder i originalstorlek.
  async function shopifyProductImages() {
    const m = location.pathname.match(/\/products\/([^/?#]+)/);
    if (!m) return [];
    const isShopify = !!document.querySelector(
      'link[href*="cdn.shopify.com"], script[src*="cdn.shopify.com"], img[src*="cdn.shopify.com"], img[src*="/cdn/shop/"], meta[name="shopify-checkout-api-token"], meta[name="shopify-digital-wallet"]'
    );
    if (!isShopify) return [];
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
    try {
      const url = `${location.origin}${location.pathname.slice(0, m.index)}/products/${m[1]}.js`;
      const res = await fetch(url, { credentials: 'same-origin', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) return [];
      const j = await res.json();
      const list = [];
      (Array.isArray(j.images) ? j.images : []).forEach(u => { if (typeof u === 'string') list.push(u); });
      (Array.isArray(j.media) ? j.media : []).forEach(mm => { if (mm && typeof mm.src === 'string') list.push(mm.src); });
      return list.map(u => { try { return new URL(u.startsWith('//') ? `https:${u}` : u, location.href).toString(); } catch { return null; } }).filter(Boolean);
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ---- Bilder som dyker upp efter sidladdning ----
  // Gallerier byter ofta src på huvudbilden när man klickar på en miniatyr, och
  // lazy-load sätter src först när bilden scrollas fram. Ögonblicksbilden i
  // collectImages() ser bara läget när popupen öppnas, så vi noterar alla
  // bild-URL:er som läggs till i sidan medan den är öppen - med prioritet från
  // det element de dök upp i (galleri = prio 1).
  const OBSERVED = new Map();   // url -> { prio, seq }
  const OBSERVED_MAX = 1500;
  let observedSeq = 0;
  let observer = null;
  let pendingEls = new Map();   // element -> prio när ändringen sågs
  let observeTimer = null;
  let gallerySelectorCache = DEFAULT_GALLERY_SELECTORS.join(', ');

  function storageGet(defaults) {
    return new Promise((res) => {
      try { B.storage.local.get(defaults, (o) => res(o || defaults)); }
      catch { B.storage.local.get(defaults).then((o) => res(o || defaults), () => res(defaults)); }
    });
  }

  function refreshGallerySelectorCache() {
    storageGet({ gallerySelectors: DEFAULT_GALLERY_SELECTORS }).then(st => {
      if (Array.isArray(st.gallerySelectors) && st.gallerySelectors.length) gallerySelectorCache = st.gallerySelectors.join(', ');
    }).catch(() => {});
  }

  // prio räknas ut när ändringen sker (då sitter elementet fortfarande i sidan),
  // så bilder i element som hunnit tas bort igen behåller sin galleri-prio.
  function priorityNow(el) {
    try {
      if (AB.lightboxBox && AB.lightboxBox.contains(el)) return 1;
      return assignPriority(el, gallerySelectorCache);
    } catch { return 3; }
  }

  function recordObserved(el, prio) {
    if (!el) return;
    let urls;
    try { urls = attrCandidates(el, { computedBg: false }); } catch { return; }
    if (!urls.length) return;
    if (typeof prio !== 'number') prio = priorityNow(el);
    for (const u of urls) {
      const prev = OBSERVED.get(u);
      if (prev) { if (prio < prev.prio) prev.prio = prio; continue; }
      if (OBSERVED.size >= OBSERVED_MAX) return;
      OBSERVED.set(u, { prio, seq: observedSeq++ });
    }
  }

  function flushObserved() {
    if (observeTimer) { clearTimeout(observeTimer); observeTimer = null; }
    const els = pendingEls;
    pendingEls = new Map();
    els.forEach((prio, el) => recordObserved(el, prio));
  }

  function queueObserved(el) {
    if (pendingEls.size > 2000) return;
    const prio = priorityNow(el);
    const prev = pendingEls.get(el);
    pendingEls.set(el, prev === undefined ? prio : Math.min(prev, prio));
    if (!observeTimer) observeTimer = setTimeout(flushObserved, 250);
  }

  let lastMutationAt = 0;   // används av galleri-laddningen för att veta när sidan lugnat sig

  function onMutations(list) {
    lastMutationAt = Date.now();
    for (const m of list) {
      if (m.type === 'attributes') {
        if (m.target && m.target.nodeType === 1) queueObserved(m.target);
      } else if (m.type === 'childList') {
        m.addedNodes.forEach(n => {
          if (n.nodeType !== 1) return;
          try {
            if (n.matches(CANDIDATE_SELECTOR)) queueObserved(n);
            const inner = n.querySelectorAll(CANDIDATE_SELECTOR);
            for (let i = 0; i < inner.length && i < 300; i++) queueObserved(inner[i]);
          } catch {}
        });
      }
    }
  }

  function startObserving() {
    if (observer || !document.documentElement) return;
    refreshGallerySelectorCache();
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: OBSERVED_ATTRS });
  }

  function stopObserving() {
    if (observer) { observer.disconnect(); observer = null; }
  }

  // Bilder som bakgrundsskriptet såg laddas i den här fliken (se background.js).
  function getCapturedFromBackground() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve([]), 1500);
      const done = (r) => { clearTimeout(timer); resolve((r && Array.isArray(r.urls)) ? r.urls : []); };
      try {
        const p = B.runtime.sendMessage({ type: 'getCapturedImages' });
        if (p && typeof p.then === 'function') p.then(done, () => done(null));
      } catch { done(null); }
    });
  }

  // Some product-gallery widgets (Vue/React components server-rendered with their
  // props) embed every gallery image's full metadata - including the high-res
  // variant - directly in a JSON attribute, e.g. Proshop's
  // <div images-json='[{"thumb":"...","large":"...","uhd":"..."}, ...]'>.
  // Only the currently-displayed image's high-res URL shows up in the visible
  // <img>/srcset; the rest only appear after clicking through the gallery UI.
  // Reading this attribute directly gets every image at its best resolution
  // without simulating clicks or opening a background tab.
  const GALLERY_JSON_ATTRS = ['images-json', 'data-images', 'data-images-json', 'data-gallery-images'];
  const GALLERY_JSON_KEY_PRIORITY = ['uhd', 'original', 'zoom', 'full', 'xl', 'large', 'big', 'src', 'url', 'image', 'medium', 'thumb'];

  function pickBestGalleryJsonUrl(entry){
    if (typeof entry === 'string') return entry;
    if (!entry || typeof entry !== 'object') return null;
    for (const key of GALLERY_JSON_KEY_PRIORITY) {
      const v = entry[key];
      if (typeof v === 'string' && v.trim()) return v;
    }
    for (const k in entry) {
      if (typeof entry[k] === 'string' && /\.(?:jpe?g|png|webp|avif|gif)(?:$|[?#])/i.test(entry[k])) return entry[k];
    }
    return null;
  }

  function collectGalleryJsonImages(){
    const urls = new Set();
    const selector = GALLERY_JSON_ATTRS.map(a => `[${a}]`).join(',');
    document.querySelectorAll(selector).forEach(el => {
      for (const attr of GALLERY_JSON_ATTRS) {
        const raw = el.getAttribute(attr);
        if (!raw) continue;
        try {
          const data = JSON.parse(raw);
          const arr = Array.isArray(data) ? data : (data && Array.isArray(data.images) ? data.images : null);
          if (!arr) continue;
          arr.forEach(entry => {
            const best = pickBestGalleryJsonUrl(entry);
            if (!best) return;
            try { urls.add(new URL(best, location.href).toString()); } catch {}
          });
        } catch {}
      }
    });
    return Array.from(urls);
  }

  function measureNatural(url){
    return new Promise((resolve)=>{
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = () => resolve({ w: img.naturalWidth||0, h: img.naturalHeight||0 });
      img.onerror = () => resolve({ w: 0, h: 0 });
      img.src = url;
    });
  }

  function isAllowed(u, allowNoExtension = false){
    if (!u) return false;
    const lower = String(u).toLowerCase();
    if (lower.startsWith('data:')) return false;

    // ---- ÄNDRING: Ny, flexibel logik för filändelser ----
    const hasStandardExt = /\.(?:jpe?g|png|webp|avif)(?:$|[?#])/.test(lower);
    if (!hasStandardExt && !allowNoExtension) {
        // Om den saknar standardändelse OCH vi inte tillåter det, avvisa.
        return false;
    }
    
    if (/(?:sprite|icon|logo|svg)/.test(lower)) return false;

    const smallImageMatch = lower.match(/_(\d{1,3})x(\d{1,3})\./);
    if (smallImageMatch) {
        const width = parseInt(smallImageMatch[1], 10);
        const height = parseInt(smallImageMatch[2], 10);
        if (width <= 300 && height <= 300) {
            // Om filnamnet indikerar att bilden är 300x300 eller mindre, ignorera den.
            return false; 
        }
    }

    if (/(klarna|trygg|facebook|google|doubleclick|analytics)/.test(lower)) return false;
    return true;
  }

  function getProductNameFallback(){
    let name = '';
    try {
      const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      for (const s of scripts){
        try {
          const j = JSON.parse(s.textContent);
          const arr = Array.isArray(j) ? j : [j];
          for (const o of arr){
            if (o && (o['@type']==='Product' || (Array.isArray(o['@type']) && o['@type'].includes('Product'))) && o.name){
              name = o.name; break;
            }
          }
          if (name) break;
        } catch {}
      }
    } catch {}
    if (!name){
      const h1 = document.querySelector('h1');
      if (h1 && h1.textContent) name = h1.textContent.trim();
    }
    if (!name) name = (document.title||'').trim();
    return name;
  }

  function assignPriority(el, gallerySelectorString) {
      // Prio 1: Galleri/Lightbox (Högst prio efter Prio 0)
      if (el && el.closest(gallerySelectorString)) {
        return 1;
      }
      // Prio 2: Produktbeskrivning/CMS-innehåll
      if (el && el.closest('[data-test-id="cms-content"], [class*="description"], [class*="cms-content"]')) {
          return 2; 
      }
      // Prio 3: Sidobarer, rekommendationer, etc. (Lägsta prioritet)
      if (el && el.closest('aside, .sidebar, [class*="related"], [class*="recommend"], .accessories')) {
        return 3; 
      }
      // Fallback till Prio 3.
      return 3; 
  }

  function generateTransformedUrls(sourceUrls) {
      const transformed = new Set();
      for (const url of sourceUrls) {
          let currentUrl = url;
          let transformedByRule = false;
          for (const rule of TRANSFORMATION_RULES) {
              if (rule.search.test(currentUrl)) {
                  currentUrl = currentUrl.replace(rule.search, rule.replace);
                  transformedByRule = true;
              }
          }
          // Hantera query-parametrar separat för att bygga en ren URL
          if (transformedByRule && currentUrl.includes('?')) {
              const [baseUrl] = currentUrl.split('?');
              // Lägg till nya query-parametrar bara om vi rensade gamla
              if (TRANSFORMATION_RULES.some(r => r.search.test(url) && r.replace === '')) {
                 transformed.add(baseUrl + FINAL_QUERY_PARAMS);
              }
          }
          transformed.add(currentUrl);
      }
      return Array.from(transformed);
  }

  async function collectImages(){
    const active = await ensureActiveFlag();
    if (!active) return { urls: [], productName: '' };

    // ---- ÄNDRING (SAKNAS I DIN KOD) ----
    // Hämta den nya inställningen "allowNoExtension" från storage
    const storageData = await B.storage.local.get({ 
        gallerySelectors: DEFAULT_GALLERY_SELECTORS,
        allowNoExtension: false 
    });
    const { gallerySelectorString, allowNoExtension } = {
        gallerySelectorString: storageData.gallerySelectors.join(', '),
        allowNoExtension: storageData.allowNoExtension
    };
    
    console.log("Använder följande väljare för prio 1:", gallerySelectorString);

    ordWalk(document.documentElement);

    // Var varje URL hittades: 'dom' (sidans HTML/skript, som tidigare),
    // 'data' (sidans JSON-data / Shopify), 'observed' (dök upp i sidan efter
    // laddning) eller 'network' (webbläsaren laddade den som bild).
    const via = new Map();
    // URL:er som vi vet är bilder trots att filändelse saknas.
    const looseUrls = new Set();
    // Prio/ordning för URL:er utan element i nuvarande DOM.
    const forcedPrioMap = new Map();
    const extraOrd = new Map();

    const set = new Map();
    const push = (u, el, w=0, h=0, forcedPrio) => {
      // ---- ÄNDRING (SAKNAS I DIN KOD) ----
      // Skicka med den nya flaggan till isAllowed()
      if (!isAllowed(u, allowNoExtension || looseUrls.has(u))) return;

      const prio = (typeof forcedPrio === 'number') ? forcedPrio : (el ? assignPriority(el, gallerySelectorString) : 3);
      const ord = el ? el.__img_ord : (extraOrd.has(u) ? extraOrd.get(u) : Number.POSITIVE_INFINITY);

      const prev = set.get(u);
      if (!prev) {
        set.set(u, { url: u, w, h, ord, prio, via: via.get(u) || 'dom' });
      } else {
        if ((!prev.w && w) || (!prev.h && h)) { prev.w = Math.max(prev.w||0, w); prev.h = Math.max(prev.h||0, h); }
        if (ord < (prev.ord || Number.POSITIVE_INFINITY)) prev.ord = ord;
        if (prio < (prev.prio || 3)) prev.prio = prio;
      }
    };

    // Använd en Map för att koppla en URL till dess ursprungliga element
    const elementMap = new Map();
    document.querySelectorAll(CANDIDATE_SELECTOR).forEach(el => {
        attrCandidates(el).forEach(u => {
            if (!elementMap.has(u)) {
                elementMap.set(u, el);
            }
        });
    });

    // Bilder som listas i galleri-JSON (t.ex. Proshops images-json) representerar
    // varje bild i galleriet i sin bästa upplösning, även de som inte är den
    // aktivt visade huvudbilden. Ge dem samma höga prio som ett galleri-träff.
    const galleryJsonUrls = collectGalleryJsonImages();
    galleryJsonUrls.forEach(u => forcedPrioMap.set(u, 1));

    const initialUrls = new Set(elementMap.keys());
    const addUrl = (u, source, opts) => {
      if (!u) return;
      if (!initialUrls.has(u)) initialUrls.add(u);
      if (!via.has(u)) via.set(u, source);
      if (opts && opts.loose) looseUrls.add(u);
      if (opts && typeof opts.prio === 'number') {
        const p = forcedPrioMap.get(u);
        if (p === undefined || opts.prio < p) forcedPrioMap.set(u, opts.prio);
      }
      if (opts && typeof opts.ord === 'number' && !extraOrd.has(u)) extraOrd.set(u, opts.ord);
    };
    initialUrls.forEach(u => via.set(u, 'dom'));
    metaAndLinkedImages().forEach(u => addUrl(u, 'dom'));
    findImagesInScripts().forEach(u => addUrl(u, 'dom'));
    galleryJsonUrls.forEach(u => addUrl(u, 'dom'));

    // Nytt: sidans JSON-data och Shopify-produktdata.
    try {
      const pd = pageDataImages();
      pd.strict.forEach(u => addUrl(u, 'data'));
      pd.loose.forEach(u => addUrl(u, 'data', { loose: true }));
    } catch (e) { console.warn('[Produktbild-samlare] sidans data kunde inte läsas', e); }
    if (window === window.top) {
      (await shopifyProductImages()).forEach(u => addUrl(u, 'data', { prio: 1 }));
    }

    // Nytt: bilder som dök upp i sidan efter att den laddats.
    flushObserved();
    OBSERVED.forEach((info, u) => {
      // Elementets prio när bilden dök upp (t.ex. i galleriet) gäller även om
      // elementet har bytts ut sedan dess.
      if (!elementMap.has(u)) addUrl(u, 'observed', { prio: info.prio, ord: 1e9 + info.seq });
      else if (info.prio === 1) addUrl(u, 'dom', { prio: 1 });
    });

    // Nytt: bilder som webbläsaren laddade i fliken (bara toppramen frågar,
    // listan gäller hela fliken).
    if (window === window.top) {
      const captured = await getCapturedFromBackground();
      captured.forEach((u, i) => addUrl(u, 'network', { loose: true, ord: 2e9 + i }));
    }

    // URL-omvandlingar per källa, så att den gissade högupplösta varianten
    // behåller källans märkning.
    Array.from(initialUrls).forEach(u => {
      generateTransformedUrls([u]).forEach(t => {
        if (initialUrls.has(t)) return;
        initialUrls.add(t);
        via.set(t, via.get(u) || 'dom');
        if (looseUrls.has(u)) looseUrls.add(t);
      });
    });

    const allUrls = Array.from(initialUrls);
    // Bilder vi bara känner till som "lösa" (ingen filändelse, ej i HTML) tas
    // bort om de inte går att ladda eller är pyttesmå (spårningspixlar o.d.).
    const isLooseOnly = (u) => looseUrls.has(u) && !elementMap.has(u) && !IMAGE_EXT_RE.test(u);

    const MEASURE_LIMIT = 600;
    const measurePromises = allUrls.slice(0, MEASURE_LIMIT).map(async (u)=>{
      const el = elementMap.get(u) || null;
      const forcedPrio = forcedPrioMap.get(u);
      let w=0, h=0;
      try { const m = await measureNatural(u); w=m.w; h=m.h; } catch {}
      if (isLooseOnly(u) && w * h < 100 * 100) return;
      push(u, el, w, h, forcedPrio);
    });

    allUrls.slice(MEASURE_LIMIT).forEach(u=>{
      const el = elementMap.get(u) || null;
      const forcedPrio = forcedPrioMap.get(u);
      push(u, el, 0, 0, forcedPrio);
    });

    await Promise.allSettled(measurePromises);

    const productName = getProductNameFallback();
    const finalImages = Array.from(set.values());

    console.log(`--- [Produktbild-samlare] Debug Info: Hittade ${finalImages.length} bilder ---`);
    console.table(finalImages.sort((a,b) => a.prio - b.prio || a.ord - b.ord), ["prio", "ord", "w", "h", "via", "url"]);

    return { urls: finalImages, productName };
  }

  // =====================================================================
  // ---- Ladda galleriet automatiskt ----
  // Bläddrar igenom produktgalleriet i den synliga fliken så att sidan själv
  // laddar alla stora bilder: klickar på varje miniatyr (eller "nästa"),
  // hovrar över huvudbilden för zoom, stegar igenom bildvisningen (lightbox)
  // om en sådan öppnas, och återställer sedan sidan. Bilderna fångas av
  // MutationObserver ovan och av bakgrundsskriptets nätverksfångst.
  //
  // Säkerhet: klickar bara nära huvudbilden, aldrig på köp-/varukorgs-,
  // variant- eller länkar till andra sidor, stoppar navigering och formulär
  // medan den kör, och har ett tak för antal steg och total tid.
  // =====================================================================
  const AB = { running: false, lastUrl: '', lightboxBox: null };
  const AB_MAX_STEPS = 30;
  const AB_TIME_LIMIT_MS = 25000;
  const GENERIC_ROOT_SELECTORS = new Set(['main', '[role="main"]']);
  const UNSAFE_CLICK_RE = /(kundvagn|varukorg|lägg i|add[\s_-]?to[\s_-]?(?:cart|bag|basket)|checkout|kassan|\bbuy\b|\bköp\b|wishlist|önskelista|swatch|variant)/i;
  const NEXT_RE = /(next|nästa|forward|framåt|följande|arrow[-_]?right|chevron[-_]?right|right[-_]?arrow|angle[-_]?right)/i;
  const PREV_RE = /(prev|föregående|bakåt|arrow[-_]?left|chevron[-_]?left|left[-_]?arrow|angle[-_]?left)/i;
  const ACTIVE_RE = /(^|[\s_-])(active|selected|current|is-active|is-selected|swiper-slide-thumb-active|slick-current)($|[\s_-])/i;
  const LIGHTBOX_SELECTOR = 'dialog[open], [role="dialog"], [aria-modal="true"], .pswp, .fancybox-container, .fancybox__container, .glightbox-container, .lg-outer, .mfp-wrap, [class*="lightbox"], [class*="Lightbox"], [class*="modal"], [class*="zoom-overlay"], [class*="fullscreen"]';

  const abSleep = (ms) => new Promise(r => setTimeout(r, ms));
  const classText = (el) => (el && typeof el.className === 'string') ? el.className : ((el && el.getAttribute && el.getAttribute('class')) || '');
  const labelOf = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), classText(el), el.id, el.getAttribute('data-direction'), el.getAttribute('data-action')].filter(Boolean).join(' ');

  function isShown(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  function isDisabledEl(el) {
    return !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || /(^|[\s_-])(disabled|is-disabled|swiper-button-disabled|slick-disabled)($|\s)/i.test(classText(el)));
  }

  function isSafeToClick(el) {
    if (!el || !el.isConnected) return false;
    if (el.matches('button[type="submit"], input[type="submit"], input[type="image"]')) return false;
    if (UNSAFE_CLICK_RE.test(labelOf(el))) return false;
    const txt = (el.textContent || '').trim();
    if (txt.length < 40 && UNSAFE_CLICK_RE.test(txt)) return false;
    if (el.closest('[class*="swatch"], [class*="variant"], [data-variant], [data-option-value]')) return false;
    const a = el.closest('a[href]');
    if (a) {
      const href = a.getAttribute('href') || '';
      if (href && !href.startsWith('#') && !/^javascript:/i.test(href)) {
        try {
          const u = new URL(href, location.href);
          const samePage = u.origin + u.pathname === location.origin + location.pathname;
          if (!samePage && !IMAGE_EXT_RE.test(u.pathname + u.search)) return false; // länk till annan sida
        } catch {}
      }
    }
    return true;
  }

  // Huvudbilden = största synliga <img> högt upp på sidan, i första hand inom galleri-väljarna.
  function findMainImage(selectors, within) {
    let best = null, bestArea = 0;
    const consider = (im) => {
      if (!isShown(im) || !inViewportX(im)) return;
      const r = im.getBoundingClientRect();
      if (r.width < 150 || r.height < 150) return;
      if (r.top + window.scrollY > 2500) return;
      const area = r.width * r.height;
      if (area > bestArea) { best = im; bestArea = area; }
    };
    if (within) { within.querySelectorAll('img').forEach(consider); if (best) return best; }
    for (const sel of selectors || []) {
      if (GENERIC_ROOT_SELECTORS.has(String(sel).trim())) continue;
      try { document.querySelectorAll(sel).forEach(root => root.querySelectorAll('img').forEach(consider)); } catch {}
    }
    if (!best) document.querySelectorAll('img').forEach(consider);
    return best;
  }

  // Bilder i en karusell som ligger utanför skärmen i sidled räknas inte som huvudbild.
  function inViewportX(el) {
    const r = el.getBoundingClientRect();
    return r.right > 0 && r.left < innerWidth;
  }

  function clickableFor(img, container) {
    const c = img.closest('button, a, [role="button"], [role="tab"], [role="option"], li, [data-slide-to], [data-index], [class*="thumb"], [class*="slide"]');
    return (c && container.contains(c) && c !== container) ? c : img;
  }

  // Letar efter en grupp (lista) av små klickbara bilder nära huvudbilden.
  function thumbGroupsIn(container, main, mainRect) {
    const maxW = Math.max(60, Math.min(260, mainRect.width * 0.5));
    const maxH = Math.max(60, Math.min(260, mainRect.height * 0.5));
    const byParent = new Map();
    container.querySelectorAll('img').forEach(im => {
      if (im === main || main.contains(im) || !isShown(im)) return;
      const r = im.getBoundingClientRect();
      if (r.width > maxW || r.height > maxH || r.width < 16 || r.height < 16) return;
      const click = clickableFor(im, container);
      if (!isSafeToClick(click)) return;
      let item = click;
      while (item.parentElement && item.parentElement !== container && item.parentElement.children.length < 2) item = item.parentElement;
      const key = item.parentElement;
      if (!key) return;
      if (!byParent.has(key)) byParent.set(key, []);
      const arr = byParent.get(key);
      if (!arr.includes(click)) arr.push(click);
    });
    return Array.from(byParent.values()).filter(a => a.length >= 2 && a.length <= 60);
  }

  function findThumbs(main) {
    const mainRect = main.getBoundingClientRect();
    let node = main.parentElement;
    for (let depth = 0; node && depth < 8 && node !== document.body && node !== document.documentElement; depth++, node = node.parentElement) {
      const groups = thumbGroupsIn(node, main, mainRect);
      if (groups.length) {
        groups.sort((a, b) => b.length - a.length);
        return { container: node, items: groups[0] };
      }
    }
    return { container: main.parentElement || document.body, items: [] };
  }

  function findNavButton(main, dir, scope) {
    const re = dir === 'next' ? NEXT_RE : PREV_RE;
    const glyph = dir === 'next' ? /^(›|→|>|»|❯|⟩)$/ : /^(‹|←|<|«|❮|⟨)$/;
    let node = scope || main.parentElement;
    for (let d = 0; node && d < 6 && node !== document.documentElement; d++, node = node.parentElement) {
      const found = Array.from(node.querySelectorAll('button, a, [role="button"], [class*="arrow"], [class*="next"], [class*="prev"]')).find(el =>
        isShown(el) && isSafeToClick(el) && (re.test(labelOf(el)) || glyph.test((el.textContent || '').trim()))
      );
      if (found) return found;
      if (scope) break; // i en lightbox letar vi bara inuti den
    }
    return null;
  }

  function fireMouse(el, types, x, y) {
    for (const t of types) {
      const init = { bubbles: !/enter|leave/.test(t), cancelable: true, clientX: x, clientY: y, button: 0, buttons: /down|move/.test(t) ? 1 : 0 };
      try {
        const Ctor = t.startsWith('pointer') && typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ctor(t, t.startsWith('pointer') ? Object.assign({ pointerType: 'mouse', isPrimary: true }, init) : init));
      } catch {}
    }
  }

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }

  // Hovra + klicka, så att både hover-, pointer- och klick-baserade gallerier reagerar.
  function activate(el) {
    const [x, y] = centerOf(el);
    fireMouse(el, ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup'], x, y);
    try { el.click(); } catch {}
  }

  // Zoom-bibliotek laddar ofta den största bilden först vid hover/musrörelse.
  async function hoverZoom(img) {
    if (!img || !img.isConnected) return;
    const r = img.getBoundingClientRect();
    if (r.width < 50) return;
    fireMouse(img, ['pointerover', 'pointerenter', 'mouseover', 'mouseenter'], r.left + r.width / 2, r.top + r.height / 2);
    for (const [fx, fy] of [[0.3, 0.3], [0.5, 0.5], [0.7, 0.7]]) {
      fireMouse(img, ['pointermove', 'mousemove'], r.left + r.width * fx, r.top + r.height * fy);
      await abSleep(60);
    }
    await abSleep(250);
    fireMouse(img, ['pointerout', 'pointerleave', 'mouseout', 'mouseleave'], r.right + 5, r.bottom + 5);
  }

  // Väntar tills sidan slutat ändra sig och synliga bilder laddats klart.
  async function settle(minMs = 300, maxMs = 2500) {
    const t0 = Date.now();
    await abSleep(minMs);
    while (Date.now() - t0 < maxMs) {
      const quiet = Date.now() - lastMutationAt > 200;
      const loading = Array.from(document.images).some(im => !im.complete && inViewport(im) && isShown(im));
      if (quiet && !loading) return;
      await abSleep(100);
    }
  }

  function activeIndex(items) {
    const i = items.findIndex(el => {
      const host = el.closest('li, [role="tab"], [role="option"]') || el;
      return el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'true' ||
             host.getAttribute('aria-selected') === 'true' || ACTIVE_RE.test(classText(el)) || ACTIVE_RE.test(classText(host));
    });
    return i >= 0 ? i : 0;
  }

  // Stoppar navigering och formulär medan galleriet laddas. Klick-lyssnaren
  // ligger i bubbelfasen på window, så sidans egna lightbox-skript hinner
  // hantera klicket först - vi stoppar bara det som annars hade lämnat sidan.
  function installNavigationGuard() {
    const onClick = (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a || e.defaultPrevented) return;
      const href = a.getAttribute('href') || '';
      if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;
      e.preventDefault();
    };
    const onSubmit = (e) => { e.preventDefault(); e.stopPropagation(); };
    window.addEventListener('click', onClick, false);
    window.addEventListener('submit', onSubmit, true);
    return () => {
      window.removeEventListener('click', onClick, false);
      window.removeEventListener('submit', onSubmit, true);
    };
  }

  function openOverlays() {
    const list = [];
    try {
      document.querySelectorAll(LIGHTBOX_SELECTOR).forEach(el => {
        if (!isShown(el) || !el.querySelector('img')) return;
        const r = el.getBoundingClientRect();
        if (r.width < innerWidth * 0.5 || r.height < innerHeight * 0.5) return;
        if (list.some(o => o.contains(el))) return;
        for (let i = list.length - 1; i >= 0; i--) if (el.contains(list[i])) list.splice(i, 1);
        list.push(el);
      });
    } catch {}
    return list;
  }

  function pressKey(target, key) {
    const keyCode = { ArrowRight: 39, ArrowLeft: 37, Escape: 27 }[key] || 0;
    for (const type of ['keydown', 'keyup']) {
      try { target.dispatchEvent(new KeyboardEvent(type, { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true })); } catch {}
    }
  }

  function observedCount() { flushObserved(); return OBSERVED.size; }

  // Klickar framåt tills knappen blir inaktiv, inget nytt dyker upp på 3 steg, eller taket nås.
  async function stepThrough(nextFn, deadline, progress) {
    let steps = 0, idle = 0;
    while (steps < AB_MAX_STEPS && Date.now() < deadline && idle < 3) {
      const before = observedCount();
      if (!(await nextFn())) break;
      steps++;
      await settle();
      progress(steps);
      idle = observedCount() > before ? 0 : idle + 1;
    }
    return steps;
  }

  async function tryLightbox(main, deadline, progress) {
    const result = { opened: false, closed: true, steps: 0 };
    const opener = main.closest('a, button, [role="button"]');
    const cursor = getComputedStyle(main).cursor;
    if (!opener && !/zoom-in|pointer/.test(cursor) && !/zoom-in|pointer/.test(getComputedStyle(main.parentElement || main).cursor)) return result;

    sendProgress('Öppnar bildvisningen…');
    const before = new Set(openOverlays());
    activate(opener && isSafeToClick(opener) ? opener : main);
    await settle(600, 3000);
    const box = openOverlays().find(o => !before.has(o));
    if (!box) return result;
    result.opened = true;
    result.closed = false;
    // Bilder i bildvisningen är produktgalleriet: ge dem galleri-prio.
    AB.lightboxBox = box;
    box.querySelectorAll('img').forEach(im => recordObserved(im, 1));

    const firstNext = findNavButton(box.querySelector('img') || box, 'next', box);
    result.steps = await stepThrough(async () => {
      const next = findNavButton(box.querySelector('img') || box, 'next', box) || firstNext;
      if (next && next.isConnected) {
        if (isDisabledEl(next)) return false;
        activate(next);
      } else {
        pressKey(document, 'ArrowRight');
      }
      return true;
    }, deadline, progress);

    // Stäng: Escape, sedan stängknapp.
    for (const attempt of [0, 1, 2]) {
      if (!box.isConnected || !isShown(box)) break;
      if (attempt === 0) { pressKey(document, 'Escape'); pressKey(box, 'Escape'); }
      else {
        const close = Array.from(box.querySelectorAll('button, a, [role="button"], [class*="close"]')).find(el =>
          isShown(el) && /(close|stäng|stang|×|✕)/i.test(labelOf(el) + ' ' + (el.textContent || '').trim()));
        if (close) activate(close); else pressKey(document, 'Escape');
      }
      await settle(400, 1500);
    }
    flushObserved();
    AB.lightboxBox = null;
    result.closed = !box.isConnected || !isShown(box);
    return result;
  }

  function sendProgress(text) {
    try {
      const p = B.runtime.sendMessage({ type: 'autoBrowseProgress', text });
      if (p && p.catch) p.catch(() => {});
    } catch {}
  }

  async function autoBrowseGallery(opts) {
    opts = opts || {};
    if (AB.running) return { ok: false, reason: 'busy' };
    if (!opts.force && AB.lastUrl === location.href) return { ok: true, skipped: true };
    if (!(await ensureActiveFlag())) return { ok: false, reason: 'inactive' };

    AB.running = true;
    const t0 = Date.now();
    const deadline = t0 + AB_TIME_LIMIT_MS;
    const startObserved = observedCount();
    const scrollPos = [window.scrollX, window.scrollY];
    const removeGuard = installNavigationGuard();
    const result = { ok: true, mode: 'none', steps: 0, restored: true, lightbox: null };
    try {
      startObserving();
      const selectors = Array.isArray(opts.gallerySelectors) && opts.gallerySelectors.length ? opts.gallerySelectors : DEFAULT_GALLERY_SELECTORS;
      const recipe = opts.recipe || {};
      const main = findMainImage(selectors);
      if (!main) { result.mode = 'no-gallery'; return result; }

      // 1) Miniatyrer (egen väljare för sajten går före den automatiska sökningen)
      let thumbs = [];
      let scope = null;
      if (recipe.thumbs) {
        try { thumbs = Array.from(document.querySelectorAll(recipe.thumbs)).filter(el => isShown(el) && isSafeToClick(el)); } catch {}
      }
      if (!thumbs.length) {
        const found = findThumbs(main);
        thumbs = found.items;
        scope = found.container;
      }

      if (thumbs.length >= 2) {
        result.mode = 'thumbs';
        const list = thumbs.slice(0, AB_MAX_STEPS);
        const initial = activeIndex(list);
        for (let i = 0; i < list.length && Date.now() < deadline; i++) {
          if (!list[i].isConnected) continue;
          activate(list[i]);
          await settle();
          await hoverZoom(findMainImage(selectors, scope) || main);
          result.steps++;
          sendProgress(`Bläddrar i galleriet… ${i + 1}/${list.length}`);
        }
        if (list[initial] && list[initial].isConnected) { activate(list[initial]); await settle(); }
      } else {
        // 2) Nästa-knapp (karusell)
        let next = null;
        if (recipe.next) { try { next = document.querySelector(recipe.next); } catch {} }
        if (!next) next = findNavButton(main, 'next');
        if (next) {
          result.mode = 'next';
          await hoverZoom(main);
          result.steps = await stepThrough(async () => {
            if (!next.isConnected || isDisabledEl(next)) return false;
            activate(next);
            return true;
          }, deadline, (n) => sendProgress(`Bläddrar i galleriet… ${n}`));
          // Tillbaka till början
          const prev = findNavButton(main.isConnected ? main : next, 'prev');
          if (prev) {
            for (let i = 0; i < result.steps && !isDisabledEl(prev); i++) { activate(prev); await abSleep(250); }
            await settle();
          } else if (result.steps) {
            result.restored = false;
          }
        } else {
          result.mode = 'zoom-only';
          await hoverZoom(main);
          await settle();
        }
      }

      // 3) Bildvisning (lightbox) från huvudbilden
      if (opts.lightbox !== false && Date.now() < deadline) {
        const current = findMainImage(selectors, scope) || main;
        if (current && current.isConnected) {
          result.lightbox = await tryLightbox(current, deadline, (n) => sendProgress(`Bläddrar i bildvisningen… ${n}`));
          if (result.lightbox.opened && !result.lightbox.closed) result.restored = false;
        }
      }
      AB.lastUrl = location.href;
      return result;
    } catch (e) {
      console.warn('[Produktbild-samlare] galleri-laddning misslyckades', e);
      return Object.assign(result, { ok: false, reason: String((e && e.message) || e) });
    } finally {
      AB.lightboxBox = null;
      removeGuard();
      window.scrollTo(scrollPos[0], scrollPos[1]);
      result.newObserved = observedCount() - startObserved;
      result.ms = Date.now() - t0;
      AB.running = false;
    }
  }

  (typeof B.runtime.onMessage !== 'undefined') && B.runtime.onMessage.addListener((msg, sender, sendResponse)=>{
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'collectImages'){
      (async()=>{
        try { const res = await collectImages(); sendResponse(res); }
        catch (e) { console.error(e); sendResponse({ urls: [], productName: '' }); }
      })();
      return true; // async
    }
    if (msg.type === 'autoBrowseGallery'){
      if (window !== window.top) return; // bara toppramen bläddrar
      autoBrowseGallery(msg).then(sendResponse, (e) => sendResponse({ ok: false, reason: String(e) }));
      return true; // async
    }
    if (msg.type === 'setActiveForDomain'){
      ACTIVE_FOR_DOMAIN = !!msg.active;
      if (ACTIVE_FOR_DOMAIN) startObserving(); else stopObserving();
      sendResponse && sendResponse({ ok: true });
      return; // sync ok
    }
    if (msg.type === 'fetchImageBlob'){
      // Fetching here (in the page's own origin) avoids the CORS block that hits
      // the background page when an image's host sends no CORS headers - most
      // gallery images are same-origin to the product page anyway.
      (async()=>{
        try {
          const res = await fetch(msg.url, { credentials: 'omit', cache: msg.cache || 'no-cache' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const blob = await res.blob();
          sendResponse({ ok: true, blob });
        } catch (e) {
          sendResponse({ ok: false, error: String((e && e.message) || e) });
        }
      })();
      return true; // async
    }
  });

  // Börja notera bilder direkt om domänen redan är aktiverad.
  ensureActiveFlag().then(active => { if (active) startObserving(); }).catch(() => {});
  if (B.storage && B.storage.onChanged) {
    B.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.gallerySelectors) {
        const v = changes.gallerySelectors.newValue;
        gallerySelectorCache = (Array.isArray(v) && v.length ? v : DEFAULT_GALLERY_SELECTORS).join(', ');
      }
    });
  }
})();