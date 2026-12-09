import fs from 'node:fs';import path from 'node:path';import zlib from 'node:zlib';import readline from 'node:readline';import crypto from 'node:crypto';import assert from 'node:assert/strict';import {Readable} from 'node:stream';
const root=path.dirname(new URL(import.meta.url).pathname),verify=process.argv.includes('--verify-only');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const checkpoints=fs.readdirSync(root).filter(d=>d.startsWith('checkpoint-')&&fs.existsSync(root+'/'+d+'/manifest.json')).map(d=>({dir:d,...JSON.parse(fs.readFileSync(root+'/'+d+'/manifest.json'))})).sort((a,b)=>a.at.localeCompare(b.at));
const seen=new Map();let bodies=0,gamma=0;
for(const m of checkpoints){const expected=new Map(m.rawFiles.map(e=>[e.file,e]));
 for(const p of m.parts){
  const b=p.storageChunks?Buffer.concat(p.storageChunks.map(c=>{const b=fs.readFileSync(root+'/'+c.file);assert.equal(sha(b),c.sha256);assert.equal(b.length,c.bytes);return b;})):fs.readFileSync(root+'/'+p.file);
  assert.equal(sha(b),p.sha256);assert.equal(b.length,p.bytes);
  if(p.file.endsWith('.ndjson.gz')){
   const lines=readline.createInterface({input:Readable.from([b]).pipe(zlib.createGunzip()),crlfDelay:Infinity});
   for await(const line of lines){const d=JSON.parse(line);assert.match(d.file,/^raw\/[0-9]+\.json$/);const bytes=Buffer.from(d.base64,'base64'),e=expected.get(d.file);assert.ok(e);assert.equal(sha(bytes),e.sha256);assert.equal(bytes.length,e.bytes);if(seen.has(d.file))assert.equal(seen.get(d.file),e.sha256);else{seen.set(d.file,e.sha256);bodies++;}if(!verify){fs.mkdirSync(root+'/raw',{recursive:true});fs.writeFileSync(root+'/'+d.file,bytes);}}
  }else{const bytes=zlib.gunzipSync(b);assert.equal(sha(bytes),p.decompressedSha256);assert.match(p.sources[0],/^gamma-raw\/[a-z0-9-]+\.json$/);if(!verify){fs.mkdirSync(root+'/gamma-raw',{recursive:true});fs.writeFileSync(root+'/'+p.sources[0],bytes);}gamma++;}
 }
}
if(!verify){const last=checkpoints.at(-1);for(const [source,dest] of [[last.queryIndex,'queries.json'],[last.coverage,'log-coverage.json']])fs.copyFileSync(root+'/'+source,root+'/'+dest);}
const latest=checkpoints.at(-1),queries=new Map(JSON.parse(fs.readFileSync(root+'/'+latest.queryIndex)).map(q=>[q.file,q]));
const rpcBodies=[...seen.keys()].filter(file=>queries.get(file)?.request?.method).length;
console.log(JSON.stringify({status:'passed',exactResponseBodies:bodies,exactRpcBodies:rpcBodies,clobResponseBodies:bodies-rpcBodies,gammaPages:gamma,checkpoints:checkpoints.map(m=>m.dir),claim:'byte integrity only; not complete coverage or profit proof'}));
