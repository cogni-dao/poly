// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account-algorithms.v1.contract`
 * Purpose: Standardized account-scoped algorithm read/write policy and control
 *   contracts. Separates pure planner config (`MarketMakerPlannerConfigSchema`,
 *   matching `algorithm-registry.ts` `market-maker-config-v5`) from the lane
 *   selection and risk limits (`MarketMakerControlPolicySchema`).
 * Scope: Pure metadata and Zod schemas only. No handler, DB, env, or container.
 * Invariants:
 *   - DEFAULT_DISABLED: absent row means disabled; no environment seeding.
 *   - RISK_START_COLUMN_AUTHORITY: `canaryStartMs` is NOT part of editable
 *     `config.risk`; `poly_algorithm_controls.risk_start` is the sole risk epoch.
 *   - NO_VENUE_IN_POLICY: `venue` is resolved from the account's active wallet
 *     connection, never stored in algorithm policy.
 * Side-effects: none
 * Links: task.1791071091, story.5040, https://poly.cognidao.org/knowledge/capability-plane-contract
 * @public
 */

import { z } from "zod";

export const MARKET_MAKER_ALGORITHM_ID = "poly.market-maker.two-sided" as const;
export const REWARDS_MAKER_ALGORITHM_ID = "poly.rewards-maker" as const;
export const METAR_LOCK_ALGORITHM_ID = "poly.metar-lock" as const;
export const WEATHER_PARITY_ALGORITHM_ID = "poly.weather-parity" as const;
export const MACRO_PARITY_ALGORITHM_ID = "poly.macro-parity" as const;
export const PolyAccountAlgorithmIdSchema = z.enum([
	MARKET_MAKER_ALGORITHM_ID,
	REWARDS_MAKER_ALGORITHM_ID,
	METAR_LOCK_ALGORITHM_ID,
	WEATHER_PARITY_ALGORITHM_ID,
	MACRO_PARITY_ALGORITHM_ID,
]);
export type PolyAccountAlgorithmId = z.infer<
	typeof PolyAccountAlgorithmIdSchema
>;

export const MarketMakerRewardsBandSchema = z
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

export type MarketMakerRewardsBandConfig = z.infer<
	typeof MarketMakerRewardsBandSchema
>;

export const MarketMakerWeatherFloorSchema = z
	.object({
		enabled: z.boolean().default(true),
		failClosed: z.boolean().optional(),
	})
	.strict();

export type MarketMakerWeatherFloorConfig = z.infer<
	typeof MarketMakerWeatherFloorSchema
>;

export const MarketMakerPlannerConfigSchema = z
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
	})
	.strict()
	.superRefine((cfg, ctx) => {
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
	});

export type MarketMakerPlannerConfig = z.infer<
	typeof MarketMakerPlannerConfigSchema
>;

/** Most concurrent live quote slots a policy may ask for (`liveSlots`, `maxMarkets`). */
export const MARKET_MAKER_MAX_LIVE_SLOTS = 20;

export const MarketMakerMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
	z.object({ kind: z.literal("first_live_nba_moneyline") }).strict(),
	z.object({ kind: z.literal("live_nba_moneyline_and_total") }).strict(),
	z.object({ kind: z.literal("live_soccer_then_nba") }).strict(),
	z
		.object({
			kind: z.literal("ranked_universe"),
			liveSlots: z.number().int().min(0).max(MARKET_MAKER_MAX_LIVE_SLOTS),
			paperSlots: z.number().int().min(0).max(50),
			sports: z
				.array(z.string().trim().min(1).max(32))
				.min(1)
				.max(50)
				.optional(),
			/**
			 * Frozen market-ranker version id, e.g. `market-ranker/v1.1`
			 * (task.1791071176). Absent runs the app's pinned absent version;
			 * the app refuses an id its build does not ship (`config_invalid`).
			 */
			version: z.string().trim().min(1).max(64).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("rewards_ranked_universe"),
			version: z.string().trim().min(1).max(64).optional(),
			scoringSlotCapUsd: z
				.number()
				.finite()
				.min(0.01)
				.max(1_000_000)
				.optional(),
		})
		.strict(),
]);

