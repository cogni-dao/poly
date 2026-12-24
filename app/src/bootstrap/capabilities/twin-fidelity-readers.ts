// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/twin-fidelity-readers`
 * Purpose: Service-pool Postgres readers behind `poly.twin-fidelity@1` (task.1791071199):
 *   - `createTwinReplayReader` pages `poly_twin_replay_orders` (`source = 'live'`, pinned
 *     `engine_version`, keyset on `(observed_at, order_id)` preserving microsecond precision).
 *   - `createTwinLiveStateReader` reads `live_fill_count` (complete `poly_order_trades` rows
 *     for the window's live orders) and `maker_enabled` (`poly_algorithm_controls.desired_enabled`)
 *     in one bounded statement.
 * Scope: SQL, row mapping, and acquire-and-run timeouts only; `twin-fidelity-calculator.ts` owns
 *   all ratio math and refusal rules.
 * Invariants:
 *   - SERVICE_POOL_NOT_SERVICE_READ: `poly_twin_replay_orders` is service-only (RLS enabled and
 *     forced with no policy), so reads use `serviceDb.$client` (same pattern as
 *     `db-runway-samples-reader.ts`), never `service-read`.
 *   - ZERO_ROWS_IS_SOURCE_ABSENT: an empty `poly_twin_replay_orders` window returns
 *     `{ status: "source_absent" }`, never `zero_live_orders`, until a replay pipeline actually
 *     writes rows (even `no_tape` rows) for that account/engine_version/window.
 *   - NO_SILENT_TRUNCATION: both readers request `maxRows + 1` rows and report `complete: false`
 *     when the bound is exceeded.
 *   - PENDING_KEEPS_DENOMINATOR: a `pending` replay row maps to `exclusion_reason: null` and
 *     `twin_filled_shares_queue_on: null`, so it remains in the coverage denominator as unreplayed.
 *   - NULL_IS_NEVER_ZERO: nullable numbers stay `null`; unknown `desired_enabled` stays `null`.
 *   - BOUNDED_ACQUIRE_AND_RUN: every transaction sets `SET LOCAL statement_timeout = '2s'`, and a
 *     client timer + abort signal race guards pool waits.
 * Side-effects: short read transactions on the service pool.
 * Links: src/bootstrap/capabilities/twin-fidelity-calculator.ts, src/adapters/server/db/twin-replay-orders.ts, work/items/task.1791071199
 * @public
 */

import type { Sql } from "postgres";
import {
	TWIN_REPLAY_ENGINE_VERSION,
	TWIN_REPLAY_EXCLUSION_REASONS,
} from "@/adapters/server/db/twin-replay-orders";
import {
	TWIN_FIDELITY_BUDGET,
	type TwinExclusionReason,
	type TwinFidelityWindow,
	type TwinLiveStateRead,
	type TwinLiveStateReader,
	type TwinReplayRead,
	type TwinReplayReader,
	type TwinReplayRecord,
} from "./twin-fidelity-calculator";

export const TWIN_REPLAY_PAGE_SIZE = 1_000;
export const TWIN_REPLAY_READ_TIMEOUT_MS = 8_000;
export const TWIN_LIVE_STATE_READ_TIMEOUT_MS = 2_500;

const EXCLUSION_SET: ReadonlySet<string> = new Set(
	TWIN_REPLAY_EXCLUSION_REASONS,
);

/** Keyset-paged read over `poly_twin_replay_orders_account_src_ver_obs_idx`. */
export const TWIN_REPLAY_PAGE_SQL = `
SELECT
	order_id,
	state,
	to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at_cursor,
	condition_id,
	token_id,
	side,
	limit_price,
	size_shares,
	placed_ms::text AS placed_ms,
	cancel_ms::text AS cancel_ms,
	algorithm_id,
	planner_digest,
	config_hash,
	tape_id,
	tape_gap_free,
	live_filled_shares,
	live_fill_count,
	live_fee_usdc,
	live_markout_30s,
	twin_filled_shares_queue_on,
	twin_filled_shares_queue_off,
	twin_fill_count_queue_on,
	twin_fee_queue_on,
	twin_markout_30s_queue_on,
	order_class,
	exclusion_reason,
	updated_at
FROM poly_twin_replay_orders
WHERE billing_account_id = $1
  AND source = 'live'
  AND engine_version = $2
  AND observed_at >= $3::timestamptz
  AND observed_at < $4::timestamptz
  AND ($5::timestamptz IS NULL OR (observed_at, order_id) > ($5::timestamptz, $6::text))
ORDER BY observed_at, order_id
LIMIT $7::integer
`;

/**
 * Single bounded read for `live_fill_count` (own-trades rows whose order sum equals the ledger
 * row's `shares`, for live orders placed in the window) and `maker_enabled` (`desired_enabled`).
 */
export const TWIN_LIVE_STATE_SQL = `
WITH window_orders AS (
	SELECT f.billing_account_id, f.order_id, COALESCE(f.shares, 0)::numeric(20, 8) AS ledger_shares
	FROM poly_copy_trade_fills f
	WHERE f.billing_account_id = $1
	  AND f.mode = 'live'
	  AND f.order_id IS NOT NULL
	  AND f.observed_at >= $2::timestamptz
	  AND f.observed_at < $3::timestamptz
	  AND ($4::text IS NULL OR f.algorithm_id = $4::text)
	LIMIT $5::integer
),
order_counts AS (
	SELECT count(*)::integer AS order_count FROM window_orders
),
complete_fills AS (
	SELECT COALESCE(SUM(s.trade_rows), 0)::integer AS live_fill_count
	FROM window_orders w
	JOIN (
		SELECT t.billing_account_id, t.order_id,
		       count(*)::integer AS trade_rows,
		       SUM(t.shares)::numeric(20, 8) AS stored_shares
		FROM poly_order_trades t
		JOIN window_orders w2
		  ON w2.billing_account_id = t.billing_account_id AND w2.order_id = t.order_id
		GROUP BY t.billing_account_id, t.order_id
	) s ON s.billing_account_id = w.billing_account_id AND s.order_id = w.order_id
	WHERE s.stored_shares = w.ledger_shares
)
SELECT
	oc.order_count,
	cf.live_fill_count,
	CASE
		WHEN $4::text IS NULL THEN NULL::integer
		ELSE (
			SELECT c.desired_enabled
			FROM poly_algorithm_controls c
			WHERE c.billing_account_id = $1
			  AND c.environment = $6
			  AND c.algorithm_id = $4::text
			LIMIT 1
		)
	END AS desired_enabled
FROM order_counts oc
CROSS JOIN complete_fills cf
`;

/** `execute()` / `unsafe()` return a bare array on postgres-js and `{ rows }` on node-postgres. */
function rowsOf<T>(result: unknown): T[] {
	return Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] } | null)?.rows ?? []) as T[]);
}

