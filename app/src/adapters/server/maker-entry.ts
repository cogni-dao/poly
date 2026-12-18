// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { sql } from "drizzle-orm";
import type { MakerEntryScope, WriteMakerEntry } from "@/ports";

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
			if (!current()) return false;
			const admission = e.phase === "entering" || e.phase === "active";
			const spent = admission || e.phase === "spent" ? e.expiresAtMs : null;
			const [result] = await tx.execute(sql`
			 with control as materialized (
			  select billing_account_id, environment, algorithm_id, revision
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
			   and (${e.phase !== "active"}::boolean or exists(
			   select from prior where phase in ('entering','active') and control_revision=${e.revision}
			    and config_hash=${scope.configHash} and planner_digest=${scope.plannerDigest}
			    and armed_at_ms=${e.armedAtMs} and entered_at_ms=${e.enteredAtMs}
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
			     or (s.phase='entering' and excluded.phase='active'
			         and s.entered_at_ms=excluded.entered_at_ms and s.armed_at_ms=excluded.armed_at_ms))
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
