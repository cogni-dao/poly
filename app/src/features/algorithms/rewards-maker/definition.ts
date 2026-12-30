// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/definition`
 * Purpose: Pure `AlgorithmDefinition` and plugin registration for `poly.rewards-maker`.
 * Scope: Pure validation and decision adapter only. Zero I/O.
 * @public
 */

import { z } from "zod";
import type { StreamingFeatureSnapshot } from "../../market-features";
import {
	type AlgorithmDefinition,
	type AlgorithmPlugin,
	type CanonicalAlgorithmDecision,
	type CanonicalAlgorithmOrder,
	type RegisteredAlgorithmDefinition,
	schemaParser,
} from "../contract";
import type { AlgorithmMarketTraceInput } from "../market-trace-types";
import { REWARDS_MAKER_CONTROL } from "./control";
import { projectRewardsMakerTrace } from "./market-trace";
import {
	joinRewardsMakerInput,
	REWARDS_MAKER_INPUT_CONTRACT_V2,
	type RewardsMakerRunFacts,
	type RewardsMakerSplitFacts,
	splitRewardsMakerInput,
} from "./planner/input-split";
import {
	REWARDS_MAKER_ALGORITHM_ID,
	type RewardsMakerConfig,
} from "./planner/plan";
import { REWARDS_MAKER_REASON_CLASSES } from "./reason-classes";
import {
	planRewardsMakerWithFeatures,
	type RewardsMakerFeatureInput,
} from "./regime-gate";

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

export const RewardsMakerConfigSchema = z
	.object({
		quoteOffsetFraction: z.number().gt(0).lt(0.95),
		maxQuoteOffsetCents: z.number().positive().max(25),
		sizeShares: z.number().positive().max(10_000),
		marketCapUsd: z.number().positive().max(10_000),
		maxInventorySkewShares: z.number().positive().max(10_000),
		requoteTicks: z.number().int().min(1).max(10),
		staleBookMs: z.number().int().min(5_000).max(120_000),
		minMid: z.number().gt(0).lt(0.5),
		maxMid: z.number().gt(0.5).lt(1),
		minHoursToExpiry: z.number().positive().max(72),
		regimeFreezeEnabled: z.boolean().optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minMid >= cfg.maxMid) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxMid"],
				message: "maxMid must be greater than minMid",
			});
		}
	});

const RewardsMakerBookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
	})
	.strict();

const PricingRegimeSchema = z
	.object({
		regime: z.enum([
			"stationary_chop",
			"post_shock_overshoot",
			"momentum_continuation",
			"lead_flip_inflection",
			"one_way_blowout",
		]),
		warmedUp: z.boolean(),
		trendScore: finiteNumber.optional(),
		reversionScore: finiteNumber.optional(),
		shockProb: finiteNumber.optional(),
		confidence: finiteNumber.optional(),
		externalFairBasisCents: nullableFinite.optional(),
	})
	.strict();

const StreamingFeatureSnapshotSchema = z
	.object({
		observedAtMs: nullableFinite,
		mid: nullableFinite,
		spreadCents: nullableFinite,
		microPrice: nullableFinite,
		obiL1: nullableFinite,
		obiL5: nullableFinite,
		obiL5Levels: nullableFinite,
		ofi1s: nullableFinite,
		ofi5s: nullableFinite,
		ofi30s: nullableFinite,
		bidDepthWithin2c: nullableFinite,
		askDepthWithin2c: nullableFinite,
		depthImbalance2c: nullableFinite,
		lastTradePrice: nullableFinite,
		lastTradeSide: z.enum(["BUY", "SELL"]).nullable(),
		lastTradeSize: nullableFinite,
		lastTradeAgeMs: nullableFinite,
		logitReturn1s: nullableFinite,
		logitReturn5s: nullableFinite,
		logitReturn30s: nullableFinite,
		logitReturn2m: nullableFinite,
		logitReturn10m: nullableFinite,
		logitReturn60m: nullableFinite,
		rv: nullableFinite,
		bv: nullableFinite,
		jumpRatio: nullableFinite,
		efficiencyRatio: nullableFinite,
		varianceRatio5: nullableFinite,
		zDislocation: nullableFinite,
		hawkesLambda: nullableFinite,
		pinGamma: nullableFinite,
		cusumUp: finiteNumber,
		cusumDown: finiteNumber,
		sampleCount: finiteNumber,
		spanMs: finiteNumber,
		warmedUp: z.boolean(),
		externalFairBasisCents: nullableFinite,
		externalFairAgeMs: nullableFinite,
	})
	.strict();