function readError(name: string): Error {
	const error = new Error(name);
	error.name = name;
	return error;
}

function numOrNull(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const n = typeof value === "bigint" ? Number(value) : Number(value);
	return Number.isFinite(n) ? n : null;
}

function instantIso(value: unknown): string | null {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return new Date(value).toISOString();
	}
	return null;
}

export interface TwinReplayDbRow {
	order_id: string;
	state: string;
	observed_at_cursor: string;
	condition_id: string;
	token_id: string;
	side: string;
	limit_price: number | string;
	size_shares: number | string;
	placed_ms: string | number | bigint | null;
	cancel_ms: string | number | bigint | null;
	algorithm_id: string | null;
	planner_digest: string | null;
	config_hash: string | null;
	tape_id: string | null;
	tape_gap_free: boolean;
	live_filled_shares: number | string | null;
	live_fill_count: number | string | null;
	live_fee_usdc: number | string | null;
	live_markout_30s: number | string | null;
	twin_filled_shares_queue_on: number | string | null;
	twin_filled_shares_queue_off: number | string | null;
	twin_fill_count_queue_on: number | string | null;
	twin_fee_queue_on: number | string | null;
	twin_markout_30s_queue_on: number | string | null;
	order_class: string;
	exclusion_reason: string | null;
	updated_at: Date | string;
}

