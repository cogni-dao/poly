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
import type { AlgorithmMarketTraceInput } from "../market-trace-types";
import { MARKET_MAKER_CONTROL } from "./control";
import type { LogitOscillatorCycleConfig } from "./logit-oscillator-cycle-maker";
import { projectMarketMakerTrace } from "./market-trace";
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
import {
	joinMarketMakerRewardsInput,
	type MarketMakerRewardsConfig,
	type MarketMakerRewardsInput,
	planRewardsOverlay,
	splitMarketMakerRewardsInput,
} from "./rewards-overlay";
import {
	joinMarketMakerV3Input,
	type MarketMakerExternalFairFact,
	type MarketMakerV3Config,
	type MarketMakerV3FactsV2,
	type MarketMakerV3Input,
	type MarketMakerV3OwnOrder,
	type MarketMakerV3RunFactsV2,
	planV3Intelligent,
	splitMarketMakerV3Input,
} from "./v3-intelligent";

type MarketMakerCombinedInput = Omit<MarketMakerRewardsInput, "ownOrders"> & {
	readonly ownOrders: readonly MarketMakerV3OwnOrder[];
	readonly externalFair?: MarketMakerExternalFairFact | null | undefined;
	readonly features?: MarketMakerV3Input["features"];
	readonly streamingFeatures?: MarketMakerRewardsInput["streamingFeatures"];
	readonly retiredSellShares?: number | undefined;
	readonly retiredSellCostUsdc?: number | undefined;
	readonly lastSellAtMs?: number | null | undefined;
};

type MarketMakerCombinedConfig = Omit<
	MarketMakerRewardsConfig,
	"engineVersion"
> &
	Pick<
		MarketMakerV3Config,
		| "engineVersion"
		| "gamma"
		| "skewMaxLogit"
		| "maxFeedAgeMs"
		| "queueCostCents"
		| "adverseFreezeCents"
		| "sellUnwindEnabled"
		| "netExposureCap"
		| "regimeFreezeEnabled"
		| "sellStrictTpCapGuard"
		| "sellMinTpCents"
		| "postSellCooldownMs"
	> &
	LogitOscillatorCycleConfig;

const MarketMakerRewardsBandSchema = z
	.object({
		quoteOffsetFraction: z.number().gt(0).lt(0.95).default(0.35),
		maxQuoteOffsetCents: z.number().positive().max(25).default(1.5),
		staleBookMs: z.number().int().min(5_000).max(120_000).default(45_000),
		requoteTicks: z.number().int().min(1).max(10).default(2),
		minHoursToExpiry: z.number().positive().max(72).default(2),
		skewEnabled: z.boolean().optional(),
		dropCancelEager: z.boolean().optional(),
		maxEventSumProb: z.number().gt(0).lte(2).optional(),
		regimeFreezeEnabled: z.boolean().optional(),
	})
	.strict();

const MarketMakerWeatherFloorSchema = z
	.object({
		enabled: z.boolean().default(true),
		failClosed: z.boolean().optional(),
	})
	.strict();

