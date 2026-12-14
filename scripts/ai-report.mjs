// AI news reports for BT Feeder. Run by .github/workflows/ai-reports.yml a few times a day.
//
// For each topic: search Google News (its RSS search, no key needed) for articles since the last report,
// have Google's Gemini (free tier) write a short report from them, and add it to reports/feed.xml.
// Follow https://<your site>/reports/feed.xml in BT Feeder and each report shows up as a post.
//
// Needs the GEMINI_API_KEY secret (free key from aistudio.google.com). Optional: GEMINI_MODEL, SITE_URL.
// Test without Gemini or Google News: node scripts/ai-report.mjs --news <file.xml> --dry-run

import { readFile, writeFile, mkdir } from "node:fs/promises";

// What to report on. query uses Google News search syntax; when:1d keeps it to the last day.
const TOPICS = [
  { name: "Real Madrid", query: '"Real Madrid" when:1d' }
];

const LANG = { hl: "en-US", gl: "US", ceid: "US:en" };   // Google News edition
const MODELS = [process.env.GEMINI_MODEL || "gemini-flash-latest", "gemini-flash-lite-latest"];
const MAX_ARTICLES = 25;     // headlines sent to the model per report
const MIN_NEW = 3;           // fewer new articles than this since the last report: skip this run
const KEEP_REPORTS = 60;
const KEEP_SEEN = 1500;
const DIR = new URL("../reports/", import.meta.url);
const STATE = new URL("reports.json", DIR);
const FEED = new URL("feed.xml", DIR);

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const DRY = args.includes("--dry-run");

const state = await readFile(STATE, "utf8").then(JSON.parse).catch(() => ({ reports: [], seen: [] }));
const seen = new Set(state.seen);
let added = 0;

for (const topic of TOPICS) {
  try {
    const xml = opt("--news") ? await readFile(opt("--news"), "utf8") : await getNews(topic.query);
    const last = state.reports.find(r => r.topic === topic.name);
    const since = last ? Date.parse(last.date) : Date.now() - 24 * 3600e3;
    const fresh = parseNews(xml)
      .filter(a => !seen.has(a.link) && !seen.has(a.title) && (!a.date || a.date > since - 3600e3))
      .sort((a, b) => b.date - a.date)
      .slice(0, MAX_ARTICLES);
    if (fresh.length < MIN_NEW) { console.log(`${topic.name}: ${fresh.length} new articles, skipping`); continue; }

    const report = DRY ? fakeReport(fresh) : await writeReport(topic, fresh);
    for (const a of fresh) { seen.add(a.link); seen.add(a.title); }
    if (!report || report.skip || !report.points?.length) { console.log(`${topic.name}: nothing worth reporting`); continue; }

    const date = new Date().toISOString();
    state.reports.unshift({
      id: `${slug(topic.name)}-${date}`, topic: topic.name, date,
      title: report.title || `${topic.name}: latest`,
      link: fresh[(report.points[0].sources || [1])[0] - 1]?.link || fresh[0].link,
      html: toHtml(report, fresh)
    });
    added++;
    console.log(`${topic.name}: "${report.title}" from ${fresh.length} articles`);
  } catch (e) {
    console.error(`${topic.name}: ${e.message}`);
    process.exitCode = 1;
  }
}

state.reports = state.reports.slice(0, KEEP_REPORTS);
state.seen = [...seen].slice(-KEEP_SEEN);
if (DRY) { console.log(feedXml(state.reports)); process.exit(); }
await mkdir(DIR, { recursive: true });
await writeFile(STATE, JSON.stringify(state, null, 1) + "\n");
await writeFile(FEED, feedXml(state.reports));
console.log(`${added} report(s) added, ${state.reports.length} in the feed`);

// --- Google News ---

async function getNews(query) {
  const url = "https://news.google.com/rss/search?" + new URLSearchParams({ q: query, ...LANG });
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; BTFeederReports/1.0)" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error("Google News answered " + res.status);
  return res.text();
}

