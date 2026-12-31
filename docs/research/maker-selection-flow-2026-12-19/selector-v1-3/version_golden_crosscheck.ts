import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as V from "../../../app/src/features/algorithms/selectors/market-ranker/versions";
import { hashCanonical } from "../../../app/src/features/algorithms/contract";
import * as H1 from "./hist/v1";
import * as H11 from "./hist/v11";
const sha = (o: unknown) => createHash("sha256").update(JSON.stringify(o)).digest("hex");
for (const id of Object.keys(V.MARKET_RANKER_VERSIONS)) console.log("cfg", id, hashCanonical(V.MARKET_RANKER_VERSIONS[id]));
for (const i of [1, 2, 3]) {
  const snap = JSON.parse(readFileSync(`app/tests/fixtures/market-selector/snapshot-${i}.json`, "utf8"));
  for (const r of snap.requests) {
    const out: Record<string, string> = {};
    for (const id of Object.keys(V.MARKET_RANKER_VERSIONS)) out[id] = sha(V.rankMarketsAtVersion(V.resolveMarketRankerVersion(id)!, r.request));
    const h1 = sha(H1.rankMarkets(r.request)), h11 = sha(H11.rankMarkets(r.request));
    console.log(`snap${i} ${r.name} v1=${out["market-ranker/v1"]} hist_v1_match=${h1 === out["market-ranker/v1"]} v1.1=${out["market-ranker/v1.1"]} hist_v11_match=${h11 === out["market-ranker/v1.1"]} v1.2=${out["market-ranker/v1.2"]} fixture_match=${out["market-ranker/v1.2"] === r.outputSha256}`);
  }
}
