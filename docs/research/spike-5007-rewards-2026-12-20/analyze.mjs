// spike.5007 analysis — frozen with protocol.md before the window. Public data only; modeled, not earned.
// Usage: node analyze.mjs <outDir> [--json out.json]
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { adjMid, bookQ, qmin, ourQuotes } from './collect.mjs';

const ARMS = [0.5, 0.25, 0.75]; // primary first; trials = 3
const COVER_MIN = 0.8, CAP_MULT = 2, MARKOUT_MS = 5 * 60000, JUMP = 0.03;
const dir = process.argv[2];
const sel = JSON.parse(fs.readFileSync(path.join(dir, 'selection.json')));
const files = fs.readdirSync(dir);
const snaps = new Map(); // t -> Map(asset -> compact)
for (const f of files.filter(f => /^books-p\d+\.jsonl\.gz$/.test(f)).sort()) {
  for (const line of zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString().split('\n')) {
    if (!line) continue; const r = JSON.parse(line); if (r.err || r.t < sel.T0 || r.t >= sel.Tend) continue;
    snaps.set(r.t, new Map(r.b.map(b => [b[0], b])));
  }
}
const rewardRecs = files.filter(f => /^rewards-p\d+\.jsonl$/.test(f)).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse)).sort((a, b) => a.at - b.at);
const trades = new Map(); let tradeGaps = 0;
for (const f of files.filter(f => /^trades-p\d+\.json\.gz$/.test(f))) {
  const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f)))); tradeGaps += j.incomplete;
  for (const [c, rows] of Object.entries(j.tr)) { if (!Array.isArray(rows)) { tradeGaps++; continue; }
    const m = trades.get(c) || new Map(); for (const r of rows) m.set(r.join('|'), r); trades.set(c, m); }
}
const grid = []; for (let t = Math.ceil(sel.T0 / 60000) * 60000; t < sel.Tend; t += 60000) grid.push(t);
const times = [...snaps.keys()].sort((a, b) => a - b);
const timeSet = new Set(times);

function cfgAt(c, t) { // point-in-time reward config: latest hourly record at or before t, else T0 selection
  let cfg = { r: sel.meta[c].rate, v: sel.meta[c].rewards.max_spread, min: sel.meta[c].rewards.min_size, acc: true, closed: false };
  for (const rec of rewardRecs) { if (rec.at > t) break; if (rec.complete) cfg = rec.m[c] || { r: 0, v: cfg.v, min: cfg.min, acc: false, closed: false }; }
  return cfg;
}

