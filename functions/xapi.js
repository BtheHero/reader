// Cloudflare Pages Function at /xapi: reads X accounts' posts the way x.com itself does, signed in with the
// person's own X session cookies (auth_token and ct0, from a browser where they're logged in to X). BT Feeder
// uses it before the Nitter servers when those cookies are set in Settings. Nothing is kept.
//
// POST { "auth": "<auth_token>", "ct0": "<ct0>", "users": [{ "handle": "NASA", "id": "11348282" | "" }, …] }
//  -> application/x-ndjson, one line per user as soon as it's in:
//     { "i": 0, "ok": true, "id": "11348282", "body": <X's timeline answer, passed on as it is> }
//     { "i": 1, "ok": false, "status": 429, "error": "…" }
//  plus a last line { "done": true, "ct0": "<new ct0 if X rotated it>", "limit": { "remaining", "reset" } }
// With "what": "profile", each account's profile (bio, counts, banner…) instead of its posts: "body" is X's user object.
//
// X's answers are passed on without being parsed here (the browser does that), so a call stays well inside the
// free plan's CPU time. The ids of X's internal requests change every few weeks: they're read from x.com's own
// script (kept for six hours), with the last known ones as a fallback.

const MAX_USERS = 20;     // each costs one or two requests to X; the free plan allows 50 per call
const PARALLEL = 3;       // accounts read at the same time
const TIMEOUT_MS = 10000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// x.com's public web app token (the same for everyone; it identifies the web app, not a person)
const BEARER = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
const FALLBACK = {
  UserByScreenName: { id: "xmU6X_CKVnQ5lSrCbAmJsg", features: [] },
  UserTweets: { id: "V7H0Ap3_Hh2FyS75OCDO3Q", features: [] }
};
// Features x.com sends with these requests (X refuses a request that leaves one out). Used when its script
// can't be read; whatever X says is missing is added and the request tried again.
const BASE_FEATURES = ["rweb_video_screen_enabled", "profile_label_improvements_pcf_label_in_post_enabled", "rweb_tipjar_consumption_enabled",
  "verified_phone_label_enabled", "creator_subscriptions_tweet_preview_api_enabled", "responsive_web_graphql_timeline_navigation_enabled",
  "responsive_web_graphql_skip_user_profile_image_extensions_enabled", "premium_content_api_read_enabled", "communities_web_enable_tweet_community_results_fetch",
  "c9s_tweet_anatomy_moderator_badge_enabled", "articles_preview_enabled", "responsive_web_edit_tweet_api_enabled",
  "graphql_is_translatable_rweb_tweet_is_translatable_enabled", "view_counts_everywhere_api_enabled", "longform_notetweets_consumption_enabled",
  "responsive_web_twitter_article_tweet_consumption_enabled", "tweet_awards_web_tipping_enabled", "creator_subscriptions_quote_tweet_preview_enabled",
  "freedom_of_speech_not_reach_fetch_enabled", "standardized_nudges_misinfo", "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled",
  "longform_notetweets_rich_text_read_enabled", "longform_notetweets_inline_media_enabled", "responsive_web_enhance_cards_enabled",
  "hidden_profile_subscriptions_enabled", "subscriptions_verification_info_is_identity_verified_enabled", "subscriptions_verification_info_verified_since_enabled",
  "highlights_tweets_tab_ui_enabled", "responsive_web_twitter_article_notes_tab_enabled", "subscriptions_feature_can_gift_premium"];
// Left off: they only add things BT Feeder doesn't show
const OFF = /grok|jetfuel|enhance_cards|tipjar|tipping|gift_premium/;

let ops = null;   // { at, bearer, UserByScreenName: { id, features }, UserTweets: { id, features } } (this server, for a while)

