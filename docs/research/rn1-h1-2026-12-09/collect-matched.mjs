import fs from 'node:fs';
import path from 'node:path';
const root=path.dirname(new URL(import.meta.url).pathname);
const endpoint=process.env.PUBLIC_RPC_URL||'https://polygon.gateway.tenderly.co';
const wallet='0x2005d16a84ceefa912d4e380cd32e7ff827875ea';
const topic='0x174b3811690657c217184f89418266767c87e4805d09680c39fc9c031c0cab7c';
const addresses=['0xe111180000d2663c0091e4f400237545b87b996b','0xe2222d279d744050d28e00520010520000310f59','0xe3333700ca9d93003f00f0f71f8515005f6c00aa'];
let seq=fs.readdirSync(root+'/raw').length;const calls=[];
async function rpc(method,params){
 const request={jsonrpc:'2.0',id:1,method,params};const file=`raw/${String(++seq).padStart(5,'0')}.json`;
 let response;try{const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(25000)});response=await r.json();}catch(e){response={error:{message:e.message,code:e.cause?.code}};}
 const record={endpoint,at:new Date().toISOString(),request,response};fs.writeFileSync(root+'/'+file,JSON.stringify(record));calls.push(file);
 if(response.error||response.result===undefined)throw Error(JSON.stringify({file,error:response.error}));return response.result;
}
const hex=n=>'0x'+n.toString(16);const start=Date.parse('2026-12-02T20:00:00Z')/1000,end=Date.parse('2026-12-09T20:00:00Z')/1000;
const head=Number(BigInt(await rpc('eth_blockNumber',[])));
async function lower(t){let lo=0,hi=head;while(lo<hi){const mid=Math.floor((lo+hi)/2);const b=await rpc('eth_getBlockByNumber',[hex(mid),false]);if(Number(BigInt(b.timestamp))<t)lo=mid+1;else hi=mid;}return lo;}
const boundsFile=root+'/bounds.json';let bounds;
if(fs.existsSync(boundsFile))bounds=JSON.parse(fs.readFileSync(boundsFile));else{const from=await lower(start),until=await lower(end);const blocks=[];for(const n of [from-1,from,until-1,until])blocks.push(await rpc('eth_getBlockByNumber',[hex(n),false]));bounds={start,end,from,until,head,blocks};fs.writeFileSync(boundsFile,JSON.stringify(bounds,null,2));}
const progressFile=root+'/matched-coverage.json';const coverage=fs.existsSync(progressFile)?JSON.parse(fs.readFileSync(progressFile)):[];
async function scan(address,slot,from,to){if(coverage.some(c=>c.address===address&&c.slot===slot&&c.from===from&&c.to===to))return;
 const topics=[topic,null,null,null];topics[slot]='0x'+wallet.slice(2).padStart(64,'0');
 try{const result=await rpc('eth_getLogs',[{address,fromBlock:hex(from),toBlock:hex(to),topics}]);if(!Array.isArray(result))throw Error('invalid result');coverage.push({address,slot,from,to,file:calls.at(-1),count:result.length});fs.writeFileSync(progressFile,JSON.stringify(coverage,null,2));console.log(address.slice(0,8),slot,from,to,result.length);}
 catch(e){if(to-from<100){throw e;}const mid=Math.floor((from+to)/2);await scan(address,slot,from,mid);await scan(address,slot,mid+1,to);}
}
for(const address of addresses)for(const slot of [2])for(let n=bounds.from;n<bounds.until;n+=10000)await scan(address,slot,n,Math.min(n+9999,bounds.until-1));
fs.writeFileSync(root+'/matched-complete.json',JSON.stringify({endpoint,bounds:{from:bounds.from,until:bounds.until},at:new Date().toISOString(),coveragePages:coverage.length}));
