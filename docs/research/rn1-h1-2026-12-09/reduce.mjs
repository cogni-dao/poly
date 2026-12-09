import fs from 'node:fs';import path from 'node:path';import zlib from 'node:zlib';import crypto from 'node:crypto';
const root=path.dirname(new URL(import.meta.url).pathname),wallet='0x2005d16a84ceefa912d4e380cd32e7ff827875ea';
const bounds=JSON.parse(fs.readFileSync(root+'/bounds.json'));const cov=JSON.parse(fs.readFileSync(root+'/coverage.json'));const mcov=JSON.parse(fs.readFileSync(root+'/matched-coverage.json'));
const records=new Map(fs.existsSync(root+'/raw.ndjson.gz')?zlib.gunzipSync(fs.readFileSync(root+'/raw.ndjson.gz')).toString().trim().split('\n').map(l=>{const x=JSON.parse(l);return [x.file,x.record]}):fs.readdirSync(root+'/raw').map(f=>['raw/'+f,JSON.parse(fs.readFileSync(root+'/raw/'+f))]));
const addresses=[...new Set(cov.map(c=>c.address))];if(addresses.length!==3)throw Error('exchange missing');
for(const address of addresses)for(const [pages,slots] of [[cov,[2,3]],[mcov,[2]]])for(const slot of slots){let next=bounds.from;for(const c of pages.filter(p=>p.address===address&&p.slot===slot).sort((a,b)=>a.from-b.from)){if(c.from!==next)throw Error('coverage gap/overlap');const r=records.get(c.file);const q=r.request.params[0];if(r.response.error||Number(BigInt(q.fromBlock))!==c.from||Number(BigInt(q.toBlock))!==c.to||q.address!==address||r.response.result.length!==c.count)throw Error('invalid page');next=c.to+1;}if(next!==bounds.until)throw Error('incomplete coverage');}
const events=new Map();let duplicates=0;for(const c of cov)for(const e of records.get(c.file).response.result){const key=e.transactionHash+':'+e.logIndex;if(events.has(key)){if(JSON.stringify(events.get(key))!==JSON.stringify(e))throw Error('conflicting duplicate');duplicates++;}else events.set(key,e);}
const matched=new Map();for(const c of mcov)for(const e of records.get(c.file).response.result)matched.set(e.transactionHash+':'+e.address+':'+(Number(BigInt(e.logIndex))-1),e);
const totals={maker:{count:0,collateralMicro:0n},taker:{count:0,collateralMicro:0n}};const perExchange={};let self=0,counterpart=0,aggregates=0;const unsupported=[];const txRoles=new Map();const addr=t=>'0x'+t.slice(-40).toLowerCase();
for(const e of events.values()){
 if(e.removed||Number(BigInt(e.blockNumber))<bounds.from||Number(BigInt(e.blockNumber))>=bounds.until)throw Error('bad block/removed');
 const maker=addr(e.topics[2]),taker=addr(e.topics[3]);if(maker!==wallet&&taker!==wallet)throw Error('filter mismatch');
 if(maker===wallet&&taker===wallet){self++;continue;}
 if(maker!==wallet){counterpart++;continue;}
 if(e.data.length!==2+7*64){unsupported.push(e);continue;}
 const w=e.data.slice(2).match(/.{64}/g).map(v=>BigInt('0x'+v));const side=Number(w[0]);if(side!==0&&side!==1){unsupported.push(e);continue;}
 const role=taker===e.address.toLowerCase()?'taker':'maker';
 const m=matched.get(e.transactionHash+':'+e.address+':'+Number(BigInt(e.logIndex)));
 if(role==='taker'){if(!m||m.topics[1]!==e.topics[1]||Number(BigInt(m.logIndex))!==Number(BigInt(e.logIndex))+1||m.data!==('0x'+e.data.slice(2,2+4*64)))throw Error('unconfirmed taker aggregate');aggregates++;}
 txRoles.set(e.transactionHash,new Set([...(txRoles.get(e.transactionHash)||[]),role]));const amount=side===0?w[2]:w[3];totals[role].count++;totals[role].collateralMicro+=amount;
 perExchange[e.address]??={maker:{count:0,collateralMicro:0n},taker:{count:0,collateralMicro:0n}};perExchange[e.address][role].count++;perExchange[e.address][role].collateralMicro+=amount;
}
if(matched.size!==aggregates)throw Error('unpaired OrdersMatched');
const n=totals.maker.count+totals.taker.count,v=totals.maker.collateralMicro+totals.taker.collateralMicro;
const result={window:['2026-12-02T20:00:00Z','2026-12-09T20:00:00Z'],blocks:[bounds.from,bounds.until-1],coveragePages:cov.length,matchedPages:mcov.length,uniqueOrderFilled:events.size,duplicates,selfBothRole:self,bothRoleTransactions:[...txRoles.values()].filter(s=>s.size===2).length,unsupported:unsupported.length,counterpartTakerLegEvents:counterpart,confirmedTakerAggregates:aggregates,denominatorOrderExecutions:n,denominatorCollateralMicro:v,totals,perExchange,makerCountShare:totals.maker.count/n,makerCollateralShare:Number(totals.maker.collateralMicro)/Number(v),makerLegCountShare:totals.maker.count/(totals.maker.count+counterpart),sampleSufficient:n>=1000,limitations:['count unit is wallet-owned OrderFilled executions: taker aggregate counts once per matched active order; counterpart-leg sensitivity separately reported','Collateral notional is pUSD base units / 1e6, not a verified USDC transfer; no fees/rebates included','Roles do not prove resting duration, simultaneous two-sided quoting, or causal profit','Public RPC completeness follows successful bounded log queries; no independent chain index cross-check']};
if(unsupported.length||self)result.verdict='INCONCLUSIVE: unresolved roles';else result.verdict=result.makerCountShare>0.5&&result.makerCollateralShare>0.5?'H1 maker-majority supported descriptively':result.makerCountShare<0.5?'H1 falsified by count':'count/notional disagreement';
console.log(JSON.stringify(result,(_,v)=>typeof v==='bigint'?v.toString():v,2));
