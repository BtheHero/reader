// Service worker: keeps the app's own files on the device, so BT Feeder opens from there at once, online or not
// (saved articles are in IndexedDB). A new version is fetched behind it, whole, and used from the next start; the app
// offers to reload when that has happened. Feed fetches ("fetch" next to the page) always go to the network, and music
// files (__music/, served by the Android app from your music folder) are left to the app.
// Paths are relative to where Reader is served (its own site's root, or /reader/ on another site).
// Bump VERSION whenever any file below changes: without that, devices keep the copy they have.
const VERSION = "reader-v98";
const SHELL = ["./", "style.css", "js/parse.js", "js/store.js", "js/app.js", "js/account.js", "js/music.js", "js/config.js", "manifest.webmanifest", "icons/icon.svg", "icons/icon-192.png"];
// Fonts never change under their name, so they stay from one version to the next
const FONTS = "fonts-1", FONT_FILES = ["fonts/inter-latin.woff2", "fonts/serif-latin.woff2"];

self.addEventListener("install", (e) => {
  const shell = caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" }))));
  const fonts = caches.open(FONTS).then(c => Promise.all(FONT_FILES.map(u => c.match(u).then(r => r || c.add(u).catch(() => {})))));
  e.waitUntil(Promise.all([shell, fonts]).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("reader-") && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope).pathname;
  if (e.request.method !== "GET" || url.origin !== location.origin || !url.pathname.startsWith(scope) || url.pathname === scope + "fetch" || url.pathname.startsWith(scope + "__music/")) return;
  const path = url.pathname.slice(scope.length);
  // The page itself, whatever follows it (?url=, ?open=…)
  const page = path === "" || path === "index.html";
  if (page || SHELL.includes(path)) return e.respondWith(saved(VERSION, page ? "./" : path, e.request));
  if (path.startsWith("fonts/")) return e.respondWith(saved(FONTS, path, e.request));
  // Anything else of the site's: from the network, or the saved copy when offline
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(async () => { const c = await caches.open(VERSION); return (await c.match(e.request, { ignoreSearch: true })) || c.match("./"); })
  );
});

// The copy on the device; without one, from the network, and kept
async function saved(cache, name, request) {
  const c = await caches.open(cache), had = await c.match(name, { ignoreVary: true });
  if (had) return had;
  const res = await fetch(request);
  if (res.ok && !res.redirected) c.put(name, res.clone());
  return res;
}

// A tapped post alert: bring BT Feeder up and open the post
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const open = (e.notification.data && e.notification.data.open) || "";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const c = list.find(w => new URL(w.url).pathname.startsWith(new URL(self.registration.scope).pathname));
    if (c) { c.postMessage({ open }); return c.focus(); }
    return self.clients.openWindow(self.registration.scope + (open ? "?open=" + encodeURIComponent(open) : ""));
  }));
});
