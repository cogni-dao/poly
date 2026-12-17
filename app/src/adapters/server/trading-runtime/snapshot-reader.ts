// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** One existing service-read pool. Bounded READ ONLY query; no container or writer. */
import type { Database } from "@cogni/db-client";
export function createSavedSnapshotReader(db: Database) {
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
				return tx`select c.config, c.revision, d.mode, d.assignment_id, d.algorithm_version_id, d.config_hash, d.input_snapshot_id, d.decided_at, d.intent->'run_facts' as run_facts, d.intent->>'planner_digest' as planner_digest, s.input_contract_version, s.canonical_input
    from poly_algorithm_controls c
    join lateral (select mode,assignment_id,algorithm_version_id,config_hash,input_snapshot_id,decided_at,intent from poly_copy_trade_decisions where billing_account_id=c.billing_account_id and algorithm_id=c.algorithm_id and decided_at >= now()-interval '5 seconds' and decided_at >= c.updated_at and intent->>'code_version'='market-maker/two-sided-v1' and assignment_id like ('market-maker:' || c.environment || ':r' || c.revision || ':%') order by decided_at desc,id desc limit 1) d on true
    join poly_algorithm_input_snapshots s on s.billing_account_id=c.billing_account_id and s.input_snapshot_id=d.input_snapshot_id and s.algorithm_id=c.algorithm_id
    where c.billing_account_id=${request.controlId} and c.environment=${request.environment} and c.algorithm_id='poly.market-maker.two-sided' and c.desired_enabled=1 and octet_length(s.canonical_input::text)<=131072 and octet_length(d.intent::text)<=131072 limit 1`;
			});
			signal.throwIfAborted();
			const r = rows[0];
			if (!r) return null;
			return {
				controlRevision: Number(r.revision),
				mode: r.mode as "live" | "paper",
				config: r.config,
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
