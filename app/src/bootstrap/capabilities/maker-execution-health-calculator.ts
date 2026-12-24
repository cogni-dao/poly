// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/maker-execution-health-calculator`
 * Purpose: Node calculator `poly.maker-execution-health@1` (task.1791071281, bug.5337):
 *   two durable Postgres-backed execution diagnostics for `poly.market-maker.two-sided`
 *   over placement-time cohorts `[T - hours, T)`:
 *     1. `cancel_pending_fill_rate_pct`: resting limit quotes hitting
 *        `cancel_pending_fill_accounting` or `pending_fill` as a percent of matched or
 *        filled limit quotes (including unsettled pending-fill rows so active
 *        `associate_trades`-lag storms alert immediately instead of reading 0 or building).
 *     2. `subcent_quote_share_pct`: share of placed resting limit quotes priced on
 *        sub-cent (`0.001`-tick, or finer) grids.
 * Scope: Measurement only. No venue call, no database call, no Mimir/Prometheus dependency.
 *   Registered through `createGoalMetrics({ nodeCalculators })` when a reader is injected.
 *   The reader (`./maker-execution-health-reader`) owns the RLS-scoped SQL; this module owns
 *   the strict params schema, validation, refusal ordering, and ratio math.
 * Invariants:
 *   - ONE_SOURCE_CALL: one `ctx.read`, one reader call returning one aggregate row.
 *   - METRIC_READS_NEED_A_GRANT: `has_grant !== true` refuses `metric_authority_unavailable`
 *     before any data-shape or zero-denominator refusal.
 *   - ABSENT_IS_NOT_ZERO: zero denominators refuse `zero_denominator`; counts below the
 *     minimum floor refuse `insufficient_history`; missing `placement` / missing or
 *     out-of-range `limit_price` / broken partition invariants refuse
 *     `incomplete_or_invalid_source`. Never returns 0 for unknown or sparse data.
 *   - HONEST_PROXY_NOT_PICKOFF_PROOF: `cancel_pending_fill_rate_pct` counts cancel-refused
 *     (or canceled-then-pending) limit orders hitting `FillAccountingPendingError` /
 *     `pending_fill`. It is a lower-bound proxy for mid-cancel pick-offs (immediate
 *     `getOrder` filled receipts or `realizedFromMarketTape` bypass the error), NOT a
 *     `match_time`-verified cancel-flight pick-off rate.
 *   - LIMIT_QUOTES_ONLY: both outputs scope to `attributes->>'placement' = 'limit'` so
 *     `market_fok` light-leg takes never dilute resting-quote shares.
 *   - PLACEMENT_COHORT: windows slice `poly_copy_trade_fills.observed_at` (placement time),
 *     unlagged so active storms appear on the next hourly tick.
 * Side-effects: IO (one bounded app-role Postgres read through the injected reader)
 * Links: https://poly.cognidao.org/knowledge/postmortem-cancel-subcent-blindspot,
 *   https://poly.cognidao.org/knowledge/poly-first-principles, work/items/task.1791071281,
 *   work/items/bug.5337
 * @public
 */

import { PolyAlgorithmFamilyIdSchema } from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";

export const MAKER_EXECUTION_HEALTH_CALCULATOR_ID =
	"poly.maker-execution-health@1";

export const DEFAULT_MIN_FILLS = 10;
export const DEFAULT_MIN_ORDERS = 20;

/** Hard bounds (published contract of this calculator; changing one is a version bump). */
export const MAKER_EXECUTION_HEALTH_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

const UNIT = "%";
const SOURCE = "postgres.poly_copy_trade_fills";

export const MAKER_EXECUTION_HEALTH_OUTPUTS = [
	"cancel_pending_fill_rate_pct",
	"subcent_quote_share_pct",
] as const;
export type MakerExecutionHealthOutput =
	(typeof MAKER_EXECUTION_HEALTH_OUTPUTS)[number];

