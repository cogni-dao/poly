// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/coverage-canary-reads`
 * Purpose: The two bounded SQL reads behind the mirror coverage canary (task.1791071017): which target transactions a fill-driven tenant decided in a window, and how fresh a position-gap tenant's latest completed reconcile snapshot is.
 * Scope: Service-role reads only (the canary spans tenants). One short transaction per read with a local `statement_timeout`; each read is one statement on the single service-pool connection the job already shares. No writes.
 * Invariants:
 *   - BOUNDED_READS — a `decided_at` range, the tenant + target equality keys and a row ceiling; `statement_timeout` is `COVERAGE_READ_TIMEOUT_MS`. The decisions read returns one more row than the ceiling so truncation is observed, not guessed.
 *   - DECISION_FILL_ID_SHAPE — a chain decision's `fill_id` is `chain:<txHash>:<logIndex>:<side>`; the tx is the second `:` field, lowercased.
 *   - RECONCILE_IS_RUN_LEVEL — `poly_position_gap_runs` rows with status `completed` or `skipped`, started in the window, and a non-null `target_snapshot_as_of`. `halted` and `failed` runs reconciled nothing.
 * Side-effects: IO (SELECT).
 * Links: ./coverage-canary.ts, app/src/adapters/server/db/migrations/0081_position_gap_v3_runtime.sql
 * @internal
 */

import { type SQL, sql } from "drizzle-orm";
import { COVERAGE_MAX_DECISION_TXS } from "./coverage-canary";
import { targetIdFromWallet } from "./target-id";

export const COVERAGE_READ_TIMEOUT_MS = 10_000;

type Executor = {
	execute: (query: SQL) => Promise<unknown>;
	transaction: <R>(cb: (tx: Executor) => Promise<R>) => Promise<R>;
};

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

async function withTimeout<T>(
	db: Executor,
	fn: (tx: Executor) => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql.raw(`SET LOCAL statement_timeout = ${COVERAGE_READ_TIMEOUT_MS}`),
		);
		return fn(tx);
	});
}

export function createCoverageDbReads(deps: { db: unknown }): {
	readDecisionTxs: (args: {
		billingAccountId: string;
		targetWallet: string;
		sinceMs: number;
		untilMs: number;
	}) => Promise<{ txHashes: ReadonlySet<string>; truncated: boolean }>;
	readLatestReconcileAsOfMs: (args: {
		billingAccountId: string;
		targetWallet: string;
		sinceMs: number;
		untilMs: number;
	}) => Promise<number | null>;
} {
	const db = deps.db as Executor;
	return {
		async readDecisionTxs(args) {
			const targetId = targetIdFromWallet(args.targetWallet as `0x${string}`);
			const since = new Date(args.sinceMs).toISOString();
			const until = new Date(args.untilMs).toISOString();
			const result = await withTimeout(db, (tx) =>
				tx.execute(sql`
					SELECT DISTINCT lower(split_part(d.fill_id, ':', 2)) AS tx_hash
					FROM poly_copy_trade_decisions d
					WHERE d.billing_account_id = ${args.billingAccountId}
					  AND d.target_id = ${targetId}::uuid
					  AND d.decided_at >= ${since}::timestamptz
					  AND d.decided_at < ${until}::timestamptz
					  AND d.fill_id LIKE 'chain:%'
					LIMIT ${COVERAGE_MAX_DECISION_TXS + 1}
				`),
			);
			const rows = rowsOf<{ tx_hash: string }>(result);
			const truncated = rows.length > COVERAGE_MAX_DECISION_TXS;
			return {
				txHashes: new Set(rows.map((r) => r.tx_hash)),
				truncated,
			};
		},
		async readLatestReconcileAsOfMs(args) {
			const targetId = targetIdFromWallet(args.targetWallet as `0x${string}`);
			const since = new Date(args.sinceMs).toISOString();
			const until = new Date(args.untilMs).toISOString();
			const result = await withTimeout(db, (tx) =>
				tx.execute(sql`
					SELECT max(r.target_snapshot_as_of) AS as_of
					FROM poly_position_gap_runs r
					WHERE r.billing_account_id = ${args.billingAccountId}
					  AND r.target_id = ${targetId}::uuid
					  AND r.status IN ('completed', 'skipped')
					  AND r.target_snapshot_as_of IS NOT NULL
					  AND r.started_at >= ${since}::timestamptz
					  AND r.started_at < ${until}::timestamptz
				`),
			);
			const row = rowsOf<{ as_of: Date | string | null }>(result)[0];
			if (!row || row.as_of === null || row.as_of === undefined) return null;
			const ms = (
				row.as_of instanceof Date ? row.as_of : new Date(row.as_of)
			).getTime();
			return Number.isFinite(ms) ? ms : null;
		},
	};
}
