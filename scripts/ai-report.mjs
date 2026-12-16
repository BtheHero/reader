// AI news reports for BT Feeder. Run every hour by .github/workflows/ai-reports.yml; each topic gets one report a day.
//
// For a topic: get its news from Google News (RSS, no key needed), keep the articles not used before, have Google's
// Gemini (free tier) write a short report from them, and add it to the topic's feed, reports/<file>.xml.
// Follow https://<your site>/reports/<file>.xml in BT Feeder and each report shows up as a post.
//
// Which topics run: --topic <file> (or TOPIC; "all" for every topic), else the ones that are due: their hour (Morocco
// time) has come and they have no report yet today. So a run GitHub drops or delays is made up by the next one.
// Needs GEMINI_API_KEY (free key from aistudio.google.com). Optional: GEMINI_MODEL, SITE_URL.
// Test without Gemini or Google News: node scripts/ai-report.mjs --topic world --news <file.xml> --dry-run

import { readFile, writeFile, mkdir } from "node:fs/promises";

const EN = { hl: "en-US", gl: "US", ceid: "US:en" };
const AR_MA = { hl: "ar", gl: "MA", ceid: "MA:ar" };
const OUTLETS = { "feeds.bbci.co.uk": "BBC", "www.aljazeera.com": "Al Jazeera", "feeds.npr.org": "NPR" };   // source names for feeds that are one outlet

// at: the hour (Morocco time, Africa/Casablanca, so Ramadan's clock change is followed) from which the day's report is due.
const ZONE = "Africa/Casablanca";
const TOPICS = [
  { file: "world", name: "World news", at: 8,
    news: [   // several outlets, so one refusing doesn't stop the report
      "https://feeds.bbci.co.uk/news/world/rss.xml",
      "https://www.aljazeera.com/xml/rss/all.xml",
      "https://feeds.npr.org/1004/rss.xml",
      "https://news.google.com/rss/headlines/section/topic/WORLD?" + new URLSearchParams(EN)
    ],
    brief: "the most important world news of the last day" },
  { file: "real-madrid", name: "Real Madrid", at: 14,
    news: search('"Real Madrid" -basketball -baloncesto -EuroLeague -Euroliga -femenino -"Liga F" -women when:1d', EN),
    // men's football team only: headlines about the basketball or women's teams never reach the model
    exclude: /basket|baloncesto|euroleague|euroliga|\bnba\b|\bacb\b|femenin|\bwomen|\bwomen's|\bliga f\b|\bwsl\b|\buwcl\b|ladies/i,
    brief: "news about Real Madrid's men's football team of the last day",
    rules: "Only the men's football team: leave out anything about Real Madrid's basketball or women's teams." },
  { file: "morocco", name: "أخبار المغرب", at: 18, lang: "ar",
    news: search("المغرب when:1d", AR_MA),
    brief: "the most important news about Morocco of the last day" }
];

const MODELS = [process.env.GEMINI_MODEL || "gemini-flash-latest", "gemini-flash-lite-latest"];
const MAX_ARTICLES = 30;     // headlines sent to the model per report
const MIN_NEW = 3;           // fewer new articles than this: no report this time
const KEEP_REPORTS = 30;     // per topic
const KEEP_SEEN = 3000;
const DIR = new URL("../reports/", import.meta.url);
const STATE = new URL("reports.json", DIR);

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const DRY = args.includes("--dry-run");
const want = opt("--topic") || process.env.TOPIC || "due";

const state = await readFile(STATE, "utf8").then(JSON.parse).catch(() => ({ reports: [], seen: [] }));
const seen = new Set(state.seen);

const local = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit",
  day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map(p => [p.type, p.value]));
const now = local(new Date()), today = `${now.year}-${now.month}-${now.day}`;
const doneToday = (t) => state.reports.some(r => {
  if (r.topic !== t.file) return false;
  if (r.day) return r.day === today;
  const l = local(new Date(r.date));
  return `${l.year}-${l.month}-${l.day}` === today;
});
const run = args.includes("--feeds-only") ? []   // only rewrite the feeds (e.g. after changing SITE_URL)
  : want === "all" ? TOPICS
  : want === "due" ? TOPICS.filter(t => +now.hour >= t.at && !doneToday(t))
  : TOPICS.filter(t => t.file === want);
if (want !== "due" && !run.length && !args.includes("--feeds-only")) { console.error(`No topic "${want}". Topics: ${TOPICS.map(t => t.file).join(", ")}`); process.exit(1); }
console.log(`${today} ${now.hour}:00 Morocco: ${run.length ? run.map(t => t.file).join(", ") : "nothing due"}`);

for (const topic of run) {
  try {
    const xmls = opt("--news") ? [[await readFile(opt("--news"), "utf8"), ""]] : await getAllNews([].concat(topic.news));
    const last = state.reports.find(r => r.topic === topic.file);
    const since = last ? Date.parse(last.date) - 3600e3 : Date.now() - 26 * 3600e3;
    const fresh = xmls.flatMap(([xml, url]) => parseNews(xml, url))
      .filter(a => !(topic.exclude && topic.exclude.test(a.title)))
      .filter(a => !seen.has(a.link) && !seen.has(a.title) && (!a.date || a.date > since))
      .sort((a, b) => b.date - a.date)
      .slice(0, MAX_ARTICLES);
    if (fresh.length < MIN_NEW) { console.log(`${topic.file}: ${fresh.length} new articles, no report`); continue; }

    const report = DRY ? fakeReport(fresh) : await writeReport(topic, fresh);
    for (const a of fresh) { seen.add(a.link); seen.add(a.title); }
    if (!report || report.skip || !report.points?.length) { console.log(`${topic.file}: nothing worth reporting`); continue; }

    const date = new Date().toISOString();
    const first = fresh[(report.points[0].sources || [1])[0] - 1] || fresh[0];
    state.reports.unshift({ id: `${topic.file}-${date}`, topic: topic.file, date, day: today,
      title: report.title || topic.name, link: first.link, html: toHtml(topic, report, fresh) });
    console.log(`${topic.file}: "${report.title}" from ${fresh.length} articles`);
  } catch (e) {
    console.error(`${topic.file}: ${e.message}`);
    process.exitCode = 1;
  }
}

