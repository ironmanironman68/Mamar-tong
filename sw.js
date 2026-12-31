/* Mamar Tong service worker — offline app shell.
   Bump VERSION together with the ?v= cache-bust in index.html.
   Install precaches the shell ATOMICALLY: it reads index.html, collects
   every same-origin script/style/icon it references (so the Vercel split
   app.js+app2.js+app3.js and the GitHub Pages single app.js both work),
   and cache.addAll() either stores the whole consistent shell or fails
   the install, leaving the previous version serving. Supabase API/auth
   traffic is never cached; signed media files are cached by path
   (best-effort thumbnails offline). */
"use strict";

const VERSION = "20261231-offline";
const SHELL_CACHE = `mt-shell-${VERSION}`;
const RUNTIME_CACHE = `mt-runtime-${VERSION}`;
const MEDIA_CACHE = `mt-media-${VERSION}`;
const MEDIA_MAX = 80;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const indexUrl = new URL("index.html", self.registration.scope).href;
    const response = await fetch(indexUrl, { cache: "no-store" });
    if (!response.ok) throw new Error("index fetch failed");
    const html = await response.clone().text();
    const urls = new Set(["./", "index.html", "manifest.webmanifest", "assets/logo.svg"]);
    const attr = /(?:src|href)="([^"]+)"/g;
    let match;
    while ((match = attr.exec(html))) {
      const raw = match[1];
      if (/^(https?:)?\/\//.test(raw) || raw.startsWith("data:") || raw.startsWith("#")) continue;
      if (/\.(js|css|svg|png|jpg|webmanifest)(\?|$)/.test(raw)) urls.add(raw);
    }
    const cache = await caches.open(SHELL_CACHE);
    await cache.put("index.html", response);
    // Atomic: one missing shell file fails the whole install.
    await cache.addAll([...urls].filter((u) => u !== "index.html"));
    // Best effort only: install icons + Supabase library (CDN). These must
    // not block the shell (icons are absent on GitHub Pages).
    const runtime = await caches.open(RUNTIME_CACHE);
    await Promise.allSettled([
      "assets/icon-512.png", "assets/icon-192.png",
      "assets/icon-maskable-512.png", "assets/og-image.jpg",
      ...["boy", "girl"].flatMap((g) =>
        [1, 2, 3, 4, 5, 6].map((i) => `assets/avatars/${g}-${i}.jpg`)),
      "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/dist/umd/supabase.min.js",
    ].map(async (url) => {
      const res = await fetch(url, { mode: "cors" });
      if (res.ok) await runtime.put(url, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, RUNTIME_CACHE, MEDIA_CACHE]);
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith("mt-") && !keep.has(name))
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function pruneMedia(cache) {
  const keys = await cache.keys();
  if (keys.length <= MEDIA_MAX) return;
  await Promise.all(keys.slice(0, keys.length - MEDIA_MAX)
    .map((key) => cache.delete(key)));
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  // Signed Supabase media: cache by path (signature query changes each
  // signing) so photos/voice already seen still show offline.
  if (url.hostname.endsWith(".supabase.co") &&
      url.pathname.includes("/storage/v1/object/sign/")) {
    const key = new Request(url.origin + url.pathname);
    event.respondWith((async () => {
      const cache = await caches.open(MEDIA_CACHE);
      const cached = await cache.match(key);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        await cache.put(key, response.clone());
        pruneMedia(cache);
      }
      return response;
    })());
    return;
  }
  // All other Supabase traffic (auth, REST, realtime): network only.
  if (url.hostname.endsWith(".supabase.co")) return;

  // Supabase JS library from CDN: cache-first (needed to boot offline).
  if (url.hostname === "cdn.jsdelivr.net") {
    event.respondWith((async () => {
      const cache = await caches.open(RUNTIME_CACHE);
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
    return;
  }
  if (url.origin !== self.location.origin) return;

  // Page navigations: fresh when online, saved shell when offline.
  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(SHELL_CACHE);
          cache.put("index.html", response.clone());
        }
        return response;
      } catch (e) {
        const cache = await caches.open(SHELL_CACHE);
        return (await cache.match("index.html")) ||
          (await cache.match("./")) ||
          new Response("Mamar Tong is offline and not saved on this device yet. " +
            "Open it once with internet, then it works offline.",
            { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
    })());
    return;
  }

  // Same-origin assets (versioned JS/CSS, logo, icons, avatars):
  // cache-first, fill runtime cache on miss.
  event.respondWith((async () => {
    const shell = await caches.open(SHELL_CACHE);
    const hit = await shell.match(request, { ignoreSearch: false }) ||
      await (await caches.open(RUNTIME_CACHE)).match(request);
    if (hit) return hit;
    const response = await fetch(request);
    if (response.ok) {
      const runtime = await caches.open(RUNTIME_CACHE);
      runtime.put(request, response.clone());
    }
    return response;
  })());
});
