// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** One existing service-read pool. Bounded READ ONLY query; no container or writer. */
import type { Database } from "@cogni/db-client";
export function createSavedSnapshotReader(
	db: Database,
	fixture?: { accountId: string; ownerId: string },
) {
	return {
		async read(
			request: { controlId: string; environment: string },
			signal: AbortSignal,
			deadlineAt: number,
		) {
			const assertLifetime = () => {
				signal.throwIfAborted();
				if (Date.now() >= deadlineAt)
					throw new Error("runtime_deadline_exceeded");
			};
			assertLifetime();
			const rows = await db.$client.begin("read only", async (tx) => {
				assertLifetime();
				await tx`select set_config('statement_timeout',${String(Math.max(1, Math.min(2500, deadlineAt - Date.now())))},true)`;
				assertLifetime();
				return tx`select c.billing_account_id, c.config, c.revision, d.id, d.correlation_id, d.intent->>'implementation_revision' as implementation_revision, d.intent->>'run_input_hash' as run_input_hash, d.intent->>'code_version' as code_version, d.intent->>'trigger_kind' as trigger_kind, d.intent->>'trigger_reason' as trigger_reason, d.intent->'trigger_observed_at_ms' as trigger_observed_at_ms, d.intent->'effective_config' as effective_config, d.mode, d.assignment_id, d.algorithm_version_id, d.config_hash, d.input_snapshot_id, d.decided_at, d.intent->'run_facts' as run_facts, d.intent->>'planner_digest' as planner_digest, s.input_contract_version, s.canonical_input
    from poly_algorithm_controls c
    join lateral (select id,correlation_id,mode,assignment_id,algorithm_version_id,config_hash,input_snapshot_id,decided_at,intent from poly_copy_trade_decisions where billing_account_id=c.billing_account_id and algorithm_id=c.algorithm_id and decided_at >= now()-interval '5 seconds' and decided_at >= c.updated_at and intent->>'code_version'='market-maker/two-sided-v1' and assignment_id like ('market-maker:' || c.environment || ':r' || c.revision || ':%') order by decided_at desc,id desc limit 1) d on true
    join poly_algorithm_input_snapshots s on s.billing_account_id=c.billing_account_id and s.input_snapshot_id=d.input_snapshot_id and s.algorithm_id=c.algorithm_id
    where c.billing_account_id=${request.controlId} and c.environment=${request.environment} and c.algorithm_id='poly.market-maker.two-sided' and c.desired_enabled=1
 and (${!fixture} or (c.billing_account_id=${fixture?.accountId ?? "00000000-0000-0000-0000-000000000000"} and d.mode='paper' and exists (select 1 from billing_accounts a join users u on u.id=a.owner_user_id join poly_wallet_connections w on w.billing_account_id=a.id where a.id=c.billing_account_id and a.owner_user_id=${fixture?.ownerId ?? "00000000-0000-0000-0000-000000000000"} and u.wallet_address is null and w.kind='paper' and w.revoked_at is null and w.created_by_user_id=a.owner_user_id and w.custodial_consent_actor_id=a.owner_user_id)))
 and octet_length(s.canonical_input::text)<=131072 and octet_length(d.intent::text)<=131072 limit 1`;
			});
			signal.throwIfAborted();
			const r = rows[0];
			if (!r) return null;
			return {
				controlRevision: Number(r.revision),
				accountId: String(r.billing_account_id),
				codeVersion: r.code_version,
				sourceRun: {
					decisionId: r.id,
					correlationId: r.correlation_id,
					decidedAtMs: new Date(r.decided_at).getTime(),
					implementationRevision: r.implementation_revision,
					inputHash: r.run_input_hash,
					trigger: {
						kind: r.trigger_kind,
						reason: r.trigger_reason,
						observedAtMs: r.trigger_observed_at_ms,
					},
				},
				mode: r.mode as "live" | "paper",
				config: r.config,
				effectiveConfig: r.effective_config,
				canonicalInput: r.canonical_input,
				runFacts: r.run_facts,
				assignmentId: String(r.assignment_id),
				algorithmVersionId: String(r.algorithm_version_id),
				configHash: String(r.config_hash),
				inputSnapshotId: String(r.input_snapshot_id),
				inputContractVersion: String(r.input_contract_version),
				plannerDigest: String(r.planner_digest),
				decidedAtMs: new Date(r.decided_at).getTime(),
			};
		},
	};
}
