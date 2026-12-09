// Synthetic SQL proof only. No migration, live DSN or production-schema claim.
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { createLineageRetentionStore, runIsExpired, snapshotIsUnreferenced } from '@/features/copy-trade/position-gap-lineage-retention';
import { contractSnapshots,contractRuns,contractDecisions,expectedReplayMemberIds,expectedKeptRunSnapshotIds,expectedSampleIds,expectedEligibleIds,expectedBeforeSampleIds,expectedYoungIds,expectedExpiredRunIds,expectedKeys } from './contract-fixtures';
import { newDryRunWalk, startDryRunWalk, advanceDryRunWalk, summarizeDryRunWalk } from '@/features/copy-trade/position-gap-lineage-dry-run';

const target='00000000-0000-4000-8000-000000000001';
const cutoff='2026-12-06T00:00:00Z', origin=Date.parse('2026-12-08T00:00:00Z');
const at=(hours:number)=>new Date(origin-hours*3600_000).toISOString();
const rows=[
  {id:'orphan-a',account:'a',age:60,algo:'algo-a',contract:'v1',reason:'sample'},
  {id:'orphan-b',account:'a',age:60,algo:'algo-a',contract:'v1',reason:'eligible'},
  {id:'fill',account:'a',age:61,algo:'algo-a',contract:'v1',reason:'fill'},
  {id:'placed',account:'a',age:62,algo:'algo-a',contract:'v1',reason:'decision'},
  {id:'error',account:'a',age:63,algo:'algo-a',contract:'v1',reason:'decision'},
  {id:'failed-run',account:'a',age:64,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'running-run',account:'a',age:65,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'halted-run',account:'a',age:66,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'action-run',account:'a',age:67,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'cohort-run',account:'a',age:68,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'newest-run',account:'a',age:69,algo:'algo-a',contract:'v1',reason:'run'},
  {id:'old-sample',account:'a',age:2200,algo:'algo-b',contract:'v2',reason:'eligible'},
  {id:'skipped-decision',account:'a',age:70,algo:'algo-b',contract:'v2',reason:'sample'},
  {id:'young',account:'a',age:47,algo:'algo-b',contract:'v2',reason:'young'},
  {id:'fill',account:'b',age:61,algo:'algo-a',contract:'v1',reason:'sample'},
];
const tables=['poly_algorithm_input_snapshots','poly_position_gap_runs','poly_copy_trade_fills','poly_copy_trade_decisions','poly_position_gap_actions','poly_position_gap_cohorts'];
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

