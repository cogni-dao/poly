// Harness only. Target: PR418 832b9a32916f802f8ca23e41ae1617b83eba0a13.
import { expect, it } from 'vitest';
import { runPositionGapLineageRetentionTick, retentionModeFor, type LineageRetentionStore } from '@/features/copy-trade/position-gap-lineage-retention';
import { newDryRunWalk } from '@/features/copy-trade/position-gap-lineage-dry-run';

function fixture() {
  let clock = 0, serial = 0, duration = 10_000, failureAt: 'boundary'|'count'|null = null;
  let pattern: boolean[] = [];
  let failuresLeft = 0, terminal = false, missing: string[] = [], deletes = 0;
  const calls: unknown[] = [], events: unknown[] = [];
  const walk = newDryRunWalk();
  let cutoff = '2026-12-06T00:00:00Z';
  function call(op: string, args: unknown[]) {
    calls.push({op, at: clock, args: structuredClone(args)});
    if(op==='boundary' && pattern.shift()===true){clock+=duration;throw Object.assign(new Error('scripted synthetic timeout'),{code:'57014'});}
    if ((op === 'boundary' && failureAt === 'boundary') || (op === 'count' && failureAt === 'count')) {
      if (failuresLeft-- > 0) { clock += duration; throw Object.assign(new Error('synthetic timeout'), {code:'57014'}); }
    }
  }
  const store: LineageRetentionStore = {
    async missingIndexes(){ return missing; },
    async runTargets(){ return [{billingAccountId:'synthetic-a',targetId:'synthetic-t'}]; },
    async snapshotAccounts(){ return []; },
    async walkCutoff(){ calls.push({op:'cutoff', at:clock}); return cutoff; },
    async maxWalSize(){ return '1GB'; },
    async runWindowBoundary(...args){ call('boundary',args); return terminal ? null : `edge-${++serial}`; },
    async dryRunRuns(...args){ call('count',args); clock += duration; return {eligible:1,keptStatus:0,keptReferenced:0,keptNewest:0}; },
    async snapshotWindowBoundary(){ throw new Error('unexpected snapshot unit'); },
    async dryRunSnapshots(){ throw new Error('unexpected snapshot unit'); },
    async pruneRuns(){ deletes++; throw new Error('DELETE TRIPWIRE'); },
    async pruneSnapshots(){ deletes++; throw new Error('DELETE TRIPWIRE'); },
  };
  const logger: any = {info:(obj:unknown)=>events.push(obj),warn:(obj:unknown)=>events.push(obj),debug(){},error(){},child(){return logger;}};
  return {
    walk,calls,events,get cutoff(){return cutoff;},setCutoff(v:string){cutoff=v;},
    get clock(){return clock;}, get deletes(){return deletes;},
    advanceClock(ms:number){clock+=ms;}, setPattern(p:boolean[]){pattern=p;}, setDuration(ms:number){duration=ms;}, setTerminal(){terminal=true;}, setMissing(){missing=['synthetic-missing'];},
    fail(where:'boundary'|'count',n:number){failureAt=where;failuresLeft=n;},
    async tick(label:string){
      const before=structuredClone(walk), start=clock;
      // No deadlineMs override: exercise actual 150s/30s selection.
      const result=await runPositionGapLineageRetentionTick({store,mode:retentionModeFor('production'),dryRunWalk:walk,now:()=>clock,logger});
      expect(deletes).toBe(0);
      console.log(JSON.stringify({scenario:label,start,end:clock,before,after:walk,result,calls,events},(_k,v)=>v instanceof Map?[...v]:v));
      return result;
    },
  };
}
it('progress150s and resume keep the frozen cutoff and cursor',async()=>{
  const f=fixture(); const a=await f.tick('progress150s');
  expect(f.clock).toBe(150_000);expect(a.hitDeadline).toBe(true);
  expect(f.walk.windows).toBe(15);expect(f.walk.stalled).toBe(false);
  const cursor=f.walk.units![0].after;const callCount=f.calls.length;
  await f.tick('resume150s');expect(f.clock).toBe(300_000);
  const boundary=(f.calls.slice(callCount) as any[]).find(x=>x.op==='boundary');
  expect(boundary.args[1]).toBe(cursor);expect(boundary.args[3]).toBe(f.cutoff);
  expect(f.walk.eligibleRuns).toBe(30);
});
for(const where of ['boundary','count'] as const) it(`two ${where} failures stop and recovery restores150s`,async()=>{
  const f=fixture();f.fail(where,2);await f.tick(`two-failures-${where}`);
  expect(f.walk.windows).toBe(0);expect(f.walk.units![0].after).toBe('-infinity');
  expect(f.walk.units![0].rows).toBe(250);expect(f.walk.stalled).toBe(true);
  expect((f.calls as any[]).filter(x=>x.op==='boundary')).toHaveLength(2);
  // Third failure crosses per-unit threshold on next tick, not the first tick.
  f.fail(where,1);await f.tick(`third-unit-failure-${where}`);
  expect(f.walk.units![0].failed).toBe(true);expect(f.walk.windows).toBe(0);
  await f.tick(`recovery30s-${where}`);expect(f.walk.windows).toBe(3);expect(f.walk.stalled).toBe(false);
  const before=f.clock;await f.tick(`recovered150s-${where}`);expect(f.clock-before).toBe(150_000);
  f.setTerminal();const done=await f.tick(`complete-${where}`);expect(done.dryRun!.complete).toBe(true);
  expect(f.walk.eligibleRuns).toBe(f.walk.windows);
  const calls=f.calls.length;const fresh=await f.tick(`cached-${where}`);
  expect(fresh.dryRunFresh).toBe(true);expect(f.calls.length).toBe(calls);
});
it('stalled30s default prevents another window after crossing deadline',async()=>{
  const f=fixture();f.fail('boundary',2);await f.tick('stall');
  const start=f.clock, before=(f.calls as any[]).filter(x=>x.op==='boundary').length;
  f.setDuration(35_000);const r=await f.tick('stalled30s');
  expect(f.clock-start).toBe(35_000);expect(r.hitDeadline).toBe(true);
  expect((f.calls as any[]).filter(x=>x.op==='boundary').length-before).toBe(1);
  expect(f.walk.stalled).toBe(false);
});
it('a successful window resets consecutive failures',async()=>{
  const f=fixture();f.setPattern([true,false,true,false]);await f.tick('failure-success-failure-control');
  expect(f.walk.windows).toBeGreaterThan(2);expect(f.walk.stalled).toBe(false);
  f.fail('count',1);const windows=f.walk.windows;await f.tick('separated-failure-control');
  expect(f.walk.windows-windows).toBeGreaterThan(2);
});
it('missing indexes refuse all window reads',async()=>{
  const f=fixture();f.setMissing();const r=await f.tick('missing-index-refusal');
  expect(r.skippedMissingIndexes).toEqual(['synthetic-missing']);expect(f.calls).toEqual([]);
});

it('hourly refresh starts a new walk and clears stalled state',async()=>{
 const f=fixture();f.setTerminal();await f.tick('initial-complete');
 expect(f.walk.completedAtMs).not.toBeNull();
 const cutoffs=(f.calls as any[]).filter(x=>x.op==='cutoff').length;
 f.walk.stalled=true;f.setCutoff('2026-12-06T01:00:00Z');f.advanceClock(3_600_000);await f.tick('hourly-refresh');
 expect((f.calls as any[]).filter(x=>x.op==='cutoff').length).toBe(cutoffs+1);
 expect(f.walk.stalled).toBe(false);expect(f.walk.windows).toBe(1);
 expect(f.walk.cutoff).toBe('2026-12-06T01:00:00Z');
 const lastBoundary=(f.calls as any[]).filter(x=>x.op==='boundary').at(-1);expect(lastBoundary.args[3]).toBe(f.cutoff);
 expect((f.events as any[]).some(e=>e.event==='poly.db_retention.dry_run'&&e.complete===true)).toBe(true);
});
