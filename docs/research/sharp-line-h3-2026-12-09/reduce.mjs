import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root=path.dirname(new URL(import.meta.url).pathname);
const hash=b=>createHash('sha256').update(b).digest('hex');
const receipts=JSON.parse(fs.readFileSync(path.join(root,'receipts.json'),'utf8'));
for(const r of receipts){const bytes=fs.readFileSync(path.join(root,r.file));assert.equal(hash(bytes),r.sha256);assert.equal(bytes.length,r.byteSize);assert.equal(r.kind,'source-documentation');assert.equal(r.outcomeRecords,0);}
assert.equal(hash(fs.readFileSync(path.join(root,'preregistration.md'))),'869fc69c42f09e6985f6e14d0bae7dbf4652ddf3aa780373c080c743192aff8f');
const read=id=>fs.readFileSync(path.join(root,`raw/${id}.body`),'utf8');
const facts={pinnaclePublicClosed:read('pinnacle').includes('closed for the general public since July 23rd, 2025'),oddsHistoryPaid:read('odds-api').includes('only available on paid usage plans'),betfairRegistered:read('betfair').includes('registered Betfair customers'),polymarketPriceSeries:read('polymarket').includes('prices-history')};
for(const value of Object.values(facts))assert.equal(value,true);
const result={scope:'bounded source-documentation audit; not a market-population census',documentationRequests:receipts.length,documentationSuccess:receipts.filter(r=>r.httpStatus==='200'&&r.exitCode===0).length,sharpRoutesAssessed:3,sharpDataRequests:0,acquiredEligibleSharpSnapshots:0,acquiredHistoricalBookSnapshots:0,acquiredHistoricalFeeSchedules:0,acquiredCurrentMarketFeeSchedules:0,acquiredSettlements:0,joinedExecutableHoldoutMarkets:0,populationDenominator:null,registeredPrimaryTrials:1,registeredTotalParameterVariants:5,evaluatedVariants:0,holdoutEvaluations:0,netPnl:null,brierImprovement:null,verdict:'INCONCLUSIVE',firstMissingInput:'Public no-account point-in-time Pinnacle two-way odds with event identity and rules in the frozen windows',facts};
fs.writeFileSync(path.join(root,'results.json'),JSON.stringify(result,null,2)+'\n');
function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);}
const manifest=walk(root).filter(p=>!p.endsWith('/manifest.json')).sort().map(p=>{const b=fs.readFileSync(p);return{file:path.relative(root,p),byteSize:b.length,sha256:hash(b)};});
fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify(result,null,2));