function simulate(c, frac, touch = false) {
  const E = touch ? -1e-9 : 1e-9;
  const m = sel.meta[c]; const S = Math.max(m.rewards.min_size, 100);
  const tr = [...(trades.get(c)?.values() || [])].map(([ts, oi, side, p, sz]) => [ts * 1000, oi === 0 ? p : 1 - p, sz]).sort((a, b) => a[0] - b[0]);
  let covered = 0, rC = 0, rO = 0, inv = 0, cap = null, ti = 0, prevMid = null, jumps = 0, maxJump = 0;
  const fills = []; const mids = [];
  for (const t of times) {
    const b = snaps.get(t)?.get(m.yes); if (!b) continue;
    const [, , bids, asks, tick] = b; const cfg = cfgAt(c, t);
    const mid = bids.length && asks.length ? adjMid(bids, asks, cfg.min) : null;
    if (mid === null) continue;
    covered++; mids.push([t, mid]);
    if (prevMid !== null && timeSet.has(t - 60000)) { const d = Math.abs(mid - prevMid); if (d >= JUMP) jumps++; maxJump = Math.max(maxJump, d); }
    prevMid = mid;
    if (!cfg || cfg.closed || !cfg.acc || !(cfg.r > 0)) continue;
    const v = cfg.v / 100; const q = ourQuotes(bids, asks, mid, v, frac, tick);
    if (cap === null) cap = S * (q.bid + 1 - q.ask);
    const bidOn = inv < CAP_MULT * S && q.bid > 0, askOn = inv > -CAP_MULT * S && q.ask < 1;
    const sb = mid - q.bid, sa = q.ask - mid;
    const o1 = bidOn && sb < v ? S * ((v - sb) / v) ** 2 : 0, o2 = askOn && sa < v ? S * ((v - sa) / v) ** 2 : 0;
    const ours = qmin(o1, o2, mid); const [q1, q2] = bookQ(bids, asks, mid, v);
    if (ours > 0 && cfg.r > 0) { rC += cfg.r / 1440 * ours / (ours + (q1 + q2) / 2); rO += cfg.r / 1440 * ours / (ours + qmin(q1, q2, mid)); }
    // fills: prints strictly through our limit in (t, t+60s]
    let remB = bidOn ? S : 0, remA = askOn ? S : 0;
    while (ti < tr.length && tr[ti][0] <= t) ti++;
    for (let k = ti; k < tr.length && tr[k][0] <= t + 60000; k++) {
      const [ts, py, sz] = tr[k];
      if (remB > 0 && py < q.bid - E) { const f = Math.min(remB, sz); remB -= f; inv += f; fills.push([ts, +1, q.bid, f]); }
      else if (remA > 0 && py > q.ask + E) { const f = Math.min(remA, sz); remA -= f; inv -= f; fills.push([ts, -1, q.ask, f]); }
    }
  }
  const midAt = ts => { for (const [t, mm] of mids) if (t >= ts) return mm; return mids.length ? mids[mids.length - 1][1] : null; };
  const endMid = mids.length ? mids[mids.length - 1][1] : null;
  let mk5 = 0, endPnl = 0, sh = 0;
  for (const [ts, dirn, px, f] of fills) { mk5 += dirn * (midAt(ts + MARKOUT_MS) - px) * f; endPnl += dirn * (endMid - px) * f; sh += f; }
  return { c, coverage: covered / grid.length, rewardCons: rC, rewardOpt: rO, fills: fills.length, filledShares: sh, markout5: mk5, endMark: endPnl,
    netCons: rC + endPnl, netOpt: rO + endPnl, cap: cap || S, invEnd: inv, jumps, maxJump };
}
const stat = xs => { const n = xs.length; if (!n) return { n }; const mean = xs.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const s = [...xs].sort((a, b) => a - b); return { n, mean, median: s[Math.floor(n / 2)], sd, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : null, sum: mean * n }; };
const out = { T0: sel.T0iso, Tend: new Date(sel.Tend).toISOString(), gridMinutes: grid.length, snapshots: times.length, rewardRefreshes: rewardRecs.length, tradeGaps, arms: {} };
for (const frac of ARMS) {
  const res = {};
  for (const [name, ids] of Object.entries(sel.strata)) {
    const rows = ids.map(c => simulate(c, frac)); const cov = rows.filter(r => r.coverage >= COVER_MIN);
    const per100 = k => cov.map(r => r[k] / r.cap * 100);
    const top10 = sel.strata.A === ids ? cov.slice(0, 10) : null; // A is stored in ex-ante rank order
    res[name] = { selected: rows.length, covered: cov.length,
      netConsPer100: stat(per100('netCons')), netOptPer100: stat(per100('netOpt')), rewardConsPer100: stat(per100('rewardCons')),
      endMarkPer100: stat(per100('endMark')), markout5Per100: stat(per100('markout5')),
      fills: cov.reduce((a, r) => a + r.fills, 0), marketsWithFills: cov.filter(r => r.fills > 0).length,
      jumpMarkets: cov.filter(r => r.jumps > 0).length, endMarkOnJumpMarkets: cov.filter(r => r.jumps > 0).reduce((a, r) => a + r.endMark, 0),
      totals: { rewardCons: cov.reduce((a, r) => a + r.rewardCons, 0), endMark: cov.reduce((a, r) => a + r.endMark, 0), cap: cov.reduce((a, r) => a + r.cap, 0) },
      ...(top10 ? { top10: { n: top10.length, cap: top10.reduce((a, r) => a + r.cap, 0), netConsDay: top10.reduce((a, r) => a + r.netCons, 0),
        weeklyAt1k: top10.length ? 7 * top10.reduce((a, r) => a + r.netCons, 0) * 1000 / top10.reduce((a, r) => a + r.cap, 0) : null } } : {}),
      rows };
  }
  out.arms[frac] = res;
}
{ const rows = sel.strata.A.map(c => simulate(c, 0.5, true)).filter(r => r.coverage >= COVER_MIN);
  out.sensitivityTouchFillsPrimaryA = { covered: rows.length, netConsPer100: stat(rows.map(r => r.netCons / r.cap * 100)), fills: rows.reduce((a, r) => a + r.fills, 0) }; }
const p = out.arms[0.5].A, nb = [out.arms[0.25].A, out.arms[0.75].A];
out.verdict = { primaryN: p.covered, primaryMean: p.netConsPer100.mean, primaryT: p.netConsPer100.t,
  pass: p.covered >= 100 && p.netConsPer100.mean > 0 && p.netConsPer100.t >= 3 && nb.every(a => a.netConsPer100.mean > 0) };
const jsonOut = process.argv[3] === '--json' ? process.argv[4] : null;
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1));
const brief = JSON.parse(JSON.stringify(out, (k, v) => k === 'rows' ? undefined : v));
console.log(JSON.stringify(brief, (k, v) => typeof v === 'number' ? +v.toFixed(4) : v, 1));
