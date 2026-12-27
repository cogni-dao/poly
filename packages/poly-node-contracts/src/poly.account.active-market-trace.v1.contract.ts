// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.active-market-trace.v1.contract`
 * Purpose: Wire contract for `poly.account.active-market-trace.v1` — the
 *   DB-backed, RLS-protected, deterministic algorithm market-trace projection
 *   and TradingView-style SVG artifact for one active market of an account.
 * Scope: Pure Zod metadata only. Zero `.transform()` calls so JSON Schema
 *   projects cleanly in output mode (`GENERATED_DISCOVERY`).
 * Invariants:
 *   - SAVED_FACTS_ONLY: zero live Polymarket calls; all series/fills/orders
 *     originate from tenant-scoped Postgres tables (plus public market metadata
 *     and price history gated behind account association).
 *   - DETERMINISTIC_TRACE: `trace_digest` and `image.sha256` bind the exact
 *     canonical `algo-market-trace/v1` projection and rendered SVG bytes.
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import { z } from "zod";
import { PolyAlgorithmFamilyIdSchema } from "./poly.account.algorithm-net-pnl.v1.contract";

const IsoTimestampSchema = z.string().datetime({ offset: true });
const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const ConditionIdSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const PolyAccountActiveMarketTraceQuerySchema = z.object({
	billing_account_id: z.string().uuid(),
	condition_id: ConditionIdSchema,
	mode: z.enum(["live", "paper"]).optional(),
	algorithm_id: PolyAlgorithmFamilyIdSchema.optional(),
	include_svg: z.enum(["true", "false"]).optional(),
});
export type PolyAccountActiveMarketTraceQuery = z.infer<
	typeof PolyAccountActiveMarketTraceQuerySchema
>;

export const PolyAccountActiveMarketTraceOwnerQuerySchema =
	PolyAccountActiveMarketTraceQuerySchema.omit({ billing_account_id: true });
export type PolyAccountActiveMarketTraceOwnerQuery = z.infer<
	typeof PolyAccountActiveMarketTraceOwnerQuerySchema
>;

export const PolyAlgorithmTracePricePointSchema = z.object({
	tsMs: z.number(),
	mid: z.number(),
});

export const PolyAlgorithmTraceMarkerSchema = z.object({
	id: z.string(),
	tsMs: z.number(),
	tokenId: z.string(),
	outcomeLabel: z.string(),
	side: z.enum(["BUY", "SELL"]),
	role: z.enum(["maker", "taker"]),
	nativePrice: z.number(),
	chartProbA: z.number(),
	secondaryProbB: z.number().nullable(),
	shares: z.number(),
	kind: z.enum([
		"long_entry",
		"long_exit",
		"opposite_leg_buy",
		"opposite_leg_sell",
	]),
	label: z.string(),
});

export const PolyAlgorithmTraceLineSchema = z.object({
	id: z.string(),
	kind: z.enum([
		"vwap_a",
		"vwap_b_equiv",
		"resting_order",
		"desired_quote",
		"desired_hedge_target",
		"desired_sell",
		"settlement_target",
		"quoting_band_min",
		"quoting_band_max",
	]),
	side: z.enum(["BUY", "SELL"]).nullable(),
	tokenId: z.string().nullable(),
	nativePrice: z.number(),
	chartProbA: z.number(),
	shares: z.number().nullable(),
	label: z.string(),
	sublabel: z.string().nullable(),
	tone: z.enum(["emerald", "sky", "amber", "rose", "slate"]),
	style: z.enum(["solid", "dashed", "dotted"]),
	extendsFuture: z.boolean(),
});

export const PolyAlgorithmTraceZoneSchema = z.object({
	id: z.string(),
	kind: z.enum([
		"locked_pair_profit",
		"underwater_pair_spread",
		"hedge_profit_target",
		"adverse_risk",
		"extreme_odds_no_quote",
		"settlement_profit",
	]),
	minProbA: z.number(),
	maxProbA: z.number(),
	scope: z.enum(["full", "future"]),
	tone: z.enum(["emerald", "rose", "slate"]),
	label: z.string().nullable(),
});

export const PolyAlgorithmTracePositionDirectionSchema = z.enum([
	"up",
	"down",
	"locked_profit",
	"locked_loss",
	"flat",
]);
export type PolyAlgorithmTracePositionDirection = z.infer<
	typeof PolyAlgorithmTracePositionDirectionSchema
>;

export const PolyAlgorithmTracePositionStepSchema = z.object({
	tsMs: z.number(),
	sharesA: z.number(),
	sharesB: z.number(),
	costUsdcA: z.number(),
	costUsdcB: z.number(),
	realizedPnlUsdc: z.number(),
	feesUsdc: z.number(),
	feesComplete: z.boolean(),
	basisComplete: z.boolean(),
	matchedShares: z.number(),
	netDeltaShares: z.number(),
	preferredDirection: PolyAlgorithmTracePositionDirectionSchema,
	breakevenProbA: z.number().nullable(),
	pnlAtYesWinUsdc: z.number(),
	pnlAtNoWinUsdc: z.number(),
});
export type PolyAlgorithmTracePositionStep = z.infer<
	typeof PolyAlgorithmTracePositionStepSchema
>;