export async function onRequestPost({ request, waitUntil }) {
  const origin = request.headers.get("Origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ ok: false, error: "Forbidden" }, 403);

  let auth, ct0, users, what;
  try { ({ auth, ct0, users, what } = await request.json()); } catch (e) { return json({ ok: false, error: "Expected JSON" }, 400); }
  auth = String(auth || "").trim(); ct0 = String(ct0 || "").trim();
  if (!/^[0-9a-f]{20,64}$/i.test(auth)) return json({ ok: false, error: "That doesn't look like an auth_token cookie (letters a–f and digits)" }, 400);
  if (!/^[0-9a-f]{20,200}$/i.test(ct0)) return json({ ok: false, error: "That doesn't look like a ct0 cookie (letters a–f and digits)" }, 400);
  if (!Array.isArray(users) || !users.length) return json({ ok: false, error: "No accounts" }, 400);
  if (users.length > MAX_USERS) return json({ ok: false, error: "At most " + MAX_USERS + " accounts per call" }, 400);
  users = users.map(u => ({ handle: String(u && u.handle || ""), id: /^\d{1,25}$/.test(String(u && u.id || "")) ? String(u.id) : "" }));
  if (users.some(u => !/^[A-Za-z0-9_]{1,15}$/.test(u.handle))) return json({ ok: false, error: "Bad account name" }, 400);

  const session = { auth, ct0, limit: null };
  const { readable, writable } = new TransformStream();
  const out = writable.getWriter(), enc = new TextEncoder();
  const line = (s) => out.write(enc.encode(s + "\n"));
  const work = (async () => {
    try {
      await loadOps(waitUntil);
      // A few accounts at a time (PARALLEL), so a refresh is quick without X seeing a big burst from one session
      let next = 0, stop = null;
      const worker = async () => {
        while (next < users.length) {
          const i = next++;
          // The session itself was refused, or X wants a pause: the rest would fail the same way
          if (stop) { await line(JSON.stringify({ i, ok: false, status: stop.status, error: stop.error })); continue; }
          const r = await (what === "profile" ? readProfile : readUser)(users[i], session);
          if (r.ok) await line('{"i":' + i + ',"ok":true,"id":' + JSON.stringify(r.id) + ',"body":' + r.body + "}");
          else {
            await line(JSON.stringify({ i, ok: false, status: r.status, error: r.error }));
            if (!stop && (r.status === 401 || r.status === 403 || r.status === 429)) stop = r;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, users.length) }, worker));
    } catch (e) {
      await line(JSON.stringify({ fatal: true, error: String(e && e.message || e) }));
    }
    await line(JSON.stringify({ done: true, ct0: session.ct0 !== ct0 ? session.ct0 : "", limit: session.limit }));
    await out.close();
  })();
  waitUntil(work);
  return new Response(readable, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}

// An account by its name -> X's user object (its id, and all its profile shows)
async function findUser(u, s) {
  const r = await gql("UserByScreenName", { screen_name: u.handle }, s, { withAuxiliaryUserLabels: false });
  if (!r.ok) return r;
  let d;
  try { d = JSON.parse(r.text); } catch (e) { return { ok: false, status: 502, error: "X sent something unexpected" }; }
  const user = d && d.data && d.data.user && d.data.user.result;
  if (!user || !user.rest_id) return { ok: false, status: 404, error: user && user.__typename === "UserUnavailable" ? "This account is suspended or unavailable" : "No such account on X" };
  return { ok: true, user };
}

async function readProfile(u, s) {
  const r = await findUser(u, s);
  return r.ok ? { ok: true, id: r.user.rest_id, body: JSON.stringify(r.user) } : r;
}

async function readUser(u, s) {
  let id = u.id;
  if (!id) {
    const found = await findUser(u, s);
    if (!found.ok) return found;
    id = found.user.rest_id;
  }
  const r = await gql("UserTweets", { userId: id, count: 20, includePromotedContent: false, withQuickPromoteEligibilityTweetFields: false, withVoice: true, withV2Timeline: true }, s, { withArticlePlainText: false });
  if (!r.ok) return r;
  if (!/^\s*\{/.test(r.text)) return { ok: false, status: 502, error: "X sent something unexpected" };
  return { ok: true, id, body: r.text };
}

// One of x.com's internal requests, signed in as the person. A stale request id is looked up again once;
// features X says are missing are added and the request tried again.
async function gql(name, variables, s, fieldToggles) {
  let extra = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const op = ops[name];
    const features = {};
    for (const f of new Set([...(op.features.length ? op.features : BASE_FEATURES), ...extra])) features[f] = !OFF.test(f);
    const url = "https://x.com/i/api/graphql/" + op.id + "/" + name + "?" + new URLSearchParams({
      variables: JSON.stringify(variables), features: JSON.stringify(features), fieldToggles: JSON.stringify(fieldToggles || {})
    });
    let res;
    try {
      res = await fetch(url, { headers: headers(s), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      return { ok: false, status: 0, error: e && e.name === "TimeoutError" ? "X didn't answer" : "Couldn't reach X" };
    }
    // X may hand out a new ct0; carry on with it (and tell BT Feeder)
    const fresh = /(?:^|[,\s])ct0=([0-9a-f]+)/i.exec(res.headers.get("Set-Cookie") || "");
    if (fresh) s.ct0 = fresh[1];
    const rem = res.headers.get("x-rate-limit-remaining"), reset = res.headers.get("x-rate-limit-reset");
    if (rem != null && name === "UserTweets") s.limit = { remaining: +rem, reset: +reset * 1000 };
    const text = await res.text();
    if (res.status === 404 && attempt === 0 && !ops.fresh) { await loadOps(null, true); continue; }
    if (res.status === 400) {
      const missing = /features cannot be null:\s*([\w,\s]+)/i.exec(text);
      if (missing && attempt < 2) { extra = extra.concat(missing[1].split(/[,\s]+/).filter(Boolean)); continue; }
    }
    if (res.status === 401) return { ok: false, status: 401, error: "X didn't accept the cookies (signed out? copy them again)" };
    if (res.status === 403) return { ok: false, status: 403, error: "X refused the request (" + xError(text, "the account may be locked: open x.com in that browser") + ")" };
    if (res.status === 429) return { ok: false, status: 429, error: "X's limit for this account is reached for now" + (reset ? "; it resets at " + new Date(+reset * 1000).toISOString().slice(11, 16) + " UTC" : "") };
    if (!res.ok) return { ok: false, status: res.status, error: "X answered " + res.status + " (" + xError(text, "no details") + ")" };
    // A 200 from GraphQL can still be a failure: errors, and nothing to read
    if (/"code"\s*:\s*326\b/.test(text)) return { ok: false, status: 403, error: "X has locked this X account: sign in at x.com in that browser to unlock it, then copy its cookies again" };
    if (/"errors"\s*:/.test(text) && !/"instructions"\s*:|"rest_id"\s*:/.test(text)) return { ok: false, status: 502, error: "X: " + xError(text, "error") };
    return { ok: true, text };
  }
  return { ok: false, status: 502, error: "X kept refusing the request" };
}

function xError(text, fallback) {
  try { const d = JSON.parse(text); const e = d.errors && d.errors[0]; return e ? String(e.message).slice(0, 160) : fallback; } catch (e) { return fallback; }
}

function headers(s) {
  return {
    "Authorization": "Bearer " + ((ops && ops.bearer) || BEARER),
    "Cookie": "auth_token=" + s.auth + "; ct0=" + s.ct0,
    "X-Csrf-Token": s.ct0,
    "X-Twitter-Auth-Type": "OAuth2Session",
    "X-Twitter-Active-User": "yes",
    "X-Twitter-Client-Language": "en",
    "User-Agent": UA,
    "Referer": "https://x.com/",
    "Origin": "https://x.com",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9"
  };
}

// The current ids of x.com's requests, read from its own script; kept six hours (in memory and Cloudflare's cache)
async function loadOps(waitUntil, force) {
  if (!force && ops && Date.now() - ops.at < 6 * 3600000) return;
  const cache = caches.default, key = new Request("https://xapi.cache.internal/ops-v1");
  if (!force) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) { try { ops = { ...(await hit.json()), fresh: false }; return; } catch (e) { /* read them again */ } }
  }
  const found = { at: Date.now(), bearer: BEARER, UserByScreenName: FALLBACK.UserByScreenName, UserTweets: FALLBACK.UserTweets, fresh: true };
  try {
    const home = await (await fetch("https://x.com/", { headers: { "User-Agent": UA, "Accept": "text/html" }, signal: AbortSignal.timeout(TIMEOUT_MS) })).text();
    const main = /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/main\.[\w.]+\.js/.exec(home);
    if (main) {
      const js = await (await fetch(main[0], { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })).text();
      const bearer = /"(AAAAAAAAAAAAAAAAAAAAA[\w%]{40,})"/.exec(js);
      if (bearer) found.bearer = bearer[1];
      for (const name of ["UserByScreenName", "UserTweets"]) {
        const at = js.indexOf('operationName:"' + name + '"');
        if (at < 0) continue;
        const before = js.slice(Math.max(0, at - 80), at);
        const id = /queryId:"([\w-]+)",\s*$/.exec(before);
        const after = js.slice(at, at + 4000);
        const fs = /featureSwitches:\[([^\]]*)\]/.exec(after);
        if (id) found[name] = { id: id[1], features: fs ? [...fs[1].matchAll(/"(\w+)"/g)].map(m => m[1]) : [] };
      }
    }
  } catch (e) { /* the fallback ids */ }
  ops = found;
  const save = cache.put(key, new Response(JSON.stringify(found), { headers: { "Cache-Control": "max-age=21600" } })).catch(() => {});
  if (waitUntil) waitUntil(save);
}

export function onRequest() {
  return json({ ok: false, error: "Use POST" }, 405);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
