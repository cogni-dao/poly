// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/backtest-health-calculator`
 * Purpose: Node calculator `poly.backtest-health@1` (task.1791071317, task.1791071321):
 *   four Postgres-backed hosted-backtest health outputs over `[T - hours, T)` on
 *   `poly_backtest_runs.completed_at`:
 *     1. `p50_sec_per_100_markets` (`s`): median `duration_seconds * 100 / total_markets`
 *        for completed runs meeting `min_markets`.
 *     2. `p50_sec_per_100_market_arms` (`s`): median
 *        `duration_seconds * 100 / (total_markets * arm_count)` for completed runs
 *        meeting `min_markets` with `arm_count >= 1`.
 *     3. `completed_runs` (`runs`): count of completed runs meeting `min_markets`.
 *     4. `clean_success_rate_pct` (`%`): share of non-stopped terminal runs
 *        (`failed` including `total_markets IS NULL` and `< min_markets`, plus `done`
 *        with `total_markets >= min_markets`) that completed cleanly with
 *        `account_faults = 0` and `read_errors = 0`.
 * Scope: Measurement only. No sandbox call, no DB import, no Mimir dependency.
 *   The reader (`./backtest-health-reader`) owns the bounded service-pool SQL.
 * Invariants:
 *   - ONE_SOURCE_CALL: one `ctx.read`, one reader call returning one aggregate row.
 *   - GENUINE_ZERO_FOR_COUNT: `completed_runs = 0` is a valid reading when the DB query
 *     succeeds cleanly; `p50_sec_per_100_markets` and `p50_sec_per_100_market_arms`
 *     refuse `insufficient_history` and `clean_success_rate_pct` refuses `zero_denominator`
 *     instead of emitting 0.
 *   - TAPE_GAPS_DIAGNOSTIC_ONLY: `tape_gaps` (constant `5` on the historical
 *     `preview/b7b6ed5b4f4a` catalog), `state_lost_events`, and `feed_gap_unknown_events`
 *     are reported via `evidenceRefs` (`tape_gap_runs`, `state_or_feed_fault_runs`,
 *     `tape_gaps_excluded_from_clean_gate=true`) rather than zeroing the clean gate.
 *   - ANTI_GAMING_REFS: `below_min_markets_done_runs`, `stopped_runs`, `fail_diag`,
 *     `p50_arm_count`, and `p50_sec_per_100_market_arms` stay visible in `evidenceRefs`
 *     so sub-floor runs, operator stops, failure buckets, and single-arm runtime shrinking
 *     cannot hide behind green KPIs.
 * Side-effects: IO (one bounded service-pool Postgres read via injected reader).
 * Links: https://poly.cognidao.org/knowledge/poly-runtime-budgets,
 *   https://poly.cognidao.org/knowledge/poly-database-expert, work/items/task.1791071317
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";

export const BACKTEST_HEALTH_CALCULATOR_ID = "poly.backtest-health@1";
export const DEFAULT_BACKTEST_MIN_MARKETS = 10;

export const BACKTEST_HEALTH_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

const SOURCE = "postgres.poly_backtest_runs";

export const BACKTEST_HEALTH_OUTPUTS = [
	"p50_sec_per_100_markets",
	"p50_sec_per_100_market_arms",
	"completed_runs",
	"clean_success_rate_pct",
] as const;
export type BacktestHealthOutput = (typeof BACKTEST_HEALTH_OUTPUTS)[number];

export const BacktestHealthParamsSchema = z.strictObject({
	output: z.enum(BACKTEST_HEALTH_OUTPUTS),
	hours: z.number().int().min(1).max(168),
	min_markets: z.number().int().min(1).max(10_000).optional(),
	replay_engine: z.enum(["catalog", "legacy"]).optional(),
});
export type BacktestHealthParams = z.infer<typeof BacktestHealthParamsSchema>;