export const MarketMakerConfigSchema = z
	.object({
		observationSlots: z.number().int().min(1).max(50).optional(),
		lookaheadMs: z.number().int().min(60_000).max(86_400_000).optional(),
		firstEntryWindowMs: z.number().int().min(1_000).max(60_000).optional(),
		// Lane-only entry phase (task.1791071225, task.1791071363); absent = start-of-game entry.
		entryPhase: z.enum(["live", "always_open_until_expiry"]).optional(),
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
		engineVersion: z.enum(["v0", "v1", "v2", "v3"]).optional(),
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
		// Opt-in Liquidity Rewards overlay (task.1791071363); absent = unchanged sports planner.
		rewardsBand: MarketMakerRewardsBandSchema.optional(),
		// Opt-in METAR T_max cancel shield (task.1791071363); observations stay input facts.
		weatherFloor: MarketMakerWeatherFloorSchema.optional(),
		// Opt-in engineVersion "v3" intelligent MM knobs (task.1791071405); no Zod defaults (ABSENT_IS_OLD).
		gamma: z.number().finite().min(0.05).max(2).optional(),
		skewMaxLogit: z.number().finite().min(0.1).max(0.8).optional(),
		maxFeedAgeMs: z.number().int().min(100).max(5_000).optional(),
		queueCostCents: z.number().finite().min(0).max(10).optional(),
		adverseFreezeCents: z.number().finite().min(0).max(50).optional(),
		sellUnwindEnabled: z.boolean().optional(),
		// Opt-in FIFO matched-pair decoupling for marketCapUsd (task.1791071408); no Zod default (ABSENT_IS_OLD).
		netExposureCap: z.boolean().optional(),
		// Opt-in Layer 2 pricing-regime defensive freeze (task.1791071432); no Zod default (ABSENT_IS_OLD).
		regimeFreezeEnabled: z.boolean().optional(),
		// Opt-in strict TP & cap-preservation guard for v3 SELL unwinds (story.5069); no Zod defaults (ABSENT_IS_OLD).
		sellStrictTpCapGuard: z.boolean().optional(),
		sellMinTpCents: z.number().finite().min(0).max(50).optional(),
		postSellCooldownMs: z.number().int().min(0).max(600_000).optional(),
		// Opt-in logit oscillator cycle knobs (ABSENT_IS_OLD, no defaults).
		cycleMode: z.literal("logit_oscillator").optional(),
		anchorMode: z.enum(["external_only", "micro_hybrid"]).optional(),
		sellCycleMode: z
			.enum(["mark_as", "tp_anchored", "hybrid_unmatched"])
			.optional(),
		baseHalfSpreadCents: z.number().finite().min(0).max(10).optional(),
		sellSpreadMult: z.number().finite().min(0.25).max(3).optional(),
		takeProfitCents: z.number().finite().min(0).max(20).optional(),
		minCycleSpreadTicks: z.number().int().min(1).max(20).optional(),
		buyLadderLevels: z.number().int().min(1).max(5).optional(),
		sellLadderLevels: z.number().int().min(1).max(5).optional(),
		ladderStepTicks: z.number().int().min(1).max(10).optional(),
		ladderSizeMult: z.number().finite().min(0.5).max(3).optional(),
		obiSkewLogit: z.number().finite().min(0).max(1).optional(),
		oscillatorWeight: z.number().finite().min(0).max(2).optional(),
		driftFreezeLogit: z.number().finite().min(0.01).max(1).optional(),
		jumpFreezeThreshold: z.number().finite().min(0.1).max(1).optional(),
		depthCollapseRatio: z.number().finite().min(0.05).max(0.95).optional(),
		requoteHysteresisTicks: z.number().int().min(0).max(5).optional(),
		biasMaxFrac: z.number().finite().min(0).max(1).optional(),
		biasTimeExponent: z.number().finite().min(0.25).max(5).optional(),
		biasMinProbEdge: z.number().finite().min(0).max(0.45).optional(),
		lateReduceRho: z.number().finite().min(0.1).max(1).optional(),
		rewardsBandCents: z.number().finite().min(0).max(10).optional(),
		rewardsMinClipShares: z.number().finite().min(0).max(200).optional(),
		minObiBuy: z.number().finite().min(-1).max(1).optional(),
		postFillCooldownMs: z.number().int().min(0).max(120_000).optional(),
		sellStopLossCents: z.number().finite().min(0).max(50).optional(),
		minL1DepthShares: z.number().finite().min(0).max(5_000).optional(),
		invSkewLogit: z.number().finite().min(0).max(2).optional(),
		sellReleaseClips: z.number().finite().min(0).max(20).optional(),
		biasHoldCore: z.boolean().optional(),
		minOpenPrice: z.number().finite().min(0.05).max(0.9).optional(),
		maxOpenPrice: z.number().finite().min(0.5).max(0.99).optional(),
		preserveLockedPairs: z.boolean().optional(),
		staleUnwindAfterMs: z.number().int().min(0).max(600_000).optional(),
		staleUnwindLossCents: z.number().finite().min(1).max(30).optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		const cycleKeys = [
			"anchorMode",
			"sellCycleMode",
			"baseHalfSpreadCents",
			"sellSpreadMult",
			"takeProfitCents",
			"minCycleSpreadTicks",
			"buyLadderLevels",
			"sellLadderLevels",
			"ladderStepTicks",
			"ladderSizeMult",
			"obiSkewLogit",
			"oscillatorWeight",
			"driftFreezeLogit",
			"jumpFreezeThreshold",
			"depthCollapseRatio",
			"requoteHysteresisTicks",
			"biasMaxFrac",
			"biasTimeExponent",
			"biasMinProbEdge",
			"lateReduceRho",
			"rewardsBandCents",
			"rewardsMinClipShares",
			"minObiBuy",
			"postFillCooldownMs",
			"sellStopLossCents",
			"minL1DepthShares",
			"invSkewLogit",
			"sellReleaseClips",
			"biasHoldCore",
			"minOpenPrice",
			"maxOpenPrice",
			"preserveLockedPairs",
			"staleUnwindAfterMs",
			"staleUnwindLossCents",
		] as const;
		if (cfg.cycleMode !== undefined && cfg.engineVersion !== "v3") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["cycleMode"],
				message: 'cycleMode requires engineVersion "v3"',
			});
		}
		if (cfg.cycleMode !== "logit_oscillator") {
			for (const key of cycleKeys) {
				if (cfg[key] !== undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: [key],
						message: `${key} requires cycleMode "logit_oscillator"`,
					});
				}
			}
		}
		const v3OnlyKeys = [
			"gamma",
			"skewMaxLogit",
			"maxFeedAgeMs",
			"queueCostCents",
			"adverseFreezeCents",
			"sellUnwindEnabled",
			"netExposureCap",
			"regimeFreezeEnabled",
			"sellStrictTpCapGuard",
			"sellMinTpCents",
			"postSellCooldownMs",
		] as const;
		if (cfg.engineVersion !== "v3") {
			for (const key of v3OnlyKeys) {
				if (cfg[key] !== undefined) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: [key],
						message: `${key} requires engineVersion "v3"`,
					});
				}
			}
		}
		if (
			cfg.regimeFreezeEnabled !== undefined &&
			cfg.cycleMode === "logit_oscillator"
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["regimeFreezeEnabled"],
				message:
					'regimeFreezeEnabled cannot be combined with cycleMode "logit_oscillator"',
			});
		}
		for (const key of [
			"sellStrictTpCapGuard",
			"sellMinTpCents",
			"postSellCooldownMs",
		] as const) {
			if (cfg[key] !== undefined && cfg.cycleMode === "logit_oscillator") {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: [key],
					message: `${key} cannot be combined with cycleMode "logit_oscillator"`,
				});
			}
		}
		if (cfg.engineVersion === "v2" || cfg.engineVersion === "v3") {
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
						message: `${key} is purged in engineVersion "${cfg.engineVersion}"`,
					});
				}
			}
		}
		if (
			(cfg.engineVersion === "v2" || cfg.engineVersion === "v3") &&
			cfg.maxHedgePairSum !== undefined &&
			cfg.hedgeCapBasis !== "unmatched"
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hedgeCapBasis"],
				message: `maxHedgePairSum in engineVersion "${cfg.engineVersion}" requires hedgeCapBasis "unmatched"`,
			});
		}
		if (
			cfg.hedgeCapBasis !== undefined &&
			((cfg.engineVersion !== "v1" &&
				cfg.engineVersion !== "v2" &&
				cfg.engineVersion !== "v3") ||
				cfg.maxHedgePairSum === undefined)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hedgeCapBasis"],
				message:
					'hedgeCapBasis requires engineVersion "v1", "v2", or "v3" and maxHedgePairSum',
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
			cfg.rewardsBand !== undefined &&
			(cfg.engineVersion !== "v2" ||
				cfg.hedgeCapBasis !== "unmatched" ||
				cfg.maxHedgePairSum === undefined)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["rewardsBand"],
				message:
					'rewardsBand requires engineVersion "v2", hedgeCapBasis "unmatched", and maxHedgePairSum',
			});
		}
		if (
			cfg.weatherFloor !== undefined &&
			cfg.rewardsBand === undefined &&
			cfg.entryPhase !== "always_open_until_expiry"
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["weatherFloor"],
				message:
					'weatherFloor requires rewardsBand or entryPhase "always_open_until_expiry"',
			});
		}
		if (
			cfg.weatherFloor?.failClosed === true &&
			cfg.rewardsBand === undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["weatherFloor", "failClosed"],
				message: "weatherFloor.failClosed requires rewardsBand",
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
		if (
			cfg.minOpenPrice !== undefined &&
			cfg.maxOpenPrice !== undefined &&
			cfg.minOpenPrice >= cfg.maxOpenPrice
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxOpenPrice"],
				message: "maxOpenPrice must be greater than minOpenPrice",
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
	input: MarketMakerCombinedInput,
	config: MarketMakerCombinedConfig,
): CanonicalAlgorithmDecision {
	const marketId = `prediction-market:polymarket:${input.conditionId}`;
	if (config.engineVersion === "v3") {
		const v3Plan = planV3Intelligent(input, config);
		return {
			status:
				v3Plan.status === "blocked"
					? "blocked"
					: v3Plan.intents.length > 0 ||
							v3Plan.sellIntents.length > 0 ||
							v3Plan.cancels.length > 0
						? "ready"
						: "skipped",
			reason: v3Plan.reason,
			orders: [
				...v3Plan.intents.map((quote) => ({
					market_id: marketId,
					condition_id: input.conditionId,
					token_id: quote.tokenId,
					outcome: quote.outcome,
					side: "BUY" as const,
					size_usdc: quote.sizeUsdc,
					shares: quote.shares,
					limit_price: quote.limitPrice,
					position_branch: "market_maker_v3",
				})),
				...v3Plan.sellIntents.map((sell) => ({
					market_id: marketId,
					condition_id: input.conditionId,
					token_id: sell.tokenId,
					outcome: sell.outcome,
					side: "SELL" as const,
					size_usdc: sell.sizeUsdc,
					shares: sell.shares,
					limit_price: sell.limitPrice,
					position_branch: sell.positionBranch,
				})),
			],
			cancellations: v3Plan.cancels.map((cancel) => ({
				order_id: cancel.orderId,
				reason: cancel.reason,
				condition_id: input.conditionId,
				token_id: cancel.tokenId,
			})),
			diagnostics: { source_plan: v3Plan },
		};
	}
	const legacyConfig: MarketMakerRewardsConfig = {
		...config,
		engineVersion: config.engineVersion,
	};
	if (legacyConfig.rewardsBand !== undefined) {
		const rewardsPlan = planRewardsOverlay(input, legacyConfig);
		return {
			status:
				rewardsPlan.status === "blocked"
					? "blocked"
					: rewardsPlan.intents.length > 0 || rewardsPlan.cancels.length > 0
						? "ready"
						: "skipped",
			reason: rewardsPlan.reason,
			orders: rewardsPlan.intents.map((quote) => ({
				market_id: marketId,
				condition_id: input.conditionId,
				token_id: quote.tokenId,
				outcome: quote.outcome,
				side: "BUY" as const,
				size_usdc: quote.sizeUsdc,
				shares: quote.shares,
				limit_price: quote.limitPrice,
				position_branch: "rewards_maker",
			})),
			cancellations: rewardsPlan.cancels.map((cancel) => ({
				order_id: cancel.orderId,
				reason: cancel.reason,
				condition_id: input.conditionId,
				token_id: cancel.tokenId,
			})),
			diagnostics: { source_plan: rewardsPlan },
		};
	}
	const plan: MarketMakerPlan = planTwoSidedQuotes(input, legacyConfig);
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
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectMarketMakerTrace(input, (raw) => {
			const parsed = MarketMakerConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as MarketMakerConfig) : null;
		}),
	splitInput(input: MarketMakerCombinedInput) {
		if (
			input.externalFair !== undefined ||
			input.features !== undefined ||
			input.retiredSellShares !== undefined ||
			input.retiredSellCostUsdc !== undefined ||
			input.lastSellAtMs !== undefined ||
			input.ownOrders.some((order) => order.side !== undefined)
		) {
			return splitMarketMakerV3Input(input);
		}
		return input.rewards !== undefined ||
			input.externalSignals !== undefined ||
			input.endDateMs !== undefined ||
			input.streamingFeatures !== undefined
			? splitMarketMakerRewardsInput(input)
			: splitMarketMakerInput(input);
	},
	joinInput(facts: unknown, runFacts: unknown) {
		const f = facts as MarketMakerV3FactsV2;
		const r = runFacts as MarketMakerV3RunFactsV2;
		if (
			f.externalFairFact !== undefined ||
			f.ownOrderSides !== undefined ||
			f.retiredSellShares !== undefined ||
			f.retiredSellCostUsdc !== undefined ||
			r.externalFairObservedAtMs !== undefined ||
			r.features !== undefined ||
			r.lastSellAtMs !== undefined
		) {
			return joinMarketMakerV3Input(f, r) as MarketMakerInput;
		}
		return f.rewards !== undefined ||
			f.weatherFloor !== undefined ||
			f.weatherStationExpected !== undefined ||
			f.eventSumProb !== undefined ||
			r.endDateMs !== undefined ||
			r.weatherObservedAtMs !== undefined ||
			r.eventSumProbObservedAtMs !== undefined ||
			r.streamingFeatures !== undefined
			? joinMarketMakerRewardsInput(f, r)
			: joinMarketMakerInput(f, r);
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
