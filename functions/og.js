// Cloudflare Pages Function at /og: finds the preview picture (Open Graph / Twitter card image) of article pages,
// for posts whose feed carries no picture.
//
// POST { "urls": ["https://example.com/some-article", ...] }
//  -> { "results": [{ "url", "image" }] }        image is "" when the page has none (or couldn't be read)
//
// Only the page's <head> is read: the download stops as soon as <body> starts, so a big article costs a few KB.
// Each answer is kept in Cloudflare's cache for a week (a page's picture rarely changes), so asking again
// doesn't reach the site.

const MAX_URLS = 45;                 // per call; under the free plan's 50 subrequests
const TIMEOUT_MS = 6000;
const MAX_HEAD = 512 * 1024;         // stop reading after this much even if <body> never came
const CACHE_SECONDS = 7 * 86400;

// Best first
const TAGS = [
  ['meta[property="og:image:secure_url"]', "content"],
  ['meta[property="og:image"]', "content"],
  ['meta[property="og:image:url"]', "content"],
  ['meta[name="og:image"]', "content"],
  ['meta[name="twitter:image"]', "content"],
  ['meta[name="twitter:image:src"]', "content"],
  ['meta[property="twitter:image"]', "content"],
  ['link[rel="image_src"]', "href"],
  ['meta[itemprop="image"]', "content"]
];

export async function onRequestPost({ request, waitUntil }) {
  const origin = request.headers.get("Origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ error: "Forbidden" }, 403);

  let urls;
  try { ({ urls } = await request.json()); } catch (e) { return json({ error: "Expected JSON" }, 400); }
  if (!Array.isArray(urls) || !urls.length) return json({ error: "No urls" }, 400);
  if (urls.length > MAX_URLS) return json({ error: "At most " + MAX_URLS + " urls per call" }, 400);

  const results = await Promise.all(urls.map(u => lookup(String(u), waitUntil)));
  return json({ results });
}

export function onRequest() {
  return json({ error: "Use POST" }, 405);
}

async function lookup(url, waitUntil) {
  let target;
  try { target = new URL(url); } catch (e) { return { url, image: "" }; }
  if (target.protocol !== "http:" && target.protocol !== "https:") return { url, image: "" };

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request("https://og-cache.invalid/?u=" + encodeURIComponent(target.href));
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return { url, image: (await hit.json()).image || "" };
    } catch (e) { /* no cache here: look it up */ }
  }

  const image = await readImage(target).catch(() => null);
  // null: the site couldn't be reached. Not cached, so a later try can still work.
  if (image != null && cache) {
    const res = new Response(JSON.stringify({ image }), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + CACHE_SECONDS } });
    const put = cache.put(key, res).catch(() => {});
    if (waitUntil) waitUntil(put);
  }
  return { url, image: image || "" };
}

async function readImage(target) {
  const res = await fetch(target.href, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; RSSReader/1.0)",
      "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!res.ok || !res.body) return res.status >= 500 ? null : "";
  if (!/html/i.test(res.headers.get("Content-Type") || "")) { res.body.cancel(); return ""; }

  const found = new Array(TAGS.length).fill("");
  let done = false;
  let rewriter = new HTMLRewriter();
  TAGS.forEach(([sel, attr], i) => {
    rewriter = rewriter.on(sel, { element(e) { if (!found[i]) found[i] = (e.getAttribute(attr) || "").trim(); } });
  });
  rewriter = rewriter.on("body", { element() { done = true; } });

  const reader = rewriter.transform(res).body.getReader();
  let read = 0;
  try {
    while (!done && read < MAX_HEAD) {
      const { value, done: end } = await reader.read();
      if (end) break;
      read += value ? value.byteLength : 0;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  const base = res.url || target.href;
  for (const raw of found) {
    if (!raw) continue;
    try {
      const u = new URL(decode(raw), base);
      if (u.protocol === "https:" || u.protocol === "http:") return u.href;
    } catch (e) { /* not an address: try the next tag */ }
  }
  return "";
}

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&#0*38;/g, "&").replace(/&quot;/g, '"').replace(/&#0*39;/g, "'");

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
