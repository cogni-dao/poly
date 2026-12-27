// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/definition`
 * Purpose: Pure `AlgorithmDefinition` and plugin registration for `poly.rewards-maker`.
 * Scope: Pure validation and decision adapter only. Zero I/O.
 * @public
 */

import { z } from "zod";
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
	planRewardsMakerQuotes,
	REWARDS_MAKER_ALGORITHM_ID,
	type RewardsMakerConfig,
	type RewardsMakerInput,
} from "./planner/plan";
import { REWARDS_MAKER_REASON_CLASSES } from "./reason-classes";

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
	})
	.strict();

function rewardsMakerDecision(
	input: RewardsMakerInput,
	config: RewardsMakerConfig,
): CanonicalAlgorithmDecision {
	const plan = planRewardsMakerQuotes({ input, config });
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
	RewardsMakerInput,
	RewardsMakerConfig
> = Object.freeze({
	algorithmId: REWARDS_MAKER_ALGORITHM_ID,
	codeVersion: "rewards-maker/v2",
	inputContractVersion: REWARDS_MAKER_INPUT_CONTRACT_V2,
	configSchemaVersion: "rewards-maker-config-v1",
	nativeTrigger: "book_change",
	parseInput: schemaParser(
		RewardsMakerInputSchema as z.ZodType<RewardsMakerInput>,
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
	splitInput: splitRewardsMakerInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinRewardsMakerInput(
			facts as RewardsMakerSplitFacts,
			runFacts as RewardsMakerRunFacts,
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
