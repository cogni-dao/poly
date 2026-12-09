// Verify frozen query/response bounds and contiguous coverage without evaluating profit.
import fs from 'node:fs';import path from 'node:path';import zlib from 'node:zlib';import assert from 'node:assert/strict';
const root=path.dirname(new URL(import.meta.url).pathname),dir=process.argv[2];assert.match(dir??'',/^checkpoint-[a-z0-9-]+$/);
const read=f=>JSON.parse(fs.existsSync(root+'/'+f)?fs.readFileSync(root+'/'+f):zlib.gunzipSync(fs.readFileSync(root+'/'+f+'.gz')));
const m=read(dir+'/manifest.json'),coverage=read(m.coverage),queries=new Map(read(m.queryIndex).map(q=>[q.file,q]));
const addresses=['0xe111180000d2663c0091e4f400237545b87b996b','0xe2222d279d744050d28e00520010520000310f59','0xe3333700ca9d93003f00f0f71f8515005f6c00aa'];
const frontier={};let rawLogs=0;
for(const address of addresses){let next=98357411;
 for(const p of coverage.filter(p=>p.address===address).sort((a,b)=>a.from-b.from)){
  assert.equal(p.from,next);assert.ok(p.to>=p.from&&p.to<98760597);next=p.to+1;
  const q=queries.get(p.file);assert.equal(q.status,'200');assert.equal(q.request.method,'eth_getLogs');const filter=q.request.params[0];assert.equal(filter.address,address);assert.equal(Number(BigInt(filter.fromBlock)),p.from);assert.equal(Number(BigInt(filter.toBlock)),p.to);
  const body=read(p.file);assert.ok(!body.error);assert.ok(Array.isArray(body.result));assert.equal(body.result.length,p.count);
  for(const e of body.result){assert.equal(e.address.toLowerCase(),address);assert.ok(!e.removed);const block=Number(BigInt(e.blockNumber));assert.ok(block>=p.from&&block<=p.to);assert.equal(e.topics[0],filter.topics[0]);if(filter.topics[3])assert.equal(e.topics[3],filter.topics[3]);if(e.blockTimestamp){const t=Number(BigInt(e.blockTimestamp));assert.ok(t>=1796241600&&t<1796846400);}}
  rawLogs+=p.count;
 }
 frontier[address]=next;
}
if(m.frontier)assert.deepEqual(frontier,m.frontier);
console.log(JSON.stringify({status:'passed',successfulPages:coverage.length,allCategoryRawLogs:rawLogs,frontier,complete:addresses.every(a=>frontier[a]===98760597),claim:'query/response coverage only; no profit outcome evaluated'}));
