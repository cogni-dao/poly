// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/definition`
 * Purpose: Pure `AlgorithmDefinition` and plugin registration for
 *   `poly.market-maker.two-sided`.
 * Scope: Pure validation and decision adapter only. Zero I/O.
 * @public
 */

import { z } from "zod";
import {
	type AlgorithmDefinition,
	type AlgorithmPlugin,
	type CanonicalAlgorithmDecision,
	type RegisteredAlgorithmDefinition,
	schemaParser,
} from "../contract";
import { MARKET_MAKER_CONTROL } from "./control";
import {
	joinMarketMakerInput,
	MARKET_MAKER_INPUT_CONTRACT_V2,
	splitMarketMakerInput,
} from "./planner/input-split";
import {
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	planTwoSidedQuotes,
} from "./planner/plan";
import { MARKET_MAKER_REASON_CLASSES } from "./reason-classes";

export const MarketMakerConfigSchema = z
	.object({
		observationSlots: z.number().int().min(1).max(50).optional(),
		lookaheadMs: z.number().int().min(60_000).max(86_400_000).optional(),
		firstEntryWindowMs: z.number().int().min(1_000).max(60_000).optional(),
		// Lane-only entry phase (task.1791071225); absent = start-of-game entry.
		entryPhase: z.literal("live").optional(),
		// Lane-only game-read hold (bug.5275): 1 keeps the last good game read across one
		// failed poll; absent or 0 = today's behaviour. Other values are rejected here.
		gameMissedPollsHeld: z.union([z.literal(0), z.literal(1)]).optional(),
		pairSum: z.number().gt(0).lt(2),
		levels: z.literal(1),
		sizeShares: z.number().positive(),
		maxSpreadCents: z.number().positive(),
		inventoryCapShares: z.number().positive(),
		marketCapUsd: z.number().positive(),
		// Required boolean for v0 parity; ignored when `engineVersion` is `"v1"` or `"v2"`.
		realizedLegCap: z.boolean(),
		engineVersion: z.enum(["v0", "v1", "v2"]).optional(),
		cancelP95Ms: z.number().finite().nullable().optional(),
		filledLegPauseMs: z.number().int().min(0).max(300_000).optional(),
		requoteTicks: z.number().int().min(0).max(10).optional(),
		minHalfSpreadCents: z.number().int().min(1).max(20).optional(),
		// Post-score pause shield (task.1791071265); absent or 0 = disabled.
		postScorePauseMs: z.number().int().min(0).max(60_000).optional(),
		// Opt-in dual-leg 2c bid-depth collapse pause (task.1791071304); absent or 0 = disabled.
		depthCollapsePauseMs: z.number().int().min(0).max(3_000).optional(),
		velocityPauseCents: z.number().int().min(1).max(20).optional(),
		minFairPrice: z.number().gt(0).lt(1).optional(),
		maxFairPrice: z.number().gt(0).lt(1).optional(),
		maxUnhedgedCostUsd: z.number().positive().optional(),
		maxHedgePairSum: z.number().gt(0).lt(2).optional(),
		skewSharesPerTick: z.number().gt(0).lte(1000).optional(),
		// Light-leg take band (task.1791071183); absent = no take.
		takerHedgeBandShares: z.number().min(0).max(10_000).optional(),
		// Hedge-cap basis (bug.5273); absent = whole-token VWAP.
		hedgeCapBasis: z.literal("unmatched").optional(),
		// Opt-in v2 opening top-bid-sum cap (ABSENT_IS_OLD = disabled).
		maxOpenTopBidSum: z.number().gt(0).lt(1).optional(),
		// Opt-in v2 opening top-bid depth floor in USD per leg (ABSENT_IS_OLD = disabled).
		minOpenBidDepthUsd: z.number().positive().optional(),
		// Opt-in v2 opening elapsed-minutes cap since startedAtMs (ABSENT_IS_OLD = disabled).
		maxOpenElapsedMinutes: z.number().gt(0).max(1_440).optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.engineVersion === "v2") {
			const purged = [
				"cancelP95Ms",
				"filledLegPauseMs",
				"requoteTicks",
				"velocityPauseCents",
				"skewSharesPerTick",
				"takerHedgeBandShares",
			] as const;
			for (const key of purged) {
				if (cfg[key] !== undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: [key],
						message: `${key} is purged in engineVersion "v2" (RN1 core)`,
					});
				}
			}
		}
		if (
			cfg.engineVersion === "v2" &&
			cfg.maxHedgePairSum !== undefined &&
			cfg.hedgeCapBasis !== "unmatched"
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hedgeCapBasis"],
				message:
					'maxHedgePairSum in engineVersion "v2" requires hedgeCapBasis "unmatched"',
			});
		}
		if (
			cfg.hedgeCapBasis !== undefined &&
			((cfg.engineVersion !== "v1" && cfg.engineVersion !== "v2") ||
				cfg.maxHedgePairSum === undefined)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hedgeCapBasis"],
				message:
					'hedgeCapBasis requires engineVersion "v1" or "v2" and maxHedgePairSum',
			});
		}
		if (cfg.takerHedgeBandShares !== undefined && cfg.engineVersion !== "v1") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["takerHedgeBandShares"],
				message: 'takerHedgeBandShares requires engineVersion "v1"',
			});
		}
		if (
			cfg.minFairPrice !== undefined &&
			cfg.maxFairPrice !== undefined &&
			cfg.minFairPrice >= cfg.maxFairPrice
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxFairPrice"],
				message: "maxFairPrice must be greater than minFairPrice",
			});
		}
		if (cfg.maxOpenTopBidSum !== undefined && cfg.engineVersion !== "v2") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxOpenTopBidSum"],
				message: 'maxOpenTopBidSum requires engineVersion "v2"',
			});
		}
		if (cfg.minOpenBidDepthUsd !== undefined && cfg.engineVersion !== "v2") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["minOpenBidDepthUsd"],
				message: 'minOpenBidDepthUsd requires engineVersion "v2"',
			});
		}
		if (cfg.maxOpenElapsedMinutes !== undefined && cfg.engineVersion !== "v2") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxOpenElapsedMinutes"],
				message: 'maxOpenElapsedMinutes requires engineVersion "v2"',
			});
		}
	});

