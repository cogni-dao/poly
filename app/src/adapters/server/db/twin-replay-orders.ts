// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/twin-replay-orders`
 * Purpose: Service-pool persistence and bounded retention helpers for `poly_twin_replay_orders`
 *   (task.1791071199): the per-order replay facts read by `poly.twin-fidelity@1`.
 * Scope: Table constants, row input contract, idempotent batched upsert, and bounded ctid
 *   retention delete. No scheduling, no calculator maths, no HTTP.
 * Invariants:
 *   - SERVICE_ROLE_ONLY: table has RLS enabled and forced with no policy; callers must pass
 *     the service pool's `postgres.js` client.
 *   - FINAL_NEVER_REVERTS_TO_PENDING: upserts guard with `(existing.state <> 'final' OR EXCLUDED.state = 'final')`
 *     and `IS DISTINCT FROM`, so re-reads are idempotent and never clobber a finalized row.
 *   - BOUNDED_STATEMENTS: every transaction runs `SET LOCAL statement_timeout = '2s'`; upserts
 *     batch at most 200 rows per statement and retention deletes at most 5,000 rows per call.
 * Side-effects: short write transactions on the service pool.
 * Links: packages/db-schema/src/twin-replay-orders.ts, https://poly.cognidao.org/knowledge/paper-metric-set, work/items/task.1791071199
 * @public
 */

import type { Sql } from "postgres";

/** Constant identifying the pinned replay engine (`nautilus_trader[polymarket]==1.231.0`). */
export const TWIN_REPLAY_ENGINE_VERSION = "nautilus-1.231.0-v1";

/** Four 7-day windows from `observed_at` (`task.1791071199` Store decision). */
export const TWIN_REPLAY_RETENTION_DAYS = 28;

export const TWIN_REPLAY_UPSERT_BATCH_SIZE = 200;
export const TWIN_REPLAY_RETENTION_BATCH_SIZE = 5_000;

export const TWIN_REPLAY_SOURCES = ["live", "paper"] as const;
export type TwinReplaySource = (typeof TWIN_REPLAY_SOURCES)[number];

export const TWIN_REPLAY_STATES = ["pending", "final"] as const;
export type TwinReplayState = (typeof TWIN_REPLAY_STATES)[number];

export const TWIN_REPLAY_EXCLUSION_REASONS = [
	"no_tape",
	"tape_gap",
	"no_receipt_times",
	"cancel_unanchored",
	"open_at_end",
	"fill_incomplete",
	"version_unjournaled",
] as const;
export type TwinReplayExclusionReason =
	(typeof TWIN_REPLAY_EXCLUSION_REASONS)[number];

export interface TwinReplayOrderRowInput {
	readonly billing_account_id: string;
	readonly order_id: string;
	readonly engine_version: string;
	readonly source: TwinReplaySource;
	readonly state: TwinReplayState;
	/** ISO-8601 timestamp string (capability `observed_at`). */
	readonly observed_at: string;
	readonly condition_id: string;
	readonly token_id: string;
	readonly side: "BUY" | "SELL";
	readonly limit_price: number;
	readonly size_shares: number;
	readonly placed_ms: number | null;
	readonly cancel_ms: number | null;
	readonly algorithm_id: string | null;
	readonly planner_digest: string | null;
	readonly config_hash: string | null;
	readonly tape_id: string | null;
	readonly tape_gap_free: boolean;
	readonly live_filled_shares: number | null;
	readonly live_fill_count: number | null;
	readonly live_fee_usdc: number | null;
	readonly live_markout_30s: number | null;
	readonly twin_filled_shares_queue_on: number | null;
	readonly twin_filled_shares_queue_off: number | null;
	readonly twin_fill_count_queue_on: number | null;
	readonly twin_fee_queue_on: number | null;
	readonly twin_markout_30s_queue_on: number | null;
	readonly order_class: string;
	readonly exclusion_reason: TwinReplayExclusionReason | null;
}

const COLUMN_CASTS = [
	"text",
	"text",
	"text",
	"text",
	"text",
	"timestamptz",
	"text",
	"text",
	"text",
	"double precision",
	"double precision",
	"bigint",
	"bigint",
	"text",
	"text",
	"text",
	"text",
	"boolean",
	"double precision",
	"integer",
	"double precision",
	"double precision",
	"double precision",
	"double precision",
	"integer",
	"double precision",
	"double precision",
	"text",
	"text",
] as const;

