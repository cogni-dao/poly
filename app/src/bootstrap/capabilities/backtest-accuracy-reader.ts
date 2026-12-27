// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/backtest-accuracy-reader`
 * Purpose: Service-pool single-row reader behind `poly.backtest-accuracy@1`
 *   (task.1791071327, Rev 3).
 * Scope: SQL and time bounds only; `backtest-accuracy-calculator.ts` owns
 *   validation, fail-closed refusals, and metric shaping.
 * Invariants:
 *   - SERVICE_POOL_NOT_SERVICE_READ: `poly_backtest_calibrations` is service-only
 *     (`FORCE ROW LEVEL SECURITY`, no app policy), so reads use `serviceDb.$client`.
 *   - BOUNDED_ACQUIRE_AND_RUN: `SET LOCAL statement_timeout = '2s'` + 2.5s timer +
 *     `AbortSignal` matching `backtest-health-reader.ts`.
 * Links: src/bootstrap/capabilities/backtest-accuracy-calculator.ts,
 *   packages/db-schema/src/backtest-calibrations.ts
 * @internal
 */

import type { Sql } from "postgres";
import type { BacktestAccuracyReader } from "./backtest-accuracy-calculator";

export const BACKTEST_ACCURACY_READ_TIMEOUT_MS = 2_500;

export const BACKTEST_ACCURACY_SQL = `
SELECT
	calibration_id,
	algorithm_id,
	cohort_id,
	cohort_sha256,
	policy_hash,
	planner_digest,
	config_hash,
	evaluated_at,
	overlap_markets,
	live_settled_markets,
	edge_bias_pct,
	edge_wmae_pct,
	fill_ratio,
	rewards_ratio,
	stale_policy
FROM poly_backtest_calibrations
WHERE environment = $1::text
  AND algorithm_id = $2::text
  AND evaluated_at >= $3::timestamptz
  AND evaluated_at <= $4::timestamptz
ORDER BY evaluated_at DESC
LIMIT 1
`;

function readError(name: string): Error {
	const error = new Error(name);
	error.name = name;
	return error;
}

export function createBacktestAccuracyReader(deps: {
	/** Service pool postgres.js client (`serviceDb.$client`). */
	sql: Sql;
	/** Deploy environment matching `metric_observations.environment`. */
	environment: string;
	timeoutMs?: number;
}): BacktestAccuracyReader {
	const timeoutMs = deps.timeoutMs ?? BACKTEST_ACCURACY_READ_TIMEOUT_MS;
	return async ({ algorithmId, windowStart, windowEnd, signal }) => {
		let abandoned = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const work = deps.sql.begin(async (tx) => {
			if (abandoned) throw readError("backtest_accuracy_read_abandoned");
			await tx.unsafe("SET LOCAL statement_timeout = '2s'");
			return tx.unsafe(BACKTEST_ACCURACY_SQL, [
				deps.environment,
				algorithmId,
				windowStart.toISOString(),
				windowEnd.toISOString(),
			]);
		});
		const bound = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				abandoned = true;
				reject(readError("backtest_accuracy_read_timeout"));
			}, timeoutMs);
			timer.unref?.();
			if (signal) {
				onAbort = () => {
					abandoned = true;
					reject(readError("backtest_accuracy_read_aborted"));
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
