import {archiveResponse} from './stream-response.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {gunzipSync,gzipSync} from 'node:zlib';
const dir=path.dirname(new URL(import.meta.url).pathname),file=dir+'/metadata-state.json';
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
let state;
if(fs.existsSync(file))state=JSON.parse(fs.readFileSync(file));else {
 const a=JSON.parse(fs.readFileSync(dir+'/acquisition-state.json'));const ids=new Map();
 for(const r of a.requests){const raw=gunzipSync(fs.readFileSync(dir+'/'+r.file));if(hash(raw)!==r.sha256)throw Error('source hash mismatch');for(const x of JSON.parse(raw).data)ids.set(x.condition_id,Math.max(ids.get(x.condition_id)||0,x.last_event_at||0));}
 state={createdAt:new Date().toISOString(),sourcePositionPages:a.requests.length,order:'All discovered IDs, descending maximum last_event_at then condition ID; ordering only, never window inclusion or PNL selection. Resolution joins still required.',conditionIds:[...ids.keys()].sort((a,b)=>ids.get(b)-ids.get(a)||a.localeCompare(b)),offset:0,requests:[]};
 fs.writeFileSync(file,JSON.stringify(state,null,2)+'\n');
}
let calls=0, diskBytes=0;while(state.offset<state.conditionIds.length&&calls<Number(process.argv[2]||20)&&diskBytes<8_000_000){
 const ids=state.conditionIds.slice(state.offset,state.offset+40),url=new URL('https://gamma-api.polymarket.com/markets');url.searchParams.set('closed','true');url.searchParams.set('limit',String(ids.length));for(const id of ids)url.searchParams.append('condition_ids',id);
 const began=new Date().toISOString(),response=await fetch(url,{signal:AbortSignal.timeout(45000)});calls++;const f=`raw/metadata-${String(state.requests.length).padStart(4,'0')}.json.gz`;const archived=await archiveResponse(response,dir+'/'+f),raw=archived.raw;diskBytes+=fs.statSync(dir+'/'+f).size;
 const record={file:f,url:url.href,began,completed:new Date().toISOString(),httpStatus:response.status,requestedIds:ids,sha256:archived.sha256,gzipSha256:archived.gzipSha256};state.requests.push(record);
 let rows;try{rows=JSON.parse(raw)}catch{};if(response.status!==200||!Array.isArray(rows)){record.error='HTTP/envelope failure';fs.writeFileSync(file,JSON.stringify(state,null,2)+'\n');break;}
 if(rows.some(x=>!ids.includes(x.conditionId))){record.error='condition identity mismatch';fs.writeFileSync(file,JSON.stringify(state,null,2)+'\n');break;}
 record.returnedIds=rows.map(x=>x.conditionId);record.missingIds=ids.filter(x=>!record.returnedIds.includes(x));state.offset+=ids.length;fs.writeFileSync(file,JSON.stringify(state,null,2)+'\n');
}
for(const r of state.requests){const z=fs.readFileSync(dir+'/'+r.file);if(hash(z)!==r.gzipSha256||hash(gunzipSync(z))!==r.sha256)throw Error('metadata archive mismatch');}
console.log(JSON.stringify({calls,requestedConditions:state.offset,totalDiscoveredConditions:state.conditionIds.length,verifiedResponses:state.requests.length,error:state.requests.at(-1)?.error}));
