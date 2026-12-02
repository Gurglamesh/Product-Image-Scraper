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

 function attrCandidates(el){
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
    const dataAttrs = ['data-desktop-src', 'data-full-img', 'data-src', 'data-original', 'data-lazy', 'data-zoom', 'data-large', 'data-full', 'data-fancybox', 'data-image', 'data-img', 'data-photo'];
    dataAttrs.forEach(attr => {
        if (el.hasAttribute(attr)) {
            push(el.getAttribute(attr));
        }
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
    collectCssBg(el).forEach(push);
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
      const urlRegex = /https?:\/\/[^"']+\.(?:jpe?g|png|webp|avif)/g;
      document.querySelectorAll('script').forEach(script => {
          const content = script.textContent;
          if (content.length > 100) {
              const matches = content.match(urlRegex);
              if (matches) {
                  matches.forEach(push);
              }
          }
      });
      return Array.from(urls);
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
    
    const set = new Map();
    const push = (u, el, w=0, h=0, forcedPrio) => {
      // ---- ÄNDRING (SAKNAS I DIN KOD) ----
      // Skicka med den nya flaggan till isAllowed()
      if (!isAllowed(u, allowNoExtension)) return;

      const prio = (typeof forcedPrio === 'number') ? forcedPrio : (el ? assignPriority(el, gallerySelectorString) : 3);
      const ord = el ? el.__img_ord : Number.POSITIVE_INFINITY;

      const prev = set.get(u);
      if (!prev) {
        set.set(u, { url: u, w, h, ord, prio });
      } else {
        if ((!prev.w && w) || (!prev.h && h)) { prev.w = Math.max(prev.w||0, w); prev.h = Math.max(prev.h||0, h); }
        if (ord < (prev.ord || Number.POSITIVE_INFINITY)) prev.ord = ord;
        if (prio < (prev.prio || 3)) prev.prio = prio;
      }
    };

    // Använd en Map för att koppla en URL till dess ursprungliga element
    const elementMap = new Map();
    document.querySelectorAll('img, source, a, picture, figure, [style*="background"], [data-src], [data-original], [data-lazy], [data-desktop-src]').forEach(el => {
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
    const galleryJsonUrlSet = new Set(galleryJsonUrls);

    const initialUrls = new Set(elementMap.keys());
    metaAndLinkedImages().forEach(u => initialUrls.add(u));
    findImagesInScripts().forEach(u => initialUrls.add(u));
    galleryJsonUrls.forEach(u => initialUrls.add(u));

    const transformedUrls = generateTransformedUrls(Array.from(initialUrls));
    transformedUrls.forEach(u => initialUrls.add(u));

    const allUrls = Array.from(initialUrls);

    const measurePromises = allUrls.slice(0, 500).map(async (u)=>{
      const el = elementMap.get(u) || null;
      const forcedPrio = galleryJsonUrlSet.has(u) ? 1 : undefined;
      let w=0, h=0;
      try { const m = await measureNatural(u); w=m.w; h=m.h; } catch {}
      push(u, el, w, h, forcedPrio);
    });

    allUrls.slice(500).forEach(u=>{
      const el = elementMap.get(u) || null;
      const forcedPrio = galleryJsonUrlSet.has(u) ? 1 : undefined;
      push(u, el, 0, 0, forcedPrio);
    });

    await Promise.allSettled(measurePromises);

    const productName = getProductNameFallback();
    const finalImages = Array.from(set.values());

    console.log(`--- [Produktbild-samlare] Debug Info: Hittade ${finalImages.length} bilder ---`);
    console.table(finalImages.sort((a,b) => a.prio - b.prio || a.ord - b.ord), ["prio", "ord", "w", "h", "url"]);

    return { urls: finalImages, productName };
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
    if (msg.type === 'setActiveForDomain'){
      ACTIVE_FOR_DOMAIN = !!msg.active;
      sendResponse && sendResponse({ ok: true });
      return; // sync ok
    }
    if (msg.type === 'fetchImageBlob'){
      // Fetching here (in the page's own origin) avoids the CORS block that hits
      // the background page when an image's host sends no CORS headers - most
      // gallery images are same-origin to the product page anyway.
      (async()=>{
        try {
          const res = await fetch(msg.url, { credentials: 'omit', cache: 'no-cache' });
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
})();