export type MarketMakerMarketSelectorConfig = z.infer<
	typeof MarketMakerMarketSelectorSchema
>;

export const MarketMakerRiskEProcessSchema = z
	.object({
		alpha: z.number().finite().gt(0).lte(0.25),
		rMin: z.number().finite().min(-0.5).max(0.5),
		minSettledMarkets: z.number().int().min(1).max(1000).optional(),
	})
	.strict();

export const MarketMakerRiskPolicySchema = z
	.object({
		nightLossStopUsd: z.number().positive(),
		lossBudgetUsd: z.number().positive(),
		maxOpenCostUsd: z.number().positive(),
		maxMarketCostUsd: z.number().finite().positive().optional(),
		maxEventCostUsd: z.number().finite().positive().optional(),
		eProcess: MarketMakerRiskEProcessSchema.optional(),
	})
	.strict()
	.superRefine((risk, ctx) => {
		if (
			risk.maxMarketCostUsd !== undefined &&
			risk.maxEventCostUsd !== undefined &&
			risk.maxMarketCostUsd > risk.maxEventCostUsd
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxMarketCostUsd"],
				message:
					"maxMarketCostUsd must be less than or equal to maxEventCostUsd",
			});
		}
	});

export type MarketMakerRiskPolicy = z.infer<typeof MarketMakerRiskPolicySchema>;

/**
 * Concurrent live quote slots a policy asks for: `min(liveSlots, maxMarkets)` for
 * a ranked universe, else `maxMarkets`, clamped to 1..20 like the lane's slate.
 * One pure count, pinned by tests to the lane's own slate size (bug.5197). The
 * configure path no longer refuses on it (bug.5248).
 */
export function marketMakerTargetLiveSlots(input: {
	readonly market: MarketMakerMarketSelectorConfig;
	readonly maxMarkets: number;
}): number {
	const wanted =
		input.market.kind === "ranked_universe"
			? Math.min(input.market.liveSlots, input.maxMarkets)
			: input.maxMarkets;
	return Math.min(MARKET_MAKER_MAX_LIVE_SLOTS, Math.max(1, Math.floor(wanted)));
}

export const MarketMakerControlPolicySchema = z
	.object({
		market: MarketMakerMarketSelectorSchema,
		config: MarketMakerPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(MARKET_MAKER_MAX_LIVE_SLOTS),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict()
	.superRefine((policy, ctx) => {
		const isRewardsOrExpiry =
			policy.config.rewardsBand !== undefined ||
			policy.config.entryPhase === "always_open_until_expiry";
		if (isRewardsOrExpiry && policy.market.kind !== "rewards_ranked_universe") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["market", "kind"],
				message:
					'rewardsBand and entryPhase "always_open_until_expiry" require market.kind "rewards_ranked_universe"',
			});
		}
	});

export type MarketMakerControlPolicy = z.infer<
	typeof MarketMakerControlPolicySchema
>;

export const REWARDS_MAKER_MAX_LIVE_SLOTS = 10;

export const RewardsMakerPlannerConfigSchema = z
	.object({
		quoteOffsetFraction: z.number().gt(0).lt(0.95).default(0.35),
		maxQuoteOffsetCents: z.number().positive().max(25).default(1.5),
		sizeShares: z.number().positive().max(10_000).default(25),
		marketCapUsd: z.number().positive().max(10_000).default(50),
		maxInventorySkewShares: z.number().positive().max(10_000).default(25),
		requoteTicks: z.number().int().min(1).max(10).default(1),
		staleBookMs: z.number().int().min(5_000).max(120_000).default(45_000),
		minMid: z.number().gt(0).lt(0.5).default(0.1),
		maxMid: z.number().gt(0.5).lt(1).default(0.9),
		minHoursToExpiry: z.number().positive().max(72).default(1.5),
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
export type RewardsMakerPlannerConfig = z.infer<
	typeof RewardsMakerPlannerConfigSchema
>;

export const RewardsMakerMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("rewards_ranked_universe"),
			version: z.string().trim().min(1).max(64).optional(),
			scoringSlotCapUsd: z
				.number()
				.finite()
				.min(0.01)
				.max(1_000_000)
				.optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
]);
export type RewardsMakerMarketSelectorConfig = z.infer<
	typeof RewardsMakerMarketSelectorSchema
