// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/definition`
 * Purpose: Pure `AlgorithmDefinition`, strict Zod schemas (17 config knobs with
 *   `ABSENT_IS_OLD` defaults, lossless split/join input envelope), and plugin
 *   registration for `poly.weather-parity`.
 * Scope: Pure validation and decision adapter only. Zero I/O, zero clocks.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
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
import { WEATHER_PARITY_CONTROL } from "./control";
import { projectWeatherParityTrace } from "./market-trace";
import {
	joinWeatherParityInput,
	splitWeatherParityInput,
	WEATHER_PARITY_INPUT_CONTRACT,
	type WeatherParityRunFacts,
	type WeatherParitySplitFacts,
} from "./planner/input-split";
import {
	DEFAULT_WEATHER_PARITY_CONFIG,
	HARD_UPPER_TAIL_BAN_PRICE,
	MAX_LADDER_BRACKETS,
	planWeatherParityOrders,
	WEATHER_PARITY_ALGORITHM_ID,
	WEATHER_PARITY_CODE_VERSION,
	WEATHER_PARITY_CONFIG_CONTRACT,
	type WeatherParityConfig,
	type WeatherParityInput,
} from "./planner/plan";
import { WEATHER_PARITY_REASON_CLASSES } from "./reason-classes";

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

export const WeatherParityConfigSchema = z
	.object({
		temperatureMode: z
			.enum(["all", "daily_high", "daily_low"])
			.default(DEFAULT_WEATHER_PARITY_CONFIG.temperatureMode),
		highShiftF: finiteNumber.default(DEFAULT_WEATHER_PARITY_CONFIG.highShiftF),
		lowShiftF: finiteNumber.default(DEFAULT_WEATHER_PARITY_CONFIG.lowShiftF),
		tailTauF: finiteNumber
			.positive()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.tailTauF),
		minEdgeCents: finiteNumber
			.nonnegative()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.minEdgeCents),
		exitRequoteOffsetCents: finiteNumber
			.nonnegative()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.exitRequoteOffsetCents),
		maxExitHoldSec: finiteNumber
			.positive()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.maxExitHoldSec),
		highPreLockMaxLocalHour: finiteNumber
			.min(0)
			.max(24)
			.default(DEFAULT_WEATHER_PARITY_CONFIG.highPreLockMaxLocalHour),
		lowPreLockMaxLocalHour: finiteNumber
			.min(0)
			.max(24)
			.default(DEFAULT_WEATHER_PARITY_CONFIG.lowPreLockMaxLocalHour),
		minEntryPrice: finiteNumber
			.gt(0)
			.max(0.95)
			.default(DEFAULT_WEATHER_PARITY_CONFIG.minEntryPrice),
		maxEntryPrice: finiteNumber
			.gt(0)
			.lt(HARD_UPPER_TAIL_BAN_PRICE)
			.default(DEFAULT_WEATHER_PARITY_CONFIG.maxEntryPrice),
		maxFeedAgeSec: finiteNumber
			.positive()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.maxFeedAgeSec),
		maxQuoteHoldSec: finiteNumber
			.positive()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.maxQuoteHoldSec),
		sizeShares: finiteNumber
			.positive()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.sizeShares),
		allowYesEntry: z
			.boolean()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.allowYesEntry),
		allowNoEntry: z
			.boolean()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.allowNoEntry),
		enablePassiveExit: z
			.boolean()
			.default(DEFAULT_WEATHER_PARITY_CONFIG.enablePassiveExit),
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

const WeatherParityLadderBracketSchema = z
	.object({
		lo: nullableFinite,
		hi: nullableFinite,
		mid: finiteNumber,
		halfSpread: nullableFinite,
	})
	.strict();

const WeatherParityReferenceLadderSchema = z
	.object({
		stationIcao: z.string().regex(/^[A-Z]{4}$/),
		temperatureMode: z.enum(["daily_high", "daily_low"]),
		localDateIso: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
		unit: z.literal("F"),
		brackets: z
			.array(WeatherParityLadderBracketSchema)
			.max(MAX_LADDER_BRACKETS),
		observedAtMs: nullableFinite,
		receiptAtMs: nullableFinite,
	})
	.strict();

const WeatherParityBookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
		bidQueueAheadSh: finiteNumber.nonnegative().optional(),
	})
	.strict();