function affectedCount(result: unknown): number {
	const r = result as { count?: number | null; rowCount?: number | null } | null;
	return Number(r?.count ?? r?.rowCount ?? 0);
}

function buildUpsertBatch(rows: readonly TwinReplayOrderRowInput[]): {
	query: string;
	params: Array<string | number | boolean | null>;
} {
	const params: Array<string | number | boolean | null> = [];
	const tuples: string[] = [];
	for (const r of rows) {
		const base = params.length;
		params.push(
			r.billing_account_id,
			r.order_id,
			r.engine_version,
			r.source,
			r.state,
			r.observed_at,
			r.condition_id,
			r.token_id,
			r.side,
			r.limit_price,
			r.size_shares,
			r.placed_ms === null ? null : Math.trunc(r.placed_ms),
			r.cancel_ms === null ? null : Math.trunc(r.cancel_ms),
			r.algorithm_id,
			r.planner_digest,
			r.config_hash,
			r.tape_id,
			r.tape_gap_free,
			r.live_filled_shares,
			r.live_fill_count === null ? null : Math.trunc(r.live_fill_count),
			r.live_fee_usdc,
			r.live_markout_30s,
			r.twin_filled_shares_queue_on,
			r.twin_filled_shares_queue_off,
			r.twin_fill_count_queue_on === null
				? null
				: Math.trunc(r.twin_fill_count_queue_on),
			r.twin_fee_queue_on,
			r.twin_markout_30s_queue_on,
			r.order_class,
			r.exclusion_reason,
		);
		tuples.push(
			`(${COLUMN_CASTS.map((cast, i) => `$${base + i + 1}::${cast}`).join(", ")})`,
		);
	}
	const query = `
		INSERT INTO poly_twin_replay_orders (
			billing_account_id, order_id, engine_version, source, state, observed_at,
			condition_id, token_id, side, limit_price, size_shares,
			placed_ms, cancel_ms, algorithm_id, planner_digest, config_hash,
			tape_id, tape_gap_free,
			live_filled_shares, live_fill_count, live_fee_usdc, live_markout_30s,
			twin_filled_shares_queue_on, twin_filled_shares_queue_off,
			twin_fill_count_queue_on, twin_fee_queue_on, twin_markout_30s_queue_on,
			order_class, exclusion_reason
		) VALUES ${tuples.join(",\n")}
		ON CONFLICT (billing_account_id, order_id, engine_version) DO UPDATE SET
			source = EXCLUDED.source,
			state = EXCLUDED.state,
			observed_at = EXCLUDED.observed_at,
			condition_id = EXCLUDED.condition_id,
			token_id = EXCLUDED.token_id,
			side = EXCLUDED.side,
			limit_price = EXCLUDED.limit_price,
			size_shares = EXCLUDED.size_shares,
			placed_ms = EXCLUDED.placed_ms,
			cancel_ms = EXCLUDED.cancel_ms,
			algorithm_id = EXCLUDED.algorithm_id,
			planner_digest = EXCLUDED.planner_digest,
			config_hash = EXCLUDED.config_hash,
			tape_id = EXCLUDED.tape_id,
			tape_gap_free = EXCLUDED.tape_gap_free,
			live_filled_shares = EXCLUDED.live_filled_shares,
			live_fill_count = EXCLUDED.live_fill_count,
			live_fee_usdc = EXCLUDED.live_fee_usdc,
			live_markout_30s = EXCLUDED.live_markout_30s,
			twin_filled_shares_queue_on = EXCLUDED.twin_filled_shares_queue_on,
			twin_filled_shares_queue_off = EXCLUDED.twin_filled_shares_queue_off,
			twin_fill_count_queue_on = EXCLUDED.twin_fill_count_queue_on,
			twin_fee_queue_on = EXCLUDED.twin_fee_queue_on,
			twin_markout_30s_queue_on = EXCLUDED.twin_markout_30s_queue_on,
			order_class = EXCLUDED.order_class,
			exclusion_reason = EXCLUDED.exclusion_reason,
			updated_at = now()
		WHERE (poly_twin_replay_orders.state <> 'final' OR EXCLUDED.state = 'final')
			AND (
				poly_twin_replay_orders.source,
				poly_twin_replay_orders.state,
				poly_twin_replay_orders.observed_at,
				poly_twin_replay_orders.condition_id,
				poly_twin_replay_orders.token_id,
				poly_twin_replay_orders.side,
				poly_twin_replay_orders.limit_price,
				poly_twin_replay_orders.size_shares,
				poly_twin_replay_orders.placed_ms,
				poly_twin_replay_orders.cancel_ms,
				poly_twin_replay_orders.algorithm_id,
				poly_twin_replay_orders.planner_digest,
				poly_twin_replay_orders.config_hash,
				poly_twin_replay_orders.tape_id,
				poly_twin_replay_orders.tape_gap_free,
				poly_twin_replay_orders.live_filled_shares,
				poly_twin_replay_orders.live_fill_count,
				poly_twin_replay_orders.live_fee_usdc,
				poly_twin_replay_orders.live_markout_30s,
				poly_twin_replay_orders.twin_filled_shares_queue_on,
				poly_twin_replay_orders.twin_filled_shares_queue_off,
				poly_twin_replay_orders.twin_fill_count_queue_on,
				poly_twin_replay_orders.twin_fee_queue_on,
				poly_twin_replay_orders.twin_markout_30s_queue_on,
				poly_twin_replay_orders.order_class,
				poly_twin_replay_orders.exclusion_reason
			) IS DISTINCT FROM (
				EXCLUDED.source,
				EXCLUDED.state,
				EXCLUDED.observed_at,
				EXCLUDED.condition_id,
				EXCLUDED.token_id,
				EXCLUDED.side,
				EXCLUDED.limit_price,
				EXCLUDED.size_shares,
				EXCLUDED.placed_ms,
				EXCLUDED.cancel_ms,
				EXCLUDED.algorithm_id,
				EXCLUDED.planner_digest,
				EXCLUDED.config_hash,
				EXCLUDED.tape_id,
				EXCLUDED.tape_gap_free,
				EXCLUDED.live_filled_shares,
				EXCLUDED.live_fill_count,
				EXCLUDED.live_fee_usdc,
				EXCLUDED.live_markout_30s,
				EXCLUDED.twin_filled_shares_queue_on,
				EXCLUDED.twin_filled_shares_queue_off,
				EXCLUDED.twin_fill_count_queue_on,
				EXCLUDED.twin_fee_queue_on,
				EXCLUDED.twin_markout_30s_queue_on,
				EXCLUDED.order_class,
				EXCLUDED.exclusion_reason
			)
	`;
	return { query, params };
}

