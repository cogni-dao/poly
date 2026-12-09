// Independent contract oracle: enumerate expected IDs; never derive expectations from store output.
const targetA='00000000-0000-4000-8000-000000000010';
const targetB='00000000-0000-4000-8000-000000000020';
const t0=Date.parse('2026-12-08T00:00:00Z');
const time=(hours:number,ms=0)=>new Date(t0-hours*3600000+ms).toISOString();
export const contractSnapshots=[
 {id:'target-a-first',at:time(60),key:targetA,replayMember:true},
 {id:'target-b-first',at:time(60,1000),key:targetB,replayMember:true},
 {id:'target-a-later',at:time(60,2000),key:targetA,replayMember:false},
 {id:'decision-wins-run-key',at:time(61),key:targetB,replayMember:true},
 {id:'shared-sample',at:time(62),key:targetA,replayMember:true},
 {id:'hour-before',at:time(63,-1),key:targetA,replayMember:true},
 {id:'hour-edge',at:time(63),key:targetA,replayMember:true},
 {id:'age48-before',at:time(48,-1),key:'orphan',replayMember:true},
 {id:'age48-exact',at:time(48),key:'orphan',replayMember:false},
 {id:'age48-after',at:time(48,1),key:'orphan',replayMember:false},
 {id:'age90-before',at:time(2160,-1),key:'orphan',replayMember:false},
 {id:'age90-exact',at:time(2160),key:'orphan',replayMember:false},
 {id:'age90-after',at:time(2160,1),key:'orphan',replayMember:true},
];
export const contractRuns=[
 {id:'shared-oldest',snapshot:'shared-sample',target:targetA,at:time(62),keep:true},
 {id:'shared-later',snapshot:'shared-sample',target:targetB,at:time(61),keep:false},
 // Run targetA must lose to decision targetB for sample key; neither run is newest.
 {id:'key-from-run',snapshot:'decision-wins-run-key',target:targetA,at:time(61),keep:true},
 {id:'newest-a',snapshot:null,target:targetA,at:time(1),keep:true},
 {id:'newest-b',snapshot:null,target:targetB,at:time(1),keep:true},
 {id:'null-old',snapshot:null,target:targetA,at:time(100),keep:false},
 {id:'run48-before',snapshot:null,target:targetA,at:time(48,-1),keep:false},
 {id:'run48-exact',snapshot:null,target:targetA,at:time(48),keep:true},
 {id:'run48-after',snapshot:null,target:targetA,at:time(48,1),keep:true},
];
export const contractDecisions=[
 {snapshot:'target-a-first',target:targetB}, {snapshot:'target-a-first',target:targetA},
 {snapshot:'target-b-first',target:targetB}, {snapshot:'target-a-later',target:targetA},
 {snapshot:'decision-wins-run-key',target:targetB},
 {snapshot:'hour-before',target:targetA}, {snapshot:'hour-edge',target:targetA},
];
// These references are skipped decisions: they supply target identity without pinning retention.
// Membership keeps oldest sample runs. Reporting counts only samples nothing ELSE keeps.
export const expectedReplayMemberIds=['target-a-first','target-b-first','decision-wins-run-key','shared-sample','hour-before','hour-edge','age48-before','age90-after'].sort();
export const expectedKeptRunSnapshotIds=['decision-wins-run-key','shared-sample'].sort();
export const expectedSampleIds=['target-a-first','target-b-first','hour-before','hour-edge','age48-before','age90-after'].sort();
export const expectedEligibleIds=['target-a-later','age90-before','age90-exact'].sort();
export const expectedBeforeSampleIds=[...expectedEligibleIds,...expectedSampleIds].sort();
export const expectedYoungIds=['age48-exact','age48-after'].sort();
export const expectedExpiredRunIds=contractRuns.filter(r=>!r.keep).map(r=>r.id).sort();
export const expectedKeys=Object.fromEntries(contractSnapshots.map(s=>[s.id,s.key]));
