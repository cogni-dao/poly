import fs from 'node:fs';
import crypto from 'node:crypto';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip,gunzipSync} from 'node:zlib';
// No uncompressed response is written to disk. Refuse oversized pages.
export async function archiveResponse(response,file){
 let bytes=0;const hash=crypto.createHash('sha256');
 const meter=new Transform({transform(chunk,encoding,done){bytes+=chunk.length;if(bytes>20_000_000)return done(Error('response exceeds bounded page budget'));hash.update(chunk);done(null,chunk);}});
 await pipeline(Readable.fromWeb(response.body),meter,createGzip(),fs.createWriteStream(file,{flags:'wx'}));
 const zipped=fs.readFileSync(file);return {raw:gunzipSync(zipped),sha256:hash.digest('hex'),gzipSha256:crypto.createHash('sha256').update(zipped).digest('hex'),bytes};
}