state.reports = TOPICS.flatMap(t => state.reports.filter(r => r.topic === t.file).slice(0, KEEP_REPORTS))
  .sort((a, b) => b.date.localeCompare(a.date));
state.seen = [...seen].slice(-KEEP_SEEN);
if (DRY) { for (const t of run) console.log(feedXml(t)); process.exit(); }
await mkdir(DIR, { recursive: true });
await writeFile(STATE, JSON.stringify(state, null, 1) + "\n");
for (const t of TOPICS) await writeFile(new URL(t.file + ".xml", DIR), feedXml(t));

// --- Google News ---

function search(q, edition) { return "https://news.google.com/rss/search?" + new URLSearchParams({ q, ...edition }); }

// Every source at once; a source that fails twice is left out, and only all of them failing stops the report.
async function getAllNews(urls) {
  const got = await Promise.all(urls.map(async url => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; BTFeederReports/1.0)" }, signal: AbortSignal.timeout(20000) });
        if (res.ok) return [await res.text(), url];
        throw new Error("answered " + res.status);
      } catch (e) {
        if (attempt >= 1) { console.error(`  ${new URL(url).host}: ${e.name === "TimeoutError" ? "no answer" : e.message}`); return null; }
        await new Promise(r => setTimeout(r, 30000));   // 429 / busy: wait, then once more
      }
    }
  }));
  if (!got.some(Boolean)) throw new Error("no news source answered");
  return got.filter(Boolean);
}

function parseNews(xml, url) {
  const channel = (xml.match(/<channel>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || "";
  const outlet = OUTLETS[url && new URL(url).host] || decode(channel).replace(/\s*[-–|:].*$/, "").trim();
  const tag = (s, name) => {
    const m = s.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
    return m ? decode(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "")).trim() : "";
  };
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const source = tag(it, "source") || outlet;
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
  const prompt = `Write a short, focused news briefing: ${topic.brief}.
Use ONLY these headlines (newest first). Do not add facts that aren't in them.

${list}

Rules:
- 3 to 5 points, the most important news first. Each point is one plain sentence of at most 25 words.
- Merge headlines about the same story into one point; list every headline it used in "sources".
- Skip clickbait, opinion pieces, minor or repeated stories, and anything that says nothing new.
- Mark rumours and unconfirmed claims as such ("reportedly").
- "title": the main story itself as a headline, at most 10 words (never a generic label like "News briefing"). "summary": one sentence on the big picture.
${topic.rules ? `- ${topic.rules}\n` : ""}${topic.lang === "ar" ? "- Write the title, summary and points in Modern Standard Arabic.\n" : ""}- If nothing here is real news, answer {"skip": true}.

Answer as JSON: {"title": string, "summary": string, "points": [{"text": string, "sources": [number]}]}`;

  let lastError;
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.3 }
          }),
          signal: AbortSignal.timeout(180000)
        });
      } catch (e) {   // timed out or network trouble: try again, then the next model
        lastError = new Error(`${model}: ${e.name === "TimeoutError" ? "no answer in 3 minutes" : e.message}`);
        console.error(lastError.message);
        continue;
      }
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

function toHtml(topic, report, articles) {
  const ar = topic.lang === "ar";
  const links = (nums) => [...new Set(nums || [])]
    .map(n => articles[n - 1]).filter(Boolean)
    .filter((a, i, all) => all.findIndex(b => b.source === a.source) === i)   // each source once
    .map(a => `<a href="${esc(a.link)}">${esc(a.source || "source")}</a>`).join(ar ? "، " : ", ");
  const body = (report.summary ? `<p>${esc(report.summary)}</p>` : "") +
    "<ul>" + report.points.map(p => {
      const l = links(p.sources);
      return `<li>${esc(p.text)}${l ? ` <small>(${l})</small>` : ""}</li>`;
    }).join("") + "</ul>" +
    `<p><small>${ar ? "كتبه الذكاء الاصطناعي من عناوين الأخبار. راجع المصادر للتفاصيل."
      : "Written by AI from news headlines. Check the sources for details."}</small></p>`;
  return ar ? `<div dir="rtl" lang="ar">${body}</div>` : body;
}

function feedXml(topic) {
  const site = (process.env.SITE_URL || "").replace(/\/$/, "");
  const self = site ? `${site}/reports/${topic.file}.xml` : "https://news.google.com/";
  const cdata = (s) => "<![CDATA[" + s.replace(/]]>/g, "]]]]><![CDATA[>") + "]]>";
  const items = state.reports.filter(r => r.topic === topic.file);
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>${esc(topic.name)}</title>
<link>${esc(self)}</link>
<description>${esc(topic.name)}: a short AI-written report each day</description>
<language>${topic.lang || "en"}</language>
${site ? `<image><url>${esc(site)}/icons/icon-192.png</url><title>${esc(topic.name)}</title><link>${esc(site)}</link></image>\n` : ""}${items.map(r => `<item>
<title>${esc(r.title)}</title>
<link>${esc(r.link)}</link>
<guid isPermaLink="false">${esc(r.id)}</guid>
<pubDate>${new Date(r.date).toUTCString()}</pubDate>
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
