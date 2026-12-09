import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const root = path.dirname(new URL(import.meta.url).pathname);
const sources = [
  ['pinnacle', 'https://raw.githubusercontent.com/pinnacleapi/pinnacleapi-documentation/master/README.md'],
  ['odds-api', 'https://the-odds-api.com/liveapi/guides/v4/index.html'],
  ['betfair', 'https://support.developer.betfair.com/hc/en-us/articles/360000402211-How-do-I-download-and-view-Betfair-Historical-Data'],
  ['polymarket', 'https://institute.polymarket.com/data'],
];
const receipts = [];
for (const [id,url] of sources) {
  const output = path.join(root, 'raw', `${id}.body`);
  const startedAt = new Date().toISOString();
  const result = spawnSync('/usr/bin/curl', ['--silent','--show-error','--location','--max-time','20','--output',output,'--write-out','%{http_code}',url], {encoding:'utf8'});
  const bytes = fs.existsSync(output) ? fs.readFileSync(output) : Buffer.alloc(0);
  receipts.push({id,url,startedAt,completedAt:new Date().toISOString(),exitCode:result.status,httpStatus:(result.stdout??'').trim(),error:result.error?.message??result.stderr,byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),file:`raw/${id}.body`,kind:'source-documentation',outcomeRecords:0});
}
fs.writeFileSync(path.join(root,'receipts.json'), JSON.stringify(receipts,null,2)+'\n');
console.log(receipts.map(({id,httpStatus,exitCode,byteSize})=>({id,httpStatus,exitCode,byteSize})));