function parseNews(xml) {
  const tag = (s, name) => {
    const m = s.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
    return m ? decode(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "")).trim() : "";
  };
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const source = tag(it, "source");
    let title = tag(it, "title");
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
    return { title, source, link: tag(it, "link"), date: Date.parse(tag(it, "pubDate")) || 0 };
  }).filter(a => a.title && a.link);
}

// --- Gemini ---

async function writeReport(topic, articles) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const list = articles.map((a, i) => `[${i + 1}] ${a.title} (${a.source}, ${new Date(a.date).toUTCString()})`).join("\n");
  const prompt = `You write a short, focused news update about ${topic.name} for a fan's news feed.
Use ONLY these headlines (newest first). Do not add facts that aren't in them.

${list}

Rules:
- 3 to 5 points, the most important news first. Each point is one sentence of at most 25 words.
- Merge headlines about the same story into one point; list every headline it used in "sources".
- Skip clickbait, opinion pieces, and stories that don't say anything new.
- Say "reportedly" for transfer rumours and anything not confirmed.
- "title": the main story in at most 10 words. "summary": one sentence on the big picture.
- If nothing here is real news, answer {"skip": true}.

Answer as JSON: {"title": string, "summary": string, "points": [{"text": string, "sources": [number]}]}`;

  let lastError;
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.3 }
        }),
        signal: AbortSignal.timeout(90000)
      });
      if (res.ok) {
        const data = await res.json();
        const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
        try { return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); }
        catch { lastError = new Error(`${model} didn't answer JSON: ${text.slice(0, 200)}`); break; }
      }
      lastError = new Error(`${model} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (res.status !== 429 && res.status < 500) break;   // only busy / overloaded is worth waiting for
      await new Promise(r => setTimeout(r, 20000 * (attempt + 1)));
    }
    console.error(lastError.message);
  }
  throw lastError;
}

function fakeReport(articles) {
  return { title: articles[0].title, summary: "Dry run: no model was asked.",
    points: articles.slice(0, 3).map((a, i) => ({ text: a.title, sources: [i + 1] })) };
}

// --- Output ---

function toHtml(report, articles) {
  const links = (nums) => [...new Set(nums || [])]
    .map(n => articles[n - 1]).filter(Boolean)
    .map(a => `<a href="${esc(a.link)}">${esc(a.source || "source")}</a>`).join(", ");
  return (report.summary ? `<p>${esc(report.summary)}</p>` : "") +
    "<ul>" + report.points.map(p => {
      const l = links(p.sources);
      return `<li>${esc(p.text)}${l ? ` <small>(${l})</small>` : ""}</li>`;
    }).join("") + "</ul>" +
    "<p><small>Written by AI from Google News headlines. Check the sources for details.</small></p>";
}

function feedXml(reports) {
  const site = (process.env.SITE_URL || "").replace(/\/$/, "");
  const cdata = (s) => "<![CDATA[" + s.replace(/]]>/g, "]]]]><![CDATA[>") + "]]>";
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>AI Reports</title>
<link>${esc(site ? site + "/reports/feed.xml" : "https://news.google.com/")}</link>
<description>Short AI-written news reports: ${esc(TOPICS.map(t => t.name).join(", "))}</description>
<language>${LANG.hl.split("-")[0]}</language>
${site ? `<image><url>${esc(site)}/icons/icon-192.png</url><title>AI Reports</title><link>${esc(site)}</link></image>\n` : ""}${reports.map(r => `<item>
<title>${esc(r.title)}</title>
<link>${esc(r.link)}</link>
<guid isPermaLink="false">${esc(r.id)}</guid>
<pubDate>${new Date(r.date).toUTCString()}</pubDate>
<category>${esc(r.topic)}</category>
<content:encoded>${cdata(r.html)}</content:encoded>
</item>`).join("\n")}
</channel>
</rss>
`;
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[e.toLowerCase()];
    if (named) return named;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });
}

function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }
