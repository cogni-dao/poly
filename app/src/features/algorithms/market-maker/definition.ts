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

export const MarketMakerConfigSchema = z
	.object({
		observationSlots: z.number().int().min(1).max(50).optional(),
		lookaheadMs: z.number().int().min(60_000).max(86_400_000).optional(),
		firstEntryWindowMs: z.number().int().min(1_000).max(60_000).optional(),
		pairSum: z.number().gt(0).lt(2),
		levels: z.union([z.literal(1), z.literal(2), z.literal(3)]),
		sizeShares: z.number().positive(),
		maxSpreadCents: z.number().positive(),
		inventoryCapShares: z.number().positive(),
		marketCapUsd: z.number().positive(),
		// Required boolean for v0 parity; ignored when `engineVersion === "v1"`; v2 always guards unmatched VWAP.
		realizedLegCap: z.boolean(),
		engineVersion: z.enum(["v0", "v1", "v2"]).optional(),
		cancelP95Ms: z.number().finite().nullable().optional(),
		filledLegPauseMs: z.number().int().min(0).max(300_000).optional(),
		requoteTicks: z.number().int().min(0).max(10).optional(),
		levelStepTicks: z.number().int().min(1).optional(),
		levelSizeShares: z
			.array(z.number().finite().positive())
			.min(1)
			.max(3)
			.optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.engineVersion !== "v2") {
			if (cfg.levels !== 1) {
				ctx.addIssue({
					code: "custom",
					path: ["levels"],
					message: "levels > 1 requires engineVersion v2",
				});
			}
			if (cfg.levelStepTicks !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["levelStepTicks"],
					message: "levelStepTicks requires engineVersion v2",
				});
			}
			if (cfg.levelSizeShares !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["levelSizeShares"],
					message: "levelSizeShares requires engineVersion v2",
				});
			}
			return;
		}
		if (
			cfg.levelSizeShares !== undefined &&
			cfg.levelSizeShares.length !== cfg.levels
		) {
			ctx.addIssue({
				code: "custom",
				path: ["levelSizeShares"],
				message: "levelSizeShares length must match levels",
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
				: plan.intents.length > 0 || plan.cancels.length > 0
					? "ready"
					: "skipped",
		reason: plan.reason,
		orders: plan.intents.map((quote) => ({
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
	configSchemaVersion: "market-maker-config-v4",
	nativeTrigger: "book_change",
	parseInput: marketMakerInputParser,
	parseConfig: schemaParser(
		MarketMakerConfigSchema as z.ZodType<MarketMakerConfig>,
	),
	decide: marketMakerDecision,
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
