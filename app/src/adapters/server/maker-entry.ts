// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import type { MakerEntry, MakerEntryScope, WriteMakerEntry } from "@/ports";

/** Local deadlines also cover table locks and concurrent insert conflicts.
 * Keep polling off this path. One guarded upsert per lifecycle change. */
export function makerEntryWriter(
	db: Database,
	scope: MakerEntryScope,
): WriteMakerEntry {
	return async (e, current) =>
		db.transaction(async (tx) => {
			await tx.execute(
				sql`select set_config('statement_timeout','2500ms',true),set_config('lock_timeout','250ms',true)`,
			);
			if (!current()) return "stale";
			const admission = e.phase === "entering" || e.phase === "active";
			const spent = admission || e.phase === "spent" ? e.expiresAtMs : null;
			const [result] = await tx.execute(sql`
			 with control as materialized (
			  select billing_account_id, environment, algorithm_id, revision,
			   coalesce(enabled_revision, revision) enabled_from
			  from poly_algorithm_controls
			  where billing_account_id=${scope.billingAccountId} and environment=${scope.environment}
			   and algorithm_id=${scope.algorithmId} and revision=${e.revision}
			   and (${!admission}::boolean or desired_enabled=1)
			  for share nowait
			 ), prior as materialized (
			  select s.* from poly_maker_runtime_state s join control c
			  using (billing_account_id,environment,algorithm_id)
			  where s.condition_id=${e.conditionId} for update of s nowait
			 ), changed as (
			  insert into poly_maker_runtime_state as s
			  (billing_account_id,environment,algorithm_id,condition_id,
			   control_revision,config_hash,planner_digest,phase,event_id,event_slug,sport_tag,
			   requires_live_period,start_ms,end_ms,tokens,armed_at_ms,entered_at_ms,spent_until_ms,expires_at)
			  select billing_account_id,environment,algorithm_id,${e.conditionId},
			   revision,${scope.configHash},${scope.plannerDigest},${e.phase},${e.eventId},${e.eventSlug},${e.sport},
			   ${e.requiresLivePeriod},${e.startMs},${e.endMs},${JSON.stringify(e.tokens)}::jsonb,
			   ${e.armedAtMs},${e.enteredAtMs},${spent},${new Date(e.expiresAtMs).toISOString()}::timestamptz
			  from control
			  where not exists(select from prior where control_revision > ${e.revision})
			   -- bug.5306: both times identify the admission, which lives from the last
			   -- enable until Off; a new lane (new revision, config or planner) re-stamps
			   -- an active record it adopted.
			   and (${e.phase !== "active"}::boolean or exists(
			   select from prior p join control c using (billing_account_id,environment,algorithm_id)
			    where p.phase in ('entering','active') and p.control_revision >= c.enabled_from
			    and p.armed_at_ms=${e.armedAtMs} and p.entered_at_ms=${e.enteredAtMs}
			  ))
			  on conflict (billing_account_id,environment,algorithm_id,condition_id) do update set
			   (control_revision,config_hash,planner_digest,phase,event_id,event_slug,sport_tag,
			    requires_live_period,start_ms,end_ms,tokens,armed_at_ms,entered_at_ms,spent_until_ms,expires_at,
			    rank_strikes,over_checks,last_fill_at_by_token,updated_at) =
			   (excluded.control_revision,excluded.config_hash,excluded.planner_digest,excluded.phase,
			    excluded.event_id,excluded.event_slug,excluded.sport_tag,excluded.requires_live_period,
			    excluded.start_ms,excluded.end_ms,excluded.tokens,excluded.armed_at_ms,
			    excluded.entered_at_ms,excluded.spent_until_ms,excluded.expires_at,0,0,null,now())
			  where s.control_revision <= excluded.control_revision and (s.control_revision,s.config_hash,s.planner_digest,s.phase,s.armed_at_ms,
			         s.entered_at_ms,s.start_ms,s.end_ms,s.event_id,s.event_slug,s.tokens,s.requires_live_period)
			   is distinct from (excluded.control_revision,excluded.config_hash,excluded.planner_digest,
			    excluded.phase,excluded.armed_at_ms,excluded.entered_at_ms,excluded.start_ms,excluded.end_ms,excluded.event_id,excluded.event_slug,excluded.tokens,excluded.requires_live_period)
			   and (s.control_revision < excluded.control_revision or s.config_hash <> excluded.config_hash
			     or s.planner_digest <> excluded.planner_digest or s.expires_at <= now()
			     or s.phase in ('armed','unarmed') or (excluded.phase='spent' and s.armed_at_ms=excluded.armed_at_ms)
			     or (s.phase='entering' and excluded.phase in ('active','unarmed')
			         and s.entered_at_ms=excluded.entered_at_ms and s.armed_at_ms=excluded.armed_at_ms
			         and (excluded.phase='active' or s.control_revision=excluded.control_revision)))
			  returning 1
			 )
			 select exists(select from changed) as written, exists(
			   select from prior where control_revision=${e.revision} and config_hash=${scope.configHash}
			    and planner_digest=${scope.plannerDigest} and phase=${e.phase}
			    and event_id=${e.eventId} and event_slug=${e.eventSlug} and tokens=${JSON.stringify(e.tokens)}::jsonb
			    and start_ms=${e.startMs} and end_ms=${e.endMs} and requires_live_period=${e.requiresLivePeriod}
			    and armed_at_ms=${e.armedAtMs} and entered_at_ms is not distinct from ${e.enteredAtMs}::bigint
			 ) as unchanged
 `);
			return result?.written
				? "written"
				: result?.unchanged
					? "unchanged"
					: false;
		});
}

