/*
 * Service worker: keeps the app shell (built scripts, styles, icons and the page itself) so
 * the installed app starts fast and opens without a connection. Groundwork for offline
 * reading (#13).
 *
 * The site sits behind a login. Only plain 200 responses from this site are ever stored, so
 * a redirect to the login page, or the login page itself, never ends up in the cache. API
 * calls and book files always go to the network.
 */
const VERSION = "v2";
const SHELL = `library-shell-${VERSION}`;
const PRECACHE = ["/manifest.webmanifest", "/icons/icon-192.png", "/icons/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then(async (cache) => {
        await Promise.all(PRECACHE.map((url) => fetch(url, { credentials: "include" }).then((res) => keep(cache, url, res)).catch(() => {})));
        await precachePage(cache);
      })
      .then(() => self.skipWaiting()),
  );
});

/**
 * The page and the scripts and styles it names, stored right at install. Without this the app only opens
 * offline after a second visit: the first page load happens before the worker controls it, so none of its
 * files would pass through the fetch handler below. A login redirect is never stored (see keep()).
 */
async function precachePage(cache) {
  try {
    await storePage(cache, await fetch("/", { credentials: "include" }));
  } catch {
    // offline now: the next visit stores it
  }
}

/**
 * Stores the page and every built file of this version (the list comes from /asset-manifest.json, written by
 * the build; the files the page names directly are the fallback), and drops built files of older versions.
 * Only the real page is stored, never a login redirect.
 */
async function storePage(cache, res) {
  if (!res.ok || res.redirected || !(res.headers.get("content-type") || "").includes("text/html")) return;
  const html = await res.clone().text();
  await keep(cache, "/", res);
  let files = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))];
  let complete = false;
  try {
    const list = await fetch("/asset-manifest.json", { cache: "no-cache" });
    if (list.ok && (list.headers.get("content-type") || "").includes("json")) {
      files = await list.json();
      complete = true;
    }
  } catch {
    // keep the fallback list
  }
  await Promise.all(files.map((url) => cache.match(url).then((hit) => hit || fetch(url).then((r) => keep(cache, url, r))).catch(() => {})));
  if (complete) {
    const wanted = new Set(files);
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/assets/") && !wanted.has(path)) await cache.delete(req);
    }
  }
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("library-") && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Stores a response only if it's a real page or file from this site, never a redirect or a login page. */
function keep(cache, key, res) {
  if (res && res.ok && res.status === 200 && res.type === "basic" && !res.redirected) return cache.put(key, res.clone());
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  // Always live: the API, book files and covers, and the login service's own paths. Book files
  // (/api/books/<id>/file) are never stored here: ranges of them are kept by the app's own chunk store
  // (web/src/lib/chunkStore.ts, cache "pdf-chunks-v1", which the cleanup above must not touch).
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/cdn-cgi/")) return;

  // Pages: the network first (so a new version and the login always win), the saved shell offline.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          // Each online visit refreshes the stored page and any new built files it names.
          // (The copy is taken now: once the page starts reading `res`, it can no longer be cloned.)
          const copy = res.clone();
          event.waitUntil(caches.open(SHELL).then((cache) => storePage(cache, copy)).catch(() => {}));
          return res;
        })
        .catch(() => caches.match("/").then((hit) => hit || Response.error())),
    );
    return;
  }

  // Built files have content hashes in their names, so a saved copy never goes stale.
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            const copy = res.clone();
            void caches.open(SHELL).then((cache) => keep(cache, req, copy));
            return res;
          }),
      ),
    );
  }
});