export const RewardsMakerInputSchema = z
	.object({
		conditionId: z.string().min(1),
		yesTokenId: z.string().min(1),
		noTokenId: z.string().min(1),
		tickSize: finiteNumber.positive(),
		acceptingOrders: z.boolean(),
		minOrderUsdc: nullableFinite,
		rewardsMaxSpreadCents: finiteNumber.positive(),
		rewardsMinSizeShares: finiteNumber.positive(),
		weatherFloor: z
			.object({
				unit: z.enum(["C", "F"]),
				bracketMaxInclusive: finiteNumber,
				observedHigh: finiteNumber,
			})
			.strict()
			.nullable()
			.optional()
			.default(null),
		yesBook: RewardsMakerBookTopSchema.nullable(),
		noBook: RewardsMakerBookTopSchema.nullable(),
		holdings: z.array(
			z
				.object({
					tokenId: z.string().min(1),
					shares: finiteNumber.nonnegative(),
					costUsdc: finiteNumber.nonnegative(),
				})
				.strict(),
		),
		openOrders: z.array(
			z
				.object({
					orderId: z.string().min(1),
					tokenId: z.string().min(1),
					side: z.enum(["BUY", "SELL"]),
					price: finiteNumber.positive(),
					shares: finiteNumber.positive(),
					placedAtMs: finiteNumber,
				})
				.strict(),
		),
		nowMs: finiteNumber,
		endDateMs: nullableFinite,
		bookObservedAtMs: nullableFinite,
		metadataObservedAtMs: nullableFinite,
		accountObservedAtMs: nullableFinite,
		weatherObservedAtMs: nullableFinite.optional().default(null),
		pricingRegime: PricingRegimeSchema.nullable().optional(),
		yesFeatures: StreamingFeatureSnapshotSchema.nullable().optional(),
		noFeatures: StreamingFeatureSnapshotSchema.nullable().optional(),
	})
	.strict();

type RewardsMakerDefinitionRunFacts = RewardsMakerRunFacts & {
	readonly yesFeatures?: StreamingFeatureSnapshot | null;
	readonly noFeatures?: StreamingFeatureSnapshot | null;
};

function splitRewardsMakerFeatureInput(input: RewardsMakerFeatureInput): {
	facts: RewardsMakerSplitFacts;
	runFacts: RewardsMakerDefinitionRunFacts;
} {
	const { yesFeatures, noFeatures, ...baseInput } = input;
	const base = splitRewardsMakerInput(baseInput);
	if (yesFeatures === undefined && noFeatures === undefined) {
		return base;
	}
	return {
		facts: base.facts,
		runFacts: {
			...base.runFacts,
			...(yesFeatures !== undefined ? { yesFeatures } : {}),
			...(noFeatures !== undefined ? { noFeatures } : {}),
		},
	};
}

function joinRewardsMakerFeatureInput(
	facts: RewardsMakerSplitFacts,
	runFacts: RewardsMakerDefinitionRunFacts,
): RewardsMakerFeatureInput {
	const { yesFeatures, noFeatures, ...baseRunFacts } = runFacts;
	const base = joinRewardsMakerInput(facts, baseRunFacts);
	return {
		...base,
		...(yesFeatures !== undefined ? { yesFeatures } : {}),
		...(noFeatures !== undefined ? { noFeatures } : {}),
	};
}

function rewardsMakerDecision(
	input: RewardsMakerFeatureInput,
	config: RewardsMakerConfig,
): CanonicalAlgorithmDecision {
	const plan = planRewardsMakerWithFeatures({ input, config });
	const orders: CanonicalAlgorithmOrder[] = plan.orders.map((order) => ({
		market_id: `prediction-market:polymarket:${input.conditionId}`,
		condition_id: input.conditionId,
		token_id: order.tokenId,
		outcome: order.outcome,
		side: order.side,
		size_usdc: order.sizeUsdc,
		shares: order.shares,
		limit_price: order.limitPrice,
		position_branch: "rewards_maker",
	}));
	return {
		status: plan.status,
		reason: plan.reason,
		orders,
		cancellations: plan.cancellations.map((c) => ({
			order_id: c.orderId,
			reason: c.reason,
			condition_id: input.conditionId,
			token_id: c.tokenId,
		})),
		diagnostics: plan.diagnostics,
	};
}

export const rewardsMakerDefinition: AlgorithmDefinition<
	RewardsMakerFeatureInput,
	RewardsMakerConfig
> = Object.freeze({
	algorithmId: REWARDS_MAKER_ALGORITHM_ID,
	codeVersion: "rewards-maker/v2",
	inputContractVersion: REWARDS_MAKER_INPUT_CONTRACT_V2,
	configSchemaVersion: "rewards-maker-config-v1",
	nativeTrigger: "book_change",
	parseInput: schemaParser(
		RewardsMakerInputSchema as z.ZodType<RewardsMakerFeatureInput>,
	),
	parseConfig: schemaParser(
		RewardsMakerConfigSchema as z.ZodType<RewardsMakerConfig>,
	),
	decide: rewardsMakerDecision,
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectRewardsMakerTrace(input, (raw) => {
			const parsed = RewardsMakerConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as RewardsMakerConfig) : null;
		}),
	splitInput: splitRewardsMakerFeatureInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinRewardsMakerFeatureInput(
			facts as RewardsMakerSplitFacts,
			runFacts as RewardsMakerDefinitionRunFacts,
		);
	},
	reasonClasses: REWARDS_MAKER_REASON_CLASSES,
});

export const rewardsMakerPlugin: AlgorithmPlugin = Object.freeze({
	family: "rewards-maker",
	control: REWARDS_MAKER_CONTROL,
	definitions: Object.freeze({
		"poly.rewards-maker":
			rewardsMakerDefinition as RegisteredAlgorithmDefinition,
	}),
});
