import { readFileSync } from "node:fs";
import { rankMarkets, MARKET_RANKER_CONFIG } from "./rank-markets";
const W = [1.5, 3, 6, 12, 24];
for (const i of [1, 2, 3]) {
  const snap = JSON.parse(readFileSync(`app/tests/fixtures/market-selector/snapshot-${i}.json`, "utf8"));
  for (const r of snap.requests) {
    const req = r.request;
    const byId = new Map(req.markets.map((m: any) => [m.conditionId, m]));
    const mid = (id: string) => { const m: any = byId.get(id); return m ? (m.bestBid + m.bestAsk) / 2 : NaN; };
    const spr = (id: string) => { const m: any = byId.get(id); return 100 * (m.bestAsk - m.bestBid); };
    let base: string[] = [];
    const out: string[] = [];
    for (const w of W) {
      const res = rankMarkets(req, { ...MARKET_RANKER_CONFIG, oddsCentralityWeight: w });
      const set = [...res.live, ...res.paper].filter((x) => byId.has(x));
      if (w === 1.5) base = set;
      const overlap = set.filter((x) => base.includes(x)).length;
      const off = set.map((x) => Math.abs(mid(x) - 0.5));
      const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
      out.push(`W=${w}: n=${set.length} same=${overlap} |mid-.5|=${avg(off).toFixed(3)} max=${Math.max(...off).toFixed(2)} spread=${avg(set.map(spr)).toFixed(2)}c types=${JSON.stringify(set.reduce((o: any, x) => { const t = (byId.get(x) as any).marketType; o[t] = (o[t] ?? 0) + 1; return o; }, {}))}`);
    }
    console.log(`held=${req.held.length} sample=${JSON.stringify(rankMarkets(req, MARKET_RANKER_CONFIG).live.slice(0,2))} key0=${[...byId.keys()][0]}`);
    console.log(`snap${i} ${r.name} ranked=${rankMarkets(req, MARKET_RANKER_CONFIG).ranked.length} live=${req.liveSlots} paper=${req.paperSlots}\n  ` + out.join("\n  "));
  }
}
