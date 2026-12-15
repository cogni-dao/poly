// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/pnl-condition-digest-backfill`
 * Purpose: Resumable service-role PK-keyset backfill populating
 *   `poly_copy_trade_fills.pnl_condition_digest` for pre-Stage-A rows under
 *   active `FORCE ROW LEVEL SECURITY` (task.1791071044).
 * Scope: Bounded `service_poly` (`BYPASSRLS`) transactions only. Does not alter
 *   economic facts, disable RLS, or touch venue APIs.
 * Invariants:
 *   - SERVICE_ROLE_REQUIRED: `poly_copy_trade_fills` enforces `FORCE RLS`;
 *     callers must inject a `BYPASSRLS` (`service_poly`) database handle.
 *   - BOUNDED_CONCESSION: short per-batch `statement_timeout` (default 2s),
 *     `lock_timeout` (1s), `FOR UPDATE OF f SKIP LOCKED`, and inter-batch
 *     yield so shared `serviceMax = 1` pools never starve maker control calls.
 *   - TAIL_CONVERGENCE: confirms `WHERE pnl_condition_digest IS NULL LIMIT 1`
 *     is empty before reporting `completed: true`; restarts sweep if skipped
 *     concurrently locked rows remain.
 * Side-effects: DB reads/updates on `poly_copy_trade_fills.pnl_condition_digest`.
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design,
 *   https://poly.cognidao.org/work/items/task.1791071044
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

export type PnlDigestBackfillDb =
	| NodePgDatabase<Record<string, unknown>>
	| PostgresJsDatabase<Record<string, unknown>>;

export interface PnlDigestBackfillOptions {
	logger?: LoggerPort;
	signal?: AbortSignal;
	batchSize?: number;
	pauseMs?: number;
	statementTimeoutMs?: number;
	lockTimeoutMs?: number;
	maxBatchesPerPass?: number;
	maxPasses?: number;
}

export interface PnlDigestBackfillResult {
	completed: boolean;
	aborted: boolean;
	updated: number;
	batches: number;
	passes: number;
}

type Cursor = {
	accountId: string;
	targetId: string;
	fillId: string;
};

type BatchRow = {
	scanned: number | string;
	updated: number | string;
	next_acct: string | null;
	next_tgt: string | null;
	next_fill: string | null;
};

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function hasNullDigest(
	db: PnlDigestBackfillDb,
	statementTimeoutMs: number,
): Promise<boolean> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql.raw(`SET LOCAL statement_timeout = ${statementTimeoutMs}`),
		);
		const rows = rowsOf<{ present: number }>(
			await tx.execute(sql`
				SELECT 1 AS present
				FROM poly_copy_trade_fills
				WHERE pnl_condition_digest IS NULL
				LIMIT 1
			`),
		);
		return rows.length > 0;
	});
}

