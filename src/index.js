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
  minDivine: Number(process.env.MIN_DIVINE) || 1,       // only alert on sales worth >= this many divine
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

// One page of the account's listings worth >= minDivine (server-side filtered,
// normalized across currencies), optionally capped at maxDiv. Sorted desc.
async function searchPage(maxDiv) {
  const price = { min: cfg.minDivine, option: "divine" };
  if (maxDiv != null) price.max = maxDiv;
  const body = {
    query: { status: { option: "any" }, filters: { trade_filters: { filters: { account: { input: cfg.account }, price } } } },
    sort: { price: "desc" },
  };
  const data = await req(`${BASE}/search/${encodeURIComponent(cfg.league)}`, {
    method: "POST", headers: headers(true), body: JSON.stringify(body),
  });
  return { queryId: data.id, ids: Array.isArray(data.result) ? data.result : [], total: data.total ?? null };
}

// Page through ALL listings >= minDivine (each query caps at 100) by narrowing the
// max price each round. Fetches details for any new ids. Returns the full id set.
async function collectListings() {
  const current = new Set();
  let maxDiv = null, total = null;
  for (let round = 0; round < 12; round++) { // hard cap ~1200 listings
    const page = await searchPage(maxDiv);
    if (total == null) total = page.total;
    if (!page.ids.length) break;
    const newIds = page.ids.filter((id) => !known.has(id));
    const fresh = newIds.length ? await fetchDetails(newIds, page.queryId) : [];
    for (const d of fresh) known.set(d.id, d);
    let added = 0;
    for (const id of page.ids) if (!current.has(id)) { current.add(id); added++; }
    if (page.ids.length < 100) break; // last page
    const vals = page.ids.map((id) => valueInDivine(known.get(id)?.amount, known.get(id)?.currency)).filter((v) => v != null);
    const pageMin = vals.length ? Math.min(...vals) : null;
    if (pageMin == null || (maxDiv != null && pageMin >= maxDiv && added === 0)) break; // no progress
    maxDiv = pageMin;
    await sleep(700);
  }
  return { current, total };
}

// Resolve listing hash-ids → { id, key, name, amount, currency, price } (10/req, throttled).
async function fetchDetails(ids, queryId) {
  const out = [];
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    const data = await req(`${BASE}/fetch/${chunk.join(",")}?query=${queryId}`, { headers: headers(false) });
    for (const r of data?.result || []) {
      if (!r) continue;
      const name = [r.item?.name, r.item?.typeLine || r.item?.baseType].filter(Boolean).join(" ").trim() || "item";
      const p = r.listing?.price;
      out.push({
        id: r.id, key: name, name,
        amount: p?.amount ?? null, currency: p?.currency ?? null,
        price: p ? `${p.amount} ${p.currency}` : "unpriced",
      });
    }
    if (i + 10 < ids.length) await sleep(700); // keep under ~2 req/s
  }
  return out;
}

// ---- exchange rates from poe2scout: currency token -> value in exalted ----
const RATES = { map: new Map(), at: 0 };
async function loadRates() {
  if (cfg.game !== "poe2") return;                       // poe2scout is PoE2-only; PoE1 would need poe.ninja
  if (RATES.map.size && Date.now() - RATES.at < 3600_000) return; // refresh hourly
  const realm = "poe2";
  const L = encodeURIComponent(cfg.league);
  const h = { headers: { Accept: "application/json", "User-Agent": UA } };
  try {
    const cats = await req(`https://poe2scout.com/api/${realm}/Leagues/${L}/Items/Categories`, h);
    const ids = (cats?.CurrencyCategories || []).map((c) => c.ApiId).filter(Boolean);
    const m = new Map([["exalted", 1], ["ex", 1]]);
    for (const cat of ids) {
      const res = await req(`https://poe2scout.com/api/${realm}/Leagues/${L}/Currencies/ByCategory?Category=${encodeURIComponent(cat)}&PerPage=250&ReferenceCurrency=exalted`, h);
      for (const it of res?.Items || []) {
        const price = Number(it.CurrentPrice);
        if (!isFinite(price)) continue;
        if (it.ApiId) m.set(String(it.ApiId).toLowerCase(), price);
        const n = String(it.Text || it.Name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (n) { m.set(n, price); m.set(n.split(" ")[0], price); } // "divine orb" -> also "divine"
      }
      await sleep(350);
    }
    if (m.size > 2) { RATES.map = m; RATES.at = Date.now(); console.log(`rates: ${m.size} keys, 1 divine = ${m.get("divine")} ex`); }
  } catch (e) { console.warn("rate load failed:", e.message); }
}

// Convert a listing price to divine equivalent. null = couldn't determine.
function valueInDivine(amount, currency) {
  if (amount == null || !currency) return null;
  const id = String(currency).toLowerCase();
  if (id === "divine" || id === "div") return amount;
  const divEx = RATES.map.get("divine");
  if (!divEx) return null;
  const curEx = id === "exalted" || id === "ex" ? 1 : RATES.map.get(id);
  if (curEx == null) return null;
  return (amount * curEx) / divEx;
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

const known = new Map();  // listing id -> { name, amount, currency, price }
const misses = new Map(); // listing id -> consecutive polls it's been gone AND name-absent
let baseline = true;      // first cycle just records the current market — no alerts
const CONFIRM_POLLS = 2;  // an item must be gone this many polls before we call it sold

async function cycle() {
  await loadRates(); // keep exchange rates fresh (hourly)
  const { current, total } = await collectListings(); // full ≥minDivine set; details merged into `known`

  // Names currently listed under ANY id — re-indexing changes a listing's id, so if
  // the item's name is still present it wasn't sold, just re-indexed/repriced.
  const currentNames = new Set([...current].map((id) => known.get(id)?.name).filter(Boolean));
  for (const id of current) misses.delete(id); // present again → reset its miss counter

  let alerts = 0, churn = 0, pending = 0, below = 0;
  for (const id of [...known.keys()]) {
    if (current.has(id)) continue;                       // still listed under this id
    const info = known.get(id);
    if (!info) { known.delete(id); continue; }
    if (currentNames.has(info.name)) {                   // same item still listed elsewhere → re-index/reprice
      known.delete(id); misses.delete(id); churn++; continue;
    }
    const m = (misses.get(id) || 0) + 1;
    if (m < CONFIRM_POLLS) { misses.set(id, m); pending++; continue; } // wait a poll — could be re-index lag
    known.delete(id); misses.delete(id);                 // confirmed gone
    if (baseline) continue;
    const div = valueInDivine(info.amount, info.currency);
    if (div == null || div < cfg.minDivine) { below++; continue; }
    await notify(`💰 <b>Sold / left market</b>\n${escapeHtml(info.name)} — ${escapeHtml(info.price)} (~${div.toFixed(2)} div)`);
    alerts++;
  }
  console.log(`[${new Date().toISOString()}] tracked=${current.size}/${total ?? "?"} alerts=${alerts} churn=${churn} pending=${pending} below=${below}${baseline ? " (baseline)" : ""}`);
  baseline = false;
}

async function main() {
  console.log(`poe-sale-watcher: ${cfg.game} / ${cfg.league} / ${cfg.account} — polling every ${cfg.pollSeconds}s`);
  await notify(`👀 Sale watcher online for <b>${escapeHtml(cfg.account)}</b> (${cfg.game}, ${escapeHtml(cfg.league)}). Alerting on sales ≥ ${cfg.minDivine} div.`, true);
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