const WeatherParityOpenOrderSchema = z
	.object({
		orderId: z.string().min(1),
		tokenId: z.string().min(1),
		side: z.enum(["BUY", "SELL"]),
		price: finiteNumber.positive(),
		shares: finiteNumber.positive(),
		placedAtMs: finiteNumber,
	})
	.strict();

export const WeatherParityInputSchema = z
	.object({
		conditionId: z.string().min(1),
		eventId: z.string().min(1),
		eventSlug: z.string().min(1),
		bracketLabel: z.string().min(1),
		stationIcao: z.string().regex(/^[A-Z]{4}$/),
		temperatureMode: z.enum(["daily_high", "daily_low"]),
		unit: z.literal("F"),
		bracketMinInclusive: nullableFinite,
		bracketMaxInclusive: nullableFinite,
		yesTokenId: z.string().min(1),
		noTokenId: z.string().min(1),
		tickSize: nullableFinite,
		minOrderShares: nullableFinite,
		dayStartUtcMs: finiteNumber,
		dayEndUtcMs: finiteNumber,
		preLockEndUtcMs: finiteNumber,
		referenceLadder: WeatherParityReferenceLadderSchema.nullable(),
		heldTokenId: z.string().min(1).nullable(),
		heldShares: finiteNumber.nonnegative(),
		yesShares: finiteNumber.nonnegative(),
		noShares: finiteNumber.nonnegative(),
		nowMs: finiteNumber,
		acceptingOrders: z.boolean(),
		umaDisputed: z.boolean().nullable(),
		pendingReview: z.boolean().nullable(),
		yesBook: WeatherParityBookTopSchema.nullable(),
		noBook: WeatherParityBookTopSchema.nullable(),
		yesBookObservedAtMs: nullableFinite,
		noBookObservedAtMs: nullableFinite,
		openOrders: z.array(WeatherParityOpenOrderSchema),
		firstEntryFilledAtMs: nullableFinite,
		slotCapacityUsd: nullableFinite,
	})
	.strict();

function weatherParityDecision(
	input: WeatherParityInput,
	config: WeatherParityConfig,
): CanonicalAlgorithmDecision {
	const plan = planWeatherParityOrders({ input, config });
	const orders: CanonicalAlgorithmOrder[] = plan.orders.map((order) => ({
		market_id: `prediction-market:polymarket:${input.conditionId}`,
		condition_id: input.conditionId,
		token_id: order.tokenId,
		outcome: order.outcome,
		side: order.side,
		size_usdc: order.sizeUsdc,
		shares: order.shares,
		limit_price: order.limitPrice,
		position_branch: order.positionBranch,
	}));
	return {
		status: plan.status,
		reason: plan.reason,
		orders,
		cancellations: plan.cancellations.map((cancellation) => ({
			order_id: cancellation.orderId,
			reason: cancellation.reason,
			condition_id: input.conditionId,
			token_id: cancellation.tokenId,
		})),
		diagnostics: plan.diagnostics,
	};
}

export const weatherParityDefinition: AlgorithmDefinition<
	WeatherParityInput,
	WeatherParityConfig
> = Object.freeze({
	algorithmId: WEATHER_PARITY_ALGORITHM_ID,
	codeVersion: WEATHER_PARITY_CODE_VERSION,
	inputContractVersion: WEATHER_PARITY_INPUT_CONTRACT,
	configSchemaVersion: WEATHER_PARITY_CONFIG_CONTRACT,
	nativeTrigger: "book_change",
	parseInput: schemaParser(
		WeatherParityInputSchema as z.ZodType<WeatherParityInput>,
	),
	parseConfig: schemaParser(
		WeatherParityConfigSchema as z.ZodType<WeatherParityConfig>,
	),
	decide: weatherParityDecision,
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectWeatherParityTrace(input, (raw) => {
			const parsed = WeatherParityConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as WeatherParityConfig) : null;
		}),
	splitInput: splitWeatherParityInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinWeatherParityInput(
			facts as WeatherParitySplitFacts,
			runFacts as WeatherParityRunFacts,
		);
	},
	reasonClasses: WEATHER_PARITY_REASON_CLASSES,
});

export const weatherParityPlugin: AlgorithmPlugin = Object.freeze({
	family: "weather-parity",
	control: WEATHER_PARITY_CONTROL,
	definitions: Object.freeze({
		"poly.weather-parity":
			weatherParityDefinition as RegisteredAlgorithmDefinition,
	}),
});
