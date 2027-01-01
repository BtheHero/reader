// Feed parsing (RSS 2.0, RSS 1.0/RDF, Atom, JSON Feed), feed discovery on web pages, and HTML cleaning.
// Everything here is pure: text in, plain objects out.

const Parse = (() => {
  // Children / descendants by local name, ignoring XML namespaces (content:encoded, media:thumbnail, ...)
  const kids = (el, name) => el ? [...el.children].filter(c => c.localName === name) : [];
  const kid = (el, name) => kids(el, name)[0] || null;
  const text = (el) => el ? el.textContent.trim() : "";
  const findDeep = (el, name) => {
    if (!el) return null;
    for (const d of el.getElementsByTagName("*")) if (d.localName === name) return d;
    return null;
  };

  function absolute(url, base) {
    if (!url) return "";
    try { return new URL(url.trim(), base || undefined).href; } catch (e) { return ""; }
  }

  function parseDate(s) {
    if (!s) return 0;
    const t = Date.parse(s.trim());
    if (!isNaN(t)) return t;
    const e = Date.parse(englishDate(s));
    return isNaN(e) ? 0 : e;
  }

  // Dates written in another language ("Mié, 10 Dic 2026 14:05:00 GMT", "10 déc. 2026 ..."): drop the
  // weekday and put the month in English, so feeds in other editions still get their real times
  const MONTHS = [
    ["jan", /^(ene|enero|janv?|janvier|januar|j[aä]n|janeiro|genn?|gennaio)\.?$/],
    ["feb", /^(feb|febrero|f[ée]vr?|f[ée]vrier|februar|fev|fevereiro|febbraio)\.?$/],
    ["mar", /^(mar|marzo|mars|m[äa]rz|mär|mar[çc]o)\.?$/],
    ["apr", /^(abr|abril|avr|avril|apr|aprile)\.?$/],
    ["may", /^(may|mayo|mai|maio|mag|maggio)\.?$/],
    ["jun", /^(jun|junio|juin|juni|junho|giu|giugno)\.?$/],
    ["jul", /^(jul|julio|juil|juillet|juli|julho|lug|luglio)\.?$/],
    ["aug", /^(ago|agosto|ao[uû]t?|aug|august)\.?$/],
    ["sep", /^(sep|sept?|septiembre|setiembre|septembre|september|set|setembro|settembre)\.?$/],
    ["oct", /^(oct|octubre|octobre|okt|oktober|out|outubro|ott|ottobre)\.?$/],
    ["nov", /^(nov|noviembre|novembre|november|novembro)\.?$/],
    ["dec", /^(dic|diciembre|d[ée]c|d[ée]cembre|dez|dezember|dezembro|dicembre)\.?$/]
  ];
  function englishDate(s) {
    return String(s).trim().replace(/^[^\d,]+,\s*/, "").replace(/\b(de|del)\b\s*/gi, "")
      .replace(/[\p{L}]+\.?/gu, w => { const m = MONTHS.find(([, re]) => re.test(w.toLowerCase())); return m ? m[0] : w; });
  }

  // A rough guess at the language of a post's text, from common short words: "en", "es", "pt", "fr", "de",
  // "it", or "" when it's too short or unclear to tell
  const STOP = {
    en: "the and of to in is for on with that was his he at by from has have as are will be after this their it an",
    es: "el la los las de del y en que por con para una un su se es al lo como más pero sus fue ha tras sobre",
    pt: "o a os as de do da dos das e em que por com para um uma no na não se é ao mais foi",
    fr: "le la les des de du et en que pour avec une un est au aux dans sur pas par ne il qui",
    de: "der die das und ist mit für den dem ein eine nicht von zu im auf des sich auch nach",
    it: "il lo la gli le di del della e che per con una un non è nel alla al sono dei"
  };
  const STOPSETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v.split(" "))]));
  function language(text) {
    const words = String(text || "").toLowerCase().match(/[\p{L}]+/gu) || [];
    if (words.length < 8) return "";
    const score = Object.fromEntries(Object.keys(STOPSETS).map(k => [k, 0]));
    for (const w of words) for (const k in STOPSETS) if (STOPSETS[k].has(w)) score[k]++;
    const [a, b] = Object.entries(score).sort((x, y) => y[1] - x[1]);
    return a[1] >= 3 && a[1] >= 2 * b[1] ? a[0] : "";
  }

  function decodeEntities(s) {
    if (!s || !/[&<]/.test(s)) return s || "";
    const d = new DOMParser().parseFromString("<!doctype html><body>" + s, "text/html");
    return d.body.textContent || "";
  }

  // Plain text of an HTML fragment, for titles and list snippets
  function plain(html, max) {
    const t = decodeEntities(String(html || "").replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    return max && t.length > max ? t.slice(0, max).replace(/\s+\S*$/, "") + "…" : t;
  }

  // ---- Feeds ----

  // Returns { title, siteUrl, items: [{ id, title, link, date, author, html, image }] } or null if this isn't a feed.
  function parseFeed(body, baseUrl) {
    const trimmed = (body || "").replace(/^\uFEFF/, "").trim();
    if (trimmed.startsWith("{")) return parseJsonFeed(trimmed, baseUrl);
    // A web page, not a feed (parsing it as XML would only produce an error)
    if (!trimmed.startsWith("<") || /^<(!doctype\s+html|html[\s>])/i.test(trimmed)) return null;
    const doc = new DOMParser().parseFromString(trimmed, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) return null;
    const root = doc.documentElement;
    if (root.localName === "feed") return parseAtom(root, baseUrl);
    if (root.localName === "rss" || root.localName === "RDF") return parseRss(root, baseUrl);
    return null;
  }

  function parseRss(root, baseUrl) {
    const channel = kid(root, "channel");
    // RSS 2.0 keeps items inside <channel>; RSS 1.0 (RDF) puts them next to it
    const items = kids(channel, "item").length ? kids(channel, "item") : kids(root, "item");
    const siteUrl = absolute(linkText(channel), baseUrl);
    const base = siteUrl || baseUrl;
    const img = kid(channel, "image") || kid(root, "image");
    return {
      title: plain(text(kid(channel, "title"))),
      siteUrl,
      lang: (text(kid(channel, "language")) || root.getAttribute("xml:lang") || "").toLowerCase().split(/[-_]/)[0],
      icon: absolute(text(kid(img, "url")) || (img && img.getAttribute("href")) || "", base),
      items: items.map(it => {
        const link = absolute(linkText(it) || linkFromGuid(it), base);
        const html = text(kid(it, "encoded")) || text(kid(it, "description")) || text(findDeep(it, "description"));
        return {
          id: text(kid(it, "guid")) || it.getAttribute("rdf:about") || link || text(kid(it, "title")),
          title: plain(text(kid(it, "title"))) || plain(html, 90) || "(untitled)",
          link,
          date: parseDate(text(kid(it, "pubDate")) || text(kid(it, "date")) || text(kid(it, "updated"))),
          author: plain(text(kid(it, "creator")) || text(kid(it, "author"))),
          html,
          image: imageOf(it, html, link),
          video: videoOf(it, link, base)
        };
      })
    };
  }

  // RSS <link> holds its URL as text; skip <atom:link href="..."/> self-links that often sit beside it
  function linkText(el) {
    const l = kids(el, "link").find(l => text(l));
    return l ? text(l) : "";
  }

  function linkFromGuid(it) {
    const g = kid(it, "guid");
    return g && g.getAttribute("isPermaLink") !== "false" && /^https?:/.test(text(g)) ? text(g) : "";
  }

  function parseAtom(root, baseUrl) {
    const pickLink = (el) => {
      const links = kids(el, "link");
      const l = links.find(l => (l.getAttribute("rel") || "alternate") === "alternate" && (!l.getAttribute("type") || /html/.test(l.getAttribute("type")))) ||
                links.find(l => (l.getAttribute("rel") || "alternate") === "alternate") || links[0];
      return l ? l.getAttribute("href") : "";
    };
    const siteUrl = absolute(pickLink(root), baseUrl);
    const base = siteUrl || baseUrl;
    return {
      title: plain(atomText(kid(root, "title"))),
      siteUrl,
      icon: absolute(text(kid(root, "icon")) || text(kid(root, "logo")), base),
      logo: absolute(text(kid(root, "logo")), base),
      items: kids(root, "entry").map(e => {
        const link = absolute(pickLink(e), base);
        const video = videoOf(e, link, base);
        const html = atomText(kid(e, "content")) || atomText(kid(e, "summary")) ||
          (video && video.kind === "youtube" ? textToHtml(text(findDeep(e, "description"))) : text(findDeep(e, "description")));
        return {
          id: text(kid(e, "id")) || link || text(kid(e, "title")),
          title: plain(atomText(kid(e, "title"))) || plain(html, 90) || "(untitled)",
          link,
          date: parseDate(text(kid(e, "published")) || text(kid(e, "updated")) || text(kid(e, "issued"))),
          author: plain(text(kid(kid(e, "author"), "name")) || text(kid(kid(root, "author"), "name"))),
          html,
          image: imageOf(e, html, link),
          video
        };
      })
    };
  }

  // Atom text constructs: type="xhtml" holds real markup, others hold (escaped) text or HTML
  function atomText(el) {
    if (!el) return "";
    if (el.getAttribute("type") === "xhtml") {
      const div = kid(el, "div") || el;
      return [...div.childNodes].map(n => new XMLSerializer().serializeToString(n)).join("").trim();
    }
    if (el.getAttribute("type") === "text") return escapeHtml(el.textContent.trim());
    return el.textContent.trim();
  }

  function parseJsonFeed(body, baseUrl) {
    let f;
    try { f = JSON.parse(body); } catch (e) { return null; }
    if (!f || !Array.isArray(f.items) || !/jsonfeed/.test(f.version || "")) return null;
    const siteUrl = absolute(f.home_page_url, baseUrl);
    return {
      title: plain(f.title || ""),
      siteUrl,
      icon: absolute(f.icon || f.favicon || "", siteUrl || baseUrl),
      items: f.items.map(i => {
        const html = i.content_html || (i.content_text ? escapeHtml(i.content_text).replace(/\n/g, "<br>") : "") || i.summary || "";
        const link = absolute(i.url || i.external_url, siteUrl || baseUrl);
        const author = (i.authors && i.authors[0] && i.authors[0].name) || (i.author && i.author.name) || "";
        return {
          id: String(i.id || link || i.title || ""),
          title: plain(i.title || "") || plain(html, 90) || "(untitled)",
          link,
          date: parseDate(i.date_published || i.date_modified),
          author: plain(author),
          html,
          image: absolute(i.image || i.banner_image, link) || firstImage(html, link),
          video: youtubeVideo(link) || mediaFile((i.attachments || []).map(a => ({ url: absolute(a.url, link), type: a.mime_type || "" })))
        };
      })
    };
  }

  // ---- Video and audio ----

  // { kind: "youtube", id, short } for YouTube videos; { kind: "file", url, type, audio } for video/audio
  // attached to a post (podcasts, video blogs); null otherwise.
  function videoOf(el, link, base) {
    const ytId = text(kid(el, "videoId"));
    if (/^[\w-]{11}$/.test(ytId)) return { kind: "youtube", id: ytId, short: /\/shorts\//.test(link) };
    const yt = youtubeVideo(link);
    if (yt) return yt;
    const files = [];
    for (const e of kids(el, "enclosure")) files.push({ url: absolute(e.getAttribute("url"), base), type: e.getAttribute("type") || "" });
    for (const d of el.getElementsByTagName("*")) {
      if (d.localName === "content" && d.namespaceURI && /mrss|media/.test(d.namespaceURI) && d.getAttribute("url"))
        files.push({ url: absolute(d.getAttribute("url"), base), type: d.getAttribute("type") || (d.getAttribute("medium") === "video" ? "video/mp4" : d.getAttribute("medium") === "audio" ? "audio/mpeg" : "") });
    }
    return mediaFile(files);
  }

  function mediaFile(files) {
    const f = files.find(f => /^https?:/.test(f.url) && /^(video|audio)\//.test(f.type)) ||
              files.find(f => /^https?:/.test(f.url) && /\.(mp4|m4v|webm|mov|mp3|m4a|aac|ogg|oga|opus|wav)(\?|$)/i.test(f.url));
    if (!f) return null;
    const audio = /^audio\//.test(f.type) || (!/^video\//.test(f.type) && /\.(mp3|m4a|aac|ogg|oga|opus|wav)(\?|$)/i.test(f.url));
    return { kind: "file", url: f.url, type: f.type, audio };
  }

  // The video id in a YouTube watch / shorts / youtu.be / embed link
  function youtubeVideo(url) {
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    const h = u.hostname.replace(/^(www|m|music)\./, "");
    let id = "";
    if (h === "youtu.be") id = u.pathname.slice(1, 12);
    else if (h === "youtube.com" || h === "youtube-nocookie.com") {
      id = u.searchParams.get("v") || (/^\/(shorts|embed|live|v)\/([\w-]{11})/.exec(u.pathname) || [])[2] || "";
    }
    return /^[\w-]{11}$/.test(id) ? { kind: "youtube", id, short: /^\/shorts\//.test(u.pathname) } : null;
  }

  // Plain text (YouTube descriptions) to HTML: paragraphs, line breaks and clickable links
  function textToHtml(t) {
    if (!t) return "";
    return t.trim().split(/\n{2,}/).map(p =>
      "<p>" + escapeHtml(p).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, u => '<a href="' + u + '">' + u + "</a>").replace(/\n/g, "<br>") + "</p>"
    ).join("");
  }

  // Some sites put a tiny thumbnail in their feed but can serve the same picture at any size: ask for a big one.
  // Sky News Arabia: images.skynewsarabia.com/images/v1/2026/12/11/1910453/95/53/1-1910453.JPG (width/height in the path)
  function bigImage(url) {
    return String(url || "").replace(/^(https?:\/\/images\.skynewsarabia\.com\/images\/v\d+\/\d{4}\/\d\d\/\d\d\/\d+\/)(\d+)\/(\d+)\//,
      (m, pre, w, h) => +w < 1200 ? pre + "1200/675/" : m);
  }

  function imageOf(el, html, base) {
    return bigImage(imageOfRaw(el, html, base));
  }

  function imageOfRaw(el, html, base) {
    for (const name of ["thumbnail", "content"]) {
      const m = [...el.getElementsByTagName("*")].find(d => d.localName === name && d.namespaceURI && /mrss|media/.test(d.namespaceURI) && d.getAttribute("url") &&
        (name === "thumbnail" || d.getAttribute("medium") === "image" || /^image\//.test(d.getAttribute("type") || "") || /\.(jpe?g|png|gif|webp|avif)(\?|$)/i.test(d.getAttribute("url"))));
      if (m) return absolute(m.getAttribute("url"), base);
    }
    const enc = kids(el, "enclosure").find(e => /^image\//.test(e.getAttribute("type") || ""));
    if (enc) return absolute(enc.getAttribute("url"), base);
    const itImg = kid(el, "image");
    if (itImg && itImg.getAttribute("href")) return absolute(itImg.getAttribute("href"), base);
    return firstImage(html, base);
  }

  // Every real picture in a post (skips tracking pixels, emoji, icons and avatars), in order, without repeats
  function images(html, base) {
    const out = [];
    const re = /<img\b[^>]*>/gi;
    let m;
    while ((m = re.exec(html || ""))) {
      const tag = m[0];
      const src = /\ssrc\s*=\s*["']([^"']+)["']/i.exec(tag);
      if (!src) continue;
      const w = /\swidth\s*=\s*["']?(\d+)/i.exec(tag), h = /\sheight\s*=\s*["']?(\d+)/i.exec(tag);
      if ((w && +w[1] < 60) || (h && +h[1] < 60)) continue;
      if (/emoji|twemoji|smilies|feedburner|\/pixel|gravatar|avatar|\.svg(\?|$)|doubleclick|\bstats\./i.test(tag)) continue;
      const u = absolute(decodeEntities(src[1]), base);
      if (/^https?:/.test(u) && !out.includes(u)) out.push(u);
    }
    return out;
  }

  function firstImage(html, base) {
    const m = /<img[^>]+src=["']([^"']+)["']/i.exec(html || "");
    return m && !/^data:/.test(m[1]) ? absolute(decodeEntities(m[1]), base) : "";
  }

  // ---- Discovery: a web page that links to its feed(s) ----

  function discover(html, pageUrl) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const found = [...doc.querySelectorAll('link[rel~="alternate"][href]')]
      .filter(l => /(rss|atom|feed)\+?(xml|json)|application\/json/i.test(l.getAttribute("type") || ""))
      .map(l => absolute(l.getAttribute("href"), pageUrl))
      .filter(Boolean);
    // YouTube channel, video and handle pages name the channel even when there's no feed link
    if (/(^|\.)youtube\.com$/.test(hostOf(pageUrl))) {
      const m = /"externalId":"(UC[\w-]{22})"/.exec(html) || /itemprop="(?:channelId|identifier)" content="(UC[\w-]{22})"/.exec(html) || /"channelId":"(UC[\w-]{22})"/.exec(html);
      if (m) found.push("https://www.youtube.com/feeds/videos.xml?channel_id=" + m[1]);
    }
    return [...new Set(found)];
  }

  // YouTube addresses whose feed is known without loading the page
  function youtubeFeed(url) {
    let u;
    try { u = new URL(url); } catch (e) { return ""; }
    if (!/(^|\.)youtube\.com$/.test(u.hostname)) return "";
    const ch = /^\/channel\/(UC[\w-]{22})/.exec(u.pathname);
    if (ch) return "https://www.youtube.com/feeds/videos.xml?channel_id=" + ch[1];
    const list = u.searchParams.get("list");
    if (list && (u.pathname === "/playlist" || !u.searchParams.get("v"))) return "https://www.youtube.com/feeds/videos.xml?playlist_id=" + encodeURIComponent(list);
    return "";
  }

  // ---- X / Twitter (read through Nitter servers, which serve any account as RSS) ----

  const X_RESERVED = new Set(["home", "explore", "search", "i", "settings", "notifications", "messages", "hashtag", "intent",
    "share", "compose", "login", "logout", "signup", "tos", "privacy", "about", "jobs", "download", "communities", "lists"]);

  // The account name in an x.com / twitter.com link (profile, post or media link), or ""
  function xUser(url) {
    let u;
    try { u = new URL(/^https?:\/\//i.test(url) ? url : "https://" + url); } catch (e) { return ""; }
    if (!/^((www|mobile)\.)?(twitter|x)\.com$/i.test(u.hostname)) return "";
    const name = u.pathname.split("/")[1] || "";
    return /^[A-Za-z0-9_]{1,15}$/.test(name) && !X_RESERVED.has(name.toLowerCase()) ? name : "";
  }

  // A Nitter feed made server-independent: posts are keyed by their X post id and link to x.com,
  // so switching to another Nitter server later doesn't duplicate anything.
  // Nitter titles feeds "Name / @handle": keep just the name
  const xName = (title) => String(title || "").replace(/\s*\/\s*@[A-Za-z0-9_]{1,15}\s*$/, "").trim();

  // An X poll: Nitter writes it as <hr/><b>Poll</b><p>40% — Yes<br>60% — No<br><i>1,234 votes • Final results</i></p>.
  // Returns the html without it, and the poll as { options: [{ label, pct }], votes, status } (or null).
  function takePoll(html) {
    const m = /<hr\s*\/?>\s*<b>\s*Poll\s*<\/b>\s*<p>([\s\S]*?)<\/p>/i.exec(html || "");
    if (!m) return [html, null];
    const options = [];
    for (const line of m[1].replace(/<i>[\s\S]*?<\/i>/i, "").split(/<br\s*\/?>/i)) {
      const o = /^\s*(\d+(?:\.\d+)?)\s*%\s*[—–-]\s*([\s\S]*?)\s*$/.exec(line);
      if (o) options.push({ label: decodeEntities(o[2].replace(/<[^>]+>/g, "")).trim(), pct: Math.max(0, Math.min(100, parseFloat(o[1]))) });
    }
    if (!options.length) return [html, null];
    const foot = /<i>\s*([\d,. ]+)\s*votes?\s*(?:•|&bull;|·)?\s*([\s\S]*?)\s*<\/i>/i.exec(m[1]);
    const poll = { options, votes: foot ? parseInt(foot[1].replace(/\D/g, ""), 10) || 0 : 0, status: foot ? decodeEntities(foot[2]).trim() : "" };
    return [html.slice(0, m.index) + html.slice(m.index + m[0].length), poll];
  }

  function xify(parsed, user) {
    parsed.siteUrl = "https://x.com/" + user;
    if (parsed.title) parsed.title = xName(parsed.title) || parsed.title;
    for (const it of parsed.items) {
      const m = /\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(it.link || it.id || "");
      if (!m) continue;
      // Links inside the post point at the Nitter server; send them to t.co / x.com so they survive a server change
      const server = /^https?:\/\/([^/]+)\//.exec(it.link || "");
      if (server && it.html) {
        const origin = "https?://" + server[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/";
        it.html = it.html.replace(new RegExp(origin + "t\\.co/", "g"), "https://t.co/").replace(new RegExp(origin + "(?!pic/|video/)", "g"), "https://x.com/");
      }
      // A quoted post: Nitter appends it as <hr/><blockquote><b>Name (@handle)</b><p>…</p><footer>…/handle/status/ID</footer>
      // </blockquote>. Keep it apart, so the post's own text, pictures and video are only its own.
      const q = /<hr\s*\/?>\s*<blockquote>([\s\S]*?)<\/blockquote>\s*$/i.exec(it.html || "");
      if (q) {
        const inner = q[1];
        const who = /<b>([\s\S]*?)\s*\(@([A-Za-z0-9_]{1,15})\)\s*<\/b>/.exec(inner);
        const cite = /\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec((/<footer>([\s\S]*?)<\/footer>/i.exec(inner) || [])[1] || "");
        let qhtml = inner.replace(/<b>[\s\S]*?<\/b>/, "").replace(/<footer>[\s\S]*?<\/footer>/i, "").trim();
        let qpoll;
        [qhtml, qpoll] = takePoll(qhtml);
        const qvid = /<a[^>]*>\s*(?:<br>\s*)?(Video|Gif)\s*(?:<br>\s*)?(<img[^>]*>)\s*<\/a>/i.exec(qhtml);
        let qthumb = "";
        if (qvid) { qhtml = qhtml.replace(qvid[0], ""); qthumb = (/src="([^"]+)"/.exec(qvid[2]) || [])[1] || ""; }
        const qimgs = images(qhtml, "https://x.com/");
        it.quote = {
          name: who ? decodeEntities(who[1]).trim() : "",
          handle: who ? who[2] : cite ? cite[1] : "",
          id: cite ? cite[2] : "",
          html: qhtml,
          image: qthumb || qimgs[0] || "",
          video: !!qvid
        };
        if (qpoll) it.quote.poll = qpoll;
        it.html = it.html.slice(0, q.index);
        // The quote's picture or video belongs to the quote
        const savedImage = it.image;
        it.image = firstImage(it.html, it.link);
        if (it.video && it.video.kind === "x" && !/(Video|Gif)\s*(<br>\s*)?<img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb/i.test(it.html)) {
          // Saved by an older BT Feeder, which took the quote's video for the post's own (and dropped it from the
          // quote): give it back to the quote, with its thumbnail
          delete it.video;
          if (!it.quote.video && !it.quote.image) { it.quote.video = true; it.quote.image = savedImage || ""; }
        }
      }
      // The post's own poll (a quote's poll was taken with the quote above)
      const [phtml, poll] = takePoll(it.html);
      if (poll) { it.html = phtml; it.poll = poll; }
      if (it.quote && !it.quote.poll) { const [qh, qp] = takePoll(it.quote.html); if (qp) { it.quote.html = qh; it.quote.poll = qp; } }
      it.id = "x:" + m[2];
      it.link = "https://x.com/" + m[1] + "/status/" + m[2];
      // Nitter marks video / GIF posts with a linked thumbnail labelled "Video" or "Gif" (the feed has no video file):
      // play those with X's official embedded-post player, and drop the label from the text
      const vid = /<a[^>]*>\s*(?:<br>\s*)?(Video|Gif)\s*(?:<br>\s*)?(<img[^>]*>)\s*<\/a>/i.exec(it.html || "");
      if (vid || /(amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)/.test(it.html || "")) {
        // (Read with an X session, the post comes with the video file itself)
        const file = it.video && it.video.kind === "file" && /^https:\/\/video\.twimg\.com\//.test(it.video.url) ? it.video.url : "";
        it.video = { kind: "x", id: m[2], ...(file ? { src: file, gif: /\/tweet_video\//.test(file) } : {}) };
        if (vid) it.html = it.html.replace(vid[0], "");
        if (!it.image) { const t = /src="([^"]+)"/.exec(vid ? vid[2] : it.html); if (t) it.image = t[1]; }
      }
    }
    return parsed;
  }

  // ---- X posts read with the person's own X session (functions/xapi.js) ----

  // An account's timeline as x.com's own request returns it -> { title, siteUrl, icon, items } shaped like a Nitter
  // feed (the same text, quote, poll and video markup), so xify and everything after it treat both the same way.
  function xTimeline(data, handle) {
    const instr = findKey(data && data.data, "instructions", 6) || [];
    const results = [];
    for (const ins of instr) {
      if (ins.type === "TimelinePinEntry") continue;
      for (const e of ins.entries || (ins.entry ? [ins.entry] : [])) {
        if (/^(promoted|who-to-follow|cursor)/.test(e.entryId || "")) continue;
        const c = e.content || {};
        const list = c.itemContent ? [c.itemContent] : (c.items || []).map(x => x.item && x.item.itemContent).filter(Boolean);
        for (const ic of list) if (!ic.promotedMetadata && ic.tweet_results) results.push(ic.tweet_results.result);
      }
    }
    let profile = null;
    const items = [], people = new Map();   // people: who wrote the reposted and quoted posts (name and picture)
    const meet = (u) => { if (u && u.handle.toLowerCase() !== handle.toLowerCase()) people.set(u.handle.toLowerCase(), u); };
    for (const raw of results) {
      const t = unwrapTweet(raw);
      if (!t || !t.legacy) continue;
      const me = xUserOf(t);
      if (me && me.handle.toLowerCase() === handle.toLowerCase() && !profile) profile = me;
      const rt = unwrapTweet(t.legacy.retweeted_status_result && t.legacy.retweeted_status_result.result);
      const post = rt && rt.legacy ? rt : t;
      const who = xUserOf(post) || me || { handle, name: handle };
      if (rt) meet(xUserOf(rt));
      const quoted = unwrapTweet(post.quoted_status_result && post.quoted_status_result.result);
      if (quoted) meet(xUserOf(quoted));
      const body = tweetHtml(post);
      const reply = post.legacy.in_reply_to_status_id_str && post.legacy.in_reply_to_screen_name;
      const text = plain(body.text);
      const id = post.rest_id || post.legacy.id_str;
      if (!id) continue;
      items.push({
        id: "x:" + id,
        title: (rt ? "RT @" + who.handle + ": " : reply ? "R to @" + reply + ": " : "") + (text || (body.html ? "(picture)" : "(post)")),
        link: "https://x.com/" + who.handle + "/status/" + id,
        date: Date.parse(post.legacy.created_at) || (Number(BigInt(id) >> 22n) + X_EPOCH),
        author: "@" + who.handle,
        html: body.html,
        re: post.legacy.in_reply_to_status_id_str || "",
        image: body.image,
        video: body.video ? { kind: "file", url: body.video, type: "video/mp4", audio: false } : null
      });
    }
    return {
      title: profile ? profile.name : "",
      siteUrl: "https://x.com/" + handle,
      icon: profile && profile.icon ? profile.icon : "",
      items,
      people: [...people.values()]
    };
  }

  // An X account's profile, from X's user object -> what its card shows (the same fields as a Nitter profile page).
  // X moves accounts from an older layout (all in "legacy") to a newer one (profile_bio, relationship_counts…): both are read.
  function xAccount(u) {
    const L = (u && u.legacy) || {}, core = (u && u.core) || {};
    const handle = core.screen_name || L.screen_name;
    if (!handle) return null;
    const first = (...v) => v.find(x => x != null && x !== "");
    const text = (v) => decodeEntities(String(v || "").replace(/</g, "&lt;")).trim();
    const num = (...v) => { const n = first(...v); return n == null || isNaN(n) ? "" : Number(n).toLocaleString("en-US"); };
    const ents = (u.profile_bio && u.profile_bio.entities) || L.entities || {};
    const links = (e) => (e && e.urls) || [];
    let bio = first(u.profile_bio && u.profile_bio.description, L.description) || "";
    for (const l of links(ents.description)) if (l.url && l.expanded_url) bio = bio.split(l.url).join(l.expanded_url);
    const link = links(ents.url)[0] || links(L.entities && L.entities.url)[0] || {};
    const site = first(link.expanded_url, u.website && u.website.url, u.websites && u.websites.url, L.url) || "";
    const made = new Date(first(core.created_at, L.created_at) || NaN);
    const pic = (u.avatar && u.avatar.image_url) || L.profile_image_url_https || "";
    const banner = (u.banner && u.banner.image_url) || L.profile_banner_url || "";
    const place = u.location && typeof u.location === "object" ? u.location.location : u.location;
    const rel = u.relationship_counts || {}, tw = u.tweet_counts || {};
    return {
      name: text(core.name || L.name),
      bio: text(bio),
      followers: num(rel.followers, L.followers_count),
      following: num(rel.following, L.friends_count),
      posts: num(tw.tweets, L.statuses_count),
      location: text(first(place, L.location)),
      website: /^https?:\/\//i.test(site) ? site : "",
      joined: isNaN(made) ? "" : "Joined " + made.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
      icon: pic.replace(/_normal(\.\w+)$/, "_400x400$1"),
      banner: /\/profile_banners\/\d+\/\d+$/.test(banner) ? banner + "/1500x500" : banner
    };
  }

  // What X's answer looks like, for when no posts could be read from it: its structure and counts only
  // (no text from the posts), to help fix BT Feeder when X changes things
  function xTimelineShape(data) {
    const out = [];
    const keys = (o) => o && typeof o === "object" ? Object.keys(o).slice(0, 25).join(",") : typeof o;
    if (data && data.errors) out.push("errors: " + data.errors.map(e => (e.code || "") + " " + String(e.message || "").slice(0, 120)).join(" | "));
    out.push("top: " + keys(data) + " · data: " + keys(data && data.data));
    const u = data && data.data && data.data.user;
    out.push("user: " + keys(u) + " · result: " + keys(u && u.result).slice(0, 300) + " · type: " + (u && u.result && u.result.__typename));
    const instr = findKey(data && data.data, "instructions", 6);
    if (!instr) { out.push("no instructions found"); return out.join("\n"); }
    out.push("instructions: " + instr.map(i => i.type + (i.entries ? "(" + i.entries.length + ")" : "")).join(", "));
    const entries = instr.flatMap(i => i.entries || (i.entry ? [i.entry] : []));
    const kinds = {};
    entries.forEach(e => { const k = String(e.entryId || "?").replace(/[-\d]+$/, ""); kinds[k] = (kinds[k] || 0) + 1; });
    out.push("entries: " + Object.entries(kinds).map(([k, n]) => k + "×" + n).join(", "));
    const e = entries.find(e => /^(tweet|profile-conversation|home-conversation)/.test(e.entryId || "")) || entries[0];
    if (e) {
      const c = e.content || {};
      out.push("entry content: " + keys(c) + " · type: " + (c.__typename || c.entryType));
      const ic = c.itemContent || (c.items && c.items[0] && c.items[0].item && c.items[0].item.itemContent);
      out.push("itemContent: " + keys(ic) + " · type: " + (ic && (ic.__typename || ic.itemType)));
      const r = ic && ic.tweet_results && ic.tweet_results.result;
      out.push("tweet: " + keys(r).slice(0, 300) + " · type: " + (r && r.__typename));
      const t = r && (r.tweet || r);
      out.push("legacy: " + keys(t && t.legacy).slice(0, 300));
      out.push("user: " + keys(t && t.core && t.core.user_results && t.core.user_results.result).slice(0, 200));
    }
    return out.join("\n");
  }

  // The first value under this key, looking a few levels down
  function findKey(o, key, depth) {
    if (!o || typeof o !== "object" || depth < 0) return null;
    if (Array.isArray(o[key])) return o[key];
    for (const v of Object.values(o)) { const r = findKey(v, key, depth - 1); if (r) return r; }
    return null;
  }

  function unwrapTweet(r) {
    if (!r) return null;
    if (r.__typename === "TweetWithVisibilityResults" && r.tweet) return r.tweet;
    if (r.__typename && !/^Tweet$/.test(r.__typename) && !r.legacy) return null;
    return r;
  }

  function xUserOf(t) {
    const u = t && t.core && t.core.user_results && t.core.user_results.result;
    if (!u) return null;
    const handle = (u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name);
    if (!handle) return null;
    const pic = (u.avatar && u.avatar.image_url) || (u.legacy && u.legacy.profile_image_url_https) || "";
    return { handle, name: (u.core && u.core.name) || (u.legacy && u.legacy.name) || handle, icon: pic.replace(/_normal(\.\w+)$/, "_400x400$1") };
  }

  // A post's text with its links, pictures, video, poll and quoted post, in Nitter's markup
  function tweetHtml(t, inner) {
    const L = t.legacy;
    const note = t.note_tweet && t.note_tweet.note_tweet_results && t.note_tweet.note_tweet_results.result;
    let raw = note && note.text ? note.text : L.full_text || "";
    if (!note && Array.isArray(L.display_text_range)) raw = Array.from(raw).slice(L.display_text_range[0], L.display_text_range[1]).join("");
    const urls = (note && note.entity_set && note.entity_set.urls) || (L.entities && L.entities.urls) || [];
    const media = (L.extended_entities && L.extended_entities.media) || (L.entities && L.entities.media) || [];
    let s = escapeHtml(decodeEntities(raw.replace(/</g, "&lt;")));
    for (const u of urls) if (u.url) s = s.split(u.url).join('<a href="' + escapeHtml(u.expanded_url || u.url) + '">' + escapeHtml(u.display_url || u.expanded_url || u.url) + "</a>");
    for (const m of media) if (m.url) s = s.split(m.url).join("");
    s = s.replace(/https:\/\/t\.co\/\w+/g, (u) => '<a href="' + u + '">' + u + "</a>");
    s = s.replace(/(^|[^\w/">])@([A-Za-z0-9_]{1,15})\b/g, '$1<a href="https://x.com/$2">@$2</a>');
    s = s.replace(/(^|[^\w/&">])#(\w{1,100})/gu, '$1<a href="https://x.com/hashtag/$2">#$2</a>');
    s = s.trim().replace(/\n/g, "<br>");
    const text = s;
    let html = s ? "<p>" + s + "</p>" : "", image = "", video = "";
    for (const m of media) {
      const thumb = m.media_url_https || "";
      if (m.type === "photo") { html += '<img src="' + escapeHtml(thumb) + '">'; if (!image) image = thumb; }
      else if (m.type === "video" || m.type === "animated_gif") {
        const best = ((m.video_info && m.video_info.variants) || []).filter(v => v.content_type === "video/mp4").sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        html += '<a href="https://x.com/i/status/' + (t.rest_id || L.id_str) + '"><br>' + (m.type === "video" ? "Video" : "Gif") + '<br><img src="' + escapeHtml(thumb) + '"></a>';
        if (!video && best) video = best.url;
        if (!image) image = thumb;
      }
    }
    html += pollHtml(t.card);
    if (!inner) {
      const q = unwrapTweet(t.quoted_status_result && t.quoted_status_result.result);
      if (q && q.legacy) {
        const qu = xUserOf(q) || { handle: "i", name: "" };
        const qb = tweetHtml(q, true);
        html += "<hr/><blockquote><b>" + escapeHtml(qu.name) + " (@" + qu.handle + ")</b>" + qb.html +
          "<footer>https://x.com/" + qu.handle + "/status/" + (q.rest_id || q.legacy.id_str) + "</footer></blockquote>";
      }
    }
    return { html, text, image, video };
  }

  // An X poll in Nitter's markup: <hr/><b>Poll</b><p>40% — Yes<br>…<i>1,234 votes • Final results</i></p>
  function pollHtml(card) {
    const c = card && card.legacy;
    if (!c || !/^poll\dchoice/.test(c.name || "")) return "";
    const v = {};
    for (const b of c.binding_values || []) v[b.key] = b.value && (b.value.string_value != null ? b.value.string_value : b.value.boolean_value);
    const opts = [];
    for (let i = 1; i <= 4; i++) if (v["choice" + i + "_label"] != null) opts.push({ label: v["choice" + i + "_label"], n: +(v["choice" + i + "_count"] || 0) });
    if (!opts.length) return "";
    const total = opts.reduce((a, o) => a + o.n, 0);
    const lines = opts.map(o => (total ? Math.round(o.n / total * 100) : 0) + "% — " + escapeHtml(o.label));
    const status = v.counts_are_final === true || v.counts_are_final === "true" ? "Final results" : "Ongoing";
    return "<hr/><b>Poll</b><p>" + lines.join("<br>") + "<br><i>" + total.toLocaleString("en-US") + " votes • " + status + "</i></p>";
  }

  // ---- X posts relayed to a Discord channel (ReadyBot or a similar bot), the backup when Nitter fails ----

  // A post link: x.com / twitter.com and the link fixers (fxtwitter, vxtwitter, fixupx…) or a Nitter server
  const X_STATUS = /https?:\/\/(?:www\.|mobile\.)?([a-z0-9.-]+\.[a-z]{2,})\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{8,22})/i;
  const X_EPOCH = 1288834974657;   // X post ids start with their time (ms since this) in the top bits

  // Discord's markdown (as the bot wrote it) -> simple HTML: links, bold/italics dropped, line breaks kept
  function discordHtml(md) {
    let s = escapeHtml(String(md || "").trim());
    const links = [];
    const keep = (html) => "\u0000" + (links.push(html) - 1) + "\u0000";
    s = s.replace(/\[([^\]\n]{1,300})\]\(&lt;?(https?:\/\/[^\s)]+?)(?:&gt;)?\)/g, (m, t, u) => keep('<a href="' + u + '">' + t + "</a>"));
    s = s.replace(/&lt;(https?:\/\/[^\s]+?)&gt;/g, "$1");
    s = s.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => keep('<a href="' + u + '">' + u.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60) + "</a>"));
    s = s.replace(/(^|\s)@([A-Za-z0-9_]{1,15})\b/g, (m, sp, h) => sp + keep('<a href="https://x.com/' + h + '">@' + h + "</a>"));
    s = s.replace(/\*\*|__|~~|\|\|/g, "").replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$)|^&gt;\s?/gm, "$1");
    s = s.replace(/\u0000(\d+)\u0000/g, (m, n) => links[n]);
    return s ? "<p>" + s.replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>") + "</p>" : "";
  }

  // Discord messages -> [{ user, mentions, item }] for every message about an X post. item is shaped like a
  // Nitter post after xify (id "x:<post id>", x.com link), so the same post from either source is stored once.
  // user is the account that wrote the post; mentions are other handles the message names (whose repost it may be).
  function discordPosts(messages) {
    const out = [];
    for (const msg of messages || []) {
      const embeds = msg.embeds || [];
      const places = [msg.content, ...embeds.flatMap(e => [e.url, e.author && e.author.url, e.description, e.title, ...(e.fields || []).map(f => f.value)])];
      let m = null;
      for (const p of places) if (p && (m = X_STATUS.exec(p))) break;
      if (!m) continue;
      const user = m[2], id = m[3];
      if (X_RESERVED.has(user.toLowerCase())) continue;
      // The embed for this post (Discord sends one per picture, all with the same address), else the first one
      const own = embeds.filter(e => (e.url && e.url.includes(id)) || (e.author && e.author.url && e.author.url.includes(id)));
      const main = own[0] || embeds.find(e => e.description) || null;
      const pics = [];
      const add = (u) => { if (u && /^https:/.test(u) && !pics.includes(u)) pics.push(u); };
      for (const e of own.length ? own : main ? [main] : []) { if (e.image) add(e.image.url); }
      for (const a of msg.attachments || []) if (/^image\//.test(a.content_type) || /\.(jpe?g|png|webp|gif)(\?|$)/i.test(a.url)) add(a.url);
      if (!pics.length && main && main.thumbnail && (main.thumbnail.width || 999) >= 200) add(main.thumbnail.url);
      // The text: the embed's, else the message's own words without the link
      let text = main && main.description ? main.description : "";
      if (!text) text = String(msg.content || "").replace(new RegExp("<?" + X_STATUS.source + "[^\\s>]*>?", "ig"), "").trim();
      let html = discordHtml(text);
      // A repost or reply, when the bot says so
      const said = (msg.content || "") + " " + (main && main.title || "") + " " + (main && main.author && main.author.name || "");
      const rt = /\b(retweet(?:ed)?|repost(?:ed)?|RT)\b/i.test(said);
      const reply = /\b(repl(?:y|ied)|replying to)\b/i.exec(said) && /@([A-Za-z0-9_]{1,15})/.exec(text);
      const title = plain(html) || (pics.length ? "(picture)" : "(post)");
      // Video: the file itself when the embed gives it (video.twimg.com), else marked for the usual X player
      const vids = [...embeds.map(e => e.video && e.video.url), ...(msg.attachments || []).filter(a => /^video\//.test(a.content_type)).map(a => a.url)].filter(Boolean);
      const vsrc = vids.find(u => /video\.twimg\.com|\.mp4(\?|$)/i.test(u)) || "";
      const video = vids.length || own.some(e => e.type === "video" || e.type === "gifv") ? { kind: "x", id, ...(vsrc ? { src: vsrc, gif: /tweet_video\//.test(vsrc) } : {}) } : null;
      html += pics.slice(video ? 1 : 0).map(u => '<p><img src="' + escapeHtml(u) + '"></p>').join("");
      const mentions = [...said.matchAll(/@([A-Za-z0-9_]{1,15})/g), ...said.matchAll(/\b(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_]|\/status)/gi)]
        .map(x => x[1]).filter(h => h.toLowerCase() !== user.toLowerCase());
      let date = Number((BigInt(id) >> 22n)) + X_EPOCH;
      if (!(date > X_EPOCH) || date > Date.now() + 86400000) date = Date.parse((main && main.timestamp) || "") || 0;
      out.push({
        user, mentions, repost: rt,
        item: {
          id: "x:" + id,
          title: reply ? "R to @" + reply[1] + ": " + title : title,
          link: "https://x.com/" + user + "/status/" + id,
          date, author: "@" + user, html,
          image: pics[0] || "",
          video
        }
      });
    }
    return out;
  }

  // ---- Reddit ----

  const isReddit = (u) => /(^|\.)reddit\.com$/i.test(hostOf(u));

  // The feed for any Reddit address: a subreddit (and its sorting, e.g. /top/?t=week), a user, a multireddit,
  // or a post (its subreddit). Also takes the shorthand "r/name" and "u/name". "" when it isn't Reddit.
  function redditFeed(input) {
    let s = String(input || "").trim();
    const short = /^\/?(r|u|user)\/([\w-]+)(\/.*)?$/i.exec(s);
    if (short) s = "https://www.reddit.com/" + (short[1].toLowerCase() === "r" ? "r/" : "user/") + short[2] + (short[3] || "");
    let u;
    try { u = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s); } catch (e) { return ""; }
    if (!/(^|\.)reddit\.com$/i.test(u.hostname)) return "";
    let path = u.pathname.replace(/\/+$/, "");
    path = path.replace(/^\/u\//i, "/user/");
    // A post: follow its subreddit
    path = path.replace(/^(\/r\/[\w-]+)\/comments\/.*$/i, "$1");
    if (!/^\/(r|user)\/[\w-]+/i.test(path) && path !== "") return "";
    if (/\.rss$/.test(path)) path = path.replace(/\/?\.rss$/, "");
    const q = u.searchParams.get("t") ? "?t=" + encodeURIComponent(u.searchParams.get("t")) : "";
    // www.reddit.com answers Cloudflare; old.reddit.com refuses it
    return "https://www.reddit.com" + path + "/.rss" + q;
  }

  // Reddit's feed wraps each post in a layout table with "submitted by /u/… [link] [comments]".
  // Keep the post's own text, its picture (full size when it's an image post) and the link it shares.
  function redditify(parsed) {
    if (parsed.logo && !/redditstatic\.com\/icon/.test(parsed.logo)) parsed.icon = parsed.logo;
    for (const it of parsed.items) {
      const doc = new DOMParser().parseFromString("<!doctype html><body>" + (it.html || ""), "text/html");
      const self = doc.querySelector(".md");
      const out = self ? self.innerHTML.trim() : "";
      let shared = "";
      for (const a of doc.querySelectorAll("a")) if (a.textContent.trim() === "[link]") shared = a.getAttribute("href") || "";
      shared = absolute(shared, "https://www.reddit.com/");
      const thumb = doc.querySelector("td img");
      const thumbSrc = thumb ? absolute(thumb.getAttribute("src"), "https://www.reddit.com/") : "";
      let html = out;
      const vid = redditVideo(doc, shared);
      if (vid) {
        it.video = vid;
        if (thumbSrc) it.image = thumbSrc;
        it.html = html;
        it.author = (it.author || "").replace(/^\/u\//, "u/");
        continue;
      }
      const isImage = /^https:\/\/(i\.redd\.it|i\.imgur\.com|preview\.redd\.it)\/[^?#]+\.(jpe?g|png|gif|webp)(\?|$)/i.test(shared);
      if (isImage) {
        it.image = shared;
        html += '<p><img src="' + escapeHtml(shared) + '"></p>';
      } else {
        const yt = youtubeVideo(shared);
        if (yt) it.video = yt;
        // Small thumbnails (Reddit's 140px ones) are left for the list; bigger previews are shown as the post's picture
        const small = /[?&]width=(\d+)/.exec(thumbSrc);
        if (thumbSrc && !(small && +small[1] < 300)) it.image = thumbSrc;
        else if (thumbSrc && !it.image) it.image = thumbSrc;
        if (shared && !isReddit(shared) && !yt) {
          const host = hostOf(shared).replace(/^www\./, "");
          html += '<p><a href="' + escapeHtml(shared) + '">' + escapeHtml(host) + " ↗</a></p>";
        }
        if (thumbSrc && !(small && +small[1] < 300) && !yt) html += '<p><img src="' + escapeHtml(thumbSrc) + '"></p>';
      }
      it.html = html;
      it.author = (it.author || "").replace(/^\/u\//, "u/");
    }
    return parsed;
  }

  // A Reddit post's video or GIF as a playable file: { kind: "file", url (MP4), type, audio: false, gif,
  // hls (Reddit's HLS playlist, with sound), alt (more MP4s to try), track (sound files to try alongside the MP4) }.
  // Reddit keeps a video's picture and sound apart (DASH): its HLS playlist has both, where the browser plays HLS;
  // elsewhere the MP4 plays with its sound file beside it. From the API listing (a <video data-reddit> written by
  // the app) or from the post's link (v.redd.it, imgur .gifv). null when it's neither.
  function redditVideo(doc, shared) {
    const m = doc.querySelector("video[data-reddit]");
    if (m) {
      const mp4 = m.getAttribute("data-mp4") || "";
      if (!/^https:\/\//.test(mp4)) return null;
      const gif = m.getAttribute("data-gif") === "1";
      const vr = /^https:\/\/v\.redd\.it\/(\w+)\//.exec(mp4);
      const hls = m.getAttribute("data-hls") || "";
      return { kind: "file", url: mp4, type: "video/mp4", audio: false, gif,
        ...(/^https:\/\//.test(hls) ? { hls } : {}),
        ...(vr && !gif && m.getAttribute("data-sound") !== "0" ? { track: redditSound(vr[1]) } : {}) };
    }
    let u;
    try { u = new URL(shared); } catch (e) { return null; }
    if (u.hostname === "v.redd.it") {
      const id = (/^\/(\w+)/.exec(u.pathname) || [])[1];
      if (!id) return null;
      const base = "https://v.redd.it/" + id + "/";
      const sizes = ["720", "480", "360", "1080", "240"].map(q => base + "DASH_" + q + ".mp4");
      return { kind: "file", url: sizes[0], type: "video/mp4", audio: false, gif: false, hls: base + "HLSPlaylist.m3u8", alt: sizes.slice(1), track: redditSound(id) };
    }
    const im = /^\/(\w+)\.(gifv|gif|mp4)$/i.exec(u.pathname);
    if (/^(i\.)?imgur\.com$/i.test(u.hostname) && im && !/^gif$/i.test(im[2])) {
      return { kind: "file", url: "https://i.imgur.com/" + im[1] + ".mp4", type: "video/mp4", audio: false, gif: /gifv/i.test(im[2]) };
    }
    return null;
  }

  // Where Reddit keeps a video's sound (the name changed over the years); a video without sound has none of them
  function redditSound(id) {
    return ["DASH_AUDIO_128.mp4", "DASH_AUDIO_64.mp4", "DASH_audio.mp4", "audio"].map(n => "https://v.redd.it/" + id + "/" + n);
  }

  function hostOf(u) { try { return new URL(u).hostname; } catch (e) { return ""; } }

  // Places feeds usually live, tried when a page doesn't link to one. For example.com/blog/post it tries
  // under /blog/post, /blog and the site root, deepest first.
  function guesses(pageUrl) {
    const u = new URL(pageUrl);
    const parts = u.pathname.split("/").filter(Boolean).slice(0, 2);
    const dirs = [];
    for (let i = parts.length; i >= 0; i--) dirs.push(u.origin + (i ? "/" + parts.slice(0, i).join("/") : ""));
    const out = [];
    for (const d of dirs) for (const p of ["/feed", "/rss", "/feed.xml", "/rss.xml", "/atom.xml", "/index.xml"]) out.push(d + p);
    // Blogger and Squarespace keep theirs elsewhere
    out.push(u.origin + "/feeds/posts/default", dirs[0] + "?format=rss");
    return [...new Set(out)].slice(0, 16);
  }

  // ---- HTML cleaning for article bodies ----

  const DROP = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button",
    "textarea", "select", "option", "link", "meta", "base", "noscript", "template", "svg", "math", "dialog"]);
  const URL_ATTRS = new Set(["href", "src", "poster", "cite"]);
  const KEEP_ATTRS = new Set(["href", "src", "srcset", "alt", "title", "width", "height", "colspan", "rowspan", "poster", "controls", "cite", "datetime", "start", "type", "dir", "lang"]);

  function sanitize(html, base) {
    // Inline styles are dropped anyway; removing them before parsing keeps the page's CSP from reporting them
    const stripped = String(html || "").replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    const doc = new DOMParser().parseFromString("<!doctype html><body>" + stripped, "text/html");
    const walk = (node) => {
      for (const el of [...node.children]) {
        const tag = el.localName;
        if (DROP.has(tag)) { el.remove(); continue; }
        for (const a of [...el.attributes]) {
          const n = a.name.toLowerCase();
          if (!KEEP_ATTRS.has(n)) { el.removeAttribute(a.name); continue; }
          if (URL_ATTRS.has(n)) {
            const v = absolute(a.value, base);
            if (!/^(https?:|mailto:)/i.test(v)) el.removeAttribute(a.name); else el.setAttribute(a.name, v);
          }
          if (n === "srcset") {
            const v = a.value.split(",").map(s => {
              const [u, d] = s.trim().split(/\s+/);
              const abs = absolute(u, base);
              return /^https?:/i.test(abs) ? abs + (d ? " " + d : "") : "";
            }).filter(Boolean).join(", ");
            if (v) el.setAttribute("srcset", v); else el.removeAttribute("srcset");
          }
        }
        if (tag === "a") { el.setAttribute("target", "_blank"); el.setAttribute("rel", "noopener noreferrer"); }
        if (tag === "img") {
          el.setAttribute("loading", "lazy"); el.setAttribute("decoding", "async"); el.setAttribute("referrerpolicy", "no-referrer");
          // Tracking pixels
          if (el.getAttribute("width") === "1" || el.getAttribute("height") === "1") { el.remove(); continue; }
        }
        if (tag === "video" || tag === "audio") el.setAttribute("controls", "");
        walk(el);
      }
    };
    walk(doc.body);
    return doc.body.innerHTML;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---- OPML ----

  function parseOpml(xml) {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) return null;
    return [...doc.getElementsByTagName("outline")]
      .filter(o => o.getAttribute("xmlUrl"))
      .map(o => {
        // A feed inside a folder outline belongs to that group
        const parent = o.parentElement;
        const group = parent && parent.localName === "outline" && !parent.getAttribute("xmlUrl") ? (parent.getAttribute("title") || parent.getAttribute("text") || "").trim() : "";
        return {
          url: o.getAttribute("xmlUrl").trim(),
          title: o.getAttribute("title") || o.getAttribute("text") || "",
          siteUrl: o.getAttribute("htmlUrl") || "",
          group
        };
      });
  }

  function buildOpml(feeds) {
    const a = (s) => escapeHtml(s || "");
    const line = (f, pad) => pad + '<outline type="rss" text="' + a(f.title) + '" title="' + a(f.title) + '" xmlUrl="' + a(f.url) + '"' +
      (f.siteUrl ? ' htmlUrl="' + a(f.siteUrl) + '"' : "") + "/>";
    const groups = [...new Set(feeds.map(f => f.group).filter(Boolean))].sort((x, y) => x.localeCompare(y));
    const body = [
      ...feeds.filter(f => !f.group).map(f => line(f, "    ")),
      ...groups.map(g => '    <outline text="' + a(g) + '" title="' + a(g) + '">\n' + feeds.filter(f => f.group === g).map(f => line(f, "      ")).join("\n") + "\n    </outline>")
    ];
    return '<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>BT Feeder subscriptions</title><dateCreated>' +
      new Date().toUTCString() + "</dateCreated></head>\n  <body>\n" + body.join("\n") + "\n  </body>\n</opml>\n";
  }

  // The video (or GIF) of the post on a Nitter post page: a direct .mp4 on X's video server
  function nitterVideo(html) {
    // Only the markup matters: drop styles and scripts first (also keeps the page's CSP from reporting them)
    const bare = String(html || "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    const doc = new DOMParser().parseFromString(bare, "text/html");
    const main = doc.querySelector(".main-tweet") || doc;
    const video = main.querySelector("video");
    if (!video) return null;
    const source = video.querySelector("source[src]");
    const src = (source && source.getAttribute("src")) || video.getAttribute("src") || video.getAttribute("data-url") || "";
    if (!/^https:\/\/video\.twimg\.com\/.+\.mp4(\?|$)/.test(src)) return null;
    return { src, gif: video.classList.contains("gif") };
  }

  // An X post's place in its conversation, from its Nitter page (base: that page's address):
  // { to: [handles it replies to] ([] when it isn't a reply), parent: the post it answers | null, poll: its poll | null },
  // or null when the page isn't a post (an error page, a server's bot check…).
  // parent: { handle, name, id, date, html, image, video } or { unavailable: "why" }.
  function nitterThread(html, base) {
    const bare = String(html || "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    const doc = new DOMParser().parseFromString(bare, "text/html");
    const main = doc.querySelector(".main-tweet");
    if (!main) return null;
    const handleOf = (s) => (/^@?([A-Za-z0-9_]{1,15})$/.exec(String(s || "").trim()) || [])[1] || "";
    const abs = (u) => { try { return u ? new URL(u, base).href : ""; } catch (e) { return ""; } };
    const to = [...main.querySelectorAll(".replying-to a")].map(a => handleOf(a.textContent)).filter(Boolean);
    // The post just above in the thread is the one it answers (Nitter skips "Replying to" for a reply to oneself)
    const items = doc.querySelectorAll(".before-tweet > .timeline-item");
    const p = items[items.length - 1];
    let parent = null;
    if (p && p.classList.contains("unavailable")) parent = { unavailable: (p.textContent || "").replace(/\s+/g, " ").trim() || "This post is unavailable" };
    else if (p) {
      const a = p.querySelector(".tweet-link") || p.querySelector(".tweet-date a");
      const link = a ? a.getAttribute("href") || "" : "";
      const m = /\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(link);
      const handle = handleOf(p.dataset.username) || handleOf((p.querySelector(".username") || {}).textContent) || (m ? m[1] : "");
      const id = m ? m[2] : "";
      const content = p.querySelector(".tweet-content");
      const img = p.querySelector(".attachments img, .attachments video[poster]");
      const pic = img ? (img.getAttribute("src") || img.getAttribute("poster")) : "";
      parent = {
        handle,
        name: ((p.querySelector(".fullname") || {}).textContent || "").trim(),
        id,
        // X post ids carry their time: milliseconds since X's epoch, shifted 22 bits
        date: id ? Number((BigInt(id) >> 22n) + 1288834974657n) : 0,
        html: content ? content.innerHTML : "",
        image: abs(pic),
        video: !!p.querySelector(".gallery-video, .attachments video")
      };
      if (handle && !to.length) to.push(handle);
    }
    if (parent && parent.handle) to.splice(0, to.length, parent.handle, ...to.filter(h => h.toLowerCase() !== parent.handle.toLowerCase()));
    // Its poll (Nitter servers older than mid-2026 leave polls out of their feeds): same shape as takePoll's
    let poll = null;
    const pb = main.querySelector(".poll");
    if (pb) {
      const options = [...pb.querySelectorAll(".poll-meter")].map(m => ({
        label: ((m.querySelector(".poll-choice-option") || {}).textContent || "").trim(),
        pct: Math.max(0, Math.min(100, parseFloat((m.querySelector(".poll-choice-value") || {}).textContent) || 0))
      })).filter(o => o.label);
      const info = ((pb.querySelector(".poll-info") || {}).textContent || "").replace(/\s+/g, " ").trim();
      const v = /^([\d,. ]+)\s*votes?\s*(?:•|·)?\s*(.*)$/i.exec(info);
      if (options.length) poll = { options, votes: v ? parseInt(v[1].replace(/\D/g, ""), 10) || 0 : 0, status: v ? v[2].trim() : "" };
    }
    return { to, parent, poll };
  }

  return { xName, discordPosts, xTimeline, xTimelineShape, xAccount, parseFeed, language, parseDate, images, nitterVideo, nitterThread, discover, redditFeed, redditify, isReddit, youtubeFeed, youtubeVideo, xUser, xify, guesses, sanitize, plain, escapeHtml, parseOpml, buildOpml, absolute };
})();