export interface BacktestHealthRequest {
	readonly windowStart: Date;
	readonly windowEnd: Date;
	readonly replayEngine: "catalog" | "legacy";
	readonly minMarkets: number;
	readonly signal?: AbortSignal;
}

export type BacktestHealthReader = (
	request: BacktestHealthRequest,
) => Promise<unknown>;

function unitForOutput(output: BacktestHealthOutput): string {
	switch (output) {
		case "p50_sec_per_100_markets":
		case "p50_sec_per_100_market_arms":
			return "s";
		case "completed_runs":
			return "runs";
		case "clean_success_rate_pct":
			return "%";
	}
}

/** `unsafe()` returns a bare array on postgres-js and `{ rows }` on node-postgres. */
const rowsOf = (result: unknown): unknown[] =>
	Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);

function parseNonNegativeInt(value: unknown): number | null {
	if (typeof value === "bigint") {
		const n = Number(value);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	if (typeof value === "number") {
		return Number.isInteger(value) && value >= 0 ? value : null;
	}
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const n = Number(value);
		return Number.isSafeInteger(n) && n >= 0 ? n : null;
	}
	return null;
}

function parseNullableNonNegativeFloat(
	value: unknown,
): { ok: true; value: number | null } | { ok: false } {
	if (value === null || value === undefined) return { ok: true, value: null };
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim().length > 0
				? Number(value)
				: Number.NaN;
	if (!Number.isFinite(n) || n < 0) return { ok: false };
	return { ok: true, value: n };
}

interface ParsedAggregate {
	completedRuns: number;
	belowMinMarketsDoneRuns: number;
	terminalNonStoppedRuns: number;
	cleanSuccessRuns: number;
	stoppedRuns: number;
	missingDurationOrHealthRuns: number;
	tapeGapRuns: number;
	stateOrFeedFaultRuns: number;
	noTapeRootsRuns: number;
	patchGuardFailedRuns: number;
	invalidRequestFailedRuns: number;
	otherFailedRuns: number;
	p50SecPer100Markets: number | null;
	p50SecPer100MarketArms: number | null;
	p50ArmCount: number | null;
}

