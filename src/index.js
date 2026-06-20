// poe-sale-watcher — polls your Path of Exile trade listings and pings Telegram
// when one disappears (sold or pulled from the market).
//
// PoE has no official "your item sold" event, so a listing that vanishes between
// polls is INFERRED as a sale. Reprices/moves (same item reappears with a new id)
// are de-duped so they don't fire a false "sold" alert.
//
// Uses only Node's built-in fetch — no dependencies.
import { setTimeout as sleep } from "node:timers/promises";

const cfg = {
  game: (process.env.GAME || "poe1").toLowerCase(),     // "poe1" | "poe2"
  league: process.env.LEAGUE || "Standard",
  account: process.env.ACCOUNT || "",                   // exact account name, e.g. YourName#1234
  poesessid: process.env.POESESSID || "",               // optional cookie — improves reliability vs Cloudflare
  tgToken: process.env.TELEGRAM_TOKEN || "",
  tgChat: (process.env.TELEGRAM_CHAT_ID || "").replace(/[^\d-]/g, ""), // tolerate a pasted "Id: 123" prefix
  pollSeconds: Math.max(60, Number(process.env.POLL_SECONDS) || 180),
  contact: process.env.CONTACT || "poe-sale-watcher",   // goes in the User-Agent (GGG asks for one)
  dryRun: process.env.DRY_RUN === "true",
};

// PoE1 → /api/trade, PoE2 → /api/trade2
const BASE = `https://www.pathofexile.com/api/${cfg.game === "poe2" ? "trade2" : "trade"}`;
const UA = `Mozilla/5.0 (poe-sale-watcher; contact: ${cfg.contact})`;

function must(name, val) { if (!val) { console.error(`Missing required env: ${name}`); process.exit(1); } }
must("ACCOUNT", cfg.account);
must("TELEGRAM_TOKEN", cfg.tgToken);
must("TELEGRAM_CHAT_ID", cfg.tgChat);

function headers(json) {
  const h = { "User-Agent": UA, Accept: "application/json" };
  if (json) h["Content-Type"] = "application/json";
  if (cfg.poesessid) h.Cookie = `POESESSID=${cfg.poesessid}`;
  return h;
}

// Fetch with 429 back-off (GGG rate-limits the trade API hard).
async function req(url, opts = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(url, opts);
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after")) || 30;
      console.warn(`429 rate-limited; waiting ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  throw new Error("still rate-limited after retries");
}

// All of this account's current listings → { queryId, ids[] }.
async function searchListings() {
  // Sort most-valuable-first: the trade API returns at most 100 results, so if you
  // have >100 listings we watch your top 100 by price (the ones worth alerting on)
  // and avoid cheap listings churning in/out of the window and faking "sold" alerts.
  const body = {
    query: { status: { option: "any" }, filters: { trade_filters: { filters: { account: { input: cfg.account } } } } },
    sort: { price: "desc" },
  };
  const data = await req(`${BASE}/search/${encodeURIComponent(cfg.league)}`, {
    method: "POST", headers: headers(true), body: JSON.stringify(body),
  });
  return { queryId: data.id, ids: Array.isArray(data.result) ? data.result : [] };
}

// Resolve listing hash-ids → { id, key, name, price } (10 per request, throttled).
async function fetchDetails(ids, queryId) {
  const out = [];
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    const data = await req(`${BASE}/fetch/${chunk.join(",")}?query=${queryId}`, { headers: headers(false) });
    for (const r of data?.result || []) {
      if (!r) continue;
      const name = [r.item?.name, r.item?.typeLine || r.item?.baseType].filter(Boolean).join(" ").trim() || "item";
      const p = r.listing?.price;
      out.push({ id: r.id, key: name, name, price: p ? `${p.amount} ${p.currency}` : "unpriced" });
    }
    if (i + 10 < ids.length) await sleep(700); // keep under ~2 req/s
  }
  return out;
}

async function notify(text, force = false) {
  if (cfg.dryRun && !force) { console.log(`[dry-run] ${text}`); return; }
  try {
    await req(`https://api.telegram.org/bot${cfg.tgToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.tgChat, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
  } catch (e) { console.error("Telegram send failed:", e.message); }
}

const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

const known = new Map(); // listing id -> { name, price, key }
let baseline = true;      // first cycle just records the current market — no alerts

async function cycle() {
  const { queryId, ids } = await searchListings();
  const current = new Set(ids);
  const newIds = ids.filter((id) => !known.has(id));
  const fresh = newIds.length ? await fetchDetails(newIds, queryId) : [];
  const newKeys = new Set(fresh.map((d) => d.key));
  for (const d of fresh) known.set(d.id, d);

  const gone = [...known.keys()].filter((id) => !current.has(id));
  let alerts = 0;
  for (const id of gone) {
    const info = known.get(id);
    known.delete(id);
    if (!info || newKeys.has(info.key)) continue; // reappeared as a new id → reprice/move, not a sale
    if (!baseline) { await notify(`💰 <b>Sold / left market</b>\n${escapeHtml(info.name)} — ${escapeHtml(info.price)}`); alerts++; }
  }
  console.log(`[${new Date().toISOString()}] listings=${ids.length} new=${fresh.length} gone=${gone.length} alerts=${alerts}${baseline ? " (baseline)" : ""}`);
  baseline = false;
}

async function main() {
  console.log(`poe-sale-watcher: ${cfg.game} / ${cfg.league} / ${cfg.account} — polling every ${cfg.pollSeconds}s`);
  await notify(`👀 Sale watcher online for <b>${escapeHtml(cfg.account)}</b> (${cfg.game}, ${escapeHtml(cfg.league)}).`, true);
  if (process.env.ONCE === "true") { // single baseline cycle for testing, then exit
    try { await cycle(); } catch (e) { console.error("cycle error:", e.message); }
    return;
  }
  for (;;) {
    try { await cycle(); } catch (e) { console.error("cycle error:", e.message); }
    await sleep(cfg.pollSeconds * 1000);
  }
}
main();
