import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../..');
const manifest=JSON.parse(readFileSync(path.join(here,'source-manifest.json'),'utf8'));
for(const [file,want] of Object.entries(manifest.sha256)){
 const got=createHash('sha256').update(readFileSync(path.join(root,file))).digest('hex');
 if(got!==want)throw new Error(`Pinned source mismatch: ${file}`);
}
for(const name of Object.keys(process.env)){
 if(/COGNI|DATABASE|TOKEN|SECRET|API_KEY|GH_|AWS_|GOOGLE|AZURE|PASSWORD|PRIVATE_KEY/.test(name))throw new Error(`Forbidden environment name: ${name}`);
}
if(process.env.PROOF_ISOLATED!=='yes')throw new Error('Isolated runner declaration required');
console.log(JSON.stringify({stage:'static-identity-preflight',sourceSha:manifest.sourceSha,node:process.version,files:manifest.sha256,scope:'isolated seam and synthetic SQL only'}));