/** A game admitted since the last enable survives every later revision until Off
 * (bug.5306): active rows load from `enabledRevision` on, any config or planner
 * digest, and the lane restores each through its one path; spent rows load from the
 * same bound at the current digest, so a barred game stays barred; armed and
 * entering rows need the current revision, config and digest. A null
 * `enabledRevision` reads as `revision` (today's rule). Limit the boot read without
 * changing the pool. */
export async function readMakerEntries(
	db: Database,
	scope: MakerEntryScope,
	revision: number,
	enabledRevision: number | null = null,
): Promise<MakerEntry[]> {
	const from = Math.min(enabledRevision ?? revision, revision);
	const rows = await db.transaction(async (tx) => {
		await tx.execute(sql`select set_config('statement_timeout','2500ms',true)`);
		return tx.execute(sql`
 select condition_id,phase,event_id,event_slug,sport_tag,requires_live_period,
 start_ms,end_ms,tokens,armed_at_ms,entered_at_ms,extract(epoch from expires_at)*1000 expiry,planner_digest
 from poly_maker_runtime_state
 where billing_account_id=${scope.billingAccountId} and environment=${scope.environment}
 and algorithm_id=${scope.algorithmId}
 and control_revision>=${from} and control_revision<=${revision}
 and (phase = 'active'
  or (phase = 'spent' and planner_digest=${scope.plannerDigest})
  or (control_revision=${revision} and config_hash=${scope.configHash} and planner_digest=${scope.plannerDigest}))
 and expires_at>now() and phase in ('active','armed','spent','entering')
 and armed_at_ms > 0 and armed_at_ms <= extract(epoch from now())*1000
 and (phase <> 'active' or (entered_at_ms>=armed_at_ms and entered_at_ms<=extract(epoch from now())*1000))
 order by case phase when 'active' then 0 when 'armed' then 1 else 2 end,
 entered_at_ms desc nulls last, start_ms, condition_id limit 200`);
	});
	return rows.flatMap((row) => {
		const tokens = row.tokens;
		if (
			!row.condition_id ||
			!row.event_id ||
			!row.event_slug ||
			!row.start_ms ||
			!row.end_ms ||
			!Array.isArray(tokens) ||
			tokens.length !== 2 ||
			!tokens.every(
				(t) =>
					typeof t?.tokenId === "string" &&
					t.tokenId &&
					typeof t.outcome === "string",
			) ||
			tokens[0].tokenId === tokens[1].tokenId
		)
			return [];
		return [
			{
				conditionId: String(row.condition_id),
				revision,
				phase: row.phase as MakerEntry["phase"],
				eventId: String(row.event_id),
				eventSlug: String(row.event_slug),
				sport: String(row.sport_tag),
				requiresLivePeriod: row.requires_live_period === true,
				startMs: Number(row.start_ms),
				endMs: Number(row.end_ms),
				tokens,
				armedAtMs: Number(row.armed_at_ms),
				enteredAtMs:
					row.entered_at_ms === null ? null : Number(row.entered_at_ms),
				expiresAtMs: Number(row.expiry),
				plannerDigest: String(row.planner_digest),
			},
		];
	});
}