/**
 * Idempotently upsert replay order rows in batches of at most 200 rows.
 * Returns the number of inserted or changed rows.
 */
export async function upsertTwinReplayOrders(
	sql: Sql,
	rows: readonly TwinReplayOrderRowInput[],
): Promise<number> {
	if (rows.length === 0) return 0;
	let written = 0;
	for (let i = 0; i < rows.length; i += TWIN_REPLAY_UPSERT_BATCH_SIZE) {
		const chunk = rows.slice(i, i + TWIN_REPLAY_UPSERT_BATCH_SIZE);
		const { query, params } = buildUpsertBatch(chunk);
		written += await sql.begin(async (tx) => {
			await tx.unsafe("SET LOCAL statement_timeout = '2s'");
			const res = await tx.unsafe(query, params);
			return affectedCount(res);
		});
	}
	return written;
}

/**
 * Delete at most `limit` rows older than `cutoffIso` using the `observed_at` index.
 * Matches the task.1791071199 retention statement.
 */
export async function deleteExpiredTwinReplayOrders(
	sql: Sql,
	cutoffIso: string,
	limit: number = TWIN_REPLAY_RETENTION_BATCH_SIZE,
): Promise<number> {
	const safeLimit = Number.isFinite(limit)
		? Math.max(
				1,
				Math.min(Math.trunc(limit), TWIN_REPLAY_RETENTION_BATCH_SIZE),
			)
		: TWIN_REPLAY_RETENTION_BATCH_SIZE;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(
			`DELETE FROM poly_twin_replay_orders
			 WHERE ctid IN (
			   SELECT ctid FROM poly_twin_replay_orders
			   WHERE observed_at < $1::timestamptz
			   ORDER BY observed_at
			   LIMIT $2::integer
			 )`,
			[cutoffIso, safeLimit],
		);
		return affectedCount(res);
	});
}
