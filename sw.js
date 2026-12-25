'use strict';
/* The Show 26 offline cache (fit81; fit85 commentary split files, 12 vols <=2.8MB).
   Strategy: cache-first for the game page (instant open, offline playable),
   background revalidation (ETag, 304 when unchanged) to pick up new builds,
   then notify open pages so they can offer "update" instead of forcing a reload
   mid-game. A ?v=NN link newer than the cached build goes network-first
   (explicit new-version link), falling back to cache on failure/timeout.
   Future releases: bump <meta name="ts26-build"> + BUILD in index.html.
   This file does not need to change for a normal release; the background
   check swaps the cached index.html and clears nothing else. */
const CACHE = 'ts26-game-cache-v1';
const INDEX_URL = new URL('./index.html', self.location.href).href;
const META_URL = new URL('./__ts26_meta__', self.location.href).href;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 12000;
let checking = null;

function parseBuild(text) {
  const m = /name="ts26-build"\s+content="(fit\d+)"/.exec(text || '');
  return m ? m[1] : null;
}
function buildNum(build) {
  const m = /^fit(\d+)$/.exec(build || '');
  return m ? parseInt(m[1], 10) : 0;
}
function looksLikeGame(text) {
  return !!text && text.length > 100000 && !!parseBuild(text);
}
async function readMeta(cache) {
  try {
    const r = await cache.match(META_URL);
    if (r) return await r.json();
  } catch (e) { /* ignore */ }
  return {};
}
async function writeMeta(cache, meta) {
  try {
    await cache.put(META_URL, new Response(JSON.stringify(meta), {
      headers: { 'Content-Type': 'application/json' }
    }));
  } catch (e) { /* ignore */ }
}
async function storeGame(cache, text, build, checkUrl) {
  await cache.put(INDEX_URL, new Response(text, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  }));
  const meta = await readMeta(cache);
  meta.build = build;
  meta.checkedAt = Date.now();
  /* checkUrl = a URL whose response sits in the HTTP cache with an ETag,
     so background revalidation costs a 304 instead of a full download.
     (Static hosting serves the same index.html for any ?v= query.) */
  if (checkUrl) meta.checkUrl = checkUrl;
  await writeMeta(cache, meta);
}
async function notifyUpdate(build) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  clients.forEach(c => {
    try { c.postMessage({ type: 'ts26-update-ready', build }); } catch (e) { /* ignore */ }
  });
}

/* Background update check. cache:'no-cache' revalidates with the server
   (ETag) so an unchanged build costs only response headers, not 2.8MB. */
function checkForUpdate(force) {
  if (checking) return checking;
  checking = (async () => {
    try {
      const cache = await caches.open(CACHE);
      const meta = await readMeta(cache);
      if (!force && meta.checkedAt && Date.now() - meta.checkedAt < CHECK_INTERVAL_MS) return;
      const res = await fetch(meta.checkUrl || INDEX_URL, { cache: 'no-cache' });
      if (!res || !res.ok) return;
      const text = await res.text();
      if (!looksLikeGame(text)) return;
      const build = parseBuild(text);
      const cachedBuild = meta.build || null;
      if (build !== cachedBuild) {
        await storeGame(cache, text, build);
        /* drop commentary parts from other builds; page loader refetches
           the parts named by the new index and caches them for offline */
        try {
          const keys = await cache.keys();
          await Promise.all(keys
            .filter(r => /commentary-\d+\.txt/.test(r.url) &&
              r.url.indexOf('v=' + buildNum(build)) < 0)
            .map(r => cache.delete(r)));
        } catch (e) { /* ignore */ }
        if (cachedBuild) await notifyUpdate(build);
      } else {
        meta.checkedAt = Date.now();
        await writeMeta(cache, meta);
      }
    } catch (e) { /* offline etc: keep playing from cache */ }
  })();
  checking.then(() => { checking = null; }, () => { checking = null; });
  return checking;
}

async function fetchWithTimeout(url, ms) {
  const ctl = ('AbortController' in self) ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms) : null;
  try {
    return await fetch(url, { cache: 'no-cache', signal: ctl ? ctl.signal : undefined });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function handleNavigation(event, url) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(INDEX_URL);
  const meta = await readMeta(cache);
  let cachedBuild = meta.build || null;
  if (cached && !cachedBuild) {
    try { cachedBuild = parseBuild(await cached.clone().text()); } catch (e) { /* ignore */ }
  }
  const vParam = url.searchParams.get('v');
  const wantsNewer = cached && vParam && /^\d+$/.test(vParam) &&
    parseInt(vParam, 10) > buildNum(cachedBuild);

  if (wantsNewer) {
    /* Explicit newer-version link: try network first so the new build is
       what opens; never strand the user if the network is dead/slow. */
    try {
      const res = await fetchWithTimeout(url.href, NETWORK_TIMEOUT_MS);
      if (res && res.ok) {
        const text = await res.clone().text();
        if (looksLikeGame(text) && buildNum(parseBuild(text)) >= parseInt(vParam, 10)) {
          event.waitUntil(storeGame(cache, text, parseBuild(text), url.href));
          return res;
        }
      }
    } catch (e) { /* fall through to cache */ }
    event.waitUntil(checkForUpdate(true));
    return cached;
  }

  if (cached) {
    event.waitUntil(checkForUpdate(false));
    return cached;
  }

  /* First controlled load with empty cache: network, then store. */
  const res = await fetch(event.request);
  if (res && res.ok) {
    const clone = res.clone();
    event.waitUntil((async () => {
      try {
        const text = await clone.text();
        if (looksLikeGame(text)) await storeGame(cache, text, parseBuild(text), url.href);
      } catch (e) { /* ignore */ }
    })());
  }
  return res;
}

self.addEventListener('install', event => {
  /* No precache fetch here: the first page load already downloaded the game,
     downloading it again would double the cost on a slow connection.
     The page fills the cache from the HTTP cache after load. */
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k.indexOf('ts26-') === 0 && k !== CACHE)
      .map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'ts26-check-update') {
    event.waitUntil(checkForUpdate(false));
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return; /* leave external alone */
  const path = url.pathname;
  if (/\/commentary-\d+\.txt$/.test(path)) {
    /* fit85 split commentary audio: cache-first, fill on first download */
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req.url);
      if (hit) return hit;
      const res = await fetch(req);
      if (res && res.ok) {
        const clone = res.clone();
        /* read fully before put: clone-tee of a multi-MB body while the page
           reads it makes Cache.put fail with NetworkError */
        event.waitUntil(clone.text().then(t =>
          cache.put(req.url, new Response(t, { headers: { 'Content-Type': 'text/plain' } }))
        ).catch(() => {}));
      }
      return res;
    })());
    return;
  }
  const isGamePage = req.mode === 'navigate' ||
    path.endsWith('/') || path.endsWith('/index.html');
  if (!isGamePage) return; /* sw.js and anything else: plain network */
  event.respondWith(handleNavigation(event, url));
});
