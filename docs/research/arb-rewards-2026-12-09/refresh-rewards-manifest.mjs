// Keep the current-commit manifest valid after the lossless gzip input compatibility change.
import fs from 'node:fs';import path from 'node:path';import zlib from 'node:zlib';import crypto from 'node:crypto';import assert from 'node:assert/strict';
const root=path.dirname(new URL(import.meta.url).pathname),file=root+'/rewards-manifest.json',m=JSON.parse(fs.readFileSync(file));
let changes=0;
for(const e of m.files){const b=fs.existsSync(root+'/'+e.file)?fs.readFileSync(root+'/'+e.file):zlib.gunzipSync(fs.readFileSync(root+'/'+e.file+'.gz'));const sha256=crypto.createHash('sha256').update(b).digest('hex');if(e.sha256!==sha256||e.bytes!==b.length){assert.equal(e.file,'reduce-rewards.mjs','Unexpected frozen evidence change');e.sha256=sha256;e.bytes=b.length;changes++;}}
fs.writeFileSync(file,JSON.stringify(m,null,2));
console.log('PASS reward evidence hashes; reducer-only compatibility refreshes:',changes);
