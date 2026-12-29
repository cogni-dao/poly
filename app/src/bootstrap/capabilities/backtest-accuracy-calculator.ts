// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/backtest-accuracy-calculator`
 * Purpose: Node calculator `poly.backtest-accuracy@1` (task.1791071327, Rev 3):
 *   reads the latest calibration row in `[windowStart, windowEnd]` scoped by
 *   `algorithm_id` from `poly_backtest_calibrations`:
 *     - `edge_abs_bias_pct` (`%`): `Math.abs(edge_bias_pct)`
 *     - `edge_wmae_pct` (`%`): `liveCostUsdc`-weighted per-market edge MAE
 *     - `fill_ratio` (`ratio`): `SUM(bt_fills) / SUM(live_fills)`
 *     - `rewards_ratio` (`ratio`): `modeled_rewards_usdc / live_rewards_usdc`
 * Scope: Measurement only; `backtest-accuracy-reader.ts` owns the bounded SQL.
 * Invariants:
 *   - ONE_SOURCE_CALL: one `ctx.read`, one indexed lookup returning <= 1 row.
 *   - UNKNOWN_IS_NEVER_ZERO: absent, stale, drifted, under-powered, or null
 *     rows refuse with a stable `detail=`; never emit `0`.
 *   - POLICY_DRIFT_FAIL_CLOSED: `stale_policy !== false` OR any supplied
 *     `expected_*` hash mismatching `row.*` refuses `detail=stale_policy_cohort`.
 * Links: https://poly.cognidao.org/knowledge/use-backtest, work/items/task.1791071327
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import { CALIBRATION_ALGORITHM_IDS } from "@/features/backtest/calibration-contract";

export const BACKTEST_ACCURACY_CALCULATOR_ID = "poly.backtest-accuracy@1";
export const DEFAULT_BACKTEST_ACCURACY_MAX_AGE_DAYS = 14;
export const DEFAULT_BACKTEST_ACCURACY_MIN_OVERLAP = 20;

export const BACKTEST_ACCURACY_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

const SOURCE = "postgres.poly_backtest_calibrations";

export const BACKTEST_ACCURACY_OUTPUTS = [
	"edge_abs_bias_pct",
	"edge_wmae_pct",
	"fill_ratio",
	"rewards_ratio",
] as const;
export type BacktestAccuracyOutput = (typeof BACKTEST_ACCURACY_OUTPUTS)[number];

export const BacktestAccuracyParamsSchema = z.strictObject({
	algorithm_id: z.enum(CALIBRATION_ALGORITHM_IDS),
	output: z.enum(BACKTEST_ACCURACY_OUTPUTS),
	max_age_days: z.number().int().min(1).max(90).optional(),
	min_overlap_markets: z.number().int().min(1).max(10_000).optional(),
	expected_policy_hash: z.string().min(1).max(128).optional(),
	expected_planner_digest: z.string().min(1).max(128).optional(),
	expected_config_hash: z.string().min(1).max(128).optional(),
});
export type BacktestAccuracyParams = z.infer<
	typeof BacktestAccuracyParamsSchema
>;

export interface BacktestAccuracyRequest {
	readonly algorithmId: (typeof CALIBRATION_ALGORITHM_IDS)[number];
	readonly windowStart: Date;
	readonly windowEnd: Date;
	readonly signal?: AbortSignal;
}

export type BacktestAccuracyReader = (
	request: BacktestAccuracyRequest,
) => Promise<unknown>;

function unitForOutput(output: BacktestAccuracyOutput): string {
	switch (output) {
		case "edge_abs_bias_pct":
		case "edge_wmae_pct":
			return "%";
		case "fill_ratio":
		case "rewards_ratio":
			return "ratio";
	}
}

const rowsOf = (result: unknown): unknown[] =>
	Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);

function parseNullableFinite(
	value: unknown,
): { ok: true; value: number | null } | { ok: false } {
	if (value === null || value === undefined) return { ok: true, value: null };
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim().length > 0
				? Number(value)
				: Number.NaN;
	if (!Number.isFinite(n)) return { ok: false };
	return { ok: true, value: n };
}

function parseNonNegInt(value: unknown): number | null {
	if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
		return value;
	}
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const n = Number(value);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	return null;
}