export const PolyAccountEventSiblingSchema = z.object({
	condition_id: ConditionIdSchema,
	label: z.string(),
	title: z.string(),
	market_slug: z.string().nullable(),
	token_ids: z.tuple([z.string(), z.string()]),
	outcomes: z.tuple([z.string(), z.string()]),
	last_price_a: z.number().nullable(),
});
export type PolyAccountEventSibling = z.infer<
	typeof PolyAccountEventSiblingSchema
>;

export const PolyAlgorithmMarketTraceSchema = z.object({
	schemaVersion: z.literal("algo-market-trace/v1"),
	algorithmId: z.string(),
	algorithmVersionId: z.string().nullable(),
	configHash: z.string().nullable(),
	engineVersion: z.string().nullable(),
	exitMechanism: z.enum([
		"paired_opposite_buy_to_settlement",
		"literal_sell",
		"hold_to_settlement",
		"none",
	]),
	conditionId: z.string(),
	marketTitle: z.string(),
	outcomes: z.tuple([z.string(), z.string()]),
	tokenIds: z.tuple([z.string(), z.string()]),
	asOfMs: z.number(),
	windowStartMs: z.number(),
	windowEndMs: z.number(),
	currentMidA: z.number().nullable(),
	priceSeries: z.array(PolyAlgorithmTracePricePointSchema),
	markers: z.array(PolyAlgorithmTraceMarkerSchema),
	lines: z.array(PolyAlgorithmTraceLineSchema),
	zones: z.array(PolyAlgorithmTraceZoneSchema),
	positionTimeline: z.array(PolyAlgorithmTracePositionStepSchema).optional(),
	summary: z.object({
		configAvailable: z.boolean(),
		holdingsComplete: z.boolean(),
		matchedShares: z.number().nullable(),
		unmatchedShares: z.number().nullable(),
		heavyOutcome: z.string().nullable(),
		vwapA: z.number().nullable(),
		vwapB: z.number().nullable(),
		pairVwap: z.number().nullable(),
		lockedEdgeCents: z.number().nullable(),
		buyFillsCount: z.number().int().nonnegative(),
		sellFillsCount: z.number().int().nonnegative(),
		restingOrdersCount: z.number().int().nonnegative(),
		desiredQuotesCount: z.number().int().nonnegative(),
		activeReason: z.string().nullable(),
		activeDetail: z.string().nullable(),
		activeReasonClass: z.enum([
			"acting",
			"expected_hold",
			"failure",
			"unclassified",
		]),
		hedgeCapBasis: z.enum([
			"whole_token_vwap",
			"whole_token_vwap_upper_bound",
			"realized_leg_cap",
			"fifo_unmatched_lots",
			"unavailable",
		]),
		desiredStandingSummary: z.string().nullable(),
	}),
	dataQuality: z.object({
		fillSource: z.enum(["order_trades", "ledger_fallback", "mixed", "none"]),
		priceSeriesSource: z.enum([
			"market_price_history",
			"execution_prices",
			"none",
		]),
		priceSeriesPoints: z.number().int().nonnegative(),
		fillsTruncated: z.boolean(),
		tradesTruncated: z.boolean(),
		restingOrdersTruncated: z.boolean(),
	}),
});

export const PolyAccountActiveMarketTraceResponseSchema = z.object({
	billing_account_id: z.string().uuid(),
	mode: z.enum(["live", "paper"]),
	condition_id: ConditionIdSchema,
	captured_at: IsoTimestampSchema,
	account: z.object({
		wallet_address: z.string().nullable(),
		funder_address: z.string().nullable(),
		wallet_kind: z.enum(["privy_live", "paper"]).nullable(),
	}),
	market: z.object({
		title: z.string(),
		event_slug: z.string().nullable(),
		market_slug: z.string().nullable(),
		outcomes: z.tuple([z.string(), z.string()]),
		token_ids: z.tuple([z.string(), z.string()]),
	}),
	trace: PolyAlgorithmMarketTraceSchema,
	trace_digest: Sha256Schema,
	image: z
		.object({
			mime: z.literal("image/svg+xml"),
			width: z.number().int().positive(),
			height: z.number().int().positive(),
			svg: z.string().min(1),
			sha256: Sha256Schema,
		})
		.optional(),
	resting_orders: z.array(
		z.object({
			order_id: z.string(),
			token_id: z.string(),
			side: z.enum(["BUY", "SELL"]),
			limit_price: z.number(),
			shares: z.number().nullable(),
			placed_at: IsoTimestampSchema.nullable(),
			status: z.string(),
		}),
	),
	recent_fills: z.array(
		z.object({
			id: z.string(),
			ts_ms: z.number(),
			token_id: z.string(),
			outcome: z.string(),
			side: z.enum(["BUY", "SELL"]),
			price: z.number(),
			shares: z.number(),
			role: z.enum(["maker", "taker"]),
			order_id: z.string(),
			fee_usdc: z.number().nullable(),
		}),
	),
	event_siblings: z.array(PolyAccountEventSiblingSchema).optional(),
});
export type PolyAccountActiveMarketTraceResponse = z.infer<
	typeof PolyAccountActiveMarketTraceResponseSchema
>;

export const polyAccountActiveMarketTraceOperation = {
	id: "poly.account.active-market-trace.v1",
	summary:
		"Deterministic algorithm market trace (and optional SVG image) for one active market of an account",
	input: PolyAccountActiveMarketTraceQuerySchema,
	output: PolyAccountActiveMarketTraceResponseSchema,
} as const;
