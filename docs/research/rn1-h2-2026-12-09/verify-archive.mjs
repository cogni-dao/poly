import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {gunzipSync} from 'node:zlib';
const dir=path.dirname(new URL(import.meta.url).pathname);
const state=JSON.parse(fs.readFileSync(dir+'/acquisition-state.json'));
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const unique=new Map();const conditions=new Set();let duplicateRows=0,conflictingRows=0,rows=0,hashes=0;
let first=null,last=null;
for(const r of state.requests){
 const zipped=fs.readFileSync(dir+'/'+r.file),raw=gunzipSync(zipped);
 if(hash(zipped)!==r.gzipSha256||hash(raw)!==r.sha256)throw Error('archive hash mismatch');hashes++;
 if(r.error)continue;
 const response=JSON.parse(raw);
 if(response.data.length!==r.rows||response.pagination.next_cursor!==r.nextCursor||response.pagination.has_more!==r.hasMore)throw Error('manifest envelope mismatch');
 for(const row of response.data){
  if(row.proxy_wallet?.toLowerCase()!=='0x2005d16a84ceefa912d4e380cd32e7ff827875ea'||row.status!==r.status||!row.condition_id||!row.token_id)throw Error('identity mismatch');
  const key=row.condition_id+'|'+row.token_id+'|'+row.status;
  const digest=hash(JSON.stringify(row));
  if(unique.has(key)){duplicateRows++;if(unique.get(key)!==digest)conflictingRows++;}
  unique.set(key,digest);conditions.add(row.condition_id);rows++;
  const t=row.last_event_at;if(t!=null){if(first===null||t<first)first=t;if(last===null||t>last)last=t;}
 }
}
const result={generatedAt:new Date().toISOString(),pages:state.requests.length,verifiedHashPairs:hashes,rawRows:rows,uniquePositionKeys:unique.size,uniqueConditionsDiscovered:conditions.size,duplicateRows,conflictingRows,earliestLastEvent:first,latestLastEvent:last,statusCounts:state.counts,completeStatuses:state.completeStatuses,acquisitionPhase:state.phase,enumerationComplete:['CLOSED','REDEEMABLE'].every(s=>state.completeStatuses.includes(s)),incompleteReasons:state.incompleteReasons||[],note:'Discovery coverage only. Last-event timestamps are not resolution dates. No settlement, cost, margin or complete-wallet inference.'};
fs.writeFileSync(dir+'/archive-verification.json',JSON.stringify(result,null,2)+'\n');console.log(result);
