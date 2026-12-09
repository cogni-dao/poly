// Losslessly compress frozen responses; unlink originals only after round-trip verification.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const root=path.dirname(new URL(import.meta.url).pathname);
const target=root+'/raw-gzip-manifest.json';
const manifest=fs.existsSync(target)?JSON.parse(fs.readFileSync(target)):[];
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
let count=0;
for(const name of fs.readdirSync(root+'/raw').filter(f=>f.endsWith('.json'))){
  const file='raw/'+name,gzip=file+'.gz',bytes=fs.readFileSync(root+'/'+file);
  const entry={file,gzip,bytes:bytes.length,sha256:sha(bytes)};
  fs.writeFileSync(root+'/'+gzip,zlib.gzipSync(bytes));
  assert.equal(sha(zlib.gunzipSync(fs.readFileSync(root+'/'+gzip))),entry.sha256);
  const prior=manifest.findIndex(x=>x.file===file);
  if(prior>=0)assert.deepEqual(manifest[prior],entry);else manifest.push(entry);
  fs.writeFileSync(target,JSON.stringify(manifest,null,2));
  fs.unlinkSync(root+'/'+file);
  count++;
}
console.log('PASS lossless compression:',count,'new responses;',manifest.length,'total');
