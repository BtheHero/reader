// BT Feeder: the app. State lives in memory and is saved to IndexedDB (store.js) as it changes.

(() => {
  // Where feeds are fetched from: "fetch" next to this page (reader/functions/fetch.js), so the same files
  // work at the root of BT Feeder's own site and at /reader/ on another one. A packaged app served from
  // another origin would set the full https:// address here.
  const API_URL = new URL("fetch", document.baseURI).href;
  const REDDIT_API = new URL("reddit", document.baseURI).href;
  const OG_API = new URL("og", document.baseURI).href;
  const DISCORD_API = new URL("discord", document.baseURI).href;
  const XAPI = new URL("xapi", document.baseURI).href;
  const BATCH = 45;                 // feeds per call; matches MAX_URLS in the function
  const REFRESH_EVERY = 30;         // a feed / account can be refreshed by hand once this many minutes (failures don't count)
  const STALE_MIN = 30;             // opening the reader refreshes feeds older than this
  const KEEP_PER_FEED = 300;        // older articles beyond this are dropped (starred ones are kept)
  const PAGE = 60;                  // articles rendered at a time in the list
  const FIRST = 12;                 // ...and before the first look at it (the rest of the page follows right after)
  // X / Twitter accounts are read through Nitter servers. d420.net keeps a live list of them (it allows
  // browsers to read it directly). Only servers whose operators allow automated use are used, best first;
  // this list is also the fallback when d420.net can't be reached.
  const NITTER_STATUS = "https://d420.net/api/v1/instances";
  const NITTER_ALLOWED = ["xitter.cf", "nitter.gq", "xitter.gq", "teapawt.net", "teapaw.org", "teapawt.org", "nitter.cf"];
  // Backups, only while the servers above are down; accounts move back as soon as one of those is up again
  const NITTER_BACKUP = ["goyimx.com"];

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };

  // Every saved post by its key, and by its feed (of): one feed's posts are found without going through all of them
  class Posts extends Map {
    constructor() { super(); this.feeds = new Map(); }
    set(key, it) {
      const old = this.get(key);
      if (old && old.feedId !== it.feedId) this.delete(key);
      let f = this.feeds.get(it.feedId);
      if (!f) this.feeds.set(it.feedId, f = new Map());
      f.set(key, it);
      return super.set(key, it);
    }
    delete(key) {
      const old = this.get(key);
      if (old) this.feeds.get(old.feedId).delete(key);
      return super.delete(key);
    }
    clear() { this.feeds.clear(); super.clear(); }
    of(feedId) { const f = this.feeds.get(feedId); return f ? [...f.values()] : []; }
  }

  const S = {
    feeds: [],               // [{ id, url, title, siteUrl, added, lastFetch, error }]
    items: new Posts(),      // key -> { key, feedId, id, title, link, date, author, html, image, video, read, star, seen, pos, dur, watched }
    settings: { theme: "system", unreadOnly: true, hideShorts: false, markOnScroll: true },
    keep: new Set(),         // posts read since the last refresh / launch: they stay in view until then
    view: "all",             // "all", "group:<name>", "explore", "podcasts", "music", "you" (the tabs); "feed:<id>", "starred", "later",
                             // "notes", "today", "smart:<id>", "who:<key>", "groups", "accounts" (pages over them)
    tab: "all",              // the tab at the bottom the view belongs to
    ptab: "posts",           // on an account's page: "posts", "pics" or "videos"
    query: "",
    current: null,           // key of the open article
    shown: [],               // keys in the list, in order
    cards: new Map(),        // X conversations shown as one card: its key (its newest post) -> the keys of all its posts
    leads: new Map(),        // a post in such a card -> the card's key
    rendered: 0,
    refreshing: false,
    opening: false           // only the first posts are in so far (see "Opening")
  };

  // Once what was just drawn is on screen (or soon, when the app isn't in front)
  const afterPaint = (fn) => { let done = false; const go = () => { if (!done) { done = true; fn(); } }; requestAnimationFrame(() => setTimeout(go)); setTimeout(go, 150); };
  const painted = () => new Promise(afterPaint);
  // When nothing else is going on
  const idle = window.requestIdleCallback ? (fn) => requestIdleCallback(fn, { timeout: 4000 }) : (fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 200);
  // Long work in slices: awaited between its steps, this lets taps, scrolling and drawing through every 12 ms
  let sliceEnd = 0;
  const breathe = async () => {
    if (document.hidden || performance.now() < sliceEnd) return;
    await new Promise(r => setTimeout(r));
    sliceEnd = performance.now() + 12;
  };

  const narrow = () => matchMedia("(max-width: 759px)").matches;
  const medium = () => matchMedia("(max-width: 1099px)").matches;
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const feedById = (id) => S.feeds.find(f => f.id === id);
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };

  // ---------- Saving ----------

  // Saved on this device, and mirrored to the account when signed in (account.js)
  // Every change to the feeds also tells the Android app which feeds to alert on, so an unfollowed feed, or one whose
  // alerts were turned off (here or on another device through sync), stops sending notifications right away
  const saveFeeds = () => { Account.changed("feeds"); syncAlerts(); return Store.set("feeds", S.feeds); };
  let alertsSent = null;
  function syncAlerts() {
    const app = window.ReaderApp;
    if (!app || !app.setAlerts) return;
    // With each feed, what hides its posts from the timeline (its filters, muted words, blocked X accounts, a snooze,
    // Shorts), so the app's background check doesn't alert about a post you'd never see
    const words = (t) => (t || "").split(",").map(w => w.trim().toLowerCase()).filter(Boolean);
    const set = S.settings || {};
    const muted = words(set.mutedWords), blocked = (set.xBlocked || []).map(h => h.toLowerCase());
    const list = JSON.stringify(S.feeds.filter(f => f.notify).map(f => {
      const r = f.filters || {};
      return { id: f.id, url: f.url, title: f.title, x: !!f.x, mute: words(r.mute), only: words(r.only), mediaOnly: !!r.mediaOnly,
        noReposts: !!r.noReposts, noReplies: !!r.noReplies, snoozeUntil: f.snoozeUntil || 0, muted, blocked, hideShorts: !!set.hideShorts };
    }));
    if (list === alertsSent) return;
    try { app.setAlerts(list); alertsSent = list; } catch (e) { /* older app */ }
  }
  const saveSettings = () => { Account.changed("settings"); syncAlerts(); return Store.set("settings", S.settings); };
  const saveItems = (list) => Store.putItems(list.filter(it => !it.virtual).map(it => ({ ...it })));

  // ---------- Fetching ----------

  // YouTube refuses its feeds to Cloudflare's servers. With a YouTube Data API key (Settings), BT Feeder reads
  // channels and playlists through the official API from this browser instead, and turns the answer into
  // the same Atom feed YouTube would have sent, so everything else works unchanged.
  const YT_FEED = /^https:\/\/www\.youtube\.com\/feeds\/videos\.xml\?(channel_id|playlist_id)=([\w-]+)/;

  // Fetch feeds through the site's fetcher. Batches go out at the same time, and each feed is handed to
  // onResult(index, result) as soon as it's in (the fetcher streams them), so one slow site holds up nothing.
  let gentleQueue = Promise.resolve();
  async function fetchBatch(urls, onResult) {
    const out = new Array(urls.length);
    const done = (i, r) => { out[i] = r; if (onResult) onResult(i, r); };
    const jobs = [], rest = [];
    const gentle = [], reddit = [];
    urls.forEach((u, i) => {
      if (S.settings.ytKey && YT_FEED.test(u)) jobs.push(youtubeApiFeed(u).then(r => done(i, r)));
      else if (S.settings.redditId && redditPath(u) != null) reddit.push(i);
      else if (NITTER_BACKUP.includes(host(u))) gentle.push(i);
      else rest.push(i);
    });
    const post = async (idx) => {
        const res = await fetch(API_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ urls: idx.map(i => urls[i]), stream: true })
        });
        if (!res.ok) throw new Error(res.status === 404 ? "The feed fetcher isn't available here (it runs on Cloudflare Pages)." : "The feed fetcher answered " + res.status);
        if (!/ndjson/.test(res.headers.get("Content-Type") || "") || !res.body) {
          (await res.json()).results.forEach((r, n) => done(idx[n], r));
          return;
        }
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = "";
        for (;;) {
          const { value, done: end } = await reader.read();
          if (value) buf += value;
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            if (line.trim()) { await breathe(); const r = JSON.parse(line); done(idx[r.i], r); }
          }
          if (end) break;
        }
    };
    for (let s = 0; s < rest.length; s += BATCH) jobs.push(post(rest.slice(s, s + BATCH)));
    for (let s = 0; s < reddit.length; s += BATCH) {
      const idx = reddit.slice(s, s + BATCH);
      jobs.push(redditApi(idx.map(i => urls[i])).then(res => res.forEach((r, n) => done(idx[n], r))));
    }
    // Backup Nitter servers turn away more than a handful of requests at once: six at a time
    // (one queue for the whole app, so separate retries don't arrive all at once either)
    for (let s = 0; s < gentle.length; s += 6) {
      const chunk = gentle.slice(s, s + 6);
      const job = gentleQueue.then(() => post(chunk));
      gentleQueue = job.catch(() => {});
      jobs.push(job);
    }
    await Promise.all(jobs);
    urls.forEach((u, i) => { if (!out[i]) out[i] = { url: u, ok: false, error: "No answer" }; });
    return out;
  }

  // ---------- Reddit through its API (your own Client ID), for when its RSS feeds aren't available ----------
  // A Reddit feed address -> the API listing it stands for ("/r/xbox", "/r/xbox/top?t=week", "/user/name/submitted");
  // null when it isn't one
  function redditPath(url) {
    if (!Parse.isReddit(url)) return null;
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    let p = u.pathname.replace(/\/?\.rss$/, "").replace(/\/+$/, "");
    if (p && !/^\/(r|user)\/[\w+-]+(\/[\w-]+){0,3}$/.test(p)) return null;
    if (/^\/user\/[\w-]+$/.test(p)) p += "/submitted";
    const t = u.searchParams.get("t");
    return (p || "/") + (t ? "?t=" + encodeURIComponent(t) : "");
  }
  function redditDevice() {
    try {
      let d = localStorage.getItem("redditDevice");
      if (!d) { d = Array.from(crypto.getRandomValues(new Uint8Array(15)), b => b.toString(16).padStart(2, "0")).join(""); localStorage.setItem("redditDevice", d); }
      return d;
    } catch (e) { return ""; }
  }
  async function redditApi(urls) {
    const fail = (error) => urls.map(url => ({ url, ok: false, error }));
    let d;
    try {
      const res = await fetch(REDDIT_API, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: S.settings.redditId, deviceId: redditDevice(), paths: urls.map(redditPath) }) });
      d = await res.json();
      if (!res.ok) return fail(d && d.error ? d.error : "Reddit's API answered " + res.status);
    } catch (e) { return fail("Couldn't reach Reddit's API"); }
    return d.results.map((r, i) => {
      const url = urls[i];
      if (!r.ok) return { url, ok: false, status: r.status, error: r.error };
      try { return { url, ok: true, status: 200, finalUrl: url, type: "application/atom+xml", body: redditAtom(JSON.parse(r.body), url) }; }
      catch (e) { return { url, ok: false, error: "Reddit sent something unexpected" }; }
    });
  }
  // Reddit's JSON listing, written as the Atom feed Reddit itself would have sent, so posts keep the same ids
  // (no duplicates when switching between the two) and go through the same clean-up
  function redditAtom(listing, url) {
    const x = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const posts = ((listing && listing.data && listing.data.children) || []).map(c => c.data).filter(Boolean);
    const first = posts[0] || {};
    const path = redditPath(url) || "/";
    const title = /^\/user\//.test(path) ? "u/" + path.split("/")[2] : first.subreddit_name_prefixed && /^\/r\/[\w-]+(\/|$)/.test(path) ? first.subreddit_name_prefixed : "Reddit";
    const entries = posts.map(d => {
      const link = "https://www.reddit.com" + d.permalink;
      // (An animated gallery item has a GIF and an MP4 but no still: its GIF animates as a picture)
      const pic = (o) => o && (o.u || o.gif) || "";
      const preview = d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].source && d.preview.images[0].source.url;
      const gallery = d.is_gallery && d.media_metadata && d.gallery_data ? d.gallery_data.items.map(g => pic((d.media_metadata[g.media_id] || {}).s)).filter(Boolean) : [];
      let md = d.selftext_html ? d.selftext_html.replace(/<!--\s*SC_(ON|OFF)\s*-->/g, "") : "";
      if (gallery.length) {
        const imgs = gallery.map(src => '<p><img src="' + x(src) + '"></p>').join("");
        md = md ? md.replace(/<\/div>\s*$/, imgs + "</div>") : '<div class="md">' + imgs + "</div>";
      }
      const thumb = gallery[0] || (d.over_18 ? "" : preview) || (/^https?:/.test(d.thumbnail || "") ? d.thumbnail : "");
      // A video or GIF: Reddit's own (v.redd.it, also of a crosspost), its MP4 of a GIF or of a linked GIF (imgur…).
      // Passed to Parse.redditify as a <video> it reads and replaces.
      const src = (d.crosspost_parent_list && d.crosspost_parent_list[0]) || d;
      const rv = (src.secure_media && src.secure_media.reddit_video) || (src.media && src.media.reddit_video) ||
        (src.preview && src.preview.reddit_video_preview) || (d.preview && d.preview.reddit_video_preview);
      const gifMp4 = d.preview && d.preview.images && d.preview.images[0] && d.preview.images[0].variants && d.preview.images[0].variants.mp4 && d.preview.images[0].variants.mp4.source;
      let vid = "";
      if (rv && rv.fallback_url) vid = '<video data-reddit="1" data-mp4="' + x(rv.fallback_url) + '" data-hls="' + x(rv.hls_url || "") + '" data-sound="' + (rv.has_audio === false || rv.is_gif ? "0" : "1") + '" data-gif="' + (rv.is_gif ? "1" : "0") + '"' + (rv.width ? ' width="' + (+rv.width) + '" height="' + (+rv.height) + '"' : "") + "></video>";
      else if (gifMp4 && gifMp4.url) vid = '<video data-reddit="1" data-mp4="' + x(gifMp4.url) + '" data-hls="" data-sound="0" data-gif="1"></video>';
      const html = "<table><tr><td>" + (thumb ? '<a href="' + x(link) + '"><img src="' + x(thumb) + '" alt="" /></a>' : "") + "</td><td>" + vid + md +
        ' submitted by <a href="https://www.reddit.com/user/' + x(d.author) + '"> /u/' + x(d.author) + " </a> <br/>" +
        ' <span><a href="' + x(gallery.length ? link : d.url_overridden_by_dest || d.url || link) + '">[link]</a></span> <span><a href="' + x(link) + '">[comments]</a></span></td></tr></table>';
      const when = new Date((d.created_utc || 0) * 1000).toISOString();
      return "<entry><id>" + x(d.name) + "</id><title>" + x(d.title) + '</title><link href="' + x(link) + '"/><author><name>/u/' + x(d.author) + "</name></author>" +
        "<published>" + when + "</published><updated>" + when + '</updated><content type="html">' + x(html) + "</content></entry>";
    });
    return '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>' + x(title) + '</title><link rel="alternate" href="https://www.reddit.com' + x(path.split("?")[0]) + '"/>' + entries.join("") + "</feed>";
  }

  // ---------- X through your own X session (cookies from a browser signed in to X) ----------
  // functions/xapi.js asks X the way x.com does. Posts come out shaped like Nitter's (Parse.xTimeline), keyed by
  // their X post id, so they never duplicate posts from Nitter or Discord. The cookies stay on this device.
  const xSessionOn = () => !!(S.settings.xAuth && S.settings.xAuth.token && S.settings.xAuth.ct0);
  // Nitter can be switched off in Settings: X accounts are then read only through the X session (and Discord)
  const nitterOn = () => !S.settings.nitterOff;
  let xPause = 0, xPauseWhy = "";   // until then (X's limit reached, or the session refused), Nitter only

  // Reads the accounts it can; hands each one read to done(feed, { ok, parsed }) and returns the rest
  async function xSessionRead(list, done) {
    if (Date.now() < xPause) return { left: list, issue: xPauseWhy };
    let use = list;
    const lim = S.xLimit;
    if (lim && Date.now() < lim.reset) use = list.slice(0, Math.max(0, lim.remaining - 2));
    const left = list.filter(f => !use.includes(f));
    let issue = "", met = false;
    for (let s = 0; s < use.length; s += 20) {
      const chunk = use.slice(s, s + 20), answered = new Set();
      try {
        await xapiCall(S.settings.xAuth, chunk.map(f => ({ handle: f.x, id: f.xid || "" })), (r) => {
          const f = chunk[r.i];
          if (!f) return;
          answered.add(f);
          const parsed = r.ok ? Parse.xTimeline(r.body, f.x) : null;
          if (parsed && parsed.items.length) {
            if (r.id) f.xid = r.id;
            if (learnProfiles(parsed.people)) met = true;
            return done(f, { ok: true, parsed });
          }
          left.push(f);
          if (!r.ok) {
            issue = r.error || "failed";
            if (r.status === 401 || r.status === 403) { xPause = Date.now() + 30 * 60000; xPauseWhy = issue; }
            if (r.status === 429) { xPause = (S.xLimit && S.xLimit.reset > Date.now() ? S.xLimit.reset : Date.now() + 15 * 60000); xPauseWhy = issue; }
          } else issue = issue || "X's answer had no posts I could read";
        });
      } catch (e) { issue = e.message; }
      chunk.filter(f => !answered.has(f)).forEach(f => left.push(f));
      if (Date.now() < xPause) { left.push(...use.slice(s + 20)); break; }
    }
    if (met) renderList(true);   // names and pictures for posts already in the list
    return { left, issue };
  }

  // One call to functions/xapi.js; onUser gets each account's answer as it arrives: its posts, or with
  // what = "profile" its profile
  async function xapiCall(auth, users, onUser, what) {
    let res;
    try {
      res = await fetch(XAPI, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auth: auth.token, ct0: auth.ct0, users, what }) });
    } catch (e) { throw new Error(navigator.onLine === false ? "you're offline" : "couldn't reach the X reader"); }
    if (res.status === 404) throw new Error("the X reader isn't available here (it runs on Cloudflare Pages)");
    if (!/ndjson/.test(res.headers.get("Content-Type") || "")) { const d = await res.json().catch(() => null); throw new Error((d && d.error) || "the X reader answered " + res.status); }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    const take = (line) => {
      if (!line.trim()) return;
      let r;
      try { r = JSON.parse(line); } catch (e) { return; }
      if (r.fatal) throw new Error(r.error);
      if (r.done) {
        if (r.ct0 && S.settings.xAuth) { S.settings.xAuth = { ...S.settings.xAuth, ct0: r.ct0 }; saveSettings(); }
        if (r.limit) S.xLimit = r.limit;
        return;
      }
      onUser(r);
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buf += value;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); take(line); }
      if (done) { take(buf); break; }
    }
  }

  function applyXSession() { $("xsession-btn").textContent = "X session: " + (xSessionOn() ? "On" : "Off"); }
  $("xsession-btn").onclick = async () => {
    const cur = S.settings.xAuth || {};
    const r1 = await ask({ title: "Read X with your X session",
      text: "BT Feeder reads X accounts the way x.com does, signed in with your X cookies. Nitter (and Discord) are kept as backups.\n\n" +
        "Use a spare X account: X doesn't allow this, and could lock the account. The cookies are a full sign-in, so they stay on this device only.\n\n" +
        "On a computer, sign in at x.com with that account, press F12 → Application (Firefox: Storage) → Cookies → https://x.com, and copy the value of auth_token:",
      input: cur.token || "", placeholder: "auth_token", ok: "Next", extra: xSessionOn() ? "Turn off" : "" });
    if (r1.action === "cancel") return;
    if (r1.action === "extra") { delete S.settings.xAuth; saveSettings(); applyXSession(); return toast("X session removed: back to Nitter"); }
    const token = r1.value.replace(/^auth_token=/, "").trim();
    if (!token) return;
    const r2 = await ask({ title: "Read X with your X session", text: "Now the value of ct0 (same list of cookies):", input: cur.ct0 || "", placeholder: "ct0", ok: "Save" });
    if (r2.action !== "ok") return;
    const ct0 = r2.value.replace(/^ct0=/, "").trim();
    if (!ct0) return;
    const sample = (S.feeds.find(f => f.x) || {}).x || "X";
    toast("Checking with X…");
    let got = null;
    const auth = { token, ct0 };
    try {
      await xapiCall(auth, [{ handle: sample, id: "" }], (r) => { got = r; });
    } catch (e) { return toast("Didn't work: " + e.message); }
    if (!got || !got.ok) return toast("Didn't work: " + ((got && got.error) || "no answer"));
    const parsed = Parse.xTimeline(got.body, sample);
    if (!parsed.items.length) {
      // Show what X sent (its structure only), so it can be sent to whoever fixes BT Feeder
      const shape = "X session check for @" + sample + "\n" + Parse.xTimelineShape(got.body);
      const r3 = await ask({ title: "X answered, but no posts were found", text: "Nothing was saved. This is what X's answer looks like (its structure only, no posts or account details):\n\n" + shape, ok: "Copy details" });
      if (r3.action === "ok") { try { await navigator.clipboard.writeText(shape); toast("Copied"); } catch (e) { toast("Couldn't copy: select the text instead"); } }
      return;
    }
    S.settings.xAuth = { token, ct0: (S.settings.xAuth && S.settings.xAuth.token === token && S.settings.xAuth.ct0) || ct0 };
    xPause = 0;
    saveSettings();
    applyXSession();
    const xs = S.feeds.filter(f => f.x);
    toast("Works: read " + parsed.items.length + " posts from @" + sample + "." + (xs.length ? " Refreshing X accounts…" : ""));
    if (xs.length) { xs.forEach(f => { f.lastFetch = 0; }); refresh(xs); }
  };

  // ---------- X backup: a Discord channel that ReadyBot (or a similar bot) posts X posts into ----------
  // When no Nitter server can read an X account, its posts are taken from there, through your own Discord bot
  // (functions/discord.js). Posts are stored by their X post id either way, so one that comes both ways is
  // stored once, and a post Nitter already gave is never replaced by the plainer Discord copy.
  const discordSet = () => !!(S.settings.discordToken && (S.settings.discordChannels || []).length);
  const discordOn = () => discordSet() && !S.settings.discordOff;   // set up, and not switched off in Settings
  let discordCursor = null;   // { channel id: newest message id read } (this device)

  async function discordRead(channels, token, cursor) {
    let res;
    try {
      res = await fetch(DISCORD_API, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, channels: channels.map(id => ({ id, after: (cursor && cursor[id]) || "" })) }) });
    } catch (e) { throw new Error(navigator.onLine === false ? "You're offline" : "Couldn't reach the Discord reader"); }
    if (res.status === 404) throw new Error("The Discord reader isn't available here (it runs on Cloudflare Pages)");
    const d = await res.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || "The Discord reader answered " + res.status);
    return d;
  }

  // Takes the down accounts' posts from Discord; returns how many of them it covered
  async function discordBackup(down) {
    if (!discordCursor) discordCursor = (await Store.get("discordCursor").catch(() => null)) || {};
    const d = await discordRead(S.settings.discordChannels, S.settings.discordToken, discordCursor);
    const byHandle = new Map(down.map(f => [f.x.toLowerCase(), f]));
    const got = new Map();   // feed -> posts
    for (const ch of d.channels) {
      if (!ch.ok) continue;
      for (const p of Parse.discordPosts(ch.messages)) {
        let f = byHandle.get(p.user.toLowerCase()), item = p.item;
        // Someone else's post that a followed account reposted
        if (!f && p.repost) {
          const h = p.mentions.find(h => byHandle.has(h.toLowerCase()));
          if (h) { f = byHandle.get(h.toLowerCase()); item = { ...item, title: "RT @" + p.user + ": " + item.title }; }
        }
        if (!f) continue;
        if (!got.has(f)) got.set(f, []);
        if (!got.get(f).some(i => i.id === item.id)) got.get(f).push(item);
      }
      if (ch.messages.length) discordCursor[ch.id] = ch.messages[0].id;
    }
    let covered = 0;
    for (const f of down) {
      const items = got.get(f) || [];
      if (items.length) f.discordSeen = true;
      if (!f.discordSeen) continue;   // ReadyBot doesn't post this account
      covered++;
      f.error = "";
      f.lastOk = Date.now();
      f.viaDiscord = Date.now();
      // New posts only: a post already here (from Nitter, or from Discord before) stays as it is
      const fresh = items.filter(i => !S.items.has(f.id + "|" + i.id));
      if (fresh.length) merge(f, { items: fresh });
    }
    Store.set("discordCursor", discordCursor).catch(() => {});
    return covered;
  }

  // Channel ids from links (discord.com/channels/<server>/<channel>) or bare ids
  function discordChannelIds(text) {
    const ids = [];
    for (const m of String(text || "").matchAll(/discord(?:app)?\.com\/channels\/(?:\d+|@me)\/(\d{15,22})|\b(\d{15,22})\b/g)) {
      const id = m[1] || m[2];
      if (!ids.includes(id)) ids.push(id);
    }
    return ids.slice(0, 10);
  }

  function applyDiscord() { $("discord-btn").textContent = "X backup (Discord): " + (discordOn() ? "On" : discordSet() ? "Paused" : "Off"); }
  $("discord-btn").onclick = async () => {
    const r1 = await ask({ title: "X backup: Discord",
      text: "When no Nitter server works for an X account, BT Feeder takes its posts from the Discord channel ReadyBot (or a similar bot) posts them into. A post that comes both ways shows once.\n\n" +
        "1. discord.com/developers/applications → New Application → Bot: “Reset Token” and copy it. On the same page, switch on “Message Content Intent”.\n" +
        "2. OAuth2 → URL Generator: tick “bot”, then “View Channels” and “Read Message History”. Open the link it makes and add the bot to your server.\n\nPaste the bot token:",
      input: S.settings.discordToken || "", placeholder: "Bot token", ok: "Next", extra: discordSet() ? "Remove" : "" });
    if (r1.action === "cancel") return;
    if (r1.action === "extra") {
      delete S.settings.discordToken; delete S.settings.discordChannels;
      saveSettings(); applyDiscord();
      return toast("X backup (Discord) removed");
    }
    const token = r1.value.replace(/^Bot\s+/i, "").trim();
    if (!token) return;
    const r2 = await ask({ title: "X backup: Discord channel",
      text: "The channel ReadyBot posts X posts into: in Discord, right-click it (or long-press) → Copy Link, and paste it here. Several channels: separate them with spaces.",
      input: (S.settings.discordChannels || []).join(" "), placeholder: "https://discord.com/channels/…", ok: "Save" });
    if (r2.action !== "ok") return;
    const channels = discordChannelIds(r2.value);
    if (!channels.length) return toast("That isn't a Discord channel link");
    toast("Checking with Discord…");
    let d;
    try { d = await discordRead(channels, token, null); } catch (e) { return toast("Didn't work: " + e.message); }
    const bad = d.channels.find(c => !c.ok);
    if (bad) return toast("Didn't work: " + (bad.name ? "#" + bad.name + ": " : "") + bad.error);
    S.settings.discordToken = token;
    S.settings.discordChannels = channels;
    saveSettings();
    applyDiscord();
    const posts = d.channels.reduce((n, c) => n + Parse.discordPosts(c.messages).length, 0);
    const msgs = d.channels.reduce((n, c) => n + c.messages.length, 0);
    toast(posts ? "X backup is on: " + posts + " X post" + (posts === 1 ? "" : "s") + " in " + d.channels.map(c => "#" + c.name).join(", ")
      : msgs ? "Saved, but no X posts found in the last messages. Is “Message Content Intent” on for the bot?"
      : "Saved. The channel is empty for now; X posts will be read from it when Nitter fails.");
  };

  function applyReddit() { $("reddit-btn").textContent = "Reddit Client ID: " + (S.settings.redditId ? "On" : "Off"); }
  $("reddit-btn").onclick = async () => {
    const r = await ask({ title: "Reddit Client ID",
      text: "Reads subreddits through Reddit's own API instead of its RSS feeds.\nMake one at reddit.com/prefs/apps: “create another app…”, choose “installed app”, any name, redirect uri http://localhost, then copy the code shown under the app's name.",
      input: S.settings.redditId || "", placeholder: "Client ID", ok: "Save", extra: S.settings.redditId ? "Remove" : "" });
    if (r.action === "cancel") return;
    const v = r.action === "extra" ? "" : r.value.trim();
    if (v === (S.settings.redditId || "")) return;
    if (v) {
      // Check it with Reddit before keeping it
      S.settings.redditId = v;
      const [t] = await redditApi(["https://www.reddit.com/r/announcements/.rss"]);
      if (!t.ok) { delete S.settings.redditId; applyReddit(); return toast("Didn't work: " + t.error); }
    } else delete S.settings.redditId;
    saveSettings();
    applyReddit();
    const subs = S.feeds.filter(f => Parse.isReddit(f.url));
    toast(v ? "Reddit Client ID works." + (subs.length ? " Refreshing Reddit feeds…" : "") : "Reddit Client ID removed: back to RSS");
    if (v && subs.length) refresh(subs);
  };

  async function youtubeApiFeed(url) {
    const [, kind, id] = YT_FEED.exec(url);
    const playlist = kind === "channel_id" ? "UU" + id.slice(2) : id;
    const api = (path, params) => fetch("https://www.googleapis.com/youtube/v3/" + path + "?" + new URLSearchParams(params), { headers: { "X-Goog-Api-Key": S.settings.ytKey } })
      .then(r => r.json());
    try {
      const [list, about] = await Promise.all([
        api("playlistItems", { part: "snippet,contentDetails", playlistId: playlist, maxResults: "25" }),
        kind === "channel_id" ? api("channels", { part: "snippet", id }) : api("playlists", { part: "snippet", id })
      ]);
      const err = list.error || about.error;
      if (err) return { url, ok: false, status: err.code, error: "YouTube API: " + (err.message || err.status || "error").replace(/<[^>]*>/g, "") };
      const info = (about.items && about.items[0] && about.items[0].snippet) || {};
      const x = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
      const thumb = (t) => t && (t.maxres || t.standard || t.high || t.medium || t.default || {}).url || "";
      const home = kind === "channel_id" ? "https://www.youtube.com/channel/" + id : "https://www.youtube.com/playlist?list=" + id;
      const entries = (list.items || []).filter(i => i.snippet && !/^(Private|Deleted) video$/.test(i.snippet.title)).map(i => {
        const s = i.snippet, vid = (i.contentDetails && i.contentDetails.videoId) || (s.resourceId && s.resourceId.videoId);
        return "<entry><id>yt:video:" + x(vid) + "</id><yt:videoId>" + x(vid) + "</yt:videoId><title>" + x(s.title) + "</title>" +
          '<link rel="alternate" href="https://www.youtube.com/watch?v=' + x(vid) + '"/><author><name>' + x(s.videoOwnerChannelTitle || info.title) + "</name></author>" +
          "<published>" + x((i.contentDetails && i.contentDetails.videoPublishedAt) || s.publishedAt) + "</published>" +
          '<media:group><media:thumbnail url="' + x(thumb(s.thumbnails)) + '"/><media:description>' + x(s.description) + "</media:description></media:group></entry>";
      });
      const body = '<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">' +
        "<title>" + x(info.title || "YouTube") + '</title><link rel="alternate" href="' + home + '"/><icon>' + x(thumb(info.thumbnails)) + "</icon>" + entries.join("") + "</feed>";
      return { url, ok: true, status: 200, finalUrl: url, type: "application/atom+xml", body };
    } catch (e) {
      return { url, ok: false, error: "Couldn't reach the YouTube API" };
    }
  }

  const YT_HELP = "YouTube isn't giving its feeds to BT Feeder's server. Add a free YouTube API key (“YouTube API key” at the bottom of the menu) and try again.";

  function applyYtKey() { $("ytkey-btn").textContent = "YouTube API key: " + (S.settings.ytKey ? "On" : "Off"); }
  $("ytkey-btn").onclick = async () => {
    const r = await ask({ title: "YouTube API key",
      text: "Used to read YouTube channels and video lengths (YouTube refuses its feeds to BT Feeder's server).\nGet one free at console.cloud.google.com: enable “YouTube Data API v3”, then Credentials → Create API key.",
      input: S.settings.ytKey || "", placeholder: "AIza…", ok: "Save", extra: S.settings.ytKey ? "Remove key" : "" });
    if (r.action === "cancel") return;
    const v = r.action === "extra" ? "" : r.value;
    if (v === (S.settings.ytKey || "")) return;
    S.settings.ytKey = v;
    saveSettings();
    applyYtKey();
    toast(S.settings.ytKey ? "YouTube API key saved. Refreshing YouTube channels…" : "YouTube API key removed");
    const yt = S.feeds.filter(f => YT_FEED.test(f.url));
    if (S.settings.ytKey && yt.length) refresh(yt);
  };

  // What a post keeps when its feed sends it again: read later, notes and tags, the full article fetched for it
  const ITEM_KEEP = ["later", "laterAt", "note", "tags", "hl", "full", "fullFrom", "og"];

  // Merge freshly parsed articles into a feed. Returns how many are new.
  function merge(feed, parsed) {
    const now = Date.now(), changed = [];
    let added = 0;
    // Alerts: new posts of a feed you get alerts for (not on its first fetch, when everything is new)
    const alerting = feed.notify && S.items.of(feed.id).length > 0;
    const lang = feedLanguage(feed, parsed);
    parsed.items.forEach((p, i) => {
      if (!p.id && !p.link) return;
      const key = feed.id + "|" + (p.id || p.link);
      const old = S.items.get(key);
      if (lang && !old && postLanguage(p) && postLanguage(p) !== lang) return;
      // No date in the feed: keep the first time we saw it, ordered as the feed lists them
      const date = p.date || (old && old.date) || now - i * 1000;
      // Keep an X video's file address found earlier (the feed doesn't carry it)
      if (old && old.video && p.video && old.video.id === p.video.id && old.video.src) p.video = { ...p.video, src: old.video.src, gif: old.video.gif };
      if (old && old.video && p.video && old.video.id === p.video.id && old.video.ytOnly) p.video = { ...p.video, ytOnly: true };
      const it = { key, feedId: feed.id, id: p.id, title: p.title, link: p.link, date, author: p.author, html: p.html, image: p.image, video: p.video || null,
        read: old ? old.read : false, readAt: old ? old.readAt || 0 : 0, star: old ? old.star : false, seen: old ? old.seen : now,
        pos: old ? old.pos || 0 : 0, dur: old ? old.dur || 0 : 0, watched: old ? !!old.watched : false, quote: p.quote || null, poll: p.poll || null };
      // The X post it answers, when the source says (the X session does; Nitter's feed doesn't, so it's looked up)
      if (p.re || (old && old.re)) it.re = p.re || old.re;
      if (old) for (const k of ITEM_KEEP) if (old[k] != null) it[k] = old[k];
      // The article's own picture, found earlier for a post its feed sends without one
      if (!it.image && it.og && !it.video && !feed.noOg) it.image = it.og;
      if (old && old.ytDur != null) { it.ytDur = old.ytDur; it.ytLive = old.ytLive; it.ytState = old.ytState; it.ytChecked = old.ytChecked; }
      if (!old) { added++; if (S.newKeys) S.newKeys.add(key); if (alerting) Alerts.queue.push(key); }
      if (!old || old.title !== it.title || old.html !== it.html || old.date !== it.date || old.image !== it.image || JSON.stringify(old.video || null) !== JSON.stringify(it.video) || JSON.stringify(old.quote || null) !== JSON.stringify(it.quote) || JSON.stringify(old.poll || null) !== JSON.stringify(it.poll) || (old.re || "") !== (it.re || "")) {
        S.items.set(key, it); changed.push(it);
      }
    });
    saveItems(changed);
    prune(feed.id);
    // Posts read on another device show as read here too
    if (added) Account.itemsAdded(feed.id);
    return added;
  }

  // A feed that also sends some posts in another language (ESPN's soccer feed sends the same stories again
  // in Spanish): once a feed is clearly written in one language, posts in another are left out.
  // feed.lang is set once, from at least 8 of its newest 40 posts, of which 80% agree; a feed that mixes languages never gets one.
  const langs = new WeakMap();
  function postLanguage(p) {
    let l = langs.get(p);
    if (l == null) langs.set(p, l = Parse.language(p.title + ". " + Parse.plain(p.html, 600)));
    return l;
  }
  function feedLanguage(feed, parsed) {
    if (feed.lang) return feed.lang;
    if (feed.x || Parse.isReddit(feed.url) || YT_FEED.test(feed.url)) return "";
    const pick = (posts) => {
      const counts = {};
      let n = 0;
      for (const p of posts) { const l = postLanguage(p); if (l) { counts[l] = (counts[l] || 0) + 1; n++; } }
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      return n >= 8 && top && top[1] >= 0.8 * n ? top[0] : "";
    };
    // What it has been in the past, else what this copy of the feed is
    const known = S.items.of(feed.id);
    const lang = pick(known.length >= 8 ? known.slice().sort((a, b) => b.date - a.date).slice(0, 40) : parsed.items);
    if (!lang) return "";
    feed.lang = lang;
    // Posts in the other language that came in before: gone too (unless starred or saved for later)
    const drop = known.filter(i => !i.star && !i.later && postLanguage(i) && postLanguage(i) !== lang).map(i => i.key);
    drop.forEach(k => S.items.delete(k));
    Store.deleteItems(drop);
    return lang;
  }

  function prune(feedId) {
    const list = S.items.of(feedId);
    if (list.length <= KEEP_PER_FEED) return;
    list.sort((a, b) => b.date - a.date);
    const drop = list.slice(KEEP_PER_FEED).filter(i => !i.star && !i.later).map(i => i.key);
    drop.forEach(k => S.items.delete(k));
    Store.deleteItems(drop);
  }

  // ---------- Pictures from the article (Open Graph) ----------
  // A post whose feed has no picture gets the article page's preview picture (og:image / twitter:image), found by
  // the site's "og" function, which reads only the page's <head>. Each post is looked up once: `og` keeps the
  // answer ("" = the page has none). Asked for new posts after a refresh, and for older ones as they're drawn.
  // Off per feed with "Pictures from articles" in its Edit dialog.
  const OG_SKIP = /(^|\.)(youtube\.com|youtu\.be|reddit\.com|redd\.it|x\.com|twitter\.com|t\.me|telegram\.me)$/;
  const OG_LOGO = /logo|favicon|placeholder|default[-_]?(image|share|og)|apple-touch-icon/i;
  const og = { want: new Set(), busy: new Set(), timer: 0, off: false };

  function wantsOg(it, f) {
    if (!it || it.og != null || it.image || it.video || it.virtual || !it.link || !/^https?:/.test(it.link)) return false;
    f = f || feedById(it.feedId);
    if (!f || f.x || f.noOg || (f.filters && f.filters.textOnly) || YT_FEED.test(f.url) || Parse.isReddit(f.url)) return false;
    if (OG_SKIP.test(host(it.link)) || /<img\b/i.test(it.html || "")) return false;
    return true;
  }

  function queueOg(items) {
    if (og.off) return;
    let n = 0;
    for (const it of items) if (wantsOg(it) && !og.busy.has(it.key)) { og.want.add(it.key); n++; }
    if (n && !og.timer) og.timer = setTimeout(flushOg, 250);
  }

  async function flushOg() {
    og.timer = 0;
    const keys = [...og.want].filter(k => !og.busy.has(k));
    og.want.clear();
    if (!keys.length) return;
    keys.forEach(k => og.busy.add(k));
    const batches = [];
    for (let s = 0; s < keys.length; s += BATCH) batches.push(keys.slice(s, s + BATCH));
    await Promise.all(batches.map(async (batch) => {
      const items = batch.map(k => S.items.get(k)).filter(Boolean);
      let results;
      try {
        const res = await fetch(OG_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ urls: items.map(i => i.link) }) });
        // Not on Cloudflare Pages (no function here): stop asking for this session
        if (res.status === 404 || res.status === 405) { og.off = true; return; }
        if (!res.ok) return;
        results = (await res.json()).results || [];
      } catch (e) { return; }
      finally { batch.forEach(k => og.busy.delete(k)); }
      applyOg(items, results);
    }));
  }

  function applyOg(items, results) {
    const changed = [], feeds = new Set();
    items.forEach((it, n) => {
      const r = results[n];
      if (!r || !S.items.has(it.key) || it.og != null) return;
      let img = r.image || "";
      const f = feedById(it.feedId);
      if (img && (OG_LOGO.test(img) || (f && f.ogLogo && f.ogLogo.includes(img)))) img = "";
      it.og = img;
      if (img && !it.image && !it.video) it.image = img;
      changed.push(it);
      if (f) feeds.add(f);
    });
    // A picture most of a feed's posts share is the site's logo, not the article's: drop it, and remember it for the feed
    let feedsChanged = false;
    for (const f of feeds) {
      const all = S.items.of(f.id).filter(i => i.og);
      const count = new Map();
      all.forEach(i => count.set(i.og, (count.get(i.og) || 0) + 1));
      for (const [src, c] of count) {
        if (c < 3 || c < all.length / 2) continue;
        f.ogLogo = [...(f.ogLogo || []), src].slice(-5);
        feedsChanged = true;
        all.filter(i => i.og === src).forEach(i => { i.og = ""; if (i.image === src) i.image = ""; if (!changed.includes(i)) changed.push(i); });
      }
    }
    if (feedsChanged) saveFeeds();
    if (!changed.length) return;
    saveItems(changed);
    changed.forEach(redrawRow);
  }

  // Put a post's card back together where it is (a picture arrived), keeping what's on screen in place
  function redrawRow(it) {
    if (S.view === "podcasts") return;
    const row = rowOf(it.key);
    if (!row) return;
    const tl = $("timeline");
    const above = row.getBoundingClientRect().bottom <= tl.getBoundingClientRect().top + 1;
    const h = row.offsetHeight;
    const fresh = itemRow(S.items.get(row.dataset.key) || it);
    row.replaceWith(fresh);
    readObserver.unobserve(row);
    readObserver.observe(fresh);
    if (above) tl.scrollTop += fresh.offsetHeight - h;
  }

  // A manual refresh shows feeds as they come in and stops waiting after this long: feeds still loading land
  // quietly when they arrive (with the "N new posts" pill if you've scrolled down)
  const REFRESH_WAIT = 6000;

  // Minutes until these feeds can be refreshed by hand again (all of them refreshed fine within REFRESH_EVERY), or 0
  function refreshWait(feeds) {
    const now = Date.now(), wait = REFRESH_EVERY * 60000;
    if (!feeds.length || feeds.some(f => f.error || !f.lastOk || now - f.lastOk >= wait)) return 0;
    return Math.max(1, Math.ceil(Math.min(...feeds.map(f => f.lastOk + wait - now)) / 60000));
  }

  async function refresh(feeds, { quiet, view } = {}) {
    if (S.refreshing || !feeds.length) return;
    S.refreshing = true;
    // X accounts: on a main server while one is working (back from the backup as soon as one is), and straight
    // to the backup while none is, instead of failing first
    if (nitterOn() && feeds.some(f => f.x)) {
      try {
        await nitterHosts();
        const main = nitterCache.live || [];
        if (main.length) feeds.filter(f => f.x && NITTER_BACKUP.includes(host(f.url))).forEach((f, i) => { f.url = "https://" + main[i % main.length] + "/" + f.x + "/rss"; });
        else if (nitterCache.statusOk) feeds.filter(f => f.x && NITTER_ALLOWED.includes(host(f.url))).forEach(f => { f.url = "https://" + NITTER_BACKUP[0] + "/" + f.x + "/rss"; });
      } catch (e) { /* keep them where they are */ }
    }
    S.newKeys = new Set();
    loading(0, feeds.length, quiet);
    let failed = 0, fromDiscord = 0, waiting = feeds.length, late = false, liveTimer = 0, settleTimer = 0, settle;
    // ...or once all but a few stragglers (a tenth of the feeds) are in and a second has passed
    const settled = new Promise(r => { settle = r; });
    const stragglers = Math.floor(feeds.length / 10);
    const retries = [];
    // Show what's in so far (manual refresh, while you're at the top)
    const live = () => {
      if (quiet || late) return;
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => { if (S.refreshing && !late && $("timeline").scrollTop < 80 && !document.body.classList.contains("reading")) renderList(true); }, 200);
    };
    // An X account whose Nitter server failed: try it on other working servers straight away
    const retryX = async (f) => {
      const current = host(f.url);
      const urls = (await nitterHosts()).filter(h => h !== current).slice(0, 3).map(h => "https://" + h + "/" + f.x + "/rss");
      let moved = false;
      const take = (list) => (i, r) => {
        if (moved) return;
        const parsed = r.ok && Parse.parseFeed(r.body, list[i]);
        if (!parsed) return;
        moved = true;
        f.url = list[i];
        apply(f, parsed);
        live();
      };
      await fetchBatch(urls, take(urls));
      // A busy backup server (it turns away bursts): once more, a few seconds later
      const again = [f.url, ...urls].filter((u, k, a) => a.indexOf(u) === k && NITTER_BACKUP.includes(host(u)));
      if (!moved && again.length) { await new Promise(r => setTimeout(r, 3000)); await fetchBatch(again, take(again)); }
      if (!moved) failed++;
    };
    const handle = (f, r) => {
        waiting--;
        if (!late) loading(feeds.length - waiting, feeds.length, quiet);
        if (waiting && waiting <= stragglers && !settleTimer) settleTimer = setTimeout(() => settle("late"), 1000);
        f.lastFetch = Date.now();
        const parsed = r.parsed || (r.ok ? Parse.parseFeed(r.body, r.finalUrl || f.url) : null);
        if (!parsed) {
          f.error = r.ok ? "This address no longer returns a feed" : YT_FEED.test(f.url) && !S.settings.ytKey ? YT_HELP : Parse.isReddit(f.url) && !S.settings.redditId ? (r.error || "Failed") + ". If Reddit has stopped its RSS feeds, add a Reddit Client ID in Settings." : r.error;
          if (f.x && nitterOn()) retries.push(retryX(f).catch(() => { failed++; })); else failed++;
          return;
        }
        apply(f, parsed);
        live();
    };
    // X accounts: through your own X session first when it's set up; the ones it couldn't read go to Nitter
    const viaX = xSessionOn() ? feeds.filter(f => f.x) : [];
    const others = feeds.filter(f => !viaX.includes(f));
    // (with Nitter switched off, X accounts the X session couldn't read fail here, and Discord may still have them)
    const nitterOff = (f) => ({ ok: false, error: "Nitter is off in Settings" + (xSessionOn() ? " and the X session couldn't read this account" : ": set up an X session to read X accounts") });
    const nitter = (list) => {
      if (!nitterOn()) { list.filter(f => f.x).forEach(f => handle(f, nitterOff(f))); list = list.filter(f => !f.x); }
      return list.length ? fetchBatch(list.map(f => f.url), (i, r) => handle(list[i], r)) : null;
    };
    let xIssue = "";
    const all = (async () => {
      await Promise.all([
        nitter(others),
        viaX.length ? xSessionRead(viaX, handle).then(({ left, issue }) => { xIssue = issue; return nitter(left); }) : null
      ]);
      await Promise.all(retries);
      // X accounts no Nitter server could read: their posts from the Discord channel, when that's set up
      const down = feeds.filter(f => f.x && f.error);
      if (down.length && discordOn()) {
        const n = await discordBackup(down).catch(() => 0);
        failed -= n; fromDiscord += n;
        if (n) live();
      }
      // New comments: which posts they answer, so a post and the comments on it come in as one card
      await talksKnown([...S.newKeys]);
    })();
    // Only posts that will actually show here count as new: not ones hidden by filters, blocks, hidden
    // Shorts, other views, or feeds kept to their group
    // (a post and the comments on it are one card, so they count once)
    const visibleNew = (keys) => { const v = viewCards(), fresh = new Set(keys); return v.list.filter(i => (v.cards.get(i.key) || [i.key]).some(k => fresh.has(k))).length; };

    try {
      const first = await Promise.race(quiet ? [all.then(() => "done")] : [all.then(() => "done"), settled, new Promise(r => setTimeout(r, REFRESH_WAIT, "late"))]);
      late = first === "late" && waiting + retries.length > 0;
      clearTimeout(settleTimer);
      loading(null);
      clearTimeout(liveTimer);
      saveFeeds();
      status("");
      const counted = [...S.newKeys];
      await breathe();
      const added = counted.length ? visibleNew(counted) : 0;
      const failNote = (failed ? " · " + failed + " feed" + (failed === 1 ? "" : "s") + " failed" : "") +
        (fromDiscord ? " · " + fromDiscord + " X account" + (fromDiscord === 1 ? "" : "s") + " from Discord" : "") +
        (xIssue && !quiet ? " · X session: " + xIssue : "");
      const lateNote = late ? " · " + Math.max(1, waiting) + " still loading" : "";
      // Every feed in view is now refreshed: say when the next refresh is possible
      const nextIn = !quiet && !late && view ? refreshWait(view) : 0;
      const waitNote = nextIn ? " · Refresh again in " + nextIn + " min" : "";
      if (S.view === "podcasts" && !quiet) {
        // Count new episodes only (videos over the channel's minimum length), once their lengths are known
        await podDurations();
        const pods = podFeeds();
        const n = counted.map(k => S.items.get(k)).filter(i => i && pods.has(i.feedId) && isPodItem(i, pods.get(i.feedId))).length;
        toast((n ? n + " new podcast" + (n === 1 ? "" : "s") : "No new podcasts") + failNote + lateNote + waitNote);
      } else if (!quiet || added) toast((added ? added + " new post" + (added === 1 ? "" : "s") : "No new posts") + failNote + lateNote + waitNote);
      endPull();
      await breathe();
      renderFeeds();
      await breathe();
      if (!quiet) { S.keep.clear(); hideNewPill(); renderList(); }
      else if ($("timeline").scrollTop > 80 && !document.body.classList.contains("reading")) { if (added) showNewPill(added); }
      else renderList(true);
      if (late) {
        // The slow ones: when they're in, add them without moving what you're reading
        const before = new Set(counted);
        await all;
        saveFeeds();
        renderFeeds();
        const more = visibleNew([...S.newKeys].filter(k => !before.has(k)));
        if (more) {
          if ($("timeline").scrollTop > 80 || document.body.classList.contains("reading")) showNewPill(more);
          else renderList(true);
        }
      }
    } catch (e) {
      loading(null);
      endPull();
      renderFeeds();
      status(navigator.onLine === false ? "You're offline. Showing saved articles." : e.message, true);
    } finally {
      S.refreshing = false;
      // Pictures for the newest posts that came without one
      queueOg([...S.newKeys].map(k => S.items.get(k)).filter(Boolean).sort((a, b) => b.date - a.date).slice(0, 2 * BATCH));
      podDurations();
      Alerts.flush();
      setTimeout(() => idle(saveFirst), 1500);
    }
  }

  // Refreshing: a moving bar under the top bar (filling up as feeds come in) and, for a refresh you asked
  // for, a "Refreshing 12 of 30" pill. loading(null) hides them.
  function loading(done, total, quiet) {
    const bar = $("loadbar"), pill = $("loadpill");
    if (done == null) { bar.classList.remove("on"); pill.hidden = true; document.body.classList.remove("refreshing"); return; }
    bar.classList.add("on");
    bar.firstChild.style.width = total ? Math.max(8, done / total * 100) + "%" : "30%";
    document.body.classList.add("refreshing");
    if (quiet) return;
    pill.hidden = false;
    $("loadpill-text").textContent = total > 1 ? "Refreshing " + done + " of " + total + "…" : "Refreshing…";
  }

  // "N new posts" after a background refresh while you're scrolled down: tap to go to the top and see them
  let pending = 0;
  function showNewPill(n) {
    pending += n;
    $("newpill").textContent = "↑ " + pending + " new post" + (pending === 1 ? "" : "s");
    $("newpill").hidden = false;
  }
  function hideNewPill() { pending = 0; $("newpill").hidden = true; }
  $("newpill").onclick = () => { hideNewPill(); S.keep.clear(); renderList(); $("timeline").scrollTop = 0; };

  // Site-specific clean-up of a freshly parsed feed
  function tidy(parsed, url) {
    if (parsed && Parse.isReddit(url)) Parse.redditify(parsed);
    return parsed;
  }

  function apply(f, parsed) {
    if (f.x) Parse.xify(parsed, f.x);
    tidy(parsed, f.url);
    f.error = "";
    delete f.viaDiscord;
    f.lastOk = Date.now();
    // (Reddit feeds keep their name: its API and its RSS feed name a subreddit differently)
    if (!f.customTitle && parsed.title && !(Parse.isReddit(f.url) && f.title)) f.title = parsed.title;
    if (parsed.siteUrl) f.siteUrl = parsed.siteUrl;
    if (parsed.icon) f.icon = parsed.icon;
    return merge(f, parsed);
  }

  // Working Nitter servers, best first (checked at most once an hour)
  let nitterCache = null;
  // Healthy ones come first; the others follow, since the status page can lag behind a server coming back.
  async function nitterHosts() {
    if (nitterCache && Date.now() - nitterCache.at < 3600000) return nitterCache.hosts;
    let live = [], known = [], statusOk = false;
    try {
      const d = await (await fetch(NITTER_STATUS)).json();
      known = d.hosts.map(h => h.domain);
      statusOk = true;
      live = d.hosts.filter(h => h.healthy && h.rss && !h.is_bad_host && !h.unreliable && NITTER_ALLOWED.includes(h.domain))
        .sort((a, b) => (b.community_funded - a.community_funded) || (b.healthy_percentage_overall - a.healthy_percentage_overall) || (a.ping_avg - b.ping_avg))
        .map(h => h.domain);
    } catch (e) { /* use the built-in list */ }
    // Working main servers; if none is working, the backups first (the status page's own checks can miss them)
    const hosts = [...new Set([...live, ...(live.length ? [] : NITTER_BACKUP), ...NITTER_ALLOWED, ...NITTER_BACKUP])];
    // Check the status page again sooner while the main servers are down
    nitterCache = { at: live.length ? Date.now() : Date.now() - 3300000, hosts, live, statusOk, known: [...new Set([...known, ...NITTER_ALLOWED, ...NITTER_BACKUP])] };
    return hosts;
  }

  // X posts open on a Nitter server (the account's own one, or the best working one) instead of x.com
  const X_POST = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15}|i)\/status\/(\d+)/;
  function viewLink(u, f) {
    const m = X_POST.exec(u || "");
    if (!m || !nitterOn()) return u;
    const h = (f && f.x && NITTER_ALLOWED.concat(NITTER_BACKUP, nitterCache ? nitterCache.known : []).includes(host(f.url)) && host(f.url))
      || (nitterCache && nitterCache.hosts[0]) || NITTER_ALLOWED[0];
    return "https://" + h + "/" + m[1] + "/status/" + m[2];
  }

  // A link to an account on a Nitter server (xitter.gq/xbox): treat it as that X account, so it can move servers
  async function nitterUser(url) {
    let u;
    try { u = new URL(url); } catch (e) { return ""; }
    if (!NITTER_ALLOWED.includes(u.hostname) && !NITTER_BACKUP.includes(u.hostname)) {
      if (!nitterOn()) return "";
      await nitterHosts();
      if (!nitterCache.known.includes(u.hostname)) return "";
    }
    return Parse.xUser("https://x.com" + u.pathname);
  }

  const refreshStale = () => refresh(S.feeds.filter(f => !f.lastFetch || Date.now() - f.lastFetch > STALE_MIN * 60000), { quiet: true });

  // Turn whatever the person typed into working feeds: the address itself, the feeds the page links to,
  // or feeds at the usual places (/feed, /rss, /atom.xml…). At most two calls to the fetcher.
  // Results are remembered, so typing, then pressing Add, doesn't look the same address up twice.
  const lookups = new Map();

  function normalize(input) {
    let url = input.trim();
    if (!url) return "";
    const reddit = Parse.redditFeed(url);
    if (reddit) return reddit;
    if (!/^https?:\/\//i.test(url)) url = "https://" + url.replace(/^\/+/, "");
    try { url = new URL(url).href; } catch (e) { return ""; }
    return Parse.youtubeFeed(url) || url;
  }

  // Worth looking up while typing: something.tld with no spaces
  const looksLikeAddress = (input) => /^\/?(r|u|user)\/[\w-]{2,}\/?$/i.test(input.trim()) || /^(https?:\/\/)?[^\s/.]+(\.[^\s/.]+)*\.[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(input.trim()) || /^https?:\/\/\S+$/i.test(input.trim());

  function findFeeds(input) {
    const url = normalize(input);
    if (!url) return Promise.reject(new Error("That doesn't look like a web address."));
    if (!lookups.has(url)) {
      const p = lookup(url);
      lookups.set(url, p);
      p.catch(() => lookups.delete(url));   // let a failed lookup (offline…) be retried
    }
    return lookups.get(url);
  }

  async function lookup(url) {
    const user = Parse.xUser(url) || await nitterUser(url);
    if (user) return lookupX(user);
    const [r] = await fetchBatch([url]);
    const base = (r && r.finalUrl) || url;
    const direct = r && r.ok && tidy(Parse.parseFeed(r.body, base), url);
    if (direct) return [{ url, parsed: direct }];

    // The page's own feed links first; otherwise (or if the page wouldn't load) the usual places
    let candidates = r && r.ok ? Parse.discover(r.body, base) : [];
    if (!candidates.length) candidates = Parse.guesses(base);
    candidates = candidates.slice(0, 16);
    const results = await fetchBatch(candidates);
    const found = [], same = new Set();
    results.forEach((c, i) => {
      const parsed = c.ok && tidy(Parse.parseFeed(c.body, c.finalUrl || candidates[i]), candidates[i]);
      if (!parsed) return;
      // /feed and /rss are often the same feed: keep the first
      const sig = parsed.title + "|" + (parsed.items[0] ? parsed.items[0].id : "");
      if (same.has(sig)) return;
      same.add(sig);
      found.push({ url: candidates[i], parsed });
    });
    if (!found.length) {
      if (r && !r.ok && !results.some(c => c.ok)) throw new Error("Couldn't load that address" + (r.error ? " (" + r.error.replace(/^The site/, "the site") + ")" : "") + ". Check it's typed correctly.");
      if (/youtu\.?be/.test(url) && candidates.some(c => YT_FEED.test(c)) && !S.settings.ytKey) throw new Error(YT_HELP);
      throw new Error(/youtu\.?be/.test(url) ? "Couldn't find that YouTube channel. Try the channel's page address (youtube.com/@name)." : "Couldn't find a feed at that address.");
    }
    return found;
  }

  // An X account: through your own X session first when it's set up; then ask the best few Nitter servers at
  // once and keep the first that answers with a feed. If they all fail (they sometimes go down together), try
  // the rest before giving up.
  async function lookupX(user) {
    let xIssue = "";
    if (xSessionOn() && Date.now() >= xPause) {
      let got = null;
      try { await xapiCall(S.settings.xAuth, [{ handle: user, id: "" }], (r) => { got = r; }); }
      catch (e) { xIssue = e.message; }
      const parsed = got && got.ok ? Parse.xTimeline(got.body, user) : null;
      if (parsed && parsed.items.length) {
        // Stored like a Nitter account (the address is only its identity), so Nitter can stand in later
        const h = (nitterCache && nitterCache.hosts[0]) || NITTER_ALLOWED[0];
        if (!parsed.title) parsed.title = "@" + user;
        return [{ url: "https://" + h + "/" + user + "/rss", parsed, x: user, xid: got.id || "", viaX: true }];
      }
      if (got && !got.ok) {
        xIssue = got.error || "failed";
        if (got.status === 404) throw new Error("@" + user + ": " + xIssue + ".");
      } else if (got) xIssue = "no posts found for @" + user;
    } else if (xSessionOn()) xIssue = xPauseWhy || "paused for now";
    if (!nitterOn()) {
      throw new Error(xSessionOn() ? "Couldn't load @" + user + " with your X session (" + xIssue + "). Nitter is off in Settings."
        : "Nitter is off in Settings: set up an X session (Settings → X) to find X accounts.");
    }
    const hosts = await nitterHosts();
    for (const group of [hosts.slice(0, 4), hosts.slice(4)]) {
      if (!group.length) continue;
      const urls = group.map(h => "https://" + h + "/" + user + "/rss");
      const results = await fetchBatch(urls);
      for (let i = 0; i < results.length; i++) {
        const parsed = results[i].ok && Parse.parseFeed(results[i].body, urls[i]);
        if (parsed) return [{ url: urls[i], parsed: Parse.xify(parsed, user), x: user }];
      }
    }
    throw new Error("Couldn't load @" + user + " right now. The account may not exist or be private, or the Nitter servers are busy. Try again in a few minutes." + (xIssue ? " (X session: " + xIssue + ")" : ""));
  }

  // The subscription this feed already is, even when reached through another address (/feed vs /rss)
  function subscribedTo(url, parsed) {
    const first = parsed.items[0];
    const xu = Parse.xUser(parsed.siteUrl || "");
    return S.feeds.find(f => f.url === url || (xu && f.x && f.x.toLowerCase() === xu.toLowerCase()) ||
      (first && f.title === (parsed.title || f.title) && S.items.has(f.id + "|" + (first.id || first.link))));
  }

  async function addFeed(url, parsed, x, xid) {
    const existing = subscribedTo(url, parsed);
    if (existing) { selectView("feed:" + existing.id); throw new Error("You're already subscribed to " + existing.title + "."); }
    const feed = { id: uid(), url, title: parsed.title || host(parsed.siteUrl || url), siteUrl: parsed.siteUrl, added: Date.now(), lastFetch: Date.now(), error: "" };
    if (x) feed.x = x;
    if (x && xid) feed.xid = xid;
    if ($("add-podcast").checked && (YT_FEED.test(url) || parsed.items.some(i => i.video && i.video.kind === "youtube"))) { feed.podcast = true; feed.podMin = 60; }
    const group = $("add-group").value.trim().replace(/\s+/g, " ");
    if (group) feed.group = group;
    if (parsed.icon) feed.icon = parsed.icon;
    S.feeds.push(feed);
    S.feeds.sort((a, b) => a.title.localeCompare(b.title));
    merge(feed, parsed);
    await saveFeeds();
    renderFeeds();
    if (feed.podcast) { selectView("podcasts"); podDurations(); }
    else selectView("feed:" + feed.id);
    toast("Subscribed to " + feed.title);
  }

  async function removeFeed(id) {
    const keys = S.items.of(id).map(i => i.key);
    keys.forEach(k => S.items.delete(k));
    S.feeds = S.feeds.filter(f => f.id !== id);
    await Promise.all([Store.deleteItems(keys), saveFeeds()]);
    if (S.view === "feed:" + id) selectView("all"); else { renderFeeds(); renderList(true); }
  }

  // ---------- Article state ----------

  // The posts sharing a card with this one (itself included), and the card's row. Most cards hold one post.
  const cardKey = (key) => S.leads.get(key) || key;
  const cardItems = (key) => (S.cards.get(cardKey(key)) || [key]).map(k => S.items.get(k)).filter(Boolean);
  const cardUnread = (key) => cardItems(key).some(i => !i.read);
  const rowOf = (key) => document.querySelector('.post[data-key="' + CSS.escape(cardKey(key)) + '"]');

  // A post and the comments shown with it are read (or unread) together
  function setRead(it, read) {
    if (!it) return;
    const changed = [it, ...cardItems(it.key).filter(i => i.key !== it.key)].filter(i => i.read !== read);
    if (!changed.length) return;
    for (const i of changed) {
      i.read = read;
      i.readAt = Date.now();
      if (read) S.keep.add(i.key);
      Account.itemChanged(i, "read");
    }
    saveItems(changed);
    const row = rowOf(it.key);
    if (row) {
      row.classList.toggle("unread", !read);
      const b = row.querySelector(".pact.read");
      if (b) { b.title = read ? "Mark unread" : "Mark read"; b.setAttribute("aria-label", b.title); }
    }
    renderCounts();
    if (S.current === it.key) syncReaderButtons(it);
  }

  function setStar(it, star) {
    if (!it) return;
    it.star = star;
    saveItems([it]);
    Account.itemChanged(it, "star");
    const row = document.querySelector('.post[data-key="' + CSS.escape(it.key) + '"]');
    if (row) {
      row.classList.toggle("starred", star);
      const b = row.querySelector(".pact.star");
      if (b) { b.setAttribute("aria-pressed", star); b.title = star ? "Unstar" : "Star"; }
    }
    renderCounts();
    if (S.current === it.key) syncReaderButtons(it);
  }

  // Everything in this view (not only what's been scrolled to) becomes read and leaves the timeline, the posts
  // already read included; in Podcasts, episodes become played. If read posts were being shown, they're hidden
  // again. Undo puts it all back.
  function markAllRead() {
    if (S.view === "music") return Music.shuffleAll();
    const pods = S.view === "podcasts";
    // Podcasts: episodes you've started (or the one playing) stay; swipe one away to remove it
    const started = (i) => pods && ((i.pos > 5 && !i.watched) || (Pod.item && Pod.item.key === i.key));
    const all = S.shown.flatMap(k => S.cards.get(k) || [k]).map(k => S.items.get(k)).filter(Boolean);
    const shown = all.filter(i => !started(i)), kept = all.length - shown.length;
    if (!shown.length) return toast(pods ? (kept ? "Only episodes in progress here. Swipe one to remove it." : "No episodes to clear") : "Nothing to clear here");
    const before = shown.map(i => ({ read: i.read, watched: i.watched, kept: S.keep.has(i.key) }));
    const wasShowingRead = !S.settings.unreadOnly;
    const cleared = pods ? shown.length : S.shown.length;
    const changed = [];
    shown.forEach(i => {
      if (pods && !i.watched) { i.watched = true; changed.push(i); }
      if (!i.read) { i.read = true; i.readAt = Date.now(); Account.itemChanged(i, "read"); if (!changed.includes(i)) changed.push(i); }
      S.keep.delete(i.key);
    });
    if (wasShowingRead) { S.settings.unreadOnly = true; saveSettings(); }
    saveItems(changed);
    renderFeeds();
    renderList(true);
    toast("Cleared " + cleared + (pods ? " episode" : " post") + (cleared === 1 ? "" : "s") + (kept ? " · kept " + kept + " in progress" : ""), "Undo", () => {
      shown.forEach((i, n) => {
        i.watched = before[n].watched;
        if (i.read !== before[n].read) { i.read = before[n].read; i.readAt = Date.now(); Account.itemChanged(i, "read"); }
        if (before[n].kept || before[n].read) S.keep.add(i.key);
      });
      if (wasShowingRead) { S.settings.unreadOnly = false; saveSettings(); }
      saveItems(changed);
      renderFeeds();
      renderList(true);
    });
  }

  // ---------- Rendering ----------

  function counts() {
    const c = { all: 0, videos: 0, podcasts: 0, starred: 0, later: 0, notes: 0, today: 0, feeds: {}, groups: {}, hidden: {}, smart: {} };
    const smart = smartTests(), dayAgo = Date.now() - 86400000;
    const hide = hider();
    const groupOf = new Map(S.feeds.map(f => [f.id, f.group || ""]));
    const pods = podFeeds();
    const homeHidden = groupOnlyFeeds();
    const unread = [];
    for (const it of S.items.values()) {
      if (hide(it)) { c.hidden[it.feedId] = (c.hidden[it.feedId] || 0) + 1; continue; }
      if (it.star) c.starred++;
      if (it.later) c.later++;
      if (hasNotes(it)) c.notes++;
      const pf = pods.get(it.feedId);
      if (pf) {
        if (isPodItem(it, pf) && !it.read && !it.watched) { c.podcasts++; c.feeds[it.feedId] = (c.feeds[it.feedId] || 0) + 1; }
        continue;
      }
      if (!it.read && isVideo(it)) c.videos++;
      if (!it.read) unread.push(it);
    }
    // A post and the comments on it are one card, so one unread post (on Home, in its group, on its feed's page)
    const extra = (list, scope) => { const lead = foldTalks(list, scope).lead; return (it) => lead.has(it.key) && lead.get(it.key) !== it.key; };
    const home = unread.filter(i => !homeHidden.has(i.feedId));
    const inHome = extra(home), inGroup = extra(unread, i => groupOf.get(i.feedId) || i.feedId), inFeed = extra(unread, i => i.feedId);
    for (const it of home) if (!inHome(it)) c.all++;
    for (const it of unread) {
      const g = groupOf.get(it.feedId);
      if (g && !inGroup(it)) c.groups[g] = (c.groups[g] || 0) + 1;
      if (inFeed(it)) continue;
      if (it.date > dayAgo) c.today++;
      for (const [id, test] of smart) if (test(it)) c.smart[id] = (c.smart[id] || 0) + 1;
      c.feeds[it.feedId] = (c.feeds[it.feedId] || 0) + 1;
    }
    return c;
  }

  // ---------- Filters ----------

  // Lower-case text of a post, remembered per post object (a refreshed post is a new object)
  const textCache = new WeakMap();
  function lowerText(it) {
    let t = textCache.get(it);
    if (t == null) { t = (it.title + " " + Parse.plain(it.html) + " " + (it.author || "")).toLowerCase(); textCache.set(it, t); }
    return t;
  }
  const words = (s) => (s || "").split(",").map(w => w.trim().toLowerCase()).filter(Boolean);
  const isRepost = (it) => /^RT @\w+/.test(it.title);
  const isReply = (it) => /^R to @\w+/.test(it.title);
  // The account an X reply answers ("R to @handle: …"), or ""
  const replyTo = (it) => (/^R to @(\w{1,15})/.exec(it.title || "") || [])[1] || "";

  // A function telling whether a post is hidden: Shorts (when hidden) or the post's feed filters
  function hider() {
    const rules = new Map();
    for (const f of S.feeds) {
      const r = f.filters;
      if (!r) continue;
      const mute = words(r.mute), only = words(r.only);
      if (mute.length || only.length || r.noReposts || r.noReplies || r.mediaOnly) rules.set(f.id, { ...r, mute, only });
    }
    const blocked = new Set((S.settings.xBlocked || []).map(h => h.toLowerCase()));
    const muted = words(S.settings.mutedWords);
    const xFeeds = new Set(S.feeds.filter(f => f.x).map(f => f.id));
    const now = Date.now(), snoozed = new Set(S.feeds.filter(f => f.snoozeUntil > now).map(f => f.id));
    return (it) => {
      if (hiddenShort(it)) return true;
      // A snoozed feed: its posts stay on its own page (and in Starred / Read later) until the snooze ends
      if (snoozed.has(it.feedId) && S.view !== "starred" && S.view !== "later" && S.view !== "feed:" + it.feedId) return true;
      // Muted words: hidden from every feed (in the post, or in the post it quotes)
      if (muted.length) { const t = lowerText(it) + (it.quote ? " " + Parse.plain(it.quote.html || "").toLowerCase() + " " + (it.quote.name || "").toLowerCase() : ""); if (muted.some(w => t.includes(w))) return true; }
      // Blocked X accounts: their reposts and the posts quoting them are hidden
      if (blocked.size && xFeeds.has(it.feedId) && ((isRepost(it) && blocked.has(repostOf(it).toLowerCase())) || (it.quote && blocked.has((it.quote.handle || "").toLowerCase())))) return true;
      const r = rules.get(it.feedId);
      if (!r) return false;
      if (r.noReposts && isRepost(it)) return true;
      if (r.noReplies && isReply(it)) return true;
      if (r.mediaOnly && !it.video && !it.image && !/<img\b/i.test(it.html || "")) return true;
      if (r.mute.length || r.only.length) {
        const t = lowerText(it);
        if (r.mute.some(w => t.includes(w))) return true;
        if (r.only.length && !r.only.some(w => t.includes(w))) return true;
      }
      return false;
    };
  }

  function renderCounts() {
    const c = counts();
    $("count-all").textContent = c.all || "";
    $("tabcount-all").textContent = !c.all ? "" : c.all > 99 ? "99+" : c.all;
    $("count-starred").textContent = c.starred || "";
    $("count-later").textContent = c.later || "";
    $("count-today").textContent = c.today || "";
    for (const b of document.querySelectorAll("#smart-list .nav")) b.querySelector(".count").textContent = c.smart[b.dataset.view.slice(6)] || "";
    $("count-notes").textContent = c.notes || "";
    for (const b of document.querySelectorAll("#viewtabs [data-view^='group:']")) b.classList.toggle("new", !!c.groups[b.dataset.view.slice(6)]);
    $("count-podcasts").textContent = c.podcasts || "";
    for (const li of document.querySelectorAll(".feed")) li.querySelector(".count").textContent = c.feeds[li.dataset.id] || "";
    for (const b of document.querySelectorAll('.ghead .nav')) b.querySelector(".count").textContent = c.groups[b.dataset.view.slice(6)] || "";
    for (const b of document.querySelectorAll(".story[data-view]")) b.classList.toggle("new", !!c.feeds[b.dataset.view.slice(5)]);
    document.title = c.all ? "(" + c.all + ") BT Feeder" : "BT Feeder";
  }

  // A feed's picture: its own logo / profile picture, else the site's icon, else a coloured initial.
  // YouTube and X feeds without a picture get the initial (the site icon would be the same for all of them).
  function avatar(feed, cls) {
    const h = host(feed.siteUrl || feed.url);
    const src = feed.icon || (/^(youtube\.com|x\.com|twitter\.com)$/.test(h) || !h ? "" : "https://icons.duckduckgo.com/ip3/" + h + ".ico");
    if (!src) return letterIcon(feed, cls);
    const img = el("img", "av " + (cls || ""));
    img.alt = "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.src = src;
    // (what a tap on it opens goes along)
    img.onerror = () => { const l = letterIcon(feed, cls); Object.assign(l.dataset, img.dataset); img.replaceWith(l); };
    return img;
  }
  const favicon = (feed) => avatar(feed, "fav");

  function letterIcon(feed, cls) {
    const name = (feed.title || "?").replace(/^[^\p{L}\p{N}]+/u, "") || "?";
    const s = el("span", "av letter " + (cls || ""), name.charAt(0).toUpperCase());
    let hash = 0;
    for (const c of feed.title || "") hash = (hash * 31 + c.charCodeAt(0)) | 0;
    s.style.setProperty("--hue", Math.abs(hash) % 360);
    return s;
  }

  const groupNames = () => [...new Set(S.feeds.map(f => f.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const groupFeeds = (g) => S.feeds.filter(f => f.group === g);
  const BELL = '<svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';
  const FOLDER = '<svg viewBox="0 0 24 24"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
  const CHEVRON = '<svg viewBox="0 0 24 24"><path d="m8 10 4 4 4-4"/></svg>';

  function feedLi(f) {
    const li = el("li", "feed");
    li.dataset.id = f.id;
    const b = el("button", "nav");
    b.dataset.view = "feed:" + f.id;
    b.append(favicon(f), el("span", "name", f.title));
    if (f.error) { const w = el("i", "warn", "!"); w.title = f.error; b.append(w); }
    if (f.snoozeUntil > Date.now()) { const z = el("i", "snz", "z"); z.title = "Snoozed until " + new Date(f.snoozeUntil).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); b.append(z); }
    if (f.notify) { const n = el("i", "bell"); n.title = "Alerts on"; n.innerHTML = BELL; b.append(n); }
    if (hasFilters(f)) { const fl = el("i", "flt"); fl.title = "Filtered"; fl.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 6h16l-6 7v5l-4 2v-7z"/></svg>'; b.append(fl); }
    b.append(el("b", "count"));
    const edit = el("button", "icon edit");
    edit.title = "Edit or filter " + f.title;
    edit.setAttribute("aria-label", edit.title);
    edit.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/></svg>';
    edit.onclick = (e) => { e.stopPropagation(); openFeedDialog(f); };
    li.append(b, edit);
    return li;
  }

  function renderFeeds() {
    const ul = $("feeds");
    ul.textContent = "";
    if (!S.feeds.length) ul.append(el("li", "hint", "You don’t follow anything yet."));
    const collapsed = S.settings.collapsed || {};
    for (const g of groupNames()) {
      const li = el("li", "group" + (collapsed[g] ? " closed" : ""));
      const head = el("div", "ghead");
      const b = el("button", "nav");
      b.dataset.view = "group:" + g;
      b.innerHTML = FOLDER;
      b.append(el("span", "name", g), el("b", "count"));
      const tog = el("button", "icon gtoggle");
      tog.innerHTML = CHEVRON;
      tog.setAttribute("aria-expanded", !collapsed[g]);
      tog.setAttribute("aria-label", (collapsed[g] ? "Show " : "Hide ") + g + " feeds");
      tog.onclick = (e) => {
        e.stopPropagation();
        const c = S.settings.collapsed = { ...(S.settings.collapsed || {}) };
        if (c[g]) delete c[g]; else c[g] = true;
        saveSettings();
        renderFeeds();
      };
      const menu = el("button", "icon edit");
      menu.title = "Rename or remove group " + g;
      menu.setAttribute("aria-label", menu.title);
      menu.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/></svg>';
      menu.onclick = (e) => { e.stopPropagation(); renameGroup(g); };
      head.append(tog, b, menu);
      const inner = el("ul", "gfeeds");
      for (const f of groupFeeds(g)) inner.append(feedLi(f));
      li.append(head, inner);
      ul.append(li);
    }
    for (const f of S.feeds.filter(f => !f.group)) ul.append(feedLi(f));
    // Group names offered in the Add and Edit dialogs
    const dl = $("group-names");
    dl.textContent = "";
    for (const g of groupNames()) { const o = el("option"); o.value = g; dl.append(o); }
    renderSmart();
    markActiveNav();
    renderCounts();
  }

  // The groups with a tab on Home: the ones you chose (all of them until you choose)
  function tabGroups() {
    const all = groupNames();
    const chosen = S.settings.tabGroups;
    return Array.isArray(chosen) ? all.filter(g => chosen.includes(g)) : all;
  }
  function openGroupsDialog() {
    const box = $("groups-choices");
    box.textContent = "";
    const shown = new Set(tabGroups());
    for (const g of groupNames()) {
      const l = el("label", "check");
      const c = el("input");
      c.type = "checkbox"; c.value = g; c.checked = shown.has(g);
      l.append(c, " " + g);
      box.append(l);
    }
    $("groups-dialog").showModal();
  }
  $("groups-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const picked = [...$("groups-choices").querySelectorAll("input:checked")].map(c => c.value);
    // All of them: keep following new groups automatically
    if (picked.length === groupNames().length) delete S.settings.tabGroups; else S.settings.tabGroups = picked;
    saveSettings();
    $("groups-dialog").close();
    renderCounts();
    renderList();
  });
  $("groups-cancel").onclick = () => $("groups-dialog").close();

  async function renameGroup(g) {
    const r = await ask({ title: "Rename group", input: g, placeholder: "Group name", ok: "Save", extra: "Remove group" });
    if (r.action === "cancel") return;
    let to = r.action === "ok" ? r.value.replace(/\s+/g, " ") : "";
    if (to === g) return;
    if (!to) {
      const sure = await ask({ title: "Remove the group “" + g + "”?", text: "Its feeds stay, just without a group.", ok: "Remove", danger: true });
      if (sure.action !== "ok") return;
    }
    // (Renaming onto an existing group's name merges the two)
    for (const f of groupFeeds(g)) f.group = to;
    if (Array.isArray(S.settings.tabGroups)) S.settings.tabGroups = S.settings.tabGroups.map(x => x === g ? to : x).filter(Boolean);
    saveSettings();
    if (S.settings.collapsed && S.settings.collapsed[g]) { delete S.settings.collapsed[g]; if (to) S.settings.collapsed[to] = true; saveSettings(); }
    saveFeeds();
    if (S.view === "group:" + g) S.view = to ? "group:" + to : "all";
    renderFeeds();
    renderList(true);
  }

  const hasFilters = (f) => !!f.filters && !!(f.filters.mute || f.filters.only || f.filters.noReposts || f.filters.noReplies || f.filters.mediaOnly || f.filters.textOnly);

  function markActiveNav() {
    for (const b of document.querySelectorAll(".side .nav[data-view]")) b.classList.toggle("active", b.dataset.view === S.view || (b.dataset.view === "listen" && S.tab === "listen"));
    for (const b of document.querySelectorAll("#tabs [data-tab]")) { const on = b.dataset.tab === S.tab; b.classList.toggle("active", on); if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }
  }

  // What this view shows, with each X conversation as one card. Starred and Read later keep every post on its own,
  // since each was saved by itself.
  const SINGLES = /^(starred$|later$|notes$|who:)/;
  function viewCards() {
    const list = viewItems();
    if (S.view === "podcasts" || SINGLES.test(S.view)) return { list, cards: new Map(), lead: new Map() };
    return foldTalks(list);
  }

  // ---------- X conversations ----------
  // A post and the comments on it that are both in the list become one card, in the place of its newest post (its
  // "lead", whose buttons the card has). Which post a comment answers comes from the X session (it.re) or from the
  // lookup of its Nitter page (XR); until that's known the two stay apart. Comments on the same post share a card
  // even when that post isn't in the list (already read, or by an account you don't follow).
  // scope(it): only posts with the same answer may share a card.
  const answers = (id, it) => (it && it.re) || ((XR.get(id) || {}).parent || {}).id || "";
  const olderId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  function foldTalks(list, scope) {
    const cards = new Map(), lead = new Map();
    const xFeeds = new Set(S.feeds.filter(f => f.x).map(f => f.id));
    const byId = new Map(), up = new Map();
    for (const it of list) {
      const id = xFeeds.has(it.feedId) && xPostId(it);
      if (!id) continue;
      const node = (scope ? scope(it) : "") + "/" + id, n = byId.get(node);
      if (n) n.items.push(it); else byId.set(node, { id, items: [it] });
    }
    const top = (n) => { while (up.has(n)) n = up.get(n); return n; };
    for (const [node, n] of byId) {
      const pre = node.slice(0, node.lastIndexOf("/") + 1);
      let id = n.id, it = n.items.find(i => i.re) || n.items[0];
      // Up through the posts it answers, until one that's in the list (which does the rest itself)
      for (let k = 0; k < 40; k++) {
        const to = answers(id, it);
        if (!to || to === id) break;
        const a = top(pre + id), b = top(pre + to);
        if (a !== b) up.set(a, b);
        if (byId.has(pre + to)) break;
        id = to; it = null;
      }
    }
    const groups = new Map();
    for (const [node, n] of byId) { const t = top(node); if (groups.has(t)) groups.get(t).push(n); else groups.set(t, [n]); }
    for (const nodes of groups.values()) {
      if (nodes.length < 2) continue;
      nodes.sort((a, b) => olderId(a.id, b.id));
      // The same post twice (its own account and a repost of it): the original first
      const items = nodes.flatMap(n => n.items.sort((a, b) => isRepost(a) - isRepost(b)));
      const key = nodes[nodes.length - 1].items[0].key;
      cards.set(key, items.map(i => i.key));
      items.forEach(i => lead.set(i.key, key));
    }
    if (!cards.size) return { list, cards, lead };
    const out = [], put = new Set();
    for (const it of list) {
      const k = lead.get(it.key);
      if (!k) { out.push(it); continue; }
      // On Today, posts are in sections: the card stays in its own post's section
      if (put.has(k) || (S.view === "today" && !scope && it.key !== k)) continue;
      put.add(k);
      out.push(S.items.get(k));
    }
    return { list: out, cards, lead };
  }

  // Look up which posts these new comments answer, and wait for it (not for long: what comes later joins its card then)
  async function talksKnown(keys) {
    if (!nitterOn()) return;
    const ask = [];
    for (const it of keys.map(k => S.items.get(k)).filter(Boolean).sort((a, b) => b.date - a.date)) {
      const f = feedById(it.feedId), id = f && f.x && replyTo(it) && !it.re && xPostId(it);
      if (!id || ask.length >= 40) continue;
      xReply(id, f.x, "parent");
      ask.push(id);
    }
    const end = Date.now() + 2500;
    while (ask.some(id => xrWanted.has(id) || xrAsking.has(id)) && Date.now() < end) await new Promise(r => setTimeout(r, 100));
  }

  // Answers came in for these comments while the timeline is up: put each together with the post it's about, and
  // keep what's on screen where it is
  function joinTalks(ids) {
    const ul = $("items"), tl = $("timeline");
    if (S.view === "music" || S.view === "podcasts" || !S.shown.length || ul.querySelector(".player")) return;
    const known = new Set(ids);
    const list = S.shown.flatMap(k => (S.cards.get(k) || [k]).slice().reverse()).map(k => S.items.get(k)).filter(Boolean);
    const v = SINGLES.test(S.view) ? { list, cards: new Map(), lead: new Map() } : foldTalks(list, () => "");
    const rows = [...ul.querySelectorAll(".post")];
    const redraw = new Set();
    for (const it of v.list) {
      const was = S.cards.get(it.key) || [it.key], now = v.cards.get(it.key) || [it.key];
      if (was.length !== now.length || now.some(k => known.has(xPostId(S.items.get(k))))) redraw.add(it.key);
    }
    if (!redraw.size) return;
    S.shown = v.list.map(i => i.key); S.cards = v.cards; S.leads = v.lead;
    // The first post on screen that stays: it's put back where it was
    const edge = tl.getBoundingClientRect().top;
    const hold = tl.scrollTop > 0 ? rows.find(r => r.getBoundingClientRect().bottom > edge + 1 && cardKey(r.dataset.key) === r.dataset.key) : null;
    const holdKey = hold && hold.dataset.key, at = hold && hold.getBoundingClientRect().top;
    const placed = new Set();
    for (const row of rows) {
      const k = cardKey(row.dataset.key);
      if (placed.has(k)) { readObserver.unobserve(row); row.remove(); continue; }
      placed.add(k);
      if (row.dataset.key === k && !redraw.has(k)) continue;
      const fresh = itemRow(S.items.get(k));
      row.replaceWith(fresh);
      readObserver.unobserve(row);
      readObserver.observe(fresh);
    }
    S.rendered = placed.size;
    if (holdKey) { const row = rowOf(holdKey); if (row) tl.scrollTop += row.getBoundingClientRect().top - at; }
    renderCounts();
  }

  // Read posts leave Home, the groups, Today and the saved searches. An account's own page, a search in Explore and what
  // you kept yourself show every post.
  const KEEPS_READ = /^(feed:|who:|starred$|later$|notes$|explore$)/;
  const PAGES = { explore: explorePage, you: youPage, groups: groupsPage, accounts: accountsPage };

  function viewItems() {
    if (PAGES[S.view] && S.view !== "explore") return [];
    const hide = hider();
    let list = [...S.items.values()].filter(i => !hide(i));
    const pods = podFeeds();
    if (S.view === "podcasts") list = list.filter(i => pods.has(i.feedId) && isPodItem(i, pods.get(i.feedId)) && (!S.settings.unreadOnly || !i.watched || S.keep.has(i.key) || (Pod.item && Pod.item.key === i.key)));
    // Podcast channels' videos live in Podcasts (and on the channel's own page), not in the timelines
    else if (S.view !== "starred" && S.view !== "later" && !S.view.startsWith("feed:")) list = list.filter(i => !pods.has(i.feedId));
    // Feeds set to "only in its group" stay off Home
    if (S.view === "all") { const only = groupOnlyFeeds(); list = list.filter(i => !only.has(i.feedId)); }
    if (S.view === "starred") list = list.filter(i => i.star && (!S.starTag || (i.tags || []).includes(S.starTag)));
    else if (S.view === "later") list = list.filter(i => i.later);
    else if (S.view === "today") { const since = Date.now() - 86400000; list = list.filter(i => i.date > since); }
    else if (S.view.startsWith("smart:")) { const test = smartTests().get(S.view.slice(6)); list = test ? list.filter(test) : []; }
    else if (S.view === "videos") list = list.filter(isVideo);
    else if (S.view.startsWith("feed:")) { const id = S.view.slice(5); list = list.filter(i => i.feedId === id); }
    else if (S.view.startsWith("group:")) { const ids = new Set(groupFeeds(S.view.slice(6)).map(f => f.id)); list = list.filter(i => ids.has(i.feedId)); }
    else if (S.view === "notes") list = list.filter(hasNotes);
    else if (S.view.startsWith("who:")) { const keys = whoKeys(S.view.slice(4)); list = list.filter(i => keys.has(i.key)); }
    // Explore lists posts only for a search, which goes through everything you have
    else if (S.view === "explore") { if (!S.query) return []; }
    if (S.view.startsWith("feed:") && S.ptab !== "posts") list = S.ptab === "videos" ? list.filter(isVideo) : [];
    // Read posts leave the timeline at the next refresh or launch (until then they stay where they are)
    if (S.settings.unreadOnly && !KEEPS_READ.test(S.view) && S.view !== "podcasts") list = list.filter(i => !i.read || S.keep.has(i.key) || (i.key === S.current && document.body.classList.contains("reading")));
    if (S.query) {
      const q = S.query.toLowerCase();
      list = list.filter(i => i.title.toLowerCase().includes(q) || Parse.plain(i.html).toLowerCase().includes(q) || (i.author || "").toLowerCase().includes(q) ||
        (i.note || "").toLowerCase().includes(q) || (i.tags || []).some(t => t.includes(q.replace(/^#/, ""))));
    }
    if (S.view === "later") return list.sort((a, b) => (b.laterAt || 0) - (a.laterAt || 0));
    if (S.view === "today") return digestOrder(list);
    if (S.view.startsWith("feed:") || S.view === "notes" || S.view === "explore") return list.sort((a, b) => b.date - a.date);
    // Priority accounts: their new posts first (a post stays where it is once read, until the next refresh)
    const prio = new Set(S.feeds.filter(f => f.priority).map(f => f.id));
    if (!prio.size || S.view === "podcasts" || S.view === "starred") return list.sort((a, b) => b.date - a.date);
    const up = (i) => prio.has(i.feedId) && (!i.read || S.keep.has(i.key)) ? 1 : 0;
    return list.sort((a, b) => (up(b) - up(a)) || (b.date - a.date));
  }

  const isVideo = (it) => !!it.video && !it.video.audio;
  // Short social posts (X, Mastodon…): no real title, the text is the post (its title just repeats its start)
  function isMicro(it, f, text) {
    if (f && f.x) return true;
    text = text != null ? text : Parse.plain(it.html, 600);
    const lead = (it.title || "").replace(/…$/, "");
    return !!text && lead.length > 20 && text.startsWith(lead.slice(0, 40));
  }
  const groupOnlyFeeds = () => new Set(S.feeds.filter(f => f.groupOnly && f.group).map(f => f.id));
  const podFeeds = () => new Map(S.feeds.filter(f => f.podcast).map(f => [f.id, f]));
  // A podcast channel's video long enough to be an episode (lengths come from the YouTube API)
  const isLiveNow = (it) => !!it.video && it.video.kind === "youtube" && it.ytState === "live";
  const isPodItem = (it, f) => isEpisode(it, f) || isLiveNow(it);
  const isEpisode = (it, f) => !!it.video && it.video.kind === "youtube" && !it.ytLive && it.ytDur >= (f.podMin || 60) * 60;
  const hiddenShort = (it) => S.settings.hideShorts && it.video && it.video.short;

  let drawing = 0;
  function renderList(keepScroll) {
    if (S.view === "music") return;   // the Music tab draws itself (music.js)
    // A page with a box to type in isn't redrawn under your fingers
    const typing = document.activeElement;
    if (keepScroll && typing && typing.tagName === "INPUT" && $("top").contains(typing)) return;
    const ul = $("items");
    const top = keepScroll ? $("timeline").scrollTop : 0;
    const v = viewCards();
    S.shown = v.list.map(i => i.key); S.cards = v.cards; S.leads = v.lead;
    S.rendered = 0;
    const turn = ++drawing;
    readObserver.disconnect();
    ul.textContent = "";
    renderTop();
    renderBar();
    $("unread-btn").setAttribute("aria-pressed", S.settings.unreadOnly);
    $("unread-btn").title = S.settings.unreadOnly ? "Read posts hidden after a refresh: show them" : "Showing read posts: hide them";
    renderMore(top ? PAGE : FIRST);
    const rest = () => { if (turn !== drawing || S.view === "music" || S.rendered >= Math.min(PAGE, S.shown.length)) return; renderMore(FIRST); afterPaint(rest); };
    if (!top) afterPaint(rest);
    const empty = $("empty");
    empty.hidden = S.shown.length > 0 || (!!PAGES[S.view] && !S.query) || (S.view.startsWith("feed:") && S.ptab === "pics");
    if (!empty.hidden) {
      empty.textContent = !S.feeds.length ? "" : S.query ? "No posts match “" + S.query + "”." : S.view.startsWith("group:") && !groupFeeds(S.view.slice(6)).length ? "This group is empty." : S.view === "podcasts" ? podEmpty() : S.view === "notes" ? "Nothing here yet. In an open post, select some text and tap Highlight. ⋯ on a post adds a note." : S.view.startsWith("feed:") ? (S.ptab === "videos" ? "No videos from this account yet." : "No posts from this account yet.") : S.view === "starred" ? (S.starTag ? "No starred posts tagged #" + S.starTag + "." : "Star posts to keep them here.") : S.view === "later" ? "Tap the bookmark on a post to save it here for later." : S.view === "today" && !S.settings.unreadOnly ? "Nothing posted in the last 24 hours." : S.view.startsWith("smart:") ? "Nothing matches “" + ((smartById(S.view.slice(6)) || {}).q || "") + "” yet." : S.view === "videos" ? "Videos from YouTube channels and video feeds show up here. Follow a YouTube channel with the + button (paste its youtube.com/@name address)." : S.settings.unreadOnly ? "You're all caught up." : "No posts yet.";
      if (S.view === "podcasts" && !podFeeds().size) {
        const b = el("button", "btn primary", "Follow a channel as a podcast");
        b.onclick = openAddDialog;
        const row = el("div", "actions center");
        row.append(b);
        empty.append(row);
      } else if (S.feeds.length && S.settings.unreadOnly && !S.query && S.view !== "starred" && S.view !== "later") {
        empty.append(el("p", "hint", "Pull down to check for new posts."));
      }
      if (!S.feeds.length) {
        empty.append(el("h3", null, "Welcome to BT Feeder"), el("p", null, "Follow your favourite sites in one place. Everything stays on this device."));
        const add = el("button", "btn primary", "Follow your first feed");
        add.onclick = openAddDialog;
        const imp = el("button", "btn", "Import OPML");
        imp.onclick = () => $("import-file").click();
        const row = el("div", "actions center");
        row.append(imp, add);
        empty.append(row);
      }
    }
    $("timeline").scrollTop = top;
    warmWords();
  }

  // ---------- The top bar and the tabs under it ----------

  const wide = matchMedia("(min-width: 760px)");
  const isHome = (v) => v === "all" || v.startsWith("group:");
  const isRoot = (v) => isHome(v) || v === "explore" || v === "podcasts" || v === "music" || v === "you";
  const viewFeed = () => S.view.startsWith("feed:") ? feedById(S.view.slice(5)) : null;
  function viewName(v) {
    if (v.startsWith("group:")) return wide.matches ? v.slice(6) : "BT Feeder";
    if (v.startsWith("smart:")) return (smartById(v.slice(6)) || {}).name || "Saved search";
    if (v.startsWith("feed:")) return wide.matches ? (viewFeed() || {}).title || "" : "";
    if (v.startsWith("who:")) return "Who else posted";
    return { all: wide.matches ? "Home" : "BT Feeder", explore: "Explore", podcasts: "Listen", music: "Listen", you: "You", starred: "Starred", later: "Read later", notes: "Highlights and notes",
      today: "Today", groups: "Groups", accounts: "Accounts", videos: "Videos" }[v] || "";
  }

  function renderBar() {
    const v = S.view, f = viewFeed(), home = isHome(v), page = !!PAGES[v];
    $("view-title").textContent = viewName(v);
    $("view-back").hidden = isRoot(v);
    $("search-btn").hidden = page || !!f || v.startsWith("who:");
    $("search-btn").classList.toggle("onphone", !home);
    $("unread-btn").hidden = page || KEEPS_READ.test(v);
    $("clear-btn").hidden = page;
    $("settings-top").classList.toggle("onphone", v === "you");
    $("add-top").hidden = !(home || v === "podcasts" || v === "accounts" || v === "explore");
    $("view-more").hidden = !f;
    const bell = $("alerts-top"), on = !!f && !!f.notify;
    bell.hidden = !home && !f;
    bell.title = f ? (on ? "Turn off alerts from " : "Alert me when this account posts: ") + f.title : "Alerts";
    bell.setAttribute("aria-label", bell.title);
    if (f) bell.setAttribute("aria-pressed", on); else bell.removeAttribute("aria-pressed");
    $("tab-clear").disabled = page;

    // Home: a tab for everything and one per group. Listen: podcasts and music.
    const row = $("viewtabs");
    if (v === "podcasts") listenTabs(row);
    else if (home) {
      const c = counts(), mine = tabGroups();
      const names = v === "all" || mine.includes(v.slice(6)) ? mine : [...mine, v.slice(6)];
      row.setAttribute("aria-label", "Groups");
      tabRow(row, [["all", "All"], ...names.map(g => ["group:" + g, g, !!c.groups[g]])], v);
      row.hidden = !names.length;
    } else row.hidden = true;
    $("list").classList.toggle("plainbar", row.hidden && !f);
  }

  function tabRow(row, tabs, cur) {
    const was = row.scrollLeft, before = row.dataset.cur;
    row.textContent = "";
    for (const [view, label, fresh] of tabs) {
      const b = el("button", fresh ? "new" : "", label);
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", view === cur);
      b.dataset.view = view;
      row.append(b);
    }
    row.scrollLeft = was;
    row.dataset.cur = cur;
    const on = row.querySelector('[aria-selected="true"]');
    if (on && before !== cur) row.scrollLeft = on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
  }
  function listenTabs(row) {
    row.hidden = false;
    row.setAttribute("aria-label", "Listen");
    tabRow(row, [["podcasts", "Podcasts"], ["music", "Music"]], S.view);
  }
  for (const id of ["viewtabs", "m-viewtabs"]) $(id).addEventListener("click", (e) => {
    const b = e.target.closest("[data-view]");
    if (b && b.dataset.view !== S.view) selectView(b.dataset.view);
    else if (b && S.view !== "music") $("timeline").scrollTo({ top: 0, behavior: "smooth" });
  });
  wide.addEventListener("change", () => { if (S.view !== "music") renderBar(); });

  // Above the posts: an account's profile, the Today digest, tags in Starred, what's up next in Podcasts; Explore,
  // You, Groups and Accounts are made of this alone
  function renderTop() {
    const top = $("top");
    top.textContent = "";
    const search = S.view === "explore" || !!S.query || $("search-btn").getAttribute("aria-pressed") === "true";
    $("search-box").hidden = !search;
    $("search").placeholder = S.view === "explore" ? "Search posts and accounts" : "Search " + (S.view === "podcasts" ? "episodes" : "posts");
    const f = viewFeed();
    if (f) {
      if (!S.query) profile(top, f);
      return;
    }
    if (S.query && S.view === "explore") {
      const q = S.query.toLowerCase().replace(/^@/, "");
      const found = S.feeds.filter(x => x.title.toLowerCase().includes(q) || (x.x || "").toLowerCase().includes(q) || host(x.siteUrl || x.url).includes(q)).slice(0, 6);
      if (found.length) { const c = counts(); top.append(el("h2", "psect", "Accounts")); for (const x of found) top.append(accountRow(x, c)); if (S.shown.length) top.append(el("h2", "psect", "Posts")); }
    }
    if (S.query) {
      const save = el("button", "btn savesearch", "Save this search");
      save.type = "button";
      save.onclick = () => saveSearch(S.query);
      if (S.shown.length) { const b = el("div", "pblock"); b.append(save); top.append(b); }
      return;
    }
    if (PAGES[S.view]) return PAGES[S.view](top);
    if (S.view === "today") return top.append(digestSummary());
    if (S.view === "starred") return starTagChips(top);
    if (S.view === "podcasts") { upNextStrip(top); faces(top, S.feeds.filter(x => x.podcast), true); }
  }

  // Accounts as a row of pictures, the ones with new posts first
  function faces(box, pool, add) {
    const c = counts(), latest = {};
    for (const it of S.items.values()) if (!latest[it.feedId] || it.date > latest[it.feedId]) latest[it.feedId] = it.date;
    const row = el("div", "stories inpage");
    if (add) {
      const b = el("button", "story add");
      b.type = "button";
      b.append(el("span", "ring", "+"), el("span", "sname", "Follow"));
      b.onclick = openAddDialog;
      row.append(b);
    }
    for (const f of [...pool].sort((a, b) => (!!c.feeds[b.id] - !!c.feeds[a.id]) || ((latest[b.id] || 0) - (latest[a.id] || 0)))) {
      const b = el("button", "story" + (c.feeds[f.id] ? " new" : ""));
      b.type = "button";
      b.dataset.view = "feed:" + f.id;
      b.title = f.title + (c.feeds[f.id] ? " · " + c.feeds[f.id] + " unread" : "");
      const ring = el("span", "ring");
      ring.append(avatar(f));
      b.append(ring, el("span", "sname", f.title));
      row.append(b);
    }
    if (row.children.length) box.append(row);
  }

  // ---------- An account's page ----------

  const bios = new Map();      // accounts whose bio is being fetched
  function profile(top, f) {
    const c = counts(), mine = S.items.of(f.id);
    const box = el("div", "profile"), head = el("div", "pftop");
    const edit = el("button", "btn following", "Following");
    edit.type = "button";
    edit.title = "Edit, filter or unfollow";
    edit.onclick = () => openFeedDialog(f);
    head.append(avatar(f, "big"), edit);
    const link = el("a", "plink", f.x ? "@" + f.x : host(f.siteUrl || f.url));
    link.href = f.siteUrl || f.url; link.target = "_blank"; link.rel = "noopener noreferrer";
    box.append(head, el("h2", null, f.title), link);

    const about = el("div"), nums = el("div", "pcounts");
    // 18.2K, 86.5M: long counts in short (they come as "86,543,210")
    const short = (n) => { const x = +String(n).replace(/[,.\s]/g, ""); return x >= 10000 ? x.toLocaleString("en", { notation: "compact", maximumFractionDigits: 1 }) : String(n); };
    const stat = (n, label) => { const s = el("span"); s.append(el("b", null, short(n)), " " + label); return s; };
    const draw = (bio) => {
      about.textContent = ""; nums.textContent = "";
      if (bio && bio.bio) { const p = el("p", "pbio"); linkify(p, bio.bio, { x: f.x }); about.append(p); }
      nums.append(bio && bio.posts ? stat(bio.posts, "posts") : stat(mine.length, mine.length === 1 ? "post" : "posts"));
      if (bio && bio.followers) nums.append(stat(bio.followers, "followers"));
    };
    const had = f.x && XB.get(f.x.toLowerCase());
    draw(had && !had.failed ? had : null);
    if (f.x && !had && !bios.has(f.x)) bios.set(f.x, xBio(f.x).catch(() => null).finally(() => bios.delete(f.x)));
    if (f.x && bios.has(f.x)) bios.get(f.x).then(b => { if (b && !b.failed && about.isConnected) draw(b); });
    box.append(about, nums);

    const facts = [c.feeds[f.id] ? c.feeds[f.id] + " new" : "", f.group ? "In " + f.group : "", f.priority ? "Priority" : "", hasFilters(f) ? "Filtered" + (c.hidden[f.id] ? ": " + c.hidden[f.id] + " hidden" : "") : "",
      f.error ? "Last refresh failed" : "", f.viaDiscord ? "Nitter down: posts from Discord" : ""].filter(Boolean);
    if (facts.length) box.append(el("p", "pstats", facts.join(" · ")));
    if (f.snoozeUntil > Date.now()) {
      const z = el("p", "pstats snoozed", "Hidden from your timelines until " + new Date(f.snoozeUntil).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) + ". ");
      const wake = el("button", "tlink", "Show again");
      wake.type = "button";
      wake.onclick = () => hideFor(f, 0);
      z.append(wake);
      box.append(z);
    }
    top.append(box);

    const pics = mine.some(i => i.image && !i.video), vids = mine.some(isVideo);
    if (!pics && S.ptab === "pics" || !vids && S.ptab === "videos") S.ptab = "posts";
    if (pics || vids) {
      const tabs = el("div", "tabrow fill");
      tabs.setAttribute("role", "tablist");
      tabs.setAttribute("aria-label", "What to show");
      for (const [k, label] of [["posts", "Posts"], pics && ["pics", "Pictures"], vids && ["videos", "Videos"]].filter(Boolean)) {
        const b = el("button", "", label);
        b.type = "button";
        b.dataset.ptab = k;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", S.ptab === k);
        b.onclick = () => {
          if (S.ptab === k) return;
          const tl = $("timeline"), under = box.getBoundingClientRect().bottom - tl.getBoundingClientRect().top + tl.scrollTop, at = Math.min(tl.scrollTop, under);
          S.ptab = k;
          renderList(true);
          tl.scrollTop = at;
        };
        tabs.append(b);
      }
      top.append(tabs);
    }
    if (S.ptab === "pics") picGrid(top, mine);
  }

  // Every picture of an account; tapping one opens its post
  function picGrid(top, posts) {
    const hide = hider(), all = [];
    for (const it of posts.filter(i => !hide(i) && !isVideo(i)).sort((a, b) => b.date - a.date)) {
      for (const src of gallery(it)) all.push([it, src]);
    }
    const grid = el("div", "picgrid");
    for (const [it, src] of all.slice(0, 300)) {
      const b = el("button");
      b.type = "button";
      b.setAttribute("aria-label", it.title || "Open the post");
      const img = el("img");
      img.src = src; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
      img.onerror = () => b.remove();
      b.append(img);
      b.onclick = () => openArticle(it.key);
      grid.append(b);
    }
    top.append(grid);
  }

  // ⋯ on an account's page
  function feedMenu(f) {
    const like = likeThis(f), away = f.snoozeUntil > Date.now();
    menu(f.title, "", [
      { icon: "search", label: "Search these posts", fn: () => setTimeout(() => showSearch(true), 80) },
      { icon: "edit", label: "Edit and filter", hint: hasFilters(f) ? "Filtered" : "", fn: () => setTimeout(() => openFeedDialog(f), 0) },
      away ? { icon: "moon", label: "Show in your timelines again", fn: () => hideFor(f, 0) } : { icon: "moon", label: "Hide this account for a while", fn: () => setTimeout(() => hideMenu(f), 0) },
      like ? { icon: "people", label: "Feeds like this", fn: () => setTimeout(() => menu("Feeds like " + f.title, "", [{ node: like }]), 0) } : null,
      { icon: "open", label: f.x ? "Open on X" : "Open the website", fn: () => window.open(f.siteUrl || f.url, "_blank", "noopener") },
      { sep: true },
      { icon: "out", label: "Unfollow", danger: true, fn: () => setTimeout(() => unfollow(f), 0) }
    ]);
  }
  async function unfollow(f) {
    const r = await ask({ title: "Unsubscribe from " + f.title + "?", text: "Its saved posts (including starred ones) will be removed.", ok: "Unsubscribe", danger: true });
    if (r.action !== "ok") return;
    $("feed-dialog").close();
    await removeFeed(f.id);
    toast("Unsubscribed from " + f.title);
  }

  // Hide an account for a while: its posts stay on its own page, and come back to the timelines by themselves
  function hideFor(f, days) {
    snoozeFor(f, days);
    saveFeeds(); renderFeeds(); renderList(true);
    toast(days ? f.title + " is hidden for " + (days === 1 ? "a day" : days === 7 ? "a week" : days === 30 ? "a month" : days + " days") : f.title + " is back in your timelines", days ? "Undo" : "", days ? () => hideFor(f, 0) : null);
  }
  function hideMenu(f) {
    menu("Hide " + f.title, "Its posts stay on its own page and come back to your timelines by themselves.", [[1, "For a day"], [3, "For 3 days"], [7, "For a week"], [30, "For a month"]].map(([d, label]) => ({ label, fn: () => hideFor(f, d) })));
  }

  // ---------- Explore, You, Groups and Accounts: pages made of rows ----------

  // One row: { icon | face, label, sub, value, fresh (a count in blue), view | fn }
  function pageRow(o) {
    const b = el("button", "prow" + (o.cls ? " " + o.cls : ""));
    b.type = "button";
    if (o.face) b.append(o.face);
    else if (o.icon) b.insertAdjacentHTML("beforeend", ICONS[o.icon]);
    const t = el("span", "ptxt");
    t.append(el("b", null, o.label));
    if (o.sub) t.append(el("small", null, o.sub));
    b.append(t);
    if (o.value != null && o.value !== "") b.append(el("span", "pval", String(o.value)));
    if (o.fresh) b.append(el("span", "pnew", o.fresh > 99 ? "99+" : String(o.fresh)));
    if (!o.fresh && o.go !== false) b.insertAdjacentHTML("beforeend", ICONS.fwd);
    if (o.view) b.dataset.view = o.view; else b.onclick = o.fn;
    return b;
  }

  function explorePage(top) {
    const c = counts(), home = S.feeds.filter(f => !f.podcast && !(f.snoozeUntil > Date.now()));
    top.append(pageRow({ icon: "sun", label: "Today", sub: "The last 24 hours, in short", fresh: c.today, view: "today" }));
    const fresh = home.filter(f => c.feeds[f.id]);
    if (fresh.length) { top.append(el("h2", "psect", "New posts from")); faces(top, fresh); }
    const smart = smartList();
    if (smart.length) {
      top.append(el("h2", "psect", "Saved searches"));
      for (const x of smart) {
        const row = el("div", "prow two"), edit = el("button", "icon");
        edit.type = "button";
        edit.title = "Edit or remove " + x.name;
        edit.setAttribute("aria-label", edit.title);
        edit.innerHTML = ICONS.more;
        edit.onclick = () => editSmart(x);
        row.append(pageRow({ icon: "search", label: x.name, sub: x.q !== x.name ? x.q : "", fresh: c.smart[x.id], go: false, view: "smart:" + x.id }), edit);
        top.append(row);
      }
    }
    top.append(el("h2", "psect", "Accounts to follow"));
    const box = el("div", "pblock suggest");
    suggestInto(box);
    top.append(box);
  }

  function youPage(top) {
    const c = counts(), acc = $("account-btn"), theme = { light: "Light", dark: "Dark" }[S.settings.theme] || "Automatic";
    if (!acc.hidden) {
      const face = el("span", "youface");
      face.innerHTML = ICONS.person;
      top.append(pageRow({ cls: "me", face, label: acc.querySelector(".acc-label").textContent, sub: acc.querySelector(".acc-sub").textContent, fn: () => acc.click() }));
    }
    top.append(
      pageRow({ icon: "star", label: "Starred", value: c.starred || "", view: "starred" }),
      pageRow({ icon: "later", label: "Read later", value: c.later || "", view: "later" }),
      pageRow({ icon: "pen", label: "Highlights and notes", value: c.notes || "", view: "notes" }),
      pageRow({ icon: "grid", label: "Groups", value: groupNames().length || "", view: "groups" }),
      pageRow({ icon: "people", label: "Accounts you follow", value: S.feeds.length || "", view: "accounts" }),
      pageRow({ icon: S.settings.theme === "dark" ? "moon" : "sun", label: "Look", value: theme, fn: () => menu("Look", "", [["light", "Light"], ["dark", "Dark"], ["system", "Automatic"]].map(([k, label]) => ({
        icon: k === "light" ? "sun" : k === "dark" ? "moon" : "refresh", label, hint: (S.settings.theme || "system") === k ? "On" : k === "system" ? "Follows your device" : "", fn: () => { S.settings.theme = k; applyTheme(); saveSettings(); renderList(true); } }))) }),
      pageRow({ icon: "edit", label: "Settings", fn: openSettings }));
  }

  function groupsPage(top) {
    const names = groupNames(), c = counts(), shown = tabGroups();
    if (!names.length) {
      top.append(el("div", "empty", "Groups put accounts that belong together in one tab on Home. Open an account, tap Following and give it a group."));
      return;
    }
    top.append(pageRow({ icon: "edit", label: "Tabs on Home", sub: "Which groups get one", value: shown.length + " of " + names.length, fn: openGroupsDialog }));
    for (const g of names) {
      const row = el("div", "prow two"), edit = el("button", "icon"), n = groupFeeds(g).length;
      edit.type = "button";
      edit.title = "Rename or remove " + g;
      edit.setAttribute("aria-label", edit.title);
      edit.innerHTML = ICONS.pen;
      edit.onclick = () => renameGroup(g);
      row.append(pageRow({ label: g, sub: n + " account" + (n === 1 ? "" : "s") + (shown.includes(g) ? "" : " · no tab on Home"), fresh: c.groups[g], go: false, view: "group:" + g }), edit);
      top.append(row);
    }
  }

  const accountRow = (f, c) => pageRow({ face: avatar(f), label: f.title, sub: [f.x ? "@" + f.x : host(f.siteUrl || f.url), f.group, f.error ? "last refresh failed" : ""].filter(Boolean).join(" · "), fresh: c.feeds[f.id], view: "feed:" + f.id });
  function accountsPage(top) {
    if (!S.feeds.length) { top.append(el("div", "empty", "You don't follow anyone yet. Tap + to start.")); return; }
    const c = counts(), box = el("div", "pfilter"), q = el("input"), rows = el("div");
    q.type = "search"; q.placeholder = "Find an account"; q.setAttribute("aria-label", "Find an account");
    box.append(q);
    for (const f of S.feeds) rows.append(accountRow(f, c));
    q.oninput = () => { const w = q.value.trim().toLowerCase(); for (const r of rows.children) r.hidden = !!w && !r.textContent.toLowerCase().includes(w); };
    top.append(box, rows);
  }

  function renderMore(n = PAGE) {
    const ul = $("items");
    const old = ul.querySelector(".sentinel");
    if (old) old.remove();
    const frag = document.createDocumentFragment();
    const end = Math.min(S.shown.length, S.rendered + n);
    for (let i = S.rendered; i < end; i++) {
      const it = S.items.get(S.shown[i]);
      if (S.view === "today") { const sec = digestSection(it), prev = i ? digestSection(S.items.get(S.shown[i - 1])) : null; if (sec !== prev) frag.append(el("li", "dayhead", sec)); }
      const li = S.view === "podcasts" ? podRow(it) : itemRow(it);
      if (S.view !== "podcasts") readObserver.observe(li);
      frag.append(li);
    }
    if (S.view !== "podcasts") queueOg(S.shown.slice(S.rendered, end).map(k => S.items.get(k)));
    S.rendered = end;
    if (end < S.shown.length) {
      const s = el("li", "sentinel");
      frag.append(s);
      moreObserver.observe(s);
    }
    ul.append(frag);
  }

  const moreObserver = new IntersectionObserver((entries) => {
    if (entries.some(e => e.isIntersecting)) { moreObserver.disconnect(); renderMore(); }
  }, { rootMargin: "600px" });

  const svgIcon = (inner) => '<svg viewBox="0 0 24 24" aria-hidden="true">' + inner + "</svg>";
  const ICONS = {
    star: svgIcon('<path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z"/>'),
    share: svgIcon('<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 13v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6"/>'),
    open: svgIcon('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
    read: svgIcon('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'),
    later: svgIcon('<path d="M7 3.5h10a1 1 0 0 1 1 1V20l-6-4-6 4V4.5a1 1 0 0 1 1-1z"/>'),
    more: svgIcon('<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>'),
    repost: svgIcon('<path d="M7 8.5h10v7M4.5 11 7 8l2.5 3M17 15.5H7M14.5 13l2.5 3 2.5-3"/>'),
    play: svgIcon('<path d="M7.5 4.8v14.4a.8.8 0 0 0 1.2.7l11.3-7.2a.8.8 0 0 0 0-1.4L8.7 4.1a.8.8 0 0 0-1.2.7z"/>'),
    speak: svgIcon('<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
    globe: svgIcon('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.5c-2.6-2.4-3.8-5.2-3.8-8.5s1.2-6.1 3.8-8.5z"/>'),
    text: svgIcon('<path d="M5 5.5h14M5 10h14M5 14.5h14M5 19h8"/>'),
    size: svgIcon('<path d="M3 18.5 8 6l5 12.5M4.7 14.5h6.6M14.5 18.5l3-7.5 3 7.5M15.6 16h3.8"/>'),
    pen: svgIcon('<path d="m4.5 19.5 1-4.2L16.3 4.5a1.6 1.6 0 0 1 2.3 0l.9.9a1.6 1.6 0 0 1 0 2.3L8.7 18.5z"/>'),
    compare: svgIcon('<rect x="3.5" y="5" width="7.5" height="14" rx="1"/><rect x="13" y="5" width="7.5" height="14" rx="1"/>'),
    bell: svgIcon('<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>'),
    moon: svgIcon('<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>'),
    sun: svgIcon('<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>'),
    grid: svgIcon('<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>'),
    people: svgIcon('<circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 19.5c.8-3.3 3.4-5 6.5-5s5.7 1.7 6.5 5"/><path d="M15.5 5.2a3.5 3.5 0 0 1 0 6.6M18 14.8c1.8.7 3 2.3 3.5 4.7"/>'),
    person: svgIcon('<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1-3.8 4-5.8 7.5-5.8s6.5 2 7.5 5.8"/>'),
    search: svgIcon('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>'),
    edit: svgIcon('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    flag: svgIcon('<path d="M6 21V4.5c4-2 7 2 12 0v9c-5 2-8-2-12 0"/>'),
    refresh: svgIcon('<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>'),
    out: svgIcon('<circle cx="10" cy="8.5" r="3.5"/><path d="M3.5 19.5c.8-3.3 3.4-5 6.5-5 1.6 0 3 .4 4.2 1.2M15.5 15.5l5 5M20.5 15.5l-5 5"/>'),
    fwd: '<svg class="go" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>'
  };

  function actionBtn(cls, icon, label) {
    const b = el("button", "pact " + cls);
    b.type = "button";
    b.innerHTML = ICONS[icon];
    b.title = label;
    b.setAttribute("aria-label", label);
    return b;
  }

  // A post in the timeline: the account's picture on the left; beside it who and when, the text, pictures or video,
  // and star, read later, share and ⋯ (everything else, see postMenu). A thin line between posts, no boxes.
  function itemRow(it) {
    const f = feedById(it.feedId) || { title: "", url: "" };
    const unread = cardUnread(it.key);
    const li = el("li", "post" + (unread ? " unread" : "") + (it.star ? " starred" : "") + (S.current && it.key === cardKey(S.current) ? " active" : "") + (it.video ? " media" : "") + (isVideo(it) ? " video" : ""));
    li.dataset.key = it.key;
    li.tabIndex = 0;
    if (f.x && isRepost(it)) li.append(repostLine(f));

    // A comment on a post: that post, then the comment, joined by a line (just "Replying to" until the post is found)
    const talk = talkOf(it, f);
    let end = null;
    if (talk && talk.steps) end = drawTalk(li, it, f, talk);
    else {
      const step = stepEl({ ...headOf(it, f), dot: true });
      end = step.lastChild;
      if (talk) end.append(answerLine(talk));
      postBody(end, it, f);
      li.append(step);
    }
    if (hasNotes(it)) end.append(noteEl(it));

    const acts = el("div", "pactions");
    const star = actionBtn("star", "star", it.star ? "Unstar" : "Star");
    star.setAttribute("aria-pressed", it.star);
    const later = actionBtn("later", "later", it.later ? "Remove from Read later" : "Read later");
    later.setAttribute("aria-pressed", !!it.later);
    acts.append(star, later, actionBtn("share", "share", "Share"), el("span", "grow"), actionBtn("more", "more", "More"));
    end.append(acts);
    return li;
  }

  function repostLine(f) {
    const row = el("div", "repost");
    row.innerHTML = ICONS.repost;
    row.append(el("span", null, f.title + " reposted"));
    return row;
  }

  // Who wrote a post, for its first line: a repost shows the original account
  function headOf(it, f) {
    const rp = f.x && isRepost(it) ? repostOf(it) : "";
    const prof = rp ? xProfile(rp) : null;
    return {
      feed: rp ? repostFeed(rp, prof) : f,
      name: rp ? (prof && prof.name ? prof.name : "@" + rp) : f.title,
      handle: rp ? "@" + rp : f.x ? "@" + f.x : it.author && it.author !== f.title ? it.author : host(f.siteUrl || f.url),
      xh: rp || f.x || "", view: rp || f.x ? "" : "feed:" + f.id, date: it.date,
      prio: f.priority && S.view !== "feed:" + f.id
    };
  }

  // One post of a row: the picture (a line runs down from it to the next one), and its first line; the rest goes into
  // the last child. o: { cls, small, feed, name, handle, xh | view, verb, date, prio, star, dot }
  function stepEl(o) {
    const step = el("div", "step" + (o.cls ? " " + o.cls : ""));
    const rail = el("div", "rail");
    const face = avatar(o.feed, o.small ? "small" : "");
    const body = el("div", "sbody"), head = el("div", "shead");
    const name = el("button", "pname", o.name);
    name.type = "button";
    for (const n of [face, name]) { if (o.xh) n.dataset.xh = o.xh; else if (o.view) n.dataset.view = o.view; }
    rail.append(face);
    head.append(name);
    if (o.verb) head.append(el("span", "verb", o.verb));
    else if (o.handle && o.handle !== o.name) head.append(el("span", "handle", o.handle));
    if (o.date) {
      const time = el("time", null, ago(o.date));
      time.dateTime = new Date(o.date).toISOString();
      time.title = new Date(o.date).toLocaleString();
      head.append(time);
    }
    if (o.prio) head.append(el("span", "prio", "Priority"));
    if (o.star) { const st = el("span", "pstar"); st.innerHTML = ICONS.star; st.title = "Starred"; head.append(st); }
    if (o.dot) head.append(el("span", "udot"));
    body.append(head);
    step.append(rail, body);
    return step;
  }

  // A post's text, poll, pictures or video, and the post it quotes
  function postBody(li, it, f) {
    // Short posts (X, Mastodon…) repeat their text as the title: show the text once
    const text = Parse.plain(it.html, 600);
    const micro = isMicro(it, f, text);
    if (micro) {
      const p = el("p", "ptext full");
      p.append(text ? richText(it, f, 600, true) : it.title);
      li.append(p);
    } else {
      li.append(el("h3", "ptitle", it.title));
      const snip = Parse.plain(it.html, 280);
      // The text under a post's title only when previews are on (off by default); opening the post shows it all
      if (S.settings.previews && snip && snip !== it.title && !isVideo(it)) { const p = el("p", "ptext"); p.append(richText(it, f, 280, false)); li.append(p); }
    }

    const xr = !it.poll && f.x ? XR.get(xPostId(it)) : null;
    if (it.poll || (xr && xr.poll)) li.append(pollEl(it.poll || xr.poll));

    // "Text only" feeds: no pictures or videos in the timeline
    const textOnly = !!(f.filters && f.filters.textOnly);
    const pics = it.video || textOnly ? [] : gallery(it);
    if (pics.length) li.append(galleryEl(pics));
    else if (!textOnly && (it.image || it.video)) {
      const box = el("div", "pmedia" + (it.video && it.video.short ? " short" : "") + (it.video ? (it.video.audio ? " audio" : " playable") : ""));
      if (it.image && !(it.video && it.video.audio)) {
        const img = el("img");
        img.alt = "";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.src = it.image;
        img.onerror = () => { img.remove(); if (!it.video) box.remove(); };
        box.append(img);
      }
      if (it.video) {
        box.append(playBadge());
        if (it.video.audio) box.append(el("span", "alabel", it.pos > 5 && !it.watched ? "Resume episode" : "Play episode"));
        if (it.video.ytOnly) box.append(el("span", "badge yt", "Plays on YouTube"));
        else if (it.watched) box.append(el("span", "badge", "Watched"));
        else if (it.ytDur && !it.video.audio) box.append(el("span", "badge", hms(it.ytDur)));
        if (!it.video.ytOnly && !it.watched && it.pos > 5 && it.dur) {
          const bar = el("span", "progress"), fill = el("i");
          fill.style.width = Math.min(100, it.pos / it.dur * 100) + "%";
          bar.append(fill); box.append(bar);
        }
      }
      li.append(box);
    }

    if (it.quote) li.append(quoteStrip(it, textOnly));
  }

  const playBadge = () => { const p = el("span", "play"); p.innerHTML = ICONS.play; return p; };

  // ---------- A post and the comments on it, as one row ----------
  const sameHandle = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const openTalks = new Set();   // long conversations opened with "Show N more"

  // The account behind an X post in the list (for a repost, the one that wrote it)
  function authorOf(it, f) {
    if (!isRepost(it)) return { handle: f.x, name: f.title, feed: f };
    const h = repostOf(it), prof = xProfile(h);
    return { handle: h, name: prof && prof.name ? prof.name : "@" + h, feed: repostFeed(h, prof) };
  }

  // The post a comment answers, for showing above it: the saved copy when you have it, else what the lookup found.
  // null when it isn't known (yet), can't be read, or is by an account you blocked or has a muted word.
  function answeredPost(it, f) {
    const id = xPostId(it), who = isRepost(it) ? repostOf(it) : f.x;
    let mine = it.re ? savedPost(replyTo(it), it.re, it.feedId) : null, p = null;
    if (!mine) {
      const r = xReply(id, who, "parent");
      p = r && r.parent;
      if (!p || p.unavailable || !p.handle) return null;
      mine = savedPost(p.handle, p.id, it.feedId);
    }
    if (mine) {
      const a = authorOf(mine, feedById(mine.feedId) || f);
      p = { handle: a.handle, name: a.name, feed: a.feed, id: xPostId(mine), date: mine.date, html: mine.html, image: mine.image, video: !!mine.video, key: mine.key };
    } else {
      const prof = xFollowed(p.handle) || xProfile(p.handle);
      p = { ...p, name: p.name || (prof && (prof.title || prof.name)) || "@" + p.handle };
      p.feed = repostFeed(p.handle, { name: p.name, icon: prof && prof.icon });
    }
    if ((S.settings.xBlocked || []).some(h => sameHandle(h, p.handle))) return null;
    const muted = words(S.settings.mutedWords), t = muted.length ? (p.name + " " + Parse.plain(p.html)).toLowerCase() : "";
    return muted.some(w => t.includes(w)) ? null : p;
  }

  // What a card shows besides a single post: { parts: its posts, oldest first, above: the post the first one answers,
  // op: who wrote the post it's all about, answers: whether that post isn't ours to show, steps: whether there's more
  // than one post to show }. null for a post that isn't part of a conversation.
  function talkOf(it, f) {
    if (!f.x) return null;
    const seen = new Set();
    const parts = cardItems(it.key).filter(i => { const id = xPostId(i); return !seen.has(id) && seen.add(id); });
    if (!parts.length) parts.push(it);
    const first = parts[0], ff = feedById(first.feedId) || f;
    const known = XR.get(xPostId(first));
    // A reply says so in its title; a repost might be one too, which the feed doesn't tell (looked up)
    if (isRepost(first)) xReply(xPostId(first), repostOf(first));
    const to = replyTo(first) || (known && known.to) || "";
    const isAnswer = !!to || !!first.re;
    if (!isAnswer && parts.length < 2) return null;
    const above = isAnswer ? answeredPost(first, ff) : null;
    const authors = parts.map(i => authorOf(i, feedById(i.feedId) || f));
    const op = above ? above.handle : isAnswer ? to : authors[0].handle;
    return { parts, authors, above, op, answers: isAnswer && !above, steps: !!above || parts.length > 1 };
  }

  // The post it answers isn't shown (not found yet, can't be read, or by someone you blocked): at least say whose it is
  function answerLine(t) {
    const row = el("div", "answering");
    if (sameHandle(t.op, t.authors[0].handle)) { row.textContent = "Adding to their own post"; return row; }
    const a = el("a", null, "@" + t.op);
    a.href = "https://x.com/" + t.op; a.target = "_blank"; a.rel = "noopener noreferrer"; a.dataset.xh = t.op;
    row.append("Replying to ", a);
    return row;
  }

  // Draws a conversation into its card; returns where the card's buttons go (under its newest post)
  function drawTalk(li, it, f, t) {
    li.classList.add("talk");
    let before = "";
    // The post it's about, when it isn't one of the new ones: short and quiet, since it's only there for context
    if (t.above) {
      const p = t.above, step = stepEl({ cls: "above", small: true, feed: p.feed, name: p.name, xh: p.handle, date: p.date });
      step.dataset.above = "1";
      const row = el("div", "abody"), text = Parse.plain(p.html, 300);
      row.append(el("p", "ptext", text || (p.video ? "Video" : p.image ? "Picture" : "Post")));
      if (p.image && !(f.filters && f.filters.textOnly)) row.append(thumbEl(p.image, p.video));
      step.lastChild.append(row);
      li.append(step);
      before = p.handle;
    }
    // A long thread: its start and its newest post, the rest on request
    const all = t.parts.length, folded = all > 4 && !openTalks.has(t.parts[0].key);
    let last = null;
    t.parts.forEach((p, i) => {
      if (folded && i > 1 && i < all - 1) {
        if (i > 2) return;
        const more = el("div", "step gap");
        const b = el("button", "tlink talkmore", "Show " + (all - 3) + " more");
        b.type = "button";
        more.append(el("div", "rail"), el("div", "sbody"));
        more.lastChild.append(b);
        return li.append(more);
      }
      const pf = feedById(p.feedId) || f, a = t.authors[i], again = sameHandle(a.handle, before);
      const step = stepEl({ small: again, verb: again ? "added" : "", feed: a.feed, name: a.name, handle: "@" + a.handle, xh: a.handle, date: p.date, dot: p.key === it.key, prio: pf.priority && S.view !== "feed:" + pf.id && p.key === it.key, star: p.star && p.key !== it.key });
      step.dataset.part = p.key;
      last = step.lastChild;
      if (!i && t.answers) last.append(answerLine(t));
      postBody(last, p, pf);
      li.append(step);
      before = a.handle;
    });
    return last;
  }

  // A small square picture (▶ on a video); a picture that doesn't load goes away
  function thumbEl(src, video) {
    const box = el("span", "thumb"), img = el("img");
    img.src = src; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
    img.onerror = () => { if (video) img.remove(); else box.remove(); };
    box.append(img);
    if (video) box.append(playBadge());
    return box;
  }

  // A post's text for the timeline with its links kept: the post's own links, plus bare web addresses
  // (and @mentions and #hashtags for X accounts) made clickable. Cut at `max` characters.
  function richText(it, f, max, multiline) {
    const base = it.link || f.siteUrl || f.url;
    const doc = new DOMParser().parseFromString("<!doctype html><body>" + Parse.sanitize(it.html, base), "text/html");
    const frag = document.createDocumentFragment();
    let used = 0, done = false, lastBreak = true;
    const addText = (t) => {
      if (done || !t) return;
      if (t === "\n") {
        if (lastBreak) return;
        lastBreak = true;
        t = multiline ? "\n" : " ";
      } else {
        if (lastBreak) t = t.replace(/^\s+/, "");
        if (!t) return;
        lastBreak = false;
      }
      if (used + t.length > max) { t = t.slice(0, Math.max(0, max - used)).replace(/\s+\S*$/, "") + "…"; done = true; }
      used += t.length;
      linkify(frag, t, f);
    };
    const walk = (node) => {
      for (const n of node.childNodes) {
        if (done) return;
        if (n.nodeType === 3) { addText(n.nodeValue.replace(/\s+/g, " ")); continue; }
        if (n.nodeType !== 1) continue;
        const tag = n.localName;
        if (/^(img|video|audio|picture|svg|figure|table)$/.test(tag)) continue;
        if (tag === "br") { addText("\n"); continue; }
        if (tag === "a" && n.getAttribute("href")) {
          const label = n.textContent.replace(/\s+/g, " ").trim();
          if (!label) continue;
          if (used + label.length > max) { addText(label); continue; }
          frag.append(linkEl(n.getAttribute("href"), label));
          used += label.length;
          lastBreak = false;
          continue;
        }
        const block = /^(p|div|li|h[1-6]|blockquote|ul|ol|pre|tr|section|article)$/.test(tag);
        if (block) addText("\n");
        walk(n);
        if (block) addText("\n");
      }
    };
    walk(doc.body);
    while (frag.lastChild && frag.lastChild.nodeType === 3 && !frag.lastChild.nodeValue.trim()) frag.lastChild.remove();
    return frag;
  }

  function linkEl(href, label) {
    const a = el("a", "tlink", /^https?:\/\//.test(label) ? shortUrl(label) : label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = href;
    return a;
  }
  const shortUrl = (u) => { const s = u.replace(/^https?:\/\/(www\.)?/, ""); return s.length > 38 ? s.slice(0, 36) + "…" : s; };

  function linkify(frag, text, f) {
    const re = f.x ? /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])|(^|[^\w@/])@(\w{1,15})|(^|[^\w&/])#([\p{L}\p{N}_]+)/gu : /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m[1]) { frag.append(text.slice(last, m.index), linkEl(m[1], m[1])); }
      else if (m[3]) { const a = linkEl("https://x.com/" + m[3], "@" + m[3]); a.dataset.xh = m[3]; frag.append(text.slice(last, m.index) + m[2], a); }
      else if (m[5]) { frag.append(text.slice(last, m.index) + m[4], linkEl("https://x.com/hashtag/" + encodeURIComponent(m[5]), "#" + m[5])); }
      last = re.lastIndex;
    }
    frag.append(text.slice(last));
  }

  // A post's pictures: the ones in its text, else the feed's picture for it
  function gallery(it) {
    const f = feedById(it.feedId) || {};
    const imgs = Parse.images(it.html, it.link || f.siteUrl || f.url);
    if (!imgs.length && it.image) imgs.push(it.image);
    return imgs;
  }

  // 1 picture: shown whole. 2–4: a grid (like social apps). More: "+N" on the fourth.
  function galleryEl(pics) {
    const shown = pics.slice(0, 4);
    const g = el("div", "pgallery n" + shown.length);
    const retag = () => { if (!g.children.length) g.remove(); else g.className = "pgallery n" + g.children.length; };
    shown.forEach((src, i) => {
      const cell = el("button", "cell");
      cell.type = "button";
      cell.dataset.i = i;
      cell.setAttribute("aria-label", "View picture " + (i + 1) + " of " + pics.length);
      const img = el("img");
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.src = src;
      img.onerror = () => { cell.remove(); retag(); };
      // Small pictures (thumbnails) are shown at their own size rather than blown up
      img.onload = () => { if (shown.length === 1 && img.naturalWidth && img.naturalWidth < 320) g.classList.add("small"); };
      cell.append(img);
      if (i === 3 && pics.length > 4) cell.append(el("span", "more", "+" + (pics.length - 4)));
      g.append(cell);
    });
    return g;
  }

  // ---------- Picture viewer ----------

  const LB = { list: [], i: 0, closing: false };
  function openLightbox(list, i) {
    if (!list.length) return;
    LB.list = list;
    LB.i = Math.max(0, Math.min(i, list.length - 1));
    showLightbox();
    $("lightbox").hidden = false;
    history.pushState({ lightbox: true }, "");
    $("lb-close").focus();
  }
  function showLightbox() {
    zoomTo(1);
    $("lb-img").src = LB.list[LB.i];
    $("lb-count").textContent = LB.list.length > 1 ? (LB.i + 1) + " / " + LB.list.length : "";
    $("lb-prev").hidden = LB.i === 0;
    $("lb-next").hidden = LB.i >= LB.list.length - 1;
  }
  function stepLightbox(d) {
    const i = LB.i + d;
    if (i < 0 || i >= LB.list.length) return;
    LB.i = i;
    showLightbox();
  }
  function closeLightbox(fromHistory) {
    if ($("lightbox").hidden) return;
    $("lightbox").hidden = true;
    zoomTo(1);
    $("lb-img").removeAttribute("src");
    if (!fromHistory && history.state && history.state.lightbox) { LB.closing = true; stepBack(); }
  }
  $("lb-close").onclick = () => closeLightbox();
  $("lb-prev").onclick = (e) => { e.stopPropagation(); stepLightbox(-1); };
  $("lb-next").onclick = (e) => { e.stopPropagation(); stepLightbox(1); };
  $("lightbox").addEventListener("click", (e) => { if (e.target === $("lightbox") && !Z.moved && Z.s === 1) closeLightbox(); });

  // Zoom: pinch with two fingers, double-tap (or double-click), the mouse wheel, or + / - keys; drag to look around.
  // Not zoomed: swipe left / right between pictures, down to close.
  const Z = { s: 1, x: 0, y: 0, moved: false, pts: new Map(), start: null, lastTap: 0 };
  const ZMAX = 5;
  function zoomTo(s, fx, fy) {
    const img = $("lb-img"), box = $("lightbox").getBoundingClientRect();
    s = Math.max(1, Math.min(ZMAX, s));
    if (fx != null) {
      // Keep the point under the fingers / cursor where it is
      const cx = box.left + box.width / 2, cy = box.top + box.height / 2;
      const px = (fx - cx - Z.x) / Z.s, py = (fy - cy - Z.y) / Z.s;
      Z.x = fx - cx - s * px; Z.y = fy - cy - s * py;
    }
    Z.s = s;
    if (s <= 1.01) { Z.s = 1; Z.x = Z.y = 0; }
    // Don't drag the picture further than its edges
    const mx = Math.max(0, (img.offsetWidth * Z.s - box.width) / 2), my = Math.max(0, (img.offsetHeight * Z.s - box.height) / 2);
    Z.x = Math.max(-mx, Math.min(mx, Z.x)); Z.y = Math.max(-my, Math.min(my, Z.y));
    img.style.transform = Z.s === 1 ? "" : "translate(" + Z.x + "px, " + Z.y + "px) scale(" + Z.s + ")";
    $("lightbox").classList.toggle("zoomed", Z.s > 1);
  }
  const lbEl = $("lightbox");
  lbEl.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".lb-btn")) return;
    Z.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lbEl.classList.add("dragging");
    try { lbEl.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
    Z.moved = false;
    const p = [...Z.pts.values()];
    if (p.length === 2) {
      Z.start = { pinch: true, s: Z.s, x: Z.x, y: Z.y, d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1, mx: (p[0].x + p[1].x) / 2, my: (p[0].y + p[1].y) / 2 };
    } else if (p.length === 1) Z.start = { pinch: false, x0: e.clientX, y0: e.clientY, x: Z.x, y: Z.y };
  });
  lbEl.addEventListener("pointermove", (e) => {
    if (!Z.pts.has(e.pointerId) || !Z.start) return;
    Z.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = [...Z.pts.values()], st = Z.start;
    if (st.pinch && p.length === 2) {
      Z.moved = true;
      const d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y), mx = (p[0].x + p[1].x) / 2, my = (p[0].y + p[1].y) / 2;
      // Scale around where the pinch started, and follow the fingers as they move
      Z.s = st.s; Z.x = st.x + (mx - st.mx); Z.y = st.y + (my - st.my);
      zoomTo(st.s * d / st.d, mx, my);
    } else if (!st.pinch && Z.s > 1) {
      const dx = e.clientX - st.x0, dy = e.clientY - st.y0;
      if (Math.abs(dx) + Math.abs(dy) > 4) Z.moved = true;
      Z.x = st.x + dx; Z.y = st.y + dy;
      zoomTo(Z.s);
    }
  });
  const lbUp = (e) => {
    if (!Z.pts.has(e.pointerId)) return;
    const st = Z.start;
    Z.pts.delete(e.pointerId);
    if (!Z.pts.size) lbEl.classList.remove("dragging");
    if (Z.pts.size) { const [q] = [...Z.pts.values()]; Z.start = { pinch: false, x0: q.x, y0: q.y, x: Z.x, y: Z.y }; return; }
    Z.start = null;
    if (!st || st.pinch || e.type !== "pointerup") return;
    const dx = e.clientX - st.x0, dy = e.clientY - st.y0;
    // Double-tap: zoom in there, or back out
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
      const now = Date.now();
      if (now - Z.lastTap < 300) { Z.lastTap = 0; Z.moved = true; zoomTo(Z.s > 1 ? 1 : 2.5, e.clientX, e.clientY); return; }
      Z.lastTap = now;
      return;
    }
    if (Z.s > 1) return;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) stepLightbox(dx < 0 ? 1 : -1);
    else if (dy > 90) closeLightbox();
  };
  lbEl.addEventListener("pointerup", lbUp);
  lbEl.addEventListener("pointercancel", lbUp);
  lbEl.addEventListener("wheel", (e) => { e.preventDefault(); zoomTo(Z.s * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY); }, { passive: false });

  async function share(it) {
    const url = it.link || "";
    try {
      if (navigator.share) return await navigator.share({ title: it.title, url });
      await navigator.clipboard.writeText(url);
      toast("Link copied");
    } catch (e) { /* cancelled */ }
  }

  // Play a video or episode right in the timeline
  function playInline(li, it) {
    stopPlayer();
    const box = li.querySelector(".pmedia");
    if (!box) return;
    const p = playerFor(it);
    p.classList.add("inline");
    box.replaceWith(p);
    setRead(it, true);
  }

  function ago(t) {
    const s = (Date.now() - t) / 1000;
    if (s < 60) return "now";
    if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h";
    if (s < 7 * 86400) return Math.floor(s / 86400) + "d";
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  }

  // ---------- Reading ----------

  function openArticle(key, { fromHistory } = {}) {
    const it = typeof key === "object" ? key : S.items.get(key);
    if (!it) return;
    key = it.key;
    const prev = document.querySelector(".post.active");
    if (prev) prev.classList.remove("active");
    S.current = key;
    const row = rowOf(key);
    if (row) { row.classList.add("active"); row.scrollIntoView({ block: "nearest" }); }

    const f = feedById(it.feedId) || { title: "" };
    const art = $("article");
    // A different post: back to the feed's text (or straight to the full article for feeds set to it)
    if (RM.key !== key) { RM.key = key; RM.full = !!it.full && !!f.fullText; RM.tr = null; RM.busy = false; }
    if (Speak.on && Speak.key !== key) stopSpeaking();
    stopPlayer();
    art.textContent = "";
    const pf = feedById(it.feedId);
    const episode = pf && pf.podcast && isPodItem(it, pf);
    const noMedia = !!(f.filters && f.filters.textOnly) && !episode;     // a "Text only" source: no player either
    art.classList.toggle("has-video", !!it.video && !it.video.audio && !episode && !noMedia);
    if (episode) {
      const box = el("div", "podhead");
      const img = el("img", "podbig"); img.src = it.image || ""; img.alt = ""; img.referrerPolicy = "no-referrer";
      const play = el("button", "btn primary podgo", Pod.item && Pod.item.key === it.key ? (Pod.playing ? "❚❚ Pause" : "▶ Resume") : isLiveNow(it) ? "▶ Listen live" : it.pos > 5 && !it.watched ? "▶ Resume (" + length(Math.max(0, it.ytDur - it.pos)) + " left)" : "▶ Play episode · " + length(it.ytDur));
      play.onclick = () => { podPlay(it); setTimeout(() => { play.textContent = Pod.playing ? "❚❚ Pause" : "▶ Resume"; }, 600); };
      box.append(img, play);
      art.append(box);
    } else if (it.video && !noMedia) art.append(playerFor(it));
    const head = el("header");
    const src = el("a", "src");
    // A repost, or a quoted post opened on its own: the original account in the header
    const rpOf = it.virtual ? it.quoteAuthor.handle : f.x && isRepost(it) ? repostOf(it) : null;
    if (rpOf) {
      const pr = xProfile(rpOf);
      if (!it.virtual) head.append(repostLine(f));
      const nm = it.virtual && it.quoteAuthor.name ? it.quoteAuthor.name : pr && pr.name ? pr.name : "@" + rpOf;
      src.append(avatar(repostFeed(rpOf, pr || { name: nm })), el("span", null, nm));
    } else src.append(avatar(f), el("span", null, f.title));
    src.href = rpOf ? "https://x.com/" + rpOf : f.siteUrl || it.link || "#";
    if (rpOf) src.dataset.xh = rpOf;
    src.target = "_blank";
    src.rel = "noopener noreferrer";
    const h = el("h1");
    if (it.link) {
      const a = el("a", null, it.title);
      a.href = viewLink(it.link, f); a.target = "_blank"; a.rel = "noopener noreferrer";
      h.append(a);
    } else h.textContent = it.title;
    const by = el("p", "byline", [it.author, it.date ? new Date(it.date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : ""].filter(Boolean).join(" · "));
    // A social post's title only repeats its text: show the text once
    const social = !!it.virtual || isMicro(it, f), who = rpOf || (social && f.x);
    art.classList.toggle("social", social);
    if (social) {
      if (who) src.lastChild.append(el("small", null, "@" + who));
      head.append(src);
      if (it.author && it.author !== f.title && !who) src.lastChild.append(el("small", null, it.author));
      by.textContent = it.date ? new Date(it.date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
    }
    // A reply: whom it answers, and (above it) the post it answers. Reposts and quoted posts are looked up.
    const xh = it.virtual ? it.quoteAuthor.handle : f.x ? rpOf || f.x : "";
    const xid = it.virtual ? it.quoteAuthor.id : f.x ? xPostId(it) : "";
    let parentSlot = null;
    if (xh && xid) {
      if (!it.virtual && replyTo(it)) head.append(replyEl(replyTo(it), false, xh));
      else head.append(replySlot("label", xid, xh, false, f));
      if (replyTo(it) || rpOf) parentSlot = replySlot("parent", xid, xh, false, f);
      // The X session said which post it answers, and you have it: no lookup needed
      if (parentSlot && !parentSlot.firstChild && !it.virtual && it.re) { const p = answeredPost(it, f); if (p) parentSlot.append(parentEl(p, f)); }
    }
    if (!social) head.append(src, h, by);
    const content = el("div", "content");
    const clean = Parse.sanitize(it.html, it.link || f.siteUrl);
    content.innerHTML = clean;
    // "Text only" feeds: their pictures stay hidden in the open post too
    const textOnly = !!(f.filters && f.filters.textOnly);
    if (textOnly) for (const m of content.querySelectorAll("img, picture, figure:not(:has(figcaption)), video")) m.remove();
    // Show the feed's picture when the article itself has none (videos have the player instead)
    if (!textOnly && it.image && !content.querySelector("img") && !(it.video && !it.video.audio)) {
      const img = el("img", "lead");
      img.src = it.image; img.alt = ""; img.referrerPolicy = "no-referrer";
      img.onerror = () => img.remove();
      content.prepend(img);
    }
    for (const img of content.querySelectorAll("img")) img.addEventListener("error", () => img.remove());
    if (it.video) linkTimestamps(content);
    if (!Parse.plain(clean).length && !content.querySelector("img") && !it.video) content.append(el("p", "muted", "This feed only shares a headline."));
    art.append(head, content);
    if (parentSlot) art.prepend(parentSlot);
    drawHighlights(content, it);
    if ((RM.full && it.full) || RM.tr) drawContent(it, f); else fullBar(it, f);
    if (f.fullText && !it.full && canFull(it, f) && !feedHasAll(it)) loadFull(it, f, true);
    if (it.poll) art.append(pollEl(it.poll, true));
    // No poll in the feed: the post's page may have one
    else if (xh && xid) art.append(replySlot("poll", xid, xh, false, f));
    if (it.quote) art.append(quoteEl(it, true, textOnly));
    if (social && by.textContent) art.append(by);
    if (it.link) {
      const more = el("a", "btn readmore", (it.video && it.video.kind === "youtube" ? "Watch on " : "Read on ") + (host(viewLink(it.link, f)) || "the site"));
      more.href = viewLink(it.link, f); more.target = "_blank"; more.rel = "noopener noreferrer";
      art.append(more);
    }
    $("reader-scroll").scrollTop = 0;
    $("open-btn").href = viewLink(it.link, f) || "#";
    $("open-btn").hidden = !it.link;
    if (!it.virtual) setRead(it, true);
    syncReaderButtons(it);
    // A quoted post isn't one of your posts: no star / read buttons
    $("star-btn").hidden = $("read-btn").hidden = !!it.virtual;
    document.body.classList.add("reading");
    if (!fromHistory && !(history.state && history.state.article)) history.pushState({ article: key }, "");
    // Next: the post after this one in the timeline (none for a quoted post or the last one)
    const at = S.shown.indexOf(cardKey(S.current));
    $("next-btn").hidden = at < 0 || at >= S.shown.length - 1;
    readProgress();
  }

  // How far down the open post you are, as a thin bar under the top bar
  function readProgress() {
    const sc = $("reader-scroll"), room = sc.scrollHeight - sc.clientHeight;
    $("read-prog").style.width = (room > 0 ? Math.min(100, sc.scrollTop / room * 100) : 0) + "%";
  }
  $("reader-scroll").addEventListener("scroll", readProgress, { passive: true });
  $("next-btn").onclick = () => step(1);

  function closeArticle() {
    document.body.classList.remove("reading");
    stopSpeaking();
    // Stop any video or audio once the article slides away
    if ($("article").querySelector(".player")) setTimeout(() => { if (!document.body.classList.contains("reading")) { stopPlayer(); $("article").querySelector(".player")?.remove(); } }, 260);
    if (S.settings.unreadOnly) setTimeout(() => renderList(true), 250);
  }

  function syncReaderButtons(it) {
    $("star-btn").setAttribute("aria-pressed", it.star);
    $("star-btn").title = it.star ? "Unstar (s)" : "Star (s)";
    $("read-btn").title = it.read ? "Mark unread (m)" : "Mark read (m)";
    $("read-btn").classList.toggle("on", !it.read);
    $("later-btn").setAttribute("aria-pressed", !!it.later);
    $("later-btn").title = it.later ? "Remove from Read later (b)" : "Read later (b)";
    $("later-btn").hidden = !!it.virtual;
  }

  function step(dir) {
    const i = S.shown.indexOf(cardKey(S.current));
    const next = S.shown[i < 0 ? 0 : i + dir];
    if (!next) return;
    while (S.shown.indexOf(next) >= S.rendered) renderMore();
    openArticle(next);
  }

  // ---------- Video / audio player ----------

  // The YouTube player talks to the page with postMessage (the same messages its IFrame API uses), so we
  // can save where you stopped, mark videos watched and make timestamps in descriptions seek, without
  // loading any YouTube script into the page.
  const player = { frame: null, media: null, item: null, ready: false, timer: 0, lastSave: 0, live: false, playing: false };

  function playerFor(it) {
    const v = it.video;
    Music.pause();
    const wrap = el("div", "player" + (v.short ? " short" : "") + (v.audio ? " audio" : ""));
    player.item = it;
    player.ready = false;
    player.playing = false;
    player.live = isLiveNow(it);
    // Where you stopped. Watched live, the stream's length was still growing: its recording resumes at that point
    // (while it's still live, the player starts at the live edge)
    const start = !it.watched && it.pos > 5 && (it.livePos ? !player.live : (!it.dur || it.pos < it.dur - 10)) ? Math.floor(it.pos) : 0;
    if (v.kind === "x") {
      // Just the video: its file comes from the post's Nitter page (saved once found). If no server has it,
      // fall back to X's embedded post.
      wrap.classList.add("xvid");
      const fallback = () => { wrap.className = "player x" + (wrap.classList.contains("inline") ? " inline" : ""); wrap.textContent = ""; xEmbed(wrap, it, v); };
      if (v.src) mediaEl(wrap, it, { url: v.src, gif: v.gif }, start, fallback);
      else {
        wrap.append(el("div", "xload", "Loading video…"));
        xVideoSrc(it).then(found => {
          if (!wrap.isConnected || player.item !== it) return;
          wrap.textContent = "";
          if (!found) return fallback();
          v.src = found.src;
          v.gif = found.gif;
          saveItems([it]);
          mediaEl(wrap, it, { url: v.src, gif: v.gif }, start, fallback);
        });
      }
    } else if (v.kind === "youtube") {
      // Known to play only on YouTube: say so straight away instead of loading a player that will refuse
      if (v.ytOnly) {
        if (S.settings.invidious) playInvidious(wrap, it, v, start);
        else ytCard(wrap, it, v, "Plays only on YouTube", "The uploader doesn't allow this video to be played in other apps.");
        return wrap;
      }
      const f = el("iframe");
      const q = new URLSearchParams({ autoplay: "1", enablejsapi: "1", rel: "0", playsinline: "1", origin: location.origin });
      if (start) q.set("start", start);
      f.dataset.query = q;
      f.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(v.id) + "?" + q;
      f.title = it.title;
      f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen; clipboard-write; web-share";
      f.allowFullscreen = true;
      // YouTube refuses to play embeds that don't say which site they're on
      f.referrerPolicy = "strict-origin-when-cross-origin";
      f.addEventListener("load", () => listen(f));
      player.frame = f;
      wrap.append(f);
      watchPlayer(wrap);
      // A player that never answers was blocked (an extension or the browser's protection)
      setTimeout(() => {
        if (player.frame !== f || player.ready || !f.isConnected) return;
        ytCard(wrap, it, v, "YouTube's player didn't load", "An ad blocker or your browser's privacy protection is probably blocking it. Allow this site, or watch it on YouTube.", true);
      }, 12000);
    } else mediaEl(wrap, it, v, start);
    return wrap;
  }

  // A video or audio file in BT Feeder's own player (remembers where you stopped). GIFs loop silently.
  function mediaEl(wrap, it, v, start, onError) {
    const m = el(v.audio ? "audio" : "video");
    m.controls = true;
    m.preload = "metadata";
    m.playsInline = true;
    if (v.gif) { m.loop = true; m.muted = true; }
    // Sources to try in turn: an HLS playlist where the browser plays HLS itself (Safari, Android), then the MP4s
    const hls = !v.gif && v.hls && m.canPlayType("application/vnd.apple.mpegurl") ? v.hls : "";
    const srcs = [hls, v.url, ...(v.alt || [])].filter(Boolean);
    m.src = srcs.shift();
    if (it.image && !v.audio) m.poster = it.image;
    // A video whose sound is a file of its own (Reddit), played beside the MP4 (an HLS playlist has the sound in it)
    let snd = null;
    const withSound = () => {
      if (snd || !v.track || !v.track.length || v.gif || m.src === hls) return;
      const tries = v.track.slice();
      snd = el("audio");
      snd.preload = "auto";
      snd.hidden = true;
      snd.src = tries.shift();
      snd.addEventListener("error", () => { if (tries.length) snd.src = tries.shift(); else { snd.remove(); snd = null; v.track = []; } });
      const sync = () => { if (snd && Math.abs(snd.currentTime - m.currentTime) > 0.3) snd.currentTime = m.currentTime; };
      const go = () => { if (!snd) return; sync(); if (!m.paused && m.readyState >= 3) snd.play().catch(() => {}); };
      const stop = () => { if (snd) snd.pause(); };
      const level = () => { if (snd) { snd.volume = m.volume; snd.muted = m.muted; snd.playbackRate = m.playbackRate; } };
      snd.addEventListener("loadedmetadata", () => { level(); go(); });
      m.addEventListener("play", go);
      m.addEventListener("playing", go);
      m.addEventListener("pause", stop);
      m.addEventListener("waiting", stop);
      m.addEventListener("ended", stop);
      m.addEventListener("seeked", go);
      m.addEventListener("volumechange", level);
      m.addEventListener("ratechange", level);
      m.addEventListener("timeupdate", sync);
      wrap.append(snd);
    };
    m.addEventListener("loadedmetadata", () => { if (start && !v.gif) m.currentTime = start; m.play().catch(() => {}); });
    if (!v.gif) {
      m.addEventListener("play", () => { if (player.media === m) { player.playing = !v.audio; awake(); } });
      m.addEventListener("pause", () => { if (player.media === m) { player.playing = false; awake(); } });
      m.addEventListener("timeupdate", () => progress(m.currentTime, m.duration));
      m.addEventListener("pause", () => progress(m.currentTime, m.duration, true));
      m.addEventListener("ended", () => finished());
    }
    m.addEventListener("loadedmetadata", withSound);
    m.addEventListener("error", () => {
      if (srcs.length) { m.src = srcs.shift(); return; }
      if (snd) { snd.pause(); snd.remove(); snd = null; }
      if (onError) onError(); else wrap.replaceChildren(el("p", "muted", "This file can't be played here."));
    });
    player.media = m;
    wrap.append(m);
    watchPlayer(wrap);
  }

  // Find an X post's video file on Nitter: the feed's own server first, then two others, in one call
  async function xVideoSrc(it) {
    const m = /x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(it.link || "");
    if (!m || !nitterOn()) return null;
    const f = feedById(it.feedId) || {};
    const hosts = [f.x ? new URL(f.url).hostname : "", ...(await nitterHosts())].filter((h, i, a) => h && a.indexOf(h) === i).slice(0, 3);
    const urls = hosts.map(h => "https://" + h + "/" + m[1] + "/status/" + m[2]);
    let results;
    try { results = await fetchBatch(urls); } catch (e) { return null; }
    for (const r of results) {
      const found = r.ok && Parse.nitterVideo(r.body);
      if (found) return found;
    }
    return null;
  }

  // X's official embedded post (text + video); it reports its height so the frame can fit it
  function xEmbed(wrap, it, v) {
    const f = el("iframe");
    const dark = document.documentElement.dataset.theme === "dark" || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
    f.src = "https://platform.twitter.com/embed/Tweet.html?" + new URLSearchParams({ id: v.id, dnt: "true", theme: dark ? "dark" : "light", hideThread: "true", lang: "en" });
    f.title = it.title;
    f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    f.allowFullscreen = true;
    f.referrerPolicy = "strict-origin-when-cross-origin";
    wrap.classList.add("x");
    player.frame = f;
    wrap.append(f);
    // Privacy protections (Brave Shields, Firefox tracking protection, ad blockers) often block X's player.
    // It reports its size as soon as it works; if it hasn't after a few seconds, explain and offer X instead.
    setTimeout(() => {
      if (f.dataset.ok || !f.isConnected) return;
      wrap.classList.add("blocked");
      const note = el("div", "blocked-note");
      note.append(el("b", null, "X's video player didn't load"),
        el("p", null, "Your browser's privacy protection or an ad blocker is probably blocking it. Allow this site in Brave Shields, Firefox's tracking protection or your blocker, or watch it on Nitter."));
      const go = el("a", "btn primary", "Watch on Nitter");
      go.href = viewLink(it.link || "https://x.com/i/status/" + v.id, feedById(it.feedId)); go.target = "_blank"; go.rel = "noopener noreferrer";
      note.append(go);
      wrap.append(note);
    }, 8000);
  }

  // Ask the YouTube player to start sending its state; repeat until it answers (it may load slowly)
  function listen(f) {
    clearInterval(player.timer);
    let tries = 0;
    const send = () => {
      if (player.ready || player.frame !== f || ++tries > 20) return clearInterval(player.timer);
      try { f.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*"); } catch (e) {}
    };
    send();
    player.timer = setInterval(send, 500);
  }

  function command(func, args) {
    if (player.frame) player.frame.contentWindow.postMessage(JSON.stringify({ event: "command", func, args: args || [], id: 1, channel: "widget" }), "*");
  }

  // X embeds say how tall they are: { "twttr.embed": { method: "twttr.private.resize", params: [{ height }] } }
  addEventListener("message", (e) => {
    if (e.origin !== "https://platform.twitter.com") return;
    let d;
    try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (err) { return; }
    const msg = d && d["twttr.embed"];
    const h = msg && msg.method === "twttr.private.resize" && msg.params && msg.params[0] && msg.params[0].height;
    if (!h) return;
    for (const f of document.querySelectorAll(".player.x iframe")) {
      if (f.contentWindow !== e.source) continue;
      f.style.height = Math.ceil(h) + "px";
      f.dataset.ok = "1";
      // It loaded after all (slow connection): drop the warning
      f.parentElement.classList.remove("blocked");
      f.parentElement.querySelector(".blocked-note")?.remove();
    }
  });

  addEventListener("message", (e) => {
    if (!player.frame || e.source !== player.frame.contentWindow || !/^https:\/\/www\.youtube(-nocookie)?\.com$/.test(e.origin)) return;
    let d;
    try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (err) { return; }
    if (!d || !d.event) return;
    player.ready = true;
    // It loaded after all: drop a "didn't load" note
    const wrap = player.frame.parentElement;
    if (wrap && wrap.classList.contains("ytcard")) { wrap.classList.remove("ytcard", "blocked"); wrap.querySelector(".ytnote")?.remove(); }
    if (d.event === "onError") return youtubeError(+d.info);
    const info = d.info || {};
    if (info.videoData && typeof info.videoData.isLive === "boolean") player.live = info.videoData.isLive || isLiveNow(player.item || {});
    if (typeof info.currentTime === "number") progress(info.currentTime, info.duration);
    if (typeof info.playerState === "number") { player.playing = info.playerState === 1 || info.playerState === 3; awake(); }
    if (info.playerState === 0) finished();
    if (info.playerState === 2) progress(info.currentTime, info.duration, true);
  });

  // YouTube player errors: 2 bad request, 5 HTML5 player, 100 private/removed, 101 / 150 embedding not allowed,
  // 152 / 153 player setup. First retry in YouTube's standard player (some videos refuse only the
  // privacy-enhanced one); after that, explain and offer YouTube.
  function youtubeError(code) {
    const f = player.frame, it = player.item;
    if (!f || !it || !it.video) return;
    const v = it.video, wrap = f.parentElement;
    if (f.src.includes("youtube-nocookie.com")) {
      player.ready = false;
      f.src = "https://www.youtube.com/embed/" + encodeURIComponent(v.id) + "?" + f.dataset.query;
      return;
    }
    if (code === 101 || code === 150) {
      v.ytOnly = true;
      saveItems([it]);
      if (S.settings.invidious) { wrap.textContent = ""; clearInterval(player.timer); player.frame = null; return playInvidious(wrap, it, v, 0); }
      return ytCard(wrap, it, v, "Plays only on YouTube", "The uploader doesn't allow this video to be played in other apps.");
    }
    if (code === 100) return ytCard(wrap, it, v, "Video unavailable", "This video is private or was removed.");
    ytCard(wrap, it, v, "This video can't play here", "YouTube's player reported a problem (" + code + ").");
  }

  // Your own Invidious server (Settings: "YouTube fallback") plays videos YouTube won't play in other apps.
  // Asked from the browser first (works for a server on your home network), then through the feed fetcher.
  async function playInvidious(wrap, it, v, start) {
    const base = S.settings.invidious.replace(/\/+$/, "");
    wrap.classList.add("xvid");
    wrap.textContent = "";
    wrap.append(el("div", "xload", "Loading from your Invidious server…"));
    const api = base + "/api/v1/videos/" + encodeURIComponent(v.id) + "?local=true";
    let data = null;
    try { data = await (await fetch(api)).json(); } catch (e) {
      try { const [r] = await fetchBatch([api]); if (r.ok) data = JSON.parse(r.body); } catch (e2) { /* below */ }
    }
    if (!wrap.isConnected || player.item !== it) return;
    const streams = (data && data.formatStreams || []).filter(s => s.url && /mp4|webm/.test(s.type || s.container || ""));
    // Best combined (video + sound) stream, mp4 first
    streams.sort((a, b) => (parseInt(b.resolution || b.qualityLabel) || 0) - (parseInt(a.resolution || a.qualityLabel) || 0) || (/mp4/.test(b.type) - /mp4/.test(a.type)));
    wrap.textContent = "";
    if (!streams.length) {
      wrap.classList.remove("xvid");
      return ytCard(wrap, it, v, "Your Invidious server couldn't play it", data && data.error ? String(data.error).slice(0, 140) : "It didn't answer, or had no playable stream for this video.");
    }
    const url = streams[0].url.startsWith("/") ? base + streams[0].url : streams[0].url;
    mediaEl(wrap, it, { url }, start, () => { wrap.classList.remove("xvid"); ytCard(wrap, it, v, "Your Invidious server couldn't play it", "The video stream didn't load."); });
  }

  function applyInvidious() { $("invidious-btn").textContent = "YouTube fallback: " + (S.settings.invidious ? host(S.settings.invidious) || "on" : "Off"); }
  $("invidious-btn").onclick = async () => {
    const r = await ask({ title: "YouTube fallback",
      text: "Address of your own Invidious server. BT Feeder uses it to play YouTube videos whose uploader doesn't allow playback in other apps, and podcasts as audio only.",
      input: S.settings.invidious || "", placeholder: "https://invidious.example.com", ok: "Save", extra: S.settings.invidious ? "Turn off" : "" });
    if (r.action === "cancel") return;
    const t = r.action === "extra" ? "" : r.value;
    if (t && !/^https:\/\/[^\s/]+/i.test(t)) return toast("Use the server's https:// address");
    S.settings.invidious = t.replace(/\/+$/, "");
    saveSettings();
    applyInvidious();
    toast(t ? "YouTube fallback: " + host(t) : "YouTube fallback off");
  };

  // In place of the player: the thumbnail, why it can't play, and a button to YouTube (opens the app on phones)
  function ytCard(wrap, it, v, title, text, keepFrame) {
    if (!wrap) return;
    if (!keepFrame) { wrap.textContent = ""; if (player.item === it) { clearInterval(player.timer); player.frame = null; } }
    wrap.querySelector(".ytnote")?.remove();
    wrap.classList.add("ytcard");
    if (keepFrame) wrap.classList.add("blocked");
    const note = el("div", "ytnote");
    if (it.image) { const bg = el("img", "ytbg"); bg.src = it.image; bg.alt = ""; bg.referrerPolicy = "no-referrer"; note.append(bg); }
    const box = el("div", "ytmsg");
    box.append(el("b", null, title), el("p", null, text));
    const go = el("a", "btn primary", "▶ Watch on YouTube");
    go.href = (v.short ? "https://www.youtube.com/shorts/" : "https://www.youtube.com/watch?v=") + encodeURIComponent(v.id) + (it.pos > 5 && !it.watched ? (v.short ? "" : "&t=" + Math.floor(it.pos)) : "");
    go.target = "_blank";
    go.rel = "noopener noreferrer";
    box.append(go);
    note.append(box);
    wrap.append(note);
  }

  function progress(pos, dur, force) {
    const it = player.item;
    if (!it || !isFinite(pos)) return;
    it.pos = pos;
    // Live: the length keeps growing, so only the position is kept (for the recording, once the stream is over)
    if (player.live) it.livePos = true;
    else {
      if (dur && isFinite(dur)) it.dur = dur;
      if (it.livePos && dur) delete it.livePos;
    }
    // Save every few seconds while playing, and straight away on pause
    if (force || Date.now() - player.lastSave > 5000) { player.lastSave = Date.now(); saveItems([it]); }
  }

  function finished() {
    const it = player.item;
    player.playing = false;
    awake();
    // A live stream that ended: its recording is still to watch, from where you were
    if (player.live && it) { saveItems([it]); return; }
    if (!it || it.watched) return;
    it.watched = true;
    it.pos = 0;
    saveItems([it]);
  }

  function seek(t) {
    if (player.media) { player.media.currentTime = t; player.media.play().catch(() => {}); }
    else if (player.frame) { command("seekTo", [t, true]); command("playVideo"); }
    const p = $("article").querySelector(".player");
    if (p && narrow()) $("reader-scroll").scrollTo({ top: 0, behavior: "smooth" });
  }

  function stopPlayer() {
    if (player.item && player.media) progress(player.media.currentTime, player.media.duration, true);
    else if (player.item) saveItems([player.item]);
    clearInterval(player.timer);
    if (player.media) player.media.pause();
    player.playing = false;
    awake();
    // Refresh the list row so it shows the new progress bar / "Watched"
    if (player.item) {
      const row = rowOf(player.item.key);
      if (row) row.replaceWith(itemRow(row.dataset.key === player.item.key ? player.item : S.items.get(row.dataset.key) || player.item));
    }
    player.frame = player.media = player.item = null;
  }

  // A video scrolled out of sight pauses (in the timeline and in an open post). Not in fullscreen.
  const offscreen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting || !e.target.isConnected || document.fullscreenElement) continue;
      if (!(player.media && e.target.contains(player.media)) && !(player.frame && e.target.contains(player.frame))) { offscreen.unobserve(e.target); continue; }
      if (player.media && !player.media.paused) player.media.pause();
      else if (player.frame && player.playing) { command("pauseVideo"); player.playing = false; awake(); }
    }
  }, { threshold: 0 });
  function watchPlayer(wrap) { offscreen.disconnect(); offscreen.observe(wrap); }

  // Fullscreen video rotates to landscape by default (a vertical video stays upright). In the Android app the
  // app turns the screen; in a browser, screen.orientation.lock works where the browser allows it (Android Chrome).
  function fullscreenTurn() {
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fs) { try { screen.orientation.unlock(); } catch (e) { /* not supported */ } return; }
    const v = fs.tagName === "VIDEO" ? fs : fs.querySelector && fs.querySelector("video");
    const shape = () => (v && v.videoHeight > v.videoWidth ? "portrait" : "landscape");
    const turn = () => {
      const app = window.ReaderApp;
      if (app && app.videoOrientation) { try { app.videoOrientation(shape()); } catch (e) { /* older app */ } return; }
      if (app) return;
      try { const p = screen.orientation.lock(shape()); if (p && p.catch) p.catch(() => {}); } catch (e) { /* not supported */ }
    };
    if (v && !v.videoWidth) v.addEventListener("loadedmetadata", turn, { once: true });
    turn();
  }
  document.addEventListener("fullscreenchange", fullscreenTurn);
  document.addEventListener("webkitfullscreenchange", fullscreenTurn);

  // The screen stays on only while you watch a video: one playing in a post, or a podcast's video made big in the
  // player bar. Podcasts and music let it turn off. (The Android app does this; Android's WebView would otherwise
  // keep the screen on for any video that plays, even a podcast's hidden one.)
  let awakeOn = null;
  function awake() {
    const on = !!(player.item && player.playing) || (Pod.playing && Pod.mode === "yt" && document.body.classList.contains("podbig") && !document.body.classList.contains("podhide"));
    if (on === awakeOn) return;
    awakeOn = on;
    try { if (window.ReaderApp && window.ReaderApp.keepAwake) window.ReaderApp.keepAwake(on); } catch (e) { /* older app */ }
  }

  // "1:23" / "1:02:03" in a video description become buttons that jump there
  function linkTimestamps(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) if (/\b\d{1,2}:\d{2}\b/.test(walker.currentNode.nodeValue) && !walker.currentNode.parentElement.closest("a")) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      const re = /\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/g;
      let m;
      while ((m = re.exec(n.nodeValue))) {
        frag.append(n.nodeValue.slice(last, m.index));
        const b = el("button", "ts", m[0]);
        b.dataset.t = (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]);
        frag.append(b);
        last = re.lastIndex;
      }
      frag.append(n.nodeValue.slice(last));
      n.replaceWith(frag);
    }
  }
  $("article").addEventListener("click", (e) => {
    if (e.target.closest(".quote")) return openQuote(S.items.get(S.current));
    const b = e.target.closest(".ts");
    if (b) {
      const it = S.items.get(S.current), pf = it && feedById(it.feedId);
      if (it && pf && pf.podcast && isEpisode(it, pf)) return podPlay(it, +b.dataset.t);
      return seek(+b.dataset.t);
    }
    if (e.target.tagName === "IMG" && e.target.closest(".content")) {
      e.preventDefault();
      const all = [...$("article").querySelectorAll(".content img")];
      openLightbox(all.map(i => i.currentSrc || i.src), all.indexOf(e.target));
    }
  });

  // ---------- Podcasts ----------
  // YouTube channels followed as podcasts: their videos over the channel's minimum length (an hour by default)
  // are episodes, listed in Podcasts and played in the player bar. With your own Invidious server (YouTube
  // fallback setting) episodes play as audio only (keeps going with the screen off, lock-screen controls);
  // otherwise YouTube's own player plays them in a small window in the bar.

  const isoSecs = (d) => { const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || "") || []; return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0); };
  const hms = (s) => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
  const length = (s) => { const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60); return h ? h + " h" + (m ? " " + m + " min" : "") : m + " min"; };
  let podProblem = "";

  function podEmpty() {
    if (!podFeeds().size) return "Follow a YouTube channel as a podcast: its videos over an hour show up here, ready to play like a podcast.";
    if (!S.settings.ytKey) return "Podcasts need your YouTube API key (bottom of the menu) to tell which videos are long enough.";
    if (podProblem) return "Couldn't get video lengths from YouTube: " + podProblem;
    return S.settings.unreadOnly ? "No new episodes. Pull down or press refresh to check." : "No episodes over the minimum length yet.";
  }

  // Video lengths for podcast channels, from the YouTube Data API (1 quota unit per 50 videos)
  let podBusy = false;
  async function podDurations() {
    if (podBusy || !S.settings.ytKey) return;
    const pods = podFeeds();
    // New videos, and streams that were live or scheduled when last checked (every 10 minutes, so a stream
    // shows as LIVE when it starts, and its recording becomes an episode once it's over)
    const need = [...S.items.values()].filter(i => (pods.has(i.feedId) || i.livePos) && i.video && i.video.kind === "youtube" &&
      (i.ytDur == null || (i.ytLive && Date.now() - (i.ytChecked || 0) > 600000)));
    if (!need.length) return;
    podBusy = true;
    try {
      for (let k = 0; k < need.length; k += 50) {
        const chunk = need.slice(k, k + 50);
        const d = await fetch("https://www.googleapis.com/youtube/v3/videos?" + new URLSearchParams({ part: "contentDetails,snippet", id: chunk.map(i => i.video.id).join(","), fields: "items(id,contentDetails/duration,snippet/liveBroadcastContent)" }),
          { headers: { "X-Goog-Api-Key": S.settings.ytKey } }).then(r => r.json());
        if (d.error) { podProblem = (d.error.message || "error").replace(/<[^>]*>/g, ""); break; }
        podProblem = "";
        const got = new Map((d.items || []).map(v => [v.id, v]));
        for (const it of chunk) {
          const v = got.get(it.video.id);
          it.ytDur = v ? isoSecs(v.contentDetails && v.contentDetails.duration) : 0;
          it.ytState = (v && v.snippet && v.snippet.liveBroadcastContent) || "none";
          it.ytLive = it.ytState !== "none";
          it.ytChecked = Date.now();
        }
        saveItems(chunk);
      }
    } catch (e) { podProblem = "couldn't reach the YouTube API"; }
    finally { podBusy = false; }
    renderCounts();
    if (S.view === "podcasts") renderList(true);
  }

  // An episode in the list: artwork, show, title, length / time left, and a play button
  function podRow(it) {
    const f = feedById(it.feedId) || { title: "" };
    const li = el("li", "post pod" + (it.read || it.watched ? "" : " unread") + (Pod.item && Pod.item.key === it.key ? " current" : ""));
    li.dataset.key = it.key;
    li.tabIndex = 0;
    const art = el("img", "podart");
    art.alt = ""; art.loading = "lazy"; art.referrerPolicy = "no-referrer";
    art.src = it.image || "";
    art.onerror = () => { art.replaceWith(letterIcon(f, "podart")); };
    const info = el("div", "podinfo");
    const src = el("div", "podsrc");
    const name = el("button", "pname", f.title); name.type = "button"; name.dataset.view = "feed:" + f.id;
    src.append(name, el("span", "dot", "·"), el("time", null, ago(it.date)));
    const left = it.pos > 5 && !it.watched ? Math.max(0, (it.ytDur || it.dur) - it.pos) : 0;
    const meta = isLiveNow(it) ? el("div", "podmeta live", "● LIVE") : el("div", "podmeta", it.watched ? "Played" : left ? length(left) + " left" : length(it.ytDur));
    info.append(src, el("h3", "ptitle", it.title), meta);
    if (left && it.ytDur) { const bar = el("span", "podprog"); const fill = el("i"); fill.style.width = Math.min(100, it.pos / it.ytDur * 100) + "%"; bar.append(fill); info.append(bar); }
    const playing = Pod.item && Pod.item.key === it.key && Pod.playing;
    const btn = el("button", "podplay", playing ? "❚❚" : "▶");
    btn.type = "button";
    btn.setAttribute("aria-label", playing ? "Pause" : "Play");
    const notes = el("button", "podnotes");
    notes.type = "button"; notes.title = "Show notes"; notes.setAttribute("aria-label", "Show notes");
    notes.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 5h14M5 10h14M5 15h9"/></svg>';
    const queued = podQueue().includes(it.key);
    const q = el("button", "podq" + (queued ? " on" : ""));
    q.type = "button"; q.title = queued ? "Remove from Up next" : "Add to Up next"; q.setAttribute("aria-label", q.title);
    q.innerHTML = queued ? '<svg viewBox="0 0 24 24"><path d="M4 6h11M4 11h11M4 16h7M14 16l2.5 2.5L21 14"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M4 6h11M4 11h11M4 16h7M18 13v6M15 16h6"/></svg>';
    li.append(art, info, notes, q, btn);
    return li;
  }

  // Swipe an episode sideways to remove it from Podcasts (as played); Undo brings it back
  function removeEpisode(it, row) {
    const before = { watched: it.watched, read: it.read, kept: S.keep.has(it.key) };
    if (Pod.item && Pod.item.key === it.key) $("pb-close").click();
    it.watched = true;
    if (!it.read) { it.read = true; it.readAt = Date.now(); Account.itemChanged(it, "read"); }
    S.keep.delete(it.key);
    saveItems([it]);
    const done = () => { renderCounts(); renderFeeds(); renderList(true); };
    if (row) { row.style.transition = "transform .2s ease, opacity .2s ease"; row.style.opacity = "0"; setTimeout(done, 200); } else done();
    toast("Removed “" + (it.title.length > 40 ? it.title.slice(0, 40) + "…" : it.title) + "”", "Undo", () => {
      it.watched = before.watched;
      if (it.read !== before.read) { it.read = before.read; it.readAt = Date.now(); Account.itemChanged(it, "read"); }
      if (before.kept || before.read) S.keep.add(it.key);
      saveItems([it]);
      done();
    });
  }

  let podSwipe = null, podSwipedAt = 0;
  $("items").addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".post.pod");
    if (!row || (e.pointerType === "mouse" && e.button !== 0)) return;
    podSwipe = { row, x: e.clientX, y: e.clientY, dx: 0, on: false, id: e.pointerId };
  });
  $("items").addEventListener("pointermove", (e) => {
    if (!podSwipe || e.pointerId !== podSwipe.id) return;
    const dx = e.clientX - podSwipe.x, dy = e.clientY - podSwipe.y;
    if (!podSwipe.on) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { podSwipe = null; return; }
      if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      podSwipe.on = true;
      try { podSwipe.row.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
      podSwipe.row.classList.add("swiping");
    }
    podSwipe.dx = dx;
    podSwipe.row.style.transform = "translateX(" + dx + "px)";
    podSwipe.row.style.opacity = String(Math.max(.3, 1 - Math.abs(dx) / podSwipe.row.offsetWidth));
  });
  const endSwipe = (e) => {
    if (!podSwipe || e.pointerId !== podSwipe.id) return;
    const { row, dx, on } = podSwipe;
    podSwipe = null;
    if (!on) return;
    podSwipedAt = Date.now();
    row.classList.remove("swiping");
    const it = S.items.get(row.dataset.key);
    if (it && Math.abs(dx) > row.offsetWidth * .33 && e.type === "pointerup") {
      row.style.transition = "transform .2s ease, opacity .2s ease";
      row.style.transform = "translateX(" + (dx > 0 ? "" : "-") + "110%)";
      removeEpisode(it, row);
    } else {
      row.style.transition = "transform .2s ease, opacity .2s ease";
      row.style.transform = ""; row.style.opacity = "";
      setTimeout(() => { row.style.transition = ""; }, 220);
    }
  };
  $("items").addEventListener("pointerup", endSwipe);
  $("items").addEventListener("pointercancel", endSwipe);
  // The tap that ends a swipe doesn't open or play the episode
  $("items").addEventListener("click", (e) => { if (Date.now() - podSwipedAt < 400 && e.target.closest(".post.pod")) { e.stopPropagation(); e.preventDefault(); } }, true);

  function refreshPodRow(it) {
    const row = document.querySelector('.post.pod[data-key="' + CSS.escape(it.key) + '"]');
    if (row) row.replaceWith(podRow(it));
  }

  // ---------- The player bar ----------

  const Pod = { item: null, mode: "", media: null, frame: null, playing: false, time: 0, dur: 0, rate: 1, lastSave: 0, timer: 0, wantPlay: false, resumes: 0 };
  const RATES = [1, 1.25, 1.5, 1.75, 2];

  async function podPlay(it, at) {
    if (Pod.item && Pod.item.key === it.key) { if (at != null) podSeek(at); else podToggle(); return; }
    podStop();
    stopPlayer();
    Music.stop();
    Pod.item = it;
    Pod.wantPlay = true;
    Pod.resumes = 0;
    if (podQueue().includes(it.key)) setQueue(podQueue().filter(k => k !== it.key));
    Pod.live = isLiveNow(it);
    Pod.dur = Pod.live ? 0 : it.ytDur || it.dur || 0;
    const start = Pod.live ? 0 : at != null ? at : !it.watched && it.pos > 5 && (!Pod.dur || it.pos < Pod.dur - 10) ? it.pos : 0;
    Pod.time = start;
    const f = feedById(it.feedId) || { title: "" };
    $("pb-title").textContent = it.title;
    $("pb-sub").textContent = f.title;
    $("pb-art").src = it.image || "";
    $("podbar").hidden = false;
    $("podmini").hidden = !document.body.classList.contains("podhide");
    $("pm-title").textContent = it.title;
    document.body.classList.add("podding");
    podUi();
    setRead(it, true);
    if (S.view === "podcasts") refreshPodRow(it);
    // Audio only from your own Invidious server; YouTube's player otherwise
    const audio = S.settings.invidious && !Pod.live ? await invidiousAudio(it.video.id) : "";
    if (Pod.item !== it) return;
    if (audio) podAudio(it, audio, start); else podYouTube(it, start);
  }

  async function invidiousAudio(id) {
    const base = S.settings.invidious.replace(/\/+$/, "");
    const api = base + "/api/v1/videos/" + encodeURIComponent(id) + "?local=true";
    let data = null;
    try { data = await (await fetch(api)).json(); } catch (e) {
      try { const [r] = await fetchBatch([api]); if (r.ok) data = JSON.parse(r.body); } catch (e2) { /* none */ }
    }
    const audio = (data && data.adaptiveFormats || []).filter(f => f.url && /^audio\//.test(f.type || ""));
    // mp4 (AAC) plays everywhere, iPhones included; then the best bitrate
    audio.sort((a, b) => (/mp4/.test(b.type) - /mp4/.test(a.type)) || ((+b.bitrate || 0) - (+a.bitrate || 0)));
    if (!audio.length) return "";
    return audio[0].url.startsWith("/") ? base + audio[0].url : audio[0].url;
  }

  function podAudio(it, url, start, plain) {
    Pod.mode = "audio";
    const a = new Audio();
    a.preload = "auto";
    // Skip silence listens to the sound, which needs the server's permission (CORS); without it, plain playback
    if (S.settings.skipSilence && !plain) a.crossOrigin = "anonymous";
    let loaded = false;
    a.addEventListener("loadedmetadata", () => { loaded = true; });
    a.src = url;
    a.playbackRate = Pod.rate;
    a.addEventListener("loadedmetadata", () => { if (start) a.currentTime = start; a.playbackRate = Pod.rate; a.play().catch(() => {}); });
    a.addEventListener("timeupdate", () => podTick(a.currentTime, a.duration));
    a.addEventListener("play", () => { Pod.playing = true; podUi(); });
    a.addEventListener("pause", () => { Pod.playing = false; podTick(a.currentTime, a.duration, true); podUi(); });
    a.addEventListener("ended", podEnded);
    a.addEventListener("error", () => {
      if (Pod.item === it && Pod.mode === "audio" && a.crossOrigin && !loaded) { if (Pod.skipper) { Pod.skipper.stop(); Pod.skipper = null; } Pod.media = null; a.removeAttribute("src"); return podAudio(it, url, start, true); }
      if (Pod.item === it && Pod.mode === "audio") { toast("Your Invidious server couldn't play it; using YouTube's player"); podYouTube(it, Pod.time); } });
    Pod.media = a;
    if (a.crossOrigin) Pod.skipper = silenceSkipper(a);
    $("pb-media").replaceChildren();
    $("podbar").classList.remove("yt");
    mediaSession(it);
  }

  function podYouTube(it, start) {
    Pod.mode = "yt";
    if (Pod.media) { Pod.media.pause(); Pod.media = null; }
    const f = el("iframe");
    const q = new URLSearchParams({ autoplay: "1", enablejsapi: "1", rel: "0", playsinline: "1", controls: "0", origin: location.origin });
    if (start) q.set("start", Math.floor(start));
    f.src = "https://www.youtube-nocookie.com/embed/" + encodeURIComponent(it.video.id) + "?" + q;
    f.title = it.title;
    f.allow = "autoplay; encrypted-media; picture-in-picture";
    f.referrerPolicy = "strict-origin-when-cross-origin";
    f.addEventListener("load", () => {
      clearInterval(Pod.timer);
      let n = 0;
      const hello = () => { if (Pod.frame !== f || ++n > 20) return clearInterval(Pod.timer); try { f.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 2, channel: "widget" }), "*"); } catch (e) {} };
      hello();
      Pod.timer = setInterval(hello, 500);
    });
    Pod.frame = f;
    $("pb-media").replaceChildren(f);
    $("podbar").classList.add("yt");
  }

  function ytCommand(func, args) {
    if (Pod.frame) Pod.frame.contentWindow.postMessage(JSON.stringify({ event: "command", func, args: args || [], id: 2, channel: "widget" }), "*");
  }

  addEventListener("message", (e) => {
    if (!Pod.frame || e.source !== Pod.frame.contentWindow || !/^https:\/\/www\.youtube(-nocookie)?\.com$/.test(e.origin)) return;
    let d;
    try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (err) { return; }
    if (!d || !d.event) return;
    clearInterval(Pod.timer);
    if (d.event === "onError") {
      // Playable only on YouTube
      $("pb-sub").textContent = "Plays only on YouTube · set YouTube fallback to play it here";
      Pod.playing = false; podUi();
      return;
    }
    if (d.event === "initialDelivery" && Pod.rate !== 1) ytCommand("setPlaybackRate", [Pod.rate]);
    const info = d.info || {};
    if (info.videoData && info.videoData.isLive === true && !Pod.live) { Pod.live = true; Pod.dur = 0; }
    if (typeof info.playerState === "number") {
      if (info.playerState === 1) { Pod.playing = true; Pod.resumes = 0; }
      if (info.playerState === 2) {
        // In the Android app, YouTube may pause on its own when BT Feeder goes to the background: if you didn't
        // pause it (bar, notification or headphones), carry on (a few tries, so a real stop isn't fought forever)
        if (window.ReaderApp && Pod.wantPlay && Pod.resumes < 5) { Pod.resumes++; setTimeout(() => ytCommand("playVideo"), 300); return; }
        Pod.playing = false; podTick(Pod.time, Pod.dur, true);
      }
      if (info.playerState === 0) return podEnded();
      podUi();
    }
    if (typeof info.currentTime === "number") podTick(info.currentTime, info.duration);
  });

  function podTick(t, dur, force) {
    const it = Pod.item;
    if (!it || !isFinite(t)) return;
    Pod.time = t;
    it.pos = t;
    if (Pod.live) {
      // A live stream: its length keeps growing. The position is kept, so its recording resumes there
      if (dur && isFinite(dur)) Pod.dur = dur;
      it.livePos = true;
      if (force || Date.now() - Pod.lastSave > 5000) { Pod.lastSave = Date.now(); saveItems([it]); }
      podUi();
      return;
    }
    if (dur && isFinite(dur)) Pod.dur = dur;
    delete it.livePos;
    if (Pod.dur) it.dur = Pod.dur;
    if (force || Date.now() - Pod.lastSave > 5000) { Pod.lastSave = Date.now(); saveItems([it]); }
    podUi();
  }

  function podEnded() {
    const it = Pod.item;
    if (!it) return;
    // A live stream that ended: its recording turns up later as an episode, ready to resume where you were
    if (Pod.live) { it.livePos = true; saveItems([it]); Pod.playing = false; Pod.wantPlay = false; podUi(); toast("The live stream has ended. Its recording will continue from here"); return; }
    it.watched = true;
    it.pos = 0;
    saveItems([it]);
    Pod.playing = false;
    Pod.wantPlay = false;
    podUi();
    if (S.view === "podcasts") refreshPodRow(it);
    renderCounts();
    if (sleepAtEnd()) return;
    if (!playNextQueued()) toast("Finished: " + it.title.slice(0, 60));
  }

  function podToggle() {
    if (!Pod.item) return;
    Pod.wantPlay = !Pod.playing;
    if (Pod.mode === "audio" && Pod.media) { if (Pod.media.paused) Pod.media.play().catch(() => {}); else Pod.media.pause(); }
    else if (Pod.mode === "yt") { ytCommand(Pod.playing ? "pauseVideo" : "playVideo"); Pod.playing = !Pod.playing; podUi(); }
  }

  function podSeek(t) {
    Pod.wantPlay = true;
    t = Math.max(0, Math.min(Pod.dur || t, t));
    if (Pod.mode === "audio" && Pod.media) { Pod.media.currentTime = t; Pod.media.play().catch(() => {}); }
    else if (Pod.mode === "yt") { ytCommand("seekTo", [t, true]); ytCommand("playVideo"); }
    Pod.time = t;
    podUi();
  }

  function podStop() {
    const it = Pod.item;
    if (it) { it.pos = Pod.time; if (Pod.live) it.livePos = true; saveItems([it]); }
    Pod.live = false;
    if (Pod.skipper) { Pod.skipper.stop(); Pod.skipper = null; }
    clearInterval(Pod.timer);
    if (Pod.media) { Pod.media.pause(); Pod.media.removeAttribute("src"); Pod.media.load(); }
    Pod.media = Pod.frame = null;
    Pod.item = null;
    Pod.playing = false;
    Pod.wantPlay = false;
    $("pb-media").replaceChildren();
    setPodBig(false);
    if (it && S.view === "podcasts") refreshPodRow(it);
  }

  function podUi() {
    $("pm-play").innerHTML = Pod.playing ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>';
    $("pm-play").setAttribute("aria-label", Pod.playing ? "Pause" : "Play");
    $("pb-play").innerHTML = Pod.playing ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>';
    $("pb-play").setAttribute("aria-label", Pod.playing ? "Pause" : "Play");
    $("pb-time").textContent = hms(Pod.time);
    $("pb-left").textContent = Pod.live ? (Pod.dur && Pod.dur - Pod.time > 60 ? "-" + hms(Pod.dur - Pod.time) : "● LIVE") : Pod.dur ? "-" + hms(Pod.dur - Pod.time) : "";
    if (!podDragging) $("pb-seek").value = Pod.dur ? Math.round(Pod.time / Pod.dur * 1000) : 0;
    $("pb-rate").textContent = Pod.rate + "×";
    const row = Pod.item && document.querySelector('.post.pod[data-key="' + CSS.escape(Pod.item.key) + '"] .podplay');
    if (row) { row.textContent = Pod.playing ? "❚❚" : "▶"; row.setAttribute("aria-label", Pod.playing ? "Pause" : "Play"); }
    if ("mediaSession" in navigator && Pod.item) navigator.mediaSession.playbackState = Pod.playing ? "playing" : "paused";
    tellApp();
    awake();
  }

  // In the Android app: a media notification (and lock-screen / headphone controls) while the player is open,
  // which also keeps the app running so the episode plays on with the screen off
  // (Music playing instead: the song, with previous / next buttons)
  let toldApp = "";
  function tellApp() {
    const app = window.ReaderApp;
    if (!app) return;
    const f = Pod.item ? feedById(Pod.item.feedId) : null;
    const m = !Pod.item ? Music.nowPlaying() : null;
    const active = !!Pod.item || !!m, playing = Pod.item ? Pod.playing : !!(m && m.playing);
    const title = Pod.item ? Pod.item.title : m ? m.title : "", sub = Pod.item ? (f ? f.title : "") : m ? m.sub : "";
    const state = JSON.stringify([active, playing, Pod.item ? Pod.item.key : m ? m.id : "", title]);
    if (state === toldApp) return;
    toldApp = state;
    try {
      if (app.mediaState2) app.mediaState2(active, playing, title, sub, m ? "music" : "podcast");
      else if (app.mediaState) app.mediaState(active, playing, title, sub);
      else app.setPlaying(playing, title, sub);
    } catch (e) { /* older app */ }
  }

  // The app's notification and headphone buttons: the podcast, or the music when that's what's playing
  window.ReaderPod = {
    toggle: () => Pod.item ? podToggle() : Music.toggle(),
    back: () => Pod.item ? podSeek(Pod.time - 15) : Music.prev(),
    fwd: () => Pod.item ? podSeek(Pod.time + 30) : Music.next()
  };


  // Lock screen / headphone controls (audio mode)
  function mediaSession(it) {
    if (!("mediaSession" in navigator)) return;
    const f = feedById(it.feedId) || { title: "" };
    navigator.mediaSession.metadata = new MediaMetadata({ title: it.title, artist: f.title, artwork: it.image ? [{ src: it.image, sizes: "480x360" }] : [] });
    const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) {} };
    set("play", () => podToggle());
    set("pause", () => podToggle());
    set("seekbackward", () => podSeek(Pod.time - 15));
    set("seekforward", () => podSeek(Pod.time + 30));
    set("seekto", (d) => podSeek(d.seekTime));
  }

  let podDragging = false;
  $("pb-play").onclick = podToggle;
  $("pb-back").onclick = () => podSeek(Pod.time - 15);
  $("pb-fwd").onclick = () => podSeek(Pod.time + 30);
  $("pb-rate").onclick = () => {
    Pod.rate = RATES[(RATES.indexOf(Pod.rate) + 1) % RATES.length];
    if (Pod.media) Pod.media.playbackRate = Pod.rate;
    if (Pod.mode === "yt") ytCommand("setPlaybackRate", [Pod.rate]);
    podUi();
  };
  $("pb-close").onclick = () => { podStop(); podUi(); $("podbar").hidden = true; document.body.classList.remove("podding"); setPodBig(false); podHide(false); };
  // Hide the player while it keeps playing: a small pill (play/pause, title) brings it back.
  // The bar only slides off screen, so YouTube's player inside it keeps going.
  function podHide(on) {
    document.body.classList.toggle("podhide", on);
    $("podmini").hidden = !on || $("podbar").hidden;
    if (on) setPodBig(false);
    awake();
  }
  $("pb-hide").onclick = () => podHide(true);
  $("pm-open").onclick = () => podHide(false);
  $("pm-play").onclick = () => podToggle();
  // Tap the small video to make it big (full width, at the bottom, above the controls); tap again to shrink it.
  // The iframe isn't moved, so the video keeps playing; a layer over it catches the tap.
  function setPodBig(on) {
    $("podbar").classList.toggle("big", on);
    document.body.classList.toggle("podbig", on);
    awake();
    $("pb-media").title = on ? "Make the video small" : "Make the video big";
  }
  $("pb-media").addEventListener("click", () => { if ($("pb-media").querySelector("iframe")) setPodBig(!$("podbar").classList.contains("big")); });
  $("pb-title").onclick = () => { if (Pod.item) openArticle(Pod.item.key); };
  $("pb-seek").addEventListener("input", () => { podDragging = true; if (Pod.dur) $("pb-time").textContent = hms($("pb-seek").value / 1000 * Pod.dur); });
  $("pb-seek").addEventListener("change", () => { podDragging = false; if (Pod.dur) podSeek($("pb-seek").value / 1000 * Pod.dur); });

  // ---------- Reposted X accounts ----------
  // The feed only names a repost's original account by @handle. Its name and picture come from that account's
  // own Nitter feed: looked up once, all at once, and kept for a week (a failed lookup is retried after a day).
  // ---------- X replies: whom a post answers, and that post ----------
  // The feed marks an account's own replies ("R to @…"), but not a reposted or quoted reply, and never includes
  // the post a reply answers. Those come from the post's Nitter page, looked up once (in batches) and kept:
  // post id -> { to: handle | "", parent: { handle, name, id, date, html, image, video } | { unavailable } | null,
  // poll: { options, votes, status } | null (older Nitter servers leave polls out of their feeds), at }
  // | { failed, at } (tried again after a day).
  const XR = new Map();
  const xrWanted = new Map();    // post id -> its account
  const xrAsking = new Set();    // being looked up right now
  let xrBusy = false, xrTimer = 0;
  const xPostId = (it) => (/\/status\/(\d+)/.exec(it.link || "") || [])[1] || "";
  // need: "parent" or "poll" when that's wanted (answers saved before they were looked up don't have it)
  function xReply(id, handle, need) {
    if (!id) return null;
    const r = XR.get(id);
    const stale = !r || (r.failed && Date.now() - r.at > 86400000) ||
      (!r.failed && ((need === "parent" && r.to && r.parent === undefined) || (need === "poll" && r.poll === undefined)));
    if (stale && handle && !xrAsking.has(id)) { xrWanted.set(id, handle); clearTimeout(xrTimer); xrTimer = setTimeout(lookupReplies, 400); }
    return r && !r.failed ? r : null;
  }
  async function lookupReplies() {
    if (xrBusy || !xrWanted.size || !nitterOn()) return;
    xrBusy = true;
    const ids = [...xrWanted.keys()].slice(0, 40);
    const who = ids.map(id => xrWanted.get(id));
    ids.forEach(id => { xrWanted.delete(id); xrAsking.add(id); });
    try {
      const hosts = await nitterHosts();
      const urls = ids.map((id, i) => "https://" + hosts[i % Math.min(3, hosts.length)] + "/" + who[i] + "/status/" + id);
      const results = await fetchBatch(urls);
      results.forEach((r, i) => {
        const t = r && r.ok ? Parse.nitterThread(r.body, r.finalUrl || urls[i]) : null;
        const entry = t ? { to: t.to[0] || "", parent: t.parent, poll: t.poll, at: Date.now() } : { failed: true, at: Date.now() };
        XR.set(ids[i], entry);
        if (!entry.failed) fillReplySlots(ids[i], entry);
        xrAsking.delete(ids[i]);
      });
      joinTalks(ids.filter(id => (XR.get(id) || {}).to));
      // Kept for good, but not without end: the oldest answers go first
      if (XR.size > 3000) [...XR.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, XR.size - 3000).forEach(([k]) => XR.delete(k));
      Store.set("xreplies", Object.fromEntries(XR));
    } catch (e) { /* offline: try again next time */ }
    finally { ids.forEach(id => xrAsking.delete(id)); xrBusy = false; if (xrWanted.size) xrTimer = setTimeout(lookupReplies, 400); }
  }

  // A place for "Comment on @…'s post" (or the post it answers), filled now if it's known or once it's looked up
  function replySlot(kind, id, handle, plain, f) {
    const slot = el("div", "rslot");
    slot.dataset.rslot = id; slot.dataset.kind = kind; slot.dataset.own = handle;
    if (plain) slot.dataset.plain = "1";
    if (f) slot.dataset.feed = f.id;
    const r = xReply(id, handle, kind === "label" || kind === "quoted" ? "" : kind);
    if (r) fillSlot(slot, r);
    return slot;
  }
  function fillSlot(slot, r, later) {
    if (slot.firstChild) return;
    if (slot.dataset.kind === "parent") { if (r.parent) slot.append(parentEl(r.parent, feedById(slot.dataset.feed))); }
    else if (slot.dataset.kind === "poll") { if (r.poll) { slot.append(pollEl(r.poll, true)); if (later) renderList(true); } }
    else if (slot.dataset.kind === "quoted") { if (r.to) slot.append("· reply to @" + r.to); }
    else if (r.to) slot.append(replyEl(r.to, !!slot.dataset.plain, slot.dataset.own));
  }
  function fillReplySlots(id, r) {
    for (const slot of document.querySelectorAll('.rslot[data-rslot="' + id + '"]')) fillSlot(slot, r, true);
  }

  // The post a reply answers, above the reply in the reading view: its account, time, text and picture.
  // Tapping it opens that post here, in BT Feeder.
  function parentEl(p, f) {
    if (p.unavailable) return el("div", "xparent gone", p.unavailable);
    const card = el("div", "xparent");
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", "Open the post it replies to");
    card.onclick = () => openPost(p, f ? f.id : "");
    card.onkeydown = (e) => { if (e.key === "Enter") { e.stopPropagation(); card.onclick(); } };
    card.append(el("div", "plabel", "The post it replies to"));
    const prof = p.handle ? xProfile(p.handle) : null;
    const head = el("div", "qhead");
    head.append(avatar(repostFeed(p.handle, prof && prof.icon ? { ...prof, name: p.name || prof.name } : { name: p.name || p.handle }), "qav"),
      el("b", null, p.name || (prof && prof.name) || "@" + p.handle), el("span", null, "@" + p.handle + (p.date ? " · " + ago(p.date) : "")));
    card.append(head);
    const text = Parse.plain(p.html, 2000);
    if (text) card.append(el("p", "qtext", text));
    if (p.image) {
      const box = el("div", "qmedia");
      const img = el("img"); img.src = p.image; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
      img.onerror = () => { if (p.video) img.remove(); else box.remove(); };
      box.append(img);
      if (p.video) box.append(playBadge());
      card.append(box);
    }
    return card;
  }

  const XP = new Map();          // handle (lower case) -> { name, icon, at, failed }
  const xpWanted = new Set();
  let xpTimer = 0, xpBusy = false;
  const repostOf = (it) => { const m = /^RT @([A-Za-z0-9_]{1,15})/.exec(it.title || "") || /^@([A-Za-z0-9_]{1,15})$/.exec(it.author || ""); return m ? m[1] : ""; };
  const repostFeed = (handle, prof) => ({ title: prof && prof.name ? prof.name : handle, icon: prof && prof.icon, siteUrl: "https://x.com/" + handle, url: "https://x.com/" + handle });

  function xProfile(handle) {
    const p = XP.get(handle.toLowerCase());
    const fresh = p && Date.now() - p.at < (p.failed ? 86400000 : 7 * 86400000);
    if (!fresh) { xpWanted.add(handle); clearTimeout(xpTimer); xpTimer = setTimeout(lookupProfiles, 300); }
    return p && !p.failed ? p : null;
  }

  // "Replying to @handle" on a reply, so it reads as a comment on someone's post rather than a post of its own.
  // Tapping the handle (or holding it) shows that account.
  // A reply to the author's own post continues their thread instead.
  function replyEl(h, plain, own) {
    const row = el("div", "replyto");
    const a = el(plain ? "b" : "a", null, "@" + h);
    if (!plain) { a.href = "https://x.com/" + h; a.target = "_blank"; a.rel = "noopener noreferrer"; a.dataset.xh = h; }
    if (own && own.toLowerCase() === h.toLowerCase()) row.append("Continues ", a, "’s thread");
    else row.append("Replying to ", a);
    return row;
  }

  // An X poll: each choice with its share of the votes as a bar (the leading one stands out), then the
  // vote count and whether it's still open. Voting happens on X.
  function pollEl(poll, full) {
    const box = el("div", "poll" + (full ? " full" : ""));
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Poll");
    const top = Math.max(...poll.options.map(o => o.pct));
    const voted = poll.votes > 0;
    for (const o of poll.options) {
      const row = el("div", "pollopt" + (voted && o.pct === top ? " lead" : ""));
      const bar = el("span", "pollbar"); bar.style.width = (voted ? o.pct : 0) + "%";
      row.append(bar, el("span", "polllabel", o.label), el("span", "pollpct", voted ? o.pct + "%" : ""));
      box.append(row);
    }
    const info = [poll.votes.toLocaleString() + (poll.votes === 1 ? " vote" : " votes")];
    if (poll.status) info.push(poll.status);
    box.append(el("div", "pollinfo", info.join(" · ")));
    return box;
  }

  // A quoted post in the timeline: one small strip, so it reads as part of the post quoting it and not as a post of
  // its own. Tapping it opens the quoted post, whole.
  function quoteStrip(it, textOnly) {
    const q = it.quote;
    const card = el("div", "quote strip");
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", "Open the quoted post");
    if (q.image && !textOnly) card.append(thumbEl(q.image, q.video));
    const box = el("div", "qbox"), line = el("div", "qline");
    const prof = q.handle && !q.name ? xProfile(q.handle) : null;
    const name = el("b", null, q.name || (prof && prof.name) || "@" + q.handle);
    if (q.handle) name.dataset.xh = q.handle;
    line.append(el("span", "qwho"));
    line.lastChild.append("Quoting ", name);
    // A quoted comment (a reply to someone's post) says so; the feed doesn't tell, so it's looked up once
    if (q.id) line.append(replySlot("quoted", q.id, q.handle, true));
    box.append(line);
    const text = Parse.plain(q.html, 200).replace(/\s+/g, " ");
    box.append(el("div", "qsnip", (text || (q.poll ? "Poll" : q.video ? "Video" : q.image ? "Picture" : "Post"))));
    card.append(box);
    return card;
  }

  // A quoted post, framed like on X: its account (picture, name, @handle), text and picture or video.
  // The whole card opens the quoted post on X.
  function quoteEl(it, full, textOnly) {
    const q = it.quote;
    const card = el("div", "quote" + (full ? " full" : ""));
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", "Open the quoted post");
    const prof = q.handle ? xProfile(q.handle) : null;
    const head = el("div", "qhead");
    if (q.handle) head.dataset.xh = q.handle;
    head.append(avatar(repostFeed(q.handle, prof && prof.icon ? { ...prof, name: q.name || prof.name } : { name: q.name || q.handle }), "qav"),
      el("b", null, q.name || (prof && prof.name) || "@" + q.handle), el("span", null, "@" + q.handle));
    card.append(head);
    // A quoted comment (a reply to someone's post) says so; the feed doesn't tell, so it's looked up once
    if (q.id) card.append(replySlot("label", q.id, q.handle, true));
    const text = Parse.plain(q.html, full ? 2000 : 400);
    if (text) card.append(el("p", "qtext", text));
    if (q.poll) card.append(pollEl(q.poll));
    if (q.image && !textOnly) {
      const box = el("div", "qmedia");
      const img = el("img"); img.src = q.image; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
      // A video keeps its box and ▶ even if the thumbnail doesn't load; a picture that fails goes
      img.onerror = () => { if (q.video) img.remove(); else box.remove(); };
      box.append(img);
      if (q.video) box.append(playBadge());
      card.append(box);
    }
    return card;
  }

  // ---------- An X account's card: tap (or hold-press) a name or picture ----------
  // Its picture, name, bio and follower counts (from the account's Nitter page, kept for a day), with Follow
  // (or See posts, when you follow it), Block and Open on X. Blocking hides that account's reposts and the posts
  // quoting it, everywhere; unblock here or from the menu.
  let holdTimer = 0, holdAt = null, heldUntil = 0;
  const xFollowed = (h) => S.feeds.find(f => f.x && f.x.toLowerCase() === h.toLowerCase());
  const XB = new Map();          // handle (lower case) -> { bio, followers, following, posts, joined, location, website, banner, icon, name, at } | { failed: why, at }

  // Through your X session first when it's set up, then the account's Nitter page. Kept for a day; a failure for
  // five minutes.
  async function xBio(h) {
    const k = h.toLowerCase(), had = XB.get(k);
    if (had && Date.now() - had.at < (had.failed ? 300000 : 86400000)) return had;
    let got = null, why = "", asked = nitterOn();
    if (xSessionOn()) {
      if (Date.now() < xPause) why = xPauseWhy || "the X session is paused for now";
      else {
        let r = null;
        asked = true;
        try { await xapiCall(S.settings.xAuth, [{ handle: h, id: "" }], (x) => { r = x; }, "profile"); }
        catch (e) { why = e.message; }
        if (r && r.ok) { got = Parse.xAccount(r.body); if (got && learnProfiles([{ handle: h, name: got.name, icon: got.icon }])) renderList(true); if (!got) why = "X's answer had no profile I could read"; }
        else if (r) why = r.error || "";
        if (r && r.status === 404) { const gone = { failed: why, at: Date.now() }; XB.set(k, gone); return gone; }
      }
    }
    if (!got && nitterOn()) { got = await nitterBio(h); if (!got) why = why || "the Nitter servers didn't answer"; }
    const res = got ? { ...got, at: Date.now() } : { failed: why || (xSessionOn() ? "X didn't answer" : "Nitter is off in Settings, and no X session is set up"), at: Date.now() };
    if (asked) XB.set(k, res);
    return res;
  }

  async function nitterBio(h) {
    const f = xFollowed(h);
    const hosts = [f ? host(f.url) : "", ...(await nitterHosts())].filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 3);
    let got = null;
    try {
      const results = await fetchBatch(hosts.map(x => "https://" + x + "/" + h));
      for (let i = 0; i < results.length && !got; i++) if (results[i].ok) got = parseXBio(results[i].body, "https://" + hosts[i]);
    } catch (e) { /* offline */ }
    return got;
  }

  // A Nitter profile page -> what the card shows
  function parseXBio(html, base) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const card = doc.querySelector(".profile-card");
    if (!card) return null;
    const txt = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent.replace(/\s+/g, " ").trim() : ""; };
    const abs = (u) => { try { return u ? new URL(u, base).href : ""; } catch (e) { return ""; } };
    const bioEl = doc.querySelector(".profile-bio");
    const site = doc.querySelector(".profile-website a");
    const joined = doc.querySelector(".profile-joindate span[title]");
    return {
      name: txt(".profile-card-fullname"),
      bio: bioEl ? bioEl.innerText || bioEl.textContent.trim() : "",
      followers: txt(".profile-statlist .followers .profile-stat-num"),
      following: txt(".profile-statlist .following .profile-stat-num"),
      posts: txt(".profile-statlist .posts .profile-stat-num"),
      location: txt(".profile-location"),
      website: site ? site.getAttribute("href") || "" : "",
      joined: joined ? joined.textContent.replace(/\s+/g, " ").trim() : "",
      icon: abs((doc.querySelector(".profile-card-avatar img") || {}).getAttribute?.("src")),
      banner: abs((doc.querySelector(".profile-banner img") || {}).getAttribute?.("src"))
    };
  }

  let xpOpen = "";
  async function accountMenu(h) {
    heldUntil = Date.now() + 800;      // the click that ends a hold-press doesn't open anything
    const d = $("xprof-dialog");
    if (d.open && xpOpen === h) return;
    xpOpen = h;
    const fill = (found) => {
      if (xpOpen !== h) return;
      const bio = found && !found.failed ? found : null;
      const prof = xProfile(h) || {}, followed = xFollowed(h);
      const blocked = (S.settings.xBlocked || []).some(b => b.toLowerCase() === h.toLowerCase());
      const name = (bio && bio.name) || prof.name || (followed && followed.title) || "@" + h;
      const box = $("xp-body");
      box.textContent = "";
      const banner = el("div", "xp-banner");
      if (bio && bio.banner) { const b = el("img"); b.src = bio.banner; b.alt = ""; b.referrerPolicy = "no-referrer"; b.onerror = () => b.remove(); banner.append(b); }
      const face = avatar(repostFeed(h, { name, icon: (bio && bio.icon) || prof.icon || (followed && followed.icon) }), "xp-av");
      const head = el("div", "xp-head");
      head.append(el("h2", null, name), el("span", "xp-handle", "@" + h + (followed ? " · You follow" : "")));
      box.append(banner, face, head);
      if (bio && bio.bio) { const p = el("p", "xp-bio"); linkify(p, bio.bio, { x: h }); box.append(p); }
      const meta = [bio && bio.location, bio && bio.joined].filter(Boolean);
      if (meta.length || (bio && bio.website)) {
        const m = el("p", "xp-meta", meta.join(" · "));
        if (bio && bio.website) { if (meta.length) m.append(" · "); m.append(linkEl(bio.website, shortUrl(bio.website))); }
        box.append(m);
      }
      if (bio) {
        const st = el("div", "xp-stats");
        const stat = (n, label) => { if (!n) return; const s2 = el("span"); s2.append(el("b", null, n), " " + label); st.append(s2); };
        stat(bio.following, "Following"); stat(bio.followers, "Followers"); stat(bio.posts, "Posts");
        if (st.children.length) box.append(st);
      } else box.append(el("p", "xp-loading", found ? "Couldn't load the bio and follower count: " + found.failed.replace(/\.$/, "") + "." : "Loading bio and followers…"));
      const acts = el("div", "actions xp-acts");
      const follow = el("button", "btn primary", followed ? "See posts" : "Follow");
      follow.type = "button";
      follow.onclick = async () => {
        d.close();
        if (followed) return selectView("feed:" + followed.id);
        toast("Following @" + h + "…");
        try {
          const [found] = await lookupX(h);
          $("add-group").value = ""; $("add-podcast").checked = false;
          await addFeed(found.url, found.parsed, found.x);
        } catch (e) { toast(e.message || "Couldn't follow @" + h); }
      };
      const block = el("button", "btn" + (blocked ? "" : " danger"), blocked ? "Unblock" : "Block");
      block.type = "button";
      block.onclick = () => { d.close(); setBlocked(h, !blocked); };
      const onX = el("a", "btn", "Open on X");
      onX.href = "https://x.com/" + h; onX.target = "_blank"; onX.rel = "noopener noreferrer";
      acts.append(block, el("span", "grow"), onX, follow);
      box.append(acts);
    };
    fill(undefined);
    if (!d.open) d.showModal();
    fill(await xBio(h));
  }
  $("xp-close").onclick = () => $("xprof-dialog").close();
  $("xprof-dialog").addEventListener("close", () => { xpOpen = ""; });

  function setBlocked(h, on) {
    const list = (S.settings.xBlocked || []).filter(b => b.toLowerCase() !== h.toLowerCase());
    if (on) list.push(h);
    if (list.length) S.settings.xBlocked = list; else delete S.settings.xBlocked;
    saveSettings();
    applyBlocked();
    renderCounts();
    renderList(true);
    if (on) toast("Blocked @" + h + ": their reposts and quotes are hidden", "Undo", () => setBlocked(h, false));
    else toast("Unblocked @" + h);
  }

  const heldTarget = (e) => e.target.closest && e.target.closest("[data-xh]");
  document.addEventListener("pointerdown", (e) => {
    const t = heldTarget(e);
    clearTimeout(holdTimer);
    if (!t || e.button > 0 || S.opening) return;
    holdAt = { x: e.clientX, y: e.clientY };
    holdTimer = setTimeout(() => accountMenu(t.dataset.xh), 550);
  });
  document.addEventListener("pointermove", (e) => { if (holdAt && Math.hypot(e.clientX - holdAt.x, e.clientY - holdAt.y) > 10) { clearTimeout(holdTimer); holdAt = null; } });
  for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, () => { clearTimeout(holdTimer); holdAt = null; });
  // A long-press on a phone, or a right-click
  document.addEventListener("contextmenu", (e) => { const t = heldTarget(e); if (!t) return; e.preventDefault(); clearTimeout(holdTimer); accountMenu(t.dataset.xh); });
  // A tap opens the card too (instead of x.com, or the account's page)
  document.addEventListener("click", (e) => {
    const t = heldTarget(e);
    if (!t || e.button > 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault(); e.stopPropagation();
    if (Date.now() < heldUntil) return;
    accountMenu(t.dataset.xh);
  }, true);

  // Any other link to an X post (inside a post's text, a reply, a thread) also opens on Nitter
  const toNitter = (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || !X_POST.test(a.href)) return;
    const cur = S.current && S.items.get(S.current);
    a.href = viewLink(a.href, cur && feedById(cur.feedId));
  };
  document.addEventListener("click", toNitter, true);
  document.addEventListener("auxclick", toNitter, true);

  // Muted words, from the menu: posts containing any of them are hidden everywhere
  function applyMuted() { const n = words(S.settings.mutedWords).length; $("muted-btn").textContent = "Muted words: " + (n || "None"); }
  $("muted-btn").onclick = async () => {
    const r = await ask({ title: "Muted words", text: "Posts containing any of these words or phrases are hidden from every feed. Separate them with commas.",
      input: S.settings.mutedWords || "", placeholder: "spoilers, giveaway, …", ok: "Save", extra: S.settings.mutedWords ? "Clear all" : "" });
    if (r.action === "cancel") return;
    const v = r.action === "extra" ? "" : words(r.value).join(", ");
    if (v) S.settings.mutedWords = v; else delete S.settings.mutedWords;
    saveSettings(); applyMuted(); renderCounts(); renderList(true);
    toast(v ? "Muted " + words(v).length + " word" + (words(v).length === 1 ? "" : "s") : "No muted words");
  };

  // Blocked accounts, from the menu: untick to unblock
  function applyBlocked() { const n = (S.settings.xBlocked || []).length; $("blocked-btn").textContent = "Blocked accounts: " + (n || "None"); }
  $("blocked-btn").onclick = () => {
    const box = $("blocked-choices");
    box.textContent = "";
    const list = S.settings.xBlocked || [];
    $("blocked-none").hidden = !!list.length;
    for (const h of list) {
      const l = el("label", "check"), c = el("input");
      c.type = "checkbox"; c.value = h; c.checked = true;
      l.append(c, " @" + h);
      box.append(l);
    }
    $("blocked-dialog").showModal();
  };
  $("blocked-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const keep = [...$("blocked-choices").querySelectorAll("input:checked")].map(c => c.value);
    if (keep.length) S.settings.xBlocked = keep; else delete S.settings.xBlocked;
    saveSettings(); applyBlocked(); renderCounts(); renderList(true);
    $("blocked-dialog").close();
  });
  $("blocked-cancel").onclick = () => $("blocked-dialog").close();

  // The quoted post on its own, in the reading view: its account, full text, pictures, and its video playing
  // in BT Feeder's player. It's shown, never saved.
  function openQuote(parent) {
    const q = parent && parent.quote;
    if (!q) return;
    openArticle({
      virtual: true,
      key: "quote:" + (q.id || parent.key),
      feedId: parent.feedId,
      id: "x:" + q.id,
      title: Parse.plain(q.html, 90) || "@" + q.handle,
      link: q.id ? "https://x.com/" + q.handle + "/status/" + q.id : "https://x.com/" + q.handle,
      date: 0,
      author: "@" + q.handle,
      html: q.html,
      image: q.image,
      video: q.video && q.id ? { kind: "x", id: q.id } : null,
      read: true,
      poll: q.poll || null,
      quoteAuthor: { handle: q.handle, name: q.name, id: q.id }
    });
  }

  // The post a comment answers, opened from the comment's card
  function openAbove(it) {
    const t = talkOf(it, feedById(it.feedId) || {}), p = t && t.above;
    if (p) openPost(p, it.feedId); else openArticle(it.key);
  }

  // Your saved copy of an X post, if you have it: from its author's feed, or from this one
  function savedPost(handle, id, feedId) {
    const pf = handle && xFollowed(handle);
    return (id && ((pf && S.items.get(pf.id + "|x:" + id)) || S.items.get(feedId + "|x:" + id))) || null;
  }

  // An X post found by a lookup, opened in the app: your saved copy if you have it, else on its own like a quoted post
  function openPost(p, feedId) {
    const mine = savedPost(p.handle, p.id, feedId);
    if (mine) return openArticle(mine.key);
    openArticle({
      virtual: true,
      key: "above:" + (p.id || p.handle),
      feedId,
      id: "x:" + p.id,
      title: Parse.plain(p.html, 90) || "@" + p.handle,
      link: p.id ? "https://x.com/" + p.handle + "/status/" + p.id : "https://x.com/" + p.handle,
      date: p.date || 0,
      author: "@" + p.handle,
      html: p.html,
      image: p.image,
      video: p.video && p.id ? { kind: "x", id: p.id } : null,
      read: true,
      quoteAuthor: { handle: p.handle, name: p.name, id: p.id }
    });
  }

  // Names and pictures that came with X's own answers (who wrote a reposted or quoted post, an opened account card):
  // no lookup needed for those. Returns whether any is new.
  function learnProfiles(people) {
    let fresh = false;
    for (const p of people || []) {
      const k = p.handle.toLowerCase(), had = XP.get(k);
      xpWanted.delete(p.handle);
      if (!p.name || (had && !had.failed && had.name === p.name && had.icon === p.icon && Date.now() - had.at < 86400000)) continue;
      if (!had || had.failed || had.name !== p.name || had.icon !== p.icon) fresh = true;
      XP.set(k, { name: p.name, icon: p.icon || "", at: Date.now() });
    }
    if (fresh) Store.set("xprofiles", Object.fromEntries(XP));
    return fresh;
  }

  async function lookupProfiles() {
    if (xpBusy || !xpWanted.size || !nitterOn()) return;
    xpBusy = true;
    const handles = [...xpWanted].slice(0, 40);
    handles.forEach(h => xpWanted.delete(h));
    try {
      const hosts = await nitterHosts();
      const urls = handles.map((h, i) => "https://" + hosts[i % Math.min(3, hosts.length)] + "/" + h + "/rss");
      const results = await fetchBatch(urls);
      results.forEach((r, i) => {
        const parsed = r.ok && Parse.parseFeed(r.body, urls[i]);
        XP.set(handles[i].toLowerCase(), parsed ? { name: Parse.xName(parsed.title) || "@" + handles[i], icon: parsed.icon || "", at: Date.now() } : { failed: true, at: Date.now() });
      });
      Store.set("xprofiles", Object.fromEntries(XP));
      renderList(true);
    } catch (e) { /* offline: try again next time */ }
    finally { xpBusy = false; if (xpWanted.size) xpTimer = setTimeout(lookupProfiles, 300); }
  }

  // ---------- Menus ----------
  // A list of choices in a popup. items: { label, hint, fn, danger, on, keep } (keep: stays open after the tap),
  // or { node } for anything else. Returns the popup's body, to add to.
  function menu(title, sub, items) {
    const d = $("a-menu"), body = $("a-menu-body");
    body.textContent = "";
    if (title) body.append(el("h2", null, title));
    if (sub) body.append(el("p", null, sub));
    d.setAttribute("aria-label", title || "More");
    const list = el("div", "mmenu");
    for (const it of items) {
      if (!it) continue;
      if (it.node) { list.append(it.node); continue; }
      if (it.sep) { list.append(el("hr")); continue; }
      const b = el("button", "mmitem" + (it.icon ? " pic" : "") + (it.danger ? " danger" : "") + (it.on != null ? " tick" + (it.on ? " on" : "") : ""));
      b.type = "button";
      if (it.icon) b.innerHTML = ICONS[it.icon];
      b.append(el("span", null, it.label));
      if (it.hint) b.append(el("small", null, it.hint));
      b.onclick = () => { if (!it.keep) d.close(); it.fn(b); };
      list.append(b);
    }
    body.append(list);
    // (A post's ⋯ has no title and no Close: a tap beside it, Back or Escape closes it)
    if (!title) { if (!d.open) d.showModal(); return body; }
    const close = el("button", "btn", "Close");
    close.type = "button";
    close.onclick = () => d.close();
    const row = el("div", "actions");
    row.append(close);
    body.append(row);
    if (!d.open) d.showModal();
    return body;
  }

  // ⋯ on a post in the list: everything that isn't star, read later or share
  function postMenu(it) {
    const f = feedById(it.feedId) || { title: "" }, unread = cardUnread(it.key);
    const open = (then) => () => setTimeout(() => { openArticle(it.key); then(); }, 0);
    const others = new Set(whoElse(it).map(i => i.feedId)).size, away = f.snoozeUntil > Date.now();
    menu("", "", [
      { icon: "speak", label: "Listen to this post", fn: open(() => { if (!Speak.on) listen(); }) },
      { icon: "globe", label: "Translate", hint: langName(myLang()), fn: open(translateOpen) },
      canFull(it, f) ? { icon: "text", label: "Show the full article", fn: open(() => { if (!RM.full) loadFull(it, f); }) } : null,
      { icon: "pen", label: hasNotes(it) ? "Highlights and note" : "Highlight or add a note", fn: () => setTimeout(() => editNote(it), 0) },
      { sep: true },
      others ? { icon: "compare", label: "Who else posted about this", hint: others + (others === 1 ? " account" : " accounts"), fn: () => selectView("who:" + it.key) } : null,
      { icon: "bell", label: "Alerts from " + (f.x ? "X" : "this account"), hint: f.notify ? "On" : "Off", fn: async () => { if (await setNotify(f, !f.notify)) toast(f.notify ? "You'll be alerted when " + f.title + " posts" : "No more alerts from " + f.title); } },
      away ? { icon: "moon", label: "Show this account again", fn: () => hideFor(f, 0) } : { icon: "moon", label: "Hide this account for a while", fn: () => setTimeout(() => hideMenu(f), 0) },
      { sep: true },
      { icon: "read", label: unread ? "Mark as read" : "Mark as unread", fn: () => setRead(it, unread) },
      it.link ? { icon: "open", label: "Open on " + (host(viewLink(it.link, f)) || "its site"), fn: () => window.open(viewLink(it.link, f), "_blank", "noopener") } : null
    ]);
  }

  // ---------- Who else posted about this ----------
  // Posts of other accounts within three days that link to the same page, quote or answer the same post, or share enough
  // of the words that are rare in everything posted in those days (names, places, numbers). Worked out on this device.
  const COMMON = new Set(("the and for that with this from have has are was were will not but you your our out its his her she him they them their what when who how why can all new more than about into over after just like "
    + "been being would could should there here where which while also some any one two get got make made says said say now today via amp per day week year first last best people time back still even only most "
    + "les des une est pour dans par sur pas que qui aux avec son ses plus vous nous und der die das ist mit von den ein eine nicht auf für los las del una con por para como más").split(/\s+/));
  const wordCache = new WeakMap();
  function topicWords(it) {
    let w = wordCache.get(it);
    if (w) return w;
    // (an X post's title only repeats its text; a title cut short ends in half a word)
    const title = it.id && it.id.startsWith("x:") ? "" : (it.title || "").replace(/\S*…$/, "") + " ";
    const text = (title + Parse.plain((it.html || "").slice(0, 3000), 400)).replace(/https?:\/\/\S+|^R to @\w+:|^RT @\w+:/g, " ").toLowerCase();
    w = new Set();
    for (let x of text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []) {
      if (/['’]s$/.test(x)) x = x.slice(0, -2);
      if ((x.length > 2 || /^\d\d/.test(x)) && !COMMON.has(x)) w.add(x);
    }
    wordCache.set(it, w);
    return w;
  }
  // Their words are worked out ahead, a few at a time while nothing else is going on, so ⋯ opens at once
  let warming = false, warmTimer = 0;
  function warmWords(now) {
    if (warming) return;
    clearTimeout(warmTimer);
    if (!now || S.refreshing || S.opening) { warmTimer = setTimeout(warmWords, 2500, true); return; }
    const since = Date.now() - 4 * 86400000, todo = [...S.items.values()].filter(i => i.date > since && !wordCache.has(i));
    if (!todo.length) return;
    warming = true;
    const go = (d) => {
      if (S.refreshing) { warming = false; return warmWords(); }
      do { const i = todo.pop(); if (i) { topicWords(i); sameSubject(i); } } while (todo.length && d.timeRemaining() > 3);
      if (todo.length) idle(go); else warming = false;
    };
    idle(go);
  }
  const subjectCache = new WeakMap();
  function sameSubject(it) {
    const had = subjectCache.get(it);
    if (had) return had;
    const out = new Set([it.link && it.link.replace(/^https?:\/\/(www\.)?|[?#].*$|\/$/g, "")]), f = feedById(it.feedId);
    if (f && f.x) { const id = xPostId(it); if (id) out.add(id); if (it.re) out.add(it.re); }
    if (it.quote && it.quote.id) out.add(it.quote.id);
    for (const m of (it.html || "").matchAll(/href="https?:\/\/(?:www\.)?([^"?#]{12,}?)\/?(?:[?#][^"]*)?"/g)) if (!/^t\.co|^(x|twitter)\.com|nitter/.test(m[1]) && m[1].slice(m[1].indexOf("/")).length > 9 && m[1].includes("/")) out.add(m[1]);
    out.delete(""); out.delete(undefined); out.delete(null);
    subjectCache.set(it, out);
    return out;
  }
  const whoCache = new Map();
  function whoElse(it) {
    const had = whoCache.get(it.key);
    if (had && Date.now() - had.at < 60000) return had.list;
    const hide = hider(), near = [...S.items.values()].filter(i => Math.abs(i.date - it.date) < 3 * 86400000 && !hide(i));
    const often = new Map();
    for (const i of near) for (const w of topicWords(i)) often.set(w, (often.get(w) || 0) + 1);
    const weight2 = (w) => Math.log(1 + near.length / (often.get(w) || 1)) ** 2;
    const size = (words) => { let n = 0; for (const w of words) n += weight2(w); return Math.sqrt(n); };
    const mine = topicWords(it), mySize = size(mine), subject = sameSubject(it), found = new Map();
    for (const i of near) {
      if (i.feedId === it.feedId) continue;
      let score = 0;
      for (const x of sameSubject(i)) if (subject.has(x)) { score = 2; break; }
      if (!score) {
        const words = topicWords(i);
        let shared = 0, n = 0;
        for (const w of words) if (mine.has(w)) { shared++; n += weight2(w); }
        if (shared < 3) continue;
        score = n / (mySize * size(words));
        if (score < .2) continue;
      }
      const best = found.get(i.feedId);
      if (!best || score > best.score) found.set(i.feedId, { it: i, score });
    }
    const list = [...found.values()].sort((a, b) => b.score - a.score).slice(0, 20).map(x => x.it);
    whoCache.set(it.key, { at: Date.now(), list });
    return list;
  }
  const whoKeys = (key) => { const it = S.items.get(key); return new Set(it ? [key, ...whoElse(it).map(i => i.key)] : []); };

  // ---------- Read later ----------

  function setLater(it, on, tell) {
    if (!it || it.virtual) return;
    it.later = on;
    it.laterAt = on ? Date.now() : 0;
    saveItems([it]);
    const row = document.querySelector('.post[data-key="' + CSS.escape(it.key) + '"] .pact.later');
    if (row) { row.setAttribute("aria-pressed", on); row.title = on ? "Remove from Read later" : "Read later"; row.setAttribute("aria-label", row.title); }
    renderCounts();
    if (S.current === it.key) syncReaderButtons(it);
    if (S.view === "later" && !document.body.classList.contains("reading")) renderList(true);
    if (tell) toast(on ? "Saved to Read later" : "Removed from Read later", "Undo", () => setLater(it, !on));
  }

  // ---------- Notes and tags on starred posts ----------

  const tagList = (s) => [...new Set((s || "").split(/[,\s]+/).map(t => t.replace(/^#+/, "").trim().toLowerCase()).filter(Boolean))].slice(0, 12);

  const hasNotes = (it) => !!(it.note || (it.tags && it.tags.length) || (it.hl && it.hl.length));

  function noteEl(it) {
    const box = el("div", "pnote");
    for (const t of (it.hl || []).slice(0, 3)) box.append(el("blockquote", null, t));
    if (it.hl && it.hl.length > 3) box.append(el("p", "muted", "and " + (it.hl.length - 3) + " more"));
    if (it.tags && it.tags.length) {
      const tags = el("div", "ptags");
      for (const t of it.tags) { const b = el("button", "ptag", "#" + t); b.type = "button"; b.dataset.tag = t; tags.append(b); }
      box.append(tags);
    }
    if (it.note) box.append(el("p", null, it.note));
    return box;
  }

  // Passages you highlighted in a post. They're kept with the star, like notes, and drawn in the open post wherever
  // their text is found (spaces and line breaks don't matter)
  function saveHighlights(it, list) {
    if (list.length) it.hl = list; else delete it.hl;
    if (list.length && !it.star) setStar(it, true);
    else { saveItems([it]); Account.itemChanged(it, "star"); }
    redrawRow(it);
    renderCounts();
    if (S.current === it.key) { const c = $("article").querySelector(".content"); if (c) drawHighlights(c, it); }
  }
  function drawHighlights(content, it) {
    for (const m of content.querySelectorAll("mark.hl")) m.replaceWith(...m.childNodes);
    content.normalize();
    (it.hl || []).forEach((text, i) => {
      // All the text, with each character's place in the page; runs of spaces count as one
      const spots = [];
      let all = "", space = true;
      const walk = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let n; (n = walk.nextNode());) {
        for (let k = 0; k < n.data.length; k++) {
          const c = /\s/.test(n.data[k]) ? " " : n.data[k];
          if (c === " " && space) continue;
          space = c === " ";
          all += c; spots.push([n, k]);
        }
        // Words of two paragraphs don't run together
        if (!space && n.parentNode.lastChild === n) { all += " "; spots.push([n, n.data.length]); space = true; }
      }
      const want = text.replace(/\s+/g, " ").trim(), at = all.indexOf(want);
      if (!want || at < 0) return;
      const parts = new Map();
      for (const [n, k] of spots.slice(at, at + want.length)) { const r = parts.get(n); if (r) r[1] = k + 1; else parts.set(n, [k, k + 1]); }
      for (const [n, [from, to]] of parts) {
        if (from >= n.data.length) continue;
        const mid = n.splitText(from);
        mid.splitText(Math.min(to, n.data.length + mid.data.length) - from);
        const m = el("mark", "hl");
        m.dataset.hl = i;
        mid.replaceWith(m);
        m.append(mid);
      }
    });
  }
  // Select text in the open post: a Highlight button
  let picked = "";
  const pickedText = () => {
    const sel = getSelection(), content = $("article").querySelector(".content"), it = S.items.get(S.current);
    if (!sel || sel.isCollapsed || !content || !it || it.virtual || !document.body.classList.contains("reading") || !content.contains(sel.getRangeAt(0).commonAncestorContainer)) return "";
    const t = sel.toString().replace(/\s+/g, " ").trim();
    return t.length > 1 && t.length <= 2000 ? t : "";
  };
  document.addEventListener("selectionchange", () => {
    const t = pickedText();
    if (t) picked = t;
    $("hl-btn").hidden = !t;
  });
  $("hl-btn").addEventListener("pointerdown", (e) => e.preventDefault());     // the selection stays
  $("hl-btn").onclick = () => {
    const it = S.items.get(S.current), t = picked;
    $("hl-btn").hidden = true;
    if (!it || !t) return;
    getSelection().removeAllRanges();
    if ((it.hl || []).includes(t)) return;
    saveHighlights(it, [...(it.hl || []), t].slice(-50));
    toast("Highlighted", "Undo", () => saveHighlights(it, (it.hl || []).filter(x => x !== t)));
  };
  $("article").addEventListener("click", (e) => {
    const m = e.target.closest("mark.hl"), it = S.items.get(S.current);
    if (!m || !it || e.target.closest("a") || !getSelection().isCollapsed) return;
    const t = (it.hl || [])[+m.dataset.hl];
    if (!t) return;
    menu("", "", [
      { icon: "pen", label: "Add a note", fn: () => setTimeout(() => editNote(it), 0) },
      { icon: "text", label: "Copy", fn: () => navigator.clipboard.writeText(t).then(() => toast("Copied"), () => toast("Couldn't copy")) },
      { icon: "out", label: "Remove highlight", danger: true, fn: () => saveHighlights(it, it.hl.filter(x => x !== t)) }
    ]);
  });

  function editNote(it) {
    if (!it || it.virtual) return;
    const form = el("form", "noteform");
    const note = el("textarea");
    note.rows = 4; note.placeholder = "Why you kept it, what to do with it…"; note.value = it.note || ""; note.maxLength = 2000;
    const tags = el("input");
    tags.type = "text"; tags.placeholder = "recipes, work, to-try"; tags.value = (it.tags || []).join(", "); tags.autocapitalize = "off";
    const known = allTags();
    const lab1 = el("label", null, "Note"); lab1.append(note);
    const lab2 = el("label", null, "Tags"); lab2.append(tags);
    form.append(lab1, lab2);
    let hl = [...(it.hl || [])];
    const marks = el("div", "hllist");
    const drawMarks = () => {
      marks.textContent = "";
      for (const t of hl) {
        const q = el("blockquote", null, t), x = el("button", "icon");
        x.type = "button"; x.title = "Remove this highlight"; x.setAttribute("aria-label", x.title);
        x.innerHTML = svgIcon('<path d="M6 6l12 12M18 6 6 18"/>');
        x.onclick = () => { hl = hl.filter(y => y !== t); drawMarks(); };
        const row = el("div"); row.append(q, x);
        marks.append(row);
      }
      if (!hl.length) marks.append(el("p", "hint", "To highlight, open the post, select some text and tap Highlight."));
    };
    drawMarks();
    form.prepend(marks);
    if (known.length) {
      const pick = el("div", "ptags pick");
      for (const t of known) {
        const b = el("button", "ptag", "#" + t); b.type = "button";
        b.onclick = () => { const cur = tagList(tags.value); if (!cur.includes(t)) tags.value = [...cur, t].join(", "); };
        pick.append(b);
      }
      form.append(pick);
    }
    const save = el("button", "btn primary", "Save");
    save.type = "submit";
    const row = el("div", "actions");
    row.append(save);
    form.append(row);
    form.onsubmit = (e) => {
      e.preventDefault();
      it.note = note.value.trim();
      it.tags = tagList(tags.value);
      if (!it.note) delete it.note;
      if (!it.tags.length) delete it.tags;
      if (hl.length) it.hl = hl; else delete it.hl;
      // Notes and tags belong to starred posts: adding one stars the post
      if (hasNotes(it) && !it.star) setStar(it, true);
      else { saveItems([it]); Account.itemChanged(it, "star"); }
      $("a-menu").close();
      redrawRow(it);
      renderCounts();
      if (S.current === it.key) { const c = $("article").querySelector(".content"); if (c) drawHighlights(c, it); }
      if (S.view === "starred" || S.view === "notes") renderList(true);
    };
    const body = menu(hasNotes(it) ? "Highlights and note" : "Add a note", isMicro(it, feedById(it.feedId)) ? Parse.plain(it.html, 120) : it.title, []);
    body.querySelector(".mmenu").replaceWith(form);
    setTimeout(() => note.focus(), 50);
  }

  function allTags() {
    const n = new Map();
    for (const it of S.items.values()) if (it.star) for (const t of it.tags || []) n.set(t, (n.get(t) || 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(e => e[0]);
  }

  // Starred: a chip per tag to show only the posts with it
  function starTagChips(top) {
    const tags = allTags();
    if (!tags.length) { S.starTag = ""; return; }
    if (S.starTag && !tags.includes(S.starTag)) S.starTag = "";
    const row = el("div", "gchips");
    const chip = (label, tag) => {
      const b = el("button", "gchip" + ((S.starTag || "") === tag ? " active" : ""), label);
      b.type = "button";
      b.onclick = () => { S.starTag = tag; renderList(); };
      row.append(b);
    };
    chip("All", "");
    for (const t of tags) chip("#" + t, t);
    top.append(row);
  }
  $("items").addEventListener("click", (e) => {
    const t = e.target.closest(".ptag[data-tag]");
    if (!t) return;
    e.stopPropagation();
    if (S.view === "starred") { S.starTag = t.dataset.tag; return renderList(); }
    S.nextTag = t.dataset.tag;
    selectView("starred");
  }, true);

  // ---------- Saved searches (smart groups) ----------
  // A saved search is its own timeline: every post with any of its words (separated by commas), from every feed

  const smartList = () => Array.isArray(S.settings.smart) ? S.settings.smart : [];
  const smartById = (id) => smartList().find(x => x.id === id);
  function smartTests() {
    const m = new Map();
    for (const x of smartList()) {
      const terms = words(x.q);
      if (terms.length) m.set(x.id, (it) => { const t = lowerText(it); return terms.some(w => t.includes(w)); });
    }
    return m;
  }

  function renderSmart() {
    const ul = $("smart-list");
    ul.textContent = "";
    const list = smartList();
    $("smart-head").hidden = !list.length;
    for (const x of list) {
      const li = el("li", "feed");
      const b = el("button", "nav");
      b.dataset.view = "smart:" + x.id;
      b.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
      b.append(el("span", "name", x.name), el("b", "count"));
      const edit = el("button", "icon edit");
      edit.title = "Edit or remove " + x.name;
      edit.setAttribute("aria-label", edit.title);
      edit.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/></svg>';
      edit.onclick = (e) => { e.stopPropagation(); editSmart(x); };
      li.append(b, edit);
      ul.append(li);
    }
  }
  $("smart-list").addEventListener("click", (e) => { const b = e.target.closest(".nav"); if (b) selectView(b.dataset.view); });

  async function saveSearch(q) {
    const r = await ask({ title: "Save this search", text: "It gets its own timeline in Explore: every post with “" + q + "”. Separate several words with commas to match any of them.", input: q, placeholder: "Name", ok: "Save" });
    if (r.action !== "ok") return;
    const x = { id: uid(), name: r.value || q, q };
    S.settings.smart = [...smartList(), x];
    saveSettings();
    $("search").value = ""; S.query = ""; $("search-box").hidden = true; $("search-btn").setAttribute("aria-pressed", false);
    renderFeeds();
    selectView("smart:" + x.id);
    toast("Saved: find it in Explore");
  }

  function editSmart(x) {
    menu(x.name, "Posts with: " + x.q, [
      { label: "Rename", fn: async () => { const r = await ask({ title: "Rename", input: x.name, ok: "Save" }); if (r.action === "ok" && r.value) { x.name = r.value; saveSettings(); renderFeeds(); if (S.view === "smart:" + x.id) renderList(true); } } },
      { label: "Change the words", hint: "Separate them with commas to match any", fn: async () => { const r = await ask({ title: "Words to look for", input: x.q, ok: "Save" }); if (r.action === "ok" && r.value) { x.q = r.value; saveSettings(); renderFeeds(); if (S.view === "smart:" + x.id) renderList(); } } },
      { label: "Remove this saved search", danger: true, fn: () => { S.settings.smart = smartList().filter(y => y !== x); saveSettings(); if (S.view === "smart:" + x.id) selectView("all"); renderFeeds(); } }
    ]);
  }

  // ---------- Today: a digest of the last 24 hours ----------
  // At most 3 posts per feed (unread first, then newest), grouped by the feeds' groups

  const digestSection = (it) => { const f = feedById(it.feedId); return f && f.group || "Other feeds"; };
  function digestOrder(list) {
    const byFeed = new Map();
    for (const it of list) { if (!byFeed.has(it.feedId)) byFeed.set(it.feedId, []); byFeed.get(it.feedId).push(it); }
    const out = [];
    for (const posts of byFeed.values()) out.push(...posts.sort((a, b) => (a.read - b.read) || (b.date - a.date)).slice(0, 3));
    const prio = new Set(S.feeds.filter(f => f.priority).map(f => f.id));
    const sec = (it) => digestSection(it) === "Other feeds" ? "￿" : digestSection(it);
    return out.sort((a, b) => sec(a).localeCompare(sec(b)) || (prio.has(b.feedId) - prio.has(a.feedId)) || (b.date - a.date));
  }
  function digestSummary() {
    const since = Date.now() - 86400000, hide = hider(), pods = podFeeds();
    const all = [...S.items.values()].filter(i => i.date > since && !hide(i) && !pods.has(i.feedId));
    const unread = all.filter(i => !i.read), feeds = new Set(all.map(i => i.feedId));
    const box = el("div", "digest");
    box.append(el("h2", null, new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })),
      el("p", null, all.length ? all.length + " post" + (all.length === 1 ? "" : "s") + " from " + feeds.size + " feed" + (feeds.size === 1 ? "" : "s") + " in the last 24 hours" + (unread.length ? " · " + unread.length + " unread" : " · all read") + ". Up to 3 from each feed." : "Nothing new in the last 24 hours."));
    return box;
  }

  // ---------- Full article ----------
  // Many feeds only carry a summary: fetch the page (through the feed fetcher) and keep just the article,
  // with Mozilla's Readability (js/vendor, loaded the first time it's needed).

  const READABILITY = "js/vendor/readability.js";   // Mozilla Readability 0.5.0 (Apache-2.0), kept here
  let readabilityP = null;
  function loadReadability() {
    if (window.Readability) return Promise.resolve();
    if (!readabilityP) readabilityP = new Promise((res, rej) => {
      const sc = document.createElement("script");
      sc.src = READABILITY;
      sc.onload = res;
      sc.onerror = () => { readabilityP = null; rej(new Error("Couldn't load the article reader (offline?)")); };
      document.head.append(sc);
    });
    return readabilityP;
  }
  async function fullArticle(it) {
    if (it.full) return it.full;
    const [[r]] = await Promise.all([fetchBatch([it.link]), loadReadability()]);
    if (!r.ok) throw new Error(r.error || "Couldn't load the page");
    const page = r.finalUrl || it.link;
    const doc = new DOMParser().parseFromString(r.body, "text/html");
    // Relative links and pictures point at the article's site
    for (const n of doc.querySelectorAll("[href], [src]")) for (const a of ["href", "src"]) { const v = n.getAttribute(a); if (v && !/^(#|data:|javascript:)/i.test(v)) { try { n.setAttribute(a, new URL(v, page).href); } catch (e) { /* leave it */ } } }
    const a = new window.Readability(doc, { charThreshold: 300 }).parse();
    if (!a || !a.content || Parse.plain(a.content).length < 200) throw new Error("Couldn't find an article on that page");
    it.full = Parse.sanitize(a.content, page).slice(0, 400000);
    it.fullFrom = page;
    saveItems([it]);
    return it.full;
  }
  // Long enough already: the feed carries the whole article
  const feedHasAll = (it) => Parse.plain(it.html || "").length > 2500;
  const canFull = (it, f) => !!it.link && !it.virtual && !isMicro(it, f) && !(it.video && it.video.kind === "youtube") && !(f && f.x);

  // How the open post is shown: the feed's text or the full article, translated or not
  const RM = { key: null, full: false, tr: null, busy: false };

  // (Re)draw the open post's text in the current mode
  async function drawContent(it, f) {
    const content = $("article").querySelector(".content");
    if (!content) return;
    const textOnly = !!(f.filters && f.filters.textOnly);
    const fill = (html) => {
      content.innerHTML = html;
      if (textOnly) for (const m of content.querySelectorAll("img, picture, figure:not(:has(figcaption)), video")) m.remove();
      for (const img of content.querySelectorAll("img")) { img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.addEventListener("error", () => img.remove()); }
    };
    if (RM.full && it.full) {
      fill(it.full);
      // The article's own headline repeats the post's title
      const norm = (x) => (x || "").replace(/\s+/g, " ").trim().toLowerCase();
      const h = content.querySelector("h1, h2");
      if (h && norm(h.textContent) === norm(it.title) && norm(content.textContent).startsWith(norm(h.textContent))) h.remove();
    }
    drawHighlights(content, it);
    if (RM.tr) await translateInto(content, RM.tr);
    fullBar(it, f);
  }

  function fullBar(it, f) {
    let bar = $("article").querySelector(".fullbar");
    if (!bar) { bar = el("div", "fullbar"); $("article").querySelector(".content").before(bar); }
    bar.textContent = "";
    if (!canFull(it, f)) { bar.remove(); return; }
    if (RM.busy) { bar.append(el("span", "spinner"), el("span", null, "Loading the full article…")); return; }
    if (RM.full) {
      const b = el("button", "tlink", "Show the feed's version"); b.type = "button";
      b.onclick = () => { RM.full = false; openArticle(it.key); };
      bar.append(el("span", null, "Full article from " + host(it.fullFrom || it.link) + " · "), b);
    } else if (!feedHasAll(it)) {
      const b = el("button", "btn small", "Load the full article"); b.type = "button";
      b.onclick = () => loadFull(it, f);
      bar.append(b);
    } else bar.remove();
  }

  async function loadFull(it, f, quiet) {
    if (RM.busy) return;
    RM.busy = true; RM.key = it.key;
    fullBar(it, f);
    try {
      await fullArticle(it);
      if (S.current !== it.key) return;
      RM.full = true;
    } catch (e) {
      if (!quiet) toast(e.message);
    } finally {
      RM.busy = false;
      if (S.current === it.key) drawContent(it, f);
    }
  }

  // ---------- Translate ----------
  // Each paragraph goes through Google Translate (one fetcher call for all of them), into your browser's language

  const myLang = () => (navigator.language || "en").split("-")[0];
  const langName = (code) => { try { return new Intl.DisplayNames([navigator.language || "en"], { type: "language" }).of(code) || code; } catch (e) { return code; } };
  const trCache = new Map();
  async function translateTexts(texts, to) {
    const need = [...new Set(texts.filter(t => !trCache.has(to + "|" + t)))];
    const url = (t) => "https://translate.googleapis.com/translate_a/single?" + new URLSearchParams({ client: "gtx", sl: "auto", tl: to, dt: "t", q: t });
    let from = "";
    const take = (t, body) => { try { const d = typeof body === "string" ? JSON.parse(body) : body; trCache.set(to + "|" + t, d[0].map(x => x[0]).join("")); from = from || d[2] || ""; return true; } catch (e) { return false; } };
    if (need.length) {
      // From this device first (Google turns away some servers), then through the fetcher for any that failed
      const direct = await Promise.all(need.map(t => fetch(url(t)).then(r => r.ok ? r.json() : null).then(d => d && take(t, d)).catch(() => false)));
      const rest = need.filter((t, i) => !direct[i]);
      if (rest.length) (await fetchBatch(rest.map(url))).forEach((r, i) => { if (r.ok) take(rest[i], r.body); });
      if (!need.some(t => trCache.has(to + "|" + t))) throw new Error("Couldn't reach the translator. Try again in a moment");
    }
    return { out: texts.map(t => trCache.get(to + "|" + t) || t), from };
  }
  // Long paragraphs in pieces of whole sentences (a request's address can only be so long)
  const pieces = (t) => { if (t.length <= 1500) return [t]; const out = []; let cur = ""; for (const s of t.match(/[^.!?。]+[.!?。]*\s*/g) || [t]) { if ((cur + s).length > 1500 && cur) { out.push(cur); cur = ""; } cur += s; } if (cur) out.push(cur); return out; };
  async function translateInto(content, to) {
    const blocks = [...content.querySelectorAll("p, li, h1, h2, h3, h4, h5, blockquote, figcaption, td, th, dd, dt")].filter(b => !b.querySelector("p, li, blockquote, h1, h2, h3, h4, td") && b.textContent.trim()).slice(0, 200);
    if (!blocks.length && content.textContent.trim()) blocks.push(content);
    const head = $("article").querySelector("header h1 a, header h1");
    const texts = blocks.map(b => b.textContent.replace(/\s+/g, " ").trim());
    const parts = texts.map(pieces);
    const flat = parts.flat();
    if (head) flat.push(head.textContent);
    const { out, from } = await translateTexts(flat, to);
    let k = 0;
    blocks.forEach((b, i) => { const t = parts[i].map(() => out[k++]).join(" "); b.textContent = t; });
    if (head) head.textContent = out[k];
    let note = $("article").querySelector(".trnote");
    if (!note) { note = el("p", "trnote"); content.before(note); }
    note.textContent = "Translated" + (from ? " from " + langName(from) : "") + " by Google · ";
    const back = el("button", "tlink", "Show original"); back.type = "button";
    back.onclick = () => { RM.tr = null; openArticle(S.current); };
    note.append(back);
    return from;
  }
  async function translateOpen() {
    const content = $("article").querySelector(".content");
    if (!content) return;
    RM.tr = myLang();
    toast("Translating…");
    try {
      const from = await translateInto(content, RM.tr);
      if (from && from === RM.tr) toast("It's already in " + langName(from));
    } catch (e) { RM.tr = null; toast(e.message); }
  }

  // ---------- Listen: read the open post aloud ----------
  // The device's own voice: Android's text-to-speech in the app, the browser's speech elsewhere

  const Speak = { on: false, key: null, list: [], i: 0 };
  function speakable() {
    const art = $("article");
    const title = art.querySelector("header h1");
    const content = art.querySelector(".content");
    const parts = [];
    if (title) parts.push(title.textContent.trim());
    if (content) for (const b of content.querySelectorAll("p, li, h1, h2, h3, h4, blockquote, figcaption")) { if (!b.querySelector("p, li")) parts.push(b.textContent.replace(/\s+/g, " ").trim()); }
    if (content && parts.length < 2) parts.push(content.textContent.replace(/\s+/g, " ").trim());
    return parts.filter(Boolean).join("\n");
  }
  function listen() {
    if (Speak.on) return stopSpeaking();
    const text = speakable();
    if (!text) return toast("Nothing to read here");
    const app = window.ReaderApp;
    Speak.key = S.current;
    if (app && app.speak) {
      try { app.speak(text, RM.tr || document.documentElement.lang || ""); Speak.on = true; } catch (e) { return toast("Couldn't start reading aloud"); }
    } else if ("speechSynthesis" in window) {
      speechSynthesis.cancel();
      // Sentence by sentence: browsers stop long texts part-way
      Speak.list = text.match(/[^.!?\n]+[.!?]*\s*|\n/g).map(s => s.trim()).filter(Boolean).reduce((a, s) => { if (a.length && (a[a.length - 1] + " " + s).length < 220) a[a.length - 1] += " " + s; else a.push(s); return a; }, []);
      Speak.i = 0;
      Speak.on = true;
      speakNext();
    } else return toast("This browser can't read aloud");
    listenUi();
    toast("Reading aloud", "Stop", stopSpeaking);
  }
  function speakNext() {
    if (!Speak.on) return;
    if (Speak.i >= Speak.list.length) return speechDone();
    const u = new SpeechSynthesisUtterance(Speak.list[Speak.i++]);
    if (RM.tr) u.lang = RM.tr;
    u.rate = S.settings.speakRate || 1;
    u.onend = speakNext;
    u.onerror = (e) => { if (e.error !== "interrupted" && e.error !== "canceled") speechDone(); };
    speechSynthesis.speak(u);
  }
  function stopSpeaking() {
    if (!Speak.on) return;
    Speak.on = false;
    try { if (window.ReaderApp && window.ReaderApp.stopSpeaking) window.ReaderApp.stopSpeaking(); } catch (e) { /* fine */ }
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    listenUi();
  }
  function speechDone() { Speak.on = false; listenUi(); }
  window.ReaderSpeak = { done: speechDone };
  function listenUi() {
    $("listen-btn").setAttribute("aria-pressed", Speak.on);
    $("listen-btn").title = Speak.on ? "Stop reading (l)" : "Listen (l)";
  }

  // ---------- Text size and font of open posts ----------

  const SIZES = [85, 100, 115, 130, 150];
  const sizeName = (n) => ({ 85: "Small", 100: "Normal", 115: "Large", 130: "Larger", 150: "Largest" })[n] || n + "%";
  function applyReading() {
    document.documentElement.style.setProperty("--read-scale", (S.settings.textSize || 100) / 100);
    document.body.classList.toggle("sansread", S.settings.readFont === "sans");
  }
  function textMenu() {
    const node = el("div", "textopts");
    const draw = () => {
      node.textContent = "";
      const size = S.settings.textSize || 100, i = SIZES.indexOf(size);
      const row = el("div", "trow");
      const minus = el("button", "btn", "A−"), plus = el("button", "btn", "A+");
      minus.type = plus.type = "button";
      minus.disabled = i <= 0; plus.disabled = i >= SIZES.length - 1;
      minus.onclick = () => { S.settings.textSize = SIZES[Math.max(0, i - 1)]; saveSettings(); applyReading(); draw(); };
      plus.onclick = () => { S.settings.textSize = SIZES[Math.min(SIZES.length - 1, i + 1)]; saveSettings(); applyReading(); draw(); };
      row.append(minus, el("span", "tsize", sizeName(size)), plus);
      const fonts = el("div", "trow");
      for (const [k, label] of [["serif", "Serif"], ["sans", "Sans-serif"]]) {
        const b = el("button", "gchip" + ((S.settings.readFont || "serif") === k ? " active" : ""), label);
        b.type = "button";
        b.style.fontFamily = k === "sans" ? "var(--sans)" : "var(--serif)";
        b.onclick = () => { S.settings.readFont = k; saveSettings(); applyReading(); draw(); };
        fonts.append(b);
      }
      node.append(row, fonts);
    };
    draw();
    menu("Text", "How open posts look", [{ node }]);
  }
  const textLabel = () => sizeName(S.settings.textSize || 100) + " · " + (S.settings.readFont === "sans" ? "Sans-serif" : "Serif");

  // The open post's ⋯ menu
  function readerMenu() {
    const it = S.items.get(S.current);
    if (!it) return;
    const f = feedById(it.feedId) || {};
    const others = it.virtual ? 0 : new Set(whoElse(it).map(i => i.feedId)).size;
    menu("", "", [
      { icon: "speak", label: Speak.on ? "Stop reading aloud" : "Listen to this post", fn: listen },
      RM.tr ? { icon: "globe", label: "Show the original", fn: () => { RM.tr = null; openArticle(it.key); } } : { icon: "globe", label: "Translate", hint: langName(myLang()), fn: translateOpen },
      canFull(it, f) ? (RM.full ? { icon: "text", label: "Show the feed's version", fn: () => { RM.full = false; openArticle(it.key); } } : { icon: "text", label: "Show the full article", fn: () => loadFull(it, f) }) : null,
      { icon: "size", label: "Text size and font", hint: textLabel(), fn: () => setTimeout(textMenu, 0) },
      it.virtual ? null : { icon: "pen", label: hasNotes(it) ? "Highlights, note and tags" : "Add a note or tags", fn: () => setTimeout(() => editNote(it), 0) },
      { sep: true },
      others ? { icon: "compare", label: "Who else posted about this", hint: others + (others === 1 ? " account" : " accounts"), fn: () => selectView("who:" + it.key) } : null,
      it.virtual ? null : { icon: "read", label: it.read ? "Mark as unread" : "Mark as read", fn: () => setRead(it, !it.read) },
      { icon: "share", label: "Share", fn: () => share(it) },
      it.link ? { icon: "open", label: "Open on " + (host(viewLink(it.link, f)) || "its site"), fn: () => window.open(viewLink(it.link, f), "_blank", "noopener") } : null
    ]);
  }
  $("reader-more").onclick = readerMenu;
  $("listen-btn").onclick = listen;
  $("later-btn").onclick = () => { const it = S.items.get(S.current); if (it) setLater(it, !it.later, true); };

  // ---------- Snooze, alerts and feed health ----------

  function snoozeFor(f, days) {
    if (days) f.snoozeUntil = Date.now() + days * 86400000; else delete f.snoozeUntil;
  }
  // A snooze that ran out: the feed comes back (checked when the app opens or comes back)
  function wakeSnoozed() {
    const now = Date.now();
    let woke = false;
    for (const f of S.feeds) if (f.snoozeUntil && f.snoozeUntil <= now) { delete f.snoozeUntil; woke = true; }
    if (woke) { saveFeeds(); renderFeeds(); renderList(true); }
  }

  // Alerts: a notification when a feed you chose posts. In the Android app a background check does it (every
  // 15 minutes or so, even with the app closed); in a browser, while BT Feeder is open (in a tab in the background
  // too), checking those feeds every 15 minutes.
  const Alerts = {
    queue: [],
    feeds: () => S.feeds.filter(f => f.notify),
    // Tell the Android app which feeds to watch
    sync: syncAlerts,
    async ask() {
      if (window.ReaderApp) return true;
      if (!("Notification" in window)) { toast("This browser can't show notifications"); return false; }
      if (Notification.permission === "granted") return true;
      const p = await Notification.requestPermission();
      if (p !== "granted") toast("Notifications are blocked for BT Feeder in this browser's settings");
      return p === "granted";
    },
    async flush() {
      const keys = Alerts.queue.splice(0);
      // In the app, its background check sends the alerts
      if (!keys.length || (window.ReaderApp && window.ReaderApp.setAlerts) || !("Notification" in window) || Notification.permission !== "granted") return;
      if (document.visibilityState === "visible") return;
      const hide = hider();
      const posts = keys.map(k => S.items.get(k)).filter(i => i && !i.read && !hide(i)).sort((a, b) => b.date - a.date);
      if (!posts.length) return;
      const first = posts[0], f = feedById(first.feedId) || { title: "BT Feeder" };
      const feeds = [...new Set(posts.map(p => (feedById(p.feedId) || {}).title).filter(Boolean))];
      const title = posts.length === 1 ? f.title : posts.length + " new posts";
      const body = posts.length === 1 ? first.title : feeds.slice(0, 3).join(", ") + (feeds.length > 3 ? " and more" : "") + ": " + first.title;
      const opts = { body, tag: "bt-posts", icon: "icons/icon-192.png", data: { open: posts.length === 1 ? first.key : "" } };
      try {
        const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
        if (reg) await reg.showNotification(title, opts);
        else { const n = new Notification(title, opts); n.onclick = () => { focus(); if (opts.data.open) openArticle(opts.data.open); n.close(); }; }
      } catch (e) { /* no notifications here */ }
    }
  };
  setInterval(() => {
    const feeds = Alerts.feeds();
    if (feeds.length && !window.ReaderApp && !S.refreshing) refresh(feeds, { quiet: true });
  }, 15 * 60000);
  // A tapped notification (service worker) or the Android app: open that post, or that feed
  function openFromOutside(what) {
    if (!what) return;
    if (S.items.has(what)) openArticle(what);
    else if (/^(feed|group|smart):/.test(what) || ["today", "later", "starred", "notes", "explore"].includes(what)) selectView(what);
  }
  window.ReaderOpen = openFromOutside;
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && e.data.open != null) openFromOutside(e.data.open); });

  async function setNotify(f, on) {
    if (on && !(await Alerts.ask())) return false;
    if (on) f.notify = true; else delete f.notify;
    saveFeeds();
    Alerts.sync();
    renderFeeds();
    return true;
  }

  function alertsMenu() {
    const items = [];
    const groups = groupNames();
    const feedItem = (f) => ({ label: f.title, on: !!f.notify, keep: true, fn: async (b) => { if (await setNotify(f, !f.notify)) b.classList.toggle("on", !!f.notify); } });
    for (const g of groups) {
      const fs = groupFeeds(g);
      items.push({ node: el("h3", "mmhead", g) });
      items.push({ label: "Every feed in " + g, on: fs.every(f => f.notify), keep: true, fn: async (b) => {
        const on = !fs.every(f => f.notify);
        if (on && !(await Alerts.ask())) return;
        fs.forEach(f => { if (on) f.notify = true; else delete f.notify; });
        saveFeeds(); Alerts.sync(); renderFeeds();
        b.classList.toggle("on", on);
        for (const x of b.parentNode.querySelectorAll(".mmitem.tick")) { const f = fs.find(y => y.title === x.firstChild.textContent); if (f) x.classList.toggle("on", on); }
      } });
      fs.forEach(f => items.push(feedItem(f)));
    }
    const loose = S.feeds.filter(f => !f.group);
    if (loose.length && groups.length) items.push({ node: el("h3", "mmhead", "Not in a group") });
    loose.forEach(f => items.push(feedItem(f)));
    menu("Post alerts", window.ReaderApp ? "A notification when these feeds post (checked about every 15 minutes, even with the app closed)." : "A notification when these feeds post, while BT Feeder is open in this browser (a background tab counts). Install the Android app for alerts with it closed.", items);
  }
  const alertsLabel = () => { const n = Alerts.feeds().length; return n ? n + " feed" + (n === 1 ? "" : "s") : "Off"; };

  // Feeds that are failing, or have gone quiet
  function feedHealth() {
    const latest = {};
    for (const it of S.items.values()) if (!latest[it.feedId] || it.date > latest[it.feedId]) latest[it.feedId] = it.date;
    const now = Date.now(), quietAfter = 60 * 86400000;
    const failing = S.feeds.filter(f => f.error);
    const quiet = S.feeds.filter(f => !f.error && (latest[f.id] ? now - latest[f.id] > quietAfter : now - (f.added || 0) > 7 * 86400000));
    return { failing, quiet, latest };
  }
  const healthLabel = () => { const h = feedHealth(), n = h.failing.length + h.quiet.length; return n ? n + " to check" : "All good"; };
  function healthMenu() {
    const h = feedHealth();
    const items = [];
    const row = (f, why) => ({ label: f.title, hint: why, fn: () => setTimeout(() => openFeedDialog(f), 0) });
    if (h.failing.length) {
      items.push({ node: el("h3", "mmhead", "Not loading (" + h.failing.length + ")") });
      h.failing.forEach(f => items.push(row(f, f.error)));
    }
    if (h.quiet.length) {
      items.push({ node: el("h3", "mmhead", "Quiet for 2 months or more (" + h.quiet.length + ")") });
      h.quiet.forEach(f => items.push(row(f, h.latest[f.id] ? "Last post " + new Date(h.latest[f.id]).toLocaleDateString(undefined, { dateStyle: "medium" }) : "No posts yet")));
    }
    const all = [...h.failing, ...h.quiet];
    if (all.length > 1) items.push({ label: "Unfollow all " + all.length, danger: true, fn: async () => {
      const r = await ask({ title: "Unfollow " + all.length + " feeds?", text: "Their saved posts go too (starred ones included).", ok: "Unfollow", danger: true });
      if (r.action !== "ok") return;
      for (const f of all) await removeFeed(f.id);
      toast("Unfollowed " + all.length + " feeds");
    } });
    menu("Feed health", all.length ? "Tap a feed to edit it or unfollow it." : "Every feed is loading and has posted in the last 2 months.", items);
  }

  // ---------- Suggested feeds ----------

  const CATALOG = [
    ["News", [["BBC News · World", "https://feeds.bbci.co.uk/news/world/rss.xml"], ["The Guardian · World", "https://www.theguardian.com/world/rss"], ["NPR News", "https://feeds.npr.org/1001/rss.xml"], ["Al Jazeera", "https://www.aljazeera.com/xml/rss/all.xml"]]],
    ["Tech", [["The Verge", "https://www.theverge.com/rss/index.xml"], ["Ars Technica", "https://feeds.arstechnica.com/arstechnica/index"], ["Hacker News", "https://hnrss.org/frontpage"], ["TechCrunch", "https://techcrunch.com/feed/"]]],
    ["Gaming", [["Polygon", "https://www.polygon.com/rss/index.xml"], ["Rock Paper Shotgun", "https://www.rockpapershotgun.com/feed"], ["PC Gamer", "https://www.pcgamer.com/rss/"], ["Eurogamer", "https://www.eurogamer.net/feed"]]],
    ["Science", [["Quanta Magazine", "https://www.quantamagazine.org/feed/"], ["ScienceDaily", "https://www.sciencedaily.com/rss/all.xml"], ["NASA", "https://www.nasa.gov/feed/"], ["New Scientist", "https://www.newscientist.com/feed/home/"]]],
    ["Sport", [["BBC Sport", "https://feeds.bbci.co.uk/sport/rss.xml"], ["ESPN", "https://www.espn.com/espn/rss/news"], ["The Guardian · Football", "https://www.theguardian.com/football/rss"]]],
    ["Design & web", [["Smashing Magazine", "https://www.smashingmagazine.com/feed/"], ["Dezeen", "https://www.dezeen.com/feed/"], ["Codrops", "https://tympanus.net/codrops/feed/"]]]
  ];
  const followedHosts = () => new Set(S.feeds.flatMap(f => [host(f.url), host(f.siteUrl || "")]).filter(Boolean));
  const notFollowed = (list) => { const hs = followedHosts(), urls = new Set(S.feeds.map(f => f.url)); return list.filter(([, u]) => !urls.has(u) && !hs.has(host(u))); };
  let suggestTopic = 0;
  function renderSuggest() {
    const box = $("add-suggest");
    box.textContent = "";
    if ($("add-url").value.trim()) return;
    box.append(el("h3", null, "Suggestions"));
    const into = el("div");
    suggestInto(into);
    box.append(into);
  }
  // Suggested feeds, by topic (the + window and Explore)
  function suggestInto(box) {
    box.textContent = "";
    const chips = el("div", "gchips");
    CATALOG.forEach(([name], i) => { const b = el("button", "gchip" + (i === suggestTopic ? " active" : ""), name); b.type = "button"; b.onclick = () => { suggestTopic = i; const x = chips.scrollLeft; suggestInto(box); box.querySelector(".gchips").scrollLeft = x; }; chips.append(b); });
    box.append(chips);
    const list = notFollowed(CATALOG[suggestTopic][1]);
    const ul = el("div", "sglist");
    if (!list.length) ul.append(el("p", "hint", "You follow all of these."));
    for (const [name, url] of list) ul.append(suggestBtn(name, url));
    box.append(ul);
  }
  function suggestBtn(name, url) {
    const b = el("button", "sgitem");
    b.type = "button";
    const img = el("img"); img.alt = ""; img.referrerPolicy = "no-referrer"; img.loading = "lazy";
    img.src = "https://icons.duckduckgo.com/ip3/" + host(url).replace(/^(feeds|rss)\./, "") + ".ico";
    img.onerror = () => img.remove();
    const txt = el("span"); txt.append(el("b", null, name), el("small", null, host(url)));
    b.append(img, txt, el("span", "sgplus", "+"));
    b.onclick = () => followUrl(url);
    return b;
  }
  // Fill in the Follow box with an address and look for its feed
  function followUrl(url) {
    if (!$("add-dialog").open) openAddDialog();
    $("add-url").value = url;
    $("add-url").dispatchEvent(new Event("input"));
    $("add-form").requestSubmit();
  }
  $("add-url").addEventListener("input", renderSuggest);
  // On a feed's page: other feeds on the same topic
  function likeThis(f) {
    const h = host(f.url), hs = host(f.siteUrl || "");
    const topic = CATALOG.find(([, list]) => list.some(([, u]) => host(u) === h || (hs && host(u).replace(/^(feeds|rss)\./, "") === hs)));
    if (!topic) return null;
    const list = notFollowed(topic[1]).slice(0, 4);
    if (!list.length) return null;
    const box = el("div", "likethis");
    box.append(el("h3", null, "More like this"));
    const row = el("div", "sglist");
    for (const [name, url] of list) row.append(suggestBtn(name, url));
    box.append(row);
    return box;
  }

  // Shared to BT Feeder (Android's Share menu, or the installed web app's): follow that address
  function followShared(text) {
    const m = /https?:\/\/[^\s<>"]+/.exec(text || "");
    const v = m ? m[0] : (text || "").trim();
    if (!v) return;
    setTimeout(() => { openAddDialog(); $("add-url").value = v; $("add-url").dispatchEvent(new Event("input")); }, 0);
  }
  window.ReaderFollow = followShared;

  // ---------- Podcasts: Up next, sleep timer, skip silence ----------

  const podQueue = () => (Array.isArray(S.settings.podQueue) ? S.settings.podQueue : []).filter(k => S.items.has(k));
  function setQueue(list) { S.settings.podQueue = list; saveSettings(); if (S.view === "podcasts" && !document.body.classList.contains("reading")) setTimeout(() => renderList(true), 0); }
  function toggleQueue(it) {
    const q = podQueue();
    const on = !q.includes(it.key);
    setQueue(on ? [...q, it.key] : q.filter(k => k !== it.key));
    toast(on ? "Added to Up next" : "Removed from Up next");
    if (S.view === "podcasts") renderList(true);
  }
  function upNextStrip(top) {
    const q = podQueue();
    if (!q.length) return;
    const box = el("div", "upnext");
    box.append(el("h3", null, "Up next · " + q.length));
    q.forEach((k, i) => {
      const it = S.items.get(k), f = feedById(it.feedId) || { title: "" };
      const row = el("div", "unrow");
      const t = el("button", "untitle"); t.type = "button";
      t.append(el("b", null, it.title), el("small", null, f.title));
      t.onclick = () => podPlay(it);
      const up = el("button", "icon", "↑"); up.type = "button"; up.title = "Move up"; up.setAttribute("aria-label", "Move up"); up.disabled = !i;
      up.onclick = () => { const l = podQueue(); l.splice(i - 1, 0, l.splice(i, 1)[0]); setQueue(l); renderList(true); };
      const x = el("button", "icon", "✕"); x.type = "button"; x.title = "Remove from Up next"; x.setAttribute("aria-label", x.title);
      x.onclick = () => { setQueue(podQueue().filter(y => y !== k)); renderList(true); };
      row.append(t, up, x);
      box.append(row);
    });
    top.append(box);
  }
  // An episode finished: the next one in Up next plays (unless the sleep timer said to stop here)
  function playNextQueued() {
    const q = podQueue().filter(k => !Pod.item || k !== Pod.item.key);
    if (!q.length) return false;
    const it = S.items.get(q[0]);
    setQueue(q.slice(1));
    setTimeout(() => podPlay(it), 800);
    toast("Up next: " + it.title.slice(0, 60));
    return true;
  }

  // Sleep timer: pauses whatever is playing (podcast or music) after a while, or at the end of the episode / song
  const Sleep = { until: 0, end: false, timer: 0 };
  function setSleep(min) {
    clearTimeout(Sleep.timer);
    Sleep.until = 0; Sleep.end = false;
    if (min === "end") Sleep.end = true;
    else if (min) { Sleep.until = Date.now() + min * 60000; Sleep.timer = setTimeout(sleepNow, min * 60000); }
    sleepUi();
    if (min) toast(min === "end" ? "Stops at the end of this " + (Pod.item ? "episode" : "song") : "Stops in " + min + " minutes");
  }
  function sleepNow() {
    Sleep.until = 0; Sleep.end = false;
    if (Pod.item && Pod.playing) podToggle();
    Music.pause();
    sleepUi();
    toast("Sleep timer: stopped");
  }
  const sleepLabel = () => Sleep.end ? "At the end of this " + (Pod.item ? "episode" : "song") : Sleep.until ? Math.max(1, Math.round((Sleep.until - Date.now()) / 60000)) + " min left" : "Off";
  function sleepUi() { $("pb-more").classList.toggle("on", !!(Sleep.until || Sleep.end)); }
  function sleepMenu() {
    const cur = Sleep.end ? "end" : Sleep.until ? "time" : 0;
    menu("Sleep timer", cur ? sleepLabel() : "Pause what's playing after…", [
      ...[5, 15, 30, 45, 60, 90].map(m => ({ label: m + " minutes", fn: () => setSleep(m) })),
      { label: "End of this " + (Pod.item ? "episode" : "song"), on: Sleep.end, fn: () => setSleep("end") },
      cur ? { label: "Turn off the sleep timer", danger: true, fn: () => { setSleep(0); toast("Sleep timer off"); } } : null
    ]);
  }
  // Music asks at the end of each song whether to stop there
  const sleepAtEnd = () => { if (!Sleep.end) return false; Sleep.end = false; sleepUi(); toast("Sleep timer: stopped"); return true; };

  // Skip silence: while an episode plays as audio (YouTube fallback), quiet stretches play at 3× speed
  function silenceSkipper(a) {
    let ctx = null, an = null, buf = null, quiet = 0, fast = false, last = 0, failed = false;
    const sk = { saved: 0, stop() { clearInterval(iv); if (ctx) ctx.close().catch(() => {}); } };
    const start = () => {
      if (ctx) { ctx.resume().catch(() => {}); return; }
      if (failed || !a.crossOrigin) return;
      try {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        const src = ctx.createMediaElementSource(a);
        an = ctx.createAnalyser();
        an.fftSize = 2048;
        src.connect(an);
        an.connect(ctx.destination);
        buf = new Float32Array(an.fftSize);
      } catch (e) { failed = true; ctx = null; }
    };
    a.addEventListener("play", start);
    const iv = setInterval(() => {
      const now = performance.now(), dt = last ? now - last : 0;
      last = now;
      if (!ctx || a.paused || !S.settings.skipSilence) { if (fast) { fast = false; a.playbackRate = Pod.rate; } quiet = 0; return; }
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      if (rms < 0.012) {
        quiet += dt;
        if (quiet > 300 && !fast) { fast = true; a.playbackRate = Math.max(3, Pod.rate); }
        if (fast) sk.saved += dt / 1000 * (a.playbackRate / Pod.rate - 1);
      } else {
        quiet = 0;
        if (fast) { fast = false; a.playbackRate = Pod.rate; }
      }
    }, 80);
    return sk;
  }

  function podMoreMenu() {
    const q = podQueue();
    const skip = !!S.settings.skipSilence;
    menu("Player", Pod.item ? Pod.item.title : "", [
      { label: "Sleep timer", hint: sleepLabel(), fn: () => setTimeout(sleepMenu, 0) },
      { label: "Skip silence", on: skip, hint: !skip ? "Quiet parts play at 3× speed (when episodes play as audio, with YouTube fallback set)" : Pod.mode === "yt" ? "Works when episodes play as audio: set YouTube fallback in Settings" : Pod.skipper ? "Saved " + hms(Pod.skipper.saved) + " on this episode" : "On from the next episode", keep: true, fn: (b) => {
        S.settings.skipSilence = !S.settings.skipSilence; saveSettings();
        b.classList.toggle("on", !!S.settings.skipSilence);
        if (S.settings.skipSilence && Pod.item && Pod.mode === "audio" && !Pod.skipper) toast("Skips silence from the next episode");
      } },
      { node: el("h3", "mmhead", q.length ? "Up next" : "Up next is empty: tap ≡+ on an episode in Podcasts") },
      ...q.map(k => { const it = S.items.get(k); return { label: it.title, hint: (feedById(it.feedId) || {}).title, fn: () => podPlay(it) }; }),
      q.length ? { label: "Clear Up next", danger: true, fn: () => { setQueue([]); if (S.view === "podcasts") renderList(true); } } : null
    ]);
  }
  $("pb-more").onclick = podMoreMenu;


  // ---------- Views / navigation ----------

  // The tabs at the bottom are where you start from; an account's page, Starred, a saved search and so on open over
  // them. trail holds the views under this one, and the browser's history gets one step per view in it (its number in
  // state.n), so Back walks the trail and, from Home, leaves. Every popup, open post, drawer and settings page has a
  // step of its own on top; steps left behind when a view was reached another way are dropped (settleHistory).
  const trail = [];
  let depth = 0, dropping = false, stepping = false, settleTimer = 0;
  // A step back we take ourselves: nothing else touches the history until it has happened
  const stepBack = () => { stepping = true; history.back(); };
  const overlaid = () => !!document.querySelector("dialog[open]") || !$("lightbox").hidden || ["drawer", "reading", "insettings", "nowplaying"].some(c => document.body.classList.contains(c)) || Music.deep();
  function here() {
    const tl = $("timeline"), edge = tl.getBoundingClientRect().top;
    const row = S.view === "music" || tl.scrollTop < 1 ? null : [...$("items").querySelectorAll(".post")].find(r => r.getBoundingClientRect().bottom > edge + 1);
    return { view: S.view, query: S.query, ptab: S.ptab, tag: S.starTag || "", top: S.view === "music" ? 0 : tl.scrollTop, key: row && row.dataset.key, off: row ? row.getBoundingClientRect().top - edge : 0 };
  }
  function settleHistory() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (stepping || dropping || dialogStep || LB.closing || overlaid()) return;      // (runs again when that is over)
      const st = history.state;
      if ((st && st.n == null) || depth > trail.length) { dropping = true; stepBack(); return; }
      while (depth < trail.length) history.pushState({ n: ++depth }, "");
    }, 40);
  }
  // A step back in the history that isn't a popup, a post… closing: back to the view it was pushed from
  function viewBack() {
    const st = history.state;
    if (st && st.n == null) { dropping = false; return settleHistory(); }
    const n = (st && st.n) || 0, was = depth;
    depth = n;
    if (dropping) { dropping = false; return settleHistory(); }
    if (n < was) {
      if (trail.length > n) { const to = trail[n]; trail.length = n; showView(to); }
    }
    settleHistory();
  }

  // Listen opens on the one you used last, on this device
  const listenLast = () => { try { return localStorage.getItem("listen"); } catch (e) { return ""; } };

  // All and the groups are each left where you were, for when you swap back to them
  const places = new Map();

  function selectView(view) {
    if (view === "listen") view = listenLast() === "music" ? "music" : "podcasts";
    if (view === S.view && !document.body.classList.contains("insettings") && !document.body.classList.contains("reading")) { closeDrawer(); return view === "music" ? Music.show() : renderList(); }
    if (isHome(S.view) && !S.query) places.set(S.view, { ...here(), kept: true });
    const place = (v) => places.get(v) || { view: v };
    if (view === "all") trail.length = 0;
    else if (isRoot(view)) { trail.length = 0; trail.push(place("all")); }
    else if (view !== S.view && trail.length < 40) trail.push(here());
    showView(isHome(view) ? place(view) : { view });
    settleHistory();
  }

  // to: { view } for a new view, or where a view was left (see here)
  function showView(to) {
    const view = to.view;
    if (document.body.classList.contains("insettings")) closeSettings();
    S.view = view;
    if (isRoot(view)) S.tab = isHome(view) ? "all" : view === "podcasts" || view === "music" ? "listen" : view;
    if (view === "podcasts" || view === "music") { try { localStorage.setItem("listen", view); } catch (e) { /* fine */ } }
    S.starTag = to.tag || (view === "starred" && S.nextTag) || "";
    S.nextTag = "";
    S.ptab = to.ptab || "posts";
    S.query = to.query || "";
    $("search").value = S.query;
    $("search-btn").setAttribute("aria-pressed", !!S.query && view !== "explore");
    S.current = null;
    document.body.classList.remove("reading");
    stopPlayer();
    $("article").textContent = "";
    markActiveNav();
    document.body.classList.toggle("inmusic", view === "music");
    if (view !== "music") Music.leave();
    // In Music, the middle button shuffles all your songs
    const mid = $("tab-clear");
    mid.setAttribute("aria-label", view === "music" ? "Shuffle all songs" : "Mark everything here as read and hide it");
    mid.title = view === "music" ? "Shuffle all" : "Mark all read";
    mid.innerHTML = view === "music" ? svgIcon('<path d="M16 4h4v4M4 20 20 4M20 16v4h-4M15 15l5 5M4 4l5 5"/>') : svgIcon('<path d="m3 13 4 4L17 7M10 16l1 1L21 7"/>');
    if (view === "music") { mid.disabled = false; listenTabs($("m-viewtabs")); Music.show(); }
    else {
      renderList();
      const tl = $("timeline");
      if (to.top) {
        // Back where it was left: the same post at the same height (posts may have come in above it)
        const at = to.key ? S.shown.indexOf(cardKey(to.key)) : -1;
        while ((at >= 0 || !to.kept) && S.rendered < S.shown.length && (at >= 0 ? S.rendered <= at : tl.scrollHeight - tl.clientHeight < to.top)) renderMore();
        const row = at >= 0 && rowOf(to.key);
        // (a Home tab whose post has gone since, after a refresh, starts at the top)
        tl.scrollTop = row || !to.kept ? to.top : 0;
        if (row) tl.scrollTop += row.getBoundingClientRect().top - tl.getBoundingClientRect().top - to.off;
      }
    }
    closeDrawer();
  }
  $("view-back").onclick = () => { if (trail.length && depth === trail.length) history.back(); else selectView(S.tab === "listen" ? "listen" : S.tab); };

  function openDrawer() {
    document.body.classList.add("drawer");
    if (!(history.state && history.state.drawer)) history.pushState({ drawer: true }, "");
  }

  function closeDrawer() {
    if (!document.body.classList.contains("drawer")) return;
    document.body.classList.remove("drawer");
    if (history.state && history.state.drawer) stepBack();
  }

  // Popups (every <dialog>: menus, questions, the X account card…) get a step in the history while open, so Back
  // closes them instead of leaving the page (or closing the Android app). One step for however many are open;
  // closing one any other way removes it, unless another popup took its place straight away.
  let dialogStep = false, closingByBack = false, dialogBack = false;
  const showModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    showModal.call(this);
    if (!dialogStep) { dialogStep = true; history.pushState({ dialog: true }, ""); }
  };
  document.addEventListener("close", (e) => {
    if (!(e.target instanceof HTMLDialogElement) || closingByBack) return;
    setTimeout(() => {
      if (!dialogStep || document.querySelector("dialog[open]")) return;
      dialogStep = false;
      if (history.state && history.state.dialog) { dialogBack = true; stepBack(); } else settleHistory();
    }, 0);
  }, true);
  function closeDialogs() {
    const open = [...document.querySelectorAll("dialog[open]")];
    if (!open.length) return false;
    closingByBack = true;
    open.forEach(d => d.close());
    closingByBack = false;
    dialogStep = false;
    return true;
  }

  addEventListener("popstate", () => {
    stepping = false;
    if (dialogBack) { dialogBack = false; return viewBack(); }     // our own step back after a popup closed: nothing else to do
    if (dropping) return viewBack();
    if (closeDialogs()) return settleHistory();
    if (LB.closing) { LB.closing = false; return settleHistory(); }
    if (!$("lightbox").hidden) { closeLightbox(true); return settleHistory(); }
    if (document.body.classList.contains("drawer")) { document.body.classList.remove("drawer"); return settleHistory(); }
    if (document.body.classList.contains("reading")) { closeArticle(); return settleHistory(); }
    if (Music.back()) return settleHistory();
    if (document.body.classList.contains("insettings")) {
      // Back from a settings page: to the main settings page
      if (setPage && !(history.state && history.state.setpage)) { setPage = ""; renderSettings(); return; }
      closeSettings();
      return settleHistory();
    }
    viewBack();
  });

  // ---------- Settings ----------
  // Every setting in one place. The rows drive the same controls as before (kept, hidden, in the sidebar),
  // so each setting still works exactly one way; the page redraws whenever one of them changes.
  const onOff = (v) => /^(On|Hidden)$/.test(v);
  function settingValue(id) { return ($(id).textContent.split(": ")[1] || "").trim(); }
  // The main page holds the account, a search, the switches changed most and one row per category; each category
  // is a page of its own. setPage is "" on the main page, else the category's id.
  let setPage = "", setQuery = "";
  const SET_PAGES = [
    ["reading", "Reading", "M4 5.5h6a2 2 0 0 1 2 2V19a1.5 1.5 0 0 0-1.5-1.5H4zM20 5.5h-6a2 2 0 0 0-2 2V19a1.5 1.5 0 0 1 1.5-1.5H20z"],
    ["health", "Alerts & feed health", "M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"],
    ["filtering", "Filtering", "M4 5h16l-6 7.5V19l-4-2v-4.5z"],
    ["sources", "Sources", "M5 5a14 14 0 0 1 14 14M5 11a8 8 0 0 1 8 8M6 18h.01"],
    ["media", "Podcasts & music", "M4 15v-3a8 8 0 0 1 16 0v3M3.5 14h4.5v6.5H5.3a1.8 1.8 0 0 1-1.8-1.8zM16 14h4.5v4.7a1.8 1.8 0 0 1-1.8 1.8H16z"],
    ["library", "Library & data", "M5 4.5h4v15H5zM10.5 4.5h4v15h-4zM15.5 5.5l3.8-1 3.2 14.6-3.8.9z"],
    ["app", "App", "M8 3.5h8a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 19V5A1.5 1.5 0 0 1 8 3.5zM11 17.5h2"]
  ];
  function renderSettings() {
    const body = $("setbody");
    const scroller = body.parentNode, top = scroller.scrollTop;
    const typing = document.activeElement && document.activeElement.id === "set-q";
    const caret = typing ? document.activeElement.selectionStart : 0;
    body.textContent = "";
    let out = body;   // where sections go (a hidden box while searching)
    const svg = (d) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", d); s.append(p); return s; };
    const section = (title, rows, note) => {
      const sec = el("section", "setsec");
      if (title) sec.append(el("h2", null, title));
      const card = el("div", "setcard");
      if (note) card.append(el("p", "setnote", note));
      rows.filter(Boolean).forEach(r => card.append(r));
      sec.append(card);
      out.append(sec);
      return card;
    };
    // A row: label (and a line of explanation); on the right a switch, a value, a badge, or nothing
    const row = (label, sub, opts) => {
      const b = el("button", "setrow" + (opts.danger ? " danger" : ""));
      b.type = "button";
      const txt = el("span", "settext");
      txt.append(el("b", null, label));
      if (sub) txt.append(el("span", null, sub));
      b.append(txt);
      if (opts.toggle != null) {
        b.setAttribute("role", "switch");
        b.setAttribute("aria-checked", String(!!opts.toggle));
        b.append(el("span", "switch" + (opts.toggle ? " on" : "")));
      } else if (opts.value != null) b.append(el("span", "setval" + (opts.good ? " s-good" : ""), opts.value));
      if (opts.toggle == null) b.append(el("span", "chev", "›"));
      b.onclick = () => { opts.go(); setTimeout(() => { if (document.body.classList.contains("insettings")) renderSettings(); }, 50); };
      return b;
    };
    // Choices side by side, one of them picked
    const seg = (label, choices, cur, pick) => {
      const box = el("div", "setseg");
      box.setAttribute("role", "radiogroup");
      box.setAttribute("aria-label", label);
      for (const [k, text, style] of choices) {
        const b = el("button", k === cur ? "on" : "", text);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(k === cur));
        if (style) b.style.cssText = style;
        b.onclick = () => { pick(k); renderSettings(); };
        box.append(b);
      }
      return box;
    };
    const block = (find, ...kids) => { const d = el("div", "setblock"); d.dataset.find = find; d.append(...kids); return d; };
    const click = (id) => () => $(id).click();
    const good = (v) => v && !/^(Off|None|Not set)$/i.test(v);
    const h = feedHealth(), toCheck = h.failing.length + h.quiet.length;
    const app = window.ReaderApp, updReady = !!(app && app.checkUpdate && Upd.latest > Upd.mine());

    const pages = {
      reading() {
        const size = S.settings.textSize || 100, i = SIZES.indexOf(size), sans = S.settings.readFont === "sans";
        const sample = el("p", "setsample", "For most readers nothing will look different. Feeds keep working, and old apps keep reading them.");
        sample.style.fontSize = (17 * size / 100) + "px";
        sample.style.fontFamily = sans ? "var(--sans)" : "var(--serif)";
        const minus = el("button", "setround", "A−"), plus = el("button", "setround big", "A+");
        minus.type = plus.type = "button";
        minus.setAttribute("aria-label", "Smaller text"); plus.setAttribute("aria-label", "Larger text");
        minus.disabled = i <= 0; plus.disabled = i >= SIZES.length - 1;
        const setSize = (n) => { S.settings.textSize = n; saveSettings(); applyReading(); renderSettings(); };
        minus.onclick = () => setSize(SIZES[Math.max(0, i - 1)]);
        plus.onclick = () => setSize(SIZES[Math.min(SIZES.length - 1, i + 1)]);
        const steps = el("span", "setsteps");
        const bars = el("span", "setbars");
        bars.setAttribute("aria-hidden", "true");
        SIZES.forEach((_, k) => bars.append(el("i", k <= i ? "on" : "")));
        steps.append(bars, el("span", null, sizeName(size)));
        const sizer = el("div", "setsizer");
        sizer.append(minus, steps, plus);
        section("Article text", [block("article text size font serif sans", sample, sizer,
          seg("Font", [["serif", "Serif", "font-family: var(--serif)"], ["sans", "Sans-serif", "font-family: var(--sans)"]], sans ? "sans" : "serif",
            (k) => { S.settings.readFont = k; saveSettings(); applyReading(); }))]);
        section("Timeline", [
          row("Hide read posts", "Read posts leave the timeline at the next refresh", { toggle: !!S.settings.unreadOnly, go: () => { S.settings.unreadOnly = !S.settings.unreadOnly; saveSettings(); renderList(true); } }),
          row("Mark read while scrolling", "A post you scroll past counts as read", { toggle: onOff(settingValue("scrollread-btn")), go: click("scrollread-btn") }),
          row("Show text previews", "The start of each post's text under its title", { toggle: onOff(settingValue("previews-btn")), go: click("previews-btn") })
        ]);
        section("", [
          row("Today digest", "The last 24 hours: up to 3 posts from each feed", { go: () => selectView("today") }),
          groupNames().length ? row("Groups on Home", "Which groups get a tab at the top of Home", { value: tabGroups().length + " of " + groupNames().length, go: () => openGroupsDialog() }) : null
        ]);
      },
      health() {
        const tiles = el("div", "settiles");
        for (const [n, label, cls] of [[S.feeds.length - toCheck, "Working", "s-ok"], [h.failing.length, "Not loading", "s-bad"], [h.quiet.length, "Quiet 2+ months", "s-warn"]]) {
          const t = el("div", "settile " + cls);
          t.append(el("b", null, String(n)), el("span", null, label));
          tiles.append(t);
        }
        out.append(block("feed health working failing quiet", tiles));
        const feedRow = (f, why, cls, action, act) => {
          const r = el("div", "setfeed");
          r.dataset.find = f.title + " " + why;
          const name = el("button", "settext");
          name.type = "button";
          name.append(el("b", null, f.title), el("span", cls, why));
          name.onclick = () => setTimeout(() => openFeedDialog(f), 0);
          const b = el("button", "btn small", action);
          b.type = "button";
          b.onclick = act;
          r.append(name, b);
          return r;
        };
        const unfollow = async (list) => {
          const r = await ask({ title: list.length === 1 ? "Unfollow " + list[0].title + "?" : "Unfollow " + list.length + " feeds?", text: "Their saved posts go too (starred ones included).", ok: "Unfollow", danger: true });
          if (r.action !== "ok") return;
          for (const f of list) await removeFeed(f.id);
          toast(list.length === 1 ? "Unfollowed " + list[0].title : "Unfollowed " + list.length + " feeds");
          renderSettings();
        };
        const rows = [
          ...h.failing.map(f => feedRow(f, f.error || "Not loading", "s-bad", "Retry", async (e) => {
            e.target.disabled = true; e.target.textContent = "Retrying…";
            await refresh([f], { quiet: true });
            renderSettings();
            toast(f.error ? f.title + " still isn't loading" : f.title + " is loading again");
          })),
          ...h.quiet.map(f => feedRow(f, h.latest[f.id] ? "Last post " + new Date(h.latest[f.id]).toLocaleDateString(undefined, { dateStyle: "medium" }) : "No posts yet", "s-warn", "Unfollow", () => unfollow([f])))
        ];
        const all = [...h.failing, ...h.quiet];
        if (all.length > 1) rows.push(row("Unfollow all " + all.length, "Every feed listed here", { danger: true, go: () => unfollow(all) }));
        section("Needs a look", rows.length ? rows : [el("p", "setnote", "Every feed is loading and has posted in the last 2 months.")]);
        const alertRows = [];
        const groupRow = (label, fs) => {
          const on = fs.length && fs.every(f => f.notify), some = fs.filter(f => f.notify).length;
          return row(label, on ? "All " + fs.length + " feeds" : some ? some + " of " + fs.length + " feeds" : "Off", { toggle: on, go: async () => {
            const turnOn = !on;
            if (turnOn && !(await Alerts.ask())) return;
            fs.forEach(f => { if (turnOn) f.notify = true; else delete f.notify; });
            saveFeeds(); Alerts.sync(); renderFeeds(); renderSettings();
          } });
        };
        groupNames().forEach(g => alertRows.push(groupRow(g, groupFeeds(g))));
        const loose = S.feeds.filter(f => !f.group);
        if (loose.length) alertRows.push(groupRow(groupNames().length ? "Not in a group" : "Every feed", loose));
        alertRows.push(row("Choose feeds one by one", "", { value: alertsLabel(), go: alertsMenu }));
        section("Post alerts", alertRows, window.ReaderApp ? "A notification when these feeds post, checked about every 15 minutes, even with the app closed." : "A notification when these feeds post, while BT Feeder is open (a background tab counts).");
      },
      filtering() {
        const list = words(S.settings.mutedWords);
        const saveWords = (ws) => {
          if (ws.length) S.settings.mutedWords = ws.join(", "); else delete S.settings.mutedWords;
          saveSettings(); applyMuted(); renderCounts(); renderList(true); renderSettings();
        };
        const form = el("form", "setadd");
        const inp = el("input");
        inp.type = "text"; inp.placeholder = "Add a word or phrase"; inp.setAttribute("aria-label", "Add a muted word");
        const add = el("button", "btn primary", "Mute");
        add.type = "submit";
        form.append(inp, add);
        form.onsubmit = (e) => { e.preventDefault(); const nw = words(inp.value).filter(w => !list.includes(w)); if (nw.length) saveWords(list.concat(nw)); };
        const chips = el("div", "setchips");
        for (const w of list) {
          const c = el("span", "setchip", w);
          const x = el("button", null, "×");
          x.type = "button";
          x.setAttribute("aria-label", "Unmute " + w);
          x.onclick = () => saveWords(list.filter(y => y !== w));
          c.append(x);
          chips.append(c);
        }
        section("Muted words", [block("muted words mute " + list.join(" "), form, list.length ? chips : el("p", "setnote", "Nothing muted yet."))], "Posts containing any of these are hidden from every feed.");
        const blocked = S.settings.xBlocked || [];
        const brows = blocked.map(hd => {
          const r = el("div", "setfeed");
          r.dataset.find = "blocked @" + hd;
          const t = el("span", "settext");
          t.append(el("b", null, "@" + hd));
          const b = el("button", "btn small", "Unblock");
          b.type = "button";
          b.onclick = () => {
            const keep = (S.settings.xBlocked || []).filter(x => x !== hd);
            if (keep.length) S.settings.xBlocked = keep; else delete S.settings.xBlocked;
            saveSettings(); applyBlocked(); renderCounts(); renderList(true); renderSettings();
          };
          r.append(t, b);
          return r;
        });
        section("Blocked accounts", brows.length ? brows : [el("p", "setnote", "No one is blocked. Block an X account from its card.")], brows.length ? "Their posts, reposts and quotes are hidden." : "");
        const filtered = S.feeds.filter(hasFilters);
        section("", [
          row("Hide YouTube Shorts", "Keep short vertical videos out of the timeline", { toggle: onOff(settingValue("shorts-btn")), go: click("shorts-btn") }),
          row("Filters on single feeds", "Feeds with their own words to hide or show", { value: filtered.length ? String(filtered.length) : "None", go: () => {
            if (!filtered.length) { toast("No feed has its own filters. Set them in a feed's Edit dialog."); return; }
            menu("Filters on single feeds", "Tap a feed to change its filters.", filtered.map(f => ({ label: f.title, fn: () => setTimeout(() => openFeedDialog(f), 0) })));
          } })
        ]);
      },
      sources() {
        const xs = settingValue("xsession-btn"), ds = discordSet();
        const steps = [
          ["X session", xSessionOn() ? "Your own X cookies (a spare account)" : "Not set up", xSessionOn(), row("X session", xSessionOn() ? "Signed in with your own X cookies" : "Read X accounts signed in with a spare X account", { value: xs, good: xSessionOn(), go: click("xsession-btn") })],
          ["Nitter", "", nitterOn(), row("Nitter", "When the X session can't, through Nitter servers", { toggle: nitterOn(), go: () => {
            if (nitterOn()) S.settings.nitterOff = true; else delete S.settings.nitterOff;
            saveSettings();
            toast(nitterOn() ? "Nitter is on" : xSessionOn() ? "Nitter is off: X accounts are read with your X session only" : "Nitter is off: set up an X session to keep reading X accounts");
          } })],
          ["Discord backup", "", ds && !S.settings.discordOff, ds
            ? row("Discord backup", "X posts from the Discord channel ReadyBot posts them into (setup kept while off)", { toggle: !S.settings.discordOff, go: () => {
                if (S.settings.discordOff) delete S.settings.discordOff; else S.settings.discordOff = true;
                saveSettings(); applyDiscord();
                toast(S.settings.discordOff ? "Discord backup paused" : "Discord backup on");
              } })
            : row("Discord backup", "When the others fail, take X posts from a Discord channel", { value: "Set up", go: click("discord-btn") })]
        ];
        const chain = steps.map(([, , live, r], k) => {
          const n = el("span", "setnum" + (live ? " on" : ""), String(k + 1));
          n.setAttribute("aria-hidden", "true");
          r.prepend(n);
          return r;
        });
        if (ds) chain.push(row("Discord channel", "Change the Discord bot or channel", { value: settingValue("discord-btn"), go: click("discord-btn") }));
        section("X accounts", chain, "Tried in this order. The lit steps are on.");
        section("YouTube", [
          row("YouTube API key", "Reads channels and video lengths (needed for Podcasts)", { value: settingValue("ytkey-btn"), good: good(settingValue("ytkey-btn")), go: click("ytkey-btn") }),
          row("YouTube fallback", "Your own Invidious server, for videos that won't play and audio-only podcasts", { value: settingValue("invidious-btn"), good: good(settingValue("invidious-btn")), go: click("invidious-btn") })
        ]);
        section("Reddit", [
          row("Reddit Client ID", "Read subreddits through Reddit's API (your own app) instead of RSS", { value: settingValue("reddit-btn"), good: good(settingValue("reddit-btn")), go: click("reddit-btn") })
        ]);
        section("Telegram", [
          row("Songs from Telegram", "Songs sent or forwarded to your own bot are added to your music", { value: Music.telegramLabel(), good: good(Music.telegramLabel()), go: () => Music.telegram() }),
          row("Music downloader bot", "The bot that finds songs by name: ⤓ on a song opens it", { value: Music.dlBotLabel(), good: good(Music.dlBotLabel()), go: () => Music.dlBot() })
        ]);
      },
      media() {
        const cur = Sleep.end ? "end" : Sleep.until ? "on" : "off";
        const grid = el("div", "setgrid");
        grid.setAttribute("role", "group");
        grid.setAttribute("aria-label", "Sleep timer");
        for (const [k, label] of [["off", "Off"], [5, "5 min"], [15, "15 min"], [30, "30 min"], [45, "45 min"], [60, "60 min"], [90, "90 min"], ["end", "End"]]) {
          const b = el("button", (k === "off" && cur === "off") || (k === "end" && cur === "end") ? "on" : "", label);
          b.type = "button";
          b.onclick = () => { if (k === "off") { setSleep(0); toast("Sleep timer off"); } else setSleep(k); renderSettings(); };
          grid.append(b);
        }
        const head = el("div", "sethead");
        head.append(el("span", null, "Pause what's playing after a while, or at the end of the episode or song"), el("b", cur === "off" ? "" : "s-good", sleepLabel()));
        section("Sleep timer", [block("sleep timer", head, grid)]);
        section("Podcasts", [
          row("Skip silence", "Quiet parts play at 3× speed (episodes played as audio, with the YouTube fallback)", { toggle: !!S.settings.skipSilence, go: () => { S.settings.skipSilence = !S.settings.skipSilence; saveSettings(); } }),
          row("YouTube key & fallback", "Needed for episode lengths and audio-only playback", { value: "Sources", go: () => openSetPage("sources") })
        ]);
        section("Music", [
          row("Liked songs", "Songs you liked in Music", { value: String(Music.likedCount()), go: () => { Music.openTab("liked"); selectView("music"); } }),
          row("Songs from Telegram", "Songs sent to your bot are added to your music", { value: Music.telegramLabel(), good: good(Music.telegramLabel()), go: () => Music.telegram() }),
          row("Music downloader bot", "Finds songs by name from ⤓ on a song", { value: Music.dlBotLabel(), good: good(Music.dlBotLabel()), go: () => Music.dlBot() })
        ]);
      },
      library() {
        const c = counts();
        const tiles = el("div", "setlib");
        for (const [label, n, d, go] of [
          ["Starred", c.starred, "m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z", () => selectView("starred")],
          ["Read later", c.later, "M7 3.5h10a1 1 0 0 1 1 1V20l-6-4-6 4V4.5a1 1 0 0 1 1-1z", () => selectView("later")],
          ["Liked songs", Music.likedCount(), "M9 18V5l11-2v13M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3zM20 16a3 3 0 1 1-3-3 3 3 0 0 1 3 3z", () => { Music.openTab("liked"); selectView("music"); }],
          ["Saved searches", smartList().length, "M11 17.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM20 20l-4.2-4.2", () => selectView("explore")]
        ]) {
          const b = el("button", "setlibtile");
          b.type = "button";
          const ic = el("span", "setic");
          ic.append(svg(d));
          const line = el("span", "setlibline");
          line.append(el("span", null, label), el("b", null, String(n)));
          b.append(ic, line);
          b.dataset.find = label;
          b.onclick = go;
          tiles.append(b);
        }
        out.append(tiles);
        const nG = groupNames().length;
        section("Your feeds", [
          row("Import feeds", "Add feeds from an OPML file", { go: click("import-btn") }),
          row("Export feeds", "Save all your feeds as an OPML file", { go: click("export-btn") })
        ], "Following " + S.feeds.length + " feed" + (S.feeds.length === 1 ? "" : "s") + (nG ? " in " + nG + " group" + (nG === 1 ? "" : "s") : "") + ".");
        const acc = $("account-btn");
        section("Where it's kept", [
          !acc.hidden ? row(acc.querySelector(".acc-label").textContent, acc.querySelector(".acc-sub").textContent || "Account, sign out, delete account", { go: click("account-btn") }) : null
        ], !acc.hidden
          ? "Everything is saved on this device. Signed in, your feeds, groups, filters, settings, starred and read posts stay the same on every device."
          : "Everything is saved in this browser, on this device only.");
      },
      app() {
        if (!app) {
          section("BT Feeder", [], "You're using the website. It's always the latest version: there's nothing to update.");
        } else if (!app.checkUpdate) {
          section("App update", [row("App update", "This version can't update itself: download BT-Feeder.apk once more from the Releases page", { go: () => window.open("https://github.com/BtheHero/reader/releases/tag/app-latest", "_blank") })]);
        } else {
          const card = el("div", "setupd");
          const head = el("div", "setupdhead");
          const ic = el("span", "setic big");
          ic.append(svg("M5 5a14 14 0 0 1 14 14M5 11a8 8 0 0 1 8 8M6 18h.01"));
          const t = el("span", "settext");
          t.append(el("b", null, "BT Feeder for Android"), el("span", null, "Build " + Upd.mine() + (Upd.checked && !updReady ? " · up to date" : "")));
          head.append(ic, t);
          card.append(head);
          if (updReady) {
            const n = el("div", "setready");
            n.append(el("b", null, "Build " + Upd.latest + " is ready"), el("span", null, "The app closes to install it. Open it again when it's done."));
            card.append(n);
          }
          const b = el("button", "btn" + (updReady && !Upd.busy ? " primary" : ""), Upd.busy ? "Downloading…" : updReady ? "Update now" : "Check for an update");
          b.type = "button";
          b.disabled = Upd.busy;
          b.onclick = () => { if (updReady) Upd.install(); else Upd.check(true); renderSettings(); };
          card.append(b, el("p", "setnote", "Checks for a new build when the app opens, at most every 6 hours. The feed reader itself is the live site, so it's always up to date."));
          out.append(block("app update build version", card));
          section("Built in", [
            block("ad blocking", (() => { const r = el("div", "setfeed"); const s = el("span", "settext"); s.append(el("b", null, "Ad blocking"), el("span", null, "Ad and tracking servers are blocked in posts and players")); r.append(s, el("span", "setval s-good", "On")); return r; })()),
            block("background playback", (() => { const r = el("div", "setfeed"); const s = el("span", "settext"); s.append(el("b", null, "Background playback"), el("span", null, "Podcasts and music keep playing with the screen off")); r.append(s, el("span", "setval s-good", "On")); return r; })())
          ]);
        }
        section("", [
          row("Releases page", "", { go: () => window.open("https://github.com/BtheHero/reader/releases/tag/app-latest", "_blank") }),
          row("Source code", "", { go: () => window.open("https://github.com/BtheHero/reader", "_blank") })
        ]);
      }
    };

    const badges = {
      health: toCheck ? [toCheck + " to check", "s-warn"] : null,
      sources: (() => { const n = [xSessionOn(), nitterOn(), discordSet() && !S.settings.discordOff].filter(Boolean).length; return [n + " on", "s-ok"]; })(),
      app: updReady ? ["Update", "s-accent"] : null
    };
    const subs = {
      reading: "Article text, timeline, Today digest",
      health: "Post alerts, feeds that fail or go quiet",
      filtering: "Muted words, blocked accounts, Shorts",
      sources: "X, YouTube, Reddit, Telegram",
      media: "Sleep timer, skip silence, music bots",
      library: "Starred, read later, import / export",
      app: app ? (updReady ? "Build " + Upd.latest + " is ready" : "Updates, ad blocking") : "Version and source code"
    };

    $("settings-title").textContent = setPage ? SET_PAGES.find(p => p[0] === setPage)[1] : "Settings";
    if (setPage) {
      pages[setPage]();
    } else {
      const acc = $("account-btn");
      if (!acc.hidden) {
        const a = el("button", "setacc");
        a.type = "button";
        const av = el("span", "setic big");
        av.append(svg("M12 12.3a3.8 3.8 0 1 0 0-7.6 3.8 3.8 0 0 0 0 7.6zM4.5 20c1-3.8 4-5.8 7.5-5.8s6.5 2 7.5 5.8"));
        const t = el("span", "settext");
        t.append(el("b", null, acc.querySelector(".acc-label").textContent), el("span", null, acc.querySelector(".acc-sub").textContent));
        a.append(av, t, el("span", "chev", "›"));
        a.onclick = click("account-btn");
        body.append(a);
      }
      const q = el("input", "setq");
      q.type = "search"; q.id = "set-q"; q.placeholder = "Search settings"; q.setAttribute("aria-label", "Search settings");
      q.value = setQuery;
      q.oninput = () => { setQuery = q.value; renderSettings(); };
      body.append(q);
      const query = setQuery.trim().toLowerCase();
      if (query) {
        // Build every page out of sight, then bring over the rows that match
        const hidden = el("div");
        out = hidden;
        for (const [id] of SET_PAGES) pages[id]();
        out = body;
        const hits = [...hidden.querySelectorAll(".setrow, [data-find]")].filter(n => !n.parentNode.closest("[data-find]") && (n.dataset.find || n.textContent).toLowerCase().includes(query));
        if (hits.length) section("Results", hits);
        else body.append(el("p", "setabout", "No setting matches “" + setQuery.trim() + "”"));
      } else {
        section("Quick switches", [
          block("theme light dark system", el("span", "setlabel", "Theme"), seg("Theme", [["system", "System"], ["light", "Light"], ["dark", "Dark"]], S.settings.theme || "system",
            (k) => { S.settings.theme = k; applyTheme(); saveSettings(); })),
          row("Hide read posts", "", { toggle: !!S.settings.unreadOnly, go: () => { S.settings.unreadOnly = !S.settings.unreadOnly; saveSettings(); renderList(true); } }),
          row("Mark read while scrolling", "", { toggle: onOff(settingValue("scrollread-btn")), go: click("scrollread-btn") }),
          row("Show text previews", "", { toggle: onOff(settingValue("previews-btn")), go: click("previews-btn") })
        ]);
        const cats = SET_PAGES.map(([id, label, d]) => {
          const b = el("button", "setrow setcat");
          b.type = "button";
          const ic = el("span", "setic c-" + id);
          ic.append(svg(d));
          const t = el("span", "settext");
          t.append(el("b", null, label), el("span", null, subs[id]));
          b.append(ic, t);
          if (badges[id]) b.append(el("span", "setbadge " + badges[id][1], badges[id][0]));
          b.append(el("span", "chev", "›"));
          b.onclick = () => openSetPage(id);
          return b;
        });
        section("", cats);
      }
      body.append(el("p", "setabout", "BT Feeder · following " + S.feeds.length + " feed" + (S.feeds.length === 1 ? "" : "s")));
      if (typing) { const n = $("set-q"); n.focus(); n.setSelectionRange(caret, caret); }
    }
    scroller.scrollTop = top;
  }
  function openSetPage(id) {
    setPage = id;
    renderSettings();
    $("setbody").parentNode.scrollTop = 0;
    history.pushState({ settings: true, setpage: id }, "");
  }
  function openSettings() {
    closeDrawer();
    setPage = ""; setQuery = "";
    renderSettings();
    document.body.classList.add("insettings");
    for (const b of document.querySelectorAll(".side .nav, .tabs [data-view]")) b.classList.remove("active");
    $("settings-nav").classList.add("active");
    if (!(history.state && history.state.settings)) history.pushState({ settings: true }, "");
  }
  function closeSettings() { document.body.classList.remove("insettings"); $("settings-nav").classList.remove("active"); markActiveNav(); }
  $("settings-nav").onclick = openSettings;
  $("settings-top").onclick = openSettings;
  $("settings-back").onclick = () => {
    if (history.state && history.state.settings) history.back();
    else if (setPage) { setPage = ""; renderSettings(); }
    else closeSettings();
  };
  // Redraw when a setting changes (its hidden control's label changes), or a settings dialog closes
  new MutationObserver(() => { if (document.body.classList.contains("insettings")) renderSettings(); }).observe($("sidefoot"), { subtree: true, childList: true, characterData: true });
  for (const d of ["ask-dialog", "blocked-dialog", "groups-dialog", "account-dialog", "a-menu"]) $(d) && $(d).addEventListener("close", () => { if (document.body.classList.contains("insettings")) setTimeout(renderSettings, 0); });

  // ---------- Dialogs ----------

  function openAddDialog() {
    closeDrawer();
    $("add-url").value = "";
    $("add-group").value = S.view.startsWith("group:") ? S.view.slice(6) : "";
    $("add-podcast").checked = S.view === "podcasts";
    $("add-pod-row").hidden = S.view !== "podcasts";
    addState.input = "";
    addState.found = null;
    addState.picked = null;
    showAddResults();
    addMessage("");
    renderSuggest();
    $("add-dialog").showModal();
    $("add-url").focus();
  }

  // Look for feeds while the person types, and list the ones that really exist
  // Finding a feed shows what it posts; following it is a separate step (the Follow button)
  const addState = { input: "", found: null, picked: null, seq: 0, timer: 0, busy: false };

  function addMessage(msg, isError) {
    const m = $("add-error");
    m.hidden = !msg;
    m.textContent = msg || "";
    m.classList.toggle("error", !!isError);
    m.classList.toggle("hint", !isError);
  }

  async function search(input) {
    const seq = ++addState.seq;
    addState.input = input;
    addState.found = null;
    addState.picked = null;
    addMessage("");
    showAddResults();
    searching(true);
    try {
      const found = await findFeeds(input);
      if (seq !== addState.seq) return null;
      searching(false);
      addState.found = found;
      // One feed (or one not followed yet): show it straight away; several: let them choose
      const open = found.filter(r => !subscribedTo(r.url, r.parsed));
      addState.picked = found.length === 1 ? found[0] : open.length === 1 ? open[0] : null;
      addMessage(found.length > 1 && !addState.picked ? "Found " + found.length + " feeds. Pick one to see it:" : "");
      showAddResults();
      return found;
    } catch (err) {
      if (seq !== addState.seq) return null;
      searching(false);
      addMessage(err.message, true);
      return null;
    }
  }

  // Searching for a feed: a spinner line and a moving bar along the top of the dialog
  function searching(on) {
    $("add-searching").hidden = !on;
    $("add-dialog").classList.toggle("busy", on);
  }

  function showAddResults() {
    const ul = $("add-results");
    ul.textContent = "";
    const list = addState.found || [];
    for (const r of list.length > 1 ? list : []) {
      const p = r.parsed;
      const li = el("li");
      const b = el("button", "result" + (r === addState.picked ? " picked" : ""));
      b.type = "button";
      b.setAttribute("aria-pressed", r === addState.picked);
      const subscribed = !!subscribedTo(r.url, p);
      b.append(el("b", null, p.title || host(r.url)), el("span", "url", r.x ? "x.com/" + r.x + " · via " + (r.viaX ? "your X session" : host(r.url)) : r.url.replace(/^https?:\/\//, "")), el("span", "info", subscribed ? "Already following" : feedInfo(p)));
      b.onclick = () => { addState.picked = r; addMessage(""); showAddResults(); };
      li.append(b);
      ul.append(li);
    }
    ul.hidden = !ul.children.length;
    showAddPreview();
    syncAddButton();
  }

  const feedInfo = (p) => {
    const latest = p.items.reduce((m, i) => Math.max(m, i.date || 0), 0);
    return [p.items.length + (p.items.length === 1 ? " post" : " posts"), latest ? "latest " + ago(latest) + (ago(latest) === "now" ? "" : " ago") : ""].filter(Boolean).join(" · ");
  };

  // The picked feed: its name, address and latest posts, to look at before following it
  function showAddPreview() {
    const box = $("add-preview");
    box.textContent = "";
    const r = addState.picked;
    box.hidden = !r;
    if (!r) return;
    const p = r.parsed;
    const head = el("div", "aphead");
    const icon = el("img", "apicon");
    icon.alt = ""; icon.referrerPolicy = "no-referrer";
    icon.src = p.icon || "https://icons.duckduckgo.com/ip3/" + host(p.siteUrl || r.url) + ".ico";
    icon.onerror = () => icon.remove();
    const txt = el("div");
    const already = subscribedTo(r.url, p);
    txt.append(el("b", null, p.title || host(r.url)), el("span", "url", r.x ? "@" + r.x : host(p.siteUrl || r.url) || r.url), el("span", "info", (already ? "You follow this · " : "") + feedInfo(p)));
    head.append(icon, txt);
    box.append(head);
    const posts = [...p.items].sort((a, b) => (b.date || 0) - (a.date || 0)).slice(0, 4);
    if (!posts.length) box.append(el("p", "hint", "No posts in this feed yet."));
    const ul = el("ul", "apposts");
    const lookups = [];
    for (const it of posts) {
      const li = el("li");
      const a = el("a");
      if (it.link) { a.href = it.link; a.target = "_blank"; a.rel = "noopener noreferrer"; }
      const pic = el("span", "apthumb");
      const src = it.image || (it.video && it.video.poster) || "";
      const setPic = (u) => {
        pic.textContent = "";
        const img = el("img"); img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer"; img.src = u;
        img.onerror = () => img.remove();
        pic.append(img);
      };
      if (src) setPic(src);
      else if (!og.off && it.link && !r.x && !YT_FEED.test(r.url) && !Parse.isReddit(r.url) && !OG_SKIP.test(host(it.link)) && !it.video) lookups.push([it.link, setPic]);
      const words = el("span", "aptext");
      const t = it.title && it.title !== "(untitled)" ? it.title : Parse.plain(it.html, 140);
      words.append(el("span", "aptitle", t), el("span", "info", it.date ? ago(it.date) + (ago(it.date) === "now" ? "" : " ago") : ""));
      a.append(pic, words);
      li.append(a);
      ul.append(li);
    }
    box.append(ul);
    // Posts without a picture: show the article's preview picture, as the timeline will
    if (lookups.length) {
      fetch(OG_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ urls: lookups.map(l => l[0]) }) })
        .then(res => res.ok ? res.json() : null)
        .then(d => { if (d && addState.picked === r) (d.results || []).forEach((x, n) => { if (x && x.image && !OG_LOGO.test(x.image)) lookups[n][1](x.image); }); })
        .catch(() => {});
    }
  }

  // The dialog's main button: "Find feed" until a feed is picked, then "Follow"
  function syncAddButton() {
    const btn = $("add-submit");
    if (addState.busy) return;
    const r = addState.picked;
    const v = $("add-url").value.trim();
    const current = r && strip(v) === strip(addState.input);
    const already = current && subscribedTo(r.url, r.parsed);
    btn.textContent = already ? "Already following" : current ? "Follow" : "Find feed";
    btn.disabled = !!already;
  }
  const strip = (x) => x.replace(/^https?:\/\//i, "").replace(/\/+$/, "");

  async function subscribe(r) {
    try {
      await addFeed(r.url, r.parsed, r.x, r.xid);
      $("add-dialog").close();
    } catch (err) {
      addMessage(err.message, true);
    }
  }

  $("add-url").addEventListener("input", () => {
    // The podcast option is offered for YouTube addresses (and always in Podcasts)
    $("add-pod-row").hidden = !(S.view === "podcasts" || /youtu\.?be|youtube\.com/i.test($("add-url").value));
    clearTimeout(addState.timer);
    const v = $("add-url").value.trim();
    if (v === addState.input) return;
    addState.seq++;
    addState.found = null;
    addState.picked = null;
    showAddResults();
    addMessage("");
    if (looksLikeAddress(v)) addState.timer = setTimeout(() => search(v), 700);
  });
  // Fill in the scheme when the box loses focus, so "example.com" reads as an address
  $("add-url").addEventListener("blur", () => {
    const v = $("add-url").value.trim();
    if (v && !/^https?:\/\//i.test(v) && looksLikeAddress(v)) $("add-url").value = "https://" + v;
  });

  // Enter / the main button: look for the feed (and show it); once a feed is showing, follow it
  $("add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    clearTimeout(addState.timer);
    const v = $("add-url").value.trim();
    if (!v || addState.busy) return;
    const btn = $("add-submit");
    const current = strip(v) === strip(addState.input);
    if (current && addState.picked) {
      if (subscribedTo(addState.picked.url, addState.picked.parsed)) return;
      addState.busy = true;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span>Following…';
      try { await subscribe(addState.picked); } finally { addState.busy = false; btn.disabled = false; syncAddButton(); }
      return;
    }
    if (current && addState.found && addState.found.length > 1) return addMessage("Pick one of the feeds above to see it.", true);
    addState.busy = true;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>Looking…';
    try {
      const found = await search(v);
      if (found && !found.some(r => !subscribedTo(r.url, r.parsed)) && found.length === 1) addMessage("You already follow " + (found[0].parsed.title || "this feed") + ".", true);
    } finally {
      addState.busy = false;
      btn.disabled = false;
      syncAddButton();
    }
  });
  $("add-cancel").onclick = () => $("add-dialog").close();

  let editing = null;
  function openFeedDialog(f) {
    editing = f;
    $("feed-name").value = f.title;
    $("feed-url").value = f.url;
    $("feed-group").value = f.group || "";
    $("feed-grouponly").checked = !!f.groupOnly;
    $("feed-priority").checked = !!f.priority;
    $("feed-grouponly-row").hidden = !f.group;
    const r = f.filters || {};
    $("flt-mute").value = r.mute || "";
    $("flt-only").value = r.only || "";
    $("flt-media").checked = !!r.mediaOnly;
    $("flt-text").checked = !!r.textOnly;
    $("flt-reposts").checked = !!r.noReposts;
    $("flt-replies").checked = !!r.noReplies;
    $("flt-x").hidden = !f.x;
    $("pod-opts").hidden = !YT_FEED.test(f.url);
    $("feed-podcast").checked = !!f.podcast;
    $("feed-podmin").value = f.podMin || 60;
    $("feed-notify").checked = !!f.notify;
    $("feed-full").checked = !!f.fullText;
    $("feed-og").checked = !f.noOg;
    $("feed-og-row").hidden = !!f.x || YT_FEED.test(f.url) || Parse.isReddit(f.url);
    const sn = $("feed-snooze");
    sn.querySelector('option[value="keep"]')?.remove();
    if (f.snoozeUntil > Date.now()) {
      const o = el("option", null, "Snoozed until " + new Date(f.snoozeUntil).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
      o.value = "keep";
      sn.prepend(o);
      sn.querySelector('option[value=""]').textContent = "Unsnooze";
      sn.value = "keep";
    } else { sn.querySelector('option[value=""]').textContent = "Not snoozed"; sn.value = ""; }
    $("feed-error").textContent = f.error ? "Last refresh: " + f.error : "";
    $("feed-error").hidden = !f.error;
    $("feed-dialog").showModal();
  }
  $("feed-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!editing) return $("feed-dialog").close();
    const name = $("feed-name").value.trim();
    if (name && name !== editing.title) { editing.title = name; editing.customTitle = true; }
    editing.group = $("feed-group").value.trim().replace(/\s+/g, " ");
    if (!editing.group) delete editing.group;
    if (editing.group && $("feed-grouponly").checked) editing.groupOnly = true; else delete editing.groupOnly;
    if ($("feed-priority").checked) editing.priority = true; else delete editing.priority;
    if ($("feed-full").checked) editing.fullText = true; else delete editing.fullText;
    if ($("feed-og").checked === !!editing.noOg) {
      // Pictures from articles switched: take those pictures off its posts, or put back the ones already found
      if ($("feed-og").checked) delete editing.noOg; else editing.noOg = true;
      const ch = [];
      for (const i of S.items.values()) {
        if (i.feedId !== editing.id || !i.og || i.video) continue;
        if (editing.noOg && i.image === i.og) { i.image = ""; ch.push(i); }
        else if (!editing.noOg && !i.image) { i.image = i.og; ch.push(i); }
      }
      saveItems(ch);
    }
    if ($("feed-snooze").value !== "keep") snoozeFor(editing, +$("feed-snooze").value || 0);
    if ($("feed-notify").checked !== !!editing.notify) setNotify(editing, $("feed-notify").checked);
    const filters = { mute: $("flt-mute").value.trim(), only: $("flt-only").value.trim(), mediaOnly: $("flt-media").checked, textOnly: $("flt-text").checked,
      noReposts: !!editing.x && $("flt-reposts").checked, noReplies: !!editing.x && $("flt-replies").checked };
    if (hasFilters({ filters })) editing.filters = filters; else delete editing.filters;
    if (YT_FEED.test(editing.url)) {
      const wasPod = !!editing.podcast;
      if ($("feed-podcast").checked) { editing.podcast = true; editing.podMin = Math.max(1, Math.min(600, parseInt($("feed-podmin").value, 10) || 60)); }
      else { delete editing.podcast; delete editing.podMin; }
      if (!wasPod && editing.podcast) setTimeout(podDurations, 0);
    }
    S.feeds.sort((a, b) => a.title.localeCompare(b.title));
    saveFeeds();
    renderFeeds();
    renderList(true);
    $("feed-dialog").close();
  });
  $("feed-cancel").onclick = () => $("feed-dialog").close();
  // "Only show in its group" makes sense once the feed has a group
  $("feed-group").addEventListener("input", () => { $("feed-grouponly-row").hidden = !$("feed-group").value.trim(); });
  $("feed-delete").onclick = () => { if (editing) unfollow(editing); };
  for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", (e) => { if (e.target === d) d.close(); });

  // ---------- OPML ----------

  $("import-btn").onclick = () => $("import-file").click();
  $("import-file").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const list = Parse.parseOpml(await file.text());
    if (!list) return toast("That file isn't valid OPML");
    const known = new Set(S.feeds.map(f => f.url));
    const fresh = list.filter(f => !known.has(f.url) && known.add(f.url));
    if (!fresh.length) return toast("No new feeds in that file");
    const feeds = fresh.map(f => ({ id: uid(), url: f.url, title: f.title || host(f.url), siteUrl: f.siteUrl, added: Date.now(), lastFetch: 0, error: "", customTitle: !!f.title, ...(f.group ? { group: f.group } : {}) }));
    S.feeds.push(...feeds);
    S.feeds.sort((a, b) => a.title.localeCompare(b.title));
    await saveFeeds();
    closeDrawer();
    renderFeeds();
    renderList();
    toast("Imported " + feeds.length + " feed" + (feeds.length === 1 ? "" : "s"));
    refresh(feeds);
  };

  $("export-btn").onclick = () => {
    if (!S.feeds.length) return toast("No feeds to export yet");
    // In the Android app, the app saves it to Downloads (its web view can't download files itself)
    if (window.ReaderApp) return window.ReaderApp.saveFile("reader-subscriptions.opml", "text/x-opml", Parse.buildOpml(S.feeds));
    const blob = new Blob([Parse.buildOpml(S.feeds)], { type: "text/x-opml" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = "reader-subscriptions.opml";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  function applyShorts() { $("shorts-btn").textContent = "Shorts: " + (S.settings.hideShorts ? "Hidden" : "Shown"); }
  $("shorts-btn").onclick = () => {
    S.settings.hideShorts = !S.settings.hideShorts;
    applyShorts();
    saveSettings();
    renderCounts();
    renderList(true);
  };

  // ---------- Theme ----------

  const THEMES = ["system", "light", "dark"];
  function applyTheme() {
    const t = S.settings.theme;
    if (t === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = t;
    $("theme-btn").textContent = "Theme: " + t.charAt(0).toUpperCase() + t.slice(1);
    const dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = dark ? "#0c0e11" : "#ffffff";
  }
  $("theme-btn").onclick = () => {
    S.settings.theme = THEMES[(THEMES.indexOf(S.settings.theme) + 1) % THEMES.length];
    applyTheme();
    saveSettings();
  };
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

  // ---------- Status and toasts ----------

  function status(msg, isError) {
    const s = $("status");
    s.hidden = !msg;
    s.textContent = msg || "";
    s.classList.toggle("error", !!isError);
  }

  // BT Feeder's own question dialog, instead of the browser's prompt() / confirm() boxes.
  // ask({ title, text, input, placeholder, ok, extra, danger }) → { action: "ok" | "extra" | "cancel", value }
  function ask(o) {
    return new Promise((resolve) => {
      const d = $("ask-dialog"), inp = $("ask-input"), extra = $("ask-extra");
      $("ask-title").textContent = o.title || "";
      $("ask-text").textContent = o.text || "";
      $("ask-text").hidden = !o.text;
      inp.hidden = o.input == null;
      inp.value = o.input || "";
      inp.placeholder = o.placeholder || "";
      $("ask-ok").textContent = o.ok || "OK";
      $("ask-ok").classList.toggle("danger-fill", !!o.danger);
      extra.hidden = !o.extra;
      extra.textContent = o.extra || "";
      let done = false;
      const finish = (action) => {
        if (done) return;
        done = true;
        $("ask-form").removeEventListener("submit", onSubmit);
        d.removeEventListener("close", onClose);
        if (d.open) d.close();
        resolve({ action, value: inp.value.trim() });
      };
      const onSubmit = (e) => { e.preventDefault(); finish("ok"); };
      // (A "closed" notice left over from the previous question arrives while this one is open: ignore it)
      const onClose = () => { if (!d.open) finish("cancel"); };
      $("ask-form").addEventListener("submit", onSubmit);
      d.addEventListener("close", onClose);
      $("ask-cancel").onclick = () => finish("cancel");
      extra.onclick = () => finish("extra");
      d.showModal();
      if (!inp.hidden) setTimeout(() => { inp.focus(); inp.select(); }, 0);
    });
  }

  let toastTimer = 0;
  function toast(msg, action, onAction) {
    const t = $("toast");
    t.textContent = msg;
    if (action) {
      const b = el("button", null, action);
      b.onclick = () => { onAction(); t.classList.remove("show"); };
      t.append(b);
    }
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), action ? 6000 : 3000);
  }

  // ---------- Events ----------

  document.querySelector(".views").addEventListener("click", (e) => { const b = e.target.closest(".nav"); if (b && b.dataset.view) selectView(b.dataset.view); });
  $("feeds").addEventListener("click", (e) => { const b = e.target.closest(".nav"); if (b) selectView(b.dataset.view); });
  $("items").addEventListener("click", (e) => {
    const li = e.target.closest(".post");
    if (!li) return;
    const it = S.items.get(li.dataset.key);
    if (!it) return;
    if (li.classList.contains("pod")) {
      const goto = e.target.closest("[data-view]");
      if (goto) return selectView(goto.dataset.view);
      if (e.target.closest(".podnotes")) return openArticle(it.key);
      if (e.target.closest(".podq")) return toggleQueue(it);
      return podPlay(it);
    }
    // In a conversation, the post that was tapped; the buttons are its newest post's
    const step = e.target.closest(".step");
    const on = (step && S.items.get(step.dataset.part)) || it;
    if (e.target.closest(".talkmore")) { openTalks.add(cardItems(it.key)[0].key); return redrawRow(it); }
    if (e.target.closest(".quote")) return openQuote(on);
    if (e.target.closest("a, .player")) return;   // links and the player handle themselves
    const goto = e.target.closest("[data-view]");
    if (goto) return goto.dataset.view === S.view ? openArticle(on.key) : selectView(goto.dataset.view);
    const act = e.target.closest(".pact");
    if (act) {
      if (act.classList.contains("star")) setStar(it, !it.star);
      else if (act.classList.contains("later")) setLater(it, !it.later, true);
      else if (act.classList.contains("share")) share(it);
      else postMenu(it);
      return;
    }
    const cell = e.target.closest(".pgallery .cell");
    if (cell) return openLightbox(gallery(on), +cell.dataset.i);
    if (e.target.closest(".pmedia.playable, .pmedia.audio")) return playInline(step || li, on);
    if (step && step.dataset.above) return openAbove(on);
    openArticle(on.key);
  });
  $("top").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) selectView(b.dataset.view); });
  $("items").addEventListener("keydown", (e) => { const li = e.target.closest(".post"); if (li && e.key === "Enter") openArticle(li.dataset.key); });
  $("add-btn").onclick = openAddDialog;
  $("menu-btn").onclick = openDrawer;
  $("scrim").onclick = closeDrawer;
  function refreshView() {
    const feeds = S.view.startsWith("feed:") ? [feedById(S.view.slice(5))].filter(Boolean) : S.view.startsWith("group:") ? groupFeeds(S.view.slice(6)) : S.view === "podcasts" ? S.feeds.filter(f => f.podcast) : S.feeds;
    if (!feeds.length) { endPull(); return openAddDialog(); }
    // Each feed / account once every REFRESH_EVERY minutes; one whose last refresh failed can be tried again now
    const mins = refreshWait(feeds);
    if (mins) { endPull(); return toast("You can refresh again in " + mins + " min"); }
    const wait = REFRESH_EVERY * 60000, now = Date.now();
    refresh(feeds.filter(f => f.error || !f.lastOk || now - f.lastOk >= wait), { view: feeds });
  }

  // ---------- Pull to refresh (touch: pull down at the top; mouse / trackpad: keep scrolling up at the top) ----------
  const PULL_AT = 64;
  let pull = null, wheelPull = 0, wheelTimer = 0;
  function setPull(px, settle) {
    const ptr = $("ptr");
    ptr.classList.toggle("settle", !!settle);
    ptr.style.transform = "translate(-50%, " + (px - 48) + "px) rotate(" + (px * 4) + "deg)";
    ptr.style.opacity = Math.min(1, px / PULL_AT);
    ptr.classList.toggle("ready", px >= PULL_AT);
  }
  function startPullRefresh() {
    $("ptr").classList.add("spinning");
    setPull(PULL_AT - 8, true);
    refreshView();
  }
  function endPull() { $("ptr").classList.remove("spinning", "ready"); setPull(0, true); }
  const tl = $("timeline");
  tl.addEventListener("touchstart", (e) => { pull = tl.scrollTop <= 0 && !S.refreshing && !S.opening ? { y: e.touches[0].clientY, d: 0 } : null; }, { passive: true });
  tl.addEventListener("touchmove", (e) => {
    if (!pull) return;
    const d = e.touches[0].clientY - pull.y;
    if (d <= 0 || tl.scrollTop > 0) { pull.d = 0; setPull(0); return; }
    pull.d = Math.min(d * 0.5, 100);
    setPull(pull.d);
  }, { passive: true });
  tl.addEventListener("touchend", () => {
    if (!pull) return;
    const go = pull.d >= PULL_AT;
    pull = null;
    if (go) startPullRefresh(); else setPull(0, true);
  });
  tl.addEventListener("wheel", (e) => {
    if (tl.scrollTop > 0 || e.deltaY >= 0 || S.refreshing) { wheelPull = 0; return; }
    wheelPull = Math.min(wheelPull + Math.min(-e.deltaY, 60) * 0.35, 100);
    setPull(wheelPull);
    clearTimeout(wheelTimer);
    if (wheelPull >= 100) { wheelPull = 0; startPullRefresh(); return; }
    wheelTimer = setTimeout(() => { wheelPull = 0; if (!S.refreshing) setPull(0, true); }, 350);
  }, { passive: true });

  // ---------- Swap between the tabs at the top: swipe sideways, or ← and → ----------
  // On Home that's All and the groups, in Listen Podcasts and Music, on an account's page Posts, Pictures and Videos.
  // The posts follow the finger; far or fast enough, the next tab comes in, else they go back. Rows that scroll
  // sideways themselves, players, and episodes (swiped away to remove them) keep their own gesture.
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  let swipe = null, swapping = false;
  function topTabs() {
    const row = S.view === "music" ? (Music.deep() ? null : $("m-viewtabs")) : viewFeed() ? $("top").querySelector(".tabrow") : $("viewtabs");
    if (!row || row.hidden) return null;
    const all = [...row.querySelectorAll('[role="tab"]')], i = all.findIndex(b => b.getAttribute("aria-selected") === "true");
    return i < 0 ? null : { prev: all[i - 1], next: all[i + 1] };
  }
  // What moves: the list, or on an account's page only what's under its tabs
  const swapParts = () => S.view === "music" ? [$("m-scroll")] : viewFeed() ? [$("items"), $("empty"), $("top").querySelector(".picgrid")].filter(Boolean) : [tl];
  const shift = (parts, x) => parts.forEach(p => { p.style.transform = x ? "translateX(" + x + "px)" : ""; });
  function slide(parts, from, to, ms, fade) {
    if (calm.matches) return Promise.resolve();
    return Promise.all(parts.map(p => p.animate([{ transform: "translateX(" + from + "px)", opacity: fade ? .2 : 1 }, { transform: "translateX(" + to + "px)", opacity: 1 }], { duration: ms, easing: "cubic-bezier(.2, .7, .3, 1)" }).finished.catch(() => {})));
  }
  async function swapTo(tab, dir, from) {
    const w = innerWidth, old = swapParts();
    swapping = true;
    try {
      shift(old, -dir * w);
      await slide(old, from, -dir * w, 130);
    } finally { shift(old, 0); swapping = false; }
    tab.click();
    slide(swapParts(), dir * w * .4, 0, 200, true);
  }
  function swipeStart(e) {
    swipe = null;
    const t = e.touches[0];
    if (S.opening || swapping || e.touches.length > 1 || t.clientX < 20 || t.clientX > innerWidth - 20) return;     // (the screen's edges: the phone's own Back)
    if (e.target.closest(".post.pod, .player, iframe, video, input, .mbar")) return;
    for (let n = e.target; n && n !== e.currentTarget; n = n.parentElement) if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return;
    const tabs = topTabs();
    if (tabs) swipe = { x: t.clientX, y: t.clientY, at: e.timeStamp, dx: 0, on: false, tabs, view: S.view };
  }
  function swipeMove(e) {
    if (!swipe) return;
    if (e.touches.length > 1 || S.view !== swipe.view) return swipeEnd(null);
    const dx = e.touches[0].clientX - swipe.x, dy = e.touches[0].clientY - swipe.y;
    if (!swipe.on) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.4) { swipe = null; return; }
      swipe.on = true;
      swipe.parts = swapParts();
      if (pull) { pull = null; setPull(0); }
    }
    swipe.dx = dx;
    const to = dx < 0 ? swipe.tabs.next : swipe.tabs.prev;
    shift(swipe.parts, to ? dx : dx * .2);        // nothing on that side: it gives a little
    for (const b of [swipe.tabs.prev, swipe.tabs.next]) if (b) b.classList.toggle("to", b === to && Math.abs(dx) > innerWidth * .28);
  }
  function swipeEnd(e) {
    const s = swipe;
    swipe = null;
    if (!s || !s.on) return;
    const to = s.dx < 0 ? s.tabs.next : s.tabs.prev, far = Math.abs(s.dx), dir = s.dx < 0 ? 1 : -1;
    for (const b of [s.tabs.prev, s.tabs.next]) if (b) b.classList.remove("to");
    const fast = e && far > 40 && far / Math.max(1, e.timeStamp - s.at) > .45;
    if (e && e.type === "touchend" && to && to.isConnected && (far > innerWidth * .28 || fast)) return swapTo(to, dir, s.dx);
    shift(s.parts, 0);
    slide(s.parts, to ? s.dx : s.dx * .2, 0, 180);
  }
  for (const sc of [tl, $("m-scroll")]) {
    sc.addEventListener("touchstart", swipeStart, { passive: true });
    sc.addEventListener("touchmove", swipeMove, { passive: true });
    sc.addEventListener("touchend", swipeEnd);
    sc.addEventListener("touchcancel", swipeEnd);
  }

  // ---------- Read on scroll: a post you've seen and scrolled past counts as read ----------
  const onScreen = new Set();
  const readObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const key = e.target.dataset.key;
      // A post taken off the page (the timeline was redrawn) reports itself as gone: that's not scrolling past
      if (!e.target.isConnected) continue;
      if (e.isIntersecting) { onScreen.add(key); continue; }
      if (S.opening || !onScreen.has(key) || !S.settings.markOnScroll || !e.rootBounds) continue;
      // Gone off the top (scrolled past), not off the bottom
      if (e.boundingClientRect.bottom <= e.rootBounds.top + 2) setRead(S.items.get(key), true);
    }
  }, { root: $("timeline"), threshold: 0 });

  function applyPreviews() { $("previews-btn").textContent = "Previews: " + (S.settings.previews ? "On" : "Off"); }
  $("previews-btn").onclick = () => { S.settings.previews = !S.settings.previews; saveSettings(); applyPreviews(); renderList(true); };

  function applyScrollRead() { $("scrollread-btn").textContent = "Read on scroll: " + (S.settings.markOnScroll ? "On" : "Off"); }
  $("scrollread-btn").onclick = () => { S.settings.markOnScroll = !S.settings.markOnScroll; saveSettings(); applyScrollRead(); };
  $("clear-btn").onclick = markAllRead;
  $("add-top").onclick = () => openAddDialog();
  $("unread-btn").onclick = () => { S.settings.unreadOnly = !S.settings.unreadOnly; saveSettings(); renderList(); };
  $("back-btn").onclick = () => { if (history.state && history.state.article) history.back(); else closeArticle(); };
  $("star-btn").onclick = () => { const it = S.items.get(S.current); if (it) setStar(it, !it.star); };
  $("read-btn").onclick = () => { const it = S.items.get(S.current); if (it) setRead(it, !it.read); };

  function showSearch(on) {
    $("search-box").hidden = !on;
    $("search-btn").setAttribute("aria-pressed", on);
    if (on) { if (S.view.startsWith("feed:")) S.ptab = "posts"; renderList(); $("timeline").scrollTop = 0; $("search").focus(); }
    else if (S.query) { $("search").value = ""; S.query = ""; renderList(); }
  }
  $("search-btn").onclick = () => showSearch($("search-box").hidden);
  $("tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.id === "tab-clear") return markAllRead();
    const tab = b.dataset.tab, now = tab === "listen" ? S.view === "podcasts" || S.view === "music" : tab === "all" ? isHome(S.view) : S.view === tab;
    if (!now || document.body.classList.contains("insettings")) return selectView(tab);
    // The tab you're on: up to the top, then (on a group) back to All
    const sc = S.view === "music" ? $("m-scroll") : $("timeline");
    if (sc.scrollTop < 1 && tab === "all" && S.view !== "all") selectView("all"); else sc.scrollTo({ top: 0, behavior: "smooth" });
  });
  $("m-menu-btn").onclick = openDrawer;
  $("alerts-top").onclick = async () => {
    const f = viewFeed();
    if (!f) return alertsMenu();
    if (await setNotify(f, !f.notify)) { renderBar(); toast(f.notify ? "You'll be alerted when " + f.title + " posts" : "No more alerts from " + f.title); }
  };
  $("view-more").onclick = () => { const f = viewFeed(); if (f) feedMenu(f); };

  // On an account's page the box comes from its ⋯: left empty, it goes again
  $("search").addEventListener("blur", () => setTimeout(() => { if (viewFeed() && !$("search").value && !$("search-box").hidden) showSearch(false); }, 200));
  let searchTimer = 0;
  $("search").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { S.query = e.target.value.trim(); renderList(); }, 150);
  });

  document.addEventListener("keydown", (e) => {
    if (!$("lightbox").hidden) {
      if (e.key === "Escape") closeLightbox();
      else if (e.key === "+" || e.key === "=") zoomTo(Z.s * 1.5);
      else if (e.key === "-") zoomTo(Z.s / 1.5);
      else if (e.key === "0") zoomTo(1);
      else if (e.key === "ArrowLeft") stepLightbox(-1);
      else if (e.key === "ArrowRight") stepLightbox(1);
      return;
    }
    if (S.view === "music" && !document.body.classList.contains("reading")) return Music.key(e);
    // A popup is open: its keys are its own (Escape closes just the popup)
    if (document.querySelector("dialog[open]")) return;
    if (e.target.closest("input, textarea, dialog") || e.metaKey || e.ctrlKey || e.altKey) {
      if (e.key === "Escape" && e.target.id === "search") { showSearch(false); e.target.blur(); }
      return;
    }
    const it = S.items.get(S.current);
    switch (e.key) {
      case "j": case "ArrowDown": if (e.key === "j" || document.body.classList.contains("reading")) { step(1); e.preventDefault(); } break;
      case "k": case "ArrowUp": if (e.key === "k" || document.body.classList.contains("reading")) { step(-1); e.preventDefault(); } break;
      case "ArrowLeft": case "ArrowRight": {
        const tabs = !document.body.classList.contains("reading") && !document.body.classList.contains("insettings") && (isHome(S.view) || viewFeed()) && topTabs(), to = tabs && (e.key === "ArrowLeft" ? tabs.prev : tabs.next);
        if (to) { to.click(); e.preventDefault(); }
        break;
      }
      case "s": if (it) setStar(it, !it.star); break;
      case "m": if (it) setRead(it, !it.read); break;
      case "b": if (it) setLater(it, !it.later, true); break;
      case "l": if (document.body.classList.contains("reading")) listen(); break;
      case "f": if (it && document.body.classList.contains("reading")) { const f = feedById(it.feedId) || {}; if (RM.full) { RM.full = false; openArticle(it.key); } else if (canFull(it, f)) loadFull(it, f); } break;
      case "t": if (document.body.classList.contains("reading")) { if (RM.tr) { RM.tr = null; openArticle(S.current); } else translateOpen(); } break;
      case "o": case "v": if (it && it.link) window.open(viewLink(it.link, feedById(it.feedId)), "_blank", "noopener"); break;
      case "r": refreshView(); break;
      case "a": openAddDialog(); e.preventDefault(); break;
      case "/": showSearch(true); e.preventDefault(); break;
      case "Escape": if (document.body.classList.contains("drawer")) closeDrawer(); else if (document.body.classList.contains("reading")) $("back-btn").click(); break;
    }
  });

  // Coming back to the app after a while counts as opening it again
  document.addEventListener("visibilitychange", () => { if (S.opening) return; if (document.visibilityState === "visible") { wakeSnoozed(); refreshStale(); } else saveFirst(); });

  // ---------- Updating the Android app from inside it ----------
  // The app checks the build number published next to its APK (on launch, at most every 6 hours, and from
  // Settings > App update). Its web part needs nothing: it's the live site, always the newest.
  const Upd = {
    latest: 0, checked: false, busy: false, asked: false,
    mine() { try { return +window.ReaderApp.appBuild() || 0; } catch (e) { return 0; } },
    check(byHand) {
      const app = window.ReaderApp;
      if (!app || !app.checkUpdate || this.busy) return;
      this.byHand = byHand;
      if (byHand) toast("Checking for an update…");
      try { localStorage.setItem("updChecked", String(Date.now())); } catch (e) { /* fine */ }
      app.checkUpdate();
    },
    install() {
      if (this.busy) return;
      this.busy = true;
      toast("Downloading the update…");
      try { window.ReaderApp.installUpdate(); } catch (e) { this.busy = false; }
    }
  };
  window.ReaderUpdate = {
    onCheck(mine, latest) {
      Upd.checked = latest > 0;
      if (latest < 0) { if (Upd.byHand) toast("Couldn't check for an update (offline?)"); }
      else {
        Upd.latest = latest;
        if (latest > mine) toast("A new version of the app is ready (build " + latest + ")", "Update", () => Upd.install());
        else if (Upd.byHand) toast("The app is up to date");
      }
      if (document.body.classList.contains("insettings")) renderSettings();
    },
    onStatus(state, detail) {
      if (state === "downloading") { toast("Downloading the update… " + (+detail >= 0 ? detail + "%" : "")); return; }
      if (state === "permission") { toast("Allow “Install unknown apps” for BT Feeder, then come back"); return; }
      Upd.busy = false;
      if (state === "installing") toast("Installing… BT Feeder closes to update; open it again after");
      else if (state === "cancelled") toast("Update cancelled");
      else if (state === "failed") toast("The update didn't install" + (detail ? ": " + detail.slice(0, 80) : ""), "Retry", () => Upd.install());
      if (document.body.classList.contains("insettings")) renderSettings();
    }
  };
  function autoCheck() {
    let last = 0;
    try { last = +localStorage.getItem("updChecked") || 0; } catch (e) { /* fine */ }
    if (Date.now() - last > 6 * 3600000) setTimeout(() => Upd.check(false), 4000);
  }

  // ---------- Start ----------

  function tidyNames() {
    let renamed = false;
    for (const f of S.feeds) {
      if (f.x && !f.customTitle && Parse.xName(f.title) && Parse.xName(f.title) !== f.title) { f.title = Parse.xName(f.title); renamed = true; }
    }
    if (renamed) { S.feeds.sort((a, b) => a.title.localeCompare(b.title)); saveFeeds(); }
  }
  // X posts saved before quotes, polls and videos were understood: worked out from their saved text, once per device
  async function upgradeSaved() {
    if (await Store.get("upgraded")) return;
    let any = false;
    for (const f of S.feeds) {
      if (!f.x) continue;
      const old = S.items.of(f.id).filter(it => {
        const h = it.html || "";
        return (!it.quote && /<hr\s*\/?>\s*<blockquote>/i.test(h)) || /<b>\s*Poll\s*<\/b>/i.test(h) || (it.quote && /<b>\s*Poll\s*<\/b>/i.test(it.quote.html || "")) ||
          (!it.video && /(Video|Gif)\s*(<br>\s*)?<img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb/i.test(h));
      });
      if (old.length) { Parse.xify({ items: old }, f.x); saveItems(old); any = true; }
      await breathe();
    }
    await Store.set("upgraded", 1);
    if (any) renderList(true);
  }

  // ---------- Opening ----------
  // Reading every saved post takes a moment, so the ones at the top of Home are also kept apart ("first"): they're on
  // screen at once, and the rest joins them. Until then the app only scrolls: a tap waits, and then does what it would have.
  function saveFirst() {
    if (S.opening || !S.items.size) return;
    const was = { view: S.view, query: S.query, keep: S.keep, current: S.current };
    let first = [];
    try {
      Object.assign(S, { view: "all", query: "", keep: new Set(), current: null });
      const v = viewCards();
      first = v.list.slice(0, FIRST).flatMap(i => v.cards.get(i.key) || [i.key]).map(k => S.items.get(k)).filter(i => i && !i.virtual);
    } finally { Object.assign(S, was); }
    Store.set("first", first).catch(() => {});
  }
  let waitingTap = null;
  window.addEventListener("keydown", (e) => { if (S.opening) e.stopImmediatePropagation(); }, true);
  window.addEventListener("click", (e) => {
    if (!S.opening || !e.isTrusted) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const row = e.target.closest(".post"), path = [];
    for (let n = e.target; row && n !== row; n = n.parentElement) path.unshift([...n.parentElement.children].indexOf(n));
    waitingTap = { el: e.target, key: row && row.dataset.key, path };
  }, true);
  function lateTap() {
    const t = waitingTap;
    waitingTap = null;
    if (!t) return;
    // (the posts were drawn again since: the same spot on the same post)
    const to = t.key ? t.path.reduce((n, i) => n && n.children[i], rowOf(t.key)) : t.el;
    if (to && to.isConnected) to.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  }

  // What the account / sync module (account.js) can see and change
  const accountApi = {
    getFeeds: () => S.feeds,
    getSettings: () => S.settings,
    getItems: () => S.items,
    async setFeeds(list, removedIds) {
      for (const id of removedIds || []) {
        const keys = S.items.of(id).map(i => i.key);
        keys.forEach(k => S.items.delete(k));
        await Store.deleteItems(keys);
        if (S.view === "feed:" + id) S.view = "all";
      }
      S.feeds = list.sort((a, b) => a.title.localeCompare(b.title));
      await saveFeeds();
      renderFeeds();
      renderList(true);
    },
    async setSettings(s) {
      S.settings = s;
      await saveSettings();
      applyTheme(); applyShorts(); applyScrollRead(); applyPreviews(); applyInvidious(); applyYtKey(); applyBlocked(); applyMuted(); applyReddit(); applyDiscord(); applyXSession(); applyReading();
      renderFeeds();
      renderCounts();
      renderList(true);
    },
    // A feed already in the account under another id: move this device's posts over to that id
    async remapFeed(oldId, newId) {
      const f = feedById(oldId);
      if (!f) return;
      const moved = [], oldKeys = [];
      for (const it of [...S.items.values()]) {
        if (it.feedId !== oldId) continue;
        oldKeys.push(it.key);
        S.items.delete(it.key);
        const n = { ...it, feedId: newId, key: newId + "|" + (it.id || it.link) };
        S.items.set(n.key, n);
        moved.push(n);
      }
      f.id = newId;
      if (S.view === "feed:" + oldId) S.view = "feed:" + newId;
      await Store.deleteItems(oldKeys);
      await saveItems(moved);
    },
    // A star added or removed on another device
    applyStar(key, star, data) {
      let it = S.items.get(key);
      if (!it && star && data) {
        it = { ...data, read: true, readAt: 0, star: true, seen: Date.now(), pos: 0, dur: 0, watched: false };
        if (!it.note) delete it.note;
        if (!it.tags || !it.tags.length) delete it.tags;
        if (!it.hl || !it.hl.length) delete it.hl;
        delete it.starredAt;
        S.items.set(key, it);
        saveItems([it]);
        if (S.view === "starred") renderList(true);
        renderCounts();
        return;
      }
      if (it && star && data) {
        // Note, tags and highlights edited on another device (an app from before highlights sends none: ours stay)
        const note = data.note || "", tags = data.tags || [], hl = data.hl || it.hl || [];
        if (note !== (it.note || "") || JSON.stringify(tags) !== JSON.stringify(it.tags || []) || JSON.stringify(hl) !== JSON.stringify(it.hl || [])) {
          if (note) it.note = note; else delete it.note;
          if (tags.length) it.tags = tags; else delete it.tags;
          if (hl.length) it.hl = hl; else delete it.hl;
          saveItems([it]);
          if (it.star) { const row = document.querySelector('.post[data-key="' + CSS.escape(it.key) + '"]'); if (row) row.replaceWith(itemRow(it)); }
        }
      }
      if (it && it.star !== star) { setStar(it, star); if (S.view === "starred") renderList(true); }
    },
    // Read marks from another device
    itemsUpdated(list) {
      saveItems(list);
      for (const it of list) {
        const row = rowOf(it.key);
        if (row) row.classList.toggle("unread", cardUnread(it.key));
      }
      renderFeeds();
    },
    refresh: (feeds) => refresh(feeds, { quiet: true }),
    toast, el, closeDrawer
  };

  async function start() {
    // Reloaded in the middle of something: this is where Back leaves from now
    if (history.state) history.replaceState(null, "");
    const looks = () => { applyTheme(); applyShorts(); applyScrollRead(); applyPreviews(); applyBlocked(); applyMuted(); applyReddit(); applyDiscord(); applyXSession(); applyInvidious(); applyYtKey(); applyReading(); };
    try {
      const [feeds, settings, first, xp, xr] = await Promise.all(["feeds", "settings", "first", "xprofiles", "xreplies"].map(k => Store.get(k)));
      S.feeds = feeds || [];
      S.settings = { ...S.settings, ...(settings || {}) };
      // Settings saved before "read posts leave on refresh" existed: turn the new behaviour on once
      if ((S.settings.v || 0) < 2) { S.settings.unreadOnly = true; S.settings.markOnScroll = true; S.settings.v = 2; saveSettings(); }
      // Once: re-read X accounts, so posts saved before quotes were understood get their quote (and its video)
      if ((S.settings.v || 0) < 3) { S.settings.v = 3; saveSettings(); for (const f of feeds || []) if (f.x) f.lastFetch = 0; }
      for (const [k, v] of Object.entries(xp || {})) XP.set(k, v);
      for (const [k, v] of Object.entries(xr || {})) XR.set(k, v);
      tidyNames();
      looks();
      // The posts kept for this first, then everything
      for (const it of first || []) if (feedById(it.feedId)) S.items.set(it.key, it);
      if (S.items.size) {
        S.opening = true;
        renderList();
        await painted();
      }
      const items = await Store.allItems();
      S.items.clear();
      for (const it of items) S.items.set(it.key, it);
    } catch (e) {
      looks();
      status("This browser won't let BT Feeder save anything (private mode?). Feeds will be forgotten when you close it.", true);
    }
    const opened = S.opening;
    S.opening = false;
    wakeSnoozed();
    renderList(opened);
    await painted();
    renderFeeds();
    podDurations();
    Alerts.sync();
    refreshStale();
    Account.init(accountApi);
    autoCheck();
    // Opened from a share (?url= / ?text=, or ?follow=), or from a notification (?open=)
    const params = new URLSearchParams(location.search);
    const shared = params.get("follow") || params.get("url") || params.get("text") || params.get("title");
    const opening = params.get("open");
    if (shared || opening) history.replaceState(history.state, "", location.pathname);
    if (shared) followShared([params.get("url"), params.get("text"), params.get("follow"), params.get("title")].filter(Boolean).join(" "));
    if (opening) openFromOutside(opening);
    Music.init({ el, toast, ask, fetchBatch, tellApp, selectMusic: () => selectView("music"), sleepAtEnd, sleepMenu, sleepLabel,
      stopOthers: () => { stopPlayer(); if (Pod.item) $("pb-close").click(); } });
    lateTap();
    idle(() => upgradeSaved().catch(() => {}));
    setTimeout(() => idle(saveFirst), 5000);      // (also saved after a refresh, and when you leave the app)
    if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  // The app opens from the copy saved on the device (sw.js). When a newer one has come in behind it, say so: it's used
  // from the next start, or right away with Reload
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    const say = () => S.refreshing || $("toast").classList.contains("show") ? setTimeout(say, 1500) : toast("BT Feeder was updated", "Reload", () => location.reload());
    navigator.serviceWorker.addEventListener("controllerchange", () => setTimeout(say, 500), { once: true });
  }
  start();
})();
