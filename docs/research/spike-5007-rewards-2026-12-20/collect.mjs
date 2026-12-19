// spike.5007 prospective Liquidity Rewards collector — public Polymarket data only, no orders.
// Usage: node collect.mjs select <outDir>            -> T0 universe, T0 books, selection.json
//        node collect.mjs run <outDir> <part> <maxMin> -> minute books + hourly rewards + part trades
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import path from 'node:path';

const CLOB = 'https://clob.polymarket.com';
const DATA = 'https://data-api.polymarket.com';
const WINDOW_MS = 24 * 3600 * 1000;
const N_A = 120, N_B = 80, MIN_LIFE_MS = 36 * 3600 * 1000;
const SPORTS = /^(sports|esports|nba|nfl|nhl|mlb|ncaa|ncaab|cbb|cfb|soccer|football|basketball|baseball|hockey|tennis|golf|cricket|ufc|mma|boxing|f1|formula 1|racing|nascar|cs2|counter-strike|league of legends|lol|dota 2|valorant|olympics|chess|epl|premier league|champions league|la liga|serie a|bundesliga|wnba|atp|wta)$/i;
const BAND = 0.10; // keep book levels within 10c of mid (max rewardsMaxSpread is 6.5c)

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, init, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (r.ok) return await r.json();
      last = new Error(`${r.status} ${url.slice(0, 120)}`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e; }
    await sleep(1000 * 2 ** i);
  }
  throw last;
}
const rate = m => (m.rewards?.rates || []).reduce((a, r) => a + (+r.rewards_daily_rate || 0), 0);
const isSports = m => (m.tags || []).some(t => SPORTS.test(String(t).trim()));

async function samplingMarkets() {
  const pages = []; let cur = '';
  for (let i = 0; i < 40; i++) {
    const j = await getJson(`${CLOB}/sampling-markets?next_cursor=${encodeURIComponent(cur)}`);
    pages.push({ at: Date.now(), cursor: cur, body: j });
    cur = j.next_cursor; if (!cur || cur === 'LTE=') return { pages, complete: true };
  }
  return { pages, complete: false };
}
async function books(tokenIds) {
  const out = [];
  for (let i = 0; i < tokenIds.length; i += 500) {
    const chunk = tokenIds.slice(i, i + 500).map(token_id => ({ token_id }));
    const res = await getJson(`${CLOB}/books`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chunk) });
    out.push(...res);
  }
  return out;
}
// Compact book: [asset, venueTs, [[p,s]..bids desc], [[p,s]..asks asc], tick, minOrder]
function compact(b) {
  const bids = b.bids.map(l => [+l.price, +l.size]).sort((x, y) => y[0] - x[0]);
  const asks = b.asks.map(l => [+l.price, +l.size]).sort((x, y) => x[0] - y[0]);
  const mid = bids.length && asks.length ? (bids[0][0] + asks[0][0]) / 2 : null;
  const keep = l => mid === null || Math.abs(l[0] - mid) <= BAND + 1e-9;
  return [b.asset_id, +b.timestamp, bids.filter(keep), asks.filter(keep), +b.tick_size, +b.min_order_size];
}
// ---- reward model (shared with analyze.mjs; frozen) ----
export function adjMid(bids, asks, minSize) {
  const bb = bids.find(l => l[1] >= minSize) || bids[0], ba = asks.find(l => l[1] >= minSize) || asks[0];
  return bb && ba ? (bb[0] + ba[0]) / 2 : null;
}
export function bookQ(bids, asks, mid, v) { // v in price units
  let q1 = 0, q2 = 0;
  for (const [p, s] of bids) { const d = mid - p; if (d >= 0 && d < v) q1 += s * ((v - d) / v) ** 2; }
  for (const [p, s] of asks) { const d = p - mid; if (d >= 0 && d < v) q2 += s * ((v - d) / v) ** 2; }
  return [q1, q2];
}
export function qmin(q1, q2, mid) {
  if (mid >= 0.10 && mid <= 0.90) return Math.max(Math.min(q1, q2), Math.max(q1, q2) / 3);
  return Math.min(q1, q2);
}
const tickFloor = (x, t) => Math.floor(x / t + 1e-9) * t, tickCeil = (x, t) => Math.ceil(x / t - 1e-9) * t;
export function ourQuotes(bids, asks, mid, v, frac, tick) {
  let bid = tickFloor(mid - frac * v, tick), ask = tickCeil(mid + frac * v, tick);
  if (asks.length) bid = Math.min(bid, asks[0][0] - tick);
  if (bids.length) ask = Math.max(ask, bids[0][0] + tick);
  return { bid: +bid.toFixed(6), ask: +ask.toFixed(6) };
}