export const MakerExecutionHealthParamsSchema = z.strictObject({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	billing_account_id: z.string().uuid(),
	hours: z.number().int().min(1).max(24),
	mode: z.enum(["live", "paper"]).optional(),
	output: z.enum(MAKER_EXECUTION_HEALTH_OUTPUTS),
	min_fills: z.number().int().min(1).max(10_000).optional(),
	min_orders: z.number().int().min(1).max(100_000).optional(),
});
export type MakerExecutionHealthParams = z.infer<
	typeof MakerExecutionHealthParamsSchema
>;

export interface MakerExecutionHealthRequest {
	readonly billingAccountId: string;
	readonly algorithmId: string;
	readonly mode: "live" | "paper";
	readonly windowStart: Date;
	readonly windowEnd: Date;
	readonly signal?: AbortSignal;
}

/**
 * Injected reader: ONE app-role RLS-scoped statement, raw driver result.
 * Throws on pool timeout, acquire abort, or SQLSTATE 57014 / 53300.
 */
export type MakerExecutionHealthReader = (
	request: MakerExecutionHealthRequest,
) => Promise<unknown>;

interface ParsedAggregate {
	hasGrant: boolean;
	placedOrders: number;
	missingPlacementOrders: number;
	nonLimitPlacedOrders: number;
	placedQuoteOrders: number;
	missingLimitPriceOrders: number;
	outOfRangePriceOrders: number;
	subcentQuoteOrders: number;
	settledFilledOrders: number;
	settledPendingFillOrders: number;
	settledCancelPendingFlagOrders: number;
	pendingUnsettledOrders: number;
	flagOnlyUnsettledOrders: number;
	matchedOrFilledOrders: number;
	cancelPendingOrders: number;
}

/** `execute()` returns a bare array on postgres-js and `{ rows }` on node-postgres. */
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

type ParseResult =
	| { readonly ok: true; readonly data: ParsedAggregate }
	| { readonly ok: false; readonly detail: string };

function parseAggregateRow(result: unknown): ParseResult {
	const rows = rowsOf(result);
	if (rows.length !== 1) return { ok: false, detail: "invalid_rows" };
	const row = rows[0] as Record<string, unknown> | null;
	if (!row || typeof row !== "object") {
		return { ok: false, detail: "invalid_rows" };
	}
	if (typeof row.has_grant !== "boolean") {
		return { ok: false, detail: "invalid_rows" };
	}
	// Check grant before inspecting any data counts (denied accounts never leak shape).
	if (!row.has_grant) {
		return {
			ok: true,
			data: {
				hasGrant: false,
				placedOrders: 0,
				missingPlacementOrders: 0,
				nonLimitPlacedOrders: 0,
				placedQuoteOrders: 0,
				missingLimitPriceOrders: 0,
				outOfRangePriceOrders: 0,
				subcentQuoteOrders: 0,
				settledFilledOrders: 0,
				settledPendingFillOrders: 0,
				settledCancelPendingFlagOrders: 0,
				pendingUnsettledOrders: 0,
				flagOnlyUnsettledOrders: 0,
				matchedOrFilledOrders: 0,
				cancelPendingOrders: 0,
			},
		};
	}

	const placedOrders = parseNonNegativeInt(row.placed_orders);
	const missingPlacementOrders = parseNonNegativeInt(
		row.missing_placement_orders,
	);
	const nonLimitPlacedOrders = parseNonNegativeInt(row.non_limit_placed_orders);
	const placedQuoteOrders = parseNonNegativeInt(row.placed_quote_orders);
	const missingLimitPriceOrders = parseNonNegativeInt(
		row.missing_limit_price_orders,
	);
	const outOfRangePriceOrders = parseNonNegativeInt(
		row.out_of_range_price_orders,
	);
	const subcentQuoteOrders = parseNonNegativeInt(row.subcent_quote_orders);
	const settledFilledOrders = parseNonNegativeInt(row.settled_filled_orders);
	const settledPendingFillOrders = parseNonNegativeInt(
		row.settled_pending_fill_orders,
	);
	const settledCancelPendingFlagOrders = parseNonNegativeInt(
		row.settled_cancel_pending_flag_orders,
	);
	const pendingUnsettledOrders = parseNonNegativeInt(
		row.pending_unsettled_orders,
	);
	const flagOnlyUnsettledOrders = parseNonNegativeInt(
		row.flag_only_unsettled_orders,
	);
	const matchedOrFilledOrders = parseNonNegativeInt(
		row.matched_or_filled_orders,
	);
	const cancelPendingOrders = parseNonNegativeInt(row.cancel_pending_orders);

	if (
		placedOrders === null ||
		missingPlacementOrders === null ||
		nonLimitPlacedOrders === null ||
		placedQuoteOrders === null ||
		missingLimitPriceOrders === null ||
		outOfRangePriceOrders === null ||
		subcentQuoteOrders === null ||
		settledFilledOrders === null ||
		settledPendingFillOrders === null ||
		settledCancelPendingFlagOrders === null ||
		pendingUnsettledOrders === null ||
		flagOnlyUnsettledOrders === null ||
		matchedOrFilledOrders === null ||
		cancelPendingOrders === null
	) {
		return { ok: false, detail: "invalid_rows" };
	}

	const pricedQuoteOrders =
		placedQuoteOrders - missingLimitPriceOrders - outOfRangePriceOrders;
	if (
		placedOrders !==
			placedQuoteOrders + missingPlacementOrders + nonLimitPlacedOrders ||
		pricedQuoteOrders < 0 ||
		subcentQuoteOrders > pricedQuoteOrders ||
		matchedOrFilledOrders > placedQuoteOrders ||
		cancelPendingOrders > matchedOrFilledOrders ||
		settledFilledOrders > matchedOrFilledOrders ||
		settledPendingFillOrders > settledFilledOrders ||
		settledCancelPendingFlagOrders > settledFilledOrders ||
		pendingUnsettledOrders > cancelPendingOrders ||
		flagOnlyUnsettledOrders > pendingUnsettledOrders
	) {
		return { ok: false, detail: "inconsistent_counts" };
	}

	return {
		ok: true,
		data: {
			hasGrant: true,
			placedOrders,
			missingPlacementOrders,
			nonLimitPlacedOrders,
			placedQuoteOrders,
			missingLimitPriceOrders,
			outOfRangePriceOrders,
			subcentQuoteOrders,
			settledFilledOrders,
			settledPendingFillOrders,
			settledCancelPendingFlagOrders,
			pendingUnsettledOrders,
			flagOnlyUnsettledOrders,
			matchedOrFilledOrders,
			cancelPendingOrders,
		},
	};
}