/** Pure: map one DB row into `TwinReplayRecord`. Throws on malformed enum/numeric shapes. */
export function mapTwinReplayRow(row: TwinReplayDbRow): TwinReplayRecord {
	const side =
		row.side === "BUY" ? "BUY" : row.side === "SELL" ? "SELL" : null;
	if (!side) throw readError("twin_replay_invalid_side");
	const limitPrice = numOrNull(row.limit_price);
	const sizeShares = numOrNull(row.size_shares);
	if (limitPrice === null || sizeShares === null) {
		throw readError("twin_replay_invalid_size");
	}
	const observedMs = Date.parse(row.observed_at_cursor);
	const placedMs = numOrNull(row.placed_ms) ?? observedMs;
	if (!Number.isFinite(placedMs)) {
		throw readError("twin_replay_invalid_placed_ms");
	}
	if (row.state !== "pending" && row.state !== "final") {
		throw readError("twin_replay_invalid_state");
	}
	if (row.state === "pending") {
		// Pending orders stay in the denominator as unreplayed (never dropped, never zero-filled).
		return {
			order_id: row.order_id,
			condition_id: row.condition_id,
			token_id: row.token_id,
			side,
			limit_price: limitPrice,
			size_shares: sizeShares,
			placed_ms: placedMs,
			cancel_ms: numOrNull(row.cancel_ms),
			algorithm_id: row.algorithm_id,
			planner_digest: row.planner_digest,
			config_hash: row.config_hash,
			tape_id: row.tape_id,
			tape_gap_free: false,
			live_filled_shares: numOrNull(row.live_filled_shares),
			live_fill_count: numOrNull(row.live_fill_count),
			live_fee_usdc: numOrNull(row.live_fee_usdc),
			live_markout_30s: numOrNull(row.live_markout_30s),
			twin_filled_shares_queue_on: null,
			twin_filled_shares_queue_off: null,
			twin_fill_count_queue_on: null,
			twin_fee_queue_on: null,
			twin_markout_30s_queue_on: null,
			order_class: row.order_class,
			exclusion_reason: null,
		};
	}
	let exclusionReason: TwinExclusionReason | null = null;
	if (row.exclusion_reason !== null) {
		if (!EXCLUSION_SET.has(row.exclusion_reason)) {
			throw readError("twin_replay_invalid_exclusion_reason");
		}
		exclusionReason = row.exclusion_reason as TwinExclusionReason;
	}
	return {
		order_id: row.order_id,
		condition_id: row.condition_id,
		token_id: row.token_id,
		side,
		limit_price: limitPrice,
		size_shares: sizeShares,
		placed_ms: placedMs,
		cancel_ms: numOrNull(row.cancel_ms),
		algorithm_id: row.algorithm_id,
		planner_digest: row.planner_digest,
		config_hash: row.config_hash,
		tape_id: row.tape_id,
		tape_gap_free: row.tape_gap_free === true,
		live_filled_shares: numOrNull(row.live_filled_shares),
		live_fill_count: numOrNull(row.live_fill_count),
		live_fee_usdc: numOrNull(row.live_fee_usdc),
		live_markout_30s: numOrNull(row.live_markout_30s),
		twin_filled_shares_queue_on: numOrNull(row.twin_filled_shares_queue_on),
		twin_filled_shares_queue_off: numOrNull(row.twin_filled_shares_queue_off),
		twin_fill_count_queue_on: numOrNull(row.twin_fill_count_queue_on),
		twin_fee_queue_on: numOrNull(row.twin_fee_queue_on),
		twin_markout_30s_queue_on: numOrNull(row.twin_markout_30s_queue_on),
		order_class: row.order_class,
		exclusion_reason: exclusionReason,
	};
}

export interface TwinLiveStateDbRow {
	order_count: number | string;
	live_fill_count: number | string;
	desired_enabled: number | string | null;
}

/** Pure: parse the single live-state SQL row without inventing defaults. */
export function parseTwinLiveStateRow(
	result: unknown,
	maxRows: number = TWIN_FIDELITY_BUDGET.maxRows,
): Extract<TwinLiveStateRead, { status: "ok" }> {
	const rows = rowsOf<TwinLiveStateDbRow>(result);
	const row = rows[0];
	if (!row) throw readError("twin_live_state_empty_result");
	const orderCount = numOrNull(row.order_count);
	const liveFillCount = numOrNull(row.live_fill_count);
	if (
		orderCount === null ||
		liveFillCount === null ||
		orderCount < 0 ||
		liveFillCount < 0
	) {
		throw readError("twin_live_state_invalid_counts");
	}
	const desired =
		row.desired_enabled === null || row.desired_enabled === undefined
			? null
			: numOrNull(row.desired_enabled);
	const makerEnabled =
		desired === 1 ? true : desired === 0 ? false : null;
	return {
		status: "ok",
		live_fill_count: Math.trunc(liveFillCount),
		maker_enabled: makerEnabled,
		complete: orderCount <= maxRows,
	};
}