async function runKeysetBatch(
	db: PnlDigestBackfillDb,
	args: {
		cursor: Cursor | null;
		batchSize: number;
		statementTimeoutMs: number;
		lockTimeoutMs: number;
	},
): Promise<{
	scanned: number;
	updated: number;
	nextCursor: Cursor | null;
}> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql.raw(`SET LOCAL statement_timeout = ${args.statementTimeoutMs}`),
		);
		await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${args.lockTimeoutMs}`));
		const pageWhere = args.cursor
			? sql`WHERE (billing_account_id, target_id, fill_id) > (${args.cursor.accountId}, ${args.cursor.targetId}::uuid, ${args.cursor.fillId})`
			: sql``;
		const rows = rowsOf<BatchRow>(
			await tx.execute(sql`
				WITH page AS (
					SELECT billing_account_id, target_id, fill_id
					FROM poly_copy_trade_fills
					${pageWhere}
					ORDER BY billing_account_id, target_id, fill_id
					LIMIT ${args.batchSize}
				),
				target AS (
					SELECT f.billing_account_id, f.target_id, f.fill_id
					FROM poly_copy_trade_fills f
					JOIN page p USING (billing_account_id, target_id, fill_id)
					WHERE f.pnl_condition_digest IS NULL
					FOR UPDATE OF f SKIP LOCKED
				),
				upd AS (
					UPDATE poly_copy_trade_fills f
					SET pnl_condition_digest = md5(lower(COALESCE(
						NULLIF(f.attributes->>'condition_id', ''),
						regexp_replace(f.market_id, '^prediction-market:polymarket:', '')
					)))
					FROM target t
					WHERE f.billing_account_id = t.billing_account_id
						AND f.target_id = t.target_id
						AND f.fill_id = t.fill_id
					RETURNING 1
				)
				SELECT
					(SELECT count(*)::int FROM page) AS scanned,
					(SELECT count(*)::int FROM upd) AS updated,
					(SELECT billing_account_id FROM page ORDER BY billing_account_id DESC, target_id DESC, fill_id DESC LIMIT 1) AS next_acct,
					(SELECT target_id::text FROM page ORDER BY billing_account_id DESC, target_id DESC, fill_id DESC LIMIT 1) AS next_tgt,
					(SELECT fill_id FROM page ORDER BY billing_account_id DESC, target_id DESC, fill_id DESC LIMIT 1) AS next_fill
			`),
		);
		const row = rows[0];
		if (!row) return { scanned: 0, updated: 0, nextCursor: null };
		const scanned = Number(row.scanned);
		const updated = Number(row.updated);
		const nextCursor =
			row.next_acct && row.next_tgt && row.next_fill
				? {
						accountId: row.next_acct,
						targetId: row.next_tgt,
						fillId: row.next_fill,
					}
				: null;
		return { scanned, updated, nextCursor };
	});
}

/**
 * Drain all `pnl_condition_digest IS NULL` rows on `poly_copy_trade_fills`
 * in bounded, resumable PK-keyset transactions.
 */
export async function backfillPnlConditionDigest(
	db: PnlDigestBackfillDb,
	options: PnlDigestBackfillOptions = {},
): Promise<PnlDigestBackfillResult> {
	const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 500));
	const pauseMs = Math.max(0, Math.trunc(options.pauseMs ?? 50));
	const statementTimeoutMs = Math.max(
		100,
		Math.trunc(options.statementTimeoutMs ?? 2_000),
	);
	const lockTimeoutMs = Math.max(
		100,
		Math.trunc(options.lockTimeoutMs ?? 1_000),
	);
	const maxBatchesPerPass = Math.max(
		1,
		Math.trunc(options.maxBatchesPerPass ?? 10_000),
	);
	const maxPasses = Math.max(1, Math.trunc(options.maxPasses ?? 3));

	if (options.signal?.aborted) {
		return {
			completed: false,
			aborted: true,
			updated: 0,
			batches: 0,
			passes: 0,
		};
	}

	if (!(await hasNullDigest(db, statementTimeoutMs))) {
		return {
			completed: true,
			aborted: false,
			updated: 0,
			batches: 0,
			passes: 0,
		};
	}

	let totalUpdated = 0;
	let totalBatches = 0;
	let passes = 0;

	for (let pass = 1; pass <= maxPasses; pass += 1) {
		passes = pass;
		let cursor: Cursor | null = null;
		for (let batch = 0; batch < maxBatchesPerPass; batch += 1) {
			if (options.signal?.aborted) {
				return {
					completed: false,
					aborted: true,
					updated: totalUpdated,
					batches: totalBatches,
					passes,
				};
			}
			const res = await runKeysetBatch(db, {
				cursor,
				batchSize,
				statementTimeoutMs,
				lockTimeoutMs,
			});
			totalUpdated += res.updated;
			totalBatches += 1;
			cursor = res.nextCursor;
			if (res.scanned < batchSize || !cursor) break;
			await sleepAbortable(pauseMs, options.signal);
		}
		if (!(await hasNullDigest(db, statementTimeoutMs))) {
			return {
				completed: true,
				aborted: false,
				updated: totalUpdated,
				batches: totalBatches,
				passes,
			};
		}
		await sleepAbortable(pauseMs, options.signal);
	}

	options.logger?.warn?.(
		{
			event: "poly.pnl_digest.backfill_incomplete",
			updated: totalUpdated,
			batches: totalBatches,
			passes,
		},
		"pnl_condition_digest backfill hit pass budget with NULL rows remaining",
	);
	return {
		completed: false,
		aborted: false,
		updated: totalUpdated,
		batches: totalBatches,
		passes,
	};
}