function parseAggregateRow(
	result: unknown,
):
	| { readonly ok: true; readonly data: ParsedAggregate }
	| { readonly ok: false; readonly detail: string } {
	const rows = rowsOf(result);
	if (rows.length !== 1) return { ok: false, detail: "invalid_rows" };
	const row = rows[0] as Record<string, unknown> | null;
	if (!row || typeof row !== "object") {
		return { ok: false, detail: "invalid_rows" };
	}

	const completedRuns = parseNonNegativeInt(row.completed_runs);
	const belowMinMarketsDoneRuns = parseNonNegativeInt(
		row.below_min_markets_done_runs,
	);
	const terminalNonStoppedRuns = parseNonNegativeInt(
		row.terminal_non_stopped_runs,
	);
	const cleanSuccessRuns = parseNonNegativeInt(row.clean_success_runs);
	const stoppedRuns = parseNonNegativeInt(row.stopped_runs);
	const missingDurationOrHealthRuns = parseNonNegativeInt(
		row.missing_duration_or_health_runs,
	);
	const tapeGapRuns = parseNonNegativeInt(row.tape_gap_runs);
	const stateOrFeedFaultRuns = parseNonNegativeInt(
		row.state_or_feed_fault_runs,
	);
	const noTapeRootsRuns = parseNonNegativeInt(row.no_tape_roots_runs);
	const patchGuardFailedRuns = parseNonNegativeInt(row.patch_guard_failed_runs);
	const invalidRequestFailedRuns = parseNonNegativeInt(
		row.invalid_request_failed_runs,
	);
	const otherFailedRuns = parseNonNegativeInt(row.other_failed_runs);
	const p50Sec = parseNullableNonNegativeFloat(row.p50_sec_per_100_markets);
	const p50SecArms = parseNullableNonNegativeFloat(
		row.p50_sec_per_100_market_arms,
	);
	const p50Arms = parseNullableNonNegativeFloat(row.p50_arm_count);

	if (
		completedRuns === null ||
		belowMinMarketsDoneRuns === null ||
		terminalNonStoppedRuns === null ||
		cleanSuccessRuns === null ||
		stoppedRuns === null ||
		missingDurationOrHealthRuns === null ||
		tapeGapRuns === null ||
		stateOrFeedFaultRuns === null ||
		noTapeRootsRuns === null ||
		patchGuardFailedRuns === null ||
		invalidRequestFailedRuns === null ||
		otherFailedRuns === null ||
		!p50Sec.ok ||
		!p50SecArms.ok ||
		!p50Arms.ok
	) {
		return { ok: false, detail: "invalid_rows" };
	}

	if (
		cleanSuccessRuns > completedRuns ||
		completedRuns > terminalNonStoppedRuns ||
		missingDurationOrHealthRuns > completedRuns ||
		tapeGapRuns > completedRuns ||
		stateOrFeedFaultRuns > completedRuns ||
		BigInt(noTapeRootsRuns) +
			BigInt(patchGuardFailedRuns) +
			BigInt(invalidRequestFailedRuns) +
			BigInt(otherFailedRuns) !==
			BigInt(terminalNonStoppedRuns - completedRuns)
	) {
		return { ok: false, detail: "inconsistent_counts" };
	}

	return {
		ok: true,
		data: {
			completedRuns,
			belowMinMarketsDoneRuns,
			terminalNonStoppedRuns,
			cleanSuccessRuns,
			stoppedRuns,
			missingDurationOrHealthRuns,
			tapeGapRuns,
			stateOrFeedFaultRuns,
			noTapeRootsRuns,
			patchGuardFailedRuns,
			invalidRequestFailedRuns,
			otherFailedRuns,
			p50SecPer100Markets: p50Sec.value,
			p50SecPer100MarketArms: p50SecArms.value,
			p50ArmCount: p50Arms.value,
		},
	};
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

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function createBacktestHealthCalculator(deps: {
	/** Absent reads unavailable (`reader:not_configured`). */
	read?: BacktestHealthReader;
}): MetricCalculator {
	return {
		id: BACKTEST_HEALTH_CALCULATOR_ID,
		unit: "runs",
		unitFor: (params) =>
			unitForOutput(BacktestHealthParamsSchema.parse(params).output),
		display: "volume",
		windowSeconds: (params) =>
			BacktestHealthParamsSchema.parse(params).hours * 3_600,
		paramsSchema: BacktestHealthParamsSchema,
		budget: BACKTEST_HEALTH_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = BacktestHealthParamsSchema.parse(params);
			const unit = unitForOutput(p.output);
			const minMarkets = p.min_markets ?? DEFAULT_BACKTEST_MIN_MARKETS;
			const replayEngine = p.replay_engine ?? "catalog";
			const base = [
				"source:postgres",
				"table:poly_backtest_runs",
				`query:${BACKTEST_HEALTH_CALCULATOR_ID}`,
				`output:${p.output}`,
				`replay_engine:${replayEngine}`,
				`min_markets:${minMarkets}`,
				`window:${p.hours}h`,
				`cohort:completed_at:${ctx.window.start}..${ctx.window.end}`,
				"tape_gaps_excluded_from_clean_gate=true",
			];

			const reader = deps.read;
			if (!reader) {
				return unavailable(
					unit,
					"source_failed",
					[...base, "detail=reader:not_configured"],
					null,
				);
			}

			const startMs = Date.parse(ctx.window.start);
			const endMs = Date.parse(ctx.window.end);
			if (
				!Number.isFinite(startMs) ||
				!Number.isFinite(endMs) ||
				endMs <= startMs
			) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, "detail=invalid_window"],
					null,
				);
			}

			const raw = await ctx.read((signal) =>
				reader({
					windowStart: new Date(startMs),
					windowEnd: new Date(endMs),
					replayEngine,
					minMarkets,
					signal,
				}),
			);

			const parsed = parseAggregateRow(raw);
			if (!parsed.ok) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[...base, `detail=${parsed.detail}`],
					ctx.window.end,
				);
			}
			const d = parsed.data;
			const evidenceRefs = [
				...base,
				`counts:completed_runs=${d.completedRuns},below_min_markets_done_runs=${d.belowMinMarketsDoneRuns},terminal_non_stopped_runs=${d.terminalNonStoppedRuns},clean_success_runs=${d.cleanSuccessRuns},stopped_runs=${d.stoppedRuns},missing_duration_or_health_runs=${d.missingDurationOrHealthRuns}`,
				`health_diag:tape_gap_runs=${d.tapeGapRuns},state_or_feed_fault_runs=${d.stateOrFeedFaultRuns}`,
				`fail_diag:no_tape_roots=${d.noTapeRootsRuns},patch_guard=${d.patchGuardFailedRuns},invalid_request=${d.invalidRequestFailedRuns},other=${d.otherFailedRuns}`,
				`p50_arm_count:${d.p50ArmCount === null ? "null" : round1(d.p50ArmCount)}`,
				`p50_sec_per_100_market_arms:${d.p50SecPer100MarketArms === null ? "null" : round1(d.p50SecPer100MarketArms)}`,
			];

			if (p.output === "completed_runs") {
				return {
					value: d.completedRuns,
					unit,
					complete: true,
					sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
					evidenceRefs,
				};
			}

			if (d.missingDurationOrHealthRuns > 0) {
				return unavailable(
					unit,
					"incomplete_or_invalid_source",
					[
						...evidenceRefs,
						`detail=missing_duration_or_health:${d.missingDurationOrHealthRuns}`,
					],
					ctx.window.end,
				);
			}

			if (p.output === "p50_sec_per_100_markets") {
				if (d.completedRuns === 0) {
					return unavailable(
						unit,
						"insufficient_history",
						[...evidenceRefs, "detail=no_completed_runs"],
						ctx.window.end,
					);
				}
				if (d.p50SecPer100Markets === null) {
					return unavailable(
						unit,
						"incomplete_or_invalid_source",
						[...evidenceRefs, "detail=p50_null_with_completed_runs"],
						ctx.window.end,
					);
				}
				return {
					value: round1(d.p50SecPer100Markets),
					unit,
					complete: true,
					sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
					evidenceRefs,
				};
			}

			if (p.output === "p50_sec_per_100_market_arms") {
				if (d.completedRuns === 0) {
					return unavailable(
						unit,
						"insufficient_history",
						[...evidenceRefs, "detail=no_completed_runs"],
						ctx.window.end,
					);
				}
				if (d.p50SecPer100MarketArms === null && d.p50ArmCount === null) {
					return unavailable(
						unit,
						"insufficient_history",
						[...evidenceRefs, "detail=no_arm_count_runs"],
						ctx.window.end,
					);
				}
				if (d.p50SecPer100MarketArms === null) {
					return unavailable(
						unit,
						"incomplete_or_invalid_source",
						[...evidenceRefs, "detail=invalid_arm_count_with_completed_runs"],
						ctx.window.end,
					);
				}
				return {
					value: round1(d.p50SecPer100MarketArms),
					unit,
					complete: true,
					sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
					evidenceRefs,
				};
			}

			if (d.terminalNonStoppedRuns === 0) {
				return unavailable(
					unit,
					"zero_denominator",
					[...evidenceRefs, "detail=no_terminal_non_stopped_runs"],
					ctx.window.end,
				);
			}
			return {
				value: round2((d.cleanSuccessRuns / d.terminalNonStoppedRuns) * 100),
				unit,
				complete: true,
				sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
				evidenceRefs,
			};
		},
	};
}