async function select(out) {
  fs.mkdirSync(out, { recursive: true });
  const T0 = Date.now();
  const { pages, complete } = await samplingMarkets();
  if (!complete) throw new Error('sampling-markets pagination incomplete');
  fs.writeFileSync(path.join(out, 'universe-pages.json.gz'), zlib.gzipSync(JSON.stringify(pages)));
  const all = pages.flatMap(p => p.body.data);
  const U = all.filter(m => m.active && !m.closed && m.accepting_orders && m.tokens?.length === 2 && rate(m) > 0 &&
    m.rewards.max_spread >= 1 && m.rewards.min_size > 0 && !isSports(m) &&
    !(m.end_date_iso && Date.parse(m.end_date_iso) < T0 + MIN_LIFE_MS));
  const toks = U.map(m => m.tokens[0].token_id);
  const bk = await books(toks);
  const T0books = Date.now();
  const byTok = new Map(bk.map(b => [b.asset_id, compact(b)]));
  fs.writeFileSync(path.join(out, 'universe-books-t0.json.gz'), zlib.gzipSync(JSON.stringify({ at: T0books, books: [...byTok.values()] })));
  // ex-ante score at T0 (primary arm frac=0.5, conservative others), per $ capital
  const scored = [];
  for (const m of U) {
    const b = byTok.get(m.tokens[0].token_id); if (!b || !b[2].length || !b[3].length) continue;
    const [, , bids, asks, tick] = b; const v = m.rewards.max_spread / 100, minS = m.rewards.min_size;
    const mid = adjMid(bids, asks, minS); if (mid === null) continue;
    const S = Math.max(minS, 100);
    const q = ourQuotes(bids, asks, mid, v, 0.5, tick);
    const sb = mid - q.bid, sa = q.ask - mid;
    const o1 = sb < v ? S * ((v - sb) / v) ** 2 : 0, o2 = sa < v ? S * ((v - sa) / v) ** 2 : 0;
    const ours = qmin(o1, o2, mid); const [q1, q2] = bookQ(bids, asks, mid, v);
    const others = (q1 + q2) / 2; const cap = S * (q.bid + 1 - q.ask);
    const rDay = ours > 0 ? rate(m) * ours / (ours + others) : 0;
    scored.push({ cid: m.condition_id, score: cap > 0 ? rDay / cap : 0, rDay, cap });
  }
  scored.sort((a, b) => b.score - a.score || (a.cid < b.cid ? -1 : 1));
  const A = scored.slice(0, N_A).map(s => s.cid);
  const inA = new Set(A); const salt = new Date(T0).toISOString();
  const B = U.map(m => m.condition_id).filter(c => !inA.has(c))
    .map(c => [crypto.createHash('sha256').update(c + salt).digest('hex'), c]).sort().slice(0, N_B).map(x => x[1]);
  const meta = Object.fromEntries(U.filter(m => inA.has(m.condition_id) || B.includes(m.condition_id)).map(m => [m.condition_id, {
    q: m.question, slug: m.market_slug, tags: m.tags, end: m.end_date_iso, neg_risk: m.neg_risk, tick: m.minimum_tick_size,
    yes: m.tokens[0].token_id, no: m.tokens[1].token_id, outcomes: m.tokens.map(t => t.outcome), rewards: m.rewards, rate: rate(m) }]));
  const sel = { T0, T0iso: salt, T0books, Tend: T0 + WINDOW_MS, universe: { all: all.length, eligible: U.length, scored: scored.length },
    strata: { A, B }, exAnte: Object.fromEntries(scored.filter(s => inA.has(s.cid)).map(s => [s.cid, s])), meta };
  fs.writeFileSync(path.join(out, 'selection.json'), JSON.stringify(sel, null, 1));
  console.log(JSON.stringify({ T0: salt, all: all.length, eligible: U.length, scored: scored.length, A: A.length, B: B.length,
    topA: scored.slice(0, 5).map(s => [s.cid.slice(0, 10), s.rDay.toFixed(2), s.cap.toFixed(0)]) }));
}