function marketMakerInputParser(
	value: unknown,
):
	| Readonly<{ success: true; data: MarketMakerInput }>
	| Readonly<{ success: false }> {
	if (!value || typeof value !== "object") return { success: false };
	const candidate = value as Partial<MarketMakerInput>;
	if (
		typeof candidate.nowMs !== "number" ||
		!Number.isFinite(candidate.nowMs) ||
		typeof candidate.conditionId !== "string" ||
		!Array.isArray(candidate.tokens) ||
		!Array.isArray(candidate.ownOrders)
	) {
		return { success: false };
	}
	return { success: true, data: value as MarketMakerInput };
}

function marketMakerDecision(
	input: MarketMakerInput,
	config: MarketMakerConfig,
): CanonicalAlgorithmDecision {
	const plan: MarketMakerPlan = planTwoSidedQuotes(input, config);
	const marketId = `prediction-market:polymarket:${input.conditionId}`;
	return {
		status:
			plan.status === "blocked"
				? "blocked"
				: plan.intents.length > 0 ||
						plan.cancels.length > 0 ||
						plan.takes.length > 0
					? "ready"
					: "skipped",
		reason: plan.reason,
		orders: [
			...plan.intents.map((quote) => ({
				market_id: marketId,
				condition_id: input.conditionId,
				token_id: quote.tokenId,
				outcome: quote.outcome,
				side: "BUY" as const,
				size_usdc: quote.sizeUsdc,
				shares: quote.shares,
				limit_price: quote.limitPrice,
				position_branch: "market_maker",
			})),
			// Light-leg take: a fill-or-kill taker BUY (maker-light-leg-take).
			...plan.takes.map((take) => ({
				market_id: marketId,
				condition_id: input.conditionId,
				token_id: take.tokenId,
				outcome: take.outcome,
				side: "BUY" as const,
				size_usdc: take.sizeUsdc,
				shares: take.shares,
				limit_price: take.limitPrice,
				position_branch: "market_maker_take",
			})),
		],
		cancellations: plan.cancels.map((cancel) => ({
			order_id: cancel.orderId,
			reason: cancel.reason,
			condition_id: input.conditionId,
			token_id: cancel.tokenId,
		})),
		diagnostics: { source_plan: plan },
	};
}

export const marketMakerDefinition: AlgorithmDefinition<
	MarketMakerInput,
	MarketMakerConfig
> = Object.freeze({
	algorithmId: "poly.market-maker.two-sided",
	codeVersion: "market-maker/two-sided-v1",
	inputContractVersion: MARKET_MAKER_INPUT_CONTRACT_V2,
	configSchemaVersion: "market-maker-config-v5",
	nativeTrigger: "book_change",
	parseInput: marketMakerInputParser,
	parseConfig: schemaParser(
		MarketMakerConfigSchema as z.ZodType<MarketMakerConfig>,
	),
	decide: marketMakerDecision,
	reasonClasses: MARKET_MAKER_REASON_CLASSES,
	splitInput: splitMarketMakerInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinMarketMakerInput(
			facts as Parameters<typeof joinMarketMakerInput>[0],
			runFacts as Parameters<typeof joinMarketMakerInput>[1],
		);
	},
});

export const marketMakerPlugin: AlgorithmPlugin = Object.freeze({
	family: "market-maker",
	control: MARKET_MAKER_CONTROL,
	definitions: Object.freeze({
		"poly.market-maker.two-sided":
			marketMakerDefinition as RegisteredAlgorithmDefinition,
	}),
});