function asNullableStr(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function toIsoOrNull(value: unknown): string | null {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	return null;
}

function unavailable(
	unit: string,
	reason: NonNullable<MetricSample["reason"]>,
	evidenceRefs: string[],
	asOf: string | null,
): MetricSample {
	return {
		value: 0, // ignored by engine when `complete: false`
		unit,
		complete: false,
		reason,
		sourceWatermarks: [{ source: SOURCE, asOf }],
		evidenceRefs,
	};
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function createBacktestAccuracyCalculator(deps: {
	/** Absent reads unavailable (`detail=reader_not_configured`). */
	read?: BacktestAccuracyReader;
}): MetricCalculator {
	return {
		id: BACKTEST_ACCURACY_CALCULATOR_ID,
		unit: "%",
		unitFor: (params) =>
			unitForOutput(BacktestAccuracyParamsSchema.parse(params).output),
		display: "volume",
		windowSeconds: (params) =>
			(BacktestAccuracyParamsSchema.parse(params).max_age_days ??
				DEFAULT_BACKTEST_ACCURACY_MAX_AGE_DAYS) * 86_400,
		paramsSchema: BacktestAccuracyParamsSchema,
		budget: BACKTEST_ACCURACY_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = BacktestAccuracyParamsSchema.parse(params);
			const unit = unitForOutput(p.output);
			const minOverlap =
				p.min_overlap_markets ?? DEFAULT_BACKTEST_ACCURACY_MIN_OVERLAP;
			const maxAgeDays =
				p.max_age_days ?? DEFAULT_BACKTEST_ACCURACY_MAX_AGE_DAYS;
			const base = [
				`source:${SOURCE}`,
				`algorithm_id:${p.algorithm_id}`,
				`output:${p.output}`,
				`max_age_days:${maxAgeDays}`,
				`min_overlap_markets:${minOverlap}`,
			];

			if (!deps.read) {
				return unavailable(
					unit,
					"source_failed",
					[...base, "detail=reader_not_configured"],
					null,
				);
			}

			const windowStart = new Date(ctx.window.start);
			const windowEnd = new Date(ctx.window.end);
			if (
				!Number.isFinite(windowStart.getTime()) ||
				!Number.isFinite(windowEnd.getTime()) ||
				windowEnd.getTime() < windowStart.getTime()
			) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, "detail=invalid_window"],
					null,
				);
			}
			const read = deps.read;
			const raw = await ctx.read((signal) =>
				read({
					algorithmId: p.algorithm_id,
					windowStart,
					windowEnd,
					signal,
				}),
			);
			const rows = rowsOf(raw);
			if (rows.length === 0) {
				return unavailable(
					unit,
					"insufficient_history",
					[...base, "detail=no_calibration_row"],
					windowEnd.toISOString(),
				);
			}
			const row = rows[0] as Record<string, unknown> | null;
			if (!row || typeof row !== "object") {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, "detail=invalid_row"],
					windowEnd.toISOString(),
				);
			}

			const evaluatedAt = toIsoOrNull(row.evaluated_at);
			if (!evaluatedAt) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, "detail=invalid_evaluated_at"],
					windowEnd.toISOString(),
				);
			}
			const evalMs = Date.parse(evaluatedAt);
			if (evalMs < windowStart.getTime() || evalMs > windowEnd.getTime()) {
				return unavailable(
					unit,
					"insufficient_history",
					[...base, "detail=no_calibration_row"],
					windowEnd.toISOString(),
				);
			}

			const calibrationId = asNullableStr(row.calibration_id) ?? "unknown";
			const cohortId = asNullableStr(row.cohort_id) ?? "unknown";
			const policyHash = asNullableStr(row.policy_hash);
			const plannerDigest = asNullableStr(row.planner_digest);
			const configHash = asNullableStr(row.config_hash);
			const overlapMarkets = parseNonNegInt(row.overlap_markets);
			if (overlapMarkets === null) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, `calibration_id:${calibrationId}`, "detail=invalid_row"],
					evaluatedAt,
				);
			}

			const refs = [
				...base,
				`calibration_id:${calibrationId}`,
				`cohort_id:${cohortId}`,
				`overlap_markets:${overlapMarkets}`,
				...(policyHash ? [`policy_hash:${policyHash}`] : []),
				...(plannerDigest ? [`planner_digest:${plannerDigest}`] : []),
				...(configHash ? [`config_hash:${configHash}`] : []),
				`evaluated_at:${evaluatedAt}`,
			];

			const staleFlag = row.stale_policy !== false;
			const policyMismatch =
				p.expected_policy_hash !== undefined &&
				p.expected_policy_hash !== policyHash;
			const plannerMismatch =
				p.expected_planner_digest !== undefined &&
				p.expected_planner_digest !== plannerDigest;
			const configMismatch =
				p.expected_config_hash !== undefined &&
				p.expected_config_hash !== configHash;

			if (staleFlag || policyMismatch || plannerMismatch || configMismatch) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...refs, "detail=stale_policy_cohort"],
					evaluatedAt,
				);
			}

			if (overlapMarkets < minOverlap) {
				return unavailable(
					unit,
					"insufficient_history",
					[...refs, "detail=below_min_overlap_markets"],
					evaluatedAt,
				);
			}

			const pickField = (
				key: string,
				nullReason: NonNullable<MetricSample["reason"]>,
				opts?: { transform?: (n: number) => number; nonNeg?: boolean },
			): MetricSample => {
				const parsed = parseNullableFinite(row[key]);
				if (!parsed.ok) {
					return unavailable(
						unit,
						"incomplete_or_invalid_source",
						[...refs, `detail=invalid_${key}`],
						evaluatedAt,
					);
				}
				if (parsed.value === null) {
					return unavailable(
						unit,
						nullReason,
						[...refs, `detail=null_${key}`],
						evaluatedAt,
					);
				}
				if (opts?.nonNeg && parsed.value < 0) {
					return unavailable(
						unit,
						"incomplete_or_invalid_source",
						[...refs, `detail=invalid_${key}`],
						evaluatedAt,
					);
				}
				const value = round4(
					opts?.transform ? opts.transform(parsed.value) : parsed.value,
				);
				if (!Number.isFinite(value)) {
					return unavailable(
						unit,
						"incomplete_or_invalid_source",
						[...refs, `detail=invalid_${key}`],
						evaluatedAt,
					);
				}
				return {
					value,
					unit,
					complete: true,
					sourceWatermarks: [{ source: SOURCE, asOf: windowEnd.toISOString() }],
					evidenceRefs: refs,
				};
			};

			switch (p.output) {
				case "edge_abs_bias_pct":
					return pickField("edge_bias_pct", "insufficient_history", {
						transform: (n) => Math.abs(n),
					});
				case "edge_wmae_pct":
					return pickField("edge_wmae_pct", "insufficient_history", {
						nonNeg: true,
					});
				case "fill_ratio":
					return pickField("fill_ratio", "zero_denominator", { nonNeg: true });
				case "rewards_ratio":
					return pickField("rewards_ratio", "zero_denominator", {
						nonNeg: true,
					});
			}
		},
	};
}