async function trades(cid, sinceSec) {
  const rows = []; let cursor;
  for (let i = 0; i < 200; i++) {
    const u = new URL(`${DATA}/v2/trades`); u.searchParams.set('condition', cid); u.searchParams.set('taker_only', 'true');
    if (cursor) u.searchParams.set('cursor', cursor); else u.searchParams.set('limit', '1000');
    const j = await getJson(u.toString());
    for (const t of j.data) rows.push([t.timestamp, t.outcome_index, t.side, +t.price, +t.size, t.transaction_hash, t.proxy_wallet]);
    const oldest = j.data.length ? j.data[j.data.length - 1].timestamp : 0;
    if (!j.pagination?.has_more || oldest < sinceSec) return { rows: rows.filter(r => r[0] >= sinceSec), complete: true };
    cursor = j.pagination.next_cursor;
  }
  return { rows: rows.filter(r => r[0] >= sinceSec), complete: false };
}

async function run(out, part, maxMin) {
  const sel = JSON.parse(fs.readFileSync(path.join(out, 'selection.json')));
  const start = Date.now(); const stop = Math.min(sel.Tend, start + maxMin * 60000);
  if (start >= sel.Tend) { console.log('window already ended'); return; }
  const cids = [...sel.strata.A, ...sel.strata.B]; const toks = cids.map(c => sel.meta[c].yes);
  const gz = zlib.createGzip(); const fsw = fs.createWriteStream(path.join(out, `books-p${part}.jsonl.gz`)); gz.pipe(fsw);
  const rw = fs.createWriteStream(path.join(out, `rewards-p${part}.jsonl`));
  let nextSnap = Math.ceil(start / 60000) * 60000, lastRewards = 0, n = 0, fails = 0;
  while (nextSnap < stop) {
    await sleep(Math.max(0, nextSnap - Date.now()));
    if (Date.now() - lastRewards >= 3600000) {
      try { const { pages, complete } = await samplingMarkets(); const all = new Map(pages.flatMap(p => p.body.data).map(m => [m.condition_id, m]));
        rw.write(JSON.stringify({ at: Date.now(), complete, m: Object.fromEntries(cids.map(c => { const m = all.get(c); return [c, m ? { r: rate(m), v: m.rewards.max_spread, min: m.rewards.min_size, acc: m.accepting_orders, closed: m.closed } : null]; })) }) + '\n');
        lastRewards = Date.now(); } catch (e) { console.error('rewards fail', e.message); lastRewards = Date.now() - 3000000; }
    }
    const tReq = Date.now();
    try { const bk = await books(toks); gz.write(JSON.stringify({ t: nextSnap, req: tReq, resp: Date.now(), b: bk.map(compact) }) + '\n'); n++; }
    catch (e) { fails++; gz.write(JSON.stringify({ t: nextSnap, req: tReq, err: String(e.message) }) + '\n'); }
    nextSnap += 60000;
  }
  gz.end(); await new Promise(r => fsw.on('finish', r)); rw.end();
  const since = Math.floor(start / 1000) - 300; const tr = {}; let incomplete = 0;
  for (const c of cids) { try { const r = await trades(c, since); tr[c] = r.rows; if (!r.complete) incomplete++; } catch (e) { tr[c] = { err: e.message }; incomplete++; } }
  fs.writeFileSync(path.join(out, `trades-p${part}.json.gz`), zlib.gzipSync(JSON.stringify({ since, until: Math.floor(Date.now() / 1000), incomplete, tr })));
  console.log(JSON.stringify({ part, snaps: n, fails, incompleteTrades: incomplete, from: new Date(start).toISOString(), to: new Date().toISOString() }));
}

const isMain = import.meta.url === new URL('file://' + path.resolve(process.argv[1] || '')).href;
const [, , cmd, out, part, maxMin] = isMain ? process.argv : [];
if (!isMain) { /* imported */ }
else if (cmd === 'select') await select(out);
else if (cmd === 'run') await run(out, part, +maxMin);
else if (cmd) { console.error('usage'); process.exit(2); }
