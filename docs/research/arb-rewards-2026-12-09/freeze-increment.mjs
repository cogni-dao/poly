// Freeze only previously unarchived, exact response bytes. Collection must be stopped.
import fs from 'node:fs';import path from 'node:path';import zlib from 'node:zlib';import crypto from 'node:crypto';import assert from 'node:assert/strict';import {Readable} from 'node:stream';import {pipeline} from 'node:stream/promises';
const root=path.dirname(new URL(import.meta.url).pathname),dir=process.argv[2];
assert.match(dir??'',/^checkpoint-[a-z0-9-]+$/);
assert.ok(!fs.existsSync(root+'/'+dir+'/manifest.json'),'checkpoint already frozen');
const prior=fs.readdirSync(root).filter(d=>d.startsWith('checkpoint-')&&fs.existsSync(root+'/'+d+'/manifest.json'));
const seen=new Set(prior.flatMap(d=>JSON.parse(fs.readFileSync(root+'/'+d+'/manifest.json')).rawFiles.map(f=>f.file)));
const entries=JSON.parse(fs.readFileSync(root+'/raw-gzip-manifest.json')).filter(e=>!seen.has(e.file));
fs.mkdirSync(root+'/'+dir,{recursive:true});const hashes=[],parts=[],sha=b=>crypto.createHash('sha256').update(b).digest('hex');
for(let i=0;i<entries.length;i+=5){
 const group=entries.slice(i,i+5),file=dir+'/chain-'+String(i/5+1).padStart(3,'0')+'.ndjson.gz';
 async function* lines(){for(const e of group){const b=zlib.gunzipSync(fs.readFileSync(root+'/'+e.gzip));assert.equal(sha(b),e.sha256);hashes.push({file:e.file,bytes:b.length,sha256:e.sha256});yield JSON.stringify({file:e.file,base64:b.toString('base64')})+'\n';}}
 await pipeline(Readable.from(lines()),zlib.createGzip(),fs.createWriteStream(root+'/'+file));
 const b=fs.readFileSync(root+'/'+file);assert.ok(b.length<42000000,'transport part too large');parts.push({file,bytes:b.length,sha256:sha(b),sources:group.map(e=>e.file)});
}
for(const f of ['queries.json','log-coverage.json'])fs.copyFileSync(root+'/'+f,root+'/'+dir+'/'+f);
const coverage=JSON.parse(fs.readFileSync(root+'/log-coverage.json'));
const frontier=Object.fromEntries([...new Set(coverage.map(p=>p.address))].map(a=>[a,Math.max(...coverage.filter(p=>p.address===a).map(p=>p.to+1))]));
const manifest={complete:Object.values(frontier).every(n=>n===98760597),at:new Date().toISOString(),requires:prior.map(d=>d+'/manifest.json'),queryIndex:dir+'/queries.json',coverage:dir+'/log-coverage.json',frontier,successfulPages:coverage.length,allCategoryRawLogs:coverage.reduce((n,p)=>n+p.count,0),rawFiles:hashes,parts};
fs.writeFileSync(root+'/'+dir+'/manifest.json',JSON.stringify(manifest,null,2));
fs.writeFileSync(root+'/'+dir+'/README.md',`# Incomplete executed-proxy collection checkpoint\n\nThis increment contains ${hashes.length} exact RPC response bodies, including errors, in ${parts.length} gzip NDJSON parts. Each line is {file,base64}; verify compressed and restored SHA256 from manifest. Required previous checkpoints are listed in requires. Query bounds/times and cumulative contiguous coverage are frozen.\n\n${coverage.length} successful pages; ${manifest.allCategoryRawLogs} all-category raw logs, not an NBA/CS2 arbitrage count. Exclusive frontiers: ${JSON.stringify(frontier)}.\n\nNo profit result or capture claim. Complete E333 scan and validate OrdersMatched and self-match handling before the preregistered FIFO calculation, one finding/index inbox, and independent CTO-routed review. Initial E333 query size is now625 blocks to avoid repeated oversized requests; target bounds and matching specification unchanged.\n`);
console.log(JSON.stringify({bodies:hashes.length,parts:parts.length,frontier,pages:coverage.length,rawLogs:manifest.allCategoryRawLogs}));
