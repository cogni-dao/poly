import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
const dir=path.dirname(new URL(import.meta.url).pathname);
const stateFile=dir+'/acquisition-state.json';
const wallet='0x2005d16a84ceefa912d4e380cd32e7ff827875ea';
const state=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile)):{phase:'positions',status:'CLOSED',cursor:null,completeStatuses:[],requests:[],counts:{CLOSED:0,REDEEMABLE:0}};
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
fs.mkdirSync(dir+'/raw',{recursive:true});
const start=Date.now();let calls=0;
while(state.phase==='positions' && calls<Number(process.argv[2]||20) && Date.now()-start<12*60*1000){
 const url=new URL('https://data-api.polymarket.com/v2/positions');
 Object.entries({user:wallet,status:state.status,include_archived:state.status==='CLOSED'?'false':'true',filter_type:'TOKENS',filter_amount:'0',limit:'1000',sort_by:'TIMESTAMP',sort_direction:'DESC'}).forEach(([k,v])=>url.searchParams.set(k,v));
 if(state.cursor)url.searchParams.set('cursor',state.cursor);
 const index=state.requests.length;const file=`raw/positions-${String(index).padStart(4,'0')}.json.gz`;
 const began=new Date().toISOString();
 // Public, unauthenticated URL. No node/GitHub credential is forwarded.
 const response=await fetch(url.href,{signal:AbortSignal.timeout(45000)});
 calls++;
 const status=response.status;const raw=Buffer.from(await response.arrayBuffer());
 const compressed=gzipSync(raw,{mtime:0});fs.writeFileSync(dir+'/'+file,compressed);
 const record={file,url:url.href,began,completed:new Date().toISOString(),httpStatus:status,sha256:hash(raw),gzipSha256:hash(compressed),bytes:raw.length,status:state.status,cursor:state.cursor};
 state.requests.push(record);
 let data;try{data=JSON.parse(raw)}catch{}
 if(status!==200||!Array.isArray(data?.data)){record.error='HTTP or envelope failure';fs.writeFileSync(stateFile,JSON.stringify(state,null,2)+'\n');break;}
 const pagination=data.pagination;
 record.rows=data.data.length;record.hasMore=pagination?.has_more;record.nextCursor=pagination?.next_cursor;
 // Refuse wrong wallet/token/condition identities; no silent row dropping.
 const bad=data.data.filter(r=>r.proxy_wallet?.toLowerCase()!==wallet||!r.token_id||!r.condition_id||r.outcome_index===undefined||r.status!==state.status);
 if(bad.length){record.error='identity/status mismatch';record.rejected=bad.length;fs.writeFileSync(stateFile,JSON.stringify(state,null,2)+'\n');break;}
 state.counts[state.status]+=data.data.length;
 if(pagination?.next_cursor){
  if(state.requests.slice(0,-1).some(r=>r.cursor===pagination.next_cursor&&r.status===state.status))throw Error('repeated cursor');
  state.cursor=pagination.next_cursor;
 }else if(pagination?.has_more===false){
  state.completeStatuses.push(state.status);state.cursor=null;
  if(state.status==='CLOSED')state.status='REDEEMABLE';else state.phase='metadata';
 }else{record.error='ambiguous pagination';fs.writeFileSync(stateFile,JSON.stringify(state,null,2)+'\n');break;}
 fs.writeFileSync(stateFile,JSON.stringify(state,null,2)+'\n');
}
let verified=0;for(const r of state.requests){const z=fs.readFileSync(dir+'/'+r.file);if(hash(z)!==r.gzipSha256||hash(gunzipSync(z))!==r.sha256)throw Error('archive hash mismatch');verified++;}
console.log(JSON.stringify({calls,counts:state.counts,phase:state.phase,status:state.status,completeStatuses:state.completeStatuses,verified,latestFile:state.requests.at(-1)?.file,error:state.requests.at(-1)?.error},null,2));