function unavailable(
	reason: NonNullable<MetricSample["reason"]>,
	evidenceRefs: string[],
	asOf: string | null,
): MetricSample {
	return {
		value: 0, // never read: `complete: false` persists value as null + reason
		unit: UNIT,
		complete: false,
		reason,
		sourceWatermarks: [{ source: SOURCE, asOf }],
		evidenceRefs,
	};
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function createMakerExecutionHealthCalculator(deps: {
	/** Absent reads unavailable (`reader:not_configured`). */
	read?: MakerExecutionHealthReader;
}): MetricCalculator {
	return {
		id: MAKER_EXECUTION_HEALTH_CALCULATOR_ID,
		unit: UNIT,
		unitFor: () => UNIT,
		// Lower is better for cancel-pending rate; regime share for sub-cent. Never SLO progress.
		display: "volume",
		windowSeconds: (params) =>
			MakerExecutionHealthParamsSchema.parse(params).hours * 3_600,
		paramsSchema: MakerExecutionHealthParamsSchema,
		budget: MAKER_EXECUTION_HEALTH_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = MakerExecutionHealthParamsSchema.parse(params);
			const mode = p.mode ?? "live";
			const minFills = p.min_fills ?? DEFAULT_MIN_FILLS;
			const minOrders = p.min_orders ?? DEFAULT_MIN_ORDERS;
			const base = [
				"source:postgres",
				"table:poly_copy_trade_fills",
				`query:${MAKER_EXECUTION_HEALTH_CALCULATOR_ID}`,
				`output:${p.output}`,
				`algorithm:${p.algorithm_id}`,
				`mode:${mode}`,
				`window:${p.hours}h`,
				`cohort:observed_at:${ctx.window.start}..${ctx.window.end}`,
			];

			const reader = deps.read;
			if (!reader) {
				return unavailable(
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
					"incomplete_or_invalid_source",
					[...base, "detail=invalid_window"],
					null,
				);
			}

			const raw = await ctx.read((signal) =>
				reader({
					billingAccountId: p.billing_account_id,
					algorithmId: p.algorithm_id,
					mode,
					windowStart: new Date(startMs),
					windowEnd: new Date(endMs),
					signal,
				}),
			);

			const parsed = parseAggregateRow(raw);
			if (!parsed.ok) {
				return unavailable(
					"incomplete_or_invalid_source",
					[...base, `detail=${parsed.detail}`],
					ctx.window.end,
				);
			}
			const d = parsed.data;
			if (!d.hasGrant) {
				return unavailable(
					"metric_authority_unavailable",
					[...base, "detail=no_account_read_grant"],
					null,
				);
			}

			const evidenceRefs = [
				...base,
				`placed:total=${d.placedOrders},limit=${d.placedQuoteOrders},non_limit=${d.nonLimitPlacedOrders},missing_placement=${d.missingPlacementOrders}`,
				`price:missing=${d.missingLimitPriceOrders},out_of_range=${d.outOfRangePriceOrders},subcent=${d.subcentQuoteOrders}`,
				`fills:matched_or_filled=${d.matchedOrFilledOrders},cancel_pending=${d.cancelPendingOrders},settled_filled=${d.settledFilledOrders},settled_pending_fill=${d.settledPendingFillOrders},settled_cancel_pending_flag=${d.settledCancelPendingFlagOrders},pending_unsettled=${d.pendingUnsettledOrders},flag_only_unsettled=${d.flagOnlyUnsettledOrders}`,
				"basis:cancel_pending_proxy_not_match_time_pickoff",
			];

			if (d.missingPlacementOrders > 0) {
				return unavailable(
					"incomplete_or_invalid_source",
					[
						...evidenceRefs,
						`detail=placement_missing:${d.missingPlacementOrders}`,
					],
					ctx.window.end,
				);
			}

			if (p.output === "cancel_pending_fill_rate_pct") {
				if (d.matchedOrFilledOrders === 0) {
					return unavailable(
						"zero_denominator",
						[...evidenceRefs, "detail=no_matched_or_filled_orders"],
						ctx.window.end,
					);
				}
				if (d.matchedOrFilledOrders < minFills) {
					return unavailable(
						"insufficient_history",
						[
							...evidenceRefs,
							`detail=matched_or_filled_orders=${d.matchedOrFilledOrders}_of_${minFills}`,
						],
						ctx.window.end,
					);
				}
				return {
					value: round2(
						(d.cancelPendingOrders / d.matchedOrFilledOrders) * 100,
					),
					unit: UNIT,
					complete: true,
					sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
					evidenceRefs,
				};
			}

			if (d.missingLimitPriceOrders > 0) {
				return unavailable(
					"incomplete_or_invalid_source",
					[
						...evidenceRefs,
						`detail=limit_price_missing:${d.missingLimitPriceOrders}`,
					],
					ctx.window.end,
				);
			}
			if (d.outOfRangePriceOrders > 0) {
				return unavailable(
					"incomplete_or_invalid_source",
					[
						...evidenceRefs,
						`detail=limit_price_out_of_range:${d.outOfRangePriceOrders}`,
					],
					ctx.window.end,
				);
			}
			if (d.placedQuoteOrders === 0) {
				return unavailable(
					"zero_denominator",
					[...evidenceRefs, "detail=no_placed_quote_orders"],
					ctx.window.end,
				);
			}
			if (d.placedQuoteOrders < minOrders) {
				return unavailable(
					"insufficient_history",
					[
						...evidenceRefs,
						`detail=placed_quote_orders=${d.placedQuoteOrders}_of_${minOrders}`,
					],
					ctx.window.end,
				);
			}
			return {
				value: round2((d.subcentQuoteOrders / d.placedQuoteOrders) * 100),
				unit: UNIT,
				complete: true,
				sourceWatermarks: [{ source: SOURCE, asOf: ctx.window.end }],
				evidenceRefs,
			};
		},
	};
}
