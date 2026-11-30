// Service worker: lets the app open with no internet connection.
// App files are fetched fresh when online (so updates show up right away) and
// served from the cache when offline. Your data is never cached here; it lives
// in the app's own storage and syncs to the database.
// Bump CACHE (and APP_VERSION in app.js) with each release.

const CACHE = "fitness-tracker-v2";
const APP_FILES = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "config.js",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/apple-touch-icon.png",
  "icons/favicon.png",
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2/dist/umd/supabase.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES.map((u) => new Request(u, { cache: "no-cache" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const isAppFile = url.origin === self.location.origin || url.hostname === "cdn.jsdelivr.net";
  if (!isAppFile) return; // database requests always go straight to the network

  // Network first, cache as fallback.
  event.respondWith(
    // "no-cache" = always ask the server if the file changed (it answers
    // "not modified" cheaply), instead of reusing a copy for up to 10 minutes.
    fetch(req, { cache: "no-cache" })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match("index.html")))
  );
});