>;

export const RewardsMakerControlPolicySchema = z
	.object({
		market: RewardsMakerMarketSelectorSchema,
		config: RewardsMakerPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(REWARDS_MAKER_MAX_LIVE_SLOTS),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict();
export type RewardsMakerControlPolicy = z.infer<
	typeof RewardsMakerControlPolicySchema
>;

export const METAR_LOCK_MAX_LIVE_SLOTS = 32;
export const METAR_LOCK_HARD_UPPER_TAIL_BAN_PRICE = 0.96;

export const MetarLockExecutionModeSchema = z.enum([
	"maker_only",
	"diagnostic_cross",
]);
export type MetarLockExecutionMode = z.infer<
	typeof MetarLockExecutionModeSchema
>;

export const MetarLockDailyHighConfigSchema = z
	.object({
		temperatureMode: z.literal("daily_high").optional(),
		executionMode: MetarLockExecutionModeSchema,
		enableEliminatedNo: z.boolean(),
		enablePostPeakAboveNo: z.boolean(),
		enablePostPeakWinnerYes: z.boolean(),
		postPeakMinLocalHour: z.number().finite().min(0).max(23),
		postPeakMinHoursSinceHigh: z.number().finite().min(0).max(12),
		postPeakMinDropC: z.number().finite().positive(),
		postPeakMinDropF: z.number().finite().positive(),
		postPeakAboveMargin: z.number().int().min(1),
		minEntryPrice: z.number().finite().min(0.5).max(0.95),
		maxEntryPrice: z
			.number()
			.finite()
			.gt(0.5)
			.lt(METAR_LOCK_HARD_UPPER_TAIL_BAN_PRICE),
		maxLockAgeSec: z.number().finite().positive(),
		maxQuoteHoldSec: z.number().finite().positive(),
		sizeShares: z.number().finite().positive(),
		crossSlippageCents: z.number().finite().min(0).max(10),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
	});
export type MetarLockDailyHighConfig = z.infer<
	typeof MetarLockDailyHighConfigSchema
>;

export const MetarLockDailyLowConfigSchema = z
	.object({
		temperatureMode: z.literal("daily_low"),
		executionMode: z.literal("maker_only"),
		enableLowEliminatedNo: z.boolean(),
		enableLowPostTroughBelowNo: z.boolean(),
		enableLowPostTroughWinnerYes: z.boolean(),
		postTroughMinLocalHour: z.number().finite().min(0).max(23),
		postTroughMinHoursSinceLow: z.number().finite().min(0).max(12),
		postTroughMinRiseC: z.number().finite().positive(),
		postTroughMinRiseF: z.number().finite().positive(),
		postTroughBelowMargin: z.number().int().min(1),
		minEntryPrice: z.number().finite().min(0.5).max(0.95),
		maxEntryPrice: z
			.number()
			.finite()
			.gt(0.5)
			.lt(METAR_LOCK_HARD_UPPER_TAIL_BAN_PRICE),
		maxLockAgeSec: z.number().finite().positive(),
		maxQuoteHoldSec: z.number().finite().positive(),
		sizeShares: z.number().finite().positive(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
	});
export type MetarLockDailyLowConfig = z.infer<
	typeof MetarLockDailyLowConfigSchema
>;

export const MetarLockPlannerConfigSchema = z.union([
	MetarLockDailyHighConfigSchema,
	MetarLockDailyLowConfigSchema,
]);
export type MetarLockPlannerConfig = z.infer<
	typeof MetarLockPlannerConfigSchema
>;

export const MetarLockMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("metar_weather_ranked_universe"),
			version: z.string().trim().min(1).max(64).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
]);
export type MetarLockMarketSelectorConfig = z.infer<
	typeof MetarLockMarketSelectorSchema
>;

export const MetarLockControlPolicySchema = z
	.object({
		market: MetarLockMarketSelectorSchema,
		config: MetarLockPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(METAR_LOCK_MAX_LIVE_SLOTS),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict();
export type MetarLockControlPolicy = z.infer<
	typeof MetarLockControlPolicySchema
>;

export const PolyAccountAlgorithmsConfigureMetarLockInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(METAR_LOCK_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: MetarLockControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const WEATHER_PARITY_MAX_LIVE_SLOTS = 32;
export const WEATHER_PARITY_HARD_UPPER_TAIL_BAN_PRICE = 0.96;

export const WeatherParityPlannerConfigSchema = z
	.object({
		temperatureMode: z.enum(["all", "daily_high", "daily_low"]).default("all"),
		highShiftF: z.number().finite().default(0.8),
		lowShiftF: z.number().finite().default(-0.4),
		tailTauF: z.number().finite().positive().default(1.5),
		minEdgeCents: z.number().finite().nonnegative().default(5),
		exitRequoteOffsetCents: z.number().finite().nonnegative().default(1),
		maxExitHoldSec: z.number().finite().positive().default(43_200),
		highPreLockMaxLocalHour: z.number().finite().min(0).max(24).default(12),
		lowPreLockMaxLocalHour: z.number().finite().min(0).max(24).default(6),
		minEntryPrice: z.number().finite().gt(0).max(0.95).default(0.05),
		maxEntryPrice: z
			.number()
			.finite()
			.gt(0)
			.lt(WEATHER_PARITY_HARD_UPPER_TAIL_BAN_PRICE)
			.default(0.95),
		maxFeedAgeSec: z.number().finite().positive().default(600),
		maxQuoteHoldSec: z.number().finite().positive().default(3_600),
		sizeShares: z.number().finite().positive().default(20),
		allowYesEntry: z.boolean().default(true),
		allowNoEntry: z.boolean().default(true),
		enablePassiveExit: z.boolean().default(true),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
	});
export type WeatherParityPlannerConfig = z.infer<
	typeof WeatherParityPlannerConfigSchema
>;

export const WeatherParityMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("weather_parity_ranked_universe"),
			version: z.string().trim().min(1).max(64).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
]);
export type WeatherParityMarketSelectorConfig = z.infer<
	typeof WeatherParityMarketSelectorSchema
>;

export const WeatherParityControlPolicySchema = z
	.object({
		market: WeatherParityMarketSelectorSchema,
		config: WeatherParityPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(WEATHER_PARITY_MAX_LIVE_SLOTS),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict();
export type WeatherParityControlPolicy = z.infer<
	typeof WeatherParityControlPolicySchema
>;

export const PolyAccountAlgorithmsConfigureWeatherParityInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(WEATHER_PARITY_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: WeatherParityControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const MACRO_PARITY_MAX_LIVE_SLOTS = 32;
export const MACRO_PARITY_MAX_KALSHI_STRIKES = 64;
export const MACRO_PARITY_HARD_UPPER_TAIL_BAN_PRICE = 0.96;

export const MacroParityPlannerConfigSchema = z
	.object({
		executionMode: z
			.enum(["maker_only", "diagnostic_cross"])
			.default("maker_only"),
		useConservativeKalshiBounds: z.boolean().default(true),
		minEdgeCents: z.number().finite().nonnegative().default(2),
		cancelEdgeCents: z.number().finite().nonnegative().default(1),
		maxKalshiStrikeSpreadCents: z.number().finite().positive().default(6),
		minKalshiStrikes: z
			.number()
			.int()
			.min(2)
			.max(MACRO_PARITY_MAX_KALSHI_STRIKES)
			.default(2),
		maxPolySpreadCents: z.number().finite().positive().default(18),
		minEntryPrice: z.number().finite().gt(0).max(0.95).default(0.05),
		maxEntryPrice: z
			.number()
			.finite()
			.gt(0)
			.lt(MACRO_PARITY_HARD_UPPER_TAIL_BAN_PRICE)
			.default(0.95),
		minLeadTimeSec: z.number().finite().nonnegative().default(3_600),
		maxCloseDeltaHours: z.number().finite().nonnegative().default(48),
		maxFeedAgeSec: z.number().finite().positive().default(600),
		maxQuoteHoldSec: z.number().finite().positive().default(3_600),
		sizeShares: z.number().finite().positive().default(25),
		allowYesEntry: z.boolean().default(true),
		allowNoEntry: z.boolean().default(true),
		enablePassiveExit: z.boolean().default(false),
		crossSlippageCents: z.number().finite().nonnegative().default(0),
		maxTakerFeeRate: z.number().finite().nonnegative().default(0.02),
		minTopBookShares: z.number().finite().nonnegative().default(5),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
		if (cfg.cancelEdgeCents > cfg.minEdgeCents) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["cancelEdgeCents"],
				message: "cancelEdgeCents must be less than or equal to minEdgeCents",
			});
		}
	});
export type MacroParityPlannerConfig = z.infer<
	typeof MacroParityPlannerConfigSchema
>;

export const MacroParityMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("macro_parity_ranked_universe"),
			version: z.string().trim().min(1).max(64).optional(),
		})
		.strict(),
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
]);
export type MacroParityMarketSelectorConfig = z.infer<
	typeof MacroParityMarketSelectorSchema
