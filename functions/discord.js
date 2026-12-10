// Cloudflare Pages Function at /discord: reads the Discord channels that a feed bot (ReadyBot or similar) posts
// X posts into, with the person's own Discord bot, so BT Feeder can take an X account's posts from there when
// no Nitter server is working. It only passes requests on with the person's own bot token; nothing is kept.
//
// POST { "token": "MTI…", "channels": [{ "id": "123…", "after": "456…" }, …] }
//  -> { "ok": true, "bot": "name", "channels": [{ "id", "ok", "name", "messages": [ … ] | "error" }, …] }
//
// Each channel is read newest first, a page of 100 messages at a time, until a message at or before "after"
// (the newest one read last time) or MAX_PAGES pages. Messages are cut down to what BT Feeder uses.

const API = "https://discord.com/api/v10";
const MAX_CHANNELS = 10;
const MAX_PAGES = 3;
const TIMEOUT_MS = 8000;

export async function onRequestPost({ request }) {
  const origin = request.headers.get("Origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ ok: false, error: "Forbidden" }, 403);

  let token, channels;
  try { ({ token, channels } = await request.json()); } catch (e) { return json({ ok: false, error: "Expected JSON" }, 400); }
  token = String(token || "").trim().replace(/^Bot\s+/i, "");
  if (!/^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(token)) return json({ ok: false, error: "That doesn't look like a Discord bot token" }, 400);
  if (!Array.isArray(channels) || !channels.length) return json({ ok: false, error: "No channels" }, 400);
  if (channels.length > MAX_CHANNELS) return json({ ok: false, error: "At most " + MAX_CHANNELS + " channels" }, 400);
  channels = channels.map(c => ({ id: String(c && c.id || ""), after: /^\d{15,22}$/.test(String(c && c.after || "")) ? String(c.after) : "" }));
  if (channels.some(c => !/^\d{15,22}$/.test(c.id))) return json({ ok: false, error: "Bad channel id" }, 400);

  const call = (path) => discord(path, token);
  const me = await call("/users/@me");
  if (!me.ok) return json({ ok: false, error: me.status === 401 ? "Discord didn't accept that bot token" : me.error }, me.status === 401 ? 401 : 502);

  const results = await Promise.all(channels.map(async (c) => {
    const info = await call("/channels/" + c.id);
    if (!info.ok) return { id: c.id, ok: false, error: info.status === 403 || info.status === 404 ? "The bot can't see this channel (add it to the server, with View Channel and Read Message History)" : info.error };
    const messages = [];
    let before = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await call("/channels/" + c.id + "/messages?limit=100" + (before ? "&before=" + before : ""));
      if (!r.ok) {
        if (!messages.length) return { id: c.id, ok: false, name: info.data.name, error: r.status === 403 ? "The bot can't read this channel's messages (it needs Read Message History)" : r.error };
        break;
      }
      const list = Array.isArray(r.data) ? r.data : [];
      let reached = false;
      for (const m of list) {
        if (c.after && BigInt(m.id) <= BigInt(c.after)) { reached = true; break; }
        messages.push(slim(m));
      }
      if (reached || list.length < 100 || !c.after) break;   // the first read takes one page
      before = list[list.length - 1].id;
    }
    return { id: c.id, ok: true, name: info.data.name, messages };
  }));
  return json({ ok: true, bot: me.data.username, channels: results });
}

// Only what BT Feeder reads from a message
function slim(m) {
  const pick = (o, keys) => o ? Object.fromEntries(keys.filter(k => o[k] != null).map(k => [k, o[k]])) : undefined;
  return {
    id: m.id,
    content: m.content || "",
    embeds: (m.embeds || []).map(e => ({
      type: e.type, url: e.url, title: e.title, description: e.description, timestamp: e.timestamp,
      author: pick(e.author, ["name", "url", "icon_url"]),
      image: pick(e.image, ["url", "proxy_url", "width", "height"]),
      thumbnail: pick(e.thumbnail, ["url", "proxy_url", "width", "height"]),
      video: pick(e.video, ["url", "proxy_url", "width", "height"]),
      fields: (e.fields || []).map(f => ({ name: f.name, value: f.value }))
    })),
    attachments: (m.attachments || []).map(a => ({ url: a.url, content_type: a.content_type || "", width: a.width, height: a.height }))
  };
}

async function discord(path, token) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(API + path, {
        headers: { "Authorization": "Bot " + token, "User-Agent": "DiscordBot (https://github.com/bthehero/reader, 1.0)" },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      const data = await res.json().catch(() => null);
      // Rate limited: wait once if Discord asks for a short pause
      if (res.status === 429 && attempt === 0 && data && data.retry_after <= 3) { await new Promise(r => setTimeout(r, data.retry_after * 1000 + 100)); continue; }
      if (!res.ok) return { ok: false, status: res.status, error: "Discord answered " + res.status + (data && data.message ? " (" + data.message + ")" : "") };
      return { ok: true, status: res.status, data };
    } catch (e) {
      return { ok: false, status: 0, error: e && e.name === "TimeoutError" ? "Discord didn't answer" : "Couldn't reach Discord" };
    }
  }
  return { ok: false, status: 429, error: "Discord is rate-limiting the bot; try again in a minute" };
}

export function onRequest() {
  return json({ ok: false, error: "Use POST" }, 405);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
