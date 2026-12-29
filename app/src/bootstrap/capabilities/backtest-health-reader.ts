// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/backtest-health-reader`
 * Purpose: Service-pool reader behind `poly.backtest-health@1`: ONE static indexed SQL
 *   aggregate over `poly_backtest_runs` (task.1791071317, task.1791071321).
 * Scope: SQL and time bounds only; `backtest-health-calculator.ts` owns validation,
 *   refusal ordering, and ratio/percentile shaping.
 * Invariants:
 *   - SERVICE_POOL_NOT_SERVICE_READ: `poly_backtest_runs` is service-only (RLS enabled
 *     and forced, no policy), so reads use `serviceDb.$client` — never `service-read`
 *     (which is reserved for dashboard/research reads behind the stall watchdog, per
 *     `poly-runtime-budgets` rules 5 and 9 and `db-runway-samples-reader.ts`).
 *   - ONE_STATEMENT: one `SELECT` aggregate returning exactly one row.
 *   - SYMMETRIC_FAILURE_DENOMINATOR: `terminal_non_stopped_runs` counts all
 *     `status = 'failed'` rows (including `total_markets IS NULL` crashes and
 *     `< min_markets` failures) plus `status = 'done'` rows meeting `total_markets >= min_markets`,
 *     so passing smoke runs below `min_markets` never depress the reliability rate while
 *     failures cannot dodge the denominator. Overloaded error codes (`no_tape_roots`,
 *     `patch_outside_allowlist`, `patch_apply_failed`, `invalid_request`) intentionally
 *     remain in the denominator (bug.5368) and are broken out as diagnostic counts so
 *     caller rejections and runtime/policy regressions stay distinguishable without hiding failures.
 *   - BOUNDED_ACQUIRE_AND_RUN: `SET LOCAL statement_timeout = '2s'` inside `sql.begin(...)`
 *     plus a 2.5 s client race timer and the engine `AbortSignal`. Timeouts, aborts, `53300`,
 *     and `57014` throw so the engine records `source_failed`.
 * Side-effects: one short read transaction on the service pool per compute.
 * Links: src/bootstrap/capabilities/backtest-health-calculator.ts,
 *   packages/db-schema/src/backtest-runs.ts, src/bootstrap/capabilities/db-runway-samples-reader.ts
 * @internal
 */

import type { Sql } from "postgres";
import type { BacktestHealthReader } from "./backtest-health-calculator";

/** Client-side bound on acquire plus run; above the 2 s server `statement_timeout`. */
export const BACKTEST_HEALTH_READ_TIMEOUT_MS = 2_500;

export const BACKTEST_HEALTH_SQL = `
SELECT
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
	)::bigint AS completed_runs,
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND (total_markets IS NULL OR total_markets < $5::integer)
	)::bigint AS below_min_markets_done_runs,
	COUNT(*) FILTER (
		WHERE status = 'failed'
		   OR (status = 'done' AND total_markets IS NOT NULL AND total_markets >= $5::integer)
	)::bigint AS terminal_non_stopped_runs,
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND account_faults = 0
		  AND read_errors = 0
	)::bigint AS clean_success_runs,
	COUNT(*) FILTER (
		WHERE status = 'stopped'
	)::bigint AS stopped_runs,
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND (duration_seconds IS NULL OR account_faults IS NULL OR read_errors IS NULL)
	)::bigint AS missing_duration_or_health_runs,
	COUNT(*) FILTER (
		WHERE status = 'failed'
		  AND error_code = 'no_tape_roots'
	)::bigint AS no_tape_roots_runs,
	COUNT(*) FILTER (
		WHERE status = 'failed'
		  AND error_code IN ('patch_outside_allowlist', 'patch_apply_failed')
	)::bigint AS patch_guard_failed_runs,
	COUNT(*) FILTER (
		WHERE status = 'failed'
		  AND error_code = 'invalid_request'
	)::bigint AS invalid_request_failed_runs,
	COUNT(*) FILTER (
		WHERE status = 'failed'
		  AND (
			error_code IS NULL
			OR error_code NOT IN ('no_tape_roots', 'patch_outside_allowlist', 'patch_apply_failed', 'invalid_request')
		  )
	)::bigint AS other_failed_runs,
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND COALESCE(tape_gaps, 0) > 0
	)::bigint AS tape_gap_runs,
	COUNT(*) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND (COALESCE(state_lost_events, 0) > 0 OR COALESCE(feed_gap_unknown_events, 0) > 0)
	)::bigint AS state_or_feed_fault_runs,
	percentile_cont(0.5) WITHIN GROUP (
		ORDER BY (duration_seconds::double precision * 100.0) / total_markets::double precision
	) FILTER (
		WHERE status = 'done'
		  AND duration_seconds IS NOT NULL
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
	) AS p50_sec_per_100_markets,
	percentile_cont(0.5) WITHIN GROUP (
		ORDER BY (duration_seconds::double precision * 100.0) / (total_markets::double precision * arm_count::double precision)
	) FILTER (
		WHERE status = 'done'
		  AND duration_seconds IS NOT NULL
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND arm_count IS NOT NULL
		  AND arm_count >= 1
	) AS p50_sec_per_100_market_arms,
	percentile_cont(0.5) WITHIN GROUP (
		ORDER BY arm_count::double precision
	) FILTER (
		WHERE status = 'done'
		  AND total_markets IS NOT NULL
		  AND total_markets >= $5::integer
		  AND arm_count IS NOT NULL
	) AS p50_arm_count
FROM poly_backtest_runs
WHERE environment = $1::text
  AND completed_at >= $2::timestamptz
  AND completed_at < $3::timestamptz
  AND replay_engine = $4::text
`;

function readError(name: string): Error {
	const error = new Error(name);
	error.name = name;
	return error;
}

export function createBacktestHealthReader(deps: {
	/** The service pool's postgres.js client (`serviceDb.$client`). */
	sql: Sql;
	/** Deploy environment scope matching `metric_observations.environment`. */
	environment: string;
	/** Test seam. */
	timeoutMs?: number;
}): BacktestHealthReader {
	const timeoutMs = deps.timeoutMs ?? BACKTEST_HEALTH_READ_TIMEOUT_MS;
	return async ({
		windowStart,
		windowEnd,
		replayEngine,
		minMarkets,
		signal,
	}) => {
		let abandoned = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const work = deps.sql.begin(async (tx) => {
			if (abandoned) throw readError("backtest_health_read_abandoned");
			await tx.unsafe("SET LOCAL statement_timeout = '2s'");
			return tx.unsafe(BACKTEST_HEALTH_SQL, [
				deps.environment,
				windowStart.toISOString(),
				windowEnd.toISOString(),
				replayEngine,
				minMarkets,
			]);
		});
		const bound = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				abandoned = true;
				reject(readError("backtest_health_read_timeout"));
			}, timeoutMs);
			timer.unref?.();
			if (signal) {
				onAbort = () => {
					abandoned = true;
					reject(readError("backtest_health_read_aborted"));
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		work.catch(() => undefined);
		try {
			return await Promise.race([work, bound]);
		} finally {
			if (timer) clearTimeout(timer);
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		}
	};
}