>;

export const MacroParityControlPolicySchema = z
	.object({
		market: MacroParityMarketSelectorSchema,
		config: MacroParityPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(MACRO_PARITY_MAX_LIVE_SLOTS),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict();
export type MacroParityControlPolicy = z.infer<
	typeof MacroParityControlPolicySchema
>;

export const PolyAccountAlgorithmsConfigureMacroParityInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(MACRO_PARITY_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: MacroParityControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const PolyAccountAlgorithmsConfigureRewardsInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(REWARDS_MAKER_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: RewardsMakerControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const PolyAccountAlgorithmsConfigureInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(MARKET_MAKER_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: MarketMakerControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const PolyAccountAlgorithmsEnableInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: PolyAccountAlgorithmIdSchema,
		action: z.literal("enable"),
		expected_revision: z.number().int().positive(),
		idempotency_key: z.string().min(1).max(128),
	})
	.strict();

export const PolyAccountAlgorithmsDisableInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: PolyAccountAlgorithmIdSchema,
		action: z.literal("disable"),
		retire: z.boolean().optional(),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
	})
	.strict();

export const PolyAccountAlgorithmsApplyInputSchema = z.discriminatedUnion(
	"action",
	[
		z.discriminatedUnion("algorithm_id", [
			PolyAccountAlgorithmsConfigureInputSchema,
			PolyAccountAlgorithmsConfigureRewardsInputSchema,
			PolyAccountAlgorithmsConfigureMetarLockInputSchema,
			PolyAccountAlgorithmsConfigureWeatherParityInputSchema,
			PolyAccountAlgorithmsConfigureMacroParityInputSchema,
		]),
		PolyAccountAlgorithmsEnableInputSchema,
		PolyAccountAlgorithmsDisableInputSchema,
	],
);

export type PolyAccountAlgorithmsApplyInput = z.infer<
	typeof PolyAccountAlgorithmsApplyInputSchema
>;

export const PolyAccountAlgorithmsApplyOutputSchema = z.object({
	revision: z.number().int().nonnegative(),
	status: z.enum(["accepted", "confirming", "confirmed", "unavailable"]),
});

export type PolyAccountAlgorithmsApplyOutput = z.infer<
	typeof PolyAccountAlgorithmsApplyOutputSchema
>;