async function withBoundedTimeout<T>(
	timeoutMs: number,
	timeoutName: string,
	abortName: string,
	signal: AbortSignal | undefined,
	run: (isAbandoned: () => boolean) => Promise<T>,
): Promise<T> {
	let abandoned = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const work = run(() => abandoned);
	const bound = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			abandoned = true;
			reject(readError(timeoutName));
		}, timeoutMs);
		timer.unref?.();
		if (signal) {
			onAbort = () => {
				abandoned = true;
				reject(readError(abortName));
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
	});
	// A query that loses the race must not trigger an unhandled rejection.
	work.catch(() => undefined);
	try {
		return await Promise.race([work, bound]);
	} finally {
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

export function createTwinReplayReader(deps: {
	/** The service pool's postgres.js client (`serviceDb.$client`). */
	sql: Sql;
	/** Replay engine version pin; defaults to `TWIN_REPLAY_ENGINE_VERSION`. */
	engineVersion?: string;
	/** Test seam. */
	pageSize?: number;
	/** Test seam. */
	timeoutMs?: number;
}): TwinReplayReader {
	const engineVersion = deps.engineVersion ?? TWIN_REPLAY_ENGINE_VERSION;
	const requestedPageSize = deps.pageSize ?? TWIN_REPLAY_PAGE_SIZE;
	const pageSize = Number.isFinite(requestedPageSize)
		? Math.max(
				1,
				Math.min(Math.trunc(requestedPageSize), TWIN_REPLAY_PAGE_SIZE),
			)
		: TWIN_REPLAY_PAGE_SIZE;
	const timeoutMs = deps.timeoutMs ?? TWIN_REPLAY_READ_TIMEOUT_MS;
	return async (
		window: TwinFidelityWindow,
		signal?: AbortSignal,
	): Promise<TwinReplayRead> => {
		const startIso = new Date(window.startMs).toISOString();
		const endIso = new Date(window.endMs).toISOString();
		const maxRows = TWIN_FIDELITY_BUDGET.maxRows;
		return withBoundedTimeout(
			timeoutMs,
			"twin_replay_read_timeout",
			"twin_replay_read_aborted",
			signal,
			async (isAbandoned) => {
				const records: TwinReplayRecord[] = [];
				let cursorObservedAt: string | null = null;
				let cursorOrderId: string | null = null;
				let latestUpdatedAtMs = 0;
				let truncated = false;

				while (records.length <= maxRows) {
					if (isAbandoned()) throw readError("twin_replay_read_abandoned");
					const remaining = maxRows + 1 - records.length;
					const limit = Math.min(pageSize, remaining);
					const raw = await deps.sql.begin(async (tx) => {
						if (isAbandoned()) throw readError("twin_replay_read_abandoned");
						await tx.unsafe("SET LOCAL statement_timeout = '2s'");
						return tx.unsafe(TWIN_REPLAY_PAGE_SQL, [
							window.billingAccountId,
							engineVersion,
							startIso,
							endIso,
							cursorObservedAt,
							cursorOrderId,
							limit,
						]);
					});
					const page = rowsOf<TwinReplayDbRow>(raw);
					if (page.length === 0) break;
					for (const row of page) {
						if (records.length >= maxRows) {
							truncated = true;
							break;
						}
						records.push(mapTwinReplayRow(row));
						const updatedIso = instantIso(row.updated_at);
						if (updatedIso) {
							const ms = Date.parse(updatedIso);
							if (ms > latestUpdatedAtMs) latestUpdatedAtMs = ms;
						}
					}
					if (truncated || page.length < limit) break;
					const last = page[page.length - 1];
					if (!last) break;
					cursorObservedAt = last.observed_at_cursor;
					cursorOrderId = last.order_id;
				}

				if (records.length === 0) {
					return { status: "source_absent" };
				}
				if (latestUpdatedAtMs === 0) {
					throw readError("twin_replay_invalid_updated_at");
				}
				return {
					status: "ok",
					records,
					complete: !truncated,
					read_at: new Date(latestUpdatedAtMs).toISOString(),
				};
			},
		);
	};
}

export function createTwinLiveStateReader(deps: {
	/** The service pool's postgres.js client (`serviceDb.$client`). */
	sql: Sql;
	/** Deploy environment scoping `poly_algorithm_controls.environment`. */
	environment: string;
	/** Test seam. */
	timeoutMs?: number;
}): TwinLiveStateReader {
	const timeoutMs = deps.timeoutMs ?? TWIN_LIVE_STATE_READ_TIMEOUT_MS;
	return async (
		window: TwinFidelityWindow,
		signal?: AbortSignal,
	): Promise<TwinLiveStateRead> => {
		const startIso = new Date(window.startMs).toISOString();
		const endIso = new Date(window.endMs).toISOString();
		const maxRows = TWIN_FIDELITY_BUDGET.maxRows;
		return withBoundedTimeout(
			timeoutMs,
			"twin_live_state_read_timeout",
			"twin_live_state_read_aborted",
			signal,
			async (isAbandoned) => {
				const raw = await deps.sql.begin(async (tx) => {
					if (isAbandoned()) throw readError("twin_live_state_read_abandoned");
					await tx.unsafe("SET LOCAL statement_timeout = '2s'");
					return tx.unsafe(TWIN_LIVE_STATE_SQL, [
						window.billingAccountId,
						startIso,
						endIso,
						window.algorithmId ?? null,
						maxRows + 1,
						deps.environment,
					]);
				});
				return parseTwinLiveStateRow(raw, maxRows);
			},
		);
	};
}