it('SELECT-only actual store matches an independent fixture oracle at small/large windows',async()=>{
  // Host/DB/roles are constants: no caller-supplied DSN or credentials accepted.
  const setup=postgres('postgres://proof_setup@proof-db:5432/retention_proof',{max:1});
  let reader:ReturnType<typeof postgres>|undefined;
  try {
    const [identity]=await setup`select current_database() as db,current_user as role`;
    expect(identity).toEqual({db:'retention_proof',role:'proof_setup'});
    // Empty database prerequisite prevents accidental reuse of a previously populated service.
    const existing=await setup`select tablename from pg_tables where schemaname='public'`;
    expect(existing).toHaveLength(0);
    await setup.unsafe(`
      CREATE TABLE poly_algorithm_input_snapshots (billing_account_id text,input_snapshot_id text,algorithm_id text,input_contract_version text,canonical_input jsonb,quality jsonb,created_at timestamptz,PRIMARY KEY(billing_account_id,input_snapshot_id));
      CREATE TABLE poly_position_gap_runs (id text PRIMARY KEY,billing_account_id text,target_id uuid,input_snapshot_id text,status text,started_at timestamptz);
      CREATE TABLE poly_copy_trade_fills (billing_account_id text,input_snapshot_id text);
      CREATE TABLE poly_copy_trade_decisions (billing_account_id text,input_snapshot_id text,outcome text,target_id uuid);
      CREATE TABLE poly_position_gap_actions (run_id text);
      CREATE TABLE poly_position_gap_cohorts (created_run_id text);
      CREATE ROLE proof_read LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      ALTER ROLE proof_read SET default_transaction_read_only=on;
      GRANT CONNECT ON DATABASE retention_proof TO proof_read;
      GRANT USAGE ON SCHEMA public TO proof_read;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO proof_read;
    `);
    for(const r of rows) {
      await setup`insert into poly_algorithm_input_snapshots values(${r.account},${r.id},${r.algo},${r.contract},${setup.json({marker:r.id,payload:'synthetic'})},${setup.json({quality:'synthetic'})},${at(r.age)})`;
      if(r.reason==='fill') await setup`insert into poly_copy_trade_fills values(${r.account},${r.id})`;
      if(r.reason==='decision'||r.id==='skipped-decision') await setup`insert into poly_copy_trade_decisions values(${r.account},${r.id},${r.id==='error'?'error':r.id==='skipped-decision'?'skipped':'placed'},${target})`;
      if(r.reason==='run') {
        const status=r.id==='failed-run'?'failed':r.id==='running-run'?'running':r.id==='halted-run'?'halted':'completed';
        const t=r.id==='newest-run'?'00000000-0000-4000-8000-000000000002':target;
        await setup`insert into poly_position_gap_runs values(${r.id},${r.account},${t},${r.id},${status},${at(r.age)})`;
        if(r.id==='action-run') await setup`insert into poly_position_gap_actions values(${r.id})`;
        if(r.id==='cohort-run') await setup`insert into poly_position_gap_cohorts values(${r.id})`;
      }
    }
    await setup`insert into poly_position_gap_runs values('expired','a',${target},null,'completed',${at(100)})`;
    // Give target1 a young newest row so action/cohort references test their own guards.
    await setup`insert into poly_position_gap_runs values('young-control','a',${target},null,'completed',${at(1)})`;
    for(const r of contractSnapshots) await setup`insert into poly_algorithm_input_snapshots values('contract',${r.id},'contract-algo','v1',${setup.json({marker:r.id,payload:r.id.repeat(3)})},${setup.json({q:r.id})},${r.at})`;
    for(const r of contractRuns) await setup`insert into poly_position_gap_runs values(${r.id},'contract',${r.target},${r.snapshot},'completed',${r.at})`;
    for(const r of contractDecisions) await setup`insert into poly_copy_trade_decisions values('contract',${r.snapshot},'skipped',${r.target})`;
    const rawBefore=[];
    for(const table of tables) rawBefore.push([table,await setup.unsafe(`select to_jsonb(t)::text as row from ${table} t order by to_jsonb(t)::text`)]);
    const beforeHash=digest(rawBefore);
    // Independent ID/byte oracle: raw stored datum sizes, no retention predicates/ranks reused.
    const sizes=await setup`select billing_account_id as account,input_snapshot_id as id,(pg_column_size(canonical_input)+pg_column_size(quality))::int as bytes from poly_algorithm_input_snapshots`;
    // H1: remove reconnect authority, not merely the client. Terminate other setup sessions.
    await setup`select pg_terminate_backend(pid) from pg_stat_activity where usename='proof_setup' and pid<>pg_backend_pid()`;
    await setup.unsafe('ALTER ROLE proof_setup NOLOGIN');
    await setup.end();
    const reconnect=postgres('postgres://proof_setup@proof-db:5432/retention_proof',{max:1,connect_timeout:2});
    let reconnectCode:string|null=null;
    try { await reconnect`select 1`; } catch(e:any){reconnectCode=e.code;}
    finally{await reconnect.end().catch(()=>undefined);}
    expect(reconnectCode).toBe('28000'); // Role is not permitted to log in; trust cannot override NOLOGIN.
    reader=postgres('postgres://proof_read@proof-db:5432/retention_proof',{max:1});
    const [id]=await reader`select current_user as role,current_database() as db,current_setting('default_transaction_read_only') as ro`;
    expect(id).toEqual({role:'proof_read',db:'retention_proof',ro:'on'});
    const permissions=await reader`select has_table_privilege(current_user,'poly_algorithm_input_snapshots','DELETE') as del,has_table_privilege(current_user,'poly_algorithm_input_snapshots','INSERT') as ins`;
    expect(permissions[0]).toEqual({del:false,ins:false});
    const db=drizzle(reader), dialect=new PgDialect();
    let active=0,maxActive=0;const statements:unknown[]=[];
    const guarded={transaction:async(fn:any)=>db.transaction(async(tx:any)=>{
      active++;maxActive=Math.max(maxActive,active);
      try{return await fn({execute:async(q:any)=>{
        const rendered=dialect.sqlToQuery(q);
        if(/\b(delete|insert|update|drop|alter|create|truncate|grant|revoke)\b/i.test(rendered.sql)) throw new Error('SQL MUTATION TRIPWIRE');
        const metadata=await tx.execute(sql`select pg_backend_pid() as pid,current_setting('statement_timeout') as timeout,current_user as role`);
        const start=performance.now();const value=await tx.execute(q);
        statements.push({sql:rendered.sql,params:rendered.params,durationMs:performance.now()-start,metadata});return value;
      }});}finally{active--;}
    })};
    const store=createLineageRetentionStore(guarded as any);
    store.pruneRuns=async()=>{throw new Error('DELETE ENTRYPOINT TRIPWIRE');};
    store.pruneSnapshots=async()=>{throw new Error('DELETE ENTRYPOINT TRIPWIRE');};
    const results=[];
    for(const window of [1,1000]) {
      const walk=newDryRunWalk();startDryRunWalk(walk,(await store.runTargets()).filter(t=>t.billingAccountId!=='contract'),['a','b'],origin,cutoff,window);
      await advanceDryRunWalk(store,walk,()=>false);const summary=summarizeDryRunWalk(walk);
      expect(summary.complete).toBe(true);results.push(summary);
    }
    expect(results[0].groups).toEqual(results[1].groups);
    expect(results[0].eligibleRuns).toBe(1);expect(results[0].keptRunsStatus).toBe(3);
    expect(results[0].keptRunsReferenced).toBe(2);expect(results[0].keptRunsNewest).toBe(1);
    expect(results[0].keptSnapshotsFill).toBe(1);expect(results[0].keptSnapshotsDecision).toBe(2);expect(results[0].keptSnapshotsRun).toBe(6);
    const expected=new Map<string,any>();
    for(const r of rows) {
      const key=r.algo+'|'+r.contract;
      const g=expected.get(key)??{algorithmId:r.algo,contractVersion:r.contract,totalRows:0,totalBytes:0,eligibleRows:0,eligibleBytes:0,sampleRows:0,sampleBytes:0};
      const bytes=Number(sizes.find(s=>s.account===r.account&&s.id===r.id)!.bytes);
      g.totalRows++;g.totalBytes+=bytes;
      if(['eligible','sample'].includes(r.reason)){g.eligibleRows++;g.eligibleBytes+=bytes;}
      if(r.reason==='sample'){g.sampleRows++;g.sampleBytes+=bytes;}expected.set(key,g);
    }
    expect([...results[0].groups].sort((a,b)=>a.algorithmId.localeCompare(b.algorithmId))).toEqual([...expected.values()].sort((a,b)=>a.algorithmId.localeCompare(b.algorithmId)));
    // Actual shared delete predicate as SELECT projection only. Independent explicit oracle IDs.
    const expired=await db.execute(sql`select r.id from poly_position_gap_runs r where r.billing_account_id<>'contract' AND ${runIsExpired('r',sql`${cutoff}::timestamptz`)} order by r.id`);
    expect(expired.map((r:any)=>r.id)).toEqual(['expired']);
    const eligible=await db.execute(sql`select s.billing_account_id as account,s.input_snapshot_id as id from poly_algorithm_input_snapshots s where s.billing_account_id<>'contract' AND ${snapshotIsUnreferenced('s',true,sql`${cutoff}::timestamptz`)} order by s.billing_account_id,s.input_snapshot_id`);
    expect(eligible.map((r:any)=>r.account+':'+r.id)).toEqual(rows.filter(r=>['eligible','sample'].includes(r.reason)).map(r=>r.account+':'+r.id).sort());
    // H2: contract cases deliberately use oracle meanings even if pinned source disagrees.
    const contractSizes=Object.fromEntries(sizes.filter(s=>s.account==='contract').map(s=>[s.id,Number(s.bytes)]));
    const bytesOf=(ids:string[])=>ids.reduce((n,id)=>n+contractSizes[id],0);
    const contractExpected={eligibleRows:expectedEligibleIds.length,eligibleBytes:bytesOf(expectedEligibleIds),beforeSampleRows:expectedBeforeSampleIds.length,beforeSampleBytes:bytesOf(expectedBeforeSampleIds),keptRunRows:expectedKeptRunSnapshotIds.length,totalRows:contractSnapshots.length,totalBytes:Object.values(contractSizes).reduce((a,b)=>a+b,0),sampleRows:expectedSampleIds.length,sampleBytes:expectedSampleIds.reduce((n,id)=>n+contractSizes[id],0)};
    expect.soft(expectedSampleIds.every(id=>expectedReplayMemberIds.includes(id)&&!expectedKeptRunSnapshotIds.includes(id))).toBe(true);
    const disjoint=[...expectedKeptRunSnapshotIds,...expectedSampleIds,...expectedEligibleIds,...expectedYoungIds];
    expect.soft([...new Set(disjoint)].sort()).toEqual(contractSnapshots.map(s=>s.id).sort());expect.soft(new Set(disjoint).size).toBe(disjoint.length);
    const contractResults=[];
    for(const window of [1,1000]){
      const walk=newDryRunWalk();startDryRunWalk(walk,(await store.runTargets()).filter(t=>t.billingAccountId==='contract'),['contract'],origin,cutoff,window);
      await advanceDryRunWalk(store,walk,()=>false);const summary=summarizeDryRunWalk(walk);contractResults.push({window,summary});
      expect.soft(summary.complete).toBe(true);
      expect.soft(summary.totalSnapshots).toBe(contractExpected.totalRows);expect.soft(summary.totalSnapshotBytes).toBe(contractExpected.totalBytes);
      expect.soft(summary.sampleRows).toBe(contractExpected.sampleRows);expect.soft(summary.sampleBytes).toBe(contractExpected.sampleBytes);
      expect.soft(summary.eligibleSnapshots).toBe(contractExpected.eligibleRows);expect.soft(summary.eligibleSnapshotBytes).toBe(contractExpected.eligibleBytes);
      expect.soft(summary.eligibleSnapshotsBeforeSample).toBe(contractExpected.beforeSampleRows);expect.soft(summary.eligibleSnapshotBytesBeforeSample).toBe(contractExpected.beforeSampleBytes);
      expect.soft(summary.keptSnapshotsRun).toBe(contractExpected.keptRunRows);
      expect.soft(summary.groups).toEqual([{algorithmId:'contract-algo',contractVersion:'v1',totalRows:contractExpected.totalRows,totalBytes:contractExpected.totalBytes,eligibleRows:contractExpected.beforeSampleRows,eligibleBytes:contractExpected.beforeSampleBytes,sampleRows:contractExpected.sampleRows,sampleBytes:contractExpected.sampleBytes}]);
    }
    const runProjection=sql`select r.id from poly_position_gap_runs r where r.billing_account_id='contract' AND ${runIsExpired('r',sql`${cutoff}::timestamptz`)} order by r.id`;
    const actualExpired=await db.execute(runProjection);
    expect.soft(actualExpired.map((r:any)=>r.id)).toEqual(expectedExpiredRunIds);
    // Freeze target identities from independent reference inputs before hypothetical removals.
    const keysBefore=Object.fromEntries(contractSnapshots.map(s=>{
      const decisions=contractDecisions.filter(d=>d.snapshot===s.id).map(d=>d.target).sort();
      const runs=contractRuns.filter(r=>r.snapshot===s.id).map(r=>r.target).sort();
      return [s.id,decisions[0]??runs[0]??'orphan'];
    }));
    expect.soft(keysBefore).toEqual(expectedKeys);
    const frozenKeys=structuredClone(keysBefore);
    const survivors=contractRuns.filter(r=>!expectedExpiredRunIds.includes(r.id));
    const keysAfter=Object.fromEntries(contractSnapshots.map(s=>{
      const ds=contractDecisions.filter(d=>d.snapshot===s.id).map(d=>d.target).sort();
      const rs=survivors.filter(r=>r.snapshot===s.id).map(r=>r.target).sort();
      return [s.id,ds[0]??rs[0]??'orphan'];
    }));
    expect.soft(keysAfter).toEqual(frozenKeys);
    // Execute unchanged store SQL over a SELECT-only hypothetical run-removal relation.
    // The prefix shadows only the runs relation. No DELETE/temporary table or writer exists.
    const original=await store.dryRunSnapshots('contract','-infinity','infinity',cutoff);
    const {dryRunSnapshotsStatement}=await import('@/features/copy-trade/position-gap-lineage-retention');
    const query=dialect.sqlToQuery(dryRunSnapshotsStatement('contract','-infinity','infinity',cutoff));
    const shadow=query.sql.replace(/^WITH /, "WITH poly_position_gap_runs AS (SELECT * FROM public.poly_position_gap_runs WHERE id NOT IN ('shared-later','null-old','run48-before')), ");
    const hypothetical=await reader.unsafe(shadow,query.params as any[]);
    const afterEligibleBefore=hypothetical.reduce((n,r)=>n+Number(r.eligible_rows),0),afterEligibleBytesBefore=hypothetical.reduce((n,r)=>n+Number(r.eligible_bytes),0);
    const afterSampleRows=hypothetical.reduce((n,r)=>n+Number(r.sample_rows),0),afterSampleBytes=hypothetical.reduce((n,r)=>n+Number(r.sample_bytes),0);
    expect.soft(afterSampleRows).toBe(contractExpected.sampleRows);expect.soft(afterSampleBytes).toBe(contractExpected.sampleBytes);
    expect.soft(afterEligibleBefore-afterSampleRows).toBe(contractExpected.eligibleRows);expect.soft(afterEligibleBytesBefore-afterSampleBytes).toBe(contractExpected.eligibleBytes);
    const rights=[];for(const table of tables)rights.push({table,...(await reader`select has_table_privilege(current_user,${table},'INSERT') as ins,has_table_privilege(current_user,${table},'UPDATE') as upd,has_table_privilege(current_user,${table},'DELETE') as del`)[0]});
    const setupSessions=await reader`select count(*)::int as n from pg_stat_activity where usename='proof_setup'`;
    expect.soft(setupSessions[0].n).toBe(0);
    const membership=await reader`select count(*)::int as n from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname='proof_read'`;
    expect.soft(membership[0].n).toBe(0);
    const roles=await reader`select rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb from pg_roles where rolname in ('proof_setup','proof_read') order by rolname`;
    expect.soft(roles.find(r=>r.rolname==='proof_setup')!.rolcanlogin).toBe(false);
    expect.soft(roles.find(r=>r.rolname==='proof_read')!.rolsuper).toBe(false);
    expect.soft(rights.every(r=>!r.ins&&!r.upd&&!r.del)).toBe(true);
    const backend=await reader`select pg_backend_pid() as pid,current_user as role,current_setting('transaction_read_only') as ro`;
    console.log(JSON.stringify({scenario:'contract-boundaries-and-keys',contractSnapshots,contractRuns,expectedReplayMemberIds,expectedKeptRunSnapshotIds,expectedSampleIds,expectedEligibleIds,expectedBeforeSampleIds,expectedYoungIds,expectedExpiredRunIds,contractExpected,contractResults,actualExpired,keysBefore,keysAfter,frozenKeys,original,hypothetical,afterSampleRows,afterSampleBytes,reconnectCode,setupSessions,membership,roles,rights,backend,limit:'Pinned source does not expose selected sample IDs/keys: aggregate byte oracle tests contract selection; exact production key-selection remains UNPROVEN if counts disagree. Retain failures, do not rewrite expectations.'}));
    const after=[];for(const table of tables)after.push([table,await reader.unsafe(`select to_jsonb(t)::text as row from ${table} t order by to_jsonb(t)::text`)]);
    expect(digest(after)).toBe(beforeHash);expect(maxActive).toBe(1);
    console.log(JSON.stringify({scenario:'synthetic-sql',fixture:rows,fixtureHash:digest(rows),beforeHash,afterHash:digest(after),identity:id,permissions,results,expected:[...expected.values()],statements,maxActive,toastCounters:'UNPROVEN: no counter probe in this harness; native/production-scale and full schema/FK proof excluded'}));
  } finally { await setup.end().catch(()=>undefined);if(reader)await reader.end(); }
});
